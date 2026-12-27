# PushFeed pusher (devnet)

Off-chain pusher for the on-chain PushFeed program (`Companions.PushFeed`; k-of-N lower median across pushers). One process = one ed25519 key, which is also
its fee payer. A Post names one set, so one process serves one set (one policy dir): run one process per set per key. Run N >= 3 copies on >= 2 hosts with different keys; they share nothing and need no coordination. **Devnet only.**

Each tick (default 2 s): read the set and every feed in one RPC call -> fetch each distinct source once (independently) -> one value per market ->
`Post` for the due markets (a Post still in flight is waited for; moved > `moveBps` since this pusher's last landed post, or `heartbeatSec` elapsed; never posted yet = due).
Batches are split by **measured** serialized size (<= 1232 B) and at most 28 entries; legacy tx when it fits, else v0 with the pusher's own lookup table
(created / extended once at startup with `--live`). No compute-budget instruction is added (saves 32+ B; ~2-4k CU per entry is well inside the default).

## Run

```
npm run lean-pushfeed-pusher                 # dry-run: prints `PFP DRYRUN ...` for what it would post, sends nothing
npm run lean-pushfeed-pusher -- --once       # one tick, then exit
npm run lean-pushfeed-pusher -- --live       # sends (also creates / extends the lookup table)
```
Refuses to start when: any RPC endpoint (primary and every fallback) does not report the devnet genesis (mainnet is always refused); the key is not a
**live** key in the set; the policy dir is empty (allowed with `PFP_USER_FEEDS=1`) or a policy is invalid; a policy has a `pool` source and `PFP_POOL_RPC_URL` is unset.

## Environment

| var | meaning |
|---|---|
| `PFP_RPC_URL` (+ `PFP_RPC_FALLBACKS`, comma list) | devnet RPC for reads/sends; every endpoint's genesis is checked at start and before each switch |
| `PFP_EXPECT_GENESIS` | override the expected genesis (local validator); mainnet's is refused |
| `PFP_KEYPAIR` | pusher key file (JSON array; owner-only mode); never printed |
| `PFP_PROGRAM_ID`, `PFP_SET` | PushFeed program and the set account this pusher posts to |
| `PFP_POLICY_DIR` | allowlist dir of `*.json` policies, all for the one set in `PFP_SET` (examples: `config/pushfeed/devnet/major`, `.../longtail`) |
| `PFP_POOL_RPC_URL` | read-only RPC for `pool` sources (pools live on mainnet; this connection only calls `getMultipleAccountsInfo`) |
| `PFP_RPC_SHARE` (0.3) | fraction of the free RPC's published per-method quota this process may use (keep-alive sockets + `rpc-pacer`); several pushers share one IP |
| `PFP_SOURCE_CACHE_DIR` | opt-in, unset = every process fetches its own sources. A directory shared by all pushers **on one host**: one small JSON file per `sourceId` (CoinGecko / Jupiter / Hermes only; pool and fixed are never cached). A source is fetched only when its entry is older than the kind's pacing interval (hermes 1 s, jupiter 4 s, coingecko 10 s); an HTTP 429 is cached too, so every process leaves that source alone for 10 s and keeps serving its last good quote, which keeps its own timestamp and ages out at `maxAgeSec` as before. Writes are atomic (temp file + rename); an unreadable or foreign file counts as a miss and a cache problem never stops the pusher (`PFP SOURCECACHE ... err=`, once). Not for several hosts: each host needs its own dir |
| `PFP_TICK_MS` (2000, 1000-60000), `PFP_LAND_WAIT_MS` (10000) | tick spacing; how long a sent Post may stay unseen on chain before it counts as failed |
| `PFP_TICK_PHASE_MS` (unset, 0-3600000) | unset = ticks `PFP_TICK_MS` apart from start-up, as before. Set = every tick (the first too) starts on the wall clock at a multiple of `PFP_TICK_MS` plus this phase (taken mod the tick); a tick that overruns its slot skips to the next slot, never a burst. Give each key its own phase (devnet soak: tick 30000, key i: `2000*i`, longtail set `+15000`) so the k-th key's Post lands inside the set's age window of the earlier ones and the feed is refreshed once per tick with one send per key per set |
| `PFP_HEALTH_FILE` | JSON health snapshot, written every tick |
| `PFP_ARCHIVE_DIR` | audit archive dir (live only) |
| `PFP_LUT_FILE` | file that remembers this pusher's lookup table address (default `./pfp-lut-<key8>.json`) |
| `PFP_LOW_BALANCE_SOL` | low-balance alert threshold (default 0.5) |
| `HERMES_URL`, `HERMES_KEYCHAIN_SERVICE` [+ `_ACCOUNT`], `HERMES_KEY_FILE`, `HERMES_API_KEY` | Pyth Hermes (Bearer key; public Hermes answers 401 without one) |
| `JUPITER_API_KEY`, `JUPITER_URL` | optional; keyless uses `lite-api.jup.ag` (0.5 RPS: the hub calls it at most every 2.5 s) |
| `COINGECKO_API_KEY`, `COINGECKO_PLAN` (`demo`\|`pro`), `COINGECKO_URL` | optional; keyless works (called at most every 10 s) |
| `PFP_ALLOW_FIXED=1` | allow the `fixed` source (tests only) |

## Feeds of version 2 (the stack on the rewritten Core)

The pusher reads the version of a feed from its first word and serves both. On a version 2 feed the program itself limits how fast markets follow the price, so the pusher posts
the price it sees, without its own move limit. A feed of version 1 keeps the pusher's limit (`last-price.ts`).

| var | meaning |
|---|---|
| `PFP_RELAY_PROGRAM` | with `PFP_USER_FEEDS=1`: find the feeds of launched markets through the FeedRelay of that stack instead of an OracleAdapter (then `PFP_ADAPTER_PROGRAM` is not needed) |

A feed is made by the feed admin (`InitFeed`, with the token's policy hash and the open-interest cap in USD), not by whoever launches the market.
Two pushers agree only when their prices are within the set's `bandBps`. They read at different moments, so in a very fast market (more than about 15 % a minute) they can be further apart, and
then no price is made. We use the widest band the program allows, 100 bps.

## Policy

`policyHash = sha256(JCS(policy))` (RFC 8785, our subset: objects, arrays, strings, finite numbers); `policyTag` = first 4 bytes of the hash, little-endian u32.
A market is served only when the on-chain `feed.policyHash` equals the hash of a policy file read from the policy dir at start-up (otherwise `PFP SKIP reason=allowlist`, never posted). Editing or removing a policy file takes effect only after a restart (user feeds, below, are the exception: they come and go while running).
A pending `SetPolicy` on a feed logs `PFP ALERT kind=setpolicy_pending`. The feed must also belong to `PFP_SET` and carry the policy's `unitExp`.
Hashes of the example files are pinned in `policy.test.ts`; any edit changes the hash and needs a new on-chain `SetPolicy`.

```
{ "market": "SOL-USD", "feed": "<feed pubkey>", "class": "major"|"longtail", "unitExp": -6,
  "sources": [ {kind, ..., "maxAgeSec": N}, ... ],            // 2-6; birdeye / CEX kinds are rejected
  "maxSpreadBps": 100, "minSources": 2, "moveBps": 10, "heartbeatSec": 8 }
```
Sources (`price` = USD; the pusher stores `round(usd * 10^-unitExp)`, so `unitExp` -6 = E6):
- `{"kind":"pyth-hermes","feedId":"<64 hex>"}` time = publish_time
- `{"kind":"jupiter-v3","mint":"<mint>"}` Price API v3; no timestamp, so time = arrival
- `{"kind":"coingecko","coinId":"solana"}` simple/price; time = `last_updated_at` (often 30-60 s old: size `maxAgeSec` for it)
- `{"kind":"pool","dex":"raydium-amm-v4"|"raydium-clmm"|"raydium-cpmm"|"pumpswap"|"orca-whirlpool"|"meteora-dlmm"|"meteora-damm-v2","pool","baseMint","quoteMint","baseDecimals","quoteDecimals","twapSec":15..30,"quote":{...leg}}`
  pinned pool account (mints must match or the read fails); optional `quote` leg converts the quote token to USD (e.g. SOL/USDC); without it the quote token
  is taken as 1 USD. The value is a TWAP of the last `twapSec` of reads; each read holds until the next; with user feeds on for at most 1.5 ticks plus 1.5 times what one lap over all pools takes under the call limit (200 feeds with 3 pools each: 12 s), so that after a hole in the reads the price from before it says nothing; less than half the window covered = no price.
  Liquidity floor ($5,000, user feeds): what lies on the quote side. Whirlpool, CLMM and DAMM v2: no more than the liquidity at the price is worth there. Known limits: a very narrow position is large at one price and costs little (only the ticks around the price would show that); a Meteora DLMM pair can have empty bins at its price, and they are not read, so it counts as $0: a user's token gets no price from it, only from its other pools. Do not make user feeds on DLMM pairs alone.
- `{"kind":"fixed","price":N,"ageSec":N}` tests only.

Value: median of the fresh prices (even count: mean of the middle two, rounded down); with one pool and Jupiter the pool's average, held to within 1.5 % of Jupiter's price. When the two are more than 5 % (`FAR_BPS`) apart, nothing is published. With exactly two pools the thinner one is enough to stop the price: when it is more than `maxSpreadBps` (2 %) from the other, nothing is published although the other pool and Jupiter agree. That costs whoever does it about 1 % of its quote side for each push (calculated, not measured) and moves no price; the market waits. From three pools on the odd one is left out. Jupiter does not answer: its last price goes on holding the pool for 5 minutes (`QUIET_MAX_SEC`), at the 1.5 % edge however far the pool goes, with the pool's time; then nothing is published. The pool alone is never the price. `ALERT kind=jupiter_silent` after 60 s, `quietSec` in the health file; `conf` = half (max - min); `pubTime` = the oldest used source time.
A source older than its own `maxAgeSec` (or errored) is dropped, never carried. No value (skip + metric) when fewer than `minSources` are fresh, spread >
`maxSpreadBps`, `conf*1e4 > confCapBps*price` (read from the set), the oldest source is older than the set's `maxAgeSecs`, or `pubTime` would be older than
this key's stored post. `maxAgeSec` of every source should therefore stay below the set's `maxAgeSecs` (20-60 s).

## User-token feeds (`PFP_USER_FEEDS=1`, off by default)

Feeds announced in the feed log (`user-policy.ts`, shared byte for byte with the app; a golden file pins the hashes) are served without a restart, up to 200.

| var | meaning |
|---|---|
| `PFP_USER_FEEDS=1` | on; `PFP_POOL_RPC_URL` is then required and the policy dir may be empty |
| `PFP_ADAPTER_PROGRAM`, `PFP_CORE_PROGRAM` | required: OracleAdapter and Core program ids (to see which feeds a market uses) |
| `PFP_USER_FEEDS_MS` (10000) | feed log poll |
| `PFP_USER_FEEDS_STATE` | cursor and accepted feeds (default `./pfp-user-feeds-<key8>.json`); deleting it only means reading the log again |

- A memo counts only when the feed account is owned by PushFeed, is on `PFP_SET`, has the memo's unit and stores the expanded policy's hash. A `wake` counts only when the PushFeed root admin signed it.
- A feed is pushed while it was created or woken < 60 min ago, or an Active Core market reads it (checked every 60 s: each market once however many adapters name it, at most 1,000 per check: first one live market of each feed, then one market of each feed in turn, so no feed's markets crowd out another's; either leg and either layout of the adapter counts). A market is taken as gone at the eleventh check in a row that does not find it.
- A user feed's policy carries `maxMovePerMinBps` 1000: a Post is held within 10 % per minute of the feed's on-chain price, counted from its `publishSlot` (400 ms slots, pro rata, at most 18 s = 3 % in one step), and within 10 % of every on-chain price the pusher read in the last minute. When those are too far apart for both, the price stays where it is. Logged as `ALERT kind=move_limited`. The key is optional in a file policy.
  - Time without a price is not saved up: after any gap the feed goes on from its last price, 10 % in the first minute. Only a feed's first price ever is not held (and what a pusher takes for it, see below). So a feed that slept while its token moved needs time to catch up: at 10.5 s ticks 2x takes about 8.5 minutes, 0.05x about 30.
  - A pause clears the price on chain. The feed then publishes the price it had and goes on from there: the price of the last aggregation, as the pusher read it or as the program logged it (`last-price.ts` finds the transaction by the slot and the number of that aggregation; asked in the background from the first paused read on, again every 15 s, logged as `LASTPRICE`). Until it is found, the posts from that aggregation stand in if they still make a quorum inside the band. Without either the pusher posts nothing (`SKIP reason=no_base`) until the others have published. A post alone never counts, so fewer than k keys never set the price. Anyone can put transactions on a feed. That can delay the search, not stop it: each try reads up to 5,000 further back and the next one goes on from there; a price the logs name exactly counts whatever else is in its block. The feed stays without a price when no pusher read that price and either no node has the transaction any more, or its logs do not name the price exactly (another feed of that Post had no quorum) and a second transaction in its block cannot be read or could be meant too. The way out is then a new feed.
  - A read that shows a state more than 750 slots older than one already seen is refused and changes nothing (`SKIP reason=old_read`); so is, also right after a start, one that was made more than 150 slots before the slot of the blockhash the Post would go out with. The minute is kept by the pusher's own clock, not by the slots nodes name.
  - "10 % per minute" is a target, not a proof: each pusher keeps to it on its own, and two that see different sources can add up. Limits by case, for the worst source and timing:
    - No pusher restarts: 15 % in any 60 s, 9 % in one write. Found by search (13.9 % and 7.7 %), not derived. Includes pauses, missed ticks, old reads, slots named too high and one bad key.
    - Two or more pushers restart: 30 % in any 60 s, 22 % in one write. A pusher that starts has no memory of the last minute, and its first read may be up to 150 slots old. It then goes on from a price a minute old: when the feed fell 10 % in that minute, the next write can be 1.03 / 0.9 (14.4 %) and the 60 s 1.1 / 0.9 (22.2 %), which a search also reached; when it fell 15 %, 21 % and 29 %.
    - No limit holds in two cases. (a) The first seconds of a new feed: two pushers whose reads are from before its first price each post a second first price. (b) Two pushers that have just started, when a node gives them an old state and says it is new.
    - `move-limit.test.ts` checks the first two on random orders of the same faults. Below about 100 units of price one step is one unit.
  - When the other pushers moved the feed further than a pusher's own limit allows, that pusher posts the feed's price (not its source's) until the minute has passed.
  - With two pools, one that is more than `maxSpreadBps` from the other stops the feed, so a thin pool can hold it up; it cannot make it jump. Of three or more, one that is far from the others and from Jupiter is left out (see Value).
- A pool source of a user feed whose quote-side vault is worth < 5,000 USD is an error, not a price.
- New feeds are added to the lookup table in the background (a full table is replaced); until then they are ordinary keys in the Post. Up to 4 Posts are sent at once.
- First price after a pickup needs half a TWAP window (10 s) of pool reads, i.e. at least two ticks: run a user set with a short `PFP_TICK_MS`.
- Size: a round for 200 feeds is 6 to 18 pool-account calls (1 to 3 pools each) and 4 Jupiter calls. The pool reader never plans more calls per 10 s than `PFP_RPC_SHARE` of the free limit (0.3 = 15): rounds get further apart, and what does not fit goes first in the next round while its last reading ages. 200 feeds with 3 reserve pools each at share 0.3: 196 have a value on every tick; with 1 pool, or at share 1, all 200. Keyless Jupiter (0.5 RPS) is not enough for many feeds: set `JUPITER_API_KEY`. With a keyed `PFP_POOL_RPC_URL` set `PFP_RPC_SHARE=1`.
- The feed log is read again from its start ten minutes after the first reading and then every hour, restarts or not: a node that leaves old entries out gives an answer that looks complete.
- A failed pool call (one of several, or all) leaves the last readings in place with their own time until `maxAgeSec`; a pool account that is gone is an error at once.
- Also for file policies, with `PFP_USER_FEEDS` unset: Posts of one tick go out up to 4 at once (none starts after a failed one); a partial HTTP 429 keeps the known quotes; a full lookup table is replaced; a failed pool call keeps the last readings;
  pool reads stay inside the `PFP_RPC_SHARE` budget; Raydium CPMM prices leave out creator fees.

## Logs, health, audit

- Every log line is `PFP <EVENT> k=v ...`: START, SKIP (market, reason, detail), DRYRUN, POST, LAND, FAIL (stage=post|balance|tick), SOURCE (kind ok/err on change), LASTPRICE (after a pause),
  ALERT (`kind=` low_balance | key_not_live | setpolicy_pending | entry_skipped_onchain), FEED / REFUSE / WAKE / POLICIES (user feeds), RPC, LUT, STOP. Repeats of the same SKIP/ALERT are rate-limited to one per 30 s.
- Health file: `{pusher, keyIdx, dryRun, ticks, payerLamports, payerLow, consecutiveTxFailures, txLanded, txFailed, lastError, sourceKinds, markets: {M: {lastValue,
  sourcesFresh, sourcesTotal, lastLandedSlot, onchainPostSlot, skips{reason:n}, consecutiveFailures, servable, lastReason}}}`.
- Audit: per Post, `digest = sha256(JCS({v,pusher,tickSec,markets:[{market,feed,policyHash,sources:[raw reads],value}]}))` goes in the Post data; the same document is
  appended as one JSON line `{digest, doc}` to `$PFP_ARCHIVE_DIR/<first 8 hex of digest>.jsonl` (live only; R2/S3 later).
- RPC: one keep-alive `Connection` per endpoint URL for the life of the process (reads, blockhash, send, balance, LUT, and the genesis checks all share its 3 sockets). The free endpoints answer `429 Connection rate limits exceeded` **and close the socket** (`connection: close`), so an immediate retry is one more new connection into a limiter that is already over its connection rate: the pusher's pacer does not retry that 429 but holds every method of the limiter for its `Retry-After` (10 s, +0-50 % jitter); the tick fails and the next one goes on. A failed `getLatestBlockhash` starts a back-off (2 s doubling to 30 s) with no call while it lasts; a blockhash fetched < 40 s earlier is reused meanwhile so the Post still goes out (a blockhash lives ~60 s).
- Behind the shared `rpc-gateway` (`http://127.0.0.1:8821/pushfeed`, one upstream budget for every service on the host): set `PFP_RPC_URL` to the gateway URL and no `PFP_RPC_FALLBACKS`. `http://` goes through the plain fetch (the keep-alive pool is https-only), which is fine for loopback; the gateway keeps the upstream sockets, coalesces, and absorbs the 429s, so the pusher's own pacer never has to act (at a 30 s tick one process makes at most 1 getMultipleAccounts + 1 getLatestBlockhash + 1 sendTransaction per tick and 1 getBalance per minute, far inside its caps). The genesis check goes through the gateway too (the gateway caches it).
- Landing is read back from the feed on a later tick (our key's record has a newer post slot and a pubTime >= ours): no per-transaction status polling (the free RPC allows ~10 `getSignatureStatuses` per 10 s per IP), and a tick never waits for a confirmation. A market with a Post in flight is not re-sent. Unseen after `PFP_LAND_WAIT_MS` the status is asked once: failed / dropped = `PFP FAIL stage=post` and the market is re-sent; confirmed but our record did not move = the program skipped the entry (`PFP ALERT kind=entry_skipped_onchain`), retried at the heartbeat.

`client.ts` is a verbatim copy of `pushfeed-build/wt/companions/client/pushfeed.ts` (see its header); re-copy it, don't edit it. Tests: `npm test`
(`src/lean/pushfeed/*.test.ts`; pool decoders are checked against real mainnet account bytes in `__fixtures__/pools.json` and `pools-user.json`).
