/**
 * saver/e2e/machine.ts — tries to break one sentence: "whatever nodes and strangers do within these limits, a pool past its stop is served within N slots".
 *
 * A seed makes a whole world: one to three pools close to their stop, some with a side that is too large, winners and losers in them, prices that run away, nodes that refuse, hang, lag, lie and lose, strangers
 * who trade all the time, stand under their line where nobody can close them, or mark seats themselves, slots of 200 to 400 ms, one or two savers, and restarts. In every fourth one 60 to 150 seats of $5, or 400, sit in the first pool, on either side, half of the smaller crowds with little margin,
 * and somebody opens one more elsewhere every 8 slots. What is measured is read from the chain after every slot, and the programs are asked whether a pool is past its stop and a seat under its line (sim.ts, Watch).
 * An outsider with a good node and up to one other runs beside it: it may not say 2 while a saver works. In every sixth world no saver runs, and it has to. (The crowd, the outsider and the worlds without a saver only from seed 10,000,000 on)
 * From seed 20,000,000 on also strangers who hand a pool a little each time that it holds nothing, one unit or up to $300, for up to 60 winners of their own, and chains that take nothing under a higher fee, for a while or all the time.
 * From seed 28,000,000 on, in every other world, one more pool that is past its stop and holds one unit after the other, and 20 to 80 winners who ask for a close of one unit at a price that never comes as soon as the pool closes them, and drop it later: whoever does that must not step back in the row.
 * In each world no key may pay more above the lowest fee than its purse allows (purse.ts), whatever happens.
 *
 *   served   the pool is past its stop, winners stand against it: slots without one of them being marked or closed
 *   held     the same, but only a close counts
 *   out      slots until all of them are out
 *   left     what is left of the pool's money; paid = by the buffer
 *   under    a seat that op 22 would close: slots until it is closed
 *   stands   a mark half a percent or more away from its price: slots without a new one (while the pool is past its stop it has to wait)
 *
 * THE LIMITS (`LIMITS`): ONE node of each saver answers at least `perSec` requests a second when asked, is not further behind than `lag` slots, leaves nothing out, and has none of its other troubles for longer than `quiet` ms. The others may do whatever they like:
 * be dead, stand still, forge their clock, hide accounts, take transactions and lose them all.
 *   SEEDS=1-40 node --import tsx/esm src/lean/saver/e2e/machine.ts     prints one line a seed (LEAN_REAL_PROGRAMS=1)
 */
import { pathToFileURL } from "node:url";
import type { Pool, Seat } from "../../rewrite/e2e/seatworld.js";
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { moneyOf } from "../work.js";
import { Lanes } from "../lanes.js";
import { Bench, Outsider } from "../outsider.js";
import { Sim, U, Watch, crankOf, stepBack, type Habit, type Process } from "./sim.js";

export const LIMITS = { perSec: 2, lag: 35, quiet: 4_000 } as const;
/** a seat may be under its line for so long: the page says it */ const UNDER = 75; /** SOL a day that a key may pay above the lowest fee. From twenty million on it is less in most worlds, else a run is too short to use a purse up; on a chain that takes no low fee it is what it is on the day */ const PURSE = 1;
export interface Result { seed: number; what: string; served: number; held: number; out: number; left: number; paid: number; under: number; stands: number; wide: number; /** SOL that each worker paid from the start to the end */ sol: number; /** the most that a key paid above the lowest fee */ over: number; broke: number; slots: number; conserved: boolean; done: boolean; /** nobody saves in it */ alone: boolean; /** the chain takes no low fee */ dear: boolean; /** what the outsider said wrongly, or did not say */ told: string; /** a mistake of our code that it caught */ slip?: string }

/** the pool's book says it lost `part` of its money already */
export function prime(s: Sim, p: Pool, part: number): void {
  const { w } = s, a = w.get(p.cfg)!, m = w.M(p.l.market), { equity } = moneyOf(w.P(p.lp), m), d = Buffer.from(a.data); d.writeBigUInt64LE((equity * BigInt(Math.round(part * 1e6))) / 1_000_000n, 392); d.writeBigUInt64LE(m.markPrice, 400); d.writeBigUInt64LE(BigInt(w.slot), 408); w.set(p.cfg, d, a.owner, a.lamports);
}
const pick = <T>(s: Sim, l: readonly T[]): T => l[Math.floor(s.dice() * l.length)];

