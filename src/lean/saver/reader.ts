/**
 * saver/reader.ts — what the chain says about every market in which somebody holds a position: the market, its price, its pool and its seats. Used by the saver and, with nodes of its own, by the outsider.
 *
 * An answer has to add up: the positions we know of a market are as many as it counts itself, and an account that is gone while the market still counts its position is a wrong answer. Then another node is asked,
 * and all seats are listed again. No account ever goes back to older bytes.
 */
import { PublicKey } from "@solana/web3.js";
import { CLOCK } from "../rewrite/answers.js";
import { errText, isOpen, keyOf, mkt, portfolioDexFilters, readMarket, readPortfolio, type Mkt, type Pfl } from "../rewrite/core.js";
import { feedPrice, pushPrice } from "../rewrite/answers.js";
import { LEG_SIZE, PORTFOLIO_HEADER_SIZE, PORTFOLIO_SIZE } from "../rewrite/vendor/core2/index.js";
import { SOURCE_PUSH, deriveRelayPda, paceRoom, parseRelayCfg } from "../rewrite/vendor/companions/feedrelay.js";
import { MARKET_RECORD_SIZE, parseLauncherCfg, parseMarketRecord } from "../rewrite/vendor/companions/launcher.js";
import { RC_CFG_SIZE, deriveRcPda, deriveRiskCfg, isUserMarket, parseRiskCfg } from "../rewrite/vendor/companions/risk.js";
import type { Nodes } from "./nodes.js";
import { type Feed, type Pool, type Seat } from "./work.js";

/** an answer is waited for so long */ export const LOOK_MS = 4_000; const LIST_MS = 15_000;
/** all seats are listed again after this, and as soon as something does not add up */ const LIST_SLOTS = 60;
/** an answer so many slots behind the newest one is only used when there is no other */ const BEHIND = 12;
/** the relay lets a mark go a 1500th for each slot since it did last, however often it is asked: so it is asked when so many have gone by */ const PACE = 1_500n, PAID_SLOTS = 10n;
const KEYS = 100;
/** does the node say that it will not answer for what was asked for (and not that it has a bad moment), so that asking for it once more is of no use? */ const refused = (e: unknown): boolean => /invalid|excluded|forbidden|denied|not (allowed|permitted|supported)|too (large|big)|too many (?!requests)|\b(400|403|413)\b|-3260\d|-32010/i.test(errText(e));
/** the bank's own clock is the first account of an answer; what a node says beside it can be wrong */
const slotOf = (r: { context: { slot: number }; value: ({ data: Buffer } | null)[] }): number => { const c = r.value[0]; if (!c || c.data.length < 40) throw new Error("an answer without the clock"); return Math.min(r.context.slot, Number(Buffer.from(c.data).readBigUInt64LE(0))); };

export interface Pins { percolator: PublicKey; dex: PublicKey; launcher: PublicKey; launcherCfgs: PublicKey[]; feedRelay: PublicKey; riskController: PublicKey }
type Acct = { data: Buffer; owner: PublicKey } | null;
interface Answer { slot: number; unix: bigint; of: Map<string, Acct> }
interface Row { p: Pfl; slot: number; /** the slot of the look that read him last (a list does not count: it shows everybody at once, and would begin the turn of the seats anew) */ at: number }
export type Rec = ReturnType<typeof parseMarketRecord> & { key: PublicKey };
type Near = (r: Row, pool: Pool | undefined) => 0 | 1 | 2;
/** does his position stand against that of the pool? */
export const against = (r: { p: Pfl }, { m, lp }: Pool): boolean => { const side = (p: Pfl | null) => p?.legs.find((l) => mkt(l) === m.key && isOpen(l))?.side; const a = side(r.p), b = side(lp); return !!a && !!b && a !== b; };
/** where the accounts of a market are; they never change */
interface Place { market: PublicKey; relay: PublicKey; authority: PublicKey; cfg: PublicKey; pda: PublicKey; source: PublicKey | null; lp: PublicKey | null }

