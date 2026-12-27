/** The real process of the orders feed against made providers and a made chain. */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import { Keypair, PublicKey, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { RC_CFG_SIZE } from "./lean/rewrite/vendor/companions/risk.js";
import { GENESIS_HASH } from "./rpc-failover.ts";
import { DEVNET_GENESIS } from "./lean/pushfeed/endpoints.ts";
import { V2_SIZE, PFR2 } from "./lean/pushfeed/feed.ts";
import { clockAccount, feedAccount, PROG, SET, setAccount } from "./lean/pushfeed/testkit.ts";
import { policyHashOf } from "./lean/pushfeed/policy.ts";
import { AWAKE_SEC } from "./lean/pushfeed/user-feeds.ts";
import { expandUserPolicy, memoText, SOL_USD_LEG, type FeedEvent } from "./lean/pushfeed/user-policy.ts";
import { fakeProvider, pumpPools, type Provider } from "./lean/price/testkit.ts";

const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms)), KEYS = ["ab12", "k9x2short", "SECRET-with.dots_and-dashes"], STACK = "st4ck-node-key", CAP = 5_000_000_000n;
const K = () => Keypair.generate().publicKey, put = (d: Buffer, k: PublicKey, o: number) => { k.toBuffer().copy(d, o); };
/** a stack with `n` markets, a chain that quotes its own address when it refuses, three providers */
async function world(n: number, own = false, made: { cap?: bigint; genesis?: string; /** so many of them have a place */ served?: number } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orders-feed-")), file = (f: string, v: unknown) => { const p = path.join(dir, f); fs.writeFileSync(p, typeof v === "string" ? v : JSON.stringify(v), { mode: 0o600 }); return p; };
  const rc = K(), rp = K(), mints = Array.from({ length: n }, () => K().toBase58()), pools = pumpPools(mints.map((mint, i) => ({ mint, usd: 0.05 * (i + 1) }))), cfgs: object[] = [], relays: object[] = [], feeds: { event: FeedEvent }[] = [], ids: string[] = [], accounts = new Map<string, object>();
  const js = (owner: PublicKey, size: number, f: (d: Buffer) => void) => { const d = Buffer.alloc(size); f(d); return { owner: owner.toBase58(), lamports: 1, executable: false, rentEpoch: 0, data: [d.toString("base64"), "base64"] }; };
  mints.forEach((mint, i) => {
    const id = K(), market = K(), feed = K(); ids.push(id.toBase58());
    cfgs.push({ pubkey: id.toBase58(), account: js(rc, RC_CFG_SIZE, (c) => { c.writeUInt32LE(0x43524c50, 0); c[7] = 8; for (const o of [8, 40, 104]) put(c, K(), o); put(c, market, 72); }) });
    relays.push({ pubkey: K().toBase58(), account: js(rp, 352, (r) => { r.writeUInt32LE(0x594c5246, 0); r[4] = 3; r[5] = 4; r[6] = 1; put(r, feed, 72); put(r, market, 232); }) });
    accounts.set(feed.toBase58(), js(K(), V2_SIZE, (b) => { b.writeUInt32LE(PFR2, 0); b.writeUInt32LE(0x41444650, 32); b.writeBigUInt64LE(made.cap ?? CAP, 528); }));
    feeds.push({ event: { pf: 1, op: "feed", f: feed.toBase58(), m: mint, s: "TST", d: 6, u: -9, p: [["ps", pools.at[i]!, "SOL"]], t: "thin", g: [] } });
  });
  const chain = { refuses: false, /** the log of the feeds, newest first, and the feeds of the set */ log: [] as object[], made: [] as object[] }, stack = http.createServer((q, r) => { let t = ""; q.on("data", (d) => (t += d)); q.on("end", () => {
    const j = JSON.parse(t); r.setHeader("content-type", "application/json"); if (chain.refuses) { r.statusCode = 403; r.end(`bad key in ${q.url}`); return; }
    const result = j.method === "getGenesisHash" ? made.genesis ?? K().toBase58() : j.method === "getSignaturesForAddress" ? chain.log : j.method === "getProgramAccounts" ? (j.params[0] === rc.toBase58() ? cfgs : j.params[0] === PROG.toBase58() ? chain.made : relays) : j.method === "getBalance" ? { context: { slot: 1 }, value: 5_000_000_000 } : j.method !== "getMultipleAccounts" ? null : { context: { slot: 1 }, value: j.params[0].map((k: string) => accounts.get(k) ?? null) }; r.end(JSON.stringify({ jsonrpc: "2.0", id: j.id, result }));
  }); }); await new Promise<void>((ok) => stack.listen(0, "127.0.0.1", ok));
  const seen = KEYS.map(() => (own ? new Map(pools.accounts) : pools.accounts)), nodes = await Promise.all(KEYS.map((k, i) => fakeProvider(seen[i]!, k))) as [Provider, Provider, Provider];
  const env = { OF_MANIFEST: file("m.json", { programs: { risk_controller: { id: rc.toBase58() }, feed_relay: { id: rp.toBase58() } }, singletons: { relayRoot: "x", pushSet: "y" } }), OF_FEEDS: file("f.json", { feeds, served: feeds.slice(0, made.served ?? n).map((x) => x.event.f) }), OF_MARKETS: path.join(dir, "markets.json"), OF_RPC_URL: `http://127.0.0.1:${(stack.address() as AddressInfo).port}/v2/${STACK}`, OF_PORT: `${20_000 + Math.floor(Math.random() * 40_000)}`, OF_PROVIDERS: file("p.json", nodes.map((x, i) => ({ url: x.url, header: "x-api-key", keyFile: file(`k${i}`, KEYS[i]!) }))) };
  return { dir, ids, feeds, accounts, js, pools, seen, nodes, chain, env, file, close: () => { for (const x of nodes) x.close(); stack.close(); stack.closeAllConnections(); fs.rmSync(dir, { recursive: true, force: true }); } };
}
type Tick = { m: string; at: number; px: string; long: string; short: string; capUsd: string; got: number };
function run(env: Record<string, string>) {
  const me = { out: "", ticks: [] as Tick[], p: spawn(process.execPath, ["--import", "tsx/esm", "src/lean-orders-feed.ts"], { cwd: path.join(import.meta.dirname, ".."), env: { PATH: process.env.PATH ?? "", ...env } }) }, over = new Promise<number | null>((ok) => me.p.on("close", ok)); for (const s of [me.p.stdout, me.p.stderr]) s.on("data", (d) => { me.out += d; });
  const listen = async () => { while (!/ up\n/.test(me.out)) { assert.equal(me.p.exitCode, null, me.out); await sleep(50); } await new Promise<void>((ok) => http.get(`http://127.0.0.1:${env.OF_PORT}/ticks`, (r) => { ok(); let rest = ""; r.on("data", (d) => { const l = (rest + d).split("\n"); rest = l.pop()!; for (const x of l) me.ticks.push({ ...JSON.parse(x), got: Date.now() }); }); r.on("error", () => {}); })); };
  /** how long an order waits for a price from after it came; Infinity = more than 9 s */
  const order = async (m: string) => { const a = Date.now(); await fetch(`http://127.0.0.1:${env.OF_PORT}/order?m=${m}`); for (;;) { const t = me.ticks.find((x) => x.m === m && x.at > a); if (t) return { wait: t.got - a, t }; if (Date.now() - a > 9_000) return { wait: Infinity, t: undefined }; await sleep(20); } };
  return { me, over, listen, order };
}

