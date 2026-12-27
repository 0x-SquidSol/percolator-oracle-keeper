/**
 * Per-host source cache shared by every pusher process on one machine (opt-in: PFP_SOURCE_CACHE_DIR). Six pushers reading the same keyless
 * CoinGecko / Jupiter would otherwise call each source six times as often and trip its per-IP limit. One small JSON file per sourceId:
 *   { v, id, quote?: {price, time}, quoteAtMs?, err?, errAtMs? }
 * `quote` is the last good read with the SOURCE's own `time` untouched (so `maxAgeSec` is judged exactly as without the cache); `quoteAtMs` is when it was
 * fetched (this host's clock; all readers share it) and only decides whether another fetch is due. `err` is the last failure: a rate limit (HTTP 429) is kept
 * so every process backs off together, and the old quote (if any) keeps being served while it ages out.
 * Writes are atomic (temp file + rename); a torn or foreign file reads as a miss. The cache never throws: any file problem = behave as if uncached.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { RawQuote } from "./types.ts";

/** after an HTTP 429 a source is left alone this long, in every process */
export const CACHE_RATE_LIMIT_BACKOFF_MS = 10_000;
/** when the refusal says when the window opens again: from half a second after that, never later than the wait above */
export const backoffMs = (err: string, errAtMs: number): number => { const at = Number(/HTTP 429 reset=(\d+)/.exec(err)?.[1] ?? NaN) * 1_000 + 500 - errAtMs; return at > 0 && at < CACHE_RATE_LIMIT_BACKOFF_MS ? at : CACHE_RATE_LIMIT_BACKOFF_MS; };
/** the service answered and has no price for this token: its old price is no longer kept */
export const NO_PRICE = /no price for mint/;
/** any other failure (timeout, 5xx, "no price") is shared for at most this long, so a flapping source is not retried by all six processes in the same tick */
export const CACHE_ERROR_TTL_MS = 2_000;

export interface CacheEntry { v: 1; id: string; quote?: RawQuote; quoteAtMs?: number; err?: string; errAtMs?: number }
const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

export class SourceCache {
  private warned = new Set<string>();
  constructor(readonly dir: string, private log: (l: string) => void = () => {}) {
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { this.warn("mkdir", e); }
  }
  private warn(what: string, e: unknown) {
    const line = `PFP SOURCECACHE ${what} err=${String((e as Error)?.message ?? e).split("\n")[0]!.slice(0, 100)}`;
    if (!this.warned.has(what)) { this.warned.add(what); this.log(line); } // once per kind of problem
  }
  fileOf(id: string): string { return path.join(this.dir, `${createHash("sha256").update(id).digest("hex").slice(0, 32)}.json`); }

  read(id: string): CacheEntry | null {
    let raw: string;
    try { raw = fs.readFileSync(this.fileOf(id), "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") this.warn("read", e); return null; }
    try {
      const j = JSON.parse(raw) as CacheEntry;
      if (j?.v !== 1 || j.id !== id) return null;
      const q = j.quote;
      const quoteOk = !q || (isNum(q.price) && q.price > 0 && isNum(q.time) && isNum(j.quoteAtMs));
      const errOk = j.err === undefined || (typeof j.err === "string" && isNum(j.errAtMs));
      return quoteOk && errOk ? j : null;
    } catch { return null; }
  }

  /**
   * What to use now without fetching: a quote, an Error, or null = this process should fetch.
   *  - the last failure was an HTTP 429 less than CACHE_RATE_LIMIT_BACKOFF_MS ago: no fetch (every process backs off together)
   *  - any other failure less than min(intervalMs, CACHE_ERROR_TTL_MS) ago: no fetch either
   *    (both serve the last good quote when there is one: it keeps its own time and is dropped at its maxAgeSec; else the error)
   *  - no failure recorded and the quote was fetched less than `intervalMs` ago: the quote
   * A clock that stepped backwards makes an entry look expired, never fresh.
   */
  lookup(id: string, intervalMs: number, now: number): RawQuote | Error | null {
    const e = this.read(id);
    if (!e) return null;
    const age = (t: number | undefined) => { const a = t === undefined ? Infinity : now - t; return a >= 0 ? a : Infinity; };
    if (e.err !== undefined) {
      const hold = /HTTP 429/.test(e.err) ? backoffMs(e.err, e.errAtMs!) : Math.min(intervalMs, CACHE_ERROR_TTL_MS);
      return age(e.errAtMs) < hold ? (e.quote ?? new Error(e.err)) : null;
    }
    return e.quote && age(e.quoteAtMs) < intervalMs ? e.quote : null;
  }

  /** record one fetch result; an error keeps the previous good quote next to it */
  store(id: string, v: RawQuote | Error, now: number): void {
    try {
      const prev = this.read(id);
      const next: CacheEntry = v instanceof Error
        ? { v: 1, id, ...(prev?.quote && !NO_PRICE.test(v.message) ? { quote: prev.quote, quoteAtMs: prev.quoteAtMs! } : {}), err: v.message.slice(0, 200), errAtMs: now }
        : { v: 1, id, quote: { price: v.price, time: v.time }, quoteAtMs: now };
      const f = this.fileOf(id), tmp = `${f}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
      try { fs.renameSync(tmp, f); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
    } catch (e) { this.warn("write", e); }
  }
}
