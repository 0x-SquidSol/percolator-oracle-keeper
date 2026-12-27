/** The fees of launched markets reach those they belong to, with nobody asking, and never at the cost of anything urgent. On the real programs. */
import assert from "node:assert/strict";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PushWorld, missingPush, type PushFeed } from "./pushworld.js";
import { U, test, type Launched, type Trader } from "./world.js";

const skip = missingPush, PAID = "launcher:2", env = { LEAN_USER_SHARE: "90" };
const ata = (w: PushWorld, owner: PublicKey) => getAssociatedTokenAddressSync(w.mint, owner, true), has = (w: PushWorld, owner: PublicKey): bigint | null => w.get(ata(w, owner))?.data.readBigUInt64LE(64) ?? null;
const paid = (w: PushWorld) => w.landed.filter((x) => x.ok && x.ops.includes(PAID)), refused = (w: PushWorld) => w.landed.filter((x) => !x.ok).length, waits = (w: PushWorld, l: Launched) => w.M(l.market).rewardAccrued;
/** a token account as `spl-token` makes it; state 2 = frozen */
const tokens = (w: PushWorld, at: PublicKey, owner: PublicKey, state = 1) => { const b = Buffer.alloc(165); w.mint.toBuffer().copy(b, 0); owner.toBuffer().copy(b, 32); b[108] = state; w.set(at, b, TOKEN_PROGRAM_ID); };
const posts = (w: PushWorld, ms: number) => { for (let at = 20_000; at < ms; at += 20_000) w.later.push({ ms: w.ms + at, f: () => { for (const f of w.feeds) if (f.live) w.post(f, f.price); } }); };
async function stage() { const w = new PushWorld({}, true), f = w.pushFeed("TOK", U), k = w.keeper({ env }), l = w.launchUser(f); await w.run(k, 30_000, () => w.M(l.market).markPrice > 0n); w.pooled(l); posts(w, 2_000_000); return { w, f, k, l, a: w.trader(20_000n * U), b: w.trader(20_000n * U) }; }
/** the two trade back and forth until so many dollars of fees wait */
const earn = (w: PushWorld, l: Launched, a: Trader, b: Trader, usd: number) => { const want = waits(w, l) + BigInt(Math.round(usd * 1e6)); for (let i = 0; waits(w, l) < want; i++) { assert.ok(i < 300); w.trade(l.market, i % 2 ? b : a, i % 2 ? a : b, 200n * U); } };
const open = (w: PushWorld, t: Trader) => w.P(t).legs.some((x) => x.rawBasis > 0n);

