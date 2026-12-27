/** rewrite/answers.ts — what an account or an error of a node says. Pure */
import { PublicKey } from "@solana/web3.js";
import { errText } from "./core.js";
import { FEED_SIZE, parseFeed } from "./vendor/companions/pushfeed.js";
import { parsePriceUpdateV2 } from "../vendor/percolator-cli/lean/pyth.js";

export interface Acct { data: Buffer; owner: PublicKey; lamports: number; slot: number }
export const CLOCK = new PublicKey("SysvarC1ock11111111111111111111111111111111");
/** what a refused transaction says: the instruction that failed (without the compute-limit one, -1 = unknown) and its custom error */
export type Fired = { ok: true; sig: string; logs?: string[]; slot?: number } | { ok: false; refused: boolean; index: number; code: number | null; why: string; logs: string[] };
/** does this error say that the PROGRAM refused (and not that the node or the way to it failed)? */
export function refusal(e: unknown): Extract<Fired, { ok: false }> {
  const o = e as { logs?: unknown; message?: unknown } | null, logs = Array.isArray(o?.logs) ? o.logs.map(String) : [], text = typeof e === "string" ? e : [errText(e), ...logs].join("\n");
  const hex = /custom program error: 0x([0-9a-f]+)/i.exec(text), dec = /"Custom":\s*(\d+)/.exec(text), code = hex ? parseInt(hex[1], 16) : dec ? Number(dec[1]) : null;
  const at = /(?:Error processing Instruction |"InstructionError":\s*\[\s*)(\d+)/i.exec(text), known = code !== null || at !== null || /insufficient lamports|insufficient funds|InsufficientFundsFor(Rent|Fee)|Attempt to debit|AccountNotFound/i.test(text); // (that our key can not pay is nobody's fault in there)
  return { ok: false, refused: known, index: at ? Number(at[1]) - 1 : -1, code, why: errText(e).replace(/\s+/g, " ").slice(0, 200), logs };
}

/** the relay takes no price from further ahead than this */ const EARLY_S = 30n;
/** `ageS`: seconds, for a PushFeed slots. `limited`: only there, the price that the mark follows (at most 10 % a minute); `price` is then what the pushers say now */
export interface FeedPrice { price: bigint; ageS: bigint; limited?: bigint; /** how far the price may be off, same unit */ conf?: bigint; /** the slot it was agreed on (PushFeed) */ at?: bigint; /** how often the pushers have agreed, on the same price too */ aggCount?: bigint }
/** price of a feed account in 1e-6, or why there is none */
export function feedPrice(a: Acct | null | undefined, unix: bigint | null): FeedPrice | string {
  if (!a) return "the price account does not show"; if (unix === null) return "the clock does not show";
  try { const p = parsePriceUpdateV2(a.data.subarray(0, 134)); if (!p.full || p.priceE6 === null) return "the price account has no verified price"; if (p.publishTime > unix + EARLY_S) return `its feed price is from ${p.publishTime - unix} s ahead of the chain's clock: the program refuses it`; return { price: p.priceE6, ageS: unix - p.publishTime, ...(p.confE6 !== null ? { conf: p.confE6 } : {}) }; } catch { return "the price account is not a Pyth price"; }
}
/** The same of a PushFeed account. A pause clears the price: then there is none, as in the program. Its age counts to the slot of the answer, when that is at most LAG_SLOTS behind the newest one: a node that is late shows an old price, and the program
 *  has a newer one (the stops of a pool waited for nothing). The seconds since its newest post count too: slots do not pass while the chain stands still, and after that the program takes no price from before (ops 16, 22 and 23). The time is the one that the feed itself keeps of the last agreement (`aggTime`), as in the program: a pusher keeps only its last post, and one that brings no agreement takes the older one away */
export function pushPrice(a: Acct | null | undefined, slot: number, unix: bigint | null = null): FeedPrice | string {
  if (!a) return "the price account does not show"; if (a.data.length !== FEED_SIZE) return "the price account is not a PushFeed";
  const f = parseFeed(a.data); if (f.paused) return "its price feed is paused"; if (f.price === 0n || f.limPrice === 0n) return "its price feed has no price yet: two pushers have to agree";
  const now = BigInt(Math.max(a.slot, slot - LAG_SLOTS)), slots = now > f.publishSlot ? now - f.publishSlot : 0n, time = f.aggTime, secs = unix !== null && unix > time ? unix - time : 0n; return { price: f.price, limited: f.limPrice, ageS: secs > slots ? secs : slots, at: f.publishSlot, aggCount: f.aggCount };
}
const LAG_SLOTS = 40;
