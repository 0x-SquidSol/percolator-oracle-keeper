/**
 * PushFeed pusher: one process = one key. Every tick it reads the set and its feeds, fetches the sources of every servable market, builds one value per
 * market, and posts the due markets in batched `Post` transactions. Nothing is shared with other pushers: any number of copies may run.
 * Log lines start with `PFP ` (see log.ts); the health file is written every tick.
 */
import { AddressLookupTableAccount, Keypair, PublicKey } from "@solana/web3.js";
import { appendArchive, digestOf, type BatchDoc } from "./archive.ts";
import { buildPostTx, minPostSize, planBatches, type Ctx, type TxMode } from "./batch.ts";
import { BATCH_MAX, KIND, SET_SIZE, parseSet, type PostEntry } from "./client.ts";
import { parseAnyFeed } from "./feed.ts";
import type { PusherConn } from "./endpoints.ts";
import { newMarketHealth, writeHealth, type HealthDoc } from "./health.ts";
import { pfp, type Log } from "./log.ts";
import { allowlistCheck, type LoadedPolicy } from "./policy.ts";
import type { MarketObs, SourceRecord } from "./pusher-types.ts";
import type { HubResult } from "./sources/index.ts";
import { computeValue, isDue, limitMove, readFeed, SLOTS_PER_MIN, type LastPost, type Seen, type SkipReason, QUIET_ALARM_SEC, QUIET_MAX_SEC } from "./value.ts";

