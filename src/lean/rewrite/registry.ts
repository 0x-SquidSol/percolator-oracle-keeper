/**
 * rewrite/registry.ts — which markets the keeper serves. Nobody edits a list: a market that the Launcher made is found from the chain.
 *
 *   fast   the launcher cfg counts its markets (`marketCount`). The cfg is part of every read of the keeper, so asking costs nothing. When the count grew, ONE getProgramAccounts reads
 *          the records; the new ones are looked at in the next read, and served as soon as their relay cfg exists.
 *   slow   the same scan every SCAN_MS, for whatever was missed (a restart starts with one). Nothing here is triggered by an event that could be lost: the count is compared with what a
 *          scan found, and as long as the scan found less it is repeated, with growing pauses.
 *
 * ANYBODY CAN LAUNCH, so nothing in a record, a relay cfg or a market is trusted: `judge` says for each field why it is safe to serve. What fails is not read again except in the slow scan.
 */
import { PublicKey } from "@solana/web3.js";
import { RELAY_CFG_SIZE, RELAY_VERSION, SOURCE_PUSH, SOURCE_PYTH_V2, USER_MARKET, deriveRelayPda, parseRelayCfg } from "./vendor/companions/feedrelay.js";
import { MARKET_RECORD_SIZE, ORACLE_CLASS, parseLauncherCfg, parseMarketRecord } from "./vendor/companions/launcher.js";
import { STATUS, deriveOracleAuth, parseAdapterConfig, parseMarket, type Market } from "./vendor/core2/index.js";
import type { Acct } from "./chain.js";

export interface Pins {
  percolator: PublicKey; dex: PublicKey; launcher: PublicKey | null; /** canonical launcher cfgs */ launcherCfgs: PublicKey[]; feedRelay: PublicKey | null; oracleAdapter: PublicKey | null; riskController: PublicKey | null; /** null or absent: markets on PushFeed are not served */ push?: PushPins | null;
  /** markets of the manifest: served without a launcher record. `cfg` = the relay or adapter cfg */
  official: { symbol: string; market: PublicKey; cfg: PublicKey; oracle: "relay" | "adapter" }[];
}
/** our PushFeed program (tokens without a Pyth feed), the pusher sets whose feeds are served, and who may halt such a relay (null = the protocol owner) */
export interface PushPins { program: PublicKey; sets: PublicKey[]; registrar: PublicKey | null }
export interface Served {
  market: PublicKey; key: string; name: string; official: boolean; oracle: "relay" | "adapter"; /** relay or adapter cfg */ cfg: PublicKey; authority: PublicKey;
  /** the largest confidence its relay takes, in bps of the price */ maxConfBps: bigint;
  /** price accounts it reads (a two-sided adapter has two) */ sources: PublicKey[]; /** in seconds; of a PushFeed market in slots */ maxSourceAge: bigint; halted: boolean; /** its price is one of our PushFeed program: a "user market" */ push?: boolean;
  /** who made it (launcher record); null = manifest */ creator: PublicKey | null; /** its launcher record and the launcher cfg it was made under */ record: PublicKey | null; under: PublicKey | null; launchSlot: bigint;
}
interface Launch { key: string; market: PublicKey; cfg: PublicKey; creator: PublicKey | null; record: PublicKey | null; under: PublicKey | null; launchSlot: bigint; official: string | null; oracle: "relay" | "adapter"; sinceMs: number; atMs: number; /** the bank its config was read from */ bank?: number; /** what the last answer said against it, and its bank: only when a second one of a later bank says so too it is refused */ no?: { why: string; bank: number }; /** looks that found no cfg */ tries?: number; state: "wait" | "served" | "refused"; why: string }

