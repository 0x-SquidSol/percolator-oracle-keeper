/** No key, and no four letters of one, in anything that comes out, whatever a hostile node puts into its errors. Keys of 4 to 80 characters, in the query, the path or a header. */
import { kase } from "./kase.ts";
import { two, type Sim } from "./sim.ts";

const hostile = (sim: Sim) => {
  const all = (refuse: "http" | "reject" | "rpc" | "429" | undefined, who = [0, 1, 2]) => () => { for (const i of [0, 1, 2]) sim.world.providers[i]!.fault = who.includes(i) && refuse ? { refuse } : {}; };
  let t = 5;
  for (const r of ["http", "reject", "rpc", "429"] as const) { for (let i = 0; i < 3; i++) { sim.at(t, all(r, [i])); t += 6; } sim.at(t, all(r)); t += 8; sim.at(t, all(undefined)); t += 12; }
  // and accounts that are not what they should be: what is said of them
  sim.at(t, () => { sim.world.providers[0]!.fault = { mangle: (_k, a) => a && { ...a, data: a.data.subarray(0, 9) } }; });
  return t + 20;
};
for (const length of [4, 5, 7, 8, 11, 12, 32, 80]) {
  kase(`keys of ${length} characters (F5, G7, F1-9, F2-7, F3-6)`, "robot", { markets: [two()], keyLength: length }, async (sim) => {
    const until = hostile(sim); sim.robot(); await sim.run(until); sim.checkKeys();
  });
  kase(`keys of ${length} characters (F5, G7, F1-9, F2-7, F3-6)`, "order", { markets: [two()], keyLength: length }, async (sim) => {
    const until = hostile(sim); sim.orders(); sim.rooms(); await sim.run(until); sim.checkKeys();
  });
}
