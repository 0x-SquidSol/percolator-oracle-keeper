/**
 * Value per market from the fresh source prices.
 *   price   = median of the fresh prices (even count: mean of the two middle values, rounded down), integer units of 10^unitExp
 *             One pool and Jupiter: the pool's average, held to within 1.5 % of Jupiter's price (HOLD_BPS). Jupiter's price is that of the last trade and flips between the buy and the sell side (1.9 % on a small pool),
 *             so the middle of the two would jump while the pool stands still; the hold limits what a push of the only pool can do. Jupiter does not answer: its last price goes on
 *             holding the pool for 5 minutes (QUIET_MAX_SEC), at the edge however far the pool is, then there is no value; the pool alone is never the price. Jupiter answers and is off by more than 1.5 %: the price stays
 *             1.5 % from Jupiter's, for as long as that lasts; by more than FAR_BPS (5 %): no value. (A rule for the value, not for the policy: the hash of that is on chain for every feed)
 *   conf    = half the spread (max - min) of the used prices
 *   pubTime = the OLDEST used source time (unix s), never in the future
 * A source past its own max age is dropped (never carried). Fewer than minSources fresh, spread > maxSpreadBps, a value the program would skip
 * (conf*1e4 > confCapBps*price, or older than maxAgeSecs) -> no value this tick, with the reason.
 */
import { aggregate, MAX_PRICE, type KeyEnt, type Params, type parseFeed } from "./client.ts";
import type { Policy } from "./policy.ts";

export interface Obs {
  kind: string; id: string; maxAgeSec: number;
  /** USD price as read; undefined when the fetch failed */
  price?: number; /** unix seconds of the data (see each source for what it means) */ time?: number; err?: string;
}
/** quiet = Jupiter does not answer and its last price, up to QUIET_MAX_SEC old, only holds the pool's; it is never a price itself */
export type ObsState = "fresh" | "stale" | "behind" | "future" | "error" | "bad_price" | "quiet" | "apart";
export interface ObsEval extends Obs { state: ObsState; units?: bigint }

export type SkipReason = "min_sources" | "spread" | "conf_cap" | "too_old" | "pubtime_regress" | "allowlist" | "feed_mismatch" | "paused" | "key_inactive" | "not_due" | "no_data" | "old_read" | "no_base";
export type ValueResult =
  | { ok: true; price: bigint; conf: bigint; pubTime: bigint; used: ObsEval[]; all: ObsEval[] }
  | { ok: false; reason: SkipReason; detail: string; all: ObsEval[] };

/** how far ahead of our clock a source time may be before the source is dropped (clock skew between hosts) */
export const FUTURE_SLACK_SEC = 5;

export function toUnits(usd: number, unitExp: number): bigint | null {
  const x = usd * 10 ** -unitExp;
  if (!Number.isFinite(x) || x < 1) return null;
  const r = Math.round(x);
  if (!Number.isSafeInteger(r) || BigInt(r) > MAX_PRICE) return null;
  return BigInt(r);
}

/** a Post lands a few seconds after the read: sources must still be inside the program's maxAgeSecs when it does */
export const LANDING_MARGIN_SEC = 3;

export function evalObs(policy: Pick<Policy, "unitExp">, o: Obs, nowSec: number, maxAgeCapSec = Infinity): ObsEval {
  if (o.price === undefined || o.time === undefined) return { ...o, state: "error" };
  const units = toUnits(o.price, policy.unitExp);
  if (units === null) return { ...o, state: "bad_price" };
  if (o.time > nowSec + FUTURE_SLACK_SEC) return { ...o, state: "future", units };
  if (nowSec - o.time > Math.min(o.maxAgeSec, maxAgeCapSec)) return { ...o, state: "stale", units };
  return { ...o, state: "fresh", units };
}

