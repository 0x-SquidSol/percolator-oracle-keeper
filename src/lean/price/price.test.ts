/** Settings, markets, volumes and the numbers of the room. The engine under every old attack: corpus/. */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createPrices, capOf } from "./index.ts";
import { marketOf, toUnits, Volumes } from "./market.ts";
import { Rooms } from "./room.ts";
import type { MarketCfg } from "./pools.ts";
import { fileStore, readProviders, sleep } from "./settings.ts";
import { fakeProvider, pumpPools } from "./testkit.ts";
import { expandUserPolicy, SOL_MINT, type FeedEvent } from "../pushfeed/user-policy.ts";
import { Keypair } from "@solana/web3.js";

const K = () => Keypair.generate().publicKey.toBase58(), dir = fs.mkdtempSync(path.join(os.tmpdir(), "price-")), file = (n: string, v: string) => { const f = path.join(dir, n); fs.writeFileSync(f, v, { mode: 0o600 }); return f; };
test("providers: three, a second one of an operator only when the file says so; a key only from its own file and only in a header", () => {
  const k = file("k", "s3cret-of-mine\n"), good = [{ url: "https://mainnet.helius-rpc.com/", header: "x-api-key", keyFile: k }, { url: "https://api.mainnet-beta.solana.com" }, { url: "https://solana-rpc.publicnode.com", maxAccounts: 10, callsPerSecond: 0.5 }], read = (x: unknown) => readProviders(file("p.json", JSON.stringify(x)));
  assert.deepEqual(read(good), [{ url: "https://mainnet.helius-rpc.com/", headers: { "x-api-key": "s3cret-of-mine" } }, { url: "https://api.mainnet-beta.solana.com/" }, { url: "https://solana-rpc.publicnode.com/", maxAccounts: 10, callsPerSecond: 0.5 }]);
  for (const [last, why] of [[undefined, /exactly three/], [{ url: "http://a.example" }, /not https/], [{ url: "https://other.helius-rpc.com" }, /same operator as another one, and does not say so/], [{ url: "https://a.example", sameOperator: true }, /none before it/], [{ url: "https://other.helius-rpc.com", sameOperator: "yes" }, /only be true/], [{ url: "https://a.example/?api-key=x" }, /key in its url/], [{ url: "https://u:p@a.example/" }, /key in its url/], [{ url: "https://a.example/v2/0123456789abcdef01234" }, /key in its url/], [{ url: "https://a.example", header: "x" }, /both header and keyFile/], [{ url: "https://a.example", key: "x" }, /a field other than/], [{ url: "https://a.example", maxAccounts: 2 }, /maxAccounts/], [{ url: "https://a.example", callsPerSecond: 0 }, /callsPerSecond/], [{ url: "https://a.example", header: "x", keyFile: file("two", "a\nb") }, /not one line/], [null, /a field/]] as const) assert.throws(() => read([good[0], good[1], ...(last === undefined ? [] : [last])]), why);
  assert.deepEqual(read([{ ...good[0], header: "authorization", keyFile: file("b", "Bearer abc\n") }, good[1], good[2]])[0]!.headers, { authorization: "Bearer abc" }); assert.throws(() => read([{ ...good[0], keyFile: file("two", "a b\n") }, good[1], good[2]]), /one line of text/);
  const two = read([good[0], good[1], { ...good[0], keyFile: file("k2", "another-key\n"), sameOperator: true }]); assert.deepEqual(two.map((p) => p.headers?.["x-api-key"]), ["s3cret-of-mine", undefined, "another-key"]); assert.deepEqual(Object.keys(two[2]!), ["url", "headers"]);
  assert.throws(() => readProviders(path.join(dir, "none")), /cannot be read/);
});
const event = (p: FeedEvent["p"]): FeedEvent => ({ pf: 1, op: "feed", f: K(), m: K(), s: "TKN", d: 6, u: -6, p, t: "thin", g: [] });
test("a market is the pools of its feed: a Meteora DLMM pair is left out, SOL has its price from one pool", () => {
  const m = marketOf("x", expandUserPolicy(event([["ps", K(), "SOL"], ["md", K(), "SOL"], ["rl", K(), "USDC"]])), 7)!; assert.deepEqual(m.pools.map((p) => p.dex), ["pumpswap", "raydium-clmm"]); assert.equal(m.quote!.baseMint, SOL_MINT); assert.equal(m.dexVol24hUsd, 7); assert.equal(m.maxSpreadBps, 200); assert.ok(!("kind" in m.pools[0]!));
  assert.equal(marketOf("x", expandUserPolicy(event([["md", K(), "SOL"]]))), undefined); assert.equal(marketOf("x", expandUserPolicy(event([["wp", K(), "USDC"]])))!.quote, undefined);
});
test("a price in the feed's unit", () => { assert.equal(toUnits(1.5, -6), 1_500_000n); assert.equal(toUnits(1e-7, -12), 100_000n); for (const x of [0, -1, NaN, Infinity, 1e-9, 1e12]) assert.equal(toUnits(x, -6), undefined, `${x}`); });
test("the volume: of listed pools only, kept for three hours when nobody answers, then nothing; nobody's text in the log", async () => {
  let t = 0, answer: () => Response = () => Response.json({ pairs: [{ pairAddress: "a", volume: { h24: 100 } }, { pairAddress: "stranger", volume: { h24: 1e9 } }, { pairAddress: "b", volume: { h24: "7" } }, null] }); const said: string[] = [], v = new Volumes({ now: () => t, fetch: async () => answer(), log: (l) => said.push(l) });
  assert.equal(v.usd(["a"]), 0); await v.read(["a", "b"]); assert.equal(v.usd(["a", "b"]), 100); assert.equal(v.usd(["stranger"]), 0); answer = () => new Response("KEY", { status: 429 }); t = 2 * 3_600_000; await v.read(["a"]); answer = () => { throw new Error("KEY"); }; await v.read(["a"]); assert.equal(v.usd(["a"]), 100); t += 3_600_000; assert.equal(v.usd(["a"]), 0); assert.deepEqual(said, ["volume: no answer", "volume: no answer"]);
});
test("the numbers of the room", () => {
  // $1m of depth at 25 bp, $2m a day: $1,100 + $1,000
  assert.equal(capOf(1_000_000, 25, 2_000_000), 2_100); assert.equal(capOf(1_000_000, 100, 0), 1_100, "a higher fee does not count for more"); assert.ok(Math.abs(capOf(1_000_000, 5, 0) - 220) < 1e-6); assert.equal(capOf(1e9, 25, 1e9), 20_000); assert.equal(capOf(0, 25, 0), 0); assert.equal(capOf(NaN, 25, 0), 0); assert.equal(capOf(1_000, 0, 0), 0);
});
test("the room rises by a tenth an hour, falls at once, follows the least of an hour, and outlives a restart; on mainnet nothing is the start", () => {
  let t = 1_800_000_000_000, disk: string | undefined; const env = { now: () => t, sleep: async () => {}, fetch, log: () => {}, store: { get: () => disk, set: (v: string) => { disk = v; } } }, m: MarketCfg = { id: "x", pools: [], maxSpreadBps: 200, dexVol24hUsd: 0 }, says = (usd: number) => ({ depth: usd, feeBp: 25, share: 1 });
  let r = new Rooms(env, false); const run = (minutes: number, usd: number | undefined) => { for (let i = 0; i < minutes; i++) { t += 60_000; if (usd !== undefined) for (const i of [0, 1]) r.say(m, i, says(usd)); r.minute(["x"]); } return Math.round(r.room("x")); };
  const rise = [1, 2, 5, 10, 12].map((h, i, a) => run(60 * (h - (a[i - 1] ?? 0)), 1_000_000)); console.log(`room of $1m depth after 1, 2, 5, 10, 12 h: ${rise}`); assert.ok(rise[0]! > 100 && rise[0]! <= 110 && rise[2]! <= 550 && rise[4] === 1_100, `${rise}`);
  r = new Rooms(env, false); assert.equal(Math.round(r.room("x")), 1_100, "a restart"); assert.equal(run(1, 10_000_000), 1_100, "ten times the money for a minute: no more room"); assert.equal(run(1, 100_000), 110, "money that leaves"); assert.equal(run(30, 1_000_000), 110, "and comes back: the least of the hour counts"); assert.ok(run(40, 1_000_000) < 200);
  assert.equal(run(61, undefined), 0, "nobody confirms it for an hour"); assert.ok(run(1, 1_000_000) < 5, "and when it is known again the room starts from nothing"); assert.equal(new Rooms({ ...env, store: { get: () => "{broken", set: () => {} } }, false).room("x"), 0); assert.equal(new Rooms({ ...env, store: { get: () => undefined, set: () => {} } }, true).room("x"), 200, "devnet");
  const one = new Rooms({ ...env, store: { get: () => undefined, set: () => {} } }, false); one.say(m, 0, says(1e6)); for (let i = 0; i < 9; i++) { t += 60_000; one.say(m, 0, says(1e6)); one.minute(["x"]); } assert.ok(!one.sure("x")); assert.equal(one.room("x"), 0, "one provider alone"); for (let i = 0; i < 9; i++) { t += 60_000; one.say(m, 0, says(1e9)); one.say(m, 1, says(1e6)); one.minute(["x"]); } assert.ok(!one.sure("x")); assert.equal(one.room("x"), 0, "two that do not say the same let nothing rise");
});
test("the store: what is written is there after a restart; no file is nothing", () => { const s = fileStore(path.join(dir, "room")); assert.equal(s.get(), undefined); s.set("a"); s.set("b"); assert.equal(fileStore(path.join(dir, "room")).get(), "b"); });
test("somebody who sends orders does not choose what the robots post: orders are not in the mean, and all orders of a moment share their calls", { timeout: 60_000 }, async () => {
  const mint = K(), pools = pumpPools([{ mint, usd: 1 }]), nodes = await Promise.all(["a", "b", "c"].map((k) => fakeProvider(pools.accounts, k))), m = marketOf("x", expandUserPolicy({ ...event([["ps", pools.at[0]!, "SOL"]]), m: mint }))!;
  const p = createPrices({ now: Date.now, sleep, fetch, log: () => {}, store: { get: () => undefined, set: () => {} } }, { providers: nodes.map((n, i) => ({ url: n.url, headers: { "x-api-key": "abc"[i]! } })), markets: [m], devnet: true, rooms: false });
  try {
    const looks: number[] = []; let push = false; p.onReading = (_, r) => { looks.push(r.px); }; while (!p.mean("x")) await sleep(50); const calls = nodes.reduce((n, x) => n + x.calls, 0); push = true; pools.move(0, 3); const waves = Array.from({ length: 4 }, async (_, i) => { await sleep(350 * (i + 1)); return p.order("x", "long"); }), got = await Promise.all(Array.from({ length: 50 }, () => p.order("x", "long"))); const cost = nodes.reduce((n, x) => n + x.calls, 0) - calls; got.push(...(await Promise.all(waves))); pools.move(0, 1); assert.ok(push && got.every((x) => x && Math.abs(x.px - 3) < 1e-6), "the orders are filled at the price then");
    console.log(`50 orders at once and 4 after them: ${cost} calls`); assert.ok(cost < 70, `${cost}`); /* three looks before the push and at most two in it: (3 x 1 + 2 x 3) / 5; with the five waves of orders it would be 2.2 or more */ const mean = p.mean("x")!; assert.ok(mean.px <= 1.8 + 1e-6, `${mean.px}`); assert.ok(looks.length < 16, `${looks}`);
  } finally { p.stop(); for (const n of nodes) n.close(); }
});
/** (how often a mean is missing hangs on how busy this machine is, up to 8 % in CI: that nobody misses one is shown in made-up time, quorum.test.ts "ten accounts a call") */
test("a third provider that takes ten accounts a call and few calls stands in for one that is away: every market has its price, and it is not asked more than agreed", { timeout: 60_000 }, async () => {
  const mints = Array.from({ length: 14 }, K), pools = pumpPools(mints.map((mint, i) => ({ mint, usd: i + 1 }))), nodes = await Promise.all(["a", "b", "c"].map((k) => fakeProvider(pools.accounts, k))), ms = mints.map((mint, i) => marketOf(`m${i}`, expandUserPolicy({ ...event([["ps", pools.at[i]!, "SOL"]]), m: mint }))!); nodes[1]!.mode = "refuses";
  const t0 = Date.now(), p = createPrices({ now: Date.now, sleep, fetch, log: () => {}, store: { get: () => undefined, set: () => {} } }, { providers: nodes.map((n, i) => ({ url: n.url, headers: { "x-api-key": "abc"[i]! }, ...(i === 2 ? { maxAccounts: 10, callsPerSecond: 1.2 } : {}) })), markets: ms, devnet: true, rooms: false });
  try {
    while (!ms.every((m) => p.mean(m.id))) await sleep(50); await sleep(6_000); /* the start is over */ let none = 0, seen = 0; const end = Date.now() + 12_000; while (Date.now() < end) { for (const [i, m] of ms.entries()) { seen++; const x = p.mean(m.id); if (!x) none++; else assert.ok(Math.abs(x.px / (i + 1) - 1) < 1e-6); } await sleep(200); }
    const s = (Date.now() - t0) / 1_000; console.log(`${nodes[2]!.calls} calls in ${s.toFixed(0)} s, ${none} of ${seen} times no price`); assert.ok(none <= seen / 5, `${none} of ${seen} times no price`); assert.ok(nodes[2]!.calls <= 1.2 * s + 3, `${nodes[2]!.calls} calls in ${s} s`);
  } finally { p.stop(); for (const n of nodes) n.close(); }
});
test("the mean: none before three looks, nothing older than 23 s in it, none when the last look is 15 s old", { timeout: 90_000 }, async () => {
  const mint = K(), pools = pumpPools([{ mint, usd: 1 }]), nodes = await Promise.all(["a", "b", "c"].map((k) => fakeProvider(pools.accounts, k))), m = marketOf("x", expandUserPolicy({ ...event([["ps", pools.at[0]!, "SOL"]]), m: mint }))!;
  const p = createPrices({ now: Date.now, sleep, fetch, log: () => {}, store: { get: () => undefined, set: () => {} } }, { providers: nodes.map((n, i) => ({ url: n.url, headers: { "x-api-key": "abc"[i]! } })), markets: [m], devnet: true, rooms: false });
  try {
    let looks = 0, last = 0; p.onReading = () => { looks++; last = p.last("x")!.at; }; while (looks < 3) { assert.equal(p.mean("x"), undefined, `${looks} looks`); await sleep(20); } while (looks < 4) await sleep(20); assert.ok(p.mean("x"));
    pools.move(0, 2); const moved = Date.now(); while (Date.now() - moved < 10_000) await sleep(100); assert.ok(p.mean("x")!.px > 1.1 && p.mean("x")!.px < 1.9, "a mean of before and after"); while (Date.now() - moved < 27_000) await sleep(100); assert.ok(Math.abs(p.mean("x")!.px - 2) < 1e-6, `what was 27 s ago counts: ${p.mean("x")!.px}`);
    for (const n of nodes) n.mode = "refuses"; await sleep(3_000); while (Date.now() - last < 13_500) { assert.ok(p.mean("x"), `none after ${Date.now() - last} ms`); await sleep(50); } while (Date.now() - last < 15_100) await sleep(20); assert.equal(p.mean("x"), undefined);
  } finally { p.stop(); for (const n of nodes) n.close(); }
});
test("the depth is read again only when the last reading of it is done, and leaves calls for the prices: an outage of 15 minutes piles nothing up", { timeout: 90_000 }, async () => {
  // the clock runs 40 times as fast
  const SPEED = 40, t0 = Date.now(), now = () => t0 + (Date.now() - t0) * SPEED, mints = Array.from({ length: 24 }, K), pools = pumpPools(mints.map((mint) => ({ mint, usd: 1 }))), ms = mints.map((mint, i) => marketOf(`m${i}`, expandUserPolicy({ ...event([["ps", pools.at[i]!, "SOL"]]), m: mint }))!);
  let waiting = 0, most = 0, seen = 0; const slot = () => Math.floor(now() / 400), js = (a?: { owner: string; data: Buffer }) => (a ? { owner: a.owner, data: [a.data.toString("base64"), "base64"] } : null);
  const env = { now, log: () => {}, store: { get: () => undefined, set: () => {} }, sleep: async (n: number) => { most = Math.max(most, ++waiting); await sleep(n / SPEED); waiting--; }, fetch: (async (u: string, o: { body: string }) => {
    const j = JSON.parse(o.body); if (u.includes("two")) return new Response("", { status: 429 }); return Response.json({ result: j.method === "getSlot" ? slot() : { context: { slot: slot() }, value: j.params[0].map((k: string) => js(pools.accounts.get(k))) } }); }) as unknown as typeof fetch };
  const p = createPrices(env, { providers: [{ url: "https://one/" }, { url: "https://two/" }, { url: "https://three/", maxAccounts: 10, callsPerSecond: 0.2 }], markets: ms, devnet: false });
  try {
    await sleep((5 * 60_000) / SPEED); most = 0; p.onReading = () => { seen++; }; await sleep((10 * 60_000) / SPEED); console.log(`after 15 minutes ${most} waits at once, ${seen} readings in ten minutes`);
    assert.ok(most < 25, `${most} waits at once`); /* 120 calls of two markets each, less what the depth takes */ assert.ok(seen > 130, `${seen} readings`); assert.ok(ms.some((m) => p.room(m.id) > 0), "and the depth is known");
  } finally { p.stop(); }
});
test("one provider is away and another refuses every second question for its slot, as the free ones do: it is asked again, and every order is filled", { timeout: 60_000 }, async () => {
  // the clock runs 10 times as fast
  const SPEED = 10, t0 = Date.now(), now = () => t0 + (Date.now() - t0) * SPEED, mint = K(), pools = pumpPools([{ mint, usd: 1 }]), m = marketOf("x", expandUserPolicy({ ...event([["ps", pools.at[0]!, "SOL"]]), m: mint }))!, slot = () => Math.floor(now() / 400); let n = 0;
  const env = { now, log: () => {}, store: { get: () => undefined, set: () => {} }, sleep: (ms: number) => sleep(ms / SPEED), fetch: (async (u: string, o: { body: string }) => { const j = JSON.parse(o.body); if (u.includes("three") || (u.includes("two") && j.method === "getSlot" && n++ % 2 === 0)) return new Response("", { status: 429 });
    return Response.json({ result: j.method === "getSlot" ? slot() : { context: { slot: slot() }, value: j.params[0].map((k: string) => { const a = pools.accounts.get(k); return a ? { owner: a.owner, data: [a.data.toString("base64"), "base64"] } : null; }) } }); }) as unknown as typeof fetch };
  const p = createPrices(env, { providers: ["one", "two", "three"].map((x) => ({ url: `https://${x}/` })), markets: [m], devnet: true, rooms: false });
  try { const got: (object | null)[] = []; for (let i = 0; i < 25; i++) got.push(await p.order("x", i % 2 ? "long" : "short")); assert.equal(got.filter((x) => !x).length, 0, `${got.filter((x) => !x).length} of 25 orders have no price`); } finally { p.stop(); }
});
test.after(() => fs.rmSync(dir, { recursive: true }));
