/** Launched markets are all there is (no BTC, SOL or ETH): each of them is found, priced and protected, whatever happens on the others. With the real programs. LEAN_USER_SHARE=90; PAID = a paid node (600 requests a minute), FREE = the shared gateway (60). */
import assert from "node:assert/strict";
import { PushWorld, missingPush } from "./pushworld.js";
import { U, test, type Launched, type Trader } from "./world.js";
import { users } from "./limits.js";
import { unsettledPnl } from "../vendor/core2/index.js";

const skip = missingPush, PAID = { LEAN_USER_SHARE: "90", LEAN_RPC_PER_MIN: "600" }, FREE = { LEAN_USER_SHARE: "90", LEAN_RPC_PER_MIN: "60" };
const mark = (w: PushWorld, l: Launched) => w.M(l.market).markPrice, sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);
const open = (w: PushWorld, l: Launched, t: Trader) => w.P(t).legs.some((x) => x.market.equals(l.market) && x.rawBasis > 0n);
/** the relay lets a mark go 25/1500 at once: somebody who is closed when he is broke is so by a part of that. (For a seat of a pool op 22 comes long before) */ const LEAP = 25 / 1_500;
/** keeps the pushers' prices young: they post every 20 s */
const posts = (w: PushWorld, ms: number) => { for (let at = 20_000; at < ms; at += 20_000) w.later.push({ ms: w.ms + at, f: () => { for (const f of w.feeds) w.post(f, f.price); } }); };
/** `n` longs on a market, nearly 5x, against one short who can pay */
const longs = (w: PushWorld, l: Launched, n: number, size: bigint) => {
  const s = w.trader(size * BigInt(n) * U), all = Array.from({ length: n }, () => w.trader((size * U * 21n) / 100n)); for (const t of all) w.trade(l.market, t, s, size * U); return all;
};

for (const [name, env, n, most, pace] of [["PAID", PAID, 40, 15_000, 660], ["FREE", FREE, 30, 60_000, 110]] as const) test(`MANY ${name} a burst of ${n} launches: each has its price within ${most / 1000} s without a list or a restart, and they stay inside the budget`, { skip, timeout: 300_000 }, async (c) => {
  const w = new PushWorld(), feeds = Array.from({ length: n }, (_, i) => w.pushFeed(`T${i}`, U)), k = w.keeper({ env }); await w.run(k, 10_000); const all = feeds.map((f) => w.launchUser(f)); posts(w, 400_000);
  const first = await w.run(k, most, () => all.every((l) => mark(w, l) > 0n)); assert.ok(all.every((l) => mark(w, l) > 0n), `${all.filter((l) => mark(w, l) > 0n).length} of ${n} have a price`); assert.equal(k.cut, 0);
  await w.run(k, 60_000); const from = w.ms; await w.run(k, 60_000); const calls = sum(w.requests(w.ms - from)); for (const f of feeds) w.post(f, (U * 103n) / 100n);
  const near = () => all.every((l) => mark(w, l) * 1000n >= U * 1028n), follow = await w.run(k, 60_000, near); c.diagnostic(`${n} markets: all priced after ${first / 1000} s; ${calls} requests in a quiet minute; 3 % followed after ${follow / 1000} s`);
  assert.ok(near(), "a price that moved is followed"); assert.ok(calls <= pace, `${calls} requests a minute`); assert.equal(k.stats.failed, 0);
});

for (const [name, env, most] of [["PAID", PAID, 10_000], ["FREE", FREE, 10_000]] as const) test(`OTHER ${name} 60 larger traders who break on a launcher's own market do not keep a smaller one on another market waiting`, { skip, timeout: 300_000 }, async (c) => {
  const w = new PushWorld({}, true), a = w.pushFeed("HIS", U), b = w.pushFeed("OTHER", U), k = w.keeper({ env }); await w.run(k, 5_000); const la = w.launchUser(a), lb = w.launchUser(b); await w.run(k, 30_000, () => mark(w, la) > 0n && mark(w, lb) > 0n); w.pooled(la, lb);
  for (const l of [la, lb]) w.buffer(l.market, 5_000n * U); const his = longs(w, la, 60, 150n), [him] = longs(w, lb, 1, 100n); await w.run(k, 20_000); posts(w, 400_000); w.post(a, U / 2n); w.post(b, U / 2n);
  /** he owes more than he has at the mark: before that this keeper may not take him over so far from the price */ const broke = () => { const p = w.P(him), x = p.legs.find((y) => y.market.equals(lb.market) && y.rawBasis > 0n); return !!x && p.capital + p.totalLockedMm + x.posPnl + unsettledPnl(w.M(lb.market), x) < 0n; };
  let due = 0; await w.run(k, 300_000, () => { if (!due && broke()) due = w.ms; return !open(w, lb, him); }); const waited = w.ms - due, left = his.filter((t) => open(w, la, t)).length; c.diagnostic(`he waited ${waited / 1000} s; ${60 - left} of the 60 were closed before him`);
  assert.ok(due > 0 && !open(w, lb, him), "never closed"); assert.ok(waited <= most, `${waited} ms`); assert.equal(w.conserved(), 0n);
});

for (const [name, env, n, most] of [["ALONE", PAID, 1, 400 * LEAP], ["PAID", PAID, 24, 400 * LEAP], ["FREE", FREE, 24, 40]] as const) test(`CRASH ${name} ${n} with $400 each on a launched market break in the same minute (95 % down): its buffer pays at most $${most.toFixed(2)} for each`, { skip, timeout: 300_000 }, async (c) => {
  const w = new PushWorld({}, true), f = w.pushFeed("RUG", U), k = w.keeper({ env }); await w.run(k, 5_000); const l = w.launchUser(f); await w.run(k, 30_000, () => mark(w, l) > 0n); w.pooled(l); w.buffer(l.market, 5_000n * U); longs(w, l, n, 400n); await w.run(k, 20_000); posts(w, 1_000_000);
  const had = w.M(l.market).buffer; w.post(f, U / 20n); await w.run(k, 420_000, () => w.M(l.market).oiLong === 0n); const paid = Number(had - w.M(l.market).buffer) / 1e6 / n; c.diagnostic(`paid by the buffer for each: $${paid.toFixed(2)}`);
  assert.equal(w.M(l.market).oiLong, 0n); assert.equal(w.conserved(), 0n); assert.ok(paid <= most, `$${paid} each`);
});

for (const [perMin, usd, m, most] of [[60, 1_000n, 3, 0.01], [600, 1_000n, 3, 0.001], [600, 200n, 3, 0.005]] as const) test(`CAPS_${perMin}_${usd} ${m} launched markets, each as full as its cap allows ($10,000 long, $${usd} each), fall by 30 % together, and the node refuses everything above ${perMin} requests a minute: the buffers pay at most ${most * 100} % of the positions`, { skip, timeout: 300_000 }, async (c) => {
  const r = await users(m, usd, perMin); c.diagnostic(JSON.stringify(r)); assert.ok(r.active); assert.equal(r.n, Number(10_000n / usd) * m); assert.ok(r.bufferPaid <= most * 10_000 * m, `$${r.bufferPaid}`); assert.ok(r.conserved);
});
