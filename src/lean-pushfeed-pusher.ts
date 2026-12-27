/**
 * lean-pushfeed-pusher.ts: the devnet price robot (src/lean/pushfeed/README.md). Dry run unless `--live`; `--once` runs one beat and exits.
 * `--list FILE`: the operator gives a robot that has lost its list of who has a place one from FILE; it says what it took and exits. Exit code 3: no list, not started.
 * Devnet only: every RPC endpoint must report the expected genesis (mainnet is refused). The tokens' pools are read, and only read, from the three providers of PFP_PROVIDERS.
 */
import { Connection, PublicKey, Transaction, type Commitment, type TransactionInstruction } from "@solana/web3.js";
import { loadKeypairFile } from "./lean/mainnet-guard.ts";
import { carries, createPrices, type Prices } from "./lean/price/index.ts";
import { marketOf } from "./lean/price/market.ts";
import { onward, readProviders, sleep } from "./lean/price/settings.ts";
import { parseConfig } from "./lean/pushfeed/config.ts";
import { EndpointRing } from "./lean/pushfeed/endpoints.ts";
import { ensureLut, lutKeeper } from "./lean/pushfeed/lut.ts";
import { stopped, writeHealth } from "./lean/pushfeed/health.ts";
import { errText, pfp, Said } from "./lean/pushfeed/log.ts";
import type { LoadedPolicy } from "./lean/pushfeed/policy.ts";
import { PushFeedPusher, LAMPORTS_PER_SOL } from "./lean/pushfeed/pusher.ts";
import { namedOnce, NoList, UserFeeds, type FeedConn } from "./lean/pushfeed/user-feeds.ts";
import { makeConnectionFactory, retryTransient } from "./lean/pushfeed/rpcfetch.ts";

const log = (l: string) => console.log(`${new Date().toISOString()} ${l}`);
// web3.js writes a provider's own text to the console, and that may quote the address, with a key in it, that it was asked at
console.error = console.warn = () => log(pfp("FAIL", { stage: "library", err: "a library wrote a message" }));

/** everything that is read before anybody else has said a word: its errors are our own words */
function settings() {
  try {
    const cfg = parseConfig(process.env, process.argv.slice(2)), providers = readProviders(cfg.providersFile), can = carries(providers), most = carries(providers, cfg.maxTokens);
    if (most.tokens > can.tokens) throw new Error(`PFP_MAX_TOKENS is more than the ${can.tokens} tokens that these providers carry`); if (cfg.firstFeeds.length > most.tokens) throw new Error("PFP_FIRST_FEEDS names more feeds than there are places"); if (!can.accounts) throw new Error("PFP_PROVIDERS: two of the three must take 0.3 calls a second or more");
    return { cfg, most, payer: loadKeypairFile(cfg.keypairFile, { cluster: "devnet", what: "PFP_KEYPAIR", warn: log }), providers, programId: new PublicKey(cfg.programId), set: new PublicKey(cfg.set), adapterProgram: new PublicKey(cfg.adapterProgram), coreProgram: new PublicKey(cfg.coreProgram), ...(cfg.relayProgram ? { relayProgram: new PublicKey(cfg.relayProgram) } : {}) };
  } catch (e) { throw new Said(`refusing to start: ${(e as Error).message}`); }
}

