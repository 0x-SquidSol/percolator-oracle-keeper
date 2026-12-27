/**
 * lean/rc.ts — permissionless keeper loop of Companions.RiskController v8 (one LP + two receivers per market).
 *
 *   crank   (Op 2)  stress snapshot + ratchet, every `crankEveryMs`
 *   drain   (Op 14) a receiver's leg into the LP; sent ONLY when its simulation logs EVT_DRAIN (167) with landed == 1
 *                   (a case that needs Core ClearDeadLeg or a Split lands as a no-op: a no-op is never sent)
 *   syncRec (Op 6)  clamp a TakerRec to its portfolio's live position (stale records block the LP lock and LTV `syncStaleRecords`)
 *
 * Not done: the riskKey-signed `report` (Op 3). No exit depends on this loop (ExitV8.solo_exit_v8 routes every exit without a keeper).
 * Step construction is the vendored risk-keeper.ts `keeperTick`; this module adds cadence, the EVT_DRAIN check, sending and the record scan.
 */
import { Connection, Keypair, PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { decodeSolLog64, errText, parsePortfolio } from "./vendor/percolator-cli/lean/index.js";
import { EVT_DRAIN, REC_SIZE, deriveRcPda, parseRiskCfg, parseTakerRec, syncRec } from "./vendor/companions/risk.js";
import { keeperTick, type KeeperCtx, type KeeperStep } from "./vendor/companions/risk-keeper.js";
import { errLabel, sendIxs, simulateIxs } from "./tx.js";

export interface RcMarketCfg { name: string; cfg: PublicKey }
export interface RcOptions {
  conn: Connection; payer: Keypair; program: PublicKey; markets: RcMarketCfg[]; live: boolean;
  log?: (l: string) => void; now?: () => number;
  crankEveryMs?: number; syncEveryMs?: number; pollMs?: number; cuLimit?: number;
  /** markets ticked at the same time within one tick (default 1 = the old sequential loop; the entry point passes LEAN_RC_CONCURRENCY, default 8): a tick over N markets takes ~N x (6 round trips) sequentially, so at 150 ms RTT 200 markets are cranked every ~400 s instead of every crankEveryMs */
  concurrency?: number;
  /** how long a RiskCfg that parsed with both receivers set is reused instead of re-read every tick (default 300 000 ms; 0 = read every tick). Those fields are written once by InitRisk / InitReceiver. */
  cfgTtlMs?: number;
  /** test seams */
  keeperTick?: (conn: Connection, k: KeeperCtx) => Promise<KeeperStep[]>;
  livePosition?: (portfolioData: Buffer, market: PublicKey, portfolio: PublicKey) => { mag: bigint; long: boolean };
}
/** pause after a tick that failed, when the poll is slower */
export const RETRY_MS = 30_000;
export interface RcStats { ticks: number; tickErrors: number; consecutiveErrors: number; cranks: number; drains: number; drainNoops: number; syncs: number; failed: number; lastOkMs: number | null }

/** raw basis of the portfolio's leg on `market` and its side (0 / flat when there is none) */
const defaultLive = (data: Buffer, market: PublicKey): { mag: bigint; long: boolean } => {
  const l = parsePortfolio(data).legs.find((x) => x.market.equals(market) && x.sideName !== "flat");
  return l ? { mag: l.rawBasis, long: l.sideName === "long" } : { mag: 0n, long: false };
};

/** one entry per market name and per cfg: a duplicate would be ticked twice at the same time under concurrency > 1 (both workers read lastCrank before either writes it); the first one wins */
function uniqueMarkets(ms: readonly RcMarketCfg[]): RcMarketCfg[] {
  const names = new Set<string>(), cfgs = new Set<string>(), out: RcMarketCfg[] = [];
  for (const m of ms) { const c = m.cfg.toBase58(); if (names.has(m.name) || cfgs.has(c)) continue; names.add(m.name); cfgs.add(c); out.push(m); }
  return out;
}

export class RiskControllerKeeper {
  readonly stats: RcStats = { ticks: 0, tickErrors: 0, consecutiveErrors: 0, cranks: 0, drains: 0, drainNoops: 0, syncs: 0, failed: 0, lastOkMs: null };
  readonly alarms = new Map<string, string>();
  private readonly o: RcOptions;
  private markets: RcMarketCfg[];
  private readonly log: (l: string) => void;
  private readonly now: () => number;
  private readonly lastCrank = new Map<string, number>();
  private readonly lastSync = new Map<string, number>();
  private readonly cfgCache = new Map<string, { cfg: PublicKey; c: ReturnType<typeof parseRiskCfg>; atMs: number }>();
  private nonce = 0;

  constructor(o: RcOptions) { this.o = o; this.markets = uniqueMarkets(o.markets); this.log = o.log ?? ((l) => console.log(l)); this.now = o.now ?? Date.now; }

  /** Serve a different set of markets from the next tick on, without a restart (state of a market that stays with the same cfg is kept). */
  setMarkets(next: readonly RcMarketCfg[]): { added: string[]; removed: string[] } {
    const uniq = uniqueMarkets(next), was = new Map(this.markets.map((m) => [m.name, m])), now = new Map(uniq.map((m) => [m.name, m]));
    const same = (x: RcMarketCfg, y: RcMarketCfg) => x.cfg.equals(y.cfg);
    const removed = [...was.keys()].filter((n) => !now.has(n) || !same(was.get(n)!, now.get(n)!));
    const added = [...now.keys()].filter((n) => !was.has(n) || !same(was.get(n)!, now.get(n)!));
    this.markets = uniq;
    this.prune(new Set(removed));
    return { added, removed };
  }
  private prune(gone: Set<string> = new Set()) {
    const keep = new Set(this.markets.map((m) => m.name)), dead = (n: string) => gone.has(n) || !keep.has(n);
    for (const n of [...this.lastCrank.keys()]) if (dead(n)) this.lastCrank.delete(n);
    for (const n of [...this.lastSync.keys()]) if (dead(n)) this.lastSync.delete(n);
    for (const n of [...this.cfgCache.keys()]) if (dead(n)) this.cfgCache.delete(n);
    for (const k of [...this.alarms.keys()]) if (dead(k.slice(0, k.indexOf(":")))) this.alarms.delete(k);
  }

  private async send(ixs: TransactionInstruction[]): Promise<string> { return sendIxs(this.o.conn, this.o.payer, ixs, (this.o.cuLimit ?? 1_400_000) - (this.nonce = (this.nonce + 1) % 1000), []); }

  private async tickMarket(m: RcMarketCfg): Promise<void> {
    const { conn, program, live } = this.o, t = this.now();
    const hit = this.cfgCache.get(m.name), ttl = this.o.cfgTtlMs ?? 300_000;
    let c: ReturnType<typeof parseRiskCfg>;
    if (hit && hit.cfg.equals(m.cfg) && t - hit.atMs < ttl) c = hit.c;
    else {
      this.cfgCache.delete(m.name);
      const a = await conn.getAccountInfo(m.cfg, "confirmed");
      if (!a || !a.owner.equals(program)) throw new Error(`rc ${m.name}: cfg ${m.cfg.toBase58()} is not an account of ${program.toBase58()}`);
      c = parseRiskCfg(Buffer.from(a.data));
      if (c.rxLong.equals(PublicKey.default) || c.rxShort.equals(PublicKey.default)) { this.alarms.set(`${m.name}:rx`, "receivers not initialised (Op 12)"); return; }
      if (ttl > 0) this.cfgCache.set(m.name, { cfg: m.cfg, c, atMs: t });
    }
    this.alarms.delete(`${m.name}:rx`);
    const ctx: KeeperCtx = { program, cfg: m.cfg, percolator: c.percolator, dex: c.dex, market: c.market, lpPortfolio: c.lpPortfolio, rxLong: c.rxLong, rxShort: c.rxShort, rcPda: deriveRcPda(program, m.cfg)[0], payer: this.o.payer.publicKey };
    const steps = await (this.o.keeperTick ?? keeperTick)(conn, ctx);
    for (const st of steps) {
      if (st.what === "crank") {
        if (t - (this.lastCrank.get(m.name) ?? -Infinity) < (this.o.crankEveryMs ?? 30_000)) continue;
        if (!st.lands) { this.stats.failed++; this.cfgCache.delete(m.name); this.log(`FAILED rc ${m.name}: ${st.note} does not simulate`); continue; } // a crank that no longer simulates may mean the cached cfg is no longer the account's: read it again next tick
        if (!live) { this.log(`DRY would rc ${m.name} ${st.note}`); this.lastCrank.set(m.name, t); continue; }
        const sig = await this.send(st.ixs); this.lastCrank.set(m.name, t); this.stats.cranks++; this.log(`RC ${m.name} crank | ${sig}`);
      } else {
        if (!st.lands) { this.stats.drainNoops++; continue; }
        // the vendored step only knows the simulation succeeded: the event says whether anything moved
        const sim = await simulateIxs(conn, this.o.payer, st.ixs, this.o.cuLimit ?? 1_400_000);
        const ev = decodeSolLog64(sim.logs, { program }).find((e) => e.tag === BigInt(EVT_DRAIN));
        if (sim.err || !ev || ev.args[0] !== 1n) { this.stats.drainNoops++; continue; }
        if (!live) { this.log(`DRY would rc ${m.name} ${st.note} (EVT_DRAIN landed=1 qty ${ev.args[1]} case ${ev.args[2]})`); continue; }
        const sig = await this.send(st.ixs); this.stats.drains++; this.log(`RC ${m.name} ${st.note}: qty ${ev.args[1]} case ${ev.args[2]} | ${sig}`);
      }
    }
    if (t - (this.lastSync.get(m.name) ?? -Infinity) >= (this.o.syncEveryMs ?? 120_000)) { this.lastSync.set(m.name, t); await this.syncRecords(m, c.market); }
  }

  /** every TakerRec of this cfg whose magnitude exceeds its portfolio's live position (or whose side no longer matches) */
  private async syncRecords(m: RcMarketCfg, market: PublicKey): Promise<void> {
    const { conn, program, live } = this.o;
    const recs = (await conn.getProgramAccounts(program, { commitment: "confirmed", filters: [{ dataSize: REC_SIZE }, { memcmp: { offset: 16, bytes: m.cfg.toBase58() } }] }))
      .map((r) => { try { return { key: r.pubkey, rec: parseTakerRec(Buffer.from(r.account.data)) }; } catch { return null; } })
      .filter((x): x is NonNullable<typeof x> => !!x && x.rec.cfg.equals(m.cfg) && x.rec.version === 2); // version 1 records are in effective units: not comparable to raw basis
    if (!recs.length) return;
    const pf: Awaited<ReturnType<typeof conn.getMultipleAccountsInfo>> = []; for (let i = 0; i < recs.length; i += 100) pf.push(...await conn.getMultipleAccountsInfo(recs.slice(i, i + 100).map((r) => r.rec.portfolio), "confirmed")); // (a node answers for 100 at most)
    const live_ = this.o.livePosition ?? defaultLive;
    for (const [i, r] of recs.entries()) {
      let pos = { mag: 0n, long: r.rec.isLong };
      const d = pf[i];
      if (d) { try { pos = live_(Buffer.from(d.data), market, r.rec.portfolio); } catch { continue; } }
      if (!(r.rec.mag > pos.mag || (r.rec.mag > 0n && pos.mag > 0n && pos.long !== r.rec.isLong))) continue;
      const ix = syncRec(program, { cfg: m.cfg, takerPortfolio: r.rec.portfolio, market, takerRec: r.key });
      const sim = await simulateIxs(conn, this.o.payer, [ix], this.o.cuLimit ?? 1_400_000);
      if (sim.err) { this.stats.failed++; this.log(`WARNING rc ${m.name}: syncRec of ${r.key.toBase58()} fails in simulation: ${sim.err.slice(0, 120)}`); continue; }
      if (!live) { this.log(`DRY would rc ${m.name} syncRec ${r.key.toBase58()} (rec ${r.rec.mag} > live ${pos.mag})`); continue; }
      const sig = await this.send([ix]); this.stats.syncs++; this.log(`RC ${m.name} syncRec ${r.key.toBase58()} rec ${r.rec.mag} -> live ${pos.mag} | ${sig}`);
    }
  }

  /** names of the markets that failed in the last tick */ private failed: ReadonlySet<string> = new Set();
  /** `only`: these markets, not all */
  async tick(only?: ReadonlySet<string>): Promise<void> {
    const bad = new Set<string>();
    const served = this.markets;
    const queue = served.filter((m) => !only || only.has(m.name)), width = Math.max(1, Math.min(Math.floor(this.o.concurrency ?? 1), queue.length));
    await Promise.all(Array.from({ length: width }, async () => {
      for (let m = queue.shift(); m; m = queue.shift()) {
        try { await this.tickMarket(m); } catch (e) { bad.add(m.name); this.stats.failed++; this.cfgCache.delete(m.name); this.log(`WARNING RC ${m.name}: ${errLabel(e).slice(0, 220)}`); }
      }
    }));
    if (served !== this.markets) { // the set changed while this tick ran (a market gone, or back under the same name with another cfg: its writes must not stay)
      const cur = new Map(this.markets.map((x) => [x.name, x]));
      this.prune(new Set(served.filter((old) => { const c = cur.get(old.name); return !c || !c.cfg.equals(old.cfg); }).map((x) => x.name)));
    }
    this.failed = bad; if (bad.size) throw new Error("one or more rc markets failed this tick (see WARNING lines)");
    this.stats.lastOkMs = this.now();
  }
  /** start of the tick that is running now (null between ticks), see RelayKeeper.tickStartMs */
  tickStartMs: number | null = null;
  async safeTick(only?: ReadonlySet<string>): Promise<boolean> {
    this.tickStartMs = this.now();
    try { await this.tick(only); this.stats.ticks++; this.stats.consecutiveErrors = 0; return true; } catch (e) {
      this.stats.ticks++; this.stats.tickErrors++; this.stats.consecutiveErrors++;
      this.log(`WARNING rc tick failed (${this.stats.consecutiveErrors} in a row): ${errText(e).slice(0, 200)}`); return false;
    } finally { this.tickStartMs = null; }
  }
  async run(signal: AbortSignal, onTick?: () => void): Promise<void> {
    let due = -Infinity, pause = RETRY_MS;
    while (!signal.aborted) {
      const t0 = this.now(), poll = this.o.pollMs ?? 10_000, all = t0 >= due; if (all) due = t0 + poll;
      const ok = await this.safeTick(all ? undefined : this.failed);
      try { onTick?.(); } catch { /* observers never stop the loop */ }
      // the markets that failed, and only they, are tried again after 30 s, 60 s and so on up to the poll: with a poll of 10 minutes one refusal of the node was a stall alarm
      const wait = Math.max(250, (ok ? due : Math.min(due, t0 + pause)) - this.now()); pause = ok ? RETRY_MS : Math.min(poll, 2 * pause);
      await new Promise<void>((res) => { const t = setTimeout(done, wait); function done() { clearTimeout(t); signal.removeEventListener("abort", done); res(); } signal.addEventListener("abort", done, { once: true }); });
    }
  }
  health(pollMs: number): { code: 0 | 1 | 2 | 3; reasons: string[] } {
    const s = this.stats, t = this.now();
    if (s.lastOkMs === null) return { code: s.consecutiveErrors >= 3 ? 2 : 3, reasons: ["rc: no successful tick yet"] };
    const own = this.o?.pollMs ?? 0, lim = Math.max(60_000, 10 * pollMs, own > 60_000 ? 2 * own : 0), sinceOk = Math.round((t - s.lastOkMs) / 1000);
    if (s.consecutiveErrors >= 3 && (own <= 60_000 || t - s.lastOkMs > lim)) return { code: 2, /* (a slow poll: only after two missed ones, whatever the retries say) */ reasons: [`rc ticks failing (${s.consecutiveErrors} in a row)`] };
    if (t - s.lastOkMs > lim) {
      if (this.tickStartMs !== null && t - this.tickStartMs <= 3 * lim) return { code: 1, reasons: [`rc tick slow: running ${Math.round((t - this.tickStartMs) / 1000)}s, last completed ${sinceOk}s ago`] };
      return { code: 2, reasons: [`rc: no tick completed for ${sinceOk}s (${s.consecutiveErrors} errors in a row)`] };
    }
    const reasons = [...this.alarms.entries()].map(([k, v]) => `${k}: ${v.slice(0, 90)}`);
    return { code: reasons.length ? 1 : 0, reasons };
  }
}
