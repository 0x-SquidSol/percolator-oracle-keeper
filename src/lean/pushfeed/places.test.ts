/**
 * The rule of the places, the other way round: what must never happen, looked for in every world that is small enough to be searched to its end, and in many large ones. The searches run the real `Places`; only the world around it is made up.
 *   While a token with open positions has a place, nothing that others do, no accounts that come free and no restart takes it away; and never more than the tokens and accounts there are.
 *   A robot that has lost its list is given one, whichever: of those on it nobody loses the place either.
 * PLACES_ALL=i/n runs part i of n of everything; without it a part that takes seconds.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Places, type Awake, type Most } from "./places.ts";

/** what a token's pools take: at least, really, at most */
type Kind = readonly [number, number, number];
const KINDS: Kind[] = Array.from({ length: 9 }, (_, i) => { const pools = Math.ceil((i + 1) / 3); return [pools, i + 1, 3 * pools]; });
const [part, parts] = (process.env.PLACES_ALL ?? "0/0").split("/").map(Number) as [number, number], rnd = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };

/** One robot and the chain it looks at. `at`: 0 = asleep, ended or not made yet, 1 = awake without a position, 2 = with one; `order`: who is awake, longest first; `held`: who has a place; `known`: whose cost two providers have told */
interface State { at: number[]; order: number[]; held: number[]; known: boolean[] }
const name = (i: number) => `t${i}`, id = (f: string) => Number(f.slice(1)), sum = (l: number[]) => l.reduce((a, b) => a + b, 0);
/**
 * Every state that can be reached by coming, opening, closing, ending, a cost that becomes known, a look and a restart: so all orders of all of them, of any length. It begins with every list there is that fits, in every world there is, at whatever moment:
 * nobody has a place, all have one, or an operator gave a list, an old one or that of another robot; so losing the list and being given one leads nowhere new. Who has a place stands in front of `order`, by name: how long it has been awake is not asked again.
 */
function explore(kinds: Kind[], most: Most, launch: number): { states: number; looks: number } {
  let s!: State; const n = kinds.length, first = kinds.slice(0, launch).map((_, i) => name(i)), real = (l: number[]) => sum(l.map((i) => kinds[i]![1]));
  const robot = new Places({ most, first, cost: (f) => { const i = id(f), [lo, now, hi] = kinds[i]!; return s.known[i] ? [now, now] : [lo, hi]; } }, 9), load = (x: State) => { s = x; robot.held = x.held.map(name); };
  const key = (x: State) => `${x.at.join("")}${x.order.join("")}|${x.held.join("")}|${x.known.map(Number).join("")}`;
  const unknown = kinds.map(() => false), seen = new Set<string>(), todo: State[] = []; let looks = 0;
  const to = (x: State) => {
    // while all that have a place fit together, their order says nothing
    let h = x.held; if (real(h) <= most.accounts) h = x.held = [...h].sort(); x.order = [...h.filter((i) => x.order.includes(i)), ...x.order.filter((i) => !h.includes(i))];
    const k = key(x); if (!seen.has(k)) { seen.add(k); todo.push(x); }
  }, set = <T>(l: T[], i: number, v: T) => l.map((y, j) => (j === i ? v : y));
  const world = (at: number[], order: number[]) => { for (let l = 0; l < 2 ** n; l++) { const held = kinds.flatMap((_, i) => ((l >> i) & 1 ? [i] : [])), all = [...new Set([...held, ...first.map(id)])]; if (all.length <= most.tokens && real(all) <= most.accounts) to({ at, order, held, known: unknown }); } at.forEach((v, i) => { if (!v) for (const w of [1, 2]) world(set(at, i, w), [...order, i]); }); }; world(kinds.map(() => 0), []);
  for (let x = todo.pop(); x; x = todo.pop()) {
    const c = x; for (let i = 0; i < n; i++) {
      if (c.at[i] === 0) to({ ...c, at: set(c.at, i, 1), order: [...c.order, i] }); else { to({ ...c, at: set(c.at, i, c.at[i] === 1 ? 2 : 1) }); to({ ...c, at: set(c.at, i, 0), order: c.order.filter((j) => j !== i) }); }
      if (!c.known[i] && kinds[i]![0] !== kinds[i]![2]) to({ ...c, known: set(c.known, i, true) });
    }
    if (c.known.some(Boolean)) to({ ...c, known: unknown });
    // a look
    looks++; load(c); const say = () => `${JSON.stringify({ kinds, most, launch, before: c, after: robot.held })}`, had = c.held, fitted = real([...new Set([...had, ...first.map(id)])]) <= most.accounts, all = robot.seats().served.map(id);
    if (fitted) assert.ok(had.every((i) => all.includes(i)), `not served though it has a place: ${say()}`);
    robot.give(c.order.map((i, k): Awake => ({ f: name(i), pos: c.at[i] === 2, since: k }))); const seats = robot.seats(), now = seats.served.map(id), paid = first.map(id);
    assert.ok(paid.every((i) => now.includes(i)) && now.length === new Set(now).size && now.length <= most.tokens && seats.accounts <= most.accounts, say());
    if (fitted) { assert.ok(had.every((i) => c.at[i] === 0 || now.includes(i)), `lost its place: ${say()}`); assert.ok(real(now) <= most.accounts, `more accounts than there are: ${say()}`); }
    if (now.every((i) => c.known[i])) assert.ok(real(now) <= most.accounts, say());
    if (now.length < most.tokens) for (const i of c.order) if (!now.includes(i)) assert.ok(seats.accounts + (c.known[i] ? kinds[i]![1] : kinds[i]![2]) > most.accounts, `a free place is not given out: ${say()}`);
    to({ ...c, held: robot.held.map(id) });
  }
  return { states: seen.size, looks };
}
test("places: whoever has positions keeps its place: every state of every small world, 4 tokens of all costs from 1 to 9 accounts, with and without a launch market", () => {
  const worlds = new Map<string, () => { states: number; looks: number }>();
  for (const [most, launch] of [[{ tokens: 3, accounts: 12 }, 0], [{ tokens: 4, accounts: 16 }, 0], [{ tokens: 3, accounts: 14 }, 1]] as [Most, number][]) for (let a = 0; a < KINDS.length; a++) for (let b = launch ? 0 : a; b < KINDS.length; b++) for (let c = b; c < KINDS.length; c++) for (let d = c; d < KINDS.length; d++) {
    // two worlds in which the same sums fit are one: the rule asks nothing else of a cost
    const kinds = [a, b, c, d].map((i) => KINDS[i]!); let fits = ""; for (let i = 0; i < 256; i++) { let n = 0; for (let j = 0; j < 4; j++) { const w = (i >> (2 * j)) & 3; if (w) n += kinds[j]![w - 1]!; } fits += n <= most.accounts ? 1 : 0; }
    const k = `${most.tokens} ${launch} ${kinds.map((x) => Number(x[0] === x[2])).join("")} ${fits}`; if (!worlds.has(k)) worlds.set(k, () => explore(kinds, most, launch));
  }
  const all = [...worlds.values()], mine = parts ? all.filter((_, i) => i % parts === part) : all.filter((_, i) => i % 397 === 0); let states = 0, looks = 0; const t = Date.now(); for (const f of mine) { const r = f(); states += r.states; looks += r.looks; }
  console.log(`${mine.length} of ${all.length} worlds, ${states} states, ${looks} looks, ${Date.now() - t} ms`); assert.ok(states > 10_000);
});

