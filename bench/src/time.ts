/**
 * Time that jumps. The keeper under test calls setTimeout, Date.now and performance.now as always; here they belong to one list of events, and the next event comes as soon as nobody has anything left to do.
 * An hour of the chain takes as long as the computing in it. What the keeper computes takes no time of the chain (`busyMs` says how much it was).
 */
type Ev = { t: number; n: number; f: () => void; off?: boolean };
const realImmediate = globalThis.setImmediate, realPerf = performance.now.bind(performance);
export class Time {
  now: number; busyMs = 0; private n = 0; private readonly heap: Ev[] = []; private readonly t0: number;
  constructor(start = 1_800_000_000_000) { this.now = this.t0 = start; }
  private up(i: number) { const h = this.heap, e = h[i]; while (i > 0) { const p = (i - 1) >> 1; if (h[p].t < e.t || (h[p].t === e.t && h[p].n < e.n)) break; h[i] = h[p]; i = p; } h[i] = e; }
  private pop(): Ev | undefined {
    const h = this.heap, top = h[0], e = h.pop(); if (!top || !h.length) return top; let i = 0; for (;;) { let c = 2 * i + 1; if (c >= h.length) break; if (c + 1 < h.length && (h[c + 1].t < h[c].t || (h[c + 1].t === h[c].t && h[c + 1].n < h[c].n))) c++; if (e!.t < h[c].t || (e!.t === h[c].t && e!.n < h[c].n)) break; h[i] = h[c]; i = c; } h[i] = e!; return top;
  }
  at(t: number, f: () => void): Ev { const e = { t: Math.max(t, this.now), n: this.n++, f }; this.heap.push(e); this.up(this.heap.length - 1); return e; }
  sleep(ms: number): Promise<void> { return new Promise((r) => this.at(this.now + ms, r)); }
  /** puts itself in the place of the clock and the timers of this process */
  install(): void {
    const g = globalThis as any, mk = (e: Ev) => { const h: any = { e, unref: () => h, ref: () => h, hasRef: () => false, refresh: () => h, [Symbol.toPrimitive]: () => e.n }; return h; };
    g.setTimeout = (f: any, ms = 0, ...a: any[]) => mk(this.at(this.now + Math.max(1, Number(ms) || 0), () => f(...a))); g.clearTimeout = (h: any) => { if (h?.e) h.e.off = true; };
    g.setInterval = (f: any, ms = 0, ...a: any[]) => { const h = mk({ t: 0, n: -1, f }); const go = () => { h.e = this.at(this.now + Math.max(1, ms), () => { f(...a); if (!h.e.off) go(); }); }; go(); return h; }; g.clearInterval = g.clearTimeout;
    Date.now = () => Math.floor(this.now); performance.now = () => this.now - this.t0;
  }
  /** goes on until `done` (asked after every event) */
  async run(done: () => boolean): Promise<void> {
    for (;;) { const t = realPerf(); await new Promise<void>((r) => realImmediate(r)); this.busyMs += realPerf() - t; if (done()) return; let e = this.pop(); while (e?.off) e = this.pop(); if (!e) throw new Error("nobody has anything left to do"); if (e.t > this.now) this.now = e.t; e.f(); }
  }
}
export const wall = realPerf;
/** the same numbers for the same seed */
export function rng(seed: number | string): () => number { let a = 2166136261; for (const c of String(seed)) a = Math.imul(a ^ c.charCodeAt(0), 16777619); return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
