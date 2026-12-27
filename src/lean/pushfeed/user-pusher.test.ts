/** What user feeds ask of the pusher: changing its markets while running, 200 of them in 8 concurrent Posts, and a lookup table that grows without stopping anyone. */
import { limitMove, priceBeforePause, readFeed, remember, type Seen } from "./value.ts";
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AddressLookupTableAccount, AddressLookupTableProgram, Keypair, PublicKey, VersionedTransaction, type AccountInfo, type TransactionInstruction } from "@solana/web3.js";
import type { PusherConn } from "./endpoints.ts";
import { parseConfig } from "./config.ts";
import { parseSet } from "./client.ts";
import { LUT_MAX, lutKeeper, type LutConn } from "./lut.ts";
import { loadPolicy, loadPolicyDir, type LoadedPolicy } from "./policy.ts";
import { LOOKUP_AGAIN_MS, PushFeedPusher, SEND_CONCURRENCY, type Hub } from "./pusher.ts";
import { SourceCache } from "./sources/cache.ts";
import { SourceHub, DEFAULT_MIN_INTERVAL_MS } from "./sources/index.ts";
import { PROG, SET, feedAccount, setAccount } from "./testkit.ts";

const T0 = 1_800_000_000_000;
const mk = (market: string): LoadedPolicy => loadPolicy({ market, feed: Keypair.generate().publicKey.toBase58(), class: "longtail", unitExp: -6, maxSpreadBps: 200, minSources: 2, moveBps: 0, heartbeatSec: 1,
  sources: [{ kind: "fixed", price: 100, maxAgeSec: 10 }, { kind: "fixed", price: 100.2, maxAgeSec: 10 }] });
const table = (addresses: PublicKey[], authority = Keypair.generate().publicKey, keyAt = Keypair.generate().publicKey) =>
  new AddressLookupTableAccount({ key: keyAt, state: { deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority, addresses } });

function rig(policies: LoadedPolicy[], all = policies) {
  const kp = Keypair.generate(), accounts = new Map<string, AccountInfo<Buffer>>(), reads: number[] = [], sent: Buffer[] = [], logs: string[] = [], now = { ms: T0 };
  accounts.set(SET.toBase58(), setAccount({ keys: [{ key: kp.publicKey }] }));
  for (const p of all) accounts.set(p.policy.feed, feedAccount({ policyHash: p.hash }));
  const state = { inFlight: 0, peak: 0, gate: null as Promise<void> | null, slot: 1000, behind: 0, onlyFirst: false };
  const asked: [string, bigint, bigint][] = [], history = { answer: async (): Promise<bigint | undefined> => undefined };
  const conn: PusherConn = {
    async getMultipleAccountsInfoAndContext(keys) { reads.push(keys.length); assert.ok(keys.length <= 100); await state.gate; return { context: { slot: state.slot - (state.onlyFirst && !keys.some((k) => k.equals(SET)) ? 0 : state.behind) }, value: keys.map((k) => accounts.get(k.toBase58()) ?? null) }; },
    async getBalance() { return 2e9; },
    async getLatestBlockhash() { return { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 9, slot: state.slot }; },
    async sendRawTransaction(raw) { state.peak = Math.max(state.peak, ++state.inFlight); await new Promise((r) => setTimeout(r, 5)); state.inFlight--; sent.push(Buffer.from(raw)); return `sig${sent.length}`.padEnd(88, "x"); },
    async getSignatureStatuses(s) { return { value: s.map(() => null) }; },
  };
  const hub: Hub = { async fetch(ps) { return { obs: new Map(ps.map((p) => [p.market, [100, 100.2].map((price, i) => ({ kind: "fixed", id: `f${i}`, maxAgeSec: 10, price, time: Math.floor(now.ms / 1000) - 1 }))])), kinds: new Map() }; } };
  const pusher = new PushFeedPusher({ conn, programId: PROG, set: SET, payer: kp, policies, hub, live: true, log: (l) => logs.push(l), now: () => now.ms, history: (f, s, c) => { asked.push([f.toBase58(), s, c]); return history.answer(); } });
  return { asked, history, pusher, conn, kp, accounts, reads, sent, logs, now, state };
}
/** feeds named by one sent Post */
const feedsOf = (raw: Buffer, luts: AddressLookupTableAccount[] = []) => {
  const m = VersionedTransaction.deserialize(raw).message, keys = m.getAccountKeys({ addressLookupTableAccounts: luts });
  return m.compiledInstructions[0]!.accountKeyIndexes.slice(2).map((i) => keys.get(i)!.toBase58());
};

test("setPolicies during a tick takes effect after it; markets that stay keep their state, removed ones go, new ones post next tick", async () => {
  const [a, b, c] = [mk("A"), mk("B"), mk("C")];
  const r = rig([a!, b!], [a!, b!, c!]);
  await r.pusher.init(); await r.pusher.tick();
  const kept = r.pusher.health.markets.A!;
  let open!: () => void; r.state.gate = new Promise<void>((res) => { open = res; });
  r.now.ms += 2_000;
  const running = r.pusher.tick();
  r.pusher.setPolicies([a!, c!]);
  assert.ok(r.pusher.health.markets.B, "not while the tick runs");
  open(); r.state.gate = null;
  const t2 = await running;
  assert.equal(t2.error, undefined);
  r.now.ms += 2_000;
  const t3 = await r.pusher.tick();
  assert.equal(t3.error, undefined);
  assert.equal(r.pusher.health.markets.B, undefined);
  assert.equal(r.pusher.health.markets.A, kept);
  assert.ok(t3.notDue.includes("A"), "A's Post is still in flight: not re-sent");
  assert.deepEqual(t3.batches.flatMap((x) => x.markets), ["C"]);
  assert.ok(r.logs.some((l) => l.startsWith("PFP POLICIES markets=2 added=C removed=B")));
});

