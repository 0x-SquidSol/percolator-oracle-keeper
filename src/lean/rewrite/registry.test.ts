import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { CREATOR, OWNER, account, bench, keyOfAccount as K, pins } from "./fixtures/fixture.js";
import type { Acct } from "./chain.js";
import { LOOK_MS, LOOK_OFFICIAL_MS, Registry, SCAN_MS, WAIT_MS } from "./registry.js";

const other = Keypair.generate().publicKey, row = (edit?: (b: Buffer) => void, pubkey: PublicKey = K("record")) => ({ pubkey, data: account("record", edit).data });
type Accts = Partial<Record<"launcherCfg" | "market" | "relay", Acct | null>>;
const read = (o: Accts = {}): Map<string, Acct | null> => new Map((["launcherCfg", "market", "relay"] as const).map((n) => [K(n).toBase58(), o[n] === undefined ? account(n) : o[n]!]));
const later = (m: Map<string, Acct | null>, n = 1): typeof m => new Map([...m].map(([k, a]) => [k, a && { ...a, slot: a.slot + n }]));
const made = (o = {}) => { const b = bench(), r = new Registry(pins(o), b.now, b.log); return { b, r }; };
const served = (o: Accts = {}, edit?: (b: Buffer) => void) => { const { b, r } = made(); r.use(read({ market: null, relay: null })); r.scanResult([row(edit)]); r.use(read(o)); r.use(later(read(o))); /* (one answer alone refuses nobody) */ return { b, r, why: [...r.launches.values()][0]?.why ?? "", state: [...r.launches.values()][0]?.state }; };
const put = (k: PublicKey, at: number) => (b: Buffer) => { k.toBuffer().copy(b, at); };

test("a record of our launcher cfg with its market and relay is served, with everything it needs", () => {
  const { r } = served(), s = r.served.get(K("market").toBase58())!; assert.ok(s); assert.equal(s.oracle, "relay"); assert.ok(s.cfg.equals(K("relay"))); assert.ok(s.sources[0].equals(K("feed"))); assert.ok(s.creator!.equals(CREATOR)); assert.equal(s.official, false); assert.equal(s.maxSourceAge, 60n);
});
test("every field of a launch is hostile until it is checked", () => {
  const no: [string, Accts, RegExp][] = [
    ["market of another program", { market: account("market", undefined, { owner: other }) }, /not an account of the Core/], ["market that is no market", { market: account("market", (b) => b.writeUInt32LE(7, 0)) }, /does not parse/], ["cut market", { market: { ...account("market"), data: account("market").data.subarray(0, 100) } }, /does not parse/],
    ["another dex", { market: account("market", put(other, 16)) }, /another dex/], ["closed", { market: account("market", (b) => { b[4] = 3; }) }, /closed|does not parse/],
    ["relay of another program", { relay: account("relay", undefined, { owner: other }) }, /not an account of FeedRelay/], ["relay for another market", { relay: account("relay", put(other, 232)) }, /for another market/], ["relay for another market number", { relay: account("relay", (b) => b.writeBigUInt64LE(99n, 264)) }, /for another market/], ["relay for another Core", { relay: account("relay", put(other, 8)) }, /for another market/],
    ["old relay version", { relay: account("relay", (b) => { b[4] = 2; }) }, /version 2/], ["relay in mode 0", { relay: account("relay", (b) => { b[6] = 0; }) }, /mode 0/], ["another source type", { relay: account("relay", (b) => { b[5] = 2; }) }, /source type 2/],
    ["a stranger as guardian", { relay: account("relay", put(other, 168)) }, /guardian/], ["the relay is not the oracle", { market: account("market", put(other, 48)) }, /not its oracle/],
  ];
  for (const [what, o, why] of no) { const x = served(o); assert.equal(x.r.served.size, 0, what); assert.equal(x.state, "refused", what); assert.match(x.why, why, what); assert.ok(x.b.lines.some((l) => /not served/.test(l)), what); x.r.use(read()); assert.equal(x.r.served.size, 0, `${what}: looked at again`); assert.equal(x.r.wants().length, 1, `${what}: still read`); }
});
test("a node that is behind does not start a paused market again: an older read of its relay is not used, a newer one is", () => {
  const { r } = served(), key = K("market").toBase58(), at = (halt: number, slot: number) => { r.use(read({ relay: account("relay", (b) => { b[7] = halt; }, { slot }) })); return r.served.get(key)!.halted; }, now = account("relay").slot;
  assert.equal(at(1, now + 10), true); assert.equal(at(0, now + 9), true, "older"); assert.equal(at(0, now + 10), false); assert.equal(at(1, now + 11), true); r.use(read({ relay: null })); assert.equal(r.served.get(key)!.halted, true); assert.equal(at(0, now + 20), false);
});
test("a record of a strange launcher cfg, of another oracle class or that does not parse is never looked at", () => {
  const { r } = made(); r.use(read({ market: null, relay: null })); r.scanResult([row(put(other, 8)), row((b) => { b[6] = 0; }, other), row((b) => b.writeUInt32LE(1, 0)), { pubkey: other, data: Buffer.alloc(3) }]);
  assert.equal([...r.launches.values()].filter((l) => l.state !== "refused").length, 0); assert.equal(r.wants().length, 1);
});
test("what is not there yet is waited for, and a node that is behind does not end a served market", () => {
  for (const o of [{ market: null }, { relay: null }, { relay: account("relay", (b) => b.fill(0)) }, { relay: { ...account("relay"), data: Buffer.alloc(0), owner: other } }] as Accts[]) { const x = served(o); assert.equal(x.state, "wait"); x.r.use(later(read(), 2)); assert.equal(x.r.served.size, 1); x.r.use(read({ market: null, relay: null })); assert.equal(x.r.served.size, 1); }
  const x = served({ launcherCfg: null }); assert.equal(x.state, "served"); // the owner was known from the read before
});
test("the owner of the launcher is not known yet: a launch waits for it instead of being trusted", () => { const { r } = made(); r.scanResult([row()]); r.use(read({ launcherCfg: null })); assert.equal(r.served.size, 0); r.use(read()); assert.equal(r.served.size, 1); });
test("two launcher cfgs with different owners: each launch needs the owner of its own, in whatever order they are read; a market of the manifest is never refused because of the other one", () => {
  const second = Keypair.generate().publicKey, at = account("launcherCfg").data.indexOf(OWNER.toBuffer()); assert.ok(at > 0); const two = account("launcherCfg", put(other, at));
  for (const cfgs of [[K("launcherCfg"), second], [second, K("launcherCfg")]]) for (const how of ["first", "second", "manifest"]) {
    const { r } = made({ launcherCfgs: cfgs, ...(how === "manifest" ? { official: [{ symbol: "BTC", market: K("market"), cfg: K("relay"), oracle: "relay" as const }] } : {}) }), all = (): Map<string, Acct | null> => new Map([...read(), [second.toBase58(), two]]);
    if (how !== "manifest") r.scanResult([row(how === "second" ? put(second, 8) : undefined)]); r.use(all()); assert.equal(r.served.size, how === "second" ? 0 : 1, `${how}, ${cfgs[0].equals(second) ? "read last" : "read first"}`);
  }
});

