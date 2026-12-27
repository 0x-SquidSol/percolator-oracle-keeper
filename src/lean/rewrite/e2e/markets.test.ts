/** Launched markets: found within seconds, hostile ones cost the others nothing, and what it costs in requests. */
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { FR, LC, OLD, RC, U, World, core, test, type Launched, type Trader } from "./world.js";
import { isEmpty } from "../prices.js";

const ops = (w: World, op: string, since = 0) => w.landed.filter((x) => x.ok && x.slot >= since && x.ops.includes(op));

test("a market that a user launches is served and has its first price within seconds, without a restart, a list or a manual step", {}, async (c) => {
  const w = new World(), feed = w.feed("BTC", 100_000n * U), k = w.keeper(); await w.run(k, 120_000); assert.equal(k.served.size, 0); const took: number[] = [];
  for (let i = 0; i < 12; i++) {
    let l: Launched | null = null, t0 = 0; w.later.push({ ms: w.ms + 20_000 + 433 * i, f: () => { l = w.launch(feed); t0 = w.ms; } }); // at any moment of its sleep
    await w.run(k, 60_000, () => !!l && w.M((l as Launched).market).markPrice > 0n); took.push(w.ms - t0); assert.equal(w.M(l!.market).markPrice, 100_000n * U);
  }
  c.diagnostic(`from the launch to the first price on chain, ms: ${took.join(", ")}`); assert.ok(Math.max(...took) <= 8_000, took.join()); assert.equal(k.served.size, 12);
  assert.ok(w.requests(1e9).getProgramAccounts <= 2 * 12 + 8, "one scan per launch and the slow one");
});

test("behind a gateway that repeats a scan for 20 s: a burst of launches is still served, the last one in half a minute, and the scans stay few", {}, async (c) => {
  // the devnet gateway keeps getProgramAccounts for 20 s and forgets it when anybody sends a transaction: here it never forgets, the worst case
  const w = new World(), feed = w.feed("BTC", 100_000n * U), k = w.keeper(), kept = new Map<string, { ms: number; v: unknown }>(), took: number[] = []; let inside = false;
  w.fault = (method, a) => { if (method !== "getProgramAccounts" || inside) return undefined; const id = JSON.stringify(a), had = kept.get(id); if (had && w.ms - had.ms < 20_000) return had.v; inside = true; const v = (w.conn as any).getProgramAccounts(...a); inside = false; kept.set(id, { ms: w.ms, v }); return v; };
  await w.run(k, 60_000); const before = w.requests(1e9).getProgramAccounts;
  for (let i = 0; i < 4; i++) { const l = w.launch(feed), t0 = w.ms; await w.run(k, 90_000, () => w.M(l.market).markPrice > 0n); assert.ok(w.M(l.market).markPrice > 0n, `launch ${i} is not served`); took.push(w.ms - t0); }
  c.diagnostic(`ms to the first price: ${took.join(", ")}; ${w.requests(1e9).getProgramAccounts - before} scans asked for`); assert.ok(Math.max(...took) <= 40_000, took.join()); assert.equal(k.served.size, 4);
});

test("the launch transaction can come in two parts: the market is served as soon as its relay exists, also after 5 minutes", {}, async () => {
  const w = new World(), feed = w.feed("BTC", 100n * U), k = w.keeper(), x = w.launchIxs(feed); w.must(x.first, x.signers); await w.run(k, 300_000); assert.equal(k.served.size, 0); assert.equal(k.registry.stats.waiting, 1);
  w.must(x.second, x.second_); const ms = await w.run(k, 60_000, () => w.M(x.l.market).markPrice > 0n); assert.ok(ms <= 8_000, `${ms}`);
});

