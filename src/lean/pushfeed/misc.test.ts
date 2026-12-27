import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { Keypair, PublicKey, SYSVAR_CLOCK_PUBKEY, type AccountInfo } from "@solana/web3.js";
import { DEVNET_GENESIS, EndpointRing, MAINNET_GENESIS, expectedGenesis, type PusherConn } from "./endpoints.ts";
import { parseConfig } from "./config.ts";
import { chunk, ensureLut, LUT_EXTEND_CHUNK, lutMissing, lutPlan } from "./lut.ts";
import { errText, pfp, Said } from "./log.ts";
import { clockAccount, feedAccount, setAccount, PROG, SET } from "./testkit.ts";
import { loadPolicy } from "./policy.ts";
import { expandUserPolicy, type FeedEvent } from "./user-policy.ts";
import { fakeProvider, pumpPools } from "../price/testkit.ts";

const ROOT = path.join(import.meta.dirname, "..", "..", "..");

test("genesis: mainnet is refused outright (also as an override); devnet is the default", () => {
  assert.equal(expectedGenesis(undefined), DEVNET_GENESIS);
  assert.throws(() => expectedGenesis(MAINNET_GENESIS), /refusing to run on mainnet/);
  assert.equal(expectedGenesis("abc"), "abc");
});
test("the ring says at which slot a blockhash was read, when the node does", async () => {
  const ring = new EndpointRing(["https://a"], DEVNET_GENESIS, async () => DEVNET_GENESIS, () => ({ ...stub(), async getLatestBlockhashAndContext() { return { context: { slot: 77 }, value: { blockhash: "h", lastValidBlockHeight: 9 } }; } }));
  assert.deepEqual(await ring.getLatestBlockhash(), { blockhash: "h", lastValidBlockHeight: 9, slot: 77 });
});
const stub = (): PusherConn => ({ async getMultipleAccountsInfoAndContext() { throw new Error("down"); }, async getBalance(): Promise<number> { throw new Error("down"); }, async getLatestBlockhash() { throw new Error("x"); }, async sendRawTransaction() { throw new Error("x"); }, async getSignatureStatuses() { throw new Error("x"); } });
test("every RPC endpoint is checked at start: a fallback on mainnet (or unreachable) refuses the whole run", async () => {
  const g: Record<string, string> = { "https://a": DEVNET_GENESIS, "https://b": DEVNET_GENESIS };
  const get = async (u: string) => { if (!(u in g)) throw new Error("unreachable"); return g[u]!; };
  await new EndpointRing(["https://a", "https://b"], DEVNET_GENESIS, get, stub).verifyAll();
  g["https://b"] = MAINNET_GENESIS;
  await assert.rejects(new EndpointRing(["https://a", "https://b"], DEVNET_GENESIS, get, stub).verifyAll(), /endpoint #1 does not report/);
  await assert.rejects(new EndpointRing(["https://a", "https://zzz"], DEVNET_GENESIS, get, stub).verifyAll(), /endpoint #1/);
  await assert.rejects(new EndpointRing(["https://b"], DEVNET_GENESIS, get, stub).verifyAll(), /endpoint #0/);
});
test("genesis check retries an unreachable / rate-limited endpoint, but a wrong genesis is final (no retry) and a dead endpoint still refuses", async () => {
  let n = 0; const sleeps: number[] = [];
  const flaky = async () => { if (++n <= 3) throw new Error("429"); return DEVNET_GENESIS; };
  await new EndpointRing(["https://a"], DEVNET_GENESIS, flaky, stub, () => {}, async (ms) => { sleeps.push(ms); }).verifyAll();
  assert.equal(n, 4); assert.deepEqual(sleeps, [500, 1000, 2000]);
  let m = 0; await assert.rejects(new EndpointRing(["https://a"], DEVNET_GENESIS, async () => { m++; return MAINNET_GENESIS; }, stub, () => {}, async () => {}).verifyAll(), /does not report/);
  assert.equal(m, 1);
  let d = 0; await assert.rejects(new EndpointRing(["https://a"], DEVNET_GENESIS, async () => { d++; throw new Error("down"); }, stub, () => {}, async () => {}).verifyAll(), /does not report/);
  assert.equal(d, 6);
});
test("failover: switches only after 2 failures AND only to an endpoint that reports the devnet genesis", async () => {
  const g: Record<string, string> = { "https://a": DEVNET_GENESIS, "https://b": DEVNET_GENESIS };
  const logs: string[] = [];
  const ring = new EndpointRing(["https://a", "https://b"], DEVNET_GENESIS, async (u) => g[u]!, () => stub(), (l) => logs.push(l));
  await assert.rejects(ring.getBalance(SET)); assert.equal(ring.index, 0);
  await assert.rejects(ring.getBalance(SET)); assert.equal(ring.index, 1);
  g["https://a"] = MAINNET_GENESIS; // now the only other endpoint is mainnet: never switch to it
  await assert.rejects(ring.getBalance(SET)); await assert.rejects(ring.getBalance(SET));
  assert.equal(ring.index, 1); assert.ok(logs.some((l) => l.startsWith("PFP RPC no-switch")));
});

test("config: what is required, flags, mainnet genesis refused, limits", () => {
  const base = { PFP_RPC_URL: "https://devnet.example", PFP_KEYPAIR: "/k.json", PFP_PROGRAM_ID: "p", PFP_SET: "s", PFP_PROVIDERS: "/p.json", PFP_CORE_PROGRAM: "c", PFP_RELAY_PROGRAM: "r" };
  const c = parseConfig(base, []); assert.equal(c.live, false); assert.equal(c.tickMs, 10_000); assert.equal(c.feedsEveryMs, 3_000); assert.equal(parseConfig(base, ["--live"]).live, true); assert.throws(() => parseConfig(base, ["--yolo"]), /unknown argument/);
  for (const k of ["PFP_PROVIDERS", "PFP_RPC_URL", "PFP_SET", "PFP_CORE_PROGRAM"]) assert.throws(() => parseConfig({ ...base, [k]: "" }, []), new RegExp(`${k} is required`));
  assert.throws(() => parseConfig({ ...base, PFP_EXPECT_GENESIS: MAINNET_GENESIS }, []), /mainnet/); assert.throws(() => parseConfig({ ...base, PFP_TICK_MS: "10" }, []), /PFP_TICK_MS/);
  assert.deepEqual([c.maxTokens, c.firstFeeds, c.publicFile], [undefined, [], undefined]); const [a, b] = [SET.toBase58(), Keypair.generate().publicKey.toBase58()], d = parseConfig({ ...base, PFP_MAX_TOKENS: "28", PFP_FIRST_FEEDS: `${a}, ${b}\n${a}`, PFP_PUBLIC_FILE: "/t.json" }, []); assert.deepEqual([d.maxTokens, d.firstFeeds, d.publicFile], [28, [a, b], "/t.json"]);
  for (const x of ["0", "201", "many"]) assert.throws(() => parseConfig({ ...base, PFP_MAX_TOKENS: x }, []), /PFP_MAX_TOKENS/); assert.throws(() => parseConfig({ ...base, PFP_FIRST_FEEDS: "PENGU" }, []), /PFP_FIRST_FEEDS/);
  const l = parseConfig({ ...base, PFP_USER_FEEDS_COPY: "/c.json" }, ["--list", "/l.json"]); assert.deepEqual([l.list, l.feedsCopy, l.live, c.list, c.feedsCopy], ["/l.json", "/c.json", false, undefined, undefined]); for (const a of [["--list"], ["--live", "--list", "/l.json"], ["--list", "/l.json", "--live"]]) assert.throws(() => parseConfig(base, a), /stands alone/);
});
test("of somebody else's error only a number is told, or node's own word for a connection that failed", () => {
  const cause = (code: unknown) => Object.assign(new Error("fetch failed"), { cause: { code } });
  for (const [e, want] of [[new Said("our own words"), "our own words"], [new Error("429 Too Many: key abc"), "error 429"], [new Error("failed to get recent blockhash: Error: 503 : at https://x/KEY"), "error 503"], [Object.assign(new Error("KEY"), { code: -32005 }), "error -32005"], [Object.assign(new Error("KEY"), { code: "KEY" }), "error without a number"], [cause("ECONNREFUSED"), "error ECONNREFUSED"], [cause("SECRET"), "error without a number"], ["KEY", "error without a number"], [undefined, "error without a number"]] as const) assert.equal(errText(e), want);
  assert.equal(pfp("SKIP", { market: "A", detail: "has space", n: 3n, u: undefined }), 'PFP SKIP market=A detail="has space" n=3');
});

test("lut: missing addresses, create + extend chunks, never more than the chunk size per transaction", () => {
  const ks = Array.from({ length: 45 }, () => Keypair.generate().publicKey);
  assert.equal(lutMissing(ks.slice(0, 10), ks).length, 35);
  assert.equal(lutMissing([], [ks[0]!, ks[0]!]).length, 1);
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  const p = lutPlan({ authority: ks[0]!, recentSlot: 5, existing: null, want: ks });
  assert.equal(p.groups.length, 1 + Math.ceil(45 / LUT_EXTEND_CHUNK));
  const q = lutPlan({ authority: ks[0]!, recentSlot: 5, existing: { address: p.address, have: ks.slice(0, 40) }, want: ks });
  assert.equal(q.groups.length, 1); assert.ok(q.address.equals(p.address));
});
test("lut dry-run: no table and no --live -> no table (legacy txs), and nothing is sent or written", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pfp-lut-")), file = path.join(dir, "lut.json");
  let sends = 0;
  const r = await ensureLut({ conn: { getSlot: async () => 1, getAddressLookupTable: async () => ({ value: null }) }, payer: Keypair.generate(), want: [SET], file, live: false, log: () => {}, send: async () => { sends++; } });
  assert.equal(r, null); assert.equal(sends, 0); assert.equal(fs.existsSync(file), false);
});
test("lut live: a transient failure of the create send (stale node / 429) is retried with a fresh, older slot; extends are retried too", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pfp-lut-")), file = path.join(dir, "lut.json");
  const { AddressLookupTableAccount } = await import("@solana/web3.js");
  const payer = Keypair.generate(), want = [SET, Keypair.generate().publicKey];
  const slots: number[] = []; let n = 0, createdAt: PublicKey | undefined;
  const conn = { getSlot: async () => { slots.push(1000); return 1000; }, getAddressLookupTable: async (a: PublicKey) => ({ value: new AddressLookupTableAccount({ key: a, state: { deactivationSlot: 0xffffffffffffffffn, lastExtendedSlot: 10, lastExtendedSlotStartIndex: 0, authority: payer.publicKey, addresses: want } }) }) };
  const logs: string[] = [];
  const r = await ensureLut({ conn, payer, want, file, live: true, log: (l) => logs.push(l), sleep: async () => {},
    send: async (ixs) => { n++; if (n === 1) throw new Error("Simulation failed. 1000 is not a recent slot"); if (n === 3) throw new Error("429"); createdAt ??= ixs[0]!.keys[0]!.pubkey; } });
  assert.ok(r); assert.equal(n, 4); // create(fail) create extend(fail) extend
  assert.equal(logs.filter((l) => l.startsWith("PFP LUT retry")).length, 2);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).address, createdAt!.toBase58());
});
test("lut live: creates, extends, writes the address file, waits until the table is active", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pfp-lut-")), file = path.join(dir, "lut.json");
  const { AddressLookupTableAccount } = await import("@solana/web3.js");
  const payer = Keypair.generate(), want = Array.from({ length: 25 }, () => Keypair.generate().publicKey);
  const sent: number[] = []; let slot = 10, addr: PublicKey | undefined;
  const conn = { getSlot: async () => slot, getAddressLookupTable: async (a: PublicKey) => { addr = a; slot++; return { value: new AddressLookupTableAccount({ key: a, state: { deactivationSlot: 0xffffffffffffffffn, lastExtendedSlot: 10, lastExtendedSlotStartIndex: 0, authority: payer.publicKey, addresses: want } }) }; } };
  const r = await ensureLut({ conn, payer, want, file, live: true, log: () => {}, send: async (ixs) => { sent.push(ixs.length); }, sleep: async () => {} });
  assert.ok(r); assert.equal(sent.length, 3); // create + 2 extends (20 + 5)
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).address, addr!.toBase58());
});

