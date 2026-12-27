/**
 * rewrite/payouts.ts — the fees of launched markets go to those they belong to. `Distribute` of the Launcher pays everything that a market has collected at once: the protocol, the creator, and the market's buffer
 * (whose part goes to the protocol while nobody holds a share of the buffer pool). Anybody may call it; we do, every 5 minutes for a market that holds a dollar or more, so that little is waiting when a buffer is needed.
 *
 * It is the least urgent work there is: from the users' purse, two transactions a round, the largest first, and only while the budget has room.
 * A token account that is missing is made here and paid by us (0.002 SOL). A creator can close his after every payout and keep that, so his is made only when $5 wait: the protocol's and the buffer's part of them
 * (he does not get those back) are worth more. An account that exists but can not take the money is left alone, and the payout waits: any other caller can name another account of the same owner.
 */
import type { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { deriveSplitPda, distribute } from "./vendor/companions/launcher.js";
import { STATUS, deriveDexVault, type Market } from "./vendor/core2/index.js";
import type { Batcher, Item } from "./batch.js";
import type { MarketBudgets } from "./budget.js";
import type { Acct } from "./chain.js";
import type { Pins, Registry, Served } from "./registry.js";

export const PAY_MS = 300_000, /** least that is paid out */ PAY_MIN = 1_000_000n, /** least for which the creator gets a token account */ OPEN_MIN = 5_000_000n, /** transactions in one round */ PAYS = 2;
/** a market that has ended is paid out sooner: it is dropped once it is empty */
const ENDED_MS = 30_000, /** markets whose token accounts are read in one round */ LOOKS = 5;
/** what is fixed for a market. `to`: the protocol, the creator, the buffer, each as [token account, its owner] */
interface Way { split: PublicKey; mint: PublicKey; to: [PublicKey, PublicKey][] }


export class Payouts {
  readonly stats = { paid: 0, stuck: 0 };
  /** when the next payout of a market may be made */ private readonly nextMs = new Map<string, number>(); private readonly ways = new Map<string, Way>(); private readonly stuck = new Set<string>(); private list: Served[] = [];
  constructor(private readonly o: { pins: Pins; registry: Registry; batch: Batcher; budgets: MarketBudgets; payer: PublicKey; now: () => number; log: (l: string) => void }) {}
  get due(): boolean { return this.list.length > 0; }

  private way(s: Served): Way | null {
    const had = this.ways.get(s.key); if (had) return had; const c = s.under && this.o.registry.cfgs.get(s.under.toBase58()); if (!c || !s.record || !s.creator) return null;
    const split = deriveSplitPda(this.o.pins.launcher!, s.record)[0], w: Way = { split, mint: c.quoteMint, to: [c.protocolOwner, s.creator, split].map((x) => [getAssociatedTokenAddressSync(c.quoteMint, x, true), x]) }; this.ways.set(s.key, w); return w;
  }
  /** token accounts that the next read should contain: of the markets that are due, the largest first */
  wants(served: ReadonlyMap<string, Served>, markets: ReadonlyMap<string, Market>): PublicKey[] {
    if (!this.o.pins.launcher) return []; const t = this.o.now(), has = (s: Served) => markets.get(s.key)?.rewardAccrued ?? 0n;
    for (const l of [this.nextMs, this.ways, this.stuck]) for (const k of l.keys()) if (!served.has(k)) l.delete(k);
    this.list = [...served.values()].filter((s) => s.record && has(s) >= PAY_MIN && t >= (this.nextMs.get(s.key) ?? 0) && this.way(s)).sort((a, b) => (has(b) > has(a) ? 1 : has(b) < has(a) ? -1 : 0)).slice(0, LOOKS); this.stats.stuck = this.stuck.size;
    return this.list.flatMap((s) => this.ways.get(s.key)!.to.map(([k]) => k));
  }
  plan(markets: ReadonlyMap<string, Market>, read: ReadonlyMap<string, Acct | null>, slot: number): Item[] {
    const P = this.o.pins, out: Item[] = [];
    for (const s of this.list) {
      const m = markets.get(s.key), w = this.ways.get(s.key), key = `pay:${s.key}`; if (out.length >= PAYS) break; if (!m || !w || !m.bufferAuth || m.rewardAccrued < PAY_MIN || !this.o.batch.ready(key, slot)) continue;
      const got = w.to.map(([k]) => read.get(k.toBase58())); if (got.some((a) => a === undefined)) continue; // (that request failed)
      // the Launcher asks for the same: a token account of this mint and this owner that is not frozen
      const bad = got.findIndex((a, i) => a && !(a.owner.equals(TOKEN_PROGRAM_ID) && a.data.length >= 165 && a.data.subarray(0, 32).equals(w.mint.toBuffer()) && a.data.subarray(32, 64).equals(w.to[i][1].toBuffer()) && a.data[108] === 1));
      if (bad >= 0) { if (!this.stuck.has(s.key)) this.o.log(`fees of ${s.name} wait: the token account of the ${["protocol", "creator", "buffer"][bad]} can not take them`); this.stuck.add(s.key); this.nextMs.set(s.key, this.o.now() + 12 * PAY_MS); continue; }
      this.stuck.delete(s.key); if (got[1] === null && m.rewardAccrued < OPEN_MIN) { this.nextMs.set(s.key, this.o.now() + PAY_MS); continue; }
      if (!this.o.budgets.try(s.key)) continue;
      const make: TransactionInstruction[] = w.to.flatMap(([k, owner], i) => (got[i] ? [] : [createAssociatedTokenAccountIdempotentInstruction(this.o.payer, k, owner, w.mint)])), [protocolTok, creatorTok, bufTok] = w.to.map(([k]) => k);
      out.push({ key, group: "pay", own: false, text: `PAY ${s.name} $${(Number(m.rewardAccrued) / 1e6).toFixed(2)}`, ixs: [...make, distribute(P.launcher!, { cfg: s.under!, record: s.record!, percolator: P.percolator, dex: P.dex, market: s.market, splitPda: w.split, mint: w.mint, dexVault: deriveDexVault(P.percolator, P.dex)[0], protocolTok, creatorTok, tokenProgram: TOKEN_PROGRAM_ID, bufTok, bufPool: m.bufferAuth })] });
    }
    return out;
  }
  /** the node's simulation said that these work. One that does not land is due again after the usual time: the fees are still there */
  sent(items: readonly Item[], markets: ReadonlyMap<string, Market>): void {
    for (const i of items) if (this.o.batch.sentAt(i.key) !== null) { const k = i.key.slice(4); this.stats.paid++; this.nextMs.set(k, this.o.now() + (markets.get(k)?.status === STATUS.RESOLVED ? ENDED_MS : PAY_MS)); this.o.batch.landed(i.key); }
  }
}
