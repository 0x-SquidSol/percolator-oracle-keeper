/**
 * Policy per market: canonical JSON (RFC 8785 JCS for the subset used here) -> policyHash = sha256(JCS bytes); policyTag = first 4 bytes LE.
 * The robot serves a market only when the on-chain feed.policyHash equals the hash of the policy that the feed's announcement expands to (user-policy.ts).
 */
import { createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { policyTagOf } from "./client.ts";
import { DEX_CODES, FLAGS } from "./user-policy.ts";

/** JCS (RFC 8785) for JSON values made of objects, arrays, strings, finite numbers, booleans and null. Keys sorted by UTF-16 code units; no whitespace. */
export function jcs(v: unknown): string {
  if (v === null) return "null";
  switch (typeof v) {
    case "boolean": return v ? "true" : "false";
    case "string": return JSON.stringify(v);
    case "number":
      if (!Number.isFinite(v)) throw new Error("jcs: non-finite number");
      return JSON.stringify(v); // ECMAScript Number-to-string, which is what RFC 8785 specifies
    case "object": {
      if (Array.isArray(v)) return "[" + v.map(jcs).join(",") + "]";
      const o = v as Record<string, unknown>;
      return "{" + Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => JSON.stringify(k) + ":" + jcs(o[k])).join(",") + "}";
    }
    default: throw new Error(`jcs: unsupported type ${typeof v}`);
  }
}
export const policyHashOf = (policy: unknown): Buffer => createHash("sha256").update(Buffer.from(jcs(policy), "utf8")).digest();
export { policyTagOf };

export type DexName = (typeof DEX_CODES)[keyof typeof DEX_CODES];
export const DEX_NAMES: readonly DexName[] = Object.values(DEX_CODES);
export interface PoolLeg { dex: DexName; pool: string; baseMint: string; quoteMint: string; baseDecimals: number; quoteDecimals: number }
export type SourceSpec =
  | { kind: "pyth-hermes"; feedId: string; maxAgeSec: number }
  | { kind: "jupiter-v3"; mint: string; maxAgeSec: number }
  | { kind: "coingecko"; coinId: string; maxAgeSec: number }
  | ({ kind: "pool"; twapSec: number; maxAgeSec: number; quote?: PoolLeg } & PoolLeg)
  | { kind: "fixed"; price: number; ageSec?: number; maxAgeSec: number };
export interface Policy {
  market: string; feed: string; class: "major" | "longtail"; unitExp: number; sources: SourceSpec[];
  maxSpreadBps: number; minSources: number; moveBps: number; heartbeatSec: number;
  /** a user-token feed (user-policy.ts): its pool sources are under the liquidity floor */
  token?: { mint: string; symbol: string; tier: "standard" | "thin"; flags: string[] };
  /** of the time when the robots limited moves; part of the hash on chain, not used */
  maxMovePerMinBps?: number;
}
export interface LoadedPolicy { policy: Policy; hash: Buffer; hashHex: string; tag: number; file: string }

const KEYS = ["market", "feed", "class", "unitExp", "sources", "maxSpreadBps", "minSources", "moveBps", "heartbeatSec"];
const pub = (v: unknown, what: string): string => {
  let ok = false;
  try { ok = typeof v === "string" && new PublicKey(v).toBase58() === v; } catch { /* not a key */ }
  if (!ok) throw new Error(`${what} is not a base58 public key`);
  return v as string;
};
const num = (v: unknown, what: string, lo: number, hi: number, int = false): number => {
  if (typeof v !== "number" || !Number.isFinite(v) || v < lo || v > hi || (int && !Number.isInteger(v))) throw new Error(`${what} must be ${int ? "an integer" : "a number"} in [${lo}, ${hi}]`);
  return v;
};
const exact = (o: Record<string, unknown>, keys: string[], what: string) => {
  for (const k of Object.keys(o)) if (!keys.includes(k)) throw new Error(`${what}: unknown field ${k}`);
  for (const k of keys) if (o[k] === undefined) throw new Error(`${what}: missing field ${k}`);
};
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
function validateLeg(l: unknown, what: string, extra: string[]): void {
  if (!isObj(l)) throw new Error(`${what} must be an object`);
  const base = ["dex", "pool", "baseMint", "quoteMint", "baseDecimals", "quoteDecimals"];
  exact(l, [...base, ...extra.filter((k) => l[k] !== undefined)], what);
  if (!(DEX_NAMES as readonly unknown[]).includes(l.dex)) throw new Error(`${what}.dex must be one of ${DEX_NAMES.join(", ")}`);
  pub(l.pool, `${what}.pool`); pub(l.baseMint, `${what}.baseMint`); pub(l.quoteMint, `${what}.quoteMint`);
  num(l.baseDecimals, `${what}.baseDecimals`, 0, 18, true); num(l.quoteDecimals, `${what}.quoteDecimals`, 0, 18, true);
}

function validateToken(t: unknown, sources: SourceSpec[]): void {
  if (!isObj(t)) throw new Error("policy.token must be an object");
  exact(t, ["mint", "symbol", "tier", "flags"], "policy.token");
  pub(t.mint, "policy.token.mint");
  if (typeof t.symbol !== "string" || !/^[A-Za-z0-9]{1,12}$/.test(t.symbol)) throw new Error("policy.token.symbol must match [A-Za-z0-9]{1,12}");
  if (t.tier !== "standard" && t.tier !== "thin") throw new Error('policy.token.tier must be "standard" or "thin"');
  const f = t.flags;
  if (!Array.isArray(f) || f.some((x) => !(FLAGS as readonly unknown[]).includes(x)) || [...new Set(f)].sort().join() !== f.join()) throw new Error("policy.token.flags must be known flags, sorted, no repeats");
  // the label must be about what is priced
  if (sources.some((s) => (s.kind === "pool" && s.baseMint !== t.mint) || (s.kind === "jupiter-v3" && s.mint !== t.mint))) throw new Error("policy.token.mint differs from a source's mint");
}

