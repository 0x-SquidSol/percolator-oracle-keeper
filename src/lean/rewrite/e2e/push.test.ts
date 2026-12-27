/** Markets of tokens without a Pyth feed (FeedRelay source type 4) with the real programs: found, priced, traded, pumped, rugged, silent, and what our takeover money does there. */
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import * as PF from "../vendor/companions/pushfeed.js";
import { PushWorld, missingPush, type PushFeed } from "./pushworld.js";
import { FR, OLD, U, core, mkt, test, type Launched, type Trader } from "./world.js";

const skip = missingPush, ops = (w: PushWorld, op: string) => w.landed.filter((x) => x.ok && x.ops.includes(op)), said = (w: PushWorld, re: RegExp) => w.lines.filter((l) => re.test(l));
const held = (w: PushWorld, l: Launched, t: Trader[]) => t.reduce((s, x) => s + w.P(x).legs.filter((g) => mkt(g) === l.market.toBase58()).reduce((a, g) => a + (g.rawBasis * w.M(l.market).markPrice) / U, 0n), 0n);
async function stage(o: { takers?: number; money?: bigint } = {}) {
  const w = new PushWorld(OLD), f = w.pushFeed("NOPYTH", U), takers = Array.from({ length: o.takers ?? 0 }, () => w.taker(100_000n * U)), k = w.keeper({ userTakers: takers.map((t) => t.pfl), env: { LEAN_USER_SHARE: "90" } }); // (as where launched markets are all there is)
  await w.run(k, 5_000); const l = w.launchUser(f); await w.run(k, 30_000, () => w.M(l.market).markPrice > 0n); const rc = w.controller(l, o.money ?? 50_000n * U, { lLaunch: 200n, lev: [300n, 400n, 500n] }); await w.run(k, 5_000); return { w, f, l, k, rc, takers };
}
const mark = (w: PushWorld, l: Launched) => w.M(l.market).markPrice;

