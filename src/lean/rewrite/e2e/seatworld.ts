/** The PushWorld with pools whose positions sit in seats and are opened by priced orders, as in the public launch. Needs a risk_controller.so that knows them (pools of version 8). */
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import * as ord from "../vendor/companions/orders.js";
import { PushWorld } from "./pushworld.js";
import { FR, RC, U, core, type Launched, type Trader } from "./world.js";

export interface Pool { l: Launched; cfg: PublicKey; lp: Trader; keys: ord.Pool }
/** `pfl` = the portfolio that the seat owns */
export interface Seat extends Trader { seat: PublicKey; pool: Pool }

export class SeatWorld extends PushWorld {
  constructor(other: Record<string, string> = {}) { super(other, true); }
  pool(l: Launched, money: bigint, dials: Partial<RC.Dials> = {}): Pool {
    const { cfg, lp } = this.controller(l, money, { lLaunch: 500n, lev: [500n, 500n, 500n], ...dials }), P = this.ids; return { l, cfg, lp, keys: { program: P.risk_controller, cfg, percolator: P.percolator, dex: this.dex.publicKey, market: l.market, lpPortfolio: lp.pfl, rcPda: RC.deriveRcPda(P.risk_controller, cfg)[0] } };
  }
  /** version of a pool: 8 = seats */
  version(p: Pool): number { return this.get(p.cfg)!.data[7]; }
  sit(pool: Pool, money: bigint): Seat {
    const kp = Keypair.generate(), p = Keypair.generate(), k = pool.keys, wallet = kp.publicKey; this.set(wallet, Buffer.alloc(0), SystemProgram.programId, 1_000_000_000);
    this.must([...ord.prepareSeatIxs(k, { wallet, payer: this.admin.publicKey, lamports: core.rentExempt(ord.SEAT_SIZE) }), core.createProgramAccount({ payer: this.admin.publicKey, account: p.publicKey, programId: this.ids.percolator, space: core.PORTFOLIO_SIZE }), ord.openSeat(k, { wallet, portfolio: p.publicKey }), ord.seatRecord(k, { payer: this.admin.publicKey, portfolio: p.publicKey })], [kp, p]);
    if (money > 0n) this.deposit(p.publicKey, money); return { kp, pfl: p.publicKey, seat: ord.deriveSeat(k.program, k.cfg, wallet)[0], pool };
  }
  /** the trader signs, two price servers put their price beside it and send */
  fill(s: Seat, buys: boolean, qty: bigint, reduceOnly = false, price = s.pool.l.feed.price) {
    const k = s.pool.keys, f = ord.seatFields(k.program, this.get(s.seat)!), at = BigInt(this.slot), two = this.pushers.slice(0, 2), fresh = [s.pfl, k.lpPortfolio].filter((x) => this.P(x).legs.length).map((x) => ord.fresh(k, x));
    return this.send([ord.signOrderIx(s.kp, { seat: s.seat, seq: f.seq, qty, worst: buys ? ord.MAX_PRICE : 1n, buys, reduceOnly, madeSlot: at, lastSlot: at + 15n }), ...fresh,
      ord.fastFill(k, { seat: s.seat, portfolio: s.pfl, relayCfg: s.pool.l.relay, relayRoot: FR.deriveRelayRoot(this.ids.feed_relay)[0], pusherSet: this.pushSet.publicKey, source: s.pool.l.feed.key, quotes: two.map((x, i) => ({ keyIdx: i, key: x.publicKey, price })), capUsd: 1_000_000n * U, seenSlot: at, time: Number(this.unix) })], two);
  }
}
