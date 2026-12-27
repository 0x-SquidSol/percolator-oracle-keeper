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
import { pricesOf } from "./testkit.ts";
import { UserFeeds, type FeedConn } from "./user-feeds.ts";
import { expandUserPolicy, memoText, type FeedEvent } from "./user-policy.ts";
import { RELAY_CFG_SIZE, RELAY_VERSION, SOURCE_PUSH } from "../rewrite/vendor/companions/feedrelay.js";

const key = () => Keypair.generate().publicKey;
const acct = (data: Buffer, owner: PublicKey): AccountInfo<Buffer> => ({ data, owner, lamports: 1, executable: false });





const pusher = (o: { back: number; until: number }) => {
  const prog = key(), set = key(), payer = Keypair.generate(), buf = Buffer.alloc(SET_SIZE); buf.writeUInt32LE(0x54455350, 0); payer.publicKey.toBuffer().copy(buf, 200); buf[244] = 1; let now = 1_800_000_060_000, slept = 0, ticks = 0;
  const p: PushFeedPusher = new PushFeedPusher({ conn: { async getMultipleAccountsInfoAndContext(keys: PublicKey[]) { if (++ticks === 1) now -= o.back; return { context: { slot: 1_000 }, value: keys.map((k) => (k.equals(set) ? acct(buf, prog) : null)) }; }, async getLatestBlockhash() { return { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1_150 }; }, async sendRawTransaction() { return "sig"; }, async getSignatureStatuses() { return { value: [null] }; }, async getBalance() { return 1_000_000_000; } } as any,
    programId: prog, set, payer, policies: [], prices: pricesOf(() => undefined), live: false, log: () => {}, tickMs: 2_000, tickPhaseMs: 500, now: () => now, sleep: async (ms) => { slept += ms; now += ms; if (slept >= o.until) p.stop(); } }); return p.run().then(() => ticks);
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


