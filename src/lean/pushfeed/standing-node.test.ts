/** The robot's first endpoint stops following the chain but answers every call. A healthy second one is configured. */
import test from "node:test";
import assert from "node:assert/strict";
import { robot, type Scene } from "./whole.ts";

const run = async (name: string, o: Scene) => { const r = await robot(o); console.log(`${name}: ${r.taken} posts taken, longest time without one ${r.gap} s, endpoint #${r.endpoint} in use at the end`); return r; };
test("control: both are well", { timeout: 60_000 }, async () => { const r = await run("both well", {}); assert.ok(r.gap <= 30); assert.equal(r.endpoint, 0); });
test("control: the first one refuses", { timeout: 60_000 }, async () => { const r = await run("the first refuses", { first: "refuses" }); assert.ok(r.gap <= 45); assert.equal(r.endpoint, 1); });
test("the first one stands still: the robot goes to the second", { timeout: 60_000 }, async () => { const r = await run("the first stands still", { first: "stands" }); assert.equal(r.endpoint, 1); assert.ok(r.gap <= 60, `${r.gap} s without a post`); });
test("the chain stands, or our own clock is wrong by a minute: no node is left for that", { timeout: 60_000 }, async () => {
  assert.equal((await run("the chain stands", { chain: "stands" })).switches, 0); const r = await run("our clock is a minute ahead", { now: (w) => () => w() + 60_000 }); assert.equal(r.switches, 0); assert.ok(r.gap <= 30);
});
