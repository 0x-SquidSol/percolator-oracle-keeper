/**
 * rewrite/e2e/world.ts — a small cluster for the end-to-end tests: the REAL program files (Core, InsuranceModule, OracleAdapter, FeedRelay, Launcher, RiskController) in LiteSVM, and a `Connection`
 * that behaves like a node: reads carry their slot, sendTransaction simulates first and refuses with the node's words, a transaction lands one slot after it was sent, a blockhash dies,
 * a signature has a status. Time stands still between two calls and moves with `pass`; 0.4 s are one slot.
 *
 *   LEAN_REAL_PROGRAMS=1   run on the program files in ./programs (those of the stack on devnet, 24 Dec 2026) and litesvm of this repository. What is missing then is an error, not a skip. CI does this
 *   LEAN_ELF_CORE, LEAN_ELF_OURS, LITESVM_DIR   other program files (percolator, insurance_module, oracle_adapter / feed_relay, launcher, risk_controller), another litesvm
 *   CASE=NAME,...          only the cases whose name starts with one of these      SHARD=i/n   every n-th case of each file, from the i-th (0 is the first)
 * With none of the first four the end-to-end tests are skipped and say so.
 */
import base from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import bs58 from "bs58";
import { Keypair, PublicKey, SystemProgram, Transaction, type Connection, type TransactionInstruction, type VersionedTransaction } from "@solana/web3.js";
import * as core from "../vendor/core2/index.js";
import * as FR from "../vendor/companions/feedrelay.js";
import * as LC from "../vendor/companions/launcher.js";
import * as RC from "../vendor/companions/risk.js";
import { loadRewriteConfig } from "../config.js";
import { Keeper } from "../keeper.js";
import { readMarket, readPortfolio, mkt } from "../core.js";

