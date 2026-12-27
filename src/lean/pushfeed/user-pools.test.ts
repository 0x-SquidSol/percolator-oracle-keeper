/** The pool layouts user-token feeds add, against real mainnet account bytes (__fixtures__/pools-user.json, one moment, with Jupiter's price then), and the liquidity floor. */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { Keypair, PublicKey, type AccountInfo } from "@solana/web3.js";
import { jcs, loadPolicy, policyHashOf, validatePolicy, type PoolLeg } from "./policy.ts";
import { expandUserPolicy, memoText, SOL_USD_LEG, USDC_MINT, type FeedEvent } from "./user-policy.ts";
import { SourceHub, LIQUIDITY_FLOOR_USD } from "./sources/index.ts";
import { budgetedPoolReader, PoolReader, poolSource, poolSpot, legKey, DEXES, PUMPSWAP_GLOBAL, PUMPSWAP_PROGRAM, WHIRLPOOL_PROGRAM, decodeTokenAccount, type PoolConn, holdMsFor } from "./sources/pool.ts";

type Raw = { address: string; owner: string; data: string };
interface Fx { leg: PoolLeg; account: Raw; vaultA: Raw; vaultB: Raw; jupiterUsd: number }
const FIX = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "__fixtures__", "pools-user.json"), "utf8"));
const NAMES = Object.keys(FIX).filter((k) => FIX[k].leg), fx = (n: string): Fx => FIX[n];
const info = (r: Raw, over: Partial<{ data: Buffer; owner: string }> = {}): AccountInfo<Buffer> => ({ data: over.data ?? Buffer.from(r.data, "base64"), owner: new PublicKey(over.owner ?? r.owner), lamports: 1, executable: false });
const chain = () => {
  const m = new Map<string, AccountInfo<Buffer>>();
  for (const n of NAMES) for (const r of [fx(n).account, fx(n).vaultA, fx(n).vaultB]) m.set(r.address, info(r));
  for (const r of [FIX.solUsdPool, FIX.pumpswapGlobal] as Raw[]) m.set(r.address, info(r));
  return m;
};
const connOf = (m: Map<string, AccountInfo<Buffer>>, calls: number[] = []): PoolConn => ({ async getMultipleAccountsInfo(keys) { calls.push(keys.length); return keys.map((k) => m.get(k.toBase58()) ?? null); } });
const patched = (r: Raw, f: (b: Buffer) => void) => { const d = Buffer.from(r.data, "base64"); f(d); return info(r, { data: d }); };
const sampleOne = async (m: Map<string, AccountInfo<Buffer>>, leg: PoolLeg, floor = false) => (await new PoolReader(connOf(m)).sample([leg], new Set(floor ? [legKey(leg)] : []))).get(legKey(leg));

/** where each layout keeps its two mints, and how it is switched off */
const MINT_AT: Record<string, [number, number]> = { "raydium-amm-v4": [400, 432], "raydium-clmm": [73, 105], pumpswap: [43, 75], "meteora-dlmm": [88, 120], "meteora-damm-v2": [168, 200] };
const DISABLE: Record<string, (b: Buffer) => void> = { "raydium-amm-v4": (b) => { b.writeBigUInt64LE(2n, 0); }, "raydium-clmm": (b) => { b[389] = 16; }, "meteora-dlmm": (b) => { b[82] = 1; }, "meteora-damm-v2": (b) => { b[481] = 1; } };

