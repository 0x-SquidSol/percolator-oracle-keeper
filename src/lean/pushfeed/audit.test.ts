/** Findings of the audit of 25 Dec 2026 against the pushers, each as a case that failed before its fix. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Keypair, PublicKey, type AccountInfo } from "@solana/web3.js";
import { FEED_SIZE, ROOT_SIZE, SET_SIZE, deriveRoot } from "./client.ts";
import { loadPolicy } from "./policy.ts";
import { PushFeedPusher } from "./pusher.ts";
import { pythHermes } from "./sources/pyth-hermes.ts";
import { DEXES, PoolReader, holdMsFor, type PoolConn } from "./sources/pool.ts";
import { UserFeeds, type FeedConn } from "./user-feeds.ts";
import { expandUserPolicy, memoText, type FeedEvent } from "./user-policy.ts";
import { computeValue } from "./value.ts";
import { RELAY_CFG_SIZE, RELAY_VERSION, SOURCE_PUSH } from "../rewrite/vendor/companions/feedrelay.js";

const key = () => Keypair.generate().publicKey, USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const acct = (data: Buffer, owner: PublicKey): AccountInfo<Buffer> => ({ data, owner, lamports: 1, executable: false });

test("a source that comes back with an older time than our last post is left out; the others are enough", () => {
  const p = { unitExp: -6, minSources: 2, maxSpreadBps: 200 } as any, a = (id: string, time: number) => ({ kind: "pool", id, maxAgeSec: 60, price: 1, time }), o = { maxAgeSecs: 60n, storedPubTime: 1_000n };
  const r = computeValue(p, [a("a", 1_005), a("b", 1_005), a("c", 970)], 1_005, o); assert.ok(r.ok); assert.equal(r.pubTime, 1_005n); assert.equal(r.used.length, 2);
  const no = computeValue(p, [a("a", 1_005), a("b", 980), a("c", 970)], 1_005, o); assert.ok(!no.ok); assert.equal(no.reason, "pubtime_regress");
});

test("Pyth's own doubt counts: a price with 50 % of confidence interval is none, one with 1 % is", async () => {
  const ask = async (conf: string) => (await pythHermes([{ id: "x", spec: { kind: "pyth-hermes", feedId: "ab".repeat(32), maxAgeSec: 10 } }], { fetchFn: async () => new Response(JSON.stringify({ parsed: [{ id: "ab".repeat(32), price: { price: "10000000000", conf, expo: -8, publish_time: 5 } }] })), nowMs: () => 5_000, timeoutMs: 1_000, hermes: { url: "https://h.example" } } as any)).get("x");
  assert.ok((await ask("5000000000")) instanceof Error); assert.deepEqual(await ask("100000000"), { price: 100, time: 5 }); assert.ok((await ask("x")) instanceof Error);
});

/** the smallest accounts that parse: price 1, active liquidity `liq`, for DAMM v2 the fee mode */
const pools: [string, number, number[], number, number, number, number][] = [["orca-whirlpool", 653, [63, 149, 209, 12, 225, 128, 99, 9], 65, 101, 181, 49], ["raydium-clmm", 1_544, [247, 237, 227, 245, 215, 195, 222, 70], 253, 73, 105, 237], ["meteora-damm-v2", 1_112, [241, 154, 109, 4, 17, 177, 109, 188], 456, 168, 200, 360]];
for (const [dex, len, disc, sqrt, mintA, mintB, liq] of pools) test(`${dex}: no active liquidity, no price`, async () => {
  const mint = key(), leg = { dex, pool: key().toBase58(), baseMint: mint.toBase58(), quoteMint: USDC, baseDecimals: 6, quoteDecimals: 6 } as any, d = Buffer.alloc(len); Buffer.from(disc).copy(d); d.writeBigUInt64LE(1n, sqrt + 8); mint.toBuffer().copy(d, mintA); new PublicKey(USDC).toBuffer().copy(d, mintB); if (dex === "raydium-clmm") d[233] = d[234] = 6;
  const r = new PoolReader({ async getMultipleAccountsInfo(k) { return k.map(() => acct(d, new PublicKey(DEXES[leg.dex as keyof typeof DEXES].program))); } }), read = async () => [...(await r.sample([leg])).values()][0];
  assert.match(String(await read()), /no liquidity/); d.writeBigUInt64LE(7n, liq + (dex === "meteora-damm-v2" ? 8 : 0)); assert.equal(await read(), null); if (dex === "meteora-damm-v2") { d[484] = 1; assert.equal(await read(), null); d[484] = 2; assert.match(String(await read()), /not known here/); }
});

