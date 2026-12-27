/**
 * lean/plan.ts — what the liquidator wants to do with one portfolio, decided by running the rewritten Core's own arithmetic (vendor/core2) on the accounts that were read. Pure: no RPC, no
 * clock, no memory. The Core settles whole portfolios, so everything here is about a whole portfolio with all its markets.
 *
 *   check          what a refresh (Op 10) would find: fine, takeover allowed (Op 15), or broke (Op 12)
 *   saviours       the refreshes of other portfolios after which an unpaid gain is paid and a trader no longer has to be closed ("losers first", docs/insurance-and-paid-gains.md of the Core)
 *   atStake        what the buffers of some markets pay if the price goes on against this trader
 *   inTime         the order of urgent work: everybody before the buffer has to pay for him, and when there are not places enough for that, the largest
 *   planTakeover   the transaction [refresh loser, refresh taker, (refresh loser), takeover] with the amount this taker can carry
 *   credit         a takeover portfolio as it will be after a takeover of ours that no read shows yet
 */
import { MAX_LEGS, SIDE, STATUS, U64_MAX, leanErrorName, math as M, sideOfMarket, simulateLiquidate, simulateRefresh, simulateTakeover, termsOf, unsettledPnl, canClearPosition, marketsOf, moveCounters, passedMarkets, type MarketKey, type Leg, type Market, type Portfolio } from "./vendor/core2/index.js";
import { isOpen, keyOf, mkt, type Pfl } from "./core.js";

export type Markets = ReadonlyMap<string, Market>;
export const youngAt = (m: Market, slot: bigint): boolean => M.young(m.markPrice, slot, m.lastOracleSlot, m.maxStaleness);
const poolOf = (m: Market): M.Pool => ({ cash: m.realizedPool, insurance: m.insurance, owed: m.totalPosPnl, lent: m.insFronted });
/** what the market is short of before it pays any gain (it pays all gains or none) */
export const shortOf = (m: Market): bigint => { const funds = M.poolFunds({ lendBps: m.maxFrontBps }, poolOf(m)); return m.totalPosPnl > funds ? m.totalPosPnl - funds : 0n; };
/** value of the position at the mark */
export const notionalOf = (m: Market, l: Pick<Leg, "side" | "rawBasis">): bigint => (l.side === SIDE.FLAT ? 0n : M.shareOfValue(m.markPrice, M.contractsOf(sideOfMarket(m, l.side), l.rawBasis), 10_000n));

/** a position somebody has to act on. `short` = what is missing: of its maintenance margin (takeover), or of its loss (broke) */
export interface RiskLeg { market: string; leg: Leg; lock: bigint; mm: bigint; short: bigint; notional: bigint; /** no young price: the program would refuse */ stale: boolean }
export interface Check {
  p: Pfl;
  /**
   * ok; held = under its maintenance margins but for gains that are not paid yet; takeover = positions of it may be taken over; broke = it owes more than it has free, only Op 12 works;
   * unknown = it cannot be simulated (a market of it was not read, or the program would refuse for another reason)
   */
  state: "ok" | "held" | "takeover" | "broke" | "unknown";
  why?: string;
  /** as its own refresh leaves it (null when that is refused) */
  after: Portfolio | null;
  risk: RiskLeg[];
  /** active markets that owe it a gain which its own refresh does not pay */
  gains: string[];
  /** the sum of those gains; free and locked money and maintenance margins after its refresh (as stored, when broke) */
  unpaid: bigint; money: bigint; mm: bigint;
  /** market -> loss that no refresh has booked yet, and their sum */
  losses: Map<string, bigint>; loss: bigint;
  /** a refresh pays it a gain without which it is under its maintenance margins */
  collects: boolean;
}