/** Throws with a precise message on any shape problem (the pusher refuses to start on a bad policy file). */
export function validatePolicy(p: unknown): Policy {
  if (!isObj(p)) throw new Error("policy must be an object");
  exact(p, [...KEYS, ...["token", "maxMovePerMinBps"].filter((k) => p[k] !== undefined)], "policy");
  if (p.maxMovePerMinBps !== undefined) num(p.maxMovePerMinBps, "policy.maxMovePerMinBps", 1, 10_000, true);
  if (typeof p.market !== "string" || !/^[A-Za-z0-9._-]{1,32}$/.test(p.market)) throw new Error("policy.market must match [A-Za-z0-9._-]{1,32}");
  pub(p.feed, "policy.feed");
  if (p.class !== "major" && p.class !== "longtail") throw new Error('policy.class must be "major" or "longtail"');
  num(p.unitExp, "policy.unitExp", -12, 0, true);
  num(p.maxSpreadBps, "policy.maxSpreadBps", 0, 10_000); num(p.moveBps, "policy.moveBps", 0, 10_000);
  num(p.heartbeatSec, "policy.heartbeatSec", 1, 3_600, true);
  if (!Array.isArray(p.sources) || p.sources.length < 2 || p.sources.length > 6) throw new Error("policy.sources must list 2 to 6 sources");
  num(p.minSources, "policy.minSources", 2, p.sources.length, true);
  const ids = new Set<string>();
  for (const [i, s] of (p.sources as unknown[]).entries()) {
    const w = `policy.sources[${i}]`;
    if (!isObj(s)) throw new Error(`${w} must be an object`);
    num(s.maxAgeSec, `${w}.maxAgeSec`, 1, 600);
    switch (s.kind) {
      case "pyth-hermes": exact(s, ["kind", "feedId", "maxAgeSec"], w); if (!/^(0x)?[0-9a-fA-F]{64}$/.test(String(s.feedId))) throw new Error(`${w}.feedId must be 32 hex bytes`); break;
      case "jupiter-v3": exact(s, ["kind", "mint", "maxAgeSec"], w); pub(s.mint, `${w}.mint`); break;
      case "coingecko": exact(s, ["kind", "coinId", "maxAgeSec"], w); if (typeof s.coinId !== "string" || !/^[a-z0-9._-]{1,64}$/.test(s.coinId)) throw new Error(`${w}.coinId is invalid`); break;
      case "pool":
        validateLeg(s, w, ["kind", "twapSec", "maxAgeSec", "quote"]);
        // a TWAP window of 15-30 s: long enough to kill one-slot spikes, never longer (double-smoothing lag)
        num(s.twapSec, `${w}.twapSec`, 15, 30);
        if (s.quote !== undefined) { validateLeg(s.quote, `${w}.quote`, []); if ((s.quote as any).baseMint !== s.quoteMint) throw new Error(`${w}.quote.baseMint must equal ${w}.quoteMint`); }
        break;
      case "fixed": exact(s, ["kind", "price", ...(s.ageSec !== undefined ? ["ageSec"] : []), "maxAgeSec"], w); num(s.price, `${w}.price`, 0, 1e12); break;
      default: throw new Error(`${w}.kind "${String(s.kind)}" is not supported (birdeye and CEX feeds are not allowed)`);
    }
    const id = sourceId(s as unknown as SourceSpec);
    if (ids.has(id)) throw new Error(`${w} duplicates another source of the same market (${id})`);
    ids.add(id);
  }
  if (p.token !== undefined) validateToken(p.token, p.sources as unknown as SourceSpec[]);
  return p as unknown as Policy;
}

/** Stable identity of what a source reads (not of its max age): equal ids are fetched once per tick. */
export function sourceId(s: SourceSpec): string {
  switch (s.kind) {
    case "pyth-hermes": return `pyth-hermes:${s.feedId.replace(/^0x/, "").toLowerCase()}`;
    case "jupiter-v3": return `jupiter-v3:${s.mint}`;
    case "coingecko": return `coingecko:${s.coinId}`;
    case "pool": return `pool:${s.dex}:${s.pool}:${s.baseMint}/${s.quoteMint}${s.quote ? `*${s.quote.dex}:${s.quote.pool}` : ""}:${s.twapSec}`;
    case "fixed": return `fixed:${s.price}:${s.ageSec ?? 0}`;
  }
}

export function loadPolicy(raw: unknown, file = "<memory>"): LoadedPolicy {
  const policy = validatePolicy(raw);
  const hash = policyHashOf(raw);
  return { policy, hash, hashHex: hash.toString("hex"), tag: policyTagOf(hash), file };
}

/** Why a market may not be served given the on-chain feed policy hash: null = ok. */
export const allowlistCheck = (l: LoadedPolicy, onchainHash: Buffer): string | null =>
  onchainHash.equals(l.hash) ? null : `on-chain policyHash ${onchainHash.toString("hex").slice(0, 16)}… != allowlisted ${l.hashHex.slice(0, 16)}…`;
