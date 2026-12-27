/** The world with our PushFeed program: markets of tokens that have no Pyth feed. Three pushers post, two must agree. LEAN_ELF_OURS needs push_feed.so and the feed_relay.so and risk_controller.so that know it. */
import * as fs from "node:fs";
import * as path from "node:path";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import * as PF from "../vendor/companions/pushfeed.js";
import { FR, RC, World, U, core, missing, type Feed, type Launched, type Trader } from "./world.js";

const ELF = path.join(process.env.LEAN_ELF_OURS || (process.env.LEAN_REAL_PROGRAMS === "1" ? path.join(import.meta.dirname, "programs") : ""), "push_feed.so");
export const missingPush = missing || (!fs.existsSync(ELF) && `no ${ELF}`);
export const USER_TERMS = { imBps: 2_000n, mmBps: 1_000n, maxMoveBps: 90n, maxStaleness: 4_500n, tradeFeeBps: 10n, liqFeeBps: 50n, maxOi: 10_000n * U, fundingCfg: 0n };
export interface PushFeed extends Feed { push: true; /** what each pusher posts instead of `price` (null = silent) */ each?: (bigint | null)[] }

export class PushWorld extends World {
  readonly pfAdmin = Keypair.generate(); readonly pushers = [0, 1, 2].map(() => Keypair.generate()); readonly pushSet = Keypair.generate(); readonly policy = Buffer.alloc(32, 7);
  get pf(): PublicKey { return (this.ids as any).push_feed; }
  constructor(other: Record<string, string> = {}, closed = false) {
    super(other, closed); const id = Keypair.generate().publicKey; (this.ids as any).push_feed = id; (this as any).program(id, fs.readFileSync(ELF)); const guardian = Keypair.generate().publicKey;
    for (const k of [this.pfAdmin, ...this.pushers]) this.set(k.publicKey, Buffer.alloc(0), SystemProgram.programId, 10_000_000_000);
    this.must([PF.initRoot(id, { authority: this.admin.publicKey, admin: this.pfAdmin.publicKey, guardian, pauser0: Keypair.generate().publicKey, pauser1: Keypair.generate().publicKey, addDelaySlots: 216_000n })]);
    this.must([core.createProgramAccount({ payer: this.admin.publicKey, account: this.pushSet.publicKey, programId: id, space: PF.SET_SIZE }), PF.initSet(id, { set: this.pushSet.publicKey, admin: this.pfAdmin.publicKey, params: PF.DEFAULT_PARAMS, keys: this.pushers.map((k) => k.publicKey) })], [this.pushSet, this.pfAdmin]);
    this.must([FR.setPush(this.ids.feed_relay, { registrar: this.admin.publicKey, pushProg: id, pushSet: this.pushSet.publicKey })]);
  }
  override post(f: Feed, price: bigint): void {
    const p = f as PushFeed; if (!p.push) return super.post(f, price); f.price = price;
    this.pushers.forEach((k, i) => { const v = p.each ? p.each[i] : price; if (v !== null) this.must([PF.post(this.pf, { pusher: k.publicKey, set: this.pushSet.publicKey, keyIdx: i, entries: [{ feed: f.key, price: v, conf: 0n, pubTime: this.unix, policyTag: PF.policyTagOf(this.policy) }] })], [k]); });
  }
  pushFeed(name: string, price: bigint, capUsd = 20_000n * U): PushFeed {
    const k = Keypair.generate(), f: PushFeed = { name, key: k.publicKey, feedId: this.pushSet.publicKey.toBuffer(), bump: 0, idx: 0, price, live: true, push: true };
    this.must([core.createProgramAccount({ payer: this.admin.publicKey, account: k.publicKey, programId: this.pf, space: PF.FEED_SIZE }), PF.initFeed(this.pf, { feed: k.publicKey, set: this.pushSet.publicKey, admin: this.pfAdmin.publicKey, unitExp: -6, policyHash: this.policy, capUsd })], [k, this.pfAdmin]);
    this.post(f, price); this.feeds.push(f); return f;
  }
  /** (a pool for a market of a user has a spread of 1 % at least) */
  override controller(l: Launched, money: bigint, dials: Partial<RC.Dials> = {}) { return super.controller(l, money, { spreadBps: 100n, ...dials }); }
  launchUser(f: PushFeed, cfg?: PublicKey): Launched { return this.launch(f, { cfg, terms: USER_TERMS, guardian: this.admin.publicKey, relay: { ...FR.USER_MARKET.relay, minFundDt: 25n } }); }
  /** (closed dex) a pool of $1,000 that nobody trades with, once there is a price: the FeedRelay of c40 moves no mark of a market with positions that has none */
  pooled(...l: Launched[]): void { for (const x of l) this.controller(x, 1_000_000_000n, { lLaunch: 200n, lev: [300n, 400n, 500n] }); }
  feedOf(f: Feed) { return PF.parseFeed(this.get(f.key)!.data); }
  /** an order against the creator's pool, as the client sends it */
  order(l: Launched, rc: { cfg: PublicKey; lp: Trader }, t: Trader, buys: boolean, qty: bigint, check = true, reduceOnly = !check) {
    const m = this.M(l.market), held = core.marketsOf(this.P(t)), P = this.ids;
    return this.send([...(check ? [RC.feedCheck(P.risk_controller, { cfg: rc.cfg, market: l.market, relayCfg: l.relay, feed: l.feed.key })] : []),
      RC.trade(P.risk_controller, { cfg: rc.cfg, percolator: P.percolator, dex: this.dex.publicKey, market: l.market, marketId: m.marketId, lpPortfolio: rc.lp.pfl, rcPda: RC.deriveRcPda(P.risk_controller, rc.cfg)[0], takerPortfolio: t.pfl, takerOwner: t.kp.publicKey, takerBuys: buys, qty, limitPx: RC.NO_LIMIT, reduceOnly, held })], [t.kp]);
  }
  override manifest(o: Parameters<World["manifest"]>[0] = {}): any { const m = super.manifest(o); return { ...m, singletons: { ...m.singletons, pushSet: this.pushSet.publicKey.toBase58(), relayRegistrar: this.admin.publicKey.toBase58() } }; }
}
