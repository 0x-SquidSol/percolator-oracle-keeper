/** A node that refuses because it is asked too often: what it answers is measured, and a round asks no more than that. */
import test from "node:test";
import assert from "node:assert/strict";
import { bench, chainOf } from "./fixtures/fixture.js";

/** a node with `perSec` answers a second and at most 20 in store */
const node = (perSec: number) => { const b = bench(); let tokens = 20, at = b.now(), no = 0; const chain = chainOf({ getLatestBlockhash: () => { tokens = Math.min(20, tokens + ((b.now() - at) * perSec) / 1_000); at = b.now(); if (tokens < 1) { no++; throw new Error("429 Too Many Requests"); } tokens--; return { blockhash: `h${b.now()}`, lastValidBlockHeight: 1 }; } }, b.now); return { b, chain, refused: () => no, ask: () => chain.call("getLatestBlockhash", (c) => c.getLatestBlockhash()).then(() => true, () => false) }; };

test("no limit while the node refuses nothing, however much is asked; a quarter of all refused and the rate is what it answered", async () => {
  const { b, chain, ask } = node(1e6); for (let i = 0; i < 200; i++) { await ask(); b.ms += 100; } chain.begin(); assert.equal(chain.rate, null); assert.equal(chain.left, Infinity);
  const y = node(2); for (let i = 0; i < 300 && y.chain.rate === null; i++) { y.b.ms += 250; await y.ask(); } assert.ok(y.chain.rate! >= 1.5 && y.chain.rate! <= 3.5, `${y.chain.rate}`); assert.ok(y.chain.own.level <= 0 && y.chain.bucket.level <= 0, "what is not urgent waits");
});
for (const perSec of [1, 2, 10]) test(`rounds that ask what is left: a node with ${perSec} a second answers nearly all of it, and most of what it has is used`, async () => {
  const x = node(perSec); for (let i = 0; i < 40; i++) await x.ask(); let asked = 0, bad = 0; const t0 = x.b.now(); for (let i = 0; i < 200; i++) { const gap = Math.max(1_000, 5_000 / (x.chain.rate ?? 100)); x.b.ms += gap; x.chain.begin(); const n = Math.min(20, x.chain.left); for (let j = 0; j < n; j++) { asked++; if (!(await x.ask())) bad++; } }
  const had = ((x.b.now() - t0) / 1_000) * perSec; assert.ok(bad <= asked * 0.12, `${bad} of ${asked} refused`); assert.ok(asked - bad >= had * 0.6, `${asked - bad} of ${had} used`);
});
test("a node that refuses one in five for no reason of ours: that is no limit, all places stay; one that refuses every second one has a limit, and it does not go below what it answers", async () => {
  for (const every of [5, 2]) { let n = 0; const b = bench(), chain = chainOf({ getLatestBlockhash: () => { if (++n % every === 0) throw new Error("429"); return { blockhash: "h", lastValidBlockHeight: 1 }; } }, b.now);
    for (let i = 0; i < 300; i++) { b.ms += 1_000; await chain.call("getLatestBlockhash", (c) => c.getLatestBlockhash()).catch(() => 0); chain.begin(); if (every === 5) { assert.equal(chain.rate, null); assert.equal(chain.left, Infinity); } else if (i > 40) assert.ok(chain.rate! >= 0.45, `${chain.rate} after ${i} s`); } }
});
test("a minute without a refusal ends it; a round may always ask five things", async () => { const { b, chain, ask } = node(0.1); for (let i = 0; i < 30; i++) await ask(); chain.begin(); b.ms += 1_000; chain.begin(); assert.equal(chain.left, 5); assert.ok(chain.rate! >= 0.5); b.ms += 60_000; chain.begin(); assert.equal(chain.left, Infinity); });
test("a blockhash is renewed every 20 s; when no new one is to be had it serves until it is 25 s old (150 slots are 32 s at the fastest), one that the node does not know at once no longer", async () => {
  let down = false, n = 0; const b = bench(), chain = chainOf({ getLatestBlockhash: () => { if (down) throw new Error("429"); return { blockhash: `h${++n}`, lastValidBlockHeight: 1 }; } }, b.now), hash = () => chain.blockhash().then((x) => x.blockhash, () => "none");
  assert.equal(await hash(), "h1"); b.ms += 20_000; assert.equal(await hash(), "h1"); b.ms += 1; assert.equal(await hash(), "h2"); down = true; b.ms += 25_000; assert.equal(await hash(), "h2"); b.ms += 1; assert.equal(await hash(), "none"); down = false; assert.equal(await hash(), "h3"); down = true; chain.dropBlockhash(); assert.equal(await hash(), "none");
});
test("after a quiet minute the first burst is refused by a node that answers four a second and keeps six in store: it is taken for one of three a second or more, not for one of the few that were asked before", async () => {
  let tokens = 6, at = 0; const b = bench(), chain = chainOf({ getLatestBlockhash: () => { tokens = Math.min(6, tokens + ((b.now() - at) * 4) / 1_000); at = b.now(); if (tokens < 1) throw new Error("429 Too Many Requests"); tokens--; return { blockhash: "h", lastValidBlockHeight: 1 }; } }, b.now, 240), ask = () => chain.call("getLatestBlockhash", (c) => c.getLatestBlockhash()).catch(() => 0);
  for (let i = 0; i < 12; i++) { b.ms += 2_000; await ask(); } assert.equal(chain.rate, null); for (let i = 0; i < 15; i++) await ask(); assert.ok(chain.rate! >= 3 && chain.rate! <= 4, `${chain.rate}`);
});
