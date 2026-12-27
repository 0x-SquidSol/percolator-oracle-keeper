/** SourceHub: fetch every distinct source once per tick (one batched call per kind), independently: one failing kind or source never fails the others. */
import { sourceId, type Policy, type SourceSpec } from "../policy.ts";
import type { Obs } from "../value.ts";
import { coingecko } from "./coingecko.ts";
import { fixed } from "./fixed.ts";
import { jupiterV3 } from "./jupiter.ts";
import { poolSource } from "./pool.ts";
import { pythHermes } from "./pyth-hermes.ts";
import { backoffMs, NO_PRICE, type SourceCache } from "./cache.ts";
import type { Fetcher, RawQuote, Req, SourceCtx } from "./types.ts";

export type Kind = SourceSpec["kind"];
/** a pool source of a user-token policy whose quote side holds less than this is dropped: a price one person can set is worse than none */
export const LIQUIDITY_FLOOR_USD = 5_000;
const FETCHERS: Record<Kind, Fetcher<any>> = { "pyth-hermes": pythHermes, "jupiter-v3": jupiterV3, coingecko, pool: poolSource, fixed };
/** Don't call a kind more often than this: Jupiter keyless allows 0.5 RPS per IP (several pusher processes may share one), CoinGecko's free data moves every 30-60 s, the pool reads share a free RPC (a 20 s TWAP needs a sample every few seconds, not every tick). A reused quote keeps its own time, so it ages and is dropped at its maxAgeSec. */
export const DEFAULT_MIN_INTERVAL_MS: Record<Kind, number> = { "pyth-hermes": 1_000, "jupiter-v3": 4_000, coingecko: 10_000, pool: 3_000, fixed: 0 };

export const RATE_LIMIT_BACKOFF_MS = 10_000;
/** the kinds that call a keyless HTTP API shared by every pusher on the host: they go through the file cache when one is configured (pool reads keep per-process TWAP samples; fixed is local) */
export const SHARED_CACHE_KINDS: ReadonlySet<Kind> = new Set<Kind>(["pyth-hermes", "jupiter-v3", "coingecko"]);
export interface KindStatus { ok: boolean; err?: string; requests: number }
export interface HubResult { obs: Map<string, Obs[]>; kinds: Map<Kind, KindStatus> }

export class SourceHub {
  private cache = new Map<Kind, { atMs: number; ids: string; results: Map<string, RawQuote | Error> }>();
  /** after an HTTP 429 a kind is left alone for this long (quotes already read keep ageing and are dropped at their maxAgeSec) */
  private backoffUntil = new Map<Kind, number>();
  /** Jupiter's last price per token, however it failed since: value.ts lets it hold a pool's price for some minutes, by its own age */
  private lastJup = new Map<string, RawQuote>();
  private kept(id: string, v: RawQuote | Error): RawQuote | Error {
    if (!(v instanceof Error)) { this.lastJup.set(id, v); return v; }
    if (NO_PRICE.test(v.message)) { this.lastJup.delete(id); return v; }
    const file = this.fileCache?.read(id)?.quote, own = this.lastJup.get(id); return (file && own ? (own.time > file.time ? own : file) : file ?? own) ?? v;
  }
  /** `fileCache` (opt-in, PFP_SOURCE_CACHE_DIR): a per-host cache shared with the other pusher processes; unset = every process fetches on its own */
  constructor(private ctx: SourceCtx, private minIntervalMs: Record<Kind, number> = DEFAULT_MIN_INTERVAL_MS, private kindTimeoutMs = 8_000, private fileCache?: SourceCache) {}

  /** Through the shared cache: sources with a usable entry are not fetched; the rest go out in ONE call per kind and every result (error too) is stored. */
  private async fetchShared(kind: Kind, reqs: Req[]): Promise<Map<string, RawQuote | Error>> {
    const fc = this.fileCache!, out = new Map<string, RawQuote | Error>(), stale: Req[] = [];
    for (const r of reqs) { const hit = fc.lookup(r.id, this.minIntervalMs[kind], this.ctx.nowMs()); if (hit) out.set(r.id, hit); else stale.push(r); }
    if (!stale.length) return out;
    let got: Map<string, RawQuote | Error>, thrown: Error | undefined;
    try { got = await FETCHERS[kind](stale, this.ctx); }
    catch (e) { thrown = e instanceof Error ? e : new Error(String(e)); got = new Map(stale.map((r) => [r.id, thrown!])); }
    const t = this.ctx.nowMs();
    for (const r of stale) {
      const v = got.get(r.id) ?? new Error("no result");
      fc.store(r.id, v, t);
      // a rate-limited source keeps serving its last good quote (it ages out by itself), like the in-process path
      out.set(r.id, v instanceof Error && /HTTP 429/.test(v.message) ? fc.lookup(r.id, this.minIntervalMs[kind], t) ?? v : v);
    }
    if (thrown && stale.length === reqs.length) throw thrown;
    return out;
  }

