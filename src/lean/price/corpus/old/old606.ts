/**
 * #606 (05b6d65f): the robots' value of a market, driven as price-age.test.ts of that head drives it: SourceHub over the pool nodes and Jupiter, computeValue, isDue.
 */
import { Keypair } from "@solana/web3.js";
import type { Impl, Sim } from "../sim.ts";
import type { Env, PriceCfg } from "../types.ts";
import { connection, oldModule } from "./common.ts";

async function load() {
  const [sources, pool, nodes, value, policy] = await Promise.all(["pushfeed/sources/index.ts", "pushfeed/sources/pool.ts", "pushfeed/sources/pool-nodes.ts", "pushfeed/value.ts", "pushfeed/policy.ts"].map(oldModule));
  const [log, config] = await Promise.all(["pushfeed/log.ts", "pushfeed/config.ts"].map(oldModule));
  return (given: Env, cfg: PriceCfg): Impl => {
    // the masking of its entrypoint: what it logs goes through it
    const { mask, addSecret } = log.makeMasker();
    cfg.providers.flatMap((p) => [p.url, ...Object.values(p.headers ?? {})]).forEach((u) => config.urlSecrets(u).forEach(addSecret));
    cfg.providers.flatMap((p) => Object.values(p.headers ?? {})).forEach(addSecret);
    const env: Env = { ...given, log: (l) => given.log(mask(l)) };
    const conn = nodes.firstOf(cfg.providers.map((p) => ({ ...connection(env, p), ...(p.maxAccounts ? { most: p.maxAccounts } : {}) })), { now: env.now, log: env.log });
    const hub = new sources.SourceHub({ fetchFn: env.fetch, nowMs: env.now, timeoutMs: 4_000, hermes: { url: "https://h.test" }, jupiter: { url: "https://jup.test" }, coingecko: { url: "https://cg.test", plan: "demo" }, allowFixed: false, pool: new pool.PoolReader(conn, env.now) });
    const policies = new Map(cfg.markets.map((m) => [m.id, policy.loadPolicy({ market: m.id, feed: Keypair.generate().publicKey.toBase58(), class: "longtail", unitExp: -9, maxSpreadBps: m.maxSpreadBps, minSources: 2, moveBps: 40, heartbeatSec: 8,
      sources: [...m.pools.map((l) => ({ kind: "pool", twapSec: 20, maxAgeSec: 15, ...l, ...(m.quote ? { quote: m.quote } : {}) })), { kind: "jupiter-v3", mint: m.pools[0]!.baseMint, maxAgeSec: 15 }],
      token: { mint: m.pools[0]!.baseMint, symbol: m.id, tier: "thin", flags: [] } }).policy]));
    let at = -1, round: Promise<any> | undefined;
    const fetchAll = () => { if (env.now() !== at) { at = env.now(); round = hub.fetch([...policies.values()]); } return round!; };
    const last = new Map<string, { price: bigint; atSec: number; pubTime: bigint }>();
    return {
      supports: ["robot"],
      async robot(id) {
        const p = policies.get(id)!, { obs } = await fetchAll(), now = Math.floor(env.now() / 1000), was = last.get(id);
        const v = value.computeValue(p, obs.get(id) ?? [], now, { confCapBps: 50n, maxAgeSecs: 30n, ...(was ? { storedPubTime: was.pubTime } : {}) });
        if (!v.ok) { env.log(`${id} ${v.reason} ${v.detail}`); return null; }
        if (value.isDue(p, v.price, was, now).due) last.set(id, { price: v.price, atSec: now, pubTime: v.pubTime });
        return { px: Number(v.price) / 1e9, slot: -1 };
      },
      async order() { return null; },
      room: () => NaN,
      health: () => "",
      stop: () => {},
    };
  };
}
const made = await load();
export const create = (env: Env, cfg: PriceCfg, _sim: Sim): Impl => made(env, cfg);
