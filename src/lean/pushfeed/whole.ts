/** The whole robot (PushFeedPusher, EndpointRing, createPrices) in made-up time, on a model of the chain that takes a post by the program's rules for time: a blockhash of the last 150 slots, a time no older than 30 s, no more than 10 s ahead, and not before the last one. */
import { Keypair, PublicKey, SYSVAR_CLOCK_PUBKEY, VersionedTransaction } from "@solana/web3.js";
import { createPrices, type Prices } from "../price/index.ts";
import { Sim, one } from "../price/corpus/sim.ts";
import { EndpointRing, type PusherConn } from "./endpoints.ts";
import { loadPolicy } from "./policy.ts";
import { PushFeedPusher } from "./pusher.ts";
import { PROG, SET, clockAccount, feedAccount, setAccount } from "./testkit.ts";

/** `first`: what the first of the two endpoints does from second 100 on. `chain`: the chain itself stands from then on. `now`: the robot's clock, given that of the world (ms) */
export interface Scene { first?: "stands" | "refuses"; chain?: "stands"; now?: (world: () => number) => () => number }
export interface Told { /** posts that the chain took */ taken: number; /** the longest time without one after second 100 */ gap: number; endpoint: number; switches: number; log: string[] }

export async function robot(o: Scene): Promise<Told> {
  const s = await Sim.make({ markets: [one()], seed: 3 }), world = () => s.clock.t, now = o.now?.(world) ?? world, log: string[] = [], taken: number[] = [];
  const payer = Keypair.generate(), feed = Keypair.generate().publicKey, set = setAccount({ keys: [{ key: payer.publicKey }] });
  const policy = loadPolicy({ market: "A", feed: feed.toBase58(), class: "longtail", unitExp: -6, maxSpreadBps: 200, minSources: 2, moveBps: 40, heartbeatSec: 8, sources: [{ kind: "fixed", price: 1, maxAgeSec: 10 }, { kind: "fixed", price: 2, maxAgeSec: 10 }] }), live = feedAccount({ policyHash: policy.hash });
  type View = { slot: number; sec: number; data: Buffer }; let stood: View | undefined;
  const node = (i: number): PusherConn => {
    const view = (): View => { const late = s.s > 100, v = { slot: s.slot, sec: s.clock.t / 1_000, data: live.data }; if (late && i === 0 && o.first === "refuses") throw new Error("503"); return late && (o.chain || (i === 0 && o.first === "stands")) ? (stood ??= { ...v, data: Buffer.from(live.data) }) : v; };
    return {
      async getMultipleAccountsInfoAndContext(keys) { const v = view(); return { context: { slot: v.slot }, value: keys.map((k) => (k.equals(SYSVAR_CLOCK_PUBKEY) ? clockAccount(v.sec) : k.equals(SET) ? set : { ...live, data: v.data })) }; },
      async getBalance() { view(); return 2e9; }, async getSignatureStatuses(x) { view(); return { value: x.map(() => null) }; },
      async getLatestBlockhash() { const b = Buffer.alloc(32, 1); b.writeUInt32LE(view().slot, 0); return { blockhash: new PublicKey(b).toBase58(), lastValidBlockHeight: 9 }; },
      async sendRawTransaction(raw) {
        view(); const m = VersionedTransaction.deserialize(raw).message, d = Buffer.from(m.compiledInstructions[0]!.data), made = new PublicKey(m.recentBlockhash).toBuffer().readUInt32LE(0), t = Number(d.readBigUInt64LE(56)), sec = s.clock.t / 1_000;
        if (!(o.chain && s.s > 100) && s.slot - made <= 150 && t <= sec + 10 && sec - t <= 30 && t >= Number(live.data.readBigUInt64LE(136))) { taken.push(s.s); d.copy(live.data, 120, 40, 64); live.data.writeBigUInt64LE(BigInt(s.slot + 1), 144); live.data.writeUInt32LE(1, 152); }
        return "s".repeat(88);
      },
    };
  };
  (s as unknown as { make: unknown }).make = (env: Parameters<typeof createPrices>[0], cfg: Parameters<typeof createPrices>[1]) => createPrices({ ...env, now }, { ...cfg, rooms: false });
  try {
    s.start(); const ring = new EndpointRing(["a", "b"], "g", async () => "g", (u) => node(u === "a" ? 0 : 1), (l) => log.push(l));
    const p = new PushFeedPusher({ conn: ring, programId: PROG, set: SET, payer, policies: [policy], prices: s.impl as unknown as Prices, live: true, log: (l) => log.push(l), now, landWaitMs: 5_000 }); await p.init();
    s.every(10, () => void p.tick(), 30); await s.run(700); let gap = 0, was = 100; for (const t of [...taken.filter((x) => x > 100), 700]) { gap = Math.max(gap, t - was); was = t; }
    return { taken: taken.length, gap: Math.round(gap), endpoint: ring.index, switches: log.filter((l) => l.startsWith("PFP RPC switch")).length, log };
  } finally { s.close(); }
}
