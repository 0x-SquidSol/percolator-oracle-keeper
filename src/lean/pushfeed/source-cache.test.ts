import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { parseConfig } from "./config.ts";
import type { Policy } from "./policy.ts";
import { CACHE_ERROR_TTL_MS, CACHE_RATE_LIMIT_BACKOFF_MS, SourceCache } from "./sources/cache.ts";
import { DEFAULT_MIN_INTERVAL_MS, SourceHub } from "./sources/index.ts";
import type { SourceCtx } from "./sources/types.ts";

const T = 1_800_000_000_000;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "pfp-sc-"));
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status });
const pol = (market: string, srcs: Policy["sources"]): Policy => ({ market, feed: "f", class: "major", unitExp: -6, sources: srcs, maxSpreadBps: 100, minSources: 2, moveBps: 10, heartbeatSec: 8 });
const cg = { kind: "coingecko", coinId: "solana", maxAgeSec: 60 } as const, jup = { kind: "jupiter-v3", mint: "m1", maxAgeSec: 30 } as const;
function ctxOf(fetchFn: typeof fetch, now: { ms: number }): SourceCtx {
  return { fetchFn, nowMs: () => now.ms, timeoutMs: 1000, hermes: { url: "https://h.example" }, jupiter: { url: "https://j.example" }, coingecko: { url: "https://c.example", plan: "demo" }, allowFixed: true };
}

test("cache: miss, then hit within the interval, then expiry; the source's own time is kept unchanged", () => {
  const c = new SourceCache(tmp());
  assert.equal(c.lookup("coingecko:solana", 10_000, T), null, "miss: nothing stored");
  c.store("coingecko:solana", { price: 57.1, time: 1_799_999_950 }, T);
  assert.deepEqual(c.lookup("coingecko:solana", 10_000, T + 9_999), { price: 57.1, time: 1_799_999_950 }, "hit, with the ORIGINAL time (not the fetch time)");
  assert.equal(c.lookup("coingecko:solana", 10_000, T + 10_000), null, "expired at the interval");
  assert.equal(c.lookup("coingecko:solana", 10_000, T - 1), null, "a clock that stepped back is never 'fresh'");
  assert.equal(c.lookup("coingecko:other", 10_000, T), null, "keyed by sourceId");
});

test("cache: an HTTP 429 is cached for every process; the last good quote keeps being served; other errors are shared only briefly", () => {
  const dir = tmp(), a = new SourceCache(dir), b = new SourceCache(dir);
  a.store("jupiter-v3:m1", { price: 2, time: 1_800_000_000 }, T);
  a.store("jupiter-v3:m1", new Error("HTTP 429"), T + 4_000);
  // process b has never fetched: it sees the 429 written by a, and does not call the API
  for (const dt of [4_000, 4_001, 4_000 + CACHE_RATE_LIMIT_BACKOFF_MS - 1]) assert.deepEqual(b.lookup("jupiter-v3:m1", 4_000, T + dt), { price: 2, time: 1_800_000_000 });
  assert.equal(b.lookup("jupiter-v3:m1", 4_000, T + 4_000 + CACHE_RATE_LIMIT_BACKOFF_MS), null, "back-off over: fetch again");
  // no good quote to fall back on: the cached error itself
  a.store("jupiter-v3:m2", new Error("HTTP 429"), T);
  const e = b.lookup("jupiter-v3:m2", 4_000, T + 5_000);
  assert.ok(e instanceof Error && /HTTP 429/.test(e.message));
  // a non-429 failure is shared for min(interval, CACHE_ERROR_TTL_MS) only
  a.store("coingecko:x", new Error("coingecko: no price for coin"), T);
  assert.ok(b.lookup("coingecko:x", 10_000, T + CACHE_ERROR_TTL_MS - 1) instanceof Error);
  assert.equal(b.lookup("coingecko:x", 10_000, T + CACHE_ERROR_TTL_MS), null);
  assert.equal(b.lookup("coingecko:x", 1_000, T + 1_000), null, "never longer than the interval");
  // a later success replaces the error
  a.store("jupiter-v3:m2", { price: 3, time: 1_800_000_010 }, T + 6_000);
  assert.deepEqual(b.lookup("jupiter-v3:m2", 4_000, T + 6_001), { price: 3, time: 1_800_000_010 });
});

