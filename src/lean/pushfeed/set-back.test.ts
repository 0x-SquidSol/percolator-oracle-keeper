/** The machine's clock is set back once, at second 100. The robot's clock is the one that src/lean-pushfeed-pusher.ts gives it. */
import test from "node:test";
import assert from "node:assert/strict";
import * as settings from "../price/settings.ts";
import { robot } from "./whole.ts";

/** as the entry script makes it: Date.now, or `onward` where there is one */
const clock = (settings as { onward?: (wall: () => number, passed: () => number) => () => number }).onward ?? ((wall: () => number) => wall);
for (const back of [0, 5, 60, 300]) test(`set back by ${back} s: the robot goes on`, { timeout: 60_000 }, async () => {
  const r = await robot({ now: (world) => { const from = world(); return clock(() => world() - (world() - from > 100_350 ? back * 1_000 : 0), world); } });
  console.log(`set back by ${back} s: ${r.taken} posts taken, longest time without one ${r.gap} s`); assert.ok(r.gap <= 30, `${r.gap} s without a post`);
});
