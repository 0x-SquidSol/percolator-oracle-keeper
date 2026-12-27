/**
 * cross-cluster/rpc-failover.ts — ordered RPC fallback for the keeper's `Connection`s.
 *
 * WHY: on 2026-10-17 the v2.2 keeper's single Helius key hit "max usage reached" (HTTP 429). Every call failed,
 * the launcher's preflight exited 1, and launchd crash-looped ~486 times. One exhausted endpoint must degrade
 * the keeper, not kill it.
 *
 * HOW: web3.js funnels every request (reads, simulate, sendRawTransaction, confirmation polling) through the
 * `fetch` given to `new Connection(url, { fetch })`. `createRpcFailover(...).fetch` is such a fetch: it rewrites
 * the request URL to the currently active endpoint and fails over down an ordered list on 429 / "max usage
 * reached" / 500 / 502-504 / repeated network errors. Because it sits at that seam it covers reads AND sends, and any
 * Connection built with it (the keeper's, the pusher's, the preflight's).
 *
 * SAFETY, per endpoint, before it is ever used (and again after each outage):
 *  - cluster: `getGenesisHash` must equal the expected genesis for the cluster. A mismatching endpoint is
 *    REFUSED for the life of the process (a devnet keeper must never push through a mainnet fallback).
 *  - freshness: `getSlot` is compared with the best recently seen slot across endpoints (projected forward by
 *    elapsed time). An endpoint lagging more than `maxSlotLag` (default 50) is treated as down. Re-checked
 *    every `slotCheckIntervalMs` while in use.
 *  - plausibility: a slot above what the chain can have reached since the anchor is suspect-ahead. The chain's speed is
 *    MEASURED (`getRecentPerformanceSamples`, chain-reported so the keeper's clock plays no part) from the two endpoints
 *    that corroborate the baseline; until then, or with no corroborating peer, it is bounded by `slotsPerSecond`
 *    (default 5, env `RPC_SLOTS_PER_SECOND`). On 2026-10-29 devnet ran ~4.2 slots/s against a hard-coded 2.5 and the
 *    guard locked out every honest endpoint ~80 s after boot. If two genesis-verified endpoints AGREE above the ceiling,
 *    the ceiling is what was wrong: it is re-anchored, the rate re-measured, and an [ALERT] logged.
 *  - blockhash freshness: a `getLatestBlockhash` reply whose own `context.slot` is more than `maxBlockhashLag`
 *    (default 75) behind the best known slot is NOT handed out. On 2026-10-29 17:49Z Helius devnet (every key)
 *    served one frozen blockhash ~3,800 slots old while its getSlot was current: HTTP 200, so nothing failed over,
 *    and every push / crank / fee tx was signed with a dead blockhash and dropped. That endpoint is skipped for
 *    blockhash requests only (its reads and sends stay where they are) on an exponential cooldown, re-tried after
 *    it, and `/health` says `rpc-degraded` / `stale-blockhash` meanwhile. No fresh blockhash anywhere = a
 *    `rpc-degraded` error, never a dead blockhash.
 *
 * RECOVERY: the primary is re-probed in the background (exponential cooldown, `primaryRetryMs` floor) and
 * becomes active again as soon as it passes the same checks.
 *
 * ALL DOWN: calls fail fast (no hammering) while each endpoint sits in a capped exponential cooldown; state is
 * logged loudly on transitions and `/health` reports `rpc-degraded` with the active endpoint.
 *
 * WEBSOCKETS: only `fetch` is wrapped. web3.js derives its websocket endpoint from the primary URL, so signature
 * subscriptions (confirmTransaction's default path) do not fail over. So the keeper does not use them: confirmation is
 * tx-confirm.ts confirmBySignature, getSignatureStatuses + getBlockHeight polling through this seam, pinned to the
 * sending endpoint (A7-1: it used to wait inside confirmTransaction, gated on the primary's websocket). A new
 * confirmTransaction / on*Change user must poll instead (only the uncalled pushAuthMark still calls confirmTransaction).
 *
 * SECRETS: endpoint URLs carry API keys (query string or path token). Nothing here logs or exposes a raw URL;
 * everything goes through `redactUrl` / `redactText`.
 */

import { createHash } from "node:crypto";

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Public devnet. Rate limited, but always up and free: a degraded keeper beats a dead one. */
export const DEFAULT_DEVNET_FALLBACKS: readonly string[] = ["https://api.devnet.solana.com"];


/**
 * DEVNET_RPC_FALLBACK_URLS: comma-separated https URLs (http only for localhost). Unset = the public devnet
 * endpoint; `off` / `none` = no fallback (the old behaviour). Throws on a malformed entry so a typo fails
 * at boot, not during an outage.
 */
export function parseFallbackUrls(raw: string | undefined, dflt: readonly string[] = DEFAULT_DEVNET_FALLBACKS): string[] {
  const v = raw?.trim();
  if (v === undefined || v === "") return [...dflt];
  if (v === "off" || v === "none") return [];
  const out: string[] = [];
  for (const part of v.split(",").map((s) => s.trim()).filter(Boolean)) {
    let u: URL;
    try {
      u = new URL(part);
    } catch {
      throw new Error("RPC fallback URL list contains an entry that is not a URL (value withheld: it may carry a key)");
    }
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
    if (u.protocol !== "https:" && !(local && u.protocol === "http:")) {
      throw new Error("RPC fallback URLs must be https (http only for localhost)");
    }
    out.push(part);
  }
  return out;
}


export const GENESIS_HASH = {
  devnet: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  mainnet: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
} as const;
/** Ceilings allow 15% over the chain's (measured) speed. (R153 round 4: 1.5x left 1.25 slots/s of slack.) */
export const HEADROOM = 1.15;
/**
 * Upper bound on chain speed used for the plausibility ceiling until the speed is measured (and the most a single,
 * uncorroborated rate report may claim). Devnet measured 4.1-4.2 slots/s on 2026-10-29; mainnet runs ~2.5.
 */
export const DEFAULT_MAX_SLOTS_PER_SECOND = 5;
/**
 * Solana's target speed (400 ms slots). Used ONLY to project an observation forward before the speed is measured.
 * Under-projecting is the lenient direction (a lag check loosens by seconds); over-projecting would make honest
 * endpoints and blockhashes look stale, so the upper bound is never used for projection.
 */
export const NOMINAL_SLOTS_PER_SECOND = 2.5;
/** Sanity cap on a corroborated measurement. */
const MAX_MEASURED_SLOTS_PER_SECOND = 50;
/** Two endpoints' rate reports corroborate each other when within this fraction of the larger. */
const RATE_AGREEMENT = 0.2;
/** D12: extra block-time age (s) tolerated for the primary before it is demoted as stale by the local clock. */
const PRIMARY_BLOCK_AGE_SLACK_SEC = 30;

export type FailoverCluster = keyof typeof GENESIS_HASH;

// ── secret redaction ─────────────────────────────────────────────────────────

const TOKEN_SEGMENT_RE = /^[A-Za-z0-9_\-.~%]{16,}$/;

/** `https://host/path?api-key=SECRET` -> `https://host/path?***`; long path tokens become `***`; `strict`: `https://host/***` whatever the path. Never throws. */
export function redactUrl(raw: string, strict = false): string {
  try {
    const u = new URL(raw);
    // strict (mainnet): origin only; a short path token (`/v2/<13 chars>`) must not survive either
    if (strict) return `${u.protocol}//${u.host}/***`;
    const p = u.pathname
      .split("/")
      .map((seg) => (TOKEN_SEGMENT_RE.test(seg) ? "***" : seg))
      .join("/");
    return `${u.protocol}//${u.host}${p === "/" ? "" : p}${u.search ? "?***" : ""}`;
  } catch {
    return "<invalid-url>";
  }
}

