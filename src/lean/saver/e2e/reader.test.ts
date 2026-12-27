/** reader.ts: which answers are believed, on states of the real programs */
import assert from "node:assert/strict";
import { test as plain } from "node:test";
import { PublicKey, type Connection } from "@solana/web3.js";
import { readMarket } from "../../rewrite/core.js";
import { PRICE_UPDATE_V2_DISC } from "../../vendor/percolator-cli/lean/pyth.js";
import { missingPush } from "../../rewrite/e2e/pushworld.js";
import { U, test } from "../../rewrite/e2e/world.js";
import { MktOff } from "../../rewrite/vendor/core2/constants.js";
import { Nodes, type Clock } from "../nodes.js";
import { Reader, type Pins } from "../reader.js";
import type { Seat } from "../work.js";
import { Sim, type Habit } from "./sim.js";

const T = { skip: missingPush, timeout: 120_000 };
const reader = (s: Sim, habits: Habit[] = [{}]) => { const lines: string[] = [], r = new Reader({ nodes: new Nodes(habits.map((h) => s.node({ takes: [1, 2], ...h })), s.clock), pins: s.pins, log: (l) => lines.push(l) }); return { r, z: r as any, lines }; };
const during = async <X>(s: Sim, p: Promise<X>, slots = 40): Promise<X> => { let done = false; void p.then(() => (done = true), () => (done = true)); await s.run(slots, () => done); return p; };
const count = (r: Reader, m: string) => r.o.nodes.calls[m] ?? 0;

test("READ_STANDS a node that stands still says nothing newer, however well it answers; the first answer is not yet a sign that time goes on", T, async () => {
  const s = new Sim(1), p = await s.market("T0", 50_000); s.sit(p, 1_000, true, 9_000); const still = reader(s, [{ stops: 0 }, {}]), good = reader(s, [{}, { stops: 0 }]), look = async () => { await during(s, still.r.see(() => 1)); await during(s, good.r.see(() => 1)); }; await s.run(1); await look(); assert.deepEqual([still.z.moved, good.z.moved], [false, false]); const at = still.z.slotMs; await s.run(100); await look();
  assert.deepEqual([still.z.moved, good.z.moved], [false, true]); assert.equal(still.z.slotMs, at); assert.ok(still.r.stuckMs > 20_000); assert.ok(good.r.stuckMs < 1_000); assert.ok(still.r.slot <= s.w.slot - 100, "the other node is not asked"); assert.ok(good.r.slot >= s.w.slot - 2);
});
test("READ_ANSWER one that is late, short, without the clock or not an answer: it is asked again", T, async () => {
  const s = new Sim(1), p = await s.market("T0", 10_000), key = p.l.market, w = s.w, real = w.conn as any; let how = (x: any): any => x; const odd: Habit = { also: (m, a) => (m === "getMultipleAccounts" ? real.getMultipleAccountsInfoAndContext(...a).then((x: any) => { const f = how; how = (y) => y; return f(x); }) : undefined) }, { r, z } = reader(s, [odd]); await during(s, z.get([]));
  const ask = async (f: (x: any) => any): Promise<number> => { how = f; const n = count(r, "getMultipleAccounts"); const a: any = await during(s, z.get([key])); assert.ok(a.of.get(key.toBase58())); return count(r, "getMultipleAccounts") - n; };
  assert.equal(await ask((x) => x), 1); assert.equal(await ask((x) => ({ ...x, context: { slot: x.context.slot + 30 } })), 1); assert.ok(z.slot <= w.slot, "the clock in the answer says which slot it is"); assert.equal(await ask((x) => ({ ...x, value: x.value.slice(1) })), 2); assert.equal(await ask((x) => ({ ...x, value: [null, ...x.value.slice(1)] })), 2); assert.equal(await ask((x) => ({ ...x, value: [{ ...x.value[0], data: x.value[0].data.subarray(0, 39) }, ...x.value.slice(1)] })), 2); assert.equal(await ask((x) => ({ context: x.context })), 2);
  const behind = async (n: number) => ask((x) => { z.slot = x.context.slot; return { ...x, context: { slot: x.context.slot - n } }; }); assert.equal(await behind(12), 1); assert.equal(await behind(13), 2);
});
test("READ_ADDS an account that is gone while its market still counts it: the answer is wrong, he is kept, and the node is asked again", T, async () => {
  const s = new Sim(1), p = await s.market("T0", 50_000), a = s.sit(p, 1_000, true, 9_000), b = s.sit(p, 1_000, false, 9_000), him = a.pfl.toBase58(), real = s.w.conn as any; let hide = new Set<string>(), ever = false; const odd: Habit = { also: (m, q) => { if (m !== "getMultipleAccounts" || !hide.size) return undefined; const no = hide; if (!ever) hide = new Set(); return real.getMultipleAccountsInfoAndContext(...q).then((x: any) => ({ ...x, value: x.value.map((y: any, i: number) => (no.has((q[0][i] as PublicKey).toBase58()) ? null : y)) })); } };
  const { r, z, lines } = reader(s, [odd]), k = p.l.market.toBase58(); await during(s, r.see(() => 1)); assert.ok(r.pools.get(k)); assert.equal(r.pools.get(k)!.pool.seats.length, 2); assert.equal(r.hidden(k), false); void b;
  for (const [what, x] of [["a seat", him], ["the pool's account", p.lp.pfl.toBase58()], ["the controller's", p.cfg.toBase58()], ["the relay", p.l.relay.toBase58()], ["the feed", p.l.feed.key.toBase58()]] as const) { hide = new Set([x]); const n = count(r, "getMultipleAccounts"); await during(s, r.see(() => 1)); assert.equal(count(r, "getMultipleAccounts") - n, 2, what); assert.ok(r.rows.has(him), what); assert.equal(r.hidden(k), false, what); }
  // it always hides him: he is not forgotten, and what the market counts is still what we know
  const only = reader(s, [odd]); hide = new Set(); await during(s, only.r.see(() => 1)); hide = new Set([him]); ever = true; await during(s, only.r.see(() => 1)); assert.ok(only.r.rows.has(him));
  // he really goes: he is gone here too
  hide = new Set(); assert.ok(s.w.fill(a, false, s.w.P(a).legs[0].rawBasis, true).ok); await during(s, r.see(() => 1)); assert.ok(!r.rows.get(him)?.p.legs.some((l) => l.rawBasis > 0n)); assert.equal(r.hidden(k), false); assert.ok(!lines.some((l) => /undefined|Cannot/.test(l)), lines.join("\n"));
});
test("READ_LIST all seats are listed again after 60 slots, and at once when something does not add up", T, async () => {
  const s = new Sim(1), p = await s.market("T0", 50_000); s.sit(p, 1_000, true, 9_000); const { r } = reader(s), look = () => during(s, r.see(() => 1)); await look(); assert.equal(r.stats.lists, 1); await look(); await s.run(2); assert.equal(r.stats.lists, 2, "once more after the first look: only that one says which slot it is"); await look(); await s.run(2); assert.equal(r.stats.lists, 2); const c = s.sit(p, 1_000, true, 9_000); await look(); assert.equal(r.hidden(p.l.market.toBase58()), true, "somebody whom we do not know"); await look(); await s.run(2); assert.ok(r.rows.has(c.pfl.toBase58())); const n = r.stats.lists; await look(); assert.equal(r.hidden(p.l.market.toBase58()), false); await look(); await s.run(2); const m = r.stats.lists; assert.ok(m - n <= 1);
  await s.run(50); await look(); await look(); await s.run(3); assert.equal(r.stats.lists, m); await s.run(20); await look(); await look(); await s.run(3); assert.equal(r.stats.lists, m + 1); assert.equal(r.stats.failed, 0); const q = r as any; assert.ok(q.lookMs > 0);
});

/** time passes only here */
class Time implements Clock {
  t = 0; private l: { at: number; f: () => void }[] = []; now = () => this.t; sleep = (ms: number) => new Promise<void>((f) => { this.l.push({ at: this.t + ms, f }); });
  async to(t: number): Promise<void> { const still = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); }; await still(); for (;;) { const x = this.l.filter((y) => y.at <= t).sort((a, b) => a.at - b.at)[0]; if (!x) break; this.l.splice(this.l.indexOf(x), 1); this.t = x.at; x.f(); await still(); } this.t = t; await still(); }
}
const key = () => PublicKey.unique(), pins: Pins = { percolator: key(), dex: key(), launcher: key(), launcherCfgs: [], feedRelay: key(), riskController: key() };
test("READ_FIRST a start while only a node answers that names a slot 200 ahead: its list does not hold back what is read after it", T, async () => {
  const s = new Sim(1), p = await s.market("T0", 50_000), x = s.sit(p, 1_000, true, 9_000), { r } = reader(s, [{ ahead: 200 }]), look = () => during(s, r.see(() => 1)), k = x.pfl.toBase58(); await look(); await look(); assert.ok(r.rows.get(k)!.slot > 0 && r.rows.get(k)!.slot <= s.w.slot, `${r.rows.get(k)!.slot} at ${s.w.slot}`);
  s.w.fill(x, false, 200n * U); await look(); assert.equal(r.rows.get(k)!.p.legs[0].rawBasis, s.w.P(x).legs[0].rawBasis);
});
test("READ_APART the node refuses a request with one account in it: its market alone is not read; not tried when it is only busy", T, async () => {
  const s = new Sim(1), p = await s.market("T0", 50_000), q = await s.market("T1", 50_000), x = s.sit(p, 1_000, true, 9_000), y = s.sit(q, 1_000, true, 9_000), bad = y.pfl.toBase58(); let why = "", asked: string[][] = []; const no: Habit = { also: (m, a) => { if (m !== "getMultipleAccounts") return undefined; const l = a[0].map((k: PublicKey) => k.toBase58()); if (l.length > 1) asked.push(l); if (why && l.includes(bad)) throw new Error(why); return undefined; } };
  const { r, lines } = reader(s, [no]), look = () => during(s, r.see(() => 1)), P = p.l.market.toBase58(), Q = q.l.market.toBase58(); await look(); await look(); const had = r.pools.get(Q)!.slot; asked = []; await look(); assert.equal(asked.length, 1, "one request for both"); asked = []; why = "Invalid param: excluded account"; await s.run(5); await look(); assert.ok(r.pools.get(P)!.slot > had); assert.ok(r.rows.get(x.pfl.toBase58())!.slot > had); assert.ok(r.pools.get(Q)!.slot <= r.pools.get(P)!.slot - 1); assert.ok(lines.some((l) => /^LOOK failed: Invalid param/.test(l)));
  assert.equal(asked.length, 3, "both, and each half"); why = "429 Too Many Requests"; asked = []; await look(); assert.ok(asked.length > 3 && asked.every((l) => l.includes(bad)), "all of it again, no parts");
  for (why of ["Node is behind by 42 slots", "read ECONNRESET", "socket hang up", "503 Service Unavailable", "getMultipleAccounts: no answer within 4000 ms"]) { asked = []; await look(); assert.ok(asked.length > 3 && asked.every((l) => l.length === asked[0].length), `${why}: ${asked.map((l) => l.length)}`); } for (why of ["403 Forbidden", "-32602 Invalid params", "413 Payload Too Large", "too many inputs"]) { asked = []; await look(); assert.equal(asked.length, 3, why); }
});
test("EMPTY a market counts as one without a position only while nobody holds any: not after somebody opened there, nor when it is gone", T, async () => {
  const t = await fixture(), m = t.at(t.x.market), of = [MktOff.rawBasisLong, MktOff.rawBasisShort], was = of.map((n) => m.data.readBigUInt64LE(n)), put = (l: bigint[]) => { for (const [i, n] of of.entries()) m.data.writeBigUInt64LE(l[i], n); t.use(); return t.z.empty.has(t.k); };
  assert.equal(put(was), false); assert.equal(put([0n, 0n]), true); assert.equal(put([0n, was[1]]), false); assert.equal(put([0n, 0n]), true); t.of.set(t.x.market.toBase58(), null); t.use(); assert.equal(t.z.empty.size, 0);
});
plain("SAY_ONCE a line is said once a minute", async () => { const l: string[] = [], clock = new Time(), z = new Reader({ nodes: new Nodes([{} as Connection], clock), pins, log: (x) => l.push(x) }) as any; z.say("k", "one"); await clock.to(59_999); z.say("k", "two"); assert.deepEqual(l, ["one"]); await clock.to(60_000); z.say("k", "three"); assert.deepEqual(l, ["one", "three"]); z.say("other", "four"); z.say("k", "five"); assert.deepEqual(l, ["one", "three", "four"], "what is said of another thing does not make it forget this one"); for (let i = 0; i < 2_500; i++) z.say(`k${i}`, "x"); assert.ok(z.said.size <= 1_001, "what it has said does not grow for ever"); });
plain("TIME the newest clock of its node counts: nothing goes back, and stuckMs is the time since it grew", async () => {
  const clock = new Time(); let at = 500, said = 500; const bank = () => { const data = Buffer.alloc(40); data.writeBigUInt64LE(BigInt(at), 0); return { context: { slot: said }, value: [{ data, owner: key() }] }; }, r = new Reader({ nodes: new Nodes([{ getMultipleAccountsInfoAndContext: async () => bank() } as unknown as Connection], clock), pins, log: () => undefined }), z = r as any;
  const read = async (t: number, slot: number, says = slot) => { at = slot; said = says; await clock.to(t); void z.get([]); await clock.to(t); return [r.slot, z.slotMs, z.moved]; };
  assert.deepEqual(await read(1_000, 500), [500, 1_000, false]); assert.deepEqual(await read(2_000, 495), [500, 1_000, false]); assert.deepEqual(await read(3_000, 501, 900), [501, 3_000, true], "the clock, not what it says beside it"); assert.deepEqual(await read(4_000, 900, 502), [502, 4_000, true]); await clock.to(9_000); assert.equal(r.stuckMs, 5_000); assert.equal(r.hidden("a market never read"), false);
});

/** a reader whose lists of a program come from here */
const lister = (give: (program: PublicKey, filters: any[]) => Promise<{ slot: number; rows: any[] }>, p: Pins = pins) => { const asked: any[][] = []; class R extends Reader { protected override many(program: PublicKey, filters: object[]) { asked.push(filters); return give(program, filters); } } const r = new R({ nodes: new Nodes([{} as Connection], new Time()), pins: p, log: () => undefined }), z = r as any; return { r, z, asked }; };
const seat = (market: string, more: { side?: number; rawBasis?: bigint } = {}, slot = 0) => { const k = key(); return { p: { key: k.toBase58(), owner: key(), dex: pins.dex, legs: [{ market: new PublicKey(market), side: 1, rawBasis: 5n, ...more }] } as any, slot, at: slot }; };

plain("LIST_DUE at 60 slots after the last list the seats are listed again, not at 59", async () => {
  const a = lister(async () => ({ slot: 100, rows: [] })); a.z.look = async () => undefined; const x = seat(key().toBase58()); a.r.rows.set(x.p.key, x); a.z.slot = 100; a.z.listed = 41; await a.r.see(() => 1); assert.equal(a.asked.length, 0); a.z.listed = 40; await a.r.see(() => 1); assert.equal(a.asked.length, 1);
});
plain("LIST_ONCE while a list is on its way no second one is asked for", async () => {
  const a = lister(() => new Promise(() => undefined)); void a.z.list(); void a.z.list(); assert.equal(a.asked.length, 1);
});
plain("FIND_HOW one or two new markets are asked for one by one, three or more with a single list", async () => {
  for (const [n, filters] of [[1, [2]], [2, [2, 2]], [3, [1]], [5, [1]]] as const) { const a = lister(async () => ({ slot: 1, rows: [] })); await a.z.find(Array.from({ length: n }, () => key().toBase58())); assert.deepEqual(a.asked.map((f) => f.length), filters, `${n} markets`); }
});
plain("LIST_TIME a list that does not come is given up after 15 s", async () => {
  const clock = new Time(), r = new Reader({ nodes: new Nodes([{ getProgramAccounts: () => new Promise(() => undefined) } as unknown as Connection], clock), pins, log: () => undefined }), z = r as any; let done = false; void z.list().then(() => (done = true)); await clock.to(14_999); assert.equal(done, false); await clock.to(15_000); assert.equal(done, true); assert.equal(z.listing, false);
});
plain("LIST_LATE a list from 22 slots behind the newest is taken, from 23 on it is asked for again, of the same node", async () => {
  for (const [behind, n] of [[22, 1], [23, 2]]) { const clock = new Time(), node = (slot: number) => ({ getProgramAccounts: async () => ({ context: { slot }, value: [] }) }) as unknown as Connection, r = new Reader({ nodes: new Nodes([node(1_000 - behind), node(1_000)], clock), pins, log: () => undefined }), z = r as any; z.slot = 1_000; void z.many(pins.percolator, []); await clock.to(250); assert.equal(r.o.nodes.calls.getProgramAccounts, n, `${behind} behind`); }
});

/** one look, with requests that are only written down */
const looker = (most = 4) => { const sent: string[][] = [], at: number[] = []; class R extends Reader { protected override get most(): number { return most; } protected override async get(keys: readonly PublicKey[]): Promise<never> { sent.push(keys.map((k) => k.toBase58())); at.push(clock.t); throw new Error("fetch failed"); } } const clock = new Time(), r = new R({ nodes: new Nodes([{} as Connection], clock), pins, log: () => undefined }), z = r as any;
  /** a market with `n` seats; the one read longest ago is the last that was added */ const market = (n: number, state = 1) => { const m = key(), k = m.toBase58(); r.places.set(k, { market: m, relay: key(), authority: key(), cfg: key(), pda: key(), source: null, lp: null }); const l = Array.from({ length: n }, (_, i) => seat(k, {}, 10_000 - i)); for (const x of l) r.rows.set(x.p.key, x); return { k, l, state }; };
  const look = async (near: (x: any) => number) => { sent.length = 0; const done = z.look(near); await clock.to(clock.t + 10_000); await done; const all = new Set(sent.flat()); return { all, read: (l: { p: { key: string } }[]) => l.filter((x) => all.has(x.p.key)).length, owners: (l: { p: { owner: PublicKey } }[]) => l.filter((x) => all.has(x.p.owner.toBase58())).length }; }; return { r, z, sent, at, market, look }; };

plain("LOOK_ALL when the watched seats fit into the requests of one look, all of them are read, up to the very last place", async () => {
  const a = looker(), x = a.market(300), y = a.market(68), got = await a.look(() => 1); assert.equal(got.read(x.l), 300); assert.equal(got.read(y.l), 68); assert.ok(a.sent.every((q) => q.length < 100));
});
plain("LOOK_TURNS when they do not fit, 368 of 400 are read, those read longest ago first, in requests of less than 100 accounts", async () => {
  const a = looker(), x = a.market(400), got = await a.look(() => 1); assert.equal(got.read(x.l), 368); assert.equal(got.read(x.l.slice(32)), 368); assert.equal(a.sent.length, 4); assert.ok(a.sent.every((q) => q.length < 100), a.sent.map((q) => q.length).join()); const gap = a.z.apart as number; assert.ok(gap > 0); assert.deepEqual(a.at.map((t) => t - a.at[0]), [0, gap, 2 * gap, 3 * gap], "one after the other"); assert.deepEqual([a.r.stats.looks, a.r.stats.failed], [1, 1]);
});
plain("LOOK_OWNERS a seat that the pool closes takes two places (its owner is read too), another seat only one", async () => {
  const a = looker(), x = a.market(200), got = await a.look(() => 2); assert.equal(got.read(x.l), 184); assert.equal(got.owners(x.l), 184); assert.equal(got.read(x.l.slice(16)), 184); assert.ok(a.sent.every((q) => q.length < 100), a.sent.map((q) => q.length).join());
  const b = looker(), y = b.market(20), plain = await b.look(() => 1); assert.equal(plain.read(y.l), 20); assert.equal(plain.owners(y.l), 0);
});
plain("LOOK_KEPT a list shows everybody at once and puts nobody back in the turn: those read longest ago stay first, and who was never read is before them", async () => {
  const a = looker(), x = a.market(400); const z = a.z; for (const s of x.l) z.rows.set(s.p.key, { ...s, slot: 20_000 }); /* (as a list does it: all bytes from one slot) */ const got = await a.look(() => 1); assert.equal(got.read(x.l.slice(32)), 368); const b = looker(), y = b.market(400), late = y.l[0]; b.r.rows.get(late.p.key)!.at = -1; assert.equal((await b.look(() => 1)).read([late]), 1);
});
plain("LOOK_ORDER when his owner was read says whose turn it is only for those who are read with their owner, oldest first", async () => {
  // without the owner: the last 32 of the turn have an owner that was never read, all others one that was. That is no reason to go first
  const a = looker(), x = a.market(400); for (const s of x.l.slice(32)) a.r.marks.set(s.p.key, { state: 0, since: 0n, worst: 0n, slot: 90 }); const got = await a.look(() => 1); assert.equal(got.read(x.l.slice(32)), 368);
  // with the owner: his time comes before that of the seat itself (here it says the opposite)
  const b = looker(), y = b.market(200); for (const [i, s] of y.l.entries()) b.r.marks.set(s.p.key, { state: 0, since: 0n, worst: 0n, slot: 50 + i }); const two = await b.look(() => 2); assert.equal(two.read(y.l.slice(0, 184)), 184); assert.equal(two.owners(y.l.slice(0, 184)), 184); assert.equal(two.read(y.l.slice(184)), 0);
  const c = looker(), z = c.market(200); for (const [i, s] of z.l.entries()) c.r.marks.set(s.p.key, { state: 0, since: 0n, worst: 0n, slot: 500 - i }); const back = await c.look(() => 2); assert.equal(back.read(z.l.slice(16)), 184); assert.equal(back.read(z.l.slice(0, 16)), 0);
});
plain("LIST_SUMS a list that makes the seats of a market add up says so itself", async () => {
  const k = key().toBase58(), a = lister(async () => ({ slot: 100, rows: [] })), x = seat(k, {}, 100); a.z.slot = 100; a.r.rows.set(x.p.key, x); const at = (n: bigint) => a.r.pools.set(k, { pool: { m: { rawBasisLong: n, rawBasisShort: 0n } } as any, slot: 100 }); at(6n); await a.z.list(); assert.equal(a.z.whole.has(k), false); at(5n); await a.z.list(); assert.equal(a.z.whole.has(k), true);
});
plain("LOOK_BOTH those with their owner and those without take turns: 400 of the one kind do not keep the other out", async () => {
  const a = looker(1), x = a.market(400), few = new Set(x.l.slice(0, 5).map((s) => s.p.key)), got = await a.look((r) => (few.has(r.p.key) ? 2 : 1)); assert.equal(got.read(x.l.slice(0, 5)), 5); assert.equal(got.owners(x.l.slice(0, 5)), 5); const b = looker(1), y = b.market(400), some = new Set(y.l.slice(0, 5).map((s) => s.p.key)), other = await b.look((r) => (some.has(r.p.key) ? 1 : 2)); assert.equal(other.read(y.l.slice(0, 5)), 5); assert.equal(other.owners(y.l.slice(0, 5)), 0);
});
plain("LOOK_FREE seats that need no watching only fill the free places, those read longest ago first", async () => {
  const a = looker(), x = a.market(200), first = x.l[0].p.key, got = await a.look((r) => (r.p.key === first ? 1 : 0)), rest = x.l.slice(1), n = got.read(rest); assert.equal(a.sent.length, 1); assert.ok(n > 40 && n < 50, `${n}`); assert.equal(got.read(rest.slice(-n)), n); assert.equal(got.read([x.l[0]]), 1);
});
plain("LOOK_GONE the pool of a market in which nobody holds a position any more is dropped", async () => {
  const a = looker(), x = a.market(1); a.r.pools.set("left", { pool: {} as any, slot: 1 }); a.r.pools.set(x.k, { pool: {} as any, slot: 1 }); await a.look(() => 1); assert.deepEqual([...a.r.pools.keys()], [x.k]);
});

/** one real market with a long and a short seat, and what one answer showed of it. Every test gets copies */
let made: Promise<any> | null = null;
const fixture = async () => {
  const f = await (made ??= (async () => { const s = new Sim(1), p = await s.market("T0", 50_000), a = s.sit(p, 1_000, true, 9_000), b = s.sit(p, 1_000, false, 9_000), { r } = reader(s), k = p.l.market.toBase58(); await during(s, r.see(() => 1)); const fed = !!r.pools.get(k)?.pool.feed, x = r.places.get(k)!;
    const keys = [x.market, x.relay, x.cfg, x.source!, x.lp!, a.pfl, b.pfl, a.seat, b.seat]; return { s, p, a, b, r, k, x, fed, slot: s.w.slot, unix: s.w.unix, acct: keys.map((q) => [q.toBase58(), s.w.get(q)!] as const) }; })());
  const { r } = reader(f.s), z = r as any; r.places.set(f.k, { ...f.x }); for (const [k, v] of f.r.rows) r.rows.set(k, { ...v }); z.slot = f.slot;
  const of = new Map<string, { data: Buffer; owner: PublicKey } | null>(f.acct.map(([k, v]: any) => [k, { data: Buffer.from(v.data), owner: v.owner }])), ans = { slot: f.slot as number, unix: f.unix as bigint, of }, x: any = r.places.get(f.k), at = (q: PublicKey) => of.get(q.toBase58())!, use = () => { z.use(ans, [f.k]); return r.pools.get(f.k); };
  return { ...f, r, z, ans, of, at, use, x, him: f.a.pfl.toBase58() as string, her: f.b.pfl.toBase58() as string };
};
/** a row that no answer counts: its account is gone */
const ghost = (t: any, market = t.k, size = 5n, gone = true) => { const g = seat(market, { rawBasis: size }); t.r.rows.set(g.p.key, g); if (gone) t.of.set(g.p.key, null); return g.p.key as string; };

test("FIRST_LOOK the first look at a new market already gives its price, and its seats are exactly those with a position in it", T, async () => {
  const t = await fixture(); assert.equal(t.fed, true); ghost(t, key().toBase58(), 5n, false); const closed = seat(t.k, { side: 0, rawBasis: 0n }); t.r.rows.set(closed.p.key, closed); const pool = t.use()!.pool;
  assert.deepEqual(pool.seats.map((s: Seat) => s.p.key).sort(), [t.him, t.her].sort()); assert.equal(pool.lp!.key, t.x.lp.toBase58()); assert.ok(pool.feed);
});
test("WHOLE an answer is complete only when the accounts that it shows cover what the market counts, on each side", T, async () => {
  const ok = async (f: (t: any) => void) => { const t = await fixture(); f(t); return t.z.adds(t.k, t.ans); };
  assert.equal(await ok(() => undefined), true); assert.equal(await ok((t) => t.of.set(t.him, null)), false, "the long one is hidden"); assert.equal(await ok((t) => t.of.set(t.her, null)), false, "the short one is hidden");
  assert.equal(await ok((t) => void ghost(t)), true, "one is gone whom the market does not count: what is shown is exactly enough");
  assert.equal(await ok((t) => { for (const [k, r] of t.r.rows) if (r.p.legs.some((l: any) => l.side === 2)) t.r.rows.delete(k); t.at(t.x.market).data.writeBigUInt64LE(0n, 344); ghost(t); }), true, "each side is held against its own count: here only longs are counted and shown");
  assert.equal(await ok((t) => { ghost(t, key().toBase58(), 10n ** 18n, false); t.of.set(t.him, null); }), false, "a position of another market does not stand in for one of this");
});
test("WHOLE_NONE a market that counts nothing needs no other account; one that counts a single side still does", T, async () => {
  const t = await fixture(), d = t.at(t.x.market).data, set = (name: "rawBasisLong" | "rawBasisShort") => { d.writeBigUInt64LE(0n, name === "rawBasisLong" ? 336 : 344); assert.equal(readMarket(t.k, d)[name], 0n); };
  t.of.set(t.x.relay.toBase58(), null); assert.equal(t.z.adds(t.k, t.ans), false); const e = await fixture(); e.of.set(e.x.market.toBase58(), null); assert.equal(e.z.adds(e.k, e.ans), false, "the market itself is not shown, and somebody has a position in it"); e.r.rows.clear(); for (const x of [seat(e.k, { side: 0, rawBasis: 0n }), seat(key().toBase58(), {})]) e.r.rows.set(x.p.key, x); assert.equal(e.z.adds(e.k, e.ans), true, "it was closed: one was in it, one is in another market"); set("rawBasisShort"); assert.ok(readMarket(t.k, d).rawBasisLong > 0n); assert.equal(t.z.adds(t.k, t.ans), false, "only longs are counted"); set("rawBasisLong"); assert.equal(t.z.adds(t.k, t.ans), true);
});
test("GONE whoever is gone in a complete answer is forgotten with his mark", T, async () => {
  const t = await fixture(), g = ghost(t); t.r.marks.set(g, { state: 1, since: 0n, worst: 0n, slot: 0 }); t.use(); assert.equal(t.r.rows.has(g), false); assert.equal(t.r.marks.has(g), false); assert.ok(t.r.rows.has(t.him));
});
test("NEVER_OLDER a mark and a pool from a newer slot stay; an answer of the same slot replaces them", T, async () => {
  const t = await fixture(), owner = t.a.seat.toBase58(), bytes = (state: number) => { const d = Buffer.alloc(136); d[6] = state; return { data: d, owner: t.s.pins.riskController }; };
  const go = (state: number) => { t.of.set(owner, bytes(state)); t.use(); return t.r.marks.get(t.him)?.state; }; assert.equal(go(1), 1, "a seat of 136 bytes is read"); assert.equal(go(2), 2); t.r.marks.get(t.him)!.slot = t.ans.slot + 1; assert.equal(go(1), 2);
  const old = t.r.pools.get(t.k)!; t.use(); assert.notEqual(t.r.pools.get(t.k), old); old.slot = t.ans.slot + 1; t.r.pools.set(t.k, old); t.use(); assert.equal(t.r.pools.get(t.k), old);
});
test("FOREIGN a portfolio of another program or of another dex, and a market of another program, are not believed", T, async () => {
  const t = await fixture(); t.of.get(t.him)!.owner = key(); const d = t.of.get(t.her)!.data, i = d.indexOf(t.s.pins.dex.toBuffer()); assert.ok(i > 0); key().toBuffer().copy(d, i); t.use(); assert.equal(t.r.rows.has(t.him), false); assert.equal(t.r.rows.has(t.her), false);
  const u = await fixture(); u.at(u.x.market).owner = key(); assert.equal(u.use(), undefined);
});
test("NO_PRICE a relay of another program, a market with another oracle, a halted relay and a paused feed give no price", T, async () => {
  const feed = async (f: (t: any) => void) => { const t = await fixture(); t.use(); f(t); t.ans.slot++; return t.use()!.pool.feed; };
  assert.ok(await feed(() => undefined)); assert.equal(await feed((t) => (t.at(t.x.relay).owner = key())), null); assert.equal(await feed((t) => (t.x.authority = key())), null); assert.equal(await feed((t) => (t.at(t.x.relay).data[7] = 1)), null); assert.equal(await feed((t) => (t.at(t.x.source).data = Buffer.alloc(10))), null);
  const said = async (f: (t: any) => void): Promise<string[]> => { const out: string[] = []; await feed((t) => { t.z.say = (k: string, text: string) => out.push(`${k.split(":")[0]} ${text}`); f(t); }); return out; }; assert.deepEqual(await said(() => undefined), []);
  const auth = await said((t) => (t.x.authority = key())), gone = await said((t) => (t.at(t.x.source).data = Buffer.alloc(10))); assert.deepEqual([auth.length, gone.length], [1, 1]); assert.match(auth[0], /^auth MARKET \S+: its relay is not its oracle$/); assert.match(gone[0], /^feed MARKET \S+: ./); assert.doesNotMatch(gone[0], /undefined/); assert.deepEqual(await said((t) => (t.at(t.x.relay).data[7] = 1)), [], "halted: nothing is wrong with its price");
});
test("PRICE_AGE a price as old as the relay allows is taken, one slot older is not", T, async () => {
  const at = async (less: bigint) => { const t = await fixture(); t.ans.slot += 100; const age = t.use()!.pool.feed!.age; assert.ok(age > 1n); t.at(t.x.relay).data.writeBigUInt64LE(age - less, 200); return t.use()!.pool.feed; };
  assert.ok(await at(0n)); assert.equal(await at(1n), null);
});
test("PRICE_PACE how far the mark may go now: a 1500th for each slot since the relay let it go last, when the pushers have agreed since then; the saver asks for it from ten slots on; and never further than Core lets it go in one step (0.9 %, 13.5 slots)", T, async () => {
  const at = async (ago: number, o: { left?: bigint; same?: boolean; empty?: boolean } = {}) => { const t = await fixture(), r = t.at(t.x.relay).data, f = t.at(t.x.source).data; r.writeBigUInt64LE(BigInt(t.ans.slot - ago), 216); r.writeBigUInt64LE(o.left ?? 0n, 224); f.writeBigUInt64LE((7n << 32n) + 9n, 112); r.writeUInt32LE(o.same ? 9 : 8, 276); if (o.empty) for (const n of [MktOff.rawBasisLong, MktOff.rawBasisShort]) t.at(t.x.market).data.writeBigUInt64LE(0n, n); const { m, feed } = t.use()!.pool; return { still: feed!.still, slots: Number((feed!.room! * 1_500n * 100n) / m.markPrice) / 100 }; };
  for (const [n, still] of [[1, true], [9, true], [10, false], [25, false], [400, false]] as const) { const x = await at(n); assert.equal(x.still, still, `${n}`); assert.ok(Math.abs(x.slots - Math.min(n, 13.5)) < 0.02, `${n}: ${x.slots}`); }
  assert.deepEqual(await at(25, { same: true }), { still: true, slots: 0 }); const left = await at(5, { left: 5_100_000n * 2n }); assert.equal(left.still, false, "what was left over counts too"); const edge = async (more: bigint) => { const t = await fixture(), r = t.at(t.x.relay).data; t.at(t.x.market).data.writeBigUInt64LE(1_500_000n, MktOff.markPrice); r.writeBigUInt64LE(BigInt(t.ans.slot), 216); r.writeBigUInt64LE(9_999n * 1_500n + more, 224); return t.use()!.pool.feed!; }; assert.deepEqual([(await edge(0n)).room, (await edge(0n)).still, (await edge(1_500n)).still], [9_999n, true, false], "ten slots are 10,000 here"); assert.equal((await at(1, { empty: true })).still, false, "a market without positions is not paced");
});
test("PRICE_PYTH a Pyth price is taken up to the relay's age and confidence, both at the limit included", T, async () => {
  const feed = async (age: bigint, conf: bigint) => { const t = await fixture(), r = t.at(t.x.relay).data, d = Buffer.alloc(134); r[5] = 0; r.writeBigUInt64LE(150n, 200); r.writeBigUInt64LE(200n, 208);
    d.writeBigUInt64LE(PRICE_UPDATE_V2_DISC, 0); d[40] = 1; d.writeBigInt64LE(1_000_000n, 73); d.writeBigUInt64LE(conf, 81); d.writeInt32LE(-6, 89); d.writeBigInt64LE(t.ans.unix - age, 93); t.at(t.x.source).data = d; return t.use()!.pool.feed; };
  assert.deepEqual(await feed(150n, 20_000n), { target: 1_000_000n, price: 1_000_000n, age: 150n, still: false, room: 0n }); assert.equal(await feed(151n, 0n), null); assert.equal(await feed(5n, 20_001n), null);
});
test("POOL_ACCOUNT the pool is named only by the controller's own account of the right size; without that account no pool is given", T, async () => {
  const other = async (f: (c: { data: Buffer; owner: PublicKey }) => void) => { const t = await fixture(), lp = t.x.lp.toBase58(), c = t.at(t.x.cfg); key().toBuffer().copy(c.data, 104); f(c); const pool = t.use(); return { kept: t.x.lp.toBase58() === lp, pool }; };
  assert.equal((await other(() => undefined)).kept, false); assert.equal((await other((c) => (c.owner = key()))).kept, true); const short = await other((c) => (c.data = c.data.subarray(0, 100))); assert.equal(short.kept, true); assert.ok(short.pool);
  const t = await fixture(); t.of.set(t.x.cfg.toBase58(), null); assert.equal(t.use()!.pool.lp, null);
  const u = await fixture(); u.x.lp = null; u.of.set(u.x.cfg.toBase58(), null); assert.equal(u.use()?.pool.lp, null);
});
test("READ_WHOLE a market with positions counts as read only with its pool; one on a public feed can do without one", T, async () => {
  const read = async (f: (t: any) => void): Promise<boolean> => { const t = await fixture(); t.r.shown.clear(); f(t); return t.z.market(t.k, t.ans); }, none = (t: any, k: PublicKey) => { t.of.set(k.toBase58(), null); t.r.rows.delete(k.toBase58()); };
  assert.equal(await read(() => undefined), true); assert.equal(await read((t) => none(t, t.x.cfg)), false, "no config of the controller"); assert.equal(await read((t) => none(t, t.x.lp)), false, "no account of the pool");
  assert.equal(await read((t) => { none(t, t.x.cfg); t.at(t.x.market).data.writeUInt16LE(77, MktOff.maxMoveBps); }), true, "nobody launched this one");
});
test("LIST_TAKES a list updates rows that are not newer, and drops only older rows without a position that it does not show", T, async () => {
  const t = await fixture(), slot = t.slot + 5, listed = () => ({ slot, rows: [t.him, t.her].map((k) => ({ key: k, owner: t.s.pins.percolator, data: t.s.w.get(new PublicKey(k))!.data.subarray(0, 232) })) }); t.z.many = async () => ({ ...listed(), slot: slot + 30 }); t.z.slot = slot; // (it says 30 slots too many: a list counts as no newer than the newest look)
  const flat = { side: 0, rawBasis: 0n }, open = seat(t.k, {}, 1), shut = seat(t.k, flat, 1), young = seat(t.k, flat, slot); for (const x of [open, shut, young]) t.r.rows.set(x.p.key, x); t.r.marks.set(shut.p.key, { state: 1, since: 0n, worst: 0n, slot: 1 });
  t.r.rows.get(t.him)!.slot = slot; t.r.rows.get(t.her)!.slot = slot + 1; const her = t.r.rows.get(t.her)!.p, his = t.r.rows.get(t.him)!.p; await t.z.list();
  assert.notEqual(t.r.rows.get(t.him)!.p, his, "of the same slot: replaced"); assert.equal(t.r.rows.get(t.her)!.p, her, "newer: kept"); assert.ok(t.r.rows.has(open.p.key)); assert.ok(t.r.rows.has(young.p.key)); assert.equal(t.r.rows.has(shut.p.key), false); assert.equal(t.r.marks.has(shut.p.key), false); assert.equal(t.r.slot, slot); assert.equal(t.z.listed, slot);
});
test("FIND a market with positions and no record of ours is said, and asked for again only later; one that is found is not", T, async () => {
  const t = await fixture(), said: string[] = [], other = key().toBase58(); t.z.say = (k: string, text: string) => said.push(`${k} ${text}`); t.z.learn = async () => 0; t.r.sought.set(t.k, 5); t.z.slot = 77; await t.z.find([t.k, other]); assert.deepEqual(said, [`find:${other} MARKET ${other} has positions and no record of our launcher`]); assert.deepEqual([...t.r.sought], [[other, 77]]);
  const a = looker(), x = a.market(1), asked: string[][] = []; a.r.places.delete(x.k); a.z.find = async (l: string[]) => { asked.push([...l]); }; a.z.slot = 100; a.z.sought.set(x.k, 89); await a.look(() => 1); a.z.sought.set(x.k, 88); await a.look(() => 1); assert.deepEqual(asked, [[], [x.k]], "again after 12 slots");
});
test("READ_ALONE the node refuses an account that only filled a free place: the market is read all the same, in the same look", T, async () => {
  const s = new Sim(1), p = await s.market("T0", 50_000), x = s.sit(p, 1_000, true, 9_000), y = s.sit(p, 1_000, true, 9_000), bad = y.pfl.toBase58(), k = p.l.market.toBase58(); let no = false; const { r } = reader(s, [{ also: (m, a) => { if (no && m === "getMultipleAccounts" && a[0].some((q: PublicKey) => q.toBase58() === bad)) throw new Error("Invalid param: excluded account"); return undefined; } }]), look = () => during(s, r.see((q) => (q.p.key === bad ? 0 : 1)));
  await look(); await look(); const had = r.read.get(k)!.slot; no = true; await s.run(5); await look(); assert.ok(r.read.get(k)!.slot > had); assert.ok(r.rows.get(x.pfl.toBase58())!.slot > had); assert.ok(r.rows.get(bad)!.slot <= had); const n = count(r, "getMultipleAccounts"), f = r.stats.failed; await look(); assert.equal(count(r, "getMultipleAccounts") - n, 2, "all of it, then the market alone"); assert.equal(r.stats.failed, f);
});
test("READ_PARTS a market that is gone is judged as gone; one of which only its own account was asked for says nothing while somebody holds a position in it; what can not be read is said", T, async () => {
  const t = await fixture(); t.of.set(t.x.market.toBase58(), null); assert.equal(t.z.market(t.k, t.ans), true); assert.equal(t.r.pools.size, 0);
  const u = await fixture(); u.of.delete(u.x.cfg.toBase58()); assert.equal(u.z.market(u.k, u.ans), false); assert.equal(u.r.pools.size, 0); const d = u.at(u.x.market).data, long = d.readBigUInt64LE(MktOff.rawBasisLong); d.writeBigUInt64LE(0n, MktOff.rawBasisLong); assert.equal(u.z.market(u.k, u.ans), false, "only shorts"); d.writeBigUInt64LE(long, MktOff.rawBasisLong); d.writeBigUInt64LE(0n, MktOff.rawBasisShort); assert.equal(u.z.market(u.k, u.ans), false, "only longs"); d.writeBigUInt64LE(0n, MktOff.rawBasisLong); assert.equal(u.z.market(u.k, u.ans), true); assert.equal(u.r.pools.size, 0);
  const v = await fixture(), said: string[] = []; v.z.say = (k: string, l: string) => said.push(`${k} ${l}`); v.at(v.x.market).data = Buffer.alloc(10); assert.equal(v.use(), undefined); assert.equal(said.length, 1); assert.ok(said[0].startsWith(`m:${v.k} MARKET ${v.k}: `)); assert.equal(v.r.shown.has(v.k), false);
});
plain("LIST_FORM a list without its slot, or without rows, is no list", async () => {
  for (const [x, ok] of [[{ context: { slot: 5 }, value: [] }, true], [{ context: {}, value: [] }, false], [{ context: { slot: 5 } }, false], [[], false]] as const) { const clock = new Time(), z = new Reader({ nodes: new Nodes([{ getProgramAccounts: async () => x } as unknown as Connection], clock), pins, log: () => undefined }) as any; let r = ""; void z.many(key(), []).then(() => { r = "list"; }, (e: Error) => { r = e.message; }); await clock.to(20_000); assert.equal(r, ok ? "list" : "a list that can not be right", JSON.stringify(x)); }
});
test("PRICE_TARGET with positions the mark goes to what the pushers say now, without any to the price that is limited to a tenth a minute", T, async () => {
  const at = async (empty: boolean) => { const t = await fixture(), f = t.at(t.x.source).data, price = t.use()!.pool.feed!.price as bigint; f.writeBigUInt64LE(price - 7n, 512); if (empty) for (const n of [MktOff.rawBasisLong, MktOff.rawBasisShort]) t.at(t.x.market).data.writeBigUInt64LE(0n, n); const { target, price: now } = t.use()!.pool.feed!; return [target - price, now - price]; };
  assert.deepEqual(await at(false), [0n, 0n]); assert.deepEqual(await at(true), [-7n, 0n]);
});
test("SAID a list that fails is said, and the next one is not held up by it", T, async () => {
  const t = await fixture(), said: string[] = []; t.z.say = (k: string, l: string) => said.push(`${k} ${l}`); t.z.many = async () => { throw new Error("odd"); }; await t.z.list(); assert.equal(t.z.listing, false); assert.equal(await t.z.learn(), 0); assert.deepEqual(said, ["list LIST failed: odd", "find FIND failed: odd"]);
});
