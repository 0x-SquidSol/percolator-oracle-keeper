/**
 * The four processes of the launch as they are started for real (`src/lean-keeper.ts`: settings, key files, sockets, health files, signals), against nodes of this machine that speak JSON over HTTP and have the real programs behind them.
 * Everything else in this folder runs in one process with a clock of its own; here the clock is the real one. Of the nodes one refuses every second request with 429 and one never answers.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import { U, test } from "../../rewrite/e2e/world.js";
import { prime } from "./machine.js";
import { Sim, crankOf } from "./sim.js";

/** ms */ const SLOT = 250, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
test("PROCESSES two savers, a helper and an outsider start, serve a pool past its stop, live through a kill, and end when they are told to", { skip: missingPush, timeout: 120_000 }, async (c) => {
  const s = new Sim(9), { w } = s, p = await s.market("T0", 20_000), seats = Array.from({ length: 4 }, () => s.sit(p, 3_000, true, 9_000)), weak = s.sit(p, 500, false, 2_300), dir = fs.mkdtempSync(path.join(os.tmpdir(), "saver-")), genesis = Keypair.generate().publicKey.toBase58();
  s.price(p, 1.1); for (let i = 0; i < 60; i++) { await s.run(5); w.send([crankOf(w, p.l)]); } assert.ok(w.M(p.l.market).markPrice > 1_090_000n); prime(s, p, 0.19); // (a price follows its feed by 10 % a minute at most: from here on that is real time)
  const acct = (a: any, cut?: { offset: number; length: number }) => a && { data: [Buffer.from(cut ? a.data.subarray(cut.offset, cut.offset + cut.length) : a.data).toString("base64"), "base64"], executable: false, lamports: a.lamports, owner: a.owner.toBase58(), rentEpoch: 0, space: a.data.length }, seen: Record<string, number> = {}, k = w.conn as any;
  const answer = async (m: string, a: any[]): Promise<unknown> => {
    switch (m) {
      case "getGenesisHash": return genesis; case "getSlot": return w.slot; case "getBalance": return { context: { slot: w.slot }, value: w.get(new PublicKey(a[0]))?.lamports ?? 0 };
      case "getMultipleAccounts": return { context: { slot: w.slot }, value: a[0].map((x: string) => acct(w.get(new PublicKey(x)), a[1]?.dataSlice)) };
      case "getProgramAccounts": { const r = await k.getProgramAccounts(new PublicKey(a[0]), a[1]); return { context: r.context, value: r.value.map((x: any) => ({ pubkey: x.pubkey.toBase58(), account: acct(x.account, a[1].dataSlice) })) }; }
      case "getLatestBlockhash": { const r = await k.getLatestBlockhash(); return { context: { slot: w.slot }, value: r }; }
      case "sendTransaction": return k.sendRawTransaction(Buffer.from(a[0], a[1].encoding), a[1]);
      default: throw new Error(`nobody should ask for ${m}`);
    }
  };
  let turn = 0; const odd: string[] = [], server = http.createServer((q, r) => { let b = ""; q.on("data", (x) => (b += x)); q.on("end", () => { void (async () => {
    if (q.url === "/silent") return; if (q.url === "/busy" && turn++ % 2) { r.writeHead(429).end("Too Many Requests"); return; } const { id, method, params } = JSON.parse(b); seen[method] = (seen[method] ?? 0) + 1;
    const body = await answer(method, params ?? []).then((result) => ({ result }), (e) => { if (!e.logs) odd.push(e.message); return { error: { code: -32002, message: String(e.message).replace(/^Simulation failed\. \nMessage: /, ""), data: { logs: e.logs ?? [] } } }; });
    r.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, ...body }));
  })(); }); }); await new Promise<void>((f) => server.listen(0, "127.0.0.1", f)); const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const P = s.pins, manifest = path.join(dir, "manifest.json"); fs.writeFileSync(manifest, JSON.stringify({ coreRules: "rewrite-v1", network: "local", genesisHash: genesis, dex: P.dex.toBase58(), programs: { percolator: P.percolator.toBase58(), launcher: P.launcher.toBase58(), feed_relay: P.feedRelay.toBase58(), risk_controller: P.riskController.toBase58() }, singletons: { launcherCfg: P.launcherCfgs[0].toBase58() } }));
  const keys = new Map<string, Keypair>(), logs: Record<string, string> = {}, kids: Record<string, ChildProcess> = {}, ends: Record<string, Promise<number | null>> = {}, health = (n: string) => { try { return JSON.parse(fs.readFileSync(path.join(dir, `${n}.json`), "utf8")).health; } catch { return null; } };
  const start = (n: string, kind: string): void => {
    const key = path.join(dir, `${n}.key`); if (kind !== "outsider" && !keys.has(n)) { const x = Keypair.generate(); keys.set(n, x); fs.writeFileSync(key, JSON.stringify([...x.secretKey]), { mode: 0o600 }); w.set(x.publicKey, Buffer.alloc(0), SystemProgram.programId, 1_000_000_000_000); }
    const kid = (kids[n] = spawn(process.execPath, ["--import", "tsx/esm", "src/lean-keeper.ts"], { env: { PATH: process.env.PATH, HOME: dir, LEAN_KEEPER: kind, LEAN_CLUSTER: "local", LEAN_STACK_MANIFEST: manifest, LEAN_RPC_URL: `${url}/busy`, LEAN_RPC_FALLBACKS: `${url}/silent,${url}/good`, LEAN_RPC_PER_MIN: "240", LEAN_HEALTH_FILE: path.join(dir, `${n}.json`), ...(kind === "outsider" ? { LEAN_WATCH_KEYS: [...keys.values()].map((x) => x.publicKey.toBase58()).join() } : { LEAN_KEYPAIR: key, LEAN_LIVE: "1" }) } }));
    for (const o of [kid.stdout, kid.stderr]) o!.on("data", (x) => { logs[n] = (logs[n] ?? "") + x; if (process.env.VERBOSE) process.stdout.write(`${n}: ${x}`); }); ends[n] = new Promise((f) => kid.on("exit", (code) => f(code)));
  };
  w.slotMs = SLOT; const clock = setInterval(() => w.pass(SLOT), SLOT), until = async (what: string, sec: number, f: () => boolean) => { const t = Date.now(); while (!f()) { if (Date.now() - t > sec * 1_000) assert.fail(`not within ${sec} s: ${what}\n${Object.entries(logs).map(([n, l]) => `== ${n}\n${l.slice(-1_500)}`).join("\n")}`); await sleep(50); } return (Date.now() - t) / 1_000; };
  try {
    start("a", "saver"); start("b", "saver"); start("helper", "helper"); start("outsider", "outsider");
    const up = await until("all four have looked", 40, () => ["a", "b", "helper", "outsider"].every((n) => (health(n)?.markets ?? 0) > 0)); /** (the silent node is told of, and nothing else) */ const calm = (): boolean => { const h = health("outsider"); return h?.code === 1 && h.reasons.length === 1 && /^node 2 has not shown everything yet$/.test(h.reasons[0]); }; await until("the outsider says that all is well, but for its silent node", 20, calm);
    const at = w.slot, open = () => seats.filter((x) => s.open(x)).length; s.price(p, 1.5); kids.a.kill("SIGKILL"); await ends.a; start("a", "saver");
    const under = await until("the seat under its line is closed", 30, () => !s.open(weak)), first = await until("the first winner is closed", 30, () => open() < 4); const slots = w.slot - at; await sleep(3_000);
    const by = [...keys].map(([n, x]) => `${n} ${w.landed.filter((l) => l.ok && w.signed.get(l.sig)?.tx.feePayer?.equals(x.publicKey)).length}`).join(", ");
    for (const n of Object.keys(kids)) kids[n].kill("SIGTERM"); const codes = await Promise.race([Promise.all(Object.values(ends)), sleep(3_000).then(() => "they do not end")]);
    c.diagnostic(`up after ${up.toFixed(1)} s; seat under its line ${under.toFixed(1)} s, first winner ${first.toFixed(1)} s later, ${slots} slots after the price; landed: ${by}; requests ${JSON.stringify(seen)}; verdict ${JSON.stringify(health("outsider")).slice(0, 300)}`);
    assert.deepEqual(codes, [0, 0, 0, 0]); assert.deepEqual(odd, []); assert.equal(w.conserved(), 0n); assert.ok(!Object.values(logs).some((l) => /FATAL|another chain/.test(l)));
  } finally { clearInterval(clock); for (const x of Object.values(kids)) x.kill("SIGKILL"); server.closeAllConnections(); server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