for (const name of NAMES) test(`${name}: real account priced within 2% of Jupiter; wrong owner, size, mints and swapped mint fields are refused`, async () => {
  const { leg, account, jupiterUsd } = fx(name), m = chain();
  const reader = new PoolReader(connOf(m), () => 0);
  const quoteLeg = leg.quoteMint === USDC_MINT ? undefined : SOL_USD_LEG as unknown as PoolLeg;
  const res = await reader.sample([leg, ...(quoteLeg ? [quoteLeg] : [])], new Set([legKey(leg)]));
  assert.equal(res.get(legKey(leg)), null);
  const view = DEXES[leg.dex].view(Buffer.from(account.data, "base64"));
  const amounts = [fx(name).vaultA, fx(name).vaultB].map((v) => decodeTokenAccount(Buffer.from(v.data, "base64")).amount) as [bigint, bigint];
  const usd = poolSpot(view, leg, amounts) * (quoteLeg ? FIX.solUsd : 1);
  assert.ok(Math.abs(usd / jupiterUsd - 1) < 0.02, `${name} ${usd} vs ${jupiterUsd}`);
  if (leg.dex === "meteora-dlmm") assert.equal(reader.quoteReserve(leg), 0, "what lies at its price is not read, so it counts for nothing"); else assert.ok(reader.quoteReserve(leg)! > 0, "the quote-side vault was read");

  const err = async (acct: AccountInfo<Buffer>, floor = false) => { const c = chain(); c.set(account.address, acct); return (await sampleOne(c, leg, floor))?.message ?? "accepted"; };
  assert.match(await err(info(account, { owner: WHIRLPOOL_PROGRAM })), /not owned by the/);
  assert.match(await err(info(account, { data: Buffer.from(account.data, "base64").subarray(0, 200) })), /not an? /);
  assert.match((await sampleOne(chain(), { ...leg, baseMint: Keypair.generate().publicKey.toBase58() }))!.message, /do not match/);
  const [a, b] = MINT_AT[leg.dex]!;
  assert.match(await err(patched(account, (d) => { const x = Buffer.from(d.subarray(a, a + 32)); d.copy(d, a, b, b + 32); x.copy(d, b); }), true), /vault mint mismatch/);
  if (DISABLE[leg.dex]) assert.match(await err(patched(account, DISABLE[leg.dex]!)), /disabled/);
});

test("discriminator (AMM v4 has none) and stored decimals are checked", async () => {
  for (const name of NAMES.filter((n) => fx(n).leg.dex !== "raydium-amm-v4")) {
    const c = chain(); c.set(fx(name).account.address, patched(fx(name).account, (d) => { d[0]! ^= 1; }));
    assert.match((await sampleOne(c, fx(name).leg))!.message, /not an? /, name);
  }
  for (const name of ["v4_wif_sol", "clmm_ray_sol"]) assert.match((await sampleOne(chain(), { ...fx(name).leg, baseDecimals: fx(name).leg.baseDecimals + 1 }))!.message, /decimals/);
});

test("PumpSwap: halted globally = refused; the signed virtual quote reserve is part of the price", async () => {
  const f = fx("pumpswap_virtual_sol"), amounts = [f.vaultA, f.vaultB].map((v) => decodeTokenAccount(Buffer.from(v.data, "base64")).amount) as [bigint, bigint];
  const view = DEXES.pumpswap.view(Buffer.from(f.account.data, "base64"));
  assert.ok(view.virtualB > 0n);
  assert.ok(poolSpot(view, f.leg, amounts) > poolSpot({ ...view, virtualB: 0n }, f.leg, amounts) * 1.05, "without it the price would be far off");
  assert.ok(DEXES.pumpswap.view(Buffer.from(fx("pumpswap_neet_sol").account.data, "base64")).virtualB < 0n, "negative reads as negative");
  for (const flags of [8, 16]) {
    const c = chain(); c.set(PUMPSWAP_GLOBAL, patched(FIX.pumpswapGlobal, (d) => { d[56] = flags; }));
    assert.match((await sampleOne(c, f.leg))!.message, /disabled/);
  }
  const gone = chain(); gone.delete(PUMPSWAP_GLOBAL);
  assert.match((await sampleOne(gone, f.leg))!.message, /global config/);
  assert.equal(FIX.pumpswapGlobal.owner, PUMPSWAP_PROGRAM);
});

test("reads are split at 100 keys", async () => {
  const f = fx("clmm_trump_usdc"), m = chain(), calls: number[] = [];
  const legs = Array.from({ length: 230 }, () => { const pool = Keypair.generate().publicKey.toBase58(); m.set(pool, info(f.account)); return { ...f.leg, pool }; });
  const res = await new PoolReader(connOf(m, calls)).sample(legs);
  assert.ok([...res.values()].every((e) => e === null));
  assert.deepEqual(calls, [100, 100, 30]);
});

