/** Answers that never come, and transactions that get lost now and then. The node is made up, there is no program */
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { bench, chainOf } from "./fixtures/fixture.js";
import { Chain } from "./chain.js";

const key = () => Keypair.generate().publicKey, real = (ms: number) => new Promise((r) => setTimeout(r, ms)), never = () => new Promise(() => undefined), ms = () => performance.now();
const one = { context: { slot: 5 }, value: [null] };

test("a question for a blockhash without an answer, and the last one is 21 s old: after 1.5 s it serves on, and from then on at once; after 45 s nothing is signed with it", async () => {
  const b = bench(); let hang = false; const old = key().toBase58(), c = chainOf({ getLatestBlockhash: () => (hang ? never() : { blockhash: old, lastValidBlockHeight: 1 }) }, b.now); await c.blockhash(); hang = true; b.ms += 21_000; const t = ms(), all = await Promise.all([c.blockhash(), c.blockhash(), c.blockhash()]);
  assert.ok(all.every((x) => x.blockhash === old)); assert.ok(ms() - t > 1_000 && ms() - t < 3_000, `${ms() - t}`); assert.equal(c.calls.getLatestBlockhash, 2, "many at once share one question"); b.ms += 1_600; const u = ms(); assert.equal((await c.blockhash()).blockhash, old); assert.ok(ms() - u < 200, `${ms() - u}`);
  b.ms += 25_000; let done = false; void c.blockhash().then(() => { done = true; }, () => { done = true; }); await real(500); assert.equal(done, false, "47 s old: it would never land");
});
test("without any blockhash a second copy of the question is asked for", async () => { let n = 0; const c = chainOf({ getLatestBlockhash: () => (++n < 2 ? never() : { blockhash: "x", lastValidBlockHeight: 1 }) }, bench().now), t = ms(); assert.equal((await c.blockhash()).blockhash, "x"); assert.equal(n, 2); assert.ok(ms() - t < 2_500); });
test("two copies of the main read get no answer: a third one goes out 4.5 s after the first; also when the first one failed", async () => {
  let n = 0; const c = chainOf({ getMultipleAccountsInfoAndContext: () => (++n < 3 ? never() : one) }, bench().now), t = ms(); assert.equal((await c.twice([key()])).slot, 5); assert.equal(n, 3); assert.ok(ms() - t < 6_000, `${ms() - t}`);
  let m = 0; const d = chainOf({ getMultipleAccountsInfoAndContext: () => { if (++m === 1) throw new Error("socket hang up"); return m === 2 ? never() : one; } }, bench().now), u = ms(); assert.equal((await d.twice([key()])).slot, 5); assert.equal(m, 3); assert.ok(ms() - u < 5_000, `${ms() - u}`);
});
test("a node that refuses because it has too much to do is asked twice, never three times; one that answers after 2 s twice", async () => {
  let n = 0; const full = chainOf({ getMultipleAccountsInfoAndContext: () => { n++; throw new Error("429 Too Many Requests"); } }, bench().now); await assert.rejects(full.twice([key()]), /429/); assert.equal(n, 2);
  n = 0; const slow = chainOf({ getMultipleAccountsInfoAndContext: async () => { n++; await real(2_000); return one; } }, bench().now); await slow.twice([key()]); await real(300); assert.equal(n, 2);
  n = 0; const second = chainOf({ getMultipleAccountsInfoAndContext: () => { if (++n === 1) return never(); throw new Error("429 Too Many Requests"); } }, bench().now); await assert.rejects(second.twice([key()])); assert.equal(n, 2);
});

test("the newest slot follows most of the nodes behind one address, in any order of their answers: one of five or of four that is 200 slots ahead does not lead it, one of two that is 80 late does not hold it", () => {
  const rng = (s: number) => () => ((s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0) / 2 ** 32);
  for (const [part, off, most] of [[0.2, 200, 0.03], [0.25, 200, 0.05], [0.5, -80, 0.04], [0.2, -80, 0.01]] as const) for (const perMin of [60, 600]) {
    let wrong = 0, n = 0; for (let seed = 1; seed <= 12; seed++) { let t = 1e6; const r = rng(seed * 7_919), real = () => 1_000_000 + Math.floor(t / 400), c = new Chain({ conn: {} as any, payer: {} as any, now: () => t, perMin }); for (let i = 0; i < perMin * 10; i++) { t += (120_000 / perMin) * r(); c.see(r() < part ? real() + off : real()); n++; if (Math.abs(c.slot - real()) > 40) wrong++; } }
    assert.ok(wrong / n < most, `${off} slots, ${part} of the answers, ${perMin} a minute: wrong for ${((100 * wrong) / n).toFixed(1)} %`);
  }
});

