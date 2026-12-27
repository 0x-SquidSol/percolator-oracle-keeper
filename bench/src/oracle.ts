/**
 * Somebody who sees the whole chain for free and only pays for what he sends: as many takeovers as fit in a transaction, least margin first, one slot after he saw the trouble. He tries every transaction before he
 * sends it and leaves out whoever would make it fail. It runs on the programs, so it shows that the plans of optimum.ts can really be done.
 */
import { ComputeBudgetProgram, PublicKey, Transaction, type TransactionInstruction } from "@solana/web3.js";
import bs58 from "bs58";
import { core } from "./lab/world.js";
import { closeUnder } from "../../src/lean/rewrite/vendor/companions/orders.js";
import { txSize, readMarket } from "../../src/lean/rewrite/core.js";
import { simulateRefresh, math } from "../../src/lean/rewrite/vendor/core2/index.js";
import type { Man, Stage, start } from "./run.js";
import type { Mk } from "./lab.js";
/** never buys on a user's market at a mark further from the feed than the fee pays */
const open = (q: { m: Mk; side: number }) => q.m.kind !== "user" || q.side * (q.m.mark - Number(q.m.feed.price) / 1e6) <= q.m.fee * q.m.mark;
interface Job { x: Man; broke: boolean; /** his gains cover what he owes, once those who owe them are asked to pay */ pay?: boolean; m: Mk; order: number }
export const oracle: typeof start = (st: Stage) => {
  const { lab, s } = st, P = lab.ids.percolator, dex = lab.dex.publicKey, me = lab.keeperKey, hand = new Map<Mk, any>(), most = s.node.burst ?? Math.max(20, s.node.rate); let on = true, tokens = most, n = 0, seen = new Set<Man>();
  const job = (x: Man): Job | null => {
    const l = lab.look(x.key, x.t.pfl, true); if (!l?.trouble) return null; const b = lab.book(x.key, x.t.pfl)!, legs = b.legs.filter((q) => q.units > 0n && q.m.status === 0).sort((p, q) => q.un * q.m.mark - p.un * p.m.mark); if (!legs.length) return null; const order = l.money / l.mm; if (legs[0].m.pool || l.broke) return { x, broke: l.broke, pay: l.broke && l.gains + l.money > 0, m: legs[0].m, order }; const may = legs.filter(open); if (!may.length) return null; if (b.legs.length === 1) return { x, broke: false, m: legs[0].m, order };
    const p = lab.P(x.t.pfl), mk = new Map(p.legs.map((q) => [q.market.toBase58(), readMarket(q.market, lab.get(q.market)!.data)])), r: any = simulateRefresh(p, mk as any, BigInt(lab.slotNo)); if (!r.ok) return { x, broke: true, pay: l.gains + l.money > 0, m: legs[0].m, order }; const q = r.portfolio, gains = q.legs.reduce((a: bigint, y: any) => a + y.posPnl, 0n), can = may.filter((y) => { const z = q.legs.find((v: any) => v.market.equals(y.m.key)); return z && math.takeoverAllowed(q.capital, q.totalLockedMm, q.totalMm, { lock: z.lockedMm, mm: z.cachedMm, unpaid: z.posPnl }, gains); }); return can.length ? { x, broke: false, m: can[0].m, order } : null;
  };
  const parts = (j: Job, used: Set<Mk>): TransactionInstruction[] => {
    const p = lab.P(j.x.t.pfl), keys = core.marketsOf(p).map((q) => q.market); if (j.broke && j.pay) { const who = new Set<any>(); for (const q of lab.book(j.x.key, j.x.t.pfl)!.legs) if (q.units > 0n && Number((q.side > 0 ? q.m.kL : q.m.kS) - q.entry) > 0) who.add((st as any).maker(q.m)); return [...[...who].map((t) => core.refreshPortfolio(P, { dex, portfolio: t.pfl, markets: core.marketsOf(lab.P(t)).map((q) => q.market) })), core.refreshPortfolio(P, { dex, portfolio: j.x.t.pfl, markets: keys })]; } if (j.broke) return [core.liquidatePortfolio(P, { dex, portfolio: j.x.t.pfl, markets: keys })]; let h = hand.get(j.m); if (!h) { h = lab.taker(100_000_000_000_000n); hand.set(j.m, h); } const own = lab.P(h);
    return [...(own.legs.length && !used.has(j.m) ? [core.refreshPortfolio(P, { dex, portfolio: h.pfl, markets: core.marketsOf(own).map((q) => q.market) })] : []), core.refreshPortfolio(P, { dex, portfolio: j.x.t.pfl, markets: keys }), core.takeover(P, { dex, loserPortfolio: j.x.t.pfl, takerPortfolio: h.pfl, taker: me.publicKey, markets: keys, market: j.m.key, contracts: 1n << 62n })];
  };
  lab.ticks.push(() => {
    if (!on || !lab.open) return; tokens = Math.min(most, tokens + (s.node.rate * s.slotMs) / 1_000); const jobs: Job[] = [], next = new Set<Man>(); for (const x of st.men) { const j = lab.look(x.key, x.t.pfl)?.trouble === false ? null : job(x); if (!j) continue; next.add(x); if (seen.has(x)) jobs.push(j); } seen = next; let list = jobs.sort((a, b) => a.order - b.order);
    while (tokens >= 1 && list.length) {
      const pool = list[0].m.pool && !list[0].broke ? list[0].m : null, tx: Job[] = []; let ixs: TransactionInstruction[] = [], bad = new Set<Job>(), raw!: Transaction;
      const build = (l: Job[]) => { const used = new Set<Mk>(), all: { j: Job; ixs: TransactionInstruction[] }[] = []; for (const j of l) { all.push({ j, ixs: parts(j, used) }); if (!j.broke) used.add(j.m); } return all; };
      if (pool) { for (const j of list) if (j.m === pool && !j.broke && tx.length < 7) tx.push(j); ixs = [closeUnder(pool.pool!.keys, { relayCfg: pool.l.relay, source: pool.feed.key, seats: tx.map((j) => ({ portfolio: j.x.t.pfl, seat: (j.x.t as any).seat })) })]; }
      else { let misses = 0; for (const j of list) { if (j.m.pool && !j.broke) continue; const l = build([...tx, j]).flatMap((y) => y.ixs); if (tx.length && txSize([ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ...l], me.publicKey) > 1_232) { if (++misses > 4) break; continue; } tx.push(j); ixs = l; } }
      for (let tries = 0; ; tries++) { raw = new Transaction({ feePayer: me.publicKey, recentBlockhash: PublicKey.default.toBase58() }).add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 - (n++ % 5_000) }), ...ixs); raw.sign(me); if (pool) { if (process.env.BENCH_SAY) { const v = lab.raw(raw.serialize(), true); console.error(lab.slotNo, "op 22", v.err ?? "ok", v.logs.slice(-4).join(" | "), tx.map((j) => [j.order.toFixed(4), pool.mark, Number(pool.feed.price) / 1e6]).join(" ")); } break; } const v = lab.raw(raw.serialize(), true); if (!v.err || !tx.length) break;
        const all = build(tx); let at = v.err.index - 1, k = 0; while (k < all.length && at >= all[k].ixs.length) at -= all[k++].ixs.length; const j = tx[Math.min(k, tx.length - 1)]; if (j.pay) j.pay = false; else if (v.err.code === 107 && !j.broke) j.broke = true; else { tx.splice(tx.indexOf(j), 1); bad.add(j); } ixs = build(tx).flatMap((y) => y.ixs); if (tries > 30) { tx.length = 0; break; } }
      const gone = new Set<Job>([...tx, ...bad]); list = list.filter((j) => !gone.has(j)); if (!tx.length) continue; tokens--; lab.requests++; lab.sentTx++; (lab as any).mail.push({ raw: raw.serialize(), tx: raw, sig: bs58.encode(raw.signature!), at: lab.slotNo, until: lab.slotNo + 1 }); (lab as any).deliver();
    }
  }); return { keeper: null, stop: () => { on = false; } };
};
/** a control: it asks its node for the slot every second and sends nothing. What it fails by is what happens to the traders (`bench/controls.sh`) */
export const asleep: typeof start = (st: Stage) => { const h = setInterval(() => void (st.lab.rpc as any).getSlot().catch(() => undefined), 1_000); return { keeper: null, stop: () => clearInterval(h) }; };