/** Everything the keeper wants to know about one portfolio, if a transaction runs in `slot`. */
export function check(p: Pfl, markets: Markets, slot: bigint): Check {
  const c: Check = { p, state: "ok", after: null, risk: [], gains: [], unpaid: 0n, money: p.capital + p.totalLockedMm, mm: p.totalMm, losses: new Map(), loss: 0n, collects: false };
  for (const l of p.legs) { const m = markets.get(mkt(l)); if (!m) return { ...c, state: "unknown", why: `its market ${mkt(l)} was not read` }; const u = unsettledPnl(m, l); if (u < 0n) { c.losses.set(mkt(l), -u); c.loss -= u; } }
  const r = simulateRefresh(p, markets, slot);
  const owes = (after: Pick<Portfolio, "legs">, ms: Markets) => { for (const l of after.legs) if (l.posPnl > 0n && ms.get(mkt(l))!.status === STATUS.ACTIVE) { c.gains.push(mkt(l)); c.unpaid += l.posPnl; } };
  if (!r.ok) {
    if (r.code !== 107) return { ...c, state: "unknown", why: r.reason };
    c.state = "broke";
    // which positions are broke, whether or not their prices are young enough to close them
    const now = new Map([...markets].map(([k, m]) => [k, m.status === STATUS.ACTIVE ? { ...m, lastOracleSlot: slot } : m])), x = simulateLiquidate(p, now, slot);
    if (!x.ok) return { ...c, state: "unknown", why: x.reason };
    for (const k of x.closed) { const market = k.toBase58(), leg = p.legs.find((l) => mkt(l) === market)!, m = markets.get(market)!; c.risk.push({ market, leg, lock: leg.lockedMm, mm: leg.cachedMm, short: x.debt - x.found, notional: notionalOf(m, leg), stale: m.status === STATUS.ACTIVE && !youngAt(m, slot) }); }
    owes(x.portfolio, markets); // (what is left of a gain after its own losses; free money and paid gains went into the debts)
    return c;
  }
  const a = r.portfolio; c.after = a; c.money = a.capital + a.totalLockedMm; c.mm = a.totalMm; owes(a, r.markets);
  const had = p.capital + p.totalLockedMm; c.collects = c.money > had && had < c.mm && c.money >= c.mm;
  const gains = a.legs.reduce((s, l) => { const m = r.markets.get(mkt(l))!; return m.status === STATUS.ACTIVE && youngAt(m, slot) ? s + l.posPnl : s; }, 0n);
  for (const l of a.legs) {
    const m = r.markets.get(mkt(l))!; if (!isOpen(l) || m.status !== STATUS.ACTIVE || l.lockedMm >= l.cachedMm) continue;
    if (M.takeoverAllowed(a.capital, a.totalLockedMm, a.totalMm, { lock: l.lockedMm, mm: l.cachedMm, unpaid: l.posPnl }, gains)) c.risk.push({ market: mkt(l), leg: l, lock: l.lockedMm, mm: l.cachedMm, short: l.cachedMm - l.lockedMm, notional: notionalOf(m, l), stale: !youngAt(m, slot) });
  }
  c.state = c.risk.length ? "takeover" : c.money < c.mm && c.unpaid > 0n ? "held" : "ok";
  return c;
}
/** the price goes so much further against him before anybody acts */
export const STAKE_BPS = 1_000n;
/**
 * What the buffers of the markets `on` would pay for this portfolio if the price went 10 % further against it before anybody acted. The Core pays a loss from the position's own lock, then from free money, never
 * from another position's lock. So: for each position there, its loss that is not booked yet and 10 % of its value, less its own lock and its own gain; from the sum the free money goes off, as far as the losses of
 * his other positions leave it. Never below 0. A dollar more of it needs ten dollars of a position on these markets; nothing that happens on other markets raises it above that.
 */