/** the slow scan; a launch whose relay cfg is not there is looked at in every read for WAIT_MS, then with every slow look */
export const SCAN_MS = 300_000, WAIT_MS = 600_000, LOOK_MS = 60_000;
/** the relay cfg of a market of the manifest, and of any relay that the guardian stopped, is read more often: a pause and its end must show within seconds */
export const LOOK_OFFICIAL_MS = 10_000, LOOK_HALTED_MS = 5_000;
/** why a market was dropped whose account no read shows. It is looked at once more after every scan that still has its record: the node may have been wrong */
export const GONE = "its account is gone";
/** when more wait than there are places: a launch without its cfg is looked at again after this */ const pauseOf = (l: Launch): number => (l.official !== null || !l.tries ? 0 : Math.min(60_000, 1_000 * 2 ** l.tries));
const both = (l: readonly Launch[], n: number): Launch[] => { const young = [...l].sort((a, b) => Number(b.launchSlot - a.launchSlot)).slice(0, n >> 1), had = new Set(young); return [...young, ...l.filter((x) => !had.has(x)).slice(0, n - young.length)]; };
const /** launches looked at in one read */ LOOK_MAX = 20, /** of these, places kept for markets that are served already */ LOOK_SERVED = 5;

export class Registry {
  readonly launches = new Map<string, Launch>();
  readonly served = new Map<string, Served>();
  /** the launcher cfgs as last read */ readonly cfgs = new Map<string, ReturnType<typeof parseLauncherCfg>>(); private counts = new Map<string, bigint>(); private scanned = new Map<string, bigint>();
  private lastScanMs = -Infinity; private failMs = -Infinity; private fails = 0; private short = false;
  /** why records were refused, for health and tests */
  readonly stats = { scans: 0, scanFails: 0, records: 0, refused: 0, waiting: 0 };
  constructor(private readonly pins: Pins, private readonly now: () => number, private readonly log: (l: string) => void, private readonly max = 200) {
    for (const o of pins.official) this.launches.set(o.market.toBase58(), { key: o.market.toBase58(), market: o.market, cfg: o.cfg, creator: null, record: null, under: null, launchSlot: 0n, official: o.symbol, oracle: o.oracle, sinceMs: now(), atMs: -Infinity, state: "wait", why: "not read yet" });
  }

  /**
   * what the next read has to contain for this: the launcher cfgs, and [market, cfg] of the launches that wait or are due for another look. The markets of the manifest are always in it when they are due,
   * besides the places for launched ones: a pause of BTC must show within seconds, however many markets others launched. `users` = false: only ours
   */
  wants(users = true): PublicKey[] {
    const t = this.now(), many = [...this.launches.values()].filter((l) => l.state === "wait" && l.official === null && t - l.sinceMs < WAIT_MS).length > LOOK_MAX - LOOK_SERVED, due = [...this.launches.values()].filter((l) => l.state !== "refused" && (l.no || (l.state === "wait" ? (t - l.sinceMs < WAIT_MS && (!many || t - l.atMs >= pauseOf(l))) || t - l.atMs >= (l.official !== null ? LOOK_OFFICIAL_MS : SCAN_MS) : t - l.atMs >= (this.served.get(l.key)?.halted ? LOOK_HALTED_MS : l.official !== null ? LOOK_OFFICIAL_MS : LOOK_MS))));
    // When more wait for their cfg than there are places, one is asked for again after 2, 4, 8 s and so on (else in every read), and half of the places are for the newest: a creator needs two transactions, and a stranger can begin a thousand launches that he never ends.
    // Then whoever was looked at longest ago first (a new launch was never), then the newest: a crowd of broken launches cannot keep a good one waiting for more than a few reads
    due.sort((a, b) => Number(!a.no) - Number(!b.no) || a.atMs - b.atMs || Number(b.launchSlot - a.launchSlot)); const theirs = users ? due.filter((l) => l.official === null) : [], wait = theirs.filter((l) => l.state === "wait"), old = theirs.filter((l) => l.state !== "wait"), n = Math.min(old.length, LOOK_SERVED);
    return [...this.pins.launcherCfgs, ...[...due.filter((l) => l.official !== null), ...both(wait, LOOK_MAX - n), ...old.slice(0, n)].flatMap((l) => [l.market, l.cfg])];
  }

