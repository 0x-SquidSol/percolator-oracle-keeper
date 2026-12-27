/** The feed log: paging, verification against the chain, wake signatures, sleeping, and what survives failures and restarts. */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Keypair, PublicKey, type AccountInfo } from "@solana/web3.js";
import { MAGIC, MARKET_SIZE, MktOff, ADAPTER_CFG_SIZE, AdapterOff } from "../vendor/percolator-cli/lean/constants.js";
import { deriveOracleAuth } from "../vendor/percolator-cli/lean/instructions.js";
import { deriveRoot, ROOT_SIZE } from "./client.ts";
import { policyHashOf } from "./policy.ts";
import { PROG, SET, feedAccount } from "./testkit.ts";
import { expandUserPolicy, memoText, SOL_MINT, type FeedEvent } from "./user-policy.ts";
import { AWAKE_SEC, MARKET_CHECK_MS, MARKETS_PER_CHECK, MISSES_ALLOWED, NoList, PENDING_MAX, REWALK_SEC, USER_FEEDS_MAX, UserFeeds, feedLogAddress, namedOnce, type FeedConn, type UserFeedsOpts } from "./user-feeds.ts";

const ADMIN = Keypair.generate().publicKey, ADAPTER = Keypair.generate().publicKey, CORE = Keypair.generate().publicKey;
const T0 = 1_800_000_000;
const key = () => Keypair.generate().publicKey.toBase58();
const ev = (over: Partial<FeedEvent> = {}): FeedEvent => ({ pf: 1, op: "feed", f: key(), m: key(), s: "TKN", d: 6, u: -9, p: [["ps", key(), "SOL"]], t: "thin", g: [], ...over });
const feedFor = (e: FeedEvent, over: { hash?: Buffer; unitExp?: number; set?: PublicKey; owner?: PublicKey } = {}) => {
  const a = feedAccount({ policyHash: over.hash ?? policyHashOf(expandUserPolicy(e)), unitExp: over.unitExp ?? e.u, ...(over.set ? { set: over.set } : {}) });
  return over.owner ? { ...a, owner: over.owner } : a;
};
interface Entry { signature: string; err: unknown; memo: string | null; blockTime: number }

class Chain implements FeedConn {
  log: Entry[] = []; // newest first
  accounts = new Map<string, AccountInfo<Buffer>>();
  signers = new Map<string, PublicKey[]>();
  adapters: { pubkey: PublicKey; account: { data: Buffer } }[] = [];
  down = new Set<string>(); calls: { method: string; o?: any; n?: number }[] = []; private n = 0;
  private hit(method: string, o?: any, n?: number) { this.calls.push({ method, o, n }); if (this.down.has(method)) throw new Error(`${method}: 429`); }
  send(memo: string | null, blockTime = T0, signer: PublicKey = ADMIN, err: unknown = null) {
    const signature = `sig${++this.n}`;
    this.log.unshift({ signature, err, memo: memo === null ? null : `[${memo.length}] ${memo}`, blockTime }); this.signers.set(signature, [signer]);
    return signature;
  }
  /** the normal creation: account and memo in one transaction */
  create(e = ev(), at = T0) { this.accounts.set(e.f, feedFor(e)); this.send(memoText(e), at); return e; }
  async getSignaturesForAddress(a: PublicKey, o: { limit?: number; before?: string; until?: string }) {
    assert.equal(a.toBase58(), feedLogAddress(PROG, SET).toBase58());
    this.hit("sigs", o);
    let from = o.before ? this.log.findIndex((x) => x.signature === o.before) + 1 : 0, to = o.until ? this.log.findIndex((x) => x.signature === o.until) : -1;
    return this.log.slice(from, to < 0 ? this.log.length : to).slice(0, o.limit ?? 1000);
  }
  async getTransaction(sig: string) {
    this.hit("tx");
    const s = this.signers.get(sig);
    return s ? { meta: { err: null }, transaction: { message: { staticAccountKeys: [...s, Keypair.generate().publicKey], header: { numRequiredSignatures: s.length } } } } : null;
  }
  async getMultipleAccountsInfo(keys: PublicKey[]) { this.hit("accounts", undefined, keys.length); assert.ok(keys.length <= 100); return keys.map((k) => this.accounts.get(k.toBase58()) ?? null); }
  async getProgramAccounts(p: PublicKey, o: any) { if (p.equals(PROG)) { this.hit("feeds", o); return [...this.accounts].filter(([, a]) => a.owner.equals(PROG) && a.data.length === o.filters[0].dataSize).map(([k, account]) => ({ pubkey: new PublicKey(k), account })); } this.hit("gpa", o); assert.equal(p.toBase58(), ADAPTER.toBase58()); return this.adapters.filter((a) => a.account.data.length === o.filters[0].dataSize); }
  /** an adapter for `feed` and its Core market */
  market(feed: string, over: { status?: number; oracleAuth?: PublicKey; owner?: PublicKey; core?: PublicKey; at?: PublicKey; hybrid?: boolean; quote?: boolean; /** open positions */ oi?: bigint } = {}) {
    const adapter = Keypair.generate().publicKey, market = over.at ?? Keypair.generate().publicKey, a = Buffer.alloc(ADAPTER_CFG_SIZE + (over.hybrid ? 16 : 0)), m = Buffer.alloc(MARKET_SIZE);
    a.writeUInt32LE(MAGIC.ADAPTER, 0); (over.core ?? CORE).toBuffer().copy(a, AdapterOff.percProg); market.toBuffer().copy(a, AdapterOff.market); Keypair.generate().publicKey.toBuffer().copy(a, AdapterOff.feedAccount); new PublicKey(feed).toBuffer().copy(a, over.quote ? AdapterOff.quoteFeed : AdapterOff.feedAccount);
    m.writeUInt32LE(MAGIC.MARKET, 0); m[MktOff.status] = over.status ?? 0; m.writeBigUInt64LE(over.oi ?? 0n, MktOff.oiLong); (over.oracleAuth ?? deriveOracleAuth(ADAPTER, adapter)[0]).toBuffer().copy(m, MktOff.oracleAuth);
    this.adapters.push({ pubkey: adapter, account: { data: a } });
    this.accounts.set(market.toBase58(), { data: m, owner: over.owner ?? CORE, lamports: 1, executable: false });
    return { market: market.toBase58(), /** positions in it are opened or closed */ oi: (n: bigint) => { m.writeBigUInt64LE(n, MktOff.oiLong); } };
  }
}
function setup(stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pfp-uf-")), "state.json"), chain = new Chain()) {
  const root = Buffer.alloc(ROOT_SIZE); ADMIN.toBuffer().copy(root, 8);
  chain.accounts.set(deriveRoot(PROG)[0].toBase58(), { data: root, owner: PROG, lamports: 1, executable: false });
  const clock = { sec: T0 }, logs: string[] = [];
  const make = (marketsPerCheck?: number, places: Pick<UserFeedsOpts, "most" | "first" | "fine"> = {}) => new UserFeeds({ ...places, marketsPerCheck, conn: chain, programId: PROG, set: SET, adapterProgram: ADAPTER, coreProgram: CORE, stateFile, log: (l) => logs.push(l), now: () => clock.sec * 1000 });
  return { chain, clock, logs, make, uf: make(), stateFile };
}
const feeds = (u: UserFeeds) => u.active().map((l) => l.policy.feed).sort();

test("first run pages back to the start; later polls stop at the cursor; the memo field is enough (no getTransaction)", async () => {
  const { chain, uf } = setup();
  const old = chain.create();
  for (let i = 0; i < 2_300; i++) chain.send("hello");
  const recent = chain.create();
  await uf.poll();
  assert.deepEqual(feeds(uf), [old.f, recent.f].sort());
  const sigCalls = () => chain.calls.filter((c) => c.method === "sigs");
  assert.deepEqual(sigCalls().map((c) => [c.o.until, c.o.before !== undefined]), [[undefined, false], [undefined, true], [undefined, true]]);
  const newest = chain.log[0]!.signature;
  chain.calls.length = 0;
  const third = chain.create();
  await uf.poll();
  assert.deepEqual(sigCalls().map((c) => c.o.until), [newest]);
  assert.equal(feeds(uf).length, 3); assert.ok(feeds(uf).includes(third.f));
  assert.equal(chain.calls.filter((c) => c.method === "tx").length, 0);
  assert.equal(chain.calls.filter((c) => c.method === "accounts").length, 1, "one batched feed read; no market read without adapters");
});

test("a page that fails does not move the cursor: the walk resumes and nothing is lost", async () => {
  const { chain, uf } = setup();
  const old = chain.create();
  for (let i = 0; i < 1_200; i++) chain.send("x");
  const recent = chain.create();
  const real = chain.getSignaturesForAddress.bind(chain);
  let n = 0;
  chain.getSignaturesForAddress = async (a, o) => { if (++n === 2) throw new Error("429"); return real(a, o); };
  await uf.poll();
  assert.deepEqual(feeds(uf), [recent.f]);
  await uf.poll();
  assert.deepEqual(feeds(uf), [old.f, recent.f].sort());
});

test("a feed account not visible yet is retried (also across a restart), not lost", async () => {
  const { chain, uf, make, clock } = setup();
  const e = ev(); chain.send(memoText(e));
  await uf.poll(); assert.deepEqual(feeds(uf), []);
  chain.down.add("accounts"); clock.sec += 3_000; await uf.poll(); // a failed read is not an absence: nothing expires
  chain.down.clear(); clock.sec -= 2_900;
  const again = make(); chain.accounts.set(e.f, feedFor(e)); await again.poll();
  assert.deepEqual(feeds(again), [e.f]);
});

