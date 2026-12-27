/** A case: a scene under a name, skipped for an old head that never had the part it asks. */
import test from "node:test";
import { Sim, UNDER_TEST, type Need, type SimOpts } from "./sim.ts";

const HAS: Record<string, Need[]> = { new: ["robot", "order", "room"], old606: ["robot"], old601: ["order", "room"] };
export const has = (need: Need): boolean => HAS[UNDER_TEST]!.includes(need);

export function kase(name: string, need: Need, opts: SimOpts, body: (sim: Sim) => Promise<void>): void {
  test(`${name} [${need}]`, { skip: has(need) ? false : `${UNDER_TEST} has no ${need}` }, async () => {
    const sim = await Sim.make(opts);
    try { sim.start(); await body(sim); } finally { sim.close(); }
  });
}
/** the same scene for the robots' price and for the orders' */
export function both(name: string, opts: SimOpts, scene: (sim: Sim, need: Need) => void, until: number, check: { robot?: Parameters<Sim["checkRobot"]>[1]; order?: Parameters<Sim["checkOrders"]>[1] } = {}): void {
  kase(name, "robot", opts, async (sim) => { scene(sim, "robot"); sim.robot(); await sim.run(until); sim.checkRobot("A", check.robot); });
  kase(name, "order", opts, async (sim) => { scene(sim, "order"); sim.orders(); await sim.run(until); sim.checkOrders("A", check.order); });
}
/**
 * A price that goes up `step` a slot for `half` slots and back, and so on. At 0.2 % (orders) a state from before an order came is told from one from after it;
 * at 0.02 % (robots, whose price is a mean of 20 s) the pools move as they do on a busy day.
 */
export function sawtooth(sim: Sim, id = "A", step = 0.002, half = 60): void {
  const base = sim.m(id).price, first = sim.slot;
  let done = first;
  sim.every(0.1, () => {
    while (done < sim.slot + 2) {
      done++;
      const n = (done - first) % (2 * half), up = n < half ? n : 2 * half - n, solUsd = sim.m(id).cfg.quote ? 150 : 1;
      for (const p of sim.m(id).pools) p.set(done, { price: (base * (1 + step) ** up) / solUsd });
      sim.world.trades.set(sim.m(id).base, { usd: base * (1 + step) ** up, slot: done });
    }
  }, 0);
}
