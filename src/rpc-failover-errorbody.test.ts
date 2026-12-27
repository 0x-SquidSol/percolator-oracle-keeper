import { test } from "node:test";
import assert from "node:assert/strict";
import { Connection, PublicKey } from "@solana/web3.js";
import { GENESIS_HASH, RpcFailover, type FetchLike } from "./rpc-failover.ts";

// review of 26 Dec (rw-final-keeper-1226-r1, F2): a JSON-RPC error inside a 200 was handed back as the answer, and the fallback was never asked.
const P = "https://primary.example.com/", F = "https://fallback.example.com/", KEYS = [PublicKey.default, new PublicKey("SysvarC1ock11111111111111111111111111111111")];
const slot = 500_000_000, body = (id: unknown, x: object) => new Response(JSON.stringify({ jsonrpc: "2.0", id, ...x }), { status: 200 }), good = (n: number) => ({ result: { context: { slot }, value: Array.from({ length: n }, () => null) } });
/** `bad`: the nodes that answer a read of accounts with an error inside a 200 */
function mk(bad: string[], urls = [P, F]) {
  const asked: string[] = [], base: FetchLike = async (input, init) => {
    const url = String(input), { method, id, params } = JSON.parse(String(init?.body)) as { method: string; id: unknown; params: any[] };
    if (method === "getGenesisHash") return body(id, { result: GENESIS_HASH.devnet }); if (method === "getSlot") return body(id, { result: slot }); if (method === "getBlockTime") return body(id, { result: Math.floor(Date.now() / 1_000) - 8 }); if (method === "getRecentPerformanceSamples") return body(id, { result: [{ numSlots: 150, numTransactions: 1, samplePeriodSecs: 60, slot: 1 }] });
    if (method === "getMultipleAccounts") { asked.push(url); return body(id, bad.includes(url) ? { error: { code: -32603, message: "Internal error" } } : good(params[0].length)); }
    if (method === "getBalance") { asked.push(url); return body(id, { error: { code: -32602, message: "Invalid param" } }); } return body(id, { result: { context: { slot }, value: 1 } });
  };
  const fo = new RpcFailover({ urls, cluster: "devnet", base, log: () => undefined }); return { asked, conn: new Connection(P, { commitment: "confirmed", fetch: fo.fetch, disableRetryOnRateLimit: true }) };
}
test("a read of accounts that one node answers with an error inside a 200 is answered by the next one, every time, and the first one is not parked", async () => {
  const { asked, conn } = mk([P]); for (let i = 0; i < 3; i++) assert.equal((await conn.getMultipleAccountsInfoAndContext(KEYS)).value.length, 2); assert.deepEqual(asked, [P, F, P, F, P, F]);
});
test("when every node answers so, or there is only one, the caller gets the error", async () => {
  for (const x of [mk([P, F]), mk([P], [P])]) await assert.rejects(x.conn.getMultipleAccountsInfoAndContext(KEYS), /Internal error/);
});
test("other calls are handed back as they are, and a good node is asked once", async () => {
  const a = mk([]); await a.conn.getMultipleAccountsInfoAndContext(KEYS); assert.deepEqual(a.asked, [P]); const b = mk([P]); await assert.rejects(b.conn.getBalance(PublicKey.default), /Invalid param/); assert.deepEqual(b.asked, [P]);
});
