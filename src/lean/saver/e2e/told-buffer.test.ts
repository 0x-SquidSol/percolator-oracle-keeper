/** What the outsider says when a loss buffer paid for the last position of a market. */
import assert from "node:assert/strict";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import { U, test } from "../../rewrite/e2e/world.js";
import { Helper } from "../helper.js";
import { Lanes } from "../lanes.js";
import { Bench, Outsider } from "../outsider.js";
import { Sim, crankOf } from "./sim.js";

const T = { skip: missingPush, timeout: 280_000 };
const outsider = (s: Sim): Bench => { const o = new Lanes<Outsider>({ nodes: [s.node()], clock: s.clock, log: () => undefined, make: (nodes) => new Outsider({ nodes, pins: s.pins, log: () => undefined }) }), b = new Bench(() => o.is, () => s.t); void o.run(new AbortController().signal); return b; };

for (const other of [true, false]) test(`TOLD_BUFFER the buffer pays for a broke seat; ${other ? "somebody else stays in the market" : "it was the last one there"}`, T, async (c) => {
  const s = new Sim(22), { w } = s; s.slotMs = [240, 240]; const p = await s.market("T0", 50_000, 500), a = s.sit(p, 2_000, true, 2_300); if (other) s.sit(p, 100, true, 60_000); const b = outsider(s); await s.run(100);
  const M = () => w.M(p.l.market), before = M().buffer; let px = 1, named = 0; for (let i = 0; i < 40; i++) { px *= 0.985; s.price(p, px); await s.run(10); w.send([crankOf(w, p.l)]); }
  s.saver([s.node()], { perMin: 240 }); s.saver([s.node()], { perMin: 60, as: Helper }); s.each.push(() => { if (b.verdict().reasons.some((r) => /loss buffer/.test(r))) named++; }); await s.run(1_500);
  c.diagnostic(`buffer $${(Number(before) / 1e6).toFixed(2)} -> $${(Number(M().buffer) / 1e6).toFixed(2)}; his seat is ${s.open(a) ? "open" : "closed"}; the outsider named the buffer in ${named} of 1500 slots, code at the end ${b.verdict().code}`);
  assert.ok(M().buffer < before); assert.ok(named > 1_300, `${named}`);
});
