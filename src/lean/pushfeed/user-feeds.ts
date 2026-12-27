/**
 * User-token feeds found while running (PFP_USER_FEEDS=1). The feed log (user-policy.ts) says which feeds exist; the chain decides which of them are real:
 * a memo is served only when the feed account it names is a PushFeed feed of the pinned set, with its unit, storing the hash of the policy the memo expands to.
 * Anyone can write a memo at the log address, so everything here is bounded and nothing a stranger sends can replace or drop an accepted feed.
 *
 * A feed is awake while it was created or woken less than AWAKE_SEC ago, or an Active Core market reads it through an OracleAdapter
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
import { parseAnyFeed, V2_SIZE } from "./feed.ts";
import { accountsOf, DEAREST } from "../price/index.ts";
import { marketOf } from "../price/market.ts";
import { errText, pfp, Said, type Log } from "./log.ts";
import { Places, type Most } from "./places.ts";
import { loadPolicy, type LoadedPolicy } from "./policy.ts";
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
/** most user feeds pushed at once when nobody says otherwise (the registrar's capacity) */
export const USER_FEEDS_MAX = 200;
export const PAGE = 1_000;
/** getMultipleAccounts takes at most this many keys in one call */
const MAX_KEYS_PER_READ = 100;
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
  stateFile: string; /** a second place for a copy of it, once an hour */ copyFile?: string; log: Log; now?: () => number; marketsPerCheck?: number;
  /** how many tokens have a place, and how many accounts a look at all of them may need (price/index.ts, `carries`) */ most?: Most;
  /** feeds that always have one, whatever becomes of them: the launch markets */ first?: string[];
  /** has this pool steps so fine that its depth takes many accounts (price/index.ts, `fine`)? undefined = nobody knows yet */ fine?: (pool: string) => boolean | undefined;
}
/** who is served, and whether one more could be: what the create page asks before anybody pays */
export interface Served { served: LoadedPolicy[]; /** awake, but without a place: no price service */ waiting: string[]; doc: { room: boolean; max: number; taken: number; accounts: { max: number; taken: number }; served: string[]; waiting: string[] } }

interface Accepted { event: FeedEvent; lp: LoadedPolicy; createdAt: number; wokenAt?: number; /** awake again from here on, after a sleep */ since?: number; slept?: boolean }
/** what the checks found of a feed that an Active market reads: checks in a row that did not find one, that found no position in it, and from when there was one (0 = none) */
interface Used { misses: number; flat: number; pos: number }
interface Pending { event: FeedEvent; createdAt: number; seenAt: number; tries: number }
interface Wake { feed: string; sig: string; at: number }
interface Walk { head: string; before: string }
interface StateDoc { v: 1; /** unix s when it was written */ at?: number; program: string; set: string; cursor?: string; walk?: Walk; feeds: { event: FeedEvent; createdAt: number; wokenAt?: number; since?: number; slept?: boolean }[]; pending: Pending[]; wakes: Wake[]; used: string[]; /** who has a place now: the orders feed serves these and nobody else */ served: string[]; /** the same in the order in which they got their places: the list. A file of a robot from before has none */ places?: string[]; rewalk?: boolean; /** unix s the log is read from its start again */ nextWalkAt?: number }

/** this robot has no list of who has a place and may not make one: it does not start */
export class NoList extends Said {}
/** so old may the copy in the second place become */
const COPY_EVERY_MS = 3_600_000;
const readDoc = <T,>(file: string): T => JSON.parse(fs.readFileSync(file, "utf8")) as T;
const policyOf = (e: FeedEvent): LoadedPolicy => loadPolicy(expandUserPolicy(e), "<feed-log>");

