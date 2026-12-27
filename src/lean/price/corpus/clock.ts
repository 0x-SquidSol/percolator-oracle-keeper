/**
 * Virtual time. Date, performance.now, setTimeout, setInterval and AbortSignal.timeout of the process run on it, so no code under test can get at the real clock.
 */
const Real = { Date, setImmediate: globalThis.setImmediate };
interface Timer { at: number; seq: number; fn: () => void; every?: number; dead?: boolean }

export class Clock {
  t: number;
  private seq = 0;
  private heap: Timer[] = [];
  private byId = new Map<number, Timer>();
  constructor(start = Real.Date.UTC(2026, 11, 26, 12)) { this.t = start; }

  private push(x: Timer) {
    const h = this.heap; h.push(x);
    for (let i = h.length - 1; i > 0;) { const p = (i - 1) >> 1; if (before(h[p]!, h[i]!)) break; [h[p], h[i]] = [h[i]!, h[p]!]; i = p; }
  }
  private pop(): Timer {
    const h = this.heap, top = h[0]!, last = h.pop()!;
    if (h.length) {
      h[0] = last;
      for (let i = 0; ;) { let m = i; const l = 2 * i + 1, r = l + 1; if (l < h.length && before(h[l]!, h[m]!)) m = l; if (r < h.length && before(h[r]!, h[m]!)) m = r; if (m === i) break; [h[m], h[i]] = [h[i]!, h[m]!]; i = m; }
    }
    return top;
  }
  timer(fn: () => void, ms: number, every?: number): number {
    const x: Timer = { at: this.t + Math.max(0, Number(ms) || 0), seq: ++this.seq, fn, ...(every !== undefined ? { every: Math.max(1, every) } : {}) };
    this.byId.set(x.seq, x); this.push(x); return x.seq;
  }
  clear(id: unknown) { const n = Number(id), x = this.byId.get(n); if (x) { x.dead = true; this.byId.delete(n); } }
  sleep(ms: number): Promise<void> { return new Promise((r) => { this.timer(r, ms); }); }
  /** runs every timer up to `until`; the promise chains that each one wakes are run to their end before the next */
  async run(until: number): Promise<void> {
    await drain();
    while (this.heap.length && this.heap[0]!.at <= until) {
      const x = this.pop();
      if (x.dead) continue;
      this.t = Math.max(this.t, x.at);
      if (x.every !== undefined) { x.at = this.t + x.every; this.push(x); } else this.byId.delete(x.seq);
      x.fn();
      await drain();
    }
    this.t = Math.max(this.t, until);
  }
  /** forget every timer (a scenario is over) */
  reset() { this.heap = []; this.byId.clear(); }
}
const before = (a: Timer, b: Timer) => a.at < b.at || (a.at === b.at && a.seq < b.seq);
const drain = () => new Promise<void>((r) => Real.setImmediate(r));

let current: Clock | undefined;
let installed = false;
/** makes `c` the clock of the whole process */
export function install(c: Clock): void {
  current?.reset();
  current = c;
  if (installed) return;
  installed = true;
  const now = () => current!.t;
  class VDate extends Real.Date {
    constructor(...a: unknown[]) { if (a.length === 0) super(now()); else super(...(a as [number])); }
    static override now() { return now(); }
  }
  const handle = (id: number) => ({ id, unref() { return this; }, ref() { return this; }, hasRef: () => true, refresh() { return this; }, [Symbol.toPrimitive]: () => id });
  const idOf = (h: unknown) => (h && typeof h === "object" ? (h as { id: number }).id : h);
  const g = globalThis as Record<string, unknown>;
  g.Date = VDate;
  g.setTimeout = (fn: (...a: unknown[]) => void, ms: number, ...a: unknown[]) => handle(current!.timer(() => fn(...a), ms));
  g.setInterval = (fn: (...a: unknown[]) => void, ms: number, ...a: unknown[]) => handle(current!.timer(() => fn(...a), ms, ms));
  g.clearTimeout = g.clearInterval = (h: unknown) => current!.clear(idOf(h));
  const t0 = current.t;
  Object.defineProperty(performance, "now", { configurable: true, value: () => current!.t - t0 });
  AbortSignal.timeout = (ms: number) => { const a = new AbortController(); current!.timer(() => a.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), ms); return a.signal; };
}