export function atStake(p: Pick<Portfolio, "capital" | "legs">, markets: Markets, on: (market: string) => boolean, bps: bigint | ((market: string) => bigint) = STAKE_BPS): bigint {
  let need = 0n, free = p.capital;
  for (const l of p.legs) {
    const m = markets.get(mkt(l)); if (!m || m.status === STATUS.RESOLVED) continue; const mine = on(mkt(l)), has = l.lockedMm + l.posPnl + unsettledPnl(m, l), x = (mine ? (notionalOf(m, l) * (typeof bps === "bigint" ? bps : bps(mkt(l)))) / 10_000n : 0n) - has;
    if (x > 0n) { if (mine) need += x; else free -= x; }
  }
  if (free > 0n) need -= free; return need > 0n ? need : 0n;
}
/** he can wait so many rounds or more */
export const FAR = 40;
/** How many more rounds the prices can go on against him, `speed` bps of each market in a round, before the buffers have to pay for him. 0 = in the next one, or already */
export const roundsLeft = (p: Pick<Portfolio, "capital" | "legs">, markets: Markets, on: (market: string) => boolean, speed: (market: string) => number): number => {
  let ok = 0, no = FAR + 1; while (no - ok > 1) { const n = (ok + no) >> 1; if (atStake(p, markets, on, (k) => BigInt(Math.ceil(speed(k) * n))) === 0n) ok = n; else no = n; } return ok;
};
/** a round kept for one refusal */
const SPARE = 1;
/**
 * THE order of urgent work. A round has `places` for each `kind` of it.
 *   1  The largest (by what is at stake), as long as the last of them has as much at stake as everybody smaller together, wait for nobody: at most half of the places. (By deadline alone 300 accounts of $1 each made a trader with
 *      $36,000 wait until his last round, and that cost him $199 of $209.)
 *   2  All others by deadline. The largest chooses first: a place in the last round in which he is still in time (one round is kept for a refusal). For whom larger ones have left none, he comes too late whatever is done: his
 *      deadline is then the first round that has a place. So those who are in time have as much at stake together as any choice could have, and when there are places enough for all, all are in time.
 *   3  A place that nobody needs in this round for his deadline goes to the largest of those who could wait.
 */
export function inTime<T extends { stake: bigint; left: number; kind: string }>(list: readonly T[], places: (kind: string) => number): T[] {
  const more = (a: T, b: T) => (a.stake > b.stake ? -1 : a.stake < b.stake ? 1 : 0), kinds = new Map<string, T[]>(), out: { x: T; round: number }[] = [];
  for (const x of [...list].sort((a, b) => more(a, b) || a.left - b.left)) { const l = kinds.get(x.kind); if (l) l.push(x); else kinds.set(x.kind, [x]); }
  for (const [kind, l] of kinds) {
    const all = Math.max(1, places(kind)); /* (none in this round: the order is the same) */ let sum = l.reduce((s, x) => s + x.stake, 0n), first = 0; l.slice(0, all >> 1).forEach((x, i) => { sum -= x.stake; if (x.stake > 0n && x.stake >= sum) first = i + 1; }); for (const x of l.slice(0, first)) out.push({ x, round: -1 });
    const room = all - first, used: number[] = [], free = (d: number) => (used[d] ?? 0) < room, due = new Map<T, number>(), late: T[] = [], put = (x: T, to: number): boolean => { let d = to; while (d >= 0 && !free(d)) d--; if (d < 0) return false; used[d] = (used[d] ?? 0) + 1; due.set(x, to); return true; };
    for (const x of l.slice(first)) if (!put(x, Math.max(0, x.left - SPARE))) late.push(x); for (const x of late) { let d = Math.max(0, x.left - SPARE) + 1; while (!put(x, d)) d++; }
    let rest = l.slice(first); for (let round = 0; rest.length; round++) {
      // how many of this round's places have to go to deadlines up to `d`, so that all the others can still be met
      const need: number[] = []; for (const x of rest) { const d = Math.max(0, due.get(x)! - round); need[d] = (need[d] ?? 0) + 1; } for (let d = 0, n = 0; d < need.length; d++) { n += need[d] ?? 0; need[d] = n - room * d; }
      let q = room; rest = rest.filter((x) => { const d = Math.max(0, due.get(x)! - round); if (!q || need.some((n, i) => i < d && n >= q)) return true; q--; for (let i = d; i < need.length; i++) need[i]--; out.push({ x, round }); return false; });
    }
  }
  return out.sort((a, b) => a.round - b.round || more(a.x, b.x) || a.x.left - b.x.left).map((y) => y.x);
}
/** the value of his positions there: decides between two with nothing at stake */
export const valueOn = (p: Pick<Portfolio, "legs">, markets: Markets, on: (market: string) => boolean): bigint => p.legs.reduce((s, l) => { const m = markets.get(mkt(l)); return m && on(mkt(l)) ? s + notionalOf(m, l) : s; }, 0n);
/** His gains on the markets `on`, when it is they that keep him above his maintenance margins or bring him there; else 0. (What a refresh leaves him, plus what those markets still owe him, less what others paid him with it) */
export function savedBy(c: Check, markets: Markets, on: (market: string) => boolean): bigint {
  if (!c.after) return 0n; let has = c.money, gain = 0n; const unpaid = new Set(c.gains);
  for (const l of c.after.legs) if (unpaid.has(mkt(l)) && on(mkt(l))) { has += l.posPnl; gain += l.posPnl; }
  for (const l of c.p.legs) if (!unpaid.has(mkt(l))) { const g = l.posPnl + unsettledPnl(markets.get(mkt(l))!, l); if (g > 0n) { if (on(mkt(l))) gain += g; else has -= g; } }
  return has >= c.mm ? gain : 0n;
}
export const inTrouble = (c: Check): boolean => c.state === "takeover" || c.state === "broke";

