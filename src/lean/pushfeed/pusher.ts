/**
 * PushFeed robot: one process = one key. Every beat it reads the set and its feeds and posts what the package (../price) says of every market that is due, in batched `Post` transactions.
 * It knows nothing about prices itself and limits none: a feed of version 2 walks to the agreed price by 10 % in 150 slots at most, in the program. Nothing is shared with the other robots.
 * Log lines start with `PFP ` (see log.ts); the health file is written every beat.
 */
import { AddressLookupTableAccount, Keypair, PublicKey, SYSVAR_CLOCK_PUBKEY, type AccountInfo } from "@solana/web3.js";
import { appendArchive, digestOf, type BatchDoc } from "./archive.ts";
import { buildPostTx, minPostSize, planBatches, type Ctx, type TxMode } from "./batch.ts";
import { BATCH_MAX, KIND, SET_SIZE, parseSet, type PostEntry } from "./client.ts";
import { parseAnyFeed } from "./feed.ts";
import type { PusherConn } from "./endpoints.ts";
import { newMarketHealth, writeHealth, type HealthDoc } from "./health.ts";
import { errText, pfp, Said, type Log } from "./log.ts";
import { allowlistCheck, type LoadedPolicy, type Policy } from "./policy.ts";
import type { MarketObs } from "./pusher-types.ts";
import type { Prices } from "../price/index.ts";
import { toUnits } from "../price/market.ts";

export const LAMPORTS_PER_SOL = 1_000_000_000;
/** balance check cadence: a Post costs 5,000 lamports, so 1.5 SOL lasts months; one getBalance per 5 min keeps the shared devnet RPC budget for Posts */
export const BALANCE_EVERY_MS = 300_000;
/** a blockhash is valid for 150 slots, 32 to 36 s on devnet now: while the fetch is failing / backing off, one fetched less than this ago is reused so a Post still goes out */
export const BLOCKHASH_REUSE_MS = 25_000;
/** Posts of one tick on the wire at once (200 feeds = 8 batches) */
export const SEND_CONCURRENCY = 4;
/** a Post lands a few seconds after it was made: its price must still be young enough then */
export const LANDING_SEC = 3n;
/** getMultipleAccounts takes at most 100 keys */
const READ_KEYS = 100;
export const BLOCKHASH_BACKOFF_BASE_MS = 2_000, BLOCKHASH_BACKOFF_MAX_MS = 30_000;
export type SkipReason = "no_price" | "too_old" | "allowlist" | "feed_mismatch" | "paused" | "key_inactive";
/** the chain's clock and ours further apart than this is told: a hint that one of them is wrong */
export const CLOCK_ALARM_SEC = 10;
/** Clock: slot u64, epoch start i64, epoch u64, leader epoch u64, unix time i64 */
const unixOf = (a: AccountInfo<Buffer> | null | undefined): number | undefined => (a && a.data.length >= 40 ? Number(a.data.readBigInt64LE(32)) : undefined);
export interface LastPost { price: bigint; atSec: number }
/** Due when never posted, moved more than moveBps since the last landed post, or heartbeatSec elapsed. */
export function isDue(policy: Pick<Policy, "moveBps" | "heartbeatSec">, price: bigint, last: LastPost | undefined, nowSec: number): { due: boolean; why: "first" | "move" | "heartbeat" | "none" } {
  if (!last) return { due: true, why: "first" };
  const diff = price > last.price ? price - last.price : last.price - price;
  if (diff * 10_000_000n > BigInt(Math.round(policy.moveBps * 1_000)) * last.price) return { due: true, why: "move" };
  return nowSec - last.atSec >= policy.heartbeatSec ? { due: true, why: "heartbeat" } : { due: false, why: "none" };
}
/**
 * The time that a post gives for a price from `atSec` (our clock). The program compares it with the chain's clock, which can be off by a minute after a restart, and takes none that is ahead of it: so it is as many seconds
 * before the chain's now as the price is old. The time of our last post may stand if it is no later than the price itself: the two clocks do not run evenly, and the program takes none that goes back.
 */
export function postTime(atSec: number, behindSec: number, stored = 0n): bigint { const real = BigInt(Math.floor(atSec)), said = BigInt(Math.floor(atSec - behindSec)); return said < stored && stored <= real ? stored : said; }

