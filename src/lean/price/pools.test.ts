/** What a picture says, on real mainnet accounts (__fixtures__: pools-user of 23 Dec with Jupiter's price then, pools-depth of 26 Dec with all their steps) and on made ones. */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { inflateSync } from "node:zlib";
import { Keypair, PublicKey } from "@solana/web3.js";
import { SOL_MINT, SOL_USD_LEG, USDC_MINT } from "../pushfeed/user-policy.ts";
import type { PoolLeg } from "../pushfeed/policy.ts";
import { BAND, evenLiquidity, More, one, Plan, PROGRAMS, says, type Curve, type MarketCfg, type Says, type Tick } from "./pools.ts";
import { coin } from "./testkit.ts";
import type { Account } from "./nodes.ts";

type Raw = { address: string; owner: string; data: string };
interface Fx { leg: PoolLeg; account: Raw; vaultA: Raw; vaultB: Raw; jupiterUsd: number }
interface Deep { dex: string; pool: string; account: string; vaults: [string, string]; ticks: Record<string, string | null>; counted: [number, number] }
const load = (n: string) => JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "__fixtures__", `${n}.json`), "utf8")), FIX = load("pools-user"), DEEP = load("pools-depth") as Record<string, Deep>;
const NAMES = Object.keys(FIX).filter((k) => FIX[k].leg && FIX[k].leg.dex !== "meteora-dlmm"), fx = (n: string): Fx => FIX[n], acc = (r: Raw): Account => ({ owner: r.owner, data: Buffer.from(r.data, "base64") }), near = (a: number, b: number, by = 1e-9) => assert.ok(Math.abs(a / b - 1) <= by, `${a} is not ${b}`);
type World = Map<string, Account | null>;
const chain = (): World => new Map([...NAMES.flatMap((n) => [fx(n).account, fx(n).vaultA, fx(n).vaultB]), FIX.solUsdPool as Raw, FIX.pumpswapGlobal as Raw].map((r) => [r.address, acc(r)]));
const market = (...pools: PoolLeg[]): MarketCfg => ({ id: "x", pools, quote: SOL_USD_LEG as unknown as PoolLeg, maxSpreadBps: 200, dexVol24hUsd: 0 });
/** as the engine asks: what is missing is asked for once more, of the same moment */
const ask = (m: MarketCfg, w: World, deep = false, plan = new Plan()): Says | undefined => { for (let i = 0; i < 4; i++) try { return says(m, new Map(plan.keys(m, deep).map((k) => [k, w.get(k) ?? null])), plan, deep); } catch (e) { if (!(e instanceof More)) throw e; } return undefined; };
const changed = (w: World, k: string, f: (d: Buffer) => void) => { const a = w.get(k)!, data = Buffer.from(a.data); f(data); return new Map(w).set(k, { ...a, data }); };

