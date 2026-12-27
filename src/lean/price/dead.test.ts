/**
 * A pool that nobody can trade in (closed, empty, frozen, no liquidity at its price) has no vote: of three pools the two others go on, when they agree. One pool alone never speaks for a feed of two or three, and what a picture
 * lacks is no dead pool. (oracle-keeper#618. The chain is that of corpus/; real accounts of all six kinds from __fixtures__.)
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { inflateSync } from "node:zlib";
import { PublicKey } from "@solana/web3.js";
import type { PoolLeg } from "../pushfeed/policy.ts";
import { Pool, USDC, type PoolState } from "./corpus/chain.ts";
import { one as onePool, Sim, three, two, type MarketSpec, type OrderRec, type RobotRec } from "./corpus/sim.ts";
import { rng } from "./corpus/world.ts";
import type { Account } from "./nodes.ts";
import { More, Plan, says, type MarketCfg, type Says } from "./pools.ts";
import { capOf } from "./room.ts";

const load = (n: string) => JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "__fixtures__", `${n}.json`), "utf8"));
type World = Map<string, Account | null>;
const ask = (m: MarketCfg, w: World, deep: boolean, plan = new Plan()): Says | undefined => { for (let i = 0; i < 4; i++) try { return says(m, new Map(plan.keys(m, deep).map((k) => [k, w.get(k) ?? null])), plan, deep); } catch (e) { if (!(e instanceof More)) throw e; } return undefined; };
const changed = (w: World, k: string, f: (d: Buffer) => void): World => { const a = w.get(k)!, data = Buffer.from(a.data); f(data); return new Map(w).set(k, { ...a, data }); }, key = (d: Buffer, o: number) => new PublicKey(d.subarray(o, o + 32)).toBase58();

// real accounts: the pool under test and its SOL leg; beside it two made ones, 0.2 % below and 1 % above it
const F = load("launch-pools") as { markets: MarketCfg[]; accounts: Record<string, [string, string] | null> }, U = load("pools-user");
const chain = (): World => new Map<string, Account | null>([...Object.entries(F.accounts).map(([k, a]) => [k, a && { owner: a[0], data: inflateSync(Buffer.from(a[1], "base64")) }] as const), ...["account", "vaultA", "vaultB"].map((k) => U.damm2_met_usdc[k]).map((r: { address: string; owner: string; data: string }) => [r.address, { owner: r.owner, data: Buffer.from(r.data, "base64") }] as const)]);
const PUMP = PublicKey.findProgramAddressSync([Buffer.from("global_config")], new PublicKey("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA"))[0].toBase58();
/** how each kind is closed, where its vaults are named, and (the kinds that state a price) its liquidity */
const KINDS: Record<string, { close?: (d: Buffer) => void; vaults: [number, number]; liquidity?: number }> = {
  "raydium-amm-v4": { close: (d) => { d.writeBigUInt64LE(4n, 0); }, vaults: [336, 368] }, "raydium-cpmm": { close: (d) => { d[329]! |= 4; }, vaults: [72, 104] }, pumpswap: { vaults: [139, 171] },
  "raydium-clmm": { close: (d) => { d[389]! |= 16; }, vaults: [137, 169], liquidity: 237 }, "orca-whirlpool": { vaults: [133, 213], liquidity: 49 }, "meteora-damm-v2": { close: (d) => { d[481] = 1; }, vaults: [232, 264], liquidity: 360 } };
