/** prices, portfolio book, budgets, settings and the arithmetic of the plans, on accounts that the real programs made */
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { SLOT, UNIX, account, bench, chainOf, keyOfAccount as K, payer, pins } from "./fixtures/fixture.js";
import { Batcher } from "./batch.js";
import { Book } from "./book.js";
import { Bucket, MarketBudgets } from "./budget.js";
import { Chain, refusal, type Acct } from "./chain.js";
import { loadRewriteConfig } from "./config.js";
import { readMarket, readPortfolio, type Mkt } from "./core.js";
import { Controllers } from "./controller.js";
import * as PF from "./vendor/companions/pushfeed.js";
import { parseRiskCfg, RC_CFG_SIZE } from "./vendor/companions/risk.js";
import { foreignOrder } from "./keeper.js";
import { check, inTrouble, planTakeover, rescue } from "./plan.js";
import { Liquidator } from "./liquidator.js";
import { Prices, feedPrice, gapBps, pushPrice, renewAt } from "./prices.js";
import type { Served } from "./registry.js";

const M = K("market").toBase58(), F = K("feed").toBase58(), served = (o: Partial<Served> = {}): Served => ({ market: K("market"), key: M, name: "BTC", official: true, oracle: "relay", cfg: K("relay"), authority: K("relay"), sources: [K("feed")], maxSourceAge: 60n, maxConfBps: 200n, halted: false, creator: null, record: null, under: null, launchSlot: 0n, ...o });
const market = (o: Partial<Mkt> = {}): Mkt => ({ ...readMarket(M, account("market").data), ...o }), feed = (price: bigint, unix = UNIX, /** how far it may be off, bps */ off = 5n): Acct => account("feed", (b) => { b.writeBigInt64LE(price, 73); b.writeBigUInt64LE((price * off) / 10_000n, 81); b.writeBigInt64LE(unix, 93); });
const prices = () => { const b = bench(), chain = chainOf({}, b.now), batch = new Batcher({ chain, payer: payer.publicKey, live: true, now: b.now, log: b.log, name: "C", max: 12 }), p = new Prices({ pins: pins(), batch, now: b.now }); const plan = (m: Mkt, f: Acct | null, s: Partial<Served> = {}, slot = SLOT, unix = UNIX) => p.plan([served(s)], new Map([[M, m]]), new Map([[F, f]]), unix, slot); return { b, p, plan, batch }; };
const now = (o: Partial<Mkt> = {}) => market({ lastOracleSlot: BigInt(SLOT) - 5n, markPrice: 100_000_000n, fundingCfg: 0n, ...o }), empty = { oiLong: 0n, oiShort: 0n, rawBasisLong: 0n, rawBasisShort: 0n };

