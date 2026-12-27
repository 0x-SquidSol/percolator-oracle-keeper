import test from "node:test";
import assert from "node:assert/strict";
import { SystemProgram, Transaction } from "@solana/web3.js";
import { bench, chainOf, payer } from "./fixtures/fixture.js";
import { Batcher, MISS_SLOTS, type Item } from "./batch.js";
import { TX_MAX } from "./core.js";

/** a node that refuses every transaction with one of the lamport amounts in `bad` */
const stand = (o: { bad?: Set<number>; blind?: boolean; down?: () => boolean; says?: string; live?: boolean } = {}) => {
  const b = bench(), sent: number[][] = [], sims: number[][] = [], amounts = (t: Transaction) => t.instructions.filter((i) => i.programId.equals(SystemProgram.programId)).map((i) => Number(i.data.readBigUInt64LE(4)));
  const judge = (a: number[]) => { const at = a.findIndex((x) => o.bad?.has(x)); return at < 0 ? null : o.blind ? new Error("custom program error: 0x65") : new Error(`Transaction simulation failed: Error processing Instruction ${at + 1}: custom program error: 0x65`); };
  const chain = chainOf({
    sendRawTransaction: (raw: Buffer) => { if (o.down?.()) throw new Error(o.says ?? "fetch failed"); const t = Transaction.from(raw); assert.ok(raw.length <= TX_MAX); const e = judge(amounts(t)); if (e) throw e; sent.push(amounts(t)); return "sig"; },
    simulateTransaction: (v: any) => { const a = v.message.compiledInstructions.slice(1).map((i: any) => Number(Buffer.from(i.data).readBigUInt64LE(4))); sims.push(a); const at = a.findIndex((x: number) => o.bad?.has(x)); return { context: { slot: 1_000 }, value: { err: at < 0 ? null : { InstructionError: [at + 1, { Custom: 101 }] }, logs: [] } }; },
  }, b.now), batch = new Batcher({ chain, payer: payer.publicKey, live: o.live ?? true, now: b.now, log: b.log, name: "T", max: 12 });
  const item = (n: number, x: Partial<Item> = {}): Item => ({ key: `k${n}`, group: "g", text: `t${n}`, ixs: [SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: payer.publicKey, lamports: n })], ...x }); return { b, sent, sims, batch, item, chain };
};

test("twelve items share one transaction; other groups never do; a transaction is never too long", async () => {
  const { sent, batch, item } = stand(); await batch.send(Array.from({ length: 20 }, (_, i) => item(i + 1, { group: i < 15 ? "a" : "b" })), 1_000); assert.equal(sent.length, 3); assert.deepEqual(sent.map((x) => x.length).sort((a, b) => a - b), [3, 5, 12]);
});
test("one bad item costs one request: it leaves, the others go at once, and it waits longer after every failure", async () => {
  const { b, sent, batch, item, sims } = stand({ bad: new Set([3]) }), all = () => [1, 2, 3, 4, 5].map((n) => item(n)).filter((i) => batch.ready(i.key, 1_000)); await batch.send(all(), 1_000); assert.deepEqual(sent, [[1, 2, 4, 5]]); for (const n of [1, 2, 4, 5]) batch.landed(`k${n}`);
  const waits: number[] = []; let t = b.ms; for (let i = 0; i < 9; i++) { while (!batch.ready("k3", 1_000)) b.ms += 1_000; waits.push((b.ms - t) / 1_000); t = b.ms; await batch.send([item(3), item(6)], 1_000); batch.landed("k6"); assert.deepEqual(sent.at(-1), [6], "the good one goes without it"); } assert.deepEqual(waits, [5, 10, 20, 40, 80, 160, 320, 600, 600]); assert.equal(sims.length, 9, "after its first failure it is only asked about, which costs no fee"); assert.equal(batch.failing()[0].key, "k3");
});
test("a market with positions waits 15 s at most", async () => { const { b, batch, item } = stand({ bad: new Set([3]) }); for (let i = 0; i < 6; i++) { await batch.send([item(3, { maxPauseMs: 15_000 })], 1_000); b.ms += 15_000; assert.equal(batch.ready("k3", 1_000), true); } });
test("a refusal that names nobody: everybody goes alone, nobody is punished", async () => { const { sent, batch, item } = stand({ bad: new Set([3]), blind: true }); await batch.send([1, 2, 3].map((n) => item(n)), 1_000); assert.deepEqual(sent, []); await batch.send([1, 2, 3].map((n) => item(n)), 1_000); assert.deepEqual(sent.map((x) => x[0]).sort(), [1, 2]); });
test("an outage is nobody's fault: nothing is backed off, and `must` goes once more without preflight", async () => { let down = true, n = 0; const { sent, batch, item } = stand({ down: () => { n++; return down && n < 3; } }); await batch.send([item(1), item(2)], 1_000); assert.equal(sent.length, 0); assert.equal(batch.ready("k1", 1_000), true); await batch.send([item(1), item(2, { must: true })], 1_000); assert.equal(sent.length, 1, "the second try of a `must`"); down = false; });
test("sent and no effect: not sent again while it may land; after two misses alone and simulated first", async () => {
  const { b, sent, batch, item, sims } = stand(); await batch.send([item(1), item(2)], 1_000); assert.equal(batch.ready("k1", 1_000 + MISS_SLOTS - 1), false); assert.equal(batch.ready("k1", 1_000 + MISS_SLOTS), true); batch.landed("k2"); await batch.send([item(1), item(2)], 1_025); assert.equal(sent.length, 2); batch.ready("k1", 1_050); b.ms += 5_000; assert.equal(batch.ready("k1", 1_050), true); await batch.send([item(1), item(2)], 1_050); assert.equal(sims.length, 1); assert.equal(sent.length, 4); batch.landed("k1"); assert.equal(batch.failing().length, 0);
});
test("dry: simulated, said, never sent", async () => { const { b, sent, batch, item } = stand({ live: false }); await batch.send([item(1)], 1_000); assert.equal(sent.length, 0); assert.match(b.lines.join(), /DRY would T t1/); });
test("a node that is asked too often is not asked once more in the same moment, also for a `must`: the next round does it", async () => { let n = 0; const { batch, item } = stand({ says: "429 Too Many Requests", down: () => { n++; return true; } }); await batch.send([item(1, { must: true })], 1_000); assert.equal(n, 1); assert.equal(batch.ready("k1", 1_000), true); });
test("while an item is on its way to the node nobody else may send it: a new price and the round come at the same moment", async () => {
  const { sent, batch, item } = stand(), first = batch.send([item(1)], 1_000); assert.equal(batch.ready("k1", 1_000), false); assert.equal(batch.ready("k2", 1_000), true); await first; assert.equal(sent.length, 1); assert.equal(batch.ready("k1", 1_000 + MISS_SLOTS), true);
  const bad = stand({ down: () => true }), second = bad.batch.send([bad.item(1)], 1_000); assert.equal(bad.batch.ready("k1", 1_000), false); await second; assert.equal(bad.batch.ready("k1", 1_000), true, "an outage does not keep it");
});
test("urgent ones that were sent without effect travel in halves: 12, 6, 3, one by one; those that never missed stay together", async () => {
  const { sent, batch, item } = stand(), all = (from: number, n: number) => Array.from({ length: n }, (_, i) => item(from + i, { rush: 10, packs: true })), sizes: number[][] = []; let slot = 1_000;
  for (let i = 0; i < 5; i++) { const n = sent.length, l = all(1, 12); assert.ok(l.every((x) => batch.ready(x.key, slot))); await batch.send(l, slot); sizes.push(sent.slice(n).map((x) => x.length)); slot += 10; }
  assert.deepEqual(sizes, [[12], [6, 6], [3, 3, 3, 3], Array(12).fill(1), Array(12).fill(1)]);
  for (const x of all(1, 12)) batch.ready(x.key, slot); const n = sent.length; await batch.send([...all(1, 2), ...all(20, 12)], slot); assert.deepEqual(sent.slice(n).map((x) => x.length).sort((a, b) => a - b), [1, 1, 12]);
});
