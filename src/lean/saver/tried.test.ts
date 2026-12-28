/** For how long has the mark of a market been tried in vain? The saver counts it for each market, and work.ts goes another way from 40 slots on. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, TransactionInstruction } from "@solana/web3.js";
import { Nodes } from "./nodes.js";
import { Saver } from "./saver.js";

const program = Keypair.generate().publicKey, name = (i: number) => `T${i}`, mark = (market: string) => ({ id: `mark:${market}`, kind: "mark", market, who: [], worth: 1n, stake: 0n, sure: true, text: market, ixs: () => [new TransactionInstruction({ programId: program, keys: [], data: Buffer.alloc(10) })] });
/** a saver with this many markets whose mark is always due. `answer`: what comes of each transaction. The marks stand where `at` says */
function world(markets: number, dice: () => number, answer: object, at = () => 1n) {
  const clock = { now: () => slot * 240, sleep: async () => undefined }, told: number[] = []; let slot = 0;
  const s = new Saver({ nodes: new Nodes([{} as any], clock), pins: {} as any, payer: Keypair.generate(), live: true, perMin: 240, dice, log: () => undefined }), x = s as any; x.hand = async () => answer;
  x.wants = (late: (id: string) => number) => { told.push(late("mark:T0")); return Array.from({ length: markets }, (_, i) => mark(name(i))); };
  return { told, look: async (n: number) => { slot = s.slot = n; for (let i = 0; i < markets; i++) s.pools.set(name(i), { slot, pool: { m: { key: name(i), lastOracleSlot: at(), markPrice: at() }, keys: {} } as any }); s.send(s.plan(), 100); await new Promise((r) => setImmediate(r)); } };
}

test("the count begins with the first transaction that has the mark in it, however many others are in there", async () => {
  let x = 5; const dice = () => (x = (x * 48_271) % 2_147_483_647) / 2_147_483_647;
  const most: number[] = []; for (const n of [1, 2, 8]) { const wait: number[] = []; for (let k = 0; k < 200; k++) { const w = world(n, dice, { ok: false, refused: true, index: -1, code: 1, why: "no", logs: [] }); let slot = 100; for (; slot < 1_500 && !w.told.at(-1); slot += 5) await w.look(slot); wait.push(slot - 5 - 5 - 100); } wait.sort((a, b) => a - b); console.log(`${n} market(s): the count of T0 begins after ${wait[100]} slots in the middle, ${wait[190]} in 5 of 100, ${wait.at(-1)} at most`); most.push(wait.at(-1)!); }
  assert.deepEqual(most, [0, 0, 0]);
});
test("a mark that stands is tried for longer and longer; one that moves is not", async () => {
  const count = async (moves: boolean) => { let price = 1_000n; const w = world(1, () => 0.5, { ok: true, sig: "s" }, () => price); for (let slot = 100; slot <= 200; slot += 20) { await w.look(slot); if (moves) price++; } console.log(`${moves ? "it moves after each look" : "it stands"}: tried for ${w.told.join(", ")} slots`); return w.told; };
  assert.deepEqual(await count(false), [0, 20, 40, 60, 80, 100]); assert.ok(Math.max(...await count(true)) <= 20);
});
