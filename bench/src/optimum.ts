/**
 * What could have been reached at best with the same prices and the same number of requests, by somebody who knows every price in advance and reads for free. Floats, no programs: `check.ts` compares its steps with them.
 *
 *   ideal    everybody is served in the next slot, whatever it costs in requests: the money that each trader keeps then is what losses are measured against
 *   plan     the best of many plans that keep to the budget: a loss above it was avoidable
 *   floor    no plan at all does better than this (a proof by counting, see `floorOf`): a loss below it is the budget's fault, not the keeper's. Between floor and plan nobody knows
 */
export interface Term { core?: number; mm: number; minMm: number; fee: number; pool: boolean; /** a market of a user: there we never buy at a mark that is further from the feed than the fee pays (docs/lean-keeper-rewrite.md), or its owner could sell to us at an old price */ user?: boolean }
export interface Man { /** the slot from which on he is there */ from?: number; /** money that somebody paid in later, before slot `s` */ puts?: { s: number; usd: number }[]; money: number; legs: { m: number; side: 1 | -1; q: number }[] }
export interface Input { terms: Term[]; /** marks[slot][market], feeds the same: slot 0 is the start */ marks: Float64Array[]; feeds: Float64Array[]; men: Man[]; /** requests for each slot, and most in store */ perSlot: number; burst: number }
export interface Outcome { loss: number; debt: number; lost: number; starved: number; longest: number; sent: number; served: number; kept: Float64Array; how: string }
/** bytes of a transaction: what it always has, each market, each portfolio that takes over (one for each market), each loser. Seats of one pool, broke ones of one market */
const ROOM = 1_232 - 238, PER_MARKET = 33, PER_HAND = 43, PER_LOSER = 55, SEATS = 7, BROKE = 24;

