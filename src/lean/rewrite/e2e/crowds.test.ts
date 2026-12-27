/**
 * A trader of ours in trouble among many: whoever makes a crowd, and whoever makes one of our transactions fail, must not decide when he is served (turns.ts). On the real programs.
 * The cases of council round 3 (refusal by himself, by a gift, by a stranger's own takeover), and a crowd that looks important because of positions in a market of its own.
 */
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { FR, U, World, core, mkt, test, type Launched, type Trader } from "./world.js";
import bs58 from "bs58";
import { PublicKey, Transaction } from "@solana/web3.js";
import { CLOCK } from "../chain.js";
import { keyOf } from "../core.js";
import { check, planTakeover } from "../plan.js";

const crankIx = (w: World, x: Launched) => FR.crank(w.ids.feed_relay, { cfg: x.relay, market: x.market, source: x.feed.key, relayPda: FR.deriveRelayPda(w.ids.feed_relay, x.relay)[0], percolator: w.ids.percolator });
const T = (n: string, f: (c: TestContext) => Promise<void>) => test(n, { timeout: 1_500_000 }, f), keys = (t: Trader[]) => t.map((x) => x.pfl), tight = { imBps: 5_000n, mmBps: 4_950n };
/** how one transaction of ours fails, once: he closes a small position between our read and our transaction, on our market or on a launched one; somebody pays into his portfolio; a stranger takes him over first */
type Trip = "none" | "own" | "user" | "gift" | "stranger";
interface Case { money: bigint; units: bigint; to: bigint; /** how many others, with $10 of BTC */ crowd: number; cents?: bigint; /** the others' positions in a market of their own, whose price falls too: $ each */ side?: bigint; trip: Trip; takers: number }