test("a name that moves to another feed starts fresh", async () => {
  const a = mk("A"), a2 = mk("A");
  const r = rig([a], [a, a2]); await r.pusher.init(); await r.pusher.tick();
  r.pusher.setPolicies([a2]);
  const t = await r.pusher.tick();
  assert.deepEqual(t.batches.flatMap((x) => x.markets), ["A"], "the old feed's Post in flight does not hold the new one");
});

test("no feeds at all: a tick reads the set and sends nothing", async () => {
  const r = rig([]); await r.pusher.init();
  const t = await r.pusher.tick();
  assert.equal(t.error, undefined); assert.equal(r.sent.length, 0);
});

test("200 feeds: reads of at most 100 keys, 8 batches of up to 28 through the lookup table, sent a few at a time", async () => {
  const ps = Array.from({ length: 200 }, (_, i) => mk(`M${i}`)), r = rig(ps);
  const lut = table([SET, ...ps.map((p) => new PublicKey(p.policy.feed))]);
  r.pusher.setLut(lut);
  await r.pusher.init(); r.reads.length = 0;
  const t = await r.pusher.tick();
  assert.equal(t.error, undefined);
  assert.deepEqual(r.reads, [100, 100, 1]);
  assert.equal(t.batches.length, 8); assert.ok(t.batches.every((b) => b.entries <= 28));
  assert.equal(t.sent, 8); assert.equal(r.state.peak, SEND_CONCURRENCY);
  assert.equal(new Set(r.sent.flatMap((s) => feedsOf(s, [lut]))).size, 200);
});

test("a feed not yet in the table is posted anyway, beside the ones that are", async () => {
  const ps = Array.from({ length: 40 }, (_, i) => mk(`M${i}`)), r = rig(ps.slice(0, 30), ps);
  const lut = table([SET, ...ps.slice(0, 30).map((p) => new PublicKey(p.policy.feed))]);
  r.pusher.setLut(lut); await r.pusher.init();
  r.pusher.setPolicies(ps);
  const t = await r.pusher.tick();
  assert.equal(t.error, undefined);
  assert.equal(new Set(r.sent.flatMap((s) => feedsOf(s, [lut]))).size, 40);
  assert.ok(r.sent.every((s) => s.length <= 1232));
});

/** a chain with one lookup table program: sends apply, the slot can be held at the extension slot */
function lutChain(authority: PublicKey) {
  const tables = new Map<string, AddressLookupTableAccount>(), st = { slot: 10, advance: true, sends: 0, readFails: false };
  const conn: LutConn = {
    async getSlot() { return st.advance ? ++st.slot : st.slot; },
    async getAddressLookupTable(a) { if (st.readFails) throw new Error("429"); return { value: tables.get(a.toBase58()) ?? null }; },
  };
  const send = async (ixs: TransactionInstruction[]) => {
    st.sends++;
    for (const ix of ixs) {
      const addr = ix.keys[0]!.pubkey, type = ix.data.readUInt32LE(0);
      if (type === 0) tables.set(addr.toBase58(), table([], authority, addr));
      else { const t = tables.get(addr.toBase58())!, n = Number(ix.data.readBigUInt64LE(4)), more = Array.from({ length: n }, (_, i) => new PublicKey(ix.data.subarray(12 + 32 * i, 44 + 32 * i)));
        const next = table([...t.state.addresses, ...more], authority, addr); next.state.lastExtendedSlot = st.slot; tables.set(addr.toBase58(), next); }
    }
  };
  assert.ok(AddressLookupTableProgram.programId);
  return { conn, send, tables, st };
}

test("lutKeeper: returns at once, hands the table over only once its new addresses are active; full table = a new one; unreadable table = no second one", async () => {
  const payer = Keypair.generate(), c = lutChain(payer.publicKey), dir = fs.mkdtempSync(path.join(os.tmpdir(), "pfp-lut-")), got: AddressLookupTableAccount[] = [], logs: string[] = [];
  const keys = (n: number) => Array.from({ length: n }, () => Keypair.generate().publicKey);
  let wake!: () => void; const held = new Promise<void>((r) => { wake = r; });
  const k = lutKeeper({ conn: c.conn, payer, file: path.join(dir, "lut.json"), live: true, log: (l) => logs.push(l), send: c.send, sleep: async () => { await held; } }, null, (l) => got.push(l));
  const first = keys(3);
  await k.want(first); assert.equal(got.length, 1);
  c.st.advance = false;
  const more = [...first, ...keys(25)], done = k.want(more);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(got.length, 1, "extended but not yet usable: the old table stays in use");
  c.st.advance = true; wake(); await done;
  assert.equal(got.length, 2); assert.equal(got[1]!.state.addresses.length, 28);
  const sends = c.st.sends; await k.want(more.slice(0, 5)); assert.equal(c.st.sends, sends, "nothing missing, nothing done");

  const big = keys(LUT_MAX - 10);
  await k.want(big);
  assert.equal(got.length, 3); assert.equal(c.tables.size, 2); assert.equal(got[2]!.state.addresses.length, big.length);
  assert.ok(!got[2]!.key.equals(got[1]!.key));
  c.st.readFails = true; await k.want(keys(3));
  assert.equal(c.tables.size, 2); assert.ok(logs.some((l) => l.startsWith("PFP LUT update failed")));
});

