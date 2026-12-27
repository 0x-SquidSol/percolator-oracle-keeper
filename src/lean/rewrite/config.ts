/**
 * rewrite/config.ts — settings of the keeper for the rewritten Core: the stack manifest (`coreRules: "rewrite-v1"`) and the environment. Pure: no RPC and no files, every mistake is an error at start.
 *
 *   LIQ_PORTFOLIO, LIQ_PORTFOLIOS   takeover portfolios for the markets of the manifest (comma list; they must belong to the keeper key). None: only broke portfolios are closed there
 *   LIQ_USER_PORTFOLIOS  the same for markets that users launched. A portfolio serves one of the two classes: the program refuses a takeover into a portfolio in which ANY position has an old price,
 *                        and it has 8 places, so one that also took strangers' positions would stop serving ours whenever they like. Two for each market of the manifest (one for each side) are best
 *   LEAN_RPC_PER_MIN     requests per minute this keeper may use on average (default 60; the shared devnet gateway serves about 120 for all services)
 *   LEAN_USER_CAP_USD    most of our money, at the mark, on one market that a user launched (default 1000)
 *   LEAN_USER_SHARE      share of the requests that launched markets may use, in % (default 50, 10 to 90). Where launched markets are all there is: 90
 *   LEAN_MAX_MARKETS     served markets at most: ours first, then those with positions, then the newest. Default: as many as requests a minute, from 200 to 2,000. One over it is an alarm (launch.ts)
 *   In the manifest: programs.push_feed with singletons.pushSet (or pushSets) switches on the markets of tokens without a Pyth feed; singletons.relayRegistrar = who may halt their relays (default: the protocol owner)
 *   LEAN_FEE_MAX         most that a transaction offers as priority fee, in micro-lamports a unit (default 1,000,000 = 0.0004 SOL for one). It starts at 5,000 and only goes up where transactions get lost (launch.ts)
 *   LEAN_GAP_BPS         a market with positions is cranked when its feed is this far away (default 10)
 */
import { PublicKey } from "@solana/web3.js";
/** the most that a transaction offers, micro-lamports a unit: 0.0004 SOL for 400,000 units */ const FEE_MOST = 1_000_000;
import type { Pins } from "./registry.js";

type Env = Readonly<Record<string, string | undefined>>;
export const RULES = "rewrite-v1";
export interface RewriteConfig { pins: Pins; /** for the markets of the manifest */ takers: PublicKey[]; /** for the markets of users */ userTakers: PublicKey[]; perMin: number; userCap: bigint; /** 0.1 to 0.9 */ userShare: number; maxMarkets: number; /** micro-lamports a unit */ feeMost: number; gapBps: bigint; name: string }

const key = (v: unknown, what: string): PublicKey => { try { if (typeof v !== "string" || !v.trim()) throw new Error(); return new PublicKey(v.trim()); } catch { throw new Error(`${what} is not an address: ${JSON.stringify(v)?.slice(0, 60)}`); } };
const num = (env: Env, name: string, def: number, lo: number, hi: number): number => { const raw = env[name]?.trim(); if (!raw) return def; const v = Number(raw); if (!Number.isFinite(v) || v < lo || v > hi) throw new Error(`${name} must be a number from ${lo} to ${hi}, got "${raw}"`); return v; };

