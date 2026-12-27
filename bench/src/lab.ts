/**
 * The chain and the node, as the keeper sees them. The chain IS the compiled programs (LiteSVM called without its JavaScript coat: a takeover takes 0.1 ms, no copy in TypeScript would be faster), so prices,
 * margins and refusals are not modelled but real. What is modelled is around them: slots, a node with a budget, answers that take time or come late, requests that fail, transactions that land some slots later or
 * never, other people who crank, and what the crowd's actors do between two steps of the keeper.
 */
import * as fs from "node:fs"; import * as path from "node:path"; import bs58 from "bs58";
import { PublicKey, Transaction, VersionedTransaction, type Connection, type TransactionInstruction } from "@solana/web3.js";
import { core, FR, U, type Feed, type Launched, type Trader } from "./lab/world.js";
import { SeatWorld, type Pool } from "./lab/seatworld.js";
import { Time, rng } from "./time.js";
import type { Node, Spec } from "./spec.js";
import { simulateRefresh, math } from "../../src/lean/rewrite/vendor/core2/index.js";
import { readMarket, readPortfolio } from "../../src/lean/rewrite/core.js";

const { MktOff, PflOff, LegOff, PORTFOLIO_SIZE, PORTFOLIO_HEADER_SIZE, LEG_SIZE, MARKET_SIZE } = core as any;
export interface Mk { key: PublicKey; name: string; kind: string; l: Launched; feed: Feed; crank: Buffer; every: number; i: number; group: number; pool?: Pool; base: number;
  /** read from the account */ mark: number; kL: bigint; kS: bigint; oiL: number; oiS: number; rawL: number; rawS: number; /** Core's own margin: from there on op 22 waits for the mark (c47) */ core: number; mm: number; minMm: number; fee: number; move: number; status: number; buffer: number; last: number; halted?: boolean }
export interface LegF { m: Mk; side: 1 | -1; units: bigint; un: number; entry: bigint; unpaid: number }
export interface Look { /** money without gains, gains not paid yet, maintenance margin of all positions: dollars */ money: number; gains: number; mm: number; broke: boolean; trouble: boolean }
interface Sent { raw: Buffer; tx: Transaction; sig: string; at: number; until: number }
/** The RiskController closes seats of a user's pool from this share of the way between maintenance and opening margin on (12.5 % with 10 and 20). Programs before pools that take contracts over close at the maintenance margin */
const LINE = fs.existsSync(path.join(process.env.LEAN_ELF_OURS ?? "", "risk_controller_v7.so")) ? 0.25 : 0;
const pks = new Map<string, PublicKey>(), pkOf = (b: Uint8Array): PublicKey => { const t = Buffer.from(b).toString("latin1"); let k = pks.get(t); if (!k) { k = new PublicKey(b); const s = k.toBase58(); Object.defineProperty(k, "toBase58", { value: () => s }); pks.set(t, k); } return k; };

export class Lab extends SeatWorld {
  readonly inner: any; slotNo = 1_000; readonly mk: Mk[] = []; readonly byKey = new Map<string, Mk>(); private readonly dirty = new Set<string>(); private readonly legs = new Map<string, { money: number; legs: LegF[] }>();
  readonly rnd: () => number; readonly time: Time; readonly node: Node; readonly slotMs: number; private tokens: number; private filled: number; open = false;
  requests = 0; refused429 = 0; readonly methods: Record<string, number> = {}; readonly unknown = new Set<string>(); sentTx = 0; landedOk = 0; landedBad = 0; readonly fails = new Map<string, number>();
  private readonly mail: Sent[] = []; private readonly fate = new Map<string, { slot: number; err: unknown }>();
  /** what the actors do: right before a simulation or a landing that names a victim */ before: (when: "sim" | "land", victims: string[]) => "refuse" | void = () => undefined; readonly simmed = new Map<string, number>();
  /** told about every transaction of the keeper that worked */ served: (op: number, victims: string[], slot: number) => void = () => undefined; closing: (victims: string[]) => void = () => undefined;
  readonly ticks: (() => void)[] = []; delay: (tx: Transaction) => number = () => 0;

