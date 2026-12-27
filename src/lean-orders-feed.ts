/**
 * The orders feed: gives the price servers of one machine the price of every open market, and an order the first price that is from after it came. All of that is `lean/price`; this file finds the markets and speaks HTTP.
 * Reads only: the stack's pools and their relays from the chain, the tokens' pools from the three providers of OF_PROVIDERS (lean/price/settings.ts), their 24 h volume from DexScreener.
 *   OF_RPC_URL (the stack's chain), OF_PROVIDERS, OF_MANIFEST (public stack manifest), OF_FEEDS (the state files of the price robots, with commas: which feed reads which pools, and whom each serves. Who is on the lists of more than half of them is served, and nobody else: it takes two of three robots to give a market a price, and none of them is needed),
 *   OF_MARKETS (the file it writes for the price servers; `.room` beside it is what it remembers of the depth), OF_PORT, OF_MIN_USD (5, the least order)
 * GET /ticks: one JSON line per price, `{m, at, px, long, short, capUsd}`, for as long as the connection stays: it serves every order that came before `at` (Date.now of this machine). A buyer pays `long`, a seller gets `short`.
 * GET /order?m=<pool>: an order waits for its price; GET /: health.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import { Connection, PublicKey } from "@solana/web3.js";
import { GENESIS_HASH } from "./rpc-failover.ts";
import { createPrices, type Reading } from "./lean/price/index.ts";
import { marketOf, toUnits, Volumes } from "./lean/price/market.ts";
import type { MarketCfg } from "./lean/price/pools.ts";
import { fileStore, readProviders, sleep } from "./lean/price/settings.ts";
import { parseAnyFeed } from "./lean/pushfeed/feed.ts";
import { errText, Said } from "./lean/pushfeed/log.ts";
import { expandUserPolicy, type FeedEvent } from "./lean/pushfeed/user-policy.ts";
import { parseRelayCfg, RELAY_CFG_SIZE, SOURCE_PUSH } from "./lean/rewrite/vendor/companions/feedrelay.js";
import { deriveRcPda, RC_CFG_SIZE } from "./lean/rewrite/vendor/companions/risk.js";

const log = (s: string) => console.log(`${new Date().toISOString()} ${s}`), need = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`${k} is not set`); return v; };
// web3.js writes a provider's own text to the console, and that may quote the address, with a key in it, that it was asked at
console.error = console.warn = () => log("a library wrote a message"); process.on("unhandledRejection", (e) => log(`unhandled: ${errText(e)}`));
process.on("uncaughtException", (e) => { log(`stopped: ${errText(e)}`); process.exit(1); });

function settings() {
  try {
    const M = JSON.parse(fs.readFileSync(need("OF_MANIFEST"), "utf8")), id = (n: string) => new PublicKey(M.programs[n].id), minUsd = Math.round(Number(process.env.OF_MIN_USD ?? 5) * 1e6), port = Number(need("OF_PORT")); if (!(minUsd >= 0) || !(port >= 0)) throw new Error("OF_MIN_USD and OF_PORT must be numbers");
    return { M, rc: id("risk_controller"), relayProg: id("feed_relay"), providers: readProviders(need("OF_PROVIDERS")), feeds: need("OF_FEEDS").split(","), markets: need("OF_MARKETS"), minUsd: `${minUsd}`, port, conn: new Connection(need("OF_RPC_URL"), { commitment: "processed", disableRetryOnRateLimit: true }) };
  } catch (e) { log(`refusing to start: ${(e as Error).message}`); process.exit(1); }
}
const S = settings();
/** pools of version 8 (RiskController InitRisk since the priced orders) whose relay follows one of our robots' feeds */
const V_ORDERS = 8;
interface Market { cfg: MarketCfg; unitExp: number; /** the most a side that the feed's policy allows, 1e-6 USD */ capUsd: bigint; row: unknown }
const markets = new Map<string, Market>(), last = new Map<string, string>(), outs = new Set<http.ServerResponse>();

