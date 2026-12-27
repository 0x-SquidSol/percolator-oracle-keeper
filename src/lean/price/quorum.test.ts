/**
 * One provider is wrong while the settings that really run hold the others back (limits of calls, ten accounts a call, one refusal of ten): the scenes in which silence was once taken for consent. The chain is that of corpus/.
 * The ten launch markets in their own groups of pools, every pool with another price in EVERY slot.
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { gzipSync } from "node:zlib";
import { one, Sim, three, two, type MarketSpec, type OrderRec } from "./corpus/sim.ts";
import type { Fault } from "./corpus/world.ts";
import { accountsOf, carries, type Prices, type Reading } from "./index.ts";
import { Node } from "./nodes.ts";
import { strike } from "./strike.ts";

/** as they run, out of the table in the README: the third is publicnode, or one with a key */
const row = (place: string) => { const [, robots, feed] = fs.readFileSync(new URL("./README.md", import.meta.url), "utf8").split("\n").find((l) => l.startsWith(`| ${place}`))!.split("|").slice(1).map((x) => Number(x)); assert.ok(robots! > 0 && feed! > 0, place); return { robots: robots!, feed: feed! }; }, SECOND = row("2 api.mainnet-beta"), THIRD = row("3 publicnode");
const RUNS = { robots: { second: SECOND.robots, third: THIRD.robots }, feed: { second: SECOND.feed, third: THIRD.feed } }, cp = { kind: "cp" as const }, cl = { kind: "cl" as const }, sol = true;
const TEN: MarketSpec[] = [{ id: "PENGU", sol, pools: [cl, cp] }, { id: "Fartcoin", sol, pools: [cp] }, { id: "WIF", sol, pools: [cp] }, { id: "BIRB", pools: [cl] }, { id: "jellyjelly", sol, pools: [cp] }, { id: "USELESS", sol, pools: [cp] }, { id: "ZEC", sol, pools: [cl, cl] }, { id: "RAY", sol, pools: [cp, cp] }, { id: "CLAUDIA", sol, pools: [cp] }, { id: "AgenC", sol, pools: [cp] }];
/** out of the reach of [lo, hi], in bp */
const off = (x: number, t: { lo: number; hi: number }) => 1e4 * Math.max(0, 1 - x / t.lo, x / t.hi - 1);
/** what an order server does with the feed (percolator-lean#100): the first reading whose `at` is after the order came fills it */
const serve = (sim: Sim, use: (o: { slot: number; m: string }, r: Reading) => void) => { const own = sim as unknown as { make: (...a: unknown[]) => Prices }, make = own.make, waits: { at: number; slot: number; m: string }[] = []; let p!: Prices; own.make = (...a) => { p = make(...a); p.onReading = (m, r) => { for (const o of waits.splice(0)) if (o.m === m && r.at > o.at) use(o, r); else waits.push(o); }; return p; }; return (m: string) => { waits.push({ at: sim.clock.t, slot: sim.slot, m }); p.want(m); }; };
/** the honest free ones refuse one call of ten, each by itself */
const refusals = (sim: Sim, free: number[]) => { const w = sim.world as { fetch: typeof fetch }, real = w.fetch, P = sim.world.providers; w.fetch = (async (u: string, o: RequestInit) => { const i = P.findIndex((p) => String(u).startsWith(new URL(p.url).origin)); if (free.includes(i) && !Object.keys(P[i]!.fault).length && sim.random() < 0.1) { await sim.clock.sleep(60); return new Response("no", { status: 429 }); } return real(u, o); }) as typeof fetch; };

test("A: what holds whichever provider is struck out lies within what the right ones have said, whatever the wrong one says and whoever is silent", () => {
  let x = 7; const rnd = () => (x = (x * 48271) % 2147483647) / 2147483647, says = (n: number, mid: number, wide: number) => Array.from({ length: Math.floor(rnd() * (n + 1)) }, () => mid * (1 + wide * (rnd() - 0.5))); let found = 0;
  for (let i = 0; i < 50_000; i++) { const liar = Math.floor(rnd() * 3), said = [0, 1, 2].map((k) => (k === liar ? says(4, 1 + 0.1 * (rnd() - 0.5), rnd() < 0.5 ? 0.002 : 0.2) : says(3, 1, 0.01))), right = said.filter((_, k) => k !== liar).flat(), s = strike(said); if (!s || s.lo > s.hi) continue; found++; assert.ok(right.length && s.lo >= Math.min(...right) && s.hi <= Math.max(...right), JSON.stringify([said, s])); }
  assert.ok(found > 10_000, `${found}`); for (const [said, s] of [[[[1], [1], []], [1, 1]], [[[1], [], []], undefined], [[[1, 1, 1], [], []], undefined], [[[1], [9], [2]], [2, 2]], [[[1], [1.0001], []], [1.0001, 1]], [[[1, 3], [2, 4], []], [2, 3]]] as const) assert.deepEqual(strike(said), s && { lo: s[0], hi: s[1] });
});

