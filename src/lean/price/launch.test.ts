/**
 * The ten markets of the launch on their own pools, as they were on mainnet on 26 December 2026 (__fixtures__/launch-pools.json: 13 pools with vaults, steps and fee settings, one slot; DexScreener's price of each pool then).
 * Five kinds of pools: Orca Whirlpool (PENGU, ZEC), PumpSwap (PENGU, CLAUDIA, AgenC), Raydium AMM v4 (Fartcoin, WIF, jellyjelly, RAY), Raydium CLMM (BIRB), Raydium CPMM (USELESS).
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { inflateSync } from "node:zlib";
import { Keypair, PublicKey } from "@solana/web3.js";
import type { PoolLeg } from "../pushfeed/policy.ts";
import { capOf, createPrices } from "./index.ts";
import type { Account } from "./nodes.ts";
import { More, Plan, says, type MarketCfg, type Says } from "./pools.ts";
import { Rooms } from "./room.ts";
import { sleep } from "./settings.ts";

const F = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "__fixtures__", "launch-pools.json"), "utf8")) as { markets: MarketCfg[]; dexscreener: Record<string, { base: string; usd: number }>; accounts: Record<string, [string, string] | null> };
type World = Map<string, Account | null>;
const chain = (): World => new Map(Object.entries(F.accounts).map(([k, a]) => [k, a && { owner: a[0], data: inflateSync(Buffer.from(a[1], "base64")) }]));
/** as the engine asks: what is missing is asked for again, of the same moment */
const ask = (m: MarketCfg, w: World, deep: boolean): Says | undefined => { const plan = new Plan(); for (let i = 0; i < 4; i++) try { return says(m, new Map(plan.keys(m, deep).map((k) => [k, w.get(k) ?? null])), plan, deep); } catch (e) { if (!(e instanceof More)) throw e; } return undefined; };
const changed = (w: World, k: string, f: (d: Buffer) => void): World => { const a = w.get(k)!, data = Buffer.from(a.data); f(data); return new Map(w).set(k, { ...a, data }); };
/** where each kind keeps its two tokens, its two vaults and (the kinds with a stated price) its root and liquidity; written down here again, not taken from pools.ts */
const AT: Record<string, { mints: [number, number]; vaults: [number, number]; root?: number; liquidity?: number; mark?: boolean }> = {
  "raydium-amm-v4": { mints: [400, 432], vaults: [336, 368] }, "raydium-cpmm": { mints: [168, 200], vaults: [72, 104], mark: true }, pumpswap: { mints: [43, 75], vaults: [139, 171], mark: true },
  "raydium-clmm": { mints: [73, 105], vaults: [137, 169], root: 253, liquidity: 237, mark: true }, "orca-whirlpool": { mints: [101, 181], vaults: [133, 213], root: 65, liquidity: 49, mark: true } };
const key = (d: Buffer, o: number) => new PublicKey(d.subarray(o, o + 32)).toBase58(), get128 = (d: Buffer, o: number) => d.readBigUInt64LE(o) | (d.readBigUInt64LE(o + 8) << 64n), put128 = (d: Buffer, o: number, v: bigint) => { d.writeBigUInt64LE(v & (2n ** 64n - 1n), o); d.writeBigUInt64LE(v >> 64n, o + 8); };
const times = (v: bigint, x: number) => (v * BigInt(Math.round(x * 1e9))) / 1_000_000_000n;
/** a pool's vaults, the token's own first */
const vaults = (w: World, l: PoolLeg): [string, string] => { const d = w.get(l.pool)!.data, o = AT[l.dex]!, v = o.vaults.map((x) => key(d, x)) as [string, string]; return key(d, o.mints[0]) === l.baseMint ? v : [v[1], v[0]]; };
const pay = (w: World, vault: string, x: number) => changed(w, vault, (d) => { d.writeBigUInt64LE(times(d.readBigUInt64LE(64), x), 64); });

test("the ten markets are these kinds of pools", () => assert.deepEqual(Object.fromEntries(F.markets.map((m) => [m.id, m.pools.map((p) => p.dex).join(" ")])), {
  PENGU: "orca-whirlpool pumpswap", Fartcoin: "raydium-amm-v4", WIF: "raydium-amm-v4", BIRB: "raydium-clmm", jellyjelly: "raydium-amm-v4", USELESS: "raydium-cpmm", ZEC: "orca-whirlpool orca-whirlpool", RAY: "raydium-amm-v4 raydium-amm-v4", CLAUDIA: "pumpswap", AgenC: "pumpswap" }));