  /** every launch of the read whose accounts are in it is judged anew */
  use(read: ReadonlyMap<string, Acct | null>): void {
    for (const k of this.pins.launcherCfgs) { const a = read.get(k.toBase58()); if (!a || !this.pins.launcher || !a.owner.equals(this.pins.launcher)) continue; try { const c = parseLauncherCfg(a.data); this.counts.set(k.toBase58(), c.marketCount); this.cfgs.set(k.toBase58(), c); } catch { /* not a cfg of this version: said by health */ } }
    for (const l of this.launches.values()) {
      if (l.state === "refused" || !read.has(l.cfg.toBase58()) || !read.has(l.key)) continue;
      const bank = read.get(l.cfg.toBase58())?.slot ?? 0; if (bank < (l.bank ?? 0)) continue; l.bank = bank; // a node that is behind must not start a paused market again
      l.atMs = this.now(); const r = this.judge(l, read.get(l.key)!, read.get(l.cfg.toBase58())!);
      const no = "no" in r ? r.no : null; if (no === null) delete l.no; if ("wait" in r) { l.why = r.wait; l.tries = Math.min(20, (l.tries ?? 0) + 1); if (l.state !== "served") l.state = "wait"; continue; } // a served one stays: a node that is behind does not show it
      // a market of the manifest is never given up: it is looked at again, whatever a read or a setting said
      if ("no" in r && l.official !== null) { if (l.why !== r.no) this.log(`ALARM market ${l.key}: ${r.no}`); this.served.delete(l.key); l.state = "wait"; l.why = r.no; continue; }
      const at = Math.min(bank || Infinity, read.get(l.key)?.slot ?? Infinity); if (no !== null && (!l.no || l.no.why !== no || at <= l.no.bank)) { if (!l.no || l.no.why !== no) l.no = { why: no, bank: at }; if (l.state !== "served") l.why = no; continue; } // one answer can be wrong, or from before the launch
      if ("no" in r) { this.log(`not served: market ${l.key}: ${r.no}`); this.served.delete(l.key); l.state = "refused"; l.why = r.no; this.stats.refused++; continue; }
      if (l.state !== "served") this.log(`SERVING ${r.ok.name} ${l.key} (${r.ok.oracle}, ${l.official ? "manifest" : `launched in slot ${l.launchSlot} by ${l.creator!.toBase58()}`})`);
      l.state = "served"; l.why = ""; { const was = this.served.get(l.key)?.halted ?? false; if (was !== r.ok.halted) this.log(r.ok.halted ? `PAUSED ${r.ok.name}: the guardian stopped its relay; no price, no takeover and no liquidation there until he starts it again` : `the relay of ${r.ok.name} runs again`); } this.served.set(l.key, r.ok);
    }
    this.stats.waiting = [...this.launches.values()].filter((l) => l.state === "wait").length;
  }