test("forged memos (hash mismatch, wrong owner, wrong set, wrong unit) are refused and cannot displace the real feed", async () => {
  const { chain, uf, logs } = setup();
  const real = chain.create();
  const lie = { ...real, p: [["ps", key(), "SOL"]] as FeedEvent["p"] };
  chain.send(memoText(lie)); // a stranger naming the real feed with another pool
  const owner = ev(), set = ev(), unit = ev();
  chain.accounts.set(owner.f, feedFor(owner, { owner: Keypair.generate().publicKey }));
  chain.accounts.set(set.f, feedFor(set, { set: Keypair.generate().publicKey }));
  chain.accounts.set(unit.f, feedFor(unit, { unitExp: -6 }));
  for (const e of [owner, set, unit]) chain.send(memoText(e));
  await uf.poll();
  assert.deepEqual(feeds(uf), [real.f]);
  assert.equal((uf.active()[0]!.policy.sources[0] as any).pool, real.p[0]![1]);
  assert.ok(logs.some((l) => l.startsWith("PFP REFUSE memos=4")));
  chain.send(memoText(lie)); await uf.poll();
  assert.equal((uf.active()[0]!.policy.sources[0] as any).pool, real.p[0]![1]);
});

test("junk is ignored with bounded memory: unparseable and failed memos cost nothing, unknown feeds are capped and expire", async () => {
  const { chain, uf, clock, stateFile } = setup();
  chain.send("junk"); chain.send(null); chain.send('{"pf":1,"op":"feed"}'); chain.send(memoText(ev()), T0, ADMIN, { InstructionError: [] });
  for (let i = 0; i < PENDING_MAX + 300; i++) chain.send(memoText(ev()));
  const e = chain.create();
  await uf.poll();
  assert.deepEqual(feeds(uf), [e.f]);
  const pending = () => JSON.parse(fs.readFileSync(stateFile, "utf8")).pending.length;
  assert.equal(pending(), PENDING_MAX);
  clock.sec += 2_000;
  for (let i = 0; i < 6; i++) await uf.poll();
  assert.equal(pending(), 0);
});

test("sleep and wake: asleep after 60 min; a wake the root admin signed revives it, a stranger's does not; unknown feeds cost no getTransaction", async () => {
  const { chain, uf, clock } = setup();
  const e = chain.create();
  await uf.poll(); assert.deepEqual(feeds(uf), [e.f]);
  clock.sec = T0 + AWAKE_SEC; await uf.poll(); assert.deepEqual(feeds(uf), []);
  chain.send(memoText({ pf: 1, op: "wake", f: e.f }), clock.sec, Keypair.generate().publicKey);
  chain.send(memoText({ pf: 1, op: "wake", f: key() }), clock.sec);
  await uf.poll(); assert.deepEqual(feeds(uf), []);
  assert.equal(chain.calls.filter((c) => c.method === "tx").length, 1);
  chain.send(memoText({ pf: 1, op: "wake", f: e.f }), clock.sec);
  chain.down.add("tx"); await uf.poll(); assert.deepEqual(feeds(uf), []);
  chain.down.clear(); await uf.poll(); assert.deepEqual(feeds(uf), [e.f], "the failed check was retried");
  clock.sec += AWAKE_SEC - 1; await uf.poll(); assert.deepEqual(feeds(uf), [e.f]);
  clock.sec += 1; await uf.poll(); assert.deepEqual(feeds(uf), []);
});

test("first run: a wake is read before (newer than) the feed it wakes, and a copied creation memo never makes a feed younger", async () => {
  const { chain, uf, clock } = setup();
  const woken = chain.create(ev(), T0 - 2 * AWAKE_SEC), replayed = chain.create(ev(), T0 - 2 * AWAKE_SEC);
  chain.send(memoText({ pf: 1, op: "wake", f: woken.f }), T0 - 10);
  chain.send(memoText(replayed), T0 - 5, Keypair.generate().publicKey);
  await uf.poll();
  assert.deepEqual(feeds(uf), [woken.f]);
  chain.send(memoText(replayed), clock.sec, Keypair.generate().publicKey); await uf.poll();
  assert.deepEqual(feeds(uf), [woken.f]);
});

test("a market keeps a feed awake: Active, owned by Core, naming the adapter; a failed read keeps the last answer, also across a restart", async () => {
  const { chain, uf, clock, make } = setup();
  const old = T0 - 2 * AWAKE_SEC;
  const used = chain.create(ev(), old), wound = chain.create(ev(), old), fake = chain.create(ev(), old), foreign = chain.create(ev(), old), otherCore = chain.create(ev(), old), idle = chain.create(ev(), old);
  chain.market(used.f); chain.market(wound.f, { status: 1 }); chain.market(fake.f, { oracleAuth: Keypair.generate().publicKey }); chain.market(foreign.f, { owner: Keypair.generate().publicKey }); chain.market(otherCore.f, { core: Keypair.generate().publicKey });
  await uf.poll();
  assert.deepEqual(feeds(uf), [used.f]); assert.ok(!feeds(uf).includes(idle.f));
  const gpa = chain.calls.filter((c) => c.method === "gpa");
  assert.deepEqual(gpa.map((c) => c.o.filters), [[{ dataSize: 312 }], [{ dataSize: 328 }]]);
  await uf.poll(); assert.equal(chain.calls.filter((c) => c.method === "gpa").length, 2, "once a minute");
  chain.down.add("gpa"); chain.down.add("sigs"); chain.down.add("accounts"); clock.sec += MARKET_CHECK_MS / 1000;
  await uf.poll(); assert.deepEqual(feeds(uf), [used.f]);
  const restarted = make(); await restarted.poll();
  assert.deepEqual(feeds(restarted), [used.f], "from the state file, with the RPC down");
});

test("state file: written atomically, a torn or foreign one means walking again", async () => {
  const { chain, uf, make, stateFile } = setup();
  const e = chain.create(); await uf.poll();
  assert.deepEqual(fs.readdirSync(path.dirname(stateFile)).sort(), ["state.json", "state.json.copy"]);
  for (const bad of ["{ torn", JSON.stringify({ ...JSON.parse(fs.readFileSync(stateFile, "utf8")), set: key() })]) {
    fs.writeFileSync(stateFile, bad);
    const u = make(); assert.deepEqual(feeds(u), []); await u.poll(); assert.deepEqual(feeds(u), [e.f]);
  }
});

test("two feeds with one market name both stay, under different names and the announced hashes", async () => {
  const { chain, uf } = setup();
  const m = key(), a = chain.create(ev({ m })), b = chain.create(ev({ m }));
  await uf.poll();
  const merged = namedOnce(uf.active());
  assert.equal(new Set(merged.map((l) => l.policy.market)).size, 2);
  assert.ok(merged.every((l) => l.hashHex === policyHashOf(expandUserPolicy(l.policy.feed === a.f ? a : b)).toString("hex")));
  assert.ok(a.m !== SOL_MINT);
});

test("capacity: at most USER_FEEDS_MAX feeds are pushed; one a market uses stays ahead of newer ones", async () => {
  const { chain, uf, clock } = setup();
  const used = chain.create(ev(), T0 - 100); chain.market(used.f);
  for (let i = 0; i < USER_FEEDS_MAX + 5; i++) chain.create(ev(), clock.sec);
  await uf.poll();
  assert.equal(uf.active().length, USER_FEEDS_MAX);
  assert.equal(uf.active()[0]!.policy.feed, used.f);
});

test("one market is read once however many adapters name it, a check reads a bounded number, and every market gets its turn", async () => {
  const { chain, uf, clock } = setup(), old = T0 - 2 * AWAKE_SEC, used = chain.create(ev(), old), idle = chain.create(ev(), old);
  chain.market(used.f); await uf.poll(); assert.deepEqual(feeds(uf), [used.f]);
  // 3,000 stranger adapters on the used feed, all naming one genuine market
  const other = chain.adapters[0]!; for (let i = 0; i < 3_000; i++) chain.adapters.push({ pubkey: Keypair.generate().publicKey, account: other.account });
  chain.calls.length = 0; clock.sec += MARKET_CHECK_MS / 1000; await uf.poll();
  assert.deepEqual(chain.calls.filter((c) => c.method === "accounts").map((c) => c.n), [1]);
  // more distinct markets than one check reads: the known live one is always read
  for (let i = 0; i < MARKETS_PER_CHECK + 500; i++) chain.market(idle.f, { status: 1 });
  chain.calls.length = 0; clock.sec += MARKET_CHECK_MS / 1000; await uf.poll();
  assert.equal(chain.calls.filter((c) => c.method === "accounts").reduce((n, c) => n + c.n!, 0), MARKETS_PER_CHECK);
  assert.deepEqual(feeds(uf), [used.f]);
  const read = new Set<string>(), base = chain.getMultipleAccountsInfo.bind(chain);
  chain.getMultipleAccountsInfo = async (keys) => { keys.forEach((k) => read.add(k.toBase58())); return base(keys); };
  for (let i = 0; i < 2; i++) { clock.sec += MARKET_CHECK_MS / 1000; await uf.poll(); }
  assert.equal(read.size, MARKETS_PER_CHECK + 501, "two checks later every market had its turn");
});