export class Reader {
  /** every portfolio of the dex */ readonly rows = new Map<string, Row>(); /** the seats that were read: 1 = its owner wants to close, 2 = the pool does, and since when */ readonly marks = new Map<string, { state: number; since: bigint; worst: bigint; /** so much of it he wants closed (not said: all) */ qty?: bigint; slot: number }>();
  /** the configs of our launcher that name our exchange. Only we can make one (it takes the program's upgrade authority), so a new one is taken over from the chain as it comes; `others` do not */ readonly cfgs: Map<string, PublicKey>; private readonly others = new Set<string>();
  /** markets with positions whose record we do not have, and at which slot it was asked for last: nobody can read them, so they are blind */ private readonly sought = new Map<string, number>(); readonly places = new Map<string, Place>(); readonly pools = new Map<string, { pool: Pool; slot: number }>();
  /** newest slot of an answer, when that grew last, and whether it ever did */ slot = 0; protected slotMs: number; protected moved = false; private listed = -Infinity; private listing = false; /** when a look last showed something, and a list of the seats */ lookMs: number; protected listMs = -Infinity;
  /** each market by itself: the slot at which all of it was read last (its own account, its price, its pool, every seat that was asked for), and when that was. No other market, and no count, says anything about it */ readonly read = new Map<string, { slot: number; ms: number }>(); private readonly shown = new Map<string, number>(); /** when the seats that we know of a market added up to what it counts, last */ readonly whole = new Map<string, number>();
  readonly stats = { looks: 0, failed: 0, lists: 0 }; private readonly said = new Map<string, number>();
  /** ms from one request of a look to the next: a node that counts seconds refuses a heap */ protected get apart(): number { return 100; }
  /** requests of one look for seats that have to be watched; in turns when they are more */ protected get most(): number { return 4; }
  constructor(readonly o: { nodes: Nodes; pins: Pins; log: (l: string) => void }) { this.lookMs = this.slotMs = o.nodes.clock.now(); this.cfgs = new Map((o.pins.launcherCfgs ?? []).map((k) => [k.toBase58(), k])); }
  get stuckMs(): number { return this.now - this.slotMs; }
  protected get now(): number { return this.o.nodes.clock.now(); }
  protected say(key: string, l: string): void { if (this.now - (this.said.get(key) ?? -Infinity) < 60_000) return; if (this.said.size > 1_000) this.said.clear(); this.said.set(key, this.now); this.o.log(l); }

  /** the last look showed a market whose price it did not ask for */ private more = false;
  /** what the account of a seat says of a close */
  protected mark(portfolio: string, d: Buffer, slot: number): void { if ((this.marks.get(portfolio)?.slot ?? -1) <= slot) this.marks.set(portfolio, { state: d[6], since: d.readBigUInt64LE(128), worst: d.readBigUInt64LE(120), qty: d.readBigUInt64LE(112), slot }); }
  /** one look at everything, or (`only`) at these markets. `near`: is this seat to be read every time, and (2) with who asked to close it? The others are read in turns, in the free places of the requests */
  async see(near: Near, only?: ReadonlySet<string>): Promise<void> {
    if (only) return this.look(near, only); if (!this.rows.size) await this.list(); else if (this.slot - this.listed >= LIST_SLOTS || [...this.pools.keys()].some((k) => this.hidden(k))) void this.list();
    this.more = false; await this.look(near); if (this.more) await this.look(near); // (where the price of a market is, is only known after the first look at it)
  }

  private newest(slot: number): void { if (slot > this.slot) { this.moved = this.slot > 0; this.slot = slot; this.slotMs = this.now; } }

