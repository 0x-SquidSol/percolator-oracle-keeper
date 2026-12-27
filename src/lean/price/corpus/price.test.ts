/**
 * Telling a push from a move, and one picture of the pools: the price is the token's own listed pools, two or more must agree within the spread (three or more:
 * the middle one), one liar changes nothing, and nothing is made of the trades that an index names.
 */
import assert from "node:assert/strict";
import { both, kase, sawtooth } from "./kase.ts";
import { one, two, three, type Sim, type SimOpts, type MarketSpec } from "./sim.ts";

/** every `sec` a trade of cents at this price in a pool that is not listed */
const odd = (sim: Sim, usd: number, sec: number, from = 40) => sim.every(sec, () => sim.oddTrade("A", usd), from);
const m = (spec: MarketSpec, more: SimOpts = {}): SimOpts => ({ markets: [spec], ...more });
const robot = (name: string, opts: SimOpts, scene: (sim: Sim) => void, until: number, after: (sim: Sim) => void = (sim) => sim.checkRobot()) =>
  kase(name, "robot", opts, async (sim) => { scene(sim); sim.robot(); await sim.run(until); after(sim); });
const order = (name: string, opts: SimOpts, scene: (sim: Sim) => void, until: number, after: (sim: Sim) => void = (sim) => sim.checkOrders()) =>
  kase(name, "order", opts, async (sim) => { scene(sim); sim.orders(); await sim.run(until); after(sim); });

// ---- robots, round 1
robot("R1-F1 one pool at 1, one old trade at 1.41 and nobody trades again: the price is the pool's, all the time", m(one()), (sim) => sim.at(40, () => sim.oddTrade("A", 1.41)), 420);
robot("R1-F1b an honest large sale: the price is the pool's", m(one("A", 25_000)), (sim) => sim.at(40, () => sim.move("A", 0.953)), 200);
robot("R1-F3 the index of trades is 300 s behind and the pool falls 30 %: the price is there in half a minute", m(one()), (sim) => { sim.world.jup.lagSec = 300; sim.at(60, () => sim.move("A", 0.7)); }, 200,
  (sim) => { sim.checkRobot(); assert.ok(Math.abs(sim.posted("A", 95)! / 0.7 - 1) < 0.003, `${sim.posted("A", 95)} at 95 s`); });
for (const [name, spec] of [["one pool", one()], ["all of three pools", three()]] as const) for (const push of [0.015, 0.3])
  robot(`R1-F4 ${name} pushed ${push * 100} % for 3 s of every 10: most of the push is not in the price`, m(spec), (sim) => {
    // at a moment in the 10 s that no schedule knows
    sim.every(10, () => { const wait = sim.random() * 6; sim.at(sim.s + wait, () => sim.move("A", 1 + push)); sim.at(sim.s + wait + 3, () => sim.move("A", 1)); }, 40);
  }, 300, (sim) => {
    const most = Math.max(...sim.robotRecs.filter((r) => r.res && r.t > 60).map((r) => r.res!.px - 1));
    assert.ok(sim.robotRecs.some((r) => r.res && r.t > 60), "no price");
    assert.ok(most <= push * 0.6 + 1e-9, `${(most * 100).toFixed(2)} % of a ${push * 100} % push`);
  });
robot("R1-F8 a trade 4.9 % off does not move the price of one pool that stands", m(one()), (sim) => sim.at(40, () => sim.oddTrade("A", 1.049)), 250);

