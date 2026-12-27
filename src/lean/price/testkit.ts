/** Providers made for tests: real HTTP servers with made pools. The rest of the attacks are in corpus/. */
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { Keypair, PublicKey } from "@solana/web3.js";
import { SOL_MINT, SOL_USD_LEG, USDC_MINT } from "../pushfeed/user-policy.ts";
import { PROGRAMS } from "./pools.ts";

export type Made = Map<string, { owner: string; data: Buffer }>;
const K = () => Keypair.generate().publicKey, of = (n: number, f: (d: Buffer) => void): Buffer => { const d = Buffer.alloc(n); f(d); return d; }, put = (d: Buffer, k: PublicKey | string, o: number) => { new PublicKey(k).toBuffer().copy(d, o); };
export const SOL_USD = 200, TOKENS = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const coin = (mint: PublicKey | string, n: bigint) => ({ owner: TOKENS, data: of(165, (d) => { put(d, mint, 0); d.writeBigUInt64LE(n, 64); }) });
/** tokens of 6 decimals at `usd`, each in a PumpSwap pool with 1,000 SOL (SOL_USD each); `move` sets the price again, for one provider alone in the copy of the accounts that it has */
export function pumpPools(tokens: { mint: string; usd: number }[]) {
  const accounts: Made = new Map(), at: string[] = [], vaults: [string, string][] = [];
  accounts.set(PublicKey.findProgramAddressSync([Buffer.from("global_config")], new PublicKey(PROGRAMS.pumpswap!))[0].toBase58(), { owner: PROGRAMS.pumpswap!, data: of(200, (d) => Buffer.from([149, 8, 156, 202, 160, 252, 176, 217]).copy(d)) });
  accounts.set(SOL_USD_LEG.pool, { owner: PROGRAMS["orca-whirlpool"]!, data: of(653, (d) => { Buffer.from([63, 149, 209, 12, 225, 128, 99, 9]).copy(d); d.writeBigUInt64LE(10n ** 15n, 49); const q = BigInt(Math.round(Math.sqrt(SOL_USD / 1000) * 2 ** 64)); d.writeBigUInt64LE(q & (2n ** 64n - 1n), 65); d.writeBigUInt64LE(q >> 64n, 73); put(d, SOL_MINT, 101); put(d, K(), 133); put(d, USDC_MINT, 181); put(d, K(), 213); }) });
  const move = (i: number, usd: number, on = accounts) => { const { mint } = tokens[i]!, [va, vb] = vaults[i]!; on.set(va, coin(mint, BigInt(Math.round((1_000 * SOL_USD * 1e6) / usd)))); on.set(vb, coin(SOL_MINT, 10n ** 12n)); };
  tokens.forEach(({ mint, usd }, i) => {
    const pool = K(), va = K(), vb = K(); at.push(pool.toBase58()); vaults.push([va.toBase58(), vb.toBase58()]); move(i, usd);
    accounts.set(pool.toBase58(), { owner: PROGRAMS.pumpswap!, data: of(301, (p) => { Buffer.from([241, 154, 109, 4, 17, 177, 109, 188]).copy(p); put(p, mint, 43); put(p, SOL_MINT, 75); put(p, va, 139); put(p, vb, 171); }) });
  });
  return { accounts, at, move };
}
export interface Provider { url: string; calls: number; /** every account that it was asked for */ asked: Set<string>; /** slots that its state is behind */ behind: number; mode: "ok" | "refuses" | "hangs"; close(): void }
/** a provider with slots of 400 ms that wants `key` in the header x-api-key, and quotes the key in whatever it refuses */
export async function fakeProvider(accounts: Made, key: string): Promise<Provider> {
  const slot = () => Math.floor(Date.now() / 400), js = (a: { owner: string; data: Buffer } | undefined) => (a ? { owner: a.owner, lamports: 1, executable: false, rentEpoch: 0, data: [a.data.toString("base64"), "base64"] } : null);
  const s = http.createServer((q, r) => { let t = ""; q.on("data", (d) => (t += d)); q.on("end", () => {
    me.calls++; const j = JSON.parse(t), end = (o: object) => r.end(JSON.stringify({ jsonrpc: "2.0", id: j.id, ...o })); if (me.mode === "hangs") return; r.setHeader("content-type", "application/json");
    if (me.mode === "refuses" || q.headers["x-api-key"] !== key) { if (me.calls % 2) r.statusCode = 401; end({ error: { code: -32401, message: `bad key ${q.headers["x-api-key"]} at ${q.url}`, data: key } }); return; }
    if (j.method !== "getSlot") for (const k of j.params[0]) me.asked.add(k);
    end({ result: j.method === "getSlot" ? slot() - me.behind : { context: { slot: slot() - 1 - me.behind }, value: j.params[0].map((k: string) => js(accounts.get(k))) } });
  }); });
  const me: Provider = { url: "", calls: 0, asked: new Set(), behind: 0, mode: "ok", close: () => { s.close(); s.closeAllConnections(); } }; await new Promise<void>((ok) => s.listen(0, "127.0.0.1", ok)); me.url = `http://127.0.0.1:${(s.address() as AddressInfo).port}/`; return me;
}