test("a launched market is served in full: funding, refresh, takeover, liquidation and its RiskController", {}, async () => {
  const w = new World(OLD), feed = w.feed("BTC", 100n * U), k = w.keeper({ userTakers: [w.taker(50_000n * U).pfl] }); await w.run(k, 20_000); const l = w.launch(feed); await w.run(k, 10_000);
  const rc = w.controller(l, 100_000n * U), t0 = w.slot; await w.run(k, 20_000, () => ops(w, "risk_controller:2").length > 0); assert.ok(ops(w, "risk_controller:2").length > 0, w.lines.join("\n")); assert.ok(w.slot - t0 <= 40, "the controller is cranked within 16 s");
  // a holder through the controller: his record has to follow his position
  const h = w.trader(1_000n * U), m = w.M(l.market), P = w.ids; w.must([RC.feedCheck(P.risk_controller, { cfg: rc.cfg, market: l.market, relayCfg: l.relay, feed: l.feed.key }), RC.trade(P.risk_controller, { cfg: rc.cfg, percolator: P.percolator, dex: w.dex.publicKey, market: l.market, marketId: m.marketId, lpPortfolio: rc.lp.pfl, rcPda: RC.deriveRcPda(P.risk_controller, rc.cfg)[0], takerPortfolio: h.pfl, takerOwner: h.kp.publicKey, takerBuys: true, qty: 9n * U, limitPx: RC.NO_LIMIT, held: [] })], [h.kp]);
  const rec = RC.deriveTakerRec(P.risk_controller, rc.cfg, h.pfl)[0], mag = () => RC.parseTakerRec(w.get(rec)!.data).mag; assert.equal(mag(), 9n * U);
  const maker = w.trader(100_000n * U); w.trade(l.market, maker, h, 5n * U); assert.equal(mag(), 9n * U); // he closed five of them elsewhere
  await w.run(k, 700_000, () => mag() < 9n * U); assert.equal(mag(), 4n * U); assert.ok(ops(w, "risk_controller:6").length > 0);
  // and the ordinary duties, on a market that nobody put on a list
  const weak = w.trader(100n * U); w.trade(l.market, weak, maker, 9n * U); w.post(feed, 97n * U); await w.run(k, 600_000, () => ops(w, "percolator:15").length > 0); w.post(feed, 92n * U); await w.run(k, 900_000, () => w.M(l.market).markPrice === 92n * U && w.P(weak).legs.every((x) => x.rawBasis === 0n || w.P(weak).capital + w.P(weak).totalLockedMm > 0n));
  assert.ok(ops(w, "percolator:15").length + ops(w, "percolator:12").length > 0, w.lines.slice(-20).join("\n")); assert.equal(w.conserved(), 0n);
});

test("hostile launches next to good markets: they are left out or cost their own budget, the good ones keep their price", {}, async (c) => {
  const w = new World(), btc = w.feed("BTC", 100_000n * U), eth = w.feed("ETH", 4_000n * U), dead = w.feed("DEAD", 5n * U), wide = w.feed("WIDE", 7n * U), good = [w.launch(btc), w.launch(eth)], k = w.keeper({ official: { BTC: good[0] }, takers: [w.taker(50_000n * U).pfl] });
  const maker = w.trader(1_000_000n * U), t = w.trader(10_000n * U); await w.run(k, 20_000); for (const g of good) w.trade(g.market, t, maker, (1_000n * U * U) / w.M(g.market).markPrice);
  const stranger = Keypair.generate(), bad: Record<string, Launched> = {}, start = w.slot;
  bad.guardian = w.launch(btc, { guardian: stranger.publicKey }); // the launcher could stop the price whenever he likes
  bad.adapter = w.launch(btc, { cls: 0 }); // no FeedRelay
  const half = w.launchIxs(btc); w.must(half.first, half.signers); bad.half = half.l; // never gets a relay
  bad.dead = w.launch(dead); dead.live = false; // its feed stops
  bad.wide = w.launch(wide); for (let i = 0; i < 12; i++) bad[`empty${i}`] = w.launch(btc); // never funded, no trader ever
  bad.halted = w.launch(btc); w.must([FR.setHalt(w.ids.feed_relay, { cfg: bad.halted.relay, guardian: w.owner.publicKey, halt: true })], [w.owner]);
  // somebody else's launcher cfg on the same program
  const own = Keypair.generate(), reg = Keypair.generate(); w.must([core.createProgramAccount({ payer: w.admin.publicKey, account: own.publicKey, programId: w.ids.launcher, space: LC.LAUNCHER_CFG_SIZE }), core.createProgramAccount({ payer: w.admin.publicKey, account: reg.publicKey, programId: w.ids.launcher, space: LC.FEED_REGISTRY_SIZE })], [own, reg]);
  await w.run(k, 30_000);
  // WIDE: the publisher becomes unsure: every crank of this market is refused from now on, and it has positions
  const a = w.trader(1_000n * U); w.trade(bad.wide.market, a, w.trader(10_000n * U), 100n * U); wide.live = false; const breakIt = () => { w.post(wide, wide.price); const x = w.get(wide.key)!; x.data.writeBigUInt64LE(wide.price / 2n, 81); w.set(wide.key, x.data, x.owner, x.lamports); };
  let worst = 0n; const t0 = w.ms; let i = 0;
  while (w.ms - t0 < 900_000) { i++; if (i % 6 === 0) breakIt(); if (i % 40 === 0) { btc.price = (btc.price * (i % 80 ? 1_003n : 997n)) / 1_000n; w.post(btc, btc.price); eth.price = (eth.price * (i % 80 ? 998n : 1_002n)) / 1_000n; w.post(eth, eth.price); } await w.run(k, 5_000); for (const g of good) { const m = w.M(g.market), d = ((m.markPrice > g.feed.price ? m.markPrice - g.feed.price : g.feed.price - m.markPrice) * 10_000n) / g.feed.price; if (d > worst) worst = d; assert.ok(BigInt(w.slot) - m.lastOracleSlot < 400n, "a good market got an old price"); } }
  for (const x of ["guardian", "adapter", "half"]) assert.ok(!k.served.has(bad[x].market.toBase58()), `${x} is served`); for (const x of ["dead", "wide", "halted", "empty0"]) assert.ok(k.served.has(bad[x].market.toBase58()), `${x} is not served`);
  const failed = w.landed.filter((x) => !x.ok), spent = w.landed.filter((x) => x.slot > start).length, minutes = (w.slot - start) / 150; c.diagnostic(`15 min with 2 good and ${Object.keys(bad).length} hostile markets: ${(spent / minutes).toFixed(1)} tx/min, ${failed.length} failed on chain, good markets at most ${worst} bps from their feeds (steps of 20 to 30 bps), ${JSON.stringify(w.requests(60_000))} in the last minute`);
  assert.ok(worst <= 60n, `${worst} bps`); assert.ok(failed.length <= 2, JSON.stringify(failed)); assert.equal(k.stats.failed, 0); assert.ok(spent / minutes < 25);
  // it is said, and a good trader on the good markets is still protected
  assert.match(k.health().reasons.join(), /not sure enough of its price/); const weak = w.trader(400n * U); w.trade(good[0].market, weak, maker, (3_800n * U * U) / w.M(good[0].market).markPrice); const f = w.landed.length; w.post(btc, (btc.price * 93n) / 100n); await w.run(k, 900_000, () => w.landed.slice(f).some((x) => x.ok && x.ops.includes("percolator:15"))); assert.ok(w.landed.slice(f).some((x) => x.ok && x.ops.includes("percolator:15")), w.lines.slice(-20).join("\n")); assert.equal(w.conserved(), 0n);
});