test("a live market keeps its feed awake in every shape the adapter allows: hybrid layout, quote leg, both", async () => {
  const { chain, uf } = setup(), old = T0 - 2 * AWAKE_SEC;
  const es = [{ hybrid: true }, { quote: true }, { hybrid: true, quote: true }].map((over) => { const e = chain.create(ev(), old); chain.market(e.f, over); return e.f; });
  await uf.poll(); assert.deepEqual(feeds(uf), es.sort());
});

test("an answer that leaves the market out (no adapters, or no market account) does not put a feed to sleep; ten in a row do; one good answer starts the count again", async () => {
  const { chain, uf, clock, make } = setup(), e = chain.create(ev(), T0 - 2 * AWAKE_SEC); chain.market(e.f);
  const check = async (u = uf) => { clock.sec += MARKET_CHECK_MS / 1000; await u.poll(); return feeds(u); };
  await uf.poll(); assert.deepEqual(feeds(uf), [e.f]);
  const all = chain.adapters, market = [...chain.accounts].at(-1)!;
  chain.adapters = []; for (let i = 0; i < MISSES_ALLOWED; i++) assert.deepEqual(await check(), [e.f]);
  chain.adapters = all; assert.deepEqual(await check(), [e.f]);
  chain.accounts.delete(market[0]); for (let i = 0; i < MISSES_ALLOWED; i++) assert.deepEqual(await check(), [e.f]);
  assert.deepEqual(await check(make()), [e.f], "a restart does not cut it short");
  assert.deepEqual(await check(), []);
});

test("a wake counts only when the admin SIGNED it: named as a plain account in a stranger's transaction it does nothing", async () => {
  const { chain, uf, clock } = setup(), e = chain.create(); await uf.poll();
  clock.sec = T0 + AWAKE_SEC; await uf.poll();
  const sig = chain.send(memoText({ pf: 1, op: "wake", f: e.f }), clock.sec, Keypair.generate().publicKey), base = chain.getTransaction.bind(chain);
  chain.getTransaction = async (s: string) => { const t = await base(s); if (t && s === sig) t.transaction.message.staticAccountKeys.push(ADMIN); return t; };
  await uf.poll(); assert.deepEqual(feeds(uf), []);
});

test("junk that pushes a real feed out of the waiting list does not lose it: the log is read again", async () => {
  const { chain, uf, clock } = setup(), e = ev();
  chain.send(memoText(e)); await uf.poll(); // announced, but this node does not show the account yet
  for (let i = 0; i < PENDING_MAX + 200; i++) chain.send(memoText(ev()));
  await uf.poll(); chain.accounts.set(e.f, feedFor(e));
  await uf.poll(); await uf.poll();
  assert.deepEqual(feeds(uf), [e.f]);
  // and not on every poll while the junk goes on
  chain.calls.length = 0;
  for (let i = 0; i < PENDING_MAX + 200; i++) chain.send(memoText(ev()));
  for (let i = 0; i < 10; i++) { clock.sec += 5; await uf.poll(); }
  assert.ok(chain.calls.filter((c) => c.method === "sigs" && !c.o.until).length === 0, "at most one walk from the start per REWALK_SEC");
});

test("after a restart a used feed stays awake while its live market waits behind more strangers' markets than one check reads", async () => {
  const { chain, uf, clock, make } = setup(), e = chain.create(ev(), T0 - 2 * AWAKE_SEC);
  // markets are read in key order: the live one sorts last
  const ks = Array.from({ length: MARKETS_PER_CHECK + 1 }, () => Keypair.generate().publicKey).sort((a, b) => (a.toBase58() < b.toBase58() ? -1 : 1));
  chain.market(e.f, { at: ks.at(-1)! }); await uf.poll(); assert.deepEqual(feeds(uf), [e.f]);
  for (const at of ks.slice(0, -1)) chain.market(e.f, { at, status: 1 });
  const again = make(); clock.sec += MARKET_CHECK_MS / 1000; await again.poll();
  assert.deepEqual(feeds(again), [e.f], "not read is not the same as not used");
  clock.sec += MARKET_CHECK_MS / 1000; await again.poll(); assert.deepEqual(feeds(again), [e.f]);
});

test("a market whose turn has not come for more checks than a missing one is allowed still keeps its feed awake", async () => {
  const { chain, uf, clock, make } = setup(), e = chain.create(ev(), T0 - 2 * AWAKE_SEC);
  const ks = Array.from({ length: 10 * (MISSES_ALLOWED + 4) }, () => Keypair.generate().publicKey).sort((a, b) => (a.toBase58() < b.toBase58() ? -1 : 1));
  chain.market(e.f, { at: ks.at(-1)! }); await uf.poll(); assert.deepEqual(feeds(uf), [e.f]);
  for (const at of ks.slice(0, -1)) chain.market(e.f, { at, status: 1 });
  const again = make(10); for (let i = 0; i < MISSES_ALLOWED + 6; i++) { clock.sec += MARKET_CHECK_MS / 1000; await again.poll(); assert.deepEqual(feeds(again), [e.f], `check ${i}`); }
});

test("a feed that may have been missed is looked for again: after a restart in between, and after an empty page in the middle of the log", async () => {
  { const { chain, uf, clock, make } = setup(), e = ev();
    chain.send(memoText(e)); await uf.poll();
    for (let i = 0; i < PENDING_MAX + 200; i++) chain.send(memoText(ev()));
    await uf.poll(); chain.accounts.set(e.f, feedFor(e)); // pushed out, and the process stops before the log is read again
    const again = make(); clock.sec += REWALK_SEC; await again.poll(); await again.poll(); assert.deepEqual(feeds(again), [e.f]); }
  { const { chain, uf, clock } = setup(), e = chain.create(); for (let i = 0; i < 1_500; i++) chain.send("x");
    const real = chain.getSignaturesForAddress.bind(chain); let lost = true;
    chain.getSignaturesForAddress = async (a, o) => { if (o.before && lost) { lost = false; return []; } return real(a, o); };
    await uf.poll(); assert.deepEqual(feeds(uf), []);
    clock.sec += REWALK_SEC; await uf.poll(); assert.deepEqual(feeds(uf), [e.f]); }
});

test("a feed that junk pushed out of the waiting list is looked for ten minutes later, not at the next hourly reading, restart or not", async () => {
  for (const restart of [false, true]) {
    const { chain, uf, clock, make } = setup(); chain.create(); await uf.poll(); clock.sec += REWALK_SEC; await uf.poll(); // the next reading of the whole log is an hour away now
    const e = ev(); chain.send(memoText(e)); await uf.poll(); for (let i = 0; i < PENDING_MAX + 200; i++) chain.send(memoText(ev())); await uf.poll(); chain.accounts.set(e.f, feedFor(e));
    const u = restart ? make() : uf; clock.sec += REWALK_SEC; await u.poll(); await u.poll(); assert.ok(feeds(u).includes(e.f), restart ? "with a restart in between" : "no restart");
  }
});

test("a restart does not put off the next reading of the whole log: not the one after ten minutes, not the hourly one, not one asked for by junk", async () => {
  // the first answer is cut short and looks like the whole log; the process restarts every five minutes
  const { chain, clock, uf, make } = setup(); const missed = chain.create(); for (let i = 0; i < 20; i++) chain.send("x"); const seen = chain.create();
  const real = chain.getSignaturesForAddress.bind(chain); let cut = 1; chain.getSignaturesForAddress = async (a, o) => { const l = await real(a, o); return cut-- > 0 ? l.slice(0, 1) : l; };
  let u = uf; await u.poll(); assert.deepEqual(feeds(u), [seen.f]);
  clock.sec += 300; u = make(); await u.poll(); assert.deepEqual(feeds(u), [seen.f]); clock.sec += REWALK_SEC - 301; u = make(); await u.poll(); assert.deepEqual(feeds(u), [seen.f]);
  clock.sec += 1; u = make(); await u.poll(); assert.deepEqual(feeds(u), [seen.f, missed.f].sort(), "ten minutes after the first reading");
  // the hourly one, with a restart just before it is due
  const walks = () => chain.calls.filter((c) => c.method === "sigs" && !c.o.until && !c.o.before).length;
  clock.sec += 3_599; u = make(); let n = walks(); await u.poll(); assert.equal(walks(), n); clock.sec += 1; u = make(); await u.poll(); assert.equal(walks(), n + 1);
  // a state file from before this was kept: ten minutes, as after a first reading; one that names a time far off: an hour at most
  for (const [nextWalkAt, wait] of [[undefined, REWALK_SEC], [clock.sec + 1e9, 3_600]] as const) {
    const d = JSON.parse(fs.readFileSync(uf["o"].stateFile, "utf8")); if (nextWalkAt === undefined) delete d.nextWalkAt; else d.nextWalkAt = nextWalkAt; fs.writeFileSync(uf["o"].stateFile, JSON.stringify(d));
    u = make(); n = walks(); clock.sec += wait - 1; await u.poll(); assert.equal(walks(), n); clock.sec += 1; await u.poll(); assert.equal(walks(), n + 1); }
});

