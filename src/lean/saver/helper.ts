/**
 * saver/helper.ts — the second process: everything that can wait. Same way of working as the saver (it is one: same reads, same sending, nobody waits for another), with nodes, a key and a pace of its own, so that nothing here takes
 * anything from the saver. If it stands still for an hour no pool and no seat loses money.
 *
 * Every 20 s it reads all launched markets, all seats and all records, and does what they show:
 *   mark      the first price of a new market, and prices of markets in which nobody holds a position (the others are the saver's)
 *   wish      op 16: a close that an owner asked for on the chain himself, once the pushers have a price that is young enough for it
 *   refresh   losers of a market that owes somebody a gain
 *   clear     positions that are worth no contract keep a market from taking orders; and those of a market that winds down
 *   resolve, claim    the end of a market, and what its seats get then
 *   crank, record     RiskController ops 2 (it sees how large the loss buffer is now, as every trade does) and 6 (a record that says more than its seat has is cut)
 *   pay       the fees of a market, to those they belong to
 * Nothing is remembered: what was done does not show any more. So whoever could make us pay for nothing has to pay for it himself each time (docs/lean-saver.md, "What strangers can cost us").
 */
import { PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { isOpen, keyOf, mkt, type Mkt, type Pfl } from "../rewrite/core.js";
import { check, deadLegs, shortOf } from "../rewrite/plan.js";
import { STATUS, claimResolved, clearDeadLeg, deriveDexVault, marketsOf, refreshPortfolio, resolveMarket, unsettledPnl } from "../rewrite/vendor/core2/index.js";
import { MARKET_RECORD_SIZE, ORACLE_CLASS, deriveSplitPda, distribute, parseLauncherCfg } from "../rewrite/vendor/companions/launcher.js";
import { PUSH_AGE, PUSH_DELAY, PUSH_LIFE, settleClose } from "../rewrite/vendor/companions/orders.js";
import { REC_SIZE, crank, isUserMarket, parseRiskCfg, parseTakerRec, syncRec } from "../rewrite/vendor/companions/risk.js";
import type { Rec } from "./reader.js";
import { Saver } from "./saver.js";
import { RENEW, moveMark, sizeOf, type Job, type Kind, type Pool } from "./work.js";

/** between two looks at everything, and between two looks for a new market */ const EVERY_MS = 20_000, NEW_MS = 3_000;
/** an empty market follows its feed in steps of so many bps */ const GAP_BPS = 25n;
const DOLLAR = 1_000_000n, /** a creator without a token account gets one from us only for this much: he can close it each time and keep the rent */ OPEN_MIN = 5n * DOLLAR;
/** for so long after its launch a market without a price is looked at every NEW_MS: its creator needs a second transaction */ const YOUNG_SLOTS = 300n;

export class Helper extends Saver {
  /** the launcher's records, as last read */ private records = new Map<string, Rec>(); private counts = ""; private stale: { rec: PublicKey; cfg: PublicKey; market: string; portfolio: PublicKey; size: bigint }[] = []; private pays: Job[] = [];
  /** every launched market, not only those with positions */
  override live(): Set<string> { return new Set([...this.records.keys(), ...super.live()]); }

  /** since when the launcher's lists leave markets out */ private shortMs: number | null = null;
  /** (it lives off lists: a node that gives none, or short ones, is of no use to it) */ override get stuckMs(): number { return Math.max(this.sinceLookMs, this.shortMs === null ? 0 : this.now - this.shortMs); }
  override async round(): Promise<number> {
    const t = this.now, { nodes, perMin } = this.o, from = nodes.asked; await this.launched(); await this.see(() => 2);
    await Promise.all([this.recs(), this.fees()].map((p) => p.catch((e) => this.say("extra", `EXTRA failed: ${String(e?.message ?? e).slice(0, 160)}`))));
    const asked = nodes.asked - from, all = Math.max(EVERY_MS, (asked * 2 * 60_000) / perMin); this.send(this.plan(), Math.max(3, Math.floor((perMin * all) / 60_000) - asked));
    // the next one when it is time, or sooner for whom waits: a new market, an owner who wants to close, or what had no place in this one. Never faster than our requests allow
    const pace = () => t + ((nodes.asked - from) * 60_000) / perMin; while (this.now < t + all && !(this.now >= pace() && ([...this.due.values()].some((d) => d.first === null) || await this.grew().catch(() => false)))) { const left = pace() - this.now; await nodes.clock.sleep(left > 0 ? Math.min(NEW_MS, left) : NEW_MS); } return Math.max(50, pace() - this.now);
  }

  // ---- what only this one reads
  private async launched(): Promise<void> {
    const all = await this.ours((await this.many(this.o.pins.launcher, [{ dataSize: MARKET_RECORD_SIZE }])).rows), shown = new Set(all.map((x) => x.market.toBase58()));
    // (a record never goes away: a list without one that we know is short, and so is an empty one while the launcher counts markets. What it shows is taken all the same)
    const short = [...this.records.keys()].some((k) => !shown.has(k)) || (!all.length && this.counts.split(",").some((n) => Number(n) > 0)); this.shortMs = short ? this.shortMs ?? this.now : null;
    for (const x of all) if (x.oracleClass === ORACLE_CLASS.feedRelay) this.records.set(x.market.toBase58(), x);
  }
  /** is there a new market, one whose creator is not done yet, or a close that an owner asked for? */
  private async grew(): Promise<boolean> {
    const a = await this.get([...this.cfgs.values()]), was = this.counts; this.counts = [...a.of.values()].map((x) => (x ? String(parseLauncherCfg(x.data).marketCount) : "")).join(); return (was !== "" && was !== this.counts) || [...this.marks].some(([k, x]) => x.state === 1 && BigInt(this.slot) <= x.since + PUSH_LIFE && this.rows.get(k)?.p.legs.some(isOpen)) || [...this.records].some(([k, r]) => BigInt(this.slot) - r.launchSlot < YOUNG_SLOTS && !this.pools.get(k)?.pool.m.markPrice);
  }
  /** records of positions that say more than their seat has. One that was opened since the seats were listed looks like that too: the program cuts a record only to what is there */
  private async recs(): Promise<void> {
    const { rows } = await this.many(this.o.pins.riskController, [{ dataSize: REC_SIZE }]), by = new Map([...this.places].map(([k, x]) => [x.cfg.toBase58(), k])); this.stale = [];
    for (const row of rows) try { const r = parseTakerRec(row.data), market = by.get(r.cfg.toBase58()); if (!market || r.mag === 0n) continue; const l = this.rows.get(r.portfolio.toBase58())?.p.legs.find((x) => mkt(x) === market && isOpen(x)), has = l && (l.side === 1) === r.isLong ? l.rawBasis : 0n; if (r.mag > has) this.stale.push({ rec: new PublicKey(row.key), cfg: r.cfg, market, portfolio: r.portfolio, size: r.mag - has }); } catch { /* not a record */ }
  }
  /** `Distribute` pays all fees of a market at once, a part to its pool if the config that it was launched under says so. A token account that can not take them (frozen, of somebody else) holds up this market alone */
  private async fees(): Promise<void> {
    this.pays = []; const { pins, payer } = this.o, due = [...this.pools].filter(([k, { pool: { m } }]) => this.records.has(k) && m.rewardAccrued >= DOLLAR && m.bufferAuth).sort(([, a], [, b]) => (b.pool.m.rewardAccrued > a.pool.m.rewardAccrued ? 1 : -1)).slice(0, 25); if (!due.length) return;
    const cfgs = new Map([...(await this.get([...this.cfgs.values()])).of].map(([k, a]) => [k, a && parseLauncherCfg(a.data)])), ways = due.flatMap(([k, { pool }]) => { const r = this.records.get(k)!, c = cfgs.get(r.cfg.toBase58()); if (!c) return []; const split = deriveSplitPda(pins.launcher, r.key)[0]; return [{ k, pool, r, c, split, to: [c.protocolOwner, r.creator, split].map((owner) => ({ owner, at: getAssociatedTokenAddressSync(c.quoteMint, owner, true) })) }]; });
    const has = (await this.get([...new Map(ways.flatMap((w) => w.to.map((x) => [x.at.toBase58(), x.at]))).values()])).of;
    for (const { k, pool, r, c, split, to } of ways) {
      const m = pool.m, got = to.map((x) => has.get(x.at.toBase58()) ?? null), bad = got.findIndex((a, i) => a && !(a.owner.equals(TOKEN_PROGRAM_ID) && a.data.length >= 165 && a.data.subarray(0, 32).equals(c.quoteMint.toBuffer()) && a.data.subarray(32, 64).equals(to[i].owner.toBuffer()) && a.data[108] === 1));
      if (bad >= 0) { this.say(`pay:${k}`, `FEES of ${pool.name} wait: the token account of the ${["protocol", "creator", "buffer"][bad]} can not take them`); continue; } if (!got[1] && m.rewardAccrued < OPEN_MIN) continue;
      const make = to.flatMap((x, i) => (got[i] ? [] : [createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, x.at, x.owner, c.quoteMint)]));
      this.pays.push(job("pay", k, k, m.rewardAccrued, `pay ${pool.name} $${(Number(m.rewardAccrued) / 1e6).toFixed(2)}`, () => [...make, distribute(pins.launcher, { cfg: r.cfg, record: r.key, percolator: pins.percolator, dex: pins.dex, market: r.market, splitPda: split, mint: c.quoteMint, dexVault: deriveDexVault(pins.percolator, pins.dex)[0], protocolTok: to[0].at, creatorTok: to[1].at, tokenProgram: TOKEN_PROGRAM_ID, bufTok: to[2].at, bufPool: m.bufferAuth!, ...(r.liquidityBps ? { liquidity: { cfg: this.places.get(k)!.cfg, portfolio: this.places.get(k)!.lp } } : {}) })]));
    }
  }

  // ---- what is due
  protected override wants(): Job[] {
    const slot = BigInt(this.slot), out: Job[] = [...this.pays], by = new Map<string, Pfl[]>(); for (const { p } of this.rows.values()) for (const l of p.legs) { const k = mkt(l), x = by.get(k); if (x) x.push(p); else by.set(k, [p]); }
    for (const [k, { pool }] of this.pools) try { out.push(...this.ofMarket(pool, slot, by.get(k) ?? [])); } catch (e) { this.say(`due:${k}`, `DUE ${pool.name}: ${String((e as Error).message).slice(0, 160)}`); }
    for (const s of this.stale) if (this.pools.has(s.market)) out.push(job("record", s.rec.toBase58(), s.market, 1n, `record of ${s.portfolio.toBase58().slice(0, 6)}`, () => [syncRec(this.o.pins.riskController, { cfg: s.cfg, takerPortfolio: s.portfolio, market: keyOf(s.market), takerRec: s.rec })]));
    return out;
  }
  private ofMarket(x: Pool, slot: bigint, all: readonly Pfl[]): Job[] {
    const { percolator, dex, riskController } = this.o.pins, { m, feed, lp, keys } = x, k = m.key, market = keyOf(k), out: Job[] = [], one = new Map([[k, m]]), add = (kind: Kind, who: string, worth: bigint, ixs: Job["ixs"], text = who.slice(0, 6)) => out.push(job(kind, who, k, worth, `${kind} ${x.name} ${text}`, ixs));
    const refresh = (p: Pfl) => refreshPortfolio(percolator, { dex, portfolio: keyOf(p.key), markets: marketsOf(p).map((y) => y.market) }), active = m.status === STATUS.ACTIVE, held = m.oiLong > 0n || m.oiShort > 0n, seats = all.filter((p) => p.key !== lp?.key);
    if (active && feed && !held) { const gap = m.markPrice === 0n ? 10_000n : ((feed.target > m.markPrice ? feed.target - m.markPrice : m.markPrice - feed.target) * 10_000n) / m.markPrice; if (gap >= GAP_BPS || (slot - m.lastOracleSlot) * RENEW >= m.maxStaleness) add("mark", k, 1n, () => moveMark(x), ""); }
    if (active && lp && parseRiskCfg(x.cfg).bufferSeen !== m.buffer) add("crank", k, 1n, () => [crank(riskController, { cfg: keys.cfg, market, lpPortfolio: lp && keyOf(lp.key) })], "");
    // a wish: at the first price that is PUSH_DELAY younger. One whose worst price does not hold now waits: op 16 would only end it
    if (active && lp && feed && isUserMarket(m) && feed.age <= PUSH_AGE) for (const p of seats) {
      const w = this.marks.get(p.key), size = sizeOf(p, m); if (w?.state !== 1 || size === 0n || slot - feed.age < w.since + PUSH_DELAY || slot + 5n > w.since + PUSH_LIFE) continue; const at = size > 0n === m.markPrice < feed.price ? m.markPrice : feed.price; if (w.worst !== 0n && (size > 0n ? at < w.worst : at > w.worst)) continue;
      add("wish", p.key, (size < 0n ? -size : size) * m.markPrice / DOLLAR, () => [...(sizeOf(lp, m) !== 0n ? [refresh(lp)] : []), refresh(p), settleClose(keys, { seat: p.owner, portfolio: keyOf(p.key), relayCfg: x.relay, price: x.source })]);
    }
    // positions worth no contract: nobody can open on that side until they are gone
    const frozen = active && ((m.oiLong === 0n && m.rawBasisLong > 0n) || (m.oiShort === 0n && m.rawBasisShort > 0n)), ends = m.status === STATUS.WINDDOWN; if (frozen || ends) for (const p of all) { const c = check(p, one, slot + 1n), dead = c.state === "broke" ? [] : deadLegs(c, one); if (dead.length) add("clear", p.key, 1n, () => [refresh(p), ...dead.map((l) => clearDeadLeg(percolator, { market: l.market, portfolio: keyOf(p.key) }))]); }
    if (m.status === STATUS.RESOLVED) for (const p of all) { const l = p.legs.find((y) => mkt(y) === k && !isOpen(y) && y.rawBasis === 0n); if (l) add("claim", p.key, 1n, () => [claimResolved(percolator, { market, portfolio: keyOf(p.key), place: l.index })]); }
    if (ends && !m.activeLegs && !held && !m.rawBasisLong && !m.rawBasisShort) if (m.realizedPool < m.totalPosPnl) this.say(`end:${k}`, `MARKET ${x.name} can be resolved, but its pool does not pay all gains: a person decides`); else add("resolve", k, 1n, () => [resolveMarket(percolator, { market })], "");
    // the largest losses, until they pay what others wait for
    if (active) { const pnl = (p: Pfl) => { const l = p.legs.find((y) => mkt(y) === k); return l ? unsettledPnl(m, l) : 0n; }, gains = seats.reduce((n, p) => n + (pnl(p) > 0n ? pnl(p) : 0n), 0n); let need = shortOf({ ...m, totalPosPnl: m.totalPosPnl + gains });
      if (m.totalPosPnl + gains >= DOLLAR) for (const p of seats.filter((y) => -pnl(y) >= DOLLAR).sort((a, b) => (pnl(a) < pnl(b) ? -1 : 1))) { if (need <= 0n) break; if (!check(p, one, slot + 1n).after) continue; add("refresh", p.key, 1n, () => [refresh(p)]); need += pnl(p); } }
    return out;
  }
}
/** (none of this is worth a higher fee) */
const job = (kind: Kind, who: string, market: string, worth: bigint, text: string, ixs: Job["ixs"]): Job => ({ id: `${kind}:${who}`, kind, market, who: ["wish", "clear", "claim", "refresh"].includes(kind) ? [who] : [], worth, ixs, text, sure: false });
export type { Mkt };