test("a crank is due at 10 bps with positions and at 25 bps without, for the first price, and before the price gets old", () => {
  const { p, plan } = prices(); assert.equal(plan(now(), feed(100_090_000n)).length, 0); assert.equal(plan(now(), feed(100_100_000n)).length, 1); assert.equal(p.behind, true); assert.equal(plan(now(empty), feed(100_240_000n)).length, 0); assert.equal(p.behind, false); assert.equal(plan(now(empty), feed(100_250_000n))[0].group, "empty"); assert.equal(plan(now({ ...empty, markPrice: 0n }), feed(1n)).length, 1);
  assert.equal(renewAt(600n), 300n); const late = (age: number) => now({ lastOracleSlot: BigInt(SLOT - age), maxStaleness: 600n }); assert.equal(plan(late(299), feed(100_000_000n)).length, 0); assert.equal(plan(late(300), feed(100_000_000n)).length, 1); assert.equal(gapBps(0n, 5n), 10_000n);
});
test("a feed that is less sure than its relay allows is not sent: the program would refuse it each time", () => {
  const { p, plan } = prices(); assert.equal(plan(now(), feed(110_000_000n, UNIX, 200n)).length, 1); assert.equal(plan(now(), feed(110_000_000n, UNIX, 201n)).length, 0); assert.match(p.alarms.get(M)!, /not sure enough/); assert.equal(plan(now(), feed(110_000_000n)).length, 1); assert.equal(p.alarms.has(M), false);
});
test("one answer does not bring the feed: its price still counts for 10 s and gets older meanwhile, then nothing is known; a price from more than 30 s ahead of the chain's clock is none", () => {
  const { b, p, plan } = prices(), none = () => p.plan([served()], new Map([[M, now()]]), new Map(), UNIX, SLOT); plan(now(), feed(100_000_000n, UNIX - 5n)); const had = p.feeds.get(M)!; assert.equal(had.ageS, 5n); b.ms += 4_000; none(); assert.deepEqual(p.feeds.get(M), { ...had, ageS: 9n }); b.ms += 6_000; none(); assert.equal(p.feeds.get(M)!.ageS, 15n, "from the last read, not added up"); b.ms += 1; none(); assert.equal(p.feeds.has(M), false);
  assert.equal(plan(now(), feed(110_000_000n, UNIX + 30n)).length, 1); assert.equal(plan(now(), feed(110_000_000n, UNIX + 31n)).length, 0); assert.match(p.alarms.get(M)!, /ahead of the chain/); plan(now(), feed(110_000_000n, UNIX, 201n)); assert.ok(p.unsure.has(M)); plan(now(), feed(110_000_000n)); assert.ok(!p.unsure.has(M));
});
test("funding: once a minute while both sides are open and the market has a cap", () => {
  const { b, plan } = prices(), m = now({ fundingCfg: 5n << 32n }); assert.equal(plan(m, feed(100_000_000n)).length, 1); b.ms += 59_000; assert.equal(plan(m, feed(100_000_000n)).length, 0); b.ms += 1_000; assert.equal(plan(m, feed(100_000_000n)).length, 1); b.ms += 60_000; assert.equal(plan({ ...m, oiShort: 0n }, feed(100_000_000n)).length, 0);
});
test("nothing is sent that the program must refuse, and why is said: old feed, halted relay, wind-down, broken price account", () => {
  const { p, plan } = prices(), far = feed(120_000_000n); assert.equal(plan(now(), far, {}, SLOT, UNIX + 63n).length, 0); assert.match(p.alarms.get(M)!, /63 s old/); assert.equal(plan(now(), far, {}, SLOT, UNIX + 62n).length, 1); assert.equal(plan(now(), far, { halted: true }).length, 0); assert.match(p.alarms.get(M)!, /guardian/); assert.equal(p.feeds.size, 0, "a market without a live feed has no price for our takeovers");
  assert.equal(plan(now({ status: 1 }), far).length, 0); assert.equal(plan(now(), null).length, 0); assert.match(String(feedPrice(account("feed", (x) => { x[40] = 0; }), UNIX)), /verified/); assert.match(String(feedPrice(account("market"), UNIX)), /not a Pyth price/); assert.match(String(feedPrice(far, null)), /clock/);
});
test("a market that throws is left out, the next one is planned", () => { const { p } = prices(), out = p.plan([served({ key: "bad", sources: [] }), served()], new Map([["bad", now()], [M, now()]]), new Map([[F, feed(120_000_000n)]]), UNIX, SLOT); assert.equal(out.length, 1); assert.match(p.alarms.get("bad")!, /left out/); });