async function fall(c: TestContext, o: Case) {
  const w = new World(), f = ["BTC", "ETH", "SOL"].map((x) => w.feed(x, 100n * U)), l = f.map((x) => w.launch(x)), own = Array.from({ length: o.takers }, () => w.taker(50_000n * U)), user = [0, 1].map(() => w.taker(50_000n * U));
  const k = w.keeper({ official: Object.fromEntries(l.map((x) => [x.feed.name, x])), takers: keys(own), userTakers: keys(user) }); await w.run(k, 20_000); for (const x of l) w.buffer(x.market, 1_000n * U);
  const btc = l[0].market, maker = w.trader(1_000_000n * U), other = w.trader(1_000_000n * U), y = o.trip === "own" ? l[2] : w.launch(f[2]), meme = w.feed("MEME", 100n * U), theirs = o.side ? Array.from({ length: 6 }, () => w.launch(meme, { terms: tight })) : [];
  await w.run(k, 60_000, () => [y, ...theirs].every((q) => w.M(q.market).markPrice > 0n));
  for (let i = 0; i < o.crowd; i++) { const t = w.trader((o.cents ?? 112n) * 10_000n + ((o.side ?? 0n) * 5_030n * U) / 10_000n); if (o.side) w.trade(theirs[i % theirs.length].market, t, other, (o.side * U) / 100n); w.trade(btc, t, maker, U / 10n); }
  const v = w.trader(o.money * U), name = v.pfl.toBase58(); w.trade(btc, v, maker, o.units); if (o.trip === "own" || o.trip === "user") w.trade(y.market, v, other, U / 50n); await w.run(k, 60_000);
  let tripped = o.trip === "none"; const str = o.trip === "stranger" ? w.trader(20_000n * U) : null;
  const act = (): boolean => { // a real transaction of somebody else, once
    if (o.trip === "gift") { w.deposit(v.pfl, 2n * U); return true; } if (!str) return w.send(w.tradeIxs(y.market, other, v, U / 50n), [v.kp, other.kp]).ok;
    const L = w.P(v), S = w.P(str), p = planTakeover(L, btc.toBase58(), S, new Map([...new Set([...L.legs, ...S.legs].map(mkt))].map((q) => [q, w.M(keyOf(q))])), BigInt(w.slot)); if (!p.ok) return false;
    return w.send([...p.refresh.map((q) => core.refreshPortfolio(w.ids.percolator, { dex: w.dex.publicKey, portfolio: q.who === "loser" ? v.pfl : str.pfl, markets: q.markets.map((z) => z.market) })), core.takeover(w.ids.percolator, { dex: w.dex.publicKey, loserPortfolio: v.pfl, takerPortfolio: str.pfl, taker: str.kp.publicKey, markets: p.passed.map((z) => z.market), market: btc, contracts: p.ask })], [str.kp]).ok; };
  w.fault = (method, a) => { if (tripped || method !== "simulateTransaction") return undefined; const m = a[0].message, ks = m.staticAccountKeys;
    if (ks.some((q: any) => q.toBase58() === name) && m.compiledInstructions.some((i: any) => ks[i.programIdIndex].equals(w.ids.percolator) && i.data[0] === 15)) tripped = act(); return undefined; };
  const from = w.lines.length, buffer = w.M(btc).buffer; w.post(f[0], o.to * U); if (o.side) w.post(meme, 93n * U);
  await w.run(k, 3_000_000, () => w.M(btc).markPrice <= o.to * U || w.M(btc).status !== core.STATUS.ACTIVE); await w.run(k, 30_000);
  const lines = w.lines.slice(from), taken = lines.filter((x) => x.includes(" TAKEN OVER ")), of = taken.filter((x) => x.includes(name)).length, r = { ...Object.fromEntries(Object.entries(o).map(([a, b]) => [a, String(b)])), tripped, takeoversOfHim: of, takeoversOfOthers: taken.length - of, left: Number(w.P(v).capital + w.P(v).totalLockedMm) / 1e6, closed: lines.filter((x) => x.includes("LIQUIDATE") && x.includes(name.slice(0, 6))).length, bufferPaid: Number(buffer - w.M(btc).buffer) / 1e6, btc: w.M(btc).statusName };
  c.diagnostic(JSON.stringify(r)); assert.equal(w.conserved(), 0n); assert.equal(tripped, true, "the transaction in between did not happen"); assert.equal(r.closed, 0, "he went broke"); assert.ok(of > 10, `he was taken over ${of} times`); assert.ok(r.left > 0, "nothing is left to him"); assert.equal(r.bufferPaid, 0, "the buffer of BTC paid"); assert.equal(r.btc, "Active");
}
const whale = { money: 4_060n, units: 360n * U, to: 86n, crowd: 12, takers: 2 };
for (const trip of ["own", "user", "gift"] as const) T(`${{ own: "he moves on our market", user: "he moves on a launched market", gift: "a stranger pays into his portfolio" }[trip]} while we take him over, among twelve small ones: he is served in the next round`, (c) => fall(c, { ...whale, trip }));
T("a stranger takes a piece of him over just before us, with 300 small ones on BTC in trouble at the same time", (c) => fall(c, { ...whale, crowd: 300, cents: 111n, takers: 6, trip: "stranger" }));
T("300 with $10 on BTC and $2,000 in markets of their own, short there by more than he is on BTC: he comes first all the same", (c) => fall(c, { ...whale, crowd: 300, side: 2_000n, takers: 6, trip: "gift" }));