  constructor(s: Spec, time: Time) {
    super(s.which === "launch"); this.time = time; this.node = s.node; this.rnd = rng(`node ${s.seed}`); this.slotMs = s.slotMs; this.inner = (this.svm as any).inner; this.tokens = s.node.burst ?? Math.max(20, s.node.rate); this.filled = time.now; this.ms = time.now; this.setSlot();
    const tick = () => { this.time.at(this.time.now + this.slotMs, tick); this.slotNo++; this.ms = this.time.now; this.setSlot(); this.cranks(); this.deliver(); for (const f of this.ticks) f(); }; time.at(time.now + this.slotMs, tick);
  }
  override get slot(): number { return this.slotNo ?? 1_000; }
  private setSlot(): void { (this as any).clock(BigInt(this.slotNo)); }
  override get(k: PublicKey): any { const inner = this.inner; if (!inner) return super.get(k); const a = inner.getAccount(k.toBytes()); if (a === null) return null; const l = Number(a.lamports()); return l === 0 ? null : { data: Buffer.from(a.data()), owner: pkOf(a.owner()), lamports: l, executable: a.executable() }; }
  override set(k: PublicKey, data: Buffer, owner: PublicKey, lamports = 100_000_000, executable = false): void { super.set(k, data, owner, lamports, executable); this.dirty?.add(k.toBase58()); }

  // ---- transactions
  private verdictOf(r: any) { return (this as any).verdict(r); }
  raw(b: Buffer, sim: boolean): { err: any; logs: string[]; cu: number } { const v = (b[1 + 64 * b[0]] & 0x80) !== 0, i = this.inner; return this.verdictOf(sim ? (v ? i.simulateVersionedTransaction(b) : i.simulateLegacyTransaction(b)) : v ? i.sendVersionedTransaction(b) : i.sendLegacyTransaction(b)); }
  build(ixs: TransactionInstruction[], signers: any[] = []): Buffer { const tx = new Transaction({ feePayer: this.admin.publicKey, recentBlockhash: PublicKey.default.toBase58() }).add(...ixs), all = [this.admin, ...signers.filter((k) => ixs.some((i) => i.keys.some((x) => x.isSigner && x.pubkey.equals(k.publicKey))) && !k.publicKey.equals(this.admin.publicKey))]; tx.sign(...all); return tx.serialize({ verifySignatures: false, requireAllSignatures: false }); }
  override send(ixs: TransactionInstruction[], signers: any[] = []) { if (!this.inner) return super.send(ixs, signers); const b = this.build(ixs, signers), v = this.raw(b, false); if (!v.err) for (const i of ixs) for (const k of i.keys) if (k.isWritable) this.dirty.add(k.pubkey.toBase58()); return { ok: !v.err, code: v.err?.code ?? null, logs: v.logs, cu: v.cu, bytes: b.length }; }

  /** victims that a transaction names: Core 12 and 15, RiskController 18 and 22 */
  targets(tx: Transaction): { op: number; who: string[] }[] {
    const out: { op: number; who: string[] }[] = []; for (const i of tx.instructions) { const op = i.data[0]; if (i.programId.equals(this.ids.percolator)) { if (op === 12 || op === 15) out.push({ op, who: [i.keys[1].pubkey.toBase58()] }); } else if (i.programId.equals(this.ids.risk_controller)) { if (op === 18) out.push({ op, who: [i.keys[4].pubkey.toBase58()] }); if (op === 22) out.push({ op, who: i.keys.slice(8).filter((_, j) => j % 3 === 0).map((k) => k.pubkey.toBase58()) }); } } return out;
  }
  private deliver(): void {
    const q = this.mail.splice(0); for (const x of q) { if (this.slotNo < x.at) { this.mail.push(x); continue; } if (this.slotNo > x.until) continue; const t = this.targets(x.tx), who = t.flatMap((y) => y.who); if (who.length) { this.before("land", who); this.closing(who); }
      const v = this.raw(x.raw, false); this.fate.set(x.sig, { slot: this.slotNo, err: v.err ? { InstructionError: [v.err.index, { Custom: v.err.code }] } : null });
      if (v.err) { this.landedBad++; const k = `${t[0]?.op ?? "-"}:${v.err.code}`; this.fails.set(k, (this.fails.get(k) ?? 0) + 1); } else { this.landedOk++; ((this as any).cus ??= []).push(v.cu); for (const i of x.tx.instructions) for (const k of i.keys) if (k.isWritable) this.dirty.add(k.pubkey.toBase58()); for (const y of t) this.served(y.op, y.who, this.slotNo); } }
  }
  override accept(raw: Buffer): string {
    const tx = Transaction.from(raw), sig = bs58.encode(tx.signature!); if (this.fate.has(sig) || this.mail.some((x) => x.sig === sig)) return sig; this.sentTx++; if (this.rnd() < (this.node.drop ?? 0)) return sig;
    this.mail.push({ raw: Buffer.from(raw), tx, sig, at: this.slotNo + 1 + Math.floor(this.rnd() * (this.node.lag ?? 1)) + this.delay(tx), until: this.slotNo + 150 }); return sig;
  }

