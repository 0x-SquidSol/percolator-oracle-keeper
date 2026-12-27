/**
 * #601 (d4ab032e): the orders feed, wired as src/lean-orders-feed.ts of that head wires it, with the third source for slots that its last review recommended:
 * two nodes that are read, the third heard only (CORPUS_OLD_TWO=1: no third, as the head's launch script sets it). An order gets the first price made after it arrived, as the price server takes it.
 */
import { Keypair } from "@solana/web3.js";
import type { Impl, Sim } from "../sim.ts";
import type { Env, PriceCfg } from "../types.ts";
import { connection, oldModule } from "./common.ts";

const [feedMod, policy, pool, log] = await Promise.all(["orders-feed.ts", "pushfeed/policy.ts", "pushfeed/sources/pool.ts", "pushfeed/log.ts"].map(oldModule));
const config = await oldModule("pushfeed/config.ts");

export function create(given: Env, cfg: PriceCfg, sim: Sim): Impl {
  // the masking of its entrypoint (lean-orders-feed.ts): what it logs goes through it
  const { mask, addSecret } = log.makeMasker();
  cfg.providers.flatMap((p) => [p.url, ...Object.values(p.headers ?? {})]).forEach((u) => config.urlSecrets(u).forEach(addSecret));
  cfg.providers.flatMap((p) => Object.values(p.headers ?? {})).forEach(addSecret);
  const env: Env = { ...given, log: (l) => given.log(mask(l)) };
  const timers: unknown[] = [];
  let feed: any, stopped = false;
  const dex = (i: number) => {
    const p = cfg.providers[i]!, subs: { change: Set<(s: { slot: number }) => void>; update: Set<(u: unknown) => void> } = { change: new Set(), update: new Set() };
    let said = 0;
    // its websocket: news of each new slot that it has; nothing while it hangs or refuses
    const news = () => {
      if (stopped) return;
      const f = sim.world.providers[i]!.fault, slot = sim.world.namedSlot(i);
      if (slot > said && !f.hang && !f.refuse) {
        said = slot; const at = env.now() + (f.clockMs ?? 0);
        setTimeout(() => { if (stopped) return; subs.update.forEach((g) => g({ slot: slot + 1, type: "firstShredReceived", timestamp: at })); subs.change.forEach((g) => g({ slot })); }, 40 + (f.delayMs ?? 0));
      }
    };
    timers.push(setInterval(news, 20));
    return { ...connection(env, p), onSlotChange: (g: (s: { slot: number }) => void) => (subs.change.add(g), 1), onSlotUpdate: (g: (u: unknown) => void) => (subs.update.add(g), 2) };
  };
  const all = cfg.providers.map((_, i) => dex(i));
  // the head of round 1 (3154f6cd) wires its slots by hand: from the first node only
  const hear = () => feedMod.listen ? feedMod.listen(all.slice(0, 2), { now: env.now, log: env.log, rate: 3.2, burst: 8, ears: process.env.CORPUS_OLD_TWO === "1" ? [] : all.slice(2) }) : (() => {
    const slots = new feedMod.Slots(), dex = all[0]!, dexes = all.slice(0, 2);
    dex.onSlotUpdate((u: any) => { if (u.type === "firstShredReceived" || u.type === "createdBank") slots.hear(u.slot, env.now()); }); dex.onSlotChange((s) => slots.hear(s.slot, env.now()));
    const nodes = new feedMod.Nodes(dexes, env.now, env.log);
    const lane = () => {
      let slot: number | undefined;
      const c = { getMultipleAccountsInfo: async (ks: unknown[]) => { const r: any = await nodes.ask((n: any) => n.getMultipleAccountsInfoAndContext(ks)); slots.hear(r.context.slot + 1, env.now()); slot = Math.min(slot ?? Infinity, r.context.slot); return r.value; } };
      return { reader: new pool.PoolReader(c, env.now, 5_000, undefined, 0, "processed"), reset: () => { slot = undefined; }, slot: () => slot };
    };
    return { lanes: [lane(), lane(), lane()], slots, reads: new feedMod.Reads(3.8, 8) };
  })();
  const room = new Map<string, number>(), waiting = new Map<string, ((t: { at: number; px: string }) => boolean)[]>();
  feed = new feedMod.OrdersFeed({ ...hear(), now: env.now, log: env.log, capShare: 0.1, send: (t: { m: string; at: number; px: string; capUsd: string }) => {
    room.set(t.m, Number(t.capUsd) / 1e6);
    waiting.set(t.m, (waiting.get(t.m) ?? []).filter((f) => !f(t)));
  } });
  const depths = env.store.get();
  if (depths) feed.remember(depths);
  feed.set(cfg.markets.map((m) => ({ id: m.id, capUsd: 20_000_000_000n, policy: policy.loadPolicy({ market: m.id, feed: Keypair.generate().publicKey.toBase58(), class: "longtail", unitExp: -9, maxSpreadBps: m.maxSpreadBps, minSources: 2, moveBps: 40, heartbeatSec: 8,
    sources: [...m.pools.map((l) => ({ kind: "pool", twapSec: 20, maxAgeSec: 15, ...l, ...(m.quote ? { quote: m.quote } : {}) })), { kind: "jupiter-v3", mint: m.pools[0]!.baseMint, maxAgeSec: 15 }],
    token: { mint: m.pools[0]!.baseMint, symbol: m.id, tier: "thin", flags: [] } }).policy })));
  timers.push(setInterval(() => void feed.round(), 20), setInterval(() => env.store.set(feed.depths), 10_000),
    setInterval(() => { if (feed.stuck?.()) feed.start(hear()); }, 1_000));
  return {
    supports: ["order", "room"],
    async robot() { return null; },
    order(id) {
      const arrived = env.now();
      feed.order(id);
      return new Promise((done) => {
        const giveUp = setTimeout(() => done(null), 10_000);
        (waiting.get(id) ?? waiting.set(id, []).get(id)!).push((t) => {
          if (!(t.at > arrived)) return false;
          clearTimeout(giveUp); done({ px: Number(t.px) / 1e9, slot: -1 }); return true;
        });
      });
    },
    room: (id) => room.get(id) ?? 0,
    health: () => JSON.stringify({ fails: feed.fails }),
    stop: () => { stopped = true; timers.forEach((t) => clearInterval(t as NodeJS.Timeout)); },
  };
}