/**
 * The refreshes of others that help `v`: the losers of the markets that owe it a gain, and of the markets that owe those losers one. Largest loss first. A loser that is broke is closed by Op 12, which
 * the keeper does anyway; what the market's buffer pays then counts too. `saved` = after these, `v` is no longer in trouble. `refresh` = whom to refresh for it, in this order.
 * `can` = false for a portfolio that cannot be refreshed now.
 */
export function saviours(v: Check, all: Iterable<Check>, markets: Markets, slot: bigint, can: (key: string) => boolean = () => true, /** the markets whose gains count */ on: (market: string) => boolean = () => true, max = 64): { saved: boolean; refresh: string[]; /** markets of the gains */ gains: string[] } {
  const none = { saved: false, refresh: [], gains: v.gains }, owed = v.gains.filter(on); if (!owed.length) return none;
  const goal = new Set(owed), pool = [...all].filter((c) => c.p.key !== v.p.key && c.state !== "unknown" && c.loss > 0n && can(c.p.key)), group = new Set<Check>();
  for (let n = -1; n !== goal.size;) { n = goal.size; for (const c of pool) if (!group.has(c) && [...c.losses.keys()].some((k) => goal.has(k))) { group.add(c); if (c.state === "broke") for (const g of c.gains) goal.add(g); } }
  const pays = (c: Check) => owed.reduce((s, g) => s + (c.losses.get(g) ?? 0n), 0n);
  let left = [...group].sort((a, b) => Number(pays(b) > pays(a)) - Number(pays(b) < pays(a)) || (a.p.key < b.p.key ? -1 : 1)).slice(0, max), mk = markets; const refresh: string[] = [], fine = () => { const c = check(v.p, mk, slot); return !inTrouble(c) && c.state !== "unknown" && (v.state !== "held" || c.state === "ok"); };
  while (left.length) {
    const again: Check[] = [];
    for (const c of left) { const r = simulateRefresh(c.p, mk, slot); if (!r.ok) { again.push(c); continue; } mk = r.markets; refresh.push(c.p.key); if (fine()) return { saved: true, refresh, gains: v.gains }; }
    if (again.length === left.length) { // nobody left can pay with what the others brought: these are closed, and the buffers pay
      for (const c of again) { const r = simulateLiquidate(c.p, mk, slot); if (r.ok) { mk = r.markets; if (fine()) return { saved: true, refresh, gains: v.gains }; } }
      break;
    }
    left = again;
  }
  return { ...none, refresh };
}

/** the markets that owe `v` a gain, two price steps further in its favour */
export function ahead(v: Check, markets: Markets, gains: Iterable<string>): Markets {
  const out = new Map(markets); for (const k of gains) {
    const m = markets.get(k), l = v.p.legs.find((x) => mkt(x) === k); if (!m || !l || !isOpen(l) || m.status !== STATUS.ACTIVE) continue; const step = (m.markPrice * m.maxMoveBps * 2n) / 10_000n + 1n, price = l.side === SIDE.LONG ? m.markPrice + step : m.markPrice > step ? m.markPrice - step : 1n;
    out.set(k, { ...m, ...moveCounters(m, price, false, 0n), markPrice: price });
  } return out;
}
/**
 * Whom to refresh in ONE transaction with `v` itself so that its gain is paid. A market pays a gain whole or not at all, and the price moves on before the transaction lands: with it grow the gain and what
 * the losers owe. So the list has to be enough at today's price and two steps further; refreshing the losers first and `v` a round later misses by a hair again and again while a price runs.
 */