test("Jupiter rate limit right after a feed is added: the known feeds keep their quotes", async () => {
  let now = T0, limited = false;
  const hub = new SourceHub({ fetchFn: (async () => (limited ? new Response("{}", { status: 429 }) : new Response(JSON.stringify({ m1: { usdPrice: 2 }, m2: { usdPrice: 3 } })))) as typeof fetch, nowMs: () => now, timeoutMs: 1000, hermes: { url: "https://h" }, jupiter: { url: "https://j" }, coingecko: { url: "https://c", plan: "demo" }, allowFixed: true });
  const pol = (m: string) => ({ ...mk(m).policy, sources: [{ kind: "jupiter-v3" as const, mint: m, maxAgeSec: 30 }] });
  await hub.fetch([pol("m1")]);
  limited = true; now += DEFAULT_MIN_INTERVAL_MS["jupiter-v3"] + 1;
  let r = await hub.fetch([pol("m1"), pol("m2")]);
  assert.equal(r.obs.get("m1")![0]!.price, 2); assert.match(r.obs.get("m2")![0]!.err!, /429/);
  now += 1_000; r = await hub.fetch([pol("m1"), pol("m2")]);
  assert.equal(r.obs.get("m1")![0]!.price, 2, "still served while backing off");
});

test("off by default; PFP_USER_FEEDS=1 needs the two program ids and allows an empty policy dir", () => {
  const env = { PFP_RPC_URL: "https://x", PFP_KEYPAIR: "k", PFP_PROGRAM_ID: "p", PFP_SET: "s", PFP_POLICY_DIR: "d" };
  assert.equal(parseConfig(env, []).userFeeds, undefined);
  assert.throws(() => parseConfig({ ...env, PFP_USER_FEEDS: "1" }, []), /PFP_ADAPTER_PROGRAM/);
  const on = { ...env, PFP_USER_FEEDS: "1", PFP_ADAPTER_PROGRAM: "a", PFP_CORE_PROGRAM: "c" };
  assert.deepEqual(parseConfig(on, []).userFeeds, { everyMs: 10_000, adapterProgram: "a", coreProgram: "c" });
  assert.equal(parseConfig({ ...on, PFP_USER_FEEDS_MS: "2000" }, []).userFeeds!.everyMs, 2_000);
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "pfp-empty-"));
  assert.throws(() => loadPolicyDir(empty), /no policy files/);
  assert.deepEqual(loadPolicyDir(empty, { allowEmpty: true }), []);
});

test("move limit: a Post is held within maxMovePerMinBps per minute of the on-chain price; no limit on a first price only; file policies are untouched", async () => {
  const limited = (): LoadedPolicy => loadPolicy({ ...mk("A").policy, maxMovePerMinBps: 1_000 });
  /** what is posted when the sources say ~100.1 and the feed holds `price`, published `age` slots ago */
  const posted = async (lp: LoadedPolicy, price: bigint, age: bigint, slot = 5_000) => {
    const r = rig([lp]); r.state.slot = slot;
    r.accounts.set(lp.policy.feed, feedAccount({ policyHash: lp.hash, price, publishSlot: BigInt(slot) - age }));
    await r.pusher.init(); const t = await r.pusher.tick();
    assert.equal(t.sent, 1);
    const d = VersionedTransaction.deserialize(r.sent[0]!).message.compiledInstructions[0]!.data, b = Buffer.from(d);
    return { price: b.readBigUInt64LE(40), conf: b.readBigUInt64LE(48), logs: r.logs };
  };
  const up = await posted(limited(), 50_000_000n, 150n);
  assert.equal(up.price, 51_500_000n, "a full minute old, but one step is worth 18 s at most: 3 %"); assert.ok(up.conf <= (up.price * 50n) / 10_000n);
  assert.ok(up.logs.some((l) => l.startsWith("PFP ALERT kind=move_limited market=A")));
  assert.equal((await posted(limited(), 200_000_000n, 150n)).price, 194_000_000n);
  assert.equal((await posted(limited(), 50_000_000n, 15n)).price, 50_500_000n, "pro rata");
  assert.deepEqual([(await posted(limited(), 50_000_000n, 45n)).price, (await posted(limited(), 50_000_000n, 44n)).price], [51_500_000n, 51_466_666n], "the step stops growing at 45 slots");
  assert.equal((await posted(limited(), 50_000_000n, 0n)).price, 50_000_000n);
  assert.equal((await posted(limited(), 50_000_000n, 1_500n)).price, 51_500_000n, "1,500 slots are still limited, and the time without a price is not saved up");
  assert.equal((await posted(limited(), 10_000_000n, 1_501n)).price, 10_300_000n, "a long gap lifts nothing");
  assert.equal((await posted(limited(), 10_000_000n, 9_000_000n, 9_000_001)).price, 10_300_000n, "nor do forty days");
  assert.equal((await posted(limited(), 0n, 5_000n)).price, 100_100_000n, "never published");
  assert.equal((await posted(mk("A"), 50_000_000n, 0n)).price, 100_100_000n);
});

test("move limit: a held price's conf is cut to the set's confCapBps of the posted price, or the program would skip the entry", async () => {
  const lp = loadPolicy({ ...mk("A").policy, maxMovePerMinBps: 1_000 }), r = rig([lp]); r.state.slot = 5_000;
  r.accounts.set(lp.policy.feed, feedAccount({ policyHash: lp.hash, price: 1_000_000n, publishSlot: 4_850n }));
  await r.pusher.init(); assert.equal((await r.pusher.tick()).sent, 1);
  const b = Buffer.from(VersionedTransaction.deserialize(r.sent[0]!).message.compiledInstructions[0]!.data);
  const capBps = parseSet(Buffer.from(r.accounts.get(SET.toBase58())!.data)).params.confCapBps;
  assert.equal(b.readBigUInt64LE(40), 1_030_000n);
  assert.equal(b.readBigUInt64LE(48), (1_030_000n * capBps) / 10_000n, "the sources' half spread (100,000 units) is far wider than the cap");
});

