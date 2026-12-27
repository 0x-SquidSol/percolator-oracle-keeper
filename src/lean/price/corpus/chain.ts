/**
 * The fake chain: slots of 200 to 600 ms, pools with real account bytes (captured from mainnet, fixtures/real-pools.json; keys, price and liquidity set here),
 * and their whole history by slot, so that a provider that lags answers exactly what the chain was then.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";
import type { PoolLeg } from "./types.ts";

export const CPMM = "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C";
export const WHIRL = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc";
export const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const SOL = "So11111111111111111111111111111111111111112";
export const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const CLOCK = "SysvarC1ock11111111111111111111111111111111";

const arrays = new Map<string, string>();
const tickArray = (pool: string, start: number): string => {
  const k = `${pool} ${start}`;
  return arrays.get(k) ?? arrays.set(k, PublicKey.findProgramAddressSync([Buffer.from("tick_array"), bufferOf(pool), Buffer.from(String(start))], new PublicKey(WHIRL))[0].toBase58()).get(k)!;
};
const real = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "fixtures", "real-pools.json"), "utf8")) as Record<string, { data: string }>;
const bytes = (k: string) => Buffer.from(real[k]!.data, "base64");
const disc = (name: string) => createHash("sha256").update(`account:${name}`).digest().subarray(0, 8);
/** a key that is the same in every run */
export const keyOf = (name: string): string => Keypair.fromSeed(createHash("sha256").update(name).digest()).publicKey.toBase58();
// base58 and program addresses are slow, and a pool that moves each slot is encoded each slot
const buffers = new Map<string, Buffer>();
const bufferOf = (k: string): Buffer => buffers.get(k) ?? buffers.set(k, new PublicKey(k).toBuffer()).get(k)!;
const put = (d: Buffer, o: number, k: string) => bufferOf(k).copy(d, o);
const u64 = (d: Buffer, o: number, v: bigint) => d.writeBigUInt64LE(v < 0n ? 0n : v, o);
const u128 = (d: Buffer, o: number, v: bigint) => { u64(d, o, v & (2n ** 64n - 1n)); u64(d, o + 8, v >> 64n); };
const big = (x: number) => BigInt(Math.round(x));

export interface Account { data: Buffer; owner: string }
/** what of a pool can change: its price (quote per base) and its money (USD on the quote side, at its price) */
export interface PoolState { price: number; depth: number; /** money of one narrow position, or far from the price */ extra?: Extra[]; /** the account is not there */ gone?: boolean; /** bytes that are not a pool */ broken?: boolean }
/** a position between these two multiples of the price at its making, with this much quote-side money if it were over all prices */
export interface Extra { lo: number; hi: number; depth: number }
export type Kind = "cp" | "cl";

export interface PoolOpts { name: string; kind: Kind; base: string; quote: string; baseDecimals: number; quoteDecimals: number; price: number; depth: number; feeBps: number; /** quote's price in USD */ quoteUsd?: number; /** tick spacing of a concentrated pool */ spacing?: number }

const SPACING = 64, STEP = 1.0001;
const tickAt = (raw: number) => Math.log(raw) / Math.log(STEP);
const snap = (t: number, step: number) => Math.round(t / step) * step;