export function rescue(v: Check, all: readonly Check[], markets: Markets, slot: bigint, can: (key: string) => boolean = () => true, on: (market: string) => boolean = () => true): { saved: boolean; refresh: string[] } {
  const now = v.collects ? { saved: true, refresh: [] as string[] } : saviours(v, all, markets, slot, can, on); if (!now.saved) return now;
  const gains = v.gains.length ? v.gains : v.p.legs.filter((l) => l.posPnl > 0n || unsettledPnl(markets.get(mkt(l))!, l) > 0n).map(mkt), mk = ahead(v, markets, gains), there = new Set(gains), v2 = check(v.p, mk, slot);
  if (!v2.gains.length) return now; const all2 = all.filter((c) => c.p.legs.some((l) => there.has(mkt(l)))).map((c) => check(c.p, mk, slot)), then = saviours(v2, all2, mk, slot, can, on);
  return { saved: true, refresh: [...new Set([...then.refresh, ...now.refresh])] };
}

/** `p` with `units` more on `side` of `market`, taken over at the present mark, and `fee` more free money; null when it cannot hold them. Settled and locked as its next refresh leaves it. */
export function credit(p: Pfl, market: string, side: number, units: bigint, fee: bigint, markets: Markets, slot: bigint): Pfl | null {
  const m = markets.get(market); if (!m || p.legs.some((l) => !markets.has(mkt(l)))) return null;
  const a = simulateRefresh(p, markets, slot); if (!a.ok) return null;
  const legs = a.portfolio.legs.map((l) => ({ ...l })), had = legs.find((l) => mkt(l) === market), k = side === SIDE.LONG ? m.kLong : m.kShort;
  if (had && isOpen(had) && had.side !== side) return null;
  if (had) { had.side = side; had.rawBasis += units; had.entryK = k; }
  else {
    let index = 0; while (legs.some((l) => l.index === index)) index++; if (index >= MAX_LEGS) return null;
    legs.push({ index, side, sideName: side === SIDE.LONG ? "long" : "short", marketId: m.marketId, market: keyOf(market), rawBasis: units, entryK: k, posPnl: 0n, cachedMm: 0n, cachedIm: 0n, lockedMm: 0n });
  }
  const b = simulateRefresh({ ...a.portfolio, capital: a.portfolio.capital + fee, legs }, markets, slot);
  return b.ok ? { ...b.portfolio, key: p.key } : null;
}
export const freeCapital = (p: Pick<Portfolio, "capital" | "totalLockedMm" | "totalIm">): bigint => { const x = p.capital + p.totalLockedMm - p.totalIm; return x > 0n ? x : 0n; };

const least = (a: bigint, b: bigint): bigint => (a < b ? a : b);
export interface TakeoverPlan {
  /** whom to refresh before, in this order, each with exactly the markets it holds at that point (a refresh drops a place whose last gain it pays) */
  refresh: { who: "loser" | "taker"; markets: MarketKey[] }[];
  /** what the takeover itself is given: all markets of both after those refreshes */ passed: MarketKey[];
  /** what to ask for: u64 max = all that the program finds needed */ ask: bigint;
  /** all that is needed (not a piece) */ full: boolean;
  /** contracts taken; units the taker gets; the fee it earns */ contracts: bigint; units: bigint; fee: bigint;
  loser: Pfl; taker: Pfl;
}
/** Can `taker` take `market` of `loser` over now, and how much? `safetyBps` of its money stay out of the calculation, because prices move until the transaction lands.
 *  `most` = contracts that may be bought at most: then `ask` is never the open-ended one, because the program gives all that is needed at the price of the landing, which can be many times the plan. */