/** one node within the limits, and up to three that are not, in any order */
export function nodesOf(s: Sim): { habits: Habit[]; perMin: number } {
  const good: (() => Habit)[] = [
    () => ({}), () => ({ perSec: s.between(2, 5) }), () => ({ burst: { off: 2_000, every: 20_000 } }), () => ({ burst: { off: LIMITS.quiet, every: 60_000 } }), () => ({ hangs: s.between(0.02, 0.25) }), () => ({ fails: s.between(0.05, 0.4) }),
    () => ({ short: 0.5 }), () => ({ lag: Math.floor(s.between(2, LIMITS.lag)) }), () => ({ loses: s.between(0.1, 0.5) }), () => ({ takes: [300, 1_900] }),
  ], any: (() => Habit)[] = [...good, () => ({ nulls: s.between(0.01, 0.9) }), () => ({ stops: s.between(0, 60_000) }), () => ({ forges: pick(s, [-300, 30, 110, 200, 100_000]), nulls: pick(s, [0, 0.3]) }), () => ({ ahead: pick(s, [30, 200, 100_000]) }), () => ({ hangs: 1 }), () => ({ fails: 1 }), () => ({ loses: 1 }), () => ({ lag: 200, loses: 0.5 }), () => ({ short: 1, nulls: 0.2 })];
  const habits = Array.from({ length: Math.floor(s.dice() * 4) }, () => pick(s, any)()); habits.splice(Math.floor(s.dice() * (habits.length + 1)), 0, pick(s, good)()); return { habits, perMin: pick(s, [120, 240, 600]) };
}
/** those of the worlds below a million, which were found with the first version: two of them may be bad, and in small ways only */
function firstNodes(s: Sim): { habits: Habit[]; perMin: number } {
  const one = (): Habit => pick<() => Habit>(s, [
    () => ({}), () => ({ perSec: s.between(2, 5) }), () => ({ burst: { off: 2_000, every: 20_000 } }), () => ({ burst: { off: LIMITS.quiet, every: 60_000 } }), () => ({ hangs: s.between(0.02, 0.25) }), () => ({ fails: s.between(0.05, 0.4) }),
    () => ({ nulls: s.between(0.01, 0.2) }), () => ({ short: 0.5 }), () => ({ lag: Math.floor(s.between(2, LIMITS.lag)) }), () => ({ loses: s.between(0.1, 0.5) }), () => ({ takes: [300, 1_900] }), () => ({ ahead: pick(s, [30, 200, 100_000]), nulls: 0.3 }),
  ])();
  const n = 1 + Math.floor(s.dice() * 3), habits = Array.from({ length: n }, one); for (const [i, h] of habits.entries()) if (h.ahead && habits.slice(0, i).some((x) => x.ahead)) habits[i] = { perSec: LIMITS.perSec }; while (habits.some((h) => h.ahead) && habits.length < 3) habits.push({ perSec: LIMITS.perSec }); if (habits.every((h) => h.ahead || h.nulls || h.short)) habits.push({ perSec: LIMITS.perSec }); return { habits, perMin: pick(s, [120, 240, 600]) };
}

