/** nodes.ts: whom it asks, when, and what counts */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Connection } from "@solana/web3.js";
import { nodesFrom } from "./main.js";
import { Nodes, type Clock } from "./nodes.js";

/** time passes only here */
class Time implements Clock {
  t = 0; private l: { at: number; f: () => void }[] = []; now = () => this.t; sleep = (ms: number) => new Promise<void>((f) => { this.l.push({ at: this.t + ms, f }); });
  async to(t: number): Promise<void> { const still = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); }; await still(); for (;;) { const x = this.l.filter((y) => y.at <= t).sort((a, b) => a.at - b.at)[0]; if (!x) break; this.l.splice(this.l.indexOf(x), 1); this.t = x.at; x.f(); await still(); } this.t = t; await still(); }
}
const set = (n: number) => { const clock = new Time(), nodes = new Nodes(Array.from({ length: n }, (_, i) => i as unknown as Connection), clock), asked: [number, number][] = [], ask = (how: (node: number, nth: number) => unknown, o: Parameters<Nodes["ask"]>[2]) => { const r: { is?: unknown; no?: string; at?: number } = {}; void nodes.ask("m", async (c) => { asked.push([c as unknown as number, clock.t]); return how(c as unknown as number, asked.length); }, o as any).then((x) => { r.is = x; r.at = clock.t; }, (e) => { r.no = String((e as Error).message); r.at = clock.t; }); return r; }; return { clock, nodes, asked, ask }; };
const no = () => { throw new Error("429"); }, silent = () => new Promise(() => undefined);

test("where any node will do, the one after a node that refuses is asked at once; our own is asked first again next time", async () => {
  const { clock, nodes, asked, ask } = set(3), r = ask((n) => (n === 0 ? no() : `from ${n}`), { ms: 4_000, skip: 0 }); await clock.to(0); assert.deepEqual(r, { is: "from 1", at: 0 }); assert.deepEqual(asked, [[0, 0], [1, 0]]); assert.equal(nodes.asked, 2); assert.deepEqual(nodes.calls, { m: 2 });
  asked.length = 0; const skip = ask((n) => n, { ms: 4_000, skip: 1 }); await clock.to(1); assert.equal(skip.is, 1); await clock.to(10_000); assert.equal(asked.length, 1, "nothing goes on afterwards"); assert.throws(() => new Nodes([], clock));
});
test("all refuse: round again after 250 ms, 500 ms, then every second, and the last error when the time is up", async () => {
  const { clock, asked, ask } = set(2), r = ask(no, { ms: 4_000, skip: 0 }); await clock.to(3_999); assert.equal(r.at, undefined); await clock.to(4_000); assert.equal(r.no, "429"); assert.deepEqual(asked.map(([, t]) => t), [0, 0, 250, 250, 750, 750, 1_750, 1_750, 2_750, 2_750, 3_750, 3_750]); assert.deepEqual(asked.slice(0, 4).map(([n]) => n), [0, 1, 0, 1]);
});
test("a silent node: the next one after 1.2 s, and whoever answers first counts", async () => {
  const a = set(2), r = a.ask((n) => (n === 0 ? silent() : "b"), { ms: 4_000, skip: 0 }); await a.clock.to(1_199); assert.equal(a.asked.length, 1); await a.clock.to(1_200); assert.deepEqual(r, { is: "b", at: 1_200 });
  const b = set(2), late = b.ask((n) => b.clock.sleep(n === 0 ? 1_500 : 1_000).then(() => n), { ms: 4_000, skip: 0 }); await b.clock.to(4_000); assert.deepEqual(late, { is: 0, at: 1_500 }, "his answer still came first"); assert.equal(b.asked.length, 2, "one step for each question, not two");
  const c = set(1), none = c.ask(silent, { ms: 2_000 }); await c.clock.to(2_000); assert.match(none.no!, /no answer within 2000 ms/);
});
test("an answer that is not good: the next one is asked; the best that there was when the time is up", async () => {
  const a = set(2), r = a.ask((n) => n, { ms: 4_000, skip: 0, good: (x) => x === 1 }); await a.clock.to(0); assert.equal(r.is, 1); const b = set(2), s = b.ask((n) => (n === 0 ? "half" : no()), { ms: 1_000, skip: 0, good: () => false }); await b.clock.to(999); assert.equal(s.at, undefined); await b.clock.to(1_000); assert.equal(s.is, "half");
});
test("an answer that comes after another node's answer changes nothing: nobody more is asked", async () => {
  const a = set(2), r = a.ask((n) => a.clock.sleep(n === 0 ? 1_500 : 0).then(() => n), { ms: 4_000, skip: 0 }); await a.clock.to(5_000); assert.equal(r.is, 1); assert.equal(a.asked.length, 2);
  const b = set(1), s = b.ask(() => b.clock.sleep(1_300).then(() => "late"), { ms: 4_000 }); await b.clock.to(5_000); assert.equal(s.is, "late"); assert.equal(b.asked.length, 1, "the pause that was running ends without a request");
});
test("what is so is only asked of our own node, again after 250 ms, whatever the others would say", async () => {
  const a = set(3), r = a.ask((n, nth) => (nth < 3 ? no() : n), { ms: 4_000 }); await a.clock.to(5_000); assert.deepEqual(r, { is: 0, at: 750 }); assert.deepEqual(a.asked, [[0, 0], [0, 250], [0, 750]]);
});
test("once the time is up no further node is asked", async () => {
  const a = set(2), r = a.ask(silent, { ms: 1_000 }); await a.clock.to(5_000); assert.ok(r.no); assert.equal(a.asked.length, 1);
});
test("RULE_6 on a public cluster no node is taken that was not named: without LEAN_RPC_FALLBACKS it does not start, `off` means its own node alone", () => {
  const from = (env: Record<string, string>, cluster = "devnet") => nodesFrom(env, cluster, null, () => undefined).map((c) => c.rpcEndpoint), a = "https://a.invalid", b = "https://b.invalid";
  for (const none of ["", "  ", ",,", " , "]) assert.throws(() => from({ LEAN_RPC_URL: a, LEAN_RPC_FALLBACKS: none }), /names no node/); assert.deepEqual(from({ LEAN_RPC_URL: `${a}/x?key=A`, LEAN_RPC_FALLBACKS: `https://A.invalid/x/?key=A,${b}/,${b},${a}/x?key=a` }), [`${a}/x?key=A`, `${b}/`, `${a}/x?key=a`], "one node twice is one");
  assert.throws(() => from({ LEAN_RPC_URL: a }), /LEAN_RPC_FALLBACKS is required/); assert.throws(() => from({ LEAN_RPC_FALLBACKS: a }), /LEAN_RPC_URL is required/); assert.deepEqual(from({ LEAN_RPC_URL: a, LEAN_RPC_FALLBACKS: "off" }), [a]); assert.deepEqual(from({ LEAN_RPC_URL: a, LEAN_RPC_FALLBACKS: `${b},${a}` }), [a, b]); assert.deepEqual(from({ LEAN_RPC_URL: "http://127.0.0.1:1" }, "local"), ["http://127.0.0.1:1"]);
});
