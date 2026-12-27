/**
 * One way to a price, for the robots that post prices, for the orders feed and for how much may be open. DESIGN: README.md beside this file.
 *
 * Three providers, of which any ONE may do anything (lie, lag, hang, refuse). One rule makes every number: it counts when it holds whichever ONE of them is struck out (strike.ts). Who has not spoken has said nothing:
 * no timer, no refusal and no call that we did not make ever stands for a word. A clock here only says when to ask again.
 *
 * Outside of that (two providers wrong or away) the answer is: no price.
 */
import { Node, type Env, type Picture, type ProviderCfg } from "./nodes.ts";
import { legs, More, Plan, says, SHARED, type MarketCfg, type Says } from "./pools.ts";
import { Rooms, ROOM_MS } from "./room.ts";
import { strike } from "./strike.ts";
export type { Env, ProviderCfg } from "./nodes.ts";
export type { MarketCfg } from "./pools.ts";
export { capOf } from "./room.ts";
export { accountsOf, DEAREST } from "./pools.ts";

export interface Price { /** USD of one token */ px: number }
/** one reading of a market. `at`: from when it is; as `onReading` gives it, it serves everybody who came before that. `long` pays the most that the pools surely had since then, `short` gets the least */
export interface Reading { at: number; px: number; long: number; short: number }
export interface Prices {
  robot(market: string, last?: { px: number; atMs: number } | null): Promise<Price | null>;
  order(market: string, side: "long" | "short"): Promise<Price | null>;
  room(market: string): number; health(): string; stop(): void;
  /** the newest reading, and every one as it comes (orders feed) */ last(market: string): Reading | undefined; onReading?: (market: string, r: Reading) => void;
  /** an order came: a reading of its own, as soon as can be */ want(market: string): void;
  /** the markets from now on */ set(markets: MarketCfg[]): void; /** has this pool fine steps (`accountsOf`)? undefined = two providers have not said the same yet: one alone could take a token's place */ fine(pool: string): boolean | undefined;
  /** the mean that the robot posts, and from when it is */ mean(market: string): { px: number; at: number; low: number; high: number } | undefined;
}

/** an order counts a provider's state from so many slots after the one that the SAME provider named when it was asked after the order came: an honest one is 0 to 3 behind (26 Dec 2026), and a trader may see a block before any provider does */
export const GAP = 6;
/** the slowest pace of slots that is withstood. A look asks for no slot first, so an order may have its reading only if it came GAP of these before */
const SLOWEST_MS = 600;
/** every market is looked at this often, for the robots */
export const READ_MS = 3_000;
/** the robots' price is the mean of the readings of 20 s; the newest one is up to 3 s old when it comes */
export const MEAN_MS = 23_000;
/** and of so many at least, over so long a time: what is there for a moment is in two of them. So there is none when the newest is 15 s old */
const LEAST = 3, SPAN_MS = 8_000;
/** an order without a price ends after this, and what was said longer ago than this counts for no look */
const GIVE_UP_MS = 9_000;
// when to ask, and when to ask again. None of these makes a price
const TICK_MS = 100, /** shorter than any slot */ SLOT_MS = 200, AGAIN_MS = 500, FAILED_MS = 300, /** the third is asked for a look when the first two have not done by then */ THIRD_MS = 300;
/** orders that come faster than this share a question: a stranger who sends many must not use up the calls that the robots need too */
const BATCH_MS = 500;
/** what a provider showed of a pool that has no price counts for so long in the health text */
const MUTE_MS = 60_000;

/**
 * How many tokens a robot serves without a gap while nobody is at fault: at most so many, and in a look at most so many accounts of all of them together. A look needs two providers, and the mean three looks in 20 s: a provider
 * with few calls has ONE for each. So what counts is how many accounts the second best of the three gives in a call, not how many tokens there are (measured: README 6). Two without a limit: 200 tokens were tried.
 * `tokens`: fewer of them, by a setting. Then the accounts are fewer too, three for each token (one ordinary pool), because they are what the calls to a provider that is paid by the call go by.
 */
