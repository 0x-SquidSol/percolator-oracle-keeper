/**
 * saver/e2e/sim.ts — the real programs in a small cluster with a clock of its own, in which everything of a saver is true to time: an answer takes a while, a node refuses, hangs, lags or leaves things out,
 * slots are 200 to 400 ms long, and several savers run at once. Nothing waits for real time; the same seed gives the same run.
 */
import { createHash } from "node:crypto";
import { deriveRiskCfg, parseRiskCfg } from "../../rewrite/vendor/companions/risk.js";
import type { Connection, PublicKey } from "@solana/web3.js";
import { ComputeBudgetProgram, Keypair, SystemProgram, Transaction } from "@solana/web3.js";
import bs58 from "bs58";
import { SeatWorld, type Pool, type Seat } from "../../rewrite/e2e/seatworld.js";
import type { PushFeed } from "../../rewrite/e2e/pushworld.js";
import { U, core } from "../../rewrite/e2e/world.js";
import { askClose, closeLineBps, closeUnder, closeWinner, dropClose, sideOver } from "../../rewrite/vendor/companions/orders.js";
import { Lanes } from "../lanes.js";
import type { Clock } from "../nodes.js";
import { Purse } from "../purse.js";
import type { Pins } from "../reader.js";
import { Saver, factsOf } from "../saver.js";
import { math, sideOfMarket, unsettledPnl } from "../../rewrite/vendor/core2/index.js";
import { isOpen, mkt, readPortfolio, type Mkt, type Pfl } from "../../rewrite/core.js";
import { pushPrice } from "../../rewrite/answers.js";

export { U };
export const seeded = (seed: number): (() => number) => { let x = (seed * 2_654_435_761) % 2_147_483_647 || 7; return () => (x = (x * 48_271) % 2_147_483_647) / 2_147_483_647; };

/** What a node does with a request. All of it together may be true */
export interface Habit {
  /** ms until an answer: from, to */ takes?: [number, number]; /** refuses what is more than this a second (it stores two seconds of it) */ perSec?: number; /** refuses all for the first `off` ms of every `every` ms */ burst?: { off: number; every: number };
  /** part of the requests that never get an answer */ hangs?: number; /** part that fails with 503 */ fails?: number; /** part of the accounts that it says do not exist */ nulls?: number; /** part of the lists that come back short */ short?: number; /** slots that it is behind */ lag?: number; /** it stands still from so many ms after its start on, and answers as if nothing had happened */ stops?: number; /** it says it is so many slots further */ ahead?: number; /** the clock in its answers is so many slots off as well */ forges?: number;
  /** transactions that it takes and loses */ loses?: number; /** anything else: throw, or give back an answer */ also?: (method: string, args: any[]) => unknown;
}
interface Hist { slot: number; a: ReturnType<SeatWorld["get"]> }

/** a process with a worker for each of its nodes */
export class Process extends Lanes<Saver> {
  facts(): Record<string, any> { return factsOf(this.is); } get asked(): number { return this.is.reduce((n, x) => n + x.o.nodes.asked, 0); }
  get sends(): { sent: number; refused: number; lost: number } { const n = { sent: 0, refused: 0, lost: 0 }; for (const { sends: x } of this.is) { n.sent += x.sent; n.refused += x.refused; n.lost += x.lost; } return n; }
}

/** its text is made once: most of the time of a run went into that */
const memo = (...l: PublicKey[]): void => { for (const k of l) { const t = k.toBase58(); Object.defineProperty(k, "toBase58", { value: () => t, enumerable: false }); } };

