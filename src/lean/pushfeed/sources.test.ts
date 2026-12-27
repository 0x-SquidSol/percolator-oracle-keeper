import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { PublicKey, type AccountInfo } from "@solana/web3.js";
import type { PoolLeg, Policy } from "./policy.ts";
import { SourceHub, DEFAULT_MIN_INTERVAL_MS } from "./sources/index.ts";
import { DEXES, poolSpot, cpmmSpot, decodeCpmm, decodeTokenAccount, decodeWhirlpool, budgetedPoolReader, holdMsFor, PoolReader, whirlpoolSpot, CPMM_PROGRAM, WHIRLPOOL_PROGRAM, type PoolConn } from "./sources/pool.ts";
import { pythHermes } from "./sources/pyth-hermes.ts";
import { jupiterV3 } from "./sources/jupiter.ts";
import { coingecko } from "./sources/coingecko.ts";
import type { SourceCtx } from "./sources/types.ts";

const FIX = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "__fixtures__", "pools.json"), "utf8")) as Record<string, { address: string; owner: string; data: string }>;
const buf = (k: string) => Buffer.from(FIX[k]!.data, "base64");
const SOL = "So11111111111111111111111111111111111111112", USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", JUP = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const solUsdc: PoolLeg = { dex: "orca-whirlpool", pool: FIX.orca_sol_usdc!.address, baseMint: SOL, quoteMint: USDC, baseDecimals: 9, quoteDecimals: 6 };
const bonkSol: PoolLeg = { dex: "orca-whirlpool", pool: FIX.orca_sol_bonk!.address, baseMint: BONK, quoteMint: SOL, baseDecimals: 5, quoteDecimals: 9 };
const jupSol: PoolLeg = { dex: "raydium-cpmm", pool: FIX.cpmm_jup_wsol!.address, baseMint: JUP, quoteMint: SOL, baseDecimals: 6, quoteDecimals: 9 };

test("Whirlpool decode + price from sqrtPrice (real mainnet fixtures): SOL/USDC ~ tens of USD, BONK per SOL orientation", () => {
  const a = decodeWhirlpool(buf("orca_sol_usdc"));
  assert.equal(a.mintA, SOL); assert.equal(a.mintB, USDC);
  const p = whirlpoolSpot(a, solUsdc);
  assert.ok(p > 10 && p < 1000, `SOL/USDC ${p}`);
  const b = decodeWhirlpool(buf("orca_sol_bonk"));
  assert.equal(b.mintA, SOL); assert.equal(b.mintB, BONK);
  const bonkInSol = whirlpoolSpot(b, bonkSol); // base BONK, quote SOL (the pool's A/B are the other way round)
  const solInBonk = 1 / bonkInSol;
  assert.ok(solInBonk > 1e6 && solInBonk < 1e9, `BONK per SOL ${solInBonk}`);
  // the product is BONK's USD price: a small positive number
  const usd = bonkInSol * p; assert.ok(usd > 1e-8 && usd < 1e-3, `BONK usd ${usd}`);
  assert.throws(() => whirlpoolSpot(a, { ...solUsdc, quoteMint: JUP }), /do not match/);
});
test("Whirlpool: price matches an exact BigInt computation of (sqrtPrice / 2^64)^2 * 10^(decA-decB)", () => {
  const a = decodeWhirlpool(buf("orca_sol_usdc"));
  const exact = Number((a.sqrtPrice * a.sqrtPrice * 10n ** 12n) / (1n << 128n)) / 1e9; // B per A scaled by 10^(9-6)=10^3: use 1e12/1e9
  assert.ok(Math.abs(whirlpoolSpot(a, solUsdc) / (exact) - 1) < 1e-9);
});
test("CPMM decode (real fixture): mints, decimals, vaults, reserves net of fees -> JUP priced in SOL", () => {
  const c = decodeCpmm(buf("cpmm_jup_wsol"));
  assert.equal(c.mint0, JUP); assert.equal(c.mint1, SOL); assert.equal([c.dec0, c.dec1].join(), "6,9");
  assert.equal(c.vault0, FIX.cpmm_vault0!.address); assert.equal(c.vault1, FIX.cpmm_vault1!.address);
  const v0 = decodeTokenAccount(buf("cpmm_vault0")), v1 = decodeTokenAccount(buf("cpmm_vault1"));
  assert.equal(v0.mint, JUP); assert.equal(v1.mint, SOL);
  const p = cpmmSpot(c, v0.amount, v1.amount, jupSol);
  const manual = (Number(v1.amount - c.fee1) / 1e9) / (Number(v0.amount - c.fee0) / 1e6);
  assert.equal(p, manual);
  assert.ok(p > 1e-4 && p < 1e-1, `JUP in SOL ${p}`);
  // reversed orientation = the reciprocal
  assert.ok(Math.abs(cpmmSpot(c, v0.amount, v1.amount, { ...jupSol, baseMint: SOL, quoteMint: JUP, baseDecimals: 9, quoteDecimals: 6 }) * p - 1) < 1e-12);
  assert.throws(() => cpmmSpot(c, v0.amount, v1.amount, { ...jupSol, baseDecimals: 8 }), /decimals/);
  assert.throws(() => cpmmSpot(c, 0n, v1.amount, jupSol), /no reserves/);
  assert.throws(() => decodeCpmm(buf("orca_sol_usdc")), /not a Raydium CPMM/);
  assert.throws(() => decodeWhirlpool(buf("cpmm_jup_wsol")), /not an Orca Whirlpool/);
});

