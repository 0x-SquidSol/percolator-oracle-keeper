/**
 * lean-keeper.ts — entry point of the Lean keeper (Toly's Lean Core + oracle_adapter on devnet / local simnet).
 * A separate process from the v2.2 cross-cluster keeper: it shares its RPC failover, health file and alerting helpers,
 * and nothing of its wrapper-specific crank path.
 *
 *   pnpm lean-keeper [--live]          default is DRY: every transaction is simulated, nothing is signed or sent
 *                                      DRY_RUN / KEEPER_DRY_RUN / --dry-run (the shared switch, src/dry-run-switch.ts) win over --live and LEAN_LIVE=1
 *
 * Env (see src/lean/config.ts, src/lean/rpc.ts):
 *   LEAN_MANIFEST (required)  LEAN_CLUSTER  LEAN_SYMBOLS  LEAN_PRICE_SOURCE=pyth|mock  LEAN_TARGETS_FILE (mock)
 *   LEAN_RPC_URL (required)   LEAN_RPC_FALLBACKS  LEAN_KEYPAIR (required: liquidator / fee payer / takeover owner)
 *   LEAN_FEED_KEYPAIR (mock: signs the mock_pyth write; default LEAN_KEYPAIR)  LEAN_LOCAL_ADMIN_RPC (local mock: cheatcode URL)
 *   LEAN_RC_FILE (RiskController v8 markets: {"program","markets":[{"name","cfg"}]}; LEAN_ROLE=rc runs only that loop; LEAN_RC_CRANK_MS, LEAN_RC_SYNC_MS, LEAN_RC_POLL_MS),
 *   LEAN_RELAY_FILE (FeedRelay mode-1 markets: {"program","markets":[{"name","symbol","cfg","market"}]}; LEAN_RELAY_POLL_MS, LEAN_RELAY_FUND_MS, LEAN_RELAY_TARGETS_FILE = mock prices of the relay markets, default LEAN_TARGETS_FILE)
 *   LEAN_ADAPTER_FILE (LEAN_ROLE=user only: user-token markets, OracleAdapter crank + liquidation of bankrupt legs: {"program","pushfeed","set","markets":[{"name","cfg","market","feed"}]}; LEAN_ADAPTER_POLL_MS, LEAN_ADAPTER_FAST_POLL_MS, LEAN_ADAPTER_CONCURRENCY)
 *   LEAN_HEALTH_FILE (absolute path, JSON snapshot every LEAN_HEALTH_MS = 5000)
 *   LEAN_INFLIGHT_FILE (live only, REQUIRED when live unless LEAN_HEALTH_FILE is set; default <health file>.inflight.json): restart journal of signed liquidations whose outcome is unknown
 * REWRITTEN CORE: a manifest with coreRules "rewrite-v1" (LEAN_STACK_MANIFEST, else LEAN_MANIFEST) starts the keeper of src/lean/rewrite instead (docs/lean-keeper-rewrite.md).
 * MAINNET (docs/lean-keeper-mainnet.md): LEAN_CLUSTER=mainnet-beta explicit + CONFIRM_MAINNET=yes for any run; signs only with --live (default DRY; LEAN_LIVE=1 is ignored on mainnet); the manifest must carry the
 * mainnet genesis hash and no UNSET value; price source pyth with a Hermes credential (HERMES_KEY_FILE / PYTH_KEY); key files 0600; fee-payer balance alarm
 * (LEAN_PAYER_WARN_SOL / LEAN_PAYER_CRIT_SOL, src/lean/payer-balance.ts). The genesis hash of the RPC is asserted against the cluster AND the manifest before any key is read.
 */
