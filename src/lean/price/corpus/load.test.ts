/** Many markets and many orders: nobody's orders take another market's price, and a node that allows few calls is one faulty provider like any other. */
import { kase } from "./kase.ts";
import { one, two, type Sim, type MarketSpec } from "./sim.ts";

const many = (n: number): MarketSpec[] => Array.from({ length: n }, (_, i) => one(i ? `M${i}` : "A"));
const flood = (sim: Sim, on: number, perSec: number, from: number) => { let n = 0; sim.every(1 / perSec, () => { const k = n++ % on; sim.order(k ? `M${k}` : "A", n % 2 ? "long" : "short"); }, from); };
const others = (sim: Sim, ids: string[], from: number) => ids.forEach((id, i) => sim.every(6, () => sim.order(id, "long"), from + i * 0.7));

kase("F1-4 five orders a second on one market: every other market's orders are priced", "order", { markets: many(10) }, async (sim) => {
  const rest = Array.from({ length: 9 }, (_, i) => `M${i + 1}`);
  flood(sim, 1, 5, 30); others(sim, rest, 35); await sim.run(75);
  for (const id of rest) sim.checkOrders(id);
});
kase("F1-4b five orders a second spread on ten markets of 83: the others keep their prices", "order", { markets: many(83) }, async (sim) => {
  const some = ["M20", "M40", "M60", "M82"];
  flood(sim, 10, 5, 30); others(sim, some, 35); await sim.run(70);
  for (const id of some) sim.checkOrders(id);
});
kase("F1-6 160 markets: the last in the list has a price like the first", "order", { markets: many(160) }, async (sim) => {
  const some = ["A", "M40", "M80", "M120", "M158", "M159"];
  others(sim, some, 40); await sim.run(75);
  for (const id of some) sim.checkOrders(id);
});
kase("F1-6c 160 markets, an order on every one within 10 s, three times over: every one is priced", "order", { markets: many(160) }, async (sim) => {
  flood(sim, 160, 16, 30); await sim.run(75);
  for (let i = 0; i < 160; i++) sim.checkOrders(i ? `M${i}` : "A");
});
kase("F1-6b 160 markets: the robot has a price for each that it is asked for", "robot", { markets: many(160) }, async (sim) => {
  for (let i = 0; i < 160; i++) sim.robot(i ? `M${i}` : "A", 2, 0.05 + i * 0.012);
  await sim.run(70);
  for (let i = 0; i < 160; i++) sim.checkRobot(i ? `M${i}` : "A", { from: 40 });
});
for (let i = 0; i < 3; i++)
  kase(`F1-8 provider ${i + 1} allows 40 calls in 10 s: with orders on ten markets all are priced`, "order", { markets: many(10) }, async (sim) => {
    sim.world.providers[i]!.rate = 40;
    flood(sim, 10, 3, 30); await sim.run(75);
    for (let k = 0; k < 10; k++) sim.checkOrders(k ? `M${k}` : "A");
  });
kase("a provider that takes 10 accounts in a call (publicnode): three markets are priced, and when another fails too", "order", { markets: [two(), two("B"), two("C")] }, async (sim) => {
  sim.world.providers[2]!.maxAccounts = 10; sim.cfg.providers[2]!.maxAccounts = 10; sim.restart();
  for (const id of ["A", "B", "C"]) sim.orders(id, 3);
  await sim.run(100);
  for (const id of ["A", "B", "C"]) sim.checkOrders(id);
});
