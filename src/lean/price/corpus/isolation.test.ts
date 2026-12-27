/** One market's trouble never touches another: market B is broken in every way there is, market A stays as it was. */
import assert from "node:assert/strict";
import { kase } from "./kase.ts";
import { two, type Sim } from "./sim.ts";

const breaks: [string, (sim: Sim) => void][] = [
  ["a pool of B is closed", (sim) => sim.m("B").pools[0]!.set(sim.slot + 1, { gone: true })],
  ["a pool of B answers bytes that are not a pool", (sim) => sim.m("B").pools[1]!.set(sim.slot + 1, { broken: true })],
  ["B's pools are 40 % apart", (sim) => sim.move("B", 1.4, [1], false)],
  ["B's pools are empty", (sim) => { for (const p of sim.m("B").pools) p.set(sim.slot + 1, { depth: 0 }); }],
  ["B's price is 10^12 times what it was", (sim) => sim.move("B", 1e12, undefined, false)],
  ["B's price is next to nothing", (sim) => sim.move("B", 1e-6, undefined, false)],
  ["one provider gives no account of B", (sim) => { const at = new Set(sim.m("B").pools.flatMap((p) => [...p.accounts(sim.slot).keys()])); sim.world.providers[0]!.fault.mangle = (k, a) => (at.has(k) ? null : a); }],
  ["all providers give rubbish for B's vaults", (sim) => { const at = new Set(sim.m("B").pools.flatMap((p) => [p.vaultBase, p.vaultQuote])); for (const p of sim.world.providers) p.fault.mangle = (k, a) => (at.has(k) && a ? { ...a, data: a.data.subarray(0, 3) } : a); }],
];
for (const [name, f] of breaks) {
  kase(`${name}: A's robot price is as ever`, "robot", { markets: [two(), two("B")] }, async (sim) => {
    sim.at(40, () => f(sim)); sim.robot("A"); sim.robot("B"); await sim.run(120); sim.checkRobot("A");
  });
  kase(`${name}: A's orders are priced and A's room is as ever`, "order", { markets: [two(), two("B")] }, async (sim) => {
    sim.at(40, () => f(sim)); sim.orders("A"); sim.orders("B"); sim.rooms("A"); await sim.run(120); sim.checkOrders("A"); sim.checkRoom("A");
    assert.ok(sim.roomAt("A", 120) >= sim.roomAt("A", 40), `A's room fell from ${sim.roomAt("A", 40)} to ${sim.roomAt("A", 120)}`);
  });
}
