/**
 * A scene: markets on the fake chain, the code under test (CORPUS = new | old606 | old601), what it answered, and the checks against what the chain really was.
 */
import assert from "node:assert/strict";
import { format } from "node:util";
import { Chain, SOL, USDC, keyOf, type Pool, type Kind } from "./chain.ts";
import { Clock, install } from "./clock.ts";
import { World, rng } from "./world.ts";
import type { CreatePrices, Env, MarketCfg, PriceCfg, Price, Prices, Side } from "./types.ts";

export type Need = "robot" | "order" | "room";
export type Impl = Prices & { supports?: Need[] };
export const UNDER_TEST = process.env.CORPUS ?? "new";

export interface PoolSpec { kind?: Kind; depth?: number; price?: number; feeBps?: number; spacing?: number }
export interface MarketSpec { id: string; pools?: PoolSpec[]; /** quoted in SOL */ sol?: boolean; price?: number; maxSpreadBps?: number; dexVol?: number }
export interface SimMarket { id: string; cfg: MarketCfg; pools: Pool[]; base: string; price: number }
export interface SimOpts { markets?: MarketSpec[]; seed?: number; slotMs?: number; devnet?: boolean; keyLength?: number }

export interface OrderRec { m: string; side: Side; t: number; ret: number; arrSlot: number; retSlot: number; res: Price | null; done: boolean }
export interface RobotRec { m: string; t: number; ret: number; retSlot: number; res: Price | null; done: boolean }
export interface RoomRec { m: string; t: number; slot: number; usd: number }

export const one = (id = "A", depth = 100_000): MarketSpec => ({ id, pools: [{ kind: "cp", depth }] });
export const two = (id = "A", depth = 100_000): MarketSpec => ({ id, pools: [{ kind: "cp", depth }, { kind: "cl", depth }] });
export const three = (id = "A", depth = 100_000): MarketSpec => ({ id, pools: [{ kind: "cp", depth }, { kind: "cl", depth }, { kind: "cp", depth }] });

async function load(): Promise<(env: Env, cfg: PriceCfg, sim: Sim) => Impl> {
  if (UNDER_TEST === "old606") return (await import(new URL("./old/old606.ts", import.meta.url).href)).create;
  if (UNDER_TEST === "old601") return (await import(new URL("./old/old601.ts", import.meta.url).href)).create;
  // by a computed path: this folder is on its branch before the package is
  const mod = (await import(new URL("../index.ts", import.meta.url).href)) as { createPrices: CreatePrices };
  return (env, cfg) => mod.createPrices(env, cfg);
}

const OUTPUT = ["log", "info", "warn", "error", "debug"] as const;

export class Sim {
  readonly clock: Clock; readonly chain: Chain; readonly world: World; readonly markets = new Map<string, SimMarket>(); readonly solPool: Pool;
  readonly orderRecs: OrderRec[] = []; readonly robotRecs: RobotRec[] = []; readonly roomRecs: RoomRec[] = [];
  /** everything that the code under test let out */ readonly out: string[] = [];
  impl!: Impl;
  stored: string | undefined;
  private t0: number;
  private rand: () => number;
  private make!: (env: Env, cfg: PriceCfg, sim: Sim) => Impl;
  private saved: Partial<Record<(typeof OUTPUT)[number], (...a: unknown[]) => void>> = {};
  private generation = 0;
  cfg!: PriceCfg;