test("cache: a torn, foreign or mismatched file is a miss, an unwritable dir never throws", () => {
  const dir = tmp(), c = new SourceCache(dir);
  c.store("coingecko:solana", { price: 1, time: 1 }, T);
  const f = c.fileOf("coingecko:solana");
  fs.writeFileSync(f, '{"v":1,"id":"coingecko:solana","quote":{"price":1'); // torn
  assert.equal(c.read("coingecko:solana"), null);
  fs.writeFileSync(f, JSON.stringify({ v: 1, id: "coingecko:other", quote: { price: 1, time: 1 }, quoteAtMs: T })); // another id under this name
  assert.equal(c.read("coingecko:solana"), null);
  fs.writeFileSync(f, JSON.stringify({ v: 1, id: "coingecko:solana", quote: { price: -5, time: 1 }, quoteAtMs: T })); // not a price
  assert.equal(c.read("coingecko:solana"), null);
  const logs: string[] = [];
  const bad = new SourceCache(path.join(dir, "no", "such", "\0dir"), (l) => logs.push(l));
  bad.store("x", { price: 1, time: 1 }, T); bad.store("x", { price: 1, time: 1 }, T);
  assert.equal(bad.lookup("x", 1000, T), null);
  assert.equal(logs.filter((l) => /SOURCECACHE write/.test(l)).length, 1, "one warning per kind of problem, not one per call");
});

test("cache: concurrent writers (4 child processes, one dir): every file stays whole, no reader ever sees a hole, no temp files left", async () => {
  const dir = tmp(), run = promisify(execFile);
  const child = path.join(import.meta.dirname, "__fixtures__", "cache-writer.ts");
  const outs = await Promise.all([0, 1, 2, 3].map((w) => run(process.execPath, ["--import", "tsx/esm", child, dir, String(w), "150"], { cwd: path.join(import.meta.dirname, "..", "..", "..") })));
  for (const o of outs) assert.equal(JSON.parse(o.stdout.trim().split("\n").pop()!).missesAfterOwnWrite, 0);
  const c = new SourceCache(dir);
  for (const id of ["coingecko:solana", "jupiter-v3:m1"]) {
    const e = c.read(id);
    assert.ok(e?.quote && e.quote.price >= 1000 && e.quote.price <= 1003 && e.quote.time >= 1_800_000_000, `${id}: whole entry written by one of the workers`);
  }
  assert.deepEqual(fs.readdirSync(dir).filter((f) => !f.endsWith(".json")), [], "no .tmp leftovers");
  assert.equal(fs.readdirSync(dir).length, 2);
});