test("a reading stands for 1.5 ticks, not for the whole window; and a clock that is set back adds nothing", async () => {
  let t = 1_000_000, p = 1; const mint = key(), leg = { dex: "orca-whirlpool", pool: key().toBase58(), baseMint: mint.toBase58(), quoteMint: USDC, baseDecimals: 6, quoteDecimals: 6 } as any;
  const conn: PoolConn = { async getMultipleAccountsInfo(k) { return k.map(() => { const d = Buffer.alloc(653), q = BigInt(Math.round(Math.sqrt(p) * 2 ** 64)); Buffer.from([63, 149, 209, 12, 225, 128, 99, 9]).copy(d); d[49] = 1; d.writeBigUInt64LE(q & ((1n << 64n) - 1n), 65); d.writeBigUInt64LE(q >> 64n, 73); mint.toBuffer().copy(d, 101); new PublicKey(USDC).toBuffer().copy(d, 181); return acct(d, new PublicKey(DEXES["orca-whirlpool"].program)); }); } };
  const r = new PoolReader(conn, () => t, undefined, undefined, holdMsFor({ userFeeds: {}, tickMs: 2_000 })); for (let i = 0; i < 10; i++, t += 2_000) await r.sample([leg]); t += 17_000; p = 5; await r.sample([leg]); assert.ok(r.twap(leg, 20) instanceof Error, "the price from before the hole is not posted");
  const q = new PoolReader(conn, () => t); p = 100; for (let i = 0; i < 5; i++, t += 5_000) await q.sample([leg]); t -= 13_000; await q.sample([leg]); const w = q.twap(leg, 20); assert.ok(w instanceof Error || (Math.abs(w.price - 100) < 0.01 && w.coverageSec <= 20));
});

const pusher = (o: { back: number; until: number }) => {
  const prog = key(), set = key(), payer = Keypair.generate(), buf = Buffer.alloc(SET_SIZE); buf.writeUInt32LE(0x54455350, 0); payer.publicKey.toBuffer().copy(buf, 200); buf[244] = 1; let now = 1_800_000_060_000, slept = 0, ticks = 0;
  const p: PushFeedPusher = new PushFeedPusher({ conn: { async getMultipleAccountsInfoAndContext(keys: PublicKey[]) { if (++ticks === 1) now -= o.back; return { context: { slot: 1_000 }, value: keys.map((k) => (k.equals(set) ? acct(buf, prog) : null)) }; }, async getLatestBlockhash() { return { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1_150 }; }, async sendRawTransaction() { return "sig"; }, async getSignatureStatuses() { return { value: [null] }; }, async getBalance() { return 1_000_000_000; } } as any,
    programId: prog, set, payer, policies: [], hub: { async fetch() { return { obs: new Map(), kinds: new Map() }; } } as any, live: false, log: () => {}, tickMs: 2_000, tickPhaseMs: 500, now: () => now, sleep: async (ms) => { slept += ms; now += ms; if (slept >= o.until) p.stop(); } }); return p.run().then(() => ticks);
};
test("the clock of the machine is set back by a minute, or by a second: the pusher goes on", async () => { for (const back of [0, 1_000, 60_000]) { const n = await pusher({ back, until: 60_000 }); assert.ok(n >= 25 && n <= 32, `${back}: ${n} ticks`); } });