  private judge(l: Launch, m: Acct | null, c: Acct | null): { ok: Served } | { wait: string } | { no: string } {
    const P = this.pins; if (!m) return { wait: "its market does not show" };
    if (!m.owner.equals(P.percolator)) return { no: "its market is not an account of the Core" };
    let mk: Market; try { mk = parseMarket(m.data); } catch { return { no: "its market does not parse" }; }
    if (!mk.dex.equals(P.dex)) return { no: "it is on another dex" };
    if (mk.status === STATUS.TOMBSTONED) return { no: "it is closed" };
    if (!c) return { wait: `its ${l.oracle} cfg does not show` };
    const base = { market: l.market, key: l.key, name: l.official ?? l.key.slice(0, 8), official: l.official !== null, oracle: l.oracle, cfg: l.cfg, creator: l.creator, record: l.record, under: l.under, launchSlot: l.launchSlot };
    if (l.oracle === "adapter") {
      if (!P.oracleAdapter || !c.owner.equals(P.oracleAdapter)) return { no: "its adapter cfg is not an account of the oracle adapter" };
      try {
        const a = parseAdapterConfig(c.data), auth = deriveOracleAuth(P.oracleAdapter, l.cfg)[0];
        if (!a.market.equals(l.market) || !mk.oracleAuth.equals(auth)) return { no: "its adapter cfg is for another market" };
        return { ok: { ...base, authority: auth, sources: [a.feed, ...(a.quoteFeed ? [a.quoteFeed] : [])], maxSourceAge: a.maxFeedAge, maxConfBps: 10_000n, halted: false } };
      } catch { return { no: "its adapter cfg does not parse" }; }
    }
    if (!P.feedRelay || !c.owner.equals(P.feedRelay)) return c.data.length === 0 ? { wait: "its relay cfg is not made yet" } : { no: "its relay cfg is not an account of FeedRelay" };
    if (c.data.length === RELAY_CFG_SIZE && c.data.readUInt32LE(0) === 0) return { wait: "its relay cfg is empty" };
    let r: ReturnType<typeof parseRelayCfg>; try { r = parseRelayCfg(c.data); } catch { return { no: "its relay cfg does not parse" }; }
    if (r.version !== RELAY_VERSION || r.mode !== 1 || (r.sourceType !== SOURCE_PYTH_V2 && !(r.sourceType === SOURCE_PUSH && P.push))) return { no: `its relay cfg is version ${r.version}, mode ${r.mode}, source type ${r.sourceType}` };
    if (!r.percolator.equals(P.percolator) || !r.market.equals(l.market) || r.marketId !== mk.marketId) return { no: "its relay cfg is for another market" };
    const pda = deriveRelayPda(P.feedRelay, l.cfg)[0]; if (!mk.oracleAuth.equals(pda)) return { no: "the relay is not its oracle" };
    // somebody else as guardian could stop the price at will and leave the traders with it
    // (each launch has the owner of its own launcher cfg; for a market of the manifest, whose launch we may not know, any of ours will do)
    const under = l.under && this.cfgs.get(l.under.toBase58()), owners = under ? [under.protocolOwner] : l.official !== null ? [...this.cfgs.values()].map((x) => x.protocolOwner) : []; if (l.official === null && !under) return { wait: "the launcher cfg was not read yet" };
    // a PushFeed market: a feed of a pusher set that is not ours could show any price. FeedRelay asks the same of its root; the pins say it again
    const push = r.sourceType === SOURCE_PUSH;
    if (push && (!r.sourceOwner.equals(P.push!.program) || !P.push!.sets.some((x) => x.toBuffer().equals(Buffer.from(r.sourceFeedId))))) return { no: "its price feed is not one of our pusher sets" };
    if (push && mk.maxMoveBps !== USER_MARKET.maxMoveBps) return { no: "it reads a PushFeed but has no user terms" };
    const guards = push && P.push!.registrar ? [P.push!.registrar] : owners;
    if (guards.length && !guards.some((x) => r.guardian.equals(x))) return { no: `the guardian of its relay is not the ${push && P.push!.registrar ? "relay registrar" : "protocol owner"}` };
    return { ok: { ...base, authority: pda, sources: [r.sourceAccount], maxSourceAge: r.maxSourceAge, maxConfBps: r.maxConfBps, halted: r.halt === 1, ...(push ? { push } : {}) } };
  }

