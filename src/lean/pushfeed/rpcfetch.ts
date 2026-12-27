/** The pusher's RPC connections: a keep-alive socket pool (the free devnet RPC meters NEW connections) under the repo's per-method pacer (it meters each method per IP). */
import { errText } from "./log.ts";
import type * as https from "node:https";
import { Connection } from "@solana/web3.js";
import { createKeepAliveFetch } from "../keepalive-fetch.ts";
import { createPacer } from "../rpc-pacer.ts";

/**
 * `share` = the fraction of the published per-method quota this process may use; several pushers share one IP, so the default is small.
 * One Connection (= one keep-alive agent + one pacer) per URL for the life of the factory: every RPC call of the process (reads, blockhash, send, LUT, balance,
 * the genesis check at start and before an endpoint switch) rides the same few sockets. A fresh Connection per call would open (and leak) a new TCP connection each time,
 * and the free endpoints meter new connections.
 */
export function makeConnectionFactory(o: { share: number; log: (l: string) => void; /** test seam: https.Agent options (a self-signed CA) */ agentOpts?: https.AgentOptions }): (url: string) => Connection {
  const byUrl = new Map<string, Connection>();
  return (url) => {
    const have = byUrl.get(url);
    if (have) return have;
    const ka = createKeepAliveFetch({ maxSockets: 3, ...(o.agentOpts ? { agentOpts: o.agentOpts } : {}) });
    // connRateBackoff: a "Connection rate limits exceeded" 429 closes the socket, so retrying at once only opens another connection into the same limiter: hold off instead
    const pacer = createPacer(ka.fetch, { share: o.share, log: o.log, connRateBackoff: true });
    // disableRetryOnRateLimit: web3.js would otherwise sleep inside a call for up to 7 s on a 429 and stall the tick; the next tick is the retry
    const c = new Connection(url, { commitment: "confirmed", disableRetryOnRateLimit: true, fetch: pacer.fetch as never });
    byUrl.set(url, c);
    return c;
  };
}

/** a rate limit / network blip: retried at start-up; anything else (a refusal) is final */
export const isTransient = (e: unknown): boolean => /429|rate limit|fetch failed|ECONN|ETIMEDOUT|timed out|socket|network|failed to get recent blockhash/i.test(String((e as Error)?.message ?? e));
export async function retryTransient<T>(what: string, f: () => Promise<T>, o: { attempts?: number; sleep?: (ms: number) => Promise<void>; log?: (l: string) => void } = {}): Promise<T> {
  const attempts = o.attempts ?? 8, sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let a = 1; ; a++) {
    try { return await f(); } catch (e) {
      if (a >= attempts || !isTransient(e)) throw e;
      o.log?.(`PFP RETRY step=${what} attempt=${a} err=${errText(e)}`);
      await sleep(Math.min(1000 * a, 8000));
    }
  }
}