T("GAIN the keeper starts again in a fall and finds him broke on BTC with a gain on ETH that covers it; whoever owes that gain changes his list of markets just before our transaction: the program closes nobody whose gain can be paid, he keeps his positions", async (c) => {
  const w = new World(), f = ["BTC", "ETH", "SOL"].map((x) => w.feed(x, 100n * U)), l = f.map((x) => w.launch(x)), own = [0, 1].map(() => w.taker(50_000n * U)), k = w.keeper({ official: Object.fromEntries(l.map((x) => [x.feed.name, x])), takers: keys(own) }); await w.run(k, 20_000); for (const x of l) w.buffer(x.market, 1_000n * U);
  const maker = w.trader(1_000_000n * U), v = w.trader(1_500n * U), owes = w.trader(3_000n * U), V = v.pfl.toBase58().slice(0, 6); w.trade(l[0].market, v, maker, 90n * U); w.trade(l[1].market, v, owes, 45n * U); w.trade(l[2].market, owes, maker, U / 50n); await w.run(k, 60_000);
  // the keeper stands still while others move both prices
  w.post(f[0], 82n * U); w.post(f[1], 120n * U); for (let i = 0; i < 900 && (w.M(l[0].market).markPrice > 82n * U || w.M(l[1].market).markPrice < 120n * U); i++) { w.pass(800); if (i % 20 === 0) for (const x of f) w.post(x, x.price); w.must(l.slice(0, 2).map((x) => crankIx(w, x))); }
  const state = check(w.P(v), new Map(l.map((x) => [x.market.toBase58(), w.M(x.market)])), BigInt(w.slot)); assert.equal(state.state, "broke", "the case"); assert.equal(state.gains.length, 1);
  let trips = 0; const his = v.pfl.toBuffer(), other = owes.pfl.toBuffer(); w.fault = (m, a) => { if (!trips && m === "sendTransaction") { const raw = Buffer.from(a[0]); if (raw.includes(his) && raw.includes(other) && w.send(w.tradeIxs(l[2].market, maker, owes, U / 50n), [maker.kp, owes.kp]).ok) trips++; } return undefined; };
  const from = w.lines.length, at0 = w.landed.length; await w.run(k, 30_000); const lines = w.lines.slice(from).filter((x) => x.includes(V)), done = w.landed.slice(at0).filter((x) => x.ok && x.ops.some((q) => q === "percolator:12" || q === "percolator:15")); c.diagnostic(JSON.stringify({ trips, closed: done.length, saves: lines.filter((x) => x.includes("owe its gain")).length }));
  assert.equal(trips, 1); assert.equal(done.length, 0, lines.slice(-8).join("\n")); assert.equal(w.P(v).legs.filter((x) => x.rawBasis > 0n).length, 2); assert.equal(w.M(l[0].market).buffer, 1_000n * U); assert.equal(w.conserved(), 0n);
});
T("FLOOD six strangers whose gains on SOL need the refreshes of 64 losers each, $208 in all, on a gateway of 2 requests a second: a round stays small, he is served as before", async (c) => {
  const w = new World(), f = ["BTC", "ETH", "SOL"].map((x) => w.feed(x, 100n * U)), l = f.map((x) => w.launch(x)), own = Array.from({ length: 6 }, () => w.taker(50_000n * U)), unit = U / 100n;
  const k = w.keeper({ official: Object.fromEntries(l.map((x) => [x.feed.name, x])), takers: own.map((t) => t.pfl) }); await w.run(k, 20_000); for (const x of l) w.buffer(x.market, 1_000n * U);
  const btc = l[0].market, sol = l[2].market, maker = w.trader(1_000_000n * U), v = w.trader(4_060n * U); w.trade(btc, v, maker, 360n * U);
  for (let h = 0; h < 6; h++) { const n = unit * 64n, long = (n * 14n) / 10n, t = w.trader(((n + long) * 10_100n) / 1_000n); for (let i = 0; i < 64; i++) w.trade(sol, w.trader(unit * 30n), t, unit); w.trade(btc, t, maker, long); }
  await w.run(k, 90_000); let tokens = 20, at = w.ms, last = w.calls.length, most = 0, held = 0; const from = w.lines.length, buffer = w.M(btc).buffer, all = last;
  w.fault = () => { tokens = Math.min(20, tokens + (w.ms - at) / 500); at = w.ms; if (tokens < 1) throw new Error("429 Too Many Requests"); tokens--; return undefined; };
  w.post(f[0], 86n * U); w.post(f[2], 86n * U); await w.run(k, 3_000_000, () => { most = Math.max(most, w.calls.length - last); last = w.calls.length; held = Math.max(held, k.liquidator.stats.held); return w.M(btc).markPrice <= 86n * U; }); w.fault = () => undefined; await w.run(k, 30_000);
  const his = w.lines.slice(from).filter((x) => x.includes(" TAKEN OVER ") && x.includes(v.pfl.toBase58())).length; c.diagnostic(JSON.stringify({ most, held, requests: last - all, his, buffer: String(buffer - w.M(btc).buffer) }));
  assert.equal(held, 6, "their gains keep them"); assert.ok(most <= 50, `${most} requests in one round`); assert.ok(last - all < 2_000, `${last - all} requests`); assert.ok(his > 60, `${his} takeovers`); assert.equal(w.M(btc).buffer, buffer); assert.ok(w.P(v).capital + w.P(v).totalLockedMm > 180n * U);
});

