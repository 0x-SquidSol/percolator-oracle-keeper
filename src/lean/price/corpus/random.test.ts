/**
 * Random faults with fixed seeds. Within the budget (one of three providers at a time, anything it can do): every price is right and comes. Outside it (two or
 * three at once): no price, or a right one; never one that is better for the trader than what the pools had. Not drawn, because the design states it cannot be
 * solved: two providers that are wrong together.
 */
import { kase } from "./kase.ts";
import { one, two, three, type MarketSpec, type OrderRec, type Sim, type SimOpts } from "./sim.ts";
import { rng, type Fault } from "./world.ts";

const pick = <T>(r: () => number, l: readonly T[]): T => l[Math.floor(r() * l.length)]!;
const SPECS: MarketSpec[] = [one(), two(), three(), { id: "A", sol: true, pools: [{ kind: "cl" }, { kind: "cp" }] }];
const scene = (seed: number): SimOpts => { const r = rng(seed * 31); return { seed, markets: [pick(r, SPECS), two("B")], slotMs: pick(r, [200, 240, 400, 600]) }; };

const anything = (sim: Sim, r: () => number, i: number): Fault => pick<() => Fault>(r, [
  () => ({ lag: 1 + Math.floor(r() * 100) }), () => ({ claim: pick(r, [3, 12, 300, 5_000, 50_000_000, -300]) }), () => ({ frozen: sim.world.stateSlot(i) }),
  () => ({ oldState: 5 + Math.floor(r() * 100) }), () => ({ hang: true }), () => ({ refuse: pick(r, ["http", "reject", "rpc", "429"] as const) }), () => ({ delayMs: 200 + Math.floor(r() * 3_000) }),
  () => { const f = pick(r, [0.5, 0.9, 0.985, 1.015, 1.1, 2]); return { lie: (s) => ({ ...s, price: s.price * f }) }; },
  () => ({ lie: (s) => ({ ...s, gone: true }) }), () => ({ hang: true, only: "slot" }), () => ({ refuse: "http", only: "accounts" }),
])();

/** the market's price wanders, jumps now and then, and the chain changes its pace */
function weather(sim: Sim, r: () => number, until: number) {
  let price = 1;
  sim.every(3, () => {
    price *= 1 + (r() - 0.5) * (r() < 0.1 ? 0.12 : 0.02);
    for (const id of sim.markets.keys()) sim.move(id, price, undefined, r() < 0.9);
    if (r() < 0.1) sim.oddTrade("A", price * (0.9 + r() * 0.2));
  }, 3, until);
  sim.every(40, () => sim.chain.pace(pick(r, [200, 240, 400, 600])), 45, until);
}

for (let seed = 1; seed <= 12; seed++) for (const need of ["robot", "order"] as const)
  kase(`within the budget, seed ${seed}`, need, scene(seed), async (sim) => {
    const r = rng(seed * 977);
    weather(sim, r, 250);
    for (let t = 35 + r() * 10; t < 220;) {
      const i = Math.floor(r() * 3), long = 3 + r() * 20;
      sim.at(t, () => { sim.world.providers[i]!.fault = anything(sim, r, i); });
      sim.at(t + long, () => { sim.world.providers[i]!.fault = {}; });
      t += long + 12 + r() * 8;
    }
    if (seed % 3 === 0) sim.at(100 + r() * 60, () => sim.restart(seed % 6 === 0));
    // a restart costs the robot its readings of 20 s
    const restarts = seed % 3 === 0;
    if (need === "robot") { sim.robot("A"); await sim.run(250); sim.checkRobot("A", restarts ? { none: "ok" } : {}); }
    else { sim.orders("A", 1.5); sim.orders("B", 6); await sim.run(250); sim.checkOrders("A", restarts ? { none: "ok" } : {}); sim.checkOrders("B", restarts ? { none: "ok" } : {}); }
    sim.checkKeys();
  });

/** a fill that the trader did not get better than the pools were, and worse by no more than the spread (the design's "worse of two") */
const againstTheTrader = (sim: Sim) => (x: OrderRec) => { const t = sim.truth(x.m, x.arrSlot, x.retSlot); return x.side === "long" ? { lo: t.lo, hi: t.hi * 1.02 } : { lo: t.lo * 0.98, hi: t.hi }; };
for (let seed = 101; seed <= 112; seed++) for (const need of ["robot", "order"] as const)
  kase(`outside the budget, seed ${seed}: none or right, and right again afterwards`, need, scene(seed), async (sim) => {
    const r = rng(seed * 977);
    weather(sim, r, 200);
    for (let t = 35; t < 130;) {
      const long = 8 + r() * 25, a = Math.floor(r() * 3), b = (a + 1 + Math.floor(r() * 2)) % 3, third = 3 - a - b;
      sim.at(t, () => {
        sim.world.providers[a]!.fault = r() < 0.5 ? { hang: true } : { refuse: pick(r, ["http", "reject", "rpc", "429"] as const) };
        sim.world.providers[b]!.fault = anything(sim, r, b);
        if (r() < 0.25) sim.world.providers[third]!.fault = { refuse: "http" };
      });
      sim.at(t + long, () => { for (const p of sim.world.providers) p.fault = {}; });
      t += long + 8 + r() * 8;
    }
    if (need === "robot") { sim.robot("A"); await sim.run(220); sim.checkRobot("A", { none: "ok" }); sim.checkRobot("A", { from: 175 }); }
    else { sim.orders("A", 1.5); await sim.run(220); sim.checkOrders("A", { none: "ok", range: againstTheTrader(sim) }); sim.checkOrders("A", { from: 170, range: againstTheTrader(sim) }); }
    sim.checkKeys();
  });

for (const [name, fault] of [["hang", { hang: true }], ["refuse", { refuse: "http" }]] as const) for (const need of ["robot", "order"] as const)
  kase(`all three providers ${name} for 30 s: no price, and right again afterwards`, need, { markets: [two()] }, async (sim) => {
    sim.at(40, () => { for (const p of sim.world.providers) p.fault = { ...fault }; }); sim.at(90, () => { for (const p of sim.world.providers) p.fault = {}; });
    if (need === "robot") { sim.robot(); await sim.run(160); sim.checkRobot("A", { from: 60, to: 88, none: "all" }); sim.checkRobot("A", { from: 115 }); }
    else { sim.orders(); await sim.run(160); sim.checkOrders("A", { from: 40.5, to: 75, none: "all" }); sim.checkOrders("A", { from: 100 }); }
  });
