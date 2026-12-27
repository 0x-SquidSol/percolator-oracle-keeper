/**
 * The only thing the corpus knows of src/lean/price/: the interface agreed with its builder on 26 Dec 2026 (NOTEs of pushers-1225 and price-corpus-1226).
 */
import type { PoolLeg } from "../../pushfeed/policy.ts";

export type { PoolLeg };
export interface Env {
  now(): number;
  sleep(ms: number): Promise<void>;
  fetch: typeof fetch;
  log(line: string): void;
  store: { get(): string | undefined; set(v: string): void };
}
export interface ProviderCfg { url: string; headers?: Record<string, string>; maxAccounts?: number; /** what the node may be asked a second */ callsPerSecond?: number }
export interface MarketCfg { id: string; pools: PoolLeg[]; quote?: PoolLeg; maxSpreadBps: number; dexVol24hUsd: number }
export interface Price { px: number; /** heads that name none are judged on the price alone: it must be one of the time from the arrival to the answer */ slot?: number }
export type Side = "long" | "short";
export interface Prices {
  robot(market: string, last: { px: number; atMs: number } | null): Promise<Price | null>;
  order(market: string, side: Side): Promise<Price | null>;
  room(market: string): number;
  health(): string;
  stop(): void;
}
export interface PriceCfg { providers: ProviderCfg[]; markets: MarketCfg[]; devnet: boolean }
export type CreatePrices = (env: Env, cfg: PriceCfg) => Prices;
