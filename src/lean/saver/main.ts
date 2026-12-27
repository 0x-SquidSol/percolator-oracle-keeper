/**
 * saver/main.ts — starts the saver, the helper or the outsider (LEAN_KEEPER). The guards about cluster, live and key are those of rewrite/main.ts, which comes here.
 *
 *   LEAN_RPC_URL, LEAN_RPC_FALLBACKS   its nodes, best three or more; each has a worker of its own (lanes.ts), none is used before it has shown the genesis hash of the cluster. Saver and helper have different ones: a node that one of them wears out must not stop the other
 *   LEAN_RPC_PER_MIN   requests a minute that it may make of each node over a longer time (default 60). It sets the pace, nothing else: docs/lean-saver.md says how many seats fit into it
 *   LEAN_KEYPAIR       a key of its own (saver, helper). LEAN_WATCH_KEYS: addresses whose SOL is watched (outsider)
 *   LEAN_HEALTH_FILE   saver, helper: facts about itself; outsider: its verdict
 */
import { Connection, PublicKey, type Keypair } from "@solana/web3.js";
import { writeHealthSnapshot } from "../../cross-cluster/health-file.ts";
import { parseFallbackUrls } from "../../rpc-failover.ts";
import { assertMainnetRpcUrl } from "../mainnet-guard.ts";
import { keeperSockets } from "../rpc.ts";
import type { RewriteConfig } from "../rewrite/config.js";
import { Lanes } from "./lanes.js";
import { realClock, type Nodes } from "./nodes.js";
import { Bench, Outsider } from "./outsider.js";
import { Purse } from "./purse.js";
import type { Pins } from "./reader.js";
import { Helper } from "./helper.js";
import { Saver, factsOf } from "./saver.js";

/** the three processes of the public launch */ export type Part = "saver" | "helper" | "outsider";
type Env = Readonly<Record<string, string | undefined>>;
const HANG_MS = 15_000;
/** a node that is only used once it has shown that it is on the right chain */
export function guarded(conn: Connection, genesis: string | null, log: (l: string) => void, name: string): Connection {
  let ok: Promise<void> | null = null; const sure = () => (ok ??= conn.getGenesisHash().then((g) => { if (genesis && g !== genesis) { log(`ALARM ${name} is on another chain: it is not used`); throw new Error("another chain"); } }).catch((e) => { if (!/another chain/.test(String(e?.message))) ok = null; throw e; }));
  return new Proxy(conn, { get: (c: any, k) => (typeof c[k] === "function" ? async (...a: any[]) => { await sure(); return c[k](...a); } : c[k]) });
}
export function nodesFrom(env: Env, cluster: string, genesis: string | null, log: (l: string) => void): Connection[] {
  const first = env.LEAN_RPC_URL?.trim(); if (!first) throw new Error("LEAN_RPC_URL is required"); if (cluster !== "local" && env.LEAN_RPC_FALLBACKS === undefined) throw new Error("LEAN_RPC_FALLBACKS is required (`off` for none): saver, helper and outsider share no node, so none is taken by itself"); const more = parseFallbackUrls(env.LEAN_RPC_FALLBACKS, []), same = (u: string) => { const x = new URL(u); return `${x.host}${x.pathname.replace(/\/+$/, "")}${x.search}`; }, urls = [first, ...more].filter((u, i, l) => l.findIndex((y) => same(y) === same(u)) === i);
  if (env.LEAN_RPC_FALLBACKS !== undefined && !more.length && !/^\s*(off|none)\s*$/.test(env.LEAN_RPC_FALLBACKS)) throw new Error("LEAN_RPC_FALLBACKS names no node (`off` for none)"); if (cluster === "mainnet") for (const u of urls) assertMainnetRpcUrl(u, "a node of the saver");
  const raw = cluster === "local" ? fetch : keeperSockets(env).fetch, one = (async (i: any, init: any) => (raw as typeof fetch)(i, { ...init, signal: AbortSignal.timeout(HANG_MS) })) as typeof fetch; log(`${urls.length} node(s)`);
  return urls.map((u, i) => guarded(new Connection(u, { commitment: "confirmed", disableRetryOnRateLimit: true, fetch: one }), genesis, log, `node ${i + 1}`));
}
export function pinsOf(cfg: RewriteConfig): Pins { const { percolator, dex, launcher, launcherCfgs, feedRelay, riskController } = cfg.pins; if (!launcher || !feedRelay || !riskController) throw new Error("the saver needs programs.launcher, programs.feed_relay and programs.risk_controller in the manifest"); return { percolator, dex, launcher, launcherCfgs, feedRelay, riskController }; }

