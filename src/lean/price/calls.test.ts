/** How many calls a robot makes while a token has no price. Settings as they run (README 6): places 1 and 3 without a limit, place 2 at 0.3 calls a second. */
import test from "node:test";
import assert from "node:assert/strict";
import { Sim, one, two, type MarketSpec } from "./corpus/sim.ts";

type Kill = (s: Sim, id: string) => void;
const empty: Kill = (s, id) => s.m(id).pools[0]!.set(s.slot + 1, { depth: 0 }), full: Kill = (s, id) => s.m(id).pools[0]!.set(s.slot + 1, { depth: 100_000 }), apart: Kill = (s, id) => s.m(id).pools[0]!.set(s.slot + 1, { price: 1.05 });

/** calls a second at places 1 and 3 together (the paid account), over five minutes */
async function calls(name: string, tokens: number, without: number, spec: (id: string) => MarketSpec, kill: Kill): Promise<number> {
  const s = await Sim.make({ markets: Array.from({ length: tokens }, (_, i) => spec(`T${i}`)), seed: 3 }), P = s.world.providers; let rate = 0;
  s.cfg.providers[1]!.callsPerSecond = 0.3; (s.cfg as { rooms?: boolean }).rooms = false;
  try {
    s.start(); s.at(5, () => { for (let i = 0; i < without; i++) kill(s, `T${i}`); }); await s.run(60);
    const paid = () => P[0]!.calls + P[2]!.calls, was = paid(); await s.run(360); rate = (paid() - was) / 300;
  } finally { s.close(); }
  console.log(`${tokens} tokens, ${without} ${name}: ${rate.toFixed(2)} calls a second at places 1 and 3; three robots ${((3 * rate * 86_400 * 30) / 1e6).toFixed(1)} M a month`); return rate;
}

test("a token without a price costs a robot no more than one more call for each look", { timeout: 200_000 }, async () => {
  const well = await calls("without a price", 10, 0, one, empty), dead = await calls("with an empty pool", 10, 1, one, empty), two5 = await calls("with two pools 5 % apart", 10, 1, two, apart);
  for (const got of [dead, two5]) assert.ok(got < well + 0.8, `${got.toFixed(2)} calls a second, ${well.toFixed(2)} without it`);
});
test("many of them neither", { timeout: 200_000 }, async () => {
  const well = await calls("without a price", 100, 0, one, empty), got = await calls("with an empty pool", 100, 40, one, empty); assert.ok(got < 1.3 * well, `${got.toFixed(2)} calls a second, ${well.toFixed(2)} without them`);
});
test("a pool that is full again after ten minutes gives a price as soon as a new token does", { timeout: 200_000 }, async () => {
  const s = await Sim.make({ markets: [one("A"), one("B")], seed: 3 }); s.cfg.providers[1]!.callsPerSecond = 0.3; (s.cfg as { rooms?: boolean }).rooms = false; let at = 0;
  try { s.start(); s.at(5, () => empty(s, "A")); s.at(600, () => full(s, "A")); s.every(1, () => { if (!at && s.s > 601) void s.impl.robot("A", null).then((r) => { if (r) at ||= s.s; }); }, 601); await s.run(660); } finally { s.close(); }
  console.log(`price again after ${(at - 600).toFixed(0)} s`); assert.ok(at > 0 && at - 600 <= 20);
});
