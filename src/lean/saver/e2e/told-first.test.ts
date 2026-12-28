/** What the outsider says when a new market gets no first price. */
import assert from "node:assert/strict";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import { U, test } from "../../rewrite/e2e/world.js";
import { Helper } from "../helper.js";
import { Lanes } from "../lanes.js";
import { Bench, Outsider } from "../outsider.js";
import { Sim, crankOf } from "./sim.js";

const T = { skip: missingPush, timeout: 280_000 };
const outsider = (s: Sim): Bench => { const o = new Lanes<Outsider>({ nodes: [s.node()], clock: s.clock, log: () => undefined, make: (nodes) => new Outsider({ nodes, pins: s.pins, log: () => undefined }) }), b = new Bench(() => o.is, () => s.t); void o.run(new AbortController().signal); return b; };

for (const helper of [true, false]) test(`TOLD_FIRST a new market, ${helper ? "the helper runs" : "the helper stands"}`, T, async (c) => {
  const s = new Sim(23), { w } = s; s.slotMs = [400, 400]; const feed = w.pushFeed("NEW", U), p = await s.market("T0", 50_000); s.sit(p, 500, true, 9_000); s.saver([s.node()]); if (helper) s.saver([s.node()], { perMin: 60, as: Helper }); const b = outsider(s); await s.run(200);
  const l = w.launchUser(feed), at = w.slot; let priced = 0, told = 0, said = ""; s.each.push((slot) => { if (w.M(l.market).markPrice > 0n) priced ||= slot - at; const v = b.verdict(); if (v.code) { told ||= slot - at; said ||= v.reasons[0]; } }); await s.run(1_200);
  c.diagnostic(`first price: ${priced ? `after ${priced} slots` : "none in 1200 slots"}; the outsider spoke: ${told ? `after ${told} slots: ${said}` : "never"}`);
  if (helper) assert.equal(told, 0); else { assert.ok(told >= 300 && told < 400, `${told}`); assert.match(said, /no first price/); }
});
