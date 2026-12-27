/**
 * rewrite/budget.ts — how much the keeper may ask of the RPC and spend per market. The devnet gateway serves about 2 requests per second for ALL our services, and anybody can launch a
 * market, so there is one bucket for the whole keeper (requests) and one per market (transactions).
 */
export class Bucket {
  private tokens: number; private atMs: number;
  constructor(readonly perMin: number, readonly size: number, private readonly now: () => number) { this.tokens = size; this.atMs = now(); }
  get level(): number { const t = this.now(); this.tokens = Math.min(this.size, this.tokens + (Math.max(0, t - this.atMs) / 60_000) * this.perMin); this.atMs = t; return this.tokens; }
  /** share of the bucket that is full, 0..1 (negative = overdrawn) */
  get fill(): number { return this.level / this.size; }
  /** takes even what is not there, down to one empty bucket: what must be sent is sent, and everything else waits longer for it */
  take(n = 1): void { this.tokens = Math.max(-this.size, this.level - n); }
  /** the node says that there is nothing */
  empty(): void { this.tokens = Math.min(this.level, 0); }
  try(n = 1): boolean { if (this.level < n) return false; this.tokens -= n; return true; }
}

/** What may still be asked when the bucket is this full. Urgent things (prices of markets with positions, liquidations, takeovers) never wait. */
export const RESERVE = { small: 0.75, emptyPrice: 0.15, scan: 0.2, refresh: 0.35, risk: 0.45, cleanup: 0.5 } as const;
export type Need = keyof typeof RESERVE;

/** the markets of users get requests of their own (more than one transaction a round, portfolios read again, a faster pace) only when the bucket is this full, or in one round of USER_EVERY. Up to USER_FREE
 *  served markets fit into the one read that every round makes anyway: then their prices are looked at in every round */
export const USER_FILL = 0.5, USER_EVERY = 4, USER_FREE = 50, /** transactions a minute for them at least, whatever the budget is */ USER_MIN = 20;

/** the share of users' markets in one round, from the transactions a minute that they may use (LEAN_USER_SHARE of LEAN_RPC_PER_MIN): places for takeovers and for closings, traders asked for them, transactions for gains
 *  and for what is not urgent, and what one market may use of it in a minute (a third, so that one crash cannot use up all) */
export const userLane = (perMin: number): { places: number; asked: number; few: number; market: number } => { const places = Math.max(3, Math.min(24, Math.floor(perMin / 10))); return { places, asked: 2 * places, few: Math.max(2, Math.floor(places / 3)), market: Math.max(12, Math.floor(perMin / 3)) }; };

/** transactions per minute that one market may cost us. The price cranks of a market with real open interest are not limited by it: they protect its traders. */
export class MarketBudgets {
  private readonly of = new Map<string, Bucket>();
  constructor(private readonly now: () => number, private readonly perMin = 12, private readonly size = 12) {}
  try(market: string): boolean { let b = this.of.get(market); if (!b) this.of.set(market, (b = new Bucket(this.perMin, this.size, this.now))); return b.try(); }
  keep(markets: ReadonlySet<string>): void { for (const k of this.of.keys()) if (!markets.has(k)) this.of.delete(k); }
}