export function carries(providers: Pick<ProviderCfg, "maxAccounts" | "callsPerSecond">[], tokens?: number): { tokens: number; accounts: number } {
  const most = providers.map((p) => (p.callsPerSecond === undefined ? Infinity : p.callsPerSecond >= 0.3 ? (p.maxAccounts ?? 100) : 0)).sort((a, b) => b - a)[1]!;
  const n = tokens ?? (most === Infinity ? 200 : 60); return { tokens: n, accounts: Math.min(3 * n, Math.max(0, most - SHARED)) };
}

interface Word { /** when it was asked for */ t: number; px: number }
/** What is asked for one market: for orders, or for the robots (a look). Whoever sends orders must not choose the moments that the mean is made of, so the two are kept apart */
interface Question { m: MarketCfg; look: boolean; at: number; /** of each provider: from which slot on its state counts; undefined = it has not named one yet */ from: (number | undefined)[]; said: Word[][]; next: number[]; done: ((r: Reading | null) => void)[] }

export function createPrices(env: Env, cfg: { providers: ProviderCfg[]; markets: MarketCfg[]; devnet: boolean; /** false: nobody asks for `room` here, so the depth is not read */ rooms?: boolean }): Prices {
  if (cfg.providers.length !== 3) throw new Error("three providers are needed");
  const nodes = cfg.providers.map((p, i) => new Node(`node ${i + 1}`, env, p)), plans = nodes.map(() => new Plan()), rooms = new Rooms(env, cfg.devnet), now = () => env.now();
  let markets = new Map<string, MarketCfg>(), on = true, second = -1, askedAt = -Infinity;
  const open = new Set<Question>(), wanted = new Map<string, Question>(), lookedAt = new Map<string, number>(), newest = new Map<string, Reading>(), looks = new Map<string, Reading[]>(), naming = nodes.map(() => false), asking = nodes.map(() => false);
  /** of each provider: the pools that had no price when it was asked last, why, and when that was (for the alarm only) */
  const mute = nodes.map(() => new Map<string, { why: string; t: number }>());
  /** a pool that this market needs, and that two providers have just shown without a price, and why */
  const muted = (m: MarketCfg): [string, string][] => legs(m).flatMap((l) => { const by = mute.flatMap((x) => { const w = x.get(l.pool); return w && now() - w.t < MUTE_MS ? [w.why] : []; }); return by.length < 2 ? [] : [[l.pool, by[0]!] as [string, string]]; });

  const question = (m: MarketCfg, look: boolean): Question => ({ m, look, at: 0, from: look ? [0, 0, 0] : [], said: [[], [], []], next: [], done: [] });
  /** (who came in this very millisecond is served too) */
  const begin = (q: Question, t: number) => { q.at = t + 1; q.next = [t, t, q.look ? t + THIRD_MS : t]; open.add(q); };
  const end = (q: Question, r: Reading | null) => {
    if (!open.delete(q)) return; const id = q.m.id, l = newest.get(id);
    if (r && markets.has(id)) { if (q.look) { lookedAt.set(id, r.at); looks.set(id, [...(looks.get(id) ?? []).filter((x) => r.at - x.at < MEAN_MS), r]); } if (!l || l.at < r.at) newest.set(id, r); prices.onReading?.(id, q.look ? { ...r, at: r.at - GAP * SLOWEST_MS } : r); }
    for (const f of q.done) f(r);
  };
  const settle = (q: Question) => {
    const p = strike(q.said.map((w) => w.map((x) => x.px))); if (!p || p.lo > p.hi) return;
    end(q, { at: q.look ? Math.min(...q.said.flat().map((x) => x.t)) : q.at, px: (p.lo + p.hi) / 2, long: p.hi, short: p.lo });
  };

  /**
   * These markets from one provider, each in one call. `use` gets what each picture says: slot 0 = no answer, -1 = it was not asked, no call is left; a market whose accounts were not all known is asked for once more.
   * `deep`: with the steps that say how much lies there. It is in no hurry: one call after the other, so that the prices have their turn; and in parts where a provider gives few accounts (steps do not move with the price)
   */
  const ask = async (i: number, ms: MarketCfg[], deep: boolean, use: (m: MarketCfg, s: Says | undefined, slot: number) => void, again = true): Promise<void> => {
    const node = nodes[i]!, plan = plans[i]!, calls: { ms: MarketCfg[]; keys: Set<string> }[] = [], more: MarketCfg[] = [];
    for (const m of ms) { const keys = plan.keys(m, deep), c = calls.find((x) => new Set([...x.keys, ...keys]).size <= node.most); if (c) { c.ms.push(m); keys.forEach((k) => c.keys.add(k)); } else calls.push({ ms: [m], keys: new Set(keys) }); }
    const make = async (c: (typeof calls)[number]) => {
      const keys = [...c.keys], at: Picture["at"] = new Map(), none = (slot: number) => { for (const m of c.ms) use(m, undefined, slot); }; let slot = 0;
      if (keys.length > node.most && !deep) return none(0);
      for (let k = 0; k < keys.length; k += node.most) {
        while (!node.may()) { if (!on || !deep) return none(-1); await env.sleep(TICK_MS); }
        try { const p = await node.picture(keys.slice(k, k + node.most)); slot = p.slot; for (const [x, a] of p.at) at.set(x, a); } catch { return none(0); }
      }
      for (const m of c.ms) { let s: Says | undefined; try { s = says(m, at, plan, deep); } catch (e) { if (!(e instanceof More)) throw e; if (again) more.push(m); else use(m, undefined, 0); continue; } for (const l of legs(m)) { const why = plan.mute.get(l.pool); if (why) mute[i]!.set(l.pool, { why, t: now() }); else mute[i]!.delete(l.pool); } use(m, s, slot); }
    };
    if (deep) for (const c of calls) await make(c); else await Promise.all(calls.map(make));
    if (more.length) await ask(i, more, deep, use, false);
  };

  /** when somebody else than provider i spoke last */
  const others = (q: Question, i: number) => Math.max(...q.said.map((w, k) => (k === i ? -Infinity : (w.at(-1)?.t ?? -Infinity))));
  /** more of one voice alone never makes a price: one that has spoken is asked again only after somebody else. (One without a limit may be two words ahead: they lie on both sides of the other's then) */
  const useful = (q: Question, i: number) => { const own = q.said[i]!, last = own.at(nodes[i]!.limited ? -1 : -2); return last ? others(q, i) >= last.t : !own.length || others(q, i) > -Infinity; };
  /** the next look at a market that has had no price for a whole round: with the looks at the others, so that it costs no call of its own. (While it is young it is asked again at once: two pools may stand apart for a moment) */
  const round = (q: Question) => { const from = Math.floor(q.at / 1_000) * 1_000; return from + (Math.floor((now() - from) / READ_MS) + 1) * READ_MS; };
  const tick = () => {
    const t = now(), s = Math.floor(t / 1_000);
    // on the second, so that the looks at many markets share their calls
    if (s !== second) { second = s; const looking = new Set([...open].filter((q) => q.look).map((q) => q.m.id)); for (const [id, m] of markets) if (!looking.has(id) && t - (lookedAt.get(id) ?? -Infinity) > READ_MS - 2 * TICK_MS) { lookedAt.set(id, t); begin(question(m, true), t); } }
    if (t - askedAt >= BATCH_MS) for (const [id, q] of wanted) { askedAt = t; wanted.delete(id); begin(q, t); }
    for (const q of open) if (q.look) q.said = q.said.map((w) => w.filter((x) => t - x.t < GIVE_UP_MS)); else if (t - q.at > GIVE_UP_MS) end(q, null);
    nodes.forEach((node, i) => {
      const unnamed = naming[i] ? [] : [...open].filter((q) => q.from[i] === undefined && t >= q.next[i]!);
      if (unnamed.length && node.may(2)) { // (a slot without a call left for the pools is of no use)
        naming[i] = true; const wait = GAP * SLOT_MS * (node.limited ? 1.5 : 1) + (i === 2 ? THIRD_MS : 0);
        void node.slot().then((n) => { for (const q of unnamed) { q.from[i] = n + GAP; q.next[i] = now() + wait; } }, () => { for (const q of unnamed) q.next[i] = now() + FAILED_MS; }).finally(() => { naming[i] = false; });
      }
      // one round of calls at a time. First the orders that have no word of this one yet, then who has waited longest; while there are such orders nobody else spends the few calls of a limited one, but goes with theirs
      const due = asking[i] ? [] : [...open].filter((q) => q.from[i] !== undefined && t >= q.next[i]! && useful(q, i)), first = (q: Question) => !q.look && !q.said[i]!.length; if (node.limited && [...open].some(first) && !due.some(first)) return;
      const rank = (q: Question) => (first(q) ? 0 : q.at); if (!due.length) return;
      asking[i] = true; due.sort((a, b) => rank(a) - rank(b));
      void ask(i, [...new Map(due.map((q) => [q.m.id, q.m])).values()], false, (m, said, slot) => {
        for (const q of due) if (q.m.id === m.id) {
          const behind = q.from[i]! - slot; q.next[i] = now() + (slot < 0 ? TICK_MS : !slot ? FAILED_MS : behind > 0 ? Math.min(1_000, Math.max(TICK_MS, behind * SLOT_MS)) : AGAIN_MS);
          if (q.look && slot > 0 && said?.px === undefined && now() - q.at >= READ_MS) q.next[i] = round(q);
          if (said?.px !== undefined && slot > 0 && behind <= 0) { q.said[i]!.push({ t, px: said.px }); settle(q); }
        }
      }).finally(() => { asking[i] = false; });
    });
  };
  const depths = async () => {
    const read = (i: number, ms: MarketCfg[]) => ask(i, ms, true, (m, s) => rooms.say(m, i, s)), all = [...markets.values()];
    await Promise.all([read(0, all), read(1, all)]); await read(2, all.filter((m) => !rooms.sure(m.id))); rooms.minute([...markets.keys()]);
  };
  const every = (ms: number, f: () => unknown) => void (async () => { while (on) { const t = now(); await f(); await env.sleep(Math.max(TICK_MS, ms - (now() - t))); } })();

  const prices: Prices = {
    set(ms) {
      const was = markets, what = (m?: MarketCfg) => JSON.stringify(m && [m.pools, m.quote, m.maxSpreadBps]); markets = new Map(ms.map((m) => [m.id, m]));
      // a name may go over to another token: nothing that was said of the one before counts for it
      for (const [id, m] of was) if (what(m) !== what(markets.get(id))) { newest.delete(id); looks.delete(id); lookedAt.delete(id); if (markets.has(id)) rooms.forget(id); const w = wanted.get(id); if (w) { wanted.delete(id); open.add(w); } for (const q of [...open]) if (q.m.id === id) end(q, null); }
    },
    async robot(id) { const r = prices.mean(id); return r ? { px: r.px } : null; },
    mean(id) { const of = (looks.get(id) ?? []).filter((x) => now() - x.at <= MEAN_MS), n = of.at(-1), px = of.map((x) => x.px); return !n || of.length < LEAST || n.at - of[0]!.at < SPAN_MS ? undefined : { px: px.reduce((a, x) => a + x, 0) / px.length, at: n.at, low: Math.min(...px), high: Math.max(...px) }; },
    order: (id, side) => new Promise((done) => { prices.want(id); const q = wanted.get(id); if (q) q.done.push((r) => done(r && { px: r[side] })); else done(null); }),
    want(id) { const m = markets.get(id); if (on && m && !wanted.has(id)) wanted.set(id, question(m, false)); },
    fine: (pool) => [true, false].find((x) => plans.filter((p) => p.fine(pool) === x).length >= 2), last: (id) => newest.get(id), room: (id) => rooms.room(id),
    health: () => JSON.stringify({ nodes: nodes.map((n) => ({ name: n.name, ok: n.ok, failed: n.failed, code: n.code })), markets: Object.fromEntries([...markets].map(([k, m]) => { const l = prices.last(k), dead = muted(m); return [k, { ageMs: l ? Math.round(now() - l.at) : null, room: Math.floor(rooms.room(k)), ...(dead.length ? { dead: Object.fromEntries(dead) } : {}) }]; })) }),
    stop() { on = false; for (const q of wanted.values()) open.add(q); wanted.clear(); for (const q of [...open]) end(q, null); },
  };
  prices.set(cfg.markets); every(TICK_MS, tick);
  if (cfg.rooms !== false) every(ROOM_MS, depths);
  return prices;
}
