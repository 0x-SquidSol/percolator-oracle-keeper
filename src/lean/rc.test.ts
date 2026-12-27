import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import { RC_CFG_SIZE, REC_SIZE, deriveRcPda, deriveTakerRec, EVT_DRAIN } from "./vendor/companions/risk.ts";
import { RiskControllerKeeper } from "./rc.ts";
import { loadLeanConfig } from "./config.ts";

const RCP = Keypair.generate().publicKey, PERC = Keypair.generate().publicKey, DEX = Keypair.generate().publicKey, CFG = Keypair.generate().publicKey,
  MKT = Keypair.generate().publicKey, LP = Keypair.generate().publicKey, RXL = Keypair.generate().publicKey, RXS = Keypair.generate().publicKey;
const [RCPDA] = deriveRcPda(RCP, CFG);

function cfgBytes(): Buffer {
  const b = Buffer.alloc(RC_CFG_SIZE); b.writeUInt32LE(0x43524c50, 0); b[7] = 6;
  PERC.toBuffer().copy(b, 8); DEX.toBuffer().copy(b, 40); MKT.toBuffer().copy(b, 72); LP.toBuffer().copy(b, 104);
  RXL.toBuffer().copy(b, 464); RXS.toBuffer().copy(b, 504);
  return b;
}
function recBytes(taker: PublicKey, mag: bigint, isLong = true, version = 2): Buffer {
  const b = Buffer.alloc(REC_SIZE); b.writeUInt32LE(0x54524c50, 0); b[5] = isLong ? 1 : 0; b[6] = version; b.writeBigUInt64LE(mag, 8);
  CFG.toBuffer().copy(b, 16); taker.toBuffer().copy(b, 48); return b;
}
const evt = (...a: number[]) => [`Program ${RCP.toBase58()} invoke [1]`, `Program log: 0x${a[0].toString(16)}, ${[1, 2, 3, 4].map((i) => "0x" + (a[i] ?? 0).toString(16)).join(", ")}`, `Program ${RCP.toBase58()} success`];

function setup(o: { drainLogs?: string[]; recs?: { key: PublicKey; data: Buffer }[]; live?: Record<string, bigint>; drainLands?: boolean } = {}) {
  const sent: Transaction[] = []; const sims: Transaction[] = [];
  const recs = o.recs ?? [];
  const conn: any = {
    getAccountInfo: async (k: PublicKey) => k.equals(CFG) ? { data: cfgBytes(), owner: RCP, lamports: 1, executable: false } : null,
    getMultipleAccountsInfo: async (ks: PublicKey[]) => ks.map((k) => ({ data: Buffer.from(k.toBase58()), owner: PERC, lamports: 1, executable: false })),
    getProgramAccounts: async () => recs.map((r) => ({ pubkey: r.key, account: { data: r.data, owner: RCP, lamports: 1, executable: false } })),
    getLatestBlockhash: async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1e6 }),
    simulateTransaction: async (tx: Transaction) => { sims.push(tx); const op = tx.instructions.at(-1)!.data[0];
      return { value: { err: null, logs: op === 14 ? (o.drainLogs ?? evt(167, 1, 5, 0, 1)) : [] } }; },
    sendRawTransaction: async (raw: Buffer) => { sent.push(Transaction.from(raw)); return "sig"; },
    getSignatureStatuses: async () => ({ value: [{ confirmationStatus: "confirmed", err: null }] }), getBlockHeight: async () => 1,
  };
  const lines: string[] = []; let t = 1_000_000;
  const payer = Keypair.generate();
  const rc = new RiskControllerKeeper({ conn, payer, program: RCP, markets: [{ name: "RC1", cfg: CFG }], live: true, log: (l) => lines.push(l), now: () => (t += 1000),
    keeperTick: async () => {
      const crank = [new TransactionInstruction({ programId: RCP, data: Buffer.from([2]), keys: [] })];
      const drain = [new TransactionInstruction({ programId: RCP, data: Buffer.from([14, 1]), keys: [] })];
      return [{ what: "crank", ixs: crank, lands: true, note: "RC Crank" }, ...(o.drainLands === false ? [] : [{ what: "drain" as const, ixs: drain, lands: true, note: "RC Drain RX_L into the LP" }])];
    },
    livePosition: (_d: Buffer, _m: PublicKey, p: PublicKey) => ({ mag: o.live?.[p.toBase58()] ?? 0n, long: true }),
  });
  return { rc, sent, sims, lines, payer, conn };
}
const ops = (txs: Transaction[]) => txs.map((t) => t.instructions.at(-1)!.data[0]);

