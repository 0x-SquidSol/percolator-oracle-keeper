/**
 * User-token feeds found while running (PFP_USER_FEEDS=1). The feed log (user-policy.ts) says which feeds exist; the chain decides which of them are real:
 * a memo is served only when the feed account it names is a PushFeed feed of the pinned set, with its unit, storing the hash of the policy the memo expands to.
 * Anyone can write a memo at the log address, so everything here is bounded and nothing a stranger sends can replace or drop an accepted feed.
 *
 * A feed is awake (pushed) while it was created or woken less than AWAKE_SEC ago, or an Active Core market reads it through an OracleAdapter
 * (`relayProgram` given: the rewritten Core, through a FeedRelay with source type 4).
 * A failed RPC call never changes an answer: cursors stay, pending work stays, accepted feeds stay, the last market answer stays.
 */
import * as fs from "node:fs";
import { PublicKey, type AccountInfo, type Commitment, type Finality } from "@solana/web3.js";
import { MAGIC, STATUS, ADAPTER_CFG_SIZE, AdapterOff } from "../vendor/percolator-cli/lean/constants.js";
import { deriveOracleAuth } from "../vendor/percolator-cli/lean/instructions.js";
import { parseMarket } from "../vendor/percolator-cli/lean/parsers.js";
import { parseMarket as parseMarket2, STATUS as STATUS2 } from "../rewrite/vendor/core2/index.js";
import { deriveRelayPda, parseRelayCfg, RELAY_CFG_SIZE, RELAY_VERSION, SOURCE_PUSH } from "../rewrite/vendor/companions/feedrelay.js";
import { deriveRoot, parseRoot, ROOT_SIZE } from "./client.ts";
import { parseAnyFeed } from "./feed.ts";
import { pfp, type Log } from "./log.ts";
import { loadPolicy, type LoadedPolicy } from "./policy.ts";
import { MAX_KEYS_PER_READ } from "./sources/pool.ts";
import { expandUserPolicy, FEED_LOG_SEED, feedEventsInMemo, parseFeedEvent, type FeedEvent } from "./user-policy.ts";

/** a feed nobody has opened a market on stays pushed this long after it was created or asked for again */
export const AWAKE_SEC = 3_600;
export const MARKET_CHECK_MS = 60_000;
/** most markets read in one check: anyone can point an adapter at a feed, so the rest wait for the next one */
export const MARKETS_PER_CHECK = 1_000;
/** a feed whose market a check no longer finds is still pushed for this many checks: one answer that leaves something out is not proof that a market is gone */
export const MISSES_ALLOWED = 10;
/** OracleAdapter has two config layouts: the hybrid one has 16 bytes more */
const ADAPTER_SIZES = [ADAPTER_CFG_SIZE, ADAPTER_CFG_SIZE + 16];
/** a feed dropped from a full `pending` may have been a real one: the log is read again from the start, at most this often; after a first reading too, once */
export const REWALK_SEC = 600;
/** and in any case this often: a node that leaves old entries out gives an answer that looks complete (accepted feeds are skipped, so this costs one call per 1,000 entries) */
export const REWALK_ALWAYS_SEC = 3_600;
/** most user feeds pushed at once (the registrar's capacity) */
export const USER_FEEDS_MAX = 200;
export const PAGE = 1_000;
/** memos whose feed account is not there yet: how many are remembered, for how long, and how many old ones are looked at again per poll */
export const PENDING_MAX = 1_000, PENDING_TTL_SEC = 900, RETRY_PER_POLL = 200;
/** wake memos waiting for their signer check, and checks (one getTransaction each) per poll */
export const WAKES_MAX = 500, WAKE_CHECKS_PER_POLL = 20;
const PAGES_PER_POLL = 20;

export const feedLogAddress = (program: PublicKey, set: PublicKey): PublicKey => PublicKey.findProgramAddressSync([Buffer.from(FEED_LOG_SEED), set.toBuffer()], program)[0];

