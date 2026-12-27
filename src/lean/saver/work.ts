/**
 * saver/work.ts — what the chain needs now, worked out from what was read and from nothing else. Pure: no memory, no requests.
 *
 *   mark     the price of a market in which somebody holds a position is far from its feed, or gets old
 *   under    op 22: seats below the line of their pool (`closeLineBps`), broke ones too. The program judges each by itself and leaves out who is well
 *   broke    Core's Op 12, alone: where op 22 can not (no price that it takes, no seat), or did not for LATE slots
 *   two      op 23: a long seat against a short one while a side is worth more than half of the pool's money
 *   ask      op 21: a pool is past its stop (`lossBook`), and this seat wins from it
 *   fill     op 16: a seat that is marked, by whomever
 *   clear    Core's Op 13: a pool is past its stop, and this seat's units are worth no contract
 *   refresh  a loser of a market whose gains can not be paid yet: without his loss the program refuses to close the winner (108)
 */
import type { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { isOpen, keyOf, mkt, type Mkt, type Pfl } from "../rewrite/core.js";
import { check, shortOf } from "../rewrite/plan.js";
import { STATUS, clearDeadLeg, liquidatePortfolio, math, marketsOf, refreshPortfolio, sideOfMarket, unsettledPnl } from "../rewrite/vendor/core2/index.js";
import { crank, holdSlots } from "../rewrite/vendor/companions/feedrelay.js";
import { PUSH_LIFE, closeLineBps, closeTwo, closeUnder, closeWinner, lossBook, look, markWaits, settleClose, sideOver, type Pool as PoolKeys } from "../rewrite/vendor/companions/orders.js";
import { isUserMarket } from "../rewrite/vendor/companions/risk.js";

const P = 1_000_000n, most0 = (x: bigint): bigint => (x > 0n ? x : 0n), abs = (x: bigint): bigint => (x < 0n ? -x : x);
/** a mark further than this from its feed is moved, bps */ export const GAP_BPS = 10n;
/** a mark so far away is worth all that stands on its market when places are drawn, a nearer one that part of it */ const FAR_BPS = 4_000n;
/** a price that rests is renewed after this part of its life: when nobody has a price any more, the rest of it goes by before anybody can end the market */ export const RENEW = 8n;
/** funding is settled at least this often while both sides hold something, slots */ export const FUND_SLOTS = 150n;
/** what is due for so many slots is tried the other way too */ export const LATE = 20;
/** whom op 22 leaves alone for now is asked for after so many slots, and again after as many (the buffer pays when nobody has for 105). Mostly the mark gets there first */ export const ASK_SLOTS = 48;
/** for so many slots a close of the pool's takes the mark along */ const WITH_MARK = 5;
/** seats in one op 22 */ export const UNDER_MOST = 7;
/** a pool that holds less than this part of its money (bps) keeps nobody waiting, nor is it worth an op 23 */ const CRUMB_BPS = 50n;

/** a price that the relay takes: what the mark follows, what a seat is closed at, and how old it is, in slots (Pyth: seconds). `still`: the relay would let the mark go next to nowhere now: the pushers have not agreed since it last did, or that was a moment ago */
export interface Feed { target: bigint; price: bigint; age: bigint; still?: boolean; /** so far may the next mark go */ room?: bigint }
export interface Seat { p: Pfl; /** 1: the owner asks to close, 2: the pool does (op 21) */ state: number; since: bigint }
/** one market with positions, as one answer showed it */
export interface Pool { keys: PoolKeys; name: string; relay: PublicKey; source: PublicKey; authority: PublicKey; feedRelay: PublicKey; m: Mkt; /** null: the relay would refuse it */ feed: Feed | null; /** the pool's account */ cfg: Buffer; lp: Pfl | null; seats: readonly Seat[] }

export type Kind = "mark" | "under" | "broke" | "two" | "ask" | "fill" | "refresh" | /** those of the helper */ "wish" | "crank" | "record" | "pay" | "clear" | "claim" | "resolve";
export interface Job { id: string; kind: Kind; market: string; /** the portfolios that it is about */ who: readonly string[]; /** what stands on it, in millionths of a dollar */ worth: bigint; /** the money in the seat, or in what the pool holds, that this is about: for so much the half of the purse may be used that is kept (purse.ts). A mark has none */ stake?: bigint; /** made when it is sent */ ixs: () => TransactionInstruction[]; text: string; /** no rounding can make it undone: a higher fee is offered the longer it takes */ sure: boolean; /** op 22: whom, for a transaction with others of his pool */ seat?: { seat: PublicKey; portfolio: PublicKey }; /** he is under his line only at the next mark: that one goes first, in the same transaction */ first?: () => TransactionInstruction[]; /** it does nothing yet, but has to be asked for: when it is due for so many slots, and again after as many */ every?: number }

const legOf = (p: Pfl, m: Mkt) => p.legs.find((l) => mkt(l) === m.key && isOpen(l));
/** contracts of a portfolio in this market, long above 0 */
export const sizeOf = (p: Pfl, m: Mkt): bigint => { const l = legOf(p, m); if (!l) return 0n; const n = math.worth(sideOfMarket(m, l.side), l.rawBasis); return l.side === 1 ? n : -n; };
/** what the pool has and what the market owes it, as `lossBook` wants them: a loss that is not booked yet comes off, a gain counts as owed */
export function moneyOf(p: Pfl, m: Mkt): { equity: bigint; owed: bigint } { const l = legOf(p, m), had = p.capital + p.totalLockedMm; if (!l) return { equity: had, owed: 0n }; const gain = l.posPnl + unsettledPnl(m, l); return { equity: most0(had + (gain < 0n ? gain : 0n)), owed: most0(gain) }; }
/** the pool as its two books want it */
const book = (x: Pool, slot: bigint) => ({ ...x.m, mark: x.m.markPrice, slot, ...moneyOf(x.lp!, x.m), position: sizeOf(x.lp!, x.m) });
/** is the pool past its stop? */
export const pastStop = (x: Pool, slot: bigint): boolean => { const b = x.lp && x.m.status === STATUS.ACTIVE && x.m.markPrice > 0n ? book(x, slot) : null; return !!b && b.position !== 0n && !!lossBook(x.cfg, b)?.closeWinners; };

/** what he has here and what Core's margins ask of him; null: he holds nothing here */
function sums(p: Pfl, m: Mkt) {
  const l = legOf(p, m); if (!l || m.markPrice === 0n) return null; const side = sideOfMarket(m, l.side), size = math.worth(side, l.rawBasis), need = (bps: bigint) => math.marginFor({ mark: m.markPrice, minMargin: m.minMm }, side, l.rawBasis, size, bps);
  return { l, size, need, money: p.capital + p.totalLockedMm + l.posPnl + unsettledPnl(m, l), mm: need(m.mmBps) };
}
/** the mark is more than a hundredth from the price: ops 22 and 23 do less then */ const behind = (m: Mkt, feed: Feed | null): boolean => !!feed && abs(feed.price - m.markPrice) * 100n > m.markPrice;
/** op 22 leaves him alone until the mark has followed: on a market of a user, whoever has the maintenance margin at the mark. It says no error; it has to be asked again all the same, because the buffer pays when nobody does for 105 slots */
export function waits(p: Pfl, m: Mkt, feed: Feed | null): boolean { const x = sums(p, m); return !!x && isUserMarket(m) && behind(m, feed) && x.money >= x.mm; }
/** his money over the line of his pool, in thousandths of it: below 1,000 op 22 closes him. null: he holds nothing here */
export function standing(p: Pfl, m: Mkt, feed: Feed | null): number | null {
  const x = sums(p, m); if (!x) return null; const { l, size, need, money, mm } = x, user = isUserMarket(m), of = (have: bigint, line: bigint) => (line === 0n ? 1e9 : Number((have * 1_000n) / line));
  // on a market of a user whoever is under the maintenance margin at the mark is closed whatever the feed says; between that and the line only when the feed's price does not save him
  if (user && money < mm) return Math.min(999, of(money, need(closeLineBps({ book: true, ...m }))));
  const best = feed && (l.side === 1 ? feed.price > m.markPrice : feed.price < m.markPrice) ? (size * (l.side === 1 ? feed.price - m.markPrice : m.markPrice - feed.price)) / P : 0n;
  return of(money + best, need(closeLineBps({ book: user, imBps: m.imBps, mmBps: m.mmBps })));
}

/** Our crank, the only one: saver and helper send this. Before it, always, somebody has to look at the pool: when its position was cut in Core, past the controller, the mark waits until the loss is in its book. The pool's accounts go with it as soon as there is a pool: the relay asks for them in each market that ever had a position (984). `between`: what goes in the same transaction */
export const moveMark = ({ keys, lp, feedRelay, relay, source, authority }: Pool, between: TransactionInstruction[] = []): TransactionInstruction[] => [...(lp ? [look(keys)] : []), ...between, crank(feedRelay, { cfg: relay, market: keys.market, source, relayPda: authority, percolator: keys.percolator, ...(lp ? { pool: { cfg: keys.cfg, lpPortfolio: keyOf(lp.key) } } : {}) })];
/** Everything that is due on one market. `late(id)`: for how many slots it has been tried already */
export function due(x: Pool, percolator: PublicKey, dex: PublicKey, slot: bigint, late: (id: string) => number): Job[] {
  const { m, keys, feed, lp, seats } = x, out: Job[] = [], market = keyOf(m.key), worth = (n: bigint) => (abs(n) * m.markPrice) / P, add = (kind: Kind, who: string, size: bigint, ixs: () => TransactionInstruction[], more: Partial<Job> = {}) => out.push({ id: `${kind}:${who}`, kind, market: m.key, worth: worth(size) + 1n, stake: worth(size), ixs, who: kind === "mark" ? [] : who.split(":"), sure: true, text: `${kind} ${x.name} ${kind === "mark" ? "" : who.slice(0, 6)}`, ...more });
  const total = m.oiLong > m.oiShort ? m.oiLong : m.oiShort, age = slot - m.lastOracleSlot;
  const b = lp && m.status === STATUS.ACTIVE && m.markPrice > 0n ? book(x, slot) : null, wealth = b ? b.equity + b.owed : 0n, /** op 23: what is above half of the money; while the mark is more than a hundredth from the price, only what is above all of it */ far = behind(m, feed), more = b ? sideOver(x.cfg, far ? { ...b, equity: 2n * b.equity, owed: 2n * b.owed } : b) : 0n, two = more * m.markPrice * 10_000n > wealth * P * CRUMB_BPS ? more : 0n;
  const move = (between?: TransactionInstruction[]) => moveMark(x, between); /** so far does our next mark go */ let step = 0n; /** the mark waits for the pool */ let waiting = false;
  const refresh = (p: Pfl) => refreshPortfolio(percolator, { dex, portfolio: keyOf(p.key), markets: [market] }), all = lp ? [...seats, { p: lp, state: 0, since: 0n }] : seats, seatOf = (s: Seat) => ({ seat: s.p.owner, portfolio: keyOf(s.p.key) }), account = { relayCfg: x.relay, source: x.source };
  const sized = seats.map((s) => ({ ...s, size: sizeOf(s.p, m) })).filter((s) => s.size !== 0n).sort((a, c) => (abs(c.size) > abs(a.size) ? 1 : -1));
  if (m.status === STATUS.ACTIVE && feed) {
    const gap = m.markPrice === 0n ? 10_000n : (abs(feed.target - m.markPrice) * 10_000n) / m.markPrice;
    /** the pool is at its stop, and the mark waits for it: the relay writes nothing then, but for one time in so many slots, so that the market does not count as one without a price */ const wait = b && feed.target !== m.markPrice && markWaits(x.cfg, b) === (feed.target > m.markPrice ? "up" : "down"); waiting = !!wait;
    // A pool past its stop that holds nothing: somebody can hand it one unit while our crank is on its way, and take it back before we look again. So whatever it holds by then is closed first, in the same transaction, with the largest seat on that side; when there is nothing, that part does nothing.
    // (did the mark not move for a while, every other time the crank goes the other way: something may be the matter with that seat. A seat with a wish of its owner is taken only then, and only when nobody else wins: the close would end his wish)
    const up = feed.target > m.markPrice, tried = late(`mark:${m.key}`), other = tried >= 40 && tried % 48 >= 24, foes = b && !wait && feed.target !== m.markPrice && markWaits(x.cfg, { ...b, position: up ? -1n : 1n }) ? sized.filter((s) => s.size > 0n === up) : [], free = foes.find((s) => s.state !== 1), him = free ? (other ? undefined : free) : other ? foes[0] : undefined, ahead = him ? [closeWinner(keys, seatOf(him)), refresh(him.p), settleClose(keys, { ...seatOf(him), relayCfg: x.relay, price: x.source, poolPart: true })] : [];
    const far = gap >= GAP_BPS && !feed.still; if (wait ? age >= holdSlots(m.maxStaleness) : far || age * RENEW >= m.maxStaleness || (m.oiLong > 0n && m.oiShort > 0n && m.fundingCfg !== 0n && age >= FUND_SLOTS)) add("mark", m.key, !far || gap > FAR_BPS ? total : (total * gap) / FAR_BPS, () => move(far ? ahead : []), { stake: 0n });
    if (far && !wait) { const room = feed.room ?? 0n, d = feed.target - m.markPrice; step = d > room ? room : d < -room ? -room : d; }
  }
  const priced = !!feed && m.status === STATUS.ACTIVE && (!isUserMarket(m) || feed.age <= PUSH_LIFE), held = lp ? sizeOf(lp, m) : 0n, one = new Map([[m.key, m]]);
  const pairs = priced && two > 0n && sized.some((s) => s.size > 0n) && sized.some((s) => s.size < 0n);

  for (const s of all) {
    const now = standing(s.p, m, feed), own = s.p === lp, size = sizeOf(s.p, m); if (now === null) continue;
    // op 22 does nothing for him now, but after our next mark it does: both in one transaction, so that no slot goes by in between
    const idle = waits(s.p, m, feed), then = { ...m, markPrice: m.markPrice + step }, p = { ...s.p, capital: s.p.capital + (size * step) / P }, next = !own && step !== 0n && (now >= 1_000 || idle) && !waits(p, then, feed) ? standing(p, then, feed)! : 1_000, soon = next < 1_000, at = soon ? next : now; if (at >= 1_000) continue;
    const c = check(s.p, one, slot), dead = now < 1_000 && c.state === "broke" && !c.risk[0]?.stale;
    // when a side is too large, op 23 goes first: closing a seat of the other side makes the pool hold still more
    if (!own && priced && lp && !(pairs && held !== 0n && size > 0n === held > 0n && late(`two:${m.key}`) < 3 * LATE)) add("under", s.p.key, idle && !soon ? size / 8n : size, () => [closeUnder(keys, { ...account, seats: [seatOf(s)] })], { seat: seatOf(s), sure: at < 950, ...(soon ? { first: move } : idle ? { id: `wait:${s.p.key}`, sure: false, every: ASK_SLOTS } : {}) });
    if (dead && (own || !priced || late(`under:${s.p.key}`) >= LATE)) add("broke", s.p.key, size, () => [liquidatePortfolio(percolator, { dex, portfolio: keyOf(s.p.key), markets: marketsOf(s.p).map((y) => y.market) })]);
  }
  if (!b || !lp || !priced) return out;

  if (pairs) { // the largest long with the largest short, then the next ones, until it is enough. After LATE slots each with somebody else: one of the two may not be closed like this
    const longs = sized.filter((s) => s.size > 0n).map((s) => ({ s, left: s.size })), shorts = sized.filter((s) => s.size < 0n).map((s) => ({ s, left: -s.size })), turn = Math.floor(late(`two:${m.key}`) / LATE); let need = two;
    for (let i = 0, j = turn % shorts.length, n = 0; i < longs.length && n < shorts.length && need > 0n; ) { const a = longs[i], c = shorts[j], q = [a.left, c.left, need].reduce((u, v) => (u < v ? u : v)); if (q > 0n) add("two", `${a.s.p.key}:${c.s.p.key}`, q, () => [closeTwo(keys, { ...account, long: seatOf(a.s), short: seatOf(c.s) })]); a.left -= q; c.left -= q; need -= q; if (!a.left) i++; else { j = (j + 1) % shorts.length; n++; } }
  }
  // (a pool that holds nothing has nobody to close: who is still marked then costs it nothing, and the mark on him ends by itself)
  if (b.position === 0n) return out;
  const over = pastStop(x, slot), marks = (s: Seat): boolean => s.state === 2 && slot <= s.since + PUSH_LIFE, foe = sized.filter((s) => s.size > 0n !== b.position > 0n && (over || marks(s))).sort((a, c) => Number(marks(c)) - Number(marks(a))); /** what is at stake: what the pool holds. Not the size of the seat */ const stake = worth(b.position); let gains = 0n;
  // Only as many as it takes to close what the pool holds, those who are marked and the largest first, whatever they wish for (whoever could step back by a wish would do so each time that it is his turn, and the pool keeps its unit): for one unit one of them, and not fifty (a stranger can hand it one unit as often as he likes). Has that no effect, one more after LATE slots, then three, seven ...
  let left = abs(b.position), extra = 2 ** Math.floor(Math.max(0, ...foe.map((s) => Math.max(late(`ask:${s.p.key}`), late(`fill:${s.p.key}`)))) / LATE) - 1; const wins = foe.filter((s) => { if (left <= 0n && extra-- <= 0) return false; left -= abs(s.size); return true; });
  for (const s of wins) {
    const marked = marks(s), l = legOf(s.p, m)!; gains += most0(unsettledPnl(m, l));
    if (!marked) { add("ask", s.p.key, s.size, () => [closeWinner(keys, seatOf(s))], { stake }); continue; }
    // (only the pool's part of the close: a wish of his own, with its price, is the helper's)
    // the mark goes on in the same transaction as soon as the pool holds nothing: else somebody who puts one unit back after each close holds it for as long as he likes. Did that not work at once, the close goes alone
    const go = waiting && late(`fill:${s.p.key}`) < WITH_MARK; add("fill", s.p.key, s.size, () => ((l) => (go ? move(l) : l))([refresh(lp), refresh(s.p), settleClose(keys, { ...seatOf(s), relayCfg: x.relay, price: x.source, poolPart: true })]), { stake });
  }
  // After a cut in Core a unit can be worth no contract: ops 16, 21 and 22 close nothing of such a seat, but the pool holds what stands against all of them. The Core clears it
  if (over) for (const { p } of seats) { const l = legOf(p, m); if (l && l.rawBasis > 0n && sizeOf(p, m) === 0n) add("clear", p.key, b.position, () => [refresh(p), clearDeadLeg(percolator, { market, portfolio: keyOf(p.key) })], { stake }); }
  if (wins.length) { // the losses that pay those gains, the largest first, until they are enough. The pool's own comes with each fill
    const lost = (p: Pfl) => { const l = legOf(p, m); return l ? most0(-unsettledPnl(m, l)) : 0n; }; let need = shortOf({ ...m, totalPosPnl: m.totalPosPnl + gains, realizedPool: m.realizedPool + lost(lp) });
    for (const { p, loss } of seats.map((s) => ({ p: s.p, loss: lost(s.p) })).filter((s) => s.loss > 0n).sort((a, c) => (c.loss > a.loss ? 1 : -1))) { if (need <= 0n) break; if (check(p, one, slot).state === "broke") continue; add("refresh", p.key, sizeOf(p, m), () => [refresh(p)], { stake }); need -= loss; }
  }
  return out;
}