const acct = (k: string, owner: string): AccountInfo<Buffer> => ({ data: buf(k), owner: new PublicKey(owner), lamports: 1, executable: false });
const fixtureConn = (calls: { n: number; keys: string[][] }): PoolConn => ({
  async getMultipleAccountsInfo(keys) {
    calls.n++; calls.keys.push(keys.map((k) => k.toBase58()));
    return keys.map((k) => {
      const e = Object.entries(FIX).find(([, v]) => v.address === k.toBase58());
      if (!e) return null;
      return acct(e[0], e[0].startsWith("orca") ? WHIRLPOOL_PROGRAM : e[0].startsWith("cpmm_vault") ? "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" : CPMM_PROGRAM);
    });
  },
});

test("PoolReader: CPMM learns its vaults on first sight (2 reads), then reads pool+vaults in one call; reads only (no send method exists)", async () => {
  const calls = { n: 0, keys: [] as string[][] }; let t = 1_800_000_000_000;
  const r = new PoolReader(fixtureConn(calls), () => t);
  const res = await r.sample([jupSol, solUsdc]);
  assert.equal(res.get(`raydium-cpmm:${jupSol.pool}:${JUP}/${SOL}`), null);
  assert.equal(calls.n, 2);
  t += 2000; await r.sample([jupSol, solUsdc]);
  assert.equal(calls.n, 3);
  assert.equal(calls.keys[2]!.length, 4); // 2 pools + 2 vaults
  assert.equal("sendRawTransaction" in r, false);
});
test("PoolReader TWAP: refuses until half the window is covered; then time-weights the samples; never longer than twapSec", async () => {
  const calls = { n: 0, keys: [] as string[][] }; let t = 1_800_000_000_000;
  const r = new PoolReader(fixtureConn(calls), () => t);
  await r.sample([solUsdc]);
  assert.ok(r.twap(solUsdc, 20) instanceof Error); // one spot read is never a price
  t += 4000; await r.sample([solUsdc]);
  assert.match((r.twap(solUsdc, 20) as Error).message, /warming up/);
  for (let i = 0; i < 4; i++) { t += 4000; await r.sample([solUsdc]); }
  const ok = r.twap(solUsdc, 20);
  assert.ok(!(ok instanceof Error));
  assert.ok(Math.abs(ok.price / whirlpoolSpot(decodeWhirlpool(buf("orca_sol_usdc")), solUsdc) - 1) < 1e-12);
  assert.equal(ok.coverageSec, 20); assert.equal(ok.timeSec, Math.floor(t / 1000));
});
test("TWAP weights by time held and ignores samples older than the window (unit check with a stubbed price path)", async () => {
  let t = 0, price = 100;
  const conn: PoolConn = { async getMultipleAccountsInfo(keys) { return keys.map(() => { const d = Buffer.from(buf("orca_sol_usdc")); // rewrite sqrtPrice so spot = `price`
    const s = BigInt(Math.round(Math.sqrt(price / 1e3) * 2 ** 64)); d.writeBigUInt64LE(s & ((1n << 64n) - 1n), 65); d.writeBigUInt64LE(s >> 64n, 73); return { data: d, owner: new PublicKey(WHIRLPOOL_PROGRAM), lamports: 1, executable: false }; }); } };
  const r = new PoolReader(conn, () => t);
  // price path: 100 for 0-10 s, 200 for 10-14 s (a spike held for 4 s), 100 afterwards; window 20 s
  for (const [ts, p] of [[0, 100], [10_000, 200], [14_000, 100], [20_000, 100]] as const) { t = ts; price = p; await r.sample([solUsdc]); }
  const tw = r.twap(solUsdc, 20);
  assert.ok(!(tw instanceof Error));
  const expect = (100 * 10 + 200 * 4 + 100 * 6) / 20; // 120
  assert.ok(Math.abs(tw.price / expect - 1) < 1e-6, `${tw.price} vs ${expect}`);
  // 20 s later the spike is out of the window
  t = 40_000; price = 100; await r.sample([solUsdc]); t = 50_000; await r.sample([solUsdc]);
  const later = r.twap(solUsdc, 20); assert.ok(!(later instanceof Error)); assert.ok(Math.abs(later.price / 100 - 1) < 1e-6);
});

