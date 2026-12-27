/**
 * saver/lanes.ts — one worker for each node, and nothing between them. Each sees what its own node shows, at its own pace, and sends what follows from that, first through its own node, then through the others. So no node has to be believed, compared or
 * outvoted: one good node is enough, whatever the others say. What a wrong picture asks for the programs refuse; it costs a request, at worst a fee. Several who see the same thing send it several times: only one of them can land with an effect.
 *
 * A worker whose node shows nothing newer for a minute is replaced by a new one that remembers nothing. `inTurn`: a single worker, whose successor takes the next node (the helper: what it does can wait, and should not be done twice).
 */
import type { Connection } from "@solana/web3.js";
import { Nodes, type Clock } from "./nodes.js";

const STUCK_MS = 60_000, LOOK_MS = 1_000;
export interface Worker { run(stop: AbortSignal): Promise<void>; /** for so long its node has shown nothing newer */ readonly stuckMs: number }

export class Lanes<T extends Worker> {
  /** the workers of now; [i] listens to node i, a single one to node `at` */ readonly is: T[]; at = 0; private readonly each: AbortController[] = [];
  constructor(private readonly o: { nodes: readonly Connection[]; clock: Clock; make: (nodes: Nodes, node: number) => T; inTurn?: boolean; log: (l: string) => void }) { this.is = (o.inTurn ? [0] : o.nodes.map((_, i) => i)).map((i) => this.fresh(i)); }
  private fresh(i: number): T { const { nodes, clock, make } = this.o; return make(new Nodes([...nodes.slice(i), ...nodes.slice(0, i)], clock), i); }
  async run(stop: AbortSignal): Promise<void> {
    stop.addEventListener("abort", () => { for (const x of this.each) x.abort(); });
    await Promise.all(this.is.map(async (_, i) => { for (;;) {
      const end = (this.each[i] = new AbortController()), done = this.is[i].run(end.signal); while (!stop.aborted && this.is[i].stuckMs <= STUCK_MS) await this.o.clock.sleep(LOOK_MS); if (stop.aborted) return done;
      end.abort(); const n = this.o.inTurn ? this.at : i; if (this.o.inTurn) this.at = (n + 1) % this.o.nodes.length; this.o.log(`node ${n + 1} has shown nothing newer for a minute: begun anew${this.at !== n && this.o.inTurn ? ` with node ${this.at + 1}` : ""}`); this.is[i] = this.fresh(this.o.inTurn ? this.at : i);
    } }));
  }
}