export class UserFeeds {
  private accepted = new Map<string, Accepted>(); // by feed
  private pending = new Map<string, Pending>(); // by policy hash: a forged memo naming a real feed must not displace the real one
  private wakes = new Map<string, Wake>(); // by signature
  private cursor: string | undefined;
  private walk: Walk | undefined;
  private used = new Map<string, Used>(); // feeds an Active market reads
  private quiet = new Map<string, number>(); // markets, and in how many readings in a row they were not Active
  private lastFeed: string | undefined; private lastMarket = new Map<string, string>(); // whose turn it was last, and which market of each feed
  private auths = new Map<string, PublicKey>(); // adapter -> its oracle PDA: finding one costs ~0.4 ms, and strangers can make adapters
  private rewalk = false; private rewalkedAt = -Infinity; private nextWalkAt: number;
  private marketAtMs = -Infinity;
  private dirty = false; private copyAt = 0;
  private seats: Places; // who has a place
  private listed = false; // it has its list
  private readonly logAddress: PublicKey;
  constructor(private o: UserFeedsOpts) {
    const { most = { tokens: USER_FEEDS_MAX, accounts: Infinity }, first = [], fine = () => false } = o;
    this.seats = new Places({ most, first, cost: (f) => { const a = this.accepted.get(f), m = a && marketOf(a.lp.policy.market, a.lp.policy); return a && (m ? [accountsOf(m, (p) => fine(p) === true), accountsOf(m, (p) => fine(p) !== false)] : [0, 0]); } }, DEAREST);
    this.logAddress = feedLogAddress(o.programId, o.set); this.nextWalkAt = this.nowSec() + REWALK_SEC; this.load();
  }
  private nowSec() { return Math.floor((this.o.now ?? Date.now)() / 1000); }
  private fail(stage: string, e: unknown) { this.o.log(pfp("FAIL", { stage, err: errText(e) })); }

