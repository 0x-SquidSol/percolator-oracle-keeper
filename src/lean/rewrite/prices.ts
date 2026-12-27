/**
 * rewrite/prices.ts — keeps the price of every served market near its feed and young.
 *
 * The program does the work: FeedRelay's `Crank` (or, for a market of the manifest on the OracleAdapter, `Record` + `Crank`) reads the feed, clamps the step to `maxMoveBps` and adds the funding.
 * This decides only WHEN to send one: the feed is far enough away, the price gets old, or funding is due. Funding is in index units (1/10,000 of a price unit) in this Core; nothing here computes it.
 * A market with open positions comes first and in transactions of its own group; an empty one takes any price in one step, so it can wait for a larger gap.
 */
import { decodeSolLog64, errText } from "./core.js";
import { EVT_CRANK, EVT_HOLD, crank, holdSlots } from "./vendor/companions/feedrelay.js";
import { STATUS, adapterRecordAndCrank, type Market } from "./vendor/core2/index.js";
import type { PublicKey } from "@solana/web3.js";
import { feedPrice, pushPrice, type FeedPrice } from "./answers.js";
import type { Acct } from "./chain.js";
export { feedPrice, pushPrice, type FeedPrice };
import type { Batcher, Item } from "./batch.js";
import type { Pins, Served } from "./registry.js";

const /** a price is used for so long when the reads after it do not bring it */ FEED_MS = 10_000;
export const GAP_BPS = 10n, GAP_EMPTY_BPS = 25n, FUND_MS = 60_000;
/** the newest slots of its life in which a price is renewed whatever the feed does: the relay's own rule, and not later than 3/4 of its life for any other */
export const renewAt = (maxStaleness: bigint): bigint => { const h = holdSlots(maxStaleness), q = (maxStaleness * 3n) / 4n; return h < q ? h : q; };
/** all units and contracts are zero: the program then takes any price */
export const isEmpty = (m: Market): boolean => m.oiLong === 0n && m.oiShort === 0n && m.rawBasisLong === 0n && m.rawBasisShort === 0n;
export const gapBps = (mark: bigint, feed: bigint): bigint => (mark === 0n ? 10_000n : ((feed > mark ? feed - mark : mark - feed) * 10_000n) / mark);

export class Prices {
  /** some market with positions is behind its feed: come back soon. Ours, and those of users */
  behind = false; behindUser = false;
  /** market -> why its price is not renewed now (health) */
  readonly alarms = new Map<string, string>();
  /** market -> the last feed price seen, with its age */
  readonly feeds = new Map<string, FeedPrice>();
  /** markets whose feed has too wide a range: the program refuses its price */ readonly unsure = new Set<string>(); /** a mark of so few atoms that the largest step is less than one: nothing can move it any more */ readonly stuck = new Set<string>();
  private readonly fundMs = new Map<string, number>(); private readonly seen = new Map<string, bigint>(); /** when a feed was read last, and how old its price was then */ private readonly readAt = new Map<string, { ms: number; slot: number; ageS: bigint }>();
  constructor(private readonly o: { pins: Pins; batch: Batcher; now: () => number; gapBps?: bigint; emptyGapBps?: bigint; /** the pool of a market, once its controller was read */ pool?: (key: string) => { cfg: PublicKey; lp: PublicKey } | null }) {}

  /** price accounts of the served markets (few: markets share them) */
  wants(list: readonly Served[]): PublicKey[] { return [...new Map(list.flatMap((s) => s.sources).map((k) => [k.toBase58(), k])).values()]; }