test("the book: a node behind never takes a newer portfolio back, a closed one leaves with a scan, strangers' accounts are not taken", () => {
  const b = bench(), P = pins(), book = new Book({ percolator: P.percolator, dex: P.dex, now: b.now }), key = K("long").toBase58(); book.put(key, account("long", undefined, { slot: 50 })); assert.equal(book.put(key, account("long", undefined, { slot: 40 }))!.slot, 50); book.scanResult([], 45); assert.equal(book.rows.size, 1, "the scan is older than what we know"); book.scanResult([], 51); assert.equal(book.rows.size, 1, "it had positions: one empty scan does not make us forget it"); book.put(key, null); assert.equal(book.rows.size, 0, "its own read says so too"); book.put(key, account("long", undefined, { slot: 60 })); book.put(key, null); assert.equal(book.rows.size, 1, "a node that is behind"); book.scanResult([], 70); book.put(key, account("long", undefined, { slot: 71 })); book.put(key, null); assert.equal(book.rows.size, 1, "it was seen again"); book.rows.clear();
  assert.equal(book.put(key, account("long", undefined, { owner: Keypair.generate().publicKey })), null); assert.equal(book.put(key, account("market")), null); assert.equal(book.put(key, account("long", (x) => x.fill(7, 8, 40))), null, "another dex"); assert.equal(book.on(new Set([M])).length, 0); book.put(key, account("long")); assert.equal(book.on(new Set([M])).length, 1);
});
test("the book: a scan a minute, at once when positions changed, and never put off for long", () => {
  const b = bench(), P = pins(), book = new Book({ percolator: P.percolator, dex: P.dex, now: b.now }), see = (m: Mkt) => book.watch(new Map([[M, m]]), [M]); assert.equal(book.scanDue(), true); book.scanStart(); b.ms += 8_000; see(now()); assert.equal(book.scanDue(), true, "positions we do not know"); book.scanStart(); b.ms += 10_000; assert.equal(book.scanDue(), false); see(now({ rawBasisLong: 1n })); assert.equal(book.scanDue(), true); assert.equal(book.overdue, false); b.ms += 5_000; assert.equal(book.overdue, true); book.scanStart(); assert.equal(book.scanDue(), false); b.ms += 60_000; assert.equal(book.scanDue(), true); assert.equal(book.overdue, false); b.ms += 60_000; assert.equal(book.overdue, true);
});
test("the book: a list that does not name everybody who has a position on our markets is asked for again after 8, 16 and then every 20 s; whoever is known stays", () => {
  const b = bench(), P = pins(), book = new Book({ percolator: P.percolator, dex: P.dex, now: b.now }), key = K("long").toBase58(), a = account("long", undefined, { slot: 60 }), p = book.put(key, a)!.p, leg = p.legs[0], units = leg.rawBasis, m = now({ rawBasisLong: leg.side === 1 ? units : 0n, rawBasisShort: leg.side === 1 ? 0n : units }), k = leg.market.toBase58(); book.rows.clear(); const see = () => book.watch(new Map([[k, m]]), [k]);
  see(); book.scanStart(); book.scanResult([], 60); let t = 0; for (const s of [8, 16, 20, 20, 20]) { assert.equal(book.scanDue(), false, `${s}`); b.ms += s * 1_000 - 1; if (s < 60) assert.equal(book.scanDue(), false, `${s}`); b.ms += 1; assert.equal(book.scanDue(), true, `${s}`); assert.equal(book.overdue, true); assert.equal(book.forUsers, false); see(); book.scanStart(); book.scanResult([], 60 + t); t++; }
  book.scanStart(); book.scanResult([{ key, a }], 70); b.ms += 59_000; assert.equal(book.scanDue(), false, "everybody is named"); book.scanResult([], 80); assert.equal(book.rows.size, 1, "one who is known is not forgotten"); b.ms += 0; assert.equal(book.on(new Set([k])).length, 1);
});
test("the book: positions that change on users' markets only bring a scan every 20 s, those on ours as before", () => {
  const b = bench(), P = pins(), book = new Book({ percolator: P.percolator, dex: P.dex, now: b.now }), see = (m: Mkt, ours: boolean) => book.watch(new Map([[M, m]]), [M], () => ours); see(now(), false); book.scanStart();
  let n = 0; for (let i = 1n; i <= 120n; i++) { b.ms += 1_000; see(now({ rawBasisLong: i }), false); assert.equal(book.overdue, false); if (book.scanDue()) { n++; book.scanStart(); } } assert.equal(n, 6); b.ms += 8_000; see(now({ rawBasisLong: 7n }), true); assert.equal(book.scanDue(), true);
});
test("budgets: a bucket fills with time and may be overdrawn once; what is put off is done every ten minutes at the latest; a market has its own", () => {
  const b = bench(), k = new Bucket(60, 60, b.now); k.take(60); assert.equal(k.fill, 0); k.take(500); assert.equal(k.fill, -1); b.ms += 60_000; assert.equal(k.fill, 0); assert.equal(k.try(), false); b.ms += 1_000; assert.equal(k.try(), true);
  const c = chainOf({}, b.now, 60); assert.equal(c.room("cleanup"), true); c.own.take(60); assert.equal(c.room("cleanup"), false); for (let i = 0; i < 600; i++) { b.ms += 1_000; c.own.take(1); if (i < 598) assert.equal(c.room("cleanup"), false, `${i}`); } assert.equal(c.room("cleanup"), true); assert.equal(c.room("cleanup"), false);
  const m = new MarketBudgets(b.now, 12, 3); assert.deepEqual([m.try("a"), m.try("a"), m.try("a"), m.try("a"), m.try("b")], [true, true, true, false, true]);
});
test("a crowded gateway that needs ten seconds for an answer is waited for after the first two failures; a dead node never for more than three limits", async () => {
  let ms = 500; const b = bench(), c = new Chain({ conn: { getLatestBlockhash: () => new Promise((r) => setTimeout(() => r({ blockhash: "x", lastValidBlockHeight: 1 }), ms)) } as any, payer, now: b.now, timeoutMs: 400 }), ask = async () => { const t = performance.now(); try { await c.call("getLatestBlockhash", (x) => x.getLatestBlockhash()); return "ok"; } catch { return Math.round((performance.now() - t) / 400); } };
  assert.equal(await ask(), 1); assert.equal(await ask(), "ok"); ms = 5; assert.equal(await ask(), "ok"); ms = 500; assert.equal(await ask(), 1, "one quick answer: the usual limit again"); ms = 5_000; assert.deepEqual([await ask(), await ask(), await ask()], [2, 3, 3]);
});
test("what a refusal is: only the program's own words count, everything else is no verdict", () => {
  const p = refusal(Object.assign(new Error("Transaction simulation failed: Error processing Instruction 3: custom program error: 0x74"), { logs: ["a"] })); assert.deepEqual([p.refused, p.index, p.code], [true, 2, 116]); const q = refusal('{"InstructionError":[1,{"Custom":107}]}'); assert.deepEqual([q.refused, q.index, q.code], [true, 0, 107]);
  for (const t of ["429 Too Many Requests", "fetch failed", "Blockhash not found", "timed out", "503"]) assert.equal(refusal(new Error(t)).refused, false, t); for (const t of ["Transaction simulation failed: Attempt to debit an account but found no record of a prior credit.", "Transaction results in an account (0) with insufficient funds for rent", "InsufficientFundsForFee"]) assert.equal(refusal(new Error(t)).refused, true, t); assert.ok(!/SECRET/.test(refusal(new Error("https://x.y/?api-key=SECRET 429")).why));
});