/** [what provider i does, what is still asked for: at most so many of a hundred robot prices and orders missing with a key at the third] */
const FAULTS: Record<string, Fault> = { "is well": {}, "says 1.9 % more": { lie: (s, p) => (p.o.name.startsWith("sol") ? s : { ...s, price: s.price * 1.019 }) }, "says 0.18 % more": { lie: (s, p) => (p.o.name.startsWith("sol") ? s : { ...s, price: s.price * 1.0018 }) }, "is 40 slots late": { lag: 40 }, "hangs": { hang: true } };
const RUN = [["B", "robots", false], ["C", "feed", false], ["D", "feed", true], ["E", "robots", true]] as const;
for (const [part, who, key] of RUN) for (const [what, fault] of Object.entries(FAULTS)) for (const bad of what === "is well" ? [0] : what.startsWith("says 0.18") ? [0] : [0, 1, 2]) test(`${part}: ten launch markets, ${who} with ${key ? "a key at the third" : "publicnode as the third"}; provider ${bad + 1} ${what}: no price that the pools did not have, and no more calls than agreed`, { timeout: 60_000 }, async () => {
  const sim = await Sim.make({ markets: TEN, seed: 5 + bad }), P = sim.world.providers, set = sim.cfg.providers; set[1]!.callsPerSecond = RUNS[who].second; if (!key) { P[2]!.maxAccounts = set[2]!.maxAccounts = 10; set[2]!.callsPerSecond = RUNS[who].third; } (sim.cfg as { rooms?: boolean }).rooms = false;
  refusals(sim, key ? [1] : [1, 2]); let served = 0, worst = 0, early = 0; const order = serve(sim, (o, r) => { const t = sim.truth(o.m, o.slot, sim.slot); served++; worst = Math.max(worst, off(r.long, t), off(r.short, t)); if (r.long < r.short || r.px > r.long || r.px < r.short) early++; });
  try {
    const g = () => Math.sqrt(-2 * Math.log(1 - sim.random())) * Math.cos(2 * Math.PI * sim.random()), px = new Map(TEN.map((m) => [m.id, 1])); let done = sim.slot;
    sim.every(0.1, () => { while (done < sim.slot + 2) { done++; for (const m of TEN) { const x = px.get(m.id)! * (1 + 0.0005 * g()); px.set(m.id, x); for (const p of sim.m(m.id).pools) p.set(done, { price: (x * (1 + 0.0001 * g())) / (m.sol ? 150 : 1) }); } } }, 0);
    sim.at(15, () => { P[bad]!.fault = fault; }); await sim.run(0.35); /* (as a process does: at no full second) */ sim.start(); for (const m of TEN) sim.robot(m.id, 2, 0.4); if (who === "feed") { let n = 0; sim.every(2, () => { const m = TEN[Math.floor(sim.random() * 10)]!.id; if (n++ % 2) order(m); else sim.order(m, n % 4 ? "short" : "long"); }, 20.35, 88); }
    await sim.run(100); const late = sim.robotRecs.filter((r) => r.t > 45), rs = late.filter((r) => r.res), os = sim.orderRecs.filter((r) => r.res), none = (all: { res: unknown }[]) => (100 * all.filter((r) => !r.res).length) / Math.max(1, all.length);
    for (const r of rs) assert.ok(off(r.res!.px, sim.truth(r.m, sim.slotAt(r.t - 25), r.retSlot)) < 0.01, `robot ${r.m} at ${r.t}: ${r.res!.px}`); for (const r of os) assert.ok(off(r.res!.px, sim.truth(r.m, r.arrSlot, r.retSlot)) < 0.01, `order ${r.m} at ${r.t}: ${r.res!.px}`); assert.ok(worst < 0.01, `served ${worst} bp off`); assert.equal(early, 0, "short <= px <= long");
    if (what === "is well" || key) { const hangs = what === "hangs" && bad !== 1; /* (as measured with 6 and 12 seeds) */ assert.ok(none(late) <= (who === "robots" ? (hangs ? 35 : 10) : hangs ? 15 : 5), `${none(late)} % of the robots' prices are missing`); if (who === "feed") { assert.ok(none(sim.orderRecs) <= (hangs ? 45 : 25), `${none(sim.orderRecs)} % of the orders have no price`); assert.ok(served >= (hangs ? 9 : 14), `${served} of 17 are served`); const soon = sim.orderRecs.filter((r) => r.res && r.ret - r.t <= 6).length / sim.orderRecs.length, /* (the first or the third at fault: the second alone sets the pace) */ least = what === "is well" ? (key ? 0.9 : 0.7) : bad === 1 ? 0.9 : what === "hangs" ? 0.2 : 0.4; assert.ok(soon >= least, `an order server waits 6 s: ${Math.round(100 * soon)} % are filled by then`); } }
    for (const i of [1, 2]) if (set[i]!.callsPerSecond) assert.ok(P[i]!.calls <= 100.5 * set[i]!.callsPerSecond! + 3, `provider ${i + 1} had ${P[i]!.calls} calls in 100 s`);
  } finally { sim.close(); }
});
test("A: publicnode takes 120 calls a minute from one address, api.mainnet-beta about 1.5 a second: three robots and the feed never make more, whenever they want to and however often they start again", async () => {
  for (const [who, most] of [[THIRD, 120], [SECOND, 60 * 1.5 + 4 * 3]] as const) for (const restart of [Infinity, 20, 10, 5]) {
    let t = 1_000; const made: number[] = [], env = { now: () => t, sleep: () => new Promise<void>(() => {}), log: () => {}, store: { get: () => undefined, set: () => {} }, fetch: (async () => { made.push(t); return Response.json({ result: 7 }); }) as unknown as typeof fetch };
    const start = (i: number) => new Node("x", env, { url: "https://x/", callsPerSecond: i ? who.robots : who.feed }), nodes = [0, 1, 2, 3].map(start), wait: Promise<unknown>[] = [];
    for (let s = 0; s < 240_000; s += 50) { t += 50; if (s > 90_000 && s % (restart * 1_000) === 0) for (const i of [0, 1, 2, 3]) nodes[i] = start(i); if (s > 60_000) for (const n of nodes) while (n.may()) wait.push(n.slot()); } await Promise.all(wait);
    const busiest = Math.max(...made.map((x) => made.filter((y) => y >= x && y < x + 60_000).length)); assert.ok(busiest <= most, `${busiest} calls in a minute, each starts again every ${restart} s`); if (restart === Infinity) assert.ok(busiest >= 60 * (3 * who.robots + who.feed), `${busiest}: they do ask`);
  }
});
test("A: a provider with a limit is asked for the first time when its three calls are there, 3 to 10 s after a start", () => {
  for (const rate of [SECOND.robots, SECOND.feed, THIRD.feed]) { let t = 1_000; const n = new Node("x", { now: () => t } as never, { url: "https://x/", callsPerSecond: rate }), whole = 3_000 / rate; for (; t < 1_000 + whole - 100; t += 100) assert.ok(!n.may(), `${rate}: asked ${t - 1_000} ms after the start`); t = 1_100 + whole; assert.ok(n.may(3)); }
});
test("A: who says 'not for 10 seconds' is left alone for them, and an order waits no longer for that; who says an hour is asked again after 10 seconds", { timeout: 60_000 }, async () => {
  for (const says of [10, 3_600]) { const sim = await Sim.make({ markets: [one()], seed: 3 }), w = sim.world as { fetch: typeof fetch }, real = w.fetch, at: number[] = []; w.fetch = (async (u: string, o: RequestInit) => { if (!String(u).startsWith(new URL(sim.world.providers[1]!.url).origin)) return real(u, o); at.push(sim.s); return new Response("", { status: 429, headers: { "retry-after": `${says}` } }); }) as typeof fetch;
    try { sim.start(); sim.robot(); sim.orders("A", 5, 30); await sim.run(100); sim.checkRobot(); sim.checkOrders(); assert.ok(at.length >= 9 && at.length <= 22, `asked ${at.length} times in 100 s`); } finally { sim.close(); } }
});
/** as it runs since 26 Dec: places 1 and 3 are one operator, and it is trusted (README 6) */
for (const what of ["away", "wrong"] as const) test(`A: ten launch markets, one operator in places 1 and 3, and it is ${what} for three minutes: ${what === "away" ? "nobody has a price then, and everybody one within 20 s after" : "the price is what it says (it is trusted), and the right one within 40 s after"}`, { timeout: 60_000 }, async () => {
  const sim = await Sim.make({ markets: TEN, seed: 6 }), P = sim.world.providers, lie = FAULTS["says 1.9 % more"]!, both = (f: Fault) => { P[0]!.fault = f; P[2]!.fault = f; }; sim.cfg.providers[1]!.callsPerSecond = SECOND.feed; (sim.cfg as { rooms?: boolean }).rooms = false; refusals(sim, [1]);
  try {
    sim.at(60, () => both(what === "away" ? { hang: true } : lie)); sim.at(240, () => both({})); await sim.run(0.35); sim.start(); for (const m of TEN) { sim.robot(m.id, 2, 0.4); sim.orders(m.id, 5, 30); } await sim.run(320);
    const of = (l: { t: number; m: string; res: { px: number } | null }[], from: number, to: number) => l.filter((r) => r.t > from && r.t < to), said = (l: { m: string; res: { px: number } | null }[]) => l.flatMap((r) => (r.res ? [r.res.px / sim.truth(r.m, sim.slot, sim.slot).lo] : [])), all = [...of(sim.robotRecs, 90, 238), ...of(sim.orderRecs, 62, 230)]; assert.ok(all.length > 800, `${all.length}`);
    if (what === "away") assert.deepEqual(said(all), []); else { const got = said(all); assert.ok(got.length > 0.8 * all.length, `${got.length} of ${all.length}`); for (const x of got) assert.ok(Math.abs(x - 1.019) < 1e-4, `${x}`); }
    const after = [...of(sim.robotRecs, what === "away" ? 260 : 280, 320), ...of(sim.orderRecs, 280, 310)], good = said(after); assert.ok(good.length >= 0.9 * after.length, `${good.length} of ${after.length} after it`); for (const x of good) assert.ok(Math.abs(x - 1) < 1e-4, `${x}`);
  } finally { sim.close(); }
});
for (const slotMs of [400, 600]) test(`A: all three are 3 slots behind, as honest ones may be, and the price goes up in every slot of ${slotMs} ms: who comes gets no price from before he came`, { timeout: 60_000 }, async () => {
  const sim = await Sim.make({ markets: [two()], seed: 11, slotMs }); for (const p of sim.world.providers) p.fault = { lag: 1 }; // (and 0 to 2 of their own)
  const w = sim.world as { fetch: typeof fetch }, real = w.fetch; w.fetch = (async (u: string, o: RequestInit) => { const r = await real(u, o), j = JSON.parse(String(o.body)) as { method: string; params?: { commitment?: string }[] }; if (j.method !== "getSlot" || j.params?.[0]?.commitment === "processed") return r; const x = await r.json() as { result: number }; return Response.json({ ...x, result: x.result - 32 }); }) as typeof fetch; // (the newest slot of all is what must be asked for: a final one is 32 old)
  try { let done = sim.slot, x = 1; sim.every(0.1, () => { while (done < sim.slot + 2) { done++; x *= 1.004; for (const p of sim.m("A").pools) p.set(done, { price: x }); } }, 0); sim.start(); sim.orders("A", 1.5, 30); await sim.run(120);
    const got = sim.orderRecs.filter((r) => r.res), bad = got.filter((r) => off(r.res!.px, sim.truth("A", r.arrSlot + 1, r.retSlot)) > 0.01); assert.ok(got.length > 40, `${got.length}`); assert.equal(bad.length, 0, `${bad.length} of ${got.length}`);
  } finally { sim.close(); }
});