test("rc: the tick sends a crank (op 2) and a drain (op 14) whose simulation logs EVT_DRAIN landed=1", async () => {
  const s = setup();
  assert.equal(await s.rc.safeTick(), true);
  assert.deepEqual(ops(s.sent), [2, 14]);
  assert.equal(s.rc.stats.cranks, 1); assert.equal(s.rc.stats.drains, 1);
  assert.equal(EVT_DRAIN, 167);
});

test("rc: a drain whose simulation succeeds but logs EVT_DRAIN landed=0 is a no-op: not sent, counted as skipped", async () => {
  const s = setup({ drainLogs: evt(167, 0, 0, 3, 1) });
  await s.rc.safeTick();
  assert.deepEqual(ops(s.sent), [2]);
  assert.equal(s.rc.stats.drains, 0); assert.equal(s.rc.stats.drainNoops, 1);
});

test("rc: a drain simulation with no EVT_DRAIN at all is not sent either", async () => {
  const s = setup({ drainLogs: [] });
  await s.rc.safeTick();
  assert.deepEqual(ops(s.sent), [2]);
});

test("rc: the crank is not repeated before crankEveryMs", async () => {
  const s = setup();
  await s.rc.safeTick(); await s.rc.safeTick();
  assert.equal(ops(s.sent).filter((o) => o === 2).length, 1);
});

test("rc: DRY simulates and sends nothing", async () => {
  const s = setup();
  (s.rc as any).o.live = false;
  await s.rc.safeTick();
  assert.equal(s.sent.length, 0);
});

test("rc: a stale TakerRec (mag above the live position) gets syncRec (op 6) with [cfg, rec, portfolio, market]; a fresh one does not; a version-1 record is skipped", async () => {
  const stale = Keypair.generate().publicKey, fresh = Keypair.generate().publicKey, old = Keypair.generate().publicKey;
  const rec = (p: PublicKey) => deriveTakerRec(RCP, CFG, p)[0];
  const s = setup({ drainLands: false, recs: [
    { key: rec(stale), data: recBytes(stale, 100n) }, { key: rec(fresh), data: recBytes(fresh, 50n) }, { key: rec(old), data: recBytes(old, 100n, true, 1) }],
    live: { [stale.toBase58()]: 40n, [fresh.toBase58()]: 50n } });
  await s.rc.safeTick();
  const syncs = s.sent.filter((t) => t.instructions.at(-1)!.data[0] === 6);
  assert.equal(syncs.length, 1);
  const k = syncs[0].instructions.at(-1)!.keys.map((x) => x.pubkey.toBase58());
  assert.deepEqual(k, [CFG, rec(stale), stale, MKT].map((x) => x.toBase58()));
  assert.equal(s.rc.stats.syncs, 1);
});

/** N markets whose cfg read and keeperTick are counted: for the concurrency and the cfg cache */
function multi(n: number, o: { concurrency?: number; cfgTtlMs?: number; failTickOnce?: boolean } = {}) {
  const cfgs = Array.from({ length: n }, () => Keypair.generate().publicKey);
  const reads = new Map<string, number>(); let inFlight = 0, maxInFlight = 0, sent = 0; let failed = false;
  const conn: any = {
    getAccountInfo: async (k: PublicKey) => { reads.set(k.toBase58(), (reads.get(k.toBase58()) ?? 0) + 1); return { data: cfgBytes(), owner: RCP, lamports: 1, executable: false }; },
    getMultipleAccountsInfo: async () => [], getProgramAccounts: async () => [],
    getLatestBlockhash: async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1e6 }),
    simulateTransaction: async () => ({ value: { err: null, logs: [] } }),
    sendRawTransaction: async () => { sent++; return "sig"; },
    getSignatureStatuses: async () => ({ value: [{ confirmationStatus: "confirmed", err: null }] }), getBlockHeight: async () => 1,
  };
  let t = 1_000_000;
  const rc = new RiskControllerKeeper({ conn, payer: Keypair.generate(), program: RCP, markets: cfgs.map((cfg, i) => ({ name: `RC${i}`, cfg })), live: true, log: () => undefined, now: () => (t += 1000),
    ...(o.concurrency !== undefined ? { concurrency: o.concurrency } : {}), ...(o.cfgTtlMs !== undefined ? { cfgTtlMs: o.cfgTtlMs } : {}), crankEveryMs: 1,
    keeperTick: async () => {
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight); await new Promise((r) => setTimeout(r, 5)); inFlight--;
      if (o.failTickOnce && !failed) { failed = true; throw new Error("boom"); }
      return [{ what: "crank", ixs: [new TransactionInstruction({ programId: RCP, data: Buffer.from([2]), keys: [] })], lands: true, note: "RC Crank" }];
    } });
  return { rc, cfgs, reads, sent: () => sent, maxInFlight: () => maxInFlight };
}