  private constructor(readonly opts: SimOpts) {
    const seed = opts.seed ?? 1;
    this.clock = new Clock(); install(this.clock);
    this.t0 = this.clock.t; this.rand = rng(seed + 99);
    this.chain = new Chain(() => this.clock.t, opts.slotMs ?? 400);
    this.world = new World(this.clock, this.chain, seed, opts.keyLength);
    this.solPool = this.chain.pool({ name: "sol-usdc", kind: "cl", base: SOL, quote: USDC, baseDecimals: 9, quoteDecimals: 6, price: 150, depth: 5_000_000, feeBps: 4 });
    for (const spec of opts.markets ?? [one()]) this.addMarket(spec);
  }
  private addMarket(spec: MarketSpec) {
    const base = keyOf(`mint ${spec.id}`), price = spec.price ?? 1, quoteUsd = spec.sol ? 150 : 1;
    const pools = (spec.pools ?? [{}]).map((p, i) => this.chain.pool({ name: `${spec.id} ${i}`, kind: p.kind ?? "cp", base, quote: spec.sol ? SOL : USDC, baseDecimals: 6, quoteDecimals: spec.sol ? 9 : 6, price: (p.price ?? price) / quoteUsd, depth: p.depth ?? 100_000, feeBps: p.feeBps ?? 25, quoteUsd, ...(p.spacing ? { spacing: p.spacing } : {}) }));
    const cfg: MarketCfg = { id: spec.id, pools: pools.map((p) => p.leg), ...(spec.sol ? { quote: this.solPool.leg } : {}), maxSpreadBps: spec.maxSpreadBps ?? 200, dexVol24hUsd: spec.dexVol ?? 100_000 };
    this.markets.set(spec.id, { id: spec.id, cfg, pools, base, price });
    this.world.trades.set(base, { usd: price, slot: this.chain.slot() - 100 });
  }
  static async make(opts: SimOpts = {}): Promise<Sim> {
    const sim = new Sim(opts);
    sim.make = await load();
    for (const k of OUTPUT) { sim.saved[k] = console[k]; console[k] = (...a: unknown[]) => { sim.out.push(format(...a)); }; }
    sim.cfg = { providers: sim.world.providers.map((p) => ({ url: p.url, headers: p.headers, ...(p.maxAccounts !== undefined ? { maxAccounts: p.maxAccounts } : {}) })), markets: [...sim.markets.values()].map((m) => m.cfg), devnet: opts.devnet ?? false };
    return sim;
  }
  private env(): Env {
    const g = this.generation, alive = () => g === this.generation;
    return {
      now: () => this.clock.t,
      sleep: (ms) => this.clock.sleep(ms),
      // a process that was stopped is heard no more
      fetch: ((u: string, i?: RequestInit) => (alive() ? this.world.fetch(u, i) : new Promise<Response>(() => {}))) as typeof fetch,
      log: (l) => { this.out.push(String(l)); },
      store: { get: () => this.stored, set: (v) => { if (alive()) { this.stored = v; this.out.push(v); } } },
    };
  }
  start(): void { this.impl = this.make(this.env(), this.cfg, this); }
  /** ours is stopped and started again; `forget`: the disk is empty */
  restart(forget = false): void {
    this.keepHealth(); this.impl.stop(); this.generation++;
    if (forget) this.stored = undefined;
    this.start();
  }
  private keepHealth() { try { this.out.push(String(this.impl.health())); } catch (e) { this.out.push(String((e as Error).stack ?? e)); } }
  /** ends the scene; call it in a `finally` */
  close(): void {
    if (this.impl) { this.keepHealth(); try { this.impl.stop(); } catch (e) { this.out.push(String(e)); } }
    this.generation++;
    for (const k of OUTPUT) if (this.saved[k]) console[k] = this.saved[k]!;
    this.clock.reset();
  }
  /** seconds since the scene began */
  get s() { return (this.clock.t - this.t0) / 1000; }
  m(id = "A"): SimMarket { return this.markets.get(id)!; }
  get slot() { return this.chain.slot(); }
  at(sec: number, fn: () => void): void { this.clock.timer(fn, sec * 1000 - (this.clock.t - this.t0)); }
  every(sec: number, fn: () => void, from = sec, to = Infinity): void {
    const go = () => { if (this.s > to + 1e-9) return; fn(); this.clock.timer(go, sec * 1000); };
    this.at(from, go);
  }
  run(toSec: number): Promise<void> { return this.clock.run(this.t0 + toSec * 1000); }
  random(): number { return this.rand(); }

  // what happens on the chain
  /** the pools of a market (all, or those named) are at this price in USD from the next slot on */
  move(id: string, price: number, which?: number[], trade = true): void {
    const m = this.m(id), solUsd = m.cfg.quote ? this.solPool.last.price : 1, slot = this.slot + 1;
    m.pools.forEach((p, i) => { if (!which || which.includes(i)) p.set(slot, { price: price / solUsd }); });
    if (trade) this.world.trades.set(m.base, { usd: price, slot });
  }
  /** a trade of cents at this price in a pool that is not listed: the pools do not change, the index of last trades does */
  oddTrade(id: string, usd: number): void { this.world.trades.set(this.m(id).base, { usd, slot: this.slot }); }

  // what is asked of the code under test
  robot(id = "A", everySec = 2, from = 0.05): void {
    let last: { px: number; atMs: number } | null = null;
    this.every(everySec, () => {
      const rec: RobotRec = { m: id, t: this.s, ret: 0, retSlot: 0, res: null, done: false };
      this.robotRecs.push(rec);
      void this.call(() => this.impl.robot(id, last)).then((res) => { rec.res = res; rec.done = true; rec.ret = this.s; rec.retSlot = this.slot; if (res) last = { px: res.px, atMs: this.clock.t }; });
    }, from);
  }
  order(id: string, side: Side): void {
    const rec: OrderRec = { m: id, side, t: this.s, ret: 0, arrSlot: this.slot, retSlot: 0, res: null, done: false };
    this.orderRecs.push(rec);
    void this.call(() => this.impl.order(id, side)).then((res) => { rec.res = res; rec.done = true; rec.ret = this.s; rec.retSlot = this.slot; });
  }
  /** orders, sides in turns, at moments that no schedule knows */
  orders(id = "A", everySec = 3, from = 30, to = Infinity): void {
    let n = 0;
    const go = () => {
      if (this.s > to) return;
      this.order(id, n++ % 2 ? "short" : "long");
      this.clock.timer(go, everySec * 1000 * (0.5 + this.rand()));
    };
    this.at(from, go);
  }
  rooms(id = "A", everySec = 10): void {
    this.every(everySec, () => { let usd = NaN; try { usd = this.impl.room(id); } catch (e) { this.out.push(String((e as Error).stack ?? e)); } this.roomRecs.push({ m: id, t: this.s, slot: this.slot, usd }); });
  }
  private async call(f: () => Promise<Price | null>): Promise<Price | null> {
    try { const r = await f(); if (r) this.out.push(JSON.stringify(r)); return r; } catch (e) { this.out.push(String((e as Error).stack ?? e)); return null; }
  }

