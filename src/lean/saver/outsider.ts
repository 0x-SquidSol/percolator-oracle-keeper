/**
 * saver/outsider.ts — says whether the savers do their work. It has nodes of its own, sends nothing, asks no saver, and judges by what the chain shows, with rules of its own (none from work.ts).
 * One Outsider listens to one node (lanes.ts); `verdict` puts together what they say.
 *
 * One rule for what it sees: each market ever launched has the time at which all of it was read last, at a slot that had grown (`Reader.read`). A market that none of the nodes has read within a minute is unseen, and so is
 * everything while no node gives the lists of the markets and the seats with something in them. No market speaks for another, and nothing is worked out from a number.
 *
 *   0  every market was read by one of the nodes within the last minute, and nobody saw anything wrong
 *   2  somebody has to come now: something is unseen; or a pool is past its stop, somebody is broke or under his maintenance margin, or a mark stands far from a young price, for longer than a saver needs.
 *      It is the time in which it was so, in sum: when it is well in between, that takes off as much as it lasted. What a stranger can do (pay something in, crank now and then, mark a seat, close a small one) does not start it again
 *   1  one of the nodes shows nothing, prices are old, closes that owners asked for on the chain are not filled (the helper's work), a key runs out of SOL, or somebody takes money out of a loss buffer (drains.ts)
 * One runs on each machine that has a saver (docs/lean-saver.md). Its file has the form of the keepers' health files, so the watch on the Mac reads it as one of them; that one also says when the file gets old.
 */
import bs58 from "bs58";
import { PublicKey } from "@solana/web3.js";
import { isOpen, mkt, type Pfl } from "../rewrite/core.js";
import { STATUS, math, sideOfMarket, unsettledPnl } from "../rewrite/vendor/core2/index.js";
import { PUSH_AGE, PUSH_LIFE, SEAT_SIZE, lossBook, markWaits, sideOver } from "../rewrite/vendor/companions/orders.js";
import { isUserMarket } from "../rewrite/vendor/companions/risk.js";
import { Drains } from "./drains.js";
import { Reader, against } from "./reader.js";
import { sizeOf, type Pool } from "./work.js";

/** longer than this without a change, in slots. (The machine: a saver serves a pool within 50, whatever its nodes do) */ export const TOLD = { stop: 60, broke: 60, under: 100, mark: 100, /** past its stop while one of its winners is marked: he can be let go a while after that */ marked: 100, price: 150, /** past its stop at all, though somebody is let go all the time: worth a look */ long: 900, /** more seats than this with a position, on all markets: a saver may need longer than its promise when all fall together (docs/lean-saver.md) */ seats: 400, /** an owner's close that is not filled by then is late: it ends after 150 */ close: 120n, /** and it is told for so long */ closes: 900 } as const;
const EVERY_MS = 5_000, BLIND_MS = 60_000, /** the lists may be so much older, and the moment at which the seats of a market added up (in one that trades they are from different moments) */ LIST_MS = 60_000, /** the markets are listed so often */ LEARN_MS = 20_000, /** a balance could not be read for so long */ SOL_MS = 600_000, DAY_MS = 86_400_000, /** markets without a position that are looked at in one round */ IDLE_MOST = 300, usd = (x: bigint): string => `$${(Number(x) / 1e6).toFixed(0)}`;
export interface Verdict { code: 0 | 1 | 2; reasons: string[] }