const at = (price: bigint, slot: bigint): Seen => ({ price, publishSlot: slot - 5n, slot });
/** `price` held against the on-chain price `last` read now, after the readings `seen` */
const held = (price: bigint, last: { price: bigint; publishSlot: bigint }, now: bigint, bps: number, seen: readonly Seen[] = []) => limitMove(price, [...seen, { ...last, slot: now }], now, bps);
test("move limit: never more than the limit from any price of the last minute, however old the oldest post in the aggregate is", () => {
  const feed = (price: bigint, publishSlot: bigint) => ({ price, publishSlot });
  let seen: Seen[] = [];
  seen = remember(seen, feed(100_000n, 1_000n), 1_010n);
  seen = remember(seen, feed(108_000n, 1_010n), 1_100n); // up 8 % already; its oldest post is 90 slots old
  assert.equal(held(300_000n, feed(108_000n, 1_010n), 1_100n, 1_000), 111_240n); // pro rata alone: 11.2 % within the minute
  assert.equal(held(300_000n, feed(108_000n, 1_010n), 1_100n, 1_000, seen), 110_000n);
  assert.equal(held(1n, feed(108_000n, 1_010n), 1_100n, 1_000, seen), 104_760n); // down: pro rata is the tighter one here
  assert.equal(held(1n, feed(100_000n, 1_000n), 1_149n, 1_000, [{ ...at(108_000n, 1_100n), publishSlot: 990n }]), 97_200n); // 10 % under the 108,000 seen in this minute; pro rata alone gives 97,000
  assert.equal(held(109_000n, feed(108_000n, 1_010n), 1_100n, 1_000, seen), 109_000n); // inside both: untouched
  assert.equal(held(300_000n, feed(100_000n, 1_000n), 2_500n, 1_000), 103_000n); // ten minutes without a price are worth one step, also with no reading remembered
});
test("move limit: the minute covers one reading from before it, and no gap clears it", () => {
  const add = (seen: Seen[], price: bigint, slot: bigint, publishSlot = slot - 5n) => remember(seen, { price, publishSlot }, slot);
  let seen = add(add(add([], 1n, 1_000n), 2n, 1_100n), 3n, 1_200n);
  assert.deepEqual(seen.map((x) => x.price), [1n, 2n, 3n]); // 1_100 is only 100 slots old: 1_000 still covers the start of the minute
  seen = add(seen, 4n, 1_250n);
  assert.deepEqual(seen.map((x) => x.price), [2n, 3n, 4n]);
  assert.deepEqual(add(seen, 4n, 1_250n), seen); // the same slot twice: one reading
  assert.deepEqual(add(seen, 4n, 9_000_000n, 1_250n), [at(4n, 1_250n), { ...at(4n, 9_000_000n), publishSlot: 1_250n }]);
});

test("move limit: a price of a few units still moves, one unit at a time, both ways; the minute still bounds it", () => {
  const last = (price: bigint) => ({ price, publishSlot: 1_000n });
  assert.equal(held(10_000n, last(50n), 1_015n, 1_000), 51n);
  assert.equal(held(1n, last(50n), 1_015n, 1_000), 49n);
  assert.equal(held(10_000n, last(50n), 1_000n, 1_000), 50n); // no time passed
  assert.equal(held(10_000n, last(5n), 1_150n, 1_000, [at(5n, 1_100n)]), 6n);
  assert.equal(held(10_000n, last(55n), 1_015n, 1_000, [at(50n, 1_000n)]), 55n); // 10 % of 50 used up in this minute
  // from 5 units back to 10,000: no freeze
  let price = 5n, slot = 1_000n, seen: Seen[] = [];
  for (let i = 0; i < 2_000 && price < 10_000n; i++) { const from = slot; slot += 20n; seen = remember(seen, { price, publishSlot: from }, slot); price = held(10_000n, { price, publishSlot: from }, slot, 1_000, seen); }
  assert.equal(price, 10_000n);
});

test("one source held off for ten minutes, then a pump: the feed still moves 3 % in the first step", async () => {
  const lp = loadPolicy({ ...mk("A").policy, maxMovePerMinBps: 1_000 }), r = rig([lp]); r.state.slot = 5_000;
  r.accounts.set(lp.policy.feed, feedAccount({ policyHash: lp.hash, price: 33_000_000n, publishSlot: 4_999n }));
  await r.pusher.init(); await r.pusher.tick(); const before = r.sent.length;
  r.state.slot = 7_000; r.now.ms += 800_000; // 2,000 slots with no aggregation; the sources now say ~100
  await r.pusher.tick();
  assert.equal(r.sent.length, before + 1);
  assert.equal(Buffer.from(VersionedTransaction.deserialize(r.sent.at(-1)!).message.compiledInstructions[0]!.data).readBigUInt64LE(40), 33_990_000n);
});

test("move limit: the minute belongs to the feed, so a changed market name does not lose it", async () => {
  const lp = loadPolicy({ ...mk("A").policy, maxMovePerMinBps: 1_000 }), r = rig([lp]);
  const set = (price: bigint, publishSlot: bigint) => r.accounts.set(lp.policy.feed, feedAccount({ policyHash: lp.hash, price, publishSlot }));
  await r.pusher.init(); r.state.slot = 5_000; set(50_000_000n, 4_990n); await r.pusher.tick();
  r.pusher.setPolicies([{ ...lp, policy: { ...lp.policy, market: "A.renamed" } }]);
  r.state.slot = 5_050; r.now.ms += 20_000; set(54_000_000n, 4_995n); await r.pusher.tick();
  assert.equal(Buffer.from(VersionedTransaction.deserialize(r.sent.at(-1)!).message.compiledInstructions[0]!.data).readBigUInt64LE(40), 55_000_000n, "10 % over the 50 seen 50 slots ago; pro rata alone gives 55.62");
});