  // the checks
  /** the lowest and highest price in USD that the listed pools had between two slots */
  truth(id: string, s0: number, s1: number): { lo: number; hi: number } {
    const m = this.m(id); let lo = Infinity, hi = 0;
    for (let s = s0; s <= s1; s++) for (const p of m.pools) {
      const x = p.at(s); if (x.gone || x.broken) continue;
      const px = x.price * (m.cfg.quote ? this.solPool.at(s).price : 1);
      lo = Math.min(lo, px); hi = Math.max(hi, px);
    }
    return { lo, hi };
  }
  private report(what: string, bad: string[], all: number) {
    assert.ok(bad.length === 0, `${what}: ${bad.length} of ${all} wrong. ${bad.slice(0, 4).join(" | ")}`);
  }
  /**
   * Every order in [from, to]: its price is one that the pools had between its arrival and the answer (both sides: a liar moves nothing), its state is from after the arrival,
   * and it comes (unless `none` is allowed) in time. `range` replaces the truth where a stated limit of the design allows another price.
   */
  checkOrders(id = "A", o: { from?: number; to?: number; none?: "bad" | "ok" | "all"; slack?: number; latency?: number; range?: (r: OrderRec) => { lo: number; hi: number }; anyState?: boolean } = {}): void {
    const all = this.orderRecs.filter((r) => r.m === id && r.t >= (o.from ?? 0) && r.t <= (o.to ?? Infinity) && r.t <= this.s - 12), slack = o.slack ?? 0.003, bad: string[] = [];
    assert.ok(all.length > 0, "no orders were sent in the window");
    for (const r of all) {
      const at = `order ${r.side} at ${r.t.toFixed(1)}s`;
      if (!r.done) { bad.push(`${at}: no answer at all`); continue; }
      if (o.none === "all") { if (r.res) bad.push(`${at}: priced ${r.res.px.toFixed(4)}, must have none`); continue; }
      if (!r.res) { if ((o.none ?? "bad") === "bad") bad.push(`${at}: no price`); continue; }
      const t = o.range?.(r) ?? this.truth(id, r.arrSlot, r.retSlot);
      if (!(r.res.px >= t.lo * (1 - slack) && r.res.px <= t.hi * (1 + slack))) bad.push(`${at}: ${r.res.px.toFixed(5)} is not in [${t.lo.toFixed(5)}, ${t.hi.toFixed(5)}]`);
      // the 2nd highest of the providers' slots at arrival is at least 2 behind the chain's when two are honest
      // the old heads say no slot: -1
      else if (!o.anyState && r.res.slot !== undefined && !(UNDER_TEST !== "new" && r.res.slot < 0) && !(r.res.slot >= r.arrSlot + 4 && r.res.slot <= r.retSlot)) bad.push(`${at}: state of slot ${r.res.slot}, arrival at ${r.arrSlot}, answer at ${r.retSlot}`);
      else if ((o.none ?? "bad") === "bad" && r.ret - r.t > (o.latency ?? (6 * this.chain.slotMsBetween(this.at0(r.t), this.at0(r.ret)) + 3000) / 1000)) bad.push(`${at}: answered after ${(r.ret - r.t).toFixed(1)}s`);
    }
    this.report("orders", bad, all.length);
  }
  /** Every price a robot would post lies within what the pools had in the 25 s before it, and (unless `none` is allowed) never two calls in a row without one. */
  checkRobot(id = "A", o: { from?: number; to?: number; none?: "bad" | "ok" | "all"; slack?: number; range?: (r: RobotRec) => { lo: number; hi: number } } = {}): void {
    const all = this.robotRecs.filter((r) => r.m === id && r.t >= (o.from ?? 30) && r.t <= (o.to ?? Infinity) && r.t <= this.s - 12), slack = o.slack ?? 0.003, bad: string[] = [];
    assert.ok(all.length > 0, "no robot calls in the window");
    let empty = 0, since = 0;
    const gap = (end: number) => { if (empty >= 2 && (o.none ?? "bad") === "bad") bad.push(`robot had no price from ${since.toFixed(0)}s to ${end.toFixed(0)}s`); empty = 0; };
    for (const r of all) {
      const at = `robot at ${r.t.toFixed(0)}s`;
      if (o.none === "all") { if (r.res) bad.push(`${at}: ${r.res.px.toFixed(4)}, must have none`); continue; }
      if (!r.done || !r.res) { if (++empty === 1) since = r.t; continue; }
      gap(r.t);
      const t = o.range?.(r) ?? this.truth(id, this.slotAt(r.t - 25), r.retSlot);
      if (!(r.res.px >= t.lo * (1 - slack) && r.res.px <= t.hi * (1 + slack))) bad.push(`${at}: ${r.res.px.toFixed(5)} is not in [${t.lo.toFixed(5)}, ${t.hi.toFixed(5)}]`);
    }
    gap(all[all.length - 1]!.t);
    this.report("robot", bad, all.length);
  }
  /** what the robot posted last before `sec` */
  posted(id: string, sec: number): number | undefined { return this.robotRecs.filter((r) => r.m === id && r.res && r.ret <= sec).at(-1)?.res?.px; }
  roomAt(id: string, sec: number): number { return this.roomRecs.filter((r) => r.m === id && r.t <= sec).at(-1)?.usd ?? NaN; }
  /** the most the design lets be open once the room has risen all the way, from everything that lies in the pools (`core`: without positions far from the price) */
  roomBound(id: string, slot = this.slot, core = false): number {
    const m = this.m(id), counted = m.pools.reduce((a, p) => a + p.value(slot, core) * (p.o.feeBps / 25), 0);
    return Math.min(20_000, 0.0011 * counted + 0.0005 * m.cfg.dexVol24hUsd);
  }
  /**
   * The room over the whole scene: never more than the formula allows for what lies in the pools, never rising faster than 10 % of that an hour from nothing
   * (on devnet the floor of $200 stands under both), and down within `lag` seconds when the money leaves.
   */
  checkRoom(id = "A", o: { core?: boolean; lag?: number } = {}): void {
    const all = this.roomRecs.filter((r) => r.m === id), floor = this.cfg.devnet ? 200 : 0, lag = o.lag ?? 150, bad: string[] = [];
    assert.ok(all.length > 0, "the room was not asked");
    // CORPUS_OWN_ONLY=1: for proof on an old head, whose formula and rise were others: a room case then fails only for what it says itself
    if (process.env.CORPUS_OWN_ONLY === "1") return;
    let most = 0;
    const born = 0;
    for (const r of all) {
      const at = `room at ${r.t.toFixed(0)}s`, bound = this.roomBound(id, r.slot, o.core);
      most = Math.max(most, bound);
      if (!(r.usd >= 0 && Number.isFinite(r.usd))) { bad.push(`${at}: ${r.usd}`); continue; }
      const risen = (sec: number) => 0.1 * most * (sec / 3_600) * 1.05 + 0.01;
      if (r.usd > Math.max(floor, risen(r.t - born))) bad.push(`${at}: ${r.usd.toFixed(2)}, more than 10 % an hour of ${most.toFixed(0)} gives in ${(r.t - born).toFixed(0)}s`);
      // (it may rise in steps of up to a minute)
      else if (all.some((e) => e.t < r.t && r.usd - Math.max(floor, e.usd) > risen(r.t - e.t + 60))) bad.push(`${at}: ${r.usd.toFixed(2)}, up too fast`);
      else if (r.t > lag && r.usd > Math.max(floor, this.roomBound(id, this.slotAt(r.t - lag), o.core), bound) * 1.01 + risen(lag)) bad.push(`${at}: ${r.usd.toFixed(2)}, the pools allow ${bound.toFixed(2)}`);
    }
    this.report("room", bad, all.length);
  }
  private at0(sec: number): number { return this.t0 + sec * 1000; }
  /** the chain's slot at second `sec` of the scene */
  slotAt(sec: number): number { return this.chain.slot(this.t0 + sec * 1000); }
  /** no key that a provider was given, and no four letters of one in a row, in anything that came out */
  checkKeys(): void {
    this.keepHealth();
    const all = this.out.join("\n"), bad: string[] = [];
    for (const p of this.world.providers) for (let i = 0; i + 4 <= p.key.length; i++) if (all.includes(p.key.slice(i, i + 4))) { bad.push(`${p.name}: …${all.slice(Math.max(0, all.indexOf(p.key.slice(i, i + 4)) - 60), all.indexOf(p.key.slice(i, i + 4)) + 20).replaceAll("\n", " ")}…`); break; }
    assert.ok(bad.length === 0, `a key got out: ${bad.join(" | ")}`);
  }
}