export class Pool {
  readonly address: string; readonly vaultBase: string; readonly vaultQuote: string; readonly config: string; readonly leg: PoolLeg;
  private hist: { slot: number; s: PoolState }[];
  private cache = new Map<PoolState, Map<string, Account | null>>();
  /** ticks of the pool's main position, fixed when it is made */
  private lo = 0; private hi = 0;
  constructor(readonly o: PoolOpts) {
    this.address = keyOf(`pool ${o.name}`); this.vaultBase = keyOf(`vault base ${o.name}`); this.vaultQuote = keyOf(`vault quote ${o.name}`); this.config = keyOf(`config ${o.name}`);
    this.leg = { dex: o.kind === "cp" ? "raydium-cpmm" : "orca-whirlpool", pool: this.address, baseMint: o.base, quoteMint: o.quote, baseDecimals: o.baseDecimals, quoteDecimals: o.quoteDecimals };
    this.hist = [{ slot: 0, s: { price: o.price, depth: o.depth } }];
    if (o.kind === "cl") { const t = tickAt(this.raw(o.price)); this.lo = snap(t + tickAt(0.2), this.spacing); this.hi = snap(t + tickAt(5), this.spacing); }
  }
  private get spacing() { return this.o.spacing ?? SPACING; }
  private raw(price: number) { return price * 10 ** (this.o.quoteDecimals - this.o.baseDecimals); }
  at(slot: number): PoolState { const h = this.hist; let i = h.length - 1; while (i > 0 && h[i]!.slot > slot) i--; return h[i]!.s; }
  get last(): PoolState { return this.hist[this.hist.length - 1]!.s; }
  /** from `slot` on the pool is this */
  set(slot: number, change: Partial<PoolState>) {
    const s = { ...this.last, ...change }, h = this.hist, z = h[h.length - 1]!;
    if (z.slot === slot) z.s = s; else h.push({ slot: Math.max(slot, z.slot), s });
  }
  /** every account that belongs to this pool */
  accounts(slot: number): Map<string, Account | null> {
    const s = this.at(slot);
    let m = this.cache.get(s);
    if (!m) { m = this.encode(s); this.cache.set(s, m); }
    return m;
  }
  /** the accounts of the pool if it were like this */
  encode(s: PoolState): Map<string, Account | null> { return this.o.kind === "cp" ? this.cp(s) : this.cl(s); }
  private token(mint: string, amount: bigint): Account {
    const d = bytes("cpmm_vault0"); put(d, 0, mint); u64(d, 64, amount); return { data: d, owner: TOKEN };
  }
  private cp(s: PoolState): Map<string, Account | null> {
    const d = bytes("cpmm_jup_wsol");
    put(d, 8, this.config); put(d, 72, this.vaultBase); put(d, 104, this.vaultQuote); put(d, 168, this.o.base); put(d, 200, this.o.quote);
    d[329] = 0; d[331] = this.o.baseDecimals; d[332] = this.o.quoteDecimals;
    for (const o of [341, 349, 357, 365, 397, 405]) u64(d, o, 0n);
    const cfg = Buffer.alloc(236); disc("AmmConfig").copy(cfg); u64(cfg, 12, BigInt(this.o.feeBps * 100));
    const depth = s.depth + (s.extra ?? []).reduce((a, x) => a + x.depth, 0), quote = depth / (this.o.quoteUsd ?? 1);
    return new Map<string, Account | null>([
      [this.address, s.gone ? null : { data: s.broken ? d.subarray(0, 100) : d, owner: CPMM }],
      [this.config, { data: cfg, owner: CPMM }],
      [this.vaultBase, this.token(this.o.base, big((quote / s.price) * 10 ** this.o.baseDecimals))],
      [this.vaultQuote, this.token(this.o.quote, big(quote * 10 ** this.o.quoteDecimals))],
    ]);
  }
  private cl(s: PoolState): Map<string, Account | null> {
    const raw = this.raw(s.price), root = Math.sqrt(raw), tick = Math.floor(tickAt(raw)), unit = 10 ** this.o.quoteDecimals / (this.o.quoteUsd ?? 1);
    const positions = [{ lo: this.lo, hi: this.hi, depth: s.depth }, ...(s.extra ?? []).map((x) => { const t = tickAt(this.raw(this.o.price)); const sp = this.spacing, lo = Math.floor((t + tickAt(x.lo)) / sp) * sp; return { lo, hi: Math.max(lo + sp, Math.ceil((t + tickAt(x.hi)) / sp) * sp), depth: x.depth }; })]
      .map((p) => ({ ...p, l: (p.depth * unit) / Math.sqrt(this.raw(this.o.price)) }));
    let active = 0, amountBase = 0, amountQuote = 0;
    const net = new Map<number, number>(), gross = new Map<number, number>();
    for (const p of positions) {
      const a = STEP ** (p.lo / 2), b = STEP ** (p.hi / 2), p0 = Math.min(Math.max(root, a), b);
      if (p.lo <= tick && tick < p.hi) active += p.l;
      amountQuote += p.l * (p0 - a); amountBase += p.l * (1 / p0 - 1 / b);
      for (const [t, sign] of [[p.lo, 1], [p.hi, -1]] as const) { net.set(t, (net.get(t) ?? 0) + sign * p.l); gross.set(t, (gross.get(t) ?? 0) + p.l); }
    }
    const d = bytes("orca_sol_usdc");
    d.writeUInt16LE(this.spacing, 41); d.writeUInt16LE(this.o.feeBps * 100, 45);
    u128(d, 49, big(active)); u128(d, 65, BigInt(Math.round(root * 2 ** 40)) << 24n); d.writeInt32LE(tick, 81);
    u64(d, 85, 0n); u64(d, 93, 0n);
    put(d, 101, this.o.base); put(d, 133, this.vaultBase); put(d, 181, this.o.quote); put(d, 213, this.vaultQuote);
    const out = new Map<string, Account | null>([
      [this.address, s.gone ? null : { data: s.broken ? d.subarray(0, 100) : d, owner: WHIRL }],
      [this.vaultBase, this.token(this.o.base, big(amountBase))],
      [this.vaultQuote, this.token(this.o.quote, big(amountQuote))],
    ]);
    const ARRAY = 88 * this.spacing, ticks = positions.flatMap((p) => [p.lo, p.hi]).concat(this.lo - ARRAY, this.hi + ARRAY);
    for (let start = Math.floor(Math.min(...ticks) / ARRAY) * ARRAY; start <= Math.max(...ticks); start += ARRAY) {
      const a = Buffer.alloc(9_988); disc("TickArray").copy(a); a.writeInt32LE(start, 8); put(a, 9_956, this.address);
      for (let i = 0; i < 88; i++) {
        const t = start + i * this.spacing, g = gross.get(t); if (!g) continue;
        const o = 12 + 113 * i; a[o] = 1;
        const n = big(net.get(t)!); u128(a, o + 1, n < 0n ? n + 2n ** 128n : n); u128(a, o + 17, big(g));
      }
      out.set(tickArray(this.address, start), { data: a, owner: WHIRL });
    }
    return out;
  }
  /** the USD value of everything that lies in the pool: no rule may count more depth than this */
  value(slot: number, core = false): number {
    const s = this.at(slot), m = core && s.extra ? this.encode({ ...s, extra: [] }) : this.accounts(slot), amount = (k: string) => Number(m.get(k)!.data.readBigUInt64LE(64));
    if (s.gone) return 0;
    return (amount(this.vaultQuote) / 10 ** this.o.quoteDecimals + (amount(this.vaultBase) / 10 ** this.o.baseDecimals) * s.price) * (this.o.quoteUsd ?? 1);
  }
}

