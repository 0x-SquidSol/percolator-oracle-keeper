import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AddressLookupTableAccount, Keypair, PublicKey, SYSVAR_CLOCK_PUBKEY, VersionedTransaction, type AccountInfo } from "@solana/web3.js";
import { KEYS_MAX, KIND, parseFeed } from "./client.ts";
import type { PusherConn } from "./endpoints.ts";
import { loadPolicy, type LoadedPolicy, type Policy } from "./policy.ts";
import { PushFeedPusher, isDue, postTime, type PusherOpts } from "./pusher.ts";
import { sha256 } from "./batch.ts";
import { clockAccount, feedAccount, pricesOf, setAccount, type FeedOpts, type Mean } from "./testkit.ts";

import { PROG, SET } from "./testkit.ts";
const T0 = 1_800_000_000_000; // ms
const mkPolicy = (market: string, over: Partial<Policy> = {}): LoadedPolicy => loadPolicy({
  market, feed: Keypair.generate().publicKey.toBase58(), class: "major", unitExp: -6, maxSpreadBps: 100, minSources: 2, moveBps: 10, heartbeatSec: 8,
  sources: [{ kind: "fixed", price: 100, maxAgeSec: 10 }, { kind: "fixed", price: 100.2, maxAgeSec: 10 }, { kind: "fixed", price: 100.1, maxAgeSec: 10 }], ...over,
});

/** A tiny chain: a sent Post writes this key's record into each feed (like the program) unless `mode` says otherwise. */
class FakeConn implements PusherConn {
  sent: Buffer[] = []; slot = 1000; bhCalls = 0; statusCalls = 0; balance = 2_000_000_000; failSend = false;
  /** land: record written, tx confirmed | skip: tx confirmed, program skipped the entries | drop: nothing happens | error: tx fails */
  mode: "land" | "skip" | "drop" | "error" = "land";
  luts: AddressLookupTableAccount[] = [];
  sigs = new Map<string, number>();
  accounts = new Map<string, AccountInfo<Buffer> | null>(); chain = (): number => T0 / 1000;
  async getMultipleAccountsInfoAndContext(keys: PublicKey[]) { return { context: { slot: this.slot }, value: keys.map((k) => (k.equals(SYSVAR_CLOCK_PUBKEY) ? clockAccount(this.chain()) : (this.accounts.get(k.toBase58()) ?? null))) }; }
  async getBalance() { return this.balance; }
  async getLatestBlockhash() { this.bhCalls++; return { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 99 }; }
  async sendRawTransaction(raw: Buffer | Uint8Array) {
    if (this.failSend) throw new Error("rpc down");
    this.sent.push(Buffer.from(raw));
    const tx = VersionedTransaction.deserialize(raw), ix = tx.message.compiledInstructions[0]!, data = Buffer.from(ix.data);
    const keys = tx.message.getAccountKeys({ addressLookupTableAccounts: this.luts });
    const sig = `sig${this.sent.length}`.padEnd(88, "x");
    this.slot += 2; if (this.mode !== "drop") this.sigs.set(sig, this.slot);
    if (this.mode === "land") for (let i = 0; i < data[2]!; i++) {
      const feed = this.accounts.get(keys.get(ix.accountKeyIndexes[2 + i]!)!.toBase58())!, off = 120 + 40 * data[1]!, e = 40 + 32 * i;
      feed.data.writeBigUInt64LE(data.readBigUInt64LE(e), off); feed.data.writeBigUInt64LE(data.readBigUInt64LE(e + 8), off + 8);
      feed.data.writeBigUInt64LE(data.readBigUInt64LE(e + 16), off + 16); feed.data.writeBigUInt64LE(BigInt(this.slot), off + 24); feed.data.writeUInt32LE(1, off + 32);
    }
    return sig;
  }
  async getSignatureStatuses(sigs: string[]) {
    this.statusCalls++;
    return { value: sigs.map((s) => (!this.sigs.has(s) ? null : ({ slot: this.sigs.get(s)!, confirmations: 1, err: this.mode === "error" ? { InstructionError: [0, { Custom: 1306 }] } : null, confirmationStatus: "confirmed" } as never))) };
  }
}
/** 100.1, of looks between 100 and 100.2, a second ago */
const said = (ms: number, px = 100.1, ageSec = 1, half = 0.1): Mean => ({ px, at: ms - ageSec * 1000, low: px - half, high: px + half });