const long = () => readPortfolio(K("long"), account("long").data), short = () => readPortfolio(K("short"), account("short").data);
/** the captured market after its price moved (both sides are 50 contracts from 100 USD) */
const at = (usd: number, o: Partial<Mkt> = {}) => { const m = market(), p = BigInt(Math.round(usd * 1e6)), d = (p - m.markPrice) * 10_000n; return new Map([[M, { ...m, markPrice: p, kLong: m.kLong + d, kShort: m.kShort - d, lastOracleSlot: BigInt(SLOT), ...o }]]); };
test("a trader who can still pay is only offered for a takeover below his maintenance margin, and closed only when he owes more than he has", () => {
  const s = (usd: number) => check(long(), at(usd), BigInt(SLOT) + 1n), money = 1_000n * 1_000_000n; void money; assert.equal(s(100).state, "ok"); assert.equal(s(85).state, "ok"); const low = s(83.5); assert.equal(low.state, "takeover"); assert.ok(low.money < low.mm); assert.equal(s(81).state, "takeover"); assert.equal(s(79).state, "broke"); assert.ok(inTrouble(s(79))); assert.equal(check(long(), new Map(), 1n).state, "unknown");
  const old = check(long(), at(83.5, { lastOracleSlot: BigInt(SLOT) - 5_000n }), BigInt(SLOT) + 1n); assert.ok(old.state !== "takeover" || old.risk.every((x) => x.stale));
});
test("a position short of its margin is offered only when the program would give it away: a gain in another market protects its owner, unless too little of his own is left or that price is old", () => { // regression (council rw-clients r1, F7): nothing guarded takeoverAllowed in check()
  const slot = BigInt(SLOT) + 1n, M2 = Keypair.generate().publicKey, U = 1_000_000n;
  /** `gain` USD owed by a second market that cannot pay yet */ const see = (usd: number, gain: bigint, second: Partial<Mkt> = {}) => {
    const mk = at(usd), m = mk.get(M)!, two = { ...m, key: M2.toBase58(), address: M2, marketId: m.marketId + 1n, realizedPool: 0n, totalPosPnl: gain * U, ...second } as Mkt, p = long(), leg = p.legs[0], more = { ...leg, index: 1, market: M2, marketId: two.marketId, rawBasis: leg.rawBasis / 1_000n, entryK: two.kLong, posPnl: gain * U, lockedMm: 0n, cachedMm: 0n, cachedIm: 0n };
    return check({ ...p, legs: [leg, more] }, new Map([[M, m], [M2.toBase58(), two]]), slot); };
  const on = (c: ReturnType<typeof see>) => [c.state, c.risk.some((r) => r.market === M)];
  assert.deepEqual(on(see(83, 1n)), ["takeover", true]); const safe = see(83, 500n); assert.deepEqual(on(safe), ["held", false]); assert.ok(safe.after!.legs[0].lockedMm < safe.after!.legs[0].cachedMm && !inTrouble(safe));
  assert.deepEqual(on(see(83, 500n, { lastOracleSlot: BigInt(SLOT) - 5_000n })), ["takeover", true], "a gain at an old price protects nobody"); const low = see(82.4, 500n); assert.deepEqual([low.state, low.risk.map((r) => r.market)], ["takeover", [M]], "less than three fifths of its margin is his own");
});
test("a takeover plan: all that is needed when our money allows it, a piece when not, nothing from the wrong side, and money is kept back", () => {
  const mk = at(83.5), slot = BigInt(SLOT) + 1n, taker = (usd: number) => ({ ...short(), key: "t", legs: [], capital: BigInt(usd) * 1_000_000n, totalLockedMm: 0n, totalMm: 0n, totalIm: 0n }); const a = planTakeover(long(), M, taker(10_000), mk, slot); assert.ok(a.ok && a.full && a.contracts > 0n && a.fee > 0n); const b = planTakeover(long(), M, taker(60), mk, slot, { safetyBps: 500n }), c = planTakeover(long(), M, taker(60), mk, slot); assert.ok(a.ok && c.ok && b.ok); assert.ok(b.contracts <= c.contracts && c.contracts <= a.contracts); assert.equal(planTakeover(long(), M, taker(0), mk, slot).ok, false); const w = planTakeover(long(), M, short(), mk, slot); assert.ok(!w.ok && /other side/.test(w.why));
});
test("a takeover with a limit (a user's market) never asks for more than the limit, and never for whatever is needed when it lands", () => { // regression (council rw-clients r1, F3): u64 max brought what the price of the landing needed, not what the limit had room for
  const mk = at(83.5), slot = BigInt(SLOT) + 1n, taker = { ...short(), key: "t", legs: [], capital: 10_000_000_000n, totalLockedMm: 0n, totalMm: 0n, totalIm: 0n }, plan = (most?: bigint) => planTakeover(long(), M, taker, mk, slot, { safetyBps: 500n, ...(most === undefined ? {} : { most }) }), open = plan(); assert.ok(open.ok && open.ask === (1n << 64n) - 1n);
  for (const most of [open.contracts * 10n, open.contracts * 9n / 8n, open.contracts, open.contracts * 3n / 4n, open.contracts / 2n]) { const x = plan(most); if (!x.ok) { assert.ok(most < open.contracts); assert.match(x.why, /limit leaves room/); continue; } assert.ok(x.ask <= most && x.contracts <= x.ask, `${most}`); assert.equal(x.full, most >= open.contracts); if (x.full) assert.ok(x.ask <= open.contracts * 5n / 4n); }
  assert.ok(plan(open.contracts / 2n).ok, "half of it is a piece"); const none = plan(0n); assert.ok(!none.ok);
});
test("whoever owes the gain is refreshed in the same transaction as the one who needs it, for today's price and two steps further", () => {
  const mk = at(120), slot = BigInt(SLOT) + 1n, all = [long(), short()].map((p) => check(p, mk, slot)), v = { ...all[0], state: "held" as const }; assert.equal(all[0].unpaid > 0n, true); assert.deepEqual(rescue(v, all, mk, slot), { saved: true, refresh: [K("short").toBase58()] }); assert.equal(rescue(v, all, mk, slot, () => false).saved, false);
});

