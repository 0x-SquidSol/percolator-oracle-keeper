/**
 * Time and one node: every finding about a slot, a node that lags, stands, hangs, names what is not, or a clock. The price moves all the time (sawtooth), so
 * a price from before an order came shows in its value and not only in what the answer says of itself.
 */
import { both, kase, sawtooth } from "./kase.ts";
import { two, type Need, type Sim } from "./sim.ts";

const move = (sim: Sim, need: Need = "order") => sawtooth(sim, "A", need === "robot" ? 0.0002 : 0.002);
const fault = (sim: Sim, i: number, from: number, to: number, set: Sim["world"]["providers"][number]["fault"]) => {
  sim.at(from, () => Object.assign(sim.world.providers[i]!.fault, set));
  if (Number.isFinite(to)) sim.at(to, () => { sim.world.providers[i]!.fault = {}; });
};
// the mean of a sawtooth lags it: the window of the robot check covers that
const scene = (name: string, f: (sim: Sim) => void, until = 150, opts = {}, check = {}) => both(name, { markets: [two()], ...opts }, (sim, need) => { move(sim, need); f(sim); }, until, check);

// robots, round 1
kase("R1-F2 the first provider hangs: the robot still has its price at once, every beat", "robot", { markets: [two()] }, async (sim) => {
  move(sim, "robot"); fault(sim, 0, 40, Infinity, { hang: true }); sim.robot(); await sim.run(160); sim.checkRobot("A");
  const slow = sim.robotRecs.filter((r) => r.t > 30 && r.t < 140 && r.ret - r.t > 2);
  if (slow.length) throw new Error(`${slow.length} beats waited more than 2 s, the first at ${slow[0]!.t.toFixed(0)}s: ${(slow[0]!.ret - slow[0]!.t).toFixed(1)}s`);
});
scene("R1-F8 one provider names one slot 5,000 ahead, the index of trades hangs: nothing stops", (sim) => {
  fault(sim, 0, 40, 41, { claim: 5_000 }); sim.at(40, () => { sim.world.jup.hungAt = sim.slot; });
}, 200);
// feed, round 3, finding 2 as the review ran it: late for 10 s, well for 10 s, then the other goes
scene("F3-2b provider 2 was 2.5 s behind for 10 s, 10 s later provider 1 refuses: orders are priced", (sim) => {
  fault(sim, 1, 40, 50, { delayMs: 2_500, lag: 6 }); fault(sim, 0, 60, Infinity, { refuse: "reject" });
}, 150, {}, { robot: { from: 72 }, order: { from: 70 } });
// feed, round 1, finding 3: the price has just jumped, one provider is gone and the others are 150 ms late
for (let i = 0; i < 3; i++) kase(`F1-3b provider ${i + 1} is gone, the others 150 ms late, orders 50 ms after a jump of 3 %: none at the price before it`, "order", { markets: [two()] }, async (sim) => {
  fault(sim, i, 20, Infinity, { hang: true });
  for (const j of [0, 1, 2]) if (j !== i) fault(sim, j, 20, Infinity, { delayMs: 150 });
  let up = false;
  sim.every(4, () => { up = !up; sim.move("A", up ? 1.03 : 1); const t = sim.s; for (const wait of [0.45, 0.55, 0.65]) sim.at(t + wait, () => sim.order("A", up ? "long" : "short")); }, 30);
  await sim.run(130); sim.checkOrders();
});
// robots, round 2
for (const claim of [300, 1_000, 5_000, 50_000_000]) scene(`R2-G2 one provider names slots ${claim} too high for 10 s and is right again`, (sim) => fault(sim, 0, 40, 50, { claim }), 200);
// feed, round 1
for (const claim of [5_000, 1_000_000]) for (let i = 0; i < 3; i++) scene(`F1-1 one answer of provider ${i + 1} with a slot ${claim} ahead stops no market`, (sim) => fault(sim, i, 40, 40.5, { claim }), 120);
for (let i = 0; i < 3; i++) scene(`F1-2 provider ${i + 1} stands at one slot and goes on answering: the others are asked`, (sim) => sim.at(40, () => { sim.world.providers[i]!.fault.frozen = sim.world.stateSlot(i); }));
for (let i = 0; i < 3; i++) scene(`F1-3 provider ${i + 1} is gone and the news of the others are 150 ms late: no price from before the order`, (sim) => {
  fault(sim, i, 30, Infinity, { hang: true });
  for (const j of [0, 1, 2]) if (j !== i) fault(sim, j, 30, Infinity, { delayMs: 150 });
});
for (const [from, to] of [[240, 400], [400, 600], [600, 200], [216, 320]] as const)
  scene(`F1-10/F3-6 slots go from ${from} to ${to} ms at once: orders are still priced, none with an old state`, (sim) => sim.at(60, () => sim.chain.pace(to)), 160, { slotMs: from });
