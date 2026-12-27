/** Environment -> settings of the robot (pure). No key is in here: they are in files, named by path. */
import { expectedGenesis } from "./endpoints.ts";

export interface PfpConfig {
  live: boolean; once: boolean; /** the operator gives a robot that has no list one, from this file; then it exits */ list?: string; rpcUrls: string[]; genesis: string; keypairFile: string; programId: string; set: string; /** the three providers of the tokens' pools (../price/settings.ts) */ providersFile: string;
  tickMs: number; tickPhaseMs?: number; healthFile?: string; archiveDir?: string; lutFile?: string; landWaitMs: number; rpcShare: number; lowBalanceSol: number;
  /** the feeds announced in the feed log are picked up while running. `relayProgram`: the stack of the rewritten Core (then PFP_ADAPTER_PROGRAM is not needed) */
  feedsEveryMs: number; feedsFile?: string; /** a second place for a copy of that file, once an hour */ feedsCopy?: string; adapterProgram: string; coreProgram: string; relayProgram?: string;
  /** at most so many tokens are served (else as many as the providers carry), these feeds always; the file says who is, for the create page */ maxTokens?: number; firstFeeds: string[]; publicFile?: string;
}
type Env = Readonly<Record<string, string | undefined>>;
const say = (env: Env, n: string): string | undefined => env[n]?.trim() || undefined;
const need = (env: Env, n: string): string => { const v = say(env, n); if (!v) throw new Error(`${n} is required`); return v; };
const numEnv = (env: Env, n: string, def: number, lo: number, hi: number): number => {
  const raw = say(env, n); if (!raw) return def;
  const v = Number(raw); if (!Number.isFinite(v) || v < lo || v > hi) throw new Error(`${n} must be a number in [${lo}, ${hi}]`); return v;
};

const feedList = (env: Env): string[] => {
  const l = [...new Set((env.PFP_FIRST_FEEDS ?? "").split(/[\s,]+/).filter(Boolean))]; for (const f of l) if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(f)) throw new Error("PFP_FIRST_FEEDS must be feed addresses, with commas between them"); return l;
};

export function parseConfig(env: Env, argv: string[]): PfpConfig {
  const at = argv.indexOf("--list"), list = at < 0 ? undefined : argv[at + 1]; if (at >= 0 && (!list || argv.length > 2)) throw new Error("--list FILE stands alone");
  for (const a of list ? [] : argv) if (!["--live", "--once"].includes(a)) throw new Error(`unknown argument ${a}`);
  const relayProgram = say(env, "PFP_RELAY_PROGRAM"), opt = <K extends string>(k: K, n: string) => { const v = say(env, n); return (v ? { [k]: v } : {}) as { [P in K]?: string }; };
  return {
    live: argv.includes("--live"), once: argv.includes("--once"), ...(list ? { list } : {}), rpcUrls: [need(env, "PFP_RPC_URL"), ...(env.PFP_RPC_FALLBACKS ?? "").split(",").map((s) => s.trim()).filter(Boolean)], genesis: expectedGenesis(env.PFP_EXPECT_GENESIS),
    keypairFile: need(env, "PFP_KEYPAIR"), programId: need(env, "PFP_PROGRAM_ID"), set: need(env, "PFP_SET"), providersFile: need(env, "PFP_PROVIDERS"),
    tickMs: numEnv(env, "PFP_TICK_MS", 10_000, 1_000, 60_000), ...(say(env, "PFP_TICK_PHASE_MS") ? { tickPhaseMs: numEnv(env, "PFP_TICK_PHASE_MS", 0, 0, 3_600_000) } : {}),
    ...opt("healthFile", "PFP_HEALTH_FILE"), ...opt("archiveDir", "PFP_ARCHIVE_DIR"), ...opt("lutFile", "PFP_LUT_FILE"), landWaitMs: numEnv(env, "PFP_LAND_WAIT_MS", 5_000, 2_000, 120_000), rpcShare: numEnv(env, "PFP_RPC_SHARE", 0.3, 0.05, 1), lowBalanceSol: numEnv(env, "PFP_LOW_BALANCE_SOL", 0.5, 0, 1_000),
    feedsEveryMs: numEnv(env, "PFP_USER_FEEDS_MS", 3_000, 1_000, 600_000), ...opt("feedsFile", "PFP_USER_FEEDS_STATE"), ...opt("feedsCopy", "PFP_USER_FEEDS_COPY"), ...opt("relayProgram", "PFP_RELAY_PROGRAM"), adapterProgram: say(env, "PFP_ADAPTER_PROGRAM") ?? relayProgram ?? need(env, "PFP_ADAPTER_PROGRAM"), coreProgram: need(env, "PFP_CORE_PROGRAM"),
    ...(say(env, "PFP_MAX_TOKENS") ? { maxTokens: Math.floor(numEnv(env, "PFP_MAX_TOKENS", 0, 1, 200)) } : {}), firstFeeds: feedList(env), ...opt("publicFile", "PFP_PUBLIC_FILE"),
  };
}