export const LAMPORTS_PER_SOL = 1_000_000_000;
/** balance check cadence: a Post costs 5,000 lamports, so 1.5 SOL lasts months; one getBalance per 5 min keeps the shared devnet RPC budget for Posts */
export const BALANCE_EVERY_MS = 300_000;
/** a blockhash is valid ~150 slots (~60 s): while the fetch is failing / backing off, one fetched less than this ago is reused so a Post still goes out */
export const BLOCKHASH_REUSE_MS = 40_000;
/** Posts of one tick on the wire at once (200 feeds = 8 batches) */
export const SEND_CONCURRENCY = 4;
/** a last price that the history did not give is asked for again after this long */
export const LOOKUP_AGAIN_MS = 15_000;
/** getMultipleAccounts takes at most 100 keys */
const READ_KEYS = 100;
export const BLOCKHASH_BACKOFF_BASE_MS = 2_000, BLOCKHASH_BACKOFF_MAX_MS = 30_000;
export interface Hub { fetch(policies: LoadedPolicy["policy"][]): Promise<HubResult> }
export interface PusherOpts {
  conn: PusherConn; programId: PublicKey; set: PublicKey; payer: Keypair; policies: LoadedPolicy[]; hub: Hub; live: boolean; log: Log;
  tickMs?: number; tickPhaseMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void>; random?: () => number;
  /** the price of a feed's aggregation number `count`, written at `slot`, from the chain's history (last-price.ts); undefined or a throw = asked again later */
  history?: (feed: PublicKey, slot: bigint, count: bigint) => Promise<bigint | undefined>;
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
  /** on-chain prices of the last minute, for the policy's move limit */
  private seen = new Map<string, Seen[]>();
  /** prices looked up in the chain's history after a pause, by feed: the number of the aggregation, and its price once found */
  private published = new Map<string, { count: bigint; price?: bigint; askAgainMs: number }>();
  private asking: Promise<void> | null = null;
  /** sent, not yet seen on chain: resolved from the account read at the start of a later tick (no per-tx status polling: the free RPC allows ~10 getSignatureStatuses per 10 s per IP) */
  private pending = new Map<string, PendingPost>();
  private h: HealthDoc;
  private lastLog = new Map<string, { text: string; atMs: number }>();
  private lastBalanceMs = -Infinity;
  private kindState = new Map<string, boolean>(); /** since when a market has no price at all, and Jupiter has none for it */ private noJup = new Map<string, number>();
  private stopped = false;
  private ticking = false;
  private nextPolicies: LoadedPolicy[] | null = null;
  private bh: { v: Blockhash; atMs: number } | null = null;
  private bhFails = 0; private bhRetryAt = 0;
  constructor(private o: PusherOpts) {
    this.h = {
      startedAt: new Date((o.now ?? Date.now)()).toISOString(), at: "", pusher: o.payer.publicKey.toBase58(), keyIdx: null, dryRun: !o.live, tickMs: o.tickMs ?? 2_000, ticks: 0,
      payerLamports: null, payerLow: false, consecutiveTxFailures: 0, txLanded: 0, txFailed: 0, lastError: "", sourceKinds: {},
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
      throw new Error(`blockhash fetch backing off after ${this.bhFails} failure(s), next try in ${Math.ceil((this.bhRetryAt - t) / 1000)}s`);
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
  setLut(l: AddressLookupTableAccount | null) { this.o.lut = l; }
  stop() { this.stopped = true; }

  /** Replaces the markets served. During a tick the change waits for its end; a market that stays (same name and feed) keeps its state. */
  setPolicies(next: LoadedPolicy[]) { this.nextPolicies = next; if (!this.ticking) this.applyPolicies(); }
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
    const feeds = new Set(feedOf.values());
    for (const m of [this.seen, this.published]) for (const f of [...m.keys()]) if (!feeds.has(f)) m.delete(f);
    if (added.length || removed.length) this.o.log(pfp("POLICIES", { markets: next.length, added: added.join(","), removed: removed.join(",") }));
  }

  /** Reads the set; refuses (throws) when this key is not a live key of it. */
  async init(): Promise<void> {
    const { value } = await this.o.conn.getMultipleAccountsInfoAndContext([this.o.set], "confirmed");
    const info = value[0];
    if (!info || !info.owner.equals(this.o.programId) || info.data.length !== SET_SIZE) throw new Error(`refusing to start: ${this.o.set.toBase58()} is not a PushFeed set account owned by the program`);
    const s = parseSet(Buffer.from(info.data));
    const idx = s.keys.findIndex((k) => k.live && k.key.equals(this.o.payer.publicKey));
    if (idx < 0) throw new Error(`refusing to start: pusher key ${this.o.payer.publicKey.toBase58()} is not a live key in the set`);
    this.keyIdx = idx; this.h.keyIdx = idx;
    this.o.log(pfp("START", { pusher: this.o.payer.publicKey.toBase58(), keyIdx: idx, k: s.params.k, nLive: s.nLive, markets: this.o.policies.map((p) => p.policy.market).join(","), mode: this.o.live ? "live" : "dryrun" }));
  }

  private skip(market: string, reason: SkipReason | "rpc" | "onchain_skip", detail: string, res: TickResult) {
    const m = this.h.markets[market]!;
    m.skips[reason] = (m.skips[reason] ?? 0) + 1; m.lastReason = reason; m.consecutiveFailures++;
    res.skipped[market] = reason;
    this.logOnce(`skip:${market}:${reason}`, pfp("SKIP", { market, reason, detail }));
  }

  async tick(): Promise<TickResult> {
    const res: TickResult = { skipped: {}, notDue: [], batches: [], sent: 0 };
    const nowMs = this.now(), nowSec = Math.floor(nowMs / 1000);
    this.h.ticks++;
    this.applyPolicies();
    this.ticking = true;
    try { await this.tickInner(res, nowMs, nowSec); }
    catch (e) { res.error = (e as Error)?.message ?? String(e); this.h.lastError = res.error.slice(0, 300); this.logOnce("fail:tick", pfp("FAIL", { stage: "tick", err: this.h.lastError })); }
    finally { this.ticking = false; }
    this.h.at = new Date(this.now()).toISOString();
    writeHealth(this.o.healthFile, this.h);
    return res;
  }

  private async tickInner(res: TickResult, nowMs: number, nowSec0: number) {
    let nowSec = nowSec0;
    const { conn, policies, payer } = this.o;
    const feedKeys = policies.map((p) => new PublicKey(p.policy.feed));
    const { context, oldest, value } = await this.readAccounts(conn, [this.o.set, ...feedKeys]);
    const setInfo = value[0];
    if (!setInfo || !setInfo.owner.equals(this.o.programId) || setInfo.data.length !== SET_SIZE) throw new Error("set account missing or not owned by the program");
    const set = parseSet(Buffer.from(setInfo.data));
    const idx = set.keys.findIndex((k) => k.live && k.key.equals(payer.publicKey));
    const dropAll = (reason: SkipReason, detail: string) => { for (const p of policies) this.skip(p.policy.market, reason, detail, res); };
    if (idx < 0) { this.keyIdx = -1; this.h.keyIdx = null; this.logOnce("alert:key", pfp("ALERT", { kind: "key_not_live", pusher: payer.publicKey.toBase58() })); dropAll("key_inactive", "this key is not live in the set"); await this.balance(nowMs); return; }
    this.keyIdx = idx; this.h.keyIdx = idx;
    const keyEnt = set.keys[idx]!;
    if (keyEnt.activeFrom > BigInt(context.slot)) { dropAll("key_inactive", `key becomes active at slot ${keyEnt.activeFrom}`); await this.balance(nowMs); return; }

    // 1. which markets may be served
    const seenBefore = new Map(this.seen);
    const lost: { feed: string; slot: bigint; count: bigint }[] = [], servable: LoadedPolicy[] = [], stored = new Map<string, bigint>(), mineBy = new Map<string, PostRecLite>(), limitedHere = new Set<string>();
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
      // also while the feed is paused: the posts that tell its last price are still there then
      const ours = lp.policy.maxMovePerMinBps !== undefined && !f.limited; // a v2 feed is limited by the program: the pusher posts what it sees
      if (ours) limitedHere.add(lp.policy.market);
      const read = ours ? readFeed(this.seen.get(lp.policy.feed) ?? [], f, BigInt(Math.floor(nowMs / 400)), set, this.publishedOf(lp.policy.feed, f.aggCount)) : undefined;
      if (read) this.seen.set(lp.policy.feed, read.seen);
      if (read && f.price === 0n && f.aggCount > 0n && read.skip !== "old_read" && !read.seen.some((x) => x.agg === f.lastAggSlot && x.cleared === "exact")) lost.push({ feed: lp.policy.feed, slot: f.lastAggSlot, count: f.aggCount });
      if (f.paused) return this.skip(lp.policy.market, "paused", "feed is paused", res);
      if (read?.skip === "old_read") return this.skip(lp.policy.market, "old_read", `the node answered with a state from slot ${f.lastAggSlot}, long before one already seen`, res);
      const mine = f.posts[idx]!;
      m.onchainPostSlot = mine.gen === keyEnt.gen ? mine.postSlot.toString() : null;
      mineBy.set(lp.policy.market, mine);
      if (read?.skip === "no_base") return this.skip(lp.policy.market, "no_base", "a pause cleared the price and this pusher does not know what it was: it is looked up in the chain's history", res);
      if (mine.gen === keyEnt.gen && mine.pubTime > 0n) stored.set(lp.policy.market, mine.pubTime);
      m.servable = true; servable.push(lp);
    });