interface Live { puts?: Man["puts"]; money: number; legs: { m: number; side: 1 | -1; q: number }[]; at: number; elig: number; broke: number; debt: number; since: number; wait: number; starved: boolean; spell: boolean }
const mmOf = (t: Term, q: number, mark: number) => (q > 0 ? Math.max(t.minMm, q * mark * t.mm) : 0);
const paid = (x: { puts?: Man["puts"] }, a: number, b: number): number => { let n = 0; if (x.puts) for (const p of x.puts) if (p.s > a && p.s <= b) n += p.usd; return n; };
/** op 22 leaves a seat alone while its margin would do at the feed's price, if that is better for it than the mark: what it would gain up to there */
const upTo = (I: Input, x: Live, s: number): number => { const l = x.legs[0]; return x.legs.length === 1 && I.terms[l.m].pool ? Math.max(0, l.side * l.q * (I.feeds[s][l.m] - I.marks[s][l.m])) : 0; };
/** ... and while the mark is more than a hundredth from the price it leaves alone whoever has Core's own margin at the mark (c47) */
const leftAlone = (I: Input, x: Live, s: number, e: number): boolean => { const l = x.legs[0]; if (x.legs.length !== 1 || !I.terms[l.m].pool) return false; const t = I.terms[l.m], mark = I.marks[s][l.m]; return Math.abs(I.feeds[s][l.m] - mark) > mark / 100 && e >= Math.max(t.minMm, l.q * mark * (t.core ?? t.mm)); };
/** from the state at `at` on: when he is below his margin and when he owes more than he has, if nobody helps */
function scan(I: Input, x: Live): void {
  x.elig = x.broke = Infinity; if (!x.legs.length) return; const a = I.marks[x.at]; for (let s = x.at; s < I.marks.length; s++) { const b = I.marks[s]; let e = x.money + paid(x, x.at, s), mm = 0; for (const l of x.legs) { e += l.side * l.q * (b[l.m] - a[l.m]); mm += mmOf(I.terms[l.m], l.q, b[l.m]); } const waits = leftAlone(I, x, s, e); e += upTo(I, x, s); if (e < mm - 1e-9 && !waits && s < x.elig) x.elig = s; if (e < 0) { x.broke = s; return; } }
}
function move(I: Input, x: Live, s: number): number { const a = I.marks[x.at], b = I.marks[s]; let mm = 0; x.money += paid(x, x.at, s); for (const l of x.legs) { x.money += l.side * l.q * (b[l.m] - a[l.m]); mm += mmOf(I.terms[l.m], l.q, b[l.m]); } x.at = s; return mm; }
/** may somebody take a position of this side over here now? */
const open = (I: Input, l: { m: number; side: 1 | -1 }, s: number): boolean => { const t = I.terms[l.m]; return !t.user || l.side * (I.marks[s][l.m] - I.feeds[s][l.m]) <= t.fee * I.marks[s][l.m]; };
/** one takeover (or closing) that lands in slot `s`: as much as the program allows, that is just enough to be above the margin again */
export function serve(I: Input, x: Live, s: number): "none" | "taken" | "closed" {
  const mm = move(I, x, s); if (!x.legs.length || x.money + upTo(I, x, s) >= mm - 1e-9) return "none"; if (x.money < 0) { x.debt += -x.money; x.money = 0; x.legs = []; return "closed"; } if (x.money >= mm - 1e-9) return "none";
  const may = x.legs.filter((y) => open(I, y, s)); if (!may.length) return "none"; let l = may[0]; for (const y of may) if (y.q * I.marks[s][y.m] > l.q * I.marks[s][l.m]) l = y; const t = I.terms[l.m], p = I.marks[s][l.m];
  if (t.pool) { const f = I.feeds[s][l.m], px = l.side > 0 ? Math.min(p * (1 - t.fee), f) : Math.max(p * (1 + t.fee), f); x.money = Math.max(0, x.money + l.side * l.q * (px - p)); x.legs = []; return "taken"; }
  const own = mmOf(t, l.q, p), short = Math.min(mm - x.money, own), enough = (d: number) => (d + 7e-6) / (t.mm - t.fee) / p, least = Math.max(t.minMm / t.mm / p, enough(0)), want = Math.max(least, enough(short)), q = l.q - want <= least ? l.q : want; x.money -= Math.min(q * p * t.fee, (Math.max(0, own - short) * q) / l.q); l.q -= q; if (l.q < 1e-9) x.legs = x.legs.filter((y) => y !== l); return "taken";
}
interface Policy { name: string; order: "deadline" | "size" | "first" | "stake" | /** least money for his margin first */ "margin"; /** slots before the last moment at which a transaction that is not full goes */ lazy: number; /** full transactions wait too */ hold?: boolean; /** gives up those who can not all be saved, the least money first */ triage?: boolean }