  // ---- the node
  private async ask<T>(method: string, f: () => T, extra = 0): Promise<T> {
    this.requests++; this.methods[method] = (this.methods[method] ?? 0) + 1; const n = this.node, t = this.time, trip = n.latency * (0.6 + 0.8 * this.rnd()); await t.sleep(trip / 2); const most = n.burst ?? Math.max(20, n.rate);
    if (this.open) { this.tokens = Math.min(most, this.tokens + ((t.now - this.filled) * n.rate) / 1_000); this.filled = t.now; if (this.tokens < 1) { this.refused429++; await t.sleep(trip / 2); throw new Error("429 Too Many Requests"); } this.tokens--; }
    if (this.open && this.rnd() < (n.fail ?? 0)) { await t.sleep(trip / 2); throw new Error("fetch failed"); } let x: T | undefined, bad: unknown; try { x = f(); } catch (e) { bad = e; } await t.sleep(trip / 2 + extra + (this.open && this.rnd() < (n.late ?? 0) ? 2_000 + 10_000 * this.rnd() : 0)); if (bad) throw bad; return x as T;
  }
  private sim(b: Buffer, tx: Transaction | null, how: "sim" | "send") {
    const who = tx ? this.targets(tx).flatMap((x) => x.who) : []; if (who.length) { const first = how === "sim" || who.some((k) => (this.simmed.get(k) ?? -99) < this.slotNo - 10); if (how === "sim") for (const k of who) this.simmed.set(k, this.slotNo); if (first && this.before("sim", who) === "refuse") return { err: { index: 2, code: 116, text: "refused by the bench" }, logs: [] as string[], cu: 0 }; } return this.raw(b, true);
  }
  readonly rpc: Connection = (() => {
    const w = this, said = (v: any) => (v.err ? { InstructionError: [v.err.index, { Custom: v.err.code }] } : null), ctx = () => ({ slot: w.slotNo }), acct = (k: PublicKey, cut?: any) => { const a = w.get(k); return a && cut ? { ...a, data: a.data.subarray(cut.offset, cut.offset + cut.length) } : a; };
    const f: any = {
      rpcEndpoint: "http://127.0.0.1:0", commitment: "confirmed",
      getMultipleAccountsInfoAndContext: (keys: PublicKey[], o: any) => w.ask("getMultipleAccounts", () => { if (keys.length > 100) throw new Error("too many accounts"); return { context: ctx(), value: keys.map((k) => acct(k, o?.dataSlice)) }; }),
      getMultipleAccountsInfo: (keys: PublicKey[], o: any) => w.ask("getMultipleAccounts", () => { if (keys.length > 100) throw new Error("too many accounts"); return keys.map((k) => acct(k, o?.dataSlice)); }),
      getAccountInfo: (k: PublicKey, o: any) => w.ask("getAccountInfo", () => acct(k, o?.dataSlice)), getAccountInfoAndContext: (k: PublicKey, o: any) => w.ask("getAccountInfo", () => ({ context: ctx(), value: acct(k, o?.dataSlice) })),
      getProgramAccounts: (program: PublicKey, o: any) => { let n = 0; return w.ask("getProgramAccounts", () => { /* (LiteSVM's own order is another one each time) */ const all = [...w.inner.getProgramAccounts(program.toBytes())].map((x: any) => ({ address: x.address, account: x.account.bind(x), k: Buffer.from(x.address) })).sort((p: any, q: any) => Buffer.compare(p.k, q.k)), size = o?.filters?.find((x: any) => "dataSize" in x)?.dataSize, mem = (o?.filters ?? []).filter((x: any) => x.memcmp).map((x: any) => ({ at: x.memcmp.offset, b: bs58.decode(x.memcmp.bytes) })), out: any[] = [];
        for (const x of all) { const a = x.account(), data = a.data(); if (size !== undefined && data.length !== size) continue; const d = Buffer.from(data); if (!mem.every((q: any) => d.subarray(q.at, q.at + q.b.length).equals(q.b))) continue; const cut = o?.dataSlice; out.push({ pubkey: pkOf(x.address), account: { data: cut ? d.subarray(cut.offset, cut.offset + cut.length) : d, owner: program, lamports: Number(a.lamports()), executable: false } }); } if (w.node.gaps && w.rnd() < w.node.gaps) for (let i = Math.max(1, Math.round(out.length / 25)); i > 0 && out.length > 1; i--) out.splice(Math.floor(w.rnd() * out.length), 1); n = out.length; return o?.withContext ? { context: ctx(), value: out } : out; }, 200).then(async (x) => { await w.time.sleep(n * 0.05); return x; }); },
      getLatestBlockhash: () => w.ask("getLatestBlockhash", () => ({ blockhash: (w as any).nextHash(), lastValidBlockHeight: w.slotNo + 150 })), getLatestBlockhashAndContext: () => w.ask("getLatestBlockhash", () => ({ context: ctx(), value: { blockhash: (w as any).nextHash(), lastValidBlockHeight: w.slotNo + 150 } })),
      getEpochInfo: () => w.ask("getEpochInfo", () => ({ blockHeight: w.slotNo, absoluteSlot: w.slotNo })), getSlot: () => w.ask("getSlot", () => w.slotNo), getBlockHeight: () => w.ask("getBlockHeight", () => w.slotNo), getBalance: (k: PublicKey) => w.ask("getBalance", () => w.get(k)?.lamports ?? 0), getRecentPrioritizationFees: () => w.ask("getRecentPrioritizationFees", () => []),
      getSignatureStatuses: (sigs: string[]) => w.ask("getSignatureStatuses", () => ({ context: ctx(), value: sigs.map((s) => { const x = w.fate.get(s); return x ? { slot: x.slot, err: x.err, confirmations: null, confirmationStatus: w.slotNo - x.slot >= 32 ? "finalized" : "confirmed" } : null; }) })),
      simulateTransaction: (tx: any) => w.ask("simulateTransaction", () => { let raw: Buffer, legacy: Transaction | null = null; if (tx instanceof VersionedTransaction || tx.message) { const m = Buffer.from(tx.message.serialize()), n = m[0] & 0x80 ? m[1] : m[0]; raw = Buffer.concat([Buffer.from([n]), Buffer.alloc(64 * n), m]); } else raw = tx.serialize({ verifySignatures: false, requireAllSignatures: false }); try { legacy = Transaction.from(raw); } catch { /* a versioned one */ } const v = w.sim(raw, legacy, "sim"); return { context: ctx(), value: { err: said(v), logs: v.logs, unitsConsumed: v.cu } }; }),
      sendRawTransaction: (raw0: any, o: any) => w.ask("sendTransaction", () => { const raw = Buffer.from(raw0); if (raw.length > 1_232) throw new Error("transaction too large"); const tx = Transaction.from(raw); if (!o?.skipPreflight && !w.fate.has(bs58.encode(tx.signature!))) { const v = w.sim(raw, tx, "send"); if (v.err) throw Object.assign(new Error(`Simulation failed. \nMessage: Transaction simulation failed: Error processing Instruction ${v.err.index}: ${v.err.code === null ? v.err.text.slice(0, 120) : `custom program error: 0x${v.err.code.toString(16)}`}. `), { logs: v.logs }); } const sig = w.accept(raw); if (w.open && w.rnd() < (w.node.lost ?? 0)) throw new Error("fetch failed"); return sig; }),
    };
    return new Proxy(f, { get: (t, k) => { if (k in t || typeof k === "symbol" || k === "then" || k === "toJSON") return t[k]; w.unknown.add(String(k)); return () => Promise.reject(new Error(`the node of the bench does not know ${String(k)}: add it in bench/src/lab.ts`)); } }) as Connection;
  })();
  /** the websocket, 150 ms behind */
  say(f: Feed): void { if (this.listens.size) this.time.at(this.time.now + 150, () => { void this.tell(f.key); }); }
  override async tell(k: PublicKey): Promise<void> { const a = this.get(k)!, c = { slot: this.slotNo }; for (const x of [...this.listens.values()]) if (x.program ? x.key === a.owner.toBase58() && x.size === a.data.length : x.key === k.toBase58()) if (x.program) x.f({ accountId: k, accountInfo: a }, c); else x.f(a, c); }

