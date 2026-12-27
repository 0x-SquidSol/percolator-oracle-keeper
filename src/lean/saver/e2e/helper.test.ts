/** The second process (helper.ts) on the real programs: each of its duties once, that nothing it does is refused, and that it and a saver do not get in each other's way */
import assert from "node:assert/strict";
import { Keypair, type PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { missingPush, type PushFeed } from "../../rewrite/e2e/pushworld.js";
import type { Pool, Seat } from "../../rewrite/e2e/seatworld.js";
import { FOUR, U, core, test } from "../../rewrite/e2e/world.js";
import * as ord from "../../rewrite/vendor/companions/orders.js";
import { deriveTakerRec, parseRiskCfg, parseTakerRec } from "../../rewrite/vendor/companions/risk.js";
import { parseMarketRecord } from "../../rewrite/vendor/companions/launcher.js";
import { Helper } from "../helper.js";
import { Nodes } from "../nodes.js";
import { Outsider } from "../outsider.js";
import { Sim, crankOf, type Habit } from "./sim.js";

const T = { skip: missingPush, timeout: 300_000 };
const help = (s: Sim, habits: Habit[] = [{}], perMin = 60) => s.saver(habits.map((h) => s.node(h)), { perMin, as: Helper });
const ran = (s: Sim, op: string) => s.w.landed.filter((x) => x.ok && x.ops.includes(op)).length, fine = (s: Sim) => { assert.equal(s.w.landed.filter((x) => !x.ok).length, 0, JSON.stringify(s.w.landed.filter((x) => !x.ok)).slice(0, 600)); assert.deepEqual(s.lines.filter((l) => /REFUSED|failed/.test(l)), []); assert.equal(s.w.conserved(), 0n); };
const has = (s: Sim, owner: PublicKey) => s.w.get(getAssociatedTokenAddressSync(s.w.mint, owner, true))?.data.readBigUInt64LE(64) ?? null, M = (s: Sim, p: Pool) => s.w.M(p.l.market), wish = (s: Sim, x: Seat, worst?: bigint) => s.w.must([ord.askClose(x.pool.keys, { seat: x.seat, signer: x.kp.publicKey, qty: ord.ALL, ...(worst ? { worst } : {}) })], [x.kp]);
/** they ask one after the other, at moments that nobody chose: how many slots each waited. Every one of them has to be filled before his wish ends */
const oneByOne = async (s: Sim, l: readonly Seat[]): Promise<number[]> => { const took: number[] = []; for (const x of l) { await s.run(5 + Math.floor(s.dice() * 90)); wish(s, x); took.push(await s.run(152, () => !s.open(x))); assert.ok(!s.open(x), `not filled, after ${took}`); } return took; };
/** two seats of a pool trade back and forth until so many dollars of fees wait */
const earn = (s: Sim, p: Pool, usd: number) => { const a = s.sit(p, 500, true, 9_000); for (let i = 0; M(s, p).rewardAccrued < BigInt(Math.round(usd * 1e6)); i++) { assert.ok(i < 400); const r = s.w.fill(a, i % 2 === 1, 500n * U); assert.ok(r.ok, `${r.code}`); } return a; };

test("HELP_FIRST a new market has its first price seconds after its creator is done, follows its feed, and its price never gets too old", T, async (c) => {
  const s = new Sim(3), { w } = s, f = w.pushFeed("NEW", U); help(s); await s.run(100); const l = w.launchUser(f), t0 = s.t; await s.run(200, () => w.M(l.market).markPrice > 0n); const first = (s.t - t0) / 1_000; assert.ok(first <= 8, `${first} s`); await s.run(60);
  w.post(f, (U * 104n) / 100n); const slots = await s.run(400, () => w.M(l.market).markPrice >= (U * 1_039n) / 1_000n); let old = 0; s.each.push(() => { const m = w.M(l.market); old = Math.max(old, (w.slot - Number(m.lastOracleSlot)) / Number(m.maxStaleness)); }); await s.run(3_000); c.diagnostic(`first price after ${first} s, 4 % within ${slots} slots, at most ${(old * 100).toFixed(0)} % of its life`); assert.ok(old < 0.95); assert.ok(slots < 400); fine(s);
});
// (found by live-test-1225 beside c51: since then the relay asks for the pool in each market that ever had a position, and the helper cranked without it. 984 for ever, and nobody could open there again)
test("HELP_EMPTY nine markets whose last position was closed: their marks follow the feeds and never get too old, and people can open there again; without a helper the outsider says it", T, async (c) => {
  const s = new Sim(13), { w } = s, l: Pool[] = []; s.slotMs = [240, 240]; for (let i = 0; i < 9; i++) { const p = await s.market(`T${i}`, 50_000), a = s.sit(p, 500, true, 9_000), b = s.sit(p, 400, false, 9_000); l.push(p); for (const [x, buys] of [[a, false], [b, true]] as const) { const r = w.fill(x, buys, 10_000n * U, true); assert.ok(r.ok, `${r.code}`); } } assert.ok(l.every((p) => M(s, p).oiLong === 0n && M(s, p).oiShort === 0n));
  const o = new Outsider({ nodes: new Nodes([s.node()], s.clock), pins: s.pins, log: () => undefined }); void o.run(new AbortController().signal); const says: number[] = []; for (const p of l) s.price(p, 1.04); await s.run(300); says.push(o.verdict().code); for (const p of l) s.price(p, 1); await s.run(60); says.push(o.verdict().code); await s.run(4_600); const late = o.verdict(); c.diagnostic(`nobody works: ${says} and ${late.code}, ${late.reasons[0]}`); assert.deepEqual(says, [0, 0]); assert.equal(late.code, 1); assert.match(late.reasons[0], /nobody can open there/);
  const k = help(s); await s.run(100); for (const p of l) s.price(p, 1.04); const n = await s.run(400, () => l.every((p) => M(s, p).markPrice >= (U * 1_039n) / 1_000n)); let old = 0; s.each.push(() => { for (const p of l) { const m = M(s, p); old = Math.max(old, (w.slot - Number(m.lastOracleSlot)) / Number(m.maxStaleness)); } }); await s.run(3_000); c.diagnostic(`4 % within ${n} slots, at most ${(old * 100).toFixed(0)} % of its life, ${JSON.stringify(k.sends)}, fullest ${JSON.stringify(s.fullest())}`); assert.ok(n < 400); assert.ok(old < 0.5); assert.ok(s.fullest().part <= 0.5); assert.equal(o.verdict().code, 0, o.verdict().reasons.join()); for (const p of l) assert.ok(s.open(s.sit(p, 300, true, 9_000))); fine(s);
});
test("HELP_MANY 120 markets that strangers launched, 120 requests a minute: all have prices, and a new one gets its first soon", T, async (c) => {
  const s = new Sim(4), { w } = s, feeds = [1, 2, 3].map((i) => w.pushFeed(`F${i}`, U)), l = Array.from({ length: 120 }, (_, i) => w.launchUser(feeds[i % 3])); help(s, [{}], 120); const n = await s.run(600, () => l.every((x) => w.M(x.market).markPrice > 0n)); assert.ok(n < 600); const young = w.launchUser(feeds[0]), m = await s.run(300, () => w.M(young.market).markPrice > 0n); c.diagnostic(`${n} slots for all, ${m} for a new one, ${s.savers[0].is.asked} requests in ${(n + m) * 0.3} s`); assert.ok(m < 100, `${m}`); fine(s);
});
test("HELP_WISH the owner of a seat asks for a close on the chain: it is filled in time; not at a price that he does not want, and then his wish stands until it ends", T, async (c) => {
  const s = new Sim(5), p = await s.market("T0", 50_000), a = s.sit(p, 1_000, true, 9_000), b = s.sit(p, 1_000, true, 9_000); help(s); await s.run(100); wish(s, a); wish(s, b, 2n * U); const n = await s.run(145, () => !s.open(a)); c.diagnostic(`after ${n} slots`); assert.ok(!s.open(a)); await s.run(20); assert.ok(s.open(b)); assert.equal(s.w.get(b.seat)!.data[6], 1); assert.equal(ran(s, "risk_controller:16"), 1); fine(s);
});
test("HELP_WISHES forty owners ask at once", T, async (c) => { const s = new Sim(6), p = await s.market("T0", 50_000), all = Array.from({ length: 40 }, (_, i) => s.sit(p, 200, i % 2 === 0, 9_000)); help(s, [{}], 120); await s.run(100); for (const x of all) wish(s, x); const n = await s.run(150, () => !all.some((x) => s.open(x))); c.diagnostic(`${all.filter((x) => s.open(x)).length} are open after ${n} slots`); assert.ok(!all.some((x) => s.open(x))); assert.equal(s.w.conserved(), 0n); });
for (const perMin of [60, 120]) test(`HELP_SEATS 400 seats on eight markets, ${perMin} requests a minute: whoever asks for a close gets it before his wish ends`, T, async (c) => {
  const s = new Sim(22); s.slotMs = [240, 240]; const l: Pool[] = []; for (let i = 0; i < 8; i++) l.push(await s.market(`T${i}`, 50_000)); const all = Array.from({ length: 400 }, (_, i) => s.sit(l[i % 8], 60, i % 16 < 8, 9_000)); assert.ok(all.every((x) => s.open(x))); help(s, [{}], perMin); await s.run(400);
  c.diagnostic(`after ${await oneByOne(s, all.filter((_, i) => i % 27 === 0))} slots`); assert.equal(s.w.conserved(), 0n);
});
test("HELP_UNITS a stranger asks with forty seats for a close of one unit each, again and again: whoever wants out gets out all the same", T, async (c) => {
  const s = new Sim(31), { w } = s; s.slotMs = [240, 240]; const p = await s.market("T0", 50_000), his = Array.from({ length: 40 }, (_, i) => s.sit(p, 100, i % 2 === 0, 9_000)), all = Array.from({ length: 10 }, (_, i) => s.sit(p, 100, i % 2 === 0, 9_000)); help(s); await s.run(100); let units = 0;
  s.each.push((slot) => { if (slot % 5) return; for (const x of his) { const d = w.get(x.seat)!.data, own = { seat: x.seat, signer: x.kp.publicKey }; if (d[6] === 0) { if (w.send([ord.askClose(p.keys, { ...own, qty: 1n })], [x.kp]).ok) units++; } else if (slot - Number(d.readBigUInt64LE(128)) > 151) w.send([ord.dropClose(p.keys, own)], [x.kp]); } });
  await s.run(200); c.diagnostic(`after ${await oneByOne(s, all)} slots, beside ${units} wishes for one unit`); assert.ok(units > 100); assert.ok(his.every((x) => s.open(x))); assert.equal(w.conserved(), 0n);
});
test("HELP_IDLE 400 markets that were launched and that nobody trades, 60 requests a minute: closes are filled, a new market has its price soon, and no mark gets too old", T, async (c) => {
  const s = new Sim(33), { w } = s; s.slotMs = [240, 240]; const p = await s.market("T0", 50_000), all = Array.from({ length: 10 }, (_, i) => s.sit(p, 300, i % 2 === 0, 9_000)), feeds = [1, 2, 3].map((i) => w.pushFeed(`F${i}`, U)), l = Array.from({ length: 400 }, (_, i) => w.launchUser(feeds[i % 3])); help(s);
  let px = 1; s.each.push((slot) => { if (slot % 60) return; px *= slot % 120 ? 1.004 : 1 / 1.004; for (const f of feeds) w.post(f, BigInt(Math.round(px * 1e6))); }); const n = await s.run(2_500, () => l.every((x) => w.M(x.market).markPrice > 0n)); assert.ok(n < 2_500); const took = await oneByOne(s, all), young = w.launchUser(feeds[0]), first = await s.run(300, () => w.M(young.market).markPrice > 0n); assert.ok(first < 300);
  await s.run(1_500); const old = Math.max(...l.map((x) => { const m = w.M(x.market); return (w.slot - Number(m.lastOracleSlot)) / Number(m.maxStaleness); })); c.diagnostic(`all have a price after ${n} slots; closes after ${took}; a new market after ${first}; the oldest mark has ${(old * 100).toFixed(0)} % of its life`); assert.ok(old < 0.5); assert.equal(w.conserved(), 0n);
});
test("HELP_PAY fees go to those they belong to once a dollar waits; a creator gets a token account from us only for five", T, async (c) => {
  const s = new Sim(7), p = await s.market("T0", 50_000), { w } = s, creator = p.l.creator.publicKey; earn(s, p, 1.5); help(s); await s.run(300); assert.equal(ran(s, "launcher:2"), 0); earn(s, p, 5.5); const all = M(s, p).rewardAccrued; await s.run(300, () => M(s, p).rewardAccrued === 0n); assert.equal(M(s, p).rewardAccrued, 0n); assert.ok(has(s, creator)! > all / 3n); assert.equal(has(s, creator)! + has(s, w.owner.publicKey)!, all);
  earn(s, p, 1.2); await s.run(300, () => M(s, p).rewardAccrued === 0n); assert.equal(M(s, p).rewardAccrued, 0n, "he has an account now"); c.diagnostic(`${ran(s, "launcher:2")} payouts`); fine(s);
});
test("HELP_FOUR the next Launcher: a config that gives a part of the fees to the pool", T, async (c) => {
  const s = new Sim(8, FOUR), { w } = s, p = await s.market("T0", 50_000); assert.equal(parseMarketRecord(w.get(p.l.record)!.data).liquidityBps, 4_800n); earn(s, p, 5.5); const all = M(s, p).rewardAccrued, had = w.P(p.lp).capital; help(s); await s.run(300, () => M(s, p).rewardAccrued === 0n); assert.equal(M(s, p).rewardAccrued, 0n); const got = w.P(p.lp).capital - had; c.diagnostic(`${got} of ${all} to the pool`); assert.ok(got * 10_000n >= all * 4_800n); fine(s);
});
test("HELP_DUTIES the controller sees that the buffer grew; a record that says more than its seat has is cut", T, async (c) => {
  const s = new Sim(8), p = await s.market("T0", 50_000), { w } = s, him = s.sit(p, 500, true, 9_000); s.sit(p, 500, true, 9_000); help(s); await s.run(300); const n = ran(s, "risk_controller:2"); w.buffer(p.l.market, 700n * U); await s.run(300); c.diagnostic(`${n} cranks before, ${ran(s, "risk_controller:2")} after`); assert.equal(ran(s, "risk_controller:2"), n + 1); assert.equal(parseRiskCfg(w.get(p.cfg)!.data).bufferSeen, M(s, p).buffer);
  const at = deriveTakerRec(w.ids.risk_controller, p.cfg, him.pfl)[0], mag = () => parseTakerRec(w.get(at)!.data).mag, rec = w.get(at)!, data = Buffer.from(rec.data); assert.ok(mag() > 0n); assert.ok(w.fill(him, false, 500n * U, true).ok); w.set(at, data, rec.owner, rec.lamports); w.set(him.pfl, Buffer.alloc(0), Keypair.generate().publicKey, 0); await s.run(300, () => mag() === 0n); assert.equal(mag(), 0n); assert.equal(ran(s, "risk_controller:6"), 1); assert.equal(w.landed.filter((x) => !x.ok).length, 0);
});
test("HELP_GAIN somebody's gain waits for the losses of others: these are booked", T, async (c) => {
  const s = new Sim(9), p = await s.market("T0", 50_000), { w } = s, win = s.sit(p, 2_000, true, 9_000), lose = Array.from({ length: 5 }, () => s.sit(p, 700, false, 40_000)); help(s); s.saver([s.node()]); s.price(p, 1.2); await s.run(500, () => M(s, p).markPrice >= (U * 119n) / 100n); await s.run(150);
  const r = w.send([ord.fresh(p.keys, win.pfl)]); assert.ok(r.ok, `${r.code}`); const l = w.P(win).legs[0]; c.diagnostic(`${s.lines.filter((x) => /SENT refresh/.test(x)).length} refreshes; his gain in the market: ${l.posPnl}`); assert.ok(w.P(win).capital + w.P(win).totalLockedMm > 2_100n * U, `${w.P(win).capital + w.P(win).totalLockedMm}`); void lose; fine(s);
});
test("HELP_END a market that winds down: places are cleared, it is resolved, gains and fees are paid", T, async (c) => {
  const s = new Sim(10), p = await s.market("T0", 50_000), { w } = s, all = Array.from({ length: 6 }, (_, i) => s.sit(p, 500, i % 2 === 0, 9_000)), had = all.map((x) => s.money(x)); const k = s.saver([s.node()]); s.price(p, 1.1); await s.run(300, () => M(s, p).markPrice >= (U * 109n) / 100n); s.kill(k); (p.l.feed as PushFeed).live = false;
  for (let i = 0; i < 100 && M(s, p).statusName === "Active"; i++) { w.pass(60_000); w.send([core.startWindDown(w.ids.percolator, { market: p.l.market })]); } assert.equal(M(s, p).statusName, "WindDown"); help(s); await s.run(900, () => M(s, p).statusName === "Resolved" && [...all, p.lp].every((x) => !w.P(x).legs.length)); assert.equal(M(s, p).statusName, "Resolved");
  assert.equal([...all, p.lp].filter((x) => w.P(x).legs.length).length, 0); c.diagnostic(all.map((x, i) => (Number(w.P(x).capital) / 1e6 - had[i]).toFixed(2)).join(" ")); assert.ok(Number(w.P(all[0]).capital) / 1e6 > had[0] + 30); fine(s);
});
test("HELP_CLEAR a side whose contracts were all wiped out: nobody can open there until its units are gone", T, async (c) => {
  const s = new Sim(11), p = await s.market("T0", 50_000), { w } = s; s.sit(p, 2_000, true, 2_400); s.saver([s.node()]); help(s); (p.l.feed as PushFeed).live = false; for (let i = 0; i < 40 && !ran(s, "percolator:12") && !ran(s, "risk_controller:22"); i++) { s.price(p, 0.5); w.send([crankOf(w, p.l)]); await s.run(20); }
  await s.run(200); const m = M(s, p); c.diagnostic(`contracts ${m.oiLong}/${m.oiShort}, units ${m.rawBasisLong}/${m.rawBasisShort}, ${ran(s, "percolator:13")} op 13`); assert.ok(!((m.oiLong === 0n && m.rawBasisLong > 0n) || (m.oiShort === 0n && m.rawBasisShort > 0n))); assert.ok(w.fill(w.sit(p, 500n * U), true, 100n * U).ok || m.markPrice !== p.l.feed.price); assert.equal(w.conserved(), 0n);
});
test("HELP_BAD nodes that refuse, hang and leave things out: it does its work, only later", T, async (c) => {
  const s = new Sim(12), p = await s.market("T0", 50_000), { w } = s, l = w.launchUser(w.pushFeed("T1", U)); earn(s, p, 6); help(s, [{ hangs: 0.3, nulls: 0.2 }, { perSec: 2 }]); const n = await s.run(1_500, () => M(s, p).rewardAccrued === 0n && w.M(l.market).markPrice > 0n); c.diagnostic(`${n} slots`); assert.equal(M(s, p).rewardAccrued, 0n); assert.ok(w.M(l.market).markPrice > 0n); assert.equal(s.w.conserved(), 0n);
});
