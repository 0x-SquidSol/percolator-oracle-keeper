/** Two signs that somebody takes money out of a market's loss buffer (percolator#457). Only alarms: nothing is sent because of them. */
import { isOpen, mkt, type Mkt, type Pfl } from "../rewrite/core.js";
import { math, sideOfMarket } from "../rewrite/vendor/core2/index.js";

const HOUR_MS = 3_600_000, EVERY_MS = 60_000, /** a portfolio has to stay like that for this long: one that is being closed does not count */ STAYS_MS = 60_000, /** and its position has to be worth $10 at least */ WORTH = 10_000_000n;
const usd = (x: bigint) => `$${(Number(x) / 1e6).toFixed(2)}`;

export class Drains {
  /** market -> the most that its buffer had in each minute of the last hour */ private had = new Map<string, { ms: number; value: bigint }[]>();
  /** portfolio and market -> since when he has almost nothing locked there */ private bare = new Map<string, number>();
  /** buffers that fell by more than 2 % within an hour, by market */ falling = new Map<string, string>();
  /** portfolios with a position and less than a twentieth of its maintenance margin locked */ unlocked = new Map<string, string>();

  look(served: ReadonlyMap<string, { name: string }>, markets: ReadonlyMap<string, Mkt>, rows: Iterable<{ p: Pfl }>, pools: ReadonlySet<string>, t: number): void {
    // (what is not served at this moment keeps its hour: a market comes and goes as its last position is closed and the next one opened)
    const had: Drains["had"] = new Map([...this.had].filter(([k, l]) => !served.has(k) && l.length > 0 && t - l.at(-1)!.ms <= HOUR_MS)), bare: Drains["bare"] = new Map();
    this.falling = new Map(); this.unlocked = new Map();
    for (const [k, s] of served) {
      const m = markets.get(k), l = (this.had.get(k) ?? []).filter((x) => t - x.ms <= HOUR_MS), last = l.at(-1);
      had.set(k, l); if (!m) continue;
      if (!last || t - last.ms >= EVERY_MS) l.push({ ms: t, value: m.buffer }); else if (m.buffer > last.value) last.value = m.buffer;
      const top = l.reduce((n, x) => (x.value > n ? x.value : n), 0n);
      if (m.buffer * 100n < top * 98n) this.falling.set(k, `the loss buffer of ${s.name} fell from ${usd(top)} to ${usd(m.buffer)} within an hour`);
    }
    for (const { p } of rows) {
      if (pools.has(p.key)) continue;
      for (const l of p.legs) {
        const k = mkt(l), m = markets.get(k), s = served.get(k); if (!m || !s || !isOpen(l)) continue;
        const worth = (math.worth(sideOfMarket(m, l.side), l.rawBasis) * m.markPrice) / 1_000_000n; if (worth < WORTH || l.lockedMm * 200_000n >= worth * m.mmBps) continue;
        const id = `${p.key}:${k}`, since = this.bare.get(id) ?? t; bare.set(id, since);
        if (t - since >= STAYS_MS) this.unlocked.set(id, `${p.key} has ${usd(worth)} of ${s.name} and only ${usd(l.lockedMm)} locked for it`);
      }
    }
    this.had = had; this.bare = bare;
  }
}