  // ---- markets
  /** the crank of a stranger: since c40 the relay wants the pool as well, as soon as there is one */
  crankTx(l: Launched, pool?: Pool) { return this.build([FR.crank(this.ids.feed_relay, { cfg: l.relay, market: l.market, source: l.feed.key, relayPda: FR.deriveRelayPda(this.ids.feed_relay, l.relay)[0], percolator: this.ids.percolator, ...(pool ? { pool: { cfg: pool.cfg, lpPortfolio: pool.lp.pfl } } : {}) })]); }
  addMarket(name: string, kind: string, l: Launched, every: number, group: number, base: number, pool?: Pool): Mk {
    const crank = this.crankTx(l, pool);
    const m = { key: l.market, name, kind, l, feed: l.feed, crank, every, i: this.mk.length, group, pool, base } as Mk; this.mk.push(m); this.byKey.set(l.market.toBase58(), m); this.dirty.add(l.market.toBase58()); return m;
  }
  /** once by somebody else */
  crankNow(m: Mk): boolean { const v = this.raw(m.crank, false); if (!v.err) this.dirty.add(m.key.toBase58()); return !v.err; }
  private cranks(): void { for (const m of this.mk) if (m.every && this.slotNo % m.every === m.i % m.every && !m.halted && m.status === 0) { this.fresh(m); if (m.mark !== Number(m.feed.price) / 1e6) this.crankNow(m); } }
  fresh(m: Mk): Mk {
    const k = m.key.toBase58(); if (!this.dirty.has(k)) return m; this.dirty.delete(k); const d = this.get(m.key)?.data; if (!d || d.length !== MARKET_SIZE) return m; const q = (o: number) => d.readBigUInt64LE(o), n = (o: number) => Number(q(o));
    m.status = d[MktOff.status]; m.mark = n(MktOff.markPrice) / 1e6; m.kL = q(MktOff.kLong); m.kS = q(MktOff.kShort); m.oiL = n(MktOff.oiLong); m.oiS = n(MktOff.oiShort); m.rawL = n(MktOff.rawBasisLong); m.rawS = n(MktOff.rawBasisShort); m.mm = n(MktOff.mmBps) / 1e4; m.core = m.mm; if (m.pool) m.mm += (n(MktOff.imBps) / 1e4 - m.mm) * LINE; m.fee = n(MktOff.liqFeeBps) / 1e4; m.move = n(MktOff.maxMoveBps) / 1e4; m.minMm = n(MktOff.minMm) / 1e6; m.buffer = n(MktOff.buffer) / 1e6; m.last = n(MktOff.lastOracleSlot); return m;
  }