test("hub + cache: two processes on one host fetch a source once per interval; a cached 429 backs the other process off too", async () => {
  const dir = tmp(), now = { ms: T };
  let calls = 0, limited = false;
  const f = (async () => { calls++; return limited ? json({}, 429) : json({ solana: { usd: 57.1, last_updated_at: 1_799_999_990 } }); }) as unknown as typeof fetch;
  const hubA = new SourceHub(ctxOf(f, now), DEFAULT_MIN_INTERVAL_MS, 8_000, new SourceCache(dir));
  const hubB = new SourceHub(ctxOf(f, now), DEFAULT_MIN_INTERVAL_MS, 8_000, new SourceCache(dir));
  const p = pol("A", [cg, { kind: "fixed", price: 1, maxAgeSec: 5 }]);
  const ra = await hubA.fetch([p]); assert.equal(calls, 1);
  const rb = await hubB.fetch([p]); assert.equal(calls, 1, "B reads A's entry");
  assert.deepEqual(rb.obs.get("A")![0], { ...ra.obs.get("A")![0], }); assert.equal(rb.obs.get("A")![0]!.time, 1_799_999_990);
  now.ms += DEFAULT_MIN_INTERVAL_MS.coingecko - 1; await hubB.fetch([p]); assert.equal(calls, 1);
  now.ms += 1; limited = true; await hubB.fetch([p]); assert.equal(calls, 2, "interval over: one process fetches and gets the 429");
  const r429 = await hubA.fetch([p]); assert.equal(calls, 2, "A does not call: B's 429 is in the cache");
  assert.equal(r429.obs.get("A")![0]!.price, 57.1); assert.equal(r429.obs.get("A")![0]!.time, 1_799_999_990, "old quote served with its original time, so maxAgeSec still applies");
  now.ms += CACHE_RATE_LIMIT_BACKOFF_MS - 1; await hubA.fetch([p]); assert.equal(calls, 2);
  now.ms += 1; limited = false; await hubA.fetch([p]); assert.equal(calls, 3);
});

test("hub + cache: only the stale sources go out, in one batched call; pool / fixed never touch the cache", async () => {
  const dir = tmp(), now = { ms: T }, urls: string[] = [];
  const f = (async (u: string) => { urls.push(u); return u.includes("m1") || u.includes("m2") ? json({ m1: { usdPrice: 2 }, m2: { usdPrice: 3 } }) : json({}); }) as unknown as typeof fetch;
  const hub = new SourceHub(ctxOf(f, now), DEFAULT_MIN_INTERVAL_MS, 8_000, new SourceCache(dir));
  await hub.fetch([pol("A", [jup, { kind: "fixed", price: 1, maxAgeSec: 5 }])]);
  assert.equal(urls.length, 1);
  const both = pol("B", [jup, { kind: "jupiter-v3", mint: "m2", maxAgeSec: 30 }]);
  const r = await hub.fetch([both]);
  assert.equal(urls.length, 2); assert.match(urls[1]!, /ids=m2$/, "m1 came from the cache, only m2 was asked for");
  assert.deepEqual(r.obs.get("B")!.map((o) => o.price), [2, 3]);
  assert.equal(fs.readdirSync(dir).length, 2, "two jupiter entries, nothing for fixed");
});

test("hub without a cache dir (env unset) behaves as before: every hub fetches on its own, nothing is written", async () => {
  const cfg = parseConfig({ PFP_RPC_URL: "https://x.example", PFP_KEYPAIR: "k", PFP_PROGRAM_ID: "p", PFP_SET: "s", PFP_POLICY_DIR: "d" }, []);
  assert.equal(cfg.sourceCacheDir, undefined);
  assert.equal(parseConfig({ PFP_RPC_URL: "https://x.example", PFP_KEYPAIR: "k", PFP_PROGRAM_ID: "p", PFP_SET: "s", PFP_POLICY_DIR: "d", PFP_SOURCE_CACHE_DIR: " /var/tmp/pfp-src " }, []).sourceCacheDir, "/var/tmp/pfp-src");
  const now = { ms: T }; let calls = 0;
  const f = (async () => { calls++; return json({ solana: { usd: 57.1, last_updated_at: 1_799_999_990 } }); }) as unknown as typeof fetch;
  const before = fs.readdirSync(os.tmpdir()).filter((x) => x.startsWith("pfp-sc-")).length;
  const hubA = new SourceHub(ctxOf(f, now)), hubB = new SourceHub(ctxOf(f, now));
  const p = pol("A", [cg, { kind: "fixed", price: 1, maxAgeSec: 5 }]);
  await hubA.fetch([p]); await hubB.fetch([p]); assert.equal(calls, 2, "two processes, two calls");
  await hubA.fetch([p]); assert.equal(calls, 2, "in-process pacing as before");
  assert.equal(fs.readdirSync(os.tmpdir()).filter((x) => x.startsWith("pfp-sc-")).length, before);
});