for (const m of F.markets) for (const l of m.pools) test(`${m.id}, ${l.dex} against ${l.quoteMint.startsWith("So1") ? "SOL" : "USDC"}: DexScreener's price; what does not read as this pool says nothing; without a vault no depth; a thin side is the depth`, () => {
  const w = chain(), one = { ...m, pools: [l] }, o = AT[l.dex]!, px = (x: World) => ask(one, x, false)?.px, deep = (x: World) => ask(one, x, true), now = px(w)!, all = deep(w)!, shown = F.dexscreener[l.pool]!, [base, quote] = vaults(w, l);
  // the right reading, twice: price of a program that is not ours, and the money in the vaults
  assert.equal(shown.base, l.baseMint); assert.ok(Math.abs(now / shown.usd - 1) < 0.02, `${now}, DexScreener ${shown.usd}`); assert.equal(all.px, now); assert.ok(all.depth > 100_000 && capOf(all.depth, all.feeBp, 0) > 10, `$${all.depth}, ${all.feeBp} bp`);
  // wrong ones
  const at = (f: (d: Buffer) => void) => changed(w, l.pool, f), nothing = (x: World, why: string) => { assert.equal(px(x), undefined, why); assert.equal(deep(x)?.depth, undefined, why); };
  nothing(new Map(w).set(l.pool, null), "not there"); nothing(new Map(w).set(l.pool, { ...w.get(l.pool)!, owner: "11111111111111111111111111111111" }), "of another program"); nothing(new Map(w).set(l.pool, { ...w.get(l.pool)!, data: w.get(l.pool)!.data.subarray(0, -3) }), "three bytes short (PumpSwap has accounts of 300 and of 301)");
  if (o.mark) nothing(at((d) => { d[3]! ^= 1; }), "not marked as such a pool"); for (const x of o.mints) nothing(at((d) => { Keypair.generate().publicKey.toBuffer().copy(d, x); }), "of another token");
  // a pool that names somebody else's vault, or one that is away
  for (const v of [base, quote]) for (const x of [null, { ...w.get(v)!, data: w.get(v)!.data.subarray(0, 60) }, { ...w.get(v)!, data: w.get(v === base ? quote : base)!.data }, /* frozen: nobody can trade there */ changed(w, v, (d) => { assert.equal(d[108], 1); d[108] = 2; }).get(v)!]) { const y = new Map(w).set(v, x); assert.equal(deep(y)?.depth, undefined); if (!o.root) assert.equal(px(y), undefined); else assert.equal(px(y), now, "its price is stated by the pool itself"); }
  // one side nearly empty: a hundredth of the money is a hundredth of the depth. (In an ordinary pool less of the token is a higher price, and the quote side stays what it is)
  const thin = deep(pay(w, quote, 0.01))!; assert.ok(thin.depth < 0.03 * all.depth, `quote side: $${thin.depth} of $${all.depth}`); const few = deep(pay(w, base, 0.01))!; if (o.root) assert.ok(few.depth < 0.03 * all.depth, `$${few.depth} of $${all.depth}`); else assert.ok(few.px! > 50 * now && few.depth <= all.depth * 1.01);
});

for (const id of ["PENGU", "ZEC", "RAY"]) test(`${id}, two pools: one 3 % off, away or unreadable stops the market; it does not go on with the other one`, () => {
  const m = F.markets.find((x) => x.id === id)!, w = chain(); assert.ok(ask(m, w, false)!.px); for (const l of m.pools) {
    assert.equal(ask(m, new Map(w).set(l.pool, null), false), undefined); const o = AT[l.dex]!; assert.equal(ask(m, o.root ? changed(w, l.pool, (d) => put128(d, o.root!, times(get128(d, o.root!), 1.015))) : pay(w, vaults(w, l)[1], 1.03), false)?.px, undefined);
  }
});

test("three pools: the room counts the two smallest, whose middle price it is, and the volume in the same part: who owns two and empties them sets a price at which nearly nothing can be opened", () => {
  const w = chain(), m = { ...F.markets.find((x) => x.id === "Fartcoin")!, maxSpreadBps: 200, dexVol24hUsd: 10_000_000 }, real = m.pools[0]!, one = ask(m, w, true)!;
  /** a copy of the pool with vaults of its own that hold `part` of the money, the quote side `push` times that */
  const copy = (part: number, push = 1): PoolLeg => {
    const quote = vaults(w, real)[1], d = Buffer.from(w.get(real.pool)!.data), at = Keypair.generate().publicKey.toBase58(); for (const o of [192, 200]) d.writeBigUInt64LE(0n, o); // (nothing is owed yet)
    for (const o of AT[real.dex]!.vaults) { const v = key(d, o), mine = Keypair.generate().publicKey; w.set(mine.toBase58(), { ...w.get(v)!, data: pay(w, v, part * (v === quote ? push : 1)).get(v)!.data }); mine.toBuffer().copy(d, o); }
    w.set(at, { ...w.get(real.pool)!, data: d }); return { ...real, pool: at };
  };
  const say = (...pools: PoolLeg[]) => ask({ ...m, pools }, w, true)!, near = (x: number, y: number) => assert.ok(Math.abs(x / y - 1) < 0.01, `${x}, not ${y}`), two = say(real, copy(0.3)), full = say(real, copy(0.3), copy(0.4)), dust = say(real, copy(1e-5, 2), copy(1e-5, 2.2));
  near(one.share, 1); near(two.depth, 1.3 * one.depth); near(two.share, 1); near(full.px!, one.px!); near(full.depth, 0.7 * one.depth); near(full.share, 0.7 / 1.7); near(dust.px!, 2 * one.px!); assert.ok(dust.depth < 200 && dust.share < 1e-4, `$${dust.depth}`);
  let t = 1_800_000_000_000; const rooms = new Rooms({ now: () => t, store: { get: () => undefined, set: () => {} }, log: () => {} } as never, false), minute = (s: Says) => { for (const i of [0, 1, 2]) rooms.say(m, i, s); rooms.minute([m.id]); t += 60_000; };
  for (let i = 0; i < 12 * 60; i++) minute(full); assert.ok(rooms.room(m.id) > 4_000, `$${rooms.room(m.id)} while they are full`); minute(dust); assert.ok(rooms.room(m.id) < 1, `$${rooms.room(m.id)} once they are empty`);
});