// ---- end to end: the real entry point against a fake JSON-RPC server
function fakeRpc(genesis: string, accounts: Map<string, AccountInfo<Buffer>>) {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => {
      const j = JSON.parse(body), one = (q: any) => {
        seen.push(q.method);
        const ctx = { slot: 5000, apiVersion: "2.0.0" };
        let result: unknown = null;
        if (q.method === "getGenesisHash") result = genesis;
        else if (q.method === "getMultipleAccounts") result = { context: ctx, value: q.params[0].map((k: string) => { const a = accounts.get(k); return a ? { data: [a.data.toString("base64"), "base64"], executable: false, lamports: a.lamports, owner: a.owner.toBase58(), rentEpoch: 0, space: a.data.length } : null; }) };
        else if (q.method === "getBalance") result = { context: ctx, value: 5_000_000_000 };
        else if (q.method === "getLatestBlockhash") result = { context: ctx, value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 100 } };
        return { jsonrpc: "2.0", id: q.id, result };
      };
      res.setHeader("content-type", "application/json"); res.end(JSON.stringify(Array.isArray(j) ? j.map(one) : one(j)));
    });
  });
  return { server, seen, listen: () => new Promise<string>((r) => server.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(server.address() as any).port}`))) };
}
function runEntry(env: Record<string, string>, args: string[]): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ["--import", "tsx/esm", "src/lean-pushfeed-pusher.ts", ...args], { cwd: ROOT, env: { PATH: process.env.PATH ?? "", ...env } });
    let out = ""; p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d));
    const t = setTimeout(() => p.kill("SIGKILL"), 60_000);
    p.on("close", (code) => { clearTimeout(t); resolve({ code, out }); });
  });
}
async function entryFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pfp-e2e-")), file = (n: string, v: string) => { const f = path.join(dir, n); fs.writeFileSync(f, v, { mode: 0o600 }); return f; }, mint = Keypair.generate().publicKey.toBase58(), pools = pumpPools([{ mint, usd: 0.05 }]);
  const kp = Keypair.generate(), ev: FeedEvent = { pf: 1, op: "feed", f: Keypair.generate().publicKey.toBase58(), m: mint, s: "FIX", d: 6, u: -9, p: [["ps", pools.at[0]!, "SOL"]], t: "thin", g: [] }, pol = loadPolicy(expandUserPolicy(ev));
  const accounts = new Map<string, AccountInfo<Buffer>>([[SYSVAR_CLOCK_PUBKEY.toBase58(), clockAccount(Date.now() / 1000)], [SET.toBase58(), setAccount({ keys: [{ key: Keypair.generate().publicKey }, { key: kp.publicKey }, { key: Keypair.generate().publicKey }], confCapBps: 100n })], [ev.f, feedAccount({ policyHash: pol.hash, unitExp: -9, aggCount: 1n })]]);
  const nodes = await Promise.all(KEYS.map((k) => fakeProvider(pools.accounts, k))), now = Math.floor(Date.now() / 1000), feedsFile = file("feeds.json", JSON.stringify({ v: 1, program: PROG.toBase58(), set: SET.toBase58(), cursor: "done", feeds: [{ event: ev, createdAt: now }], pending: [], wakes: [], used: [], places: [ev.f], nextWalkAt: now + 3_600 }));
  const env = (rpc: string) => ({ PFP_RPC_URL: rpc, PFP_KEYPAIR: file("key.json", JSON.stringify([...kp.secretKey])), PFP_PROGRAM_ID: PROG.toBase58(), PFP_SET: SET.toBase58(), PFP_RELAY_PROGRAM: PROG.toBase58(), PFP_CORE_PROGRAM: PROG.toBase58(), PFP_USER_FEEDS_STATE: feedsFile, PFP_HEALTH_FILE: path.join(dir, "h.json"), PFP_LUT_FILE: path.join(dir, "lut.json"),
    PFP_PROVIDERS: file("providers.json", JSON.stringify(nodes.map((n, i) => ({ url: n.url, header: "x-api-key", keyFile: file(`k${i}`, KEYS[i]!) })))) });
  return { dir, kp, accounts, env, pol, nodes, close: () => nodes.forEach((n) => n.close()) };
}
const KEYS = ["ab12", "k9x2short", "SECRET-with.dots_and-dashes"];
test("entry: an RPC that reports the MAINNET genesis is refused before anything else happens (exit != 0, no account read)", async () => {
  const f = await entryFixture(), rpc = fakeRpc(MAINNET_GENESIS, f.accounts); const url = await rpc.listen();
  try {
    const r = await runEntry(f.env(url), ["--once"]);
    assert.notEqual(r.code, 0); assert.match(r.out, /refusing to run/);
    assert.deepEqual([...new Set(rpc.seen)], ["getGenesisHash"]);
    assert.ok(!r.out.includes(Buffer.from(f.kp.secretKey).toString("base64")));
  } finally { rpc.server.close(); f.close(); }
});
test("entry: a fallback endpoint on mainnet refuses the run even when the primary is devnet", async () => {
  const f = await entryFixture(), good = fakeRpc(DEVNET_GENESIS, f.accounts), bad = fakeRpc(MAINNET_GENESIS, f.accounts);
  const [u1, u2] = [await good.listen(), await bad.listen()];
  try {
    const r = await runEntry({ ...f.env(u1), PFP_RPC_FALLBACKS: u2 }, ["--once"]);
    assert.notEqual(r.code, 0); assert.match(r.out, /endpoint #1/);
  } finally { good.server.close(); bad.server.close(); f.close(); }
});
test("entry: refuses to start when its key is not in the set", async () => {
  const f = await entryFixture(); f.accounts.set(SET.toBase58(), setAccount({ keys: [{ key: Keypair.generate().publicKey }] }));
  const rpc = fakeRpc(DEVNET_GENESIS, f.accounts), url = await rpc.listen();
  try { const r = await runEntry(f.env(url), ["--once"]); assert.notEqual(r.code, 0); assert.match(r.out, /not a live key in the set/); assert.ok(!rpc.seen.includes("sendTransaction")); }
  finally { rpc.server.close(); f.close(); }
});
test("entry dry-run (no --live): reads, prints PFP DRYRUN with the value, writes health, sends NOTHING (no sendTransaction call), creates no files besides health", async () => {
  const f = await entryFixture(), rpc = fakeRpc(DEVNET_GENESIS, f.accounts), url = await rpc.listen();
  try {
    f.nodes[1]!.mode = "refuses"; // and quotes its key; the third is asked for it
    const r = await runEntry(f.env(url), ["--once"]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, new RegExp(`PFP DRYRUN .*${f.pol.policy.market}:50000000±`)); const all = r.out + fs.readFileSync(path.join(f.dir, "h.json"), "utf8"); assert.ok(f.nodes.every((n) => n.calls > 0)); for (const k of KEYS) assert.ok(!all.includes(k), `${k} in ${all}`);
    assert.ok(!rpc.seen.includes("sendTransaction")); assert.ok(!rpc.seen.includes("getLatestBlockhash"));
    assert.ok(rpc.seen.includes("getMultipleAccounts"));
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, "h.json"), "utf8")).dryRun, true);
    assert.equal(fs.existsSync(path.join(f.dir, "lut.json")), false);
  } finally { rpc.server.close(); f.close(); }
});

import { isTransient, retryTransient } from "./rpcfetch.ts";
test("start-up retry: rate limits / network blips are retried with backoff; a refusal is final and never retried", async () => {
  let n = 0; const sleeps: number[] = [];
  const r = await retryTransient("x", async () => { if (++n < 4) throw new Error("429 Too Many Requests"); return "ok"; }, { sleep: async (ms) => { sleeps.push(ms); } });
  assert.equal(r, "ok"); assert.deepEqual(sleeps, [1000, 2000, 3000]);
  let m = 0;
  await assert.rejects(retryTransient("x", async () => { m++; throw new Error("refusing to start: pusher key is not a live key in the set"); }, { sleep: async () => {} }), /refusing to start/);
  assert.equal(m, 1);
  let k = 0;
  await assert.rejects(retryTransient("x", async () => { k++; throw new Error("fetch failed"); }, { attempts: 3, sleep: async () => {} }), /fetch failed/);
  assert.equal(k, 3);
  assert.ok(isTransient(new Error("failed to get recent blockhash: x")) && !isTransient(new Error("not a PushFeed set account")));
});
