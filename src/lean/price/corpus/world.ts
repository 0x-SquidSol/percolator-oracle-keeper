/**
 * Three providers over the fake chain, each of which may lie, lag, hang, refuse or restart, and the index of last trades that only the old heads ask.
 * All traffic of the code under test comes in through `fetch`.
 */
import { Chain, SOL, keyOf, type Account, type PoolState, type Pool } from "./chain.ts";
import type { Clock } from "./clock.ts";

export interface Fault {
  /** so many slots behind: its state and the slot it names */ lag?: number;
  /** the slot it names is this many higher than the state it has */ claim?: number;
  /** its slot stands at this one, with the state of then */ frozen?: number;
  /** it names the slot of now with the state of so many slots ago */ oldState?: number;
  /** no answer, ever */ hang?: boolean;
  /** an error that quotes what it was asked with, keys and all */ refuse?: "http" | "reject" | "rpc" | "429";
  /** more time for an answer */ delayMs?: number;
  /** what it says a pool is */ lie?: (s: PoolState, p: Pool) => PoolState;
  /** its answers for these keys are changed */ mangle?: (key: string, a: Account | null) => Account | null;
  /** its clock is off by so much (it stamps its news of slots; only the old orders feed heard them) */ clockMs?: number;
  /** its replies are not what a node sends */ garble?: "text" | "empty" | "no-context" | "short" | "null" | "slot-text";
  /** only getMultipleAccounts / only getSlot is touched by claim, garble, hang, refuse and delay */ only?: "accounts" | "slot";
}
export interface Provider {
  name: string; url: string; headers: Record<string, string>; maxAccounts?: number; key: string;
  fault: Fault; /** calls a 10 s that it takes; more are refused */ rate?: number; recent: number[]; calls: number;
}
export interface Trade { usd: number; slot: number }
export interface Jup { dead?: boolean; /** its index is so many seconds behind */ lagSec?: number; /** its index stands at this slot */ hungAt?: number }

/** mulberry32: the same seed gives the same run */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
/** letters only, from a set that no log line uses four in a row */
export function secret(length: number, seed: number): string {
  const r = rng(seed), abc = "qzxjvwkQZXJVWK";
  return Array.from({ length }, () => abc[Math.floor(r() * abc.length)]).join("");
}

const encoded = new WeakMap<Account, string>();
const base64 = (a: Account): string => encoded.get(a) ?? encoded.set(a, a.data.toString("base64")).get(a)!;

function garbled(how: NonNullable<Fault["garble"]>, o: { result?: any }): unknown {
  const r = o.result;
  if (how === "null") return { ...o, result: null };
  if (how === "slot-text") return { ...o, result: typeof r === "number" ? String(r) : r?.context ? { ...r, context: { slot: "latest" } } : r };
  if (how === "no-context") return { ...o, result: r?.context ? { value: r.value } : {} };
  if (how === "short") return { ...o, result: Array.isArray(r?.value) ? { ...r, value: r.value.slice(0, -1) } : r };
  return o;
}