test("a crowd of launches with nothing behind them does not keep a good one waiting", {}, async () => {
  const w = new World(), btc = w.feed("BTC", 100n * U), k = w.keeper(); await w.run(k, 10_000); for (let i = 0; i < 90; i++) { const x = w.launchIxs(btc); w.must(x.first, x.signers); } await w.run(k, 30_000);
  const l = w.launch(btc), ms = await w.run(k, 60_000, () => w.M(l.market).markPrice > 0n); assert.ok(ms <= 10_000, `${ms} ms`);
});

test("our money on a market that a user launched: never at a mark that is behind the feed, never over the limit", {}, async () => {
  const w = new World(), feed = w.feed("X", 100n * U), l = w.launch(feed), taker = w.taker(1_000_000n * U), k = w.keeper({ userTakers: [taker.pfl] }), maker = w.trader(1_000_000n * U); await w.run(k, 10_000); w.buffer(l.market, 10_000n * U);
  const people = Array.from({ length: 6 }, () => { const t = w.trader(1_000n * U); w.trade(l.market, t, maker, 90n * U); return t; }); w.post(feed, 60n * U); let most = 0n, behind = 0;
  await w.run(k, 3_000_000, () => { const m = w.M(l.market), n = w.P(taker).legs.reduce((s, x) => s + (x.rawBasis * m.markPrice) / U, 0n); if (n > most) { most = n; if (m.markPrice > (feed.price * 102n) / 100n) behind++; } return m.markPrice === 60n * U; });
  assert.ok(most <= 1_010n * U, `${most}`); assert.equal(behind, 0); for (const t of people) assert.ok(w.P(t).legs.every((x) => x.rawBasis === 0n), "a broke trader was not closed"); assert.equal(w.conserved(), 0n); assert.match(w.lines.join("\n"), /behind its feed/);
});

for (const [n, open] of [[0, 0], [10, 0], [50, 0], [10, 10], [50, 50]] as const) test(`requests per minute: ${n} markets, ${open} of them with positions, calm prices`, {}, async (c) => {
  const w = new World(), feeds = ["BTC", "ETH", "SOL"].map((x, i) => w.feed(x, 100n * U * BigInt(i + 1))), l = Array.from({ length: n }, (_, i) => w.launch(feeds[i % 3])), k = w.keeper({ takers: [w.taker(50_000n * U).pfl] }), maker = w.trader(10_000_000n * U); await w.run(k, 120_000);
  assert.equal(k.served.size, n); if (open) for (let i = 0; i < l.length; i += 8) { const m2 = w.trader(1_000_000n * U), t = w.trader(10_000n * U); for (const x of l.slice(i, i + 8)) { if (isEmpty(w.M(x.market)) && w.M(x.market).markPrice) w.trade(x.market, t, m2, U); } } void maker;
  await w.run(k, 300_000); const from = w.ms, before = w.landed.length; let i = 0; while (w.ms - from < 600_000) { if (++i % 3 === 0) for (const f of feeds) w.post(f, (f.price * (i % 6 ? 1_001n : 999n)) / 1_000n); await w.run(k, 20_000); } // every price moves by 10 bps a minute, there and back
  const r = w.requests(600_000), sum = Object.values(r).reduce((a, b) => a + b, 0) / 10; c.diagnostic(`${n} markets (${open} with positions): ${sum.toFixed(1)} requests/min ${JSON.stringify(Object.fromEntries(Object.entries(r).map(([a, b]) => [a, b / 10])))}, ${((w.landed.length - before) / 10).toFixed(1)} tx/min, budget ${Math.round(k.chain.bucket.fill * 100)} % full`);
  assert.ok(sum <= 66, `${sum}`); for (const x of l) assert.ok(BigInt(w.slot) - w.M(x.market).lastOracleSlot <= 600n, "a price got too old"); assert.equal(w.landed.filter((x) => !x.ok).length, 0);
});