// feed, round 2
for (let i = 0; i < 3; i++) scene(`F2-3 provider ${i + 1} names far slots for 2 s (three answers and more)`, (sim) => fault(sim, i, 40, 42, { claim: 5_000 }));
for (let i = 0; i < 3; i++) scene(`F2-3b the first word of provider ${i + 1} after a start is a far slot`, (sim) => fault(sim, i, 0, 5, { claim: 5_000 }), 120);
for (let i = 0; i < 3; i++) for (const lag of [5, 20, 200]) scene(`F2-4 provider ${i + 1} is ${lag} slots behind from the start: nobody gets a price from before he came`, (sim) => { sim.world.providers[i]!.fault.lag = lag; }, 120);
for (let i = 0; i < 3; i++) scene(`F2-5 provider ${i + 1} is away and the chain stands for 3 s: prices are back with the chain`, (sim) => {
  fault(sim, i, 30, Infinity, { hang: true }); sim.at(60, () => sim.chain.pace(0)); sim.at(63, () => sim.chain.pace(400));
}, 150, {}, { robot: { from: 80 }, order: { from: 75 } });
for (let i = 0; i < 3; i++) scene(`F2-6 the clock of provider ${i + 1} is 1.9 s slow`, (sim) => fault(sim, i, 0, Infinity, { clockMs: -1_900, lag: 0 }), 120);
// feed, round 3
scene("F3-1a one provider is away, the others are good", (sim) => fault(sim, 0, 40, Infinity, { hang: true }));
scene("F3-1b one provider is 25 slots late, the others are good", (sim) => fault(sim, 1, 40, Infinity, { lag: 25 }));
for (const [name, late] of [["25 slots late", { lag: 25 }], ["hung for 8 s", { hang: true }]] as const)
  scene(`F3-1c one provider away, another ${name}, no third (outside the budget): no price rather than an old one`, (sim) => {
    fault(sim, 2, 0, Infinity, { refuse: "http" }); fault(sim, 0, 40, Infinity, { hang: true }); fault(sim, 1, 60, name === "hung for 8 s" ? 68 : Infinity, late);
  }, 160, {}, { robot: { none: "ok" }, order: { none: "ok" } });
scene("F3-2 provider 2 was late for 10 s long ago, then provider 1 goes: orders are priced", (sim) => {
  fault(sim, 1, 40, 50, { delayMs: 1_500, lag: 4 }); fault(sim, 0, 200, Infinity, { hang: true });
}, 280, {}, { robot: { from: 220 }, order: { from: 210 } });
scene("F3-3a two providers fall behind together, one comes back: after that prices, and none old", (sim) => {
  fault(sim, 0, 40, Infinity, { lag: 30 }); fault(sim, 1, 40, 70, { lag: 30 });
}, 160, {}, { robot: { from: 100 }, order: { from: 90 } });
// while both are behind they are wrong together, the design's stated limit: judged from when one is back
scene("F3-3b the same without a third provider: once one is back, never an old price", (sim) => {
  fault(sim, 2, 0, Infinity, { refuse: "http" }); fault(sim, 0, 40, Infinity, { lag: 30 }); fault(sim, 1, 40, 70, { lag: 30 });
}, 160, {}, { robot: { from: 100, none: "ok" }, order: { from: 76, none: "ok" } });
for (let i = 0; i < 3; i++) scene(`F3-4 provider ${i + 1} creeps up to 12 slots ahead, a slot every 3 s: nothing stops`, (sim) => {
  sim.every(3, () => { const f = sim.world.providers[i]!.fault; f.claim = Math.min(12, (f.claim ?? 0) + 1); }, 30);
}, 150);