/** quote side of the SOL-quoted WIF pool set to `sol` SOL, the base side scaled along so the price stays */
function wifWith(sol: number) {
  const f = fx("v4_wif_sol"), m = chain();
  const view = DEXES[f.leg.dex].view(Buffer.from(f.account.data, "base64"));
  const [a, b] = [f.vaultA, f.vaultB].map((v) => decodeTokenAccount(Buffer.from(v.data, "base64")).amount);
  const quoteIsB = view.mintB === f.leg.quoteMint, net = quoteIsB ? b! - view.takeB : a! - view.takeA;
  const k = BigInt(Math.round(sol * 1e9));
  for (const [v, amt, take] of [[f.vaultA, a!, view.takeA], [f.vaultB, b!, view.takeB]] as const) m.set(v.address, patched(v, (d) => { d.writeBigUInt64LE(((amt - take) * k) / net + take, 64); }));
  return { f, m };
}
const userEvent = (f: Fx): FeedEvent => ({ pf: 1, op: "feed", f: Keypair.generate().publicKey.toBase58(), m: f.leg.baseMint, s: "WIF", d: f.leg.baseDecimals, u: -6, p: [["r4", f.leg.pool, "SOL"]], t: "thin", g: [] });

test("liquidity floor: under 5,000 USD of quote the pool source of a user feed is an error, not a price; a file policy on the same pool is unaffected", async () => {
  for (const [sol, dropped] of [[(LIQUIDITY_FLOOR_USD * 0.5) / FIX.solUsd, true], [(LIQUIDITY_FLOOR_USD * 2) / FIX.solUsd, false]] as const) {
    const { f, m } = wifWith(sol);
    let now = 1_800_000_000_000;
    const hub = new SourceHub({ fetchFn: (async () => new Response("{}")) as typeof fetch, nowMs: () => now, timeoutMs: 1000, hermes: { url: "https://h" }, jupiter: { url: "https://j" }, coingecko: { url: "https://c", plan: "demo" }, allowFixed: true, pool: new PoolReader(connOf(m), () => now) });
    const user = loadPolicy(expandUserPolicy(userEvent(f))).policy;
    const file = { ...user, market: "FILE", token: undefined };
    let r = await hub.fetch([user, file]);
    for (let i = 0; i < 4; i++) { now += 5_000; r = await hub.fetch([user, file]); }
    const u = r.obs.get(user.market)![0]!, w = r.obs.get("FILE")![0]!;
    assert.ok(w.price! > 0, `file policy keeps its price (${w.err})`);
    if (dropped) { assert.equal(u.price, undefined); assert.match(u.err!, /liquidity floor/); }
    else assert.equal(u.price, w.price);
  }
});

test("the quote side of a concentrated pool is read only for the liquidity floor, and is no more than its vault", async () => {
  const f = fx("clmm_trump_usdc"), m = chain(), reader = new PoolReader(connOf(m));
  await reader.sample([f.leg]);
  assert.equal(reader.quoteReserve(f.leg), undefined);
  await reader.sample([f.leg], new Set([legKey(f.leg)]));
  const vq = DEXES[f.leg.dex].view(Buffer.from(f.account.data, "base64")).mintA === f.leg.quoteMint ? f.vaultA : f.vaultB, vault = Number(decodeTokenAccount(Buffer.from(vq.data, "base64")).amount) / 1e6;
  assert.ok(reader.quoteReserve(f.leg)! > 0 && reader.quoteReserve(f.leg)! <= vault);
});

test("a Meteora DLMM pair gives a user's token no price: $666,469 in its vaults, but nobody looked whether anything lies at its price (moved by 300 empty bins it says 35 % more)", async () => {
  const f = fx("dlmm_trump_usdc"), prices: number[] = [];
  for (const bins of [0, 300]) {
    const m = chain(); m.set(f.account.address, patched(f.account, (d) => { d.writeInt32LE(d.readInt32LE(76) + bins, 76); }));
    let now = 1_800_000_000_000;
    const hub = new SourceHub({ fetchFn: (async () => new Response("{}")) as typeof fetch, nowMs: () => now, timeoutMs: 1000, hermes: { url: "https://h" }, jupiter: { url: "https://j" }, coingecko: { url: "https://c", plan: "demo" }, allowFixed: true, pool: new PoolReader(connOf(m), () => now) });
    const user = loadPolicy(expandUserPolicy({ ...userEvent(f), s: "TRUMP", p: [["md", f.leg.pool, "USDC"]] })).policy, file = { ...user, market: "FILE", token: undefined };
    let r = await hub.fetch([user, file]);
    for (let i = 0; i < 4; i++) { now += 5_000; r = await hub.fetch([user, file]); }
    const u = r.obs.get(user.market)![0]!; assert.equal(u.price, undefined, `${bins} bins away: ${u.price}`); assert.match(u.err!, /liquidity floor/);
    prices.push(r.obs.get("FILE")![0]!.price!);
  }
  assert.ok(prices[1]! / prices[0]! > 1.3, "a policy from a file, chosen by us, keeps reading it");
});

test("one failed RPC call among several: the last pool reading stands with its own time until maxAgeSec; a pool that is gone is an error at once", async () => {
  const { f, m } = wifWith((LIQUIDITY_FLOOR_USD * 2) / FIX.solUsd), user = loadPolicy(expandUserPolicy(userEvent(f))).policy;
  const maxAge = (user.sources[0] as { maxAgeSec: number }).maxAgeSec;
  let now = 1_800_000_000_000, broken = false;
  // the call that carries the WIF pool fails; the other call of the round is fine
  const base = connOf(m), conn: PoolConn = { async getMultipleAccountsInfo(keys, c) { if (broken && keys.some((k) => k.toBase58() === f.leg.pool)) throw new Error("502"); return base.getMultipleAccountsInfo(keys, c); } };
  const reader = new PoolReader(conn, () => now), others = Array.from({ length: 120 }, () => ({ ...fx("clmm_trump_usdc").leg, pool: Keypair.generate().publicKey.toBase58() }));
  const req = { id: "wif", spec: user.sources[0] as any, floor: true }, filler = others.map((l, i) => ({ id: `x${i}`, spec: { ...l, kind: "pool", twapSec: 20, maxAgeSec: 15 } as any }));
  const read = async () => (await poolSource([req, ...filler] as any, { pool: reader, nowMs: () => now } as any)).get("wif")!;
  let good = await read();
  for (let i = 0; i < 4; i++) { now += 5_000; good = await read(); }
  assert.ok(!(good instanceof Error) && good.price > 0 && good.liquidityUsd! > LIQUIDITY_FLOOR_USD);
  broken = true;
  now += maxAge * 1000;
  assert.deepEqual(await read(), good, "same price, same liquidity, and the time it was really read");
  now += 1_000;
  assert.match(String(await read()), /pool not read this round/);
  broken = false;
  good = await read();
  assert.ok(!(good instanceof Error), "back as soon as the call works");
  m.delete(f.leg.pool); now += 1_000;
  assert.match(String(await read()), /pool account not found/);
  assert.equal(reader.quoteReserve(f.leg), undefined, "and its liquidity is forgotten");
});

test("200 feeds with three reserve pools each on a small read budget: rounds stay inside it, every leg gets its turn, every feed keeps two sources", async () => {
  const f = fx("v4_wif_sol"), m = chain(), calls: { ms: number; keys: number }[] = [], perRound = 15;
  let now = 1_800_000_000_000;
  const ps = Array.from({ length: 200 }, () => {
    const e = { ...userEvent(f), p: [0, 1, 2].map(() => { const pool = Keypair.generate().publicKey.toBase58(); m.set(pool, info(f.account)); return ["r4", pool, "SOL"] as const; }) } as unknown as FeedEvent;
    const lp = loadPolicy(expandUserPolicy(e)).policy; return { ...lp, market: `${lp.market}-${e.f}` };
  });
  // every pool needs vaults of its own, as on chain
  for (const p of ps) for (const s of p.sources) if (s.kind === "pool") {
    const [va, vb] = [0, 1].map(() => Keypair.generate().publicKey);
    m.set(s.pool, patched(f.account, (d) => { va!.toBuffer().copy(d, 336); vb!.toBuffer().copy(d, 368); }));
    m.set(va!.toBase58(), info(f.vaultA)); m.set(vb!.toBase58(), info(f.vaultB));
  }
  const base = connOf(m), conn: PoolConn = { getMultipleAccountsInfo(keys, c) { calls.push({ ms: now, keys: keys.length }); return base.getMultipleAccountsInfo(keys, c); } };
  const jup = Object.fromEntries(ps.slice(0, 1).map((p) => [p.token!.mint, { usdPrice: f.jupiterUsd }]));
  const hub = new SourceHub({ fetchFn: (async () => new Response(JSON.stringify(jup))) as typeof fetch, nowMs: () => now, timeoutMs: 1000, hermes: { url: "https://h" }, jupiter: { url: "https://j" }, coingecko: { url: "https://c", plan: "demo" }, pool: new PoolReader(conn, () => now, undefined, perRound), allowFixed: false });
  for (let tick = 0; tick < 24; tick++) {
    now += 5_000;
    const r = await hub.fetch(ps);
    if (tick < 12) continue;
    const short = ps.filter((p) => r.obs.get(p.market)!.filter((o) => o.price !== undefined && now / 1000 - o.time! <= o.maxAgeSec).length < 2);
    assert.equal(short.length, 0, `tick ${tick}: ${short.length} feeds without two fresh sources`);
  }
  assert.ok(calls.every((c) => c.keys <= 100));
  for (const c of calls) { const n = calls.filter((x) => x.ms > c.ms - 10_000 && x.ms <= c.ms).length; assert.ok(n <= perRound, `${n} calls in 10 s`); }
});