const REAL = process.env.LEAN_REAL_PROGRAMS === "1", here = path.join(import.meta.dirname, "programs"), CORE = process.env.LEAN_ELF_CORE || (REAL ? here : ""), OURS = process.env.LEAN_ELF_OURS || (REAL ? here : ""), LITE = process.env.LITESVM_DIR || (REAL ? import.meta.dirname : "");
const files: Record<string, string> = { percolator: path.join(CORE, "percolator.so"), insurance_module: path.join(CORE, "insurance_module.so"), oracle_adapter: path.join(CORE, "oracle_adapter.so"), feed_relay: path.join(OURS, "feed_relay.so"), launcher: path.join(OURS, "launcher.so"), risk_controller: path.join(OURS, "risk_controller.so") };
/** the program before pools that trade by signed orders: tests that open positions against a pool directly */
export const OLD: Record<string, string> = { risk_controller: path.join(here, "risk_controller_v7.so"), /** (the relays from c42 on do not take that controller) */ feed_relay: path.join(here, "feed_relay_v7.so") };
/** the next Launcher, with a config that gives a fourth part of the fees to the pool */
export const FOUR: Record<string, string> = { launcher: path.join(here, "launcher_next.so") };
export const missing: string | false = !CORE || !OURS || !LITE ? "set LEAN_REAL_PROGRAMS=1 to run the end-to-end tests on the real programs" : Object.values(files).find((f) => !fs.existsSync(f)) ? `no ${Object.values(files).find((f) => !fs.existsSync(f))}` : false;
if (REAL && missing) throw new Error(missing);
const only = process.env.CASE?.split(",").filter(Boolean), [turn, turns] = (process.env.SHARD ?? "0/1").split("/").map(Number); let cases = 0, said = false;
if (!(turns >= 1 && turn >= 0 && turn < turns)) throw new Error(`SHARD=${process.env.SHARD}: i/n with i from 0 to n - 1`);
/** a case on the real programs */
export const test = (name: string, o: { skip?: boolean | string; timeout?: number }, f: (c: any) => Promise<void> | void) => { const mine = cases++ % turns === turn; return base(name, { ...o, skip: missing || o.skip || (only && !only.some((x) => name.startsWith(x)) ? "not asked" : mine ? false : "in another shard") }, (c) => { if (!said) { said = true; c.diagnostic(facts()); } return f(c); }); };
/** what a log has to say about itself: commit, time of a slot, program files. (Requests a minute: 60, the keeper's default, unless a case says otherwise) */
export const facts = (): string => {
  let commit = "unknown"; const git = (...a: string[]) => execFileSync("git", ["-C", import.meta.dirname, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try { commit = git("rev-parse", "HEAD") + (git("status", "--porcelain", "--untracked-files=no") ? " with changes" : ""); } catch { /* a copy without git */ }
  return JSON.stringify({ commit, slotMs: SLOT, requestsAMinute: 60, programs: Object.fromEntries(Object.entries(hashes()).map(([k, v]) => [k, v.slice(0, 16)])) });
};
export const hashes = (): Record<string, string> => Object.fromEntries(Object.entries(files).map(([k, f]) => [k, createHash("sha256").update(fs.readFileSync(f)).digest("hex")]));

const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"), LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
/** SLOT_MS=240: slots as fast as devnet's in December 2026 */ const SLOT = Number(process.env.SLOT_MS ?? 400);
export const U = 1_000_000n;
export interface Feed { name: string; key: PublicKey; feedId: Buffer; bump: number; idx: number; price: bigint; live: boolean }
export interface Launched { market: PublicKey; record: PublicKey; relay: PublicKey; creator: Keypair; feed: Feed }
export interface Trader { kp: Keypair; pfl: PublicKey }
interface Queued { raw: Buffer; tx: Transaction; sig: string; at: number; until: number }
/** the terms of a launched market (24 Dec): FeedRelay, 6 bps a step, 5 bps of funding in 8 hours */
export const TERMS: LC.LaunchParams = { imBps: 1_000n, mmBps: 500n, liqFeeBps: 100n, tradeFeeBps: 5n, maxMoveBps: 6n, maxOi: 1_000_000n * U, maxStaleness: 600n, minMm: 1_000n, fundingCfg: core.fundingCfg(5n) };

/** waits of the buffer pools as on devnet, in slots */ const WAITS: [bigint, bigint] = [150n, 4_500n];

export class World {
  readonly svm: any; private readonly lite: any;
  readonly ids = { percolator: Keypair.generate().publicKey, insurance_module: Keypair.generate().publicKey, oracle_adapter: Keypair.generate().publicKey, feed_relay: Keypair.generate().publicKey, launcher: Keypair.generate().publicKey, risk_controller: Keypair.generate().publicKey };
  readonly admin = Keypair.generate(); /** protocol owner: guardian of every relay */ readonly owner = Keypair.generate(); readonly keeperKey = Keypair.generate(); readonly mint = Keypair.generate().publicKey; readonly dex: { readonly publicKey: PublicKey }; readonly launcherCfg = Keypair.generate(); readonly registry = Keypair.generate();
  readonly vault: PublicKey; readonly pushProg = Keypair.generate().publicKey; readonly pythOwner = Keypair.generate().publicKey;
  readonly feeds: Feed[] = []; readonly launched: Launched[] = []; readonly traders: Trader[] = [];
  /** what the node makes of a list of accounts */ list: (rows: any[]) => any[] = (rows) => rows;
  /** ms of the test clock */ ms = 1_800_000_000_000; private frac = 0; /** of this world; the default is SLOT_MS */ slotMs = SLOT;
  private queue: Queued[] = []; private readonly statuses = new Map<string, { slot: number; err: unknown }>(); private hash = 0;
  /** what went to the chain: for the assertions */
  readonly landed: { sig: string; slot: number; ok: boolean; err: string | null; ops: string[]; keys: string[]; bytes: number; cu: number; logs: string[] }[] = []; readonly calls: { method: string; ms: number }[] = [];
  /** a test may break the node here: throw, or return something else than undefined */
  fault: (method: string, args: any[]) => unknown = () => undefined;
  readonly lines: string[] = [];
  /** something that happens while the keeper sleeps */
  readonly later: { ms: number; f: () => void }[] = [];

  /** `closed`: the dex of the public launch, where only the RiskController opens portfolios (its op 26 makes it) */
  constructor(private readonly other: Record<string, string> = {}, readonly closed = false) {
    this.lite = createRequire(path.join(path.resolve(LITE), "x.js"))("litesvm"); this.svm = new this.lite.LiteSVM().withSigverify(false).withBlockhashCheck(false).withTransactionHistory(0n); this.clock(1_000n);
    for (const k of [this.admin, this.owner, this.keeperKey]) this.set(k.publicKey, Buffer.alloc(0), SystemProgram.programId, 1_000_000_000_000);
    for (const [name, id] of Object.entries(this.ids)) this.program(id, fs.readFileSync(other[name] ?? files[name]));
    const m = Buffer.alloc(82); m.writeUInt32LE(1, 0); this.admin.publicKey.toBuffer().copy(m, 4); m.writeBigUInt64LE(1n << 62n, 36); m[44] = 6; m[45] = 1; this.set(this.mint, m, TOKEN);
    const P = this.ids.percolator, own = Keypair.generate(), pay = this.admin.publicKey; this.dex = closed ? { publicKey: RC.deriveClosedDex(this.ids.risk_controller, P, this.mint) } : own;
    if (closed) this.must(RC.makeDexIxs(this.ids.risk_controller, { percolator: P, mint: this.mint, payer: pay, tokenProgram: TOKEN, lamports: core.rentExempt(core.DEX_SIZE) })); else this.must(core.createDexIxs(P, { dex: this.dex.publicKey, payer: pay, mint: this.mint }), [own]); this.vault = core.deriveDexVault(P, this.dex.publicKey)[0];
    this.must([FR.initRoot(this.ids.feed_relay, { authority: this.admin.publicKey, registrar: this.admin.publicKey, pythPushProg: this.pushProg, ownerPyth: this.pythOwner })]);
    this.send([FR.setControl(this.ids.feed_relay, { registrar: this.admin.publicKey, control: this.ids.risk_controller })]); // (a relay before c40 does not know it)
    this.must([core.createProgramAccount({ payer: this.admin.publicKey, account: this.launcherCfg.publicKey, programId: this.ids.launcher, space: LC.LAUNCHER_CFG_SIZE }), core.createProgramAccount({ payer: this.admin.publicKey, account: this.registry.publicKey, programId: this.ids.launcher, space: LC.FEED_REGISTRY_SIZE })], [this.launcherCfg, this.registry]);
    this.must([this.launcherIx(this.launcherCfg.publicKey, this.registry.publicKey)], [this.launcherCfg, this.registry]);
  }
  launcherIx(cfg: PublicKey, registry: PublicKey) { return LC.initLauncher(this.ids.launcher, { cfg, registry, percolator: this.ids.percolator, dex: this.dex.publicKey, protocolOwner: this.owner.publicKey, insuranceModule: this.ids.insurance_module, oracleAdapter: this.ids.oracle_adapter, protocolBps: 2_000n, bufferBps: 1_200n, minTradeFeeBps: 5n, bufCooldown: WAITS[0], bufDelay: WAITS[1], feedOwners: [this.pythOwner], authority: this.admin.publicKey, feedRelay: this.ids.feed_relay, pythPushProg: this.pushProg, ...(this.other === FOUR ? { liquidity: { bps: 4_800n, riskController: this.ids.risk_controller } } : {}) }); }

  // ---- accounts and time
  set(k: PublicKey, data: Buffer, owner: PublicKey, lamports = 100_000_000, executable = false): void { this.svm.setAccount({ address: k.toBase58(), data: new Uint8Array(data), executable, lamports: BigInt(lamports), programAddress: owner.toBase58(), space: BigInt(data.length) }); }
  get(k: PublicKey): { data: Buffer; owner: PublicKey; lamports: number; executable: boolean } | null { const a = this.svm.getAccount(k.toBase58()); return !a || a.exists === false || a.lamports === 0n ? null : { data: Buffer.from(a.data), owner: new PublicKey(a.programAddress), lamports: Number(a.lamports), executable: a.executable }; }
  private program(id: PublicKey, code: Buffer): void {
    const pd = PublicKey.findProgramAddressSync([id.toBuffer()], LOADER)[0], d = Buffer.alloc(45 + code.length); d.writeUInt32LE(3, 0); d[12] = 1; this.admin.publicKey.toBuffer().copy(d, 13); code.copy(d, 45); this.set(pd, d, LOADER, 10_000_000_000);
    const p = Buffer.alloc(36); p.writeUInt32LE(2, 0); pd.toBuffer().copy(p, 4); this.set(id, p, LOADER, 10_000_000, true);
  }
  get slot(): number { return Number(this.svm.getClock().slot); }
  get unix(): bigint { return BigInt(Math.floor(this.ms / 1000)); }
  private clock(slot: bigint): void { const c = this.svm.getClock(); this.svm.setClock(new this.lite.Clock(slot, c.epochStartTimestamp, c.epoch, c.leaderScheduleEpoch, this.unix)); }
  /** time passes, slot by slot; what was sent lands; the price pusher posts every 20 s and whenever a price moved */
  pass(ms: number): void {
    this.frac += ms; while (this.frac >= this.slotMs) { this.frac -= this.slotMs; this.ms += this.slotMs; this.clock(BigInt(this.slot) + 1n); for (const f of this.feeds) if (f.live && this.slot % 15 === 0) this.post(f, f.price); /* (our robots agree every 15 slots; the relay of c43 pays for at most 25 slots of each agreement) */ this.land(); for (const x of this.later.splice(0)) if (x.ms <= this.ms) x.f(); else this.later.push(x); }
  }
  private land(): void { const q = this.queue; this.queue = []; for (const x of q) if (this.slot < x.at) this.queue.push(x); else if (this.slot <= x.until) this.statuses.set(x.sig, this.exec(x.tx, x.raw.length, x.sig)); }

  // ---- transactions
  /** slots until a sent transaction lands */ lag = 1;
  /** the leader has it, whatever the sender is told */
  accept(raw: Buffer): string { const tx = Transaction.from(raw), sig = bs58.encode(tx.signature!); this.signed.set(sig, { slot: this.signed.get(sig)?.slot ?? this.slot, tx }); if (!this.statuses.has(sig) && !this.queue.some((x) => x.sig === sig)) this.queue.push({ raw: Buffer.from(raw), tx, sig, at: this.slot + this.lag, until: this.slot + 150 }); return sig; }
  /** everything the keeper ever handed over */
  readonly signed = new Map<string, { slot: number; tx: Transaction }>();
  /** what a node that stands still from now on answers to a read */
  frozen(): (keys: PublicKey[]) => unknown { const slot = this.slot, was = new Map([...this.known].map((k) => [k, this.get(new PublicKey(k))])); return (keys) => ({ context: { slot }, value: keys.map((k) => was.get(k.toBase58()) ?? null) }); }
  private readonly known = new Set<string>();
  private shape(tx: Transaction) { const signatures: Record<string, Uint8Array> = {}; for (const s of tx.signatures) signatures[s.publicKey.toBase58()] = new Uint8Array(s.signature ?? Buffer.alloc(64)); return { messageBytes: new Uint8Array(tx.serializeMessage()), signatures }; }
  private verdict(res: any): { err: { index: number; code: number | null; text: string } | null; logs: string[]; cu: number } {
    const bad = res instanceof this.lite.FailedTransactionMetadata, meta = typeof res.meta === "function" ? res.meta() : res, logs = meta.logs(), cu = Number(meta.computeUnitsConsumed()); if (!bad) return { err: null, logs, cu };
    const e = res.err(), inner = typeof e?.err === "function" ? e.err() : null, text = String(res.toString()), code = typeof inner?.code === "number" ? inner.code : /Custom\((\d+)\)/.exec(text) ? Number(/Custom\((\d+)\)/.exec(text)![1]) : null, index = typeof e?.index === "number" ? e.index : Number(/InstructionError\(\s*(\d+)/.exec(text)?.[1] ?? 0);
    return { err: { index, code, text }, logs, cu };
  }
  private exec(tx: Transaction, bytes: number, sig: string): { slot: number; err: unknown } {
    const v = this.verdict(this.svm.sendTransaction(this.shape(tx))), names = new Map(Object.entries(this.ids).map(([k, id]) => [id.toBase58(), k])), ops = tx.instructions.filter((i) => names.has(i.programId.toBase58())).map((i) => `${names.get(i.programId.toBase58())}:${i.data[0]}`);
    this.landed.push({ sig, slot: this.slot, ok: !v.err, err: v.err ? `${v.err.index}:${v.err.code ?? v.err.text.slice(0, 80)}` : null, ops, keys: [...new Set(tx.instructions.flatMap((i) => i.keys.map((a) => a.pubkey.toBase58())))], bytes, cu: v.cu, logs: v.logs }); return { slot: this.slot, err: v.err ? { InstructionError: [v.err.index, { Custom: v.err.code }] } : null };
  }
  /** a transaction of somebody else, at once */
  send(ixs: TransactionInstruction[], signers: Keypair[] = []): { ok: boolean; code: number | null; logs: string[]; cu: number; bytes: number } {
    const tx = new Transaction({ feePayer: this.admin.publicKey, recentBlockhash: this.nextHash() }).add(...ixs), all = [this.admin, ...signers.filter((k) => ixs.some((i) => i.keys.some((x) => x.isSigner && x.pubkey.equals(k.publicKey))) && !k.publicKey.equals(this.admin.publicKey))]; tx.sign(...all);
    const bytes = tx.serialize({ requireAllSignatures: false }).length, v = this.verdict(this.svm.sendTransaction(this.shape(tx))); return { ok: !v.err, code: v.err?.code ?? null, logs: v.logs, cu: v.cu, bytes };
  }
  /** what would come of it now, without doing it: the accounts as they would be, or null when it is refused */
  would(ixs: TransactionInstruction[]): Map<string, Buffer> | null {
    const tx = new Transaction({ feePayer: this.admin.publicKey, recentBlockhash: this.nextHash() }).add(...ixs); tx.sign(this.admin); const r = this.svm.simulateTransaction(this.shape(tx)); if (this.verdict(r).err) return null;
    return new Map(r.postAccounts().map((x: any) => [String(x.address ?? x[0]), Buffer.from((x.data ?? x[1].data) as Uint8Array)]));
  }
  must(ixs: TransactionInstruction[], signers: Keypair[] = []) { const r = this.send(ixs, signers); if (!r.ok) throw new Error(`refused with ${r.code}\n${r.logs.join("\n")}`); return r; }
  private nextHash(): string { return bs58.encode(createHash("sha256").update(`h${this.hash++}`).digest()); }

  // ---- the node
  readonly conn: Connection = (() => {
    const w = this, call = <T>(method: string, f: (...a: any[]) => T) => async (...a: any[]): Promise<T> => { w.calls.push({ method, ms: w.ms }); const x = w.fault(method, a); if (x !== undefined) return (await x) as T; return f(...a); };
    const refused = (v: { err: { index: number; code: number | null; text: string } | null; logs: string[] }) => Object.assign(new Error(`Simulation failed. \nMessage: Transaction simulation failed: Error processing Instruction ${v.err!.index}: ${v.err!.code === null ? v.err!.text.slice(0, 120) : `custom program error: 0x${v.err!.code.toString(16)}`}. `), { logs: v.logs });
    return {
      rpcEndpoint: "http://127.0.0.1:0",
      getMultipleAccountsInfoAndContext: call("getMultipleAccounts", (keys: PublicKey[], o: any) => { if (keys.length > 100) throw new Error("too many accounts"); for (const k of keys) w.known.add(k.toBase58()); const cut = o?.dataSlice; return { context: { slot: w.slot }, value: keys.map((k) => { const a = w.get(k); return a && cut ? { ...a, data: a.data.subarray(cut.offset, cut.offset + cut.length) } : a; }) }; }),
      getProgramAccounts: call("getProgramAccounts", (program: PublicKey, o: any) => ({ context: { slot: w.slot }, value: w.list(w.svm.getProgramAccounts(program.toBase58()).sort((x: any, y: any) => (x.address < y.address ? -1 : 1)).filter((a: any) => o.filters.every((f: any) => ("dataSize" in f ? a.data.length === f.dataSize : (() => { const b = bs58.decode(f.memcmp.bytes); return Buffer.from(a.data.slice(f.memcmp.offset, f.memcmp.offset + b.length)).equals(Buffer.from(b)); })()))).map((a: any) => ({ pubkey: new PublicKey(a.address), account: { data: Buffer.from(a.data), owner: program, lamports: Number(a.lamports), executable: false } }))) })),
      getLatestBlockhash: call("getLatestBlockhash", () => ({ blockhash: w.nextHash(), lastValidBlockHeight: w.slot + 150 })),
      getEpochInfo: call("getEpochInfo", () => ({ blockHeight: w.slot, absoluteSlot: w.slot })),
      getSignatureStatuses: call("getSignatureStatuses", (sigs: string[]) => ({ context: { slot: w.slot }, value: sigs.map((s) => { const x = w.statuses.get(s); return x ? { slot: x.slot, err: x.err, confirmations: null, confirmationStatus: w.slot - x.slot >= 32 ? "finalized" : "confirmed" } : null; }) })),
      simulateTransaction: call("simulateTransaction", (tx: VersionedTransaction) => { const m = tx.message, v = w.verdict(w.svm.simulateTransaction({ messageBytes: new Uint8Array(m.serialize()), signatures: { [w.keeperKey.publicKey.toBase58()]: new Uint8Array(64) } })); return { context: { slot: w.slot }, value: { err: v.err ? { InstructionError: [v.err.index, { Custom: v.err.code }] } : null, logs: v.logs } }; }),
      sendRawTransaction: call("sendTransaction", (raw: Buffer, o: any) => {
        const tx = Transaction.from(raw), sig = bs58.encode(tx.signature!); if (raw.length > 1_232) throw new Error("transaction too large"); if (w.statuses.has(sig)) return sig; // a node that has it already
        if (!o?.skipPreflight) { const v = w.verdict(w.svm.simulateTransaction(w.shape(tx))); if (v.err) throw refused(v); }
        return w.accept(raw);
      }),
    } as unknown as Connection;
  })();

  // ---- prices
  post(f: Feed, price: bigint): void {
    f.price = price; const b = Buffer.alloc(134); b.writeBigUInt64LE(0xcdf47e9d6323f122n, 0); b[40] = 1; f.feedId.copy(b, 41); b.writeBigInt64LE(price, 73); b.writeBigUInt64LE(price / 5_000n, 81); b.writeInt32LE(-6, 89); b.writeBigInt64LE(this.unix, 93); b.writeBigInt64LE(this.unix - 1n, 101); b.writeBigUInt64LE(BigInt(this.slot), 125); this.set(f.key, b, this.pythOwner, 5_000_000);
  }
  /** a Pyth price that the relay root and the launcher both know */
  feed(name: string, price: bigint): Feed {
    const idx = this.feeds.length, feedId = createHash("sha256").update(name).digest(), [key, bump] = LC.derivePushFeed(this.pushProg, 0, feedId), f: Feed = { name, key, feedId, bump, idx, price, live: true }; this.post(f, price);
    this.must([FR.registerSource(this.ids.feed_relay, { registrar: this.admin.publicKey, source: key, sourceType: FR.SOURCE_PYTH_V2, shard: 0, bump }), LC.registerFeed(this.ids.launcher, { cfg: this.launcherCfg.publicKey, registry: this.registry.publicKey, protocolOwner: this.owner.publicKey, feed: key, feedType: 1, shard: 0, bump })], [this.owner]); this.feeds.push(f); return f;
  }

  // ---- launches, exactly the instructions that the app sends
  launchIxs(feed: Feed, o: { terms?: Partial<LC.LaunchParams>; guardian?: PublicKey; relay?: Partial<FR.InitRelayParams>; cls?: 0 | 1; cfg?: PublicKey } = {}) {
    const P = this.ids, market = Keypair.generate(), record = Keypair.generate(), relay = Keypair.generate(), creator = Keypair.generate(); this.set(creator.publicKey, Buffer.alloc(0), SystemProgram.programId, 1_000_000_000);
    const [split, bump] = LC.deriveSplitPda(P.launcher, record.publicKey), [pool, bufBump] = LC.deriveBufferPool(P.insurance_module, market.publicKey, ...WAITS), [pda, pdaBump] = FR.deriveRelayPda(P.feed_relay, relay.publicKey), pay = this.admin.publicKey, cfg = o.cfg ?? this.launcherCfg.publicKey;
    const [adapterPda, adapterBump] = core.deriveOracleAuth(P.oracle_adapter, relay.publicKey), adapter = o.cls === 0;
    const first = [core.createProgramAccount({ payer: pay, account: market.publicKey, programId: P.percolator, space: core.MARKET_SIZE }), core.createProgramAccount({ payer: pay, account: record.publicKey, programId: P.launcher, space: LC.MARKET_RECORD_SIZE }),
      LC.launchMarket(P.launcher, { cfg, record: record.publicKey, creator: creator.publicKey, percolator: P.percolator, dex: this.dex.publicKey, market: market.publicKey, mint: this.mint, oracleAuth: adapter ? adapterPda : pda, splitPda: split, bump, bufBump, params: { ...TERMS, bufferAuth: pool, ...o.terms }, oracleCfg: relay.publicKey, oracleBump: adapter ? adapterBump : pdaBump, oracleClass: o.cls ?? 1 })];
    const second = [core.createProgramAccount({ payer: pay, account: relay.publicKey, programId: P.feed_relay, space: FR.RELAY_CFG_SIZE }), FR.initRelay(P.feed_relay, { cfg: relay.publicKey, percolator: P.percolator, source: feed.key, guardian: o.guardian ?? this.owner.publicKey, feedOrMarket: market.publicKey, params: { sourceType: FR.SOURCE_PYTH_V2, mode: 1, maxSourceAge: 60n, maxConfBps: 200n, feedId: feed.feedId, multBps: 10_000n, minFundDt: 1n, pdaBump, rootIdx: feed.idx, ...o.relay } }),
      core.insInitPool(P.insurance_module, { payer: pay, market: market.publicKey, dex: this.dex.publicKey, quoteMint: this.mint, percolatorProgram: P.percolator, cooldownSlots: WAITS[0], withdrawDelaySlots: WAITS[1], poolKind: 1 })];
    return { first, second, signers: [market, record, creator], second_: [relay], l: { market: market.publicKey, record: record.publicKey, relay: relay.publicKey, creator, feed } as Launched };
  }
  launch(feed: Feed, o: Parameters<World["launchIxs"]>[1] = {}): Launched { const x = this.launchIxs(feed, o); this.must(x.first, x.signers); if (o?.cls !== 0) this.must(x.second, x.second_); this.launched.push(x.l); return x.l; }
  /** the creator's RiskController with its pool */
  controller(l: Launched, money: bigint, dials: Partial<RC.Dials> = {}): { cfg: PublicKey; lp: Trader } {
    const P = this.ids, cfg = RC.deriveRiskCfg(P.risk_controller, l.market, l.creator.publicKey)[0], [rcPda, bump] = RC.deriveRcPda(P.risk_controller, cfg), lp = Keypair.generate(), c = l.creator.publicKey;
    this.must([...RC.prepareCfgIxs(P.risk_controller, { market: l.market, creator: c, payer: this.admin.publicKey, lamports: core.rentExempt(RC.RC_CFG_SIZE) }), core.createProgramAccount({ payer: this.admin.publicKey, account: lp.publicKey, programId: P.percolator, space: core.PORTFOLIO_SIZE }),
      RC.initRisk(P.risk_controller, { cfg, payer: c, percolator: P.percolator, dex: this.dex.publicKey, market: l.market, lpPortfolio: lp.publicKey, rcPda, bump, launcherRecord: l.record, dials: { lambdaBps: 10_000n, kinkBps: 5_000n, utilMaxBps: 100n, spreadBps: 20n, lLaunch: 1_000n, thr: [5_000n * U, 20_000n * U, 100_000n * U], lev: [1_000n, 1_000n, 1_000n], epochSlots: 100n, minAgeSlots: 0n, reportTtl: 216_000n, nFloorAtoms: 200n * U, venueMode: 0, attMaxTier: 1, riskAuth: Keypair.generate().publicKey, lpAuth: Keypair.generate().publicKey, riskKey: Keypair.generate().publicKey, ...dials } })], [l.creator, lp]);
    this.deposit(lp.publicKey, money); return { cfg, lp: { kp: l.creator, pfl: lp.publicKey } };
  }

  // ---- people
  deposit(pfl: PublicKey, amount: bigint): void {
    const src = Keypair.generate().publicKey, b = Buffer.alloc(165); this.mint.toBuffer().copy(b, 0); this.admin.publicKey.toBuffer().copy(b, 32); b.writeBigUInt64LE(amount, 64); b[108] = 1; this.set(src, b, TOKEN);
    this.must([core.depositCollateral(this.ids.percolator, { dex: this.dex.publicKey, mint: this.mint, vault: this.vault, portfolio: pfl, depositor: this.admin.publicKey, sourceToken: src, amount })]);
  }
  buffer(market: PublicKey, amount: bigint, insurance = false): void {
    const src = Keypair.generate().publicKey, b = Buffer.alloc(165); this.mint.toBuffer().copy(b, 0); this.admin.publicKey.toBuffer().copy(b, 32); b.writeBigUInt64LE(amount, 64); b[108] = 1; this.set(src, b, TOKEN);
    this.must([(insurance ? core.depositInsurance : core.depositBuffer)(this.ids.percolator, { dex: this.dex.publicKey, mint: this.mint, vault: this.vault, market, depositor: this.admin.publicKey, sourceToken: src, amount })]);
  }
  /** An account without a seat. In the closed dex no such account can exist: there it stands for a seat, and saves the test a pool. (The dex would have to sign; the test chain does not check that) */
  trader(money: bigint, kp = Keypair.generate()): Trader { const p = Keypair.generate(); if (!this.get(kp.publicKey)) this.set(kp.publicKey, Buffer.alloc(0), SystemProgram.programId, 1_000_000_000); const ixs = core.createPortfolioIxs(this.ids.percolator, { dex: this.dex.publicKey, portfolio: p.publicKey, owner: kp.publicKey, payer: this.admin.publicKey }); if (this.closed) for (const x of ixs[1].keys) if (x.pubkey.equals(this.dex.publicKey)) x.isSigner = true; this.must(ixs, [p, kp]); if (money > 0n) this.deposit(p.publicKey, money); const t = { kp, pfl: p.publicKey }; this.traders.push(t); return t; }
  M(k: PublicKey) { return readMarket(k, this.get(k)!.data); }
  P(k: PublicKey | Trader) { const p = "pfl" in k ? k.pfl : k; return readPortfolio(p, this.get(p)!.data); }
  /** both are refreshed, then `buyer` buys `qty` contracts from `seller` at the mark */
  tradeIxs(market: PublicKey, buyer: Trader, seller: Trader, qty: bigint): TransactionInstruction[] {
    const P = this.ids.percolator, dex = this.dex.publicKey, a = this.P(buyer), b = this.P(seller), all = new Map<string, core.MarketKey>([...core.marketsOf(a), ...core.marketsOf(b), { market, marketId: this.M(market).marketId }].map((m) => [m.market.toBase58(), m])), list = [...all.values()].sort((x, y) => (x.marketId < y.marketId ? -1 : 1)), fresh = (p: typeof a) => (p.legs.length ? [core.refreshPortfolio(P, { dex, portfolio: new PublicKey(p.key), markets: core.marketsOf(p).map((m) => m.market) })] : []);
    return [...fresh(a), ...fresh(b), core.trade(P, { dex, buyerPortfolio: buyer.pfl, sellerPortfolio: seller.pfl, buyer: buyer.kp.publicKey, seller: seller.kp.publicKey, orders: list.map((m) => ({ market: m.market, qty: m.market.equals(market) ? qty : 0n })) })];
  }
  trade(market: PublicKey, buyer: Trader, seller: Trader, qty: bigint) { return this.must(this.tradeIxs(market, buyer, seller, qty), [buyer.kp, seller.kp]); }
  /** the vault holds exactly what portfolios and markets say */
  conserved(): bigint {
    const all = this.svm.getProgramAccounts(this.ids.percolator.toBase58()).map((a: any) => ({ key: a.address as string, data: Buffer.from(a.data) })); let sum = 0n;
    for (const a of all) if (a.data.length === core.PORTFOLIO_SIZE) { const p = readPortfolio(a.key, a.data); sum += p.capital + p.totalLockedMm; } else if (a.data.length === core.MARKET_SIZE) { const m = readMarket(a.key, a.data); sum += m.realizedPool + m.insurance + m.rewardAccrued + m.buffer; }
    return this.get(this.vault)!.data.readBigUInt64LE(64) - sum;
  }

  // ---- the keeper
  manifest(o: { official?: Record<string, Launched> } = {}): any {
    return { schema: "percolator-lean-stack/1", network: "local", coreRules: "rewrite-v1", dex: this.dex.publicKey.toBase58(), mint: this.mint.toBase58(), singletons: { launcherCfg: this.launcherCfg.publicKey.toBase58() }, programs: Object.fromEntries(Object.entries(this.ids).map(([k, id]) => [k, { id: id.toBase58() }])),
      markets: Object.fromEntries(Object.entries(o.official ?? {}).map(([s, l]) => [s, { market: l.market.toBase58(), oracle: "feed_relay", relayCfg: l.relay.toBase58() }])) };
  }
  keeper(o: { official?: Record<string, Launched>; /** takeover portfolios for the markets of the manifest */ takers?: PublicKey[]; /** and for those that users launched */ userTakers?: PublicKey[]; journal?: string | null; live?: boolean; /** price changes are told at once */ told?: boolean; env?: Record<string, string> } = {}): Keeper {
    const cfg = loadRewriteConfig(this.manifest(o), { LIQ_PORTFOLIOS: (o.takers ?? []).map((k) => k.toBase58()).join(","), LIQ_USER_PORTFOLIOS: (o.userTakers ?? []).map((k) => k.toBase58()).join(","), ...o.env });
    return new Keeper({ cfg, conn: this.conn, watch: o.told ? this.ws : null, payer: this.keeperKey, live: o.live ?? true, journal: o.journal ?? null, now: () => this.ms, log: (l) => { this.lines.push(`${this.slot} ${l}`); if (process.env.VERBOSE) console.log(`${this.slot} ${l}`); } });
  }
  /** the websocket: who listens to what; `tell` passes on what an account says now, and waits until the keeper has done what it does about it */
  readonly listens = new Map<number, { key: string; program: boolean; size: number; /** the first byte of a second filter, and where */ byte?: [number, number]; f: (...a: any[]) => void }>(); private subs = 0;
  readonly ws: any = { onAccountChange: (k: PublicKey, f: any) => { this.listens.set(++this.subs, { key: k.toBase58(), program: false, size: 0, f }); return this.subs; }, onProgramAccountChange: (k: PublicKey, f: any, o: any) => { this.listens.set(++this.subs, { key: k.toBase58(), program: true, size: o.filters[0].dataSize, ...(o.filters[1] ? { byte: [o.filters[1].memcmp.offset, bs58.decode(o.filters[1].memcmp.bytes)[0]] as [number, number] } : {}), f }); return this.subs; }, removeAccountChangeListener: async (id: number) => { this.listens.delete(id); } };
  async tell(k: PublicKey): Promise<void> { const a = this.get(k)!, c = { slot: this.slot }; for (const x of [...this.listens.values()]) if (x.program ? x.key === a.owner.toBase58() && x.size === a.data.length && (!x.byte || a.data[x.byte[0]] === x.byte[1]) : x.key === k.toBase58()) if (x.program) x.f({ accountId: k, accountInfo: a }, c); else x.f(a, c); for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); }
  /** a takeover portfolio of the keeper */
  taker(money: bigint): Trader { return this.trader(money, this.keeperKey); }
  /** runs the keeper for `ms` of test time, or until `done` */
  async run(k: Pick<Keeper, "round" | "quiet">, ms: number, done?: () => boolean): Promise<number> {
    const t0 = this.ms, end = t0 + ms; while (this.ms < end) { const pause = await k.round(); await k.quiet(); if (done?.()) break; this.pass(Math.max(this.slotMs, pause)); } return this.ms - t0;
  }
  /** requests in the last `ms`, by method */
  requests(ms: number): Record<string, number> { const out: Record<string, number> = {}; for (const c of this.calls) if (c.ms > this.ms - ms) out[c.method] = (out[c.method] ?? 0) + 1; return out; }
}
export { core, FR, LC, RC, mkt };