export async function runSaver(a: { kind: Part; cfg: RewriteConfig; cluster: string; genesis: string | null; env: Env; live: boolean; payer: Keypair | null; sol: (name: string, def: number) => number; log: (l: string) => void }): Promise<void> {
  const { env, log, cfg } = a, list = nodesFrom(env, a.cluster, a.genesis, log), pins = pinsOf(cfg), ac = new AbortController(), clock = realClock; for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, () => { log(`${s}: stopping`); ac.abort(); });
  const keys = (env.LEAN_WATCH_KEYS ?? "").split(",").map((x) => x.trim()).filter(Boolean).map((x) => new PublicKey(x)), named = (i: number) => (l: string) => log(list.length > 1 ? `[${i + 1}] ${l}` : l);
  // (what a key pays above the lowest fee is one sum for the process: each worker has its part of it, and a new one goes on with that of the one before)
  const helps = a.kind === "helper", purses = (helps ? [0] : list).map((_, __, l) => new Purse(a.sol("LEAN_FEE_DAY_SOL", 1) / l.length, clock));
  const saver = a.kind === "outsider" ? null : new Lanes<Saver>({ nodes: list, clock, log, inTurn: helps, make: (nodes, i) => new (helps ? Helper : Saver)({ nodes, pins, payer: a.payer!, live: a.live, perMin: cfg.perMin, feeMost: cfg.feeMost, purse: purses[helps ? 0 : i], log: named(i) }) });
  const outsider = saver ? null : new Lanes<Outsider>({ nodes: list, clock, log, make: (nodes, i) => new Outsider({ nodes, pins, log: named(i), keys, warnLamports: a.sol("LEAN_PAYER_WARN_SOL", 0.5), critLamports: a.sol("LEAN_PAYER_CRIT_SOL", 0.1), dayLamports: a.sol("LEAN_PAYER_DAY_SOL", 2) }) }), bench = outsider && new Bench(() => outsider.is, () => clock.now());
  log(`${a.kind} "${cfg.name}" ${saver ? `${a.live ? "LIVE" : "DRY"}, key ${a.payer!.publicKey.toBase58()}, ${cfg.perMin} requests/min to a node` : `watches ${keys.length} key(s)`}: core ${pins.percolator.toBase58()} dex ${pins.dex.toBase58()} controller ${pins.riskController.toBase58()}`);
  const health = () => (saver ? { keeper: a.kind, mode: a.live ? "live" : "dry", ...factsOf(saver.is) } : { keeper: "outsider", ...bench!.verdict(), slot: Math.max(...outsider!.is.map((x) => x.slot)), markets: Math.max(...outsider!.is.map((x) => x.pools.size)), seats: Math.max(...outsider!.is.map((x) => x.rows.size)) }), file = env.LEAN_HEALTH_FILE?.trim();
  const timers = [setInterval(() => log(JSON.stringify(health()).slice(0, 1_500)), 60_000), ...(file ? [setInterval(() => void writeHealthSnapshot(async () => JSON.stringify(health()), file, "lean-keeper"), Number(env.LEAN_HEALTH_MS ?? 2_000))] : [])]; for (const t of timers) t.unref();
  // (told to stop, it ends at once: nothing that it knows is worth waiting for)
  try { await Promise.race([(saver ?? outsider)!.run(ac.signal), new Promise<void>((f) => ac.signal.addEventListener("abort", () => f()))]); } finally { for (const t of timers) clearInterval(t); } log("stopped");
}
