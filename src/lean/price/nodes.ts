/**
 * The three providers. Everything they say goes through here, and nothing of it but numbers and account bytes goes on: a text of theirs may quote the key that it was asked with, so an error is a code.
 */
export interface Env {
  now(): number; sleep(ms: number): Promise<void>; fetch: typeof fetch; log(line: string): void;
  /** the only disk; a restart may find it empty */ store: { get(): string | undefined; set(v: string): void };
}
export interface ProviderCfg { url: string; headers?: Record<string, string>; /** accounts in a call; 100 when left out */ maxAccounts?: number; /** calls that this process may make, whoever waits; no limit when left out */ callsPerSecond?: number }
export interface Account { owner: string; data: Buffer }
/** one answer: the slot of the state, and the accounts in it (null = not there) */
export interface Picture { slot: number; at: Map<string, Account | null> }

/** a call that has no answer by then has none */
const CALL_MS = 1_500;
/** after "too many calls" a provider is left alone for as long as it says, but for no less and no more than this: api.mainnet-beta says 10 s, and stays shut for whoever asks it in them (26 Dec 2026) */
export const REST_MS = 700, MOST_REST_MS = 10_000;
/** unused calls are kept, but no more than these */
export const BURST = 3;
/** the most text that is read for an account (the largest that is asked for has 10,240 bytes, in base64 and with its frame), and for what is around them */
const ACCOUNT_CHARS = 16_000, FRAME_CHARS = 1_000;

class Refused extends Error { constructor(readonly code: number, readonly restMs = 0) { super(`code ${code}`); } }
/** the text of an answer, unpacked no further than it may be long: a small packed one can be of any size */
async function text(r: Response, most: number): Promise<string> {
  const from = r.body?.getReader(), parts: Uint8Array[] = []; let n = 0;
  for (;;) { const x = await from?.read(); if (!x || x.done) return Buffer.concat(parts).toString("utf8"); n += x.value.length; if (n > most) throw new Refused(3); parts.push(x.value); }
}

export class Node {
  ok = 0; failed = 0; /** of the last failure: the HTTP status, the number of a JSON-RPC error, 1 = no answer in time, 2 = not an answer, 3 = too long */ code = 0;
  private restUntil = -Infinity; private left = 0; private filledAt: number; private full = false;
  /** (it starts with none kept and asks only when they are all there: a process that starts again and again makes no more calls than one that runs) */
  constructor(readonly name: string, private env: Env, private cfg: ProviderCfg) { this.filledAt = env.now(); }
  get most(): number { return this.cfg.maxAccounts ?? 100; }
  get limited(): boolean { return this.cfg.callsPerSecond !== undefined; }
  /** may it be asked `n` times now? Whoever asks looks here first: the limit holds for orders too */
  may(n = 1): boolean {
    const t = this.env.now(), rate = this.cfg.callsPerSecond; if (t < this.restUntil) return false; if (rate === undefined) return true;
    this.left = Math.min(BURST, this.left + (Math.max(0, t - this.filledAt) / 1_000) * rate); this.filledAt = t; this.full ||= this.left >= BURST; return this.full && this.left >= n;
  }

  private async call(method: string, params: unknown[], most: number): Promise<unknown> {
    const { env, cfg } = this, stop = new AbortController(); this.left--;
    try {
      const ask = (async () => {
        const r = await env.fetch(cfg.url, { method: "POST", headers: { "content-type": "application/json", ...cfg.headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: stop.signal });
        if (!r.ok) throw new Refused(r.status, 1_000 * (Number(r.headers.get("retry-after")) || 0));
        const j = JSON.parse(await text(r, most)) as { result?: unknown; error?: { code?: unknown } } | null;
        if (j?.error) throw new Refused(Number.isSafeInteger(j.error.code) ? (j.error.code as number) : 2);
        return j?.result;
      })();
      const got = await Promise.race([ask, env.sleep(CALL_MS).then(() => { throw new Refused(1); })]);
      this.ok++; return got;
    } catch (e) {
      stop.abort(); // nothing more of it is read
      this.failed++; this.code = e instanceof Refused ? e.code : 2; if (this.code === 429) this.restUntil = env.now() + Math.min(MOST_REST_MS, Math.max(REST_MS, e instanceof Refused ? e.restMs : 0));
      throw new Refused(this.code);
    }
  }

  /** the newest slot that it knows of */
  async slot(): Promise<number> { const s = await this.call("getSlot", [{ commitment: "processed" }], FRAME_CHARS); return isSlot(s) ? s : this.bad(); }

  /** these accounts, all of one moment */
  async picture(keys: string[]): Promise<Picture> {
    const r = (await this.call("getMultipleAccounts", [keys, { encoding: "base64", commitment: "confirmed" }], FRAME_CHARS + keys.length * ACCOUNT_CHARS)) as { context?: { slot?: unknown }; value?: unknown } | undefined;
    const slot = r?.context?.slot, v = r?.value; if (!isSlot(slot) || !Array.isArray(v) || v.length !== keys.length) return this.bad();
    return { slot, at: new Map(keys.map((k, i) => { const a = v[i]; if (a === null) return [k, null]; if (typeof a?.owner !== "string" || typeof a?.data?.[0] !== "string") return this.bad(); return [k, { owner: a.owner, data: Buffer.from(a.data[0], "base64") }]; })) };
  }
  private bad(): never { this.failed++; this.code = 2; throw new Refused(2); }
}
const isSlot = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) > 0;