test("a launch on a PushFeed is found, gets its first price and opens for orders, with nobody touching a list", { skip }, async () => {
  const { w, l, k, rc } = await stage(); assert.equal(mark(w, l), U); assert.equal(said(w, /SERVING/).length, 1); assert.ok(k.served.get(l.market.toBase58())!.push);
  const a = w.trader(2_000n * U); assert.ok(w.order(l, rc, a, true, 500n * U).ok); assert.equal(w.order(l, rc, a, true, 100n * U, false, false).code, 1034, "an order without the check");
  await w.run(k, 60_000); assert.equal(k.stats.failed, 0); assert.equal(w.order(l, rc, a, false, (1n << 64n) - 1n, false).ok, true, "closing needs no check"); assert.equal(w.M(l.market).oiLong, 0n); assert.equal(w.conserved(), 0n);
});
test("a feed of a set that is not ours, and a stack without PushFeed: not served", { skip }, async () => {
  const { w, l } = await stage(); const m = w.manifest(), run = async (edit: (x: any) => void) => { const x = structuredClone(m); edit(x); const was = w.manifest.bind(w); (w as any).manifest = () => x; const k = w.keeper(); (w as any).manifest = was; await w.run(k, 10_000); return k; };
  const other = await run((x) => { x.singletons.pushSet = Keypair.generate().publicKey.toBase58(); }); assert.equal(other.served.size, 0); assert.match([...other.registry.launches.values()][0].why, /not one of our pusher sets/);
  const none = await run((x) => { delete x.singletons.pushSet; delete x.programs.push_feed; }); assert.equal(none.served.size, 0); assert.match([...none.registry.launches.values()][0].why, /source type 4/);
  const guard = await run((x) => { x.singletons.relayRegistrar = Keypair.generate().publicKey.toBase58(); }); assert.equal(guard.served.size, 0); assert.match([...guard.registry.launches.values()][0].why, /relay registrar/);
  await assert.rejects(run((x) => { delete x.singletons.pushSet; }), /belong together/); void l;
});
test("a pump of 3x: the mark follows at 10 % a minute, and nobody opens until it is there", { skip }, async (c) => {
  const { w, l, f, k, rc } = await stage(), a = w.trader(2_000n * U); await w.run(k, 60_000); w.post(f, 3n * U); const marks: bigint[] = [mark(w, l)];
  for (let i = 0; i < 5; i++) { await w.run(k, 60_000); marks.push(mark(w, l)); assert.ok(!w.order(l, rc, a, true, 100n * U).ok, "opened behind the feed"); }
  for (let i = 1; i < marks.length; i++) assert.ok(marks[i] * 1000n <= marks[i - 1] * 1115n, `${marks}`); c.diagnostic(`marks by the minute: ${marks}`); assert.ok(marks[5] > (marks[0] * 14n) / 10n, "the keeper follows");
  await w.run(k, 900_000, () => mark(w, l) * 1000n > 2_990_000n * 1000n); assert.ok(w.order(l, rc, a, true, 100n * U).ok, "open again once the mark is there");
});
for (const buffer of [0n, 5_000n]) test(`a rug of 95 %, buffer $${buffer}: our takeover money buys nothing on the way down, and the books balance`, { skip }, async (c) => {
  const { w, l, f, k, rc, takers } = await stage({ takers: 2, money: 250_000n * U }), longs = [0, 1, 2].map(() => w.trader(500n * U)); if (buffer) w.buffer(l.market, buffer * U);
  for (const t of longs) { const r = w.order(l, rc, t, true, 900n * U); assert.ok(r.ok, `${r.code} ${r.logs.slice(-3).join(" | ")}`); } await w.run(k, 30_000);
  w.post(f, U / 20n); let most = 0n; await w.run(k, 2_400_000, () => { const h = held(w, l, takers); if (h > most) most = h; return false; });
  if (process.env.LINES) console.log(w.lines.slice(-25).join("\n"), JSON.stringify(w.landed.filter((x) => x.ok).flatMap((x) => x.ops).reduce((o: any, x) => ({ ...o, [x]: (o[x] ?? 0) + 1 }), {})));
  c.diagnostic(`${w.M(l.market).statusName}, mark ${mark(w, l)}, held at most $${Number(most) / 1e6}`); assert.equal(most, 0n); assert.equal(w.conserved(), 0n);
  // the first long that cannot pay ends a market without a buffer, at the mark of that moment; with one the mark goes all the way
  if (buffer) { assert.equal(w.M(l.market).statusName, "Active"); assert.ok(mark(w, l) >= U / 20n && mark(w, l) * 400n <= (U / 20n) * 401n, `${mark(w, l)}: closer than a quarter percent nobody sends for`); } else assert.notEqual(w.M(l.market).statusName, "Active");
});
for (const pooled of [false, true]) test(`a rug of 95 %, one person on both sides: he trades with himself at the old mark, past the price check${pooled ? ", while the pool has a position of its own" : ""}`, { skip }, async (c) => {
  const { w, l, f, k, rc } = await stage(), money = (t: Trader) => { const p = w.P(t); return p.capital + p.totalLockedMm; }; w.buffer(l.market, 5_000n * U);
  if (pooled) { const o = w.trader(5_000n * U); assert.ok(w.order(l, rc, o, false, 3_000n * U).ok); } await w.run(k, 30_000);
  // the pushers have posted the fall, the mark is still at $1: six pairs of accounts, as large as their margin allows
  const pairs = Array.from({ length: 6 }, () => [w.trader(210n * U), w.trader(3_000n * U)] as const), put = 6n * 3_210n * U, lp0 = w.P(rc.lp).capital, buf0 = w.M(l.market).buffer; w.post(f, U / 20n);
  for (const [a, b] of pairs) w.trade(l.market, a, b, 900n * U);
  await w.run(k, 2_700_000); for (const [a, b] of pairs) for (const t of [b, a]) { const g = w.P(t).legs.find((x) => x.market.equals(l.market)); if (g) w.order(l, rc, t, g.sideName === "short", (1n << 64n) - 1n, false); } await w.run(k, 60_000);
  const got = pairs.reduce((x, [a, b]) => x + money(a) + money(b), 0n) - put, m = w.M(l.market); c.diagnostic(`${m.statusName}, mark ${m.markPrice}; he made $${Number(got) / 1e6} on 6 x $900; buffer ${Number(buf0) / 1e6} to ${Number(m.buffer) / 1e6}; pool ${Number(lp0) / 1e6} to ${Number(w.P(rc.lp).capital) / 1e6}`);
  assert.equal(w.conserved(), 0n);
  // his losing side is closed a few seconds of the fall after it is broke, and the market's buffer pays that part to his winning side: measured 1.8 % of the size. Nobody else pays
  assert.ok(got <= (6n * 900n * U) / 50n, `made ${got}`); assert.ok(got <= buf0 - m.buffer, `made ${got}, more than the buffer paid`); if (!pooled) assert.equal(w.P(rc.lp).capital, lp0);
});
test("a pusher that lies is outvoted; two silent ones stop the price, the keeper says so, and closing still works", { skip }, async () => {
  const { w, l, f, k, rc } = await stage(), a = w.trader(2_000n * U), b = w.trader(2_000n * U); f.each = [U * 5n, U, U]; await w.run(k, 60_000); assert.equal(mark(w, l), U); assert.ok(w.order(l, rc, a, true, 500n * U).ok);
  f.each = [U, null, null]; await w.run(k, 90_000); assert.ok(!w.order(l, rc, b, true, 100n * U).ok, "opened on an old price"); assert.match([...k.prices.alarms.values()].join(), /feed price is \d+ slots old/); assert.ok(w.order(l, rc, a, false, (1n << 64n) - 1n, false).ok, "closing");
  f.each = undefined; await w.run(k, 30_000); assert.ok(w.order(l, rc, b, true, 100n * U).ok, "back"); assert.equal(w.conserved(), 0n);
});
test("with positions open, every price names the pool: its controller's config and its portfolio (the next FeedRelay asks for both)", { skip }, async () => {
  const { w, l, f, k, rc } = await stage(), a = w.trader(2_000n * U); assert.ok(w.order(l, rc, a, true, 500n * U).ok); const from = w.landed.length; w.post(f, (U * 102n) / 100n); await w.run(k, 60_000);
  const marks = w.landed.slice(from).filter((x) => x.ok && x.keys.includes(l.relay.toBase58()) && x.keys.includes(f.key.toBase58())); assert.ok(marks.length > 0); assert.ok(mark(w, l) > U); for (const x of marks) assert.deepEqual([rc.cfg, rc.lp.pfl].map((y) => x.keys.includes(y.toBase58())), [true, true]);
});
test("a halt by the registrar shows within seconds and ends", { skip }, async () => {
  const { w, l, k } = await stage(), halt = (on: boolean) => w.must([FR.setHalt(w.ids.feed_relay, { cfg: l.relay, guardian: w.admin.publicKey, halt: on })]); halt(true); await w.run(k, 65_000); assert.ok(k.served.get(l.market.toBase58())!.halted);
  halt(false); await w.run(k, 20_000); assert.ok(!k.served.get(l.market.toBase58())!.halted); void core; void PF;
});

