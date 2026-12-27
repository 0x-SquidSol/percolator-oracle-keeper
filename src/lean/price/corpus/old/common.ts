/**
 * The old heads behind the corpus's interface, for the table that shows the cases red on them (RED.md). Their code is loaded from CORPUS_OLD_ROOT, a checkout of
 * the head; nothing of it is in this branch. Only what each head did: #606 the robots, #601 the orders feed with its room.
 */
import { PublicKey, type AccountInfo } from "@solana/web3.js";
import type { Env, ProviderCfg } from "../types.ts";

export const oldModule = async (rel: string): Promise<any> => {
  const root = process.env.CORPUS_OLD_ROOT;
  if (!root) throw new Error("CORPUS_OLD_ROOT: a checkout of the old head");
  return import(`${root}/src/lean/${rel}`);
};

/** what the old code used of a web3.js Connection, over the same fetch and the same faults */
export function connection(env: Env, p: ProviderCfg) {
  let id = 0;
  const rpc = async (method: string, params: unknown[]): Promise<any> => {
    const res = await env.fetch(p.url, { method: "POST", headers: { "content-type": "application/json", ...p.headers }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}: ${text}`);
    const j = JSON.parse(text);
    if (j.error) throw new Error(`failed to get info about accounts: ${j.error.message}`);
    return j.result;
  };
  const info = (a: any): AccountInfo<Buffer> | null => a && { data: Buffer.from(a.data[0], "base64"), owner: new PublicKey(a.owner), lamports: a.lamports, executable: false };
  const getMultipleAccountsInfoAndContext = async (keys: PublicKey[]) => {
    const most = p.maxAccounts ?? 100, all: any[] = [];
    let slot = Infinity;
    for (let i = 0; i < keys.length; i += most) {
      const r = await rpc("getMultipleAccounts", [keys.slice(i, i + most).map((k) => k.toBase58()), { encoding: "base64" }]);
      slot = Math.min(slot, r.context.slot); all.push(...r.value.map(info));
    }
    return { context: { slot }, value: all };
  };
  return { getMultipleAccountsInfoAndContext, getMultipleAccountsInfo: async (keys: PublicKey[]) => (await getMultipleAccountsInfoAndContext(keys)).value };
}