test("a pool round that fails as a whole: the last readings stand until maxAgeSec, and the kind is reported as failing", async () => {
  const { f, m } = wifWith((LIQUIDITY_FLOOR_USD * 2) / FIX.solUsd), user = loadPolicy(expandUserPolicy(userEvent(f))).policy, base = connOf(m);
  let now = 1_800_000_000_000, down = false;
  const conn: PoolConn = { async getMultipleAccountsInfo(k, c) { if (down) throw new Error("socket hang up"); return base.getMultipleAccountsInfo(k, c); } };
  const hub = new SourceHub({ fetchFn: (async () => new Response("{}")) as typeof fetch, nowMs: () => now, timeoutMs: 1000, hermes: { url: "https://h" }, jupiter: { url: "https://j" }, coingecko: { url: "https://c", plan: "demo" }, pool: new PoolReader(conn, () => now), allowFixed: false });
  let r = await hub.fetch([user]);
  for (let i = 0; i < 4; i++) { now += 5_000; r = await hub.fetch([user]); }
  const good = r.obs.get(user.market)![0]!; assert.ok(good.price! > 0);
  down = true;
  for (let i = 0; i < 2; i++) { now += 5_000; r = await hub.fetch([user]); assert.deepEqual(r.obs.get(user.market)![0], good); assert.equal(r.kinds.get("pool")!.ok, false); assert.match(r.kinds.get("pool")!.err!, /hang up/); }
});

test("CPMM: fees owed to the pool's creator are not part of the reserves", () => {
  const raw = Buffer.from(JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "__fixtures__", "pools.json"), "utf8")).cpmm_jup_wsol.data, "base64");
  const before = DEXES["raydium-cpmm"].view(raw), d = Buffer.from(raw);
  d.writeBigUInt64LE(raw.readBigUInt64LE(397) + 7_000n, 397); d.writeBigUInt64LE(raw.readBigUInt64LE(405) + 11n, 405); // creator_fees_token_0 / _1 of Raydium's PoolState
  const after = DEXES["raydium-cpmm"].view(d);
  assert.deepEqual([after.takeA - before.takeA, after.takeB - before.takeB], [7_000n, 11n]);
});

test("shared golden: event -> memo -> jcs -> sha256, and each expansion is a valid policy with a token", () => {
  const golden = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "user-policy.golden.json"), "utf8"));
  assert.ok(golden.length >= 2);
  for (const g of golden) {
    const policy = expandUserPolicy(g.event);
    assert.equal(memoText(g.event), g.memo); assert.equal(jcs(policy), g.jcs); assert.equal(policyHashOf(policy).toString("hex"), g.sha256);
    assert.equal(loadPolicy(policy).hashHex, g.sha256);
  }
});
test("policy.token is validated: fields, flags order, and it must name the mint that is priced", () => {
  const good = () => structuredClone(expandUserPolicy(userEvent(fx("v4_wif_sol")))) as any;
  assert.doesNotThrow(() => validatePolicy(good()));
  const f = (m: (p: any) => void, re: RegExp) => { const p = good(); m(p); assert.throws(() => validatePolicy(p), re); };
  f((p) => { p.token.extra = 1; }, /unknown field/);
  f((p) => { p.token.tier = "gold"; }, /tier/);
  f((p) => { p.token.symbol = "a b"; }, /symbol/);
  f((p) => { p.token.flags = ["new", "copycat"]; }, /flags/);
  f((p) => { p.token.mint = USDC_MINT; }, /differs/);
  f((p) => { p.sources[0].dex = "lifinity"; }, /dex must be one of/);
});