test("TWAP after a hole in the reads: the price from before it does not fill the window, however recent the new read is", async () => {
  let t = 0, price = 1_000;
  const conn: PoolConn = { async getMultipleAccountsInfo(keys) { return keys.map(() => { const d = Buffer.from(buf("orca_sol_usdc"));
    const s = BigInt(Math.round(Math.sqrt(price / 1e3) * 2 ** 64)); d.writeBigUInt64LE(s & ((1n << 64n) - 1n), 65); d.writeBigUInt64LE(s >> 64n, 73); return { data: d, owner: new PublicKey(WHIRLPOOL_PROGRAM), lamports: 1, executable: false }; }); } };
  const r = budgetedPoolReader(conn, 1, () => t, holdMsFor({ userFeeds: {}, tickMs: 10_500 })), read = async (ms: number, p: number) => { t = ms; price = p; await r.sample([solUsdc]); return r.twap(solUsdc, 20); };
  for (let s = 0; s <= 20_000; s += 5_000) await read(s, 1_000);
  const woken = 3_600_000;
  assert.match(String(await read(woken, 2_000)), /window 0\.0s of 20s/);
  assert.match(String(await read(woken + 5_000, 2_000)), /window 5\.0s of 20s/);
  const ok = await read(woken + 10_000, 2_000); assert.ok(!(ok instanceof Error)); assert.ok(Math.abs(ok.price / 2_000 - 1) < 1e-6, "only what was read since");
  // a late round (15 s) still gives a price; after 30 s the one from before the hole is not posted as if it were new: 1.5 ticks is how long it may stand
  assert.ok(!((await read(woken + 25_000, 2_000)) instanceof Error)); assert.ok((await read(woken + 55_000, 9_000)) instanceof Error); assert.ok(!((await read(woken + 65_000, 9_000)) instanceof Error) && Math.abs(((await read(woken + 70_000, 9_000)) as any).price / 9_000 - 1) < 1e-6);
});

test("TWAP on a 30 s grid: every tick has a price although the window is 20 s, with user feeds (one late tick) and without (as it always was)", async () => {
  for (const userFeeds of [undefined, {}]) {
    let t = 0, n = 0; const r = budgetedPoolReader(fixtureConn({ n: 0, keys: [] }), 1, () => t, holdMsFor({ userFeeds, tickMs: 30_000 }));
    for (let i = 0; i < 200; i++) { t = i * 30_000 + (i * 7_919) % 500; await r.sample([solUsdc]); if (i && r.twap(solUsdc, 20) instanceof Error) n++; }
    assert.equal(n, 0, userFeeds ? "with user feeds" : "without");
    t += 300_000; await r.sample([solUsdc]); assert.equal(r.twap(solUsdc, 20) instanceof Error, !!userFeeds, "after a hole of five minutes");
  }
});

const ctxWith = (fetchFn: typeof fetch, extra: Partial<SourceCtx> = {}): SourceCtx => ({
  fetchFn, nowMs: () => 1_800_000_000_000, timeoutMs: 1000, hermes: { url: "https://h.example", key: "HERMESSECRET123" }, jupiter: { url: "https://j.example" }, coingecko: { url: "https://c.example", plan: "demo" }, allowFixed: true, ...extra,
});
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status });