test("after a failed send no further batch of the tick starts", async () => {
  const ps = Array.from({ length: 200 }, (_, i) => mk(`M${i}`)), r = rig(ps); let tries = 0;
  r.pusher.setLut(table([SET, ...ps.map((p) => new PublicKey(p.policy.feed))])); await r.pusher.init();
  (r.conn as { sendRawTransaction: unknown }).sendRawTransaction = async () => { tries++; throw new Error("blockhash not found"); };
  const t = await r.pusher.tick();
  assert.equal(t.batches.length, SEND_CONCURRENCY); assert.equal(tries, SEND_CONCURRENCY); assert.equal(t.sent, 0);
});

const priceOf = (raw: Buffer) => Buffer.from(VersionedTransaction.deserialize(raw).message.compiledInstructions[0]!.data).readBigUInt64LE(40);
/** a feed as SetPause leaves it: price and publishSlot 0, the stored posts and the count of aggregations as they were */
const afterPause = (hash: Buffer, posts: bigint[], aggCount = 9n, lastAggSlot = 4_000n) => {
  const a = feedAccount({ policyHash: hash }); a.data.writeBigUInt64LE(lastAggSlot, 104); a.data.writeBigUInt64LE(aggCount, 112);
  posts.forEach((p, i) => { a.data.writeBigUInt64LE(p, 120 + 40 * i); a.data.writeBigUInt64LE(lastAggSlot, 120 + 40 * i + 24); }); return a;
};
const KEYS = [0, 1, 2].map((i) => ({ key: Keypair.generate().publicKey, activeFrom: 0n, gen: 1, live: true, i })), PARAMS = { k: 2n, maxAgeSlots: 75n, maxAgeSecs: 30n, maxFutureSecs: 10n, bandBps: 50n, confCapBps: 50n };
/** a feed after SetPause: posts as [price, slot]; the last aggregation was at `agg` */
const paused = (posts: [bigint, bigint][], agg = 10_000n, aggCount = 9n) => ({ price: 0n, publishSlot: 0n, lastAggSlot: agg, aggCount, posts: posts.map(([price, postSlot]) => ({ price, conf: 0n, pubTime: postSlot, postSlot, gen: 1 })) });
const SETOF = { params: PARAMS, keys: KEYS };
test("move limit: a pause clears the price but not the limit, also for a pusher that starts after it; only a feed that never had a price is free", async () => {
  const lp = loadPolicy({ ...mk("A").policy, maxMovePerMinBps: 1_000 });
  const first = async (posts: bigint[], aggCount?: bigint) => {
    const r = rig([lp]); r.state.slot = 4_050; r.accounts.set(SET.toBase58(), setAccount({ keys: [{ key: r.kp.publicKey, gen: 0 }, { key: KEYS[1]!.key, gen: 0 }, { key: KEYS[2]!.key, gen: 0 }] }));
    r.accounts.set(lp.policy.feed, afterPause(lp.hash, posts, aggCount)); await r.pusher.init(); const t = await r.pusher.tick(); return r.sent[0] ? priceOf(r.sent[0]) : t.skipped.A;
  };
  assert.equal(await first([33_000_000n, 33_100_000n, 32_900_000n]), 33_000_000n, "what the program makes of the posts it left, unchanged until it is published again");
  assert.equal(await first([300_000_000n, 299_000_000n, 1n]), 299_000_000n, "one key alone does not set it");
  assert.equal(await first([0n, 33_000_000n]), "no_base", "one post is not a quorum");
  assert.equal(await first([33_000_000n], 0n), 100_100_000n, "one post and no quorum yet: a first price");
  // published again: the walk goes on from there
  const was = remember([], { price: 50n, publishSlot: 1_000n, agg: 1_000n, cleared: "exact" }, 1_100n);
  assert.equal(limitMove(100n, was, 1_100n, 1_000), 50n);
  assert.equal(limitMove(100n, remember(was, { price: 50n, publishSlot: 990n, agg: 1_120n }, 1_150n), 1_150n, 1_000), 51n, "a short pause: the oldest post behind the new price can be from before it");
});
test("after a pause fewer than k keys never set the price: H1 of round 4", () => {
  const P = 1_000_000n, S = 10_000n, bad = 10_000n, now = S + 500n;
  const posts: [bigint, bigint][] = [[P, S], [bad, S + 20n], [P, S - 153n]]; // one key silent for a minute, a bad one posts 0.01 after the last aggregation
  assert.deepEqual(readFeed([], paused(posts), now, SETOF), { seen: [], skip: "no_base" }, "nothing known: no post");
  assert.equal(readFeed([], paused(posts), now, SETOF, P).seen.at(-1)!.price, P, "looked up");
  const mine = remember([], { price: P, publishSlot: S - 5n, agg: S }, S + 5n);
  assert.deepEqual(readFeed(mine, paused(posts), now, SETOF).seen.at(-1), { price: P, publishSlot: S, agg: S, cleared: "exact", slot: now }, "read by this pusher");
  assert.equal(priceBeforePause(paused(posts), mine, SETOF, P + 7n)!.price, P, "its own reading comes before the looked-up one");
  const older = remember([], { price: 999_000n, publishSlot: S - 20n, agg: S - 10n }, S - 5n);
  assert.equal(readFeed(older, paused(posts), now, SETOF).skip, "no_base", "a reading from before the last aggregation is not its price");
  for (const x of [1n, bad, 994_000n, 100_000_000n]) assert.equal(priceBeforePause(paused([[P, S - 100n], [x, S], [P, S + 5n]]), [], SETOF), undefined, `${x}: one key and an old post`);
  assert.equal(priceBeforePause(paused([[P, S - 5n], [bad, S], [P + 1_000n, S - 9n]]), [], SETOF)!.price, P, "two that agree at the last aggregation");
  assert.equal(priceBeforePause(paused([[P, S - 5n], [P, S], [bad, S + 300n]]), [], SETOF)?.price, P, "a post made during the pause neither counts nor makes the others too old");
  const removed = { params: PARAMS, keys: KEYS.map((k, i) => (i === 1 ? { ...k, live: false } : k)) };
  assert.equal(priceBeforePause(paused([[P, S - 5n], [P, S], [bad, S + 5n]]), [], removed), undefined, "a removed key does not count");
});
test("the posts from the last aggregation stand in until the price is looked up; then every pusher has the same one", () => {
  const S = 10_000n, quorum = readFeed([], paused([[1_000_000n, S], [1_004_000n, S - 5n]]), S + 50n, SETOF).seen; assert.deepEqual([quorum[0]!.price, quorum[0]!.cleared], [1_000_000n, "quorum"]);
  // new posts take the place of the old ones: what was settled on stays
  const later = readFeed(quorum, paused([[1_000_000n, S + 60n], [1_004_000n, S - 5n]]), S + 70n, SETOF); assert.deepEqual([later.skip, later.seen.at(-1)!.price], [undefined, 1_000_000n]);
  const known = readFeed(later.seen, paused([[1_000_000n, S + 60n], [1_004_000n, S - 5n]]), S + 90n, SETOF, 1_004_000n).seen; assert.deepEqual([known.at(-1)!.price, known.at(-1)!.cleared], [1_004_000n, "exact"]);
  assert.equal(limitMove(2_000_000n, known, S + 90n, 1_000), 1_004_000n);
  // a later pause is another aggregation
  assert.equal(readFeed(known, paused([], S + 300n), S + 310n, SETOF).skip, "no_base");
});
test("the last price is looked up while the feed is still paused, once per aggregation when found, again after a while when not, and never by a tick that waits", async () => {
  const lp = loadPolicy({ ...mk("A").policy, maxMovePerMinBps: 1_000 }), r = rig([lp]); r.state.slot = 4_050;
  const on = afterPause(lp.hash, [33_000_000n]), off = afterPause(lp.hash, [33_000_000n]); on.data[37] = 1; r.accounts.set(lp.policy.feed, on);
  let open!: (p: bigint | undefined) => void; r.history.answer = () => new Promise((res) => { open = res; });
  const step = async (ms: number) => { r.now.ms += ms; r.state.slot += Math.round(ms / 400); const t = await r.pusher.tick(); await new Promise((x) => setTimeout(x, 0)); return t; };
  await r.pusher.init(); assert.equal((await step(0)).skipped.A, "paused"); assert.deepEqual(r.asked, [[lp.policy.feed, 4_000n, 9n]]);
  await step(4_000); assert.equal(r.asked.length, 1, "one at a time");
  open(undefined); await new Promise((x) => setTimeout(x, 0)); await step(4_000); assert.equal(r.asked.length, 1, "not at once again");
  await step(LOOKUP_AGAIN_MS); assert.equal(r.asked.length, 2);
  open(32_000_000n); await new Promise((x) => setTimeout(x, 0)); r.accounts.set(lp.policy.feed, off); await step(4_000);
  assert.equal(priceOf(r.sent[0]!), 32_000_000n); await step(LOOKUP_AGAIN_MS); assert.equal(r.asked.length, 2, "known");
  r.history.answer = async () => { throw new Error("429"); }; const next = afterPause(lp.hash, [33_000_000n], 10n, 4_100n); r.accounts.set(lp.policy.feed, next); assert.equal((await step(4_000)).skipped.A, "no_base"); assert.equal(r.asked.length, 3);
  assert.ok(r.logs.some((l) => /LASTPRICE .*429/.test(l)));
});
test("move limit: one read from before the first price does not wipe the minute", async () => {
  const lp = loadPolicy({ ...mk("A").policy, maxMovePerMinBps: 1_000 }), r = rig([lp]); r.state.slot = 5_000;
  r.accounts.set(lp.policy.feed, feedAccount({ policyHash: lp.hash, price: 33_000_000n, publishSlot: 4_999n })); await r.pusher.init(); await r.pusher.tick();
  r.accounts.set(lp.policy.feed, feedAccount({ policyHash: lp.hash })); r.state.slot = 5_100; r.now.ms += 40_000; await r.pusher.tick();
  assert.ok(priceOf(r.sent.at(-1)!) <= 36_300_000n, String(priceOf(r.sent.at(-1)!)));
});
test("move limit: a node that lags neither erases newer readings nor sets the price back; one far off in slots is not believed for long", () => {
  const seen = [at(130n, 1_000n), at(115n, 1_100n), at(100n, 1_200n)].reduce<Seen[]>((l, x) => remember(l, x, x.slot), []);
  const lagging = remember(seen, { price: 130n, publishSlot: 995n }, 1_050n);
  assert.deepEqual(lagging.map((x) => x.slot), [1_050n, 1_100n, 1_200n]);
  assert.equal(limitMove(100n, lagging, 1_055n, 10_000), 100n, "the newest reading still sets the pace");
  // a slot named too high by one answer: the readings after it are newer by their publishSlot
  const wrong = remember([at(100n, 1_000n), { price: 100n, publishSlot: 1_005n, slot: 1_400n }], { price: 106n, publishSlot: 1_020n }, 1_030n);
  assert.equal(limitMove(200n, wrong, 1_030n, 1_000), 107n); assert.equal(limitMove(106n, wrong, 1_030n, 1_000), 106n);
  const far = remember([at(100n, 1_000n), { price: 100n, publishSlot: 1_005n, slot: 9_000_000n }], { price: 104n, publishSlot: 1_009n }, 1_010n);
  assert.deepEqual(far.map((x) => [x.price, x.slot]), [[100n, 1_000n], [100n, 1_010n], [104n, 1_010n]], "its slot was wrong, its price was not: nothing is forgotten"); assert.equal(limitMove(200n, far, 1_020n, 1_000), 105n);
  assert.deepEqual(remember([at(100n, 1_000n)], { price: 7n, publishSlot: 245n }, 250n).map((x) => x.slot), [250n, 1_000n], "750 slots behind: still a lagging node");
});
test("a read of an older state never wipes the memory: H2 of round 4", async () => {
  const f = (price: bigint, agg: bigint) => ({ price, publishSlot: agg - 5n, lastAggSlot: agg, aggCount: 9n, posts: [] });
  let seen: Seen[] = []; for (const [p, s] of [[1_500_000n, 5_000n], [1_550_000n, 5_050n], [1_600_000n, 5_100n]] as const) seen = readFeed(seen, f(p, s - 2n), s, SETOF).seen;
  assert.equal(readFeed(seen, f(1_400_000n, 4_348n), 4_350n, SETOF).skip, undefined, "750 slots behind: a lagging node, kept in its place");
  assert.deepEqual(readFeed(seen, f(1_510_000n, 5_038n), 5_150n, SETOF).seen.map((x) => [x.price, x.slot]), [[1_500_000n, 5_000n], [1_550_000n, 5_050n], [1_510_000n, 5_090n], [1_600_000n, 5_100n]], "a state 60 slots older was read 60 slots late");
  for (const back of [751n, 1_000n, 2_200n, 5_000n]) { const r = readFeed(seen, f(1_000_000n, 5_098n - back), 5_100n - back, SETOF); assert.deepEqual(r, { seen, skip: "old_read" }, `${back}`); }
  assert.equal(readFeed(seen, f(1_000_000n, 4_000n), 5_110n, SETOF).skip, "old_read", "also when the answer names a new slot");
  assert.equal(readFeed(seen, paused([[1_000_000n, 4_000n], [1_000_000n, 4_000n]], 4_000n), 4_010n, SETOF).skip, "old_read", "an old pause");
  assert.equal(readFeed(seen, f(1_610_000n, 5_110n), 9_000_000n, SETOF).skip, undefined); // a slot named too high does not lock the feed out either
  const high = readFeed(seen, f(1_610_000n, 5_110n), 9_000_000n, SETOF).seen; assert.equal(readFeed(high, f(1_620_000n, 5_130n), 5_131n, SETOF).seen.at(-1)!.price, 1_620_000n);
  // the pusher posts nothing on it and goes on from the real price
  const lp = loadPolicy({ ...mk("A").policy, maxMovePerMinBps: 1_000 }), r = rig([lp]), put = (price: bigint, agg: bigint) => { const a = feedAccount({ policyHash: lp.hash, price, publishSlot: agg }); a.data.writeBigUInt64LE(agg, 104); a.data.writeBigUInt64LE(9n, 112); r.accounts.set(lp.policy.feed, a); };
  r.state.slot = 5_000; put(66_000_000n, 4_999n); await r.pusher.init(); await r.pusher.tick(); const n = r.sent.length;
  r.state.slot = 5_026; r.now.ms += 10_400; put(33_000_000n, 4_000n); r.state.behind = 1_026; const t = await r.pusher.tick(); assert.equal(t.skipped.A, "old_read"); assert.equal(r.sent.length, n);
  { const old = r.accounts.get(lp.policy.feed)!, a = afterPause(lp.hash, [], 5n, 4_000n), asked = r.asked.length; r.accounts.set(lp.policy.feed, a); r.now.ms += 10_400; assert.equal((await r.pusher.tick()).skipped.A, "old_read"); assert.equal(r.asked.length, asked, "an old pause is not looked up"); r.accounts.set(lp.policy.feed, old); }
  r.state.behind = 0; r.now.ms += 60_000; r.state.slot = 5_176; const u = await r.pusher.tick(); assert.equal(u.skipped.A, "old_read", "also when the node says the answer is new"); assert.equal(r.sent.length, n);
  r.state.slot = 5_202; r.now.ms += 10_400; put(66_000_000n, 5_190n); await r.pusher.tick(); assert.ok(priceOf(r.sent.at(-1)!) >= 66_000_000n);
});
test("a pusher that has just started refuses a read more than a minute behind its blockhash; a file policy without a limit is posted as before", async () => {
  const lp = loadPolicy({ ...mk("A").policy, maxMovePerMinBps: 1_000 }), free = mk("B"), r = rig([lp, free]); r.state.slot = 5_000;
  r.accounts.set(lp.policy.feed, feedAccount({ policyHash: lp.hash, price: 33_000_000n, publishSlot: 4_800n })); r.state.behind = 151; await r.pusher.init();
  const t = await r.pusher.tick(); assert.deepEqual(t.skipped, { A: "old_read" }); assert.deepEqual(feedsOf(r.sent[0]!), [free.policy.feed]);
  // nothing of that read is remembered
  r.state.behind = 0; r.now.ms += 11_000; r.state.slot = 5_028; r.accounts.set(lp.policy.feed, feedAccount({ policyHash: lp.hash, price: 99_000_000n, publishSlot: 5_010n })); const sent = r.sent.length; await r.pusher.tick();
  assert.equal(priceOf(r.sent[sent]!), 100_100_000n);
  const r2 = rig([lp]); r2.state.slot = 5_000; r2.state.behind = 150; r2.accounts.set(lp.policy.feed, feedAccount({ policyHash: lp.hash, price: 33_000_000n, publishSlot: 4_800n })); await r2.pusher.init(); await r2.pusher.tick(); assert.equal(r2.sent.length, 1, "150 slots: still used");
  // a read in two parts is as old as its oldest part
  const many = Array.from({ length: 120 }, (_, i) => loadPolicy({ ...mk(`M${i}`).policy, maxMovePerMinBps: 1_000 })), r3 = rig(many); r3.state.slot = 5_000; r3.state.behind = 151; r3.state.onlyFirst = true;
  for (const m of many) r3.accounts.set(m.policy.feed, feedAccount({ policyHash: m.hash, price: 33_000_000n, publishSlot: 4_800n }));
  await r3.pusher.init(); const t3 = await r3.pusher.tick(); assert.equal(Object.values(t3.skipped).filter((x) => x === "old_read").length, 120); assert.equal(r3.sent.length, 0);
});
test("move limit: when others moved the feed further than the limit within the minute, this pusher holds the price where it is", () => {
  const seen = [at(100_000n, 1_000n), at(130_000n, 1_100n)];
  for (const want of [1n, 112_000n, 125_000n, 900_000n]) assert.equal(limitMove(want, seen, 1_110n, 1_000), 130_000n);
  assert.equal(limitMove(112_000n, [at(130_000n, 1_100n)], 1_110n, 1_000), 128_700n, "without the older reading: pro rata down");
});

