/** The robot's RPC refuses every read for ten minutes. What does its health file say then, and after? */
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, SYSVAR_CLOCK_PUBKEY, VersionedTransaction } from "@solana/web3.js";
import type { PusherConn } from "./endpoints.ts";
import { loadPolicy } from "./policy.ts";
import { PushFeedPusher } from "./pusher.ts";
import { PROG, SET, clockAccount, feedAccount, pricesOf, setAccount } from "./testkit.ts";

test("the health file tells an outage of now from one that is over", async () => {
  let ms = 1_800_000_000_000, away = false, slot = 1_000; const payer = Keypair.generate(), feed = Keypair.generate().publicKey;
  const policy = loadPolicy({ market: "M", feed: feed.toBase58(), class: "major", unitExp: -6, maxSpreadBps: 100, minSources: 2, moveBps: 10, heartbeatSec: 8, sources: [{ kind: "fixed", price: 1, maxAgeSec: 10 }, { kind: "fixed", price: 2, maxAgeSec: 10 }] });
  const set = setAccount({ keys: [{ key: payer.publicKey }] }), f = feedAccount({ policyHash: policy.hash });
  const conn: PusherConn = {
    async getMultipleAccountsInfoAndContext(keys) { if (away) throw new Error("503 Service Unavailable"); return { context: { slot }, value: keys.map((k) => (k.equals(SYSVAR_CLOCK_PUBKEY) ? clockAccount(ms / 1_000) : k.equals(SET) ? set : f)) }; },
    async getBalance() { return 2e9; }, async getLatestBlockhash() { return { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 9 }; }, async getSignatureStatuses() { return { value: [null] }; },
    async sendRawTransaction(raw) { const d = Buffer.from(VersionedTransaction.deserialize(raw).message.compiledInstructions[0]!.data); slot += 2; d.copy(f.data, 120, 40, 64); f.data.writeBigUInt64LE(BigInt(slot), 144); f.data.writeUInt32LE(1, 152); return "s".repeat(88); },
  };
  const p = new PushFeedPusher({ conn, programId: PROG, set: SET, payer, policies: [policy], prices: pricesOf(() => ({ px: 100, at: ms - 1_000 })), live: true, log: () => {}, now: () => ms }); await p.init();
  const beats = async (n: number, what: string) => { for (let i = 0; i < n; i++) { await p.tick(); ms += 10_000; } const h = p.health as unknown as Record<string, unknown>, m = p.health.markets.M!; console.log(`${what}: ${JSON.stringify({ at: h.at, lastError: h.lastError, lastErrorAt: h.lastErrorAt, consecutiveReadFailures: h.consecutiveReadFailures, lastReadAt: h.lastReadAt, consecutiveTxFailures: h.consecutiveTxFailures, clockBehindSec: h.clockBehindSec, servable: m.servable, consecutiveFailures: m.consecutiveFailures })}`); return { h: { ...h }, servable: m.servable }; };
  const well = await beats(6, "well"); away = true; const out = await beats(60, "away for ten minutes"); away = false; const again = await beats(60, "well again for ten minutes");
  assert.equal(well.servable, true); assert.equal(out.servable, false); assert.equal(out.h.clockBehindSec, null); assert.equal(out.h.consecutiveReadFailures, 60); assert.equal(out.h.lastReadAt, well.h.lastReadAt); assert.equal(out.h.lastErrorAt, out.h.at);
  assert.equal(again.servable, true); assert.equal(again.h.consecutiveReadFailures, 0); assert.equal(again.h.clockBehindSec, 0); assert.equal(again.h.lastErrorAt, out.h.lastErrorAt); assert.equal(again.h.lastReadAt, again.h.at);
});
