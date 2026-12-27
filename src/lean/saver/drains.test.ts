/** The two alarms for a loss buffer that somebody empties (drains.ts). */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@solana/web3.js";
import { Drains } from "./drains.js";

const U = 1_000_000n, market = Keypair.generate().publicKey, K = market.toBase58(), served = new Map([[K, { name: "ABC" }]]), S = 1n << 60n;
const m = (buffer: bigint) => new Map([[K, { key: K, buffer, markPrice: U, mmBps: 1_000n, oiLong: S, oiShort: S, rawBasisLong: S, rawBasisShort: S } as any]]);
const row = (key: string, usd: bigint, locked: bigint, more: object = {}) => ({ p: { key, legs: [{ market, side: 1, rawBasis: usd * U, lockedMm: locked }] }, slot: 1, readMs: 0, ...more }) as any;
const none = new Set<string>();

test("a buffer that falls by more than 2 % within an hour is an alarm, slower or less is none", () => {
  const d = new Drains(), at = (min: number, usd: bigint) => { d.look(served, m(usd * U), [], none, min * 60_000); return d.falling.get(K); };
  assert.equal(at(0, 1_000n), undefined); assert.equal(at(10, 980n), undefined, "2 % exactly"); assert.match(at(20, 979n)!, /ABC fell from \$1000\.00 to \$979\.00/); assert.ok(at(59, 979n), "still within the hour"); assert.equal(at(75, 979n), undefined, "the hour is over, and it stands still");
  const slow = new Drains(); for (let i = 0; i < 300; i++) { slow.look(served, m(1_000n * U - (BigInt(i) * U) / 4n), [], none, i * 60_000); assert.equal(slow.falling.size, 0, `${i} minutes at 1.5 % an hour`); }
  const up = new Drains(); up.look(served, m(100n * U), [], none, 0); up.look(served, m(1_000n * U), [], none, 20_000); up.look(served, m(900n * U), [], none, 40_000); assert.equal(up.falling.size, 1, "filled up, then emptied within a minute"); up.look(new Map(), m(900n * U), [], none, 180_000); assert.equal(up.falling.size, 0, "not served any more");
});

test("a portfolio with a position and almost nothing locked is named after a minute; the pool, small ones and closed ones are not", () => {
  const look = (rows: any[], pools = none) => { const d = new Drains(); d.look(served, m(U), rows, pools, 0); const first = d.unlocked.size; d.look(served, m(U), rows, pools, 61_000); assert.equal(first, 0, "not at once: it may be about to be closed"); return [...d.unlocked.values()]; };
  assert.match(look([row("bare", 1_000n, 0n)])[0], /bare has \$1000\.00 of ABC and only \$0\.00 locked/); assert.equal(look([row("bare", 1_000n, 4_999_999n)]).length, 1, "under a twentieth of $100"); assert.equal(look([row("fine", 1_000n, 5n * U)]).length, 0);
  assert.equal(look([row("small", 9n, 0n)]).length, 0); assert.equal(look([row("pool", 1_000n, 0n)], new Set(["pool"])).length, 0);
  const d = new Drains(); d.look(served, m(U), [row("x", 1_000n, 0n)], none, 0); d.look(served, m(U), [row("x", 1_000n, 100n * U)], none, 30_000); d.look(served, m(U), [row("x", 1_000n, 0n)], none, 61_000); assert.equal(d.unlocked.size, 0, "the minute starts again");
});