export function play(I: Input, pol: Policy, perSlot = I.perSlot, burst = I.burst, ideal?: Float64Array): Outcome {
  const S = I.marks.length, men: Live[] = I.men.map((m) => ({ puts: m.puts, money: m.money, legs: m.legs.map((l) => ({ ...l })), at: m.from ?? 0, elig: 0, broke: 0, debt: 0, since: -1, wait: 0, starved: false, spell: false })); for (const x of men) scan(I, x);
  let tokens = burst, sent = 0, served = 0, wave: { x: Live }[] = []; const free = perSlot === Infinity, lost = new Set<Live>(), due = new Set<Live>(), wakes: Live[][] = Array.from({ length: S + 1 }, () => []); for (const x of men) if (x.elig < S) wakes[x.elig].push(x);
  if (pol.triage && ideal) { // everybody has one last moment: keep the most money that fits (jobs with deadlines: a greedy choice is the best one)
    const first = Math.min(...men.map((x) => x.elig)), jobs = men.map((x, i) => ({ x, v: ideal[i] + debtAt(I, x), d: x.broke })).filter((j) => j.d < Infinity).sort((a, b) => a.d - b.d), kept: typeof jobs = []; for (const j of jobs) { kept.push(j); if (kept.length > 12 * (burst + perSlot * Math.max(0, j.d - first))) { let w = 0; for (let i = 1; i < kept.length; i++) if (kept[i].v < kept[w].v) w = i; lost.add(kept[w].x); kept.splice(w, 1); } }
  }
  for (let s = 0; s < S; s++) {
    tokens = free ? Infinity : Math.min(burst, tokens + perSlot);
    for (const { x } of wave) { const had = x.since; const r = serve(I, x, s); if (r === "taken" || r === "closed") { served++; if (r === "closed" && !x.spell) x.starved = true; x.wait = Math.max(x.wait, s - had); x.since = -1; } scan(I, x); due.delete(x); if (x.elig <= s) { due.add(x); x.since = s; } else if (x.elig < S) wakes[x.elig].push(x); } wave = [];
    for (const x of wakes[s]) if (x.elig === s && !due.has(x)) { due.add(x); x.since = s; } if (!due.size || s === S - 1) continue;
    const b = I.marks[s]; if (pol.order === "margin") for (const x of due) move(I, x, s); const key = (x: Live) => (pol.order === "deadline" ? x.broke : pol.order === "first" ? x.since : pol.order === "margin" ? x.money / Math.max(1e-9, x.legs.reduce((n, l) => n + mmOf(I.terms[l.m], l.q, b[l.m]), 0)) : -x.legs.reduce((n, l) => n + l.q * b[l.m], 0) * (pol.order === "stake" ? 1 / (1 + Math.max(0, x.broke - s)) : 1)), list = [...due].filter((x) => { if (x.broke <= s || x.legs.some((l) => open(I, l, s))) return true; x.since = s; return false; }).map((x) => ({ x, k: key(x) + (lost.has(x) ? 1e12 : 0) })).sort((p, q) => p.k - q.k);
    const left = new Set(list.map((l) => l.x)); while (tokens >= 1 && left.size) { // one transaction: the first in the order, and whoever fits beside him
      let room = ROOM, seats = 0, dead = 0, urgent = Infinity; const has = new Set<number>(), keys = new Set<number>(), tx: Live[] = []; for (const { x } of list) { if (!left.has(x)) continue; let l = x.legs[0]; for (const y of x.legs) if ((y.q * b[y.m] > l.q * b[l.m] || !open(I, l, s)) && open(I, y, s)) l = y; const pool = I.terms[l.m].pool, broke = x.broke <= s; let need = PER_LOSER + 10 * (x.legs.length - 1); if (broke) { if (dead >= BROKE) continue; need = 40; } else if (pool) { if (seats >= SEATS || (has.size && !has.has(l.m))) continue; need = 100; } if (!has.has(l.m) && !broke) need += PER_HAND; for (const y of x.legs) if (!keys.has(y.m)) need += PER_MARKET; if (need > room) { if (room < PER_LOSER) break; continue; } room -= need; if (!broke) has.add(l.m); for (const y of x.legs) keys.add(y.m); if (broke) dead++; else if (pool) seats++; tx.push(x); urgent = Math.min(urgent, x.broke); if (tx.length >= 24) break; }
      if (!tx.length) break; const full = room < PER_LOSER || seats >= SEATS; if (!(full && !pol.hold) && urgent - s > pol.lazy && urgent > s && tokens < burst - perSlot) break; tokens--; sent++; for (const x of tx) { left.delete(x); wave.push({ x }); }
    }
  }
  const kept = new Float64Array(men.length); let debt = 0, away = 0, starved = 0, longest = 0; men.forEach((x, i) => { move(I, x, S - 1); if (x.money < 0) { x.debt -= x.money; x.money = 0; x.starved = true; } if (x.since >= 0) x.wait = Math.max(x.wait, S - 1 - x.since); kept[i] = Math.max(0, x.money - paid(x, -1, S)); debt += x.debt; if (ideal) away += Math.max(0, ideal[i] - kept[i]); if (x.starved) starved++; longest = Math.max(longest, x.wait); });
  return { loss: debt + away, debt, lost: away, starved, longest, sent, served, kept, how: pol.name };
}
function debtAt(I: Input, x: Live): number { if (x.broke === Infinity) return 0; const y = { ...x, legs: x.legs.map((l) => ({ ...l })) }; move(I, y, I.marks.length - 1); return Math.max(0, -y.money); }