export interface PusherOpts {
  conn: PusherConn; programId: PublicKey; set: PublicKey; payer: Keypair; policies: LoadedPolicy[]; prices: Pick<Prices, "mean" | "last" | "health">; live: boolean; log: Log;
  tickMs?: number; tickPhaseMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void>; random?: () => number;
  healthFile?: string; archiveDir?: string; lut?: AddressLookupTableAccount | null;
  lowBalanceLamports?: number; balanceEveryMs?: number; landWaitMs?: number; maxEntries?: number; logRepeatMs?: number;
}
export interface BatchResult { markets: string[]; entries: number; bytes: number; mode: TxMode; digest: string; dataHex: string; sig?: string; slot?: number }
export interface TickResult { skipped: Record<string, string>; notDue: string[]; batches: BatchResult[]; sent: number; error?: string }

type Blockhash = Awaited<ReturnType<PusherConn["getLatestBlockhash"]>>;
type PostRecLite = { price: bigint; pubTime: bigint; postSlot: bigint; gen: number };
interface PendingPost { price: bigint; pubTime: bigint; sig: string; sentMs: number; sentSec: number; ctxSlot: number }

export class PushFeedPusher {
  keyIdx = -1;
  /** last post of this pusher that is known to have landed (read back from the feed) */
  private lastPost = new Map<string, LastPost & { slot?: number }>();
  /** sent, not yet seen on chain: resolved from the account read at the start of a later tick (no per-tx status polling: the free RPC allows ~10 getSignatureStatuses per 10 s per IP) */
  private pending = new Map<string, PendingPost>();
  private h: HealthDoc;
  private lastLog = new Map<string, { text: string; atMs: number }>();
  private lastBalanceMs = -Infinity;
  /** seconds that the chain's clock is behind ours */
  private behindSec = 0;
  /** feeds that never had a price */
  private first = new Set<string>();
  private stopped = false;
  private running: Promise<TickResult> | null = null;
  private nextPolicies: LoadedPolicy[] | null = null;
  private bh: { v: Blockhash; atMs: number } | null = null;
  private bhFails = 0; private bhRetryAt = 0;
  constructor(private o: PusherOpts) {
    this.h = {
      startedAt: new Date((o.now ?? Date.now)()).toISOString(), at: "", pusher: o.payer.publicKey.toBase58(), keyIdx: null, dryRun: !o.live, tickMs: o.tickMs ?? 2_000, ticks: 0,
      payerLamports: null, payerLow: false, consecutiveTxFailures: 0, txLanded: 0, txFailed: 0, lastError: "", lastErrorAt: null, consecutiveReadFailures: 0, lastReadAt: null, clockBehindSec: null, prices: null, tokens: null,
      markets: Object.fromEntries(o.policies.map((p) => [p.policy.market, newMarketHealth(p.policy.market, p.policy.feed)])),
    };
  }
  private now() { return (this.o.now ?? Date.now)(); }
  private sleep(ms: number) { return (this.o.sleep ?? ((m: number) => new Promise<void>((r) => setTimeout(r, m))))(ms); }
  /**
   * Latest blockhash. A failed fetch (the free RPC rate-limits it) starts a back-off (2 s, 4 s ... 30 s, +0..25 % jitter): no call is made until it ends, instead of one more call per tick.
   * Meanwhile a blockhash fetched < BLOCKHASH_REUSE_MS ago is reused (the Post is built and sent as usual); without one the tick fails fast with a clear error.
   */
  private async blockhash(): Promise<Blockhash> {
    const t = this.now(), recent = this.bh && t - this.bh.atMs < BLOCKHASH_REUSE_MS ? this.bh.v : null;
    if (this.bhFails > 0 && t < this.bhRetryAt) {
      if (recent) return recent;
      throw new Said(`blockhash fetch backing off after ${this.bhFails} failure(s), next try in ${Math.ceil((this.bhRetryAt - t) / 1000)}s`);
    }
    try {
      const v = await this.o.conn.getLatestBlockhash("confirmed");
      this.bh = { v, atMs: this.now() }; this.bhFails = 0;
      return v;
    } catch (e) {
      this.bhFails++;
      this.bhRetryAt = this.now() + Math.round(Math.min(BLOCKHASH_BACKOFF_BASE_MS * 2 ** (this.bhFails - 1), BLOCKHASH_BACKOFF_MAX_MS) * (1 + 0.25 * (this.o.random ?? Math.random)()));
      if (recent) return recent;
      throw e;
    }
  }
  /** log on change, and again at most every logRepeatMs while the same condition holds */
  private logOnce(key: string, line: string) {
    const t = this.now(), prev = this.lastLog.get(key);
    if (prev && prev.text === line && t - prev.atMs < (this.o.logRepeatMs ?? 30_000)) return;
    this.lastLog.set(key, { text: line, atMs: t }); this.o.log(line);
  }
  get health(): HealthDoc { return this.h; }
  private failed(why: string) { this.h.lastError = why; this.h.lastErrorAt = new Date(this.now()).toISOString(); }
  setLut(l: AddressLookupTableAccount | null) { this.o.lut = l; }
  stop() { this.stopped = true; }
  /** a feed that can be served and never had a price */
  waits(market: string): boolean { return this.first.has(market) && !this.pending.has(market); }