test("pyth-hermes: scales price by expo, time = publish_time, Bearer key in a header (never the URL)", async () => {
  let seen: { url: string; auth?: string } | undefined;
  const f = (async (url: string, init: any) => { seen = { url, auth: init.headers.Authorization }; return json({ parsed: [{ id: "ab".repeat(32), price: { price: "5712345678", conf: "1", expo: -8, publish_time: 1_799_999_998 } }] }); }) as unknown as typeof fetch;
  const out = await pythHermes([{ id: "x", spec: { kind: "pyth-hermes", feedId: "0x" + "AB".repeat(32), maxAgeSec: 10 } }, { id: "y", spec: { kind: "pyth-hermes", feedId: "cd".repeat(32), maxAgeSec: 10 } }], ctxWith(f));
  assert.deepEqual(out.get("x"), { price: 57.12345678, time: 1_799_999_998 });
  assert.ok(out.get("y") instanceof Error);
  assert.equal(seen!.auth, "Bearer HERMESSECRET123");
  assert.ok(!seen!.url.includes("HERMESSECRET123"));
  assert.match(seen!.url, /ids\[\]=0xabab/);
});
test("jupiter-v3: batches mints, time = arrival, a flagged/missing mint is an error for that mint only", async () => {
  const f = (async (url: string) => { assert.match(url, /\/price\/v3\?ids=m1,m2$/); return json({ m1: { usdPrice: 0.185 } }); }) as unknown as typeof fetch;
  const out = await jupiterV3([{ id: "a", spec: { kind: "jupiter-v3", mint: "m1", maxAgeSec: 5 } }, { id: "b", spec: { kind: "jupiter-v3", mint: "m2", maxAgeSec: 5 } }], ctxWith(f));
  assert.deepEqual(out.get("a"), { price: 0.185, time: 1_800_000_000 });
  assert.ok(out.get("b") instanceof Error);
  const bad = await jupiterV3([{ id: "a", spec: { kind: "jupiter-v3", mint: "m1", maxAgeSec: 5 } }], ctxWith((async () => json({}, 429)) as unknown as typeof fetch));
  assert.match((bad.get("a") as Error).message, /HTTP 429/);
});
test("coingecko: simple/price by id, time = last_updated_at, demo key header only when a key is set", async () => {
  let hdr: any, url = "";
  const f = (async (u: string, init: any) => { url = u; hdr = init.headers; return json({ solana: { usd: 57.1, last_updated_at: 1_799_999_950 } }); }) as unknown as typeof fetch;
  const out = await coingecko([{ id: "s", spec: { kind: "coingecko", coinId: "solana", maxAgeSec: 60 } }, { id: "z", spec: { kind: "coingecko", coinId: "nope", maxAgeSec: 60 } }], ctxWith(f, { coingecko: { url: "https://c.example", plan: "demo", key: "CGKEY12345" } }));
  assert.deepEqual(out.get("s"), { price: 57.1, time: 1_799_999_950 });
  assert.ok(out.get("z") instanceof Error);
  assert.equal(hdr["x-cg-demo-api-key"], "CGKEY12345"); assert.ok(!url.includes("CGKEY12345"));
  await coingecko([{ id: "s", spec: { kind: "coingecko", coinId: "solana", maxAgeSec: 60 } }], ctxWith(f)); assert.equal(hdr["x-cg-demo-api-key"], undefined);
});