test("one feed with more live markets than a check reads does not keep the others' markets from being read", async () => {
  const { chain, uf, clock } = setup(), crowd = chain.create(), late = chain.create();
  for (let i = 0; i < MARKETS_PER_CHECK + 200; i++) chain.market(crowd.f);
  await uf.poll(); assert.deepEqual(feeds(uf), [crowd.f, late.f].sort());
  clock.sec += AWAKE_SEC - 2 * (MARKET_CHECK_MS / 1000); await uf.poll();
  chain.market(late.f); clock.sec += MARKET_CHECK_MS / 1000; await uf.poll(); // its first check
  clock.sec += AWAKE_SEC; await uf.poll();
  assert.deepEqual(feeds(uf), [crowd.f, late.f].sort());
  // dead markets on the new feed's own account are gone through in turn, before the feed would sleep
  const third = chain.create(ev(), clock.sec); for (let i = 0; i < 3 * MARKETS_PER_CHECK; i++) chain.market(third.f, { status: 1 });
  chain.market(third.f); for (let i = 0; i < 12; i++) { clock.sec += MARKET_CHECK_MS / 1000; await uf.poll(); }
  clock.sec += AWAKE_SEC; await uf.poll(); assert.ok(feeds(uf).includes(third.f));
});

test("more feeds with live markets than half a check: each is looked at in turn, and one that closed is found", async () => {
  const { chain, clock, make } = setup(), es = Array.from({ length: 12 }, () => { const e = chain.create(ev(), T0 - 2 * AWAKE_SEC); chain.market(e.f); return e.f; }).sort();
  const uf = make(10); for (let i = 0; i < 4; i++) { await uf.poll(); clock.sec += MARKET_CHECK_MS / 1000; }
  assert.deepEqual(feeds(uf), es);
  // the market of the feed that sorts last closes: found although the other feeds' markets fill a check
  const last = chain.adapters.find((a) => new PublicKey(a.account.data.subarray(AdapterOff.feedAccount, AdapterOff.feedAccount + 32)).toBase58() === es.at(-1))!;
  chain.accounts.get(new PublicKey(last.account.data.subarray(AdapterOff.market, AdapterOff.market + 32)).toBase58())!.data[MktOff.status] = 1;
  for (let i = 0; i < 3 * MISSES_ALLOWED; i++) { await uf.poll(); clock.sec += MARKET_CHECK_MS / 1000; }
  assert.deepEqual(feeds(uf), es.slice(0, -1));
  // many feeds with only dead markets do not hide a live one that sorts after them
  const at = clock.sec - 2 * AWAKE_SEC, dead = Array.from({ length: 40 }, () => { const e = chain.create(ev(), at); chain.market(e.f, { status: 1 }); return e; }), more = Array.from({ length: 5 }, () => { const e = chain.create(ev(), at); chain.market(e.f); return e.f; });
  for (let i = 0; i < 15; i++) { await uf.poll(); clock.sec += MARKET_CHECK_MS / 1000; }
  assert.equal(dead.length, 40); assert.deepEqual(feeds(uf), [...es.slice(0, -1), ...more].sort());
});

test("feeds with only dead markets, more than a check reads, do not keep a live market from being read: it is read in every check, and its feed sleeps when that market closes", async () => {
  const { chain, clock, make } = setup(), at = T0 - 2 * AWAKE_SEC, live = chain.create(ev(), at); chain.market(live.f);
  const uf = make(10); await uf.poll(); assert.deepEqual(feeds(uf), [live.f]);
  for (let i = 0; i < 40; i++) chain.market(chain.create(ev(), at).f, { status: 1 });
  const check = async (n: number) => { for (let i = 0; i < n; i++) { clock.sec += MARKET_CHECK_MS / 1000; await uf.poll(); } };
  const a = chain.adapters.find((x) => new PublicKey(x.account.data.subarray(AdapterOff.feedAccount, AdapterOff.feedAccount + 32)).toBase58() === live.f)!, market = new PublicKey(a.account.data.subarray(AdapterOff.market, AdapterOff.market + 32)).toBase58();
  let reads = 0; const base = chain.getMultipleAccountsInfo.bind(chain); chain.getMultipleAccountsInfo = async (keys) => { if (keys.some((k) => k.toBase58() === market)) reads++; return base(keys); };
  await check(8); assert.equal(reads, 8); assert.deepEqual(feeds(uf), [live.f]);
  chain.accounts.get(market)!.data[MktOff.status] = 1;
  await check(8 * MISSES_ALLOWED); assert.deepEqual(feeds(uf), []);
});

test("an answer cut short that looks like the whole log: the first reading is checked once after ten minutes, later ones within the hour; nothing else reads it from the start", async () => {
  for (const cut of [1, 500]) {
    const { chain, uf, clock, make } = setup(), e = chain.create(); let pusher = uf;
    for (let i = 0; i < 1_500; i++) chain.send("x");
    const real = chain.getSignaturesForAddress.bind(chain); let short = true;
    chain.getSignaturesForAddress = async (a, o) => { const l = await real(a, o); if (!short) return l; short = false; return l.slice(0, cut); };
    await pusher.poll(); assert.deepEqual(feeds(pusher), []);
    clock.sec += REWALK_SEC - 1; await pusher.poll(); assert.deepEqual(feeds(pusher), []);
    clock.sec += 1; await pusher.poll(); assert.deepEqual(feeds(pusher), [e.f]);
    // from here on: once an hour, however many empty polls there are, and a restart does not add one
    chain.calls.length = 0; for (let i = 0; i < 300; i++) { clock.sec += 10; await pusher.poll(); }
    pusher = make(); await pusher.poll();
    assert.equal(chain.calls.filter((c) => c.method === "sigs" && !c.o.until && !c.o.before).length, 0);
    for (let i = 0; i < 59; i++) { clock.sec += 10; await pusher.poll(); }
    assert.equal(chain.calls.filter((c) => c.method === "sigs" && !c.o.until && !c.o.before).length, 0, "a restart with a state file does not");
    for (let i = 0; i < 261; i++) { clock.sec += 10; await pusher.poll(); }
    assert.equal(chain.calls.filter((c) => c.method === "sigs" && !c.o.until && !c.o.before).length, 1);
  }
});

test("which feeds markets use is kept over a restart even when nothing else changed", async () => {
  const { chain, uf, clock, make } = setup(), e = chain.create(); await uf.poll(); await uf.poll();
  chain.market(e.f); clock.sec += MARKET_CHECK_MS / 1000; await uf.poll(); // only the used set changes here
  chain.adapters = []; clock.sec += AWAKE_SEC; const again = make(); await again.poll();
  assert.deepEqual(feeds(again), [e.f]);
});