export function planTakeover(loser: Pfl, market: string, taker: Pfl, markets: Markets, slot: bigint, o: { safetyBps?: bigint; slice?: boolean; most?: bigint } = {}): ({ ok: true } & TakeoverPlan) | { ok: false; code: number | null; why: string } {
  const no = (code: number | null, why: string) => ({ ok: false as const, code, why: code === null ? why : `${code} ${leanErrorName(code)}: ${why}` });
  const all = [...loser.legs, ...taker.legs].map(mkt); for (const k of all) if (!markets.has(k)) return no(null, `market ${k} was not read`);
  const refresh: TakeoverPlan["refresh"] = [{ who: "loser", markets: marketsOf(loser) }];
  const l1 = simulateRefresh(loser, markets, slot); if (!l1.ok) return no(l1.code, "the refresh of the loser is refused");
  let L: Portfolio = l1.portfolio, T: Portfolio = taker, mk: Markets = l1.markets;
  if (taker.legs.length) {
    const t1 = simulateRefresh(taker, mk, slot); if (!t1.ok) return no(t1.code, "the takeover portfolio itself cannot be refreshed");
    T = t1.portfolio; mk = t1.markets; refresh.push({ who: "taker", markets: marketsOf(taker) });
    // what the taker pays into a market both hold may make a gain of the loser payable, and the takeover is refused while one is
    if (taker.legs.some((x) => loser.legs.some((y) => mkt(y) === mkt(x)))) { const l2 = simulateRefresh(L, mk, slot); if (!l2.ok) return no(l2.code, "the second refresh of the loser is refused"); refresh.push({ who: "loser", markets: marketsOf(L) }); L = l2.portfolio; mk = l2.markets; }
  }
  const passed = passedMarkets([L, T]), money = T.capital + T.totalLockedMm, keep = (money * (o.safetyBps ?? 0n)) / 10_000n, shy = { ...T, capital: T.capital > keep ? T.capital - keep : 0n };
  const run = (contracts: bigint, t: Portfolio = shy) => simulateTakeover({ loser: L, taker: t, markets: mk, slot, market: keyOf(market), contracts });
  const units = (x: Portfolio) => x.legs.find((l) => mkt(l) === market)?.rawBasis ?? 0n;
  const done = (ask: bigint, full: boolean) => { const r = run(ask, T), x = r.ok ? r : null; if (!x) return no(null, r.ok ? "" : r.reason); return { ok: true as const, refresh, passed, ask, full, contracts: x.contracts, units: units(x.taker) - units(T), fee: x.fee, loser: { ...x.loser, key: loser.key }, taker: { ...x.taker, key: taker.key } }; };
  const whole = run(U64_MAX), most = o.most ?? U64_MAX; if (whole.ok && o.most === undefined) return done(U64_MAX, true);
  if (whole.ok && whole.contracts <= most) return done(least(most, whole.contracts + whole.contracts / 4n), true); // a little more than needed now: the need grows until it lands
  const m = mk.get(market)!, leg = L.legs.find((l) => mkt(l) === market);
  const why = whole.ok ? "the limit leaves room for only a part of it" : whole.code === 103 && T.legs.some((l) => mkt(l) === market && isOpen(l) && l.side !== leg?.side) ? "it holds the other side of this market" : whole.code === 107 || whole.code === 108 ? "not enough free money" : whole.reason === "noFreePlace" ? "no free place" : whole.code === 106 ? "an active market it holds, or the one asked for, has no young price" : whole.reason;
  if ((!whole.ok && whole.code !== 107 && whole.code !== 108) || o.slice === false || !leg) return no(whole.ok ? null : whole.code, why);
  // a piece: at least the smallest one, and twice the smallest must stay. 2 % room, because the smallest piece grows when the price falls
  const side = sideOfMarket(m, leg.side), held = M.worth(side, leg.rawBasis), s0 = M.smallestPiece(termsOf(m), m.liqFeeBps, side), small = s0 + s0 / 50n + 1n;
  let lo = small, hi = least(held - 2n * small, most); if (hi < lo || !run(lo).ok) return no(whole.ok ? null : whole.code, `${why} (not even for the smallest piece, ${small} contracts)`);
  while (hi - lo > lo / 1_000n) { const mid = (lo + hi + 1n) / 2n; if (run(mid).ok) lo = mid; else hi = mid - 1n; }
  return done(lo, false);
}

/** positions of `c` that Op 13 can drop once it is refreshed: worth no contract, or any in a market that winds down */
export function deadLegs(c: Check, markets: Markets): Leg[] {
  if (!c.after) return [];
  return c.after.legs.filter((l) => { const m = markets.get(mkt(l)); return !!m && isOpen(l) && canClearPosition(m, l); });
}