  /** Replaces the markets served. During a tick the change waits for its end; a market that stays (same name and feed) keeps its state. */
  setPolicies(next: LoadedPolicy[], tokens: unknown = this.h.tokens) { this.nextPolicies = next; this.h.tokens = tokens; if (!this.running) this.applyPolicies(); }
  private applyPolicies() {
    const next = this.nextPolicies; if (!next) return;
    this.nextPolicies = null;
    const feedOf = new Map(next.map((p) => [p.policy.market, p.policy.feed])), had = new Map(this.o.policies.map((p) => [p.policy.market, p.policy.feed]));
    for (const [market, feed] of had) {
      if (feedOf.get(market) === feed) continue;
      delete this.h.markets[market]; this.lastPost.delete(market); this.pending.delete(market);
      for (const k of [...this.lastLog.keys()]) if (k.split(":")[1] === market) this.lastLog.delete(k);
    }
    const added: string[] = [];
    for (const [market, feed] of feedOf) if (had.get(market) !== feed) { this.h.markets[market] = newMarketHealth(market, feed); added.push(market); }
    const removed = [...had].filter(([m, f]) => feedOf.get(m) !== f).map(([m]) => m);
    this.o.policies = next;
    if (added.length || removed.length) this.o.log(pfp("POLICIES", { markets: next.length, added: added.join(","), removed: removed.join(",") }));
  }

  /** Reads the set; refuses (throws) when this key is not a live key of it. */
  async init(): Promise<void> {
    const { value } = await this.o.conn.getMultipleAccountsInfoAndContext([this.o.set], "confirmed");
    const info = value[0];
    if (!info || !info.owner.equals(this.o.programId) || info.data.length !== SET_SIZE) throw new Said(`refusing to start: ${this.o.set.toBase58()} is not a PushFeed set account owned by the program`);
    const s = parseSet(Buffer.from(info.data));
    const idx = s.keys.findIndex((k) => k.live && k.key.equals(this.o.payer.publicKey));
    if (idx < 0) throw new Said(`refusing to start: pusher key ${this.o.payer.publicKey.toBase58()} is not a live key in the set`);
    this.keyIdx = idx; this.h.keyIdx = idx;
    this.o.log(pfp("START", { pusher: this.o.payer.publicKey.toBase58(), keyIdx: idx, k: s.params.k, nLive: s.nLive, markets: this.o.policies.map((p) => p.policy.market).join(","), mode: this.o.live ? "live" : "dryrun" }));
  }

  private skip(market: string, reason: SkipReason | "rpc" | "onchain_skip", detail: string, res: TickResult) {
    const m = this.h.markets[market]!;
    m.skips[reason] = (m.skips[reason] ?? 0) + 1; m.lastReason = reason; m.consecutiveFailures++;
    res.skipped[market] = reason;
    this.logOnce(`skip:${market}:${reason}`, pfp("SKIP", { market, reason, detail }));
  }