// ---- places: how many tokens are served, and who
const pool = (n: number, kind: "ps" | "wp" = "ps") => Array.from({ length: n }, () => [kind, key(), "SOL"]) as FeedEvent["p"], free = { tokens: 60, accounts: 98 };
test("places: the launch markets on the list first and always, then tokens with open positions, then the others, in each the one that was there first; who has none is named, and there is no room for a new token", async () => {
  const { chain, clock, make } = setup(), at = (n: number) => T0 - 100 + n, launch = chain.create(ev(), T0 - 9 * AWAKE_SEC), old = chain.create(ev(), at(1)), later = chain.create(ev(), at(2)), held = chain.create(ev(), at(3)), newest = chain.create(ev(), at(4)); chain.market(held.f, { oi: 1n }); chain.market(newest.f);
  const uf = make(undefined, { most: { tokens: 3, accounts: 98 }, first: [launch.f] }); await uf.poll(); let p = uf.places();
  assert.deepEqual(p.served.map((l) => l.policy.feed), [launch.f, held.f, old.f], "the launch market sleeps and is served"); assert.deepEqual(p.waiting, [later.f, newest.f].sort());
  assert.deepEqual(p.doc, { room: false, max: 3, taken: 3, accounts: { max: 98, taken: 9 }, served: [launch.f, held.f, old.f].sort(), waiting: [later.f, newest.f].sort() });
  clock.sec = at(1) + AWAKE_SEC; await uf.poll(); p = uf.places(); assert.deepEqual(p.served.map((l) => l.policy.feed), [launch.f, held.f, later.f], "a place that is free goes to who has waited longest");
});
test("places: what a token costs counts, not only how many there are: three pools of the dearest kind take nine accounts; one that does not fit waits, a cheaper one after it does not; a launch market that is not there yet keeps its place", async () => {
  const { chain, make } = setup(), first = key(), uf = make(undefined, { most: { tokens: 60, accounts: 24 }, first: [first] }), a = chain.create(ev({ p: pool(3) }), T0 - 5), b = chain.create(ev({ p: pool(3) }), T0 - 4), c = chain.create(ev({ p: pool(3, "wp") }), T0 - 3), d = chain.create(ev({ p: pool(2, "wp") }), T0 - 2);
  await uf.poll(); const p = uf.places(); assert.deepEqual(p.served.map((l) => l.policy.feed), [a.f, c.f, d.f]); assert.deepEqual(p.waiting, [b.f]); assert.deepEqual([p.doc.taken, p.doc.accounts.taken, p.doc.room], [4, 23, false], "9 kept for the one on the list, 9, 3 and 2");
  const roomy = make(undefined, { most: { tokens: 60, accounts: 41 }, first: [first] }); await roomy.poll(); assert.deepEqual([roomy.places().doc.accounts.taken, roomy.places().doc.room], [32, true]); const tight = make(undefined, { most: { tokens: 60, accounts: 40 }, first: [first] }); await tight.poll(); assert.equal(tight.places().doc.room, false, "eight accounts are left: not every token fits");
});
test("places: a stranger who starts 25 dear feeds an hour for a day, with markets and positions of his own, pushes out nobody with a position and no launch market, in none of three robots, one of which starts again every hour and one, that has lost its list, with that of another", async () => {
  const { chain, clock, make, stateFile } = setup(), launch = Array.from({ length: 10 }, () => chain.create(ev(), T0 - 5 * AWAKE_SEC).f), people = Array.from({ length: 12 }, (_, i) => { const e = chain.create(ev(), T0 - 500 + i); chain.market(e.f, { oi: 5n }); return e.f; }), places = { most: free, first: launch }, dir = path.dirname(stateFile);
  const robot = (n: number) => { const u = make(undefined, places); (u as unknown as { o: UserFeedsOpts }).o.stateFile = path.join(dir, `r${n}.json`); (u as unknown as { load(): void }).load(); return u; }, robots = [robot(0), robot(1), robot(2)]; for (const u of robots) await u.poll();
  let seen = 0; for (let hour = 0; hour < 24; hour++) {
    for (let i = 0; i < 25; i++) { const e = chain.create(ev({ p: pool(3) }), clock.sec + i); if (i % 2) chain.market(e.f, { oi: BigInt(i % 4) }); }
    if (hour === 12) { const e = chain.create(ev({ p: pool(1, "wp") }), clock.sec + 30); void e; }
    for (let k = 0; k < 6; k++) { clock.sec += 600; for (const u of robots) await u.poll(); for (const u of robots) { const p = u.places(), s = new Set(p.doc.served); seen++; for (const f of [...launch, ...people]) assert.ok(s.has(f), `hour ${hour}`); assert.ok(p.doc.taken <= free.tokens && p.doc.accounts.taken <= free.accounts); assert.equal(p.doc.room, false); } }
    robots[1] = robot(1); await robots[1].poll(); if (hour === 6) { fs.rmSync(path.join(dir, "r2.json")); await assert.rejects(robot(2).start(), NoList); await robot(2).take(path.join(dir, "r1.json")); robots[2] = robot(2); await robots[2].start(); await robots[2].poll(); }
  }
  assert.equal(seen, 24 * 6 * 3); assert.deepEqual(robots[0]!.places().doc.served, robots[1]!.places().doc.served, "after a restart the same are served");
});
test("places: a feed that slept starts at the back, woken or with a new market; who has a place keeps it, with positions or without, also over a restart; what is free goes to who waits with positions, then to who has waited longest", async () => {
  const { chain, uf, clock, make } = setup(), most = { tokens: 2, accounts: 98 }, places = { most }, old = chain.create(ev(), T0 - 3 * AWAKE_SEC), older = chain.create(ev(), T0 - 4 * AWAKE_SEC), a = chain.create(ev(), T0), b = chain.create(ev(), T0 + 1); void uf;
  let u = make(undefined, places); await u.poll(); const served = () => u.places().served.map((l) => l.policy.feed); assert.deepEqual(served(), [a.f, b.f]); clock.sec += 60; await u.poll();
  chain.send(memoText({ pf: 1, op: "wake", f: old.f }), clock.sec); chain.market(older.f); clock.sec += 60; await u.poll(); assert.deepEqual(served(), [a.f, b.f]); assert.deepEqual(u.places().waiting, [old.f, older.f].sort());
  const mine = chain.market(b.f, { oi: 7n }); clock.sec += 60; await u.poll(); assert.deepEqual(served(), [a.f, b.f]); chain.market(older.f, { oi: 9n }); clock.sec += 60; await u.poll(); assert.deepEqual(served(), [a.f, b.f], "who waits with positions takes no place from who has one");
  u = make(undefined, places); assert.deepEqual(served(), [a.f, b.f], "from the state file"); await u.poll(); assert.deepEqual(served(), [a.f, b.f]);
  // the first one sleeps: its place is free, for who waits with positions and not for the one that has waited longer
  clock.sec = T0 + AWAKE_SEC; await u.poll(); assert.deepEqual(served(), [b.f, older.f]); assert.deepEqual(u.places().waiting, [old.f]);
  // the positions are closed and the market is ended: for ten checks nothing changes (one answer that leaves something out proves nothing), then the place is free
  mine.oi(0n); chain.accounts.delete(mine.market); for (let i = 0; i < MISSES_ALLOWED; i++) { clock.sec += 60; await u.poll(); assert.equal(served()[0], b.f, `check ${i}`); } clock.sec += 60; await u.poll(); assert.deepEqual(served(), [older.f], "the other one sleeps again by now");
  // of two that wait without positions the one that was awake first, not the one that is older and slept
  const s = setup(), had = s.chain.create(ev(), T0 - 3_000), slept = s.chain.create(ev(), T0 - 2 * AWAKE_SEC), young = s.chain.create(ev(), T0 - 100), v = s.make(undefined, { most: { tokens: 1, accounts: 98 } }); await v.poll(); s.clock.sec += 60; await v.poll();
  s.chain.send(memoText({ pf: 1, op: "wake", f: slept.f }), s.clock.sec); s.clock.sec += 60; await v.poll(); assert.deepEqual(feeds(v), [had.f]); assert.deepEqual(v.places().waiting, [slept.f, young.f].sort()); s.clock.sec = T0 + 600; await v.poll(); assert.deepEqual(feeds(v), [young.f]);
});
for (const dead of [0, 60]) for (const mine of ["before", "after"]) test(`places: a token whose market has positions keeps its place in three robots, whatever other markets a stranger makes on it and opens and closes positions in, read ${mine} its own, and with ${dead} closed ones on another feed`, async () => {
  const { chain, clock, make, stateFile } = setup(), most = { tokens: 100, accounts: 11 }, dir = path.dirname(stateFile), [a, b] = [Keypair.generate().publicKey, Keypair.generate().publicKey].sort((x, y) => (x.toBase58() < y.toBase58() ? -1 : 1)) as [PublicKey, PublicKey];
  const older = chain.create(ev({ p: pool(3) }), T0 - 300), held = chain.create(ev(), T0 - 200), theirs = chain.create(ev(), T0 - 100); chain.market(older.f); chain.market(held.f, { at: mine === "before" ? b : a, oi: 1_000n });
  const robot = (n: number) => { const u = make(20, { most }); (u as unknown as { o: UserFeedsOpts }).o.stateFile = path.join(dir, `r${n}.json`); (u as unknown as { load(): void }).load(); return u; }, robots = [robot(0), robot(1), robot(2)];
  const checks = async (n: number) => { for (let i = 0; i < n; i++) { clock.sec += 60; for (const u of robots) await u.poll(); for (const u of robots) assert.ok(u.places().doc.served.includes(held.f), `lost after ${i + 1} checks`); } };
  await checks(2); const other = chain.market(held.f, { at: mine === "before" ? a : b, oi: 1n }); await checks(2); for (let i = 0; i < dead; i++) chain.accounts.delete(chain.market(theirs.f, { status: 2 }).market); await checks(2);
  other.oi(0n); await checks(30); for (let i = 0; i < dead; i++) chain.accounts.delete(chain.market(held.f, { status: 2 }).market); robots[1] = robot(1); await checks(30); assert.deepEqual(robots[0]!.places().waiting, [older.f], "who has none waits");
});
test("places: when the reading of closed markets fails, those of the feeds that are awake have been read; when theirs fails nothing changes", async () => {
  const { chain, clock, make } = setup(), e = chain.create(ev(), T0 - 2 * AWAKE_SEC), idle = chain.create(ev(), T0 - 2 * AWAKE_SEC), m = chain.market(e.f); for (let i = 0; i < 300; i++) chain.market(idle.f, { status: 1 }); const uf = make(); await uf.poll(); assert.deepEqual(feeds(uf), [e.f]);
  let left = 1; const base = chain.getMultipleAccountsInfo.bind(chain), pos = () => (uf as unknown as { used: Map<string, { pos: number }> }).used.get(e.f)!.pos; chain.getMultipleAccountsInfo = async (keys) => { if (left-- <= 0) throw new Error("429"); return base(keys); }; m.oi(5n); clock.sec += 60; await uf.poll(); assert.ok(pos() > 0);
  const was = pos(); left = 0; clock.sec += 60; await uf.poll(); assert.equal(pos(), was); for (let i = 0; i < 3 * MISSES_ALLOWED; i++) { left = 0; clock.sec += 60; await uf.poll(); } assert.equal(pos(), was, "a node that does not answer proves nothing"); assert.deepEqual(feeds(uf), [e.f]);
});
test("places: a robot that holds its list sees new positions also while the node refuses the reading of the closed markets", async () => {
  const { chain, clock, make } = setup(), e = chain.create(ev(), T0 - 2 * AWAKE_SEC), idle = chain.create(ev(), T0 - 2 * AWAKE_SEC), m = chain.market(e.f), uf = make(undefined, { most: { tokens: 1, accounts: 300 } }), inside = uf as unknown as { used: Map<string, { pos: number }> }; for (let i = 0; i < 300; i++) chain.market(idle.f, { status: 1 });
  for (let i = 0; i < 3; i++) { await uf.poll(); clock.sec += 60; } assert.deepEqual(feeds(uf), [e.f]); const read = chain.getMultipleAccountsInfo.bind(chain); let left = 1; chain.getMultipleAccountsInfo = async (k) => { if (left-- <= 0) throw new Error("429"); return read(k); }; m.oi(5n); await uf.poll(); assert.ok(inside.used.get(e.f)!.pos > 0);
});
test("places: the markets of sleeping feeds are read in turn, and nobody is passed over when others leave the turn", async () => {
  for (let k = 0; k < 40; k++) {
    const { chain, clock, make } = setup(), at = T0 - 2 * AWAKE_SEC, es = Array.from({ length: 30 }, () => chain.create(ev(), at).f), live = es.filter((_, i) => i % 5 === 0).sort(), uf = make(10); for (const f of es) chain.market(f, { status: live.includes(f) ? 0 : 1 });
    for (let i = 0; i < 6; i++) { await uf.poll(); clock.sec += 60; } assert.deepEqual(feeds(uf), live, "one lap: 30 feeds, five or more a check");
  }
});
test("places: closed markets on a token that is served are read ten times, then in turn; one that an answer left out once is still read in every check", async () => {
  const { chain, clock, make } = setup(), e = chain.create(ev(), T0), m = chain.market(e.f, { oi: 1n }), uf = make(20), reads: string[][] = []; for (let i = 0; i < 300; i++) chain.market(e.f, { status: 1 });
  let out = false; const base = chain.getMultipleAccountsInfo.bind(chain); chain.getMultipleAccountsInfo = async (keys) => { const l = keys.map((k) => k.toBase58()); reads.at(-1)?.push(...l); return (await base(keys)).map((x, i) => (out && l[i] === m.market ? null : x)); };
  const check = async (n: number) => { for (let i = 0; i < n; i++) { clock.sec += 60; reads.push([]); await uf.poll(); assert.ok(reads.at(-1)!.includes(m.market), "the market with the positions"); } }; await check(MISSES_ALLOWED); assert.ok(reads.at(-1)!.length >= 301); await check(1); assert.ok(reads.at(-1)!.length <= 21, `${reads.at(-1)!.length}`); out = true; await check(1); out = false; await check(9);
});
test("places: a pool with fine steps counts as three accounts, and who does not fit then waits, not those before; the state file says who is served, also when only that has changed", async () => {
  const { chain, clock, make, stateFile } = setup(), fine = new Set<string>(), a = chain.create(ev(), T0 - 3), b = chain.create(ev({ p: pool(3, "wp") }), T0 - 2), uf = make(undefined, { most: { tokens: 9, accounts: 8 }, fine: (p) => fine.has(p) }), file = () => JSON.parse(fs.readFileSync(stateFile, "utf8")).served; await uf.poll(); assert.deepEqual(file(), [a.f, b.f].sort());
  fine.add(b.p[0]![1]); clock.sec += 3; await uf.poll(); assert.deepEqual(file(), [a.f, b.f].sort()); assert.equal(uf.places().doc.accounts.taken, 8); fine.add(b.p[1]![1]); clock.sec += 3; await uf.poll(); assert.deepEqual(file(), [a.f]); assert.deepEqual(uf.places().waiting, [b.f]);
});
test("places: the market with the positions is read in every check, however many empty ones strangers make for the same feed", async () => {
  const { chain, clock, make } = setup(), e = chain.create(ev(), T0), ks = Array.from({ length: 41 }, () => Keypair.generate().publicKey).sort((a, b) => (a.toBase58() < b.toBase58() ? -1 : 1)); chain.market(e.f, { at: ks.at(-1)!, oi: 1n }); const uf = make(4); await uf.poll(); for (const at of ks.slice(0, -1)) chain.market(e.f, { at });
  let reads = 0; const base = chain.getMultipleAccountsInfo.bind(chain); chain.getMultipleAccountsInfo = async (keys) => { if (keys.some((k) => k.equals(ks.at(-1)!))) reads++; return base(keys); }; for (let i = 0; i < 9; i++) { clock.sec += 60; await uf.poll(); } assert.equal(reads, 9);
});
/** three robots on one chain, each with its own state file; `min`: so many minutes, a look of each in every one */
const three = (s: ReturnType<typeof setup>, places: Pick<UserFeedsOpts, "most" | "first" | "fine">) => {
  const file = (n: number) => path.join(path.dirname(s.stateFile), `r${n}.json`), robot = (n: number) => { const u = s.make(undefined, places); (u as unknown as { o: UserFeedsOpts }).o.stateFile = file(n); (u as unknown as { load(): void }).load(); return u; }, robots = [robot(0), robot(1), robot(2)];
  const min = async (n: number, each?: () => void) => { for (let i = 0; i < n; i++) { s.clock.sec += 60; for (const u of robots) await u.poll(); each?.(); } }, has = (f: string) => robots.map((u) => u.places().doc.served.includes(f)), feed = (f: string) => robots.filter((_, n) => JSON.parse(fs.readFileSync(file(n), "utf8")).served.includes(f)).length >= 2;
  return { robots, robot, file, min, has, feed };
}, full = { tokens: 100, accounts: 300 };
test("places: a dear token that waits, with older positions, does not take the places of others when a stranger ends one of his small ones (ATK-1 of round 4)", async () => {
  const s = setup(), { chain, clock } = s, first = Array.from({ length: 10 }, () => chain.create(ev(), T0 - 5 * AWAKE_SEC).f), { robots, min, has, feed } = three(s, { most: full, first });
  for (let i = 0; i < 29; i++) chain.market(chain.create(ev({ p: pool(3) }), T0 - 900 + i).f, { oi: 1n }); const small = chain.market(chain.create(ev(), T0 - 800).f, { oi: 1n }); await min(2);
  const dear = chain.create(ev({ p: pool(3) }), T0 - 700), theirs = chain.market(dear.f); await min(2); theirs.oi(1n); await min(2); assert.deepEqual(robots[0]!.places().waiting, [dear.f]);
  const mine = [0, 1].map((i) => { const e = chain.create(ev(), clock.sec + i); return { f: e.f, m: chain.market(e.f) }; }); await min(1); for (const h of mine) { assert.deepEqual(has(h.f), [true, true, true]); h.m.oi(1_000_000n); } await min(20);
  small.oi(0n); chain.accounts.delete(small.market); const kept = () => { for (const h of mine) assert.ok(has(h.f).every(Boolean) && feed(h.f), "a token with open positions lost its place"); for (const u of robots) assert.ok(u.places().doc.accounts.taken <= 300); }; await min(600, kept);
});
test("places: the whole chain, positions only at a mark not older than 18 minutes, 25 new feeds an hour: others' fillers that come and end take nobody's place away (ATK-2 of round 4)", async () => {
  const s = setup(), { chain, clock } = s, first = Array.from({ length: 10 }, () => chain.create(ev(), T0 - 5 * AWAKE_SEC).f), { robots, min: raw, has, feed } = three(s, { most: full, first }), marked = new Map<string, number>(); let made = 0, opened = 0;
  const min = async (n: number, each?: () => void) => { for (let i = 0; i < n; i++) { const was = robots.map((u) => new Set(u.places().doc.served)); await raw(1); for (const f of robots[0]!.places().doc.served) if (was.every((b) => b.has(f))) marked.set(f, clock.sec); each?.(); } };
  const token = (p: FeedEvent["p"]) => { made++; const e = chain.create(ev({ p }), clock.sec); return { f: e.f, m: chain.market(e.f) }; }, open = (t: ReturnType<typeof token>) => { if (clock.sec - (marked.get(t.f) ?? -Infinity) < 18 * 60) { t.m.oi(1n); opened++; } }, end = (t: ReturnType<typeof token>) => { t.m.oi(0n); chain.accounts.get(t.m.market)!.data[MktOff.status] = 1; };
  const until = async (ok: () => boolean) => { for (let n = 0; !ok() && n < 90; n++) await min(1); };
  const a = token(pool(1, "wp")), b = token(pool(2)), c = token(pool(1)), fill: ReturnType<typeof token>[] = []; for (let k = 0; k < 2; k++) { while (made < 25 * (k + 1) && fill.length < 28) fill.push(token(pool(3))); await min(3); for (const t of k ? fill : [a, b, c, ...fill]) open(t); await min(58); }
  const d = token(pool(3)); await min(1); const w = token([...pool(2), ...pool(1, "wp")]); await min(3); const mine = [token(pool(1)), token(pool(1))]; await min(1);
  end(a); await until(() => has(d.f).every(Boolean)); await min(2); open(d); await min(2); open(w); await min(2); end(b); await until(() => mine.every((x) => has(x.f).every(Boolean))); assert.ok(mine.every((x) => has(x.f).every(Boolean))); await min(2); for (const x of mine) { open(x); x.m.oi(1_000_000n); }
  const kept = () => { for (const x of mine) assert.ok(has(x.f).every(Boolean) && feed(x.f), "a token with open positions lost its place"); }; await min(180, kept); end(c); await min(24 * 60, kept); assert.ok(opened >= 32, `${opened}`);
});
test("places: before a place is taken back its markets are looked at once more, however many closed ones there are and whatever the node refuses: one that was made in the last minute counts", async () => {
  const s = setup(), { chain, clock } = s, places = { most: full }, e = chain.create(ev(), T0), idle = chain.create(ev(), T0 - 2 * AWAKE_SEC); for (let i = 0; i < 3_000; i++) chain.market(idle.f, { status: 1 }); const uf = s.make(20, places); await uf.poll();
  clock.sec = T0 + AWAKE_SEC - 30; await uf.poll(); const m = chain.market(e.f, { oi: 1n }); chain.down.add("accounts"); for (let i = 0; i < 40; i++) { clock.sec += 3; await uf.poll(); assert.deepEqual(feeds(uf), [e.f]); } chain.down.clear(); clock.sec += 3; await uf.poll(); assert.deepEqual(feeds(uf), [e.f]);
  clock.sec += 9 * AWAKE_SEC; await uf.poll(); assert.deepEqual(feeds(uf), [e.f]); chain.accounts.delete(m.market); for (let i = 0; i <= MISSES_ALLOWED; i++) { clock.sec += 60; await uf.poll(); } assert.deepEqual(feeds(uf), []);
});
test("places: while a market cannot be read nobody loses a place, and a new token gets one (N1 of round 4)", async () => {
  const s = setup(), { chain, clock } = s, t = three(s, { most: full }), old = chain.create(ev(), T0); chain.market(old.f, { oi: 5n }); await t.min(2);
  const bad = chain.market(chain.create(ev(), clock.sec).f).market, real = chain.getMultipleAccountsInfo.bind(chain); chain.getMultipleAccountsInfo = async (k) => { if (k.some((x) => x.toBase58() === bad)) throw new Error("413"); return real(k); };
  const e = chain.create(ev(), clock.sec + 1), m = chain.market(e.f); await t.min(2); assert.deepEqual(t.has(e.f), [true, true, true]); m.oi(1_000n); await t.min(180, () => { for (const f of [old.f, e.f]) assert.ok(t.has(f).every(Boolean)); });
});
test("places: with its store nobody leaves, though nothing is known of the pools: nine accounts each until two providers have told", async () => {
  const s = setup(), { chain, clock } = s, known = new Set<string>(), old = Array.from({ length: 3 }, (_, i) => chain.create(ev({ p: pool(3, "wp") }), T0 - 500 + i)), places = { most: { tokens: 9, accounts: 27 }, fine: (p: string) => (known.has(p) ? false : undefined) }, tell = () => { for (const e of old) for (const [, p] of e.p) known.add(p); }, t = three(s, places);
  await t.min(1); assert.equal(t.robots[0]!.places().doc.accounts.taken, 27, "nine each, until two providers have told"); const late = chain.create(ev({ p: pool(3) }), clock.sec); await t.min(1); assert.deepEqual(t.robots[0]!.places().waiting, [late.f]); tell(); await t.min(2); assert.ok(t.has(late.f).every(Boolean)); assert.equal(t.robots[0]!.places().doc.accounts.taken, 18);
  chain.market(late.f, { oi: 1n }); for (const e of old) chain.market(e.f, { oi: 1n }); await t.min(1); const all = [...old.map((e) => e.f), late.f].sort(), more = chain.create(ev({ p: pool(3) }), clock.sec), extra = chain.create(ev({ p: pool(1) }), clock.sec + 1); await t.min(1); assert.deepEqual(t.robots[0]!.places().doc.served, [...all, more.f].sort()); assert.deepEqual(t.robots[0]!.places().waiting, [extra.f]);
  known.clear(); t.robots[0] = t.robot(0); await t.robots[0].poll(); assert.deepEqual(t.robots[0].places().doc.served, [...all, more.f].sort()); assert.equal(t.robots[0].places().doc.accounts.taken, 27);
});