/** one feed, announced `age` seconds ago, and what the log and the relays of strangers say */
const feeds = (o: { age: number; sigs?: (f: string, at: number) => any[]; signer?: (sig: string, admin: PublicKey) => PublicKey; relays?: number; used?: boolean; per?: number }) => {
  const prog = key(), set = key(), admin = key(), feed = key(), core = key(), dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-audit-")), stateFile = path.join(dir, "s.json"), ev: FeedEvent = { pf: 1, op: "feed", f: feed.toBase58(), m: key().toBase58(), s: "TOK", d: 6, u: -6, p: [["wp", key().toBase58(), "USDC"]], t: "standard", g: [] }, root = Buffer.alloc(ROOT_SIZE), f = Buffer.alloc(FEED_SIZE);
  root.writeUInt32LE(0x54524650, 0); admin.toBuffer().copy(root, 8); f.writeUInt32LE(0x44454546, 0); f.writeInt8(-6, 38); set.toBuffer().copy(f, 40); loadPolicy(expandUserPolicy(ev)).hash.copy(f, 72); let now = 1_800_000_000_000, asked = 0; const at = now / 1_000;
  fs.writeFileSync(stateFile, JSON.stringify({ v: 1, program: prog.toBase58(), set: set.toBase58(), cursor: "done", feeds: [{ event: ev, createdAt: at - o.age }], pending: [], wakes: [], used: o.used ? [feed.toBase58()] : [], nextWalkAt: at + 3_600 }));
  const relays = Array.from({ length: o.relays ?? 0 }, () => { const b = Buffer.alloc(RELAY_CFG_SIZE); b.writeUInt32LE(0x594c5246, 0); b[4] = RELAY_VERSION; b[5] = SOURCE_PUSH; b[6] = 1; core.toBuffer().copy(b, 8); feed.toBuffer().copy(b, 72); prog.toBuffer().copy(b, 104); key().toBuffer().copy(b, 232); return { pubkey: key(), account: { data: b } }; }); let sigs = o.sigs?.(feed.toBase58(), at) ?? [];
  const conn: FeedConn = { async getSignaturesForAddress() { const x = sigs; sigs = []; return x; }, async getMultipleAccountsInfo(k) { return k.map((x) => (x.equals(feed) ? acct(f, prog) : x.equals(deriveRoot(prog)[0]) ? acct(root, prog) : null)); }, async getTransaction(s) { asked++; return { meta: { err: null }, transaction: { message: { staticAccountKeys: [o.signer!(s, admin)], header: { numRequiredSignatures: 1 } } } } as any; }, async getProgramAccounts() { return relays as any; } };
  const uf = new UserFeeds({ conn, programId: prog, set, adapterProgram: key(), coreProgram: core, relayProgram: key(), stateFile, log: () => {}, now: () => now, ...(o.per ? { marketsPerCheck: o.per } : {}) }); return { uf, asked: () => asked, pass: (ms: number) => { now += ms; }, end: () => fs.rmSync(dir, { recursive: true, force: true }) };
};

test("a crowd of strangers' wakes does not hide the one that the admin signed", async () => {
  const stranger = key(), x = feeds({ age: 5_000, sigs: (f, at) => [...Array.from({ length: 25 }, (_, i) => ({ signature: `no${i}`, err: null, memo: `[1] ${memoText({ pf: 1, op: "wake", f })}`, blockTime: at - 10 + i })), { signature: "yes", err: null, memo: `[1] ${memoText({ pf: 1, op: "wake", f })}`, blockTime: at - 20 }], signer: (s, admin) => (s === "yes" ? admin : stranger) });
  await x.uf.poll(); assert.equal(x.uf.active().length, 1); assert.ok(x.asked() <= 20); x.end();
});
test("wakes for a feed that was made a moment ago cost no request", async () => { const x = feeds({ age: 60, sigs: (f, at) => Array.from({ length: 25 }, (_, i) => ({ signature: `no${i}`, err: null, memo: `[1] ${memoText({ pf: 1, op: "wake", f })}`, blockTime: at - i })), signer: () => key() }); await x.uf.poll(); assert.equal(x.uf.active().length, 1); assert.equal(x.asked(), 0); x.end(); });

for (const relays of [5, 15]) test(`a dead feed that ${relays} relays of strangers point at (10 are read in one check) falls asleep`, async () => { const x = feeds({ age: 36_000, used: true, relays, per: 10 }); await x.uf.poll(); assert.equal(x.uf.active().length, 1); for (let i = 0; i < 25; i++) { x.pass(65_000); await x.uf.poll(); } assert.equal(x.uf.active().length, 0); x.end(); });

