/**
 * rewrite/batch.ts — many small permissionless instructions in few transactions (price cranks, refreshes, RiskController cranks), without letting one bad one spoil the others.
 *
 * A transaction fails as a whole, and anybody can make a market whose instruction always fails. So: the node's own simulation (Chain.fire) names the instruction that failed; its item leaves
 * the batch, waits (5 s, doubling up to 10 minutes; work on a portfolio is kept apart by kind and class, see liquidator.ts) and from then on goes ALONE until it has worked once; the rest is sent again at once. Whether a sent one had its effect is seen in the
 * next reads (`landed`), never asked for: an item that was sent MISSES times without any effect goes alone too, and is then simulated first.
 */
import type { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { TX_MAX, txSize } from "./core.js";
import type { Bucket } from "./budget.js";
import { TIP_BYTES, type Chain, type Fired } from "./chain.js";

export interface Item { /** the market whose account it writes: what it offers as priority fee (fees.ts) */ market?: string; /** what it is about: pauses and what is on its way are kept for each of these */ key: string; /** the portfolio, when it is about one */ who?: string; /** urgent and ours: its own transaction, no pause after a refusal or a miss, and sent again when no effect shows after so many slots */ rush?: number; /** `rush`, but may share a transaction with others of its group until it was refused once */ packs?: boolean; /** a price of ours: with the fee and the compute limit of an urgent one, and sent again after QUICK_SLOTS without a pause (a transaction that got lost says nothing about the market); after a refusal its pauses are the usual ones */ quick?: boolean; /** a price update: they are sent all the time, so one that got lost raises no fee yet (fees.ts `fate`) */ price?: boolean; ixs: TransactionInstruction[]; /** items of different groups never share a transaction */ group: string; text: string; /** sent also when the node gives no verdict */ must?: boolean; /** longest pause after failures, default 10 min */ maxPauseMs?: number; /** a price that will soon be too old to trade at */ renew?: boolean; /** it is about a market of the manifest. Those are never in one `send` with strangers' */ own?: boolean }
interface Mark { /** it is being handed over at this moment */ flying?: boolean; rush: number; quick: boolean; price?: boolean; maxPauseMs: number; fails: number; untilMs: number; alone: boolean; misses: number; sentSlot: number | null; why: string }
export interface BatchStats { sent: number; items: number; refused: number; noVerdict: number; held: number }

const PAUSE_MS = 5_000, PAUSE_MAX_MS = 600_000, MISSES = 2;
/** a sent item with no effect after this many slots has missed */
export const MISS_SLOTS = 25;
const QUICK_SLOTS = 8, /** a price of ours without effect so many times: it goes alone (somebody else in the transaction may be at fault) */ QUICK_MISSES = 4, /** more than this many are only kept while they say something */ MARKS = 20_000;

export class Batcher {
  readonly stats: BatchStats = { sent: 0, items: 0, refused: 0, noVerdict: 0, held: 0 };
  private readonly marks = new Map<string, Mark>();
  constructor(private readonly o: { chain: Chain; payer: PublicKey; live: boolean; now: () => number; log: (l: string) => void; name: string; /** most items in one transaction */ max: number;
    /** an instruction that works but does nothing (a hold), told from its logs */ nothing?: (logs: string[]) => boolean }) {}
  private mark(k: string): Mark { let m = this.marks.get(k); if (!m) this.marks.set(k, (m = { rush: 0, quick: false, maxPauseMs: PAUSE_MAX_MS, fails: 0, untilMs: 0, alone: false, misses: 0, sentSlot: null, why: "" })); return m; }

  /** may this one be sent now? Not while it waits after a failure, and not while the last one may still land */
  ready(key: string, slot: number): boolean {
    const m = this.marks.get(key); if (!m) return true; if (m.flying) return false;
    if (m.sentSlot !== null && m.sentSlot > slot + 40) m.sentSlot = slot; /* (that slot never was: chain.ts) */ if (m.sentSlot !== null && slot - m.sentSlot >= (m.rush || (m.quick ? QUICK_SLOTS : MISS_SLOTS))) { m.sentSlot = null; m.misses++; if (m.quick && !m.rush) m.alone ||= m.misses >= QUICK_MISSES; else if (!m.rush && m.misses >= MISSES) { m.alone = true; m.untilMs = Math.max(m.untilMs, this.o.now() + Math.min(m.maxPauseMs, PAUSE_MS * 2 ** Math.min(7, m.misses - MISSES))); m.why = `sent ${m.misses} times without effect`; } }
    return m.sentSlot === null && m.untilMs <= this.o.now();
  }
  /** the slot the last one was sent in, while no effect is seen */
  sentAt(key: string): number | null { return this.marks.get(key)?.sentSlot ?? null; }
  /** how often the program refused this one since it last worked */
  refusals(key: string): number { return this.marks.get(key)?.fails ?? 0; }
  /** a read shows its effect */
  landed(key: string): void { this.marks.delete(key); }
  /** those that fail again and again */
  failing(): { key: string; fails: number; why: string }[] { return [...this.marks].filter(([, m]) => m.fails >= 3 || m.misses >= MISSES).map(([key, m]) => ({ key, fails: Math.max(m.fails, m.misses), why: m.why })); }

  private fail(i: Item, why: string): void {
    const m = this.mark(i.key); m.fails++; m.alone = true; m.why = why; m.untilMs = this.o.now() + (i.rush ? 0 : Math.min(m.maxPauseMs, PAUSE_MS * 2 ** Math.min(7, m.fails - 1))); this.stats.refused++;
    if (m.fails <= 2 || m.fails % 10 === 0) this.o.log(`REFUSED ${this.o.name} ${i.text}: ${why} (${m.fails} times; next try in ${Math.round((m.untilMs - this.o.now()) / 1000)} s)`);
  }

  /** transactions as full as they can be */
  pack(items: readonly Item[]): Item[][] {
    const out: Item[][] = [], open = new Map<string, Item[]>();
    for (const i of items) {
      if ((i.rush && !i.packs) || this.marks.get(i.key)?.alone) { out.push([i]); continue; }
      // an urgent one that was sent without effect: somebody made one of the others fail between the simulation and the landing. Half as many travel together the next time
      const part = i.rush ? Math.min(4, this.marks.get(i.key)?.misses ?? 0) : 0, group = `${i.group}/${part}`, b = open.get(group);
      if (b && b.length < Math.max(1, this.o.max >> part) && txSize([...b, i].flatMap((x) => x.ixs), this.o.payer) <= TX_MAX - (i.rush || i.quick ? TIP_BYTES : 0)) { b.push(i); continue; }
      const n = [i]; open.set(group, n); out.push(n);
    }
    return out;
  }

  /** `most` = transactions at most (one that is sent again after a refusal counts); `purse` = what they are charged to */
  async send(items: readonly Item[], slot: number, most = 12, purse?: Bucket): Promise<number> {
    let left = most, done = 0; for (const i of items) { const m = this.mark(i.key); m.maxPauseMs = i.maxPauseMs ?? PAUSE_MAX_MS; m.rush = i.rush ?? 0; m.quick = i.quick === true; m.price = i.price === true; }
    if (this.marks.size > MARKS) for (const [k, m] of this.marks) if (m.sentSlot === null && m.untilMs <= this.o.now() && !m.flying) this.marks.delete(k);
    await Promise.all(this.pack(items).map(async (batch) => {
      // each transaction for itself: one that gets no answer keeps nobody else from being sent again
      const mine = left > 0 ? [...batch] : []; for (const i of mine) this.mark(i.key).flying = true; try {
      while (batch.length && left > 0) {
        left--; if (purse) { purse.take(); this.o.chain.theirs(1); } const rush = batch[0].rush !== undefined, fee = rush || batch.every((i) => i.quick), alone = !rush && batch.length === 1 && this.marks.get(batch[0].key)?.alone, ixs = batch.flatMap((i) => i.ixs); let r: Fired;
        if (alone || !this.o.live) { // one that failed before is asked first: a refusal costs nothing, and its logs say when it works without doing anything
          r = await this.o.chain.simulate(ixs, fee);
          if (r.ok && this.o.nothing?.(r.logs ?? [])) { this.stats.held++; if (alone) { const m = this.mark(batch[0].key); m.untilMs = this.o.now() + 10_000; m.why = "the program holds it"; } return; }
          if (r.ok && !this.o.live) { this.o.log(`DRY would ${this.o.name} ${batch.map((i) => i.text).join("; ")}`); for (const i of batch) this.mark(i.key).sentSlot = slot; return; }
          if (r.ok) r = await this.o.chain.fire(ixs, batch.some((i) => i.must), fee);
        } else r = await this.o.chain.fire(ixs, batch.some((i) => i.must), fee);
        if (r.ok) { this.stats.sent++; this.stats.items += batch.length; done += batch.length; for (const i of batch) { const m = this.mark(i.key); m.sentSlot = Math.max(slot, this.o.chain.slot); } this.o.log(`${this.o.name} ${batch.map((i) => i.text).join("; ")} | ${r.sig}`); return; }
        if (!r.refused) { this.stats.noVerdict++; this.o.log(`NOT SENT ${this.o.name} (${batch.length}): ${r.why}`); return; } // the node or the way to it: nobody's fault, the next round tries again
        // whose instruction was it?
        let at = r.index, bad = -1; for (let j = 0; j < batch.length && at >= 0; j++) { at -= batch[j].ixs.length; if (at < 0) bad = j; }
        if (bad < 0) { if (batch.length === 1) bad = 0; else { for (const i of batch) this.mark(i.key).alone = true; this.o.log(`REFUSED ${this.o.name} (${batch.length}) without saying which: each goes alone from now on: ${r.why}`); return; } }
        this.fail(batch[bad], `${r.code ?? ""} ${r.why}`.trim().slice(0, 160)); batch.splice(bad, 1);
      }
      } finally { for (const i of mine) { const m = this.marks.get(i.key); if (m) m.flying = false; } }
    }));
    return done;
  }
}
