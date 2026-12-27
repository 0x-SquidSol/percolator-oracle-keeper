import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { Keypair } from "@solana/web3.js";
import { expandUserPolicy, memoText, USDC_MINT, type FeedEvent } from "./user-policy.ts";
import { allowlistCheck, jcs, loadPolicy, policyHashOf, policyTagOf, sourceId, validatePolicy } from "./policy.ts";

const DIR = path.join(import.meta.dirname, "..", "..", "..", "config", "pushfeed", "devnet");
const good = () => JSON.parse(fs.readFileSync(path.join(DIR, "major", "SOL-USD.json"), "utf8"));

test("JCS golden vector: keys sorted, no whitespace; sha256 + LE u32 tag are stable (vectors from python json.dumps(sort_keys, separators))", () => {
  const v = { b: 1, a: [true, null, "x"], c: { z: 0.5, y: -3 } };
  assert.equal(jcs(v), '{"a":[true,null,"x"],"b":1,"c":{"y":-3,"z":0.5}}');
  const h = policyHashOf(v);
  assert.equal(h.toString("hex"), "75d900c4821249fa2697018abec1f4d696f4facab73573212f511c962645ffb2");
  assert.equal(policyTagOf(h), 3288390005);
  assert.equal(h.readUInt32LE(0), 3288390005);
});
test("JCS: key order of the input does not matter; undefined fields vanish; non-finite numbers throw", () => {
  assert.equal(jcs({ b: 1, a: 2 }), jcs({ a: 2, b: 1 }));
  assert.equal(jcs({ a: 1, b: undefined }), '{"a":1}');
  assert.throws(() => jcs({ a: NaN }));
  assert.equal(jcs("é\n"), '"é\\n"');
});
test("example policies: hashes are pinned (a change to a policy file changes its hash and needs a new on-chain SetPolicy)", () => {
  const dir = (d: string) => fs.readdirSync(path.join(DIR, d)).filter((f) => f.endsWith(".json")).sort().map((f) => loadPolicy(JSON.parse(fs.readFileSync(path.join(DIR, d, f), "utf8")))), major = dir("major"), lt = dir("longtail");
  assert.deepEqual(major.map((l) => l.policy.market), ["SOL-USD"]);
  assert.deepEqual(lt.map((l) => l.policy.market), ["BONK-USD", "JUP-USD"]);
  const by = Object.fromEntries([...major, ...lt].map((l) => [l.policy.market, l]));
  // these equal the on-chain feed.policyHash of the devnet test feeds
  assert.equal(by["SOL-USD"]!.hashHex, "39150919c4f6996f9ca7f8c861fe971ac644ab3e9fb71495576910f4209146dd");
  assert.equal(by["SOL-USD"]!.tag, 420025657);
  assert.equal(by["JUP-USD"]!.hashHex, "1af55ab5aa9e3a60373f4cb2a438a112bb0b59ffd6e27301e5c7a5ac2bfd8801");
  assert.equal(by["BONK-USD"]!.hashHex, "c122b4f6090ca24759a1b52b54add81f8d6046b65d0e4fac4b9f06128717bc3c");
  assert.ok([...major, ...lt].every((l) => l.policy.class === "major" ? l.policy.maxSpreadBps === 100 : l.policy.maxSpreadBps === 200));
});
test("allowlist: an on-chain policyHash that differs from the local policy is refused; the same hash passes", () => {
  const l = loadPolicy(good());
  assert.equal(allowlistCheck(l, l.hash), null);
  const other = Buffer.from(l.hash); other[31] ^= 1;
  assert.match(allowlistCheck(l, other)!, /!= allowlisted/);
});
test("validatePolicy refuses bad shapes: unknown field, birdeye / CEX kinds, one source, minSources > sources, TWAP outside 15-30 s, bad key", () => {
  const f = (m: (p: any) => void) => { const p = good(); m(p); return () => validatePolicy(p); };
  assert.doesNotThrow(() => validatePolicy(good()));
  assert.throws(f((p) => { p.extra = 1; }), /unknown field extra/);
  assert.throws(f((p) => { p.sources[0] = { kind: "birdeye", mint: "x", maxAgeSec: 5 }; }), /not supported/);
  assert.throws(f((p) => { p.sources[0] = { kind: "binance", symbol: "SOLUSDT", maxAgeSec: 5 }; }), /not supported/);
  assert.throws(f((p) => { p.sources = [p.sources[0]]; }), /2 to 6 sources/);
  assert.throws(f((p) => { p.minSources = 4; }), /minSources/);
  assert.throws(f((p) => { p.minSources = 1; }), /minSources/);
  assert.throws(f((p) => { p.feed = "nope"; }), /public key/);
  assert.throws(f((p) => { p.class = "mid"; }), /class/);
  assert.throws(f((p) => { p.sources[2] = { ...p.sources[1] }; }), /duplicates/);
  const lt = () => JSON.parse(fs.readFileSync(path.join(DIR, "longtail", "JUP-USD.json"), "utf8"));
  assert.doesNotThrow(() => validatePolicy(lt()));
  const long = lt(); long.sources[0].twapSec = 31; assert.throws(() => validatePolicy(long), /twapSec/);
  const short = lt(); short.sources[0].twapSec = 14; assert.throws(() => validatePolicy(short), /twapSec/);
  const badq = lt(); badq.sources[0].quote.baseMint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"; assert.throws(() => validatePolicy(badq), /quote.baseMint/);
});
test("sourceId: identical reads share an id regardless of maxAgeSec", () => {
  const a = sourceId({ kind: "jupiter-v3", mint: "m", maxAgeSec: 5 }), b = sourceId({ kind: "jupiter-v3", mint: "m", maxAgeSec: 50 });
  assert.equal(a, b);
});
const key = () => Keypair.generate().publicKey.toBase58(), EVENT: FeedEvent = { pf: 1, op: "feed", f: key(), m: key(), s: "WIF", d: 6, u: -6, p: [["r4", key(), "SOL"]], t: "standard", g: [] };
test("shared golden: event -> memo -> jcs -> sha256, and each expansion is a valid policy with a token", () => {
  const golden = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "user-policy.golden.json"), "utf8"));
  assert.ok(golden.length >= 2);
  for (const g of golden) {
    const policy = expandUserPolicy(g.event);
    assert.equal(memoText(g.event), g.memo); assert.equal(jcs(policy), g.jcs); assert.equal(policyHashOf(policy).toString("hex"), g.sha256);
    assert.equal(loadPolicy(policy).hashHex, g.sha256);
  }
});
test("policy.token is validated: fields, flags order, and it must name the mint that is priced", () => {
  const good = () => structuredClone(expandUserPolicy(EVENT)) as any;
  assert.doesNotThrow(() => validatePolicy(good()));
  const f = (m: (p: any) => void, re: RegExp) => { const p = good(); m(p); assert.throws(() => validatePolicy(p), re); };
  f((p) => { p.token.extra = 1; }, /unknown field/);
  f((p) => { p.token.tier = "gold"; }, /tier/);
  f((p) => { p.token.symbol = "a b"; }, /symbol/);
  f((p) => { p.token.flags = ["new", "copycat"]; }, /flags/);
  f((p) => { p.token.mint = USDC_MINT; }, /differs/);
  f((p) => { p.sources[0].dex = "lifinity"; }, /dex must be one of/);
});

test("policy.token.mint must also be the mint the Jupiter source prices", () => {
  const p = structuredClone(expandUserPolicy(EVENT)) as any;
  p.sources.find((s: any) => s.kind === "jupiter-v3").mint = USDC_MINT;
  assert.throws(() => validatePolicy(p), /differs from a source's mint/);
});