test("rc: markets are ticked concurrently up to `concurrency` (default 1 = sequential); every market is still cranked once per tick", async () => {
  const a = multi(6, { concurrency: 3 }); await a.rc.safeTick();
  assert.equal(a.maxInFlight(), 3); assert.equal(a.sent(), 6); assert.equal(a.rc.stats.cranks, 6);
  const b = multi(6); await b.rc.safeTick();
  assert.equal(b.maxInFlight(), 1); assert.equal(b.sent(), 6);
  const c = multi(2, { concurrency: 16 }); await c.rc.safeTick();
  assert.equal(c.maxInFlight(), 2, "never wider than the number of markets");
});

test("rc: one market failing in a concurrent tick does not stop the others; the tick still reports the failure", async () => {
  const a = multi(5, { concurrency: 4, failTickOnce: true });
  assert.equal(await a.rc.safeTick(), false);
  assert.equal(a.sent(), 4); assert.equal(a.rc.stats.failed, 1);
});

test("rc: a RiskCfg with both receivers set is read once per cfgTtlMs, not every tick; ttl 0 reads every tick; a failed market is re-read", async () => {
  const a = multi(2, { cfgTtlMs: 300_000 }); await a.rc.safeTick(); await a.rc.safeTick(); await a.rc.safeTick();
  assert.deepEqual(a.cfgs.map((k) => a.reads.get(k.toBase58())), [1, 1]);
  const b = multi(2, { cfgTtlMs: 0 }); await b.rc.safeTick(); await b.rc.safeTick();
  assert.deepEqual(b.cfgs.map((k) => b.reads.get(k.toBase58())), [2, 2]);
  const c = multi(1, { failTickOnce: true }); await c.rc.safeTick(); await c.rc.safeTick();
  assert.equal(c.reads.get(c.cfgs[0].toBase58()), 2, "the cached cfg of a market whose tick threw is dropped");
});

// ---- cfg cache: TTL expiry, same-name swap, drop on a crank that stops simulating, duplicates, entry-point wiring (review of #559 N1-N4, N2)
function world(o: { markets: { name: string; cfg: PublicKey }[]; data: Map<string, Buffer | null>; concurrency?: number; cfgTtlMs?: number; lands?: () => boolean }) {
  const reads: string[] = []; const ctxs: any[] = []; let clock = 1_000_000; let sent = 0;
  const conn: any = {
    getAccountInfo: async (k: PublicKey) => { reads.push(k.toBase58()); const d = o.data.get(k.toBase58()); return d ? { data: d, owner: RCP, lamports: 1, executable: false } : null; },
    getMultipleAccountsInfo: async () => [], getProgramAccounts: async () => [],
    getLatestBlockhash: async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1e6 }),
    simulateTransaction: async () => ({ value: { err: null, logs: [] } }),
    sendRawTransaction: async () => { sent++; return "sig"; },
    getSignatureStatuses: async () => ({ value: [{ confirmationStatus: "confirmed", err: null }] }), getBlockHeight: async () => 1,
  };
  const rc = new RiskControllerKeeper({ conn, payer: Keypair.generate(), program: RCP, markets: o.markets, live: true, log: () => undefined, now: () => clock, crankEveryMs: 1,
    ...(o.concurrency !== undefined ? { concurrency: o.concurrency } : {}), ...(o.cfgTtlMs !== undefined ? { cfgTtlMs: o.cfgTtlMs } : {}),
    keeperTick: async (_c: any, k: any) => { ctxs.push(k); await new Promise((r) => setTimeout(r, 2));
      return [{ what: "crank", ixs: [new TransactionInstruction({ programId: RCP, data: Buffer.from([2]), keys: [] })], lands: o.lands ? o.lands() : true, note: "RC Crank" }]; } });
  return { rc, reads, ctxs, sent: () => sent, adv: (ms: number) => { clock += ms; } };
}
const bound = () => ({ perc: Keypair.generate().publicKey, dex: Keypair.generate().publicKey, mkt: Keypair.generate().publicKey, lp: Keypair.generate().publicKey, rxl: Keypair.generate().publicKey, rxs: Keypair.generate().publicKey });
function cfgOf(x: ReturnType<typeof bound>): Buffer {
  const b = Buffer.alloc(RC_CFG_SIZE); b.writeUInt32LE(0x43524c50, 0); b[7] = 6;
  x.perc.toBuffer().copy(b, 8); x.dex.toBuffer().copy(b, 40); x.mkt.toBuffer().copy(b, 72); x.lp.toBuffer().copy(b, 104); x.rxl.toBuffer().copy(b, 464); x.rxs.toBuffer().copy(b, 504);
  return b;
}