export class Outsider extends Reader {
  /** what is wrong, how it looked, and since when it looks like that */ private readonly seen = new Map<string, { as: string | bigint; slot: number; /** the market, and the slot in which it was judged last */ of: string; last: number }>(); /** what each key has, and what it paid since `from` */ private readonly sol = new Map<string, { x: number; ms: number; paid: number; from: number }>(); /** when the markets were listed last */ private learntMs = -Infinity;
  constructor(o: Reader["o"] & { /** keys that have to be able to pay */ keys?: PublicKey[]; warnLamports?: number; critLamports?: number; /** more than this in a day is worth a look */ dayLamports?: number }) { super(o); this.keys = o.keys ?? []; this.warn = o.warnLamports ?? 5e8; this.crit = o.critLamports ?? 1e8; this.day = o.dayLamports ?? 2e9; } private readonly keys: PublicKey[]; private readonly warn: number; private readonly crit: number; private readonly day: number;
  async run(stop: AbortSignal): Promise<void> { while (!stop.aborted) { await this.round().catch((e) => this.say("round", String(e))); await this.o.nodes.clock.sleep(EVERY_MS); } }
  /** (somebody can open in them before the next list; those read longest ago first) */ protected override idle(): string[] { const live = this.live(), at = (k: string) => this.read.get(k)?.slot ?? 0; return [...this.places.keys()].filter((k) => !live.has(k)).sort((a, b) => at(a) - at(b)).slice(0, IDLE_MOST); }
  /** (it sends nothing, so all seats of the most that a saver can serve fit into one round) */ protected override get most(): number { return 8; }
  /** each market that this one knows of, and when it read it last ("the lists": when they had something in them). */
  sight(): Map<string, number> { const out = new Map([["the lists", Math.min(this.listMs, this.learntMs) + LIST_MS]]); for (const k of new Set([...this.places.keys(), ...this.live()])) out.set(k, Math.min(this.read.get(k)?.ms ?? -Infinity, this.pools.has(k) ? (this.whole.get(k) ?? -Infinity) + LIST_MS : Infinity)); return out; }
  async round(): Promise<void> { if (this.now - this.learntMs >= LEARN_MS && (await this.learn())) this.learntMs = this.now; await this.see((r, pool) => (pool && this.seen.has(`stop/${pool.m.key}`) && against(r, pool) ? 2 : 1)); // (who was asked to close matters only then)
    await this.closes().catch((e) => this.say("closes", `CLOSES failed: ${String((e as Error)?.message ?? e).slice(0, 160)}`));
    for (const k of this.keys) await this.o.nodes.ask("getBalance", (c) => c.getBalance(k, "confirmed"), { ms: 4_000 }).then((x) => { const id = k.toBase58(), y = this.sol.get(id), old = !y || this.now - y.from > DAY_MS; this.sol.set(id, { x, ms: this.now, from: old ? this.now : y.from, paid: old ? 0 : y.paid + Math.max(0, y.x - x) }); }, () => undefined); }

  /** closes that owners asked for and nobody filled in time, and when that was seen */ private readonly unfilled = new Map<string, number>();
  /** Closes that owners ask for on the chain (op 15) are the helper's work, and only their seats show that nobody does it. What nobody can fill does not count: when the owner's worst price does not hold, without a young price of the pushers, or for less than a dollar (a stranger could ask for one unit all day) */
  private async closes(): Promise<void> {
    const { rows } = await this.many(this.o.pins.riskController, [{ dataSize: SEAT_SIZE }, { memcmp: { offset: 6, bytes: bs58.encode([1]) } }], { offset: 80, length: 56 });
    for (const { data: d } of rows) {
      if (d.length < 56) continue; const key = new PublicKey(d.subarray(0, 32)).toBase58(), qty = d.readBigUInt64LE(32), since = d.readBigUInt64LE(48), age = BigInt(this.slot) - since, p = this.rows.get(key)?.p, l = p?.legs.find(isOpen), pool = l && this.pools.get(mkt(l))?.pool; if (!p || !pool || age < TOLD.close || age > PUSH_LIFE + 30n) continue;
      const { m, feed } = pool, n = sizeOf(p, m), all = n < 0n ? -n : n; if (m.status !== STATUS.ACTIVE || !isUserMarket(m) || !feed || feed.age > PUSH_AGE) continue; const worst = d.readBigUInt64LE(40), at = n > 0n === m.markPrice < feed.price ? m.markPrice : feed.price;
      if ((worst === 0n || (n > 0n ? at >= worst : at <= worst)) && (qty < all ? qty : all) * m.markPrice >= 1_000_000_000_000n && !this.unfilled.has(`${key}/${since}`)) this.unfilled.set(`${key}/${since}`, this.slot);
    }
  }

