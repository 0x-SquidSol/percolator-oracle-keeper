/**
 * The most that may be open on one side of a market: so little that to push the token's pools costs more than it brings (pm-cost-0126, Pack A). Nothing else protects a token whose pools somebody can push.
 * It follows the LEAST depth of the last hour that holds whichever provider is struck out: it falls at once and rises by a tenth an hour, so money that is only there for a while makes no room. Not known: no room.
 */
import type { Env } from "./nodes.ts";
import type { MarketCfg, Says } from "./pools.ts";
import { strike } from "./strike.ts";

/** how often the depth is read */
export const ROOM_MS = 60_000;
export const MOST_USD = 20_000, DEPTH_SHARE = 0.0011, VOLUME_SHARE = 0.0005, FULL_FEE_BP = 25;
/** where the money is not real a market can always be tried out */
export const DEVNET_LEAST_USD = 200;
const HOUR = 3_600_000, RISE = 0.1, /** two providers read a moment apart */ NEAR = 1.05;

/** `depthUsd`: both sides of the pools, within a quarter of the price. `feeBp`: the lowest fee of them; more than 25 bp does not count for more */
export function capOf(depthUsd: number, feeBp: number, dexVol24hUsd: number): number {
  const n = DEPTH_SHARE * Math.min(1, feeBp / FULL_FEE_BP) * depthUsd + VOLUME_SHARE * dexVol24hUsd; return n > 0 && Number.isFinite(n) ? Math.min(MOST_USD, n) : 0;
}

/** a word on the depth counts for this long: a reading may fail once */
const WORD_MS = 2.2 * ROOM_MS;
interface Room {
  /** what may be open, and until when it has risen */ v: number; t: number; /** the least cap of each minute of the last hour */ low: [minute: number, cap: number][];
  /** of each provider the last word on what the depth allows, and when */ words: ({ cap: number; t: number } | null)[];
}
export class Rooms {
  private of = new Map<string, Room>();
  constructor(private env: Env, private devnet: boolean) {
    // what is not of this form is as if it were not there: the room starts from nothing
    const past = (x: unknown) => num(x) && x <= env.now(); try { const j = JSON.parse(env.store.get() ?? "{}") as Record<string, Room>; for (const [k, r] of Object.entries(j)) if (num(r?.v) && past(r.t) && Array.isArray(r.low) && r.low.every((x) => num(x?.[0]) && num(x[1])) && Array.isArray(r.words) && r.words.every((x) => !x || (num(x.cap) && past(x.t)))) this.of.set(k, { ...r, t: env.now() }); } catch { /* the same */ }
  }
  /** what one picture of provider i says of the depth */
  say(m: MarketCfg, i: number, s: Says | undefined): void {
    if (!s) return; const t = this.env.now(); let r = this.of.get(m.id); if (!r) this.of.set(m.id, (r = { v: 0, t, low: [], words: [] })); r.words[i] = { cap: capOf(s.depth, s.feeBp, m.dexVol24hUsd * s.share), t };
  }
  /** the most that holds whichever provider is struck out. `sure`: one that is wrong could not have made it so low alone */
  private cap(r: Room, ahead = 0): { cap: number; sure: boolean } | undefined {
    const said = [0, 1, 2].map((i) => { const x = r.words[i]; return x && this.env.now() + ahead - x.t < WORD_MS ? [x.cap] : []; }), s = strike(said); return s && { cap: s.hi, sure: s.lo <= s.hi * NEAR };
  }
  /** will it still be known when the depth is read again, or is one more provider needed? */
  sure(id: string): boolean { const r = this.of.get(id); return !!r && !!this.cap(r, ROOM_MS)?.sure; }
  /** its pools are others now */
  forget(id: string): void { this.of.delete(id); }
  /** once in ROOM_MS. Only a minute that is sure is remembered, and only in one it rises: by a tenth of what it may be, an hour */
  minute(ids: string[]): void {
    const t = this.env.now(), minute = Math.floor(t / ROOM_MS);
    for (const id of ids) {
      const r = this.of.get(id); if (!r) continue; const c = this.cap(r), since = Math.min(t - r.t, 2 * ROOM_MS); r.t = t; if (!c?.sure) continue;
      r.low = r.low.filter(([m]) => m > minute - 60); if (!r.low.length) r.v = 0; /* an hour of not knowing: from nothing again */ r.low.push([minute, c.cap]); const low = Math.min(...r.low.map(([, x]) => x)); r.v = Math.min(low, r.v + (RISE * low * since) / HOUR);
    }
    try { this.env.store.set(JSON.stringify(Object.fromEntries(this.of))); } catch { this.env.log("room: not written"); }
  }
  /** what holds NOW: a word that is too old by then has gone, whenever the last minute was worked out */
  room(id: string): number { const r = this.of.get(id), c = r && this.cap(r), v = c ? Math.min(r.v, c.cap) : 0; return this.devnet ? Math.max(DEVNET_LEAST_USD, v) : v; }
}
const num = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0;