interface Rig { pusher: PushFeedPusher; conn: FakeConn; logs: string[]; kp: Keypair; now: { ms: number }; policies: LoadedPolicy[]; dir: string }
function rig(o: { markets?: number; live?: boolean; prices?: PusherOpts["prices"]; keyLive?: boolean; hashOverride?: (i: number, h: Buffer) => Buffer; setOver?: Parameters<typeof setAccount>[0]["confCapBps"]; opts?: Partial<PusherOpts>; feedOver?: (i: number) => Partial<FeedOpts> } = {}): Rig {
  const kp = Keypair.generate(), dir = fs.mkdtempSync(path.join(os.tmpdir(), "pfp-"));
  const policies = Array.from({ length: o.markets ?? 1 }, (_, i) => mkPolicy(`M${i}`));
  const conn = new FakeConn(), logs: string[] = [], now = { ms: T0 }; conn.chain = () => now.ms / 1000;
  const others = [Keypair.generate().publicKey, Keypair.generate().publicKey];
  conn.accounts.set(SET.toBase58(), setAccount({ keys: [{ key: others[0]! }, { key: kp.publicKey, live: o.keyLive !== false }, { key: others[1]! }], ...(o.setOver !== undefined ? { confCapBps: o.setOver } : {}) }));
  policies.forEach((p, i) => conn.accounts.set(p.policy.feed, feedAccount({ policyHash: o.hashOverride ? o.hashOverride(i, p.hash) : p.hash, ...(o.feedOver?.(i) ?? {}) })));
  const pusher = new PushFeedPusher({
    conn, programId: PROG, set: SET, payer: kp, policies, live: o.live ?? true, log: (l) => logs.push(l), now: () => now.ms, sleep: async (ms: number) => { now.ms += ms; },
    prices: o.prices ?? pricesOf(() => said(now.ms)), healthFile: path.join(dir, "health.json"), archiveDir: path.join(dir, "archive"), ...(o.opts ?? {}),
  });
  return { pusher, conn, logs, kp, now, policies, dir };
}