test("settings: the stack manifest gives everything, and every mistake stops the start", () => {
  const k = () => Keypair.generate().publicKey.toBase58(), base = (): any => ({ network: "devnet", coreRules: "rewrite-v1", dex: k(), singletons: { launcherCfg: k(), launcherCfgDelay300: k(), launcherFeedRegistry: k(), launcherVersion: 11 }, programs: Object.fromEntries(["percolator", "oracle_adapter", "launcher", "feed_relay", "risk_controller"].map((n) => [n, { id: k() }])), markets: { BTC: { market: k(), oracle: "feed_relay", relayCfg: k() }, ETH: { market: k(), oracle: "oracle_adapter", adapterCfg: k() } } });
  const p = k(), c = loadRewriteConfig(base(), { LIQ_PORTFOLIOS: ` ${p}, ${k()} `, LIQ_PORTFOLIO: p }); assert.equal(c.takers.length, 2); assert.equal(c.pins.launcherCfgs.length, 2); assert.deepEqual(c.pins.official.map((o) => o.oracle), ["relay", "adapter"]); assert.equal(c.perMin, 60); assert.equal(c.userCap, 1_000_000_000n);
  assert.deepEqual(c.userTakers, []); const q = k(), two = loadRewriteConfig(base(), { LIQ_PORTFOLIOS: p, LIQ_USER_PORTFOLIOS: ` ${q}, ${q}` }); assert.deepEqual([two.takers, two.userTakers].map((l) => l.map(String)), [[p], [q]]); assert.throws(() => loadRewriteConfig(base(), { LIQ_PORTFOLIO: p, LIQ_USER_PORTFOLIOS: `${q},${p}` }), /only one of them/); assert.throws(() => loadRewriteConfig(base(), { LIQ_PORTFOLIOS: Array.from({ length: 9 }, k).join(), LIQ_USER_PORTFOLIOS: Array.from({ length: 8 }, k).join() }), /at most 16/);
  const bad = (f: (m: any) => void, env = {}, re = /./) => { const m = base(); f(m); assert.throws(() => loadRewriteConfig(m, env), re); }; bad((m) => { m.coreRules = "portfolio-v1"; }, {}, /rewrite-v1/); bad((m) => { delete m.programs.percolator; }); bad((m) => { m.dex = "x"; }); bad((m) => { m.singletons = {}; }, {}, /launcherCfg/); bad((m) => { delete m.programs.feed_relay; }); bad((m) => { m.markets.BTC.oracle = "ewma"; }); bad((m) => { m.markets.ETH.market = m.markets.BTC.market; }, {}, /two symbols/); bad(() => {}, { LIQ_PORTFOLIOS: "nonsense" }); bad(() => {}, { LEAN_RPC_PER_MIN: "0" }); bad(() => {}, { LIQ_PORTFOLIOS_LONG: k() }, /not used/);
});

