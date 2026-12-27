/** Health file written every tick (atomic tmp+rename; best effort), plus per-market counters. Read by v22-observability / alert rules. */
import * as fs from "node:fs";

export interface MarketHealth {
  market: string; feed: string; servable: boolean; lastReason: string | null;
  lastValue: { price: string; conf: string; pubTime: string; atSec: number } | null;
  sourcesFresh: number; sourcesTotal: number;
  /** Jupiter has not answered for this token for so many seconds and its last price holds the pool's (value.ts QUIET_MAX_SEC); 0 = it answers */
  quietSec?: number;
  lastLandedSlot: number | null; onchainPostSlot: string | null;
  skips: Record<string, number>; consecutiveFailures: number;
}
export interface HealthDoc {
  startedAt: string; at: string; pusher: string; keyIdx: number | null; dryRun: boolean; tickMs: number; ticks: number;
  payerLamports: number | null; payerLow: boolean; consecutiveTxFailures: number; txLanded: number; txFailed: number; lastError: string;
  sourceKinds: Record<string, { ok: boolean; err?: string }>; markets: Record<string, MarketHealth>;
}
export function writeHealth(file: string | undefined, doc: HealthDoc): void {
  if (!file) return;
  try { fs.writeFileSync(file + ".tmp", JSON.stringify(doc)); fs.renameSync(file + ".tmp", file); } catch { /* health is best effort */ }
}
export const newMarketHealth = (market: string, feed: string): MarketHealth => ({
  market, feed, servable: false, lastReason: null, lastValue: null, sourcesFresh: 0, sourcesTotal: 0, lastLandedSlot: null, onchainPostSlot: null, skips: {}, consecutiveFailures: 0,
});
