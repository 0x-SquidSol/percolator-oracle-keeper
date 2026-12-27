import test from "node:test";
import assert from "node:assert/strict";
import { computeValue, evalObs, isDue, limitMove, medianUnits, remember, toUnits, type Obs, type Seen } from "./value.ts";
import type { Policy } from "./policy.ts";

const NOW = 1_800_000_000;
const policy = (o: Partial<Policy> = {}): Policy => ({ market: "X", feed: "f", class: "major", unitExp: -6, sources: [], maxSpreadBps: 100, minSources: 2, moveBps: 10, heartbeatSec: 8, ...o });
const ob = (price: number | undefined, ageSec = 1, maxAgeSec = 15, kind = "fixed"): Obs => ({ kind, id: `${kind}:${price}:${ageSec}`, maxAgeSec, ...(price !== undefined ? { price, time: NOW - ageSec } : { err: "boom" }) });

test("toUnits: E6 integer scaled by unitExp; zero / absurd prices are refused", () => {
  assert.equal(toUnits(57.123456, -6), 57_123_456n);
  assert.equal(toUnits(1.9e-6, -12), 1_900_000n);
  assert.equal(toUnits(0, -6), null);
  assert.equal(toUnits(0.0000001, -6), null);
  assert.equal(toUnits(2e7, -6), null); // > 1e12 units
  assert.equal(toUnits(NaN, -6), null);
});
test("median: odd = the middle; even = mean of the two middle values (rounded down)", () => {
  assert.equal(medianUnits([5n, 1n, 3n]), 3n);
  assert.equal(medianUnits([4n, 1n, 2n, 10n]), 3n);
  assert.equal(medianUnits([1n, 2n]), 1n);
  assert.equal(medianUnits([7n]), 7n);
});
test("value: 3 fresh sources -> median, conf = half the spread, pubTime = the OLDEST used source time", () => {
  const v = computeValue(policy(), [ob(100.0, 1), ob(100.4, 6), ob(100.2, 3)], NOW);
  assert.ok(v.ok);
  assert.equal(v.price, 100_200_000n);
  assert.equal(v.conf, 200_000n); // (100.4 - 100.0) / 2
  assert.equal(v.pubTime, BigInt(NOW - 6));
  assert.equal(v.used.length, 3);
});
test("value: 2 sources (even count) -> mean of both, conf = half the spread", () => {
  const v = computeValue(policy(), [ob(100.0), ob(100.4)], NOW);
  assert.ok(v.ok);
  assert.equal(v.price, 100_200_000n); assert.equal(v.conf, 200_000n);
});
test("one pool and Jupiter: the pool's average is the price, so it stands still while Jupiter's last trade flips by 1.9 %", () => { // regression (AL-57): the middle of the two jumped 0.9 % every 20 s
  const pool = (p: number, age = 1) => ob(p, age, 15, "pool"), jup = (p: number | undefined, age = 1) => ob(p, age, 15, "jupiter-v3"), P = policy({ maxSpreadBps: 200 }), price = (l: Obs[]) => { const v = computeValue(P, l, NOW); return v.ok ? v.price : v.reason; };
  for (const j of [99.05, 100.95, 99.05]) assert.equal(price([pool(100), jup(j)]), 100_000_000n);
  assert.equal(price([jup(100.95), pool(100)]), 100_000_000n); // whatever the order
  const v = computeValue(P, [pool(100, 6), jup(100.95)], NOW); assert.ok(v.ok); assert.equal(v.conf, 475_000n); assert.equal(v.pubTime, BigInt(NOW - 6));
  assert.equal(price([pool(100), pool(101), jup(100.4)]), 100_400_000n); // two pools: the middle of the three, as before
  assert.equal(price([pool(100), pool(101, 60), jup(100.95)]), 100_000_000n); // one of them is too old
  assert.equal(price([ob(100, 1, 15, "pyth-hermes"), jup(101)]), 100_500_000n); // no pool: as before
});
test("one pool and Jupiter: a push of the pool moves the price by 1.5 % of Jupiter's at most, and from 5 % on there is none", () => {
  const P = policy({ maxSpreadBps: 200 }), price = (p: number, j: number) => { const v = computeValue(P, [ob(p, 1, 15, "pool"), ob(j, 1, 15, "jupiter-v3")], NOW); return v.ok ? v.price : v.reason; };
  assert.equal(price(101.5, 100), 101_500_000n); assert.equal(price(101.501, 100), 101_500_000n); assert.equal(price(101.9, 100), 101_500_000n); assert.equal(price(98.5, 100), 98_500_000n); assert.equal(price(98.1, 100), 98_500_000n); assert.equal(price(104.9, 100), 101_500_000n, "Jupiter tells the last trade and the pool its mean of 20 s: they are that far apart when the token moves"); assert.equal(price(95.3, 100), 98_500_000n); assert.equal(price(105.3, 100), "spread"); assert.equal(price(94.7, 100), "spread");
  // rounding never goes past the 1.5 %
  for (const u of [7n, 13n, 101n, 3_333n]) { const v = computeValue(policy({ maxSpreadBps: 5_000, unitExp: 0 }), [ob(Number(u) * 1.2, 1, 15, "pool"), ob(Number(u), 1, 15, "jupiter-v3")], NOW); assert.ok(v.ok); assert.ok(v.price * 10_000n <= u * 10_150n && v.price >= u, `${v.price} of ${u}`); }
  // Jupiter is off by 1.8 % for ten minutes, the pool stands still: the price stands still too, 1.5 % from Jupiter's
  const seen = new Set<unknown>(); for (let t = 0; t < 600; t += 10) { const v = computeValue(P, [{ ...ob(100, 0, 15, "pool"), time: NOW + t }, { ...ob(101.8, 0, 15, "jupiter-v3"), time: NOW + t }], NOW + t); assert.ok(v.ok); seen.add(v.price); } assert.deepEqual([...seen], [100_273_000n]);
});
test("two pools that agree with each other and Jupiter up to 5 % away: the pools' price, with a range of 1 % at most; further away none. One pool of three that is far from the others is left out, never one of two", () => {
  const P = policy({ maxSpreadBps: 200 }), go = (jup: number, ...pools: number[]) => { const v = computeValue(P, [...pools.map((p) => ob(p, 1, 15, "pool")), ob(jup, 1, 15, "jupiter-v3")], NOW, { confCapBps: 200n, maxAgeSecs: 30n }); return v.ok ? v.price : v.reason; };
  assert.equal(go(100, 103, 103), 103_000_000n); assert.equal(go(100, 97, 97.4), 97_200_000n); assert.equal(go(100, 105.5, 105.5), "spread", "two thin pools moved together"); assert.equal(go(100, 94, 94), "spread");
  const v = computeValue(P, [ob(104, 1, 15, "pool"), ob(104, 1, 15, "pool"), ob(100, 1, 15, "jupiter-v3")], NOW, { confCapBps: 200n, maxAgeSecs: 30n }); assert.ok(v.ok); assert.equal(v.conf, 1_040_000n); assert.equal(v.all.find((x) => x.kind === "jupiter-v3")!.state, "apart");
  assert.equal(go(100, 100, 100.4, 130), 100_000_000n, "one of three was pushed"); assert.equal(go(100, 100, 130), "spread", "of two nobody knows which"); assert.equal(go(100, 100, 130, 130), "spread", "most of them are far from Jupiter"); assert.equal(go(100, 98.5, 101.5), "spread", "they do not agree with each other either");
});
const P2 = policy({ maxSpreadBps: 200 });
const at = (age: number | null, p = 100, o: Partial<Policy> = {}) => { const v = computeValue({ ...P2, ...o }, [ob(p, 1, 15, "pool"), age === null ? ob(undefined, 0, 15, "jupiter-v3") : ob(100, age, 15, "jupiter-v3")], NOW, { confCapBps: 200n, maxAgeSecs: 30n }); return v.ok ? v.price : v.reason; };
test("one pool and Jupiter does not answer: its last price holds the pool for 5 minutes, at the edge however far the pool goes, then nothing is published; the pool alone is never the price", () => {
  for (const age of [15, 16, 60, 299, 300]) { assert.equal(at(age), 100_000_000n, `${age} s`); assert.equal(at(age, 101), 101_000_000n); assert.equal(at(age, 101.9), 101_500_000n); assert.equal(at(age, 98.1), 98_500_000n); }
  assert.equal(at(16, 110), 101_500_000n, "quiet: the edge, not the pool"); assert.equal(at(300, 50), 98_500_000n); assert.equal(at(15, 110), "spread", "it answers and is more than 5 % off: no price"); assert.equal(at(15, 104), 101_500_000n, "its range stays within what the program takes");
  assert.equal(at(301), "min_sources"); assert.equal(at(600, 100, { minSources: 1 }), "min_sources"); assert.equal(at(null), "min_sources"); assert.equal(at(null, 100, { minSources: 1 }), "min_sources", "also when the policy asks for one source only");
  const q = computeValue(P2, [ob(110, 6, 15, "pool"), ob(100, 200, 15, "jupiter-v3")], NOW, { confCapBps: 200n, maxAgeSecs: 30n }); assert.ok(q.ok); assert.equal(q.pubTime, BigInt(NOW - 6), "as old as the pool's reading, not as Jupiter's"); assert.equal(q.conf, 1_015_000n, "1 % at most");
  const one = computeValue(policy({ minSources: 1 }), [ob(100, 1, 15, "pool")], NOW); assert.ok(one.ok, "a policy without Jupiter is not affected");
  for (const a of [1, 100]) { const v = computeValue(P2, [ob(100, 60, 15, "pool"), ob(100, a, 15, "jupiter-v3")], NOW); assert.ok(!v.ok, "Jupiter alone makes no price, new or old"); }
  const two = computeValue(P2, [ob(100, 1, 15, "pool"), ob(101, 1, 15, "pool"), ob(90, 100, 15, "jupiter-v3")], NOW); assert.ok(two.ok); assert.equal(two.price, 100_500_000n, "two pools need no Jupiter, and its old price does not count");
  const flat = [ob(100, 1, 15, "pool"), ob(100, 100, 15, "pyth-hermes")]; assert.equal(computeValue(P2, flat, NOW).ok, false, "no other source gets this");
});

