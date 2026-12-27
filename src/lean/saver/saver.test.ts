/** saver.ts: what goes into which transaction, how often, and for what fee. The jobs are made up, the chain is not there */
import assert from "node:assert/strict";
import { test } from "node:test";
import { ComputeBudgetProgram, Keypair, Transaction, TransactionInstruction } from "@solana/web3.js";
import type { Fired } from "../rewrite/answers.js";
import { TX_MAX, txSize } from "../rewrite/core.js";
import { Nodes } from "./nodes.js";
import { Purse, REAL } from "./purse.js";
import { Saver, factsOf } from "./saver.js";
import type { Job, Kind } from "./work.js";

const key = () => Keypair.generate().publicKey, program = key(), T0 = key().toBase58();
/** `bytes`: how much its instruction takes */
const job = (kind: Kind, id: string, o: Partial<Job> & { bytes?: number } = {}): Job => ({ id: `${kind}:${id}`, kind, market: T0, who: kind === "mark" ? [] : [id], worth: 1n, ixs: () => [new TransactionInstruction({ programId: program, keys: [], data: Buffer.alloc(o.bytes ?? 10) })], text: `${kind} ${id}`, sure: true, ...o });
const under = (id: string, o: Partial<Job> = {}): Job => job("under", id, { seat: { seat: key(), portfolio: key() }, ...o });
interface Sent { ids: string[]; fee: number; units: number; skip: number; parts: number }
function set(o: { feeMost?: number; dice?: () => number; perMin?: number; day?: number } = {}) {
  let ms = 0, answer: (s: Sent) => Fired | Promise<Fired> = () => ({ ok: true, sig: "s" }); const lines: string[] = [], sent: Sent[] = [], clock = { now: () => ms, sleep: async () => undefined };
  const s = new Saver({ nodes: new Nodes([{} as any], clock), pins: {} as any, payer: Keypair.generate(), live: true, perMin: o.perMin ?? 240, feeMost: o.feeMost, dice: o.dice ?? (() => 0.5), purse: new Purse(o.day ?? 1e15, clock), log: (l) => lines.push(l) }), z = s as any; let jobs: Job[] = []; z.wants = () => jobs.map((j) => ({ ...j }));
  const made = z.made.bind(z); let now: Job[][] = []; z.made = (l: Job[]) => { now.push(l); return l[0].seat ? [new TransactionInstruction({ programId: program, keys: l.flatMap((j) => [{ pubkey: j.seat!.seat, isSigner: false, isWritable: true }, { pubkey: j.seat!.portfolio, isSigner: false, isWritable: true }]), data: Buffer.alloc(1) })] : made(l); };
  z.hand = async (ixs: TransactionInstruction[], fee: number, units: number, skip: number) => { const l = now.splice(0).slice(-ixs.length), x: Sent = { ids: l.flat().map((j) => j.id.replace(/^(mark:[^:]+):.*/, "$1")), fee, units, skip, parts: ixs.length }; sent.push(x); return answer(x); };
  const market = (slot: number, k = T0) => s.pools.set(k, { slot, pool: { m: { key: k, lastOracleSlot: 1n }, keys: {} } as any });
  /** one look in slot `slot` that shows `l` */
  const look = async (slot: number, l: Job[], places = 100, seen = slot): Promise<Sent[]> => { ms += 400; s.slot = slot; jobs = l; for (const j of l) { market(seen, j.market); for (const w of j.who) s.rows.set(w, { p: { key: w, legs: [] } as any, slot: seen, at: seen }); } now = []; const n = sent.length, c = s.send(s.plan(), places); now = []; await new Promise((r) => setImmediate(r)); void c; return sent.slice(n); };
  return { s, z, look, lines, sent, reply: (f: typeof answer) => { answer = f; } };
}
const no = (index: number): Fired => ({ ok: false, refused: true, index, code: 1042, why: "no", logs: [] }), lost: Fired = { ok: false, refused: false, index: -1, code: null, why: "503", logs: [] };
const sizes = (l: Sent[]) => l.map((x) => x.ids.length).sort((a, b) => b - a);