const rnd = (seed: number) => { let x = (seed * 2_654_435_761) >>> 0 || 1; return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 4_294_967_296; }; };
/**
 * One random world: a trader with $5,000 to $40,000 of BTC, a larger one whose takeover is refused EVERY time, 10 to 50 small ones on BTC, ETH, SOL and in a market of their own; BTC falls 9 %. At random moments
 * in every fourth world the node refuses everything above two requests a second; between our read, our question and our transaction somebody really does what makes the program refuse (a gift, a piece taken over by a stranger, a small position closed), users' cranks are refused, reads fail.
 * Checked in every round, not only at the end:
 *   1, 2  is he below his margin in the read of this round, and no takeover of his is on its way, then he is asked for in this round, and nobody smaller gets a transaction of his own before him
 *   2     nobody smaller gets the portfolio of his plan while he is still below his margin and was not served, or refused twice, in this round. When he shared a transaction (a node that refuses a quarter of our requests), he is asked
 *         again in the next round instead; with one shared transaction in a round at the latest in the one after that
 *   3     users' markets get no more than their places
 *   4     the one who is always refused keeps nobody out
 *   5     a round fails only when the first request failed twice
 */
async function world(c: TestContext, seed: number): Promise<void> {
  const r = rnd(seed), int = (a: number, b: number) => a + Math.floor(r() * (b - a + 1)), w = new World(), f = ["BTC", "ETH", "SOL"].map((x) => w.feed(x, 100n * U)), l = f.map((x) => w.launch(x)), own = Array.from({ length: int(1, 4) }, () => w.taker(100_000n * U)), user = [0, 1].map(() => w.taker(50_000n * U));
  const k = w.keeper({ official: Object.fromEntries(l.map((x) => [x.feed.name, x])), takers: keys(own), userTakers: keys(user) }); await w.run(k, 20_000); for (const x of l) w.buffer(x.market, 1_000n * U);
  const btc = l[0].market, maker = w.trader(5_000_000n * U), other = w.trader(1_000_000n * U), meme = w.feed("MEME", 100n * U), y = w.launch(f[2]), z = w.launch(meme, { terms: tight }); await w.run(k, 60_000, () => [y, z].every((q) => w.M(q.market).markPrice > 0n));
  const cents = (x: number) => BigInt(Math.round(x * 100)) * 10_000n, usd = int(5_000, 40_000), v = w.trader(cents(usd * (0.104 + r() * 0.012))), big = w.trader(cents(usd * 2 * 0.121)), name = v.pfl.toBase58(), never = big.pfl.toBase58(), str = w.trader(200_000n * U);
  w.trade(btc, v, maker, (BigInt(usd) * U) / 100n); w.trade(y.market, v, other, U / 50n); w.trade(btc, big, maker, (BigInt(usd * 2) * U) / 100n);
  for (let i = int(10, 50); i > 0; i--) { const d = int(1, 10) * 10, side = r() < 0.4, on = r() < 0.7 ? l[0] : l[int(1, 2)], t = w.trader(cents(d * (0.102 + r() * 0.012) + (side ? 5.03 : 0))); if (side) w.trade(z.market, t, other, U / 10n); w.trade(on.market, t, maker, (BigInt(d) * U) / 100n); }
  await w.run(k, 60_000);
  const act = (): void => { const x = r(); if (x < 0.4) return w.deposit(v.pfl, BigInt(int(1, 5)) * U); if (x < 0.6) return void w.send(w.tradeIxs(y.market, ...(w.P(v).legs.some((q) => q.market.equals(y.market)) ? [other, v] as const : [v, other] as const), U / 50n), [v.kp, other.kp]);
    const L = w.P(v), S = w.P(str), p = planTakeover(L, btc.toBase58(), S, new Map([...new Set([...L.legs, ...S.legs].map(mkt))].map((q) => [q, w.M(keyOf(q))])), BigInt(w.slot)); if (!p.ok) return;
    w.send([...p.refresh.map((q) => core.refreshPortfolio(w.ids.percolator, { dex: w.dex.publicKey, portfolio: q.who === "loser" ? v.pfl : str.pfl, markets: q.markets.map((g) => g.market) })), core.takeover(w.ids.percolator, { dex: w.dex.publicKey, loserPortfolio: v.pfl, takerPortfolio: str.pfl, taker: str.kp.publicKey, markets: p.passed.map((g) => g.market), market: btc, contracts: p.ask })], [str.kp]); };
  // what the keeper asks and sends in one round, in its order
  type Ev = { who: string; on: string; what: "ask" | "no" | "send" | /** the node did not take the question */ "429"; /** is he below his margin at this moment? */ low: boolean; /** with others in one transaction */ shared: boolean; /** the first of it: one for each transaction */ first: boolean }; let evs: Ev[] = [], bad = false, fronts = 0, frontFails = 0, dead = 0, acts = 0, refusals = 0, rounds = 0; const clock = CLOCK.toBase58();
  const take = (keysOf: PublicKey[], ixs: { programIdIndex: number; accountKeyIndexes: number[]; data: Uint8Array }[]) => { const l = ixs.filter((q) => keysOf[q.programIdIndex].equals(w.ids.percolator) && q.data[0] === 15); return l.map((i, n) => ({ first: n === 0, who: keysOf[i.accountKeyIndexes[1]].toBase58(), on: keysOf[i.accountKeyIndexes[2]].toBase58(), shared: l.length > 1 })); };
  const low = () => check(w.P(v), new Map(w.P(v).legs.map((q) => [mkt(q), w.M(q.market)])), BigInt(w.slot) + 1n).risk.some((q) => q.market === btc.toBase58());
  const poor = seed % 4 === 3; let tokens = 20, at = w.ms;
  w.fault = (method, a) => {
    if (poor) { tokens = Math.min(20, tokens + (w.ms - at) / 500); at = w.ms; if (tokens < 1) { if (method === "getMultipleAccounts" && a[0][0].toBase58() === clock) { if (fronts++ === 0) evs = []; if (++frontFails === 2) dead++; } if (method === "simulateTransaction") for (const t of take(a[0].message.staticAccountKeys, a[0].message.compiledInstructions)) evs.push({ ...t, what: "429", low: low() }); throw new Error("429 Too Many Requests"); } tokens--; }
    if (method === "getMultipleAccounts") {
      const front = a[0][0].toBase58() === clock; if (front && fronts++ === 0) { evs = []; const held = k.outbox.open().some((q) => q.victim === name && q.err === null); bad = !held && low(); }
      if (r() < 0.12) { if (front && ++frontFails === 2) dead++; throw new Error("429 Too Many Requests"); } return undefined;
    }
    if (method === "simulateTransaction") {
      const m = a[0].message, all = take(m.staticAccountKeys, m.compiledInstructions); if (!all.length) return undefined; const l0 = low(); for (const t of all) evs.push({ ...t, what: "ask", low: l0 }); const has = (x: string) => all.find((t) => t.who === x);
      if (has(never)) { evs.push({ ...has(never)!, what: "no", low: l0 }); const n = m.compiledInstructions.findIndex((i: any) => m.staticAccountKeys[i.programIdIndex].equals(w.ids.percolator) && i.data[0] === 15 && m.staticAccountKeys[i.accountKeyIndexes[1]].toBase58() === never); return { context: { slot: w.slot }, value: { err: { InstructionError: [n, { Custom: 116 }] }, logs: [] } }; }
      if (has(name) && r() < 0.35) { acts++; act(); } const x = w.svm.simulateTransaction({ messageBytes: new Uint8Array(m.serialize()), signatures: { [w.keeperKey.publicKey.toBase58()]: new Uint8Array(64) } }); if (typeof x.err === "function" && x.err() && (all.length === 1 || has(name))) { evs.push({ ...(has(name) ?? all[0]), what: "no", low: low() }); if (has(name)) refusals++; } return undefined;
    }
    if (method === "sendTransaction") { const m = Transaction.from(a[0]).compileMessage(), t = take(m.accountKeys, m.instructions.map((q) => ({ programIdIndex: q.programIdIndex, accountKeyIndexes: q.accounts, data: bs58.decode(q.data) }))); if (t.length) { const l0 = low(); for (const q of t) evs.push({ ...q, what: "send", low: l0 }); if (t.some((q) => q.who === name) && r() < 0.15) { acts++; act(); } } else if (m.accountKeys.some((q) => q.equals(z.market)) && r() < 0.3) throw new Error("Transaction simulation failed: Error processing Instruction 1: custom program error: 0x6a"); }
    return undefined;
  };
  const small = (x: string) => x !== name && x !== never, users = new Set(user.map((q) => q.pfl.toBase58())); let served = 0, missed = 0, crowdedRounds = 0; const from = w.lines.length, buffer = w.M(btc).buffer; w.post(f[0], 91n * U); w.post(meme, 98n * U);
  await w.run(k, 3_000_000, () => {
    rounds++; const failed = frontFails >= 2; fronts = frontFails = 0; const mine = evs.filter((q) => !users.has(q.on)), say = () => `seed ${seed}, round ${rounds}: ${JSON.stringify(mine.map((q) => [q.who === name ? "HE" : q.who === never ? "NEVER" : q.who.slice(0, 4), q.what, q.on.slice(0, 4)]))}\n${k.liquidator.risk.get(name)?.why}`;
    if (k.chain.left < Infinity) crowdedRounds++; if (bad && !failed) { const at = mine.findIndex((q) => q.who === name), first = mine.findIndex((q) => small(q.who) && !q.shared && !mine.some((e) => e.who === q.who && e.shared)); missed = at < 0 && !(poor && k.outbox.open().some((q) => q.victim === name)) /* signed, and the node refused to take it: it is sent again */ ? missed + 1 : 0; assert.ok(missed <= (k.chain.left < Infinity ? 1 : 0), `he was not asked for; ${say()}`); assert.ok(first < 0 || (at >= 0 && at < first) || k.chain.left < Infinity || poor /* (questions that the node refused are not in the list) */, `somebody smaller came first; ${say()}`); }
    mine.forEach((q, n) => { if (q.what !== "send" || !small(q.who) || !bad || failed || !q.low) return; /* a gift or a stranger brought him back */ const before = mine.slice(0, n), on = before.filter((e) => e.who === name).at(-1)?.on; if (on === q.on && !before.some((e) => e.who === name && e.shared) && k.liquidator.risk.get(name)?.why !== "the program refused it beside others" /* the shared transaction of those who were refused before, with nobody but him in it */) assert.ok(before.some((e) => e.who === name && e.what === "send") || before.filter((e) => e.who === name && (e.what === "no" || e.what === "429")).length === 2, `the portfolio of his plan went to somebody smaller; ${say()}`); });
    served += mine.some((q) => q.who === name && q.what === "send") ? 1 : 0; assert.ok(evs.filter((q) => users.has(q.on) && q.what === "send" && q.first).length <= 3, "transactions for users' markets"); assert.ok(mine.filter((q) => q.what === "send" && q.first && k.outbox.recs.some((e) => e.victim === q.who)).length <= 12 + 10, "transactions for ours"); bad = false; return w.M(btc).markPrice <= 91n * U || w.M(btc).status !== core.STATUS.ACTIVE;
  });
  w.fault = () => undefined; const lines = w.lines.slice(from), out = { seed, usd, crowd: w.traders.length, portfolios: own.length, rounds, acts, refusals, served, crowdedRounds, closedHim: lines.filter((x) => x.includes("LIQUIDATE") && x.includes(name.slice(0, 6))).length, bufferPaid: Number(buffer - w.M(btc).buffer) / 1e6, btc: w.M(btc).statusName, roundsFailed: k.stats.failed, firstRequestFailedTwice: dead, users: lines.filter((x) => x.includes(" TAKEN OVER ") && !/TAKEN OVER (BTC|ETH|SOL) /.test(x)).length };
  c.diagnostic(JSON.stringify(out)); assert.equal(w.conserved(), 0n); assert.equal(out.closedHim, 0, "he was closed"); assert.equal(out.btc, "Active"); assert.ok(served > 5, `served ${served} times`); assert.ok(!poor || crowdedRounds > rounds / 4, `${crowdedRounds} rounds on a crowded node`); assert.ok(acts > 3, "the case: nobody interfered"); assert.equal(out.roundsFailed, dead); assert.ok(out.bufferPaid < 1, `the buffer paid ${out.bufferPaid}`);
}
const WORLDS = Number(process.env.WORLDS ?? 12), FROM = Number(process.env.WORLD_FROM ?? 1), GROUPS = 4;
for (let g = 0; g < GROUPS; g++) T(`RANDOM${g} random crowds AND random refusals, failed reads and one who is refused every time: the five rules hold in every round`, async (c) => { for (let s = FROM + g; s < FROM + WORLDS; s += GROUPS) await world(c, s); });
