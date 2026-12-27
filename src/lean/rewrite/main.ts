/**
 * rewrite/main.ts — starts the keeper for the rewritten Core. `src/lean-keeper.ts` comes here when the manifest says `coreRules: "rewrite-v1"`.
 *
 *   LEAN_MANIFEST or LEAN_STACK_MANIFEST   the public stack manifest. It is only read at start: launched markets are found on chain, not in a file
 *   LEAN_CLUSTER, LEAN_RPC_URL, LEAN_RPC_FALLBACKS, LEAN_KEYPAIR, LEAN_HEALTH_FILE, LEAN_HEALTH_MS, LEAN_INFLIGHT_FILE, LEAN_PAYER_WARN_SOL, LEAN_PAYER_CRIT_SOL   as for the other keeper
 *   LEAN_WS_URL   websocket that tells when a price changes: default the public one on devnet, that of LEAN_RPC_URL elsewhere; `off` = the rounds find the prices
 *   LEAN_KEEPER   `saver` = the process that keeps the pools' money, `helper` = everything that can wait, `outsider` = the one that says whether they do it: the three of the public launch (../saver, docs/lean-saver.md). `full` or nothing = keeper.ts, which also takes over between users
 *   the rest: rewrite/config.ts
 * Order at start, as before: mode and cluster guards, then the genesis hash of the RPC, then the key file. It signs only with --live (or LEAN_LIVE=1 off mainnet) and never under the dry-run switch.
 */
import { Connection } from "@solana/web3.js";
import { writeHealthSnapshot } from "../../cross-cluster/health-file.ts";
import { GENESIS_HASH, rpcFailoverHealth } from "../../rpc-failover.ts";
import { parseLeanCluster } from "../config.ts";
import { inflightJournalFile } from "../liquidation.ts";
import { leanLiveDecision } from "../live-switch.ts";
import { assertMainnetRun, assertManifestForCluster, loadKeypairFile, resolveLive } from "../mainnet-guard.ts";
import { assertBootCluster, buildLeanRpc, retryTransient } from "../rpc.ts";
import { loadRewriteConfig } from "./config.js";
import { Keeper } from "./keeper.js";
import { runSaver, type Part } from "../saver/main.js";

type Env = Readonly<Record<string, string | undefined>>;
const sol = (env: Env, name: string, def: number): number => { const raw = env[name]?.trim(); if (!raw) return def * 1e9; const v = Number(raw); if (!Number.isFinite(v) || v < 0 || v > 1e5) throw new Error(`${name} must be a number of SOL, got "${raw}"`); return Math.round(v * 1e9); };