test("a thing is sent again only when a look is newer than its last sending, and never while it does not show any more", async () => {
  const a = set(), x = job("ask", "a"); assert.equal((await a.look(100, [x])).length, 1); for (const n of [100, 101, 102]) assert.equal((await a.look(n, [x])).length, 0);
  const b = set(); await b.look(100, [x]); let n = 101; while (!(await b.look(n, [x])).length) n++; assert.equal(n, 105, "it needs time to land"); const c = set(); await c.look(100, [x]); assert.equal((await c.look(110, [x], 100, 100)).length, 0, "the answer is from before it was sent"); assert.equal((await c.look(110, [x], 100, 110)).length, 1);
  c.s.rows.get("a")!.slot = 110; assert.equal(c.s.due.size, 2); await c.look(120, []); assert.equal(c.s.due.size, 0);
});
test("the fee of a mark: 5,000, four times as much for every 12 slots since it was sent first, up to the most", async () => {
  const fees = async (j: Job, feeMost?: number, at = [100, 111, 124, 136, 148, 172]) => { const a = set({ feeMost }), out: number[] = []; await a.look(90, [j], 0); for (const n of at) out.push((await a.look(n, [j]))[0].fee); return out; }, m = job("mark", "m");
  assert.deepEqual(await fees(m), [5_000, 5_000, 80_000, 320_000, 1_000_000, 1_000_000], "waiting for a place does not count"); assert.deepEqual(await fees(m, 50_000), [5_000, 5_000, 50_000, 50_000, 50_000, 50_000]); assert.deepEqual(await fees(m, undefined, [100, 112]), [5_000, 20_000]);
  for (const kind of ["ask", "fill", "two", "under"] as Kind[]) { const o = kind === "under" ? { seat: { seat: key(), portfolio: key() } } : {}; assert.deepEqual(await fees(job(kind, "a", o), undefined, [100, 105, 110, 2_000]), [5_000, 1_000_000, 1_000_000, 1_000_000], `${kind}: at the top when it is sent again`); assert.deepEqual(new Set(await fees(job(kind, "a", { ...o, sure: false }))), new Set([5_000]), "not for what a rounding can undo"); }
});
test("a fee belongs to one thing: whatever was offered for others, on this market or another, the next one begins at the bottom, and so does the next mark of the same market", async () => {
  const a = set(), x = job("mark", "x"), y = job("mark", "x"), fee = async (n: number, l: Job[]) => (await a.look(n, l)).map((q) => q.fee); assert.deepEqual(await fee(100, [x]), [5_000]); assert.deepEqual(await fee(148, [x]), [1_000_000]); a.s.pools.clear(); const mark = a.z.wants; void mark;
  assert.deepEqual(await fee(154, [job("fill", "b")]), [5_000]); assert.deepEqual(await fee(155, [y]), [5_000], "the mark had moved in between"); assert.deepEqual(await fee(160, [y, job("ask", "c", { market: "T1" })]), [5_000, 5_000]);
});
test("a sending that got lost is made again at the next look, through the next node; a refused one waits for a newer look", async () => {
  const a = set(), x = job("ask", "a"); a.reply(() => lost); assert.equal((await a.look(100, [x]))[0].skip, 0); const again = await a.look(100, [x]); assert.equal(again.length, 1); assert.equal(again[0].skip, 1); assert.equal(a.s.sends.lost, 2); const b = set(); b.reply(() => no(0)); await b.look(100, [x]); assert.equal((await b.look(100, [x])).length, 0); assert.equal(b.s.sends.refused, 1); assert.ok(b.lines.some((l) => /REFUSED ask a: 1042/.test(l)));
});
test("several in one transaction: the one that is refused is left out, the rest goes at once, without what is done by then", async () => {
  const a = set(), l = ["a", "b", "c", "d"].map((x) => job("ask", x)); let n = 0; a.reply((x) => (n++ === 0 ? no(x.ids.indexOf("ask:b")) : { ok: true, sig: "s" })); const r = await a.look(100, l); assert.equal(r.length, 2); assert.equal(r[0].ids.length, 4); assert.equal(r[0].units, 100_000, "25,000 for each"); assert.deepEqual([...r[1].ids].sort(), ["ask:a", "ask:c", "ask:d"]);
  // world 187: when the refusal came, a newer look had shown that some of it was done
  const b = set(); let first = true; b.reply((x) => { if (!first) return { ok: true, sig: "s" }; first = false; for (const id of ["ask:a", "ask:c"]) b.s.due.delete(id); return no(x.ids.indexOf("ask:b")); }); const q = await b.look(100, l); assert.deepEqual(q.map((x) => x.ids.length), [4, 1]); assert.deepEqual(q[1].ids, ["ask:d"]);
  const c = set(); c.reply(() => { c.s.due.clear(); return no(0); }); assert.equal((await c.look(100, l)).length, 1); const d = set(); d.reply(() => no(-1)); assert.equal((await d.look(100, l)).length, 1, "nobody is named"); const e = set(); e.reply(() => no(4)); assert.equal((await e.look(100, l)).length, 1); const one = set(); one.reply(() => no(0)); assert.equal((await one.look(100, [l[0]])).length, 1); assert.equal(one.sent[0].units, 50_000);
  for (const x of [a, b, c, d, e]) assert.ok(!x.lines.some((y) => /SENDING failed/.test(y)), x.lines.join()); const f = set(); f.reply(() => { throw new Error("odd"); }); await f.look(100, l); assert.ok(f.lines.some((y) => /SENDING failed: odd/.test(y)), "an error of ours does not end the process");
});
test("marks of several instructions in one transaction: whichever of them is refused, its market is left out and the others go", async () => {
  const two = (id: string): Job => job("mark", id, { market: `T${id}`, ixs: () => [2, 3].map((n) => new TransactionInstruction({ programId: program, keys: [], data: Buffer.alloc(n) })) }), one = (id: string): Job => job("mark", id, { market: `T${id}` });
  for (const [at, gone] of [[0, 0], [1, 0], [2, 1], [3, 2], [4, 2]]) { const a = set(); let n = 0, ids: string[] = []; a.z.hand = async (ixs: TransactionInstruction[]) => { if (n++) { ids = [`${ixs.length}`]; return { ok: true, sig: "s" }; } return no(at); }; a.s.pools.clear(); await a.look(100, [two("0"), one("1"), two("2")]); assert.equal(n, 2, `${at}`); assert.deepEqual(ids, [gone === 1 ? "4" : "3"], `${at}`); }
  const far = set(); let n = 0; far.z.hand = async () => { n++; return no(5); }; await far.look(100, [two("0"), one("1"), two("2")]); assert.equal(n, 1, "none of ours");
});
test("the compute units that are asked for follow from what is in the transaction; for what is not known they are many, and never more than a transaction may have", async () => {
  const of = async (l: Job[]) => { const a = set(); return (await a.look(100, l)).map((x) => x.units).sort((x, y) => x - y); }, ixs = (n: number) => () => Array.from({ length: n }, () => new TransactionInstruction({ programId: program, keys: [], data: Buffer.alloc(1) }));
  for (const [kind, n, units] of [["mark", 2, 50_000], ["mark", 5, 125_000], ["fill", 5, 125_000], ["refresh", 1, 50_000], ["clear", 2, 50_000], ["clear", 3, 75_000], ["two", 1, 75_000], ["broke", 1, 400_000], ["pay", 3, 400_000], ["claim", 1, 400_000]] as [Kind, number, number][]) assert.deepEqual(await of([job(kind, "a", { ixs: ixs(n) })]), [units], `${kind} ${n}`);
  assert.deepEqual(await of(Array.from({ length: 7 }, (_, i) => under(`u${i}`))), [200_000]); assert.deepEqual(await of(Array.from({ length: 8 }, (_, i) => job("mark", `m${i}`, { market: `T${i}`, ixs: ixs(9) }))), [1_400_000]);
});
test("op 22: seven together, three after two tries, alone after four; with others of other pools only while it is new", async () => {
  const a = set(), l = Array.from({ length: 7 }, (_, i) => under(`u${i}`)), at = async (n: number) => sizes(await a.look(n, l)); a.reply(() => no(-1)); assert.deepEqual(await at(100), [7]); assert.deepEqual(await at(110), [7]); assert.deepEqual(await at(120), [3, 3, 1]); assert.deepEqual(await at(130), [3, 3, 1]); assert.deepEqual(await at(140), [1, 1, 1, 1, 1, 1, 1]); assert.deepEqual(await at(150), [1, 1, 1, 1, 1, 1, 1]);
  const b = set(), soft = l.map((x) => ({ ...x, sure: false })); b.reply(() => no(-1)); for (const n of [100, 110, 120, 130, 140]) assert.deepEqual(sizes(await b.look(n, soft)), [7], "who may be left out by the program keeps his company"); const c = set(), many = Array.from({ length: 16 }, (_, i) => under(`v${i}`)); assert.deepEqual(sizes(await c.look(100, many)), [7, 7, 2]);
  const d = set(), pools = Array.from({ length: 7 }, () => key().toBase58()), few = pools.map((market, i) => under(`w${i}`, { market })); const r = await d.look(100, few); assert.deepEqual(r.map((x) => x.parts).sort(), [1, 3, 3]);
});
test("op 22 right after a mark: six with it in a transaction of their own, with room for both; not together with those who are under their line already", async () => {
  const first = () => [new TransactionInstruction({ programId: program, keys: [], data: Buffer.alloc(2) })], next = (id: string, o: Partial<Job> = {}) => under(id, { first, ...o }), l = Array.from({ length: 8 }, (_, i) => next(`n${i}`)), a = set(), r = await a.look(100, l); assert.deepEqual(sizes(r), [6, 2]); for (const x of r) { assert.equal(x.units, 25_000 * (x.ids.length + 1), "(what is made up here is one instruction)"); assert.equal(x.skip, 0); }
  const b = set(), both = await b.look(100, [under("now"), next("then")]); assert.deepEqual(both.map((x) => [x.ids, x.units]).sort(), [[["under:now"], 50_000], [["under:then"], 50_000]].sort()); const c = set(), T1 = key().toBase58(), two = await c.look(100, [next("x"), next("y", { market: T1 })]); assert.deepEqual(sizes(two), [1, 1], "each pool with a mark of its own, alone");
  assert.equal((a.z as any).made([l[0], l[1]]).length, 1); // (the made-up op 22 stands for the whole; what is made of the real one is in WORK_NEXT_SIZE and NEXT)
  const d = set(); d.reply(() => no(1)); assert.deepEqual(sizes(await d.look(100, l.slice(0, 1))), [1]); for (const n of [110, 120, 130]) await d.look(n, l.slice(0, 1)); assert.ok(d.sent.every((x) => x.ids.length === 1));
});
test("whom op 22 leaves alone for now is asked for when that is so for as long as he says, and again after as many slots; in a transaction without those whom it closes", async () => {
  const a = set(), w = (id: string) => under(id, { id: `wait:${id}`, every: 48, sure: false }), l = [w("a"), w("b")]; for (const n of [100, 120, 147]) assert.equal((await a.look(n, l)).length, 0, `${n}`); assert.deepEqual(sizes(await a.look(148, l)), [2]); for (const n of [160, 195]) assert.equal((await a.look(n, l)).length, 0); assert.deepEqual(sizes(await a.look(196, l)), [2]);
  const both = await a.look(244, [...l, under("c"), under("d", { market: key().toBase58() })]); assert.deepEqual(both.map((x) => x.ids.join()).filter((x) => x.includes("wait")).length, 1); assert.ok(both.some((x) => x.ids.every((i) => i.startsWith("wait")) && x.parts === 1)); assert.ok(both.some((x) => x.ids.length === 2 && x.parts === 2), "the others of two pools go together");
});
test("op 22 is refused because of one seat, and does not say whose: each half goes alone at once, until he alone is left out; nobody else waits a look for him", async () => {
  const l = Array.from({ length: 7 }, (_, i) => under(`u${i}`)), bad = (x: Sent) => x.ids.includes("under:u3"), a = set(); a.reply((x) => (bad(x) ? no(0) : { ok: true, sig: "s" })); const r = await a.look(100, l), done = r.filter((x) => !bad(x)).flatMap((x) => x.ids); assert.deepEqual(done.sort(), l.map((j) => j.id).filter((i) => i !== "under:u3").sort()); assert.ok(r.length <= 7, `${r.length} transactions`); assert.equal(sizes(r.filter(bad)).at(-1), 1);
  // all of them refused: never more than twice as many transactions as seats. Somebody who is done by then is left out
  const b = set(); b.reply(() => no(0)); assert.equal((await b.look(100, l)).length, 13); const c = set(); c.reply(() => { for (const j of l.slice(0, 6)) c.s.due.delete(j.id); return no(0); }); assert.ok((await c.look(100, l)).length <= 2);
  // somebody with many seats that are refused every time: the halves of one look are never more than its places, and they count for the pause
  const g = set(), crowd = Array.from({ length: 42 }, (_, i) => under(`x${i}`)); g.reply(() => no(0)); const n6 = (await g.look(100, crowd, 6)).length; assert.ok(n6 > 6 && n6 <= 12, `${n6} transactions`); assert.equal(g.z.halves, n6 - 6); const h = set(); h.reply(() => no(0)); assert.equal((await h.look(100, l.slice(0, 4), 2)).length, 3, "two places: both halves, not a quarter");
  // not when nobody says which part it was, and not when it was the mark before it: that one goes alone in any case
  const d = set(); d.reply(() => no(-1)); assert.equal((await d.look(100, l)).length, 1); const first = () => [new TransactionInstruction({ programId: program, keys: [], data: Buffer.alloc(2) })], n = l.slice(0, 4).map((j) => ({ ...j, first })), real = (s: ReturnType<typeof set>) => { const made = s.z.made; s.z.made = (g: Job[]) => [...(g[0].first ? [g[0].first()] : []), ...made(g)]; };
  const e = set(); real(e); e.reply(() => no(0)); assert.equal((await e.look(100, n)).length, 1, "the mark was refused"); const f = set(); real(f); f.reply(() => no(1)); assert.equal((await f.look(100, n)).length, 7);
});
test("marks share transactions and are drawn like the rest: by the money that stands on them, never more than there are places", async () => {
  const a = set(), marks = Array.from({ length: 10 }, (_, i) => job("mark", `m${i}`, { market: key().toBase58() })), r = await a.look(100, [...marks, ...["a", "b", "c"].map((x) => job("fill", x))], 5); assert.deepEqual(r.filter((x) => x.ids[0].startsWith("mark")).map((x) => x.ids.length).sort(), [2, 8]); assert.equal(r.length, 5); assert.equal((await set().look(100, marks, 1)).length, 1);
  const big = await set().look(100, Array.from({ length: 4 }, (_, i) => job("mark", `n${i}`, { market: key().toBase58(), bytes: 450 }))); assert.deepEqual(sizes(big), [2, 2], "what does not fit goes into the next one");
  let x = 5; const dice = () => (x = (x * 48_271) % 2_147_483_647) / 2_147_483_647, won = { rich: 0, poor: 0 }; for (let i = 0; i < 400; i++) { const s = await set({ dice }).look(100, [job("fill", "rich", { worth: 900n }), job("fill", "poor", { worth: 100n })], 1); assert.equal(s.length, 1); won[s[0].ids[0].slice(5) as "rich"]++; } assert.ok(won.poor > 20 && won.poor < 65, `${won.poor} of 400 for a tenth of the money`);
});
/** the requests themselves: a node that is made up, and time that only passes here */
function wire(o: { live?: boolean; send?: (raw: Buffer) => Promise<string>; hash?: () => Promise<unknown>; perMin?: number } = {}) {
  let ms = 1_000, hashes = 0; const raws: Buffer[] = [], lines: string[] = [], sleeps: number[] = [], conn = { getLatestBlockhash: () => (hashes++, o.hash ? o.hash() : Promise.resolve({ blockhash: Keypair.generate().publicKey.toBase58() })), sendRawTransaction: (raw: Buffer) => { raws.push(raw); return o.send ? o.send(raw) : Promise.resolve("x"); } };
  const s = new Saver({ nodes: new Nodes([conn as any], { now: () => ms, sleep: async (n) => { sleeps.push(n); if (n >= 1_200) await new Promise(() => undefined); } }), pins: {} as any, payer: Keypair.generate(), live: o.live ?? true, perMin: o.perMin ?? 240, log: (l) => lines.push(l) }), z = s as any, ix = [new TransactionInstruction({ programId: program, keys: [], data: Buffer.from([7]) })];
  return { s, z, raws, lines, sleeps, hashes: () => hashes, pass: (n: number) => { ms += n; }, hand: (skip = 0) => z.hand(ix, 5_000, 400_000, skip) as Promise<Fired> };
}
test("a look's requests and what it may send set the pause: 20 at once at 240 a minute, 5 at 60, three at least, and never longer than 5 s", async () => {
  const go = async (perMin: number, asked: number, sent: number, took = 0, halves = 0) => { const w = wire({ perMin }); w.z.halves = halves; let places = -1; w.z.see = async () => { w.s.o.nodes.asked += asked; w.pass(took); }; w.z.plan = () => []; w.z.send = (_: unknown, n: number) => { places = n; return sent; }; const pause = await w.s.round(); return [places, pause]; };
  assert.deepEqual(await go(240, 4, 4), [16, 2_000]); assert.deepEqual(await go(240, 4, 4, 700), [16, 1_300]); assert.deepEqual(await go(240, 4, 16), [16, 5_000]); assert.deepEqual(await go(240, 1, 0), [19, 1_000], "a second at least"); assert.deepEqual(await go(60, 1, 2), [4, 3_000]); assert.deepEqual(await go(60, 4, 3), [3, 5_000]); assert.deepEqual(await go(6_000, 10, 10), [90, 1_000]); assert.deepEqual(await go(240, 4, 4, 6_000), [16, 50]); assert.deepEqual((await go(600, 4, 0))[0], 16, "20 at once, not what five seconds would allow"); assert.deepEqual(await go(240, 4, 4, 0, 6), [10, 3_500], "the halves of the look before");
});
test("a round that throws is said, and the next one comes after a second", async () => { const w = wire(), stop = new AbortController(); w.z.round = async () => { stop.abort(); throw new Error("odd"); }; w.sleeps.length = 0; await w.s.run(stop.signal); assert.deepEqual(w.sleeps, [1_000]); assert.ok(w.lines.some((l) => /ROUND failed: odd/.test(l))); });
test("a transaction is signed and differs from the last one; when we are not live nothing is signed or sent, and the node says what the programs would", async () => {
  const a = wire(); assert.equal((await a.hand()).ok, true); assert.equal((await a.hand()).ok, true); assert.equal(a.raws.length, 2); assert.notDeepEqual(a.raws[0], a.raws[1]); assert.ok(a.raws.every((r) => Transaction.from(r).verifySignatures())); const b = wire({ live: false }), tried: any[] = []; let err: unknown = null; (b.s.o.nodes.list[0] as any).simulateTransaction = async (tx: any, o: any) => { tried.push([tx, o]); return { value: { err, logs: [] } }; }; assert.deepEqual(await b.hand(), { ok: true, sig: "DRY" }); err = { InstructionError: [2, { Custom: 984 }] }; const no = (await b.hand()) as any; assert.deepEqual([no.ok, no.code, no.index, no.refused], [false, 984, 1, true]); assert.equal(b.raws.length, 0); assert.equal(tried.length, 2); assert.ok(tried.every(([tx, o]) => o.sigVerify === false && tx.signatures.every((x: Uint8Array) => x.every((y) => y === 0)))); for (const raw of a.raws) { const ix = Transaction.from(raw).instructions.find((i) => i.programId.equals(ComputeBudgetProgram.programId) && i.data[0] === 2)!; assert.ok(ix.data.readUInt32LE(1) <= 400_000, "never more units than were asked for"); }
});
test("one that has landed already counts as sent; an unknown blockhash is thrown away, and a new one is asked for", async () => {
  const a = wire({ send: async () => { throw new Error("Transaction simulation failed: This transaction has already been processed"); } }); assert.equal((await a.hand()).ok, true);
  let n = 0; const b = wire({ send: async () => { if (n++ === 0) throw new Error("Transaction simulation failed: Blockhash not found"); return "x"; } }); assert.equal((await b.hand()).ok, true, "the same bytes, once more"); assert.equal(b.hashes(), 1); await b.hand(); assert.equal(b.hashes(), 2);
});
test("a blockhash serves for 10 s; until 20 s the old one goes on while a new one is on its way, after that it is waited for", async () => {
  let slow: (() => void) | null = null; const w = wire({ hash: () => (slow === null ? Promise.resolve({ blockhash: "one" }) : new Promise((f) => { slow = () => f({ blockhash: "two" }); })) }), is = () => w.z.blockhash() as Promise<string>; assert.equal(await is(), "one"); w.pass(9_999); assert.equal(await is(), "one"); assert.equal(w.hashes(), 1); slow = () => undefined; w.pass(1); assert.equal(await is(), "one"); assert.equal(w.hashes(), 2); await is(); assert.equal(w.hashes(), 2, "one question at a time");
  w.pass(9_999); assert.equal(await is(), "one"); w.pass(1); let got = ""; void is().then((x) => { got = x; }); await new Promise((r) => setImmediate(r)); assert.equal(got, ""); slow!(); await new Promise((r) => setImmediate(r)); assert.equal(got, "two"); assert.equal(await is(), "two");
});
test("sends of one look follow each other at twice the average rate, the first at once, and one that is done by then is left out", async () => {
  const a = set({ perMin: 240 }), waits: number[] = [], go: (() => void)[] = []; (a.s.o.nodes.clock as any).sleep = (n: number) => { waits.push(n); return new Promise<void>((f) => go.push(f)); }; const first = await a.look(100, ["a", "b", "c"].map((x) => job("fill", x))); assert.equal(first.length, 1); assert.deepEqual(waits, [125, 250]); const [, b, c] = [first[0].ids[0], ...["fill:a", "fill:b", "fill:c"].filter((x) => x !== first[0].ids[0])]; a.s.due.delete(b); for (const f of go) f(); await new Promise((r) => setImmediate(r)); assert.deepEqual(a.sent.slice(1).map((x) => x.ids[0]), [c]);
});
test("op 21 weighs twice as much as the same money elsewhere when places are drawn", async () => { let x = 5; const dice = () => (x = (x * 48_271) % 2_147_483_647) / 2_147_483_647; let n = 0; for (let i = 0; i < 400; i++) if ((await set({ dice }).look(100, [job("ask", "a", { worth: 500n }), job("fill", "b", { worth: 500n })], 1))[0].ids[0] === "ask:a") n++; assert.ok(n > 235 && n < 300, `${n} of 400`); });
test("facts: what is due for 12 slots, with its age, and how long ago the last whole look was", () => { const w = wire(); w.z.slot = 100; w.z.lookMs = 400; w.s.due.set("new", { since: 89, first: null, sent: 0, tries: 0 }); w.s.due.set("old", { since: 88, first: null, sent: 0, tries: 3 }); const f = w.s.facts(); assert.deepEqual(f.due, [{ id: "old", slots: 12, tries: 3 }]); assert.equal(f.sinceLookMs, 600); });
test("what was sent twice and shows no effect is handed over twice, the same bytes; not when the program refuses it", async () => {
  const later = () => new Promise((r) => setImmediate(r)), a = wire(); await a.hand(1); await later(); assert.equal(a.raws.length, 1); await a.hand(2); await later(); assert.equal(a.raws.length, 3); assert.deepEqual(a.raws[1], a.raws[2]);
  const b = wire({ send: async () => { throw Object.assign(new Error("Transaction simulation failed: Error processing Instruction 1: custom program error: 0x412"), { logs: [] }); } }); assert.equal((await b.hand(5)).ok, false); await later(); assert.equal(b.raws.length, 1);
});
test("since when: the work is told for how many slots a thing has been tried, not how long it is due; every kind goes out", async () => {
  const a = set(), x = job("ask", "a"), told: number[] = [], jobs = a.s as any; await a.look(100, [x], 0); const wants = jobs.wants; jobs.wants = (late: (id: string) => number) => { told.push(late("ask:a")); return wants(late); }; await a.look(110, [x]); await a.look(130, [x]); await a.look(140, []); await a.look(141, []); assert.deepEqual(told, [0, 20, 30, 0]);
  const b = set(); assert.deepEqual((await b.look(100, [job("refresh", "r"), job("ask", "a"), job("mark", "m"), job("fill", "f")])).flatMap((l) => l.ids).map((i) => i.split(":")[0]).sort(), ["ask", "fill", "mark", "refresh"]);
});
test("a mark is another thing when the last one has landed: it goes at once; while it has not, only a newer look sends it again", async () => {
  const a = set(), x = job("mark", "m"), wants = a.z.wants; let last = 1n; a.z.wants = (late: unknown) => { a.s.pools.get(T0)!.pool.m.lastOracleSlot = last; return wants(late); }; assert.equal((await a.look(100, [x])).length, 1); assert.equal((await a.look(101, [x])).length, 0); last = 101n; assert.equal((await a.look(102, [x])).length, 1); assert.equal((await a.look(103, [x])).length, 0);
});
test("who goes with whom is drawn anew in each look", async () => {
  const l = Array.from({ length: 8 }, (_, i) => under(`u${i}`)), alone = async (d: (i: number) => number) => { let i = 0; const r = await set({ dice: () => (i < 8 ? d(i++) : 0.5) }).look(100, l); return r.find((x) => x.ids.length === 1)!.ids[0]; };
  assert.equal(await alone((i) => (i + 1) / 10), "under:u7"); assert.equal(await alone((i) => (9 - i) / 10), "under:u0"); assert.equal(await alone((i) => (i === 3 ? 0.9 : i / 10)), "under:u3");
});
test("groups of several pools: the largest first, so that they fill as few transactions as they can", async () => {
  for (const order of [[1, 1, 5, 6], [6, 5, 1, 1], [1, 6, 1, 5]]) { const l = order.flatMap((n) => { const market = key().toBase58(); return Array.from({ length: n }, () => under(key().toBase58(), { market })); }); assert.deepEqual(sizes(await set().look(100, l)), [12, 1], order.join()); }
});
test("what did not reach a node is said, with the reason", async () => { const a = set(); a.reply(() => lost); await a.look(100, [job("fill", "a")]); assert.deepEqual(a.lines, ["NOT SENT fill a: 503"]); const b = set(); await b.look(100, [job("fill", "a")]); assert.deepEqual(b.lines, ["SENT fill a | s"]); });
test("the second handing over goes to the node after the first one", async () => {
  const w = wire(), to: number[] = [], { nodes } = w.s.o, ask = nodes.ask.bind(nodes); (nodes as any).ask = (m: string, f: any, o: any) => { if (m === "sendTransaction") { to.push(o.skip); assert.equal(o.ms, 4_000, "a sending is not waited for longer than a look takes"); } return ask(m, f, o); }; await w.hand(4); await new Promise((r) => setImmediate(r)); assert.deepEqual(to, [4, 5]);
});
test("the facts of several workers are those of the one that looked last", () => { const one = (slot: number, sinceLookMs: number) => ({ slot, sinceLookMs, pools: new Map(), stats: { failed: 0 }, sends: {}, facts: () => ({ slot }) }) as unknown as Saver; for (const l of [[one(1, 900), one(2, 30), one(3, 400)], [one(2, 30), one(1, 900)], [one(1, 900), one(2, 30)]]) assert.equal(factsOf(l).slot, 2); });
test("a market whose work can not be told is said, and the others get theirs", () => {
  const w = wire(), said: string[] = []; w.z.say = (k: string, l: string) => said.push(`${k} ${l}`); w.s.pools.set("bad", { slot: 1, pool: { name: "BAD", m: { key: "bad" } } as any }); assert.deepEqual(w.z.wants(() => 0), []); assert.equal(said.length, 1); assert.match(said[0], /^due:bad DUE BAD: ./);
});
test("a transaction is filled up to its very last byte", async () => {
  const T1 = key().toBase58(), two = async (n: number) => sizes(await set().look(100, [job("mark", "a", { bytes: 450 }), job("mark", "b", { bytes: n, market: T1 })])).length === 1; let lo = 10, hi = 900; assert.ok((await two(lo)) && !(await two(hi))); while (hi - lo > 1) { const c = (lo + hi) >> 1; if (await two(c)) lo = c; else hi = c; }
  const ix = (n: number) => new TransactionInstruction({ programId: program, keys: [], data: Buffer.alloc(n) }); assert.equal(txSize([ix(450), ix(lo)], key()) + 12, TX_MAX);
});
test("the purse: two halves of a quarter of a day each. One is kept for work with money behind it, all of it from $100 on, and a start has only that; what comes in is shared, and goes to one when the other is full", () => {
  let ms = 1.8e12; const p = new Purse(1_000, { now: () => ms }), H = 3_600_000; assert.equal(REAL, 100_000_000n); assert.equal(p.left, 250); assert.ok(!p.take(1, 0n), "nothing for marks at a start"); assert.ok(!p.take(126, 50_000_000n), "half of it with $50"); assert.ok(p.take(125, 50_000_000n)); assert.ok(!p.take(1, 50_000_000n)); assert.ok(!p.take(26, 60_000_000n)); assert.ok(p.take(25, 60_000_000n), "and a little more with $60"); assert.ok(!p.take(100, 99_000_000n)); assert.ok(p.take(100, 100_000_000n)); assert.equal(p.left, 0); assert.ok(!p.take(1, REAL));
  ms += 6 * H; assert.equal(p.left, 250); assert.ok(!p.take(126, 0n), "all of it is gone: marks have half of what comes in"); assert.ok(p.take(125, 0n)); assert.ok(!p.take(1, REAL / 2n)); assert.ok(p.take(1, REAL)); ms += 3 * H; assert.equal(p.left, 249); ms += 100 * H; assert.equal(p.left, 500, "never more"); ms -= H; assert.equal(p.left, 500, "a clock that goes back"); assert.ok(p.take(300, REAL), "first from what is for all"); assert.ok(!p.take(1, 0n)); assert.equal(p.left, 200);
  ms += 3 * H; assert.ok(!p.take(76, 0n), "the kept half is full after 50, the rest goes to the marks"); assert.ok(p.take(75, 0n)); ms += 9 * H; assert.ok(p.take(250, 0n)); assert.equal(p.left, 250);
});
test("whatever is asked for, a worker never pays more above the lowest fee than its purse has: with an empty one everything goes on at the lowest", async () => {
  // a day's worth of 0.4 SOL: 0.1 at the start, all of it for real work. One transaction at the top is 49,750 lamports above the lowest here
  const real = 1_000_000_000n, over = (l: Sent[]) => l.reduce((n, x) => n + ((x.fee - 5_000) * x.units) / 1e6, 0), run = async (day: number, stake: bigint | undefined, looks = 4_000, answer?: Fired) => { const a = set({ day, perMin: 6_000 }), jobs = [job("ask", "a", { stake }), job("fill", "b", { stake }), job("mark", "c", { market: "T1", stake })]; if (answer) a.reply(() => answer); for (let i = 0; i < looks; i++) await a.look(100 + 5 * i, jobs); return a.sent; };
  const some = await run(4e8, real), ms = 4_000 * 400, limit = 1e8 + (4e8 * ms) / 86_400_000; assert.ok(over(some) <= limit, `${over(some)} of ${limit}`); assert.ok(over(some) > limit * 0.99); assert.ok(some.length > 10_000, "it goes on"); assert.ok(some.slice(-1_000).some((x) => x.fee === 5_000)); assert.ok(some.slice(3, 1_000).every((x) => x.fee > 5_000 || x.ids[0].startsWith("mark")));
  for (const [stake, part] of [[undefined, 0], [0n, 0], [REAL / 10n, 0.3]] as const) { const small = await run(4e8, stake, 1_000); assert.ok(over(small) <= 1e8 * part + (4e8 * 400_000) / 86_400_000, `${over(small)}: only what has come in since, and of the half at the start as much as there is money behind it (three in one transaction)`); }
  // a node that says that it refused may have sent it: that counts as paid
  const maybe = await run(4e8, real, 4_000, no(-1)); assert.ok(over(maybe) <= limit);
  // not enough for the step that is due: the lowest fee, and it saves up
  const c = set({ day: 4 * 40_000 }), y = job("ask", "a", { stake: real }); await c.look(100, [y]); assert.equal((await c.look(105, [y]))[0].fee, 5_000, "for 49,750 there is not enough"); assert.ok(c.s.o.purse!.left >= 40_000, "and nothing was taken"); const none = new Saver({ ...a0().o, purse: undefined }); assert.equal(none.facts().purse, 0);
});
const a0 = () => set().s;