  /** beats never overlap: one that is asked for while another runs starts after it */
  tick(): Promise<TickResult> { return this.running ? this.running.then(() => this.tick()) : (this.running = this.tickNow().finally(() => { this.running = null; })); }
  private async tickNow(): Promise<TickResult> {
    const res: TickResult = { skipped: {}, notDue: [], batches: [], sent: 0 }, nowMs = this.now();
    this.applyPolicies(); this.h.ticks++;
    try { await this.tickInner(res, nowMs, Math.floor(nowMs / 1000)); }
    catch (e) { res.error = errText(e); this.failed(res.error); this.logOnce("fail:tick", pfp("FAIL", { stage: "tick", err: res.error })); }
    this.h.at = new Date(this.now()).toISOString(); const prices = JSON.parse(this.o.prices.health()) as { markets?: Record<string, { dead?: Record<string, string> }> }; this.h.prices = prices;
    // of three pools the two others go on; of fewer there is no price, and once the mark is older than the market's maxStaleness anybody can end the market at it (price/README.md, "A dead pool")
    for (const [market, x] of Object.entries(prices.markets ?? {})) if (x.dead && this.h.markets[market]) this.logOnce(`pool:${market}`, pfp("ALERT", { kind: "dead_pool", market, pools: Object.entries(x.dead).map(([pool, why]) => `${pool} ${why}`).join(", "), price: this.o.prices.mean(market) ? "goes_on" : "none" }));
    writeHealth(this.o.healthFile, this.h);
    return res;
  }