export class World {
  readonly providers: Provider[] = [];
  readonly trades = new Map<string, Trade>();
  jup: Jup = {};
  readonly unknown = new Set<string>();
  private rand: () => number;
  private skew: number[] = [0, 1, 2];
  constructor(readonly clock: Clock, readonly chain: Chain, seed: number, keyLength = 32) {
    this.rand = rng(seed);
    for (let i = 0; i < 3; i++) {
      const key = secret(keyLength, seed * 7 + i);
      // the three usual places of a key: the query, the path, a header
      const url = [`https://p1.rpc.test/?api-key=${key}`, `https://p2.rpc.test/v1/${key}`, `https://p3.rpc.test/`][i]!;
      this.providers.push({ name: `p${i + 1}`, url, headers: i === 2 ? { "x-api-key": key } : {}, key, fault: {}, recent: [], calls: 0 });
    }
    // an honest node is 0 to 2 slots behind, and that changes
    clock.timer(() => { this.skew = this.skew.map(() => Math.floor(this.rand() * 3)); }, 2_000, 2_000);
  }
  /** the slot of the state that provider `i` has now */
  stateSlot(i: number): number {
    const f = this.providers[i]!.fault;
    if (f.frozen !== undefined) return f.frozen;
    return this.chain.slot() - (this.chain.halted ? 0 : this.skew[i]!) - (f.lag ?? 0);
  }
  namedSlot(i: number, method?: string): number { const f = this.providers[i]!.fault; return this.stateSlot(i) + (!f.only || method === undefined || (method === "getSlot") === (f.only === "slot") ? f.claim ?? 0 : 0); }
  private account(i: number, key: string): Account | null {
    const f = this.providers[i]!.fault, slot = this.stateSlot(i) - (f.oldState ?? 0);
    let a = this.chain.account(key, slot);
    if (f.lie) for (const p of this.chain.pools.values()) { if (!p.accounts(slot).has(key)) continue; a = p.encode(f.lie(p.at(slot), p)).get(key) ?? null; }
    return f.mangle ? f.mangle(key, a) : a;
  }
  private answer(i: number, method: string, params: unknown[]): { result?: unknown; error?: { code: number; message: string } } {
    const slot = this.namedSlot(i, method), context = { slot, apiVersion: "2.2.0" };
    const json = (a: Account | null, slice?: { offset: number; length: number }) => a && { data: [slice ? a.data.subarray(slice.offset, slice.offset + slice.length).toString("base64") : base64(a), "base64"], executable: false, lamports: 1_000_000, owner: a.owner, rentEpoch: 0, space: a.data.length };
    const opt = (params[params.length - 1] ?? {}) as { minContextSlot?: number; dataSlice?: { offset: number; length: number } };
    if (opt.minContextSlot !== undefined && slot < opt.minContextSlot && (method === "getMultipleAccounts" || method === "getAccountInfo" || method === "getSlot")) return { error: { code: -32016, message: "Minimum context slot has not been reached" } };
    switch (method) {
      case "getSlot": return { result: slot };
      case "getBlockHeight": return { result: slot - 20_000_000 };
      case "getMultipleAccounts": {
        const keys = params[0] as string[], most = this.providers[i]!.maxAccounts ?? 100;
        if (keys.length > most) return { error: { code: -32602, message: `Too many inputs provided; max ${most}` } };
        return { result: { context, value: keys.map((k) => json(this.account(i, k), opt.dataSlice)) } };
      }
      case "getAccountInfo": return { result: { context, value: json(this.account(i, params[0] as string), opt.dataSlice) } };
      case "getBlockTime": return { result: Math.floor((this.clock.t - (this.chain.slot() - (params[0] as number)) * this.chain.slotMs) / 1000) };
      case "getEpochInfo": return { result: { absoluteSlot: slot, blockHeight: slot - 20_000_000, epoch: Math.floor(slot / 432_000), slotIndex: slot % 432_000, slotsInEpoch: 432_000 } };
      case "getVersion": return { result: { "solana-core": "2.2.0" } };
      case "getGenesisHash": return { result: keyOf("genesis") };
      case "getHealth": return { result: "ok" };
      case "getLatestBlockhash": return { result: { context, value: { blockhash: keyOf(`blockhash ${slot}`), lastValidBlockHeight: slot - 20_000_000 + 150 } } };
      case "getRecentPerformanceSamples": return { result: [{ slot, numSlots: Math.round(60_000 / this.chain.slotMs), samplePeriodSecs: 60, numTransactions: 100_000 }] };
      default: this.unknown.add(method); return { error: { code: -32601, message: "Method not found" } };
    }
  }
  private index(ids: string[]): Record<string, { usdPrice: number; blockId: number }> {
    const top = this.jup.hungAt ?? this.chain.slot(this.clock.t - (this.jup.lagSec ?? 0) * 1000), out: Record<string, { usdPrice: number; blockId: number }> = {};
    for (const id of ids) {
      if (id === SOL) out[id] = { usdPrice: this.solUsd, blockId: top };
      else { const t = this.trades.get(id); if (t) out[id] = { usdPrice: t.usd, blockId: Math.min(t.slot, top) }; }
    }
    return out;
  }
  solUsd = 150;
  readonly fetch = (async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = String((input as { url?: string })?.url ?? input), signal = init?.signal ?? undefined;
    const wait = (ms: number) => new Promise<void>((res, rej) => {
      if (signal?.aborted) return rej(signal.reason);
      const id = Number.isFinite(ms) ? this.clock.timer(() => res(), ms) : 0;
      signal?.addEventListener("abort", () => { this.clock.clear(id); rej(signal.reason ?? new DOMException("aborted", "AbortError")); }, { once: true });
    });
    const latency = 40 + Math.floor(this.rand() * 110);
    if (url.includes("/price/v3")) {
      await wait(latency);
      if (this.jup.dead) return new Response("unavailable", { status: 503 });
      return new Response(JSON.stringify(this.index((new URL(url).searchParams.get("ids") ?? "").split(","))), { status: 200 });
    }
    const i = this.providers.findIndex((p) => url.startsWith(new URL(p.url).origin));
    if (i < 0) { this.unknown.add(`url ${url.slice(0, 60)}`); await wait(latency); return new Response("not found", { status: 404 }); }
    const p = this.providers[i]!, body = JSON.parse(String(init?.body ?? "{}")) as { id: unknown; method: string; params?: unknown[] } | { id: unknown; method: string; params?: unknown[] }[];
    const calls = Array.isArray(body) ? body : [body], f = p.fault;
    p.calls += calls.length;
    const touched = !f.only || calls.some((c) => (c.method === "getSlot") === (f.only === "slot"));
    const quoted = `request ${url} with ${JSON.stringify(init?.headers ?? {})} rejected: api key ${p.key} (${p.key.slice(0, -1)}..)`;
    p.recent = p.recent.filter((t) => t > this.clock.t - 10_000);
    const over = p.rate !== undefined && p.recent.length + calls.length > p.rate;
    if (!over) p.recent.push(...calls.map(() => this.clock.t));
    if (touched && f.hang) { await wait(Infinity); }
    await wait(latency + (touched ? f.delayMs ?? 0 : 0));
    if (over || (touched && f.refuse === "429")) return new Response(`429 Too Many Requests: ${quoted}`, { status: 429 });
    if (touched && f.refuse === "http") return new Response(quoted, { status: 403, statusText: "Forbidden" });
    if (touched && f.refuse === "reject") throw new TypeError(`fetch failed: ${quoted}`, { cause: new Error(quoted) });
    const out = calls.map((c) => ({ jsonrpc: "2.0", id: c.id, ...(touched && f.refuse === "rpc" ? { error: { code: -32000, message: quoted } } : this.answer(i, c.method, c.params ?? [])) }));
    const sent = touched && f.garble ? out.map((o) => garbled(f.garble!, o as { result?: any })) : out;
    return new Response(touched && f.garble === "text" ? `<html>${quoted}</html>` : touched && f.garble === "empty" ? "" : JSON.stringify(Array.isArray(body) ? sent : sent[0]), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}