/** how many slots after each of `n` posts that move the price by 0.4 % the mark has moved, the keeper's rounds going on beside them */
async function follow(c: any, told: boolean, push: boolean, positions: boolean): Promise<number[]> {
  const w = new PushWorld({}, push && positions), f = push ? w.pushFeed("NOPYTH", U) : w.feed("BTC", 100n * U), k = w.keeper({ told, env: { LEAN_USER_SHARE: "90" } }), l = push ? w.launchUser(f as PushFeed) : w.launch(f, { terms: { maxMoveBps: 50n } }); await w.run(k, 30_000, () => w.M(l.market).markPrice > 0n); if (push && positions) { w.pooled(l); await w.run(k, 10_000); } if (positions) { const a = w.trader(5_000n * U), b = w.trader(5_000n * U); w.trade(l.market, a, b, (push ? 2_000n : 20n) * U); } await w.run(k, 30_000); f.live = false; // (from here on only the posts of this test)
  const slots: number[] = []; let next = w.ms; for (let i = 0; i < 12; i++) {
    const p = (w.M(l.market).markPrice * (i % 2 ? 996n : 1_004n)) / 1_000n; if (push && !positions) w.post(f, p); // (nobody in it: the mark follows the limited price, whose step was measured from the last agreement; it moves with the next post)
    for (let j = 0; j < 27 + (i % 5); j++) { if (w.ms >= next) { next = w.ms + (await k.round()); await k.quiet(); } w.pass(400); } // (the rounds and the posts are not in step)
    const was = w.M(l.market).markPrice, at = w.slot; w.post(f, p); await w.tell(f.key);
    while (w.M(l.market).markPrice === was && w.slot - at < 60) { w.pass(400); if (w.M(l.market).markPrice !== was) break; if (w.ms >= next) { next = w.ms + (await k.round()); await k.quiet(); } } slots.push(w.slot - at);
  }
  let woke = 0; k.wake = () => { woke++; }; const p = (w.M(l.market).markPrice * 1_006n) / 1_000n; if (push) w.post(f, p); w.pass(12_000); w.post(f, p); await w.tell(f.key); await new Promise((r) => setTimeout(r, 800)); k.wake = null; assert.equal(woke > 0, told && positions, "the round that looks at its traders comes at once");
  c.diagnostic(JSON.stringify({ told, push, positions, slots, cranksAtOnce: k.told, failed: w.landed.filter((x) => !x.ok).length, perMinute: k.chain.perMinute })); assert.equal(w.landed.filter((x) => !x.ok).length, 0); assert.equal(w.conserved(), 0n); return slots;
}
for (const push of [true, false]) for (const positions of [true, false]) test(`TOLD_${push ? "PUSH" : "PYTH"}_${positions ? "OPEN" : "EMPTY"} a new price is told and moves the mark in the next block`, { skip }, async (c) => {
  const slots = await follow(c, true, push, positions); assert.ok(slots.every((x) => x === 1), `${slots}`); const before = await follow(c, false, push, positions); assert.ok(before.reduce((a, b) => a + b, 0) > 3 * slots.length, `without it: ${before}`);
});
test("TOLD_LATE a feed that is made after the start is told too; a halted market, an unknown feed and a price that hardly moved send nothing", { skip }, async () => {
  const w = new PushWorld(), k = w.keeper({ told: true }), first = w.pushFeed("ONE", U), l = w.launchUser(first); await w.run(k, 40_000, () => w.M(l.market).markPrice > 0n); await w.run(k, 20_000); const twice = (f: PushFeed, p: bigint) => { w.post(f, p); w.pass(12_000); w.post(f, p); }, n = () => k.told, other = w.pushFeed("TWO", U); w.post(other, 2n * U); await w.tell(other.key); assert.equal(n(), 0, "no market has it");
  first.live = other.live = false; w.pass(12_000); w.post(first, U + 500n); await w.tell(first.key); assert.equal(n(), 0, "5 bps"); w.pass(12_000); twice(first, U + 9_000n); k.prices.alarms.set("another", "silent"); await w.tell(first.key); assert.equal(n(), 1); assert.equal(k.prices.alarms.get("another"), "silent", "what is known of the other markets stays"); await w.tell(first.key); assert.equal(n(), 1, "one crank on its way is enough");
  const m = w.launchUser(other); await w.run(k, 40_000, () => w.M(m.market).markPrice > 0n); w.pass(12_000); twice(other, 2n * U + 20_000n); await w.tell(other.key); assert.equal(n(), 2); await w.run(k, 20_000);
  k.served.get(l.market.toBase58())!.halted = true; twice(first, U + 30_000n); await w.tell(first.key); assert.equal(n(), 2, "halted"); assert.equal([...w.listens.values()].filter((x) => x.program && !x.byte).length, 1, "one subscription for all");
});
