/**
 * saver/nodes.ts — asks nodes. The first of the list is the worker's own (lanes.ts): what is so is only asked of that one. Where the answer does not have to be believed (a transaction, a blockhash) the others are asked after it. Lists are for the own node too: one that lies would have the others make them all day.
 * There is no budget and no memory of what a node refused: a request that fails, stays silent or gives an answer that is not good is asked again, with a growing pause after each round.
 * The first good answer counts. When none is good before the time is up, the last of the others is given back, or the last error is thrown.
 */
import type { Connection } from "@solana/web3.js";

export interface Clock { now(): number; sleep(ms: number): Promise<void> }
export const realClock: Clock = { now: () => performance.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

/** a node that says nothing for so long: the next one is asked too */ const SILENT_MS = 1_200;
/** pause before the same nodes are asked once more; it doubles, up to MOST_PAUSE_MS */ const PAUSE_MS = 250, MOST_PAUSE_MS = 1_000;

export class Nodes {
  /** requests made, by method */ readonly calls: Record<string, number> = {}; asked = 0;
  constructor(readonly list: readonly Connection[], readonly clock: Clock) { if (!list.length) throw new Error("no node"); }

  ask<T>(method: string, f: (c: Connection) => Promise<T>, o: { /** give up after */ ms: number; good?: (x: T) => boolean; /** errors after which it is not asked again */ no?: (e: unknown) => boolean; /** any node will do; begin so many after our own */ skip?: number }): Promise<T> {
    const { clock } = this, list = o.skip === undefined ? this.list.slice(0, 1) : this.list, end = clock.now() + o.ms; let n = 0, done = false, over = false, spare: { x: T } | null = null, last: unknown = new Error(`${method}: no answer within ${o.ms} ms`);
    return new Promise<T>((yes, no) => {
      const finish = () => { if (done || !over) return; done = true; if (spare) yes(spare.x); else no(last); };
      void clock.sleep(o.ms).then(() => { over = true; finish(); });
      const go = (): void => {
        if (done || over) return; const i = ((o.skip ?? 0) + n) % list.length; n++; this.asked++; this.calls[method] = (this.calls[method] ?? 0) + 1;
        let moved = false; const next = (): void => { if (moved || done) return; moved = true; const pause = n % list.length ? 0 : Math.min(MOST_PAUSE_MS, PAUSE_MS * 2 ** (n / list.length - 1)); if (!pause) go(); else if (clock.now() + pause < end) void clock.sleep(pause).then(go); };
        Promise.resolve().then(() => f(list[i])).then((x) => { if (done) return; if (o.good && !o.good(x)) { spare = { x }; next(); return; } done = true; yes(x); }, (e) => { last = e; if (!o.no?.(e)) next(); else if (!done) { done = true; no(e); } });
        void clock.sleep(SILENT_MS).then(next);
      };
      go();
    });
  }
}
