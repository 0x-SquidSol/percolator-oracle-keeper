/** Test helpers: build on-chain PushFeed set / feed account bytes that parseSet / parseFeed read back. */
import { Keypair, PublicKey, type AccountInfo } from "@solana/web3.js";
import { FEED_SIZE, SET_SIZE } from "./client.ts";
import { V2_SIZE, PFR2 } from "./feed.ts";
import type { Prices } from "../price/index.ts";

export const PROG = Keypair.generate().publicKey, SET = Keypair.generate().publicKey;
export function setAccount(o: { keys: { key: PublicKey; live?: boolean; activeFrom?: bigint; gen?: number }[]; confCapBps?: bigint; maxAgeSecs?: bigint }): AccountInfo<Buffer> {
  const b = Buffer.alloc(SET_SIZE);
  b[5] = o.keys.filter((k) => k.live !== false).length;
  const u64 = (off: number, v: bigint) => b.writeBigUInt64LE(v, off);
  u64(8, 2n); u64(16, 75n); u64(24, o.maxAgeSecs ?? 30n); u64(32, 10n); u64(40, 50n); u64(48, o.confCapBps ?? 50n);
  o.keys.forEach((k, i) => { const off = 200 + 48 * i; k.key.toBuffer().copy(b, off); b.writeBigUInt64LE(k.activeFrom ?? 0n, off + 32); b.writeUInt32LE(k.gen ?? 1, off + 40); b[off + 44] = k.live === false ? 0 : 1; });
  return { data: b, owner: PROG, lamports: 1, executable: false };
}
export interface FeedOpts { /** the layout without a limit in the program */ v1?: boolean; /** prices agreed on so far */ aggCount?: bigint; policyHash: Buffer; unitExp?: number; set?: PublicKey; paused?: boolean; price?: bigint; publishSlot?: bigint; pendingKind?: number; pendingPolicy?: Buffer; post?: { idx: number; price: bigint; pubTime: bigint; postSlot: bigint; gen: number } }
export function feedAccount(o: FeedOpts): AccountInfo<Buffer> {
  const b = Buffer.alloc(o.v1 ? FEED_SIZE : V2_SIZE); if (!o.v1) { b.writeUInt32LE(PFR2, 0); b.writeUInt32LE(0x41444650, 32); }
  b.writeBigUInt64LE(o.price ?? 0n, 8); b.writeBigUInt64LE(o.aggCount ?? 0n, 112); b.writeBigUInt64LE(o.publishSlot ?? 0n, 24);
  b[37] = o.paused ? 1 : 0; b.writeInt8(o.unitExp ?? -6, 38); (o.set ?? SET).toBuffer().copy(b, 40); o.policyHash.copy(b, 72);
  if (o.post) { const off = 120 + 40 * o.post.idx; b.writeBigUInt64LE(o.post.price, off); b.writeBigUInt64LE(o.post.pubTime, off + 16); b.writeBigUInt64LE(o.post.postSlot, off + 24); b.writeUInt32LE(o.post.gen, off + 32); }
  if (o.pendingKind) { b[440] = o.pendingKind; (o.pendingPolicy ?? Buffer.alloc(32, 9)).copy(b, 464); }
  return { data: b, owner: PROG, lamports: 1, executable: false };
}


/** what the package says of a market: `at` ms, the mean `px` and the range of the looks */
export interface Mean { px: number; at: number; low?: number; high?: number }
export const pricesOf = (f: (market: string) => Mean | undefined, first: (market: string) => Mean | undefined = () => undefined): Pick<Prices, "mean" | "last" | "health"> => ({
  mean: (m) => { const x = f(m); return x && { slot: 1, low: x.px, high: x.px, ...x }; }, last: (m) => { const x = first(m); return x && { at: x.at, slot: 1, px: x.px, long: x.px, short: x.px }; }, health: () => "{}",
});
export function clockAccount(sec: number): AccountInfo<Buffer> { const data = Buffer.alloc(40); data.writeBigInt64LE(BigInt(Math.floor(sec)), 32); return { data, owner: PROG, lamports: 1, executable: false }; }