const MINTS: Record<string, [number, number]> = { "raydium-amm-v4": [400, 432], "raydium-clmm": [73, 105], pumpswap: [43, 75], "meteora-damm-v2": [168, 200] };
const CLOSE: Record<string, (d: Buffer) => void> = { "raydium-amm-v4": (d) => { d.writeBigUInt64LE(2n, 0); }, "raydium-clmm": (d) => { d[389] = 16; }, "meteora-damm-v2": (d) => { d[481] = 1; } };
for (const n of NAMES) test(`${n}: within 2 % of Jupiter's price then; another owner, size, token, mint order or decimals, a closed pool and a missing account say nothing`, () => {
  const { leg, account, jupiterUsd } = fx(n), m = market(leg), w = chain(), say = (x: World) => ask(m, x)?.px, at = account.address; near(say(w)!, jupiterUsd, 0.02);
  assert.equal(say(new Map(w).set(at, { ...w.get(at)!, owner: PROGRAMS["orca-whirlpool"]! })), undefined); assert.equal(say(new Map(w).set(at, { ...w.get(at)!, data: w.get(at)!.data.subarray(0, 200) })), undefined); assert.equal(say(new Map(w).set(at, null)), undefined);
  assert.equal(ask(market({ ...leg, baseMint: Keypair.generate().publicKey.toBase58() }), w), undefined); const [a, b] = MINTS[leg.dex]!;
  if (!["raydium-clmm", "meteora-damm-v2"].includes(leg.dex)) for (const v of [fx(n).vaultA, fx(n).vaultB]) { assert.equal(say(new Map(w).set(v.address, null)), undefined); assert.equal(say(new Map(w).set(v.address, coin(Keypair.generate().publicKey, 5n))), undefined); }
  const turned = changed(w, at, (d) => { const x = Buffer.from(d.subarray(a, a + 32)); d.copy(d, a, b, b + 32); x.copy(d, b); }); assert.notEqual(say(turned), say(w)); assert.equal(ask(m, turned, true), undefined, "its vaults hold the other token");
  if (leg.quoteMint === SOL_MINT) assert.equal(say(new Map(w).set(SOL_USD_LEG.pool, null)), undefined, "no SOL price");
  if (CLOSE[leg.dex]) assert.equal(say(changed(w, at, CLOSE[leg.dex]!)), undefined); if (leg.dex !== "raydium-amm-v4") assert.equal(say(changed(w, at, (d) => { d[0]! ^= 1; })), undefined, "not marked as such a pool");
  if (["raydium-amm-v4", "raydium-clmm"].includes(leg.dex)) assert.equal(ask(market({ ...leg, baseDecimals: leg.baseDecimals + 1 }), w), undefined);
});
test("PumpSwap: halted for all pools = nothing; the signed virtual reserve is part of the price and not of the depth", () => {
  const n = "pumpswap_virtual_sol", m = market(fx(n).leg), w = chain(), g = (FIX.pumpswapGlobal as Raw).address, at = fx(n).account.address, px = ask(m, w)!.px!; assert.equal(ask(m, changed(w, g, (d) => { d[56]! |= 0b1000; })), undefined);
  const sol = Number(acc(fx(n).vaultB).data.readBigUInt64LE(64)), virtual = Number(BigInt.asIntN(128, acc(fx(n).account).data.readBigUInt64LE(245))); assert.ok(virtual !== 0); near(ask(m, changed(w, at, (d) => { d.fill(0, 245, 261); }))!.px! / px, sol / (sol + virtual)); assert.ok(ask(m, w, true)!.depth <= 2 * (sol / 1e9) * FIX.solUsd * 1.001);
});
test("CPMM: what is owed to the protocol, the fund and the creator is not the pool's; the fee is read from its settings", () => {
  const F = load("pools"), pool = F.cpmm_jup_wsol as Raw, w: World = new Map([pool, F.cpmm_vault0, F.cpmm_vault1, FIX.solUsdPool].map((r: Raw) => [r.address, acc(r)])), d = acc(pool).data, pk = (o: number) => new PublicKey(d.subarray(o, o + 32)).toBase58(), solFirst = pk(168) === SOL_MINT, leg: PoolLeg = { dex: "raydium-cpmm", pool: pool.address, baseMint: pk(solFirst ? 200 : 168), quoteMint: SOL_MINT, baseDecimals: d[solFirst ? 332 : 331]!, quoteDecimals: 9 };
  const px = ask(market(leg), w)!.px!, half = w.get(pk(72))!.data.readBigUInt64LE(64) / 2n; for (const o of [341, 357, 397]) near(ask(market(leg), changed(w, pool.address, (x) => { x.writeBigUInt64LE(x.readBigUInt64LE(o) + half, o); }))!.px! / px, solFirst ? 0.5 : 2, 0.01);
  assert.equal(ask(market(leg), w, true), undefined, "without the settings no depth"); const cfg = Buffer.alloc(236); cfg.writeBigUInt64LE(2_500n, 12); assert.equal(ask(market(leg), new Map(w).set(pk(8), { owner: PROGRAMS["raydium-cpmm"]!, data: cfg }), true)!.feeBp, 25);
});
/** a real pool with all its steps, asked for as a user's token is */
const real = (n: string, change = (_: World) => {}) => {
  const r = DEEP[n]!, d = inflateSync(Buffer.from(r.account, "base64")), program = PROGRAMS[r.dex]!, o = { "raydium-clmm": [73, 105, 137, 169], "orca-whirlpool": [101, 181, 133, 213], "meteora-damm-v2": [168, 200, 232, 264] }[r.dex]!, pk = (x: number) => new PublicKey(d.subarray(x, x + 32)).toBase58(), [a, b, va, vb] = o.map(pk) as [string, string, string, string], quoteB = b === USDC_MINT || b === SOL_MINT, dec = (k: string) => (k === SOL_MINT ? 9 : 6);
  const w: World = new Map<string, Account | null>([[r.pool, { owner: program, data: d }], [va, coin(a, BigInt(r.vaults[0]))], [vb, coin(b, BigInt(r.vaults[1]))], [SOL_USD_LEG.pool, acc(FIX.solUsdPool)], ...Object.entries(r.ticks).map(([k, x]) => [k, x ? { owner: program, data: inflateSync(Buffer.from(x, "base64")) } : null] as const)]);
  if (r.dex === "raydium-clmm") { const c = Buffer.alloc(117); c.writeUInt32LE(2_500, 47); w.set(pk(9), { owner: program, data: c }); } change(w); const ray = r.dex === "raydium-clmm", leg: PoolLeg = { dex: r.dex as PoolLeg["dex"], pool: r.pool, baseMint: quoteB ? a : b, quoteMint: quoteB ? b : a, baseDecimals: ray ? d[quoteB ? 233 : 234]! : dec(quoteB ? a : b), quoteDecimals: ray ? d[quoteB ? 234 : 233]! : dec(quoteB ? b : a) };
  return { r, m: market(leg), w, leg, usd: leg.quoteMint === SOL_MINT ? FIX.solUsd as number : 1, quote: r.counted[quoteB ? 1 : 0]! / 10 ** dec(quoteB ? b : a) };
};
for (const n of Object.keys(DEEP)) test(`${n}: what counts of a real pool is twice the smaller side that lies within a quarter of its price; without one account with steps there is no more of it`, () => {
  const { r, m, w, usd, quote } = real(n), s = ask(m, w, true)!; console.log(`${n}: $${Math.round(s.depth)} counted, fee ${s.feeBp} bp`); assert.ok(s.depth > 0 && s.depth <= 2 * quote * usd * (1 + 1e-6), `${s.depth} of ${2 * quote * usd}`); near(ask(m, w)!.px!, s.px!);
  for (const k of Object.keys(r.ticks)) { const x = ask(m, new Map(w).set(k, null), true); assert.ok(!x || x.px === s.px, k); }
  const other = Object.keys(r.ticks)[0]; if (other) { assert.equal(ask(m, new Map(w).set(other, { owner: PROGRAMS[r.dex]!, data: Buffer.alloc(10_240) }), true), undefined, "steps that cannot be read"); }
});
const at = (price: number, liquidity: number, now = Math.floor(Math.log(price) / Math.log(1.0001))): Curve => ({ liquidity, root: Math.sqrt(price), now, every: 1 });
/** the quote to pay to move a pool to `to`, and the token bought (up), or the other way round */
const cost = (s: Curve, ticks: Tick[], to: number) => { let l = s.liquidity, r = s.root, q = 0, b = 0; const up = to > r, rs = ticks.filter(([t]) => (up ? t > s.now : t <= s.now)).sort((x, y) => (up ? x[0] - y[0] : y[0] - x[0])); for (const [t, net] of [...rs, [Math.log(to ** 2) / Math.log(1.0001), 0] as Tick]) { const n = 1.0001 ** (t / 2), e = up ? Math.min(n, to) : Math.max(n, to); q += l * Math.abs(e - r); b += l * Math.abs(1 / r - 1 / e); r = e; if (e === to) break; l += up ? net : -net; } return { q, b }; };
test("whatever the steps: to move the price by any distance up to a quarter costs at least as much as in the ordinary pool it counts as, both ways, and for one distance no more (400 random pools)", () => {
  let x = 7; const rnd = () => ((x = (x * 48_271) % 2_147_483_647) / 2_147_483_647);
  for (let i = 0; i < 400; i++) {
    const p = Math.exp(rnd() * 20 - 10), now = Math.floor(Math.log(p) / Math.log(1.0001)), pos = Array.from({ length: 1 + Math.floor(rnd() * 8) }, () => ({ lo: now - Math.floor(rnd() ** 3 * 6_000), hi: now + 1 + Math.floor(rnd() ** 3 * 6_000), l: 1e6 + rnd() * 1e9 })), s = at(p, pos.reduce((a, y) => a + y.l, 0), now), t: Tick[] = pos.flatMap((y): Tick[] => [[y.lo, y.l], [y.hi, -y.l]]), l = evenLiquidity(s, t); let tight = Infinity;
    for (let k = 1; k <= 60; k++) for (const way of [1, -1]) { const to = s.root * BAND ** ((way * k) / 120), c = cost(s, t, to), paid = way > 0 ? c.b / (1 / s.root - 1 / to) : c.q / (s.root - to); assert.ok(paid >= l * (1 - 1e-9), `pool ${i}, ${way * k}: ${paid} < ${l}`); tight = Math.min(tight, paid / l); }
    if (l > 0) assert.ok(tight < 1.3, `pool ${i}: ${tight}`);
  }
});
test("no steps: it counts for what it states; $20 in one step of 0.5 % count for hardly anything; a DAMM v2 range that ends at the price for nothing", () => {
  near(evenLiquidity(at(1, 5e9), []), 5e9); assert.ok(evenLiquidity(at(1.0001 ** 25.5, 4_000e6, 25), [[0, 4_000e6], [50, -4_000e6]]) < 60e6 * 10);
  const w = (from: number, to: number): Curve => ({ liquidity: 1e9, root: 1, now: 0, from, to }), l = evenLiquidity(w(1 / 1.0025, 1.0025), []); assert.ok(l > 0 && l < 0.03 * 1e9, `${l}`); assert.equal(evenLiquidity(w(1, 2), []), 0);
});
/** a constant-product pool of one token against USDC: `usd` on a side, the token at `px` */
const cpmm = (w: World, base: PublicKey, usd: number, px: number, dec = 6): PoolLeg => {
  const d = Buffer.alloc(637), [pool, a, b, cfg] = Array.from({ length: 4 }, () => Keypair.generate().publicKey) as [PublicKey, PublicKey, PublicKey, PublicKey], program = PROGRAMS["raydium-cpmm"]!; Buffer.from([247, 237, 227, 245, 215, 195, 222, 70]).copy(d);
  for (const [k, o] of [[cfg, 8], [a, 72], [b, 104], [base, 168], [new PublicKey(USDC_MINT), 200]] as const) k.toBuffer().copy(d, o); d[331] = dec; d[332] = 6; const c = Buffer.alloc(236); c.writeBigUInt64LE(2_500n, 12);
  for (const [k, v] of [[pool, { owner: program, data: d }], [cfg, { owner: program, data: c }], [a, coin(base, BigInt(Math.round((usd / px) * 10 ** dec)))], [b, coin(USDC_MINT, BigInt(Math.round(usd * 1e6)))]] as const) w.set(k.toBase58(), v);
  return { dex: "raydium-cpmm", pool: pool.toBase58(), baseMint: base.toBase58(), quoteMint: USDC_MINT, baseDecimals: dec, quoteDecimals: 6 };
};
/** the ways a pool can be dead: its account and its two vaults still read as they should */
const DEAD: Record<string, (w: World, l: PoolLeg) => World> = {
  "switched off": (w, l) => changed(w, l.pool, (d) => { d[329] = 4; }),
  empty: (w, l) => [72, 104].reduce((x, o) => changed(x, new PublicKey(w.get(l.pool)!.data.subarray(o, o + 32)).toBase58(), (d) => { d.writeBigUInt64LE(0n, 64); }), w),
};
for (const [how, kill] of Object.entries(DEAD)) test(`one of three pools ${how}: the two others go on when they agree, and it counts with $0; two of three, one of two or one of one: nothing`, () => {
  const w: World = new Map(), t = Keypair.generate().publicKey, [a, b, c] = [cpmm(w, t, 100_000, 1), cpmm(w, t, 60_000, 1.01), cpmm(w, t, 30_000, 1.005)] as [PoolLeg, PoolLeg, PoolLeg], full = ask(market(a, b, c), w, true)!; near(full.px!, 1.005); near(full.depth, 180_000);
  for (const deep of [false, true]) {
    near(ask(market(a, b, c), kill(w, c), deep)!.px!, 1.005); near(ask(market(a, b, c), kill(w, a), deep)!.px!, 1.0075); near(ask(market(a, b, c), kill(w, b), deep)!.px!, 1.0025);
    assert.equal(ask(market(a, b, c), kill(kill(w, a), b), deep), undefined, "one alone does not speak for three"); assert.equal(ask(market(a, b), kill(w, b), deep), undefined, "nor for two"); assert.equal(ask(market(a), kill(w, a), deep), undefined);
    const far = cpmm(w, t, 60_000, 1.05); assert.ok(ask(market(a, far, c), w, deep)!.px, "three alive: the middle one"); assert.equal(ask(market(a, far, c), kill(w, c), deep)?.px, undefined, "the two that are left do not agree");
  }
  for (const [x, left] of [[a, 60_000], [b, 60_000], [c, 120_000]] as const) { const s = ask(market(a, b, c), kill(w, x), true)!, others = [a, b, c].filter((y) => y !== x).map((y) => ask(market(y), w, true)!.depth); near(s.depth, Math.min(...others)); assert.ok(Math.abs(s.depth / left - 1) < 0.02, `$${s.depth}`); near(s.share, Math.min(...others) / (others[0]! + others[1]!)); assert.ok(s.depth <= full.depth && s.feeBp === 25); }
});
test("one of three pools that cannot be read is not a dead one: away, of another program, of another token, too short, with a vault away, not its own or frozen: nothing", () => {
  const w: World = new Map(), t = Keypair.generate().publicKey, legs = [cpmm(w, t, 100_000, 1), cpmm(w, t, 60_000, 1), cpmm(w, t, 30_000, 1)] as [PoolLeg, PoolLeg, PoolLeg], m = market(...legs), k = legs[2].pool, p = w.get(k)!, vault = new PublicKey(p.data.subarray(72, 104)).toBase58(); assert.ok(ask(m, w)!.px);
  const wrong: World[] = [new Map(w).set(k, null), new Map(w).set(k, { ...p, owner: PROGRAMS["orca-whirlpool"]! }), new Map(w).set(k, { ...p, data: p.data.subarray(0, 600) }), changed(w, k, (d) => { d[0]! ^= 1; }), changed(w, k, (d) => { d[331] = 9; }), changed(w, k, (d) => { Keypair.generate().publicKey.toBuffer().copy(d, 168); }), new Map(w).set(vault, null), new Map(w).set(vault, coin(Keypair.generate().publicKey, 5n)), changed(w, vault, (d) => { d[108] = 2; })];
  for (const [i, x] of wrong.entries()) for (const deep of [false, true]) assert.equal(ask(m, x, deep), undefined, `${i}`);
  assert.equal(ask(m, changed(changed(w, k, (d) => { d[331] = 9; }), k, (d) => { d[329] = 4; })), undefined, "switched off, but not the pool it should be");
});
test("one of three is a real pool without liquidity at its price: dead. A Raydium v4 pool with an order book: not known, so nothing", () => {
  const two = (w: World, leg: PoolLeg, px: number) => [0, 1].map(() => cpmm(w, new PublicKey(leg.baseMint), 50_000, px, leg.baseDecimals)), AT: Record<string, number> = { "raydium-clmm": 237, "orca-whirlpool": 49, "meteora-damm-v2": 360 };
  for (const n of Object.keys(DEEP)) {
    const { w, leg, m } = real(n), px = ask(m, w)!.px!, all = market(leg, ...two(w, leg, px)), dry = changed(w, leg.pool, (d) => { const o = AT[leg.dex]!; d.fill(0, o, o + 16); });
    assert.equal(ask(m, dry), undefined, n); for (const deep of [false, true]) near(ask(all, dry, deep)!.px!, px, 1e-3);
  }
  const { leg, account } = fx("v4_wif_sol"), w = chain(), m = market(leg, ...two(w, leg, ask(market(leg), w)!.px!)); assert.ok(ask(m, w)!.px); assert.equal(ask(m, changed(w, account.address, (d) => { d.writeBigUInt64LE(1n, 0); })), undefined);
});
test("one pool: its price. Two: their mean when they agree. Three: the middle one", () => { assert.equal(one([5], 0), 5); assert.equal(one([100, 102], 200), 101); assert.equal(one([100, 102.1], 200), undefined); assert.equal(one([1, 100, 5_000], 200), 100); assert.equal(one([], 200), undefined); });