const LEGS = [...F.markets.flatMap((m) => m.pools.map((l) => ({ l, quote: m.quote }))), { l: U.damm2_met_usdc.leg as PoolLeg, quote: undefined }], first = (dex: string) => LEGS.find((x) => x.l.dex === dex)!;
for (const [dex, K] of Object.entries(KINDS)) test(`${dex}: closed, empty, frozen or without liquidity it has no vote, and the two others give their mean; what cannot be read is no dead pool, and then nobody has a price`, () => {
  const { l, quote } = first(dex), base = chain(), solo: MarketCfg = { id: "x", pools: [l], ...(quote ? { quote } : {}), maxSpreadBps: 200, dexVol24hUsd: 0 }, px = ask(solo, base, false)!.px!;
  const made = [0.998, 1.01].map((x, i) => new Pool({ name: `beside ${dex} ${i}`, kind: "cp", base: l.baseMint, quote: USDC, baseDecimals: l.baseDecimals, quoteDecimals: 6, price: px * x, depth: 100_000, feeBps: 25 }));
  for (const p of made) for (const [k, a] of p.accounts(0)) base.set(k, a); const at3: MarketCfg = { ...solo, pools: [l, ...made.map((p) => p.leg)] }, at2: MarketCfg = { ...solo, pools: [l, made[0]!.leg] }, d = base.get(l.pool)!.data, vaults = K.vaults.map((o) => key(d, o)) as [string, string];
  assert.ok(Math.abs(ask(at3, base, false)!.px! / px - 1) < 1e-12, "alive: the middle one"); const mean = (px * (0.998 + 1.01)) / 2, all = ask(at3, base, true)!;
  const dead: [string, World, boolean][] = [...(K.close ? [["closed", changed(base, l.pool, K.close), false] as [string, World, boolean]] : []), ...(dex === "pumpswap" ? [["closed", changed(base, PUMP, (x) => { x[56]! |= 8; }), false] as [string, World, boolean]] : []),
    ...(K.liquidity ? [["nothing at its price", changed(base, l.pool, (x) => { x.fill(0, K.liquidity!, K.liquidity! + 16); }), false] as [string, World, boolean]] : vaults.map((v): [string, World, boolean] => ["empty", changed(changed(base, v, (x) => { x.writeBigUInt64LE(0n, 64); }), l.pool, (x) => { if (dex === "raydium-amm-v4") x.fill(0, 192, 208); if (dex === "raydium-cpmm") for (const o of [341, 349, 357, 365, 397, 405]) x.fill(0, o, o + 8); if (dex === "pumpswap" && x.length >= 261) x.fill(0, 245, 261); }), false])),
    // (the kinds that state a price are seen to be frozen when their depth is read)
    ...vaults.map((v): [string, World, boolean] => ["frozen", changed(base, v, (x) => { x[108] = 2; }), !!K.liquidity])];
  for (const [why, w, deepOnly] of dead) for (const deep of deepOnly ? [true] : [false, true]) {
    const plan = new Plan(), s = ask(at3, w, deep, plan); assert.ok(s?.px && Math.abs(s.px / mean - 1) < 1e-9, `${why}, deep ${deep}: ${s?.px} is not ${mean}`); assert.equal(plan.mute.get(l.pool), why); assert.equal(plan.mute.size, 1);
    if (deep) { assert.ok(s.depth <= all.depth && s.depth > 0 && s.share === 0 && s.feeBp === all.feeBp, JSON.stringify([s, all])); }
    assert.equal(ask(at2, w, deep), undefined, `${why}: one of two is left`); assert.equal(ask(solo, w, deep), undefined, `${why}: none is left`);
    const both = changed(w, made[0]!.vaultQuote, (x) => { x.writeBigUInt64LE(0n, 64); }); assert.equal(ask(at3, both, deep), undefined, `${why}: one of three is left`);
    const off = new Map(w); for (const [k, a] of made[1]!.encode({ price: px * 1.02, depth: 100_000 })) off.set(k, a); assert.equal(ask(at3, off, deep)?.px, undefined, `${why}: the two others are 2.2 % apart`);
    ask(at3, base, deep, plan); assert.equal(plan.mute.size, 0, "it lives again");
  }
  const a = base.get(l.pool)!, wrong: [string, World][] = [["not there", new Map(base).set(l.pool, null)], ["another owner", new Map(base).set(l.pool, { ...a, owner: "11111111111111111111111111111111" })], ["another size", new Map(base).set(l.pool, { ...a, data: a.data.subarray(0, -3) })]];
  if (!K.liquidity) wrong.push(["a vault is not there", new Map(base).set(vaults[0], null)], ["not its vault", new Map(base).set(vaults[0], { ...base.get(vaults[0])!, data: base.get(vaults[1])!.data })]); if (dex === "pumpswap") wrong.push(["no switch", new Map(base).set(PUMP, null)]);
  for (const [why, w] of wrong) for (const deep of [false, true]) assert.equal(ask(at3, w, deep), undefined, why);
  if (quote) for (const why of ["dead", "not there"]) assert.equal(ask(at3, why === "dead" ? changed(base, quote.pool, (x) => { x.fill(0, 49, 65); }) : new Map(base).set(quote.pool, null), false), undefined, `the SOL pool is ${why}`);
});