  private async tickInner(res: TickResult, nowMs: number, nowSec: number) {
    const { conn, policies, payer } = this.o;
    const { slot, value: [clock, ...value] } = await this.readAccounts(conn, [SYSVAR_CLOCK_PUBKEY, this.o.set, ...policies.map((p) => new PublicKey(p.policy.feed))]).catch((e: unknown) => {
      // what was so at the last read is not said of now
      this.h.consecutiveReadFailures++; this.h.clockBehindSec = null; for (const p of policies) this.h.markets[p.policy.market]!.servable = false; throw e;
    });
    this.h.consecutiveReadFailures = 0; this.h.lastReadAt = new Date(this.now()).toISOString();
    const chainSec = unixOf(clock), off = chainSec === undefined ? undefined : Math.round(this.now() / 1000 - chainSec); this.h.clockBehindSec = off ?? null; if (off !== undefined) this.behindSec = off;
    if (off === undefined || Math.abs(off) > CLOCK_ALARM_SEC) this.logOnce("alert:clock", pfp("ALERT", { kind: off === undefined ? "clock_unread" : "clock_apart", chainBehindSec: off === undefined ? "?" : Math.round(off / 5) * 5 }));
    if (off !== undefined && off > CLOCK_ALARM_SEC) void conn.behind?.(slot).catch(() => {});
    const setInfo = value[0];
    if (!setInfo || !setInfo.owner.equals(this.o.programId) || setInfo.data.length !== SET_SIZE) throw new Said("set account missing or not owned by the program");
    const set = parseSet(Buffer.from(setInfo.data));
    const idx = set.keys.findIndex((k) => k.live && k.key.equals(payer.publicKey));
    const dropAll = (reason: SkipReason, detail: string) => { for (const p of policies) this.skip(p.policy.market, reason, detail, res); };
    if (idx < 0) { this.keyIdx = -1; this.h.keyIdx = null; this.logOnce("alert:key", pfp("ALERT", { kind: "key_not_live", pusher: payer.publicKey.toBase58() })); dropAll("key_inactive", "this key is not live in the set"); await this.balance(nowMs); return; }
    this.keyIdx = idx; this.h.keyIdx = idx;
    const keyEnt = set.keys[idx]!;
    if (keyEnt.activeFrom > BigInt(slot)) { dropAll("key_inactive", `key becomes active at slot ${keyEnt.activeFrom}`); await this.balance(nowMs); return; }

    // 1. which markets may be served
    const servable: LoadedPolicy[] = [], stored = new Map<string, bigint>(), mineBy = new Map<string, PostRecLite>();
    policies.forEach((lp, i) => {
      const m = this.h.markets[lp.policy.market]!, info = value[i + 1];
      m.servable = false;
      const f = info?.owner.equals(this.o.programId) ? parseAnyFeed(info.data) : null;
      if (!f) return this.skip(lp.policy.market, "feed_mismatch", "feed account missing or not owned by the program", res);
      if (!f.set.equals(this.o.set)) return this.skip(lp.policy.market, "feed_mismatch", "feed belongs to another set", res);
      if (f.unitExp !== lp.policy.unitExp) return this.skip(lp.policy.market, "feed_mismatch", `on-chain unitExp ${f.unitExp} != policy ${lp.policy.unitExp}`, res);
      if (f.pending.kind === KIND.setPolicy) this.logOnce(`alert:setpolicy:${lp.policy.market}`, pfp("ALERT", { kind: "setpolicy_pending", market: lp.policy.market, proposed: f.pending.policy.toString("hex"), effectiveSlot: f.pending.effectiveSlot }));
      const bad = allowlistCheck(lp, f.policyHash);
      if (bad) return this.skip(lp.policy.market, "allowlist", bad, res);
      // the program of a feed of the first version limits no step
      if (!f.limited) return this.skip(lp.policy.market, "feed_mismatch", "not a feed of version 2", res);
      if (f.paused) return this.skip(lp.policy.market, "paused", "feed is paused", res);
      if (f.aggCount === 0n) this.first.add(lp.policy.market); else this.first.delete(lp.policy.market);
      const mine = f.posts[idx]!;
      m.onchainPostSlot = mine.gen === keyEnt.gen ? mine.postSlot.toString() : null;
      mineBy.set(lp.policy.market, mine);
      if (mine.gen === keyEnt.gen && mine.pubTime > 0n) stored.set(lp.policy.market, mine.pubTime);
      m.servable = true; servable.push(lp);
    });

    await this.resolvePending(mineBy, keyEnt.gen, nowMs);

    // 2. what they are worth
    const obsByMarket = new Map<string, MarketObs>(), entries: (PostEntry & { market: string })[] = [], dueInfo = new Map<string, string>();
    for (const lp of servable) {
      const p = lp.policy, m = this.h.markets[p.market]!, was = stored.get(p.market);
      if (this.pending.has(p.market)) { res.notDue.push(p.market); m.lastReason = "pending"; continue; }
      // the first price of a feed does not wait for a mean: nobody has a position yet, and opening needs the orders' price beside it
      const x = this.o.prices.mean(p.market) ?? (this.first.has(p.market) ? this.o.prices.last(p.market) : undefined), price = x && toUnits(x.px, p.unitExp);
      if (!x || price === undefined) { this.skip(p.market, "no_price", x ? "it cannot be said in the feed's unit" : "two providers do not say the same, or its pools do not agree, or the mean is not there yet", res); continue; }
      const half = (price * BigInt(Math.round(1e9 * ("high" in x ? (x.high - x.low) / 2 / x.px : 0)))) / 1_000_000_000n, cap = (price * set.params.confCapBps) / 10_000n, conf = half < cap ? half : cap, pubTime = postTime(x.at / 1000, this.behindSec, was);
      if (BigInt(Math.floor(this.now() / 1000 - this.behindSec)) - pubTime > set.params.maxAgeSecs - LANDING_SEC || (was !== undefined && pubTime < was)) { this.skip(p.market, "too_old", "the last price is too old for the program", res); continue; }
      m.lastValue = { price: price.toString(), conf: conf.toString(), pubTime: pubTime.toString(), atSec: nowSec };
      const due = isDue(p, price, this.lastPost.get(p.market), nowSec);
      if (!due.due) { res.notDue.push(p.market); m.lastReason = "not_due"; m.consecutiveFailures = 0; continue; }
      dueInfo.set(p.market, due.why);
      obsByMarket.set(p.market, { market: p.market, feed: p.feed, policyHash: lp.hashHex, unitExp: p.unitExp, sources: [{ kind: "pools", id: p.market, price: x.px, time: Math.floor(x.at / 1000), state: "fresh", used: true }], value: { price: price.toString(), conf: conf.toString(), pubTime: pubTime.toString(), policyTag: lp.tag } });
      entries.push({ market: p.market, feed: new PublicKey(p.feed), price, conf, pubTime, policyTag: lp.tag });
    }

    // 3. batches: by measured serialized size, at most 28 entries each
    const c: Ctx = { prog: this.o.programId, pusher: payer.publicKey, set: this.o.set, keyIdx: idx };
    const bh: Blockhash = this.o.live && entries.length ? await this.blockhash() : { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 0 };
    const batches = entries.length ? planBatches(entries, (b) => minPostSize(c, b, this.o.lut), Math.min(this.o.maxEntries ?? BATCH_MAX, BATCH_MAX)) : [];
    if (batches.length) {
      // a few at once; after a failed send no further one starts
      let next = 0, failed = false;
      const one = async (b: (typeof batches)[number]) => {
        const doc: BatchDoc = { v: 1, pusher: payer.publicKey.toBase58(), tickSec: nowSec, markets: b.map((e) => obsByMarket.get(e.market)!) };
        const digest = digestOf(doc);
        const built = buildPostTx(c, payer, b, digest, bh.blockhash, this.o.lut);
        const br: BatchResult = { markets: b.map((e) => e.market), entries: b.length, bytes: built.bytes, mode: built.mode, digest: digest.toString("hex"), dataHex: Buffer.from(built.tx.message.compiledInstructions[0]!.data).toString("hex") };
        res.batches.push(br);
        const list = b.map((e) => `${e.market}:${e.price}±${e.conf}`).join(" ");
        if (!this.o.live) { this.o.log(pfp("DRYRUN", { markets: br.markets.length, bytes: br.bytes, mode: br.mode, digest: br.digest.slice(0, 16), post: list, due: [...dueInfo].map(([m, w]) => `${m}=${w}`).join(",") })); return; }
        try {
          if (this.o.archiveDir) appendArchive(this.o.archiveDir, digest, doc);
          const sig = await conn.sendRawTransaction(built.tx.serialize(), { skipPreflight: true, maxRetries: 3 });
          br.sig = sig; res.sent++;
          this.o.log(pfp("POST", { markets: br.markets.length, bytes: br.bytes, mode: br.mode, digest: br.digest.slice(0, 16), sig: sig.slice(0, 12), post: list }));
          for (const e of b) { this.pending.set(e.market, { price: e.price, pubTime: e.pubTime, sig, sentMs: this.now(), sentSec: nowSec, ctxSlot: slot }); this.h.markets[e.market]!.lastReason = "sent"; }
        } catch (e) {
          this.h.txFailed++; this.h.consecutiveTxFailures++;
          const err = errText(e); this.failed(err);
          for (const m of br.markets) this.h.markets[m]!.consecutiveFailures++;
          this.o.log(pfp("FAIL", { stage: "post", consecutive: this.h.consecutiveTxFailures, markets: br.markets.join(","), err }));
          failed = true; // the next tick builds fresh values with a fresh blockhash
        }
      };
      const worker = async () => { while (!failed && next < batches.length) await one(batches[next++]!); };
      await Promise.all(Array.from({ length: Math.min(SEND_CONCURRENCY, batches.length) }, worker));
    }
    await this.balance(nowMs);
  }