// ---- robots, round 2
/** the stated limit: a token of one pool follows that pool; the program walks the mark by 10 % a minute, and the room is what bounds the loss */
robot("R2-G1a one pool pushed 30 % and held while others trade at 1: the price is the pool's 20 s mean, never more, never none", m(one("A", 3_000)), (sim) => {
  sim.at(40, () => sim.move("A", 1.3)); odd(sim, 1, 4, 44);
}, 300);
robot("R2-G1b pushed 6 %, a wait, then 4.5 % a reading: never beyond the pool", m(one("A", 3_000)), (sim) => {
  sim.at(40, () => sim.move("A", 1.06)); odd(sim, 1, 4, 44);
  for (let i = 0; i < 8; i++) sim.at(100 + 2 * i, () => sim.move("A", 1.06 * 1.045 ** (i + 1), undefined, false));
}, 260);
robot("R2-G1c the pool stands at 1 while others trade at 0.4: the listed pool is the price", m(one()), (sim) => odd(sim, 0.4, 4), 200);
for (const [name, spec] of [["two", two()], ["three", three()]] as const)
  both(`R2-G3 ${name} pools agree; a trade of cents 6 % off every 50 s stops nothing`, m(spec), (sim) => odd(sim, 1.06, 50), 300);
both("R2-G4a one pool, trades of cents 7 % off all the time, the pool moves 1.6 % and then 6 %: the price follows", m(one()), (sim) => {
  odd(sim, 1.07, 3); sim.at(60, () => sim.move("A", 1.016, undefined, false)); sim.at(120, () => sim.move("A", 1.077, undefined, false));
}, 200);
robot("R2-G4b the same trades, and the robot is restarted: its price is back within half a minute", m(one()), (sim) => {
  odd(sim, 1.07, 3); sim.at(60, () => sim.restart()); sim.at(130, () => sim.restart(true));
}, 220, (sim) => { sim.checkRobot("A", { to: 59 }); sim.checkRobot("A", { from: 90, to: 129 }); sim.checkRobot("A", { from: 160 }); });
both("AgenC 26 Dec 07:32Z: 3 cents through a pool of another pair 4.4 % less, named for 90 s: the price stays the pool's", m(one()), (sim) => sim.every(5, () => sim.oddTrade("A", 0.956), 40, 130), 220);
both("prices-04 a trade of long ago at 1, the pools at 0.7: the price is 0.7", m({ id: "A", price: 0.7, pools: [{ kind: "cp" }, { kind: "cl" }] }), (sim) => sim.oddTrade("A", 1), 120);

// ---- what the pools are
const gone = (sim: Sim, pool: number, from: number) => sim.at(from, () => sim.m().pools[pool]!.set(sim.slot + 1, { gone: true }));
robot("prices-05 one of two listed pools is not there: no price, and none that steps", m(two()), (sim) => gone(sim, 1, 60), 200, (sim) => { sim.checkRobot("A", { to: 59 }); sim.checkRobot("A", { from: 75, none: "all" }); });
order("prices-05 one of two listed pools is not there: no price", m(two()), (sim) => gone(sim, 1, 60), 150, (sim) => { sim.checkOrders("A", { to: 55 }); sim.checkOrders("A", { from: 61, none: "all" }); });
for (const apart of [1.22, 1.03])
  both(`prices-06 two pools ${Math.round((apart - 1) * 100)} % apart: no price`, m(two()), (sim) => sim.at(40, () => sim.move("A", apart, [1], false)), 130, { robot: { from: 75, none: "all" }, order: { from: 45, none: "all" } });
both("two pools 1 % apart, within the spread: a price between the two", m(two()), (sim) => sim.at(40, () => sim.move("A", 1.01, [1], false)), 130);
for (let i = 0; i < 3; i++) {
  const others = { lo: 1, hi: 1 };
  both(`three pools and pool ${i + 1} is 30 % off: the middle one is the price`, m(three()), (sim) => sim.at(40, () => sim.move("A", 1.3, [i], false)), 140, { robot: { range: () => others }, order: { range: () => others } });
}
const big = (): SimOpts => m({ id: "A", pools: [{ kind: "cl", depth: 500_000 }, { kind: "cp", depth: 6_000 }] });
order("F2-1b the large pool is not there and the small one is pushed 10 %: no price", big(), (sim) => { gone(sim, 0, 40); sim.at(40, () => sim.move("A", 1.1, [1], false)); }, 130, (sim) => sim.checkOrders("A", { from: 45, none: "all" }));
for (let i = 0; i < 3; i++)
  both(`F3-5 provider ${i + 1} does not give the large pool, the small one is pushed 10 %: never the small one's price`, big(), (sim) => {
    sim.at(40, () => { const at = sim.m().pools[0]!.address; sim.world.providers[i]!.fault.mangle = (k, a) => (k === at ? null : a); sim.move("A", 1.1, [1], false); });
  }, 130, { robot: { from: 75, none: "all" }, order: { from: 45, none: "all" } });
