import type { Policy, SourceSpec } from "../policy.ts";

/** USD price and the unix-second time of the data. `liquidityUsd` = what the quote-side vault of a pool is worth (read only for reqs under the floor). */
export interface RawQuote { price: number; time: number; liquidityUsd?: number }
export interface SourceCtx {
  fetchFn: typeof fetch; nowMs: () => number; timeoutMs: number;
  /** key values are never logged; they travel in headers only */
  hermes: { url: string; key?: string };
  jupiter: { url: string; key?: string };
  coingecko: { url: string; key?: string; plan: "demo" | "pro" };
  pool?: import("./pool.ts").PoolReader;
  allowFixed: boolean;
}
/** `floor`: a user-token policy reads this pool source, so its quote-side liquidity is wanted too */
export interface Req<S extends SourceSpec = SourceSpec> { id: string; spec: S; floor?: boolean }
/** One call per kind per tick for all its requests. Per-request failures are returned as Errors; a thrown error fails the whole kind (and only that kind). */
export type Fetcher<K extends SourceSpec["kind"]> = (reqs: Req<Extract<SourceSpec, { kind: K }>>[], ctx: SourceCtx) => Promise<Map<string, RawQuote | Error>>;
export type { Policy, SourceSpec };

export async function getJson(ctx: SourceCtx, url: string, headers: Record<string, string> = {}): Promise<unknown> {
  let res: Response;
  try { res = await ctx.fetchFn(url, { headers: { Accept: "application/json", ...headers }, signal: AbortSignal.timeout(ctx.timeoutMs) }); }
  catch (e) { throw new Error(`request failed: ${(e as Error)?.name === "TimeoutError" ? "timeout" : (e as Error)?.message ?? e}`); }
  // Jupiter says when its window opens again (unix seconds): asking right then costs one call, a fixed wait costs the price
  if (!res.ok) { const at = res.status === 429 ? Number(res.headers?.get?.("x-ratelimit-reset") ?? NaN) : NaN; throw new Error(`HTTP ${res.status}${Number.isSafeInteger(at) ? ` reset=${at}` : ""}`); }
  try { return await res.json(); } catch { throw new Error("response is not JSON"); }
}