    this.lookUp(lost, nowMs);
    await this.resolvePending(mineBy, keyEnt.gen, nowMs);

    // 2. sources and values
    const obsByMarket = new Map<string, MarketObs>(), entries: (PostEntry & { market: string })[] = [], limited = new Set<string>(), dueInfo = new Map<string, string>();
    if (servable.length) {
      const hub = await this.o.hub.fetch(servable.map((l) => l.policy));
      nowSec = Math.floor(this.now() / 1000); // the fetch can be slow (free RPC pacing): values and ages are judged at the time the sources answered
      for (const [kind, st] of hub.kinds) {
        const prev = this.kindState.get(kind);
        this.h.sourceKinds[kind] = { ok: st.ok, ...(st.err ? { err: st.err.slice(0, 200) } : {}) };
        if (prev !== st.ok) this.o.log(pfp("SOURCE", { kind, ok: st.ok, err: st.err }));
        this.kindState.set(kind, st.ok);
      }
      for (const lp of servable) {
        const p = lp.policy, m = this.h.markets[p.market]!;
        if (this.pending.has(p.market)) { res.notDue.push(p.market); m.lastReason = "pending"; continue; }
        const v = computeValue(p, hub.obs.get(p.market) ?? [], nowSec, { confCapBps: set.params.confCapBps, maxAgeSecs: set.params.maxAgeSecs, ...(stored.has(p.market) ? { storedPubTime: stored.get(p.market)! } : {}) });
        m.sourcesTotal = p.sources.length; m.sourcesFresh = v.all.filter((x) => x.state === "fresh").length;
        const jup = v.all.find((x) => x.kind === "jupiter-v3"), quiet = jup && jup.state !== "fresh" ? (jup.time ? nowSec - jup.time : -1) : 0; m.quietSec = quiet; // -1: it never answered, or says it has no price
        if (quiet > QUIET_ALARM_SEC) this.logOnce(`alert:quiet:${p.market}`, pfp("ALERT", { kind: "jupiter_silent", market: p.market, minutes: Math.floor(quiet / 60), stopsAfter: `${QUIET_MAX_SEC / 60} min` }));
        if (!v.ok && quiet === -1) { /* (after a restart, or it does not know the token: there is no last price to go on with) */ const since = this.noJup.get(p.market) ?? nowSec; this.noJup.set(p.market, since); if (nowSec - since > QUIET_ALARM_SEC) this.logOnce(`alert:quiet:${p.market}`, pfp("ALERT", { kind: "jupiter_silent", market: p.market, minutes: Math.floor((nowSec - since) / 60), stopsAfter: "nothing is published" })); } else this.noJup.delete(p.market);
        if (!v.ok) { this.skip(p.market, v.reason, v.detail, res); continue; }
        let { price, conf } = v;
        if (p.maxMovePerMinBps !== undefined && limitedHere.has(p.market)) {
          limited.add(p.market);
          price = limitMove(v.price, this.seen.get(p.feed) ?? [], BigInt(context.slot), p.maxMovePerMinBps);
          if (price !== v.price) {
            const cap = (set.params.confCapBps * price) / 10_000n; if (conf > cap) conf = cap; // the program would skip a wider conf
            this.logOnce(`alert:move:${p.market}`, pfp("ALERT", { kind: "move_limited", market: p.market }));
          }
        }
        m.lastValue = { price: price.toString(), conf: conf.toString(), pubTime: v.pubTime.toString(), atSec: nowSec };
        const due = isDue(p, price, this.lastPost.get(p.market), nowSec);
        if (!due.due) { res.notDue.push(p.market); m.lastReason = "not_due"; m.consecutiveFailures = 0; continue; }
        dueInfo.set(p.market, due.why);
        const srcRecs: SourceRecord[] = v.all.map((x) => ({ kind: x.kind, id: x.id, price: x.price ?? null, time: x.time ?? null, state: x.state, used: x.state === "fresh" || x.state === "quiet", ...(x.err ? { err: x.err.slice(0, 120) } : {}) }));
        obsByMarket.set(p.market, { market: p.market, feed: p.feed, policyHash: lp.hashHex, unitExp: p.unitExp, sources: srcRecs, value: { price: price.toString(), conf: conf.toString(), pubTime: v.pubTime.toString(), policyTag: lp.tag } });
        entries.push({ market: p.market, feed: new PublicKey(p.feed), price, conf, pubTime: v.pubTime, policyTag: lp.tag });
      }
    }

