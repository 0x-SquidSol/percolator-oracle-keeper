/** Which pools the health text names as dead (README 6, "A dead pool: it is said"). */
import test from "node:test";
import assert from "node:assert/strict";
import { Sim, one, three, type MarketSpec } from "./corpus/sim.ts";

/** what is named at each of these seconds */
async function named(spec: MarketSpec, scene: (s: Sim) => void, when: number[]): Promise<{ at: number; dead: string; price: string }[]> {
  const s = await Sim.make({ markets: [spec], seed: 2 }), rows: { at: number; dead: string; price: string }[] = []; (s.cfg as { rooms?: boolean }).rooms = false;
  const name = (k: string) => { const i = s.m("A").pools.findIndex((p) => p.leg.pool === k); return i >= 0 ? `pool ${i + 1}` : k === s.solPool.leg.pool ? "SOL/USDC pool" : k; };
  try {
    s.start(); scene(s);
    for (const at of when) s.at(at, () => { const d = (JSON.parse(s.impl.health()) as { markets: Record<string, { dead?: Record<string, string> }> }).markets.A!.dead ?? {}; void s.impl.robot("A", null).then((r) => rows.push({ at, dead: Object.entries(d).map(([k, why]) => `${name(k)} ${why}`).join(", ") || "none", price: r ? "yes" : "no" })); });
    await s.run(when.at(-1)! + 5);
  } finally { s.close(); }
  for (const r of rows) console.log(`  ${r.at} s: named: ${r.dead}; price: ${r.price}`); return rows;
}
const set = (s: Sim, i: number, x: object) => s.m("A").pools[i]!.set(s.slot + 1, x);

test("control: a pool that was empty and is full again is not named any more", { timeout: 100_000 }, async () => {
  const r = await named(three(), (s) => { s.at(40, () => set(s, 2, { depth: 0 })); s.at(100, () => set(s, 2, { depth: 100_000 })); }, [60, 300]);
  assert.deepEqual(r.map((x) => x.dead), ["pool 3 empty", "none"]);
});
test("a pool that is full again is not named because another one is gone", { timeout: 100_000 }, async () => {
  const r = await named(three(), (s) => { s.at(40, () => set(s, 2, { depth: 0 })); s.at(90, () => set(s, 0, { gone: true })); s.at(100, () => set(s, 2, { depth: 100_000 })); }, [60, 300, 900]);
  assert.deepEqual(r.map((x) => x.dead), ["pool 3 empty", "pool 1 not there", "pool 1 not there"]);
});
test("the pool that says what SOL costs is named when it is the one without a price", { timeout: 100_000 }, async () => {
  const r = await named({ ...one(), sol: true }, (s) => { s.at(40, () => s.solPool.set(s.slot + 1, { depth: 0 })); }, [30, 60, 300]);
  assert.deepEqual(r.map((x) => [x.dead, x.price]), [["none", "yes"], ["SOL/USDC pool nothing at its price", "no"], ["SOL/USDC pool nothing at its price", "no"]]);
});