test("orders are filled on a state from after they came, also when any one provider refuses, hangs or lags; two away: no price; no key anywhere", { timeout: 90_000 }, async () => {
  const w = await world(4), r = run(w.env); try {
    await r.listen(); const first = await Promise.all(w.ids.map(r.order)); first.forEach(({ wait, t }, i) => { assert.ok(wait < 4_500, `${wait}`); assert.equal(t!.px, `${50_000_000 * (i + 1)}`); assert.equal(t!.long, t!.px); assert.equal(t!.capUsd, "200000000", "a room starts from nothing, on devnet at $200"); });
    const rows = JSON.parse(fs.readFileSync(w.env.OF_MARKETS, "utf8")) as { pool: { cfg: string } }[]; assert.deepEqual(rows.map((x) => x.pool.cfg), w.ids);
    for (const i of [0, 1, 2]) for (const how of ["refuses", "hangs", "lags"] as const) {
      if (how === "lags") w.nodes[i]!.behind = 50; else w.nodes[i]!.mode = how; await sleep(100); w.pools.move(i, 1 + i); await sleep(900); const got = await Promise.all(w.ids.slice(0, 2).concat(w.ids[i]!).map(r.order)); got.forEach(({ wait }) => assert.ok(wait < 5_500, `node ${i + 1} ${how}: ${wait} ms`)); assert.equal(got[2]!.t!.px, `${(1 + i) * 1e9}`); w.nodes[i]!.mode = "ok"; w.nodes[i]!.behind = 0;
    }
    w.chain.refuses = true; w.nodes[0].mode = "refuses"; w.nodes[2].mode = "refuses"; await sleep(3_500); assert.equal((await r.order(w.ids[0]!)).wait, Infinity, "two away"); const health = await (await fetch(`http://127.0.0.1:${w.env.OF_PORT}/`)).text(); assert.equal(JSON.parse(health).nodes.length, 3);
    assert.match(r.me.out, /markets: error 403/); for (const k of [...KEYS, STACK]) assert.ok(!(r.me.out + health + fs.readdirSync(w.dir).filter((f) => f.startsWith("markets")).map((f) => fs.readFileSync(path.join(w.dir, f), "utf8")).join()).includes(k), k);
  } finally { r.me.p.kill(); await r.over; w.close(); }
});
const until = async (what: string, ok: () => boolean, ms = 30_000) => { for (const end = Date.now() + ms; !ok(); await sleep(100)) assert.ok(Date.now() < end, what); }, json = (f: string) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return undefined; } };
/** writes a robot's file: the feeds of all, and whom it serves */
const lister = (w: Awaited<ReturnType<typeof world>>, f: string) => (at: number[] | undefined) => { fs.writeFileSync(`${f}.n`, JSON.stringify({ feeds: w.feeds, ...(at ? { served: at.map((i) => w.feeds[i]!.event.f) } : {}) })); fs.renameSync(`${f}.n`, f); };
/** the pools that are asked for, out of these */
const asked = (w: Awaited<ReturnType<typeof world>>) => w.pools.at.flatMap((p, i) => (w.nodes.some((n) => n.asked.has(p)) ? [i] : [])), served = (w: Awaited<ReturnType<typeof world>>) => (json(w.env.OF_MARKETS) ?? []).map((x: { pool: { cfg: string } }) => w.ids.indexOf(x.pool.cfg)).sort();
test("only who has a place on the robots' lists is served and asked for, however many feeds and markets there are; a file without a list changes nothing", { timeout: 60_000 }, async () => {
  const w = await world(40, false, { served: 3 }), r = run(w.env), list = lister(w, w.env.OF_FEEDS); try {
    await r.listen(); await r.order(w.ids[0]!); await sleep(3_000); assert.deepEqual(served(w), [0, 1, 2]); assert.deepEqual(asked(w), [0, 1, 2]); assert.equal((await r.order(w.ids[7]!)).wait, Infinity, "an order for one that has no place");
    list([1, 2, 39]); await until("the new list", () => served(w).join() === "1,2,39"); await sleep(1_000); for (const n of w.nodes) n.asked.clear(); await sleep(4_000); assert.deepEqual(asked(w), [1, 2, 39]);
    list(undefined); await until("it says so", () => /0 of 1 robots' files say who is served/.test(r.me.out)); assert.deepEqual(served(w), [1, 2, 39]); assert.ok((await r.order(w.ids[39]!)).t);
  } finally { r.me.p.kill(); await r.over; w.close(); }
});
test("no robot is needed: while any one is away, with its last list or without a file, a new market gets its price and one that has lost its place goes; whom one robot alone serves is not served; with two files gone nothing changes", { timeout: 90_000 }, async () => {
  const w = await world(8), files = [0, 1, 2].map((i) => path.join(w.dir, `robot-${i}.json`)), lists = files.map((f) => lister(w, f)); for (const l of lists) l([0, 1]); const r = run({ ...w.env, OF_FEEDS: files.join() }); try {
    await r.listen(); assert.deepEqual(served(w), [0, 1]); let now = [0, 1];
    for (const away of [0, 1, 2]) { const next = [0, 2 + away]; lists.forEach((l, i) => { if (i !== away) l(next); }); await until(`robot ${away} is away`, () => served(w).join() === next.join()); assert.ok((await r.order(w.ids[2 + away]!)).t, "the new market has a price"); lists[away]!(next); now = next; }
    fs.rmSync(files[0]!); lists[1]!([...now, 5]); lists[2]!([...now, 5]); await until("a file is gone", () => served(w).join() === "0,4,5"); lists[1]!([0, 4, 5, 6]); lists[2]!([0, 4, 5, 7]); await sleep(4_000); assert.deepEqual(served(w), [0, 4, 5], "one robot alone");
    lists[1]!(undefined); await until("it says so", () => /1 of 3 robots' files say who is served/.test(r.me.out)); await sleep(3_500); assert.deepEqual(served(w), [0, 4, 5]);
  } finally { r.me.p.kill(); await r.over; w.close(); }
});
test("the started robot and the started feed serve the same few, those that the robot has places for: the launch market first, asleep or not, nobody who waits or sleeps; and both follow when somebody's place is free", { timeout: 120_000 }, async () => {
  const w = await world(4, false, { genesis: DEVNET_GENESIS }), kp = Keypair.generate(), now = Math.floor(Date.now() / 1000), born = [now - 9 * AWAKE_SEC, now - AWAKE_SEC + 25, now - 60, now - 9 * AWAKE_SEC], state = path.join(w.dir, "robot.json"), pub = path.join(w.dir, "public.json"); // the launch market; one that sleeps in 25 s; one that waits for its place; one that sleeps
  for (const [k, a] of [[SYSVAR_CLOCK_PUBKEY, clockAccount(now)], [SET, setAccount({ keys: [{ key: kp.publicKey }], confCapBps: 100n })]] as const) w.accounts.set(k.toBase58(), { ...w.js(a.owner, a.data.length, (d) => { a.data.copy(d); }) });
  fs.writeFileSync(state, JSON.stringify({ v: 1, program: PROG.toBase58(), set: SET.toBase58(), cursor: "done", feeds: w.feeds.map((x, i) => ({ event: x.event, createdAt: born[i] })), pending: [], wakes: [], used: [], places: [0, 1].map((i) => w.feeds[i]!.event.f), nextWalkAt: now + 3_600 }));
  const robot = spawn(process.execPath, ["--import", "tsx/esm", "src/lean-pushfeed-pusher.ts"], { cwd: path.join(import.meta.dirname, ".."), env: { PATH: process.env.PATH ?? "", PFP_RPC_URL: w.env.OF_RPC_URL, PFP_KEYPAIR: w.file("key.json", [...kp.secretKey]), PFP_PROGRAM_ID: PROG.toBase58(), PFP_SET: SET.toBase58(), PFP_RELAY_PROGRAM: PROG.toBase58(), PFP_CORE_PROGRAM: PROG.toBase58(), PFP_USER_FEEDS_STATE: state, PFP_USER_FEEDS_MS: "1000", PFP_LUT_FILE: path.join(w.dir, "lut.json"), PFP_PROVIDERS: w.env.OF_PROVIDERS, PFP_MAX_TOKENS: "2", PFP_FIRST_FEEDS: w.feeds[0]!.event.f, PFP_PUBLIC_FILE: pub } });
  let out = ""; for (const s of [robot.stdout, robot.stderr]) s.on("data", (d) => { out += d; }); const over = new Promise((ok) => robot.on("close", ok)), names = (at: number[]) => at.map((i) => w.feeds[i]!.event.f).sort().join(), says = (at: number[]) => json(state)?.served?.join() === names(at) && json(pub)?.tokens.served.join() === names(at); let r: ReturnType<typeof run> | undefined; try {
    await until("the robot's list", () => says([0, 1]), 24_000).catch((e) => { throw new Error(`${(e as Error).message}: ${out}`); }); assert.equal(json(pub).tokens.waiting.join(), names([2])); assert.equal(json(pub).tokens.room, false); await until("the robot's looks", () => asked(w).length > 0); assert.deepEqual(asked(w), [0, 1]);
    r = run({ ...w.env, OF_FEEDS: state }); await r.listen(); assert.deepEqual(served(w), [0, 1]); await until("the free place", () => says([0, 2]), 40_000); await until("in the feed", () => served(w).join() === "0,2");
    await sleep(1_500); for (const n of w.nodes) n.asked.clear(); await sleep(7_000); assert.deepEqual(asked(w), [0, 2]); assert.equal(robot.exitCode, null, out);
  } finally { robot.kill("SIGKILL"); await over; r?.me.p.kill(); await r?.over; w.close(); }
});
test("the started robot keeps 300 accounts for 100 tokens, and counts three for a pool with fine steps and one for a pool with wide ones, once two providers have shown it", { timeout: 60_000 }, async () => {
  const w = await world(35, false, { genesis: DEVNET_GENESIS }), kp = Keypair.generate(), now = Math.floor(Date.now() / 1000), state = path.join(w.dir, "robot.json"), pub = path.join(w.dir, "public.json");
  for (const [k, a] of [[SYSVAR_CLOCK_PUBKEY, clockAccount(now)], [SET, setAccount({ keys: [{ key: kp.publicKey }], confCapBps: 100n })]] as const) w.accounts.set(k.toBase58(), { ...w.js(a.owner, a.data.length, (d) => { a.data.copy(d); }) });
  const orca = w.pools.accounts.get(SOL_USD_LEG.pool)!, whirl = (every: number) => { const k = K().toBase58(), data = Buffer.from(orca.data); data.writeUInt16LE(every, 41); w.pools.accounts.set(k, { ...orca, data }); return k; };
  // 32 of nine accounts, one with fine steps, one with wide ones: 288 + 3 + 1. The last one takes nine and waits
  w.feeds.forEach((x, i) => { x.event.p = i === 32 ? [["wp", whirl(1), "SOL"]] : i === 33 ? [["wp", whirl(64), "SOL"]] : [0, 1, 2].map(() => ["ps", K().toBase58(), "SOL"] as [string, string, string]) as FeedEvent["p"]; });
  fs.writeFileSync(state, JSON.stringify({ v: 1, program: PROG.toBase58(), set: SET.toBase58(), cursor: "done", feeds: w.feeds.map((x, i) => ({ event: x.event, createdAt: now - 600 + i })), pending: [], wakes: [], used: [], places: w.feeds.slice(0, 34).map((x) => x.event.f), nextWalkAt: now + 3_600 }));
  const robot = spawn(process.execPath, ["--import", "tsx/esm", "src/lean-pushfeed-pusher.ts"], { cwd: path.join(import.meta.dirname, ".."), env: { PATH: process.env.PATH ?? "", PFP_RPC_URL: w.env.OF_RPC_URL, PFP_KEYPAIR: w.file("key.json", [...kp.secretKey]), PFP_PROGRAM_ID: PROG.toBase58(), PFP_SET: SET.toBase58(), PFP_RELAY_PROGRAM: PROG.toBase58(), PFP_CORE_PROGRAM: PROG.toBase58(), PFP_USER_FEEDS_STATE: state, PFP_USER_FEEDS_MS: "1000", PFP_LUT_FILE: path.join(w.dir, "lut.json"), PFP_PROVIDERS: w.env.OF_PROVIDERS, PFP_MAX_TOKENS: "100", PFP_PUBLIC_FILE: pub } });
  let out = ""; for (const s of [robot.stdout, robot.stderr]) s.on("data", (d) => { out += d; }); const over = new Promise((ok) => robot.on("close", ok)), doc = () => json(pub)?.tokens, last = [w.feeds[34]!.event.f]; try {
    await until("the public file", () => !!doc()).catch((e) => { throw new Error(`${(e as Error).message}: ${out}`); }); assert.deepEqual(doc().accounts, { max: 300, taken: 294 }, "the most that they can take"); assert.deepEqual(doc().waiting, last);
    await until("two have shown the steps", () => doc().accounts.taken !== 294); await sleep(3_000); assert.deepEqual([doc().accounts.taken, doc().taken, doc().waiting], [292, 34, last]);
  } finally { robot.kill("SIGKILL"); await over; w.close(); }
});
test("the started robot without a list in a house that may be full does not start: exit code 3, the alarm and the health file say why, nothing is written; with --list and the public file of another robot it says what it took, and then it serves the same; under half it starts by itself", { timeout: 120_000 }, async () => {
  const w = await world(6, false, { genesis: DEVNET_GENESIS }), kp = Keypair.generate(), now = Math.floor(Date.now() / 1000), before = new Date((now - 900) * 1000).toISOString(), at = (f: string) => path.join(w.dir, f), names = (l: number[]) => l.map((i) => w.feeds[i]!.event.f), put = (k: string, a: { owner: PublicKey; data: Buffer }) => { const x = w.js(a.owner, a.data.length, (d) => { a.data.copy(d); }); w.accounts.set(k, x); return x; };
  put(SYSVAR_CLOCK_PUBKEY.toBase58(), clockAccount(now)); put(SET.toBase58(), setAccount({ keys: [{ key: kp.publicKey }], confCapBps: 100n })); w.feeds.forEach((x, i) => { const memo = memoText(x.event); w.chain.made.push({ pubkey: x.event.f, account: put(x.event.f, feedAccount({ policyHash: policyHashOf(expandUserPolicy(x.event)), unitExp: x.event.u })) }); w.chain.log.unshift({ signature: `s${i}`, slot: 1, err: null, memo: `[${memo.length}] ${memo}`, blockTime: now - 600 + i }); });
  const start = (n: number, tokens: number, ...args: string[]) => { const p = spawn(process.execPath, ["--import", "tsx/esm", "src/lean-pushfeed-pusher.ts", ...args], { cwd: path.join(import.meta.dirname, ".."), env: { PATH: process.env.PATH ?? "", PFP_RPC_URL: w.env.OF_RPC_URL, PFP_KEYPAIR: w.file("key.json", [...kp.secretKey]), PFP_PROGRAM_ID: PROG.toBase58(), PFP_SET: SET.toBase58(), PFP_RELAY_PROGRAM: PROG.toBase58(), PFP_CORE_PROGRAM: PROG.toBase58(), PFP_USER_FEEDS_STATE: at(`robot-${n}.json`), PFP_USER_FEEDS_COPY: at(`second-${n}.json`), PFP_USER_FEEDS_MS: "1000", PFP_LUT_FILE: at(`lut-${n}.json`), PFP_PROVIDERS: w.env.OF_PROVIDERS, PFP_MAX_TOKENS: `${tokens}`, PFP_HEALTH_FILE: at(`health-${n}.json`), PFP_PUBLIC_FILE: at(`public-${n}.json`) } }), me = { p, out: "", over: new Promise<number | null>((ok) => p.on("close", ok)) }; for (const s of [p.stdout, p.stderr]) s.on("data", (d) => { me.out += d; }); return me; };
  const live: ReturnType<typeof start>[] = [], ends = async (x: ReturnType<typeof start>) => { await until("it ends", () => x.p.exitCode !== null).catch(() => assert.fail(`still running: ${x.out}`)); return x.over; }; try {
    fs.writeFileSync(at("health-0.json"), JSON.stringify({ at: before, ticks: 7 })); const none = start(0, 4), roomy = start(1, 13); live.push(none, roomy); assert.equal(await ends(none), 3, none.out); assert.match(none.out, /PFP ALERT kind=no_list say="no list of who has a place, and the 6 tokens in the log may take half/); assert.ok(!fs.existsSync(at("robot-0.json")) && !fs.existsSync(at("public-0.json"))); const h = json(at("health-0.json")); assert.deepEqual([h.at, h.ticks, h.stopped], [before, 7, "no_list"]); assert.match(h.lastError, /--list FILE/);
    await until("the other one serves all", () => json(at("robot-1.json"))?.served?.length === 6).catch((e) => { throw new Error(`${(e as Error).message}: ${roomy.out}`); }); assert.match(roomy.out, /PFP LIST from="the log" places=6/); assert.deepEqual(json(at("robot-1.json")).places, names([0, 1, 2, 3, 4, 5])); await until("the second place", () => fs.existsSync(at("second-1.json"))); assert.ok(fs.existsSync(at("robot-1.json.copy")));
    fs.writeFileSync(at("theirs.json"), JSON.stringify({ v: 1, at: now, tokens: { served: names([5, 1, 3]).sort() } })); const give = start(0, 4, "--list", at("theirs.json")); live.push(give); assert.equal(await ends(give), 0, give.out); assert.match(give.out, /PFP LIST from="another robot's public file" .*places=3/); assert.ok(give.out.includes(`gotAFreePlace=${names([0])[0]}`), give.out); assert.ok(give.out.includes(`leftWithout=${names([2, 4]).sort().join()}`), give.out);
    const again = start(0, 4), twice = start(0, 4, "--list", at("theirs.json")); live.push(again, twice); assert.equal(await ends(twice), 1); assert.match(twice.out, /takes no other/); await until("it serves the list", () => json(at("public-0.json"))?.tokens.served.join() === names([0, 1, 3, 5]).sort().join()).catch((e) => { throw new Error(`${(e as Error).message}: ${again.out}`); }); await until("its health", () => Date.parse(json(at("health-0.json"))?.at) >= now * 1000).catch((e) => { throw new Error(`${(e as Error).message}: ${again.out}`); }); assert.equal(json(at("health-0.json")).stopped, undefined);
  } finally { for (const x of live) x.p.kill("SIGKILL"); await Promise.all(live.map((x) => x.over)); w.close(); }
});
test("the price rises while they are asked, and provider 2 is a moment ahead: a buyer pays the top of what both had, a seller gets the bottom", { timeout: 60_000 }, async () => {
  const w = await world(1, true), r = run(w.env), t0 = Date.now(), at = (ms: number) => 1 + (Date.now() - t0 + ms) / 200_000, rise = setInterval(() => w.seen.forEach((on, i) => w.pools.move(0, at(i === 1 ? 1_500 : 0), on)), 20); w.nodes[2].mode = "refuses"; try {
    await r.listen(); let apart = 0; for (let i = 0; i < 6; i++) { const from = at(0), { t } = await r.order(w.ids[0]!); assert.ok(t, "no price"); const [short, px, long] = [t.short, t.px, t.long].map(Number) as [number, number, number]; assert.ok(short <= px && px <= long, `short ${short}, price ${px}, long ${long}`); assert.ok(short >= from * 1e9 && long <= at(1_500) * 1e9, `${short} to ${long}, the pools went from ${from}`); if (short < long) apart++; }
    assert.ok(apart > 0, "long and short were never apart: this row shows nothing");
  } finally { clearInterval(rise); r.me.p.kill(); await r.over; w.close(); }
});
test("no more may be open than the feed's policy allows; and on mainnet a room starts from nothing", { timeout: 60_000 }, async () => {
  await Promise.all(([[{ cap: 100_000_000n }, (usd: number) => usd === 100], [{ genesis: GENESIS_HASH.mainnet }, (usd: number) => usd < 0.01]] as const).map(async ([made, right]) => { const w = await world(1, false, made), r = run(w.env); try { await r.listen(); const usd = Number((await r.order(w.ids[0]!)).t?.capUsd) / 1e6; assert.ok(right(usd), `$${usd}`); } finally { r.me.p.kill(); await r.over; w.close(); } }));
});
test("it does not start with two providers, two of one operator, a key in an address, or a chain that does not answer; and tells no key", { timeout: 60_000 }, async () => {
  const w = await world(1), at = (list: object[], n: number) => ({ ...w.env, OF_PROVIDERS: w.file(`bad${n}.json`, list) }), three = JSON.parse(fs.readFileSync(w.env.OF_PROVIDERS, "utf8")) as { url: string }[]; w.chain.refuses = true;
  try {
    await Promise.all(([[three.slice(0, 2), /exactly three/], [[...three.slice(0, 2), { url: three[0]!.url }], /same operator/], [[...three.slice(0, 2), { url: `https://a.example/?api-key=${KEYS[2]}` }], /key in its url/], [three, /chain does not answer: error 403/]] as const).map(async ([list, why], i) => {
      const r = run(at([...list], i)); assert.equal(await r.over, 1, r.me.out); assert.match(r.me.out, why); for (const k of [...KEYS, STACK]) assert.ok(!r.me.out.includes(k), r.me.out);
    }));
  } finally { w.close(); }
});
