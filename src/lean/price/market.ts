/** From what a feed or a creator says to what the package reads; and the 24 h volume of a token's pools, for the room. */
import { MAX_PRICE } from "../pushfeed/client.ts";
import type { Policy, PoolLeg } from "../pushfeed/policy.ts";
import type { MarketCfg } from "./pools.ts";
import { PROGRAMS } from "./pools.ts";
import type { Env } from "./nodes.ts";

/** the pools of a user's token. A Meteora DLMM pair is none: nobody sees whether anything lies at its price. undefined = no pool is left */
export function marketOf(id: string, p: Pick<Policy, "sources" | "maxSpreadBps">, dexVol24hUsd = 0): MarketCfg | undefined {
  const of = p.sources.flatMap((s) => (s.kind === "pool" && PROGRAMS[s.dex] ? [s] : [])), quote = of.find((s) => s.quote)?.quote, leg = ({ dex, pool, baseMint, quoteMint, baseDecimals, quoteDecimals }: PoolLeg): PoolLeg => ({ dex, pool, baseMint, quoteMint, baseDecimals, quoteDecimals });
  return of.length ? { id, pools: of.map(leg), ...(quote ? { quote: leg(quote) } : {}), maxSpreadBps: p.maxSpreadBps, dexVol24hUsd } : undefined;
}

/** what is known of a volume counts for this long */
const KEEP_MS = 3 * 3_600_000, PAIRS = 30;
/** DexScreener's 24 h volume of these pools in USD, asked every few minutes. No answer: the last one for three hours, then nothing */
export class Volumes {
  private of = new Map<string, { usd: number; t: number }>();
  constructor(private env: Pick<Env, "now" | "fetch" | "log">, private url = "https://api.dexscreener.com") {}
  usd(pools: string[]): number { const t = this.env.now(); return pools.reduce((n, p) => { const x = this.of.get(p); return n + (x && t - x.t < KEEP_MS ? x.usd : 0); }, 0); }
  async read(pools: string[]): Promise<void> {
    for (let i = 0; i < pools.length; i += PAIRS) try {
      const r = await this.env.fetch(`${this.url}/latest/dex/pairs/solana/${pools.slice(i, i + PAIRS).join(",")}`, { signal: AbortSignal.timeout(8_000) }), j = r.ok ? ((await r.json()) as { pairs?: { pairAddress?: unknown; volume?: { h24?: unknown } }[] | null }) : undefined;
      if (!j) this.env.log("volume: no answer"); for (const x of j?.pairs ?? []) if (typeof x?.pairAddress === "string" && pools.includes(x.pairAddress) && typeof x.volume?.h24 === "number" && x.volume.h24 >= 0) this.of.set(x.pairAddress, { usd: x.volume.h24, t: this.env.now() });
    } catch { this.env.log("volume: no answer"); }
  }
}

/** a price in the feed's unit (unitExp -6: one token, in 1e-6 USD); undefined = it cannot be said in it */
export function toUnits(usd: number, unitExp: number): bigint | undefined { const x = Math.round(usd * 10 ** -unitExp); return Number.isSafeInteger(x) && x >= 1 && BigInt(x) <= MAX_PRICE ? BigInt(x) : undefined; }
