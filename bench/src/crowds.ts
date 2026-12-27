/** The crowds of the acceptance table: launch size, 50 markets, 200 markets. Everything falls together, somebody else cranks every slot, and positions are as close to the edge as an opening allows. */
import type { Spec } from "./spec.js";
export type Size = "launch" | "20" | "50" | "60" | "200"; export const SIZES: Size[] = ["launch", "50", "200"], RATES = [2, 25, 200];
const node = (rate: number) => ({ rate, latency: rate <= 2 ? 250 : 100, lag: 2, drop: 0.02, fail: 0.01, late: 0.01 });
/** positions between users: ours alone at launch, then more and more markets of users beside them, and accounts with several markets */
export function takeovers(size: Size, rate: number, o: { bounce?: boolean } = {}): Spec {
  const users = size === "launch" ? 0 : size === "50" ? 47 : 197, path: [number, number][] = o.bounce ? [[0, 91], [90, 97], [150, 84]] : [[0, 86]], /** steps that the marks can follow: at a price further from the feed than the fee we never buy on a user's market, and nothing would be left to do */ steps: [number, number][] = Array.from({ length: 28 }, (_, i) => [i * 8, 99.5 - 0.5 * i]), M = 3 + users;
  return { name: `takeovers ${size} ${rate}/s${o.bounce ? " bounce" : ""}`, seed: 7, slotMs: 400, secs: o.bounce ? 380 : users ? 330 : 230, node: node(rate), takers: { own: 8, /* a portfolio has 8 places, one for each market and side */ user: Math.max(8, Math.ceil(users / 8) + 1), usd: 5_000_000 }, markets: [{ n: 3, kind: "own", buffer: 100_000, path, cranked: 1 }, ...(users ? [{ n: users, kind: "user" as const, buffer: 20_000, path: steps, cranked: 1 }] : [])],
    groups: [{ n: 12, legs: [{ at: 0, each: 3, usd: 36_000 }], bps: 1_130, name: "large, ours" }, { n: 36, legs: [{ at: 0, each: 3, usd: 9_000 }], bps: 1_130, spread: 3, name: "middle, ours" }, { n: 12, legs: [{ at: 0, each: 3, usd: -6_000 }], bps: 1_130, name: "on the winning side" },
      ...(users ? [{ n: users * (size === "50" ? 4 : 3), legs: [{ at: 3, each: users, usd: 2_000 }], bps: 1_150, spread: 4, name: "users' markets" }, { n: size === "50" ? 40 : 120, legs: [{ at: 0, each: 3, usd: 3_000 }, { at: 3, each: users, usd: 2_000 }, { at: 4, each: users, usd: 1_000 }, { at: 5, each: users, usd: 1_000 }], bps: 1_150, name: "four markets each" }] : [])].filter((g) => M > 0) };
}
/** positions in seats against pools: 20 longs of $500 fill a pool */
export function seats(size: Size, rate: number, o: { slow?: boolean } = {}): Spec {
  const n = size === "launch" ? 10 : Number(size), each = size === "200" ? 10 : 20, path: [number, number][] = o.slow ? Array.from({ length: 16 }, (_, i) => [i * 10, 98.5 - 1.5 * i] as [number, number]) : [[0, 70]];
  return { name: `seats ${size} ${rate}/s${o.slow ? " slow fall" : ""}`, which: "launch", seed: 7, slotMs: 400, secs: o.slow ? 230 : 150, node: node(rate), markets: [{ n, kind: "pool", buffer: 5_000, path, cranked: 1 }], groups: [{ n: n * each, legs: [{ at: 0, each: n, usd: 10_000 / each * 0.98 }], bps: 2_060, name: "seats" }] };
}