    // 3. batches: by measured serialized size, at most 28 entries each
    const c: Ctx = { prog: this.o.programId, pusher: payer.publicKey, set: this.o.set, keyIdx: idx };
    const bh: Blockhash = this.o.live && entries.length ? await this.blockhash() : { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 0 };
    // a transaction lands only with a recent blockhash, so a read far behind it is an old one, also for a pusher that has just started and remembers nothing to tell by
    if (bh.slot !== undefined && oldest + Number(SLOTS_PER_MIN) < bh.slot) {
      this.seen = seenBefore;
      for (const m of limited) if (entries.some((e) => e.market === m)) this.skip(m, "old_read", `the feeds were read at slot ${oldest}, the blockhash is from slot ${bh.slot}`, res);
      entries.splice(0, entries.length, ...entries.filter((e) => !limited.has(e.market)));
    }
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
          for (const e of b) { this.pending.set(e.market, { price: e.price, pubTime: e.pubTime, sig, sentMs: this.now(), sentSec: nowSec, ctxSlot: context.slot }); this.h.markets[e.market]!.lastReason = "sent"; }
        } catch (e) {
          this.h.txFailed++; this.h.consecutiveTxFailures++;
          const err = ((e as Error)?.message ?? String(e)).slice(0, 300); this.h.lastError = err;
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

  private publishedOf(feed: string, count: bigint): bigint | undefined { const p = this.published.get(feed); return p?.count === count ? p.price : undefined; }
  /** look up what the feeds published last, one after the other in the background: a tick never waits for it, the next one uses what was found */
  private lookUp(lost: { feed: string; slot: bigint; count: bigint }[], nowMs: number) {
    const history = this.o.history; if (!history || this.asking) return;
    const todo = lost.filter((x) => { const p = this.published.get(x.feed); return !p || p.count !== x.count || (p.price === undefined && nowMs >= p.askAgainMs); }); if (!todo.length) return;
    this.asking = (async () => {
      for (const x of todo) {
        let price: bigint | undefined, err: string | undefined;
        try { price = await history(new PublicKey(x.feed), x.slot, x.count); } catch (e) { err = ((e as Error)?.message ?? String(e)).slice(0, 160); }
        this.published.set(x.feed, { count: x.count, ...(price !== undefined ? { price } : {}), askAgainMs: this.now() + LOOKUP_AGAIN_MS });
        this.o.log(pfp("LASTPRICE", { feed: x.feed, slot: x.slot, count: x.count, price: price ?? "unknown", ...(err ? { err } : {}) }));
      }
    })().finally(() => { this.asking = null; });
  }

  /** one read, or several of 100 keys; `slot` = the newest, so a later post slot is after every read */
  private async readAccounts(conn: PusherConn, keys: PublicKey[]) {
    const chunks: PublicKey[][] = [];
    for (let i = 0; i < keys.length; i += READ_KEYS) chunks.push(keys.slice(i, i + READ_KEYS));
    const got = await Promise.all(chunks.map((c) => conn.getMultipleAccountsInfoAndContext(c, "confirmed")));
    return { context: { slot: Math.max(...got.map((g) => g.context.slot)) }, oldest: Math.min(...got.map((g) => g.context.slot)), value: got.flatMap((g) => g.value) };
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
        const err = st && st !== "error" && st.err ? `failed: ${JSON.stringify(st.err)}` : st === "error" ? "status unavailable" : "not on chain (dropped or expired)";
        this.h.txFailed++; this.h.consecutiveTxFailures++; m.consecutiveFailures++; m.lastReason = "tx_failed"; this.h.lastError = err;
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
    } catch (e) { this.o.log(pfp("FAIL", { stage: "balance", err: ((e as Error)?.message ?? "").slice(0, 120) })); }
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