/** what lies at the price, not what lies in the vault: with one unit of liquidity anybody moves the price for nothing, while the vault holds the money of positions far away from it */
for (const [dex, len, disc, sqrt, mintA, mintB, liq] of pools) for (const quoteIsA of [false, true]) test(`${dex}: only the liquidity at the price counts for the floor (the quote is token ${quoteIsA ? "A" : "B"})`, async () => {
  const mint = key(), usdc = new PublicKey(USDC), va = key(), vb = key(), pool = key(), leg = { dex, pool: pool.toBase58(), baseMint: mint.toBase58(), quoteMint: USDC, baseDecimals: 6, quoteDecimals: 6 } as any, d = Buffer.alloc(len), dv = dex === "meteora-damm-v2"; Buffer.from(disc).copy(d); (quoteIsA ? usdc : mint).toBuffer().copy(d, mintA); (quoteIsA ? mint : usdc).toBuffer().copy(d, mintB);
  va.toBuffer().copy(d, { "orca-whirlpool": 133, "raydium-clmm": 137, "meteora-damm-v2": 232 }[dex]!); vb.toBuffer().copy(d, { "orca-whirlpool": 213, "raydium-clmm": 169, "meteora-damm-v2": 264 }[dex]!); if (dex === "raydium-clmm") d[233] = d[234] = 6;
  const tok = (m: PublicKey, n: bigint) => { const b = Buffer.alloc(165); m.toBuffer().copy(b); b.writeBigUInt64LE(n, 64); return acct(b, usdc); }, own = new PublicKey(DEXES[leg.dex as keyof typeof DEXES].program), at = new Map([[pool.toBase58(), acct(d, own)], [va.toBase58(), tok(quoteIsA ? usdc : mint, 20_000_000_000n)], [vb.toBase58(), tok(quoteIsA ? mint : usdc, 20_000_000_000n)]]);
  const r = new PoolReader({ async getMultipleAccountsInfo(k) { return k.map((x) => at.get(x.toBase58()) ?? null); } }), k = `${dex}:${leg.pool}:${leg.baseMint}/${USDC}`, worth = async (l: bigint, sqrtPrice: bigint) => { const q = sqrtPrice << 64n, x = dv ? l << 64n : l; for (const [o, v] of [[liq, x], [sqrt, q]] as const) { d.writeBigUInt64LE(v & ((1n << 64n) - 1n), o); d.writeBigUInt64LE(v >> 64n, o + 8); } assert.equal((await r.sample([leg], new Set([k]))).get(k), null); return r.quoteReserve(leg)!; };
  assert.ok((await worth(1n, 10n)) < 0.001); assert.equal(await worth(100_000_000_000n, 1n), 20_000, "never more than the vault holds"); assert.equal(await worth(1_000_000_000n, 10n), quoteIsA ? 100 : 10_000);
});

test("many feeds behind a call limit: the rounds get longer, and a reading stands for that long too", async () => {
  for (const n of [20, 100, 200]) {
    let t = 1_800_000_000_000; const legs = Array.from({ length: n * 2 }, () => ({ dex: "orca-whirlpool", pool: key().toBase58(), baseMint: key().toBase58(), quoteMint: USDC, baseDecimals: 6, quoteDecimals: 6 }) as any), by = new Map(legs.map((l) => [l.pool, l])), vault = new Map<string, string>();
    const conn: PoolConn = { async getMultipleAccountsInfo(ks) { return ks.map((x) => { const l = by.get(x.toBase58()); if (!l) { const b = Buffer.alloc(165); new PublicKey(vault.get(x.toBase58())!).toBuffer().copy(b); b.writeBigUInt64LE(10n ** 12n, 64); return acct(b, x); } const d = Buffer.alloc(653), a = new PublicKey(l.baseMint), usdc = new PublicKey(USDC), va = PublicKey.findProgramAddressSync([Buffer.from("a"), x.toBuffer()], usdc)[0], vb = PublicKey.findProgramAddressSync([Buffer.from("b"), x.toBuffer()], usdc)[0];
      vault.set(va.toBase58(), l.baseMint); vault.set(vb.toBase58(), USDC); Buffer.from([63, 149, 209, 12, 225, 128, 99, 9]).copy(d); d.writeBigUInt64LE(10n ** 12n, 49); d.writeBigUInt64LE(1n, 73); a.toBuffer().copy(d, 101); va.toBuffer().copy(d, 133); usdc.toBuffer().copy(d, 181); vb.toBuffer().copy(d, 213); return acct(d, new PublicKey(DEXES["orca-whirlpool"].program)); }); } };
    const r = new PoolReader(conn, () => t, undefined, 15, holdMsFor({ userFeeds: {}, tickMs: 2_000 })), floor = new Set(legs.map((l) => `${l.dex}:${l.pool}:${l.baseMint}/${USDC}`)); let good = 0, all = 0;
    for (let i = 0; i < 60; i++, t += 2_000) { if (!r.resting) await r.sample(legs, floor); if (i >= 30) for (const l of legs) { all++; if (!(r.twap(l, 20) instanceof Error)) good++; } } assert.ok(good / all >= 0.98, `${n} feeds: ${((good / all) * 100).toFixed(0)} % of the prices are there`);
  }
});
