/** What user feeds ask of the pusher: changing its markets while running, 200 of them in 8 concurrent Posts, and a lookup table that grows without stopping anyone. */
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
import { loadPolicy, type LoadedPolicy } from "./policy.ts";
import { PushFeedPusher, SEND_CONCURRENCY } from "./pusher.ts";
import { PROG, SET, feedAccount, pricesOf, setAccount } from "./testkit.ts";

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
  const conn: PusherConn = {
    async getMultipleAccountsInfoAndContext(keys) { reads.push(keys.length); assert.ok(keys.length <= 100); await state.gate; return { context: { slot: state.slot - (state.onlyFirst && !keys.some((k) => k.equals(SET)) ? 0 : state.behind) }, value: keys.map((k) => accounts.get(k.toBase58()) ?? null) }; },
    async getBalance() { return 2e9; },
    async getLatestBlockhash() { return { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 9, slot: state.slot }; },
    async sendRawTransaction(raw) { state.peak = Math.max(state.peak, ++state.inFlight); await new Promise((r) => setTimeout(r, 5)); state.inFlight--; sent.push(Buffer.from(raw)); return `sig${sent.length}`.padEnd(88, "x"); },
    async getSignatureStatuses(s) { return { value: s.map(() => null) }; },
  };
  const pusher = new PushFeedPusher({ conn, programId: PROG, set: SET, payer: kp, policies, prices: pricesOf(() => ({ px: 100.1, at: now.ms - 1_000 })), live: true, log: (l) => logs.push(l), now: () => now.ms });
  return { pusher, conn, kp, accounts, reads, sent, logs, now, state };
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
  assert.deepEqual(r.reads, [100, 100, 2]);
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