/** `only`: null unless the text of its pools and crowds matches */
export async function world(seed: number, only: RegExp): Promise<Result | null>; export async function world(seed: number): Promise<Result>;
export async function world(seed: number, only?: RegExp): Promise<Result | null> {
  const s = new Sim(seed), { w } = s, fast = s.between(200, 400); s.slotMs = [fast, Math.min(400, fast + s.between(0, 100))]; const early = seed % 5 === 0, what: string[] = [`${Math.round(fast)}ms${early ? " early" : ""}`], savers: Process[] = [], pools: { p: Pool; seats: Seat[]; see: Watch; up: boolean }[] = [];
  const dear = seed >= 2e7 && s.dice() < 0.25, feeDay = seed < 2e7 || dear ? PURSE : pick(s, [1, 0.01, 0.001, 0.001]); let workers = 0, /** a pool is handed one unit after the other, without end: that the outsider says 2 for it is written on the page */ units = "", start = (): Process => { throw new Error(); }; const begin = (): string => { const { habits, perMin } = (seed < 1e6 ? firstNodes : nodesOf)(s), two = s.dice() < 0.4; workers = habits.length * (two ? 2 : 1); start = () => s.saver(habits.map((h) => s.node(h)), { perMin, feeDay }); savers.push(start()); if (two) savers.push(start()); return [habits.map((h) => JSON.stringify(h)).join(" "), `${perMin}/min`, ...(two ? ["two"] : [])].join(" "); };
  // (in every fifth world the savers run before there is a market: first one with a pool and no position, as on the first day)
  const begun = early ? begin() : ""; for (let i = 0, n = 1 + Math.floor(s.dice() * 3); i < n; i++) {
    const p = await s.market(`T${i}`, 50_000); if (early && !i) await s.run(80); const up = s.dice() < 0.7, many = 1 + Math.floor(s.dice() * 11), size = s.between(4_000, 9_000) / many, seats = Array.from({ length: many }, () => s.sit(p, size, up, s.between(5_000, 9_000)));
    const others = Math.floor(s.dice() * 6); for (let j = 0; j < others; j++) seats.push(s.sit(p, s.between(50, 500), !up, s.between(3_000, 9_000))); prime(s, p, s.between(0.16, 0.19)); pools.push({ p, seats, up, see: new Watch(s, p, seats) }); what.push(`${many}/${others}${up ? "+" : "-"}`);
  }
  // strangers: some trade all the time on a market of their own or on that of a pool, some mark seats before we do
  const crowd = Math.floor(s.dice() * 3) * 10; if (crowd) { const p = await s.market("CROWD", 50_000), all = Array.from({ length: crowd }, () => s.sit(p, 100, s.dice() < 0.5, 4_000)), here = pools[0].p, him = s.sit(here, 20, pools[0].up, 9_000); what.push(`crowd ${crowd}`); s.each.push((slot) => { if (slot % 2 === 0) w.fill(pick(s, all), s.dice() < 0.5, BigInt(Math.floor(s.between(1, 20))) * U); if (slot % 7 === 0) w.fill(him, slot % 14 === 0, U); }); }
  /** (the worlds below ten million stay as they were when they broke a keeper of ours: nothing of this is in them) */ const more = seed >= 1e7; if (more && s.dice() < 0.25) { const { p, seats, up } = pools[0], n = s.dice() < 0.3 ? 400 : 60 + Math.floor(s.dice() * 90), side = s.dice() < 0.5 ? up : !up, thin = s.dice() < 0.5, q = await s.market("ELSE", 50_000), had = seats.length; for (let i = 0; i < n; i++) try { seats.push(s.sit(p, 5, side, thin && n < 200 ? s.between(2_300, 3_500) : s.between(4_000, 9_000))); } catch { break; /* (the pool takes no more) */ } what.push(`small ${seats.length - had}${side ? "+" : "-"}${thin && n < 200 ? " thin" : ""}`); let n8 = 0; s.each.push((slot) => { if (slot % 8 === 0 && n8++ < 60) s.sit(q, 5, slot % 16 === 0, 9_000); }); }
  if (s.dice() < 0.3) { what.push("marks"); s.each.push((slot) => { if (slot % 3) return; const x = pick(s, pools), y = pick(s, x.seats); if (s.open(y)) w.send([ord.closeWinner(x.p.keys, { seat: y.seat, portfolio: y.pfl })]); }); }
  if (s.dice() < 0.3) { what.push("lands late"); w.lag = 1 + Math.floor(s.between(1, 8)); }
  /** (each mark waits then until its fee is there, up to 48 slots: that it is behind is true, and no fault) */ if (seed >= 2e7) {
    if (s.dice() < 0.5) { const { p, seats, up } = pools[0], n = pick(s, [0, 1, 10, 60]), his = s.sit(p, 1_000, !up, 20_000); for (let i = 0; i < n; i++) try { seats.push(s.sit(p, 5, up, 9_000)); } catch { break; } const usd = pick(s, [0, 5, 100, 300]), every = pick(s, [1, 3, 20]); what.push(`hands ${usd || "a unit"} every ${every}, ${n} of his`); s.each.push((slot) => { if (slot % every === 0 && !w.P(p.lp).legs.some((l) => l.rawBasis > 0n)) w.fill(his, up, usd ? BigInt(Math.round((usd * 1e12) / Number(w.M(p.l.market).markPrice))) : 1n, usd === 0); }); }
    // (a market of its own, its pool past its stop with nothing in it: there one unit after the other is all that is to be closed)
    if (seed >= 28e6 && s.dice() < 0.5) { const p = await s.market("BACK", 50_000), up = s.dice() < 0.5, n = 20 + Math.floor(s.dice() * 60), all = Array.from({ length: n }, () => s.sit(p, 70, up, 9_000)), two = [0, 1].map(() => s.sit(p, 60, up, 9_000)), his = s.sit(p, n * 70 + 120, !up, 20_000), late = pick(s, [1, 1, 2, 4]), leg = () => w.P(p.lp).legs.find((l) => l.rawBasis > 0n);
      for (let i = 0, l = leg(); i < 6 && l; i++, l = leg()) w.fill((l.side === 1) === up ? his : two[0], l.side !== 1, l.rawBasis, true); prime(s, p, 0.25); pools.push({ p, seats: [...all, ...two, his], up, see: new Watch(s, p, [...all, ...two, his]) }); what.push(`${n} step back after ${late}${up ? "+" : "-"}`);
      units = p.l.market.toBase58().slice(0, 6); stepBack(s, p, all, late); s.each.push(() => { if (!leg()) w.fill(his, up, 1n, true); }); }
    if (!dear) what.push(`purse ${feeDay}`); else { const fee = pick(s, [20_000, 300_000, 1_000_000]), on = pick(s, [40, 300, 1e9]); what.push(`dear ${fee} for ${on}`); let from = 0; s.each.push((slot) => { from ||= slot; s.floor = slot - from > 60 && slot - from < 60 + on ? fee : 0; }); }
  }
  if (only && !only.test(what.join(" "))) return null; let slow = true; const alone = more && !early && s.dice() < 1 / 6; what.push(alone ? "nobody" : begun || begin()); if (alone && s.dice() < 0.6) { const n = pick(s, [5, 95]); slow = n > 50; what.push(`cranked ${n}`); s.each.push((slot) => { if (slot % n === 0) for (const x of pools) w.send([crankOf(w, x.p.l)]); }); }
  const good = s.node(), eyes = new Lanes<Outsider>({ nodes: !more || s.dice() < 0.5 ? [good] : [s.node(pick(s, [{ hangs: 1 }, { nulls: 0.5 }, { stops: 20_000 }, { short: 1 }, { lag: 60 }] as Habit[])), good], clock: s.clock, log: () => undefined, make: (nodes) => new Outsider({ nodes, pins: s.pins, log: () => undefined }) }), bench = new Bench(() => eyes.is, () => s.t), ends = new AbortController(); if (more) void eyes.run(ends.signal); else ends.abort(); let told = "", two = 0; s.each.push((slot) => { if (slot % 4 === 0 && !ends.signal.aborted) { const v = bench.verdict(); if (v.code === 2) { two ||= slot; if (!alone && !(dear && v.reasons[0].startsWith("the mark of")) && !(units && v.reasons[0].startsWith(`the pool of ${units} `))) told ||= `${slot}: ${v.reasons[0]}`; } } });
  if (!alone && s.dice() < 0.4) { what.push("restarts"); let at = w.slot + 60 + Math.floor(s.between(0, 200)), back = 0; s.each.push((slot) => { if (slot === at) { s.kill(savers[0]); back = slot + Math.floor(s.between(2, 15)); } if (slot === back) { savers[0] = start(); at = slot + 60 + Math.floor(s.between(0, 200)); } }); }
  await s.run(40); for (const x of pools) s.price(x.p, x.up ? s.between(1.6, 5) : s.between(0.2, 0.6)); const from = w.slot, winners = () => pools.every((x) => !x.seats.some((y) => s.open(y) && (Number(w.P(y).legs[0].side) === 1) === x.up)); await s.run(700, () => (alone ? two > 0 : pools.every((x) => x.see.over.length > 0 && w.slot - x.see.lastOver > 60) || pools.some((x) => x.see.over.length > 200))); const done = winners(), worse = Math.max(...pools.map((x) => Math.max(x.see.longest, x.see.under, x.see.stands))); const long = Math.max(...pools.map((x) => Math.max(x.see.over.length, slow ? x.see.away : 0))); if (alone && !two && (worse > 150 || long > 300)) told = `it says nothing after ${Math.max(worse, long)} slots`; ends.abort();
  const r: Result = { seed, what: what.join(" "), served: Math.max(...pools.map((x) => x.see.longest)), held: Math.max(...pools.map((x) => x.see.held)), out: Math.max(...pools.map((x) => x.see.over.length)), left: Math.min(...pools.map((x) => x.see.left)), paid: Math.max(...pools.map((x) => x.see.paid)), under: Math.max(...pools.map((x) => x.see.under)), stands: Math.max(...pools.map((x) => x.see.stands)), wide: Math.max(...pools.map((x) => x.see.wide)), sol: s.savers.reduce((n, x) => n + x.paid().sol, 0) / Math.max(1, workers), over: Math.max(0, ...s.savers.map((x) => x.paid().over)), broke: pools.reduce((n, x) => n + x.see.broke.size, 0), slots: w.slot - from, conserved: w.conserved() === 0n, done, alone, dear, told, slip: s.lines.find((l) => /SENDING failed|(ROUND|DUE).*(Cannot |undefined|is not )/.test(l)) ?? (s.fullest().part > 0.5 ? `UNITS ${s.fullest().ops}` : s.savers.map((x) => x.paid()).filter((x) => x.over > feeDay / 4 + (feeDay * x.ms) / 86_400_000).map((x) => `PURSE ${x.over} SOL in ${x.ms} ms`)[0]) };
  for (const k of s.savers) k.stop.abort(); if (process.env.TELL) console.log(s.lines.slice(-Number(process.env.TELL)).join("\n"), "\n", JSON.stringify(s.savers.map((k) => k.is.facts()))); return r;
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  let bad = 0; const most = Number(process.env.MOST ?? 75), /** a close may take its mark, and one try that is lost */ heldMost = 110; const [a, b] = (process.env.SEEDS ?? "1-10").split("-").map(Number), until = performance.now() + 1_000 * Number(process.env.SECS ?? 1e6); for (let i = a; i <= (b ?? a) && performance.now() < until; i += Number(process.env.STEP ?? 1)) { const t = performance.now(); try { const r = await world(i), fail = (!r.alone && (r.served > most || r.held > heldMost || (r.stands > most && !r.dear) || r.under > UNDER || r.paid > 0.01 || r.broke > 0 || r.left < 0.75)) || !r.conserved || !!r.told || !!r.slip; if (fail) bad++; console.log(`${String(i).padStart(4)} served ${String(r.served).padStart(3)} held ${r.held} out ${String(r.out).padStart(3)} left ${(r.left * 100).toFixed(1)} paid ${r.paid.toFixed(2)} under ${r.under} stands ${r.stands} wide ${r.wide} broke ${r.broke} sol ${r.sol.toFixed(5)} over ${r.over.toFixed(5)} ${r.done ? "" : "(some stay) "}${r.conserved ? "" : "NOT CONSERVED "}${r.slots} slots ${((performance.now() - t) / 1000).toFixed(0)}s | ${r.what}${r.slip ? ` ${r.slip}` : ""}${r.told ? ` OUTSIDER ${r.told}` : ""}${fail ? " <- BROKEN" : ""}`); } catch (e) { bad++; console.log(`${i} ERROR ${(e as Error).stack?.split("\n").slice(0, 3).join(" ")}`); } } process.exit(bad ? 1 : 0);
}