both("F3-5b the large pool is not there for two providers, the small one pushed: none", big(), (sim) => {
  sim.at(40, () => { const at = sim.m().pools[0]!.address; for (const i of [0, 1]) sim.world.providers[i]!.fault.mangle = (k, a) => (k === at ? null : a); sim.move("A", 1.1, [1], false); });
}, 130, { robot: { from: 75, none: "all" }, order: { from: 45, none: "all" } });

// ---- one picture
for (const [name, pools] of [["one pool", 1], ["two pools", 2]] as const)
  both(`F3-6 ${name} against SOL: SOL and the token in SOL move against each other each slot; only one picture gives 1`, m({ id: "A", sol: true, pools: Array.from({ length: pools }, () => ({ kind: "cl" as const })) }), (sim) => {
    let done = sim.slot + 1;
    sim.every(0.1, () => { while (done < sim.slot + 2) { done++; const f = done % 2 ? 1.05 : 1; sim.solPool.set(done, { price: 150 * f }); for (const p of sim.m().pools) p.set(done, { price: 1 / (150 * f) }); } }, 0);
  }, 120, { robot: { range: () => ({ lo: 1, hi: 1 }) }, order: { range: () => ({ lo: 1, hi: 1 }) } });

// ---- one liar: whatever one provider says of the pools, no price moves and nothing stops
const liar = (name: string, set: (sim: Sim) => Sim["world"]["providers"][number]["fault"]) => {
  for (let i = 0; i < 3; i++) for (const [markets, spec] of [["one pool", one()], ["two pools", two()]] as const)
    both(`one liar: provider ${i + 1} ${name} (${markets})`, m(spec), (sim, need) => { sawtooth(sim, "A", need === "robot" ? 0.0002 : 0.002); sim.at(40, () => Object.assign(sim.world.providers[i]!.fault, set(sim))); }, 130);
};
for (const f of [1.3, 0.7, 1.015, 0.985]) liar(`says every pool is at ${f} of what it is`, () => ({ lie: (s) => ({ ...s, price: s.price * f }) }));
liar("serves the state of 30 slots ago as of now", () => ({ oldState: 30 }));
liar("says the pool is not there", () => ({ lie: (s) => ({ ...s, gone: true }) }));
liar("answers the pool with bytes that are not one", () => ({ lie: (s) => ({ ...s, broken: true }) }));
liar("cuts every account short", () => ({ mangle: (_k, a) => a && { ...a, data: a.data.subarray(0, 40) } }));
for (const r of ["http", "reject", "rpc", "429"] as const) liar(`refuses (${r})`, () => ({ refuse: r }));
liar("takes 3 s to answer", () => ({ delayMs: 3_000 }));
liar("never answers for accounts, only for slots", () => ({ hang: true, only: "accounts" }));
liar("never answers for slots, only for accounts", () => ({ hang: true, only: "slot" }));

// ---- orders at bad moments
for (let i = 0; i < 3; i++) for (const lag of [0, 3, 20])
  kase(`a jump of 3 % every 4 s, orders just before and just after it, provider ${i + 1} ${lag} slots behind: none is filled at the old price`, "order", m(two()), async (sim) => {
    sim.world.providers[i]!.fault.lag = lag;
    let up = false;
    sim.every(4, () => {
      up = !up;
      const t = sim.s;
      sim.order("A", up ? "long" : "short");
      sim.move("A", up ? 1.03 : 1);
      for (const [j, wait] of [0.001, 0.05, 0.2, 0.41, 0.9, 1.7].entries()) sim.at(t + wait + sim.random() * 0.05, () => sim.order("A", j % 2 === (up ? 0 : 1) ? "long" : "short"));
    }, 30);
    await sim.run(110);
    sim.checkOrders("A", { from: 30 });
  });