export interface FeedConn {
  getSignaturesForAddress(address: PublicKey, o: { limit?: number; before?: string; until?: string }, commitment?: Finality): Promise<{ signature: string; err: unknown; memo: string | null; blockTime?: number | null }[]>;
  getTransaction(signature: string, o: { commitment: Finality; maxSupportedTransactionVersion: number }): Promise<{ meta?: { err: unknown } | null; transaction: { message: { staticAccountKeys: PublicKey[]; header: { numRequiredSignatures: number } } } } | null>;
  getMultipleAccountsInfo(keys: PublicKey[], commitment?: Commitment): Promise<(AccountInfo<Buffer> | null)[]>;
  getProgramAccounts(program: PublicKey, o: { commitment?: Commitment; filters?: { dataSize: number }[] }): Promise<readonly { pubkey: PublicKey; account: { data: Buffer } }[]>;
}
export interface UserFeedsOpts {
  conn: FeedConn; programId: PublicKey; set: PublicKey; /** OracleAdapter and Core program ids: what "a market uses it" means */ adapterProgram: PublicKey; coreProgram: PublicKey; /** the stack of the rewritten Core: markets are found by their relay, and `adapterProgram` is not asked */ relayProgram?: PublicKey;
  stateFile: string; log: Log; now?: () => number; marketsPerCheck?: number;
}

interface Accepted { event: FeedEvent; lp: LoadedPolicy; createdAt: number; wokenAt?: number }
interface Pending { event: FeedEvent; createdAt: number; seenAt: number; tries: number }
interface Wake { feed: string; sig: string; at: number }
interface Walk { head: string; before: string }
interface StateDoc { v: 1; program: string; set: string; cursor?: string; walk?: Walk; feeds: { event: FeedEvent; createdAt: number; wokenAt?: number }[]; pending: Pending[]; wakes: Wake[]; used: string[]; rewalk?: boolean; /** unix s the log is read from its start again */ nextWalkAt?: number }

const policyOf = (e: FeedEvent): LoadedPolicy => loadPolicy(expandUserPolicy(e), "<feed-log>");

export class UserFeeds {
  private accepted = new Map<string, Accepted>(); // by feed
  private pending = new Map<string, Pending>(); // by policy hash: a forged memo naming a real feed must not displace the real one
  private wakes = new Map<string, Wake>(); // by signature
  private cursor: string | undefined;
  private walk: Walk | undefined;
  private used = new Map<string, number>(); // feeds an Active market reads -> checks in a row that did not find it
  private live = new Set<string>(); // markets found Active in the last check: read first in the next one
  private turn = 0; private nextMarket = new Map<string, number>(); // whose turn it is: feeds with a live market, and the markets of each feed
  private auths = new Map<string, PublicKey>(); // adapter -> its oracle PDA: finding one costs ~0.4 ms, and strangers can make adapters
  private rewalk = false; private rewalkedAt = -Infinity; private nextWalkAt: number;
  private marketAtMs = -Infinity;
  private dirty = false;
  private readonly logAddress: PublicKey;
  constructor(private o: UserFeedsOpts) { this.logAddress = feedLogAddress(o.programId, o.set); this.nextWalkAt = this.nowSec() + REWALK_SEC; this.load(); }
  private nowSec() { return Math.floor((this.o.now ?? Date.now)() / 1000); }
  private fail(stage: string, e: unknown) { this.o.log(pfp("FAIL", { stage, err: String((e as Error)?.message ?? e).slice(0, 200) })); }

