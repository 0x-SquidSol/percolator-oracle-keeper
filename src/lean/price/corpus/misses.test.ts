/**
 * Four rules the builder broke on purpose without any case noticing (note of 26 Dec): a mean after one look, a mean of old looks, orders weighing the robots'
 * mean, a node's calls a second not kept to.
 */
import assert from "node:assert/strict";
import { kase } from "./kase.ts";
import { one, type MarketSpec, type Sim } from "./sim.ts";

const all = (sim: Sim, set: Sim["world"]["providers"][number]["fault"]) => { for (const p of sim.world.providers) p.fault = { ...set }; };
const highest = (sim: Sim, from: number, to = Infinity) => Math.max(1, ...sim.robotRecs.filter((r) => r.res && r.ret > from && r.ret < to).map((r) => r.res!.px));

kase("the first look after a start, or after a minute without answers, sees a pool pushed 30 % for a moment: that look alone is never the price", "robot", { markets: [one()] }, async (sim) => {
  sim.move("A", 1.3); sim.at(1.5, () => sim.move("A", 1));
  sim.at(60, () => all(sim, { refuse: "reject" })); sim.at(119, () => sim.move("A", 1.3)); sim.at(120, () => all(sim, {})); sim.at(122.5, () => sim.move("A", 1));
  sim.robot(); await sim.run(180);
  assert.ok(sim.posted("A", 180) !== undefined, "no price");
  assert.ok(highest(sim, 0) <= 1.18, `${highest(sim, 0).toFixed(4)} from a push of a moment`);
});

kase("all three stop answering and the pool falls 30 %: what was read before is not given as the price half a minute on", "robot", { markets: [one()] }, async (sim) => {
  sim.at(40, () => all(sim, { hang: true })); sim.at(45, () => sim.move("A", 0.7)); sim.at(130, () => all(sim, {}));
  sim.robot(); await sim.run(180);
  const old = sim.robotRecs.filter((r) => r.res && r.ret > 75 && r.ret < 130 && r.res.px > 0.71);
  assert.equal(old.length, 0, `${old.length} times the price of before, the first at ${old[0]?.ret.toFixed(0)}s`);
  assert.ok(Math.abs(sim.posted("A", 180)! - 0.7) < 0.007, "not back");
});

// A and B are alike and pushed at the same moments; only A has orders. What the orders read must not be in A's mean.
kase("somebody sends ten orders a second while a push lasts, 3 s of every 10: the robots' mean is as if nobody had", "robot", { markets: [one("A"), one("B")] }, async (sim) => {
  const push = 0.3, both = (price: number) => { sim.move("A", price); sim.move("B", price); };
  sim.every(10, () => {
    const wait = sim.random() * 6;
    sim.at(sim.s + wait, () => { both(1 + push); for (let k = 0; k < 28; k++) sim.at(sim.s + 0.1 * k, () => sim.order("A", "long")); });
    sim.at(sim.s + wait + 3, () => both(1));
  }, 40);
  sim.robot("A"); sim.robot("B"); await sim.run(200);
  const of = (id: string) => sim.robotRecs.filter((r) => r.m === id && r.res && r.t > 60).map((r) => r.res!.px);
  assert.ok(of("A").length > 0 && of("B").length > 0, "no price");
  // on the average over the whole scene: a single look at the edge of a push may fall on either side of it
  const mean = (x: number[]) => x.reduce((n, v) => n + v - 1, 0) / x.length, a = mean(of("A")), b = mean(of("B"));
  assert.ok(a <= b + push * 0.05, `on average ${(a * 100).toFixed(2)} % over with the orders, ${(b * 100).toFixed(2)} % without`);
});

const ten: MarketSpec[] = Array.from({ length: 10 }, (_, i) => one(i ? `M${i}` : "A"));
kase("a node with 6 calls a second is not asked more, over any 10 s, with robots and orders on ten markets", "order", { markets: ten }, async (sim) => {
  const rate = 6;
  for (const p of sim.cfg.providers) p.callsPerSecond = rate;
  sim.restart(true);
  const seen = sim.world.providers.map(() => [] as number[]);
  sim.every(1, () => sim.world.providers.forEach((p, i) => seen[i]!.push(p.calls)));
  ten.forEach((m, i) => { sim.robot(m.id, 2, 0.1 * i); sim.every(5, () => sim.order(m.id, "long"), 20 + i * 0.5); });
  await sim.run(90);
  for (const [i, n] of seen.entries()) {
    const most = Math.max(0, ...n.slice(10).map((v, k) => v - n[k]!));
    assert.ok(most <= rate * 10 * 1.5 + 10, `provider ${i + 1}: ${most} calls in 10 s with ${rate} a second allowed`);
  }
});