const pol = (market: string, srcs: Policy["sources"]): Policy => ({ market, feed: "f", class: "major", unitExp: -6, sources: srcs, maxSpreadBps: 100, minSources: 2, moveBps: 10, heartbeatSec: 8 });
test("SourceHub: one failing kind never fails the others; the failing kind's sources carry an error", async () => {
  const f = (async (url: string) => { if (url.includes("j.example")) throw new Error("connect ECONNREFUSED"); return json({ solana: { usd: 57.1, last_updated_at: 1_799_999_990 } }); }) as unknown as typeof fetch;
  const hub = new SourceHub(ctxWith(f));
  const r = await hub.fetch([pol("SOL", [{ kind: "jupiter-v3", mint: "m1", maxAgeSec: 5 }, { kind: "coingecko", coinId: "solana", maxAgeSec: 60 }, { kind: "fixed", price: 57.2, maxAgeSec: 5 }])]);
  const o = r.obs.get("SOL")!;
  assert.match(o[0]!.err!, /ECONNREFUSED/); assert.equal(o[0]!.price, undefined);
  assert.equal(o[1]!.price, 57.1); assert.equal(o[2]!.price, 57.2);
  assert.equal(r.kinds.get("jupiter-v3")!.ok, false); assert.equal(r.kinds.get("coingecko")!.ok, true);
});
test("SourceHub: identical sources of two markets are fetched once per call; min interval reuses the quote (with its ORIGINAL time)", async () => {
  let calls = 0, now = 1_800_000_000_000;
  const f = (async () => { calls++; return json({ solana: { usd: 57.1, last_updated_at: 1_799_999_990 } }); }) as unknown as typeof fetch;
  const hub = new SourceHub(ctxWith(f, { nowMs: () => now }));
  const mk = (m: string) => pol(m, [{ kind: "coingecko", coinId: "solana", maxAgeSec: 60 }, { kind: "fixed", price: 1, maxAgeSec: 5 }]);
  await hub.fetch([mk("A"), mk("B")]); assert.equal(calls, 1);
  now += DEFAULT_MIN_INTERVAL_MS.coingecko - 1; await hub.fetch([mk("A")]);
  assert.equal(calls, 1);
  now += 2; await hub.fetch([mk("A")]); assert.equal(calls, 2);
});
test("SourceHub: after an HTTP 429 a kind backs off (no hammering); the last good quote keeps being served and ages out on its own", async () => {
  let calls = 0, now = 1_800_000_000_000, limited = false;
  const f = (async () => { calls++; return limited ? json({}, 429) : json({ m1: { usdPrice: 2 } }); }) as unknown as typeof fetch;
  const hub = new SourceHub(ctxWith(f, { nowMs: () => now }));
  const p = pol("A", [{ kind: "jupiter-v3", mint: "m1", maxAgeSec: 30 }, { kind: "fixed", price: 1, maxAgeSec: 5 }]);
  assert.equal((await hub.fetch([p])).obs.get("A")![0]!.price, 2); assert.equal(calls, 1);
  limited = true; now += DEFAULT_MIN_INTERVAL_MS["jupiter-v3"] + 1;
  const r = await hub.fetch([p]); assert.equal(calls, 2);
  assert.equal(r.obs.get("A")![0]!.price, 2); assert.equal(r.obs.get("A")![0]!.time, 1_800_000_000); // the old quote, with its original time
  now += 5_000; await hub.fetch([p]); assert.equal(calls, 2); // still backing off
  now += 6_000; limited = false; await hub.fetch([p]); assert.equal(calls, 3);
  // no good quote to fall back on: an error, still without calling
  const hub2 = new SourceHub(ctxWith((async () => { calls++; return json({}, 429); }) as unknown as typeof fetch, { nowMs: () => now }));
  limited = true; const c0 = calls; const r2 = await hub2.fetch([p]); assert.match(r2.obs.get("A")![0]!.err!, /429/);
  now += 1000; const r3 = await hub2.fetch([p]); assert.equal(calls, c0 + 1); assert.match(r3.obs.get("A")![0]!.err!, /backing off/);
});
test("SourceHub: a hung kind times out without blocking the others", async () => {
  const f = (async (url: string) => { if (url.includes("c.example")) await new Promise((r) => setTimeout(r, 400)); return json({ m1: { usdPrice: 1 } }); }) as unknown as typeof fetch;
  const hub = new SourceHub(ctxWith(f), DEFAULT_MIN_INTERVAL_MS, 100);
  const r = await hub.fetch([pol("A", [{ kind: "coingecko", coinId: "solana", maxAgeSec: 60 }, { kind: "jupiter-v3", mint: "m1", maxAgeSec: 5 }])]);
  assert.match(r.obs.get("A")![0]!.err!, /timed out/); assert.equal(r.obs.get("A")![1]!.price, 1);
});
test("fixed source is refused unless allowed (tests only)", async () => {
  const hub = new SourceHub(ctxWith(fetch, { allowFixed: false }));
  const r = await hub.fetch([pol("A", [{ kind: "fixed", price: 1, maxAgeSec: 5 }, { kind: "fixed", price: 2, maxAgeSec: 5 }])]);
  assert.match(r.obs.get("A")![0]!.err!, /not allowed/);
});

test("a pool with concentrated liquidity: only what lies at its price counts, whatever its vaults hold, and one with nothing there has no price", () => {
  const v = DEXES["orca-whirlpool"].view(buf("orca_sol_usdc")), p = decodeWhirlpool(buf("orca_sol_usdc")), sqrt = Number(p.sqrtPrice) / 2 ** 64, [a, b] = v.depth!;
  assert.ok(Math.abs(Number(a) / (Number(p.liquidity) / sqrt) - 1) < 1e-6); assert.ok(Math.abs(Number(b) / (Number(p.liquidity) * sqrt) - 1) < 1e-6); assert.ok(Math.abs(Number(b) / Number(a) / v.raw! - 1) < 1e-6, "both sides are worth the same at the price"); assert.equal(v.dry, false);
  assert.ok(poolSpot(v, solUsdc) > 0); assert.throws(() => poolSpot({ ...v, dry: true }, solUsdc), /has no liquidity at its price/);
});