/** what one provider can say of all pools at once */
const LIES: Record<string, (w: World) => World> = {
  "every price 30 % up": (w) => F.markets.flatMap((m) => m.pools).reduce((x, l) => { const o = AT[l.dex]!; if (!o.root) return pay(x, vaults(w, l)[0], 1 / 1.3); const first = key(w.get(l.pool)!.data, o.mints[0]) === l.baseMint; return changed(x, l.pool, (d) => put128(d, o.root!, times(get128(d, o.root!), first ? Math.sqrt(1.3) : Math.sqrt(1 / 1.3)))); }, w),
  "every price 1 % down": (w) => F.markets.flatMap((m) => m.pools).reduce((x, l) => { const o = AT[l.dex]!; if (!o.root) return pay(x, vaults(w, l)[0], 1.01); const first = key(w.get(l.pool)!.data, o.mints[0]) === l.baseMint; return changed(x, l.pool, (d) => put128(d, o.root!, times(get128(d, o.root!), first ? Math.sqrt(0.99) : Math.sqrt(1 / 0.99)))); }, w),
  "a hundred times the money": (w) => F.markets.flatMap((m) => m.pools).reduce((x, l) => { const o = AT[l.dex]!, y = vaults(w, l).reduce((z, v) => pay(z, v, 100), x); return o.liquidity ? changed(y, l.pool, (d) => put128(d, o.liquidity!, get128(d, o.liquidity!) * 100n)) : y; }, w),
  "no vault is there": (w) => F.markets.flatMap((m) => m.pools).reduce((x, l) => vaults(w, l).reduce((y, v) => new Map(y).set(v, null), x), w),
};
for (const [what, lie] of Object.entries(LIES)) test(`the ten markets, one provider lies: ${what}. Prices for robots, buyers and sellers are the pools', the room is that of the real depth`, { timeout: 60_000 }, async () => {
  // the clock runs 20 times as fast; each of the three is the liar in a run of its own
  await Promise.all([0, 1, 2].map(async (liar) => {
    const SPEED = 20, t0 = Date.now(), now = () => t0 + (Date.now() - t0) * SPEED, truth = chain(), lies = lie(truth), slot = () => Math.floor(now() / 400), js = (a?: Account | null) => (a ? { owner: a.owner, data: [a.data.toString("base64"), "base64"] } : null);
    const env = { now, log: () => {}, store: { get: () => undefined, set: () => {} }, sleep: (n: number) => sleep(n / SPEED), fetch: (async (u: string, o: { body: string }) => { const j = JSON.parse(o.body), w = u.includes(`p${liar}`) ? lies : truth; return Response.json({ result: j.method === "getSlot" ? slot() : { context: { slot: slot() }, value: j.params[0].map((k: string) => js(w.get(k))) } }); }) as unknown as typeof fetch };
    const p = createPrices(env, { providers: [0, 1, 2].map((i) => ({ url: `https://p${i}/` })), markets: F.markets, devnet: false });
    try {
      await sleep((4 * 60_000) / SPEED);
      for (const m of F.markets) {
        const real = ask(m, truth, true)!, same = (x: number | undefined, who: string) => assert.ok(x !== undefined && Math.abs(x / real.px! - 1) < 1e-9, `${m.id}, provider ${liar + 1} lies, ${who}: ${x}, the pools have ${real.px}`);
        same((await p.robot(m.id))?.px, "robot"); const [long, short] = await Promise.all([p.order(m.id, "long"), p.order(m.id, "short")]); same(long?.px, "buyer"); same(short?.px, "seller");
        const cap = capOf(real.depth, real.feeBp, 0), room = p.room(m.id), most = (0.1 * cap * (now() - t0)) / 3_600_000; assert.ok(room > 0.3 * most && room <= most * 1.001, `${m.id}, provider ${liar + 1} lies: room $${room}, the real depth gives $${most} by now`);
      }
    } finally { p.stop(); }
  }));
});