  // ---- how somebody stands: in floats, exact when it is close and gains are in play
  book(k: string, key: PublicKey): { money: number; legs: LegF[] } | null {
    if (!this.dirty.has(k)) { const x = this.legs.get(k); if (x) return x; } this.dirty.delete(k); const d = this.get(key)?.data; if (!d || d.length !== PORTFOLIO_SIZE) { this.legs.delete(k); return null; } const legs: LegF[] = [];
    for (let i = 0; i < 8; i++) { const o = PORTFOLIO_HEADER_SIZE + i * LEG_SIZE; if (!d[o + LegOff.active]) continue; const m = this.byKey.get(pkOf(d.subarray(o + LegOff.market, o + LegOff.market + 32)).toBase58()); if (!m) continue; const units = d.readBigUInt64LE(o + LegOff.rawBasis); legs.push({ m, side: d[o + LegOff.side] === 2 ? -1 : 1, units, un: Number(units), entry: d.readBigUInt64LE(o + LegOff.entryK), unpaid: Number(d.readBigUInt64LE(o + LegOff.posPnl)) / 1e6 }); }
    const x = { money: Number(d.readBigUInt64LE(PflOff.capital) + d.readBigUInt64LE(PflOff.totalLockedMm)) / 1e6, legs }; this.legs.set(k, x); return x;
  }
  look(k: string, key: PublicKey, exact = false): Look | null {
    const b = this.book(k, key); if (!b) return null; let money = b.money, gains = 0, mm = 0; for (const l of b.legs) { const m = this.fresh(l.m); if (l.units > 0n) { const d = Number((l.side > 0 ? m.kL : m.kS) - l.entry), pnl = (l.un * d) / 1e16 + l.unpaid; if (pnl < 0) money += pnl; else gains += pnl; const oi = l.side > 0 ? m.oiL : m.oiS, raw = l.side > 0 ? m.rawL : m.rawS, c = raw > oi ? (l.un * oi) / raw : l.un; mm += Math.max(m.minMm, (c / 1e6) * m.mark * m.mm); } else gains += l.unpaid; }
    const l0 = b.legs[0]; if (b.legs.length === 1 && l0.m.pool && l0.units > 0n) { const m = l0.m, up = Math.max(0, (l0.side * l0.un * (Number(m.feed.price) / 1e6 - m.mark)) / 1e6), all = money + gains + up; return { money, gains, mm, broke: all < -1e-6, trouble: all < mm - 1e-6 && !(Math.abs(Number(m.feed.price) / 1e6 - m.mark) > m.mark / 100 && money + gains >= Math.max(m.minMm, (l0.un / 1e6) * m.mark * m.core)) }; }
    let broke = money < -1e-6, trouble = broke || (mm > 0 && money + gains < mm - 1e-6 && money < mm); if (exact && gains > 1e-6 && money < mm && !b.legs.some((l) => l.m.pool)) { const y = this.judge(key); if (y) { broke = y.broke; trouble = y.trouble; } } return { money, gains, mm, broke, trouble };
  }
  /** the program's own rule, exactly */
  judge(key: PublicKey): { broke: boolean; trouble: boolean } | null {
    const d = this.get(key)?.data; if (!d) return null; const p = readPortfolio(key, d), mk = new Map(p.legs.map((l) => [l.market.toBase58(), readMarket(l.market, this.get(l.market)!.data)])), r: any = simulateRefresh(p, mk as any, BigInt(this.slotNo)); if (!r.ok) return { broke: r.code === 107, trouble: r.code === 107 };
    const q = r.portfolio, gains = q.legs.reduce((s: bigint, l: any) => s + l.posPnl, 0n); return { broke: false, trouble: q.legs.some((l: any) => l.rawBasis > 0n && mk.get(l.market.toBase58())!.status === 0 && math.takeoverAllowed(q.capital, q.totalLockedMm, q.totalMm, { lock: l.lockedMm, mm: l.cachedMm, unpaid: l.posPnl }, gains)) };
  }
  debt(): number { return this.mk.reduce((s, m) => s + this.fresh(m).buffer, 0); }
}
export { U };
export type { Trader };