test("scans: at the start, when the count grows, slowly otherwise, again when a node knew fewer, with pauses after failures", () => {
  const { b, r } = made(), count = (n: bigint) => r.use(read({ launcherCfg: account("launcherCfg", (x) => x.writeBigUInt64LE(n, 240)), market: null, relay: null })); assert.equal(r.scanDue(), true); count(1n); r.scanResult([row()]); b.ms += 2_000; assert.equal(r.scanDue(), false);
  count(2n); assert.equal(r.grew, true); assert.equal(r.scanDue(), true); r.scanResult([row()]); // the node of the scan does not have the new record yet
  assert.equal(r.scanDue(), false); b.ms += 7_000; assert.equal(r.scanDue(), true); r.scanResult([row()]); b.ms += 7_000; assert.equal(r.scanDue(), false); count(3n); assert.equal(r.scanDue(), true, "a launch while an older one is missing is still looked for at once");
  r.scanResult([row(), row(put(other, 40), other), row(put(Keypair.generate().publicKey, 40), other)]); assert.equal(r.launches.size, 3); b.ms += 100_000; assert.equal(r.scanDue(), false); b.ms += SCAN_MS; assert.equal(r.scanDue(), true);
  r.scanResult(null); assert.equal(r.scanDue(), false); b.ms += 2_000; assert.equal(r.scanDue(), true); r.scanResult(null); b.ms += 2_000; assert.equal(r.scanDue(), false); assert.equal(r.stats.scanFails, 2);
});
test("one answer that says something against a launch refuses nobody: only a second one of a later bank does; a good one in between, and it is served", () => {
  const { r } = made(), bad = (slot: number) => new Map([...read({ market: account("market", undefined, { owner: other }) })].map(([k, a]) => [k, a && { ...a, slot }])), at = account("market").slot, state = () => [...r.launches.values()][0].state; r.use(read({ market: null, relay: null })); r.scanResult([row()]);
  r.use(bad(at)); assert.equal(state(), "wait"); assert.equal(r.wants().length, 3, "asked again at once"); r.use(bad(at)); assert.equal(state(), "wait", "the same bank says nothing new"); r.use(new Map([...read()].map(([k, a]) => [k, a && { ...a, slot: at + 1 }]))); assert.equal(state(), "served"); r.use(bad(at + 2)); assert.equal(state(), "served"); r.use(bad(at + 3)); assert.equal(state(), "refused");
});
test("a launch that never becomes a market is read in every round for ten minutes, then only every five; when more wait than there are places, less and less often", () => {
  const { b, r } = made(), none = () => r.use(read({ market: null, relay: null })); none(); r.scanResult([row()]); assert.equal(r.wants().length, 3); for (let i = 0; i < 100; i++) { none(); b.ms += 5_000; assert.equal(r.wants().length, 3, `${i}`); } none(); b.ms += WAIT_MS; assert.equal(r.wants().length, 3); none(); assert.equal(r.wants().length, 1); b.ms += SCAN_MS; assert.equal(r.wants().length, 3);
  const c = made(), all = Array.from({ length: 16 }, () => { const m = Keypair.generate().publicKey; return row(put(m, 40), m); }), look = () => { const w = c.r.wants(); c.r.use(new Map(w.map((k) => [k.toBase58(), null]))); return (w.length - 1) / 2; };
  look(); c.r.scanResult(all); assert.equal(look(), 16); for (const s of [2, 4, 8, 16, 32, 60, 60]) { c.b.ms += s * 1_000 - 1; assert.equal(look(), 0, `${s} s`); c.b.ms += 1; assert.equal(look(), 16, `${s} s`); }
});
test("two hundred broken launches: a read never grows, the newest one is in the next read, and served markets keep their places", () => {
  const { b, r } = made(); r.use(read({ market: null, relay: null })); r.scanResult([row()]); r.use(read()); const crowd = Array.from({ length: 200 }, (_, i) => { const m = Keypair.generate().publicKey; return row((x) => { put(m, 40)(x); x.writeBigUInt64LE(BigInt(i), 144); }, m); }); r.scanResult([row(), ...crowd]); b.ms += LOOK_MS;
  const w = r.wants().map((k) => k.toBase58()); assert.ok(w.length <= 1 + 2 * 20); assert.ok(w.includes(K("market").toBase58()), "a served market is looked at again"); r.use(new Map(r.wants().map((k) => [k.toBase58(), null])));
  const fresh = Keypair.generate().publicKey; r.scanResult([row(), ...crowd, row((x) => { put(fresh, 40)(x); x.writeBigUInt64LE(9_999n, 144); }, fresh)]); assert.ok(r.wants().some((k) => k.equals(fresh)));
});
test("our own markets are looked at first and never wait for launches, not even when nothing of users is read", () => { // regression (council rw-clients r1): 400 launches delayed a pause of BTC by 87 s, 300 at the start its first price by 25 s
  const mine = ["BTC", "SOL", "ETH"].map((symbol) => ({ symbol, market: Keypair.generate().publicKey, cfg: Keypair.generate().publicKey, oracle: "relay" as const })), { b, r } = made({ official: mine });
  r.use(read({ market: null, relay: null })); r.scanResult(Array.from({ length: 300 }, (_, i) => { const m = Keypair.generate().publicKey; return row((x) => { put(m, 40)(x); x.writeBigUInt64LE(BigInt(i), 144); }, m); }));
  for (let n = 0; n < 30; n++) { const w = r.wants().map(String); mine.forEach((o, i) => { assert.equal(w[1 + 2 * i], o.market.toBase58()); assert.equal(w[2 + 2 * i], o.cfg.toBase58()); }); assert.ok(w.length <= 1 + 2 * (3 + 20)); r.use(new Map(w.filter((k) => !mine.some((o) => String(o.market) === k || String(o.cfg) === k)).map((k) => [k, null]))); b.ms += 1_000; }
  assert.equal(r.wants(false).length, 1 + 2 * 3);
});
test("our own markets are served first, however large the launched ones are", () => { // regression (council rw-clients r1): large launched markets pushed BTC off the list, its price froze and nobody could close
  const { r } = served(), b = bench(), small = new Registry(pins(), b.now, b.log, 5), s = r.served.get(K("market").toBase58())!, m = new Map<string, any>();
  for (let i = 0; i < 200; i++) { small.served.set(`big${i}`, { ...s, key: `big${i}`, official: false, launchSlot: BigInt(1000 + i) }); m.set(`big${i}`, { oiLong: 50_000_000n, oiShort: 50_000_000n, markPrice: 100_000_000n }); }
  for (const [k, oi] of [["BTC", 0n], ["SOL", 1n], ["ETH", 2_000_000n]] as const) { small.served.set(k, { ...s, key: k, official: true, launchSlot: 0n }); m.set(k, { oiLong: oi, oiShort: oi, markPrice: 100_000_000n }); }
  const p = small.pick(m); assert.equal(p.list.length, 5); assert.equal(p.cut, 198); for (const k of ["BTC", "SOL", "ETH"]) assert.ok(p.list.some((x) => x.key === k), k);
});
test("more markets than may be served: those with positions stay, whatever is launched after them", () => {
  const { r } = served(), b = bench(), small = new Registry(pins(), b.now, b.log, 2), s = r.served.get(K("market").toBase58())!, mk = (oi: bigint) => ({ oiLong: oi, oiShort: oi, markPrice: 100_000_000n }) as any, m = new Map<string, any>();
  for (let i = 0; i < 40; i++) { small.served.set(`m${i}`, { ...s, key: `m${i}`, launchSlot: BigInt(i) }); m.set(`m${i}`, mk(i === 0 ? 1_000_000n : i < 39 ? 1n : 0n)); } // regression (audit K4): dust positions do not push a real market out
  const p = small.pick(m); assert.equal(p.cut, 38); assert.ok(p.list.some((x) => x.key === "m0")); assert.ok(p.list.some((x) => x.key === "m39"));
});
test("a market over the limit that was not read since somebody opened there: what the seats that we know hold counts", () => {
  const { r } = served(), b = bench(), small = new Registry(pins(), b.now, b.log, 2), s = r.served.get(K("market").toBase58())!, m = new Map<string, any>();
  for (let i = 0; i < 5; i++) { small.served.set(`m${i}`, { ...s, key: `m${i}`, launchSlot: BigInt(i) }); m.set(`m${i}`, { oiLong: 0n, oiShort: 0n, markPrice: 100_000_000n }); }
  assert.ok(!small.pick(m).list.some((x) => x.key === "m0")); assert.ok(small.pick(m, () => false, (k) => (k === "m0" ? 20_000_000_000n : 0n)).list.some((x) => x.key === "m0"));
});
test("a market that is gone is dropped and a scan does not bring it back; a market of the manifest needs no launcher record", () => {
  const { r } = served(); r.drop(K("market").toBase58(), "gone"); r.scanResult([row()]); r.use(read()); assert.equal(r.served.size, 0);
  const o = made({ official: [{ symbol: "BTC", market: K("market"), cfg: K("relay"), oracle: "relay" }] }); o.r.use(read()); const s = o.r.served.get(K("market").toBase58())!; assert.equal(s.name, "BTC"); assert.equal(s.official, true); assert.equal(s.creator, null); o.r.scanResult([row()]); o.b.ms += LOOK_MS; o.r.use(read()); assert.ok(o.r.served.get(K("market").toBase58())!.creator!.equals(CREATOR), "its creator is needed for its RiskController");
});
test("a market of the manifest is never given up: refused by one read or gone for a while, it is looked at again every ten seconds", () => {
  const o = { symbol: "BTC", market: K("market"), cfg: K("relay"), oracle: "relay" as const }, { b, r } = made({ official: [o] }), k = K("market").toBase58(), asked = () => r.wants().some((x) => x.toBase58() === k); r.use(read()); assert.ok(r.served.has(k));
  b.ms += LOOK_OFFICIAL_MS; r.use(read({ relay: account("relay", put(other, 168)) })); assert.ok(!r.served.has(k)); assert.match(r.launches.get(k)!.why, /guardian/); b.ms += WAIT_MS + LOOK_OFFICIAL_MS; assert.ok(asked()); r.use(read()); assert.ok(r.served.has(k), "served again");
  r.drop(k, "its account is gone"); b.ms += LOOK_OFFICIAL_MS; assert.ok(asked()); r.use(read()); assert.ok(r.served.has(k)); r.drop(k, "resolved", true); b.ms += SCAN_MS; assert.ok(!asked(), "ended by the program: for good");
});
