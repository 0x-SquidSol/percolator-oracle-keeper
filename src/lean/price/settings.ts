/** The three providers from a file: `[{ "url": "https://...", "header": "x-api-key", "keyFile": "/...", "maxAccounts": 100, "callsPerSecond": 1 }, ...]`. Two of one operator are wrong together, so the second one is refused, but for `"sameOperator": true` in it: then this operator is TRUSTED (README 6). A key is only in its own file (as the header wants it: `Bearer ...` too) and in the header it is sent in: a url that carries one is refused. */
import * as fs from "node:fs";
import { readSecretFile } from "../mainnet-guard.ts";
import type { ProviderCfg } from "./nodes.ts";

const FIELDS = ["url", "header", "keyFile", "maxAccounts", "callsPerSecond", "sameOperator"], local = (u: URL) => u.hostname === "127.0.0.1";
/** whose it is, as far as the name says */
const operator = (u: URL): string => (local(u) ? u.host : u.hostname.split(".").slice(-2).join("."));

export function readProviders(file: string): ProviderCfg[] {
  let list: unknown; try { list = JSON.parse(fs.readFileSync(file, "utf8")); } catch { throw new Error(`providers: ${file} cannot be read as JSON`); }
  if (!Array.isArray(list) || list.length !== 3) throw new Error("providers: exactly three are needed; with two, one that lies or is away stops every price");
  const seen = new Set<string>();
  return (list as Record<string, unknown>[]).map((p, i) => {
    const no = (why: string): never => { throw new Error(`providers: number ${i + 1} ${why}`); };
    if (!p || typeof p !== "object" || Object.keys(p).some((k) => !FIELDS.includes(k))) return no(`has a field other than ${FIELDS.join(", ")}`);
    let u: URL; try { u = new URL(String(p.url)); } catch { return no("has no url"); }
    if (u.protocol !== "https:" && !local(u)) no("is not https");
    if (u.search || u.hash || u.username || u.password || u.pathname.split("/").some((x) => x.length > 20)) no("has a key in its url: give it as header and keyFile");
    if (p.sameOperator !== undefined && p.sameOperator !== true) no("sameOperator can only be true");
    if (seen.has(operator(u)) !== (p.sameOperator === true)) no(p.sameOperator ? "says sameOperator, but none before it is of its operator" : "is of the same operator as another one, and does not say so"); seen.add(operator(u));
    if ((p.header === undefined) !== (p.keyFile === undefined)) no("needs both header and keyFile, or neither");
    if (p.maxAccounts !== undefined && !(Number.isInteger(p.maxAccounts) && (p.maxAccounts as number) >= 5 && (p.maxAccounts as number) <= 100)) no("maxAccounts must be 5 to 100");
    if (p.callsPerSecond !== undefined && !(typeof p.callsPerSecond === "number" && p.callsPerSecond >= 0.1 && p.callsPerSecond <= 100)) no("callsPerSecond must be 0.1 to 100");
    const key = p.keyFile === undefined ? "" : readSecretFile(String(p.keyFile), { cluster: "devnet", what: `providers: key ${i + 1}` }).trim(); if (p.keyFile !== undefined && !/^((Bearer|Basic) )?[\x21-\x7e]+$/.test(key)) no("has a key file that is not one line of text");
    return { url: u.href, ...(key ? { headers: { [String(p.header)]: key } } : {}), ...(p.maxAccounts === undefined ? {} : { maxAccounts: p.maxAccounts as number }), ...(p.callsPerSecond === undefined ? {} : { callsPerSecond: p.callsPerSecond as number }) };
  });
}

/** the disk that the room is remembered on */
export const fileStore = (file: string) => ({
  get: (): string | undefined => { try { return fs.readFileSync(file, "utf8"); } catch { return undefined; } },
  set: (v: string): void => { fs.writeFileSync(`${file}.new`, v, { mode: 0o600 }); fs.renameSync(`${file}.new`, file); },
});
/**
 * The time of day for waiting: as `wall` says, but when that is set back it goes on, a tenth slower until the two are one again. Whoever waits "until it is N seconds later" waits for N seconds then, and not for as long as
 * the clock was set back besides. For the robots alone: they give a price the chain's time. The orders feed must say when a price is from by the machine's own clock, as the order servers read that one.
 */
export function onward(wall: () => number = Date.now, passed: () => number = () => performance.now()): () => number {
  let at = wall(), was = passed(); return () => { const p = passed(), d = Math.max(0, p - was); was = p; at = Math.max(wall(), at + d * 0.9); return at; };
}
export const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });
