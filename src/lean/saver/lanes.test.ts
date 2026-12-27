/** lanes.ts: a worker for each node, begun anew when its node stands still, and nothing between them */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Connection } from "@solana/web3.js";
import { Lanes, type Worker } from "./lanes.js";
import type { Clock, Nodes } from "./nodes.js";

class Time implements Clock {
  t = 0; private l: { at: number; f: () => void }[] = []; now = () => this.t; sleep = (ms: number) => new Promise<void>((f) => { this.l.push({ at: this.t + ms, f }); });
  async to(t: number): Promise<void> { const still = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); }; await still(); for (;;) { const x = this.l.filter((y) => y.at <= t).sort((a, b) => a.at - b.at)[0]; if (!x) break; this.l.splice(this.l.indexOf(x), 1); this.t = x.at; x.f(); await still(); } this.t = t; await still(); }
}
/** `dark(node)`: since when it shows nothing newer; null: it does */
const set = (n: number, dark: (node: number) => number | null, inTurn = false) => {
  const clock = new Time(), made: { node: number; order: number[]; at: number; ran: number; ended: number | null }[] = [], lines: string[] = [], stop = new AbortController();
  const lanes = new Lanes<Worker>({ nodes: Array.from({ length: n }, (_, i) => i as unknown as Connection), clock, inTurn, log: (l) => lines.push(l), make: (nodes: Nodes, node) => { const x = { node, order: [...nodes.list] as unknown as number[], at: clock.t, ran: 0, ended: null as number | null }; made.push(x); return { get stuckMs() { const d = dark(node); return d === null ? 0 : clock.t - Math.max(d, x.at); }, run: (s) => { x.ran++; return new Promise<void>((f) => s.addEventListener("abort", () => { x.ended = clock.t; f(); })); } }; } });
  let over = false; void lanes.run(stop.signal).then(() => (over = true)); return { clock, made, lines, stop, lanes, over: () => over };
};
test("each node has a worker of its own, which has that node first and the others after it", async () => {
  const a = set(3, () => null); await a.clock.to(300_000); assert.deepEqual(a.made.map((x) => x.order), [[0, 1, 2], [1, 2, 0], [2, 0, 1]]); assert.deepEqual(a.made.map((x) => [x.ran, x.ended]), [[1, null], [1, null], [1, null]]); assert.equal(a.lines.length, 0); assert.equal(a.over(), false); a.stop.abort(); await a.clock.to(301_000); assert.deepEqual(a.made.map((x) => x.ended), [300_000, 300_000, 300_000]); assert.equal(a.over(), true);
});
test("a node that shows nothing newer for more than a minute: its worker is replaced, the others are not touched", async () => {
  const a = set(2, (n) => (n === 1 ? 10_000 : null)); await a.clock.to(70_000); assert.equal(a.made.length, 2); await a.clock.to(71_000); assert.deepEqual(a.made.map((x) => [x.node, x.ran, x.ended]), [[0, 1, null], [1, 1, 71_000], [1, 1, null]]); assert.equal(a.lines.length, 1); assert.match(a.lines[0], /^node 2 .*begun anew$/); assert.equal(a.lanes.is.length, 2); await a.clock.to(131_000); assert.equal(a.made.length, 3); await a.clock.to(132_000); assert.equal(a.made.length, 4);
});
test("in turn: one worker, and its successor takes the next node, round and round", async () => {
  const a = set(3, (n) => (n < 2 ? 0 : null), true); assert.equal(a.made.length, 1); await a.clock.to(400_000); assert.deepEqual(a.made.map((x) => x.order), [[0, 1, 2], [1, 2, 0], [2, 0, 1]]); assert.deepEqual(a.made.map((x) => x.ended), [61_000, 122_000, null]); assert.equal(a.lanes.is.length, 1); assert.match(a.lines[1], /^node 2 .* with node 3$/);
  const b = set(1, () => 0, true); await b.clock.to(62_000); assert.deepEqual(b.made.map((x) => x.node), [0, 0]); assert.doesNotMatch(b.lines[0], /with node/);
});