export class Sim {
  readonly w: SeatWorld; readonly dice: () => number; /** ms */ t: number; private readonly timers: { at: number; n: number; f: () => void }[] = []; private count = 0; private slotAt: number;
  /** what happens after each slot */ readonly each: ((slot: number) => void)[] = []; private readonly hist = new Map<string, Hist[]>(); private keeps = 0;
  /** length of a slot in ms: from, to */ slotMs: [number, number] = [200, 400]; readonly savers: { is: Process; stop: AbortController; done: Promise<void>; /** SOL paid by its key so far, and in how many ms */ paid: () => { sol: number; ms: number; /** SOL of it above the lowest fee */ over: number } }[] = []; readonly lines: string[] = [];
  constructor(readonly seed = 1, programs?: Record<string, string>) { let n = 0; /* (the keys follow from the seed too: their order decides who comes first) */ Keypair.generate = () => Keypair.fromSeed(createHash("sha256").update(`${seed}/${n++}`).digest()); this.w = new SeatWorld(programs); this.dice = seeded(seed); this.t = this.w.ms; this.slotAt = this.t; for (let i = 0; i < 3; i++) this.dice(); }
  readonly clock: Clock = { now: () => this.t, sleep: (ms) => new Promise((r) => { this.timers.push({ at: this.t + Math.max(0, ms), n: this.count++, f: r }); }) };
  between(a: number, b: number): number { return a + (b - a) * this.dice(); }

