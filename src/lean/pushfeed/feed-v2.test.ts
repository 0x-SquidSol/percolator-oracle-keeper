/** Feeds of the second layout (rewritten Core): the pusher posts what it sees, the program limits it; user feeds are found through FeedRelay. */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Keypair, PublicKey, VersionedTransaction, type AccountInfo } from "@solana/web3.js";
import type { PusherConn } from "./endpoints.ts";
import { parseConfig } from "./config.ts";
import { deriveRoot, ROOT_SIZE } from "./client.ts";
import { parseAnyFeed, PFR2, V1_SIZE, V2_SIZE } from "./feed.ts";
import { loadPolicy, policyHashOf } from "./policy.ts";
import { PushFeedPusher } from "./pusher.ts";
import { PROG, SET, feedAccount, setAccount, type FeedOpts } from "./testkit.ts";
import { expandUserPolicy, memoText, type FeedEvent } from "./user-policy.ts";
import { AWAKE_SEC, MARKET_CHECK_MS, MISSES_ALLOWED, UserFeeds, feedLogAddress, type FeedConn } from "./user-feeds.ts";
import { RELAY_CFG_SIZE, RELAY_VERSION, SOURCE_PUSH, SOURCE_PYTH_V2, deriveRelayPda } from "../rewrite/vendor/companions/feedrelay.js";
import { account, keyOfAccount } from "../rewrite/fixtures/fixture.js";

const v2 = (o: FeedOpts, lim = 0n, cap = 0n): AccountInfo<Buffer> => {
  const a = feedAccount(o), b = Buffer.alloc(V2_SIZE); a.data.copy(b); b.writeUInt32LE(PFR2, 0); b.writeUInt32LE(0x41444650, 32); b.writeBigUInt64LE(lim, 512); b.writeBigUInt64LE(cap, 528); return { ...a, data: b };
};

test("both layouts are read; what is neither is refused", () => {
  const h = Buffer.alloc(32, 7), one = parseAnyFeed(feedAccount({ v1: true, policyHash: h, price: 5n }).data)!, two = parseAnyFeed(v2({ policyHash: h, price: 5n }, 4n, 9n).data)!;
  assert.equal(one.price, 5n); assert.equal(one.limited, undefined); assert.equal(two.price, 5n); assert.deepEqual(two.limited, { price: 4n, slot: 0n, capUsd: 9n }); assert.ok(two.policyHash.equals(h));
  assert.equal(parseAnyFeed(Buffer.alloc(V2_SIZE)), null, "576 bytes without the magic"); const half = Buffer.from(v2({ policyHash: h }).data); half.writeUInt32LE(0, 32); assert.equal(parseAnyFeed(half), null, "only one of its two marks"); assert.equal(parseAnyFeed(v2({ policyHash: h }).data.subarray(0, V1_SIZE)), null, "a cut v2"); assert.equal(parseAnyFeed(Buffer.alloc(100)), null);
});