/** The feed as one post every 3 s makes it (limitMove included), and the best a trader can take from the pool with the program's own rules: an opening needs the pool's live price within 1 % of the feed and pays the
 *  worse of the two plus 1.1 %, a close gets the worse of the two. `pool` = the pool's price at second t (its 20 s average feeds the pushers), `jup` = Jupiter's, null while it is silent, `knows` = he opens from this second on (the token's own move is nobody's before it comes). */
function run(secs: number, pool: (t: number) => number, jup: (t: number) => number | null, knows = 0) {
  const feed: { t: number; f: number; spot: number }[] = []; let seen: Seen[] = [], last: { price: number; time: number } | undefined, f = 0n, alone = 0;
  for (let t = 0; t < secs; t += 3) {
    const j = jup(t); if (j !== null) last = { price: j, time: NOW + t };
    let avg = 0; for (let k = 0; k < 20; k++) avg += pool(t - k) / 20;
    const o: Obs[] = [{ kind: "pool", id: "p", maxAgeSec: 15, price: avg, time: NOW + t }, { kind: "jupiter-v3", id: "j", maxAgeSec: 15, ...(last ?? { err: "x" }) }], v = computeValue(P2, o, NOW + t, { confCapBps: 200n, maxAgeSecs: 30n });
    if (v.ok) { const slot = BigInt(Math.floor(((NOW + t) * 1000) / 400)); f = limitMove(v.price, seen, slot, 1_000); seen = remember(seen, { price: f, publishSlot: slot, agg: slot }, slot); alone = 0; } else alone += 3;
    if (f > 0n && alone < 28) feed.push({ t, f: Number(f) / 1e6, spot: pool(t) }); // a post counts for about 28 s
  }
  let best = -Infinity;
  for (const a of feed) if (a.t >= knows && Math.abs(a.spot / a.f - 1) <= 0.01) for (const b of feed) if (b.t > a.t) best = Math.max(best, Math.min(b.f, b.spot) / (Math.max(a.f, a.spot) * 1.011) - 1, 1 - Math.max(b.f, b.spot) / (Math.min(a.f, a.spot) * 0.989));
  return { feed, best };
}
const quietFrom60 = (t: number, back: number, price: (t: number) => number) => (t >= 60 && t < back ? null : price(t));
test("Jupiter is gone for 5 minutes while somebody pushes the pool: the feed goes 1.5 % at most and he takes 0.42 % before what the push costs him, the same as while Jupiter answers", () => {
  let worst = -1; const same: number[] = [];
  for (const push of [1.01, 1.015, 1.02, 1.05, 1.5, 0.98, 0.5]) for (const hold of [20, 60, 200]) {
    const pool = (t: number) => (t >= 90 && t < 90 + hold ? 100 * push : 100), q = run(500, pool, (t) => quietFrom60(t, 360, () => 100)), a = run(500, pool, () => 100);
    for (const x of q.feed) assert.ok(x.f <= 101.5 && x.f >= 98.5, `${push} ${hold}: ${x.f}`);
    worst = Math.max(worst, q.best); same.push(a.best);
  }
  assert.ok(worst < 0.0043, `best ${worst}`); assert.ok(worst <= Math.max(...same) + 1e-9, `quiet ${worst}, answering ${Math.max(...same)}`);
});
test("the token itself moves 10 % while Jupiter is gone: the feed stands at the edge, nobody opens against it, and nothing is published after 5 minutes", () => {
  for (const to of [110, 90]) {
    const pool = (t: number) => (t < 100 ? 100 : t < 160 ? 100 + ((to - 100) * (t - 100)) / 60 : to), { feed, best } = run(900, pool, (t) => quietFrom60(t, 1e9, pool)), late = feed.filter((x) => x.t > 200);
    assert.ok(late.length > 0 && late.every((x) => Math.abs(x.f / 100 - 1) <= 0.0151)); assert.ok(late.every((x) => Math.abs(x.spot / x.f - 1) > 0.01), "openings are refused (1050)");
    assert.ok(Math.max(...feed.map((x) => x.t)) <= 60 + 300 + 28, "the last price is over 28 s after the last post"); assert.ok(best < 0.0045, `best ${best}`);
  }
});
test("Jupiter comes back with another price: the feed walks there, no step over 3 %, no minute over 10 %", () => {
  for (const [to, back] of [[110, 300], [90, 300], [130, 200], [110, 700]] as const) {
    const pool = (t: number) => (t < 100 ? 100 : to), { feed, best } = run(1_300, pool, (t) => quietFrom60(t, back, pool), 100);
    for (let i = 1; i < feed.length; i++) { const x = feed[i]!, m = feed.filter((y) => y.t >= x.t - 57 && y.t <= x.t); assert.ok(Math.abs(x.f / feed[i - 1]!.f - 1) <= 0.0301, `step at ${x.t}`); for (const y of m) assert.ok(Math.abs(x.f / y.f - 1) <= 0.1001, `minute at ${x.t}`); }
    assert.ok(Math.abs(feed.at(-1)!.f / to - 1) < 0.001, `there in the end: ${feed.at(-1)!.f}`); assert.ok(best < 0.0045, `best ${best}`);
  }
});
test("a stale source is DROPPED, not carried: its outlier price does not count, its time does not set pubTime", () => {
  const v = computeValue(policy(), [ob(100.0, 1), ob(100.2, 2), ob(500, 60)], NOW);
  assert.ok(v.ok);
  assert.equal(v.used.length, 2);
  assert.equal(v.all.find((x) => x.price === 500)!.state, "stale");
  assert.equal(v.price, 100_100_000n);
  assert.equal(v.pubTime, BigInt(NOW - 2));
});
test("each source has its OWN max age", () => {
  const a = ob(100, 20, 30), b = ob(100, 20, 15);
  assert.equal(evalObs(policy(), a, NOW).state, "fresh");
  assert.equal(evalObs(policy(), b, NOW).state, "stale");
});
test("failed (error) sources and future-dated sources are dropped; one failing source never fails the market", () => {
  const f = { ...ob(100, 0), time: NOW + 60 };
  const v = computeValue(policy({ minSources: 2 }), [ob(undefined), f, ob(100, 1), ob(100.1, 1)], NOW);
  assert.ok(v.ok); assert.equal(v.used.length, 2);
  assert.deepEqual(v.all.map((x) => x.state), ["error", "future", "fresh", "fresh"]);
});
test("minSources: fewer fresh than required -> skip with reason min_sources", () => {
  const v = computeValue(policy({ minSources: 3 }), [ob(100, 1), ob(100, 1), ob(100, 99)], NOW);
  assert.ok(!v.ok); assert.equal(v.reason, "min_sources");
});
test("spread wider than maxSpreadBps -> skip (reason spread); exactly at the limit passes", () => {
  const wide = computeValue(policy({ maxSpreadBps: 100 }), [ob(100), ob(102)], NOW);
  assert.ok(!wide.ok); assert.equal(wide.reason, "spread");
  const edge = computeValue(policy({ maxSpreadBps: 100 }), [ob(100), ob(101)], NOW); // 1.0 / 100.5 = 99.5 bps
  assert.ok(edge.ok);
});
test("conf cap: conf*1e4 > confCapBps*price is skipped locally (the program would skip the entry)", () => {
  const p = policy({ maxSpreadBps: 1000 });
  // spread 0.6 of price 100.3 -> conf 0.3 -> 29.9 bps
  assert.ok(!computeValue(p, [ob(100), ob(100.6)], NOW, { confCapBps: 25n }).ok);
  const r = computeValue(p, [ob(100), ob(100.6)], NOW, { confCapBps: 25n }); assert.ok(!r.ok); assert.equal(r.reason, "conf_cap");
  assert.ok(computeValue(p, [ob(100), ob(100.6)], NOW, { confCapBps: 30n }).ok);
});
test("on-chain maxAgeSecs: a source older than it (minus the landing margin) is DROPPED, so the market still posts from the others; if too few remain it is skipped", () => {
  const p = policy({ minSources: 2 });
  const v = computeValue(p, [ob(100, 2, 60), ob(100.1, 3, 60), ob(100.2, 32, 60)], NOW, { maxAgeSecs: 30n });
  assert.ok(v.ok); assert.equal(v.used.length, 2); assert.equal(v.all[2]!.state, "stale"); assert.equal(v.pubTime, BigInt(NOW - 3));
  const edge = computeValue(p, [ob(100, 2, 60), ob(100.1, 27, 60), ob(100.2, 28, 60)], NOW, { maxAgeSecs: 30n }); // 30 s - 3 s landing margin = 27 s is the last fresh age
  assert.ok(edge.ok); assert.deepEqual(edge.all.map((x) => x.state), ["fresh", "fresh", "stale"]);
  const few = computeValue(p, [ob(100, 2, 60), ob(100.1, 40, 60)], NOW, { maxAgeSecs: 30n });
  assert.ok(!few.ok); assert.equal(few.reason, "min_sources");
});
test("pubTime older than this key's stored post is skipped locally (the program would skip it)", () => {
  const p = policy();
  const reg = computeValue(p, [ob(100, 5), ob(100, 6)], NOW, { storedPubTime: BigInt(NOW - 1) });
  assert.ok(!reg.ok); assert.equal(reg.reason, "pubtime_regress");
  assert.ok(computeValue(p, [ob(100, 5), ob(100, 6)], NOW, { storedPubTime: BigInt(NOW - 6) }).ok);
});
test("due: first post, move > moveBps, heartbeat; not due otherwise", () => {
  const p = { moveBps: 10, heartbeatSec: 8 };
  const last = { price: 100_000_000n, atSec: NOW };
  assert.deepEqual(isDue(p, 100_000_000n, undefined, NOW), { due: true, why: "first" });
  assert.equal(isDue(p, 100_000_000n, last, NOW + 1).due, false);
  assert.equal(isDue(p, 100_100_000n, last, NOW + 1).due, false); // exactly 10 bps: not more than moveBps
  assert.deepEqual(isDue(p, 100_100_001n, last, NOW + 1), { due: true, why: "move" });
  assert.deepEqual(isDue(p, 99_899_000n, last, NOW + 1), { due: true, why: "move" });
  assert.equal(isDue(p, 100_000_000n, last, NOW + 7).due, false);
  assert.deepEqual(isDue(p, 100_000_000n, last, NOW + 8), { due: true, why: "heartbeat" });
});