  /** accounts from one bank, with the time of that bank. `good`: what else has to be true of the answer; if there is no such one, the last is used */
  protected async get(keys: readonly PublicKey[], good: (a: Answer) => boolean = () => true): Promise<Answer> {
    const parse = (r: { context: { slot: number }; value: any[] }): Answer => {
      if (!Array.isArray(r?.value) || r.value.length !== keys.length + 1) throw new Error(`an answer about ${r?.value?.length ?? 0} of ${keys.length + 1} accounts`); const slot = slotOf(r as any); return { slot, unix: Buffer.from(r.value[0].data).readBigInt64LE(32), of: new Map(keys.map((k, i) => [k.toBase58(), r.value[i + 1] ? { data: Buffer.from(r.value[i + 1].data), owner: r.value[i + 1].owner } : null])) };
    };
    const a = await this.o.nodes.ask("getMultipleAccounts", (c) => c.getMultipleAccountsInfoAndContext([CLOCK, ...keys], { commitment: "confirmed", dataSlice: { offset: 0, length: 1_024 } }).then(parse), { ms: LOOK_MS, no: refused, good: (x) => x.slot >= this.slot - BEHIND && good(x) }); this.newest(a.slot); return a;
  }
  /** markets without a position, as last read */ protected readonly empty = new Map<string, Mkt>();
  /** markets without a position that we know of, to be looked at too (outsider) */ protected idle(): string[] { return []; }
  /** markets in which somebody we know holds a position */
  live(): Set<string> { const out = new Set<string>(); for (const { p } of this.rows.values()) for (const l of p.legs) if (isOpen(l)) out.add(mkt(l)); return out; }
  /** Does what we know of a market not add up to what it counts? */
  hidden(market: string): boolean { return this.missing(market) !== "0/0"; }
  private sums(): void { for (const k of this.pools.keys()) if (!this.hidden(k)) this.whole.set(k, this.now); }
  /** by how much, on each side */ private missing(market: string): string { const m = this.pools.get(market)?.pool.m; if (!m) return "0/0"; let long = 0n, short = 0n; for (const { p } of this.rows.values()) for (const l of p.legs) if (mkt(l) === market) if (l.side === 1) long += l.rawBasis; else if (l.side === 2) short += l.rawBasis; return `${m.rawBasisLong - long}/${m.rawBasisShort - short}`; }

