/**
 * How many traders of which size the keeper saves at which fall and with which budget of requests: the table of docs/lean-keeper-rewrite.md. Not a test (it takes minutes); on the real programs:
 *   LEAN_REAL_PROGRAMS=1 node --import tsx/esm src/lean/rewrite/e2e/limits.ts ours|users
 * The worst case of each number: all are in trouble in the same second, and the node refuses every request above the budget.
 */
import { FR, U, World, facts, type Launched, type Trader } from "./world.js";
import { PushWorld, type PushFeed } from "./pushworld.js";

const [what = "ours"] = process.argv.slice(2), money = (w: World, t: Trader) => { const p = w.P(t); return Number(p.capital + p.totalLockedMm) / 1e6; }, N = [10, 20, 40, 80, 160, 320];
/** a node that answers `perMin` requests a minute and has at most 20 in store */
export const gate = (w: World, perMin: number) => { let tokens = 20, at = w.ms, no = 0; w.fault = () => { tokens = Math.min(20, tokens + ((w.ms - at) * perMin) / 60_000); at = w.ms; if (tokens < 1) { no++; throw new Error("429 Too Many Requests"); } tokens--; return undefined; }; return () => no; };
const result = (w: World, markets: Launched[], all: Trader[], had: bigint, spent: number, ms: number, no: number) => { const paid = Number(had - markets.reduce((s, l) => s + w.M(l.market).buffer, 0n)) / 1e6, closed = w.landed.filter((x) => x.ok).reduce((n, x) => n + x.ops.filter((o) => o === "percolator:12").length, 0); return { n: all.length, seconds: Math.round(ms / 1000), takeovers: w.landed.filter((x) => x.ok).reduce((s, x) => s + x.ops.filter((o) => o === "percolator:15").length, 0), closed, bufferPaid: +paid.toFixed(2), keptEach: +(all.reduce((s, t) => s + money(w, t), 0) / all.length).toFixed(2), requestsAMinute: Math.round((spent / ms) * 60_000), refusedByNode: no, conserved: w.conserved() === 0n, active: markets.every((l) => w.M(l.market).statusName === "Active") }; };

/** BTC falls by 14 %. `every`: somebody cranks it in every so-manieth slot, by 6 bps (0: only the keeper does) */
export async function ours(n: number, usd: bigint, perMin: number, every: number) {
  const w = new World(), l = ["BTC", "ETH", "SOL"].map((x) => w.launch(w.feed(x, 100n * U))), own = Array.from({ length: 6 }, () => w.taker(1_000_000n * U)), k = w.keeper({ official: Object.fromEntries(l.map((x) => [x.feed.name, x])), takers: own.map((t) => t.pfl), env: { LEAN_RPC_PER_MIN: String(perMin) } }); await w.run(k, 20_000);
  const x = l[0], maker = w.trader(10_000_000n * U); w.buffer(x.market, 100_000n * U); const all = Array.from({ length: n }, () => { const t = w.trader((usd * U * 1_128n) / 10_000n); w.trade(x.market, t, maker, (usd * U) / 100n); return t; }); await w.run(k, 90_000); const no = gate(w, perMin), had = w.M(x.market).buffer, t0 = w.ms, c0 = w.calls.length;
  let on = every > 0; const crank = () => { if (!on) return; w.send([FR.crank(w.ids.feed_relay, { cfg: x.relay, market: x.market, source: x.feed.key, relayPda: FR.deriveRelayPda(w.ids.feed_relay, x.relay)[0], percolator: w.ids.percolator })]); w.later.push({ ms: w.ms + every * 400 - 399, f: crank }); }; if (on) crank();
  w.post(x.feed, 86n * U); await w.run(k, 1_500_000, () => w.M(x.market).markPrice <= 86n * U || w.M(x.market).status !== 0); const ms = w.ms - t0, spent = w.calls.length - c0; on = false; await w.run(k, 30_000); return result(w, [x], all, had, spent, ms, no());
}
/** `m` launched markets, each with the open interest that its cap allows ($20,000), all full of longs with 21 % margin; all fall by 30 %, which the price limit stretches to 3 minutes */
export async function users(m: number, usd: bigint, perMin: number) {
  const w = new PushWorld(), feeds = Array.from({ length: m }, (_, i) => w.pushFeed(`T${i}`, U)), k = w.keeper({ userTakers: Array.from({ length: 4 }, () => w.taker(100_000n * U).pfl), told: true, env: { LEAN_RPC_PER_MIN: String(perMin), LEAN_USER_SHARE: "90", LEAN_USER_CAP_USD: "1000000" } }); await w.run(k, 5_000); const l = feeds.map((f) => w.launchUser(f)); await w.run(k, 60_000, () => l.every((x) => w.M(x.market).markPrice > 0n));
  const each = Number(10_000n / usd), all = l.flatMap((x) => { w.buffer(x.market, 5_000n * U); const s = w.trader(100_000n * U); return Array.from({ length: each }, () => { const t = w.trader((usd * U * 21n) / 100n); w.trade(x.market, t, s, usd * U); return t; }); }); await w.run(k, 60_000);
  const no = gate(w, perMin), had = l.reduce((s, x) => s + w.M(x.market).buffer, 0n), t0 = w.ms, c0 = w.calls.length; const post = () => { for (const f of feeds as PushFeed[]) { w.post(f, (U * 70n) / 100n); void w.tell(f.key); } w.later.push({ ms: w.ms + 10_000, f: post }); }; post();
  await w.run(k, 900_000, () => l.every((x) => w.M(x.market).markPrice <= (U * 71n) / 100n || w.M(x.market).status !== 0)); const ms = w.ms - t0, spent = w.calls.length - c0; await w.run(k, 60_000); return { markets: m, ...result(w, l, all, had, spent, ms, no()) };
}
const main = process.argv[1]?.endsWith("limits.ts") === true; if (main) console.log(facts());
if (!main) { /* a test uses them */ } else if (what === "ours") for (const perMin of [60, 600]) for (const every of [0, 3, 1]) for (const usd of [36_000n, 9_000n]) for (const n of N) { const r = await ours(n, usd, perMin, every); console.log(JSON.stringify({ perMin, slotsPerStep: every || "keeper", usd: Number(usd), ...r })); if (r.closed || !r.active) break; }
else for (const perMin of [60, 600]) for (const usd of [1_000n, 200n]) for (const m of [1, 3, 10]) console.log(JSON.stringify({ perMin, usd: Number(usd), ...(await users(m, usd, perMin)) }));