// ---- user feeds through FeedRelay: the relay and the market of the captured launch, with the source changed to a PushFeed
const RELAY = new PublicKey(account("relay").owner), CORE = new PublicKey(account("market").owner), ADMIN = Keypair.generate().publicKey, T0 = 1_800_000_000;
function world(edit?: (relay: Buffer) => void) {
  const k = () => Keypair.generate().publicKey.toBase58(), e: FeedEvent = { pf: 1, op: "feed", f: k(), m: k(), s: "TKN", d: 6, u: -9, p: [["ps", k(), "SOL"]], t: "thin", g: [] };
  const relay = Buffer.from(account("relay").data); relay[5] = SOURCE_PUSH; assert.equal(relay.length, RELAY_CFG_SIZE); assert.equal(relay[4], RELAY_VERSION);
  // sourceAccount and sourceOwner are found by their present values, so this does not repeat the offsets of the client
  const at = (k2: PublicKey) => { const i = relay.indexOf(k2.toBuffer()); assert.ok(i > 0); return i; }, src = at(keyOfAccount("feed")), own = at(new PublicKey(account("feed").owner));
  new PublicKey(e.f).toBuffer().copy(relay, src); PROG.toBuffer().copy(relay, own); edit?.(relay);
  const root = Buffer.alloc(ROOT_SIZE); ADMIN.toBuffer().copy(root, 8); const A = (data: Buffer, owner: PublicKey): AccountInfo<Buffer> => ({ data, owner, lamports: 1, executable: false }), accounts = new Map([[deriveRoot(PROG)[0].toBase58(), A(root, PROG)], [e.f, v2({ policyHash: policyHashOf(expandUserPolicy(e)), unitExp: e.u })], [keyOfAccount("market").toBase58(), A(Buffer.from(account("market").data), CORE)]]);
  const memo = memoText(e), clock = { sec: T0 }, asked: string[] = [], logs: string[] = [];
  const conn: FeedConn = {
    async getSignaturesForAddress(a, o) { assert.ok(a.equals(feedLogAddress(PROG, SET))); return o.until ? [] : [{ signature: "s1", err: null, memo: `[${memo.length}] ${memo}`, blockTime: T0 }]; }, async getTransaction() { return null; },
    async getMultipleAccountsInfo(keys) { return keys.map((x) => accounts.get(x.toBase58()) ?? null); },
    async getProgramAccounts(p, o) { asked.push(p.toBase58()); assert.deepEqual(o.filters, [{ dataSize: RELAY_CFG_SIZE }]); return [{ pubkey: keyOfAccount("relay"), account: { data: relay } }]; },
  };
  const uf = new UserFeeds({ conn, programId: PROG, set: SET, adapterProgram: RELAY, coreProgram: CORE, relayProgram: RELAY, stateFile: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pfp-v2-")), "s.json"), log: (l) => logs.push(l), now: () => clock.sec * 1000 });
  /** polls long after the feed was made: only a market keeps it awake */
  const later = async () => { await uf.poll(); clock.sec += AWAKE_SEC + 1; for (let i = 0; i <= MISSES_ALLOWED + 1; i++) { await uf.poll(); clock.sec += MARKET_CHECK_MS / 1000; } return uf.active().map((l) => l.policy.feed); };
  return { e, uf, later, asked, logs, accounts };
}
test("a feed that a market reads through a FeedRelay stays awake; the adapter program is not asked", async () => {
  const w = world(); assert.ok(deriveRelayPda(RELAY, keyOfAccount("relay"))[0]); assert.deepEqual(await w.later(), [w.e.f], w.logs.join("\n")); assert.deepEqual([...new Set(w.asked)], [RELAY.toBase58()]);
});
test("a relay of another source type, version, Core or feed program, and a market with another oracle, keep nothing awake", async () => {
  const swap = (from: PublicKey) => (b: Buffer) => { Keypair.generate().publicKey.toBuffer().copy(b, b.indexOf(from.toBuffer())); };
  for (const [what, edit] of [["type", (b: Buffer) => { b[5] = SOURCE_PYTH_V2; }], ["version", (b: Buffer) => { b[4] = 2; }], ["Core", swap(CORE)], ["feed program", swap(PROG)], ["market", swap(keyOfAccount("market"))]] as [string, (b: Buffer) => void][]) assert.deepEqual(await world(edit).later(), [], what);
  const w = world(), m = w.accounts.get(keyOfAccount("market").toBase58())!, pda = deriveRelayPda(RELAY, keyOfAccount("relay"))[0]; Keypair.generate().publicKey.toBuffer().copy(m.data, m.data.indexOf(pda.toBuffer())); assert.deepEqual(await w.later(), [], "oracle");
});
test("settings: PFP_RELAY_PROGRAM replaces the adapter", () => {
  const env = { PFP_RPC_URL: "http://127.0.0.1:1", PFP_KEYPAIR: "k", PFP_PROGRAM_ID: "p", PFP_SET: "s", PFP_PROVIDERS: "f", PFP_CORE_PROGRAM: "c" };
  assert.throws(() => parseConfig(env, []), /PFP_ADAPTER_PROGRAM/); assert.equal(parseConfig({ ...env, PFP_RELAY_PROGRAM: "r" }, []).relayProgram, "r"); assert.equal(parseConfig({ ...env, PFP_ADAPTER_PROGRAM: "a" }, []).relayProgram, undefined);
});