test("rc cache: a cached cfg is re-read once cfgTtlMs has passed, not before", async () => {
  const cfg = Keypair.generate().publicKey, w = world({ markets: [{ name: "X", cfg }], data: new Map([[cfg.toBase58(), cfgOf(bound())]]), cfgTtlMs: 10_000 });
  await w.rc.tick(); w.adv(9_999); await w.rc.tick(); w.adv(1); await w.rc.tick();
  assert.equal(w.reads.length, 2);
});

test("rc cache: the same market name moved to another cfg (setMarkets) is read fresh and acts on the NEW cfg's market / LP / receivers", async () => {
  const a = bound(), b = bound(), A = Keypair.generate().publicKey, B = Keypair.generate().publicKey;
  const w = world({ markets: [{ name: "X", cfg: A }], data: new Map([[A.toBase58(), cfgOf(a)], [B.toBase58(), cfgOf(b)]]) });
  await w.rc.tick(); w.rc.setMarkets([{ name: "X", cfg: B }]); w.adv(1000); await w.rc.tick();
  const last = w.ctxs.at(-1); assert.ok(last.cfg.equals(B)); assert.ok(last.market.equals(b.mkt)); assert.ok(last.lpPortfolio.equals(b.lp)); assert.ok(last.rxLong.equals(b.rxl)); assert.ok(last.rxShort.equals(b.rxs));
});

test("rc cache: a swap that lands while a concurrent tick is in flight never mixes the old cfg key with another binding", async () => {
  const a = bound(), b = bound(), c = bound(), A = Keypair.generate().publicKey, B = Keypair.generate().publicKey, C = Keypair.generate().publicKey;
  const w = world({ markets: [{ name: "X", cfg: A }, { name: "Y", cfg: C }], data: new Map([[A.toBase58(), cfgOf(a)], [B.toBase58(), cfgOf(b)], [C.toBase58(), cfgOf(c)]]), concurrency: 2 });
  const p = w.rc.tick(); await new Promise((r) => setImmediate(r)); w.rc.setMarkets([{ name: "X", cfg: B }, { name: "Y", cfg: C }]); await p;
  w.adv(1000); await w.rc.tick();
  const last = w.ctxs.filter((k) => k.cfg.equals(B)).at(-1); assert.ok(last && last.market.equals(b.mkt));
  assert.equal(w.ctxs.filter((k) => k.cfg.equals(A) && !k.market.equals(a.mkt)).length, 0);
});

test("rc cache: a crank that stops simulating drops the cached cfg (read again next tick)", async () => {
  let ok = true; const cfg = Keypair.generate().publicKey;
  const w = world({ markets: [{ name: "X", cfg }], data: new Map([[cfg.toBase58(), cfgOf(bound())]]), lands: () => ok });
  await w.rc.tick(); w.adv(1000); await w.rc.tick(); assert.equal(w.reads.length, 1);
  ok = false; w.adv(1000); await w.rc.tick(); assert.equal(w.reads.length, 1, "this tick still used the cached cfg");
  ok = true; w.adv(1000); await w.rc.tick();
  assert.equal(w.reads.length, 2);
});