test("no room grows because a pool dies: 3,000 feeds of three pools, any depth, fee and volume", () => {
  const rnd = rng(4); let smaller = 0;
  for (let i = 0; i < 3_000; i++) {
    const pools = [0, 1, 2].map((k) => new Pool({ name: `r${k}`, kind: rnd() < 0.5 ? "cp" : "cl", base: PublicKey.default.toBase58(), quote: USDC, baseDecimals: 6, quoteDecimals: 6, price: 1, depth: 10 ** (2 + 5 * rnd()), feeBps: [1, 5, 25, 100][Math.floor(4 * rnd())]! })), vol = rnd() < 0.3 ? 0 : 10 ** (8 * rnd());
    const m: MarketCfg = { id: "x", pools: pools.map((p) => p.leg), maxSpreadBps: 200, dexVol24hUsd: vol }, w = (gone: number): World => new Map(pools.flatMap((p, k) => [...p.encode({ price: 1, depth: k === gone ? 0 : p.last.depth })])), cap = (s?: Says) => (s ? capOf(s.depth, s.feeBp, vol * s.share) : 0), before = cap(ask(m, w(-1), true));
    for (const k of [0, 1, 2]) { const after = cap(ask(m, w(k), true)); assert.ok(after <= before * (1 + 1e-9), `${after} after ${before}`); if (after > 0) smaller++; }
  }
  assert.ok(smaller > 5_000, `${smaller}`);
});

// --- in time, with three providers
const cp = (depth = 100_000, price?: number) => ({ kind: "cp" as const, depth, ...(price ? { price } : {}) }), pool = (s: Sim, i: number) => s.m().pools[i]!, depth = (s: Sim, t: number, i: number, usd: number) => s.at(t, () => pool(s, i).set(s.slot + 1, { depth: usd }));
async function scene(spec: MarketSpec, to: number, make: (s: Sim) => void, look: (s: Sim) => void, seed = 1) { const s = await Sim.make({ markets: [spec], seed, devnet: true }); try { s.start(); make(s); s.robot("A", 2); s.orders("A", 5, 30); await s.run(to); look(s); } finally { s.close(); } }
/** what the pools i that live had between two slots */
const span = (s: Sim, which: number[], a: number, b: number) => { let lo = Infinity, hi = 0; for (let k = a; k <= b; k++) for (const i of which) { const p = pool(s, i).at(k).price; lo = Math.min(lo, p); hi = Math.max(hi, p); } return { lo, hi }; };
const within = (s: Sim, which: number[], from: number, to: number, slack = 1e-6) => { const o = { from, to, slack }; s.checkRobot("A", { ...o, range: (r: RobotRec) => span(s, which, s.slotAt(r.t - 25), r.retSlot) }); s.checkOrders("A", { ...o, range: (r: OrderRec) => span(s, which, r.arrSlot, r.retSlot) }); };
const health = (s: Sim) => (JSON.parse(s.impl.health()) as { markets: Record<string, { dead?: Record<string, string> }> }).markets.A!.dead;

for (const [what, i, make] of [["all of a Whirlpool's liquidity leaves", 1, (s: Sim) => depth(s, 100, 1, 0)], ["an ordinary pool is emptied", 2, (s: Sim) => depth(s, 100, 2, 0)],
  ["nobody does anything: the token rises past the Whirlpool's last step", 1, (s: Sim) => { for (let k = 1; k <= 30; k++) s.at(60 + 2 * k, () => s.move("A", 1 + 0.15 * k)); }]] as const)
  test(`three pools, ${what}: no beat and no order without a price, before, while and after; the health names it`, () => scene(three(), 260, (s) => { make(s); s.at(90, () => { if (what.startsWith("nobody")) return; assert.equal(health(s), undefined, "nothing is said of pools that live"); }); }, (s) => { within(s, [0, 1, 2].filter((k) => k !== i), 30, 240); assert.deepEqual(health(s), { [pool(s, i).address]: i === 1 ? "nothing at its price" : "empty" }); }));