async function main() {
  const { cfg, most, payer, providers, programId, set, ...programs } = settings(), key = payer.publicKey.toBase58().slice(0, 8);
  // fail closed: every endpoint reports the devnet genesis, before anything is read for real or sent
  const mk = makeConnectionFactory({ share: cfg.rpcShare, log }), ring = new EndpointRing(cfg.rpcUrls, cfg.genesis, (u) => mk(u).getGenesisHash(), mk, log);
  await ring.verifyAll();
  // the reads go to whichever endpoint the ring is on now. The first poll runs before start, so a restart serves at once what the state file holds
  const at = () => ring.current() as unknown as Connection;
  const conn: FeedConn = {
    getSignaturesForAddress: (a, o, c) => at().getSignaturesForAddress(a, o, c),
    getTransaction: (s, o) => at().getTransaction(s, { commitment: o.commitment, maxSupportedTransactionVersion: 0 }),
    getMultipleAccountsInfo: (k, c) => at().getMultipleAccountsInfo(k, c),
    getProgramAccounts: async (p, o) => (await at().getProgramAccounts(p, o)) as never,
  };
  let prices: Prices | undefined;
  const feeds = new UserFeeds({ conn, programId, set, ...programs, stateFile: cfg.feedsFile ?? `pfp-user-feeds-${key}.json`, ...(cfg.feedsCopy ? { copyFile: cfg.feedsCopy } : {}), log, most, first: cfg.firstFeeds, fine: (pool) => prices?.fine(pool) });
  const marketsOf = (ps: LoadedPolicy[]) => ps.flatMap((l) => marketOf(l.policy.market, l.policy) ?? []);
  // who has a place: in the health file, and in one of its own that the create page may see, so that nobody pays for a feed that would get no price
  let waited = "";
  const places = () => { const { served, waiting, doc } = feeds.places(); writeHealth(cfg.publicFile, { v: 1, at: Math.floor(Date.now() / 1_000), tokens: doc }); if (waiting.join() !== waited) { waited = waiting.join(); log(pfp("WAIT", { tokens: doc.taken, most: doc.max, accounts: doc.accounts.taken, mostAccounts: doc.accounts.max, waiting: waited })); } return { policies: namedOnce(served), doc }; };
  if (cfg.list) { log(pfp("LIST", await feeds.take(cfg.list))); return; }
  try { await feeds.start(); } catch (e) { if (e instanceof NoList) { log(pfp("ALERT", { kind: "no_list", say: e.message })); stopped(cfg.healthFile, "no_list", e.message); } throw e; }
  await feeds.poll();
  let { policies, doc } = places();
  const now = onward();
  const reader = prices = createPrices({ now, sleep, fetch, log: (l) => log(pfp("PRICE", { said: l })), store: { get: () => undefined, set: () => {} } }, { providers, markets: marketsOf(policies), devnet: true, rooms: false });

  const pusher = new PushFeedPusher({
    conn: ring, programId, set, payer, policies, prices: reader, now, live: cfg.live, log, tickMs: cfg.tickMs, ...(cfg.tickPhaseMs !== undefined ? { tickPhaseMs: cfg.tickPhaseMs } : {}), landWaitMs: cfg.landWaitMs,
    lowBalanceLamports: Math.round(cfg.lowBalanceSol * LAMPORTS_PER_SOL), ...(cfg.healthFile ? { healthFile: cfg.healthFile } : {}), ...(cfg.archiveDir ? { archiveDir: cfg.archiveDir } : {}),
  });
  pusher.setPolicies(policies, doc);
  await retryTransient("init", () => pusher.init(), { log }); // refuses to start when this key is not a live key of the set

  const send = async (ixs: TransactionInstruction[]) => {
    const c = at(), bh = await c.getLatestBlockhash("confirmed"), tx = new Transaction({ feePayer: payer.publicKey, blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight }).add(...ixs);
    tx.sign(payer);
    const sig = await c.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 3 }); // the node that simulates may lag the one that leads
    // poll over HTTP (confirmTransaction opens a websocket, which the free RPC rate-limits)
    for (let i = 0; ; i++) {
      const st = (await c.getSignatureStatuses([sig])).value[0];
      if (st?.err) throw new Said("lookup table transaction failed");
      if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return;
      if (i >= 40) throw new Said("lookup table transaction not confirmed in time");
      await sleep(1_000);
    }
  };
  const lutOpts = { conn: { getSlot: (c?: Commitment) => at().getSlot(c), getAddressLookupTable: (a: PublicKey, o?: { commitment?: Commitment }) => at().getAddressLookupTable(a, o) }, payer, file: cfg.lutFile ?? `pfp-lut-${key}.json`, live: cfg.live, log, send };
  const wanted = () => [set, ...policies.map((l) => new PublicKey(l.policy.feed))], lut = await ensureLut({ ...lutOpts, want: wanted() });
  pusher.setLut(lut);

  let stopping = false;
  for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, () => { if (stopping) process.exit(1); stopping = true; log(pfp("STOP", { signal: s })); pusher.stop(); });
  if (cfg.once) {
    await sleep(FIRST_LOOK_MS); const r = await pusher.tick();
    log(pfp("TICK", { once: true, sent: r.sent, batches: r.batches.length, skipped: Object.entries(r.skipped).map(([m, w]) => `${m}=${w}`).join(","), notDue: r.notDue.join(",") })); reader.stop(); return;
  }
  const table = lutKeeper(lutOpts, lut, (l) => pusher.setLut(l));
  // its own loop: a slow log walk or a table extension never delays a beat
  void (async () => {
    while (!stopping) {
      await new Promise((r) => { setTimeout(r, cfg.feedsEveryMs).unref(); });
      try { await feeds.poll(); ({ policies, doc } = places()); reader.set(marketsOf(policies)); pusher.setPolicies(policies, doc); void table.want(wanted()); }
      catch (e) { log(pfp("FAIL", { stage: "userfeeds", err: errText(e) })); }
    }
  })();
  // a feed that never had a price does not wait for the beat
  reader.onReading = (id) => { if (pusher.waits(id)) void pusher.tick(); };
  await pusher.run(); reader.stop();
}
/** a run of one beat waits this long for the mean of the last looks */
const FIRST_LOOK_MS = 26_000;
process.on("unhandledRejection", (e) => log(pfp("FAIL", { stage: "unhandled", err: errText(e) })));
main().then(() => process.exit(0), (e) => { log(pfp("STOP", { err: errText(e) })); process.exit(e instanceof NoList ? 3 : 1); });