import * as fs from "node:fs";
import { maskSecrets } from "./lean/vendor/percolator-cli/lean/index.js";
import { loadLeanConfig } from "./lean/config.ts";
import { watchMarketFiles, filesSignature, reloadRefusal } from "./lean/reload.ts";
import { LeanKeeper } from "./lean/keeper.ts";
import { leanLiveDecision } from "./lean/live-switch.ts";
import { assertBootCluster, buildLeanRpc, retryTransient } from "./lean/rpc.ts";
import { assertMainnetPriceSetup, assertMainnetRun, assertManifestForCluster, loadKeypairFile, resolveLive, scrubMainnetLine, withHermesKey } from "./lean/mainnet-guard.ts";
import { txDefaults } from "./lean/tx.ts";
import { writeHealthSnapshot } from "./cross-cluster/health-file.ts";
import { rpcFailoverHealth } from "./rpc-failover.ts";
import { runRewrite } from "./lean/rewrite/main.ts";
import { inflightJournalFile } from "./lean/liquidation.ts";

const ts = () => new Date().toISOString();
// mainnet: every line also goes through the strict endpoint scrub (an RPC error may echo the request path with a short key in it); set once the cluster is known
let mainnetUrls: string[] | null = null;
const scrub = (l: string) => (mainnetUrls ? scrubMainnetLine(maskSecrets(l), mainnetUrls) : maskSecrets(l));
const log = (l: string) => console.log(`${ts()} ${scrub(l)}`);
const need = (name: string): string => { const v = process.env[name]?.trim(); if (!v) { console.error(`${name} is required`); process.exit(2); } return v; };