test("rc: duplicate market names or cfgs are served once (concurrent workers would crank both before either records lastCrank)", async () => {
  const cfg = Keypair.generate().publicKey, other = Keypair.generate().publicKey, d = new Map([[cfg.toBase58(), cfgOf(bound())], [other.toBase58(), cfgOf(bound())]]);
  const w = world({ markets: [{ name: "X", cfg }, { name: "X", cfg: other }, { name: "Z", cfg }], data: d, concurrency: 4 });
  await w.rc.tick(); assert.equal(w.sent(), 1);
  const w2 = world({ markets: [{ name: "X", cfg }], data: d, concurrency: 4 });
  w2.rc.setMarkets([{ name: "X", cfg }, { name: "X", cfg }, { name: "Y", cfg }]); await w2.rc.tick(); assert.equal(w2.sent(), 1);
});

test("keeper entry: LEAN_RC_CONCURRENCY (default 8) and LEAN_RC_CFG_TTL_MS (default 300000) reach the RC keeper; bad values are refused", async () => {
  const { LeanKeeper } = await import("./keeper.ts");
  const mk = (env: Record<string, string> = {}) => new LeanKeeper({ cfg: { priceSource: "pyth", role: "rc", markets: [], relay: null, rc: { program: RCP, markets: [{ name: "X", cfg: CFG }] }, pricePollMs: 1000, pollMs: 2000, takeoverPortfolios: [], ownPortfolios: [], liqMode: "bankrupt-only", discoverMs: 1, discovery: "legs", snapshot: null } as any,
    conn: {} as any, payer: Keypair.generate(), live: false, env, log: () => {} });
  const o = (k: any) => (k.rc as any).o;
  assert.equal(o(mk()).concurrency, 8); assert.equal(o(mk()).cfgTtlMs, 300_000);
  assert.equal(o(mk({ LEAN_RC_CONCURRENCY: "3", LEAN_RC_CFG_TTL_MS: "0" })).concurrency, 3); assert.equal(o(mk({ LEAN_RC_CONCURRENCY: "3", LEAN_RC_CFG_TTL_MS: "0" })).cfgTtlMs, 0);
  assert.throws(() => mk({ LEAN_RC_CONCURRENCY: "0" }), /LEAN_RC_CONCURRENCY/); assert.throws(() => mk({ LEAN_RC_CONCURRENCY: "abc" }), /LEAN_RC_CONCURRENCY/);
});

test("config: LEAN_RC_FILE names the RC program and cfgs; role rc needs it", () => {
  const FIX = JSON.parse(require_fix());
  const km = { ...FIX, riskController: { program: RCP.toBase58(), markets: [{ name: "RC1", cfg: CFG.toBase58() }] } };
  const cfg = loadLeanConfig(km, { LEAN_CLUSTER: "local", LEAN_ROLE: "rc" });
  assert.equal(cfg.role, "rc"); assert.equal(cfg.rc!.markets[0].cfg.toBase58(), CFG.toBase58());
  assert.throws(() => loadLeanConfig(FIX, { LEAN_CLUSTER: "local", LEAN_ROLE: "rc" }), /riskController/);
  assert.throws(() => loadLeanConfig({ ...FIX, riskController: { program: RCP.toBase58(), markets: [] } }, { LEAN_CLUSTER: "local" }), /names no markets/);
  assert.equal(loadLeanConfig(FIX, { LEAN_CLUSTER: "local" }).rc, null);
});
import * as fs from "node:fs"; import * as path from "node:path"; import { fileURLToPath } from "node:url";
function require_fix() { return fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "__fixtures__/local-opened.json"), "utf8"); }
void RCPDA; void RXL; void RXS; void LP; void DEX;

test("rc / liquidation health: a slow running tick is code 1, a stalled loop code 2, 3 errors code 2 (same rule as the relay)", async () => {
  const { LeanLiquidator } = await import("./liquidation.ts");
  for (const [label, proto, lead] of [["rc", RiskControllerKeeper.prototype, /rc tick slow: running 8\ds, last completed 9\ds ago/], ["crank", LeanLiquidator.prototype, /crank tick slow: running 8\ds, last completed 9\ds ago/]] as const) {
    let t = 10_000_000;
    const k: any = Object.create(proto);
    Object.assign(k, { stats: { lastOkMs: t - 90_000, consecutiveErrors: 0, held: 0, unserved: 0 }, alarms: new Map(), staleAlarms: new Map(), backoff: new Map(), risk: new Map(), roleAlarms: new Map(), recs: [], results: [], lagSlots: 0, stillMs: 0, now: () => t, tickStartMs: t - 85_000 });
    let h = k.health(6000);
    assert.equal(h.code, 1, label); assert.match(h.reasons[0], lead, label); assert.doesNotMatch(h.reasons[0], /failing/, label);
    k.tickStartMs = t - 400_000; h = k.health(6000); assert.equal(h.code, 2, label); assert.match(h.reasons[0], /no tick completed for/, label);
    k.tickStartMs = null; h = k.health(6000); assert.equal(h.code, 2, label);
    k.stats.lastOkMs = t; k.stats.consecutiveErrors = 3; h = k.health(6000); assert.equal(h.code, 2, label); assert.match(h.reasons[0], /failing \(3 in a row\)/, label);
    k.stats.consecutiveErrors = 0; k.stats.held = 1; h = k.health(6000); assert.equal(h.code, label === "crank" ? 1 : 0, label);
  }
});

