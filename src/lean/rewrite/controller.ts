/**
 * rewrite/controller.ts — the two permissionless duties of the RiskController (v9). There are no receivers any more, so nothing is drained.
 *
 *   Crank    moves the size limit of the pool with the market. Every trade through the controller does the same on its way, so this only keeps a quiet market from showing an old limit:
 *            every 2 minutes while the market has positions, else every 15.
 *   SyncRec  a holder's record says how much of his position was opened through the controller. After a liquidation, a takeover or a close elsewhere it says more than he has; then it is cut
 *            to what he has, which frees the pool's lock. One scan of the records every 5 minutes.
 * The controller of a market is the PDA of (market, creator) with the creator from the launcher record: one address, nobody else can put one in its place. A market without one is looked at
 * every 5 s for its first 10 minutes (the creator adds it right after the launch), then once a minute. All of that is only for markets without positions: a position needs the pool to be known, so a market that has one and no known
 * pool is asked for in every round, before all others. Anybody can launch a thousand markets without a pool; a position without one does not exist in a closed dex.
 */
import type { PublicKey } from "@solana/web3.js";
import { RC_CFG_SIZE, REC_SIZE, crank, deriveRiskCfg, parseRiskCfg, parseTakerRec, syncRec } from "./vendor/companions/risk.js";
import type { Market } from "./vendor/core2/index.js";
import type { Batcher, Item } from "./batch.js";
import type { Book } from "./book.js";
import type { MarketBudgets } from "./budget.js";
import type { Acct } from "./chain.js";
import { isOpen, mkt } from "./core.js";
import type { Pins, Served } from "./registry.js";

interface Rc { own: boolean; cfg: PublicKey; market: PublicKey; creator: string; sinceMs: number; lookMs: number; crankMs: number; lp: PublicKey | null; /** 8: its positions sit in seats (seats.ts) */ version: number; why: string }
export const CRANK_MS = 120_000, CRANK_EMPTY_MS = 900_000, SYNC_MS = 300_000;
const SOON_MS = 25_000, SOON_GAP_MS = 60_000;
const NEW_MS = 600_000, LOOK_NEW_MS = 5_000, LOOK_MS = 60_000, LOOKS = 20, /** of those with positions */ LOOKS_OPEN = 50, SYNCS = 16;

export class Controllers {
  readonly rcs = new Map<string, Rc>(); /** markets whose pool was seen, also those that are not served now */ readonly pools = new Set<string>();
  readonly stats = { controllers: 0, cranks: 0, syncs: 0, records: 0, scanFails: 0 };
  private soonMs: number | null = null; private scanMs = -Infinity; private stale: { rec: PublicKey; cfg: PublicKey; market: string; portfolio: PublicKey }[] = [];
  constructor(private readonly o: { pins: Pins; batch: Batcher; budgets: MarketBudgets; now: () => number; log: (l: string) => void }) {}

  /** cfgs that the next read should contain, in the order of `served` where nobody has waited longer. `users` = false: only those of our own markets */
  wants(served: ReadonlyMap<string, Served>, users = true, open: (market: string) => boolean = () => false): PublicKey[] {
    const P = this.o.pins.riskController, t = this.o.now(); if (!P) return [];
    for (const k of this.rcs.keys()) if (!served.has(k)) this.rcs.delete(k);
    for (const [k, s] of served) { if (!s.creator) continue; const c = s.creator.toBase58(); if (this.rcs.get(k)?.creator !== c) this.rcs.set(k, { own: s.official, cfg: deriveRiskCfg(P, s.market, s.creator)[0], market: s.market, creator: c, sinceMs: t, lookMs: -Infinity, crankMs: -Infinity, lp: null, version: 0, why: "" }); }
    const place = new Map([...served.keys()].map((k, i) => [k, i])), at = (x: Rc) => place.get(x.market.toBase58()) ?? Infinity;
    const blind = [...this.rcs].filter(([k, x]) => !x.lp && open(k)).map(([, x]) => x).sort((a, b) => a.lookMs - b.lookMs || at(a) - at(b)).slice(0, LOOKS_OPEN), had = new Set(blind);
    return [...blind, ...[...this.rcs.values()].filter((x) => !had.has(x) && (users || x.own) && t - x.lookMs >= (x.lp ? 5 * LOOK_MS : t - x.sinceMs < NEW_MS ? LOOK_NEW_MS : LOOK_MS)).sort((a, b) => Number(b.own) - Number(a.own) || (a.lookMs === b.lookMs ? at(a) - at(b) : a.lookMs - b.lookMs)).slice(0, LOOKS)].map((x) => x.cfg);
  }
  use(read: ReadonlyMap<string, Acct | null>, markets: ReadonlyMap<string, Market>): void {
    const P = this.o.pins; if (!P.riskController) return;
    for (const [k, x] of this.rcs) {
      const a = read.get(x.cfg.toBase58()); if (a === undefined) continue; x.lookMs = this.o.now(); if (!a) continue; // none yet (or a node that is behind)
      x.lp = null; if (!a.owner.equals(P.riskController) || a.data.length !== RC_CFG_SIZE) continue; // the creator prepares the empty account first
      try {
        const c = parseRiskCfg(a.data), m = markets.get(k); if (!c.percolator.equals(P.percolator) || !c.dex.equals(P.dex) || !c.market.equals(x.market) || (m && c.marketId !== m.marketId)) { x.why = "it is for another market"; continue; }
        x.lp = c.lpPortfolio; x.version = c.version; x.why = ""; this.pools.add(k);
      } catch { x.why = "it does not parse"; }
    }
    this.stats.controllers = [...this.rcs.values()].filter((x) => x.lp).length;
  }