  private readonly drains = new Drains(); private readonly beganMs = this.o.nodes.clock.now();
  /** For how many slots has this looked like that? A number has to get smaller by a hundredth than it ever was: what somebody adds and takes away again is no progress */
  private stands(id: string, of: string, as: string | bigint, now: Set<string>, slot: number): number { now.add(id); const x = this.seen.get(id); if (x && (typeof as === "bigint" && typeof x.as === "bigint" ? as * 100n >= x.as * 99n : x.as === as)) { x.last = slot; return slot - x.slot; } this.seen.set(id, { as, slot, of, last: slot }); return 0; }
  /** By how many slots a mark far from its price is behind. Being moved does not begin the time anew: a move takes off twice the slots that the relay gives for it (a 1500th each), so whoever gets it on at half of that pace does the work of a saver; and the slots in which the relay would not let it go do not count */
  private lags(id: string, of: string, mark: bigint, still: boolean, now: Set<string>, slot: number): number { now.add(id); const x = this.seen.get(id), had = x?.as as bigint, from = x ? Math.min(slot, x.slot + (still ? slot - x.last : 0) + Number(((mark > had ? mark - had : had - mark) * 3_000n) / mark)) : slot; this.seen.set(id, { as: mark, slot: from, of, last: slot }); return slot - from; }
  /** What is well now, on a market judged in this round: the time gets shorter by as much as it is well */
  private well(now: Set<string>, at: Map<string, number>): void { for (const [id, x] of this.seen) if (!now.has(id)) { const slot = at.get(x.of); if (slot === undefined || (x.slot += 2 * (slot - x.last)) >= slot) this.seen.delete(id); else x.last = slot; } }
  verdict(): Verdict {
    const bad: string[] = [], warn: string[] = [], now = new Set<string>(), at = new Map<string, number>();
    // (time goes on for a market only while it is read: what nobody sees any more is for `Bench` to say)
    for (const [k, { pool, slot }] of this.pools) if (this.now - (this.read.get(k)?.ms ?? -Infinity) <= BLIND_MS) { at.set(k, slot); this.judge(pool, slot, now, bad, warn); } this.well(now, at);
    this.drains.look(new Map([...this.pools].map(([k, x]) => [k, x.pool])), new Map([...this.pools].map(([k, x]) => [k, x.pool.m])), this.rows.values(), new Set([...this.pools.values()].flatMap(({ pool }) => (pool.lp ? [pool.lp.key] : []))), this.now); warn.push(...this.drains.falling.values(), ...this.drains.unlocked.values());
    for (const [k, m] of this.empty) { const n = this.slot - Number(m.lastOracleSlot); if (m.status === STATUS.ACTIVE && m.markPrice > 0n && BigInt(n) * 2n > m.maxStaleness) warn.push(`the mark of ${k.slice(0, 6)}, where nobody holds a position, is ${n} slots old: at ${m.maxStaleness} nobody can open there`); }
    for (const [k, at] of this.unfilled) if (this.slot - at > TOLD.closes) this.unfilled.delete(k); if (this.unfilled.size) warn.push(`${this.unfilled.size} close(s) that owners asked for on the chain were not filled within ${TOLD.close} slots, in the last ${TOLD.closes}: the helper stands or is late`);
    const lps = new Set([...this.pools.values()].map(({ pool }) => pool.lp?.key)), open = [...this.rows.values()].filter(({ p }) => p.legs.some(isOpen) && !lps.has(p.key)).length; if (open > TOLD.seats) warn.push(`${open} seats have a position: more than ${TOLD.seats} may be too many for a saver when they fall together`);
    for (const k of this.keys.map((y) => y.toBase58())) if (this.now - (this.sol.get(k)?.ms ?? this.beganMs) > SOL_MS) warn.push(`the balance of ${k} could not be read for ten minutes`);
    for (const [k, { paid }] of this.sol) if (paid > this.day) warn.push(`the key ${k} paid ${(paid / 1e9).toFixed(1)} SOL within a day: one of its nodes is late or loses what it takes, or somebody makes work`); for (const [k, { x }] of this.sol) if (x < this.crit) bad.push(`the key ${k} has only ${(x / 1e9).toFixed(3)} SOL`); else if (x < this.warn) warn.push(`the key ${k} has ${(x / 1e9).toFixed(3)} SOL left`);
    return { code: bad.length ? 2 : warn.length ? 1 : 0, reasons: [...bad, ...warn].slice(0, 12) };
  }
  private judge({ m, name, cfg, lp, seats, feed }: Pool, at: number, now: Set<string>, bad: string[], warn: string[]): void {
    const active = m.status === STATUS.ACTIVE; if (!active && m.status !== STATUS.WINDDOWN) return; const slot = BigInt(at), leg = (p: Pfl) => p.legs.find((l) => mkt(l) === m.key && isOpen(l)), size = (p: Pfl) => { const l = leg(p); return l ? math.worth(sideOfMarket(m, l.side), l.rawBasis) * (l.side === 1 ? 1n : -1n) : 0n; }, late = (what: string, id: string, as: string | bigint, most: number, say: (n: number) => string) => { const n = this.stands(`${what}/${id}`, m.key, as, now, at); if (n >= most) bad.push(say(n)); };
    const own = lp ? leg(lp) : undefined, had = lp ? lp.capital + lp.totalLockedMm : 0n, gain = own ? own.posPnl + unsettledPnl(m, own) : 0n, x = { ...m, mark: m.markPrice, slot, equity: gain < 0n ? (had + gain > 0n ? had + gain : 0n) : had, owed: gain > 0n ? gain : 0n, position: lp ? size(lp) : 0n }, wins = seats.filter((s) => size(s.p) * x.position < 0n), money = x.equity + x.owed;
    const past = active && wins.length > 0 && !!lossBook(cfg, x)?.closeWinners;
    const gap = active && feed && m.markPrice > 0n ? Number(((feed.target > m.markPrice ? feed.target - m.markPrice : m.markPrice - feed.target) * 10_000n) / m.markPrice) : 0;
    // (at the stop of the pool the program keeps the mark where it is until the winners are out: then "stop" and "long" below say whether that goes on)
    if (gap >= 100 && !(past && markWaits(cfg, x) === (feed!.target > m.markPrice ? "up" : "down"))) { const n = this.lags(`mark/${m.key}`, m.key, m.markPrice, !!feed!.still, now, at); if (n >= TOLD.mark) bad.push(`the mark of ${name} stands ${(gap / 100).toFixed(1)} % from its price, ${n} slots behind`); }
    if (active && !feed) { const n = this.stands(`price/${m.key}`, m.key, "", now, at); if (n >= TOLD.price) warn.push(`${name} has positions and no price that its relay takes, for ${n} slots`); }
    for (const { p } of seats) { const l = leg(p)!, side = sideOfMarket(m, l.side), money = p.capital + p.totalLockedMm + l.posPnl + unsettledPnl(m, l), mm = math.marginFor({ mark: m.markPrice, minMargin: m.minMm }, side, l.rawBasis, math.worth(side, l.rawBasis), m.mmBps); if (money >= mm || (money >= 0n && !active)) continue; const n = this.stands(`seat/${p.key}`, m.key, "", now, at); // (one time for both: who was under his margin before he was broke does not begin anew)
      if (money < 0n && n >= TOLD.broke) bad.push(`${p.key} on ${name} is broke and owes ${usd(-money)}, under his margin for ${n} slots`); else if (money >= 0n && n >= TOLD.under) bad.push(`${p.key} on ${name} is under his maintenance margin for ${n} slots`); }
    if (!lp || !active) return; if (past) { const say = (n: number) => `the pool of ${name} (${usd(money)}) is past its stop, ${wins.length} win from it, and none of them was let go for ${n} slots`; late("stop", m.key, wins.reduce((n, s) => n + (size(s.p) < 0n ? -size(s.p) : size(s.p)), 0n), wins.some((s) => s.state === 2) ? TOLD.marked : TOLD.stop, say); { const n = this.stands(`long/${m.key}`, m.key, "", now, at); if (n >= TOLD.long) warn.push(`the pool of ${name} (${usd(money)}) is past its stop for ${n} slots; ${wins.length} still win from it`); } }
    const off = feed ? feed.price - m.markPrice : 0n, far = (off < 0n ? -off : off) * 100n > m.markPrice, two = sideOver(cfg, far ? { ...x, equity: 2n * x.equity, owed: 2n * x.owed } : x); /* (while the mark is more than a hundredth from the price, op 23 closes only what is above all of the money; without a price it closes nothing) */ if (feed && two * m.markPrice * 20n > money * 1_000_000n && [1n, -1n].every((s) => seats.some((y) => size(y.p) * s > 0n))) late("two", m.key, two, TOLD.stop, (n) => `a side of ${name} is worth more than ${far ? "all" : "half"} of its pool for ${n} slots`);
  }
}
/** What those say together: the worst counts, and a market is seen when one of them has read it */
export class Bench {
  /** when each was read last by any of them */ private readonly seen = new Map<string, number>(); constructor(private readonly l: () => readonly Outsider[], private readonly now: () => number) {}
  verdict(): Verdict {
    const t = this.now(), all = this.l().map((x) => ({ v: x.verdict(), at: x.sight() })), off = (ms: number) => t - ms > BLIND_MS, newest = new Map([...this.seen.keys()].map((k) => [k, -Infinity])); for (const { at } of all) for (const [k, ms] of at) newest.set(k, Math.max(newest.get(k) ?? -Infinity, ms));
    // (what nobody has read yet counts from when we heard of it; nothing is ever forgotten here: a worker that begins anew knows of nothing)
    for (const [k, ms] of newest) this.seen.set(k, Math.max(ms, this.seen.get(k) ?? (ms === -Infinity ? t : ms))); const dark = [...newest].filter(([, ms]) => off(ms)).map(([k]) => k), since = Math.min(...dark.map((k) => this.seen.get(k)!)), some = (l: string[]) => `${l.slice(0, 3).join(", ")}${l.length > 3 ? ` and ${l.length - 3} more` : ""}`;
    const top = Math.max(...all.map(({ v }) => v.code)), said = all.flatMap(({ v }, i) => (v.code === top ? v.reasons.map((x) => (all.length > 1 ? `${x} (node ${i + 1})` : x)) : [])), blind = all.flatMap(({ at }, j) => { const l = [...at].filter(([, ms]) => off(ms)), ms = Math.max(...at.values()); return l.length && all.length > 1 ? [`node ${j + 1} ${ms === -Infinity ? "has not shown everything yet" : `does not show ${some(l.map(([k]) => k))}`}`] : []; });
    return { code: Math.max(top, dark.length ? (off(since) ? 2 : 1) : blind.length ? 1 : 0) as Verdict["code"], reasons: [...(dark.length ? [`nobody has seen everything for ${Math.round((t - since) / 1_000)} s: ${some(dark)}`] : []), ...said, ...blind] };
  }
}
