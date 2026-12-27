/** Health file written every tick (atomic tmp+rename; best effort), plus per-market counters. Read by v22-observability / alert rules. */
import * as fs from "node:fs";

export interface MarketHealth {
  market: string; feed: string; servable: boolean; lastReason: string | null;
  lastValue: { price: string; conf: string; pubTime: string; atSec: number } | null;
  lastLandedSlot: number | null; onchainPostSlot: string | null;
  skips: Record<string, number>; consecutiveFailures: number;
}
export interface HealthDoc {
  startedAt: string; at: string; pusher: string; keyIdx: number | null; dryRun: boolean; tickMs: number; ticks: number;
  payerLamports: number | null; payerLow: boolean; consecutiveTxFailures: number; txLanded: number; txFailed: number; /** the last error, and when that was: it stays when all is well again */ lastError: string; lastErrorAt: string | null;
  /** beats one after the other that could not read the chain, and when one last could */ consecutiveReadFailures: number; lastReadAt: string | null;
  /** seconds that the chain's clock is behind ours at the last read; negative = ahead; null = not read */ clockBehindSec: number | null;
  /** what the price package says of its providers and markets */ prices: unknown; /** who has a place, who waits for one, and is there room for a new token (user-feeds.ts, `places`) */ tokens: unknown; markets: Record<string, MarketHealth>;
}
export function writeHealth(file: string | undefined, doc: object): void {
  if (!file) return;
  try { fs.writeFileSync(file + ".tmp", JSON.stringify(doc)); fs.renameSync(file + ".tmp", file); } catch { /* health is best effort */ }
}
/** a robot that does not start says why in the file of its last run, whose time stays as it was: so whoever looks at the age sees it too */
export function stopped(file: string | undefined, why: string, say: string): void {
  let last = {}; try { last = JSON.parse(fs.readFileSync(file ?? "", "utf8")) as object; } catch { /* its first run */ } writeHealth(file, { ...last, stopped: why, lastError: say });
}
export const newMarketHealth = (market: string, feed: string): MarketHealth => ({
  market, feed, servable: false, lastReason: null, lastValue: null, lastLandedSlot: null, onchainPostSlot: null, skips: {}, consecutiveFailures: 0,
});