test("Jupiter silent, through the whole pusher: it posts on for 5 minutes at the last price's edge, then stops; a restart does not make that price young; coming back 10 % higher it walks", async () => {
  const mint = Keypair.generate().publicKey.toBase58(), id = () => Keypair.generate().publicKey.toBase58(), dir = fs.mkdtempSync(path.join(os.tmpdir(), "pfp-quiet-"));
  const lp = loadPolicy({ ...mk("A").policy, maxMovePerMinBps: 1_000, sources: [{ kind: "pool", dex: "raydium-cpmm", pool: id(), baseMint: mint, quoteMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", baseDecimals: 6, quoteDecimals: 6, twapSec: 20, maxAgeSec: 15 }, { kind: "jupiter-v3", mint, maxAgeSec: 15 }] } as never);
  const r = rig([lp]), feed = { price: 100_000_000n }, world = { pool: 100, jup: 100 as number | null }; r.state.slot = 5_000;
  const fetchFn = (async () => (world.jup === null ? new Response("", { status: 429, headers: { "x-ratelimit-reset": String(Math.floor(r.now.ms / 1000) + 2) } }) : new Response(JSON.stringify({ [mint]: { usdPrice: world.jup } })))) as unknown as typeof fetch;
  const start = async () => {
    const real = new SourceHub({ fetchFn, nowMs: () => r.now.ms, timeoutMs: 1_000, hermes: { url: "https://h" }, jupiter: { url: "https://j" }, coingecko: { url: "https://c", plan: "demo" }, allowFixed: false }, DEFAULT_MIN_INTERVAL_MS, 8_000, new SourceCache(dir));
    const hub: Hub = { async fetch(ps) { const x = await real.fetch(ps.map((p) => ({ ...p, sources: p.sources.slice(1) }))); return { ...x, obs: new Map(ps.map((p) => [p.market, [{ kind: "pool", id: "pool", maxAgeSec: 15, price: world.pool, time: Math.floor(r.now.ms / 1000) - 1 }, ...x.obs.get(p.market)!]])) }; } };
    const p = new PushFeedPusher({ conn: r.conn, programId: PROG, set: SET, payer: r.kp, policies: [lp], hub, live: true, log: (l) => r.logs.push(l), now: () => r.now.ms }); await p.init(); return p;
  };
  let p = await start(); const walk: bigint[] = [];
  const ticks = async (secs: number) => { let posts = 0; for (let t = 0; t < secs; t += 10) { r.now.ms += 10_000; r.state.slot += 25; r.accounts.set(lp.policy.feed, feedAccount({ policyHash: lp.hash, price: feed.price, publishSlot: BigInt(r.state.slot) - 25n })); const n = r.sent.length; await p.tick(); (p as unknown as { pending: Map<string, unknown> }).pending.clear(); if (r.sent.length > n) { posts++; feed.price = priceOf(r.sent.at(-1)!); walk.push(feed.price); } } return posts; };
  assert.equal(await ticks(60), 6); assert.equal(feed.price, 100_000_000n); assert.equal(p.health.markets.A!.quietSec, 0);
  world.jup = null; world.pool = 110; // the token moves 10 % in the moment Jupiter goes away
  await ticks(10); assert.equal(await ticks(140), 14, "no gap"); assert.equal(feed.price, 101_500_000n); assert.ok(r.logs.some((l) => l.includes("kind=jupiter_silent market=A")), "told after a minute"); assert.equal(p.health.markets.A!.quietSec, 150);
  p = await start(); assert.equal(await ticks(150), 15, "a restart goes on with the same last price"); assert.equal(feed.price, 101_500_000n);
  assert.equal(await ticks(200), 0, "5 minutes are over, also for the one that started in between"); assert.match(p.health.markets.A!.lastReason ?? "", /min_sources/);
  world.jup = 110; walk.length = 0; assert.equal(await ticks(120), 12); assert.equal(feed.price, 110_000_000n);
  for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f)); world.jup = null; r.logs.length = 0; p = await start(); assert.equal(await ticks(60), 0, "no last price to go on with"); assert.ok(!r.logs.some((l) => l.includes("jupiter_silent"))); await ticks(30); assert.ok(r.logs.some((l) => l.includes("kind=jupiter_silent market=A") && l.includes("nothing is published")), "told after a minute"); assert.equal(p.health.markets.A!.quietSec, -1); world.jup = 110; await ticks(20); r.logs.length = 0; assert.equal(await ticks(120), 12); assert.ok(!r.logs.some((l) => l.includes("jupiter_silent")));
  let was = 101_500_000n; for (const x of walk) { assert.ok(x >= was && (x - was) * 10_000n <= was * 300n, `${was} -> ${x}`); was = x; } assert.ok(walk[5]! * 10_000n <= 101_500_000n * 11_000n, "10 % in a minute at most");
});