test("cache: a refusal that says when the window opens again is waited for until then, not 10 s; a token without a price loses its old one", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pfp-reset-")), c = new SourceCache(dir), T0 = 1_800_000_000_000, sec = T0 / 1000;
  c.store("j", { price: 5, time: sec }, T0);
  c.store("j", new Error(`HTTP 429 reset=${sec + 3}`), T0);
  assert.ok(c.lookup("j", 4_000, T0 + 3_400)); assert.equal(c.lookup("j", 4_000, T0 + 3_600), null, "asked again right after the window opened");
  for (const reset of [sec + 900, sec - 5, 0]) { c.store("j", new Error(`HTTP 429 reset=${reset}`), T0); assert.ok(c.lookup("j", 4_000, T0 + 9_900), `${reset}`); assert.equal(c.lookup("j", 4_000, T0 + 10_100), null, "never longer than 10 s"); }
  assert.equal(c.read("j")?.quote?.price, 5); c.store("j", new Error("jupiter: no price for mint"), T0); assert.equal(c.read("j")?.quote, undefined);
});
test("hub: a newer price in memory goes before an older one in the shared file", () => {
  const c = new SourceCache(fs.mkdtempSync(path.join(os.tmpdir(), "pfp-newer-"))), hub = new SourceHub({ nowMs: () => 1_000_000 } as never, undefined, undefined, c) as any, bad = new Error("HTTP 500"); c.store("j", { price: 5, time: 900 }, 900_000); hub.lastJup.set("j", { price: 6, time: 950 }); assert.equal(hub.kept("j", bad).price, 6); hub.lastJup.set("j", { price: 4, time: 850 }); assert.equal(hub.kept("j", bad).price, 5); hub.lastJup.clear(); assert.equal(hub.kept("j", bad).price, 5);
});
test("hub: Jupiter's last price stays, with its own time, whatever goes wrong with it, with and without the shared file", async () => {
  for (const shared of [true, false]) {
    let now = 1_800_000_000_000, mode = "ok"; const M = "So11111111111111111111111111111111111111112";
    const f = (async () => { if (mode === "down") throw new Error("socket hang up"); if (mode === "429") return new Response("", { status: 429, headers: { "x-ratelimit-reset": String(now / 1000 + 2) } }); return new Response(JSON.stringify(mode === "none" ? {} : { [M]: { usdPrice: 7 } }), { status: 200 }); }) as unknown as typeof fetch;
    const hub = new SourceHub({ fetchFn: f, nowMs: () => now, timeoutMs: 1_000, hermes: { url: "https://h" }, jupiter: { url: "https://j" }, coingecko: { url: "https://c", plan: "demo" }, allowFixed: false }, undefined, undefined, shared ? new SourceCache(fs.mkdtempSync(path.join(os.tmpdir(), "pfp-kept-"))) : undefined);
    const policy = { market: "X", feed: "f", class: "user", unitExp: -6, sources: [{ kind: "jupiter-v3", mint: M, maxAgeSec: 15 }], maxSpreadBps: 200, minSources: 2, moveBps: 10, heartbeatSec: 8 } as unknown as Policy;
    const look = async (sec: number, m: string) => { now += sec * 1000; mode = m; return (await hub.fetch([policy])).obs.get("X")![0]!; };
    assert.equal((await look(0, "ok")).time, 1_800_000_000);
    for (const [sec, m] of [[20, "down"], [20, "429"], [100, "down"], [100, "429"]] as const) { const o = await look(sec, m); assert.equal(o.price, 7, `${shared} ${m}`); assert.equal(o.time, 1_800_000_000); }
    assert.equal((await look(30, "ok")).time, 1_800_000_270); assert.equal((await look(30, "none")).price, undefined); assert.equal((await look(30, "down")).price, undefined, "a price it took back does not come again");
  }
});