  /** a connection that behaves like that */
  node(h: Habit = {}): Connection {
    const { w } = this; let store = 2 * (h.perSec ?? 0), last = this.t; if (h.lag) this.keeps = Math.max(this.keeps, h.lag); const born = this.t; let stood: number | null = null; if (h.stops !== undefined) { this.keeps = Infinity; this.each.push((slot) => { if (stood === null && this.t - born >= h.stops!) stood = slot; }); } const behind = () => (stood === null ? h.lag ?? 0 : w.slot - stood);
    const run = async (method: string, args: any[], f: () => any): Promise<any> => {
      if (h.perSec) { store = Math.min(2 * h.perSec, store + ((this.t - last) * h.perSec) / 1_000); last = this.t; } const full = (h.burst && (this.t - born) % h.burst.every < h.burst.off) || (h.perSec !== undefined && store < 1); if (h.perSec && !full) store--;
      if (h.hangs && this.dice() < h.hangs) return new Promise(() => undefined); await this.clock.sleep(this.between(...(h.takes ?? [40, 250]))); if (full) throw new Error("429 Too Many Requests"); if (h.fails && this.dice() < h.fails) throw new Error("503 Service Unavailable");
      const other = h.also?.(method, args); if (other !== undefined) return other; if (method === "sendTransaction" && h.loses && this.dice() < h.loses) return "lost"; return f();
    };
    const at = () => w.slot - behind() + (h.ahead ?? 0) + (h.forges ?? 0), old = (k: PublicKey) => { const l = this.hist.get(k.toBase58()), b = behind(); if (!b || !l) return w.get(k); const to = w.slot - b; let x = l[0]; for (const y of l) if (y.slot <= to) x = y; return x.a; }, c = w.conn as any;
    return { rpcEndpoint: "sim",
      getSlot: () => run("getSlot", [], at),
      getMultipleAccountsInfoAndContext: (keys: PublicKey[], o: any) => run("getMultipleAccounts", [keys, o], () => { if (keys.length > 100) throw new Error("too many accounts"); if (this.keeps) for (const k of keys) if (!this.hist.has(k.toBase58())) this.hist.set(k.toBase58(), [{ slot: w.slot, a: w.get(k) }]); return { context: { slot: at() }, value: keys.map((k, i) => { let a = i ? old(k) : w.get(k); if (!i && a && (behind() || h.forges)) { const d = Buffer.from(a.data); d.writeBigUInt64LE(BigInt(w.slot - behind() + (h.forges ?? 0)), 0); a = { ...a, data: d }; } return i && h.nulls && this.dice() < h.nulls ? null : a; }) }; }),
      getProgramAccounts: (p: PublicKey, o: any) => run("getProgramAccounts", [p, o], async () => { const r = await c.getProgramAccounts(p, o); let l = r.value; if (h.short && this.dice() < h.short) l = l.filter(() => this.dice() < 0.5); return { context: { slot: at() }, value: l.map((x: any) => { const a = behind() ? old(x.pubkey) ?? x.account : x.account, d = Buffer.from(a.data); return { pubkey: x.pubkey, account: { ...a, data: o.dataSlice ? d.subarray(o.dataSlice.offset, o.dataSlice.offset + o.dataSlice.length) : d } }; }) }; }),
      getLatestBlockhash: () => run("getLatestBlockhash", [], () => c.getLatestBlockhash()), sendRawTransaction: (raw: Buffer, o: any) => run("sendTransaction", [raw, o], () => { const tx = Transaction.from(raw), sig = bs58.encode(tx.signature!), budget = (n: number) => tx.instructions.find((i) => i.programId.equals(ComputeBudgetProgram.programId) && i.data[0] === n)!.data, units = budget(2).readUInt32LE(1), fee = Number(budget(3).readBigUInt64LE(1)); this.limits.set(sig, units); this.over.set(sig, { by: tx.feePayer!.toBase58(), lamports: (Math.max(0, fee - 5_000) * units) / 1e6 }); return fee < this.floor ? Promise.resolve(sig) : c.sendRawTransaction(raw, o); }),
    } as unknown as Connection;
  }
  private readonly limits = new Map<string, number>(); /** what each transaction pays above the lowest fee, if it lands */ private readonly over = new Map<string, { by: string; lamports: number }>(); /** the chain takes nothing under this fee a unit */ floor = 0;
  /** the transaction of ours that used most of the compute units that it had asked for: what part, and what was in it */
  fullest(): { part: number; ops: string } { let best = { part: 0, ops: "" }; for (const x of this.w.landed) { const n = this.limits.get(x.sig); if (n && x.cu / n > best.part) best = { part: x.cu / n, ops: `${x.cu} of ${n}: ${x.ops.join()}` }; } return best; }
  /** what a process of ours needs to know */
  get pins(): Pins { const { w } = this; return { percolator: w.ids.percolator, dex: w.dex.publicKey as PublicKey, launcher: w.ids.launcher, launcherCfgs: [w.launcherCfg.publicKey], feedRelay: w.ids.feed_relay, riskController: w.ids.risk_controller }; }
  /** starts a saver, or (`as`) a helper */
  saver(nodes: Connection[], o: { perMin?: number; payer?: Keypair; as?: typeof Saver; /** SOL that its key may pay above the lowest fee within a day */ feeDay?: number; /** nothing is left of that */ empty?: boolean } = {}): Process {
    const { w } = this, n = this.savers.length, payer = o.payer ?? (n ? Keypair.generate() : w.keeperKey); if (payer !== w.keeperKey) w.set(payer.publicKey, Buffer.alloc(0), SystemProgram.programId, 1_000_000_000_000);
    const log = (i: number) => (l: string) => { const x = `${w.slot} #${n}${nodes.length > 1 ? `.${i}` : ""} ${l}`; this.lines.push(x); if (process.env.VERBOSE) console.log(x); };
    const purses = (o.as ? [0] : nodes).map((_, __, l) => new Purse(((o.feeDay ?? 1) * 1e9) / l.length, this.clock)); if (o.empty) for (const x of purses) x.take(x.left, 1_000_000_000_000n); const is = new Process({ nodes, clock: this.clock, log: log(-1), inTurn: !!o.as, make: (nodes, i) => new (o.as ?? Saver)({ nodes, pins: this.pins, payer, live: true, perMin: o.perMin ?? 240, dice: seeded(this.seed * 7 + n + 1_000 * i), purse: purses[o.as ? 0 : i], log: log(i) }) }), stop = new AbortController();
    const had = w.get(payer.publicKey)!.lamports, from = this.t, first = w.landed.length; this.savers.push({ is, stop, done: is.run(stop.signal), paid: () => ({ sol: (had - w.get(payer.publicKey)!.lamports) / 1e9, ms: this.t - from, over: w.landed.slice(first).reduce((n, x) => { const y = this.over.get(x.sig); return y?.by === payer.publicKey.toBase58() ? n + y.lamports : n; }, 0) / 1e9 }) }); return is;
  }
  /** it ends, whatever was on its way */
  kill(s: Process): void { this.savers.find((x) => x.is === s)?.stop.abort(); }
  private async still(): Promise<void> { for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); }
  /** time passes, until `done` */
  async run(slots: number, done?: () => boolean): Promise<number> {
    const from = this.w.slot; await this.still();
    while (this.w.slot - from < slots) {
      let next = -1; for (let i = 0; i < this.timers.length; i++) { const x = this.timers[i], y = this.timers[next]; if (x.at < this.slotAt && (!y || x.at < y.at || (x.at === y.at && x.n < y.n))) next = i; }
      if (next >= 0) { const x = this.timers.splice(next, 1)[0]; this.t = Math.max(this.t, x.at); x.f(); await this.still(); continue; }
      const ms = Math.round(this.between(...this.slotMs)); this.t = this.slotAt; this.slotAt += ms; this.w.slotMs = ms; this.w.pass(ms); if (this.keeps) this.remember(); for (const f of this.each) f(this.w.slot); await this.still(); if (done?.()) break;
    } return this.w.slot - from;
  }
  private remember(): void { const { slot } = this.w; for (const [k, l] of this.hist) { const a = this.w.get({ toBase58: () => k } as PublicKey), b = l.at(-1)!.a; if (a === b || (a && b && a.data.equals(b.data))) continue; l.push({ slot, a }); while (l.length > 2 && l[1].slot < slot - this.keeps) l.shift(); } }

  // ---- a stage
  /** a market with a pool and money in its buffer */
  async market(name: string, money: number, buffer = 5_000, cfg?: PublicKey): Promise<Pool> {
    const { w } = this, f = w.pushFeed(name, U), l = w.launchUser(f, cfg); for (let i = 0; i < 40 && w.M(l.market).markPrice === 0n; i++) { await this.run(5); w.send([crankOf(w, l)]); } w.buffer(l.market, BigInt(buffer) * U); const p = w.pool(l, BigInt(money) * U); memo(l.market, l.relay, f.key, p.cfg, p.lp.pfl); return p;
  }
  /** a seat with a position worth `usd`, or as much of it as the pool takes */
  sit(p: Pool, usd: number, buys: boolean, marginBps: number): Seat { const { w } = this, mark = Number(w.M(p.l.market).markPrice) / 1e6, s = w.sit(p, BigInt(Math.round(usd * marginBps * 100))); memo(s.pfl, s.seat); for (let part = 1; part > 0.02; part *= 0.6) { const r = w.fill(s, buys, BigInt(Math.round(((usd * part) / mark) * 1e6))); if (r.ok) return s; if (r.code !== 1024 && r.code !== 1025) throw new Error(`fill refused with ${r.code}`); } return s; }
  open(s: Seat): boolean { return !!this.w.get(s.pfl) && this.w.P(s).legs.some((l) => l.rawBasis > 0n); }
  money(s: { pfl: PublicKey }): number { const p = this.w.P(s.pfl); return Number(p.capital + p.totalLockedMm + p.legs.reduce((n, l) => n + l.posPnl, 0n)) / 1e6; }
  price(p: Pool, x: number): void { this.w.post(p.l.feed as PushFeed, BigInt(Math.round(x * 1e6))); }
}
import * as FR from "../../rewrite/vendor/companions/feedrelay.js";
import type { Launched } from "../../rewrite/e2e/world.js";
export const crankOf = (w: SeatWorld, l: Launched) => FR.crank(w.ids.feed_relay, { cfg: l.relay, market: l.market, source: l.feed.key, relayPda: FR.deriveRelayPda(w.ids.feed_relay, l.relay)[0], percolator: w.ids.percolator, ...poolOf(w, l) });
/** the accounts of its pool, as soon as there is one: a FeedRelay from c40 on asks for them where somebody holds a position */
const poolOf = (w: SeatWorld, l: Launched) => { const cfg = deriveRiskCfg(w.ids.risk_controller, l.market, l.creator.publicKey)[0], a = w.get(cfg); return a ? { pool: { cfg, lpPortfolio: parseRiskCfg(a.data).lpPortfolio } } : {}; };