  /** Every market with positions, its price and its pool, and of its seats those that may be due. Free places in a request go to those who were not read for the longest time */
  private async look(is: Near, only?: ReadonlySet<string>): Promise<void> {
    const live = this.live(); for (const k of this.pools.keys()) if (!live.has(k)) this.pools.delete(k); await this.find([...live].filter((k) => !this.places.has(k) && this.slot - (this.sought.get(k) ?? -Infinity) >= BEHIND));
    const seats = new Map<string, Row[]>(); for (const r of this.rows.values()) for (const l of r.p.legs) if (isOpen(l)) { const k = mkt(l), x = this.places.get(k); if (x && x.lp?.toBase58() !== r.p.key) { const s = seats.get(k); if (s) s.push(r); else seats.set(k, [r]); } }
    const parts: { keys: PublicKey[]; own: { keys: PublicKey[]; market: string }[] }[] = [], put = (keys: PublicKey[], market: string, only?: boolean) => { let x = parts.find((q) => q.keys.length + keys.length < KEYS); if (!x) { if (only) return false; parts.push((x = { keys: [], own: [] })); } x.keys.push(...keys); if (market) x.own.push({ keys, market }); return true; };
    const head = (x: Place) => [x.market, x.relay, x.cfg, ...(x.source ? [x.source] : []), ...(x.lp ? [x.lp] : [])], pair = (r: Row) => [keyOf(r.p.key), r.p.owner], rest: Row[] = [], watch: [Place, (readonly [Row, number])[]][] = [], /** whose turn it is: who was read longest ago; `both`: with his owner */ turn = (a: Row, b: Row, both: boolean) => { const own = (r: Row) => (both ? this.marks.get(r.p.key)?.slot ?? -1 : 0); return own(a) - own(b) || a.at - b.at; };
    for (const k of only ?? live) { const x = this.places.get(k); if (!x) continue; const mine = seats.get(k) ?? [], pool = this.pools.get(k)?.pool, how = mine.map((r) => [r, is(r, pool)] as const), by = (n: number) => how.filter(([, w]) => w === n).sort(([a], [b]) => turn(a, b, n === 2)).map((y, i) => ({ y, i }));
      // (those with their owner and those without take turns, so that neither keeps the other out)
      watch.push([x, [...by(2), ...by(1)].sort((a, b) => a.i - b.i).map(({ y }) => y)]); rest.push(...how.filter(([, w]) => !w).map(([r]) => r)); }
    const most = this.most * (KEYS - 8), many = Math.floor(most / Math.max(1, watch.filter(([, l]) => l.length).length)), room = watch.reduce((n, [, l]) => l.reduce((k, [, w]) => k + w, n), 0) <= most ? Infinity : many;
    for (const [x, l] of watch) { let left = room; const boxes: PublicKey[][] = [[]]; for (const [r, w] of l) { if (left < w && left < room) break; left -= w; const keys = w === 2 ? pair(r) : [keyOf(r.p.key)]; if (boxes.at(-1)!.length + w > KEYS - 8) boxes.push(keys); else boxes.at(-1)!.push(...keys); } for (const b of boxes) put([...head(x), ...b], x.market.toBase58()); }
    for (const k of this.idle()) put([this.places.get(k)!.market], k);
    for (const r of rest.sort((a, b) => turn(a, b, true))) if (!put(pair(r), "", true)) break;
    if (!parts.length) parts.push({ keys: [], own: [] }); // (nobody has a position: the clock alone, else time stands still here and the seats are never listed again)
    const ask = (keys: PublicKey[], markets: string[]): Promise<void> => this.get(keys, (a) => markets.every((k) => this.adds(k, a))).then((a) => this.use(a, markets));
    // (the node refuses what these ask for together: each half alone, so that one account that nobody may read hides no market but its own)
    const bad = new Set<string>(), halves = (l: { keys: PublicKey[]; market: string }[], keys: PublicKey[]): Promise<boolean> => ask(keys, l.map((y) => y.market)).then(() => true, async (e) => {
      const n = Math.ceil(l.length / 2); if (refused(e) && l.length && (l.length > 1 || l[0].keys.length < keys.length)) return (await Promise.all((n < l.length ? [l.slice(0, n), l.slice(n)] : [l]).map((y) => halves(y, y.flatMap((z) => z.keys))))).some(Boolean); for (const y of l) bad.add(y.market); this.say("look", `LOOK failed: ${errText(e).slice(0, 160)}`); return false; });
    if ((await Promise.all(parts.map(async (x, i) => { if (i) await this.o.nodes.clock.sleep(i * this.apart); return halves(x.own, x.keys); }))).some(Boolean)) this.lookMs = this.now; this.stats.looks++; if (bad.size) this.stats.failed++;
    for (const k of new Set(parts.flatMap((x) => x.own.map((y) => y.market)))) { const slot = this.shown.get(k) ?? 0; if (!bad.has(k) && slot > (this.read.get(k)?.slot ?? 0)) this.read.set(k, { slot, ms: this.moved ? this.now : -Infinity }); }
    this.sums();
  }
  /** An answer that shows no account where the market still counts its position is wrong. A market that is gone itself was closed, if nobody we know holds a position in it */
  private adds(market: string, a: Answer): boolean {
    const raw = a.of.get(market); if (!raw) return ![...this.rows.values()].some(({ p }) => p.legs.some((l) => mkt(l) === market && isOpen(l))); let m: Mkt; try { m = readMarket(market, raw.data); } catch { return false; } if (!m.rawBasisLong && !m.rawBasisShort) return true; const x = this.places.get(market)!; for (const k of [x.relay, x.cfg, x.source, x.lp]) if (k && a.of.get(k.toBase58()) === null && (k !== x.cfg || isUserMarket(m))) return false; // (a market on a public feed can do without a pool)
    let gone = false, long = 0n, short = 0n; for (const [k, { p }] of this.rows) for (const l of p.legs) if (mkt(l) === market && isOpen(l)) if (a.of.get(k) === null) gone = true; else if (l.side === 1) long += l.rawBasis; else short += l.rawBasis; return !gone || (long >= m.rawBasisLong && short >= m.rawBasisShort);
  }
  private use(a: Answer, markets: readonly string[]): void {
    const wrong = new Set(markets.filter((k) => !this.adds(k, a))); for (const [k, x] of a.of) { const r = this.rows.get(k); if (!r || r.slot > a.slot) continue; if (x) this.row(k, x, a.slot, a.slot); else if (!r.p.legs.some((l) => wrong.has(mkt(l)))) { this.rows.delete(k); this.marks.delete(k); } }
    for (const { p } of this.rows.values()) { const s = a.of.get(p.owner.toBase58()); if (s && s.owner.equals(this.o.pins.riskController) && s.data.length >= 136) this.mark(p.key, s.data, a.slot); }
    for (const k of markets) if ((this.pools.get(k)?.slot ?? -1) <= a.slot) try { if (this.market(k, a) && !wrong.has(k)) this.shown.set(k, a.slot); } catch (e) { this.say(`m:${k}`, `MARKET ${k}: ${errText(e).slice(0, 160)}`); }
  }
  protected row(key: string, x: NonNullable<Acct>, slot: number, at = this.rows.get(key)?.at ?? -1): void { try { if (!x.owner.equals(this.o.pins.percolator)) throw new Error(); const p = readPortfolio(key, x.data); if (!p.dex.equals(this.o.pins.dex)) throw new Error(); this.rows.set(key, { p, slot, at }); } catch { this.rows.delete(key); } }
  /** gives back whether the market can be judged by what was shown: its price and its pool too, if somebody holds a position in it */
  private market(key: string, a: Answer): boolean {
    const { pins } = this.o, x = this.places.get(key)!, get = (k: PublicKey | null) => (k ? a.of.get(k.toBase58()) ?? null : null), raw = get(x.market), relay = get(x.relay), cfg = get(x.cfg); if (!raw) { this.empty.delete(key); return true; } if (!raw.owner.equals(pins.percolator)) return false; const m = readMarket(key, raw.data), held = m.rawBasisLong > 0n || m.rawBasisShort > 0n; if (held) this.empty.delete(key); else this.empty.set(key, m); if (!a.of.has(x.cfg.toBase58())) return !held;
    let feed: Feed | null = null; if (relay && relay.owner.equals(pins.feedRelay)) { const r = parseRelayCfg(relay.data); if (!x.source) this.more = true; x.source = r.sourceAccount; const s = get(x.source), acct = s && { ...s, slot: a.slot, lamports: 0 }, push = r.sourceType === SOURCE_PUSH, f = !acct ? "its price account was not read" : push ? pushPrice(acct, a.slot, a.unix) : feedPrice(acct, a.unix);
      if (!m.oracleAuth.equals(x.authority)) this.say(`auth:${key}`, `MARKET ${key}: its relay is not its oracle`); else if (r.halt === 1 || typeof f === "string" || f.ageS > r.maxSourceAge || (!push && f.conf !== undefined && f.conf * 10_000n > f.price * r.maxConfBps)) { if (typeof f === "string") this.say(`feed:${key}`, `MARKET ${key}: ${f}`); } else { const room = push && held ? paceRoom(r, m.markPrice, { aggCount: f.aggCount! }, BigInt(a.slot)) : 0n; feed = { target: held ? f.price : f.limited ?? f.price, price: f.price, age: f.ageS, still: push && held && (room + 1n) * PACE <= m.markPrice * PAID_SLOTS, /* (Core moves it by `maxMoveBps` at most in one go) */ room: room * 10_000n < m.markPrice * m.maxMoveBps ? room : (m.markPrice * m.maxMoveBps) / 10_000n }; } }
    if (cfg && cfg.owner.equals(pins.riskController) && cfg.data.length === RC_CFG_SIZE) x.lp = parseRiskCfg(cfg.data).lpPortfolio; const own = get(x.lp); if (own && !this.rows.has(x.lp!.toBase58())) this.row(x.lp!.toBase58(), own, a.slot); /* (its config names it: no list has to show it) */ const lp = x.lp ? this.rows.get(x.lp.toBase58())?.p ?? null : null, ready = !!cfg && !!lp && x.source !== null;
    const seats: Seat[] = []; for (const { p } of this.rows.values()) if (p.key !== lp?.key && p.legs.some((l) => mkt(l) === key && isOpen(l))) { const s = this.marks.get(p.key); seats.push({ p, state: s?.state ?? 0, since: s?.since ?? 0n }); }
    const keys = { program: pins.riskController, cfg: x.cfg, percolator: pins.percolator, dex: pins.dex, market: x.market, lpPortfolio: x.lp ?? x.market, rcPda: x.pda };
    if (x.source) this.pools.set(key, { slot: a.slot, pool: { keys, name: key.slice(0, 6), relay: x.relay, source: x.source, authority: x.authority, feedRelay: pins.feedRelay, m, feed, cfg: cfg?.data ?? Buffer.alloc(0), lp: ready ? lp : null, seats } }); return !held || ready || (!isUserMarket(m) && !cfg && !!x.source);
  }
  /** the launcher's record of a market says where the rest is */
  private async find(markets: readonly string[]): Promise<void> {
    if (markets.length) await Promise.all((markets.length < 3 ? markets : [undefined]).map((m) => this.learn(m)));
    for (const k of markets) if (this.places.has(k)) this.sought.delete(k); else { this.sought.set(k, this.slot); this.say(`find:${k}`, `MARKET ${k} has positions and no record of our launcher`); }
  }
  /** the records in a list that are ours. (One whose config is not shown is left out, and with it nothing but its own market) */
  protected async ours(rows: readonly { key: string; data: Buffer }[]): Promise<Rec[]> {
    const all = rows.flatMap((r) => { try { return [{ ...parseMarketRecord(r.data), key: new PublicKey(r.key) }]; } catch { return []; } }), what = new Map(all.map((r) => [r.cfg.toBase58(), r.cfg])); for (const k of what.keys()) if (this.cfgs.has(k) || this.others.has(k)) what.delete(k);
    await Promise.all([...what].slice(0, 5).map(async ([k, key]) => { const a = (await this.get([key]).catch(() => null))?.of.get(k); if (!a) return void this.say(`cfg:${k}`, `the config ${k} of our launcher was not shown`); let is = false; try { is = a.owner.equals(this.o.pins.launcher) && parseLauncherCfg(a.data).dex.equals(this.o.pins.dex); } catch { /* not a config */ } if (is) { this.cfgs.set(k, key); this.o.log(`a new config of our launcher: ${k}`); } else this.others.add(k); }));
    return all.filter((r) => this.cfgs.has(r.cfg.toBase58()));
  }
  /** all records, or that of one market. Gives back how many are ours */
  protected async learn(market?: string): Promise<number> {
    const { pins } = this.o; try {
      const l = await this.ours((await this.many(pins.launcher, [{ dataSize: MARKET_RECORD_SIZE }, ...(market ? [{ memcmp: { offset: 40, bytes: market } }] : [])])).rows);
      for (const x of l) { const k = x.market.toBase58(), cfg = deriveRiskCfg(pins.riskController, x.market, x.creator)[0]; if (!this.places.has(k)) this.places.set(k, { market: x.market, relay: x.adapterCfg, authority: deriveRelayPda(pins.feedRelay, x.adapterCfg)[0], cfg, pda: deriveRcPda(pins.riskController, cfg)[0], source: null, lp: null }); } return l.length;
    } catch (e) { this.say("find", `FIND failed: ${errText(e).slice(0, 160)}`); return 0; }
  }
  protected many(program: PublicKey, filters: object[], dataSlice?: { offset: number; length: number }): Promise<{ slot: number; rows: { key: string; owner: PublicKey; data: Buffer }[] }> {
    return this.o.nodes.ask("getProgramAccounts", async (c) => { const r: any = await (c as any).getProgramAccounts(program, { commitment: "confirmed", filters, withContext: true, ...(dataSlice ? { dataSlice } : {}) }); if (!Array.isArray(r?.value) || typeof r.context?.slot !== "number") throw new Error("a list that can not be right"); return { slot: r.context.slot, rows: r.value.map((x: any) => ({ key: x.pubkey.toBase58(), owner: x.account.owner, data: Buffer.from(x.account.data) })) }; }, { ms: LIST_MS, good: (x) => x.slot >= this.slot - BEHIND - 10 });
  }
  /** All portfolios of the dex, only as far as their first place (a seat has no other). Whoever has a position and is not in the list stays until his own account says that he is gone */
  private async list(): Promise<void> {
    if (this.listing) return; this.listing = true; const { pins } = this.o; try {
      const { slot: said, rows } = await this.many(pins.percolator, portfolioDexFilters(pins.dex), { offset: 0, length: PORTFOLIO_HEADER_SIZE + LEG_SIZE }), slot = Math.min(said, this.slot); this.listed = slot; // (a list has no clock: it counts as no newer than the newest look, and before the first look as from before)
      this.stats.lists++; if (rows.length) this.listMs = this.now;
      for (const r of rows) { const had = this.rows.get(r.key); if (!had || had.slot <= slot) this.row(r.key, { owner: r.owner, data: Buffer.concat([r.data.subarray(0, PORTFOLIO_HEADER_SIZE + LEG_SIZE), Buffer.alloc(PORTFOLIO_SIZE)], PORTFOLIO_SIZE) }, slot); }
      for (const [k, r] of this.rows) if (r.slot < slot && !r.p.legs.some(isOpen)) { this.rows.delete(k); this.marks.delete(k); }
      this.sums();
    } catch (e) { this.say("list", `LIST failed: ${errText(e).slice(0, 160)}`); } finally { this.listing = false; }
  }
}