async function find(): Promise<Market[]> {
  const lists = S.feeds.flatMap((f) => { try { const { feeds, served } = JSON.parse(fs.readFileSync(f, "utf8")) as { feeds: { event: FeedEvent }[]; served?: string[] }; if (!Array.isArray(served)) return []; const on = new Set(served); return [new Map(feeds.filter((x) => on.has(x.event.f)).map((x) => [x.event.f, x.event]))]; } catch { return []; } }), most = Math.floor(S.feeds.length / 2) + 1;
  if (lists.length < most) throw new Said(`${lists.length} of ${S.feeds.length} robots' files say who is served`);
  const events = new Map(lists.flatMap((l) => [...l]).filter(([f]) => lists.filter((l) => l.has(f)).length >= most));
  const [cfgs, relays] = await Promise.all([S.conn.getProgramAccounts(S.rc, { filters: [{ dataSize: RC_CFG_SIZE }] }), S.conn.getProgramAccounts(S.relayProg, { filters: [{ dataSize: RELAY_CFG_SIZE }] })]);
  const by = new Map<string, { at: string; feed: string }>(); for (const r of relays) { try { const c = parseRelayCfg(r.account.data as Buffer); if (c.mode === 1 && c.sourceType === SOURCE_PUSH) by.set(c.market.toBase58(), { at: r.pubkey.toBase58(), feed: c.sourceAccount.toBase58() }); } catch { /* another layout */ } }
  const found = cfgs.flatMap((x) => { const d = x.account.data as Buffer, k = (o: number) => new PublicKey(d.subarray(o, o + 32)).toBase58(); if (d.readUInt32LE(0) !== 0x43524c50 || d[7] !== V_ORDERS) return []; const r = by.get(k(72)), e = r && events.get(r.feed); return r && e ? [{ id: x.pubkey, core: k(8), dex: k(40), market: k(72), lp: k(104), relay: r.at, feed: r.feed, e }] : []; });
  const out: Market[] = [];
  for (let i = 0; i < found.length; i += 100) {
    const part = found.slice(i, i + 100), infos = await S.conn.getMultipleAccountsInfo(part.map((f) => new PublicKey(f.feed)));
    part.forEach((f, j) => {
      const a = infos[j], me = f.id.toBase58(), policy = expandUserPolicy(f.e), cfg = marketOf(me, policy); if (!a || !cfg) return;
      const row = { pool: { program: S.rc.toBase58(), cfg: me, percolator: f.core, dex: f.dex, market: f.market, lpPortfolio: f.lp, rcPda: deriveRcPda(S.rc, f.id)[0].toBase58() }, relayCfg: f.relay, relayRoot: S.M.singletons.relayRoot, pusherSet: S.M.singletons.pushSet, capUsd: "0", minUsd: S.minUsd };
      out.push({ cfg, unitExp: policy.unitExp, capUsd: parseAnyFeed(a.data as Buffer)?.limited?.capUsd ?? 0n, row });
    });
  }
  return out;
}
const volumes = new Volumes({ now: Date.now, fetch, log }), poolsOf = (m: Market) => m.cfg.pools.map((p) => p.pool), cfgs = () => [...markets.values()].map((m) => ({ ...m.cfg, dexVol24hUsd: volumes.usd(poolsOf(m)) }));
let was = "";
async function look() {
  const now = await find(), text = JSON.stringify(now.map((m) => m.row)), added = now.filter((m) => !markets.has(m.cfg.id));
  if (added.length) await volumes.read(added.flatMap(poolsOf)); // before the first look at their depth: the room follows the least of an hour
  markets.clear(); for (const m of now) markets.set(m.cfg.id, m); for (const k of [...last.keys()]) if (!markets.has(k)) last.delete(k); prices?.set(cfgs());
  if (text !== was) { fs.writeFileSync(`${S.markets}.new`, text); fs.renameSync(`${S.markets}.new`, S.markets); was = text; log(`markets: ${now.length}`); }
}
function tick(id: string, r: Reading) {
  const m = markets.get(id), px = m && toUnits(r.px, m.unitExp), long = m && toUnits(r.long, m.unitExp), short = m && toUnits(r.short, m.unitExp); if (!m || !px || !long || !short) return;
  const room = BigInt(Math.floor(prices!.room(id) * 1e6)), line = JSON.stringify({ m: id, at: r.at, px: `${px}`, long: `${long}`, short: `${short}`, capUsd: `${room < m.capUsd ? room : m.capUsd}` }) + "\n";
  last.set(id, line); for (const o of outs) o.write(line);
}
const every = async (ms: number, f: () => Promise<void>, what: string) => { for (;;) { try { await f(); } catch (e) { log(`${what}: ${errText(e)}`); } await sleep(ms); } };

let prices: ReturnType<typeof createPrices> | undefined;
let genesis = ""; for (let i = 0; !genesis; i++) try { genesis = await S.conn.getGenesisHash(); } catch (e) { log(`the stack's chain does not answer: ${errText(e)}`); if (i === 9) process.exit(1); await sleep(1_000); }
if (!fs.existsSync(S.markets)) fs.writeFileSync(S.markets, "[]");
try { await look(); } catch (e) { log(`markets: ${errText(e)}`); }
prices = createPrices({ now: Date.now, sleep, fetch, log, store: fileStore(`${S.markets}.room`) }, { providers: S.providers, markets: cfgs(), devnet: genesis !== GENESIS_HASH.mainnet });
prices.onReading = tick;
void every(3_000, look, "markets"); void every(600_000, () => volumes.read([...markets.values()].flatMap(poolsOf)), "volume");
http.createServer((q, r) => {
  const u = new URL(q.url ?? "/", "http://x");
  if (u.pathname === "/ticks") { r.writeHead(200, { "content-type": "application/x-ndjson" }); last.forEach((t) => r.write(t)); outs.add(r); r.on("close", () => outs.delete(r)); return; }
  if (u.pathname === "/order") prices!.want(String(u.searchParams.get("m"))); else if (u.pathname === "/") { r.setHeader("content-type", "application/json"); r.write(prices!.health()); }
  r.end();
}).listen(S.port, "127.0.0.1", () => log("up"));