test("rc health follows the loop's own interval: no alarm between two rounds, still code 2 when a round is missed", () => {
  const t = 100_000_000;
  const at = (sinceOk: number, pollMs: number) => { const k: any = Object.create(RiskControllerKeeper.prototype); Object.assign(k, { o: { pollMs }, stats: { lastOkMs: t - sinceOk, consecutiveErrors: 0 }, alarms: new Map(), staleAlarms: new Map(), backoff: new Map(), risk: new Map(), roleAlarms: new Map(), recs: [], results: [], now: () => t, tickStartMs: null }); return k.health(10_000).code; };
  assert.equal(at(555_000, 600_000), 0);
  assert.equal(at(1_300_000, 600_000), 2);
  assert.equal(at(101_000, 10_000), 2);
});

test("one market that fails for good: only it is asked again, less and less often, and the others keep the pace of the poll", async (c) => {
  c.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 }); const k: any = Object.create(RiskControllerKeeper.prototype), read: Record<string, number[]> = { good: [], bad: [] }, stop = new AbortController();
  Object.assign(k, { o: { pollMs: 600_000 }, now: () => Date.now(), log: () => undefined, alarms: new Map(), cfgCache: new Map(), failed: new Set(), tickStartMs: null, markets: [{ name: "good" }, { name: "bad" }], stats: { ticks: 0, tickErrors: 0, consecutiveErrors: 0, failed: 0, lastOkMs: 1_000_000 }, tickMarket: async (m: { name: string }) => { read[m.name].push((Date.now() - 1_000_000) / 1000); if (m.name === "bad") throw new Error("no account"); } });
  const done = k.run(stop.signal); for (let i = 0; i < 3_590; i++) { for (let j = 0; j < 20; j++) await Promise.resolve(); c.mock.timers.tick(1_000); } stop.abort(); await done; assert.deepEqual(read.good, [0, 600, 1200, 1800, 2400, 3000]); assert.deepEqual(read.bad.slice(0, 6), [0, 30, 90, 210, 450, 600]); assert.ok(read.bad.length <= 14, `${read.bad.length}`);
});

test("a tick that failed is tried again after 30 s, not after the poll of 10 minutes; two missed polls are an alarm, three quick retries are not", async (c) => {
  c.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 }); const k: any = Object.create(RiskControllerKeeper.prototype), at: number[] = [], stop = new AbortController(); let bad = 2;
  Object.assign(k, { o: { pollMs: 600_000 }, now: () => Date.now(), log: () => undefined, alarms: new Map(), tickStartMs: null, stats: { ticks: 0, tickErrors: 0, consecutiveErrors: 0, lastOkMs: 1_000_000 }, failed: new Set(), tick: async () => { at.push((Date.now() - 1_000_000) / 1000); if (bad-- > 0) throw new Error("429"); k.stats.lastOkMs = Date.now(); } });
  const done = k.run(stop.signal); for (let i = 0; i < 700; i++) { for (let j = 0; j < 8; j++) await Promise.resolve(); c.mock.timers.tick(1_000); } stop.abort(); await done; assert.deepEqual(at, [0, 30, 90, 600]);
  const h = (since: number, errors: number, pollMs = 600_000) => { k.o.pollMs = pollMs; k.stats.consecutiveErrors = errors; k.stats.lastOkMs = Date.now() - since; return k.health(6_000).code; }; assert.equal(h(700_000, 5), 0); assert.equal(h(1_201_000, 25), 2); assert.equal(h(30_000, 3, 10_000), 2);
});