test("a gain that waits on a user's resolved market does not hide a dead position of the same trader on one of ours, and each is its own item", () => {
  const user = Keypair.generate().publicKey, u = user.toBase58(), b = bench(), chain = chainOf({}, b.now), batch = new Batcher({ chain, payer: payer.publicKey, live: true, now: b.now, log: b.log, name: "T", max: 12 }), k = pins();
  const l = new Liquidator({ pins: k, chain, outbox: { open: () => [], recs: [], lost: [] } as any, batch, budgets: new MarketBudgets(b.now), payer: payer.publicKey, takers: [], userTakers: new Set(), userPurse: new Bucket(60, 60, b.now), live: true, now: b.now, log: b.log, userCap: 0n });
  const leg = (index: number, market: any, marketId: bigint, rawBasis: bigint) => ({ index, side: rawBasis ? 1 : 0, sideName: "long", marketId, market, rawBasis, entryK: now().kLong, posPnl: rawBasis ? 0n : 5n, cachedMm: 0n, cachedIm: 0n, lockedMm: 0n }), legs = [leg(0, user, 9n, 0n), leg(1, K("market"), now().marketId, 7n)], p = { key: Keypair.generate().publicKey.toBase58(), legs } as any;
  const markets = new Map([[u, now({ key: u, marketId: 9n, status: 2 } as any)], [M, now({ status: 1 })]]), r = { markets, served: new Map([[u, served({ key: u, official: false })], [M, served()]]), slot: SLOT, users: true } as any, out: { own: boolean; text: string }[] = [];
  const c = { p, after: p, state: "ok" } as any, busy = new Set<any>(); (l as any).cleanup(r, [c], (x: any) => !busy.has(x), () => true, (_: any, x: any, _k: string, own: boolean, _i: any, text: string) => { out.push({ own, text }); }, [], () => true, (x: string) => (x === M ? "BTC" : "USER"));
  assert.deepEqual(out.map((x) => [x.own, x.text.split(" ")[0]]), [[true, "CLEAR"], [false, "CLAIM"]]); assert.match(out[0].text, /CLEAR BTC of/);
});
test("a scan that is only due because of users' markets says so, also after one of our refreshes for them was refused", () => {
  const b = bench(), P = pins(), book = new Book({ percolator: P.percolator, dex: P.dex, now: b.now }), see = (x: bigint, ours: boolean) => book.watch(new Map([[M, now({ rawBasisLong: x })]]), [M], () => ours); assert.equal(book.scanDue() && !book.forUsers, true, "the first one"); see(1n, false); book.scanStart();
  b.ms += 20_000; see(2n, false); assert.deepEqual([book.scanDue(), book.forUsers], [true, true]); see(3n, true); assert.equal(book.forUsers, false); book.scanStart(); b.ms += 10_000; book.again(false); assert.deepEqual([book.scanDue(), book.overdue], [false, false]); b.ms += 10_000; assert.deepEqual([book.scanDue(), book.forUsers], [true, true]); book.again(); assert.equal(book.forUsers, false); book.scanStart(); b.ms += 60_000; see(4n, false); assert.deepEqual([book.scanDue(), book.forUsers], [true, false], "the one a minute is ours");
});
test("of every account only the first 1,024 bytes are asked for: nobody can put an account of 10 MB into the request that every round needs", async () => {
  const b = bench(), asked: any[] = [], c = chainOf({ getMultipleAccountsInfoAndContext: (k: any[], o: any) => { asked.push(o); return { context: { slot: 1 }, value: k.map(() => null) }; } }, b.now); await c.part([K("market")]); await c.twice([K("market")]); assert.deepEqual(asked, Array(2).fill({ commitment: "confirmed", dataSlice: { offset: 0, length: 1_024 } }));
});
test("a price of ours is asked for again after 15 s at most, also while nobody has a position; one of a user may wait longer", () => {
  const { plan } = prices(), of = (own: boolean) => plan(now(empty), feed(120_000_000n), { official: own })[0]; assert.equal(of(true).maxPauseMs, 15_000); assert.equal(of(false).maxPauseMs, undefined);
});
test("a position that is sold whole to somebody new brings a scan: only the fee of the trade shows in the market", () => {
  const b = bench(), P = pins(), book = new Book({ percolator: P.percolator, dex: P.dex, now: b.now }), see = (fee: bigint) => book.watch(new Map([[M, now({ rewardAccrued: fee })]]), [M]); see(1n); book.scanStart(); b.ms += 8_000; see(1n); assert.equal(book.scanDue(), false); see(2n); assert.equal(book.scanDue(), true);
});
test("foreign markets are read by dollars on ours times the time since the last read: 600 made by a stranger do not keep a trader's from being read in every round, and nobody waits for ever", () => {
  const worth = new Map([["his", 10_000_000_000n], ["small", 200_000_000n]]), read = new Map<string, number>(), dust = Array.from({ length: 600 }, (_, i) => `d${i}`), none = ["user"], seen = new Map<string, number>(); for (const k of dust) worth.set(k, 10_000_000n);
  let his = 0, t = 1e7; for (let round = 0; round < 100; round++) { t += 3_000; const l = foreignOrder([...dust, "small", "his", ...none], worth, read, t); assert.equal(l.length, 60); for (const k of l) { read.set(k, t); seen.set(k, (seen.get(k) ?? 0) + 1); } if (l.includes("his")) his++; } assert.equal(his, 100); assert.ok(seen.get("small")! >= 50, `${seen.get("small")}`); assert.ok(dust.every((k) => seen.has(k)), "a stranger's are read too");
});
test("a record of the RiskController that was not sent (no budget, no place, a pause) is due again in the next round; one that was sent is done", () => {
  const b = bench(), sent = new Set<string>(), budget = { left: 0 }, batch = { ready: () => true, sentAt: (k: string) => (sent.has(k) ? 1 : null), landed: () => {} } as any, c = new Controllers({ pins: pins(), batch, budgets: { try: () => budget.left-- > 0 } as any, now: b.now, log: b.log }) as any, rec = [K("long"), K("short"), K("feed")];
  c.rcs.set(M, { own: true, cfg: K("relay"), market: K("market"), lp: null, crankMs: 0 }); c.stale = rec.map((x) => ({ rec: x, cfg: K("relay"), market: M, portfolio: K("long") })); const plan = () => c.plan(new Map(), SLOT, false, true) as any[]; assert.equal(plan().length, 0); budget.left = 2; let l = plan(); assert.equal(l.length, 2);
  sent.add(l[0].key); c.sent(l); budget.left = 9; l = plan(); assert.deepEqual(l.map((x) => x.key), rec.slice(1).map((x) => `rec:${x.toBase58()}`)); assert.equal(c.plan(new Map(), SLOT, false, false).length, 0);
});
test("a takeover that cannot be handed over (no blockhash) does not end the round: what is behind it is still sent", async () => {
  const b = bench(), chain = chainOf({ getLatestBlockhash: () => { throw new Error("timed out"); } }, b.now), l = new Liquidator({ pins: pins(), chain, outbox: { send: async (i: any) => { await chain.build(i); return true; } } as any, batch: null as any, budgets: new MarketBudgets(b.now), payer: payer.publicKey, takers: [], userTakers: new Set(), userPurse: new Bucket(60, 60, b.now), live: true, now: b.now, log: b.log, userCap: 0n });
  await (l as any).hand([{ v: served(), c: { p: { key: "v" } }, r: { market: M, leg: { side: 1 } }, taker: { key: "t" }, plan: { units: 1n, fee: 0n, ask: 1n }, ixs: [], newLeg: true, text: "T" }], []); assert.match(b.lines.join("\n"), /NOT SENT takeover T: timed out/); assert.equal(l.stats.takeovers, 0);
});