  async fetch(policies: Policy[]): Promise<HubResult> {
    const byKind = new Map<Kind, Map<string, Req>>();
    for (const p of policies) for (const s of p.sources) {
      const m = byKind.get(s.kind) ?? new Map<string, Req>();
      const floor = s.kind === "pool" && (!!p.token || !!m.get(sourceId(s))?.floor);
      m.set(sourceId(s), { id: sourceId(s), spec: s, ...(floor ? { floor } : {}) }); byKind.set(s.kind, m);
    }
    const results = new Map<string, RawQuote | Error>(), kinds = new Map<Kind, KindStatus>();
    await Promise.all([...byKind].map(async ([kind, reqMap]) => {
      const reqs = [...reqMap.values()], ids = reqs.map((r) => (r.floor ? `${r.id}+floor` : r.id)).sort().join("|"), now = this.ctx.nowMs();
      const c = this.cache.get(kind);
      let got: Map<string, RawQuote | Error>, failed: Error | undefined;
      const backoff = (this.backoffUntil.get(kind) ?? 0) > now, resting = kind === "pool" && !!this.ctx.pool?.resting;
      if (this.fileCache && SHARED_CACHE_KINDS.has(kind)) {
        // the file cache carries the pacing and the 429 back-off for the whole host, so the in-process copies are bypassed
        let timer: NodeJS.Timeout | undefined;
        try {
          got = await Promise.race([
            this.fetchShared(kind, reqs),
            new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`${kind}: timed out`)), this.kindTimeoutMs); }),
          ]);
        } catch (e) { const err = e instanceof Error ? e : new Error(String(e)); got = new Map(reqs.map((r) => [r.id, err])); }
        finally { clearTimeout(timer); }
      } else if (c && c.ids === ids && (now - c.atMs < this.minIntervalMs[kind] || backoff || resting)) got = c.results;
      // the set of sources changed (a feed added): those already known keep their last quote, so a new feed never blanks the others
      else if (backoff || resting) got = new Map(reqs.map((r) => [r.id, c?.results.get(r.id) ?? new Error(backoff ? `${kind}: backing off after HTTP 429` : `${kind}: waiting for the next read`)]));
      else {
        try {
          let timer: NodeJS.Timeout | undefined;
          got = await Promise.race([
            FETCHERS[kind](reqs, this.ctx),
            new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`${kind}: timed out`)), this.kindTimeoutMs); }),
          ]).finally(() => clearTimeout(timer));
          if ([...got.values()].some((v) => v instanceof Error && /HTTP 429/.test(v.message))) {
            const e = [...got.values()].find((v): v is Error => v instanceof Error && /HTTP 429/.test(v.message))!; this.backoffUntil.set(kind, now + backoffMs(e.message, now));
            // keep serving the last good quotes; they age out on their own
            if (c) got = new Map(reqs.map((r) => { const v = got.get(r.id), old = c.results.get(r.id); return [r.id, old && (!v || (v instanceof Error && /HTTP 429/.test(v.message))) ? old : v ?? new Error("no result")]; }));
          } else this.cache.set(kind, { atMs: now, ids, results: got });
        } catch (e) {
          const err = e instanceof Error ? e : new Error(String(e));
          failed = err;
          // a pool round that failed as a whole: the last readings stand and age, as they do when one of several calls fails
          const old = (id: string) => { const v = kind === "pool" ? c?.results.get(id) : undefined; return v instanceof Error ? undefined : v; };
          got = new Map(reqs.map((r) => [r.id, old(r.id) ?? err]));
          if (/429/.test(err.message)) this.backoffUntil.set(kind, now + RATE_LIMIT_BACKOFF_MS);
          else if (kind !== "pool") this.cache.delete(kind);
        }
      }
      let bad = failed;
      for (const r of reqs) { const v = got.get(r.id) ?? new Error("no result"); results.set(r.id, kind === "jupiter-v3" ? this.kept(r.id, v) : v); if (v instanceof Error) bad ??= v; }
      kinds.set(kind, { ok: !bad, ...(bad ? { err: bad.message } : {}), requests: reqs.length });
    }));
    const obs = new Map<string, Obs[]>();
    for (const p of policies) {
      obs.set(p.market, p.sources.map((s) => {
        const v = results.get(sourceId(s));
        const base = { kind: s.kind, id: sourceId(s), maxAgeSec: s.maxAgeSec };
        if (!v || v instanceof Error) return { ...base, err: v?.message ?? "no result" };
        // fail closed: an unknown liquidity is below the floor. Judged per policy: the same pool may also serve a file policy, which has no floor
        if (p.token && s.kind === "pool" && !(v.liquidityUsd! >= LIQUIDITY_FLOOR_USD)) return { ...base, err: `below the liquidity floor: quote side $${Math.round(v.liquidityUsd ?? 0)} < $${LIQUIDITY_FLOOR_USD}` };
        return { ...base, price: v.price, time: v.time };
      }));
    }
    return { obs, kinds };
  }
}
export { PoolReader } from "./pool.ts";
export type { SourceCtx } from "./types.ts";
