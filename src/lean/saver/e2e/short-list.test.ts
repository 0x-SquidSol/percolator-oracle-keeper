/** The first node of the helper answers the launcher's list with 200 OK and nothing in it. Its second node is good. */
import assert from "node:assert/strict";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import { U, test } from "../../rewrite/e2e/world.js";
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { Helper } from "../helper.js";
import { Sim, type Habit } from "./sim.js";

for (const list of ["good", "error", "empty"] as const) test(`SHORT_LIST the list of markets of the first node: ${list}`, { skip: missingPush, timeout: 280_000 }, async (c) => {
  const s = new Sim(23), { w } = s; s.slotMs = [400, 400]; const feed = w.pushFeed("NEW", U), p = await s.market("T0", 50_000), seats = Array.from({ length: 6 }, () => s.sit(p, 500, true, 9_000)); s.saver([s.node()]);
  const first: Habit = list === "good" ? {} : { also: (method, a) => { if (method !== "getProgramAccounts" || !a[0].equals(s.pins.launcher)) return undefined; if (list === "error") throw new Error("503"); return { context: { slot: w.slot }, value: [] }; } };
  const h = s.saver([s.node(first), s.node()], { perMin: 60, as: Helper }), took: string[] = []; await s.run(400);
  for (const x of seats) { w.must([ord.askClose(p.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL })], [x.kp]); const n = await s.run(160, () => !s.open(x)); took.push(s.open(x) ? "not filled" : String(n)); }
  const l = w.launchUser(feed), n = await s.run(600, () => w.M(l.market).markPrice > 0n), priced = w.M(l.market).markPrice > 0n;
  c.diagnostic(`closes filled after: ${took.join(", ")} slots; first price of a new market: ${priced ? `after ${n} slots` : "not in 600 slots"}; the helper listens to node ${h.at + 1}`);
  assert.ok(!took.includes("not filled")); assert.ok(priced); assert.equal(h.at, list === "good" ? 0 : 1);
});