test("PAY the fees of a launched market are paid within a minute and then every five: the three parts add up to all of it, and missing token accounts are made", { skip }, async (c) => {
  const { w, k, l, a, b } = await stage(), protocol = w.owner.publicKey, creator = l.creator.publicKey; earn(w, l, a, b, 8); const all = waits(w, l); assert.equal(has(w, creator), null);
  await w.run(k, 60_000, () => paid(w).length > 0); await w.run(k, 2_000); assert.equal(waits(w, l), 0n); assert.equal(has(w, protocol)! + has(w, creator)!, all, "nobody holds a share of the buffer: its part goes to the protocol"); assert.ok(has(w, creator)! > all / 2n, "the creator has the most"); assert.equal(w.conserved(), 0n);
  earn(w, l, a, b, 3); const t0 = w.ms, more = waits(w, l), sum = all + more; await w.run(k, 200_000); assert.equal(waits(w, l), more, "not before its time"); await w.run(k, 200_000, () => waits(w, l) === 0n); assert.ok(w.ms - t0 <= 320_000, `${w.ms - t0}`); await w.run(k, 2_000); assert.equal(has(w, protocol)! + has(w, creator)!, sum); assert.equal(paid(w).length, 2); assert.equal(k.payouts.stats.paid, 2);
  c.diagnostic(`creator ${has(w, creator)}, protocol ${has(w, protocol)}`); assert.equal(refused(w), 0);
});
test("PAY_SMALL less than a dollar waits; a creator without a token account gets one only when five dollars wait, one who has it is paid from one", { skip }, async () => {
  const { w, k, l, a, b } = await stage(); earn(w, l, a, b, 0.5); if (waits(w, l) < U) { await w.run(k, 320_000); assert.equal(paid(w).length, 0); } earn(w, l, a, b, 1); await w.run(k, 320_000); assert.ok(waits(w, l) >= U && waits(w, l) < 5n * U); assert.equal(paid(w).length, 0, "so little does not buy him an account"); assert.equal(has(w, l.creator.publicKey), null);
  tokens(w, ata(w, l.creator.publicKey), l.creator.publicKey); await w.run(k, 320_000, () => waits(w, l) === 0n); assert.equal(waits(w, l), 0n); assert.ok(has(w, l.creator.publicKey)! > 0n);
});
test("PAY_CLOSED a creator who closes his token account after each payout and keeps the rent: we lose less than the protocol earns", { skip }, async () => {
  const { w, k, l, a, b } = await stage(), protocol = w.owner.publicKey; for (let i = 0; i < 4; i++) { earn(w, l, a, b, 5.2); await w.run(k, 330_000, () => waits(w, l) === 0n); assert.equal(waits(w, l), 0n, `round ${i}`); w.set(ata(w, l.creator.publicKey), Buffer.alloc(0), SystemProgram.programId, 0); }
  assert.equal(has(w, l.creator.publicKey), null); assert.ok(Number(has(w, protocol)!) / 4e6 >= 1, `$${Number(has(w, protocol)!) / 4e6} for the protocol each time`);
});
const spoils: [string, (w: PushWorld, l: Launched) => void][] = [["frozen", (w, l) => tokens(w, ata(w, l.creator.publicKey), l.creator.publicKey, 2)], ["of somebody else", (w, l) => tokens(w, ata(w, l.creator.publicKey), w.admin.publicKey)]];
for (const [name, spoil] of spoils) test(`PAY_STUCK a creator's token account that is ${name} holds up his market only: nothing is sent and refused, the other market is paid, a trader in trouble is served`, { skip }, async () => {
  const { w, k, l, a, b } = await stage(), g = w.pushFeed("TWO", U), l2 = w.launchUser(g); spoil(w, l); await w.run(k, 30_000, () => w.M(l2.market).markPrice > 0n); w.pooled(l2); w.buffer(l.market, 1_000n * U); earn(w, l, a, b, 20); earn(w, l2, a, b, 6); const weak = w.trader(60n * U), short = w.trader(2_000n * U); w.trade(l.market, weak, short, 280n * U);
  await w.run(k, 60_000); assert.equal(waits(w, l2), 0n, "the other one"); assert.ok(waits(w, l) > 0n); assert.equal(k.payouts.stats.stuck, 1); w.post(l.feed as PushFeed, (U * 7n) / 10n); await w.run(k, 300_000, () => !open(w, weak)); assert.ok(!open(w, weak)); assert.deepEqual(w.landed.filter((x) => !x.ok && !(x.err === "1:107" && x.ops.includes("percolator:10"))), [], "(but for a refresh in the slot in which he went broke: he is closed instead)"); assert.ok(w.lines.filter((x) => x.includes("can not take them")).length <= 1); assert.equal(w.conserved(), 0n);
});
test("PAY_ENDED a market that has ended is paid out before it is dropped", { skip, timeout: 300_000 }, async () => {
  const { w, k, l, f, a, b } = await stage(); earn(w, l, a, b, 6); await w.run(k, 60_000, () => waits(w, l) === 0n); earn(w, l, a, b, 1.5); assert.ok(waits(w, l) >= U); f.live = false;
  await w.run(k, 5_000_000, () => !w.get(l.market) || waits(w, l) === 0n && w.M(l.market).status === 2); assert.ok(!w.get(l.market) || waits(w, l) === 0n, `state ${w.get(l.market) && w.M(l.market).status}`); assert.equal(w.conserved(), 0n);
});