/** Scrub free text (error messages): every known endpoint URL/secret, any URL, any `api-key=`-style param. */
export function redactText(text: string, knownUrls: readonly string[] = [], strict = false): string {
  let out = text;
  for (const raw of knownUrls) {
    out = out.split(raw).join(redactUrl(raw, strict));
    try {
      const u = new URL(raw);
      for (const v of u.searchParams.values()) if (v.length >= (strict ? 4 : 6)) out = out.split(v).join("***");
      for (const seg of u.pathname.split("/")) if (strict ? seg.length >= 4 : TOKEN_SEGMENT_RE.test(seg)) out = out.split(seg).join("***");
    } catch {
      /* not a URL: nothing further to scrub */
    }
  }
  // ws(s) too: web3.js derives its websocket endpoint (same host, same path key) from the RPC URL.
  out = out.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>),]+/gi, (m) => redactUrl(m, strict));
  // A scheme-less `host.tld/<long token>` (some HTTP clients print the target without its scheme).
  out = out.replace(/\b((?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?)\/[^\s"'<>),]*[A-Za-z0-9_-]{16,}[^\s"'<>),]*/gi, "$1/***");
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+\/=-]+/gi, "Bearer ***");
  out = out.replace(/\b(x-api-key|api-key|authorization|x-auth-token)\s*:\s*[^\s"',;)]+(?:\s+[^\s"',;)]+)?/gi, "$1: ***");
  out = out.replace(/((?:api[-_]?key|apikey|token|secret|key|password|passwd|pwd)=)[^&\s"']+/gi, "$1***");
  // #498: quoted / colon / spaced forms: JSON bodies (`{"api_key":"<k>"}`), util.inspect output (`{ 'x-api-key': '<k>' }`), `token: <k>`, `key = <k>`.
  // The `name=value` rule above only matches the unquoted, unspaced form.
  out = out.replace(
    /(["']?)\b(x-api-key|x-auth-token|api[-_]?key|apikey|token|secret|auth|authorization|key|password|passwd|pwd)\1\s*[:=]\s*(?!\*\*\*)(?:(["'])[^"']*\3|[^\s"',;&)}]+)/gi,
    "$1$2$1: ***",
  );
  return out;
}

// ── failover core ────────────────────────────────────────────────────────────

export interface RpcFailoverOptions {
  cluster: FailoverCluster;
  /** Log every endpoint as origin + `/***` (no path, no query): the Lean keeper sets it on mainnet, where a short path token must not reach a log. Default off. */
  strictRedact?: boolean;
  /** Ordered: [0] is the primary. */
  urls: readonly string[];
  /** The real transport (default global fetch). Wrap with countingFetch so every attempt is counted. */
  base?: FetchLike;
  now?: () => number;
  /** Await a delay (default setTimeout). Injected by tests that drive a fake clock. */
  sleep?: (ms: number) => Promise<void>;
  /** Override for tests / other clusters; defaults to GENESIS_HASH[cluster]. */
  expectedGenesis?: string;
  maxSlotLag?: number; // default 50
  /** A getLatestBlockhash reply served more than this many slots behind the best known slot is refused. Default 75
   *  (a blockhash lives ~150 blocks; this keeps at least half of that, and admits a normal `finalized` lag). */
  maxBlockhashLag?: number;
  slotCheckIntervalMs?: number; // default 10_000
  primaryRetryMs?: number; // default 30_000
  backoffBaseMs?: number; // default 2_000
  backoffMaxMs?: number; // default 300_000
  /** Consecutive network errors / 5xx before an endpoint is marked down. Default 3. */
  networkErrorThreshold?: number;
  probeTimeoutMs?: number; // default 5_000
  /** Upper bound on chain speed (slots/s) until it is measured; also caps an uncorroborated rate report. Default 5. */
  slotsPerSecond?: number;
  /** Re-measure the chain speed at the next agreement of two endpoints once the measurement is this old. Default 600_000. */
  rateRefreshMs?: number;
  /** How long after a send the sending endpoint is preferred for status/confirmation polls (F4). Default 60_000. */
  pinMs?: number;
  /** If every endpoint has been rejected (lagging or suspect-ahead) for this long and they agree with each other, re-seed the floor. Default 300_000. */
  floorReseedMs?: number;
  /** Log an [ALERT] once all endpoints have been down this long (and every 5 min after). Default 120_000. */
  allDownAlertMs?: number;
  /** Cooldown after a transient rate-limit 429 (not a spent quota) when no Retry-After is given; capped at 60 s. Default 2_000
   *  (public devnet limits per 10 s window). It does not escalate the backoff and does not force a re-vet. */
  rateLimitCooldownMs?: number;
  /** When a request finds every endpoint unusable ONLY because of transient rate-limit cooldowns, wait for the soonest
   *  to expire (if within this many ms) and try once more instead of failing the request ("all endpoints down").
   *  2026-12-10: two keyless endpoints both 429-ing failed whole keeper cycles. Default 3_000; 0 disables. */
  rateLimitWaitMaxMs?: number;
  /** Random extra wait (0..this ms) before that retry, so concurrent requests do not burst together. Default 250. */
  rateLimitJitterMs?: number;
  /** Max tolerated keeper clock error (s) before block-time checks are disabled. Default 10. */
  clockSkewAllowanceSec?: number;
  /** A deadline for one request: its `signal` aborts after `ms`; `cancel` disarms it. Default: AbortController + setTimeout.
   *  Injected by tests that drive a virtual clock. */
  deadline?: (ms: number) => { signal: AbortSignal; cancel: () => void };
  log?: (line: string) => void;
}

type EpState = "ok" | "down" | "refused";

interface Endpoint {
  idx: number;
  url: string;
  label: string; // redacted
  verified: boolean; // genesis checked since last outage
  /** Freshness established against a baseline (floor slot / other endpoint / block time). Writes need it (F1). */
  confirmed: boolean;
  /** Genesis matched the expected cluster. Permanent. No slot from an endpoint reaches the floor before this. */
  genesisOk: boolean;
  /** Last vet reported a slot implausibly far ahead of the floor. */
  suspectAhead: boolean;
  /** D12: a fallback lagging only behind a floor another fallback re-seeded on its own block time, with its own block
   *  time fresh. It serves (undecidable from data: liveness), but never raises the floor and is not evidence against others. */
  contested: boolean;
  /** Since when this endpoint has been consecutively rejected as lagging (null otherwise). */
  laggingSince: number | null;
  /** Last raw reply of a genesis-verified endpoint, kept OUT of every comparison except the escape hatch. */
  rawSlot: number | null;
  /** Transient 429s seen (rate limit, not quota). */
  rateLimitedCount: number;
  /** End of the current transient rate-limit cooldown (0 = none). downUntil <= rlUntil means "down only for a 429". */
  rlUntil: number;
  rawAt: number;
  refused: boolean; // wrong cluster, permanent
  consecutiveFailures: number;
  /** how often it was marked down */
  downs: number;
  /** Consecutive failed slot probes of an endpoint that passed its last vet. Cleared ONLY by a passing vet (not by calls). */
  probeFailures: number;
  backoffExp: number;
  downUntil: number;
  lastError: string | null;
  slot: number | null;
  slotAt: number;
  lastVetAt: number;
  vetting: Promise<boolean> | null;
  /** Stale-blockhash state (see the header): skip for getLatestBlockhash until this time. */
  bhStale: boolean;
  bhStaleUntil: number;
  bhBackoffExp: number;
  bhLag: number | null;
  /** The chain speed this endpoint itself last reported (getRecentPerformanceSamples), uncapped; null = never. Never shared with other endpoints. */
  ownRate: number | null;
  /** When this endpoint's own chain-speed report was last ATTEMPTED (kept even if the call failed); null = never. #0's refresh is timed from this, never from the shared rateAt. */
  ownRateAt: number | null;
  /** #0 only: what its own getBlockTime(param) last answered, so that the clock-skew measurement inside the same vet does not ask #0 the same question again. */
  lastBlockTime: { param: number; res: { status: number; result?: unknown; err?: string } } | null;
}

export interface RpcFailoverSnapshot {
  cluster: FailoverCluster;
  status: "ok" | "rpc-degraded";
  reason: "primary-active" | "on-fallback" | "all-endpoints-down" | "stale-blockhash";
  active: string; // redacted
  activeIndex: number;
  endpoints: Array<{
    index: number;
    url: string; // redacted
    suspectAhead: boolean;
    confirmed: boolean; // freshness established; unconfirmed endpoints serve reads only
    state: EpState;
    consecutiveFailures: number;
    /** Transient (non-quota) 429s seen since boot. */
    rateLimitedCount: number;
    downForMs: number;
    lastError: string | null;
    slot: number | null;
    slotLag: number | null;
    /** Its last getLatestBlockhash reply was stale; skipped for blockhashes until `blockhashRetryInMs`. */
    blockhashStale: boolean;
    blockhashRetryInMs: number;
    blockhashLagSlots: number | null;
  }>;
  floorSlot: number | null; // highest accepted slot (public chain data)
  /** Chain speed in slots/s: measured (null until then), the configured bound, and the ceiling's rate (with HEADROOM). */
  slotRate: { measured: number | null; corroborated: boolean; bound: number; ceiling: number; measuredAgoMs: number | null };
  switches: number;
  lastSwitchAt: string | null;
}

export class RpcFailover {
  private readonly eps: Endpoint[];
  private readonly base: FetchLike;
  private readonly now: () => number;
  private readonly cfg: Required<
    Pick<
      RpcFailoverOptions,
      | "maxSlotLag"
      | "maxBlockhashLag"
      | "slotCheckIntervalMs"
      | "primaryRetryMs"
      | "backoffBaseMs"
      | "backoffMaxMs"
      | "networkErrorThreshold"
      | "probeTimeoutMs"
      | "slotsPerSecond"
      | "rateRefreshMs"
      | "pinMs"
      | "floorReseedMs"
      | "allDownAlertMs"
      | "rateLimitCooldownMs"
      | "rateLimitWaitMaxMs"
      | "rateLimitJitterMs"
      | "clockSkewAllowanceSec"
    >
  >;
  private readonly expectedGenesis: string;
  private readonly cluster: FailoverCluster;
  private readonly strict: boolean;
  private readonly log: (line: string) => void;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly deadline: (ms: number) => { signal: AbortSignal; cancel: () => void };
  private readonly urls: readonly string[];
  private active = 0;
  private switches = 0;
  private lastSwitchAt: number | null = null;
  private lastPrimaryProbeAt = 0;
  private allDownLoggedAt = 0;
  private rpcId = 1;
  /** Highest slot ever observed on any endpoint. Never expires, never projected: the chain only moves forward. */
  private floorSlot: number | null = null;
  /** N1: the plausibility line is anchored HERE, set at first corroboration or a hatch reseed, never by a raise. */
  /** Was the current floor corroborated by two agreeing genesis-verified endpoints (vs raised by a sole live one)? */
  private floorCorroborated = false;
  private floorSource: number | null = null;
  /** D12: the floor was last set by a lone fallback's own block time (maybeReseedFromBlockTime), with no agreement since.
   *  Such a floor only ranks fallbacks; while it stands, writes round-robin over the confirmed fallbacks. */
  private floorReseeded = false;
  private writeRR = 0;
  /** Keeper wall-clock error vs the chain, measured once from an endpoint that agrees with a peer (both at head). */
  private skewSec = 0;
  /** Whether the skew came from #0's own block time (kept for diagnostics). D12: no measured skew ever enters #0's block-age test, whoever measured it. */
  private skewFromPrimary = false;
  private skewMeasured = false;
  /** |skew| beyond the allowance: every FALLBACK block-time path is switched off (loudly). #0's own test is never switched off (D12). */
  private blockTimeDisabled = false;
  private anchor: { slot: number; at: number } | null = null;
  private allDownSince: number | null = null;
  /** When a stale-blockhash cooldown last got a forced probe (#422): at most one per backoffBaseMs. */
  private lastBhForcedProbeAt = 0;
  private allDownAlertedAt = 0;
  private pin: { idx: number; until: number } | null = null;
  /** r20: the last transient 429 #0's OWN vet probe got (seq counts them), kept so the request that asked #0 through that vet gets it back. */
  private p0Probe429: { seq: number; body: string; retryAfter: string | null } = { seq: 0, body: "", retryAfter: null };
  /** Chain speed (slots/s) from getRecentPerformanceSamples; null until measured. */
  private measuredRate: number | null = null;
  /** Measured from two agreeing endpoints (may exceed the bound) or from one (capped at the bound). */
  private rateCorroborated = false;
  private rateAt = Number.NEGATIVE_INFINITY; // when the shared chain-speed measurement was last ATTEMPTED
  private aboveCeilingAlertAt = 0;

  constructor(opts: RpcFailoverOptions) {
    if (opts.urls.length === 0) throw new Error("RpcFailover: at least one endpoint URL is required");
    this.cluster = opts.cluster;
    this.strict = opts.strictRedact === true;
    this.urls = [...opts.urls];
    this.base = opts.base ?? ((i, init) => fetch(i, init));
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.deadline =
      opts.deadline ??
      ((ms) => {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), Math.max(0, ms));
        return { signal: ctl.signal, cancel: () => clearTimeout(timer) };
      });
    this.expectedGenesis = opts.expectedGenesis ?? GENESIS_HASH[opts.cluster];
    this.cfg = {
      maxSlotLag: opts.maxSlotLag ?? 50,
      maxBlockhashLag: opts.maxBlockhashLag ?? 75,
      slotCheckIntervalMs: opts.slotCheckIntervalMs ?? 10_000,
      primaryRetryMs: opts.primaryRetryMs ?? 30_000,
      backoffBaseMs: opts.backoffBaseMs ?? 2_000,
      backoffMaxMs: opts.backoffMaxMs ?? 300_000,
      networkErrorThreshold: opts.networkErrorThreshold ?? 3,
      probeTimeoutMs: opts.probeTimeoutMs ?? 5_000,
      slotsPerSecond: opts.slotsPerSecond ?? DEFAULT_MAX_SLOTS_PER_SECOND,
      rateRefreshMs: opts.rateRefreshMs ?? 600_000,
      pinMs: opts.pinMs ?? 60_000,
      floorReseedMs: opts.floorReseedMs ?? 300_000,
      allDownAlertMs: opts.allDownAlertMs ?? 120_000,
      rateLimitCooldownMs: opts.rateLimitCooldownMs ?? 2_000,
      rateLimitWaitMaxMs: opts.rateLimitWaitMaxMs ?? 3_000,
      rateLimitJitterMs: opts.rateLimitJitterMs ?? 250,
      clockSkewAllowanceSec: opts.clockSkewAllowanceSec ?? 10,
    };
    this.log = opts.log ?? ((l) => console.error(l));
    this.eps = opts.urls.map((url, idx) => ({
      idx,
      url,
      label: redactUrl(url, this.strict),
      // EVERY endpoint (primary included) is vetted (genesis + slot) before first use.
      verified: false,
      confirmed: false,
      genesisOk: false,
      suspectAhead: false,
      contested: false,
      laggingSince: null,
      rawSlot: null,
      rateLimitedCount: 0,
      rlUntil: 0,
      rawAt: 0,
      refused: false,
      consecutiveFailures: 0,
      downs: 0,
      probeFailures: 0,
      backoffExp: 0,
      downUntil: 0,
      lastError: null,
      slot: null,
      slotAt: 0,
      lastVetAt: 0,
      vetting: null,
      bhStale: false,
      bhStaleUntil: 0,
      bhBackoffExp: 0,
      bhLag: null,
      ownRate: null,
      ownRateAt: null,
      lastBlockTime: null,
    }));
  }

  /** Speed for the plausibility ceiling (before HEADROOM): measured, else the configured bound. */
  private ceilRate(): number {
    return this.measuredRate ?? this.cfg.slotsPerSecond;
  }

  /**
   * D12: speed for the PRIMARY's block-age bound: the nominal speed (or the configured bound if lower), never the measured one.
   * The bound is generous by design (its block time is the primary's only freshness test), so the slowest plausible speed is right.
   */
  private primaryAgeRate(): number {
    return Math.min(this.cfg.slotsPerSecond, NOMINAL_SLOTS_PER_SECOND);
  }

  /**
   * D12: speed for projecting the PRIMARY's own slot (its blockhash check) and for its 20-slot clock term: what #0 itself
   * reported, capped at the configured bound, else the nominal speed. Never measuredRate: fallbacks can set that.
   */
  private primaryProjRate(): number {
    const own = this.eps[0].ownRate;
    return own === null ? this.primaryAgeRate() : Math.min(own, this.cfg.slotsPerSecond);
  }

  /** Speed for projecting an observation forward: measured, else the nominal speed (never the upper bound). */
  private projRate(): number {
    return this.measuredRate ?? Math.min(this.cfg.slotsPerSecond, NOMINAL_SLOTS_PER_SECOND);
  }

  /** Pass as `new Connection(primaryUrl, { fetch: failover.fetch })`. */
  readonly fetch: FetchLike = (input, init) => this.doFetch(input, init);

  // ── helpers ───────────────────────────────────────────────────────────────

  private scrub(msg: string): string {
    return redactText(msg, this.urls, this.strict);
  }

  private logLine(msg: string): void {
    this.log(`[rpc-failover:${this.cluster}] ${this.scrub(msg)}`);
  }

  private cooldown(ep: Endpoint): number {
    return Math.min(this.cfg.backoffMaxMs, this.cfg.backoffBaseMs * 2 ** ep.backoffExp);
  }

  private markDown(ep: Endpoint, reason: string, retryMs: number | null = null): void {
    // probe paths (vet getSlot / getGenesisHash) report a 429 as "HTTP 429 <body>": same split as doFetch, and (r20) the same cooldown: the
    // probe's own Retry-After (a fixed 2 s ignored it: council keeper548-r19 #3)
    if (/^HTTP 429\b/.test(reason) && !RpcFailover.is429Quota(reason)) {
      this.markRateLimited(ep, retryMs, reason);
      return;
    }
    const t = this.now();
    const wait = this.cooldown(ep);
    ep.downs++;
    ep.backoffExp = Math.min(ep.backoffExp + 1, 30);
    ep.downUntil = t + wait;
    ep.verified = false; // re-vet (genesis + slot) before reuse
    ep.lastError = this.scrub(reason);
    this.logLine(`endpoint #${ep.idx} ${ep.label} DOWN (${ep.lastError}); retry in ${Math.round(wait / 1000)}s`);
  }

  private markGood(ep: Endpoint): void {
    ep.consecutiveFailures = 0;
    ep.backoffExp = 0;
    ep.downUntil = 0;
    ep.lastError = null;
  }

  private setActive(ep: Endpoint, why: string): void {
    if (this.active === ep.idx) return;
    const from = this.eps[this.active];
    this.active = ep.idx;
    this.switches++;
    this.lastSwitchAt = this.now();
    this.logLine(`ACTIVE ENDPOINT ${from.label} -> #${ep.idx} ${ep.label} (${why})`);
  }

  /** Recent (<60 s) observations of the other genesis-verified endpoints, projected to now. */
  private recentOthers(except: Endpoint, skipLagging = false): number[] {
    const t = this.now();
    const out: number[] = [];
    for (const o of this.eps) {
      if (o === except || o.slot === null || o.refused || !o.genesisOk) continue;
      // skipLagging: a lagging endpoint is never evidence that another one is ahead (but it still counts as agreement)
      if (skipLagging && (o.laggingSince !== null || o.contested)) continue;
      const age = t - o.slotAt;
      if (age > 60_000) continue;
      out.push(o.slot + Math.floor((age / 1000) * this.projRate()));
    }
    return out;
  }

  /**
   * One probe. `peerRead`: the call is a FALLBACK's flow reading #0 (its slot / chain speed ranks fallbacks). D12 (r20): such a read is not
   * made while #0 is cooling down (a transient 429's Retry-After, or down by its own evidence): a lone #0 is not asked then, and #0 is judged
   * by its own vet only, so the read could only cost #0 a request inside the window its server asked us to stay out of.
   * A non-200 reply's Retry-After is returned (retryMs) so a probe's 429 gets the cooldown it asks for, as a keeper request's 429 does.
   */
  private async rpc(ep: Endpoint, method: string, params?: unknown[], peerRead = false): Promise<{ status: number; result?: unknown; err?: string; retryMs?: number | null }> {
    if (peerRead && ep.idx === 0 && this.now() < ep.downUntil) return { status: 0, err: "not asked: #0 is cooling down" };
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.cfg.probeTimeoutMs);
    try {
      const res = await this.base(ep.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: this.rpcId++, method, params: params ?? (method === "getSlot" ? [{ commitment: "confirmed" }] : []) }),
        signal: ctl.signal,
      });
      if (res.status !== 200) {
        let body = "";
        try {
          body = (await res.text()).slice(0, 120);
        } catch {
          /* ignore */
        }
        if (ep.idx === 0 && !peerRead && res.status === 429 && !RpcFailover.is429Quota(body)) {
          this.p0Probe429 = { seq: this.p0Probe429.seq + 1, body, retryAfter: res.headers?.get?.("retry-after") ?? null };
        }
        return { status: res.status, err: `HTTP ${res.status} ${body}`.trim(), retryMs: this.retryAfterMs(res) };
      }
      const j = (await res.json()) as { result?: unknown; error?: { message?: string } };
      if (j.error) return { status: 200, err: `rpc error: ${j.error.message ?? "unknown"}` };
      return { status: 200, result: j.result };
    } catch (e) {
      return { status: 0, err: `network: ${e instanceof Error ? e.message : String(e)}` };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Genesis (once per outage) + slot-freshness check. Resolves true when the endpoint may carry traffic. */
  private vet(ep: Endpoint): Promise<boolean> {
    if (ep.vetting) return ep.vetting;
    ep.vetting = this.doVet(ep).finally(() => {
      ep.vetting = null;
    });
    return ep.vetting;
  }

  /** Record an ACCEPTED slot (genesis-verified, plausible). Only here may the floor move. */
  private accept(ep: Endpoint, slot: number, at?: number): void {
    const t = at ?? this.now();
    ep.slot = slot;
    ep.slotAt = t;
    if (this.floorSlot === null) this.anchor = { slot, at: t };
    if (this.floorSlot === null || slot > this.floorSlot) this.floorSlot = slot; // raises do NOT move the anchor
  }

  /**
   * Highest slot any reply may show now: a FIXED line from the anchor (slot, time) at the chain's measured speed with
   * HEADROOM, plus 2x the lag bound. Because accepted raises never move the anchor, a lying endpoint cannot creep the
   * floor upward vet by vet: the most it can ever add is this line's own slack (100 slots + 15% of the chain's speed).
   */
  private floorCeiling(): number | null {
    if (this.anchor === null) return null;
    return this.anchor.slot + ((this.now() - this.anchor.at) / 1000) * this.ceilRate() * HEADROOM + 2 * this.cfg.maxSlotLag;
  }

  /** One endpoint's own report of the chain's speed: slots per second over its last five ~60 s samples. */
  private async reportedRate(ep: Endpoint, record: boolean): Promise<number | null> {
    // D12: #0's own speed (ownRate / ownRateAt) is written only by #0's own vet (record = true); a fallback's flow may read #0's report
    // (it ranks fallbacks) but never stores it, so its timing and its presence cannot move what #0's own state says.
    if (record) ep.ownRateAt = this.now();
    const r = await this.rpc(ep, "getRecentPerformanceSamples", [5], ep.idx === 0 && !record);
    if (r.err !== undefined || !Array.isArray(r.result)) return null;
    let slots = 0;
    let secs = 0;
    for (const x of r.result as Array<{ numSlots?: unknown; samplePeriodSecs?: unknown }>) {
      if (typeof x?.numSlots !== "number" || typeof x?.samplePeriodSecs !== "number" || x.samplePeriodSecs <= 0) continue;
      slots += x.numSlots;
      secs += x.samplePeriodSecs;
    }
    const rate = secs > 0 ? slots / secs : NaN;
    if (!Number.isFinite(rate) || rate <= 0) return null;
    if (record) ep.ownRate = rate;
    return rate;
  }

  /**
   * Measure the chain's speed from endpoints that just agreed on the slot. Two reports that agree with each other are
   * believed (the larger, so the ceiling stays an upper bound); a lone report, or two that disagree, is capped at the
   * configured bound, so no single endpoint can loosen the ceiling. A failed measurement keeps the previous one.
   */
  private async measureRate(eps: readonly Endpoint[], force = false, recordPrimary = false, known?: { ep: Endpoint; rate: number | null }): Promise<void> {
    const t = this.now();
    if (!force && this.measuredRate !== null && t - this.rateAt < this.cfg.rateRefreshMs) return;
    this.rateAt = t; // also rate-limits retries when no endpoint answers
    const rates = (await Promise.all(eps.slice(0, 2).map((e) => known !== undefined && known.ep === e ? known.rate : this.reportedRate(e, e.idx !== 0 || recordPrimary)))).filter((r): r is number => r !== null);
    if (rates.length === 0) return;
    const hi = Math.max(...rates);
    const corroborated = rates.length === 2 && hi - Math.min(...rates) <= RATE_AGREEMENT * hi;
    const rate = corroborated ? Math.min(hi, MAX_MEASURED_SLOTS_PER_SECOND) : Math.min(hi, this.cfg.slotsPerSecond);
    const prev = this.measuredRate;
    this.measuredRate = rate;
    this.rateCorroborated = corroborated;
    if (prev === null || Math.abs(rate - prev) > 0.1 * prev) {
      this.logLine(`chain speed ${rate.toFixed(2)} slots/s (${corroborated ? "two endpoints agree" : `uncorroborated: capped at ${this.cfg.slotsPerSecond}`}${prev === null ? "" : `; was ${prev.toFixed(2)}`}); plausibility ceiling ${(rate * HEADROOM).toFixed(2)} slots/s`);
    }
  }

  /**
   * Quiet probes of the other endpoints for a first baseline. Each peer is GENESIS-checked first (a wrong-cluster
   * peer is refused and contributes nothing); slots are returned, not stored, so nothing here can touch the floor.
   * D12: this is a FALLBACK's flow, so #0 is only ever READ here: a probe of #0 that fails, mismatches or answers nonsense contributes no
   * slot and changes nothing about #0 (no strike, no markDown, no refuse, no genesisOk, no lastVetAt); #0 is judged by its own vet only.
   */
  private async peerSlots(except: Endpoint): Promise<Array<{ ep: Endpoint; slot: number }>> {
    const t = this.now();
    const out: Array<{ ep: Endpoint; slot: number }> = [];
    await Promise.all(
      this.eps
        .filter((o) => o !== except && !o.refused && t >= o.downUntil)
        .map(async (o) => {
          if (o.idx === 0) {
            if (!o.genesisOk) {
              const g = await this.rpc(o, "getGenesisHash", undefined, true);
              if (g.err !== undefined || g.result !== this.expectedGenesis) return; // not recorded, not refused: #0's own vet decides
            }
            const r = await this.rpc(o, "getSlot", undefined, true);
            if (r.err === undefined && typeof r.result === "number") out.push({ ep: o, slot: r.result });
            return;
          }
          if (!o.genesisOk) {
            const g = await this.rpc(o, "getGenesisHash");
            if (g.err !== undefined || typeof g.result !== "string") {
              this.markDown(o, g.err ?? "genesis probe returned no hash", g.retryMs ?? null); // N2: backoff, so dead peers are not re-probed every vet
              return;
            }
            if (g.result !== this.expectedGenesis) {
              this.refuse(o, g.result);
              return;
            }
            o.genesisOk = true;
          }
          const r = await this.rpc(o, "getSlot");
          if (r.err === undefined && typeof r.result === "number") out.push({ ep: o, slot: r.result });
          else this.slotProbeFailed(o, r.err ?? "slot probe returned no slot", r.retryMs ?? null); // a struck peer just contributes no slot
        }),
    );
    return out;
  }

  private refuse(ep: Endpoint, genesis: string): void {
    ep.refused = true;
    ep.lastError = `cluster mismatch: genesis ${genesis.slice(0, 8)}... != expected ${this.expectedGenesis.slice(0, 8)}...`;
    this.logLine(`endpoint #${ep.idx} ${ep.label} REFUSED (${ep.lastError}); it will never be used`);
  }

  /** Escape hatch: every endpoint rejected as lagging for floorReseedMs yet they agree -> the floor was wrong, re-seed. */
  private maybeReseedFloor(): void {
    const t = this.now();
    const live = this.eps.filter((e) => !e.refused);
    if (live.length < 2 || live.some((e) => e.laggingSince === null || t - e.laggingSince < this.cfg.floorReseedMs || e.rawSlot === null)) return;
    const raws = live.map((e) => e.rawSlot as number).sort((x, y) => x - y);
    const ats = live.map((e) => e.rawAt);
    // replies were taken at different moments; allow the chain's own movement between them on top of maxSlotLag
    const tolerance = this.cfg.maxSlotLag + HEADROOM * this.ceilRate() * ((Math.max(...ats) - Math.min(...ats)) / 1000);
    if (raws[raws.length - 1] - raws[0] > tolerance) return;
    const proj = raws;
    // SAFE CHOICE, deliberately: the median of the RAW replies, not of replies projected forward by elapsed time. The
    // replies are hatch-old and a projection would assume the chain advanced at the full rate since; a floor that is
    // slightly low is harmless (the lag check merely gets looser by seconds), one too high re-creates the very lockout
    // this hatch exists to break.
    const median = raws[Math.floor(raws.length / 2)]; // unprojected: a floor slightly low is safe, one too high is the bug being repaired
    this.logLine(`[ALERT] every endpoint has been rejected as lagging for >= ${Math.round(this.cfg.floorReseedMs / 1000)}s but they agree with each other (slots ${proj.join(",")}); the slot floor ${this.floorSlot} was wrong, re-seeding it to ${median}`);
    this.floorSlot = median;
    this.anchor = { slot: median, at: t };
    this.floorCorroborated = true;
    this.floorReseeded = false;
    for (const e of live) {
      e.laggingSince = null;
      e.downUntil = 0;
    }
  }

  /**
   * Escape hatch 2 (2026-12-10): ONE endpoint answers slots, every other is silent (quota / network / rate limit), and the
   * one that answers has been rejected (suspect-ahead or lagging) for floorReseedMs. maybeReseedFloor needs two answering
   * endpoints, so it can never fire, and the anchor/floor never moves again: on 2026-12-09/10 the Helius key ran out, the
   * ceiling kept extrapolating a 2.85 slots/s measurement while devnet ran ~4.15, and public devnet (the only live endpoint)
   * was "suspect-ahead" for ~15 h, with no pushes. The arbiter is the same one the boot path uses for a lone endpoint
   * (floor === null): the endpoint's OWN block time for slot-20 must be fresh by the keeper's clock. A node can only pass
   * that by serving a slot whose block time is now, i.e. the head. The re-seeded floor is uncorroborated and (D12) only
   * ranks fallbacks: the primary is never judged against it, and a fallback with its own fresh block time that lags it is
   * served as `contested` (writes round-robin) instead of being locked out.
   */
  private async maybeReseedFromBlockTime(ep: Endpoint, slot: number): Promise<boolean> {
    const t = this.now();
    if (ep.laggingSince === null || t - ep.laggingSince < this.cfg.floorReseedMs) return false;
    if (this.blockTimeDisabled) return false; // clock untrusted: only agreement can repair the floor
    const otherAnswered = this.eps.some(
      (o) => o !== ep && !o.refused && o.genesisOk && o.rawSlot !== null && t - o.rawAt < this.cfg.floorReseedMs,
    );
    if (otherAnswered) return false; // a peer is answering slots: agreement (maybeReseedFloor) is the arbiter
    if ((await this.blockTimeFresh(ep, slot, false)) !== "fresh") return false;
    this.logLine(
      `[ALERT] endpoint #${ep.idx} is the only endpoint answering and has been rejected for >= ${Math.round(this.cfg.floorReseedMs / 1000)}s, ` +
        `but its own block time puts slot ${slot} at the chain head: the slot floor ${this.floorSlot} / ceiling was wrong, re-seeding it to ${slot} (uncorroborated)`,
    );
    this.floorSlot = slot;
    this.anchor = { slot, at: this.now() };
    this.floorCorroborated = false;
    this.floorReseeded = true; // D12: ranks fallbacks only; the primary never compares against it
    this.floorSource = ep.idx;
    ep.laggingSince = null;
    ep.suspectAhead = false;
    // The stale measured speed is what drifted the ceiling: re-measure from this endpoint's own report (a lone report is
    // capped at slotsPerSecond, so it cannot loosen the ceiling beyond the configured bound). Without this the guard trips
    // again ~2 min later and the keeper flaps (down floorReseedMs of every few minutes).
    await this.measureRate([ep], true);
    return true;
  }

  /**
   * A failed getSlot probe. A TRANSIENT failure (network error / probe timeout / HTTP 5xx) on an endpoint that passed
   * its last vet is a strike, not an outage: it keeps serving on that check until networkErrorThreshold consecutive
   * probes fail (the same tolerance a failed call gets). 10 Dec 2026: with the Helius mainnet key dead, public mainnet
   * was the only live price source; it stalls 3-12 s on ~1 call in 10, and each 5 s probe timeout marked it DOWN, so
   * every mainnet read failed ("all endpoints down") and no market could push. Strikes are cleared only by a passing
   * vet, so an endpoint whose slot check keeps failing cannot keep serving on successful calls: freshness is skipped
   * for at most (threshold - 1) probe intervals. Never-verified endpoints, 401/403, 429 and bad replies are unchanged.
   * Returns true when the endpoint stays usable.
   */
  private slotProbeFailed(ep: Endpoint, err: string, retryMs: number | null = null): boolean {
    if (this.isAuthFailure(err)) {
      this.authFail(ep, err);
      return false;
    }
    const transient = /^network: /.test(err) || /^HTTP (500|502|503|504)\b/.test(err);
    if (!transient || !ep.verified) {
      this.markDown(ep, err, retryMs);
      return false;
    }
    ep.probeFailures++;
    if (ep.probeFailures >= this.cfg.networkErrorThreshold) {
      const n = ep.probeFailures;
      ep.probeFailures = 0;
      this.markDown(ep, `${n} consecutive probe failures: ${err}`);
      return false;
    }
    ep.lastVetAt = this.now(); // next probe after the normal interval, not on every request
    ep.lastError = this.scrub(err);
    this.logLine(`endpoint #${ep.idx} ${ep.label} slot probe failed (${ep.lastError}); strike ${ep.probeFailures}/${this.cfg.networkErrorThreshold}, still serving on its last check`);
    return true;
  }

  private isAuthFailure(err: string): boolean {
    return /\bHTTP (401|403)\b/.test(err) && !/max usage reached|rate limit|quota/i.test(err);
  }

  /** F7: 401/403 is a revoked or wrong key, not a blip. Loud, parked at the maximum cooldown, and we fall back. */
  private authFail(ep: Endpoint, err: string): void {
    ep.backoffExp = 30;
    this.logLine(`[ALERT] endpoint #${ep.idx} ${ep.label} AUTH FAILURE (${err.slice(0, 80)}): key revoked or wrong? falling back; fix the key`);
    this.markDown(ep, `auth failure: ${err}`);
  }

  private async doVet(ep: Endpoint): Promise<boolean> {
    if (ep.idx === 0) ep.lastBlockTime = null; // (only an answer given during THIS vet may stand in for a second request)
    if (!ep.genesisOk) {
      const g = await this.rpc(ep, "getGenesisHash");
      if (g.err !== undefined || typeof g.result !== "string") {
        const err = g.err ?? "genesis probe returned no hash";
        if (this.isAuthFailure(err)) this.authFail(ep, err);
        else this.markDown(ep, err, g.retryMs ?? null);
        return false;
      }
      if (g.result !== this.expectedGenesis) {
        this.refuse(ep, g.result);
        return false;
      }
      ep.genesisOk = true;
    }
    const s = await this.rpc(ep, "getSlot");
    if (s.err !== undefined || typeof s.result !== "number") {
      return this.slotProbeFailed(ep, s.err ?? "slot probe returned no slot", s.retryMs ?? null);
    }
    const slot = s.result;
    ep.lastVetAt = this.now();
    ep.rawSlot = slot;
    ep.rawAt = this.now();
    let confirmed = false;

    if (this.floorSlot === null) {
      // First baseline: this endpoint's slot must be corroborated by another GENESIS-VERIFIED endpoint within
      // maxSlotLag, or by a fresh block time. A lone (possibly bogus) reply never sets the floor.
      // D12 (timing): everything about #0 that is read from #0 (its block age, its own chain speed, when it answered) is read right after #0
      // answered, BEFORE the peers are probed. A fallback that is slow (a probe that hangs until its timeout) must not add its delay to
      // #0's age or observation time; nothing a fallback does may change how #0 is judged.
      const ownFresh = ep.idx === 0 ? await this.blockTimeFresh(ep, slot) : null;
      if (ownFresh === "stale") return false;
      let ownRateNow: { ep: Endpoint; rate: number | null } | undefined;
      if (ep.idx === 0 && (ep.ownRateAt === null || this.now() - ep.ownRateAt >= this.cfg.rateRefreshMs)) ownRateNow = { ep, rate: await this.reportedRate(ep, true) };
      const answeredAt = ep.idx === 0 ? this.now() : null;
      const peers = await this.peerSlots(ep);
      const agreePeers = peers.filter((p) => Math.abs(p.slot - slot) <= this.cfg.maxSlotLag);
      const agree = agreePeers.map((p) => p.slot);
      if (agree.length > 0) {
        // D12: #0 is judged by its own block time on the first vet too (above); a fallback that agrees with its slot must not skip that test.
        this.accept(ep, slot, answeredAt ?? undefined);
        await this.measureRate([ep, agreePeers[0].ep], false, false, ownRateNow);
        const hi = Math.max(slot, ...agree);
        if (hi > (this.floorSlot ?? 0)) this.floorSlot = hi; // corroborated by a second genesis-verified endpoint
        this.floorCorroborated = true;
        this.floorSource = ep.idx;
        confirmed = true;
        await this.measureSkew(ep, slot);
      } else {
        const fresh = ownFresh ?? (await this.blockTimeFresh(ep, slot));
        if (fresh === "stale") return false;
        // (A lone peer ahead of this endpoint is NOT used as a lower bound: one uncorroborated reply must never be able to
        // make an honest endpoint look lagging. R153 round 4 reverted the N3 lower-bound behaviour.)
        if (fresh === "fresh") {
          this.accept(ep, slot, answeredAt ?? undefined);
          this.floorCorroborated = false;
          this.floorSource = ep.idx;
          confirmed = true;
        } else {
          // Nothing to corroborate with. The operator's primary is trusted as before (no floor is set from an
          // unverified lone reply); an uncorroborated fallback may be read from, never sent through.
          ep.slot = slot;
          ep.slotAt = answeredAt ?? this.now();
          confirmed = ep.idx === 0;
        }
      }
    } else if (ep.idx === 0) {
      // D12 (11 Dec 2026): the primary is judged ONLY on its own evidence: transport failures (callers / markDown) and its
      // own block time against the LOCAL clock (stale -> down). It is never compared with a fallback's slot, floor or block
      // time: four council rounds (r6 MED1, r7 A2, fresh2 S1/S4) found a lying fallback holding sends through that
      // comparison. A healthy primary resets the floor/anchor to its own slot (fallbacks are ranked against it).
      const fresh = await this.blockTimeFresh(ep, slot);
      if (fresh === "stale") return false;
      const t = this.now();
      const agreeing = this.recentOthers(ep).filter((o) => Math.abs(o - slot) <= this.cfg.maxSlotLag);
      ep.slot = slot;
      ep.slotAt = t;
      this.floorSlot = slot;
      this.anchor = { slot, at: t };
      // The operator's primary is the reference while it is healthy (as with no failover, a lying primary is trusted).
      this.floorCorroborated = true;
      this.floorReseeded = false;
      this.floorSource = 0;
      if (agreeing.length > 0) await this.measureSkew(ep, slot);
      // #0's own chain speed (it projects #0's slot) refreshes on #0's OWN clock (ownRateAt) and is recorded here only. The shared
      // measuredRate (ranks fallbacks via the ceiling; never judges the primary) is refreshed when ITS clock is due, from #0's report
      // (not recorded again) and, if that is capped, an agreeing peer: that peer work (fallback I/O) runs detached, so no fallback
      // delays #0's vet or what #0 is judged by.
      const ownDue = ep.ownRateAt === null || t - ep.ownRateAt >= this.cfg.rateRefreshMs;
      if (t - this.rateAt >= this.cfg.rateRefreshMs) {
        await this.measureRate([ep], true, ownDue);
        if (this.measuredRate !== null && this.measuredRate >= this.cfg.slotsPerSecond) void this.corroborateRate(ep, slot);
      } else if (ownDue) {
        await this.reportedRate(ep, true);
      }
      ep.suspectAhead = false;
      confirmed = true; // fresh, or block time unavailable (trusted as with no failover)
    } else {
      // Fallbacks only from here (D12): floor / ceiling / agreement comparisons RANK fallbacks; they never touch the primary.
      // (a) plausibility: a reply far above what the chain could have reached since the floor was set is
      //     suspect-ahead. It is treated as down, logged, and NEVER raises the floor.
      const ceil = this.floorCeiling() as number;
      // Two genesis-verified endpoints agreeing above the ceiling outrank the keeper's own estimate of the chain's speed.
      let aboveCeilingAgree: number[] = [];
      if (slot > ceil) {
        const peers = (await this.peerSlots(ep)).filter((p) => Math.abs(p.slot - slot) <= this.cfg.maxSlotLag);
        if (peers.length > 0) {
          aboveCeilingAgree = peers.map((p) => p.slot);
          const t = this.now();
          const was = this.ceilRate();
          await this.measureRate([ep, peers[0].ep], true);
          if (t - this.aboveCeilingAlertAt >= 300_000) {
            this.aboveCeilingAlertAt = t;
            this.logLine(
              `[ALERT] endpoints #${ep.idx} and #${peers[0].ep.idx} agree at slot ~${slot}, above the plausibility ceiling ${Math.floor(ceil)} ` +
                `(assumed <= ${(was * HEADROOM).toFixed(2)} slots/s): the chain is faster than assumed or the keeper clock stepped back; ` +
                `re-anchoring (chain speed now ${this.ceilRate().toFixed(2)} slots/s)`,
            );
          }
        }
      }
      if (slot > ceil && aboveCeilingAgree.length === 0) {
        if (ep.laggingSince === null) ep.laggingSince = this.now();
        if (!(await this.maybeReseedFromBlockTime(ep, slot))) {
          ep.suspectAhead = true;
          this.markDown(ep, `suspect-ahead: slot ${slot} exceeds what the chain can have reached (${Math.floor(ceil)}); floor ${this.floorSlot} unchanged`);
          this.maybeReseedFloor();
          return false;
        }
      }
      ep.suspectAhead = false;
      const t = this.now();
      const others = this.recentOthers(ep);
      const agreeing = [...others.filter((o) => Math.abs(o - slot) <= this.cfg.maxSlotLag), ...aboveCeilingAgree];
      // (a2) corroborated raises only: a reply more than maxSlotLag above EVERY other recent endpoint is believed only
      //      if another endpoint agrees with it, or if it is the only live endpoint (nothing to compare against).
      const aheadRef = this.recentOthers(ep, true);
      if (aheadRef.length > 0 && agreeing.length === 0 && slot - Math.max(...aheadRef) > this.cfg.maxSlotLag) {
        ep.suspectAhead = true;
        if (ep.laggingSince === null) ep.laggingSince = t;
        this.markDown(ep, `suspect-ahead: slot ${slot} is ${slot - Math.max(...aheadRef)} above every other endpoint and none agrees (uncorroborated)`);
        this.maybeReseedFloor();
        return false;
      }
      // (b) lower bound: never more than maxSlotLag below the highest accepted slot (no expiry) ...
      const floor = this.floorSlot as number; // non-null: the first-baseline branch took every vet with no floor
      let contested = false;
      if (floor - slot > this.cfg.maxSlotLag) {
        // ... unless that floor was raised by a SOLE fallback (uncorroborated) and two agreeing endpoints contradict it:
        // then the floor was the lie: overturn it. (D12: no endpoint's own block time overturns a floor any more.)
        if (!this.floorCorroborated && agreeing.length > 0) {
          const base = Math.min(slot, ...agreeing);
          this.logLine(`[ALERT] slot floor ${floor} (from sole-source endpoint #${this.floorSource}) overturned by agreement of two genesis-verified endpoints below it: endpoint #${ep.idx} is at ${slot}; floor and anchor reset to ${base}`);
          this.floorSlot = base;
          this.anchor = { slot: base, at: t };
          this.floorCorroborated = true;
          this.floorReseeded = false;
          this.floorSource = ep.idx;
        } else if (this.floorReseeded && this.floorSource !== ep.idx && (await this.blockTimeFresh(ep, slot, false)) === "fresh") {
          // D12: the floor is one fallback's block-time claim and this fallback's own block time is just as fresh:
          // undecidable from data. Serve it (writes round-robin), never let it raise the floor or count against others.
          contested = true;
        } else {
          ep.slot = slot;
          ep.slotAt = t;
          ep.contested = false;
          if (ep.laggingSince === null) ep.laggingSince = t;
          this.markDown(ep, `lagging: slot ${slot} is ${floor - slot} behind the highest slot seen ${floor} (max ${this.cfg.maxSlotLag})`);
          this.maybeReseedFloor();
          return false;
        }
      }
      if (contested) {
        ep.slot = slot;
        ep.slotAt = t;
        ep.contested = true;
        ep.laggingSince = null;
        ep.confirmed = true;
        ep.verified = true;
        ep.probeFailures = 0;
        this.markGood(ep);
        return true;
      }
      ep.contested = false;
      const raised = slot > (this.floorSlot ?? 0);
      this.accept(ep, slot);
      if (agreeing.length > 0) {
        // (2) re-anchor from agreement: slack is bounded by the interval since two endpoints last agreed.
        this.anchor = { slot: Math.min(slot, ...agreeing), at: t };
        this.floorCorroborated = true;
        this.floorSource = ep.idx;
        // a rate that was never measured / is due for a refresh: measure against an endpoint that just agreed
        if (t - this.rateAt >= this.cfg.rateRefreshMs) {
          // D12 (r20, council r19 #4): never an endpoint that is cooling down (#0's transient 429 window above all): a lone #0 is not asked then
          const peer = this.eps.find((o) => o !== ep && o.genesisOk && !o.refused && t >= o.downUntil && o.slot !== null && t - o.slotAt <= 60_000);
          if (peer) await this.measureRate([ep, peer]);
        }
      } else if (raised) {
        this.floorCorroborated = false;
        this.floorSource = ep.idx;
      }
      confirmed = agreeing.length > 0;
      if (agreeing.length > 0) {
        this.floorReseeded = false;
        await this.measureSkew(ep, slot);
      }
      if (!confirmed) {
        const fresh = await this.blockTimeFresh(ep, slot);
        if (fresh === "stale") return false;
        confirmed = fresh === "fresh";
      }
    }
    ep.laggingSince = null;
    ep.confirmed = confirmed;
    ep.verified = true;
    ep.probeFailures = 0;
    this.markGood(ep);
    return true;
  }

  /** Detached (D12): ask a peer to corroborate a capped chain speed. Never awaited by #0's vet; never records #0's own speed. */
  private async corroborateRate(ep: Endpoint, slot: number): Promise<void> {
    try {
      const peer = (await this.peerSlots(ep)).find((p) => Math.abs(p.slot - slot) <= this.cfg.maxSlotLag);
      if (peer) await this.measureRate([ep, peer.ep], true);
    } catch {
      /* ranking only: a failure changes nothing */
    }
  }

  /** Block time of slot-20 as seconds-old, corrected for the measured keeper clock error. null = unavailable/disabled. */
  private async blockAgeSec(ep: Endpoint, slot: number): Promise<number | null> {
    // D12: #0's block time is its only freshness test and is never corrected by a measured skew, so a skew measurement (which a
    // fallback can make, or force past the allowance with a bogus block time) can never switch it off.
    if (this.blockTimeDisabled && ep.idx !== 0) return null;
    const bt = await this.rpc(ep, "getBlockTime", [Math.max(0, slot - 20)]);
    if (ep.idx === 0) ep.lastBlockTime = { param: Math.max(0, slot - 20), res: bt };
    if (bt.err !== undefined || typeof bt.result !== "number") return null;
    return this.now() / 1000 - bt.result - (ep.idx === 0 ? 0 : this.skewSec); // D12: #0's age is its own block time vs the local clock, never corrected by a measured skew
  }

  /**
   * Measure the keeper's clock error ONCE, from an endpoint that agrees with a peer (so it is at the chain head):
   * the block 20 slots back should be 20/speed s old (8 s at 2.5/s). Beyond the allowance every fallback block-time path is disabled with an [ALERT]
   * (a skewed clock would let a lagging node pass as fresh, or a fresh one look stale). #0's own test uses neither the skew nor this switch (D12).
   */
  private async measureSkew(ep: Endpoint, slot: number): Promise<void> {
    if (this.skewMeasured || this.blockTimeDisabled) return;
    // D12 (timing): #0's own vet already asked #0 for this very block time; a fallback agreeing with #0 must not make #0's vet ask it again
    // (that second request, and whatever it costs when #0 is slow, would be time #0's next request waits for because a fallback exists).
    const param = Math.max(0, slot - 20);
    const bt = ep.idx === 0 && ep.lastBlockTime?.param === param ? ep.lastBlockTime.res : await this.rpc(ep, "getBlockTime", [param]);
    if (bt.err !== undefined || typeof bt.result !== "number") return;
    const skew = this.now() / 1000 - bt.result - 20 / (ep.idx === 0 ? this.primaryProjRate() : this.projRate());
    this.skewMeasured = true;
    this.skewFromPrimary = ep.idx === 0;
    this.logLine(`keeper clock vs chain: ${skew.toFixed(1)}s (allowance ${this.cfg.clockSkewAllowanceSec}s)`);
    if (Math.abs(skew) > this.cfg.clockSkewAllowanceSec) {
      this.blockTimeDisabled = true;
      this.logLine(`[ALERT] keeper clock is ${skew.toFixed(0)}s off the chain: block-time freshness checks are DISABLED (sends need peer agreement); fix NTP`);
    } else {
      this.skewSec = skew;
    }
  }

  /** Wall-clock anchor: the block time of a recent slot must be close to now. */
  private async blockTimeFresh(ep: Endpoint, slot: number, markStale = true): Promise<"fresh" | "stale" | "unknown"> {
    const ageSec = await this.blockAgeSec(ep, slot);
    if (ageSec === null) return "unknown";
    // lag bound + 20-slot offset (at the projection speed: lenient before measurement) + clock margin
    // D12: the primary gets a generous extra PRIMARY_BLOCK_AGE_SLACK_SEC (its block time is its only freshness test)
    const maxAge = (this.cfg.maxSlotLag + 20) / (ep.idx === 0 ? this.primaryAgeRate() : this.projRate()) + (ep.idx !== 0 && this.skewMeasured ? 4 : 10) + (ep.idx === 0 ? PRIMARY_BLOCK_AGE_SLACK_SEC : 0);
    if (ageSec > maxAge) {
      if (!markStale) return "stale";
      this.markDown(ep, `stale: block time of slot ${slot - 20} is ${Math.round(ageSec)}s old (max ${Math.round(maxAge)}s)`);
      return "stale";
    }
    return "fresh";
  }

  /** Would usable() answer true without probing the endpoint (no vet needed)? */
  private usableWithoutVet(ep: Endpoint): boolean {
    const t = this.now();
    return !ep.refused && t >= ep.downUntil && ep.verified && t - ep.lastVetAt < this.cfg.slotCheckIntervalMs;
  }

  private async usable(ep: Endpoint): Promise<boolean> {
    if (ep.refused) return false;
    const t = this.now();
    if (t < ep.downUntil) return false;
    // F2: the slot probe runs at most once per slotCheckIntervalMs, not once per request.
    if (ep.verified && t - ep.lastVetAt < this.cfg.slotCheckIntervalMs) return true;
    return this.vet(ep);
  }

  private readonly lastPeerProbeAt = new Map<number, number>();
  /**
   * While the slot floor was raised by one endpoint alone (uncorroborated), vet the idle fallbacks now and then: an honest
   * one that disagrees overturns a lying floor (see the overturn branch in vet). Without this a fallback that is not
   * `active` is only tried when the active one fails, so a liar that keeps answering keeps every send.
   */
  private maybeProbePeers(): void {
    if (this.floorCorroborated || this.floorSlot === null || this.active === 0) return;
    const t = this.now();
    for (const o of this.eps) {
      if (o.idx === 0 || o.idx === this.active || o.refused || t < o.downUntil) continue;
      if (t - (this.lastPeerProbeAt.get(o.idx) ?? 0) < this.cfg.primaryRetryMs) continue;
      this.lastPeerProbeAt.set(o.idx, t);
      o.verified = false;
      void this.vet(o);
    }
  }
  private maybeProbePrimary(): void {
    this.maybeProbePeers();
    if (this.active === 0) return;
    const p = this.eps[0];
    const t = this.now();
    if (p.refused || t < p.downUntil || t - this.lastPrimaryProbeAt < this.cfg.primaryRetryMs) return;
    // D12: a probe is one more sample of #0's own evidence that a lone #0 would not have had at this moment: only at #0's own vet cadence
    // (a verified #0 that was vetted less than slotCheckIntervalMs ago is not probed again just because a fallback is active).
    if (p.verified && t - p.lastVetAt < this.cfg.slotCheckIntervalMs) return;
    this.lastPrimaryProbeAt = t;
    // D12: a background probe is a vet like any other: it must not clear #0's `verified` (that would turn a transient getSlot failure,
    // a strike for a lone #0, into an immediate demotion only because a fallback happens to be active). Genesis is checked once (genesisOk).
    void this.vet(p).then((ok) => {
      if (ok) this.setActive(p, "primary recovered");
    });
  }

  /**
   * A 403 whose body is a JSON-RPC error about the REQUEST (invalid params / method blocked / size cap) rather than the
   * caller. 10 Dec 2026: PublicNode answers getMultipleAccounts over 10 keys with 403 {"code":-32602,"message":"A maximum
   * of 10 accounts..."}; the keeper read that as a revoked key and parked the endpoint for 300 s. Quota and plain auth
   * bodies are excluded, so a bad key or origin is still an auth failure.
   */
  static isRequestRejection(body: string): boolean {
    if (/max usage reached|rate limit|quota|api[- ]?key|unauthori[sz]ed|origin/i.test(body)) return false;
    // whole-endpoint auth / plan / IP refusals are about the caller, not the request: they must park the endpoint like a
    // bad key. Per-method refusals ("method not allowed", "request denied", "token mint ...") name no credential, plan or
    // IP, so they stay request-shaped and only skip that request.
    if (/\bip\b|invalid[\w ]{0,12}token|token[\w ]{0,12}(invalid|expired|missing|revoked)|(access|auth|bearer|jwt)[- ]?token|\bplan\b|upgrade|subscription|allow-?list|white-?list|credential|authenticat/i.test(body)) return false;
    try {
      const j = JSON.parse(body) as { error?: { code?: unknown; message?: unknown } };
      const code = j?.error?.code;
      const msg = typeof j?.error?.message === "string" ? j.error.message : "";
      return code === -32602 || code === -32601 || /maximum of \d+|request blocked|not (allowed|supported)/i.test(msg);
    } catch {
      return false;
    }
  }

  private static isQuota(status: number, body: string): boolean {
    if (status === 429) return true;
    return (status === 402 || status === 403) && /max usage reached|rate limit|quota/i.test(body);
  }

  /**
   * A 429 is either a SPENT QUOTA (Helius "max usage reached": nothing will succeed for hours, so back off exponentially)
   * or a TRANSIENT RATE LIMIT (public devnet "Connection rate limits exceeded" / "Too many requests": the window is ~10 s).
   * 2026-12-10: treating every 429 as a spent quota parked public devnet and Triton for up to 300 s after one burst, so a
   * keeper making ~1.4 devnet calls/s sat all-endpoints-down. Unknown 429 bodies are a rate limit (the cheap guess: a
   * wrong guess costs one request per cooldown, the other way costs minutes of no pushes).
   */
  static is429Quota(body: string): boolean {
    return /max usage reached|quota|credits|exceeded (your|the) (monthly|daily)|billing|plan limit/i.test(body);
  }

  /** Retry-After (seconds or HTTP date) in ms, or null. */
  private retryAfterMs(res: Response): number | null {
    const h = res.headers?.get?.("retry-after");
    if (!h) return null;
    const secs = Number(h);
    if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
    const at = Date.parse(h);
    return Number.isFinite(at) ? Math.max(0, at - this.now()) : null;
  }

  /** Transient rate limit: short fixed cooldown, no backoff escalation, no re-vet (the endpoint's freshness is unchanged). */
  private markRateLimited(ep: Endpoint, wantMs: number | null, reason: string): void {
    const t = this.now();
    const wait = Math.min(60_000, Math.max(1_000, wantMs ?? this.cfg.rateLimitCooldownMs));
    const was = t < ep.downUntil;
    ep.downUntil = Math.max(ep.downUntil, t + wait);
    ep.rlUntil = Math.max(ep.rlUntil, t + wait);
    ep.lastError = this.scrub(reason);
    ep.rateLimitedCount++;
    if (!was) this.logLine(`endpoint #${ep.idx} ${ep.label} RATE LIMITED (${ep.lastError.slice(0, 100)}); retry in ${Math.round(wait / 1000)}s (no backoff)`);
  }

  /** Best slot known now: the freshest (<60 s) observation of any genesis-verified, confirmed endpoint, projected forward. */
  private bestKnownSlot(only?: Endpoint): number | null {
    const t = this.now();
    let best: number | null = null;
    for (const o of only ? [only] : this.eps) {
      if (o.slot === null || o.refused || !o.genesisOk || !o.confirmed) continue;
      const age = t - o.slotAt;
      if (age > 60_000) continue;
      const projected = o.slot + Math.floor((age / 1000) * (o.idx === 0 ? this.primaryProjRate() : this.projRate()));
      if (best === null || projected > best) best = projected;
    }
    return best;
  }

  /** Slots a getLatestBlockhash reply is behind the best known slot, or null when it cannot be judged. */
  private async blockhashLag(res: Response, ep: Endpoint): Promise<number | null> {
    // D12: the primary's blockhash is judged only against the primary's own slot history; a fallback's slot never rejects it.
    const best = this.bestKnownSlot(ep.idx === 0 ? ep : undefined);
    if (best === null) return null;
    try {
      const j = (await res.clone().json()) as { result?: { context?: { slot?: unknown } } };
      const slot = j.result?.context?.slot;
      return typeof slot === "number" && Number.isFinite(slot) ? best - slot : null;
    } catch {
      return null; // not JSON / an RPC error body: web3.js reports it; nothing to judge
    }
  }

  private markBlockhashStale(ep: Endpoint, lag: number): void {
    const t = this.now();
    const wait = Math.min(this.cfg.backoffMaxMs, this.cfg.backoffBaseMs * 2 ** ep.bhBackoffExp);
    ep.bhBackoffExp = Math.min(ep.bhBackoffExp + 1, 30);
    ep.bhStaleUntil = t + wait;
    ep.bhLag = lag;
    if (!ep.bhStale) {
      this.logLine(
        `[ALERT] stale blockhash from endpoint #${ep.idx} ${ep.label}: getLatestBlockhash served ${lag} slots behind the best known slot ` +
          `(max ${this.cfg.maxBlockhashLag}); every tx signed with it would be dropped. Blockhashes come from the other endpoints; retry in ${Math.round(wait / 1000)}s`,
      );
    }
    ep.bhStale = true;
  }

  private markBlockhashFresh(ep: Endpoint, lag: number | null): void {
    if (ep.bhStale) this.logLine(`endpoint #${ep.idx} ${ep.label}: blockhash fresh again${lag === null ? "" : ` (${lag} slots behind)`}`);
    ep.bhStale = false;
    ep.bhStaleUntil = 0;
    ep.bhBackoffExp = 0;
    ep.bhLag = lag;
  }

  private async doFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    this.maybeProbePrimary();
    const body0 = typeof init?.body === "string" ? init.body : "";
    const isWrite = /"method"\s*:\s*"(sendTransaction|requestAirdrop)"/.test(body0);
    const isStatusPoll = /"method"\s*:\s*"(getSignatureStatuses|getSignatureStatus|getTransaction|isBlockhashValid|getBlockHeight)"/.test(body0);
    const isBlockhash = /"method"\s*:\s*"getLatestBlockhash"/.test(body0);
    const isAccounts = /"method"\s*:\s*"getMultipleAccounts"/.test(body0);
    // D12: what #0 itself answered with a transient 429 on this request (the cooldown it was given, when it ends, its response).
    let p0Rl: { ms: number; until: number; res: Response | null } | null = null;
    for (let pass = 0; ; pass++) {
    const t0 = this.now();
    // F4: confirmation/status polls follow the endpoint that took the send (a different node may not know the signature yet).
    const first = isStatusPoll && this.pin && t0 < this.pin.until ? this.pin.idx : this.active;
    let order = [this.eps[first], ...this.eps.filter((e) => e.idx !== first)];
    // D12: a request that FINDS #0 already cooling down from a transient 429 (another request took it) waits for #0's cooldown exactly as the
    // request that got the 429 does: the decision is #0's alone, taken from #0's state at the start of the pass, before any fallback is tried.
    if (!this.eps[0].refused && t0 < this.eps[0].downUntil && this.eps[0].downUntil <= this.eps[0].rlUntil && p0Rl === null) {
      p0Rl = { ms: this.eps[0].downUntil - t0, until: this.eps[0].downUntil, res: null };
    }
    // D12 (r18), the one routing rule: #0 is tried FIRST on every request, whichever endpoint is `active`, whenever #0's own state lets it serve
    // (not refused, not cooling down, verified), and on the retry pass after #0's own transient 429 or after a wait for #0's cooldown (pass > 0
    // with p0Rl set). `active` only orders the fallbacks. So a fallback that took over during #0's short 429 cooldown (a rescue: a read, a
    // send, a blockhash), or that #0 lost to a failure streak (consecutiveFailures > 0), never stands in front of #0 once #0's cooldown is over,
    // and a fallback that hangs cannot hold a request a lone #0 would serve (r17b F5, risk variants B/C). Left as before: a #0 DEMOTED by its
    // own evidence (markDown clears `verified`) with a fallback active is re-probed at primaryRetryMs (the documented carve-out), and a
    // confirmation poll follows the endpoint that took its send (F4).
    const p0 = this.eps[0];
    const pinnedPoll = isStatusPoll && this.pin !== null && t0 < this.pin.until && this.pin.idx !== 0;
    // r20 (council r19 #1, the class): "verified" here means "not demoted by its own evidence". A #0 that is unverified only because it was never
    // vetted (boot) or because its vet probes got only transient 429s (which never clear `verified` and set no backoff) has no evidence against
    // it: a lone #0 vets it inline on this request, so it goes first too. Only markDown (a non-429 failure: backoffExp > 0 until a vet passes)
    // makes the carve-out.
    const p0Demoted = !p0.verified && p0.backoffExp > 0;
    if (first !== 0 && !p0.refused && t0 >= p0.downUntil && !pinnedPoll && (!p0Demoted || (pass > 0 && p0Rl !== null))) {
      order = [p0, ...order.filter((e) => e.idx !== 0)];
    }
    // D12 (r19), hand-back: a lone #0 waits for its own transient 429 cooldown only once per call (pass 0, cooldown within rateLimitWaitMaxMs).
    // Everywhere else it hands #0's own 429 straight back to the caller, whose own retry (web3.js: 500 ms doubling) runs on the caller's clock.
    // The failover hands it back at that same moment: no fallback is tried after it and no other wait is added, on every pass. (Bounding the
    // fallback at #0's next cooldown end and handing back at the cut would still be late: the caller's retry would start at the cut, not at
    // #0's 429.) The cases: #0 answers 429 on the retry pass; #0 answers a 429 longer than the failover waits; the retry pass finds #0 cooling
    // again (another request's 429) with #0's own 429 to this request in hand; #0's own probe 429 when this retry pass vets #0 inline.
    // A confirmation poll pinned to the fallback that took its send follows its pin (F4), as it does for the bound.
    const p0RateLimited = (t: number): boolean => !p0.refused && t < p0.downUntil && p0.downUntil <= p0.rlUntil;
    let handBack = pass > 0 && !pinnedPoll && p0Rl !== null && p0Rl.res !== null && p0RateLimited(t0);
    // D12: a write goes to the primary whenever it is usable (healthy primary takes sends back at once, no floor/skew/
    // agreement needed). Off the primary, while the floor is one fallback's block-time claim (undecidable), writes
    // round-robin over the fallbacks so a lone liar cannot hold them.
    let rotated = false;
    if (isWrite) {
      const fb = this.eps.filter((e) => e.idx !== 0);
      if (this.floorReseeded && fb.length > 1) {
        const k = this.writeRR++ % fb.length;
        order = [this.eps[0], ...fb.slice(k), ...fb.slice(0, k)];
        rotated = true;
      } else {
        order = [this.eps[0], ...order.filter((e) => e.idx !== 0)];
      }
    }
    // D12: a blockhash is part of a push that goes to #0 (writes always try #0 first), so it comes from #0 first too, whichever endpoint is
    // `active`: a fallback's blockhash (lagging, made up, a few slots behind) must not decide whether a push #0 would land is dropped.
    // #0 is vetted inline here exactly as the write that follows would vet it; its own stale-blockhash cooldown still skips it.
    if (isBlockhash && order[0].idx !== 0) order = [this.eps[0], ...order.filter((e) => e.idx !== 0)];
    let skippedUnconfirmed = false;
    const activeAtStart = this.active;
    let lastRes: Response | null = null;
    let lastErr: unknown = null;
    let staleBlockhash = false;
    let requestRejected = false;
    let u0: { ok: boolean; own429: { body: string; retryAfter: string | null } | null } = { ok: true, own429: null };
    // #422: every endpoint is in blockhash cooldown. Waiting out a grown backoff (up to backoffMaxMs) after the RPCs have recovered would
    // stall every push, crank and liquidation. Probe the endpoint whose cooldown ends first, at most once per backoffBaseMs; the reply's own
    // lag is still judged below, so a stale blockhash is never handed out.
    let forcedProbe: Endpoint | null = null;
    if (isBlockhash && this.eps.every((e) => e.bhStale && t0 < e.bhStaleUntil) && t0 - this.lastBhForcedProbeAt >= this.cfg.backoffBaseMs) {
      forcedProbe = this.eps.reduce((a, b) => (b.bhStaleUntil < a.bhStaleUntil ? b : a));
      this.lastBhForcedProbeAt = t0;
    }
    for (const ep of order) {
      if (handBack && ep.idx !== 0) continue; // D12 (r19): #0's own 429 goes back to the caller now (above)
      // D12 (r19): #0 comes after a fallback that was cut at #0's retry moment (`active` was that fallback): the retry is the next pass, where #0
      // is first, exactly as for a lone #0 (a 429 there goes back to the caller; asked here it would be waited out once more, which a lone #0 does not do).
      if (ep.idx === 0 && pass === 0 && !pinnedPoll && p0Rl !== null && this.p0RetryAt(p0Rl) !== null && this.now() >= p0Rl.until) break;
      if (isBlockhash && ep.bhStale && this.now() < ep.bhStaleUntil && ep !== forcedProbe) {
        staleBlockhash = true;
        continue;
      }
      // D12: a blockhash feeds a push that #0 takes: while #0's own short 429 cooldown can be waited out, a fallback's blockhash (whose value
      // cannot be judged: a made-up hash with a current slot looks fine, and a push signed with it is dropped) is not used; #0 is retried
      // after its cooldown first (as a lone #0 would be) and the fallbacks serve only if that retry fails too.
      if (isBlockhash && pass === 0 && ep.idx !== 0 && p0Rl !== null && p0Rl.ms <= this.cfg.rateLimitWaitMaxMs && this.cfg.rateLimitWaitMaxMs > 0) {
        continue;
      }
      // D12 (timing): after #0's own transient 429 on THIS request, or once this request found #0 cooling down from another request's 429 (r17:
      // p0Rl.res is null then), #0 is retried at the moment its own cooldown ends (p0Rl.until), whatever the fallbacks tried in between did or
      // took. So a fallback is tried only while that moment is ahead and only if it can answer without a vet (a vet probes it, and a slow probe is
      // time #0's retry would wait for); its request is abandoned at that moment (below). Once the moment has passed the remaining fallbacks are
      // not tried before the retry. A confirmation poll pinned to the fallback that took its send follows its pin and is not bounded; any other
      // confirmation poll is bounded like every other request (r18).
      const retryAt = pass === 0 && ep.idx !== 0 && !pinnedPoll && p0Rl !== null ? this.p0RetryAt(p0Rl) : null;
      if (retryAt !== null) {
        if (retryAt - this.now() <= 0) break; // #0's cooldown is over: retry #0 now
        // D12 (r19): a fallback whose last vet is too old is not waited for here (its probes would be time #0's retry waits for); its vet is
        // started in the background instead, so the caller's own retry of #0's 429 (or the next request) finds it vetted. Without it, once #0's
        // repeat 429s go back to the caller (above), a fallback whose vet went stale would never be vetted while #0 kept 429ing.
        if (!this.usableWithoutVet(ep)) {
          this.vetInBackground(ep);
          continue;
        }
      } else if (!(u0 = await this.usableNoting429(ep)).ok) {
        // D12 (r19, r20): #0 is cooling down now and this request could not use it.
        //  - #0's own vet probe, asked for THIS request (or for a concurrent one whose vet this request waited on), answered a transient 429:
        //    that is #0's own 429 to this request, handled exactly as #0's 429 to the request itself (r20, council r19 #3: a rescue shifts when
        //    #0 is vetted, so the same 429 lands on #0's probe in one world and on the request in the other; a lone #0 too). Its cooldown is its
        //    Retry-After (markDown), it is waited out once on pass 0 when within rateLimitWaitMaxMs (fallbacks bounded at its end), and otherwise
        //    it goes back to the caller now as a 429 (web3.js retries it; before, a lone #0 threw rpc-degraded here, which it does not retry).
        //    Verified or not (r20, council r19 #1: at boot #0 is unverified; the demoted-#0 carve-out is #0's own non-429 evidence).
        //  - otherwise #0 was found cooling (another request's 429): on pass 0 the fallbacks are bounded at that cooldown's end; on the retry
        //    pass, with #0's own 429 to this request in hand, that 429 goes back to the caller now.
        if (ep.idx === 0 && !pinnedPoll && p0RateLimited(this.now())) {
          const own = u0.own429;
          if (own !== null) {
            const now = this.now();
            p0Rl = { ms: p0.downUntil - now, until: p0.downUntil, res: new Response(own.body, { status: 429, headers: own.retryAfter === null ? undefined : { "retry-after": own.retryAfter } }) };
            if (pass > 0 || this.p0RetryAt(p0Rl) === null) handBack = true;
          } else if (pass === 0 && p0Rl === null) p0Rl = { ms: p0.downUntil - this.now(), until: p0.downUntil, res: null };
          else if (pass > 0 && p0Rl !== null && p0Rl.res !== null) handBack = true;
        }
        continue;
      }
      if (isWrite && !ep.confirmed) {
        skippedUnconfirmed = true; // F1: never send through an endpoint whose freshness could not be established
        continue;
      }
      const downs = ep.downs;
      const failed = (e: unknown): void => {
        lastErr = e;
        if (ep.downs !== downs) return; // under way when the endpoint went down: part of the same outage, no new evidence (it must not double the cooldown)
        if (++ep.consecutiveFailures >= this.cfg.networkErrorThreshold) {
          this.markDown(ep, `${ep.consecutiveFailures} consecutive network errors: ${e instanceof Error ? e.message : String(e)}`);
        }
      };
      let res: Response;
      if (retryAt !== null) {
        // The fallback's request, reply included, is abandoned at that moment (its reply, if it ever comes, is not used). (An abandoned send may
        // still have been broadcast; the retry sends the same signed bytes.)
        let r: Response | null;
        try {
          r = await this.requestUntil(ep, init, retryAt);
        } catch (e) {
          failed(e);
          continue;
        }
        if (r === null) continue; // #0's retry moment came first: not a failure of this endpoint, no strike
        res = r;
      } else {
        try {
          res = await this.base(ep.url, init);
        } catch (e) {
          failed(e);
          continue;
        }
      }
      let body = "";
      if (res.status === 401 || res.status === 402 || res.status === 403 || res.status === 429) {
        try {
          body = await res.clone().text();
        } catch {
          /* ignore */
        }
      }
      if (res.status === 429 && !RpcFailover.is429Quota(body)) {
        lastRes = res;
        const answeredAt = this.now();
        this.markRateLimited(ep, this.retryAfterMs(res), `HTTP 429 rate limit: ${body.slice(0, 80)}`);
        if (ep.idx === 0) {
          p0Rl = { ms: ep.downUntil - answeredAt, until: ep.downUntil, res };
          if (!pinnedPoll && (pass > 0 || this.p0RetryAt(p0Rl) === null)) handBack = true; // D12 (r19): a lone #0 returns this 429 now
        }
        continue;
      }
      if (RpcFailover.isQuota(res.status, body)) {
        lastRes = res;
        this.markDown(ep, `HTTP ${res.status} quota spent (${body.slice(0, 60) || "max usage reached"})`);
        continue;
      }
      if (res.status === 403 && RpcFailover.isRequestRejection(body)) {
        // This endpoint refuses THIS request (shape/size policy), not the keeper: try the next one, park nothing.
        lastRes = res;
        requestRejected = true;
        continue;
      }
      if (res.status === 401 || res.status === 403) {
        lastRes = res;
        this.authFail(ep, `HTTP ${res.status}`);
        continue;
      }
      // 500 too: 2026-10-16 22:10-22:45Z Helius devnet answered "500 Internal server error" for 35 min (JSON-RPC errors are 200).
      if (res.status === 500 || (res.status >= 502 && res.status <= 504)) {
        lastRes = res;
        if (ep.downs !== downs) continue; // as in `failed`
        if (++ep.consecutiveFailures >= this.cfg.networkErrorThreshold) this.markDown(ep, `HTTP ${res.status}`);
        continue;
      }
      // D12: once #0 itself answered a transient 429 to this write, a fallback's reply that is not a clean 200 (a JSON-RPC error such as
      // "Blockhash not found" from a node a few slots behind, a 4xx) is only a failed EXTRA attempt: it never replaces #0's own outcome. #0 is
      // retried after its own cooldown below, exactly as a lone #0 would be; if that fails too, #0's own 429 is what the caller gets.
      if (isWrite && p0Rl !== null && ep.idx !== 0 && !(await RpcFailover.isCleanSend(res))) {
        lastRes = lastRes ?? res;
        continue;
      }
      // A JSON-RPC error inside a 200 is no answer to a read of accounts: whoever is due in it would stay unseen for as long as this node says so. The next one is asked; park nothing.
      if (isAccounts && this.eps.length > 1 && (await RpcFailover.isErrorBody(res))) {
        lastRes = res;
        requestRejected = true;
        continue;
      }
      ep.consecutiveFailures = 0;
      if (isBlockhash && res.status === 200) {
        const lag = await this.blockhashLag(res, ep);
        if (lag !== null && lag > this.cfg.maxBlockhashLag) {
          this.markBlockhashStale(ep, lag);
          staleBlockhash = true;
          continue; // a dead blockhash is worse than none: try the next endpoint, never move `active` for it
        }
        this.markBlockhashFresh(ep, lag);
      }
      this.allDownSince = null;
      if (isWrite) this.pin = { idx: ep.idx, until: this.now() + this.cfg.pinMs };
      // A blockhash served elsewhere because the active endpoint's was stale does not move `active` (its reads/sends are fine).
      const pinnedServe =
        (isStatusPoll && ep.idx === first && first !== this.active) ||
        (isBlockhash && this.eps[this.active].bhStale && ep.idx !== this.active) ||
        requestRejected || // one refused request does not move `active` off an endpoint that serves everything else
        (rotated && ep.idx !== 0); // a round-robin write does not move `active`
      // Only the request that saw the current active endpoint fail may move it (a concurrent primary recovery wins).
      if (!pinnedServe && this.active === activeAtStart) this.setActive(ep, ep.idx === 0 ? "primary serving" : `failover from #${this.active}`);
      return res;
    }
    if (isBlockhash && staleBlockhash) {
      throw new Error(`rpc-degraded: no ${this.cluster} RPC endpoint is serving a fresh blockhash (stale beyond ${this.cfg.maxBlockhashLag} slots); not signing with a dead one`);
    }
    // Every endpoint is only cooling down from a transient 429: wait for the soonest one (bounded) and retry once.
    if (pass === 0 && !handBack) {
      const waitMs = this.rateLimitOnlyWaitMs(p0Rl);
      if (waitMs !== null) {
        const ms = waitMs + Math.floor(Math.random() * this.cfg.rateLimitJitterMs);
        if (ms > 0) await this.sleep(ms); // (r18) no 0 ms timer: it fires 1 ms late, after #0's cooldown end, so the retry would start late
        continue;
      }
    }
    // Nothing answered: fail loudly but rate-limited, never crash.
    const t = this.now();
    this.maybeReseedFloor();
    if (this.allDownSince === null) this.allDownSince = t;
    if (t - this.allDownSince >= this.cfg.allDownAlertMs && t - this.allDownAlertedAt >= 300_000) {
      this.allDownAlertedAt = t;
      this.logLine(`[ALERT] keeper is alive but USELESS: no usable ${this.cluster} RPC endpoint for ${Math.round((t - this.allDownSince) / 1000)}s (no reads, no pushes); fix the RPC key/quota or fallbacks`);
    }
    if (t - this.allDownLoggedAt > 30_000) {
      this.allDownLoggedAt = t;
      this.logLine(`ALL ENDPOINTS DOWN (${this.eps.map((e) => `#${e.idx} ${e.refused ? "refused" : t < e.downUntil ? `cooldown ${Math.round((e.downUntil - t) / 1000)}s` : "failing"}`).join(", ")}); backing off`);
    }
    if (skippedUnconfirmed && !lastRes) {
      throw new Error(`rpc-degraded: no slot-confirmed ${this.cluster} RPC endpoint available for a write (reads still served)`);
    }
    if (p0Rl?.res && (isWrite || handBack)) return p0Rl.res; // D12: what a lone #0 returns (web3.js then applies its own 429 retry); r19: reads too
    if (lastRes) return lastRes; // let web3.js apply its own 429 retry; our cooldown makes repeats fail fast
    throw new Error(`rpc-degraded: all ${this.cluster} RPC endpoints are down${lastErr ? ` (last: ${this.scrub(lastErr instanceof Error ? lastErr.message : String(lastErr))})` : ""}`);
    }
  }

  /** A 200 whose body is a JSON-RPC error. Such a body is short; one that says to be longer is not read here. */
  private static async isErrorBody(res: Response): Promise<boolean> {
    if (res.status !== 200 || Number(res.headers?.get?.("content-length") ?? 0) > 4_096) return false;
    try {
      const t = await res.clone().text();
      if (t.length > 4_096 || !t.includes('"error"')) return false;
      const j = JSON.parse(t) as { error?: unknown; result?: unknown };
      return j?.error !== undefined && j.error !== null && j.result === undefined;
    } catch {
      return false;
    }
  }

  /** A send reply that succeeded as a transport AND as JSON-RPC: HTTP 200 and no `error` member. */
  private static async isCleanSend(res: Response): Promise<boolean> {
    if (res.status !== 200) return false;
    try {
      const j = (await res.clone().json()) as { error?: unknown };
      return j?.error === undefined || j?.error === null;
    } catch {
      return false;
    }
  }

  /** usable(), with #0's own vet-probe 429 (own429) when #0's vet answered a transient 429 while this call waited on it (r20). */
  private async usableNoting429(ep: Endpoint): Promise<{ ok: boolean; own429: { body: string; retryAfter: string | null } | null }> {
    const seq = this.p0Probe429.seq;
    const coolingBefore = this.now() < ep.downUntil; // then usable() asks nothing: a 429 that lands meanwhile is another request's
    const ok = await this.usable(ep);
    const own429 = ep.idx === 0 && !ok && !coolingBefore && this.p0Probe429.seq !== seq ? { body: this.p0Probe429.body, retryAfter: this.p0Probe429.retryAfter } : null;
    return { ok, own429 };
  }

  /** D12 (r19): start a vet of a fallback (deduplicated by vet()) without waiting for it; it records its own result. */
  private vetInBackground(ep: Endpoint): void {
    if (ep.idx === 0 || ep.refused || this.now() < ep.downUntil) return;
    void this.vet(ep).catch(() => undefined);
  }

  /** When #0 is retried after its own transient 429, or null when it is not (cooldown too long to wait for, waiting disabled, #0 refused / down for another reason). */
  private p0RetryAt(p0Rl: { ms: number; until: number }): number | null {
    const primary = this.eps[0];
    if (this.cfg.rateLimitWaitMaxMs <= 0 || primary.refused || primary.downUntil > primary.rlUntil || p0Rl.ms > this.cfg.rateLimitWaitMaxMs) return null;
    return p0Rl.until;
  }

  /** One request to a fallback that must not outlive `until` (D12 timing): resolves to the reply, fully read, or to null when that moment came first
   *  (the request is then aborted; a transport that ignores its signal is raced, so it cannot hold the caller either). A caller's own signal is kept. */
  private async requestUntil(ep: Endpoint, init: RequestInit | undefined, until: number): Promise<Response | null> {
    const bound = this.deadline(Math.max(0, until - this.now()));
    const callerSignal = init?.signal ?? undefined;
    const merged = callerSignal ? RpcFailover.anySignal(bound.signal, callerSignal) : null;
    let onAbort: (() => void) | null = null;
    const expired = new Promise<null>((resolve) => {
      onAbort = () => resolve(null);
      if (bound.signal.aborted) resolve(null);
      else bound.signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      const work = (async () => RpcFailover.buffered(await this.base(ep.url, { ...init, signal: merged ? merged.signal : bound.signal })))();
      work.catch(() => undefined); // abandoned: a later failure of it is not an unhandled rejection
      return await Promise.race([work, expired]);
    } catch (e) {
      if (bound.signal.aborted && !callerSignal?.aborted) return null; // our own deadline, not a failure of this endpoint
      throw e;
    } finally {
      bound.cancel();
      merged?.dispose();
      if (onAbort) bound.signal.removeEventListener("abort", onAbort);
    }
  }

  /** The reply with its body read now (so a body that stalls after the headers is inside the bound too). */
  private static async buffered(res: Response): Promise<Response> {
    const buf = await res.arrayBuffer();
    const nullBody = res.status === 204 || res.status === 205 || res.status === 304;
    return new Response(nullBody ? null : buf, { status: res.status, statusText: res.statusText, headers: res.headers });
  }

  private static anySignal(a: AbortSignal, b: AbortSignal): { signal: AbortSignal; dispose: () => void } {
    const ctl = new AbortController();
    const fire = () => ctl.abort();
    const subs: AbortSignal[] = [];
    for (const sig of [a, b]) {
      if (sig.aborted) {
        ctl.abort();
        break;
      }
      sig.addEventListener("abort", fire, { once: true });
      subs.push(sig);
    }
    return { signal: ctl.signal, dispose: () => subs.forEach((sig) => sig.removeEventListener("abort", fire)) };
  }

  /** ms to wait before the one retry: #0's own transient-429 cooldown when that is within rateLimitWaitMaxMs (D12: depends on #0 alone);
   *  otherwise the soonest cooldown when EVERY non-refused endpoint is down only for a transient 429 within rateLimitWaitMaxMs;
   *  otherwise null (some endpoint is usable-but-failing or down for another reason). */
  private rateLimitOnlyWaitMs(p0Rl: { ms: number; until: number } | null): number | null {
    if (this.cfg.rateLimitWaitMaxMs <= 0) return null;
    const t = this.now();
    // D12: whether to wait out #0's own transient 429, and for how long, depends on #0 alone. The decision is made on the cooldown #0
    // gave when it answered (p0Rl.ms), and the wait runs to the moment that cooldown ends (p0Rl.until), however long the fallbacks that
    // were tried in between took: a slow fallback neither cancels the retry (its cooldown already over: retry at once, wait 0) nor
    // stretches it, and a fallback's own (shorter or longer) 429 cooldown never enters. A fallback that is down for any other reason
    // (dead, quota spent, lying, slow) is irrelevant too. Only when #0 did not 429 itself may a fallback's short 429 cooldown be waited for.
    if (p0Rl !== null && this.p0RetryAt(p0Rl) !== null) return Math.max(0, p0Rl.until - t);
    let soonest: number | null = null;
    for (const e of this.eps) {
      if (e.refused) continue;
      if (t >= e.downUntil || e.downUntil > e.rlUntil) return null;
      if (soonest === null || e.downUntil < soonest) soonest = e.downUntil;
    }
    if (soonest === null) return null;
    const ms = soonest - t;
    return ms <= this.cfg.rateLimitWaitMaxMs ? ms : null;
  }

  // ── observability ─────────────────────────────────────────────────────────

  /**
   * Non-active endpoints eligible to carry a fan-out copy of a write. Same bar as the failover's own write path:
   * `usable(ep)` (re-vets when not verified or when the last vet is older than slotCheckIntervalMs) and `confirmed`.
   * Review #543 finding 1/2: the fallbacks are vetted here (rate-limited by usable()), so they can qualify while the
   * primary has been healthy since boot, and a stale `confirmed` on a frozen fallback no longer qualifies it.
   */
  async fanoutEndpoints(): Promise<Array<{ url: string; ok: boolean }>> {
    const out: Array<{ url: string; ok: boolean }> = [];
    for (let i = 0; i < this.eps.length; i++) {
      if (i === this.active) continue;
      const e = this.eps[i];
      let usable = false;
      try {
        // D12: fan-out (a fallback-driven flow) never vets #0: it reports #0's own stored state; #0 is re-vetted by its own traffic / probe.
        usable = i === 0 ? !e.refused && e.verified && this.now() >= e.downUntil : await this.usable(e);
      } catch {
        usable = false;
      }
      out.push({ url: e.url, ok: usable && e.confirmed && !e.refused });
    }
    return out;
  }

  isAllDown(): boolean {
    const t = this.now();
    return this.eps.every((e) => e.refused || t < e.downUntil);
  }

  snapshot(): RpcFailoverSnapshot {
    const t = this.now();
    const allDown = this.isAllDown();
    const pr = this.projRate();
    const bestAll = Math.max(-1, ...this.eps.filter((e) => e.slot !== null && !e.refused).map((e) => (e.slot as number) + Math.floor(((t - e.slotAt) / 1000) * pr)));
    const activeBhStale = this.eps[this.active].bhStale;
    return {
      cluster: this.cluster,
      status: allDown || this.active !== 0 || activeBhStale ? "rpc-degraded" : "ok",
      reason: allDown ? "all-endpoints-down" : this.active !== 0 ? "on-fallback" : activeBhStale ? "stale-blockhash" : "primary-active",
      active: this.eps[this.active].label,
      activeIndex: this.active,
      endpoints: this.eps.map((e) => ({
        index: e.idx,
        url: e.label,
        confirmed: e.confirmed,
        suspectAhead: e.suspectAhead,
        state: e.refused ? "refused" : t < e.downUntil ? "down" : "ok",
        consecutiveFailures: e.consecutiveFailures,
        rateLimitedCount: e.rateLimitedCount,
        downForMs: Math.max(0, e.downUntil - t),
        lastError: e.lastError,
        slot: e.slot,
        slotLag: e.slot !== null && bestAll >= 0 ? Math.max(0, bestAll - (e.slot + Math.floor(((t - e.slotAt) / 1000) * pr))) : null,
        blockhashStale: e.bhStale,
        blockhashRetryInMs: e.bhStale ? Math.max(0, e.bhStaleUntil - t) : 0,
        blockhashLagSlots: e.bhLag,
      })),
      floorSlot: this.floorSlot,
      slotRate: {
        measured: this.measuredRate,
        corroborated: this.rateCorroborated,
        bound: this.cfg.slotsPerSecond,
        ceiling: this.ceilRate() * HEADROOM,
        measuredAgoMs: this.measuredRate === null ? null : Math.max(0, t - this.rateAt),
      },
      switches: this.switches,
      lastSwitchAt: this.lastSwitchAt === null ? null : new Date(this.lastSwitchAt).toISOString(),
    };
  }
}

// ── process-wide registry (feeds /health) ────────────────────────────────────

const registered = new Map<string, RpcFailover>();

/** Push send fan-out: the non-active devnet endpoints that are vetted for writes (genesis ok, confirmed fresh, not down/refused). */
export async function devnetFanoutEndpoints(): Promise<Array<{ url: string; ok: boolean }>> {
  const f = registered.get("devnet");
  if (!f) return [];
  return f.fanoutEndpoints();
}

export function registerRpcFailover(label: string, f: RpcFailover): void {
  registered.set(label, f);
}

/** Additive /health fields. `{}` when no failover is registered. `degraded` is true on a fallback or all-down. */
export function rpcFailoverHealth(): { degraded: boolean; fields: Record<string, unknown> } {
  if (registered.size === 0) return { degraded: false, fields: {} };
  const snaps: Record<string, RpcFailoverSnapshot> = {};
  let degraded = false;
  for (const [label, f] of registered) {
    const s = f.snapshot();
    snaps[label] = s;
    if (s.status === "rpc-degraded") degraded = true;
  }
  return { degraded, fields: { rpcFailover: snaps } };
}

/** Positive finite number from an env string, else the default. */
export function envNumber(v: string | undefined, dflt: number): number {
  const n = Number(v);
  return v !== undefined && v.trim() !== "" && Number.isFinite(n) && n > 0 ? n : dflt;
}

/**
 * Wire-up helper. `fallbacks` is the already-parsed ordered list (see parseFallbackUrls). Returns null when empty, so
 * a deployment that opts out (`off`) keeps plain web3.js behaviour on the single endpoint.
 */
export function failoverFromEnv(
  cluster: FailoverCluster,
  primaryUrl: string,
  fallbackList: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  base: FetchLike,
): RpcFailover | null {
  const fallbacks = fallbackList.filter((u) => u !== primaryUrl);
  if (fallbacks.length === 0) return null;
  const f = new RpcFailover({
    cluster,
    urls: [primaryUrl, ...fallbacks],
    base,
    maxSlotLag: envNumber(env.RPC_MAX_SLOT_LAG, 50),
    maxBlockhashLag: envNumber(env.RPC_MAX_BLOCKHASH_LAG, 75),
    slotsPerSecond: envNumber(env.RPC_SLOTS_PER_SECOND, DEFAULT_MAX_SLOTS_PER_SECOND),
    slotCheckIntervalMs: envNumber(env.RPC_SLOT_CHECK_MS, 10_000),
    primaryRetryMs: envNumber(env.RPC_PRIMARY_RETRY_MS, 30_000),
    backoffBaseMs: envNumber(env.RPC_BACKOFF_BASE_MS, 2_000),
    backoffMaxMs: envNumber(env.RPC_BACKOFF_MAX_MS, 300_000),
    floorReseedMs: envNumber(env.RPC_FLOOR_RESEED_MS, 300_000),
    allDownAlertMs: envNumber(env.RPC_ALL_DOWN_ALERT_MS, 120_000),
  });
  registerRpcFailover(cluster, f);
  console.log(`[rpc-failover:${cluster}] ordered endpoints: ${[primaryUrl, ...fallbacks].map((u) => redactUrl(u)).join(" > ")}`);
  return f;
}

/** True for an error that says the RPC is unavailable (quota, overload, network), not that the data is wrong. */
export function isTransientRpcError(e: unknown): boolean {
  const m = (e instanceof Error ? e.message : String(e)).toLowerCase();
  return /\b(429|5\d\d)\b|too many requests|max usage|rate limit|fetch failed|rpc-degraded|endpoints are down|econn|etimedout|enotfound|socket hang up|network|timed? ?out|unavailable/.test(m);
}

/**
 * Preflight rule when the ownership check cannot run because no RPC answered.
 * - "proceed": the registry is byte-identical to one that already passed the ownership check (stamp matches), so
 *   starting changes nothing the check protects. The keeper then degrades (retries, fails over) instead of
 *   crash-looping and leaving every market to age past the stale-resolve window.
 * - "refuse": the registry is new or changed and cannot be verified; refusing is the safe answer.
 */
export function preflightOutageDecision(registrySha: string, stampSha: string | undefined): "proceed" | "refuse" {
  return stampSha !== undefined && stampSha.trim() === registrySha ? "proceed" : "refuse";
}

/**
 * F3: what a preflight stamp attests to. The ownership check is "these markets are owned by THIS wrapper on THIS
 * cluster", so the stamp binds the registry bytes AND the wrapper program id AND the cluster genesis. A re-deploy to
 * new program ids with an unchanged registry therefore never reuses an old stamp.
 */
export function preflightStampSha(registryBytes: Uint8Array, wrapperProgramId: string, genesisHash: string): string {
  return createHash("sha256").update(registryBytes).update("\n").update(wrapperProgramId).update("\n").update(genesisHash).digest("hex");
}