test("keyIdx lookup: init finds this key among the live keys; refuses to start if it is not found or not live", async () => {
  const r = rig(); await r.pusher.init(); assert.equal(r.pusher.keyIdx, 1);
  assert.match(r.logs[0]!, /^PFP START .*keyIdx=1/);
  const dead = rig({ keyLive: false });
  await assert.rejects(dead.pusher.init(), /not a live key in the set/);
  const none = rig(); none.conn.accounts.set(SET.toBase58(), setAccount({ keys: [{ key: Keypair.generate().publicKey }] }));
  await assert.rejects(none.pusher.init(), /not a live key/);
  const wrong = rig(); wrong.conn.accounts.set(SET.toBase58(), { ...setAccount({ keys: [] }), owner: Keypair.generate().publicKey });
  await assert.rejects(wrong.pusher.init(), /not a PushFeed set account/);
});
test("live tick: one Post with the right entry, digest = sha256(JCS of the archived observations), archive file named by digest prefix", async () => {
  const r = rig({ markets: 2 }); await r.pusher.init();
  const res = await r.pusher.tick();
  assert.equal(res.sent, 1); assert.equal(r.conn.sent.length, 1);
  const tx = VersionedTransaction.deserialize(r.conn.sent[0]!), ix = tx.message.compiledInstructions[0]!;
  const d = Buffer.from(ix.data);
  assert.deepEqual([...d.subarray(0, 8)], [3, 1, 2, 0, 0, 0, 0, 0]);
  assert.equal(d.readBigUInt64LE(40), 100_100_000n); // the mean
  assert.equal(d.readBigUInt64LE(48), 100_000n); // half the range of its looks
  assert.equal(d.readBigUInt64LE(56), BigInt(T0 / 1000 - 1)); // the time of the newest look
  assert.equal(d.readUInt32LE(64), r.policies[0]!.tag);
  const digestHex = d.subarray(8, 40).toString("hex");
  assert.equal(digestHex, res.batches[0]!.digest);
  const file = path.join(r.dir, "archive", digestHex.slice(0, 8) + ".jsonl");
  const lines = fs.readFileSync(file, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  const rec = JSON.parse(lines[0]!);
  assert.equal(rec.digest, digestHex);
  const { jcs } = await import("./policy.ts");
  assert.equal(sha256(jcs(rec.doc)).toString("hex"), digestHex);
  assert.equal(rec.doc.markets.length, 2); assert.equal(rec.doc.markets[0].sources.length, 1);
  assert.equal(rec.doc.markets[0].value.price, "100100000");
  assert.ok(r.logs.some((l) => l.startsWith("PFP POST ")));
  assert.ok(!r.logs.some((l) => l.startsWith("PFP LAND ")), "landing is read back from the feed on the NEXT tick, nothing blocks this one");
  assert.equal(r.conn.statusCalls, 0);
  r.now.ms += 2000; await r.pusher.tick();
  assert.ok(r.logs.some((l) => l.startsWith("PFP LAND ")) && r.conn.statusCalls === 0); // landed, seen without any getSignatureStatuses call
  assert.ok(r.logs.every((l) => !l.includes(r.kp.secretKey.toString())));
});
test("dry-run sends nothing: no transaction, no blockhash fetch, no archive file; it prints what it would post", async () => {
  const r = rig({ live: false, markets: 3 }); await r.pusher.init();
  const res = await r.pusher.tick();
  assert.equal(r.conn.sent.length, 0); assert.equal(r.conn.bhCalls, 0); assert.equal(res.sent, 0);
  assert.equal(res.batches.length, 1); assert.equal(res.batches[0]!.entries, 3);
  assert.ok(r.logs.some((l) => l.startsWith("PFP DRYRUN ") && l.includes("M0:100100000")));
  assert.equal(fs.existsSync(path.join(r.dir, "archive")), false);
  assert.equal(r.pusher.health.dryRun, true);
});
test("allowlist refusal: when the on-chain policyHash differs from the local policy the market is skipped and never posted; others still post", async () => {
  const r = rig({ markets: 2, hashOverride: (i, h) => (i === 0 ? Buffer.alloc(32, 7) : h) }); await r.pusher.init();
  const res = await r.pusher.tick();
  assert.equal(res.skipped.M0, "allowlist");
  assert.equal(res.sent, 1);
  const d = Buffer.from(VersionedTransaction.deserialize(r.conn.sent[0]!).message.compiledInstructions[0]!.data);
  assert.equal(d[2], 1); // only M1
  assert.ok(r.logs.some((l) => l.startsWith("PFP SKIP ") && l.includes("market=M0") && l.includes("reason=allowlist")));
  assert.equal(r.pusher.health.markets.M0!.skips.allowlist, 1);
  // all markets refused: nothing is sent at all
  const r2 = rig({ markets: 1, hashOverride: () => Buffer.alloc(32, 7) }); await r2.pusher.init(); await r2.pusher.tick();
  assert.equal(r2.conn.sent.length, 0);
});
test("pending SetPolicy on the feed raises an ALERT; a different policy hash pending does not make us serve it", async () => {
  const r = rig({ feedOver: () => ({ pendingKind: KIND.setPolicy, pendingPolicy: Buffer.alloc(32, 0xee) }) }); await r.pusher.init();
  const res = await r.pusher.tick();
  assert.ok(r.logs.some((l) => l.startsWith("PFP ALERT kind=setpolicy_pending market=M0") && l.includes("ee".repeat(32))));
  assert.equal(res.sent, 1); // the active policy still matches
});
test("feed mismatch (other set / unitExp) and paused feeds are skipped", async () => {
  const a = rig({ feedOver: () => ({ set: Keypair.generate().publicKey }) }); await a.pusher.init(); assert.equal((await a.pusher.tick()).skipped.M0, "feed_mismatch");
  const b = rig({ feedOver: () => ({ unitExp: -9 }) }); await b.pusher.init(); assert.equal((await b.pusher.tick()).skipped.M0, "feed_mismatch");
  const old = rig({ feedOver: () => ({ v1: true }) }); await old.pusher.init(); assert.equal((await old.pusher.tick()).skipped.M0, "feed_mismatch", "the program of a feed of version 1 limits no step");
  const c = rig({ feedOver: () => ({ paused: true }) }); await c.pusher.init(); assert.equal((await c.pusher.tick()).skipped.M0, "paused");
  assert.equal(old.conn.sent.length + a.conn.sent.length + b.conn.sent.length + c.conn.sent.length, 0);
});
test("due logic over ticks: second tick is not due (no tx); a move > moveBps posts; the heartbeat posts", async () => {
  let px = 100.1;
  const r = rig({ prices: pricesOf(() => said(r.now.ms, px, 0)) }); await r.pusher.init();
  assert.equal((await r.pusher.tick()).sent, 1);
  r.now.ms += 2000;
  const t2 = await r.pusher.tick(); assert.equal(t2.sent, 0); assert.deepEqual(t2.notDue, ["M0"]); assert.equal(r.conn.sent.length, 1);
  px = 100.6; r.now.ms += 2000; // +0.5% > 10 bps
  assert.equal((await r.pusher.tick()).sent, 1);
  r.now.ms += 4000; assert.equal((await r.pusher.tick()).sent, 0);
  r.now.ms += 4000; assert.equal((await r.pusher.tick()).sent, 1); // 8 s since the last landed post
  assert.equal(r.conn.sent.length, 3);
});
test("batch split: 60 due markets go out as several Posts by serialized size, each <= 1232 B and <= 28 entries, nothing lost or duplicated", async () => {
  const r = rig({ markets: 60 }); await r.pusher.init();
  const res = await r.pusher.tick();
  assert.ok(res.batches.length >= 4);
  assert.equal(r.conn.sent.length, res.batches.length);
  assert.equal(res.batches.reduce((a, b) => a + b.entries, 0), 60);
  for (const raw of r.conn.sent) { assert.ok(raw.length <= 1232); const d = Buffer.from(VersionedTransaction.deserialize(raw).message.compiledInstructions[0]!.data); assert.ok(d[2]! <= 28); }
  assert.equal(new Set(res.batches.flatMap((b) => b.markets)).size, 60);
  assert.equal(new Set(res.batches.map((b) => b.digest)).size, res.batches.length);
});
test("batch cap of 28 with a lookup table big enough: 28 entries in one Post, 29th goes to the next", async () => {
  const r = rig({ markets: 29, opts: { maxEntries: 28 } }); await r.pusher.init();
  // pretend every account is in a lookup table so only the 28 cap and the size matter
  const { AddressLookupTableAccount } = await import("@solana/web3.js");
  const lut = new AddressLookupTableAccount({ key: Keypair.generate().publicKey, state: { deactivationSlot: 0xffffffffffffffffn, lastExtendedSlot: 1, lastExtendedSlotStartIndex: 0, authority: r.kp.publicKey, addresses: [SET, ...r.policies.map((p) => new PublicKey(p.policy.feed))] } });
  r.pusher.setLut(lut); r.conn.luts = [lut];
  const res = await r.pusher.tick();
  assert.ok(res.batches.every((b) => b.entries <= 28));
  assert.equal(res.batches.reduce((a, b) => a + b.entries, 0), 29);
  assert.ok(res.batches[0]!.entries >= 24); assert.ok(res.batches.every((b) => b.bytes <= 1232));
});
test("a failed send is not 'landed': the market stays due and is re-sent next tick with a fresh blockhash; health counts the failure", async () => {
  const r = rig(); await r.pusher.init();
  r.conn.failSend = true;
  const a = await r.pusher.tick(); assert.equal(a.sent, 0);
  assert.equal(r.pusher.health.consecutiveTxFailures, 1); assert.equal(r.pusher.health.markets.M0!.consecutiveFailures, 1);
  assert.ok(r.logs.some((l) => l.startsWith("PFP FAIL stage=post")));
  r.conn.failSend = false; r.now.ms += 2000;
  const b = await r.pusher.tick(); assert.equal(b.sent, 1); assert.equal(r.conn.bhCalls, 2);
  r.now.ms += 2000; await r.pusher.tick();
  assert.equal(r.pusher.health.consecutiveTxFailures, 0); assert.equal(r.pusher.health.txLanded, 1);
});
test("a Post that never shows up on chain: no re-send while it may still land; after landWaitMs it is a failure (status asked once) and the market is re-sent", async () => {
  const r = rig({ opts: { landWaitMs: 10_000 } }); await r.pusher.init(); r.conn.mode = "drop";
  assert.equal((await r.pusher.tick()).sent, 1);
  r.now.ms += 4000; const t2 = await r.pusher.tick(); assert.equal(t2.sent, 0); assert.deepEqual(t2.notDue, ["M0"]); assert.equal(r.conn.statusCalls, 0);
  r.now.ms += 7000; r.conn.mode = "land"; const t3 = await r.pusher.tick();
  assert.equal(r.conn.statusCalls, 1); assert.equal(r.pusher.health.txFailed, 1); assert.equal(r.pusher.health.consecutiveTxFailures, 1);
  assert.match(r.pusher.health.lastError, /not on chain/); assert.equal(t3.sent, 1);
  r.now.ms += 2000; await r.pusher.tick(); assert.equal(r.pusher.health.consecutiveTxFailures, 0);
});
test("a transaction the chain rejected is reported, then the market is retried", async () => {
  const r = rig({ opts: { landWaitMs: 5_000 } }); await r.pusher.init(); r.conn.mode = "error";
  await r.pusher.tick(); r.now.ms += 6000; const t = await r.pusher.tick();
  assert.match(r.pusher.health.lastError, /failed on chain/); assert.equal(t.sent, 1);
  assert.ok(r.logs.some((l) => l.startsWith("PFP FAIL stage=post") && l.includes("failed on chain")));
});
test("a dead pool: an alarm that names market, pool and reason, and whether there still is a price; none when it lives again or for a market that is not served", async () => {
  let dead: object = { P1: "nothing at its price", P2: "empty" }, px: number | undefined = 100; const r = rig(), alarms = () => r.logs.filter((l) => l.includes("dead_pool")); await r.pusher.init();
  (r.pusher as unknown as { o: PusherOpts }).o.prices = { ...pricesOf(() => (px === undefined ? undefined : said(r.now.ms, px))), health: () => JSON.stringify({ markets: { M0: { ageMs: 1, room: 200, ...(Object.keys(dead).length ? { dead } : {}) }, gone: { dead: { P3: "empty" } } } }) };
  await r.pusher.tick(); assert.deepEqual(alarms(), ['PFP ALERT kind=dead_pool market=M0 pools="P1 nothing at its price, P2 empty" price=goes_on']);
  px = undefined; r.now.ms += 2_000; await r.pusher.tick(); assert.equal(alarms().length, 2); assert.ok(alarms()[1]!.endsWith("price=none")); r.now.ms += 2_000; await r.pusher.tick(); assert.equal(alarms().length, 2, "said once in 30 s"); r.now.ms += 30_000; await r.pusher.tick(); assert.equal(alarms().length, 3);
  dead = {}; r.now.ms += 40_000; await r.pusher.tick(); assert.equal(alarms().length, 3); assert.deepEqual((JSON.parse(fs.readFileSync(path.join(r.dir, "health.json"), "utf8")) as { prices: { markets: object } }).prices.markets, { M0: { ageMs: 1, room: 200 }, gone: { dead: { P3: "empty" } } });
});
test("health file: per-market value, what the price package says, landed slot, skips, failures, payer balance; low balance alerts", async () => {
  const r = rig({ markets: 2, hashOverride: (i, h) => (i === 1 ? Buffer.alloc(32, 3) : h) }); r.conn.balance = 100_000_000; await r.pusher.init();
  await r.pusher.tick(); r.now.ms += 2000; await r.pusher.tick();
  const h = JSON.parse(fs.readFileSync(path.join(r.dir, "health.json"), "utf8"));
  assert.equal(h.pusher, r.kp.publicKey.toBase58()); assert.equal(h.keyIdx, 1); assert.equal(h.payerLamports, 100_000_000); assert.equal(h.payerLow, true);
  assert.deepEqual(h.prices, {}); assert.equal(h.clockBehindSec, 0); assert.equal(h.markets.M0.lastValue.price, "100100000");
  assert.ok(h.markets.M0.lastLandedSlot > 1000); assert.equal(h.markets.M1.skips.allowlist, 2); assert.equal(h.markets.M1.servable, false);
  assert.equal(h.markets.M0.consecutiveFailures, 0); assert.equal(h.txLanded, 1);
  assert.ok(r.logs.some((l) => l.startsWith("PFP ALERT kind=low_balance")));
  assert.ok(!JSON.stringify(h).includes(Buffer.from(r.kp.secretKey).toString("hex")));
});
test("a landed Post whose entry the program skipped (confirmed, but our record did not move) is alerted and retried at the heartbeat, not every tick", async () => {
  const r = rig({ opts: { landWaitMs: 4_000 } }); await r.pusher.init(); r.conn.mode = "skip";
  assert.equal((await r.pusher.tick()).sent, 1);
  r.now.ms += 5000; const t = await r.pusher.tick(); // status says confirmed, the feed record never changed
  assert.ok(r.logs.some((l) => l.startsWith("PFP ALERT kind=entry_skipped_onchain market=M0")));
  assert.equal(r.pusher.health.markets.M0!.skips.onchain_skip, 1); assert.equal(r.pusher.health.txFailed, 0);
  assert.equal(t.sent, 0); assert.deepEqual(t.notDue, ["M0"]); // 5 s since the send < heartbeat 8 s
  r.now.ms += 4000; assert.equal((await r.pusher.tick()).sent, 1);
});
test("key removed from the set mid-run: ALERT and no post", async () => {
  const r = rig(); await r.pusher.init();
  r.conn.accounts.set(SET.toBase58(), setAccount({ keys: [{ key: Keypair.generate().publicKey }] }));
  const res = await r.pusher.tick();
  assert.equal(res.sent, 0); assert.equal(res.skipped.M0, "key_inactive");
  assert.ok(r.logs.some((l) => l.startsWith("PFP ALERT kind=key_not_live")));
});
test("every log line this pusher writes starts with PFP", async () => {
  const r = rig({ markets: 2, hashOverride: (i, h) => (i === 1 ? Buffer.alloc(32, 3) : h) }); await r.pusher.init(); await r.pusher.tick(); r.now.ms += 2000; await r.pusher.tick();
  assert.ok(r.logs.length > 3); assert.ok(r.logs.every((l) => l.startsWith("PFP ")), r.logs.find((l) => !l.startsWith("PFP ")));
});
test("run loop: ticks never overlap and start at least tickMs apart; stop() ends it", async () => {
  const r = rig({ opts: { tickMs: 2000 } }); await r.pusher.init();
  const starts: number[] = []; const orig = r.pusher.tick.bind(r.pusher);
  r.pusher.tick = async () => { starts.push(r.now.ms); const x = await orig(); if (starts.length === 4) r.pusher.stop(); return x; };
  await r.pusher.run();
  assert.equal(starts.length, 4);
  for (let i = 1; i < starts.length; i++) assert.ok(starts[i]! - starts[i - 1]! >= 2000, `${starts[i]! - starts[i - 1]!}`);
});

test("tick phase: every tick starts on a multiple of tickMs + phase (the first too), never overlaps, and a slow tick skips to the next slot instead of bursting", async () => {
  const tickMs = 30_000, phase = 4_000;
  const r = rig({ opts: { tickMs, tickPhaseMs: phase } }); await r.pusher.init();
  r.now.ms = T0 + 7_123; // an arbitrary start inside a slot
  const starts: number[] = [], ends: number[] = []; const orig = r.pusher.tick.bind(r.pusher);
  r.pusher.tick = async () => {
    starts.push(r.now.ms);
    if (starts.length === 3) r.now.ms += 41_000; // an overrunning tick: it spans slot 4's start
    const x = await orig(); ends.push(r.now.ms); if (starts.length === 6) r.pusher.stop(); return x;
  };
  await r.pusher.run();
  assert.equal(starts.length, 6);
  for (const t of starts) assert.equal(((t - phase) % tickMs + tickMs) % tickMs, 0, `start ${t} is not on the slot grid`);
  assert.ok(starts[0]! >= T0 + 7_123 && starts[0]! - (T0 + 7_123) < tickMs, "the first tick waits for the next slot");
  for (let i = 1; i < starts.length; i++) assert.ok(starts[i]! >= ends[i - 1]!, "ticks never overlap");
  assert.deepEqual([1, 2].map((i) => starts[i]! - starts[i - 1]!), [30_000, 30_000]);
  assert.equal(starts[3]! - starts[2]!, 60_000, "the 41 s tick covered one slot start: the next tick is the slot after it, one tick (not two back to back)");
  assert.equal(starts[4]! - starts[3]!, 30_000);
});
test("config: PFP_TICK_PHASE_MS unset = no phase (today's loop); set = a number in [0, 3600000]", async () => {
  const { parseConfig } = await import("./config.ts");
  const env = { PFP_RPC_URL: "http://127.0.0.1:8821/pushfeed", PFP_KEYPAIR: "k", PFP_PROGRAM_ID: "p", PFP_SET: "s", PFP_PROVIDERS: "f", PFP_ADAPTER_PROGRAM: "a", PFP_CORE_PROGRAM: "c" };
  assert.equal(parseConfig(env, []).tickPhaseMs, undefined);
  assert.equal(parseConfig({ ...env, PFP_TICK_PHASE_MS: "17000", PFP_TICK_MS: "30000" }, []).tickPhaseMs, 17_000);
  assert.equal(parseConfig({ ...env, PFP_TICK_PHASE_MS: "0" }, []).tickPhaseMs, 0);
  assert.throws(() => parseConfig({ ...env, PFP_TICK_PHASE_MS: "-1" }, []), /PFP_TICK_PHASE_MS/);
});
void KEYS_MAX; void parseFeed;

test("blockhash: a failed fetch backs off (no call while it lasts), a recent blockhash is reused so the Post still goes out, and the back-off ends", async () => {
  const r = rig({ opts: { random: () => 0 } }); await r.pusher.init();
  let fail = false; const base = r.conn.getLatestBlockhash.bind(r.conn);
  r.conn.getLatestBlockhash = async () => { if (fail) { r.conn.bhCalls++; throw new Error("failed to get recent blockhash: Error: 429 Connection rate limits exceeded"); } return base(); };
  const tick = async () => { r.now.ms += 10_000; return r.pusher.tick(); }; // 10 s apart: the previous Post has landed and the 8 s heartbeat makes the market due every time
  assert.equal((await r.pusher.tick()).sent, 1); assert.equal(r.conn.bhCalls, 1);
  fail = true;
  const s1 = await tick(); assert.equal(r.conn.bhCalls, 2); assert.equal(s1.error, undefined); assert.equal(s1.sent, 1, "fetch failed (back-off 2 s) but the blockhash from 10 s ago is reused: the Post goes out");
  const s2 = await tick(); assert.equal(r.conn.bhCalls, 3); assert.equal(s2.sent, 1); // 20 s old: with slots of 200 ms it still lands
  const s3 = await tick(); assert.equal(r.conn.bhCalls, 4); assert.equal(s3.sent, 0); assert.match(s3.error!, /^error 429$/); // 30 s old: nothing to reuse (back-off 8 s)
  const s4 = await tick(); assert.equal(r.conn.bhCalls, 5); assert.equal(s4.sent, 0); // failed again (back-off 16 s)
  const s5 = await tick(); assert.equal(r.conn.bhCalls, 5, "inside the back-off: no RPC call"); assert.match(s5.error!, /backing off after 4 failure/);
  fail = false;
  const s6 = await tick(); assert.equal(r.conn.bhCalls, 6); assert.equal(s6.error, undefined); assert.equal(s6.sent, 1); // back-off over: one call, it works
  const s7 = await tick(); assert.equal(r.conn.bhCalls, 7, "healthy again: a fresh blockhash per tick as before"); assert.equal(s7.error, undefined);
});

// ---- what the package says, and what of it goes on chain
const entry = (raw: Buffer) => { const d = Buffer.from(VersionedTransaction.deserialize(raw).message.compiledInstructions[0]!.data); return { price: d.readBigUInt64LE(40), conf: d.readBigUInt64LE(48), pubTime: Number(d.readBigUInt64LE(56)) }; };
test("no price from the package: nothing is posted; a price too small or too big for the feed's unit is none either", async () => {
  for (const x of [undefined, 1e-9, 1e30, NaN]) { const r = rig({ prices: pricesOf(() => (x === undefined ? undefined : said(r.now.ms, x, 1, 0))) }); await r.pusher.init(); assert.equal((await r.pusher.tick()).skipped.M0, "no_price", `${x}`); assert.equal(r.conn.sent.length, 0); }
});
test("the doubt that is posted is half the range of the looks, and never more than the program takes", async () => {
  const r = rig({ setOver: 20n, prices: pricesOf(() => said(r.now.ms, 100, 1, 5)) }); await r.pusher.init(); await r.pusher.tick(); assert.deepEqual(entry(r.conn.sent[0]!), { price: 100_000_000n, conf: 200_000n, pubTime: T0 / 1000 - 1 });
});
test("a price that tripled is posted as it is: the program walks to it", async () => {
  let px = 100; const r = rig({ prices: pricesOf(() => said(r.now.ms, px, 1, 0)) }); await r.pusher.init(); await r.pusher.tick(); px = 300; r.now.ms += 10_000; await r.pusher.tick(); assert.equal(entry(r.conn.sent[1]!).price, 300_000_000n);
});
test("a feed that never had a price takes the first single reading; one that had waits for the mean", async () => {
  const of = (aggCount: bigint) => { const r = rig({ feedOver: () => ({ aggCount }), prices: pricesOf(() => undefined, () => ({ px: 7, at: r.now.ms - 500 })) }); return r; };
  const young = of(0n); await young.pusher.init(); assert.equal(young.pusher.waits("M0"), false, "nothing is read yet"); await young.pusher.tick(); assert.equal(entry(young.conn.sent[0]!).price, 7_000_000n); assert.equal(young.pusher.waits("M0"), false, "sent, not landed: no second one");
  const old = of(1n); await old.pusher.init(); assert.equal((await old.pusher.tick()).skipped.M0, "no_price"); assert.equal(old.pusher.waits("M0"), false);
});
test("a price of 28 s ago would be too old when it lands (30 s): it is not posted", async () => { for (const [age, want] of [[26, undefined], [28, "too_old"]] as const) { const r = rig({ prices: pricesOf(() => said(r.now.ms, 100, age)) }); await r.pusher.init(); assert.equal((await r.pusher.tick()).skipped.M0, want, `${age} s`); } });
test("the chain's clock is behind ours or ahead: a post is as old as its price by the chain's clock, never from its future, and never before our last one", async () => {
  for (const off of [-20, -1, 0, 1, 12, 60]) {
    const r = rig(); r.conn.chain = () => r.now.ms / 1000 - off; await r.pusher.init();
    let was = 0; for (let i = 0; i < 5; i++) { await r.pusher.tick(); const e = entry(r.conn.sent.at(-1)!), chain = r.conn.chain(); assert.ok(e.pubTime <= chain && e.pubTime >= chain - 3 && e.pubTime >= was, `${off}: ${e.pubTime} at ${chain}`); was = e.pubTime; r.now.ms += 10_000; }
    assert.equal(r.conn.sent.length, 5); assert.equal(r.pusher.health.clockBehindSec, off); assert.equal(r.logs.some((l) => l.includes("kind=clock_apart")), Math.abs(off) > 10, `${off}`);
  }
  // the chain's clock stands still for 9 s, then goes on
  assert.equal(postTime(1_000, 9, 995n), 995n, "our last post may stand"); assert.equal(postTime(1_000, 9, 1_001n), 991n, "not when it says more than the price does"); assert.equal(postTime(1_000.9, 0), 1_000n);
});
test("isDue: first, moved, heartbeat", () => {
  const p = { moveBps: 40, heartbeatSec: 8 }, last = { price: 10_000n, atSec: 100 }; assert.equal(isDue(p, 1n, undefined, 0).why, "first");
  assert.equal(isDue(p, 10_040n, last, 101).due, false); assert.equal(isDue(p, 10_041n, last, 101).why, "move"); assert.equal(isDue(p, 9_959n, last, 101).why, "move"); assert.equal(isDue(p, 10_000n, last, 107).due, false); assert.equal(isDue(p, 10_000n, last, 108).why, "heartbeat");
});
test("beats that are asked for while one runs wait for its end, and none is lost", async () => {
  const r = rig(); await r.pusher.init(); let at = 0, most = 0; const read = r.conn.getMultipleAccountsInfoAndContext.bind(r.conn); r.conn.getMultipleAccountsInfoAndContext = async (k) => { most = Math.max(most, ++at); await new Promise((ok) => setTimeout(ok, 5)); at--; return read(k); };
  await Promise.all([r.pusher.tick(), r.pusher.tick(), r.pusher.tick()]); assert.equal(most, 1); assert.equal(r.pusher.health.ticks, 3); assert.equal(r.conn.sent.length, 1);
});
test("a node that quotes the address it was asked at, with the key in it: no log line, no health and no archive has any of it", async () => {
  for (const key of ["ab12", "k9x2short", "A".repeat(80), "SECRET-with.dots_and-dashes"]) for (const [i, said2] of [`401 bad key ${key}`, `${key}`, `Error: 429 ${key}: slow down`, `fetch https://x/?api-key=${key} failed`].entries()) {
    const r = rig(); await r.pusher.init(); r.conn.sendRawTransaction = async () => { throw Object.assign(new Error(said2), i === 1 ? { code: key, cause: { code: key } } : {}); }; await r.pusher.tick(); r.conn.getMultipleAccountsInfoAndContext = async () => { throw new Error(said2); }; await r.pusher.tick(); r.conn.getLatestBlockhash = async () => { throw new Error(said2); };
    const all = r.logs.join("\n") + fs.readFileSync(path.join(r.dir, "health.json"), "utf8"); assert.match(all, /stage=post/); assert.match(all, /stage=tick/); assert.ok(!all.includes(key), all);
  }
});