/** where price changes are told; null = nowhere. On mainnet only an encrypted one (or our own machine) */
export function watchUrl(env: Env, cluster: string): string | null {
  const raw = env.LEAN_WS_URL?.trim(); if (raw && /^(off|none|0)$/i.test(raw)) return null; if (!raw) return cluster === "devnet" ? "wss://api.devnet.solana.com" : cluster === "local" ? "" : (env.LEAN_RPC_URL ?? "").trim().replace(/^http/, "ws") || null;
  if (!/^wss?:\/\//.test(raw)) throw new Error("LEAN_WS_URL must start with wss:// or ws://"); if (cluster === "mainnet" && !/^wss:\/\//.test(raw) && !/^ws:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(raw)) throw new Error("LEAN_WS_URL must be wss:// on mainnet"); return raw;
}

/** web3.js opens a refused websocket again every second, for ever, and the refusals count against our address: here the pause doubles, up to a minute, until it opens */
export function patient(conn: Connection): Connection {
  const ws = (conn as any)._rpcWebSocket, first = 1_000; if (typeof ws?.on !== "function") return conn; let ms = first; const set = (x: number) => { ms = ws.reconnect_interval = x; };
  ws.on("error", () => set(Math.min(60_000, ms * 2))); ws.on("open", () => set(first)); return conn;
}

/** which process */
export function whichKeeper(env: Env): "full" | Part { const x = env.LEAN_KEEPER?.trim() || "full"; if (x !== "full" && x !== "saver" && x !== "helper" && x !== "outsider") throw new Error(`LEAN_KEEPER must be "saver", "helper", "outsider" or "full", got "${x}"${x === "launch" ? ": the launch keeper is two processes now, docs/lean-saver.md" : ""}`); return x; }

export async function runRewrite(manifest: any, env: Env, argv: readonly string[], log: (l: string) => void, setMainnetUrls: (u: string[]) => void): Promise<void> {
  const need = (name: string): string => { const v = env[name]?.trim(); if (!v) throw new Error(`${name} is required`); return v; };
  const kind = whichKeeper(env), cfg = loadRewriteConfig(manifest, env), cluster = parseLeanCluster(env.LEAN_CLUSTER, manifest.network ?? manifest.cluster);
  const { live: asked, ignoredLiveEnv } = resolveLive(cluster, argv, env), mode = leanLiveDecision(env, argv, asked), live = mode.live; for (const w of mode.warnings) log(w);
  log(`rewrite keeper mode: ${mode.notice}`); if (ignoredLiveEnv) log("WARNING LEAN_LIVE=1 is ignored on mainnet: the keeper signs only with the --live argument (staying DRY)");
  if (cluster === "mainnet") setMainnetUrls([env.LEAN_RPC_URL ?? "", ...(env.LEAN_RPC_FALLBACKS ?? "").split(",").map((u) => u.trim())].filter((u) => u && u !== "off" && u !== "none"));
  assertMainnetRun(cluster, env, live); const check = assertManifestForCluster(cluster, manifest, "the manifest");
  if (kind !== "full") return runSaver({ kind, cfg, cluster, genesis: check.genesis ?? (cluster === "local" ? null : GENESIS_HASH[cluster]), env, live, log, sol: (name, def) => sol(env, name, def), payer: kind !== "outsider" ? loadKeypairFile(need("LEAN_KEYPAIR"), { cluster, what: "LEAN_KEYPAIR", warn: log }) : null });
  const journal = inflightJournalFile(env, live), rpc = await buildLeanRpc({ cluster, primary: need("LEAN_RPC_URL"), env, log });
  await retryTransient(() => assertBootCluster(rpc, cluster, check.genesis), { log, what: "genesis check" });
  const payer = loadKeypairFile(need("LEAN_KEYPAIR"), { cluster, what: "LEAN_KEYPAIR", warn: log }), k = (x: { toBase58(): string } | null) => x?.toBase58() ?? "-";
  log(`rewrite keeper "${cfg.name}" (${kind}) ${live ? "LIVE" : "DRY"} on ${cluster}: core ${k(cfg.pins.percolator)} dex ${k(cfg.pins.dex)} launcher ${k(cfg.pins.launcher)} (${cfg.pins.launcherCfgs.length} cfg) relay ${k(cfg.pins.feedRelay)} controller ${k(cfg.pins.riskController)} markets ${cfg.pins.official.map((o) => o.symbol).join(",") || "none"} takeover portfolios ${cfg.takers.length} and ${cfg.userTakers.length} for users' markets, signer ${payer.publicKey.toBase58()} budget ${cfg.perMin}/min`);
  if (cfg.takers.length && cfg.takers.length < 2 * cfg.pins.official.length) log(`${cfg.takers.length} takeover portfolios for ${cfg.pins.official.length} markets of our own: with fewer than ${2 * cfg.pins.official.length} (one for each side of each) a pause of one market can stop takeovers in another`);
  const on = cluster !== "local", ws = watchUrl(env, cluster), watch = ws === null ? null : patient(new Connection(need("LEAN_RPC_URL"), { commitment: "processed", ...(ws ? { wsEndpoint: ws } : {}) }));
  const o = { cfg, conn: rpc.conn, watch, payer, live, log, warnLamports: sol(env, "LEAN_PAYER_WARN_SOL", on ? 0.5 : 0), critLamports: sol(env, "LEAN_PAYER_CRIT_SOL", on ? 0.1 : 0) }, keeper = new Keeper({ ...o, journal: live ? journal ?? null : null });
  const ac = new AbortController(); for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => { log(`${sig}: stopping`); ac.abort(); });
  const json = async () => JSON.stringify({ ...keeper.health(), rpcHealth: rpcFailoverHealth().fields }), file = env.LEAN_HEALTH_FILE?.trim(), timers: NodeJS.Timeout[] = [];
  let saidMs = -Infinity; if (file) timers.push(setInterval(() => { void writeHealthSnapshot(json, file, "lean-keeper").then((ok) => { if (ok || performance.now() - saidMs < 60_000) return; saidMs = performance.now(); log(`WARNING the health file can not be written, what stands in it is old: ${file}`); }); }, Number(env.LEAN_HEALTH_MS ?? 2_000)));
  timers.push(setInterval(() => { const h = keeper.health() as any; log(`health code ${h.code}${h.reasons.length ? ` (${h.reasons.join("; ").slice(0, 400)})` : ""} | ${h.markets.served} markets, ${h.markets.withPositions} with positions, ${h.seats?.known ?? h.positions.portfolios} portfolios | cranks ${h.cranks.items} in ${h.cranks.sent} tx (${h.cranks.refused} refused) | ${h.seats ? `closed ${h.seats.closed} broke, ${h.seats.belowMargin} below their margin, ${h.seats.broke} broke now` : `takeovers ${h.takeovers.landed}/${h.takeovers.sent} closed ${h.positions.liquidations}`} | ${h.rpc.perMinute} requests/min, budget ${Math.round(h.rpc.fill * 100)}%`); }, 60_000));
  for (const t of timers) t.unref?.();
  try { await keeper.run(ac.signal); } finally { for (const t of timers) clearInterval(t); if (file) await writeHealthSnapshot(json, file, "lean-keeper"); }
  log("stopped");
}
