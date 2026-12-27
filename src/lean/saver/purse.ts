/**
 * saver/purse.ts — the most that a worker pays above the lowest fee, whatever the reason: `day` lamports a day, and never more than half a day's worth at once.
 *
 * Why a limit, when a rule already says who is offered more: each such rule had a hole that a stranger with little money found (the reviews of 27 Dec: 47, 97 and 24 SOL a day). This one does not ask why.
 * Each half gets half of what comes in, and all of it while the other one is full. What it can cost: on a chain that takes nothing at the lowest fee, somebody who has emptied it before makes work wait. Such a chain empties it by itself too, by marks alone. So one half is kept for a seat or a position of a pool, and no mark may use it: all of it with REAL money or more in there, with less only an upper part as large as his part of that. It is the size of all positions in one transaction, so many small ones count like a large one: a single unit does not get at the rest.
 * It is taken before anything is sent and never given back: a node that says that it refused may have sent it all the same. It belongs to the node and not to the worker, so a worker that begins anew finds it as it was. A process that starts has the half that is kept, and nothing for marks.
 */
import type { Clock } from "./nodes.js";

/** money at stake from which on all of the half that is kept may be used, in millionths of a dollar; with a tenth of it only the uppermost tenth */ export const REAL = 100_000_000n;
const DAY_MS = 86_400_000;

export class Purse {
  private any = 0; private kept: number; private ms: number;
  constructor(private readonly day: number, private readonly clock: Pick<Clock, "now">) { this.kept = this.half; this.ms = clock.now(); }
  /** what fits into each half */ get half(): number { return this.day / 4; }
  /** what is in both now */ get left(): number {
    const t = this.clock.now(), half = this.half, more = Math.min(this.day, (Math.max(0, t - this.ms) * this.day) / DAY_MS) / 2, any = this.any + more, kept = this.kept + more; this.ms = t;
    this.any = Math.min(half, any + Math.max(0, kept - half)); this.kept = Math.min(half, kept + Math.max(0, any - half)); return this.any + this.kept;
  }
  /** takes `cost` out, if there is so much for work with so much at stake: first from what is for all */ take(cost: number, stake: bigint): boolean { if (cost > this.left - Math.min(this.kept, this.half * Math.max(0, 1 - Number(stake) / Number(REAL)))) return false; const n = Math.min(this.any, cost); this.any -= n; this.kept -= cost - n; return true; }
}