test("a pool that trades by signed orders (version 8) is read like one of version 7, any other version is not", () => {
  const b = Buffer.alloc(RC_CFG_SIZE, 1); b.writeUInt32LE(0x43524c50, 0); b[7] = 7; const seven = parseRiskCfg(b); b[7] = 8; const { version, ...eight } = parseRiskCfg(b), { version: old, ...rest } = seven; assert.deepEqual([old, version], [7, 8]); assert.deepEqual(eight, rest); assert.equal(b[7], 8, "the account that was read stays as it is");
  for (const v of [0, 6, 9]) { b[7] = v; assert.throws(() => parseRiskCfg(b)); }
});

test("the age of a PushFeed price counts from the last agreement, by the slot and by the clock that the feed keeps of it: a pusher keeps only its last post. After a halt of the chain an old price is old all the same", () => {
  const T = 1_800_002_100n, of = (at: bigint, agreed: bigint, posts: bigint[], slot: number, unix = T) => { const b = Buffer.alloc(PF.FEED_SIZE); b.writeUInt32LE(0x32524650, 0); b.writeUInt32LE(0x41444650, 32); b.writeBigUInt64LE(4_043_627_307n, 8); b.writeBigUInt64LE(at, 24); b.writeBigUInt64LE(at, 104); b.writeBigUInt64LE(9n, 112); b.writeBigUInt64LE(3_430_000_000n, 512); b.writeBigUInt64LE(agreed, 536);
    posts.forEach((made, i) => { const o = 120 + 40 * i; b.writeBigUInt64LE(4_000_000_000n, o); b.writeBigUInt64LE(T, o + 16); b.writeBigUInt64LE(made, o + 24); }); const r = pushPrice({ data: b, slot } as any, slot, unix); assert.ok(typeof r !== "string", String(r)); assert.equal(r.aggCount, 9n); return r.ageS; };
  assert.equal(of(7297n, T - 7n, [7315n, 7297n, 7306n], 7315), 18n); assert.equal(of(7297n, T - 7n, [7315n, 7310n, 7306n], 7315), 18n, "all of them have posted again since, and agreed on nothing");
  assert.equal(of(7306n, T - 3n, [7308n, 7297n, 7306n], 7308, T + 600n), 603n, "the chain stood still for ten minutes, one pusher is back: two slots, but 603 seconds");
});