async function main() {
  const env0 = process.env;
  // the rewritten Core has a keeper of its own (src/lean/rewrite): one process that finds launched markets by itself
  const stackFile = env0.LEAN_STACK_MANIFEST?.trim() || env0.LEAN_MANIFEST?.trim(), stack = stackFile ? JSON.parse(fs.readFileSync(stackFile, "utf8")) : null;
  if (stack?.coreRules === "rewrite-v1") { await runRewrite(stack, env0, process.argv.slice(2), log, (u) => { mainnetUrls = u; }); process.exit(0); /* (a websocket that is opened again and again would keep it alive) */ }
  const manifest = JSON.parse(fs.readFileSync(need("LEAN_MANIFEST"), "utf8"));
  if (env0.LEAN_RELAY_FILE?.trim()) manifest.feedRelay = JSON.parse(fs.readFileSync(env0.LEAN_RELAY_FILE.trim(), "utf8"));
  if (env0.LEAN_ADAPTER_FILE?.trim()) manifest.userMarkets = JSON.parse(fs.readFileSync(env0.LEAN_ADAPTER_FILE.trim(), "utf8"));
  if (env0.LEAN_RC_FILE?.trim()) manifest.riskController = JSON.parse(fs.readFileSync(env0.LEAN_RC_FILE.trim(), "utf8"));
  // the stack manifest is where the upgrade flips coreRules; the run dir's copy is only as new as the last discovery pass (minutes)
  const stackRules = (m: { coreRules?: unknown }) => { const f = env0.LEAN_STACK_MANIFEST?.trim(); if (f) m.coreRules = JSON.parse(fs.readFileSync(f, "utf8")).coreRules; };
  stackRules(manifest);
  // the signature of the market files the keeper STARTS with: taken before anything slow, so a rewrite during startup is seen by the first poll
  const reloadFiles = [env0.LEAN_RELAY_FILE?.trim(), env0.LEAN_RC_FILE?.trim(), env0.LEAN_ADAPTER_FILE?.trim()].filter((f): f is string => !!f);
  const startSig = filesSignature(reloadFiles);
  const cfg0 = loadLeanConfig(manifest, process.env);
  // mainnet signs only with the --live argv flag: an inherited LEAN_LIVE=1 is ignored there (elsewhere LEAN_LIVE=1 still works)
  const { live: liveAsked, ignoredLiveEnv } = resolveLive(cfg0.cluster, process.argv.slice(2), env0);
  // the shared dry-run switch (DRY_RUN / KEEPER_DRY_RUN / --dry-run, src/dry-run-switch.ts) wins over --live and LEAN_LIVE=1: a standby keeper must never sign
  const mode = leanLiveDecision(env0, process.argv.slice(2), liveAsked), live = mode.live;
  for (const w of mode.warnings) log(w);
  log(`lean keeper mode: ${mode.notice}`);
  if (ignoredLiveEnv) log("WARNING LEAN_LIVE=1 is ignored on mainnet: the keeper signs only with the --live argument (staying DRY)");
  // the guards run before the RPC is built and before any key file is read; a mainnet run is explicit, complete and DRY unless --live
  if (cfg0.cluster === "mainnet") mainnetUrls = [process.env.LEAN_RPC_URL ?? "", ...(process.env.LEAN_RPC_FALLBACKS ?? "").split(",").map((u) => u.trim())].filter((u) => u && u !== "off" && u !== "none");
  assertMainnetRun(cfg0.cluster, process.env, live);
  const check = assertManifestForCluster(cfg0.cluster, manifest, "LEAN_MANIFEST");
  if (process.env.LEAN_STACK_MANIFEST?.trim()) assertManifestForCluster(cfg0.cluster, JSON.parse(fs.readFileSync(process.env.LEAN_STACK_MANIFEST.trim(), "utf8")), "LEAN_STACK_MANIFEST");
  assertMainnetPriceSetup(cfg0.cluster, process.env);
  const env = withHermesKey(process.env, cfg0.cluster, log); // HERMES_KEY_FILE -> PYTH_KEY for the Hermes client (never logged)
  const cfg = loadLeanConfig(manifest, env);
  txDefaults.pollMs = Number(env.LEAN_CONFIRM_POLL_MS ?? (cfg.cluster === "local" ? 400 : 1_500));
  const rpc = await buildLeanRpc({ cluster: cfg.cluster, primary: need("LEAN_RPC_URL"), env, log });
  const { conn, pacer, keepAlive } = rpc;
  await retryTransient(() => assertBootCluster(rpc, cfg.cluster, check.genesis), { log, what: "genesis check" });
  const payer = loadKeypairFile(need("LEAN_KEYPAIR"), { cluster: cfg.cluster, what: "LEAN_KEYPAIR", warn: log });
  const feedKey = env.LEAN_FEED_KEYPAIR ? loadKeypairFile(env.LEAN_FEED_KEYPAIR, { cluster: cfg.cluster, what: "LEAN_FEED_KEYPAIR", warn: log }) : undefined;
  log(`lean keeper "${cfg.name}" ${live ? "LIVE" : "DRY"} on ${cfg.cluster}: program ${cfg.percolator.toBase58()} dex ${cfg.dex.toBase58()} markets ${cfg.markets.map((m) => m.symbol).join(",")}${cfg.relay ? ` relay ${cfg.relay.program.toBase58()} markets ${cfg.relay.markets.map((m) => m.name).join(",")}` : ""} price source ${cfg.priceSource} coreRules ${cfg.coreRules} signer ${payer.publicKey.toBase58()}`);
  // restart journal of unsettled liquidations (one per role process): a LIVE keeper without one is refused here, after the cluster/key guards and before
  // anything is signed (council r3 F2): after a crash it would forget a signed, possibly landing transaction and sign the leg again
  const inflightFile = inflightJournalFile(env, live);
  const keeper = new LeanKeeper({ cfg, conn, payer, ...(feedKey ? { feedKey } : {}), live, env, log, ...(inflightFile && live ? { inflightFile } : {}),
    ...(env.LEAN_TARGETS_FILE ? { targetsFile: env.LEAN_TARGETS_FILE } : {}),
    ...(cfg.cluster === "local" && cfg.priceSource === "mock" ? { localAdminRpc: env.LEAN_LOCAL_ADMIN_RPC ?? need("LEAN_RPC_URL") } : {}) });
  await retryTransient(() => keeper.init(), { log, what: "keeper init" });
  const ac = new AbortController();
  // the service rewrites relay.json / rc.json when the set of served markets changes: apply it in place (no restart, no lost cranks)
  const reloadMs = Number(env.LEAN_RELOAD_MS ?? 5_000), files = reloadFiles;
  const watcher = (cfg.role === "relay" || cfg.role === "rc" || cfg.role === "user") && files.length && reloadMs > 0
    ? watchMarketFiles({
      files, intervalMs: reloadMs, log, initial: startSig,
      load: () => {
        const m = JSON.parse(fs.readFileSync(need("LEAN_MANIFEST"), "utf8"));
        if (env.LEAN_RELAY_FILE?.trim()) m.feedRelay = JSON.parse(fs.readFileSync(env.LEAN_RELAY_FILE.trim(), "utf8"));
        if (env.LEAN_ADAPTER_FILE?.trim()) m.userMarkets = JSON.parse(fs.readFileSync(env.LEAN_ADAPTER_FILE.trim(), "utf8"));
        if (env.LEAN_RC_FILE?.trim()) m.riskController = JSON.parse(fs.readFileSync(env.LEAN_RC_FILE.trim(), "utf8"));
        stackRules(m);
        assertManifestForCluster(cfg.cluster, m, "LEAN_MANIFEST (reload)");
        const next = loadLeanConfig(m, env);
        const why = reloadRefusal(cfg, next); if (why) throw new Error(why);
        return next;
      },
      apply: (next) => { const r = keeper.reload(next); const f = (n: string, x: { added: string[]; removed: string[] } | null) => (x ? `${n} +${x.added.length} -${x.removed.length}` : ""); return [f("relay", r.relay), f("user", r.adapter ?? null), f("rc", r.rc), f("liquidator", r.liquidator)].filter(Boolean).join(", "); },
    })
    : null;
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => { log(`${sig}: stopping`); ac.abort(); });
  const healthJson = async () => JSON.stringify({ ...keeper.health(), rpc: rpcFailoverHealth().fields });
  const hf = env.LEAN_HEALTH_FILE?.trim();
  let timer: NodeJS.Timeout | undefined;
  if (hf) {
    timer = setInterval(() => { void writeHealthSnapshot(healthJson, hf, "lean-keeper"); }, Number(env.LEAN_HEALTH_MS ?? 5_000));
    timer.unref?.();
  }
  const statsTimer = setInterval(() => { const h = keeper.health(); log(`health code ${h.code}${h.reasons.length ? ` (${h.reasons.join("; ").slice(0, 300)})` : ""} | crank ticks ${keeper.liquidator.stats.ticks} (${keeper.liquidator.stats.tickErrors} failed) liquidations m0 ${keeper.liquidator.stats.liquidations.mode0} m1 ${keeper.liquidator.stats.liquidations.mode1} refreshed ${keeper.liquidator.stats.refreshLegs} (${keeper.liquidator.stats.settleLegs} planned for unpaid gains) | ${pacer ? `rpc paced: ${Object.entries(pacer.stats.calls).map(([k, v]) => `${k.replace(/^get/, "")} ${v}`).join(" ")} | sockets ${keepAlive?.socketsCreated ?? "-"}/${keepAlive?.requests ?? "-"} req | delayed ${pacer.stats.delayed} (${Math.round(pacer.stats.waitedMs / 1000)}s) 429 ${pacer.stats.http429} (${pacer.stats.retried} absorbed by retry) overrun ${pacer.stats.overrun} | ` : ""}${cfg.markets.map((m) => `${m.symbol} pushes ${keeper.priceLoops.find((p) => p.symbol === m.symbol)?.keeper.stats.pushesTotal ?? 0}`).join(" ")}`); }, Number(env.LEAN_STATS_MS ?? 60_000));
  statsTimer.unref?.();
  try { await keeper.run(ac.signal); } finally { watcher?.stop(); clearInterval(statsTimer); if (timer) clearInterval(timer); if (hf) await writeHealthSnapshot(healthJson, hf, "lean-keeper"); }
  log("stopped");
}
main().then(() => process.exit(0)).catch((e) => { console.error(`${ts()} FATAL ${scrub(String((e as Error)?.message ?? e)).slice(0, 600)}`); process.exit(1); });