for (const claim of [-300, 300]) test(`A: provider 1 names a slot ${claim} off, slots of 600 ms, the price jumps in every one, provider 2 refuses one of ten: nobody is filled at a price from before he came`, { timeout: 60_000 }, async () => {
  const sim = await Sim.make({ markets: [two()], seed: 11, slotMs: 600 }), bad: OrderRec[] = []; sim.cfg.providers[1]!.callsPerSecond = 3; refusals(sim, [1]);
  try { let done = sim.slot, x = 1; sim.every(0.1, () => { while (done < sim.slot + 2) { done++; x *= 1.004; for (const p of sim.m("A").pools) p.set(done, { price: x }); } }, 0); sim.start(); sim.orders("A", 1.5, 30); sim.at(20, () => { sim.world.providers[0]!.fault = { claim, only: "slot" }; }); await sim.run(120);
    const got = sim.orderRecs.filter((r) => r.res); assert.ok(got.length > 40, `${got.length}`); bad.push(...got.filter((r) => off(r.res!.px, sim.truth("A", r.arrSlot + 1, r.retSlot)) > 0.01)); assert.equal(bad.length, 0, `${bad.length} of ${got.length}`);
  } finally { sim.close(); }
});
test("A: an order server fills with the first reading after the order: also one of the looks for the robots is never from before he came", { timeout: 60_000 }, async () => {
  for (const slotMs of [400, 600]) { const sim = await Sim.make({ seed: 5, slotMs }); let n = 0, wrong = 0; const order = serve(sim, (o, r) => { n++; if (off(r.long, sim.truth("A", o.slot, sim.slot)) > 0.01) wrong++; });
    try { let x = 1, done = sim.slot; sim.every(0.1, () => { while (done < sim.slot + 2) { done++; if (done % 7 === 0) x *= sim.random() < 0.5 ? 1.02 : 1 / 1.02; for (const p of sim.m("A").pools) p.set(done, { price: x }); } }, 0); sim.start(); sim.every(1.37, () => order("A"), 20); await sim.run(400); assert.ok(n > 200, `${n}`); assert.equal(wrong, 0, `${wrong} of ${n}, slots of ${slotMs} ms`); } finally { sim.close(); } }
});