export function loadRewriteConfig(m: any, env: Env): RewriteConfig {
  if (m?.coreRules !== RULES) throw new Error(`the manifest has coreRules ${JSON.stringify(m?.coreRules)}, this keeper serves "${RULES}"`);
  const id = (name: string): PublicKey | null => { const p = m.programs?.[name]; return p === undefined || p === null ? null : key(typeof p === "string" ? p : p.id, `programs.${name}`); };
  const percolator = id("percolator"); if (!percolator) throw new Error("the manifest names no programs.percolator");
  const dex = key(m.dex ?? m.singletons?.dex, "dex"), launcher = id("launcher"), feedRelay = id("feed_relay"), oracleAdapter = id("oracle_adapter");
  // every launcher cfg that the stack calls its own (launcherCfg, launcherCfgDelay300, ...): a market launched under any other is not ours
  const cfgs = [...new Set(Object.entries(m.singletons ?? {}).filter(([k, v]) => /^launcherCfg/.test(k) && typeof v === "string").map(([, v]) => v as string))].map((k) => key(k, "singletons.launcherCfg"));
  if (launcher && !cfgs.length) throw new Error("the manifest names a launcher but no singletons.launcherCfg: launched markets would not be found");
  if (cfgs.length && (!launcher || !feedRelay)) throw new Error("launched markets need programs.launcher and programs.feed_relay");
  const pushProg = id("push_feed"), sets = [m.singletons?.pushSet, ...(m.singletons?.pushSets ?? [])].filter((x) => x !== undefined && x !== null).map((x) => key(x, "singletons.pushSet"));
  if (!pushProg !== !sets.length) throw new Error("programs.push_feed and singletons.pushSet belong together: one of them is missing");
  const push = pushProg ? { program: pushProg, sets, registrar: m.singletons?.relayRegistrar ? key(m.singletons.relayRegistrar, "singletons.relayRegistrar") : null } : null;
  const official = Object.entries(m.markets ?? {}).map(([symbol, v]: [string, any]) => {
    const relay = v.oracle === "feed_relay" || (!v.oracle && v.relayCfg); if (!relay && v.oracle !== "oracle_adapter") throw new Error(`markets.${symbol}: unknown oracle ${JSON.stringify(v.oracle)}`);
    if (relay ? !feedRelay : !oracleAdapter) throw new Error(`markets.${symbol}: its oracle program is not in the manifest`);
    return { symbol, market: key(v.market, `markets.${symbol}.market`), cfg: key(relay ? v.relayCfg : v.adapterCfg, `markets.${symbol}.${relay ? "relayCfg" : "adapterCfg"}`), oracle: relay ? "relay" as const : "adapter" as const };
  });
  const seen = new Set<string>(); for (const o of official) { const k = o.market.toBase58(); if (seen.has(k)) throw new Error(`two symbols name the market ${k}`); seen.add(k); }
  const list = (name: string, ...raw: (string | undefined)[]) => [...new Set(raw.flatMap((x) => (x ?? "").split(",")).map((x) => x.trim()).filter(Boolean))].map((k) => key(k, name)), takers = list("LIQ_PORTFOLIO", env.LIQ_PORTFOLIO, env.LIQ_PORTFOLIOS), userTakers = list("LIQ_USER_PORTFOLIOS", env.LIQ_USER_PORTFOLIOS);
  if (takers.length + userTakers.length > 16) throw new Error(`${takers.length + userTakers.length} takeover portfolios, at most 16`); const both = takers.find((k) => userTakers.some((u) => u.equals(k))); if (both) throw new Error(`the takeover portfolio ${both.toBase58()} is named for our own markets and for users' markets: it can serve only one of them`);
  for (const old of ["LIQ_PORTFOLIO_LONG", "LIQ_PORTFOLIOS_LONG", "LIQ_PORTFOLIO_SHORT", "LIQ_PORTFOLIOS_SHORT"]) if (env[old]?.trim()) throw new Error(`${old} is not used with ${RULES}: name every takeover portfolio in LIQ_PORTFOLIOS`);
  return {
    pins: { percolator, dex, launcher, launcherCfgs: cfgs, feedRelay, oracleAdapter, riskController: id("risk_controller"), push, official }, takers, userTakers, perMin: num(env, "LEAN_RPC_PER_MIN", 60, 10, 6_000),
    userCap: BigInt(Math.round(num(env, "LEAN_USER_CAP_USD", 1_000, 0, 1e9) * 1e6)), userShare: num(env, "LEAN_USER_SHARE", 50, 10, 90) / 100, maxMarkets: num(env, "LEAN_MAX_MARKETS", Math.max(200, Math.min(2_000, num(env, "LEAN_RPC_PER_MIN", 60, 10, 6_000))), 1, 2_000), feeMost: num(env, "LEAN_FEE_MAX", FEE_MOST, 0, 20_000_000), gapBps: BigInt(num(env, "LEAN_GAP_BPS", 10, 1, 1_000)), name: `${m.network ?? "?"} ${String(m.coreRev ?? "").slice(0, 8)}`.trim(),
  };
}