  /** A missing, torn or foreign state file = start over: the log is walked from the beginning again. */
  private load() {
    let d: StateDoc;
    try { d = JSON.parse(fs.readFileSync(this.o.stateFile, "utf8")) as StateDoc; } catch (e) { if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") this.fail("feedstate_read", e); return; }
    try {
      if (d.v !== 1 || d.program !== this.o.programId.toBase58() || d.set !== this.o.set.toBase58()) return;
      const feeds = d.feeds.map((f) => ({ ...f, lp: policyOf(f.event) }));
      const pending = d.pending.map((p) => [policyOf(p.event).hashHex, p] as const);
      for (const f of feeds) this.accepted.set(f.event.f, f);
      this.pending = new Map(pending); this.wakes = new Map(d.wakes.map((w) => [w.sig, w]));
      this.cursor = d.cursor; this.walk = d.walk; this.used = new Map(d.used.map((f) => [f, 0])); this.rewalk = !!d.rewalk;
      if (this.cursor && Number.isFinite(d.nextWalkAt)) this.nextWalkAt = Math.min(d.nextWalkAt!, this.nowSec() + REWALK_ALWAYS_SEC); // a restart does not put off a reading that is due
    } catch (e) { this.fail("feedstate_parse", e); }
  }
  private save() {
    if (!this.dirty) return;
    const d: StateDoc = {
      v: 1, program: this.o.programId.toBase58(), set: this.o.set.toBase58(), ...(this.cursor ? { cursor: this.cursor } : {}), ...(this.walk ? { walk: this.walk } : {}),
      feeds: [...this.accepted.values()].map(({ event, createdAt, wokenAt }) => ({ event, createdAt, ...(wokenAt !== undefined ? { wokenAt } : {}) })),
      pending: [...this.pending.values()], wakes: [...this.wakes.values()], used: [...this.used.keys()], ...(this.rewalk ? { rewalk: true } : {}), nextWalkAt: this.nextWalkAt,
    };
    try {
      const tmp = `${this.o.stateFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(d), { mode: 0o600 });
      fs.renameSync(tmp, this.o.stateFile);
      this.dirty = false;
    } catch (e) { this.fail("feedstate_write", e); }
  }

  /** one round: new log entries, feed accounts still unseen, wake signers, and (every MARKET_CHECK_MS) which feeds markets use. Never throws. */
  async poll(): Promise<void> {
    // accepted feeds are skipped by the walk, so a second one costs its pages and the unknown memos
    const now = this.nowSec();
    if (!this.walk && ((this.rewalk && now - this.rewalkedAt >= REWALK_SEC) || now >= this.nextWalkAt)) { this.rewalk = false; this.rewalkedAt = now; this.nextWalkAt = now + REWALK_ALWAYS_SEC; this.cursor = undefined; this.dirty = true; }
    try { await this.readLog(); } catch (e) { this.fail("feedlog", e); }
    try { await this.verify([...this.pending].filter(([, p]) => p.tries > 0).sort((a, b) => a[1].tries - b[1].tries).slice(0, RETRY_PER_POLL)); } catch (e) { this.fail("feedverify", e); }
    try { await this.checkWakes(); } catch (e) { this.fail("feedwake", e); }
    const t = (this.o.now ?? Date.now)();
    if (this.accepted.size && t - this.marketAtMs >= MARKET_CHECK_MS) try { await this.checkMarkets(); this.marketAtMs = t; } catch (e) { this.fail("feedmarkets", e); }
    this.save();
  }

  /** Newest-first pages back to the cursor (to the start on the first run). The cursor moves only when the whole walk is done and every page was checked. */
  private async readLog() {
    let before = this.walk?.before, head = this.walk?.head;
    for (let page = 0; page < PAGES_PER_POLL; page++) {
      const got = await this.o.conn.getSignaturesForAddress(this.logAddress, { limit: PAGE, ...(this.cursor ? { until: this.cursor } : {}), ...(before ? { before } : {}) }, "confirmed");
      head ??= got[0]?.signature;
      for (const s of got) if (!s.err) this.ingest(s.signature, s.memo, s.blockTime ?? this.nowSec());
      try { await this.verify([...this.pending].filter(([, p]) => p.tries === 0)); }
      finally { this.trim(); } // on a failed read the cursor has not moved, so anything trimmed is read again
      if (got.length < PAGE) { if (head && head !== this.cursor) { this.cursor = head; this.dirty = true; } if (this.walk) { this.walk = undefined; this.dirty = true; } return; }
      before = got[got.length - 1]!.signature;
      this.walk = { head: head!, before }; this.dirty = true;
    }
  }

  private ingest(sig: string, memo: string | null, at: number) {
    for (const ev of feedEventsInMemo(memo)) {
      if (ev.op === "wake") {
        // older than the awake window = nothing left to wake
        if (this.nowSec() - at < AWAKE_SEC && !this.wakes.has(sig)) { this.wakes.set(sig, { feed: ev.f, sig, at }); this.dirty = true; }
        continue;
      }
      let hash: string;
      try { hash = policyOf(ev).hashHex; } catch { continue; }
      // a repeated memo (anyone can copy one) never makes a feed younger than its first announcement
      const have = this.accepted.get(ev.f);
      if (have?.lp.hashHex === hash) { if (at < have.createdAt) { have.createdAt = at; this.dirty = true; } continue; }
      const p = this.pending.get(hash);
      if (p) { if (at < p.createdAt) { p.createdAt = at; this.dirty = true; } continue; }
      this.pending.set(hash, { event: parseFeedEvent(ev) as FeedEvent, createdAt: at, seenAt: this.nowSec(), tries: 0 });
      this.dirty = true;
    }
  }

  /** memory bound: the most-retried go first from `pending`, the oldest (unknown feeds before known) from `wakes` */
  private trim() {
    if (this.pending.size > PENDING_MAX) for (const [k] of [...this.pending].sort((a, b) => b[1].tries - a[1].tries || a[1].seenAt - b[1].seenAt).slice(0, this.pending.size - PENDING_MAX)) { this.pending.delete(k); this.rewalk = this.dirty = true; }
    if (this.wakes.size > WAKES_MAX) for (const w of [...this.wakes.values()].sort((a, b) => Number(this.accepted.has(a.feed)) - Number(this.accepted.has(b.feed)) || a.at - b.at).slice(0, this.wakes.size - WAKES_MAX)) { this.wakes.delete(w.sig); if (this.accepted.has(w.feed)) this.rewalk = this.dirty = true; }
  }

  /** the feed accounts of `items`, batched; accepted, refused for good, or (account not there yet) kept for later */
  private async verify(items: [string, Pending][]) {
    if (!items.length) return;
    let refused = 0, why = "";
    for (let i = 0; i < items.length; i += MAX_KEYS_PER_READ) {
      const chunk = items.slice(i, i + MAX_KEYS_PER_READ);
      const infos = await this.o.conn.getMultipleAccountsInfo(chunk.map(([, p]) => new PublicKey(p.event.f)), "confirmed");
      chunk.forEach(([hash, p], n) => {
        const info = infos[n];
        this.dirty = true;
        if (!info) {
          p.tries++;
          // waiting is for a node that lags behind the log: an announcement this old whose account was asked for twice has no feed
          const now = this.nowSec(); if (now - p.seenAt > PENDING_TTL_SEC || (p.tries > 1 && now - p.createdAt > PENDING_TTL_SEC)) this.pending.delete(hash);
          return;
        }
        this.pending.delete(hash);
        const lp = policyOf(p.event);
        const f = info.owner.equals(this.o.programId) ? parseAnyFeed(info.data) : null;
        const bad = !f ? "not a PushFeed feed account" : !f.set.equals(this.o.set) ? "feed of another set" : f.unitExp !== p.event.u ? "unitExp differs" : !f.policyHash.equals(lp.hash) ? "policy hash differs" : "";
        if (bad) { refused++; why = `${p.event.f}: ${bad}`; return; }
        const old = this.accepted.get(p.event.f);
        this.accepted.set(p.event.f, { event: p.event, lp, createdAt: p.createdAt, ...(old?.wokenAt !== undefined ? { wokenAt: old.wokenAt } : {}) });
        this.marketAtMs = -Infinity; // ask at once whether a market already uses it (a restart without state)
        this.o.log(pfp("FEED", { feed: p.event.f, market: lp.policy.market, mint: p.event.m, tier: p.event.t }));
      });
    }
    if (refused) this.o.log(pfp("REFUSE", { memos: refused, last: why }));
  }

  /** A wake counts only when the PushFeed root admin signed the transaction that carried it. */
  private async checkWakes() {
    const now = this.nowSec();
    for (const w of [...this.wakes.values()]) if (now - w.at >= AWAKE_SEC) { this.wakes.delete(w.sig); this.dirty = true; }
    const soon = (a: Accepted) => this.used.has(a.event.f) || now - Math.max(a.createdAt, a.wokenAt ?? 0) < AWAKE_SEC / 2;
    // anybody can write one: those of a feed that is awake anyway are not asked for, and of the others the newest and the oldest in turn, so that a crowd of new ones does not hide the real one
    const known = [...this.wakes.values()].filter((w) => this.accepted.has(w.feed) && !soon(this.accepted.get(w.feed)!)).sort((a, b) => b.at - a.at), todo: Wake[] = [];
    while (known.length && todo.length < WAKE_CHECKS_PER_POLL) { todo.push(known.shift()!); if (known.length) todo.push(known.pop()!); }
    if (!todo.length) return;
    const root = deriveRoot(this.o.programId)[0];
    const [info] = await this.o.conn.getMultipleAccountsInfo([root], "confirmed");
    if (!info || !info.owner.equals(this.o.programId) || info.data.length !== ROOT_SIZE) throw new Error("PushFeed root account missing");
    const admin = parseRoot(Buffer.from(info.data)).admin;
    for (const w of todo) {
      if (!this.wakes.has(w.sig)) continue;
      const a = this.accepted.get(w.feed)!;
      if (w.at <= (a.wokenAt ?? 0)) { this.wakes.delete(w.sig); this.dirty = true; continue; }
      const tx = await this.o.conn.getTransaction(w.sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
      if (!tx) continue; // not served yet: ask again next poll
      this.wakes.delete(w.sig); this.dirty = true;
      const m = tx.transaction.message;
      if (tx.meta?.err || !m.staticAccountKeys.slice(0, m.header.numRequiredSignatures).some((k) => k.equals(admin))) continue;
      a.wokenAt = w.at;
      this.o.log(pfp("WAKE", { feed: w.feed, market: a.lp.policy.market }));
    }
  }

  private authOf(adapter: PublicKey): PublicKey {
    const k = adapter.toBase58(); let a = this.auths.get(k);
    if (!a) this.auths.set(k, a = this.o.relayProgram ? deriveRelayPda(this.o.relayProgram, adapter)[0] : deriveOracleAuth(this.o.adapterProgram, adapter)[0]);
    return a;
  }

  /**
   * At most `max` markets, so that no feed's markets can crowd out another's: first one live market of each feed that had one in the last check (up to half of `max`),
   * then the others, one of each feed at a time, feeds without such a market first; each feed goes on where its last turn ended.
   */
  private marketsToRead(bound: { feed: string; market: PublicKey }[], max: number): string[] {
    const sets = new Map<string, Set<string>>(), out = new Set<string>();
    for (const b of bound) { const l = sets.get(b.feed) ?? new Set(); sets.set(b.feed, l.add(b.market.toBase58())); }
    const lists = new Map([...sets].map(([f, l]) => [f, [...l].sort()]));
    // every check starts further on, so with more feeds than a check reads each has its turn too
    const half = Math.ceil(max / 2), all = [...lists.keys()].sort(), start = all.length ? this.turn % all.length : 0, feeds = [...all.slice(start), ...all.slice(0, start)]; this.turn = start + half;
    const alive = new Map(feeds.flatMap((f) => { const k = lists.get(f)!.find((x) => this.live.has(x)); return k ? [[f, k] as const] : []; }));
    for (const k of [...alive.values()].slice(0, half)) out.add(k);
    for (const f of [...this.nextMarket.keys()]) if (!lists.has(f)) this.nextMarket.delete(f);
    for (const group of [feeds.filter((f) => !alive.has(f)), feeds.filter((f) => alive.has(f))]) {
      const left = new Map(group.map((f) => [f, lists.get(f)!.length]));
      while (left.size && out.size < max) for (const [f, n] of left) {
        if (out.size >= max) break;
        const l = lists.get(f)!, at = (this.nextMarket.get(f) ?? 0) % l.length;
        out.add(l[at]!); this.nextMarket.set(f, at + 1); if (n > 1) left.set(f, n - 1); else left.delete(f);
      }
    }
    return [...out];
  }

  /**
   * Feeds that an Active Core market reads: adapter configs of known feeds, then their markets (the market must name the adapter's PDA as its oracle). A market is read once
   * however many adapters name it, and at most MARKETS_PER_CHECK in one check; a feed with a market still unread keeps its last answer. A feed counts in either leg
   * (price or quote) and in either layout. Being wrong here only costs pushes or a sleeping feed: the price limits do not depend on it.
   */
  private async checkMarkets() {
    const { conn, adapterProgram, coreProgram } = this.o;
    const key = (b: Buffer, o: number) => new PublicKey(b.subarray(o, o + 32)), relay = this.o.relayProgram;
    // whole accounts (312 B or 352 B each): the repo allows partial reads only at reviewed sites (no-market-dataslice.test.ts)
    const all = (await Promise.all((relay ? [RELAY_CFG_SIZE] : ADAPTER_SIZES).map((dataSize) => conn.getProgramAccounts(relay ?? adapterProgram, { commitment: "confirmed", filters: [{ dataSize }] })))).flat();
    const bound = all.flatMap(({ pubkey, account: { data: d } }): { adapter: PublicKey; feed: string; market: PublicKey }[] => {
      if (relay) {
        let r: ReturnType<typeof parseRelayCfg>; try { r = parseRelayCfg(Buffer.from(d)); } catch { return []; }
        const feed = r.sourceAccount.toBase58();
        return r.version === RELAY_VERSION && r.sourceType === SOURCE_PUSH && r.percolator.equals(coreProgram) && r.sourceOwner.equals(this.o.programId) && this.accepted.has(feed) ? [{ adapter: pubkey, feed, market: r.market }] : [];
      }
      if (!ADAPTER_SIZES.includes(d.length) || d.readUInt32LE(0) !== MAGIC.ADAPTER || !key(d, AdapterOff.percProg).equals(coreProgram)) return [];
      return [...new Set([AdapterOff.feedAccount, AdapterOff.quoteFeed].map((o) => key(d, o).toBase58()))].filter((f) => this.accepted.has(f))
        .map((feed) => ({ adapter: pubkey, feed, market: key(d, AdapterOff.market) }));
    });
    // a few hundred new adapters at a time, so a flood of them never holds up a tick
    let fresh = 0; const known = new Set(bound.map((b) => b.adapter.toBase58()));
    for (const k of [...this.auths.keys()]) if (!known.has(k)) this.auths.delete(k);
    for (const b of bound) if (!this.auths.has(b.adapter.toBase58())) { this.authOf(b.adapter); if (++fresh % 200 === 0) await new Promise((res) => setImmediate(res)); }
    const byMarket = new Map<string, typeof bound>();
    for (const b of bound) { const k = b.market.toBase58(), l = byMarket.get(k); if (l) l.push(b); else byMarket.set(k, [b]); }
    const todo = this.marketsToRead(bound, this.o.marketsPerCheck ?? MARKETS_PER_CHECK);
    const used = new Set<string>(), live = new Set<string>();
    for (let i = 0; i < todo.length; i += MAX_KEYS_PER_READ) {
      const chunk = todo.slice(i, i + MAX_KEYS_PER_READ);
      const infos = await conn.getMultipleAccountsInfo(chunk.map((k) => new PublicKey(k)), "confirmed");
      chunk.forEach((k, n) => {
        const info = infos[n];
        if (!info || !info.owner.equals(coreProgram)) return;
        try {
          const m = relay ? parseMarket2(Buffer.from(info.data)) : parseMarket(Buffer.from(info.data)); if (m.status !== (relay ? STATUS2 : STATUS).ACTIVE) return;
          for (const b of byMarket.get(k)!) if (m.oracleAuth.equals(this.authOf(b.adapter))) { used.add(b.feed); live.add(k); }
        } catch { /* not a market */ }
      });
    }
    const read = new Set(todo), unread = new Set(bound.filter((b) => !read.has(b.market.toBase58())).map((b) => b.feed));
    this.live = live;
    // a feed with more markets than one check reads has missed once when all of them were read, not never
    const part = (f: string) => { if (!unread.has(f)) return 1; const l = new Set(bound.filter((b) => b.feed === f).map((b) => b.market.toBase58())); return [...l].filter((k) => read.has(k)).length / l.size; };
    const was = [...this.used.keys()].join(), next = new Map<string, number>([...used].map((f) => [f, 0]));
    for (const [f, misses] of this.used) if (!used.has(f)) { const n = part(f); if (misses < MISSES_ALLOWED) next.set(f, misses + n); }
    this.used = next; if ([...next.keys()].join() !== was) this.dirty = true;
  }

  /** the feeds to push now, most deserving first: markets, then the most recently created or asked for; at most USER_FEEDS_MAX */
  active(): LoadedPolicy[] {
    const now = this.nowSec(), last = (a: Accepted) => Math.max(a.createdAt, a.wokenAt ?? 0);
    return [...this.accepted.values()].filter((a) => this.used.has(a.event.f) || now - last(a) < AWAKE_SEC)
      .sort((a, b) => Number(this.used.has(b.event.f)) - Number(this.used.has(a.event.f)) || last(b) - last(a) || (a.event.f < b.event.f ? -1 : 1))
      .slice(0, USER_FEEDS_MAX).map((a) => a.lp);
  }
}

/**
 * File policies first (they win a feed both name); the pusher keys its state by market name, so a user feed whose name is taken gets the feed key appended.
 * Only the in-memory name changes: hash and tag stay those of the announced policy.
 */
export function mergePolicies(files: LoadedPolicy[], user: LoadedPolicy[]): LoadedPolicy[] {
  const out = [...files], names = new Set(files.map((l) => l.policy.market)), feeds = new Set(files.map((l) => l.policy.feed));
  for (const l of [...user].sort((a, b) => (a.policy.feed < b.policy.feed ? -1 : 1))) {
    if (feeds.has(l.policy.feed)) continue;
    const lp = names.has(l.policy.market) ? { ...l, policy: { ...l.policy, market: `${l.policy.market}.${l.policy.feed.slice(0, 8)}` } } : l;
    names.add(lp.policy.market); feeds.add(lp.policy.feed); out.push(lp);
  }
  return out;
}