for (const [what, fault] of [["hangs", { hang: true }], ["says ten times the money", { lie: (s) => ({ ...s, depth: s.depth * 10 }) }], ["says a tenth of it", { lie: (s) => ({ ...s, depth: s.depth / 10 }) }]] as [string, Fault][]) for (const bad of [0, 1]) test(`A: the money leaves a minute after provider ${bad + 1} ${what}, and the third takes ten accounts a call: the room follows it within 2.2 minutes and does not rise again`, { timeout: 60_000 }, async () => {
  const sim = await Sim.make({ markets: [{ id: "A", pools: [{ kind: "cl", depth: 4_000_000, spacing: 4, feeBps: 25 }], dexVol: 0 }], seed: 4 }), P = sim.world.providers, set = sim.cfg.providers; P[2]!.maxAccounts = set[2]!.maxAccounts = 10; set[2]!.callsPerSecond = 0.4; set[1]!.callsPerSecond = 3;
  try { sim.start(); sim.rooms("A", 10); sim.at(840, () => { P[bad]!.fault = fault; }); sim.at(900, () => sim.m().pools[0]!.set(sim.slot + 1, { depth: 120_000 })); await sim.run(2_700);
    const least = sim.roomBound("A"), before = sim.roomAt("A", 830), after = Math.max(...sim.roomRecs.filter((r) => r.t > 900 + 135).map((r) => r.usd)); assert.ok(before > 90, `$${before} before`); assert.ok(after <= least * 1.01, `$${after}, the pool allows $${least}`); if (what === "hangs") assert.ok(after > 0.5 * least, `$${after} of $${least}: the third says the depth too, in parts`);
  } finally { sim.close(); }
});
test("A: an answer of any size is read no further than an honest one can be long, and the two others go on", { timeout: 60_000 }, async () => {
  const sim = await Sim.make({ markets: [one()], seed: 3 }), w = sim.world as { fetch: typeof fetch }, real = w.fetch, packed = gzipSync(Buffer.alloc(30_000_000, 32)); let read = 0, asked = 0; assert.ok(packed.length < 40_000);
  w.fetch = (async (u: string, o: RequestInit) => { if (!String(u).startsWith(new URL(sim.world.providers[0]!.url).origin)) return real(u, o); asked++; const plain = new Blob([packed]).stream().pipeThrough(new DecompressionStream("gzip")); return new Response(plain.pipeThrough(new TransformStream({ transform(x: Uint8Array, c) { read += x.length; c.enqueue(x); } }))); }) as typeof fetch;
  try { sim.start(); sim.robot(); sim.orders("A", 5, 30); await sim.run(60); sim.checkRobot(); sim.checkOrders(); assert.ok(asked > 20); assert.ok(read / asked < 600_000, `${Math.round(read / asked)} bytes of 30,000,000 are unpacked`); } finally { sim.close(); }
});
/** [calls a second of provider 2 and 3, at most so many of 100 without a price within the 6 s of an order server]. The second: as the feed runs with publicnode, which is few calls for so many orders */
for (const [second, third, late] of [[3, 0.4, 0], [0.6, 0.9, 40]] as const) test(`A: ten orders a second on 14 markets, ${second} and ${third} calls a second at the providers with few: ${late ? `${100 - late} of 100` : "each"} filled in 6 s, no limit is passed, and orders of the same moment share their questions`, { timeout: 60_000 }, async () => {
  const ids = Array.from({ length: 14 }, (_, i) => `m${i}`), sim = await Sim.make({ markets: ids.map((id) => ({ id, sol: true, pools: [{ kind: "cp" as const }] })), seed: 1 }), P = sim.world.providers, set = sim.cfg.providers; set[1]!.callsPerSecond = second; set[2]!.callsPerSecond = third; P[2]!.maxAccounts = set[2]!.maxAccounts = 10; (sim.cfg as { rooms?: boolean }).rooms = false;
  try {
    let n = 0, was: number[] = [], calls: number[] = []; sim.start(); sim.at(30, () => { was = P.map((x) => x.calls); }); sim.every(0.1, () => sim.order(ids[n++ % 14]!, "long"), 30, 39.95); sim.at(40, () => { calls = P.map((x, i) => (x.calls - was[i]!) / 10); }); await sim.run(55);
    const over = sim.orderRecs.filter((r) => !r.res || r.ret - r.t > 6).length; assert.equal(sim.orderRecs.length, 100); assert.ok(over <= late, `${over} of 100`); assert.ok(calls[0]! <= 8 && calls[1]! <= second + 0.3 && calls[2]! <= third + 0.3, `${calls}`); // (13 at the first when each order asks by itself; 0.3: the calls that were kept)
  } finally { sim.close(); }
});