  /** the pool of a market: its controller's config and the portfolio that this names */
  pool(key: string): { cfg: PublicKey; lp: PublicKey } | null { const x = this.rcs.get(key); return x?.lp ? { cfg: x.cfg, lp: x.lp } : null; }

  scanDue(): boolean { const t = this.o.now(); return this.stats.controllers > 0 && (t - this.scanMs >= SYNC_MS || (this.soonMs !== null && t >= this.soonMs && t - this.scanMs >= SOON_GAP_MS)); }
  scanStart(): void { this.scanMs = this.o.now(); this.soonMs = null; }
  /** a position was cleared, taken over or closed: records may say too much now. Looked at once the new portfolios are known, at most once a minute */
  soon(): void { this.soonMs ??= this.o.now() + SOON_MS; }
  static filters() { return [{ dataSize: REC_SIZE }]; }
  /** Records that say more than their portfolio has. One whose portfolio is gone too (a broke seat was closed and left): until op 6 it counts as open, nobody can take money out of that pool, and no list of seats shows it. A portfolio that
   *  is only new to us is asked for as well: the program cuts a record to what is there, so that does nothing */
  scanResult(rows: readonly { pubkey: PublicKey; data: Buffer }[] | null, book: Book): void {
    if (!rows) { this.stats.scanFails++; return; } const by = new Map([...this.rcs].filter(([, x]) => x.lp).map(([k, x]) => [x.cfg.toBase58(), k])); this.stats.records = 0; this.stale = [];
    for (const row of rows) {
      let r: ReturnType<typeof parseTakerRec>; try { r = parseTakerRec(row.data); } catch { continue; } const market = by.get(r.cfg.toBase58()); if (!market) continue; this.stats.records++;
      if (r.mag === 0n) continue; const his = book.rows.get(r.portfolio.toBase58()), l = his?.p.legs.find((x) => mkt(x) === market && isOpen(x)), has = l && (l.side === 1) === r.isLong ? l.rawBasis : 0n; if (r.mag > has) this.stale.push({ rec: row.pubkey, cfg: r.cfg, market, portfolio: r.portfolio });
    }
  }

  /** what is due for the controllers of our own markets, or of users'. `cranks` = the budget has room for cranks; records are not asked, their scan had to wait for room already. What is not sent is due again in the next round */
  plan(markets: ReadonlyMap<string, Market>, slot: number, cranks = true, own = true): Item[] {
    const P = this.o.pins.riskController, t = this.o.now(), out: Item[] = []; if (!P) return out;
    if (cranks) for (const [k, x] of this.rcs) {
      const m = markets.get(k); if (x.own !== own || !x.lp || !m || m.status !== 0 || t - x.crankMs < (m.activeLegs > 0n ? CRANK_MS : CRANK_EMPTY_MS) || !this.o.batch.ready(`rc:${k}`, slot)) continue;
      out.push({ key: `rc:${k}`, group: "risk", own: x.own, text: `RC ${k.slice(0, 8)}`, ixs: [crank(P, { cfg: x.cfg, market: x.market, lpPortfolio: x.lp })] });
    }
    let n = 0; for (const s of this.stale) { const x = this.rcs.get(s.market), key = `rec:${s.rec.toBase58()}`; if (n >= SYNCS) break; if (!x || x.own !== own || !this.o.batch.ready(key, slot) || !this.o.budgets.try(s.market)) continue; n++; out.push({ key, group: "risk", own, text: `SYNC ${s.portfolio.toBase58().slice(0, 6)}…`, ixs: [syncRec(P, { cfg: s.cfg, takerPortfolio: s.portfolio, market: x.market, takerRec: s.rec })] }); }
    return out;
  }
  /** the node's own simulation said that these work, and nothing else depends on them: what was sent is done */
  sent(items: readonly Item[]): void { for (const i of items) if (this.o.batch.sentAt(i.key) !== null) { if (i.key.startsWith("rc:")) { this.stats.cranks++; const x = this.rcs.get(i.key.slice(3)); if (x) x.crankMs = this.o.now(); } else { this.stats.syncs++; this.stale = this.stale.filter((s) => `rec:${s.rec.toBase58()}` !== i.key); } this.o.batch.landed(i.key); } }
}
