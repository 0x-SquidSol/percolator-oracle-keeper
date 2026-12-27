/** golden.json is what the create page of the app (percolator-launch, app/lib/feeds) must say too: it keeps a copy of the file and runs the same comparison. UPDATE_GOLDEN=1 writes it. */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { capOf } from "./index.ts";
import { evenLiquidity, type Curve, type Tick } from "./pools.ts";

const FILE = path.join(import.meta.dirname, "golden.json");
/** a pool of 6 and 6 decimals: what counts of it on each side, in whole tokens and dollars */
const sides = (c: Curve, ticks: Tick[], a: number, b: number) => { const l = evenLiquidity(c, ticks); return [Math.min(a, l / c.root), Math.min(b, l * c.root)].map((x) => x / 1e6); };
const POOLS: { why: string; curve: Curve; ticks: Tick[]; a: number; b: number }[] = [
  { why: "liquidity over all prices", curve: { liquidity: 5e10, root: 0.5, now: -13_864, every: 1 }, ticks: [], a: 1e12, b: 1e12 },
  { why: "the vault holds less than the liquidity says", curve: { liquidity: 5e10, root: 0.5, now: -13_864, every: 1 }, ticks: [], a: 1e9, b: 1e12 },
  { why: "all of it within 0.5 % of the price", curve: { liquidity: 4e9, root: 1.0001 ** 12.75, now: 25, every: 1 }, ticks: [[0, 4e9], [50, -4e9]], a: 1e12, b: 1e12 },
  { why: "a thin range beside a wide one", curve: { liquidity: 6e9, root: 1, now: 0, every: 10 }, ticks: [[-30_000, 1e9], [-100, 5e9], [100, -5e9], [30_000, -1e9]], a: 1e12, b: 1e12 },
  { why: "liquidity that starts below and ends above", curve: { liquidity: 2e9, root: 1, now: 0, every: 10 }, ticks: [[-1_000, -7e9], [-500, 1e9], [600, -5e8], [2_000, 9e9]], a: 1e12, b: 1e12 },
  { why: "a DAMM v2 range that ends 10 % above", curve: { liquidity: 3e9, root: 1, now: 0, from: 0.5, to: 1.1 ** 0.5 }, ticks: [], a: 1e12, b: 1e12 },
];
const made = () => ({
  rule: "cap a side, USD = min(20000, 0.0011 * min(1, feeBp / 25) * depthUsd + 0.0005 * dexVol24hUsd); the depth of a pool = 2 * min(base side, quote side) within a quarter of the price; depthUsd = that of the pools that have to be moved to move the price: of one the one, of two both, of three the two with the least; dexVol24hUsd = the 24 h volume of the listed pools * depthUsd / the depth of all of them; feeBp = the lowest fee of them; Meteora DLMM pools are not listed",
  caps: [[0, 25, 0], [100_000, 25, 0], [100_000, 100, 0], [100_000, 1, 0], [1_000_000, 25, 2_000_000], [1_000_000, 4, 50_000_000], [50_000_000, 25, 0], [7_618, 25, 120_000]].map(([depthUsd, feeBp, dexVol24hUsd]) => ({ depthUsd, feeBp, dexVol24hUsd, capUsd: capOf(depthUsd!, feeBp!, dexVol24hUsd!) })),
  pools: POOLS.map((p) => { const [base, quote] = sides(p.curve, p.ticks, p.a, p.b); return { ...p, base, quote }; }),
});
test("what the create page must say too", () => {
  if (process.env.UPDATE_GOLDEN) fs.writeFileSync(FILE, JSON.stringify(made(), null, 1) + "\n"); const want = JSON.parse(fs.readFileSync(FILE, "utf8")), got = JSON.parse(JSON.stringify(made())); assert.equal(got.rule, want.rule); assert.equal(got.caps.length, want.caps.length);
  got.caps.forEach((c: { capUsd: number }, i: number) => assert.ok(Math.abs(c.capUsd - want.caps[i].capUsd) < 1e-6)); got.pools.forEach((p: { why: string; base: number; quote: number }, i: number) => { for (const k of ["base", "quote"] as const) assert.ok(Math.abs(p[k] - want.pools[i][k]) <= 1e-6 * want.pools[i][k], p.why); });
});