  /** one read, or several of 100 keys; `slot` = the newest, so a later post slot is after every read */
  private async readAccounts(conn: PusherConn, keys: PublicKey[]) {
    const chunks: PublicKey[][] = [];
    for (let i = 0; i < keys.length; i += READ_KEYS) chunks.push(keys.slice(i, i + READ_KEYS));
    const got = await Promise.all(chunks.map((c) => conn.getMultipleAccountsInfoAndContext(c, "confirmed")));
    return { slot: Math.max(...got.map((g) => g.context.slot)), value: got.flatMap((g) => g.value) };
  }

  /**
   * Did the Posts sent on earlier ticks land? Read back from the feed: our key's record has a post slot after the state we sent from and a pubTime >= ours.
   * Not visible after landWaitMs: ask for the signature status once, to tell "failed" / "landed but the program skipped the entry" / "dropped".
   */
  private async resolvePending(mineBy: Map<string, PostRecLite>, gen: number, nowMs: number) {
    if (!this.pending.size) return;
    const landedSigs = new Set<string>(), status = new Map<string, Awaited<ReturnType<PusherConn["getSignatureStatuses"]>>["value"][0] | "error">();
    for (const [market, p] of [...this.pending]) {
      const mine = mineBy.get(market), m = this.h.markets[market]!;
      if (mine && mine.gen === gen && mine.postSlot > BigInt(p.ctxSlot) && mine.pubTime >= p.pubTime) {
        this.pending.delete(market);
        this.lastPost.set(market, { price: p.price, atSec: p.sentSec, slot: Number(mine.postSlot) });
        m.lastLandedSlot = Number(mine.postSlot); m.consecutiveFailures = 0; m.lastReason = "posted";
        if (!landedSigs.has(p.sig)) { landedSigs.add(p.sig); this.h.txLanded++; this.h.consecutiveTxFailures = 0; this.o.log(pfp("LAND", { sig: p.sig.slice(0, 12), slot: mine.postSlot, market })); }
        continue;
      }
      if (nowMs - p.sentMs < (this.o.landWaitMs ?? 10_000)) continue;
      this.pending.delete(market);
      if (!status.has(p.sig)) { try { status.set(p.sig, (await this.o.conn.getSignatureStatuses([p.sig])).value[0] ?? null); } catch { status.set(p.sig, "error"); } }
      const st = status.get(p.sig);
      if (st && st !== "error" && !st.err && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) {
        // the transaction landed but the program skipped this entry (EVT 164: conf cap, age, same slot, policy tag ...). Retry at the heartbeat, not every tick.
        m.skips.onchain_skip = (m.skips.onchain_skip ?? 0) + 1; m.lastReason = "onchain_skip";
        this.lastPost.set(market, { price: p.price, atSec: p.sentSec, slot: st.slot });
        this.logOnce(`alert:onchain:${market}`, pfp("ALERT", { kind: "entry_skipped_onchain", market, sig: p.sig.slice(0, 12), landedSlot: st.slot, storedPostSlot: mine?.postSlot }));
      } else {
        const err = st && st !== "error" && st.err ? "failed on chain" : st === "error" ? "status unavailable" : "not on chain (dropped or expired)";
        this.h.txFailed++; this.h.consecutiveTxFailures++; m.consecutiveFailures++; m.lastReason = "tx_failed"; this.failed(err);
        this.o.log(pfp("FAIL", { stage: "post", consecutive: this.h.consecutiveTxFailures, markets: market, sig: p.sig.slice(0, 12), err }));
      }
    }
  }

