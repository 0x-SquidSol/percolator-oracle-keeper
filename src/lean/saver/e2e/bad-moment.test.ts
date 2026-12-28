/** The helper's node fails for 1.5 s in every 15 s. What does it matter with which words? */
import assert from "node:assert/strict";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import { U, test } from "../../rewrite/e2e/world.js";
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { Helper } from "../helper.js";
import { Sim } from "./sim.js";

const WHY = { "503": "503 Service Unavailable: ", "-32603": '500 Internal Server Error: {"jsonrpc":"2.0","error":{"code":-32603,"message":"Internal error"},"id":"1"}' };
for (const seed of [31, 32]) for (const [name, why] of Object.entries(WHY)) test(`BAD_MOMENT ${name}, seed ${seed}`, { skip: missingPush, timeout: 280_000 }, async (c) => {
  const s = new Sim(seed), { w } = s; s.slotMs = [400, 400]; const feeds = [1, 2, 3].map((i) => w.pushFeed(`F${i}`, U)), p = await s.market("T0", 50_000), seats = Array.from({ length: 8 }, () => s.sit(p, 500, true, 9_000)); for (let i = 0; i < 40; i++) w.launchUser(feeds[i % 3]);
  let bad = false; const t0 = s.t; s.each.push(() => { bad = (s.t - t0) % 15_000 < 1_500; });
  s.saver([s.node({ also: (method) => { if (bad && method === "getMultipleAccounts") throw new Error(why); return undefined; } })], { perMin: 60, as: Helper }); await s.run(200); const took: string[] = [];
  for (const x of seats) { w.must([ord.askClose(p.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL })], [x.kp]); const n = await s.run(150, () => !s.open(x)); took.push(s.open(x) ? "not filled" : String(n)); await s.run(7); }
  const anew = s.lines.filter((x) => /begun anew/.test(x)).length; c.diagnostic(`closes filled after: ${took.join(", ")} slots; helper begun anew: ${anew}`);
  assert.ok(!took.includes("not filled")); assert.equal(anew, 0);
});