test("liquidity floor fails closed: a user pool quote with no known liquidity is not a price", async () => {
  const f = fx("v4_wif_sol"), user = loadPolicy(expandUserPolicy(userEvent(f))).policy, time = 1_800_000_000;
  const pool = { async sample() { return new Map(); }, twap: () => ({ price: 2, timeSec: time, coverageSec: 20 }), quoteReserve: () => undefined } as unknown as PoolReader;
  const hub = new SourceHub({ fetchFn: (async () => new Response("{}")) as typeof fetch, nowMs: () => time * 1000, timeoutMs: 1000, hermes: { url: "https://h" }, jupiter: { url: "https://j" }, coingecko: { url: "https://c", plan: "demo" }, allowFixed: true, pool });
  const o = (await hub.fetch([user])).obs.get(user.market)![0]!;
  assert.equal(o.price, undefined); assert.match(o.err!, /liquidity floor/);
});
test("policy.token.mint must also be the mint the Jupiter source prices", () => {
  const p = structuredClone(expandUserPolicy(userEvent(fx("v4_wif_sol")))) as any;
  p.sources.find((s: any) => s.kind === "jupiter-v3").mint = USDC_MINT;
  assert.throws(() => validatePolicy(p), /differs from a source's mint/);
});

test("on a small budget the quote prices many feeds share are read first, every round", async () => {
  const f = fx("v4_wif_sol"), m = chain(); let now = 1_800_000_000_000; const read = new Set<string>();
  const quote = (loadPolicy(expandUserPolicy(userEvent(f))).policy.sources[0] as any).quote, legs = Array.from({ length: 150 }, () => ({ ...f.leg, pool: Keypair.generate().publicKey.toBase58() }));
  const base = connOf(m), conn: PoolConn = { getMultipleAccountsInfo(k, c) { k.forEach((x) => read.add(x.toBase58())); return base.getMultipleAccountsInfo(k, c); } };
  const reader = new PoolReader(conn, () => now, undefined, 3);
  for (let i = 0; i < 6; i++) { read.clear(); await reader.sample([...legs, quote], new Set(), new Set([legKey(quote)])); now += 20_000; assert.ok(read.has(quote.pool), `round ${i}`); }
});

test("PumpSwap: when the call with the global config fails, the pool is unread (the last reading stands), not in error", async () => {
  const name = Object.keys(JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "__fixtures__", "pools-user.json"), "utf8"))).find((k) => fx(k)?.leg?.dex === "pumpswap")!;
  const f = fx(name), m = chain(); let now = 1_800_000_000_000, broken = false;
  // enough other pools that the global config rides in another call than the pool itself
  const others = Array.from({ length: 120 }, () => ({ ...fx("clmm_trump_usdc").leg, pool: Keypair.generate().publicKey.toBase58() }));
  const base = connOf(m), conn: PoolConn = { async getMultipleAccountsInfo(k, c) { if (broken && !k.some((x) => x.toBase58() === f.leg.pool)) throw new Error("502"); return base.getMultipleAccountsInfo(k, c); } };
  const reader = new PoolReader(conn, () => now);
  await reader.sample([f.leg, ...others]); assert.equal((await reader.sample([f.leg, ...others])).get(legKey(f.leg)), null);
  broken = true; now += 5_000;
  assert.match(String((await reader.sample([f.leg, ...others])).get(legKey(f.leg))), /pool not read this round/);
});

test("the service's pool reader is held to its share of the free limit (0.3 = 15 calls per 10 s), and the service uses that one", async () => {
  const f = fx("clmm_trump_usdc"), calls: number[] = []; let now = 1_800_000_000_000;
  const conn: PoolConn = { async getMultipleAccountsInfo(k) { calls.push(now); return k.map(() => null); } }, reader = budgetedPoolReader(conn, 0.3, () => now);
  const legs = Array.from({ length: 3_000 }, () => ({ ...f.leg, pool: Keypair.generate().publicKey.toBase58() }));
  await reader.sample(legs); assert.equal(calls.length, 14); assert.equal(reader.resting, true); now += 9_300; assert.equal(reader.resting, true); now += 100; assert.equal(reader.resting, false);
  const entry = fs.readFileSync(path.join(import.meta.dirname, "..", "..", "lean-pushfeed-pusher.ts"), "utf8");
  assert.equal(holdMsFor({ tickMs: 30_000 }), Infinity, "without user feeds a reading is held as before"); assert.equal(holdMsFor({ tickMs: 10_500, userFeeds: {} }), 15_750);
  assert.match(entry, /budgetedPoolReader\(makeConnectionFactory\(\{ share: cfg\.rpcShare, log \}\)\(cfg\.poolRpcUrl\), cfg\.rpcShare, undefined, holdMsFor\(cfg\)\)/); assert.doesNotMatch(entry, /new PoolReader/);
});