/**
 * Large ones: up to 100 places and 300 accounts, launch markets, three robots that look at different moments, start again with their store or lose it; everything else in any order. Positions are opened where somebody can: in a token that two robots served
 * not more than 18 minutes ago. What the orders feed serves (two of three lists) and somebody has positions in, it goes on serving; when a robot loses its list, what is on the two others. A robot without a list does not run and has no file, for as long as it takes;
 * then it is given one: an older copy of its own, or what another robot serves. Lists may differ, so the feed can serve more than one robot: `over` = the most, as a share of the limits, never above a half more.
 */
function large(seed: number): { looks: number; full: number; held: number; given: number; over: number } {
  const r = rnd(seed), pick = (n: number) => Math.floor(r() * n), big = r() < 0.7, most: Most = big ? { tokens: 20 + pick(81), accounts: 60 + pick(241) } : { tokens: 2 + pick(6), accounts: 9 + pick(20) }, launch = pick(1 + Math.min(big ? 10 : 2, Math.floor(most.accounts / 9)));
  const first = Array.from({ length: launch }, (_, i) => name(i)), kinds: Kind[] = [], at: number[] = [], since: number[] = [], priced: number[] = []; let t = 1, looks = 0, full = 0, heldPos = 0, given = 0, over = 0;
  const make = () => { const pools = 1 + (r() < 0.4 ? pick(3) : 0), fine = r() < 0.5 ? pick(pools + 1) : 0; kinds.push([pools, pools + 2 * fine, 3 * pools]); at.push(1); since.push(t); priced.push(-Infinity); };
  for (let i = 0; i < launch; i++) { make(); if (r() < 0.3) at[i] = 0; }
  const robots = [0, 1, 2].map(() => { const me = { known: new Set<number>(), on: true, places: undefined as unknown as Places, lists: [] as number[], copy: [] as string[] }; me.places = new Places({ most, first, cost: (f) => { const i = id(f), [lo, now, hi] = kinds[i]!; return me.known.has(i) ? [now, now] : [lo, hi]; } }, 9); return me; }), real = (l: number[]) => sum(l.map((i) => kinds[i]![1]));
  const feed = () => { const n = new Map<number, number>(); for (const m of robots) for (const i of m.lists) n.set(i, (n.get(i) ?? 0) + 1); return new Set([...n].filter(([, k]) => k >= 2).map(([i]) => i)); };
  const look = (m: (typeof robots)[number]) => {
    looks++; const had = m.places.held.map(id), fits = real([...new Set([...had, ...first.map(id)])]) <= most.accounts; m.places.give(at.flatMap((v, i): Awake[] => (v ? [{ f: name(i), pos: v === 2, since: since[i]! }] : [])));
    const s = m.places.seats(), now = new Set(s.served.map(id)), say = () => JSON.stringify({ seed, looks, most, launch }); assert.ok(fits && now.size <= most.tokens && s.accounts <= most.accounts && real([...now]) <= most.accounts, `too many: ${say()}`);
    assert.ok(had.every((i) => !at[i] || now.has(i)), `lost its place: ${say()}`); heldPos += at.filter((v, i) => v === 2 && now.has(i)).length; if (at.some((v, i) => v && !now.has(i))) full++; m.lists = [...now];
  };
  for (let step = 0; step < (big ? 60 : 200); step++) {
    t += 60 * (1 + pick(3)); const k = r(), rate = big ? 12 : 1;
    for (let j = 0; j < rate; j++) { const live = at.length, i = pick(live || 1), q = r(); if (!live || (q < 0.35 && live < 400)) { t++; make(); } else if (q < 0.75) { if (at[i] === 2) { if (r() < 0.3) at[i] = 1; } else if (t - priced[i]! <= 18 * 60) { if (!at[i]) since[i] = t; at[i] = 2; } } else if (q < 0.85) { if (at[i] === 0) { at[i] = 1; since[i] = ++t; } } else at[i] = 0; }
    const m = robots[pick(3)]!, others = robots.filter((x) => x !== m), before = feed(), loses = k >= 0.06 && k < 0.09 && robots.every((x) => x.on), safe = [...before].filter((i) => at[i] === 2 && (!loses || others.every((x) => x.lists.includes(i))));
    if (loses) { m.on = false; m.lists = []; m.known.clear(); }
    else if (!m.on) { if (r() < 0.5) { m.places.held = r() < 0.5 ? [...m.copy] : others[pick(2)]!.lists.map(name); m.on = true; given++; look(m); } }
    else if (k < 0.06) m.known.clear(); else if (k < 0.8) look(m); else { m.copy = [...m.places.held]; for (const i of m.lists) if (r() < 0.5) m.known.add(i); }
    const after = feed(); for (const i of safe) assert.ok(after.has(i), `the orders feed no longer serves it: ${JSON.stringify({ seed, step, i })}`); for (const i of after) priced[i] = t;
    over = Math.max(over, after.size / most.tokens, real([...after]) / most.accounts); assert.ok(over <= 1.5, `the feed serves more than half as many again: ${JSON.stringify({ seed, step })}`);
  }
  return { looks, full, held: heldPos, given, over };
}
test("places: whoever has positions keeps its place, in three robots and in the orders feed, also while one has lost its list and after it was given another: random large worlds, up to 100 tokens and 300 accounts", () => {
  const from = parts ? 1 + Math.floor((100_000 * part) / parts) : 1, to = parts ? Math.floor((100_000 * (part + 1)) / parts) : 1_500, n = { looks: 0, full: 0, held: 0, given: 0, over: 0 }, t = Date.now(); for (let seed = from; seed <= to; seed++) { const r = large(seed); n.looks += r.looks; n.full += r.full; n.held += r.held; n.given += r.given; n.over = Math.max(n.over, r.over); }
  console.log(`seeds ${from} to ${to}: ${n.looks} looks, ${n.full} of them with somebody waiting, ${n.given} lists given, ${n.held} times a token with positions had its place, the feed at most at ${Math.round(100 * n.over)} % of the limits of one robot, ${Date.now() - t} ms`); assert.ok(n.full > n.looks / 10 && n.held > n.looks && n.given > 1_000);
});
test("places: only the operator takes one away: with fewer places, or a new launch market in a full house, who got theirs last leaves, with positions or not, and no launch market", () => {
  const cost = (f: string): [number, number] | undefined => (f === "t9" ? undefined : [3, 3]), awake: Awake[] = [0, 1, 2, 3].map((i) => ({ f: name(i), pos: i === 3, since: i })), start = (o: { tokens?: number; accounts?: number; first?: string[] }, held?: string[]) => { const p = new Places({ most: { tokens: o.tokens ?? 4, accounts: o.accounts ?? 12 }, first: o.first ?? [], cost }, 9); if (held) p.held = [...held]; p.give(awake); return p; };
  const before = start({}).held; assert.deepEqual(before, ["t3", "t0", "t1", "t2"]); assert.deepEqual(start({ tokens: 3 }, before).seats().served, ["t3", "t0", "t1"]); assert.deepEqual(start({ accounts: 8 }, before).seats().served, ["t3", "t0"]); assert.deepEqual(start({ first: ["t9"], accounts: 18 }, before).seats(), { served: ["t9", "t3", "t0", "t1"], taken: 4, accounts: 18 });
});
