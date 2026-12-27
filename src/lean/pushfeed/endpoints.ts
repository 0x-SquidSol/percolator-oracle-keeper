/** RPC endpoints with the genesis fail-closed rule of lean-pyth-pusher.ts: every endpoint (primary and fallbacks, at start and before each switch) must report the expected devnet genesis; mainnet is refused outright. */
import { Said } from "./log.ts";
import { Connection, SYSVAR_CLOCK_PUBKEY, type AccountInfo, type Commitment, type PublicKey, type SignatureStatus } from "@solana/web3.js";
import { GENESIS_HASH } from "../../rpc-failover.ts";

export interface PusherConn {
  getMultipleAccountsInfoAndContext(keys: PublicKey[], commitment?: Commitment): Promise<{ context: { slot: number }; value: (AccountInfo<Buffer> | null)[] }>;
  getBalance(k: PublicKey, commitment?: Commitment): Promise<number>;
  /** `slot`: the slot the node answered at (EndpointRing adds it) */
  getLatestBlockhash(commitment?: Commitment): Promise<{ blockhash: string; lastValidBlockHeight: number; slot?: number }>;
  getLatestBlockhashAndContext?(commitment?: Commitment): Promise<{ context: { slot: number }; value: { blockhash: string; lastValidBlockHeight: number } }>;
  sendRawTransaction(raw: Buffer | Uint8Array, o?: { skipPreflight?: boolean; maxRetries?: number }): Promise<string>;
  getSignatureStatuses(sigs: string[]): Promise<{ value: (SignatureStatus | null)[] }>;
  /** the node that answers seems to be behind: it named this slot. Is another one further on? (EndpointRing) */
  behind?(slot: number): Promise<void>;
}
/** a node so many slots behind another one is left for it: about 10 s, a third of the age that the program takes a price at */
export const FAR_SLOTS = 30;
/** and that is looked at so often at most: a wrong clock of our own, or a chain that stands, is no fault of the node and may last */
export const COMPARE_MS = 30_000;
export const MAINNET_GENESIS = GENESIS_HASH.mainnet, DEVNET_GENESIS = GENESIS_HASH.devnet;

/** the genesis hash this run must see: devnet unless overridden (a local validator); mainnet is never accepted */
export function expectedGenesis(override?: string): string {
  const g = (override ?? "").trim() || DEVNET_GENESIS;
  if (g === MAINNET_GENESIS) throw new Said("refusing to run on mainnet");
  return g;
}

export class EndpointRing implements PusherConn {
  private i = 0; private fails = 0; private conns: PusherConn[]; private comparedAt = -Infinity;
  constructor(private urls: string[], private expected: string, private getGenesis: (url: string) => Promise<string>, private make: (url: string) => PusherConn = (u) => new Connection(u, { commitment: "confirmed", disableRetryOnRateLimit: true }), private log: (l: string) => void = () => {}, private sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)), private compareMs = COMPARE_MS) {
    if (!urls.length) throw new Said("no rpc endpoint");
    this.conns = urls.map((u) => this.make(u));
  }
  /** a wrong genesis is final; an unreachable / rate-limited endpoint is retried `attempts` times (free RPCs answer 429 when several pushers start together) */
  private async genesisOk(i: number, attempts = 1): Promise<boolean> {
    for (let a = 1; ; a++) {
      try { return (await this.getGenesis(this.urls[i]!)) === this.expected; } catch { if (a >= attempts) return false; await this.sleep(500 * 2 ** (a - 1)); }
    }
  }
  /** every endpoint must report the expected genesis (fail closed) */
  async verifyAll(): Promise<void> {
    for (let i = 0; i < this.urls.length; i++) if (!(await this.genesisOk(i, 6))) throw new Said(`refusing to run: rpc endpoint #${i} does not report the expected devnet genesis (or is unreachable)`);
  }
  get index() { return this.i; }
  private async call<T>(f: (c: PusherConn) => Promise<T>): Promise<T> {
    try { const r = await f(this.conns[this.i]!); this.fails = 0; return r; }
    catch (e) {
      this.fails++;
      if (this.fails >= 2 && this.urls.length > 1) {
        const next = (this.i + 1) % this.urls.length;
        if (await this.genesisOk(next)) { this.i = next; this.fails = 0; this.log(`PFP RPC switch endpoint=#${next}`); } else this.log(`PFP RPC no-switch endpoint=#${next} (does not report the devnet genesis, or unreachable)`);
      }
      throw e;
    }
  }
  /** A node that has stopped following the chain answers every call, so no call fails. Only another node can tell it from a chain that stands or a clock of ours that is wrong: the first one that is further on takes over */
  async behind(slot: number): Promise<void> {
    const t = performance.now(), from = this.i; if (this.urls.length < 2 || t - this.comparedAt < this.compareMs) return; this.comparedAt = t;
    for (let k = 1; k < this.urls.length; k++) {
      const next = (from + k) % this.urls.length; let at = 0; try { at = (await this.conns[next]!.getMultipleAccountsInfoAndContext([SYSVAR_CLOCK_PUBKEY], "confirmed")).context.slot; } catch { continue; }
      if (at - slot < FAR_SLOTS || !(await this.genesisOk(next))) continue;
      if (this.i === from) { this.i = next; this.fails = 0; this.log(`PFP RPC switch endpoint=#${next} (#${from} is ${at - slot} slots behind it)`); } return;
    }
  }
  getMultipleAccountsInfoAndContext(k: PublicKey[], c?: Commitment) { return this.call((x) => x.getMultipleAccountsInfoAndContext(k, c)); }
  getBalance(k: PublicKey, c?: Commitment) { return this.call((x) => x.getBalance(k, c)); }
  getLatestBlockhash(c?: Commitment) { return this.call(async (x) => { if (!x.getLatestBlockhashAndContext) return x.getLatestBlockhash(c); const r = await x.getLatestBlockhashAndContext(c); return { ...r.value, slot: r.context.slot }; }); }
  sendRawTransaction(raw: Buffer | Uint8Array, o?: { skipPreflight?: boolean; maxRetries?: number }) { return this.call((x) => x.sendRawTransaction(raw, o)); }
  getSignatureStatuses(s: string[]) { return this.call((x) => x.getSignatureStatuses(s)); }
  /** the current endpoint as a web3.js Connection-like for the LUT helper */
  current(): PusherConn { return this.conns[this.i]!; }
}