  /** a launcher cfg counts more markets than at the last scan */
  get grew(): boolean { return [...this.counts].some(([k, n]) => n > (this.scanned.get(k) ?? 0n)); }
  /** ms since the last scan */
  get sinceScan(): number { return this.now() - this.lastScanMs; }
  /** is a scan of the records due? */
  scanDue(): boolean {
    if (!this.pins.launcher || !this.pins.launcherCfgs.length) return false; const t = this.now();
    if (t - this.failMs < Math.min(60_000, 2_000 * 2 ** Math.max(0, this.fails - 1))) return false;
    if (t - this.lastScanMs >= SCAN_MS) return true;
    return (this.grew && t - this.lastScanMs >= 1_000) || (this.short && t - this.lastScanMs >= Math.min(60_000, 3_000 * 2 ** Math.min(5, this.fails)));
  }
  /** `rows` = all records of the launcher (null = the scan failed) */
  scanResult(rows: readonly { pubkey: PublicKey; data: Buffer; owner?: PublicKey }[] | null): void {
    const t = this.now(); if (!rows) { this.fails++; this.stats.scanFails++; this.failMs = t; return; }
    this.lastScanMs = t; this.stats.scans++; const cfgs = new Set(this.pins.launcherCfgs.map((k) => k.toBase58())), n = new Map<string, number>(); this.stats.records = rows.length;
    for (const row of rows) {
      let r: ReturnType<typeof parseMarketRecord>; try { r = parseMarketRecord(row.data); } catch { continue; }
      const cfg = r.cfg.toBase58(); if (!cfgs.has(cfg)) continue; n.set(cfg, (n.get(cfg) ?? 0) + 1);
      const key = r.market.toBase58(), had = this.launches.get(key);
      if (had) { if (!had.creator) { had.creator = r.creator; had.record = row.pubkey; had.under = r.cfg; } if (had.state === "refused" && had.why === GONE) { had.state = "wait"; had.sinceMs = t - WAIT_MS; had.atMs = -Infinity; } continue; } // (a market of the manifest that came from the launcher)
      const bad = r.oracleClass !== ORACLE_CLASS.feedRelay ? `oracle class ${r.oracleClass}: only FeedRelay markets are served` : null;
      if (bad) { this.stats.refused++; this.log(`not served: market ${key}: ${bad}`); }
      this.launches.set(key, { key, market: r.market, cfg: r.adapterCfg, creator: r.creator, record: row.pubkey, under: r.cfg, launchSlot: r.launchSlot, official: null, oracle: "relay", sinceMs: t, atMs: -Infinity, state: bad ? "refused" : "wait", why: bad ?? "" });
    }
    this.scanned = new Map(this.counts); this.short = [...this.counts].some(([k, c]) => c > BigInt(n.get(k) ?? 0)); this.fails = this.short ? this.fails + 1 : 0;
  }
  scanFilters() { return [{ dataSize: MARKET_RECORD_SIZE }]; }

  /** a market that is gone for good (closed, or resolved with nothing left) */
  /** `ended` = the program itself has ended it; else a market of the manifest is looked at again */
  drop(key: string, why: string, ended = false): void { const l = this.launches.get(key); if (l) { l.state = l.official !== null && !ended ? "wait" : "refused"; l.why = why; } this.served.delete(key); }

  /** the served markets, at most `max`: ours first, whatever others launch, then those with real open interest, then those with a pool, then the newest. The rest is `cut`, an alarm; `over` names those of them with real positions first */
  pick(markets: ReadonlyMap<string, Market>, pooled: (k: string) => boolean = () => false, /** what the seats that we know hold there: a market that is cut is not read in every round, and somebody may have opened since */ seats: (k: string) => bigint = () => 0n): { list: Served[]; cut: number; over: Served[] } {
    const worth = (s: Served) => { const m = markets.get(s.key); const known = seats(s.key) / 2n, oi = m ? ((m.oiLong > m.oiShort ? m.oiLong : m.oiShort) * m.markPrice) / 1_000_000n : 0n; return (oi > known ? oi : known) + (m?.totalPosPnl ?? 0n) /* (gains that wait to be paid when it has ended) */; };
    const max = Math.max(this.max, this.pins.official.length); if (this.served.size <= max) return { list: [...this.served.values()], cut: 0, over: [] };
    const rows = [...this.served.values()].map((s) => ({ s, w: worth(s) })), big = (n: bigint) => (n > 0n ? 1 : n < 0n ? -1 : 0);
    rows.sort((a, b) => Number(b.s.official) - Number(a.s.official) || Number(b.w >= 1_000_000n) - Number(a.w >= 1_000_000n) || (a.w >= 1_000_000n ? big(b.w - a.w) : 0) || Number(pooled(b.s.key)) - Number(pooled(a.s.key)) || big(b.s.launchSlot - a.s.launchSlot));
    return { list: rows.slice(0, max).map((x) => x.s), cut: rows.length - max, over: rows.slice(max).map((x) => x.s) };
  }
}