export const POLICIES: Policy[] = [];
for (const triage of [false, true]) for (const lazy of [1, 4, 12, 30, 80, 200]) for (const hold of [false, true]) POLICIES.push({ name: `last moment first, ${lazy} slots before${hold ? ", all wait" : ""}${triage ? ", some given up" : ""}`, order: "deadline", lazy, hold, triage });
for (const order of ["size", "stake", "first", "margin"] as const) for (const lazy of [12, 200]) POLICIES.push({ name: `${order} first, ${lazy} slots before`, order, lazy });

/** the best plan found, what everybody keeps when requests cost nothing, and what no plan can beat */
export function optimum(I: Input): { ideal: Float64Array; plan: Outcome; floor: number } {
  const free = play(I, { name: "at once", order: "first", lazy: Infinity }, Infinity, Infinity), ideal = free.kept; let plan: Outcome | null = null; for (const p of POLICIES) { const r = play(I, p, I.perSlot, I.burst, ideal); if (!plan || r.loss < plan.loss) plan = r; if (plan.loss < 0.01) break; }
  // (late is sometimes better: whoever waits for a price that comes back keeps more. So the plans may correct the ideal, never the other way round)
  return { ideal, plan: plan!, floor: Math.min(plan!.loss, floorOf(I, ideal)) };
}
/** does he get over zero again by himself after he was broke? Then missing him may cost nothing */
function back(I: Input, x: Live): boolean { if (x.broke === Infinity) return false; const a = I.marks[x.at]; for (let s = x.broke; s < I.marks.length; s++) { let e = x.money + paid(x, x.at, s); for (const l of x.legs) e += l.side * l.q * (I.marks[s][l.m] - a[l.m]); if (e > 0) return true; } return false; }
/**
 * Everybody who would go broke needs one service at least, before that moment. A request serves 17 at most, and until second t there were no more than `burst + rate * t` of them since the first trader got into trouble.
 * Whoever is not served loses what he would have kept, and his debt is somebody's loss. Which ones to leave out so that the least is lost: the classic problem of jobs with deadlines, solved exactly.
 */
export function floorOf(I: Input, ideal: Float64Array): number {
  const men = I.men.map((m, i) => { const x: Live = { puts: m.puts, money: m.money, legs: m.legs, at: m.from ?? 0, elig: 0, broke: 0, debt: 0, since: -1, wait: 0, starved: false, spell: false }; scan(I, x); return { x, v: back(I, x) ? 0 : ideal[i], pool: m.legs.length === 1 && I.terms[m.legs[0].m].pool }; }), first = Math.min(...men.map((j) => j.x.elig)), jobs = men.filter((j) => j.x.broke < Infinity).sort((a, b) => a.x.broke - b.x.broke); let out = 0; const kept: typeof jobs = []; let need = 0;
  for (const j of jobs) { const w = j.pool ? 1 / SEATS : PER_LOSER / ROOM; kept.push(j); need += w; if (need > I.burst + I.perSlot * (j.x.broke - first + 1)) { let k = 0; for (let i = 1; i < kept.length; i++) if (kept[i].v < kept[k].v) k = i; out += kept[k].v; need -= kept[k].pool ? 1 / SEATS : PER_LOSER / ROOM; kept.splice(k, 1); } }
  return out;
}

/** the smallest number of requests a second with which a plan loses less than a thousandth of the money at stake: what the crowd needs, whoever serves it */
export function enough(I: Input, slotMs: number): number {
  const free = play(I, { name: "at once", order: "first", lazy: Infinity }, Infinity, Infinity), ideal = free.kept, most = I.men.reduce((n, m) => n + m.money, 0) / 1_000, few = POLICIES.filter((p) => !p.triage && (p.lazy === 12 || p.lazy === 200)), can = (r: number) => few.some((p) => { const x = play(I, p, (r * slotMs) / 1_000, Math.max(20, r), ideal); return x.debt <= free.debt + 0.01 && x.loss <= free.debt + most; });
  let a = 0, b = 0.25; while (b < 512 && !can(b)) { a = b; b *= 2; } for (let i = 0; i < 4 && b - a > 0.05 * b; i++) { const c = (a + b) / 2; if (can(c)) b = c; else a = c; } return Math.round(b * 100) / 100;
}