test("A: an order server's fill is never from before the order, by not even one slot: `at` of a reading is the moment that its orders came, no later", { timeout: 60_000 }, async () => {
  for (const slotMs of [400, 600]) { const sim = await Sim.make({ markets: [two()], seed: 5, slotMs }); let n = 0, wrong = 0; const order = serve(sim, (o, r) => { n++; if (off(r.long, sim.truth("A", o.slot + 1, sim.slot)) > 0.01) wrong++; });
    try { let done = sim.slot, x = 1; sim.every(0.1, () => { while (done < sim.slot + 2) { done++; x *= 1.004; for (const p of sim.m("A").pools) p.set(done, { price: x }); } }, 0); sim.start(); sim.every(0.37, () => order("A"), 20); await sim.run(200); assert.ok(n > 300, `${n}`); assert.equal(wrong, 0, `${wrong} of ${n}, slots of ${slotMs} ms`); } finally { sim.close(); } }
});
test("A: a look is made of what was said in its last nine seconds: when one provider stops and another begins to answer later, the word of the first does not make a price with that of the second", { timeout: 60_000 }, async () => {
  const sim = await Sim.make({ markets: [one()], seed: 3 }), P = sim.world.providers, at: number[] = [], own = sim as unknown as { make: (...a: unknown[]) => Prices }, make = own.make; own.make = (...a) => { const p = make(...a); p.onReading = () => { at.push(sim.s); }; return p; };
  try { P[1]!.fault = { hang: true }; P[2]!.fault = { hang: true }; sim.start(); sim.at(20, () => { P[0]!.fault = { hang: true }; }); sim.at(35, () => { P[1]!.fault = {}; }); sim.at(60, () => { P[0]!.fault = {}; }); await sim.run(80);
    assert.deepEqual(at.filter((s) => s < 60), [], "one voice at a time makes no price"); assert.ok(at.length >= 4, `${at.length} readings when both are back`); } finally { sim.close(); }
});
test("A: a token whose accounts do not fit in one call of a provider has no price from it: parts of two slots are never put together", { timeout: 60_000 }, async () => {
  const sim = await Sim.make({ markets: [three()], seed: 3 }), w = sim.world as { fetch: typeof fetch }, real = w.fetch, asked: number[] = []; sim.world.providers[2]!.maxAccounts = sim.cfg.providers[2]!.maxAccounts = 5; sim.world.providers[1]!.fault = { hang: true }; (sim.cfg as { rooms?: boolean }).rooms = false;
  w.fetch = (async (u: string, o: RequestInit) => { const j = JSON.parse(String(o.body)) as { method: string; params: [string[]] }; if (String(u).startsWith(new URL(sim.world.providers[2]!.url).origin) && j.method === "getMultipleAccounts") asked.push(j.params[0].length); return real(u, o); }) as typeof fetch;
  try { sim.start(); sim.robot(); sim.orders("A", 3, 20); await sim.run(60); assert.ok(sim.robotRecs.every((r) => !r.res) && sim.orderRecs.every((r) => !r.res)); assert.ok(asked.length <= 2, `the third is asked for pictures ${asked.length} times, of ${asked.slice(0, 5)} accounts`); } finally { sim.close(); }
});
test("A: the name of a market goes over to another token and back: no mean and no reading has anything of the one before, and an order that waits then has no price", { timeout: 60_000 }, async () => {
  const sim = await Sim.make({ markets: [{ ...one("a"), price: 1 }, { ...one("b"), price: 5 }], seed: 4 }), of = (m: string) => [{ ...sim.m(m).cfg, id: "TOK" }]; sim.cfg.markets = of("a"); sim.cfg.providers[1]!.callsPerSecond = 0.3; let now = "a", means = 0; const wrong: string[] = [], waits: (object | null)[] = [];
  try { sim.start(); const p = sim.impl as unknown as Prices, to = (m: string) => { void p.order("TOK", "long").then((r) => waits.push(r)); now = m; p.set(of(m)); assert.equal(p.mean("TOK"), undefined); assert.equal(p.last("TOK"), undefined); }; for (const s of [59.2, 119.2]) sim.at(s, () => { void p.order("TOK", "long").then((r) => waits.push(r)); }); sim.at(60, () => to("b")); sim.at(120, () => to("a")); sim.every(1, () => p.set(of(now)), 0.5);
    sim.every(0.5, () => { const m = p.mean("TOK"), l = p.last("TOK"), want = now === "a" ? 1 : 5; if (m) means++; for (const x of [m, l]) if (x && Math.abs(x.px / want - 1) > 1e-3) wrong.push(`${sim.s}: ${x.px}`); }, 20); await sim.run(180); assert.deepEqual(wrong, []); assert.deepEqual(waits, [null, null, null, null], "one asked for just before, one not yet"); assert.ok(means > 200, `${means}: the same pools set again change nothing`); } finally { sim.close(); }
});
/** [tokens with one pool of three accounts, with one of one, key at the third] */
for (const [many, few, key] of [[19, 41, false], [32, 0, false], [200, 0, true]] as const) test(`A: ${many + few} tokens, as many as ${key ? "a key at the third" : "publicnode as the third"} carries: nobody is at fault, and no robot is ever without a price`, { timeout: 120_000 }, async () => {
  const markets: MarketSpec[] = Array.from({ length: many + few }, (_, i) => ({ id: `T${i}`, sol: true, pools: i < many ? [cp] : [cl] })), sim = await Sim.make({ markets, seed: 7 }), P = sim.world.providers, set = sim.cfg.providers; set[1]!.callsPerSecond = RUNS.robots.second; if (!key) { P[2]!.maxAccounts = set[2]!.maxAccounts = 10; set[2]!.callsPerSecond = RUNS.robots.third; } (sim.cfg as { rooms?: boolean }).rooms = false;
  const can = carries(set), needs = sim.cfg.markets.reduce((n, m) => n + accountsOf(m), 0); assert.deepEqual(can, key ? { tokens: 200, accounts: 600 } : { tokens: 60, accounts: 98 }); assert.ok(markets.length <= can.tokens && needs <= can.accounts, `${needs} accounts`);
  try { sim.start(); for (const m of markets) sim.robot(m.id, 10, 0.05); await sim.run(240); const late = sim.robotRecs.filter((r) => r.t > 40); assert.ok(late.length >= 19 * markets.length); assert.equal(late.filter((r) => !r.res).length, 0, `of ${late.length}`); } finally { sim.close(); }
});
for (const seed of [1, 2, 3]) test(`A: a third that takes ten accounts a call and 1.2 calls a second stands in for one that refuses: 14 markets always have their mean, and it is not asked more than agreed (seed ${seed})`, async () => {
  const ids = Array.from({ length: 14 }, (_, i) => `m${i}`), sim = await Sim.make({ markets: ids.map((id) => ({ id, sol, pools: [cp] })), seed }), P = sim.world.providers, set = sim.cfg.providers, own = sim as unknown as { make: (...a: unknown[]) => Prices }, make = own.make; let p!: Prices, none = 0, seen = 0; own.make = (...a) => (p = make(...a));
  P[2]!.maxAccounts = set[2]!.maxAccounts = 10; set[2]!.callsPerSecond = 1.2; P[1]!.fault.refuse = "429"; (sim.cfg as { rooms?: boolean }).rooms = false;
  try { sim.start(); sim.every(0.2, () => { for (const id of ids) { seen++; if (!p.mean(id)) none++; } }, 40); await sim.run(140); assert.ok(seen >= 6_900); assert.equal(none, 0, `${none} of ${seen}`); assert.ok(P[2]!.calls <= 1.2 * 140 + 3, `${P[2]!.calls}`); } finally { sim.close(); }
});
test("A: a provider without a limit of ours that refuses, and says nothing of when to come back, is left alone for 0.7 s each time", async () => {
  const sim = await Sim.make({ markets: TEN, seed: 4 }), P = sim.world.providers; P[0]!.fault.refuse = "429"; (sim.cfg as { rooms?: boolean }).rooms = false; let n = 0;
  try { sim.start(); sim.every(0.1, () => sim.order(TEN[n++ % 10]!.id, "long"), 1); await sim.run(61); const asked = P[0]!.calls; assert.ok(asked > 20 && asked <= 2 * (61 / 0.7), `${asked} calls in a minute`); } finally { sim.close(); }
});
test("A: a pool with fine steps is known by what two providers say of it; one alone says nothing, so it takes nobody's place", async () => {
  const of = (spacing: number) => ({ id: `S${spacing}`, pools: [{ kind: "cl" as const, depth: 400_000, spacing }], dexVol: 0 }), sim = await Sim.make({ markets: [of(1), of(4), of(8), of(64)], seed: 3 }), P = sim.world.providers, own = sim as unknown as { make: (...a: unknown[]) => Prices }, make = own.make; let p!: Prices; own.make = (...a) => (p = make(...a));
  const fine = () => [1, 4, 8, 64].map((n) => p.fine(sim.m(`S${n}`).pools[0]!.leg.pool)); P[1]!.fault.hang = P[2]!.fault.hang = true;
  try { sim.start(); await sim.run(10); assert.deepEqual(fine(), [undefined, undefined, undefined, undefined]); P[1]!.fault.hang = false; await sim.run(20); assert.deepEqual(fine(), [true, true, false, false]); } finally { sim.close(); }
});
test("A: how much is carried hangs on the second best of the three providers", () => {
  const k = {}, beta = { callsPerSecond: 0.3 }, ten = { callsPerSecond: 0.3, maxAccounts: 10 }; assert.deepEqual(carries([k, beta, ten]), { tokens: 60, accounts: 98 }); assert.deepEqual(carries([ten, k, beta]), { tokens: 60, accounts: 98 }); assert.deepEqual(carries([k, beta, k]), { tokens: 200, accounts: 600 });
  assert.deepEqual(carries([k, beta, k], 100), { tokens: 100, accounts: 300 }, "a setting of fewer tokens is one of fewer accounts too"); assert.deepEqual(carries([k, beta, ten], 28), { tokens: 28, accounts: 84 }); assert.deepEqual(carries([k, beta, ten], 40), { tokens: 40, accounts: 98 });
  assert.equal(carries([k, { callsPerSecond: 0.2 }, ten]).accounts, 8, "too few calls for a look each 3 s"); assert.equal(carries([k, { callsPerSecond: 0.2 }, { callsPerSecond: 0.1 }]).accounts, 0);
});
for (const [scene, seed, share] of [["the first stays at the old depth", 2, 0.3], ["the first stays at the old depth", 3, 0.3], ["all are right", 2, 0.3], ["all are right", 1, 0.1]] as const) test(`A: the room when ${scene} and the second refuses ${share * 100} % (${seed}): 2.2 minutes after the money left it is down, and until then it is there`, { timeout: 60_000 }, async () => {
  const ids = Array.from({ length: 10 }, (_, i) => `m${i}`), sim = await Sim.make({ markets: ids.map((id) => ({ id, pools: [{ kind: "cl" as const, depth: 4_000_000, spacing: 4, feeBps: 25 }], dexVol: 0 })), seed }), P = sim.world.providers, set = sim.cfg.providers; P[2]!.maxAccounts = set[2]!.maxAccounts = 10; set[2]!.callsPerSecond = RUNS.feed.third; set[1]!.callsPerSecond = RUNS.feed.second;
  const w = sim.world as { fetch: typeof fetch }, real = w.fetch, no = [0, share, share / 3]; w.fetch = (async (u: string, o: RequestInit) => { const i = P.findIndex((p) => String(u).startsWith(new URL(p.url).origin)); if (sim.random() < no[i]!) { await sim.clock.sleep(60); return new Response("no", { status: 429 }); } return real(u, o); }) as typeof fetch;
  const leave = 900 + seed * 7; try { sim.start(); sim.at(leave - 100, () => { if (scene.startsWith("the first")) P[0]!.fault = { lie: (s) => ({ ...s, depth: Math.max(s.depth, 4_000_000) }) }; }); sim.at(leave, () => { for (const id of ids) sim.m(id).pools[0]!.set(sim.slot + 1, { depth: 12_000 }); }); for (const id of ids) sim.rooms(id, 2); await sim.run(leave + 300);
    const before = sim.roomRecs.filter((r) => r.t > 400 && r.t <= leave), after = sim.roomRecs.filter((r) => r.t > leave + 133); assert.ok(before.filter((r) => !(r.usd > 0)).length <= before.length * 0.03, `gone in ${before.filter((r) => !(r.usd > 0)).length} of ${before.length} before`); for (const r of after) assert.ok(r.usd <= sim.roomBound(r.m) * 1.01, `$${r.usd} ${(r.t - leave).toFixed(0)} s after`); } finally { sim.close(); }
});