  /** A missing, torn or foreign state file = no store */
  private load(file = this.o.stateFile) {
    let d: StateDoc;
    try { d = readDoc(file); } catch (e) { if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") this.fail("feedstate_read", e); return; }
    try {
      if (d.v !== 1 || d.program !== this.o.programId.toBase58() || d.set !== this.o.set.toBase58()) return;
      const feeds = d.feeds.map((f) => ({ ...f, lp: policyOf(f.event) }));
      const pending = d.pending.map((p) => [policyOf(p.event).hashHex, p] as const);
      for (const f of feeds) this.accepted.set(f.event.f, f);
      this.pending = new Map(pending); this.wakes = new Map(d.wakes.map((w) => [w.sig, w]));
      this.cursor = d.cursor; this.walk = d.walk; this.used = new Map(d.used.map((f) => [f, { misses: 0, flat: 0, pos: 0 }])); this.rewalk = !!d.rewalk;
      if (d.places) { this.seats.held = d.places.filter((f) => this.accepted.has(f)); this.listed = true; }
      if (this.cursor && Number.isFinite(d.nextWalkAt)) this.nextWalkAt = Math.min(d.nextWalkAt!, this.nowSec() + REWALK_ALWAYS_SEC); // a restart does not put off a reading that is due
    } catch (e) { this.fail("feedstate_parse", e); }
  }
  private save() {
    if (!this.dirty) return;
    const d: StateDoc = {
      v: 1, at: this.nowSec(), program: this.o.programId.toBase58(), set: this.o.set.toBase58(), ...(this.cursor ? { cursor: this.cursor } : {}), ...(this.walk ? { walk: this.walk } : {}),
      feeds: [...this.accepted.values()].map(({ event, createdAt, wokenAt, since, slept }) => ({ event, createdAt, ...(wokenAt !== undefined ? { wokenAt } : {}), ...(since !== undefined ? { since } : {}), ...(slept ? { slept } : {}) })),
      pending: [...this.pending.values()], wakes: [...this.wakes.values()], used: [...this.used.keys()], served: this.places().doc.served, places: this.seats.held, ...(this.rewalk ? { rewalk: true } : {}), nextWalkAt: this.nextWalkAt,
    };
    try {
      this.write(this.o.stateFile, d); this.dirty = false;
      this.write(`${this.o.stateFile}.copy`, d); // beside it, for the operator: the robot itself never reads it
    } catch (e) { this.fail("feedstate_write", e); }
  }
  private write(file: string, d: StateDoc) { const tmp = `${file}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(d), { mode: 0o600, flush: true }); fs.renameSync(tmp, file); }
  /** the copy in the second place, when the one that lies there is an hour old; looked at once a minute */
  private copy() {
    const { copyFile, stateFile } = this.o; if (!copyFile || this.nowSec() < this.copyAt) return; this.copyAt = this.nowSec() + 60;
    try { if (Date.now() - (fs.statSync(copyFile, { throwIfNoEntry: false })?.mtimeMs ?? 0) < COPY_EVERY_MS) return; fs.copyFileSync(stateFile, `${copyFile}.tmp`); fs.renameSync(`${copyFile}.tmp`, copyFile); } catch (e) { this.fail("feedstate_copy", e); }
  }

  /** The whole log, checked against the feeds that the program has: only the root admin makes one, so nobody else can add to them. Two different questions to the node: what one answer leaves out is seen in the other */
  private async whole() {
    // the feeds first: one that is made meanwhile is not missing
    const there = (await this.o.conn.getProgramAccounts(this.o.programId, { commitment: "confirmed", filters: [{ dataSize: V2_SIZE }] })).filter((a) => parseAnyFeed(a.account.data)?.set.equals(this.o.set));
    this.cursor = this.walk = undefined; do await this.readLog(); while (this.walk);
    const missing = there.filter((a) => !this.accepted.has(a.pubkey.toBase58())).length; if (missing) throw new NoList(`${missing} of ${there.length} feeds of this set are not in the log that the node gave`);
  }
  /** These have a place, and nobody else. As with a store each of them counts as used by a market until eleven checks in a row have found none */
  private hold(list: string[]) { this.seats.held = list; this.used = new Map(list.map((f) => [f, { misses: 0, flat: 0, pos: 0 }])); this.listed = this.dirty = true; }
  /**
   * Before the first poll. With its list the robot goes on where it was. Without one it does not work out who had a place. Only while everything in the log takes less than half of the tokens and accounts all of it gets one, as on the first day.
   * Otherwise it does not start (`NoList`), nothing is written, and the operator gives it a list: `take`.
   */
  async start(): Promise<void> {
    if (this.listed) return;
    await this.whole(); const all = [...this.accepted.values()].sort((a, b) => a.createdAt - b.createdAt).map((a) => a.event.f);
    if (this.o.most && !this.seats.half(all)) throw new NoList(`no list of who has a place, and the ${all.length} tokens in the log may take half of the places or more. Give it one: --list FILE`);
    this.hold(all); this.o.log(pfp("LIST", { from: "the log", places: all.length }));
  }
  /**
   * The operator's list for a robot that has none: a copy of a store (this robot's or another's), or the public file of another robot. What came after it is in the log and waits, those with positions first; what is free is given out at once. Returns what was taken and who is left without.
   */
  async take(file: string): Promise<Record<string, unknown>> {
    if (this.listed) throw new Said("this robot has a store with a list and takes no other");
    let d: Partial<StateDoc> & { tokens?: { served?: string[] } }; try { d = readDoc(file); } catch { throw new Said(`${file} cannot be read`); }
    const list = d.places ?? (d.feeds ? d.used : d.tokens?.served); if (!Array.isArray(list) || !list.length) throw new Said(`${file} has no list in it`);
    if (d.feeds) this.load(file); this.listed = false; await this.whole();
    const strange = list.filter((f) => !this.accepted.has(f)).length; if (strange) throw new Said(`${strange} of the ${list.length} on the list are not in the log of this set`);
    this.hold([...list]); const on = new Set(this.places().doc.served), out = list.filter((f) => !on.has(f)).length; if (out) { this.listed = false; throw new Said(`${out} of the ${list.length} on the list do not fit`); }
    await this.poll(); if (this.dirty) throw new Said("the list could not be written"); const { doc } = this.places(), pos = (l: string[]) => l.filter((f) => this.used.get(f)?.pos);
    return { from: d.feeds ? "a copy of a store" : "another robot's public file", file, lastChange: !Number.isFinite(d.at) ? "?" : new Date(d.at! * 1000).toISOString(), places: list.length, gotAFreePlace: doc.served.filter((f) => !on.has(f)).join(), leftWithout: doc.waiting.join(), ofThemWithPositions: this.marketAtMs === -Infinity ? "not known, the markets could not be read" : pos(doc.waiting).join() };
  }

  /** one round: new log entries, feed accounts still unseen, wake signers, and (every MARKET_CHECK_MS) which feeds markets use. Never throws. */
  async poll(): Promise<void> {
    // accepted feeds are skipped by the walk, so a second one costs its pages and the unknown memos
    const now = this.nowSec();
    if (!this.walk && ((this.rewalk && now - this.rewalkedAt >= REWALK_SEC) || now >= this.nextWalkAt)) { this.rewalk = false; this.rewalkedAt = now; this.nextWalkAt = now + REWALK_ALWAYS_SEC; this.cursor = undefined; this.dirty = true; }
    try { await this.readLog(); } catch (e) { this.fail("feedlog", e); }
    try { await this.verify([...this.pending].filter(([, p]) => p.tries > 0).sort((a, b) => a[1].tries - b[1].tries).slice(0, RETRY_PER_POLL)); } catch (e) { this.fail("feedverify", e); }
    try { await this.checkWakes(); } catch (e) { this.fail("feedwake", e); }
    const t = (this.o.now ?? Date.now)(), sec = Math.floor(t / 1000); let checked = false;
    // who has a place and is no longer awake is looked at now, so that the place is free soon
    if (this.accepted.size && (t - this.marketAtMs >= MARKET_CHECK_MS || this.seats.held.some((f) => !this.o.first?.includes(f) && !this.awake(this.accepted.get(f)!, sec)))) try { await this.checkMarkets(); this.marketAtMs = t; checked = true; } catch (e) { this.fail("feedmarkets", e); }
    this.sleepers();
    // a place is taken back only after a look that found nobody: while the markets cannot be read nobody loses one
    const text = () => this.seats.held.join(), was = text(), has = new Set(this.seats.held);
    this.seats.give([...this.accepted.values()].filter((a) => this.awake(a, sec) || (!checked && has.has(a.event.f))).map((a) => ({ f: a.event.f, pos: !!this.used.get(a.event.f)?.pos, since: a.since ?? a.createdAt }))); if (text() !== was) this.dirty = true;
    this.save(); this.copy();
  }
  private awake(a: Accepted, now = this.nowSec()): boolean { return this.used.has(a.event.f) || now - Math.max(a.createdAt, a.wokenAt ?? 0) < AWAKE_SEC; }
  /** who wakes after a sleep starts at the back: an old feed that was put away does not come before those that are served meanwhile */
  private sleepers() {
    if (this.marketAtMs === -Infinity) return; // (whether markets use them has not been read)
    const now = this.nowSec();
    for (const a of this.accepted.values()) if (!this.awake(a)) { if (!a.slept) a.slept = this.dirty = true; } else if (a.slept) { a.since = now - (a.wokenAt ?? 0) < AWAKE_SEC ? a.wokenAt! : now; delete a.slept; this.dirty = true; }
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
        this.accepted.set(p.event.f, { ...old, event: p.event, lp, createdAt: p.createdAt });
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
    if (!info || !info.owner.equals(this.o.programId) || info.data.length !== ROOT_SIZE) throw new Said("PushFeed root account missing");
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

  /** At most `max` markets, one of each feed at a time. It goes on after the feed, and in a feed after the market, that was read last: by name, so that nobody is passed over when others come or go */
  private inTurn(bound: { feed: string; market: PublicKey }[], max: number): string[] {
    const sets = new Map<string, Set<string>>(), out = new Set<string>(), after = (l: Iterable<string>, last = "") => { const s = [...l].sort(), i = s.findIndex((x) => x > last); return i > 0 ? [...s.slice(i), ...s.slice(0, i)] : s; };
    for (const b of bound) { const l = sets.get(b.feed) ?? new Set(); sets.set(b.feed, l.add(b.market.toBase58())); }
    for (const f of [...this.lastMarket.keys()]) if (!sets.has(f)) this.lastMarket.delete(f);
    const all = after(sets.keys(), this.lastFeed), lists = new Map(all.map((f) => [f, after(sets.get(f)!, this.lastMarket.get(f))])); this.lastFeed = all[Math.min(max, all.length) - 1];
    for (let n = 0, left = all; left.length && out.size < max; n++) { left = left.filter((f) => lists.get(f)!.length > n); for (const f of left) if (out.size < max) { const k = lists.get(f)![n]!; out.add(k); this.lastMarket.set(f, k); } }
    return [...out];
  }

  /**
   * Feeds that an Active Core market reads: adapter configs of known feeds, then their markets (the market must name the adapter's PDA as its oracle). A market is read once
   * however many adapters name it. A feed counts in either leg (price or quote) and in either layout.
   *
   * The markets of the feeds that are awake or have a place come first, those that have a place before the rest, and ALL of them, in every check: whoever has positions is seen whatever others make, for the same token or for another one.
   * Only a market that was not Active in ten readings in a row (it was closed for good) is not among them. Those, and the markets of feeds that sleep, share what is left of MARKETS_PER_CHECK, at least half of it, in turn.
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
    for (const k of [...this.quiet.keys()]) if (!byMarket.has(k)) this.quiet.delete(k);
    const { served } = this.places().doc, placed = new Set(served), max = this.o.marketsPerCheck ?? MARKETS_PER_CHECK, own = bound.filter((b) => (placed.has(b.feed) || this.awake(this.accepted.get(b.feed)!)) && (this.quiet.get(b.market.toBase58()) ?? 0) < MISSES_ALLOWED);
    const first = new Set([...own.filter((b) => placed.has(b.feed)), ...own].map((b) => b.market.toBase58())), todo = [...first, ...this.inTurn(bound.filter((b) => !first.has(b.market.toBase58())), Math.max(Math.ceil(max / 2), max - first.size))];
    const used = new Set<string>(), held = new Set<string>();
    for (let i = 0; i < todo.length; i += MAX_KEYS_PER_READ) {
      const chunk = todo.slice(i, i + MAX_KEYS_PER_READ);
      let infos: (AccountInfo<Buffer> | null)[];
      // without those that come first nothing is known; without some of the others only these are not
      try { infos = await conn.getMultipleAccountsInfo(chunk.map((k) => new PublicKey(k)), "confirmed"); } catch (e) { if (i < first.size) throw e; this.fail("feedmarkets", e); break; }
      chunk.forEach((k, n) => {
        const info = infos[n]; this.quiet.set(k, (this.quiet.get(k) ?? 0) + 1);
        if (!info || !info.owner.equals(coreProgram)) return;
        try {
          const m = relay ? parseMarket2(Buffer.from(info.data)) : parseMarket(Buffer.from(info.data)); if (m.status !== (relay ? STATUS2 : STATUS).ACTIVE) return;
          const open = m.oiLong > 0n || m.oiShort > 0n;
          for (const b of byMarket.get(k)!) if (m.oracleAuth.equals(this.authOf(b.adapter))) { used.add(b.feed); this.quiet.set(k, 0); if (open) held.add(b.feed); }
        } catch { /* not a market */ }
      });
    }
    const text = () => [...this.used.keys()].join(), was = text(), now = this.nowSec(), next = new Map<string, Used>();
    for (const f of used) { const u = this.used.get(f), flat = held.has(f) ? 0 : (u?.flat ?? 0) + 1; next.set(f, { misses: 0, flat, pos: held.has(f) ? u?.pos || now : flat > MISSES_ALLOWED ? 0 : (u?.pos ?? 0) }); }
    for (const [f, u] of this.used) if (!used.has(f) && u.misses < MISSES_ALLOWED) next.set(f, { ...u, misses: u.misses + 1 });
    this.used = next; if (text() !== was) this.dirty = true;
  }

  /** the feeds to push now */
  active(): LoadedPolicy[] { return this.places().served; }
  /** who is served now, and who waits */
  places(): Served {
    const { most = { tokens: USER_FEEDS_MAX, accounts: Infinity } } = this.o, s = this.seats.seats(), on = new Set(s.served), served = s.served.flatMap((f) => this.accepted.get(f) ?? []), names = (l: Accepted[]) => l.map((a) => a.event.f).sort();
    const waiting = names([...this.accepted.values()].filter((a) => !on.has(a.event.f) && this.awake(a)));
    return { served: served.map((a) => a.lp), waiting, doc: { room: !waiting.length && s.taken < most.tokens && s.accounts + DEAREST <= most.accounts, max: most.tokens, taken: s.taken, accounts: { max: most.accounts, taken: s.accounts }, served: names(served), waiting } };
  }
}

/** The robot keys its state by market name, so of two feeds with the same name the later one gets its key appended. Only the name in memory changes: hash and tag stay those of the announced policy. */
export function namedOnce(user: LoadedPolicy[]): LoadedPolicy[] {
  const names = new Set<string>();
  return [...user].sort((a, b) => (a.policy.feed < b.policy.feed ? -1 : 1)).map((l) => {
    const lp = names.has(l.policy.market) ? { ...l, policy: { ...l.policy, market: `${l.policy.market}.${l.policy.feed.slice(0, 8)}` } } : l; names.add(lp.policy.market); return lp;
  });
}