// ---- the list: from the store, from the first day, or from the operator
/** ten launch markets and `people` with positions, who have a place in all three robots; their feeds are old, so only their markets keep them awake */
const house = async (people: number, most = full) => {
  const s = setup(), { chain, clock } = s, first = Array.from({ length: 10 }, () => chain.create(ev(), T0 - 5 * AWAKE_SEC).f); for (const f of first) chain.market(f); const ids = Array.from({ length: people }, (_, i) => chain.create(ev(), T0 - 9_000 + i).f), own = new Map(ids.map((f) => [f, chain.market(f, { oi: 1_000n })])), t = three(s, { most, first }); await t.min(3); assert.ok(ids.every((f) => t.has(f).every(Boolean)));
  const others = (n: number) => [0, 1, 2].filter((i) => i !== n), lists = (l: number[]) => l.map((i) => JSON.parse(fs.readFileSync(t.file(i), "utf8")).served.join()), pub = (n: number) => { const f = `${t.file(n)}.public`; fs.writeFileSync(f, JSON.stringify({ v: 1, at: clock.sec, tokens: t.robots[n]!.places().doc })); return f; };
  /** the others go on without robot n for so many minutes */ const without = async (n: number, min: number) => { for (let i = 0; i < min; i++) { clock.sec += 60; for (const o of others(n)) await t.robots[o]!.poll(); } };
  const more = (n: number, oi = 0n) => Array.from({ length: n }, (_, i) => { const f = chain.create(ev(), clock.sec + i).f; return { f, m: chain.market(f, { oi }) }; }), begin = async (n: number) => { t.robots[n] = t.robot(n); await t.robots[n].start(); await t.robots[n].poll(); };
  return { ...s, ...t, first, ids, own, others, lists, pub, without, more, begin };
};
test("the list: a robot without one does not start in a full house and writes nothing; the others go on and nobody's place moves; with the copy beside its store, the one in the second place, the store or the public file of another robot it serves the same as before", async () => {
  const h = await house(90), { chain, clock, ids, file, robots } = h, second = `${file(0)}.second`; h.more(12); await h.min(1); (robots[0] as unknown as { o: UserFeedsOpts }).o.copyFile = second; clock.sec += 60; await robots[0]!.poll(); await h.min(1); const before = h.lists([0, 1, 2]); assert.equal(before[0]!.split(",").length, 100);
  for (const way of ["beside", "second", "store", "public"]) { const n = 0;
    const from = way === "beside" ? `${file(n)}.copy` : way === "second" ? second : way === "store" ? file(2) : h.pub(1), kept = fs.readFileSync(`${file(n)}.copy`, "utf8"); fs.rmSync(file(n));
    for (let i = 0; i < 3; i++) { await assert.rejects(h.robot(n).start(), (e) => e instanceof NoList && /112 tokens in the log/.test(e.message)); await h.without(n, 10); } assert.ok(!fs.existsSync(file(n))); assert.equal(fs.readFileSync(`${file(n)}.copy`, "utf8"), kept, "nothing is written"); assert.deepEqual(h.lists(h.others(n)), before.slice(1), "nobody's place moves"); assert.ok(ids.every((f) => h.others(n).every((i) => h.robots[i]!.places().doc.served.includes(f))));
    const said = await h.robot(n).take(from); assert.equal(said.file, from); assert.equal(said.from, way === "public" ? "another robot's public file" : "a copy of a store"); assert.equal(said.places, 100); assert.equal(said.gotAFreePlace, ""); assert.equal(said.ofThemWithPositions, ""); await h.begin(n); assert.deepEqual(h.lists([0, 1, 2]), before, way); await h.min(20); assert.ok(ids.every((f) => h.has(f).every(Boolean)));
  }
  void chain;
});
test("the list: half is counted at the most that a token can cost: 17 tokens of three pools that nobody has seen may take 153 of 300 accounts, so no start; with 16 of them all have a place", async () => {
  for (const n of [17, 16]) { const { chain, make } = setup(), ids = Array.from({ length: n }, (_, i) => chain.create(ev({ p: pool(3, "wp") }), T0 - 9_000 + i).f), u = make(undefined, { most: full, fine: () => undefined }); if (n === 17) await assert.rejects(u.start(), NoList); else { await u.start(); assert.deepEqual(u.places().doc.served, [...ids].sort()); } }
});
test("the list: strangers' memos, however many, keep nobody out and no robot from starting; a log that a node breaks off after its first page does", async () => {
  const { chain, clock, make } = setup(), most = full, ids = Array.from({ length: 5 }, (_, i) => chain.create(ev(), T0 - 9_000 + i).f); for (let i = 0; i < 20_500; i++) chain.send(i % 20 ? "x" : memoText(ev()), T0 - 100); const log = chain.getSignaturesForAddress.bind(chain); chain.getSignaturesForAddress = async (a, o) => (o.before ? [] : log(a, o)); await assert.rejects(make(undefined, { most }).start(), (e) => e instanceof NoList && /5 of 5 feeds of this set are not in the log/.test(e.message));
  chain.getSignaturesForAddress = log; const u = make(undefined, { most }); await u.start(); assert.deepEqual(u.places().doc.served, [...ids].sort()); void clock;
});
test("the list: the copies: beside the store at every change, in the second place once an hour; one that cannot be written stops nothing", async () => {
  const h = await house(3), { chain, clock, robots, file } = h, second = `${file(0)}.second`, read = (f: string) => JSON.parse(fs.readFileSync(f, "utf8")).places as string[], u = robots[0]!, o = (u as unknown as { o: UserFeedsOpts }).o; o.copyFile = second;
  const a = h.more(1)[0]!.f; await h.min(1); assert.deepEqual(read(`${file(0)}.copy`), read(file(0))); assert.ok(read(second).includes(a)); const b = h.more(1)[0]!.f; await h.min(2); assert.ok(read(`${file(0)}.copy`).includes(b)); assert.ok(!read(second).includes(b), "not an hour old yet");
  const old = Date.now() / 1000 - 3_601; fs.utimesSync(second, old, old); await h.min(2); assert.ok(read(second).includes(b)); o.copyFile = path.join(path.dirname(second), "nowhere", "x"); const c = h.more(1)[0]!.f; await h.min(3); assert.ok(read(file(0)).includes(c)); assert.ok(h.logs.some((l) => l.includes("stage=feedstate_copy"))); assert.ok(fs.statSync(second).mode % 64 === 0, "nobody else reads it"); void [chain, clock];
});
test("the list: an old copy: whoever came after it gets what is free at once, those with positions first; in a full house one with positions is left without and is named, until somebody on the copy who has ended is gone after eleven checks", async () => {
  for (const people of [88, 60]) {
    const h = await house(people), { chain, file, own, ids } = h, idle = h.more(people === 88 ? 2 : 0); await h.min(1); const old = `${file(0)}.old`; fs.copyFileSync(file(0), old);
    // after the copy: two on it end, two others come in their places and have positions, a third one waits
    for (const f of ids.slice(0, 2)) chain.accounts.delete(own.get(f)!.market); await h.min(12); const late = h.more(2); await h.min(2); for (const x of late) { assert.ok(h.has(x.f).every(Boolean)); x.m.oi(5n); } const [w] = h.more(1); await h.min(2);
    fs.rmSync(file(0)); await assert.rejects(h.robot(0).start(), NoList); const said = await h.robot(0).take(old), names = late.map((x) => x.f).sort(); await h.begin(0);
    if (people === 88) { assert.equal(said.gotAFreePlace, ""); assert.equal(said.ofThemWithPositions, names.join()); assert.equal(said.leftWithout, [...names, w!.f].sort().join()); for (const f of names) { assert.deepEqual(h.has(f), [false, true, true]); assert.ok(h.feed(f), "the two others serve it"); } }
    else { assert.equal(said.gotAFreePlace, [...names, w!.f].sort().join()); assert.equal(said.leftWithout, ""); }
    await h.min(13); for (const f of names) assert.deepEqual(h.has(f), [true, true, true]); assert.ok(ids.slice(2).every((f) => h.has(f).every(Boolean))); void idle;
  }
});
test("the list: what is refused: a second list, a file that is torn or has none, one of another set, one with more than fit; nothing is written", async () => {
  const h = await house(80), { file, robot } = h, put = (v: unknown) => { const f = `${file(0)}.given`; fs.writeFileSync(f, typeof v === "string" ? v : JSON.stringify(v)); return f; }, whole = JSON.parse(fs.readFileSync(file(1), "utf8")); await assert.rejects(robot(0).take(file(1)), /has a store with a list/); fs.rmSync(file(0));
  for (const [v, why] of [["{", /cannot be read/], [{ v: 1 }, /no list/], [{ tokens: { served: [] } }, /no list/], [{ tokens: { served: [...h.ids, key()] } }, /1 of the 81 on the list are not in the log/], [{ ...whole, set: key(), places: [key(), key()] }, /2 of the 2 .* not in the log/]] as const) { await assert.rejects(robot(0).take(put(v)), why); assert.ok(!fs.existsSync(file(0))); }
  const few = robot(0), o = (few as unknown as { seats: { o: { most: { tokens: number } } } }).seats.o; o.most = { ...o.most, tokens: 60 }; await assert.rejects(few.take(file(1)), /30 of the 90 on the list do not fit/); assert.ok(!fs.existsSync(file(0)));
});
test("the list: the switch: the file of a robot from before the list was kept is none; under half it starts and all have a place, otherwise it is given by its own name, and those that markets use have one", async () => {
  for (const people of [30, 60]) { const h = await house(people), { file } = h, d = JSON.parse(fs.readFileSync(file(0), "utf8")); delete d.places; delete d.served; fs.writeFileSync(file(0), JSON.stringify(d)); if (people === 60) { await assert.rejects(h.robot(0).start(), NoList); assert.equal(fs.readFileSync(file(0), "utf8"), JSON.stringify(d)); assert.equal((await h.robot(0).take(file(0))).places, 70); } await h.begin(0); assert.deepEqual(h.lists([0]), h.lists([1])); }
});
/** Nothing is worked out from what a node says, so a short answer can only do two things. One of the node's answers is short in every way there is, for as long as it likes: the log (any entries, the page filled up as a node does), the feeds, their accounts, the relays, the markets; refusals of anything come on top. Houses from empty to full. PLACES_ALL=i/n runs part i of n of 3,000 worlds */
test("the list: whatever a node leaves out, for however long: a robot without one serves everybody or does not start", async () => {
  const [part, parts] = (process.env.PLACES_ALL ?? "0/0").split("/").map(Number) as [number, number], from = parts ? Math.floor((3_000 * part) / parts) : 0, to = parts ? Math.floor((3_000 * (part + 1)) / parts) : 60, n = { started: 0, short: 0, half: 0, node: 0, full: 0 };
  for (let seed = from; seed < to; seed++) {
    let x = seed * 7_919 + 1; const r = () => { x = (x + 0x6d2b79f5) | 0; let t = Math.imul(x ^ (x >>> 15), 1 | x); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; }, pick = (k: number) => Math.floor(r() * k);
    const s = setup(), { chain, clock } = s, most = { tokens: 6 + pick(14), accounts: 20 + pick(100) }, cost = new Map<string, number>(), first = Array.from({ length: pick(3) }, () => { const f = chain.create(ev(), T0 - 9_000).f; cost.set(f, 3); return f; }), people: string[] = [];
    for (const l of [first, people]) for (const f of l) chain.market(f); for (let sum = 3 * first.length, left = pick(most.tokens - first.length + 1); left; left--) { const p = 1 + (r() < 0.3 ? pick(3) : 0); sum += 3 * p; if (sum > most.accounts) break; const f = chain.create(ev({ p: pool(p, r() < 0.5 ? "wp" : "ps") }), T0 - (r() < 0.5 ? 9_000 : 900)).f; cost.set(f, 3 * p); chain.market(f, { oi: BigInt(pick(3)) }); people.push(f); }
    for (let i = pick(40); i; i--) chain.send(r() < 0.5 ? memoText(ev()) : "x", T0 - pick(5_000)); const idle = pick(3); for (let i = 0; i < idle; i++) { const f = chain.create(ev(), T0 - 20_000).f; cost.set(f, 3); }
    const kind = pick(6), share = r(), odds = r() < 0.3 ? r() * 0.3 : 0, blind = r() < 0.5 ? Infinity : pick(120), gone = new Map<unknown, boolean>(), out = (k: unknown) => { if (clock.sec - T0 >= blind) return false; if (!gone.has(k)) gone.set(k, r() < share); return gone.get(k)!; }, refuse = () => { if (r() < odds) throw new Error("429"); };
    const log = chain.getSignaturesForAddress.bind(chain), read = chain.getMultipleAccountsInfo.bind(chain), list = chain.getProgramAccounts.bind(chain);
    chain.getSignaturesForAddress = async (a, o) => { refuse(); const all = chain.log; if (kind === 0) chain.log = all.filter((e) => !out(e.signature)); try { return await log(a, o); } finally { chain.log = all; } };
    chain.getProgramAccounts = async (p, o) => { refuse(); return (await list(p, o)).filter((a) => !((p.equals(PROG) ? kind === 1 : kind === 3) && out(a.pubkey.toBase58()))); };
    chain.getMultipleAccountsInfo = async (k) => { refuse(); return (await read(k)).map((a, i) => (a && (a.owner.equals(PROG) ? kind === 2 && !k[i]!.equals(deriveRoot(PROG)[0]) : kind === 4) && out(k[i]!.toBase58()) ? null : a)); };
    const all = [...cost.keys()], fits = 2 * all.length < most.tokens && 2 * [...cost.values()].reduce((a, b) => a + b, 0) < most.accounts, u = s.make(undefined, { most, first, /* nobody has seen the pools yet: each counts three */ fine: () => undefined }), say = (w: string) => `${w}: ${JSON.stringify({ seed, kind, most, tokens: all.length, fits })}`; let why: unknown; try { await u.start(); } catch (e) { why = e; }
    if (why) { assert.ok(!fs.existsSync(s.stateFile)); if (why instanceof NoList) { if (/may take half/.test(why.message)) { n.half++; assert.ok(!fits, say("it could start")); } else { n.short++; assert.ok(kind === 0 || kind === 2, say("nothing was missing")); } } else { n.node++; assert.ok(odds > 0, say(`${why}`)); } if (!fits) n.full++; continue; }
    n.started++; assert.ok(fits, say("it started in a house that may be full")); const on = () => new Set(u.places().doc.served); assert.ok(all.every((f) => on().has(f)), say("not everybody has a place"));
    // no answer in the first ten minutes takes one away, whatever is missing in it; after that who has a market keeps it, unless the node says eleven times in a row that there is none
    for (let i = 0; i < 40; i++) { clock.sec += 15; await u.poll(); assert.ok(all.every((f) => on().has(f)), say(`look ${i}`)); } for (let i = 0; i < 20; i++) { clock.sec += 60; await u.poll(); } if (blind < Infinity || (kind !== 3 && kind !== 4)) assert.ok(people.every((f) => on().has(f)), say("later"));
  }
  console.log(`worlds ${from} to ${to}: ${n.started} started and served everybody; not started: ${n.short} the log and the feeds differ, ${n.half} it may be half full, ${n.node} the node refused; ${n.full} of the houses were half full or more`); assert.ok(n.started > (to - from) / 10 && n.short > (to - from) / 20 && n.half > (to - from) / 5);
});