  /** cranks that are due: our own markets first, then by positions, age and distance. `users` = false: the markets of users wait for a later round, and what is known of them stays */
  plan(list: readonly Served[], markets: ReadonlyMap<string, Market>, read: ReadonlyMap<string, Acct | null>, unix: bigint | null, slot: number, users = true, /** false: only these markets, now, because their price changed; what is known of the others stays */ all = true, /** markets that this round did not ask for: what is known of them stays */ rest?: ReadonlySet<string>): Item[] {
    const out: { i: Item; rank: bigint }[] = [], t = this.o.now(); if (all) this.behind = false; if (all && users) this.behindUser = false; const names = new Set(list.map((s) => s.key));
    if (all) for (const m of [this.alarms, this.feeds, this.fundMs, this.seen, this.unsure, this.stuck, this.readAt]) for (const k of m.keys()) if (!names.has(k)) m.delete(k);
    for (const s of list) if ((s.official || users) && !rest?.has(s.key)) try {
      this.unsure.delete(s.key); this.stuck.delete(s.key); const m = markets.get(s.key); if (!m) { this.alarms.set(s.key, "its market does not show"); continue; }
      if (m.status !== STATUS.ACTIVE) { this.alarms.delete(s.key); this.feeds.delete(s.key); continue; }
      const last = this.seen.get(s.key); if (last === undefined || m.lastOracleSlot > last) { if (last !== undefined) { this.o.batch.landed(s.key); this.fundMs.set(s.key, t); } this.seen.set(s.key, m.lastOracleSlot); }
      const age = BigInt(slot) > m.lastOracleSlot ? BigInt(slot) - m.lastOracleSlot : 0n, old = m.markPrice > 0n && age > m.maxStaleness, late = old ? `its price is ${age} slots old (limit ${m.maxStaleness}): ` : "";
      if (s.halted) { this.alarms.set(s.key, `${late}the guardian stopped its relay`); this.feeds.delete(s.key); continue; }
      if (s.sources.some((x) => !read.has(x.toBase58()))) { const f = this.feeds.get(s.key), at = this.readAt.get(s.key); if (f && at && t - at.ms <= FEED_MS) { const ageS = at.ageS + BigInt(s.push ? Math.max(0, slot - at.slot) : Math.ceil((t - at.ms) / 1_000)); this.feeds.set(s.key, { ...f, ageS }); } else this.feeds.delete(s.key); continue; } // a part of the read that did not come: what was read a moment ago still counts, and gets older
      const src = read.get(s.sources[0].toBase58()), f = s.push ? pushPrice(src, slot, unix) : feedPrice(src, unix); if (typeof f === "string") { this.alarms.set(s.key, late + f); this.feeds.delete(s.key); continue; }
      const q = s.sources[1] ? feedPrice(read.get(s.sources[1].toBase58()), unix) : null; if (typeof q === "string") { this.alarms.set(s.key, late + q); this.feeds.delete(s.key); continue; }
      const target = q ? (q.price ? (f.price * 1_000_000n) / q.price : 0n) : f.limited ?? f.price, ageS = q && q.ageS > f.ageS ? q.ageS : f.ageS; if (target === 0n) continue;
      this.readAt.set(s.key, { ms: t, slot, ageS }); this.feeds.set(s.key, { price: s.push ? f.price : target, ageS, ...(s.push ? { limited: target, at: f.at } : {}) });
      const soon = () => { if (s.official) this.behind = true; else this.behindUser = true; }, empty = isEmpty(m), gap = gapBps(m.markPrice, target), both = m.oiLong > 0n && m.oiShort > 0n && m.fundingCfg !== 0n, renew = age >= renewAt(m.maxStaleness);
      const far = gap >= (empty ? this.o.emptyGapBps ?? GAP_EMPTY_BPS : this.o.gapBps ?? GAP_BPS), fund = both && t - (this.fundMs.get(s.key) ?? 0) >= FUND_MS;
      // the program refuses an older feed price (2 s of doubt: our clock is the one of the last block; a slot is exact)
      const unit = s.push ? "slots" : "s"; if (ageS > s.maxSourceAge + (s.push ? 0n : 2n)) { if (far || renew || old || m.markPrice === 0n || s.push /* nobody can open there without a young one */) { this.alarms.set(s.key, `${late}its feed price is ${ageS} ${unit} old (limit ${s.maxSourceAge} ${unit}): the price pusher has to post`); if (!empty && s.official) soon(); } continue; }
      if ([f, q].some((x) => x?.conf !== undefined && x.conf > (x.price * s.maxConfBps) / 10_000n)) { this.alarms.set(s.key, `${late}its feed is not sure enough of its price (limit ${s.maxConfBps} bps): the program refuses it`); this.unsure.add(s.key); continue; }
      if (!empty && m.markPrice > 0n && target !== m.markPrice && m.markPrice * m.maxMoveBps < 10_000n) { this.stuck.add(s.key); this.alarms.set(s.key, `${late}its mark of ${m.markPrice} atoms can not move any more (one step is at most ${m.maxMoveBps} bps, less than an atom): closings go on at the price of the feed, and the market ends when its mark is too old`); continue; }
      this.alarms.delete(s.key); if (old) this.alarms.set(s.key, `${late}a crank is on its way`);
      if (!empty && far) soon();
      if (!(far || renew || fund) || !this.o.batch.ready(s.key, slot)) continue;
      if (fund) this.fundMs.set(s.key, t); // asked for once a minute, also when the program holds it
      const P = this.o.pins, ixs = s.oracle === "relay" ? [crank(P.feedRelay!, { cfg: s.cfg, market: s.market, source: s.sources[0], relayPda: s.authority, percolator: P.percolator })]
        : adapterRecordAndCrank(P.oracleAdapter!, { cfg: s.cfg, market: s.market, percolator: P.percolator, feed: s.sources[0], feedType: 1, ...(s.sources[1] ? { quoteFeed: s.sources[1], quoteFeedType: 1 } : {}) });
      // the next FeedRelay asks for the market's pool while a market on our own pushers has positions (984 without it); today's does not look at more than six accounts
      const pool = s.push ? this.o.pool?.(s.key) : null; if (pool) ixs[0].keys.push(...[pool.cfg, pool.lp].map((pubkey) => ({ pubkey, isSigner: false, isWritable: false })));
      const worth = ((m.oiLong > m.oiShort ? m.oiLong : m.oiShort) * m.markPrice) / 1_000_000n, group = worth >= 1_000_000n ? "positions" : "empty";
      out.push({ rank: (s.official ? 1n << 62n : 0n) + (group === "positions" ? 1n << 60n : 0n) + (renew ? 1n << 50n : 0n) + gap, i: { key: s.key, ...(group === "positions" ? { market: s.key } : {}), ixs, group, own: s.official, ...(s.official && group === "positions" ? { quick: true, price: true } : {}), must: group === "positions", ...(renew ? { renew } : {}), ...(group === "positions" || s.official ? { maxPauseMs: 15_000 } : {}), text: `${s.name} ${m.markPrice} -> ${target} (${m.markPrice === 0n ? "first price" : far ? `${gap} bps` : renew ? `${age} slots old` : "funding"})` } });
    } catch (e) { this.alarms.set(s.key, `left out: ${errText(e).slice(0, 120)}`); } // never at the cost of the other markets
    return out.sort((a, b) => (b.rank > a.rank ? 1 : b.rank < a.rank ? -1 : 0)).map((x) => x.i);
  }
}
/** a relay crank that worked but was held by the program changed nothing */
export const heldLogs = (logs: string[]): boolean => { const e = decodeSolLog64(logs).map((x) => x.tag); return e.includes(EVT_HOLD) && !e.includes(EVT_CRANK); };