/** what a portfolio holds in this market (long above 0), what it has, and what of that is a gain not paid yet */
const holds = (p: Pfl, m: Mkt): { size: bigint; had: bigint; gain: bigint } => { const l = p.legs.find((x) => mkt(x) === m.key && isOpen(x)), side = l && sideOfMarket(m, l.side), n = l ? math.worth(side!, l.rawBasis) : 0n; return { size: l?.side === 1 ? n : -n, had: p.capital + p.totalLockedMm, gain: l ? l.posPnl + unsettledPnl(m, l) : 0n }; };
const size = (n: bigint) => (n < 0n ? -n : n);
/**
 * What the chain itself says about one pool after every slot. The keeper has no part in it, and none of its functions: whether a pool is past its stop, and whether a seat is under its line, the programs are asked themselves
 * (would op 21 be taken now? would op 22 close him?), without anything being done.
 */
export class Watch {
  /** slots in which the pool was past its stop with winners against it */ over: number[] = []; /** the longest time from a slot in which that was so until one of its winners was marked or closed, or it was well again */ longest = 0; private since: number | null = null; private last = ""; private past = false; /** the same, but only a close counts: whom a mark hits can step back, and then the pool is not served by it */ held = 0; private heldSince: number | null = null; private was = new Map<string, bigint>();
  /** longest time that a side was too large while op 23 could act */ wide = 0; private wideSince: number | null = null; /** a seat under its line: the longest time until it was closed */ under = 0; private readonly below = new Map<string, number>(); broke = new Set<string>(); readonly start: { pool: number; buffer: number }; /** the last slot in which it was past its stop */ lastOver = 0; private readonly gone = new Set<Seat>();
  /** the longest time that a mark far from its price stood still */ stands = 0; /** in how many slots it was a hundredth or more away, whoever moved it */ away = 0; private still = 0; private marked = -1n;
  constructor(readonly s: Sim, readonly p: Pool, readonly seats: Seat[]) { this.start = { pool: s.money(p.lp), buffer: this.buffer }; s.each.push((slot) => this.look(slot)); }
  get buffer(): number { return Number(this.s.w.M(this.p.l.market).buffer) / 1e6; }
  /** what is left of the pool's money */ get left(): number { return this.s.money(this.p.lp) / this.start.pool; }
  get paid(): number { return this.start.buffer - this.buffer; }
  private look(slot: number): void {
    const { w } = this.s, { keys } = this.p, m = w.M(this.p.l.market), pool = holds(w.P(this.p.lp), m), cfg = w.get(this.p.cfg)!.data, b = { ...m, mark: m.markPrice, slot: BigInt(slot), equity: pool.gain < 0n ? pool.had + pool.gain : pool.had, owed: pool.gain > 0n ? pool.gain : 0n, position: pool.size }, mine = this.seats.flatMap((x) => { const a = this.gone.has(x) ? null : w.get(x.pfl); if (!a) { this.gone.add(x); return []; } const p = readPortfolio(x.pfl, a.data), h = holds(p, m); return h.size === 0n ? [] : [{ x, p, ...h }]; });
    const wins = mine.filter((x) => pool.size !== 0n && x.size > 0n !== pool.size > 0n), marked = (x: Seat) => { const d = w.get(x.seat)!.data; return d[6] === 2 && BigInt(slot) <= d.readBigUInt64LE(128) + 150n; }, free = wins.filter((x) => !marked(x.x)).sort((x, y) => (size(y.size) > size(x.size) ? 1 : -1))[0], now = wins.map((x) => `${x.p.key}${marked(x.x) ? "*" : ""}${x.size}`).join();
    // (when all of them are marked already, op 21 says nothing about the pool: it is as it was until one is closed)
    const past = (this.past = wins.length > 0 && m.status === core.STATUS.ACTIVE && (free ? w.would([closeWinner(keys, { seat: free.x.seat, portfolio: free.x.pfl })])?.get(free.x.seat.toBase58())?.[6] === 2 : this.past));
    if (past) { this.over.push(slot); this.lastOver = slot; } if (!past) this.since = null; else if (this.since === null || now !== this.last) this.since = slot; if (this.since !== null) this.longest = Math.max(this.longest, slot - this.since); this.last = now; const sizes = new Map(wins.map((x) => [x.p.key, size(x.size)])); if (!past) this.heldSince = null; else if (this.heldSince === null || [...this.was].some(([k, n]) => (sizes.get(k) ?? 0n) < n)) this.heldSince = slot; if (this.heldSince !== null) this.held = Math.max(this.held, slot - this.heldSince); this.was = sizes; if (process.env.WATCH && this.since !== null && slot - this.since > Number(process.env.WATCH)) console.log(`${slot} ${m.key.slice(0, 6)} ${slot - this.since} slots: ${now} position ${b.position} mark ${m.markPrice} equity ${b.equity} owed ${b.owed}`);
    const two = sideOver(cfg, b) > 0n && [1n, -1n].every((z) => mine.some((x) => x.size * z > 0n)); if (!two) this.wideSince = null; else { this.wideSince ??= slot; this.wide = Math.max(this.wide, slot - this.wideSince); }
    const f = w.get(this.p.l.feed.key)!, q = pushPrice({ ...f, slot }, slot, w.unix), feed = typeof q === "string" ? null : { target: q.price, price: q.price, age: q.ageS };
    // a mark that is half a percent or more away from what the relay would take has to move, unless it waits for the pool or nothing was agreed since
    const pays = typeof q !== "string" && FR.paceRoom(FR.parseRelayCfg(w.get(this.p.l.relay)!.data), m.markPrice, { aggCount: q.aggCount! }, BigInt(slot)) * 200n >= m.markPrice, far = feed && pays && !past && m.status === core.STATUS.ACTIVE && m.oiLong > 0n && (feed.target > m.markPrice ? feed.target - m.markPrice : m.markPrice - feed.target) * 200n >= m.markPrice; if (far && (feed.target > m.markPrice ? feed.target - m.markPrice : m.markPrice - feed.target) * 100n >= m.markPrice) this.away++; if (!far || m.lastOracleSlot !== this.marked) this.still = slot; this.marked = m.lastOracleSlot; this.stands = Math.max(this.stands, slot - this.still);
    // (op 22 closes nobody who is over his line at the mark, so it is asked only for the others, and a little more: seven at once, and each alone when it refuses them together)
    const near = mine.filter((x) => { const money = x.had + x.gain; if (money < 0n) this.broke.add(x.p.key); return money * 10_000n * 1_000_000n * 100n < size(x.size) * m.markPrice * closeLineBps({ book: true, ...m }) * 102n; }), closed = new Set<string>();
    const ask = (l: typeof near): void => { const after = w.would([closeUnder(keys, { relayCfg: this.p.l.relay, source: this.p.l.feed.key, seats: l.map(({ x }) => ({ seat: x.seat, portfolio: x.pfl })) })]); if (!after) { if (l.length > 1) for (const x of l) ask([x]); return; } for (const x of l) if (size(holds(readPortfolio(x.x.pfl, after.get(x.p.key)!), m).size) < size(x.size)) closed.add(x.p.key); };
    for (let i = 0; i < near.length; i += 7) ask(near.slice(i, i + 7)); for (const k of this.below.keys()) if (!closed.has(k)) this.below.delete(k); for (const k of closed) { const from = this.below.get(k) ?? slot; this.below.set(k, from); this.under = Math.max(this.under, slot - from); }
  }
}
/** Owners who write and withdraw wishes while the pool closes them: `late` slots after one of `all` was marked he asks for a close of one unit at a price that never comes, and drops it when the mark on him is over. Gives back how many asked */
export function stepBack(s: Sim, p: Pool, all: readonly Seat[], late: number): () => number {
  const { w } = s, hit = new Map<Seat, number>(), asked = new Map<Seat, number>(); let n = 0;
  s.each.push((slot) => { for (const x of all) { if (!s.open(x)) continue; const d = w.get(x.seat)!.data, at = asked.get(x), own = { seat: x.seat, signer: x.kp.publicKey };
    if (at !== undefined) { if (slot - Number(d.readBigUInt64LE(128)) > 151 && slot - at > 90 && w.send([dropClose(p.keys, own)], [x.kp]).ok) { asked.delete(x); hit.delete(x); } } else if (d[6] !== 2) hit.delete(x); else { if (!hit.has(x)) hit.set(x, slot); if (slot - hit.get(x)! >= late - 1 && w.send([askClose(p.keys, { ...own, qty: 1n, worst: Number(w.P(x.pfl).legs[0].side) === 1 ? 1_000n * U : 1n })], [x.kp]).ok) { asked.set(x, slot); n++; } } } });
  return () => n;
}
export { core };