export class Chain {
  private marks: { t: number; slot: number; ms: number }[];
  private haltedAt?: number;
  private owner = new Map<string, Pool>();
  readonly pools = new Map<string, Pool>();
  readonly mints = new Map<string, number>([[SOL, 9], [USDC, 6]]);
  constructor(private now: () => number, slotMs = 400, readonly firstSlot = 400_000_000) { this.marks = [{ t: now() - 3_600_000, slot: firstSlot - 3_600_000 / slotMs, ms: slotMs }]; }
  /** the chain's slot now (or at `t`) */
  slot(t = this.now()): number {
    let i = this.marks.length - 1; while (i > 0 && this.marks[i]!.t > t) i--;
    const m = this.marks[i]!; return Math.floor(m.slot + (t - m.t) / m.ms);
  }
  /** the longest slot between two moments (a stand does not count) */
  slotMsBetween(t0: number, t1: number): number {
    const m = this.marks, used = m.filter((x, i) => x.t <= t1 && (i === m.length - 1 || m[i + 1]!.t > t0) && Number.isFinite(x.ms)).map((x) => x.ms);
    return used.length ? Math.max(...used) : this.slotMs;
  }
  get slotMs() { return this.marks[this.marks.length - 1]!.ms; }
  /** from now on a slot takes so long; 0 = the chain stands still */
  pace(ms: number) {
    const t = this.now(), slot = this.slot(t);
    if (ms === 0) { this.haltedAt = slot; this.marks.push({ t, slot, ms: Infinity }); } else { this.haltedAt = undefined; this.marks.push({ t, slot, ms }); }
  }
  get halted() { return this.haltedAt !== undefined; }
  pool(o: PoolOpts): Pool { const p = new Pool(o); this.pools.set(p.address, p); if (!this.mints.has(o.base)) this.mints.set(o.base, o.baseDecimals); return p; }
  account(key: string, slot: number): Account | null {
    if (key === CLOCK) {
      const d = Buffer.alloc(40); d.writeBigUInt64LE(BigInt(slot), 0); d.writeBigInt64LE(BigInt(Math.floor((this.now() - (this.slot() - slot) * this.slotMs) / 1000)), 32);
      return { data: d, owner: "Sysvar1111111111111111111111111111111111111" };
    }
    const known = this.owner.get(key);
    if (known) return known.accounts(slot).get(key) ?? null;
    for (const p of this.pools.values()) { const a = p.accounts(slot); if (a.has(key)) { this.owner.set(key, p); return a.get(key)!; } }
    const dec = this.mints.get(key);
    if (dec !== undefined) { const d = Buffer.alloc(82); u64(d, 36, 10n ** 18n); d[44] = dec; d[45] = 1; return { data: d, owner: TOKEN }; }
    return null;
  }
}