/** the price of a token with one pool is at most this far from Jupiter's */
export const HOLD_BPS = 150n;
/** When Jupiter does not answer, its LAST price goes on holding the pool this long: a pool further off than HOLD_BPS gives the edge, not the pool, however far it went. So whoever pushes the pool gets HOLD_BPS at
 *  most, as while Jupiter answers; and when the token itself moves, the price stands at the edge and an opening is refused, since the servers' prices are more than 1 % from it (1050), while a close gets the
 *  worse of the two. After that, or with no last price, there is no value: the pool alone is never the price */
export const QUIET_MAX_SEC = 300;
/** how far Jupiter may be from pools that agree with each other, and from the only pool (then the price is held to HOLD_BPS from Jupiter's) */
export const FAR_BPS = 500;
/** Jupiter silent for longer than this is told (pusher.ts) */
export const QUIET_ALARM_SEC = 60;
const held = (pool: bigint, jup: bigint): bigint => { const lo = (jup * (10_000n - HOLD_BPS) + 9_999n) / 10_000n, hi = (jup * (10_000n + HOLD_BPS)) / 10_000n; return pool < lo ? lo : pool > hi ? hi : pool; };

export function medianUnits(xs: bigint[]): bigint {
  if (!xs.length) throw new Error("median of nothing");
  const s = [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const n = s.length;
  return n % 2 ? s[(n - 1) / 2]! : (s[n / 2 - 1]! + s[n / 2]!) / 2n;
}

export interface ValueOpts {
  /** on-chain set params: skip locally what the program would skip */
  confCapBps?: bigint; maxAgeSecs?: bigint;
  /** this pusher's stored post (same key generation): the program skips a pubTime older than this */
  storedPubTime?: bigint;
}
export function computeValue(policy: Policy, obs: Obs[], nowSec: number, o: ValueOpts = {}): ValueResult {
  // a source too old for the program's maxAgeSecs (minus the landing margin) is dropped like any stale source, instead of making the whole market too old
  const cap = o.maxAgeSecs !== undefined ? Math.max(1, Number(o.maxAgeSecs) - LANDING_MARGIN_SEC) : Infinity;
  // so is one from before our last post: the program would skip a value with its time, and the others may be enough without it
  const all = obs.map((x) => evalObs(policy, x, nowSec, cap)).map((x) => (x.state === "fresh" && o.storedPubTime !== undefined && BigInt(Math.floor(x.time!)) < o.storedPubTime ? { ...x, state: "behind" as const } : x));
  const alone = all.filter((x) => x.state === "fresh"), last = all.find((x) => x.kind === "jupiter-v3" && (x.state === "stale" || x.state === "behind") && x.units !== undefined && nowSec - x.time! <= QUIET_MAX_SEC);
  if (last && alone.length === 1 && alone[0]!.kind === "pool") last.state = "quiet";
  // Jupiter tells the last trade, a pool its mean of 20 s: when the price moves by 5 % a minute they are more than the allowed spread apart, though nothing is wrong, and the feed was silent for up to 50 s, just then (19 hours of real prices). So when enough pools agree with each other,
  // Jupiter may be up to FAR_BPS from them and is left out; the only pool may be as far, but there the price is held to 1.5 % from Jupiter's. Further away there is no price: thin pools can be moved together, and Jupiter is what tells. And one pool of three or more that is far from Jupiter while most are near it is left out: one thin pool, cheap to move, stopped the whole market
  const off = (l: readonly ObsEval[], bps: number): boolean => { const v = l.map((x) => x.units!); return (v.reduce((a, b) => (b > a ? b : a)) - v.reduce((a, b) => (b < a ? b : a))) * 10_000_000n > BigInt(Math.round(bps * 1_000)) * medianUnits(v); };
  const fresh = all.filter((x) => x.state === "fresh"), j = fresh.find((x) => x.kind === "jupiter-v3"), deep = fresh.filter((x) => x.kind === "pool"), most = policy.maxSpreadBps; let apart = 0n;
  if (j && deep.length >= Math.max(2, policy.minSources) && deep.length === fresh.length - 1 && off(fresh, most)) {
    const mid = medianUnits(deep.map((x) => x.units!)), near = deep.filter((x) => !off([x, j], most));
    if (!off(deep, most)) { if (!off([{ ...j, units: mid }, j], Math.max(most, FAR_BPS))) { j.state = "apart"; apart = j.units! > mid ? j.units! - mid : mid - j.units!; } }
    else if (deep.length >= 3 && near.length * 2 > deep.length && !off([...near, j], most)) for (const x of deep) if (!near.includes(x)) x.state = "apart";
  }
  const used = all.filter((x) => x.state === "fresh" || x.state === "quiet");
  const states = all.map((x) => `${x.kind}=${x.state}`).join(",");
  if (used.length < policy.minSources && used.length + all.filter((x) => x.state === "behind").length >= policy.minSources) return { ok: false, reason: "pubtime_regress", detail: `only ${used.length} sources are not older than the stored ${o.storedPubTime} (${states})`, all };
  if (used.length < policy.minSources) return { ok: false, reason: "min_sources", detail: `${used.length} fresh < minSources ${policy.minSources} (${states})`, all };
  const prices = used.map((x) => x.units!);
  const pools = used.filter((x) => x.kind === "pool");
  const one = pools.length === 1 && used.every((x) => x.kind === "pool" || x.kind === "jupiter-v3"), jup = used.find((x) => x.kind === "jupiter-v3");
  if (one && !jup && all.some((x) => x.kind === "jupiter-v3")) return { ok: false, reason: "min_sources", detail: `one pool, and no price of Jupiter to hold it to (${states})`, all };
  const price = one && jup ? held(pools[0]!.units!, jup.units!) : medianUnits(prices);
  const min = prices.reduce((a, b) => (b < a ? b : a)), max = prices.reduce((a, b) => (b > a ? b : a));
  const spread = max - min;
  if (jup?.state !== "quiet" && off(used, one ? Math.max(most, FAR_BPS) : most)) return { ok: false, reason: "spread", detail: `spread ${spread} of ${price} > ${policy.maxSpreadBps} bps`, all };
  // the edge of a quiet Jupiter can be far from the pool: no wider there than what the policy allows between two sources and the program takes in a post
  const bound = [(price * BigInt(Math.round(policy.maxSpreadBps * 1_000))) / 20_000_000n, ...(o.confCapBps !== undefined ? [(price * o.confCapBps) / 10_000n] : [])].reduce((x, y) => (y < x ? y : x)), gap = apart > spread ? apart : spread, conf = (one || apart > 0n) && gap / 2n > bound ? bound : gap / 2n;
  if (o.confCapBps !== undefined && conf * 10_000n > o.confCapBps * price) return { ok: false, reason: "conf_cap", detail: `conf ${conf} of ${price} > confCapBps ${o.confCapBps}`, all };
  const oldest = used.filter((x) => x.state === "fresh").reduce((a, b) => (b.time! < a ? b.time! : a), Infinity);
  const pubTime = BigInt(Math.floor(Math.min(oldest, nowSec)));
  if (o.maxAgeSecs !== undefined && BigInt(Math.floor(nowSec)) > pubTime + o.maxAgeSecs) return { ok: false, reason: "too_old", detail: `oldest used source is ${BigInt(Math.floor(nowSec)) - pubTime}s old > on-chain maxAgeSecs ${o.maxAgeSecs}`, all };
  if (o.storedPubTime !== undefined && pubTime < o.storedPubTime) return { ok: false, reason: "pubtime_regress", detail: `pubTime ${pubTime} < stored ${o.storedPubTime}`, all };
  return { ok: true, price, conf, pubTime, used, all };
}

/** 400 ms slots */
export const SLOTS_PER_MIN = 150n;
/** most time one step is given (18 s). A quorum's oldest post is 25-40 slots old at 10 s ticks, so a walk is not slowed; after a silence every pusher has room at once, and two that
 * see different sources would swing the price by both their rooms */
export const STEP_SLOTS = 45n;
/** a price the feed had, the oldest post behind it, when this pusher read it (`slot`: its own clock in slots of 400 ms, never a slot a node named) and the slot of the aggregation that set it. `cleared` = a pause took it off the chain and nothing has been
 * published since: "exact" when it is that last price, "quorum" when it is what the program makes of the posts left from then */
export interface Seen { price: bigint; publishSlot: bigint; slot: bigint; agg?: bigint; cleared?: "exact" | "quorum" }
/** a reading further behind than this (5 minutes) adds nothing about the last minute */
const LAG_MAX_SLOTS = 750n;
type FeedState = Pick<ReturnType<typeof parseFeed>, "price" | "publishSlot" | "lastAggSlot" | "aggCount" | "posts">;
/** the slot of the state a reading shows. It comes from the account and only rises, whatever slot a node says it answered at */
const stateOf = (x: Seen) => x.agg ?? x.publishSlot;
export const newestState = (seen: readonly Seen[]) => seen.reduce((a, b) => (stateOf(b) >= stateOf(a) ? b : a));

/**
 * The price a pause took away. The program sets price and publishSlot to 0 and keeps the posts, but a post is one key's word and can have come after the last aggregation. In this order:
 *  1. the price of that last aggregation: as this pusher read it, or as the program logged it (`published`, last-price.ts);
 *  2. until that is known: what the program itself makes of the posts that were there at the last aggregation. That is a quorum inside the band, so at least one honest key stands behind it.
 * undefined = neither: this pusher posts nothing until it knows, or the others have published. Fewer than k keys never set the price.
 */
export function priceBeforePause(f: FeedState, seen: readonly Seen[], set: { params: Params; keys: KeyEnt[] }, published?: bigint): Pick<Seen, "price" | "cleared"> | undefined {
  const mine = seen.find((x) => x.agg === f.lastAggSlot && x.cleared !== "quorum")?.price ?? published;
  if (mine) return { price: mine, cleared: "exact" };
  const then = f.posts.map((x) => (x.postSlot <= f.lastAggSlot ? x : { ...x, price: 0n })), time = then.reduce((a, x) => (x.price > 0n && x.pubTime > a ? x.pubTime : a), 0n);
  const a = aggregate(set.params, f.lastAggSlot, time, set.keys, then, 0n);
  if (a) return { price: a.price, cleared: "quorum" };
  const before = seen.find((x) => x.agg === f.lastAggSlot); // settled on while those posts were still there
  return before && { price: before.price, cleared: "quorum" };
}
/**
 * Take one reading of the feed into the memory, at `clock` (this pusher's own time in slots). `skip` = post nothing on it:
 *  - old_read: the account is in a state more than LAG_MAX_SLOTS older than one already seen. The memory stays as it is;
 *  - no_base: a pause took the price away and this pusher does not know yet what it was.
 * A state that is older by less comes from a node that lags: it is kept that much earlier in the memory.
 * A feed that never had a price (no aggregation ever: a count nothing resets) leaves the memory empty and its first price free.
 */
export function readFeed(seen: readonly Seen[], f: FeedState, clock: bigint, set: { params: Params; keys: KeyEnt[] }, published?: bigint): { seen: Seen[]; skip?: "old_read" | "no_base" } {
  const behind = seen.length ? stateOf(newestState(seen)) - f.lastAggSlot : 0n;
  if (behind > LAG_MAX_SLOTS) return { seen: [...seen], skip: "old_read" };
  const at = behind > 0n ? clock - behind : clock;
  if (f.price > 0n) return { seen: remember(seen, { price: f.price, publishSlot: f.publishSlot, agg: f.lastAggSlot }, at) };
  if (f.aggCount === 0n) return { seen: [...seen] };
  const was = priceBeforePause(f, seen, set, published);
  return was ? { seen: remember(seen, { ...was, publishSlot: f.lastAggSlot, agg: f.lastAggSlot }, at) } : { seen: [...seen], skip: "no_base" };
}
/**
 * Add one reading, in order of time: a node that lags does not erase what others showed. Keeps the last minute plus one reading from before it (so the minute is covered end to end).
 * When the clock was set back by more than LAG_MAX_SLOTS, the readings from after it are taken to be from now. Nothing here empties the memory.
 */
export function remember(seen: readonly Seen[], last: Omit<Seen, "slot">, slot: bigint): Seen[] {
  const now = { ...last, slot }, newest = seen.at(-1);
  const kept = newest && newest.slot - slot > LAG_MAX_SLOTS ? seen.map((x) => (x.slot > slot ? { ...x, slot } : x)) : seen;
  const all = [...kept.filter((x) => x.slot !== slot || x.price !== now.price || x.publishSlot !== now.publishSlot), now].sort((a, b) => (a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : 0));
  while (all.length > 1 && all.at(-1)!.slot - all[1]!.slot >= SLOTS_PER_MIN) all.shift();
  return all;
}
/**
 * The policy's time limit on the price (Core limits a mark per crank, and anyone can crank every slot). Two rules, the tighter one holds. The newest
 * price in `seen` is the one of the newest aggregation, which only ever rises on chain (a node can be behind, or name a wrong slot):
 *  - pro rata: within maxMovePerMinBps of the newest price for each minute since its publishSlot, and never more than STEP_SLOTS' worth in one step. publishSlot (the oldest post in the aggregate), not the last aggregation:
 *    pushers a few seconds apart would otherwise reset each other's clock on every Post. Alone it counts the same seconds twice (up to 16 % in a minute, simulated);
 *  - the minute: within maxMovePerMinBps of EVERY price in `seen`. When those are too far apart for that (other pushers moved the feed further), the price stays where it is.
 * Time without a price is not saved up: after any gap or pause the first step is STEP_SLOTS' worth (3 % at 10 % a minute) and the feed walks on from there. Anyone who holds one source away from
 * the others can make a gap, and a market can still be live after it (Core's clock is its last crank, not the feed's last post), so nothing lifts the limit:
 * the one price without it is the first the feed ever has (nothing in `seen`, see readFeed).
 * After a pause every pusher first posts the price the feed had, unchanged, until that is published again (a post equal to the median leaves the median where it is). Otherwise pushers that do not
 * agree would each post one step further than the last post, nothing would be published, and minutes of such steps would arrive as one write (28 %, found by search).
 * One unit (an atom of price) is always allowed, or a price of a few units would round to no room at all and stay there for good.
 */
export function limitMove(price: bigint, seen: readonly Seen[], nowSlot: bigint, maxMovePerMinBps: number): bigint {
  if (!seen.length) return price;
  const last = newestState(seen);
  const age = nowSlot > last.publishSlot ? nowSlot - last.publishSlot : 0n;
  const bps = BigInt(maxMovePerMinBps), atLeastOne = (x: bigint) => (x > 0n ? x : 1n);
  const room = age === 0n || last.cleared ? 0n : atLeastOne((last.price * bps * (age < STEP_SLOTS ? age : STEP_SLOTS)) / (10_000n * SLOTS_PER_MIN));
  let hi = last.price + room, lo = last.price - room;
  for (const { price: p } of seen) {
    const step = atLeastOne((p * bps) / 10_000n), up = p + step, down = p - step;
    if (up < hi) hi = up;
    if (down > lo) lo = down;
  }
  if (lo > hi) return last.price;
  return price > hi ? hi : price < lo ? lo : price;
}

export interface LastPost { price: bigint; atSec: number }
/** Due when never posted, moved more than moveBps since the last landed post, or heartbeatSec elapsed. */
export function isDue(policy: Pick<Policy, "moveBps" | "heartbeatSec">, price: bigint, last: LastPost | undefined, nowSec: number): { due: boolean; why: "first" | "move" | "heartbeat" | "none" } {
  if (!last) return { due: true, why: "first" };
  const diff = price > last.price ? price - last.price : last.price - price;
  if (diff * 10_000_000n > BigInt(Math.round(policy.moveBps * 1_000)) * last.price) return { due: true, why: "move" };
  if (nowSec - last.atSec >= policy.heartbeatSec) return { due: true, why: "heartbeat" };
  return { due: false, why: "none" };
}