  private async balance(nowMs: number) {
    if (nowMs - this.lastBalanceMs < (this.o.balanceEveryMs ?? BALANCE_EVERY_MS)) return;
    this.lastBalanceMs = nowMs;
    try {
      const lamports = await this.o.conn.getBalance(this.o.payer.publicKey, "confirmed");
      this.h.payerLamports = lamports; this.h.payerLow = lamports < (this.o.lowBalanceLamports ?? 0.5 * LAMPORTS_PER_SOL);
      if (this.h.payerLow) this.logOnce("alert:balance", pfp("ALERT", { kind: "low_balance", sol: (lamports / LAMPORTS_PER_SOL).toFixed(4), pusher: this.o.payer.publicKey.toBase58() }));
    } catch (e) { this.o.log(pfp("FAIL", { stage: "balance", err: errText(e) })); }
  }

  /**
   * Tick loop: ticks never overlap and start at least tickMs apart.
   * With `tickPhaseMs` set, every tick (the first too) starts on the wall clock at a multiple of tickMs plus the phase: pushers with different phases (key i: 2 s * i) then post
   * in a fixed order, so the k-th key's post lands inside the set's age window of the earlier ones. A tick that overruns its slot skips to the next slot (no catch-up burst).
   */
  async run(): Promise<void> {
    const every = this.o.tickMs ?? 2_000;
    if (this.o.tickPhaseMs === undefined) {
      while (!this.stopped) {
        const t0 = this.now();
        await this.tick();
        const wait = every - (this.now() - t0);
        if (wait > 0 && !this.stopped) await this.sleep(wait);
      }
    } else {
      const phase = ((this.o.tickPhaseMs % every) + every) % every;
      const slotAtOrAfter = (t: number) => Math.ceil((t - phase) / every) * every + phase;
      let last = -Infinity;
      while (!this.stopped) {
        if (this.now() < last - every) last = -Infinity; // the clock was set back: do not wait until it is there again
        const slot = slotAtOrAfter(Math.max(this.now(), last + 1));
        for (let w = slot - this.now(); w > 0 && w <= every && !this.stopped; w = slot - this.now()) await this.sleep(Math.min(w, 1_000)); // in 1 s steps so a stop signal is honoured at once
        if (this.stopped) break;
        last = slot;
        await this.tick();
      }
    }
    this.o.log(pfp("STOP", {}));
  }
}
