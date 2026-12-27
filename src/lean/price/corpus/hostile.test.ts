/**
 * What no review tried yet: a provider that lies from the first word about which accounts belong to a pool, or what the pool's fee is; replies that are not a node's;
 * a slot number that is wrong in one method and right in the other; orders in the first moments after a start.
 */
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { both, kase, sawtooth } from "./kase.ts";
import { keyOf } from "./chain.ts";
import { one, three, two, type Sim } from "./sim.ts";
import type { Fault } from "./world.ts";

/**
 * Provider `i` names other vaults in the pools' accounts, and serves those itself, filled so that the price is double. The others know nothing of them.
 * The first pool is constant product (vaults at 72, 104), the second concentrated (133, 213).
 */
function otherVaults(sim: Sim, i: number): Fault {
  const m = sim.m(), fakes = new Map<string, { pool: number; base: boolean }>();
  const at = [[72, 104], [133, 213]] as const;
  return { mangle: (key, a) => {
    const fake = fakes.get(key);
    if (fake) { const p = m.pools[fake.pool]!, real = p.accounts(sim.slot).get(fake.base ? p.vaultBase : p.vaultQuote)!, d = Buffer.from(real.data); if (fake.base) d.writeBigUInt64LE(d.readBigUInt64LE(64) / 2n, 64); return { ...real, data: d }; }
    const k = m.pools.findIndex((p) => p.address === key);
    if (k < 0 || !a) return a;
    const d = Buffer.from(a.data), kind = m.pools[k]!.o.kind === "cp" ? 0 : 1;
    for (const [j, base] of [[0, true], [1, false]] as const) { const name = keyOf(`fake ${i} ${k} ${j}`); fakes.set(name, { pool: k, base }); new PublicKey(name).toBuffer().copy(d, at[kind][j]!); }
    return { ...a, data: d };
  } };
}
const from0 = (sim: Sim, i: number, fault: Fault, until: number) => { sim.world.providers[i]!.fault = fault; sim.at(until, () => { sim.world.providers[i]!.fault = {}; }); };
/** the package is told of the fault from its first word: the scene starts it anew */
for (let i = 0; i < 3; i++) {
  both(`provider ${i + 1} names other vaults from the start and is honest after 20 s: no price of those vaults, and none stops`, { markets: [two()] }, (sim) => { from0(sim, i, otherVaults(sim, i), 20); sim.restart(true); }, 120);
  both(`provider ${i + 1} names other vaults later: nothing changes`, { markets: [two()] }, (sim) => { sim.at(45, () => { sim.world.providers[i]!.fault = otherVaults(sim, i); }); }, 120);
  both(`provider ${i + 1} gives no pool from the start for 20 s: priced from then on`, { markets: [three()] }, (sim) => { from0(sim, i, { lie: (s) => ({ ...s, gone: true }) }, 20); sim.restart(true); }, 120);
  kase(`provider ${i + 1} says from the start that the pool's fee is 100 times what it is: the room is not made of it`, "room", { markets: [{ id: "A", dexVol: 0, pools: [{ kind: "cp", depth: 50_000_000, feeBps: 1 }] }] }, async (sim) => {
    const p = sim.m().pools[0]!;
    from0(sim, i, { mangle: (k, a) => { if (k !== p.config || !a) return a; const d = Buffer.from(a.data); d.writeBigUInt64LE(d.readBigUInt64LE(12) * 100n, 12); return { ...a, data: d }; } }, 3_600); sim.restart(true);
    sim.rooms(); sim.orders("A", 8, 10); await sim.run(600);
    sim.checkRoom(); assert.ok(sim.roomAt("A", 600) > 0, "no room");
  });
}
// replies that are not a node's
for (const garble of ["text", "empty", "no-context", "short", "null", "slot-text"] as const) for (let i = 0; i < 3; i++)
  both(`provider ${i + 1} answers ${garble}: nothing changes and nothing stops`, { markets: [two()] }, (sim, need) => { sawtooth(sim, "A", need === "robot" ? 0.0002 : 0.002); sim.at(40, () => { sim.world.providers[i]!.fault = { garble }; }); }, 120);
// right in one method, wrong in the other
for (const [only, claim] of [["slot", -300], ["slot", 300], ["accounts", -300], ["accounts", 300], ["accounts", 5_000_000]] as const) for (let i = 0; i < 3; i++)
  both(`provider ${i + 1} names a slot ${claim} off in ${only === "slot" ? "getSlot only" : "its account answers only"}`, { markets: [two()] }, (sim, need) => { sawtooth(sim, "A", need === "robot" ? 0.0002 : 0.002); sim.at(40, () => { sim.world.providers[i]!.fault = { claim, only }; }); }, 120);
for (let i = 0; i < 3; i++)
  both(`provider ${i + 1} serves the state of 40 slots ago under a slot 100 ahead`, { markets: [two()] }, (sim, need) => { sawtooth(sim, "A", need === "robot" ? 0.0002 : 0.002); sim.at(40, () => { sim.world.providers[i]!.fault = { oldState: 40, claim: 100 }; }); }, 120);

// orders in the first moments after a start, again and again
for (const [name, fault] of [["5 slots behind", { lag: 5 }], ["200 slots behind", { lag: 200 }], ["300 slots ahead in what it names", { claim: 300 }], ["deaf", { hang: true }]] as const) for (let i = 0; i < 3; i++)
  kase(`restarts every 12 s, provider ${i + 1} ${name}: an order right after a start is filled right or not at all, one 3 s later is filled`, "order", { markets: [one()] }, async (sim) => {
    sawtooth(sim);
    sim.world.providers[i]!.fault = { ...fault };
    const early: number[] = [];
    sim.every(12, () => { sim.restart(sim.random() < 0.5); for (const wait of [0.001, 0.3, 1.1]) sim.at(sim.s + wait, () => { early.push(sim.orderRecs.length); sim.order("A", "long"); }); sim.at(sim.s + 3, () => sim.order("A", "short")); }, 12, 96);
    await sim.run(120);
    const late = sim.orderRecs.filter((_, k) => !early.includes(k)), all = sim.orderRecs.splice(0, sim.orderRecs.length);
    sim.orderRecs.push(...all.filter((_, k) => early.includes(k))); sim.checkOrders("A", { none: "ok" });
    sim.orderRecs.length = 0; sim.orderRecs.push(...late); sim.checkOrders("A");
  });