test("two pools and one is dead, one pool and it is dead, three and two are dead: no price, the health names them, and all go on within 25 s when they live again", async () => {
  for (const [spec, gone] of [[two(), [1]], [two(), [0]], [onePool(), [0]], [three(), [0, 1]], [three(), [1, 2]]] as [MarketSpec, number[]][]) await scene(spec, 330, (s) => { for (const i of gone) { depth(s, 100, i, 0); depth(s, 200, i, 100_000); } s.at(190, () => assert.deepEqual(Object.keys(health(s) ?? {}).sort(), gone.map((i) => pool(s, i).address).sort())); }, (s) => {
    s.checkRobot("A", { from: 30, to: 98 }); s.checkRobot("A", { from: 120, to: 198, none: "all" }); s.checkOrders("A", { from: 105, to: 185, none: "all" }); s.checkRobot("A", { from: 226 }); s.checkOrders("A", { from: 205 }); assert.equal(health(s), undefined);
  });
});

test("what is not there or cannot be read is no dead pool: no price while it is so", async () => {
  for (const x of [{ gone: true }, { broken: true }] as Partial<PoolState>[]) await scene(three(), 200, (s) => s.at(100, () => pool(s, 1).set(s.slot + 1, x)), (s) => { s.checkRobot("A", { from: 125, none: "all" }); s.checkOrders("A", { from: 105, none: "all" }); });
});

test("who owns the third pool wins nothing: alive at any price, dead for one slot or for minutes, in any order, the price is one that the two others had (8 worlds)", async () => {
  for (let seed = 1; seed <= 8; seed++) await scene({ id: "A", pools: [cp(100_000, 1), cp(100_000, 1.009), cp(50_000, 1)] }, 200, (s) => {
    let next = 0; s.every(0.2, () => { if (s.slot < next) return; const long = s.random() < 0.3; next = s.slot + 1 + Math.floor(s.random() * (long ? 100 : 4)); pool(s, 2).set(s.slot + 1, s.random() < 0.5 ? { depth: 0 } : { depth: 10 ** (5 * s.random()), price: s.random() < 0.5 ? 0.001 : 1_000 * s.random() }); }, 40);
  }, (s) => { const o = { from: 30, slack: 1e-6, none: "ok" as const }; s.checkRobot("A", { ...o, range: () => ({ lo: 1, hi: 1.009 }) }); s.checkOrders("A", { ...o, range: () => ({ lo: 1, hi: 1.009 }) }); const got = s.robotRecs.filter((r) => r.t > 30 && r.res).length, all = s.robotRecs.filter((r) => r.t > 30).length; assert.ok(got > 0.9 * all, `${got} of ${all} beats`); }, seed);
});

test("who owns one pool and pushes another one past its last step moves the price by half of the spread at most, and beyond the spread there is none", async () => {
  for (const [at, none] of [[1.0195, false], [1.03, true]] as const) await scene({ id: "A", pools: [cp(), { kind: "cl", depth: 100_000 }, cp(5_000)] }, 220, (s) => s.at(100, () => { pool(s, 1).set(s.slot + 1, { price: 6 }); pool(s, 2).set(s.slot + 1, { price: at }); }), (s) => {
    if (none) { s.checkRobot("A", { from: 125, none: "all" }); s.checkOrders("A", { from: 105, none: "all" }); return; } const o = { from: 125, slack: 1e-6, range: () => ({ lo: 1, hi: (1 + at) / 2 }) }; s.checkRobot("A", o); s.checkOrders("A", o); assert.ok(s.posted("A", 219)! < 1.01);
  });
});

test("the providers see it at different slots (one is 40 behind, or stands), or one says of a good pool that it is dead, or of a dead one that it lives: every beat and order has a price of the pools that live", async () => {
  const dead = (i: number) => (s: PoolState, p: Pool): PoolState => (p.o.name === `A ${i}` ? { ...s, depth: 0 } : s), alive = (s: PoolState, p: Pool): PoolState => (p.o.name === "A 1" ? { ...s, depth: 100_000, price: 0.5 } : s);
  for (const bad of [0, 1, 2]) for (const fault of [{ lag: 40 }, { lie: dead(0) }, { lie: alive }]) await scene({ id: "A", pools: [cp(100_000, 1), { kind: "cl", depth: 100_000 }, cp(100_000, 1.004)] }, 150, (s) => { s.at(20, () => { s.world.providers[bad]!.fault = fault; }); depth(s, 80, 1, 0); }, (s) => { within(s, [0, 2], 30, 138); assert.ok(!(pool(s, 0).address in (health(s) ?? {})), "one alone raises no alarm"); }, bad + 1);
});
