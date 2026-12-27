/** The entry point and the service script: what they refuse before anything is read from a cluster or signed. */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { Keypair } from "@solana/web3.js";
import { Connection } from "@solana/web3.js";
import { patient, watchUrl } from "./main.js";
import { Watch } from "./watch.js";

const ROOT = path.resolve(import.meta.dirname, "../../.."), key = () => Keypair.generate().publicKey.toBase58();
const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "lean-rewrite-")), manifest = (o: Record<string, unknown> = {}) => { const f = path.join(dir(), "manifest.json"); fs.writeFileSync(f, JSON.stringify({ network: "devnet", coreRules: "rewrite-v1", genesisHash: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG", dex: key(), programs: { percolator: { id: key() } }, markets: {}, ...o }, null, 1)); return f; };
// nothing of the caller's environment decides here; port 9 answers nobody
const run = (cmd: string, args: string[], env: Record<string, string>) => { const r = spawnSync(cmd, args, { cwd: ROOT, encoding: "utf8", timeout: 60_000, env: { PATH: process.env.PATH!, HOME: process.env.HOME!, LEAN_RPC_URL: "http://127.0.0.1:9", LEAN_RPC_FALLBACKS: "off", LEAN_KEYPAIR: "/nowhere/key.json", ...env } }); return { code: r.status, text: `${r.stdout}${r.stderr}` }; };
const keeper = (env: Record<string, string>, ...args: string[]) => run("node", ["--import", "tsx/esm", "src/lean-keeper.ts", ...args], env), service = (env: Record<string, string>) => run("bash", ["scripts/lean-rewrite.sh"], { SVC_DIR: dir(), ...env });

test("coreRules rewrite-v1 starts the keeper of the rewritten Core; live without a journal is refused before the network is asked", () => {
  const r = keeper({ LEAN_STACK_MANIFEST: manifest() }, "--live"); assert.notEqual(r.code, 0); assert.match(r.text, /rewrite keeper mode: LIVE/); assert.match(r.text, /refusing to run LIVE without an in-flight journal/);
});
test("a manifest of another cluster, a launcher without its cfg and the retired long/short settings are refused", () => {
  for (const [env, why] of [[{ LEAN_STACK_MANIFEST: manifest({ genesisHash: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" }) }, /genesis/i], [{ LEAN_STACK_MANIFEST: manifest({ programs: { percolator: { id: key() }, launcher: { id: key() }, feed_relay: { id: key() } } }) }, /launcherCfg/], [{ LEAN_STACK_MANIFEST: manifest(), LIQ_PORTFOLIO_LONG: key() }, /LIQ_PORTFOLIO_LONG is not used/]] as [Record<string, string>, RegExp][]) {
    const r = keeper(env); assert.notEqual(r.code, 0); assert.match(r.text, why);
  }
});
test("mainnet needs its explicit confirmation here too", () => {
  const r = keeper({ LEAN_STACK_MANIFEST: manifest({ network: "mainnet-beta", genesisHash: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" }), LEAN_CLUSTER: "mainnet-beta" }, "--live"); assert.notEqual(r.code, 0); assert.match(r.text, /CONFIRM_MAINNET/);
});
test("the service script: settings, dry-run switch, and what it refuses", () => {
  const file = path.join(dir(), "takers.txt"); fs.writeFileSync(file, `# ours\n${key()}\n\n${key()} # second\n`); const M = manifest(), only = { LEAN_STACK_MANIFEST: M, LEAN_SERVICE_CHECK_ONLY: "1" };
  assert.equal(service({ ...only, LIQ_PORTFOLIO_FILE: file }).text.trim(), "lean-rewrite: cluster=devnet mode=--live takeover portfolios=2 for users' markets=0"); assert.match(service(only).text, /takeover portfolios=0 for users' markets=0/);
  for (const v of ["1", "true", " yes ", "on"]) assert.match(service({ ...only, DRY_RUN: v }).text, /mode=--dry-run/); for (const v of ["", "0", "false", "OFF"]) assert.match(service({ ...only, KEEPER_DRY_RUN: v }).text, /mode=--live/);
  for (const [env, why] of [[{ ...only, LEAN_CLUSTER: "mainnet-beta" }, /must be devnet or local/], [{ ...only, LEAN_STACK_MANIFEST: manifest({ coreRules: "v2" }) }, /no coreRules/], [{ ...only, LIQ_PORTFOLIO_FILE: "/nowhere/list" }, /no file/]] as [Record<string, string>, RegExp][]) { const r = service(env); assert.equal(r.code, 2); assert.match(r.text, why); }
});
test("the list of takeover portfolios: a plain address is for our own markets as before, `user` behind it for users' markets, and anything else stops the start", () => {
  const M = manifest(), list = (text: string) => { const f = path.join(dir(), "takers.txt"); fs.writeFileSync(f, text); return service({ LEAN_STACK_MANIFEST: M, LEAN_SERVICE_CHECK_ONLY: "1", LIQ_PORTFOLIO_FILE: f }); }, [a, b, c] = [key(), key(), key()];
  const n = (text: string) => { const r = list(text); assert.equal(r.code, 0, r.text); return /portfolios=(\d+) for users' markets=(\d+)/.exec(r.text)!.slice(1).map(Number); };
  assert.deepEqual(n(`${a}\n${b}\n`), [2, 0]); assert.deepEqual(n(`# ours\n${a}\r\n  ${b} official # x\n\n${c}\tuser\n`), [2, 1]); assert.deepEqual(n(`${c} user`), [0, 1]); assert.deepEqual(n("# none\n"), [0, 0]);
  for (const [text, why] of [[`${a} users\n`, /line 1/], [`${a}\n${b} ${c}\n`, /line 2/], [`${a} user x\n`, /line 1/], [`${a}\n${a} user\n`, /cannot serve both/]] as [string, RegExp][]) { const r = list(text); assert.equal(r.code, 2, text); assert.match(r.text, why); assert.match(r.text, /is not a list/); }
});
test("the vendored clients are the recorded ones", () => {
  const base = path.join(ROOT, "src/lean/rewrite/vendor"), want = JSON.parse(fs.readFileSync(path.join(base, "PROVENANCE.json"), "utf8")).sha256 as Record<string, string>, have: Record<string, string> = {};
  const walk = (d: string) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else if (f.name !== "PROVENANCE.json") have[path.relative(base, p)] = createHash("sha256").update(fs.readFileSync(p)).digest("hex"); } }; walk(base); assert.deepEqual(have, want);
});

test("where price changes are told: the public socket on devnet, the RPC's own elsewhere, off when asked; on mainnet nothing unencrypted", () => {
  assert.equal(watchUrl({}, "devnet"), "wss://api.devnet.solana.com"); assert.equal(watchUrl({}, "local"), ""); assert.equal(watchUrl({ LEAN_RPC_URL: "https://rpc.example/?k=1" }, "mainnet"), "wss://rpc.example/?k=1"); for (const v of ["off", " OFF ", "none", "0"]) assert.equal(watchUrl({ LEAN_WS_URL: v }, "devnet"), null);
  assert.equal(watchUrl({ LEAN_WS_URL: "ws://127.0.0.1:8900" }, "mainnet"), "ws://127.0.0.1:8900"); assert.throws(() => watchUrl({ LEAN_WS_URL: "ws://rpc.example" }, "mainnet"), /wss/); assert.throws(() => watchUrl({ LEAN_WS_URL: "https://rpc.example" }, "devnet"), /must start with/);
});
test("the watched prices follow the served markets: each once, those no longer used are given up, and a socket that throws costs nothing", async () => {
  const on: string[] = [], off: number[] = [], hits: string[] = [], keys = Array.from({ length: 60 }, () => Keypair.generate().publicKey); let f: any, broken = false;
  const conn: any = { onProgramAccountChange: (_: unknown, g: any) => { f = g; return 0; }, onAccountChange: (k: any) => { if (broken) throw new Error("closed"); on.push(k.toBase58()); return on.length; }, removeAccountChangeListener: async (id: number) => { off.push(id); throw new Error("closed"); } }, lines: string[] = [];
  const w = new Watch({ conn, push: keys[0], now: () => 5, log: (l) => lines.push(l), hit: (k, a) => hits.push(`${k} ${a.slot}`) }); w.keep(keys.slice(1, 4)); w.keep(keys.slice(1, 4)); assert.equal(on.length, 3); w.keep(keys.slice(2, 5)); assert.deepEqual([on.length, off], [4, [1]]); w.keep(keys); assert.equal(w.stats.accounts, 50, "at most");
  f({ accountId: keys[9], accountInfo: { data: Buffer.alloc(1), owner: keys[0], lamports: 1 } }, { slot: 7 }); assert.deepEqual(hits, [`${keys[9].toBase58()} 7`]); broken = true; w.keep([Keypair.generate().publicKey]); assert.match(lines.join(), /not watched/); await new Promise((r) => setTimeout(r, 5));
});

test("a websocket that is refused is opened again less and less often, and every second again once it has worked", () => {
  const on = new Map<string, () => void>(), ws: any = { on: (e: string, f: () => void) => on.set(e, f), reconnect_interval: 1_000 }; patient({ _rpcWebSocket: ws } as any); const seen: number[] = []; for (let i = 0; i < 8; i++) { on.get("error")!(); seen.push(ws.reconnect_interval); }
  assert.deepEqual(seen, [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000]); on.get("open")!(); assert.equal(ws.reconnect_interval, 1_000);
  const real = new Connection("http://127.0.0.1:1") as any; assert.equal(typeof real._rpcWebSocket.on, "function"); assert.equal(real._rpcWebSocket.reconnect_interval, 1_000); assert.doesNotThrow(() => patient({} as any));
});