test("a side that a liquidation wiped out: traders and the pool are cleared at once, also when the request budget is used up, so that everybody can open again", {}, async () => {
  const w = new World(OLD), feed = w.feed("BTC", 100n * U), k = w.keeper({ takers: [], env: { LEAN_RPC_PER_MIN: "10" } }), l = w.launch(feed); await w.run(k, 20_000); w.buffer(l.market, 500n * U); // no takeover money: he is closed when he is broke
  const P = w.ids, rc = w.controller(l, 100_000n * U), rcTrade = (t: Trader, qty: bigint) => w.send([...(w.P(t).legs.length ? [core.refreshPortfolio(P.percolator, { dex: w.dex.publicKey, portfolio: t.pfl, markets: core.marketsOf(w.P(t)).map((x) => x.market) })] : []), core.refreshPortfolio(P.percolator, { dex: w.dex.publicKey, portfolio: rc.lp.pfl, markets: core.marketsOf(w.P(rc.lp)).map((x) => x.market) }),
    RC.feedCheck(P.risk_controller, { cfg: rc.cfg, market: l.market, relayCfg: l.relay, feed: l.feed.key }), RC.trade(P.risk_controller, { cfg: rc.cfg, percolator: P.percolator, dex: w.dex.publicKey, market: l.market, marketId: w.M(l.market).marketId, lpPortfolio: rc.lp.pfl, rcPda: RC.deriveRcPda(P.risk_controller, rc.cfg)[0], takerPortfolio: t.pfl, takerOwner: t.kp.publicKey, takerBuys: true, qty, limitPx: RC.NO_LIMIT, held: [] })], [t.kp]);
  const weak = w.trader(100n * U), other = w.trader(10_000n * U), first = rcTrade(weak, 8n * U); assert.ok(first.ok, `${first.code} ${first.logs.slice(-4).join("\n")}`); w.trade(l.market, weak, other, U / 10n); // the pool and another trader are on the other side of him
  w.post(feed, 78n * U); await w.run(k, 4_500_000, () => ops(w, "percolator:12").length > 0); assert.equal(ops(w, "percolator:12").length, 1, w.lines.slice(-20).join("\n")); const at = w.slot;
  const m0 = w.M(l.market); assert.equal(m0.oiShort, 0n); assert.ok(m0.rawBasisShort > 0n, "the case: units without contracts"); assert.equal(m0.status, 0); assert.ok(k.chain.bucket.fill < 0.5, `${k.chain.bucket.fill}`); const late = w.trader(1_000n * U), no = rcTrade(late, U); assert.equal(no.ok, false, "the program refuses a new position while the units are there");
  await w.run(k, 60_000, () => w.M(l.market).rawBasisShort === 0n); assert.equal(w.M(l.market).rawBasisShort, 0n, w.lines.slice(-20).join("\n")); assert.ok(w.slot - at <= 75, `${w.slot - at} slots`); for (const p of [rc.lp, other]) assert.equal(w.P(p).legs.filter((x) => x.rawBasis > 0n).length, 0);
  w.post(feed, w.M(l.market).markPrice); await w.run(k, 5_000); // (the controller opens nothing while the price is still on its way)
  const yes = rcTrade(late, U); assert.ok(yes.ok, `${yes.code} ${yes.logs.slice(-4).join("\n")}`); // and the record of the one who was closed follows (ten minutes at the latest, the budget being used up)
  const rec = RC.deriveTakerRec(P.risk_controller, rc.cfg, weak.pfl)[0]; await w.run(k, 700_000, () => RC.parseTakerRec(w.get(rec)!.data).mag === 0n); assert.equal(RC.parseTakerRec(w.get(rec)!.data).mag, 0n, w.lines.slice(-20).join("\n")); assert.equal(w.conserved(), 0n);
});
