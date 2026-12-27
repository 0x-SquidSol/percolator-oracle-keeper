# Lean keeper (`src/lean-keeper.ts`)

Keeper for Toly's **percolator-lean** Core + `oracle_adapter` (pinned deployed rev `d8dee78` / lean-svm `4adb202`; see
`~/orch-lab/kb/lean/README.md` UP-011). A separate process from the v2.2 `cross-cluster` keeper: it shares only the RPC
failover (`src/rpc-failover.ts`, keeper#548), the health-file writer and the alerting conventions.

## Why a keeper is mandatory

* A **bankrupt liquidation (mode 0) pays the liquidator 0**, so nobody has a profit motive to run it.
* A market whose oracle has not been cranked for `maxStaleness` slots (1..9000, about 1 h) can be wound down by anyone (Op 14).
  While it is stale, only mode-1 reduces work; opens, liquidations and hand-offs need a fresh oracle.
* A winner's `RefreshLeg` is paid from the market's realized pool (or fronted by insurance); losers must be refreshed while
  they can still pay.

## What runs

| loop | code | what it does |
|---|---|---|
| price, one per market | vendored `QuoteKeeper` (Toly) | spot sources -> `SpotGuard` -> `decidePush` (gap >= `LEAN_THRESHOLD_BPS`, liveness heartbeat at `LEAN_HEARTBEAT_FRACTION` x `maxStaleness`, feed age) -> `AdapterPushHook.push` = [feed post, `oracle_adapter` Crank]. The core clamps each push to `maxMoveBps`; big moves go out as capped steps back to back. |
| crank, one for all markets | `src/lean/liquidation.ts` around Toly's vendored `planTick` / `planTakeoverSlice` | discover portfolios with a leg on a served market, evaluate every leg with the exact port of the program's settlement, `RefreshLeg` of losing legs, `Liquidate` mode 1 (solvent takeover, slices) and mode 0 (bankrupt), simulate-then-send, per-action backoff |
| stale oracle | `LeanLiquidator.checkStale` + health | ALARM per market once an ACTIVE market's oracle age passes `maxStaleness` (or the market is not ACTIVE). The price loop's liveness push is what prevents it; the keeper never winds a market down. |

Price sources: `LEAN_PRICE_SOURCE=pyth` (default) = real Pyth through Hermes, cross-checked against Coinbase/Kraken, posted
and cranked by Toly's `PythAdapterPusher` (needs a Pyth-receiver-owned feed account, i.e. a real-Pyth deployment).
`LEAN_PRICE_SOURCE=mock` = **test fixture**: prices from a JSON file, written into Toly's `mock_pyth` devnet feed account
(or, on a local simnet, with the surfpool cheatcode), then the real adapter crank. Refused on mainnet in `config.ts`.

Long-tail markets (our own DexScreener/Jupiter sources + mark smoothing) plug in as another `SpotSource`; **not wired in
this PR** (see "Not covered").

## Roles

`LEAN_ROLE=all` (default) runs the price loops, the crank (and the relay crank when configured). `price` runs only the oracle
pushes, `crank` only refresh/liquidate: two independent processes (as the v2.2 keeper's `KEEPER_ROLE=pusher`), so a crank
outage cannot stop the oracle and vice versa. `relay` runs only the FeedRelay crank below.

## FeedRelay markets (`src/lean/relay.ts`)

A launcher market whose `oracleAuth` is the FeedRelay PDA (mode 1, companion `Companions/FeedRelay.lean`) is moved by the
relay's permissionless `Crank` (op 3): price step by Toly's `computeCrankStep`, premium funding from Core's own `premiumEwma`,
one CPI into Core `UpdateOracle`. Nobody pays for that crank, so the keeper does. `LEAN_RELAY_FILE` (or `manifest.feedRelay`) =
`{ "program": "<relay program>", "markets": [{ "name", "symbol", "cfg", "market" }] }`. Per tick ONE `getMultipleAccounts`
reads every relay's cfg + market + source; a market is cranked when its price gap passes `LEAN_THRESHOLD_BPS`, its oracle age
passes `LEAN_HEARTBEAT_FRACTION` x `maxStaleness`, or funding is due (open interest on both sides, funding enabled,
`LEAN_RELAY_FUND_MS` since the last crank; up to `LEAN_RELAY_CONCURRENCY` (4) markets are cranked at the same time; funding accrues only when a crank lands, in chunks >= the relay's `minFundDt`).
Mock source (`LEAN_PRICE_SOURCE=mock`, prices from `LEAN_RELAY_TARGETS_FILE`): the source price account is written in the same
transaction. A halted relay (guardian `SetHalt`) is reported, never cranked; the log line of every crank shows the relay's own
`cumFundE6` / `crankCount` before and after. The relay client is vendored from the companions repo
(`src/lean/vendor/companions/PROVENANCE.json`, sha256-pinned by a unit test).

## Free public RPC (devnet): what the endpoints really do

Measured on 14 Dec 2026 from one IP (response headers `x-ratelimit-*`): `api.devnet.solana.com` and `devnet.rpcpool.com` are ONE
limiter (the per-method counter continues across the two hosts), metered per method per ~10 s window (getSignatureStatuses 10,
sendTransaction 20, getProgramAccounts 10, getAccountInfo / getMultipleAccounts 50, getLatestBlockhash 100, getSlot /
simulateTransaction / getBalance 150, whole IP 250) and per new connection (40), and they shed 15-30 % of requests with
`429 Retry-After: 10` in short bursts even far below those limits. The public OnFinality endpoint answers 429 to everything,
Tatum's gateway allows 5 requests per minute, dRPC / Ankr / Alchemy need a key. So "rotating free endpoints" adds resilience to
one host's outage, not quota. What the keeper does about it (all on by default for devnet/mainnet, off for a local simnet):

* `lean/rpc-pacer.ts` under the failover: per-method sliding windows at `LEAN_RPC_SHARE` (0.6) of the limits, shared limiter
  groups, Retry-After holds, and jittered retries of a transient 429 (3 x, 0.7 s doubling) so the failover is not asked to park
  the endpoint for 10 s because of one shed request. A spent quota (not transient) is never retried.
* `lean/keepalive-fetch.ts`: long-lived TLS connections instead of undici's 4 s keep-alive. Reads and blockhashes share `LEAN_RPC_SOCKETS` (3). Simulations have 4 of their
  own, sends 12, portfolio scans 6, status lookups 3 and block heights 2, so one kind that gets no answer never takes the sockets of another. A simulation, a status lookup and a block height are
  ended after 8 s, a send after 20 s, anything else after 30 s of silence.
  An http endpoint (a local gateway) does not use these pools: a gateway needs the same separation in its own upstream pool.
* Requests that were under way together when an endpoint fails count as one outage: they do not double its pause (`src/rpc-failover.ts`).
* One `getMultipleAccounts` per crank tick: after a full read every `LEAN_DISCOVER_MS`, only portfolios with an open leg (plus the
  takeover portfolios, the payer and the markets) are read (`LEAN_SNAPSHOT=active`, default with `LEAN_DISCOVERY=dex`); the slot
  is the call's context slot. `LEAN_SNAPSHOT=full` reads everything each tick.
* `LEAN_CONFIRM_POLL_MS` (1500 on devnet) for the signature-status poll (it was 400 ms = 25 calls per 10 s against a limit of 10).
* The stats line prints the calls per method, delayed calls, 429s seen and absorbed.

## Run

```
LEAN_MANIFEST=<lean-v2-deploy manifest.json>  LEAN_CLUSTER=local|devnet   LEAN_RPC_URL=...  LEAN_RPC_FALLBACKS=url1,url2|off
LEAN_KEYPAIR=<liquidator key: fee payer, takeover-portfolio owner, receives the liquidation fee>
pnpm lean-keeper            # DRY: every transaction is simulated, nothing is signed or sent
pnpm lean-keeper --live
```

Other env: `LEAN_SYMBOLS`, `LEAN_TARGETS_FILE` + `LEAN_FEED_KEYPAIR` + `LEAN_LOCAL_ADMIN_RPC` (mock), `LEAN_POLL_MS` (2000),
`LEAN_PRICE_POLL_MS` (1000), `LEAN_THRESHOLD_BPS` (10), `LEAN_MIN_INTERVAL_MS` (10000), `LEAN_HEARTBEAT_FRACTION` (0.4),
`LEAN_MAX_PUSHES_PER_HOUR` (600; Toly's default 120 stops a >6 % move halfway at a 5 bps clamp), `LEAN_HEALTH_FILE`.
The cluster is asserted by genesis hash before anything is signed (`local` = loopback + a genesis that is neither
devnet nor mainnet). **Mainnet needs `LEAN_CLUSTER=mainnet-beta` and `CONFIRM_MAINNET=yes` (and `--live` to sign; default is DRY); see `lean-keeper-mainnet.md`. This branch was proven on local/devnet only.**

## Health

`LEAN_HEALTH_FILE` gets `{ writtenAt, source, health }` every 2 s: `code` 0 ok / 1 degraded / 2 failing / 3 blind. Degraded
reasons: see "Liquidator alarms" below. Code 2
= three crank ticks in a row failed or no success for `max(60 s, 10 polls)`; the price loops report 3 when the Market cannot
be read for 10 s. `rpc` carries the failover snapshot (active endpoint, switches).

## Vendored code

`src/lean/vendor/percolator-cli/` is `aeyakovenko/percolator-cli` `src/lean` at `e522b98`, byte for byte (sha256 per file in
`UPSTREAM.json`; same pin and same bytes as the lean-sdk lane's `@percolator/lean`, so this directory can later be replaced by
that package). `pnpm lean:vendor-check` (also a unit test) fails on any local edit that is not recorded; behaviour changes go in `src/lean/*.ts`. Files the devnet-track programs force us
to change (account sizes, the health test of Liquidate) are listed in `UPSTREAM.json` `localChanges` with the reason and the upstream sha256; `--record` updates their sha256.
Re-sync: `node scripts/sync-lean-upstream.mjs --from <percolator-cli clone>`.

## How the liquidator plans

A tick never waits for a transaction. It asks for the fate of everything it has open (one call, waited for 3 s at most; a later answer is used by the next tick), reads, plans the whole tick on one projected state, simulates and sends
in parallel, and returns. The next tick comes after `LEAN_POLL_MS`, or after one confirm-poll interval while a liquidation is open or queued.

The only memory of its own actions is one record per signed transaction; the same list is the restart journal (`LEAN_INFLIGHT_FILE`). A read may be old, so the plan
corrects it for what it cannot show yet. The rules compare slots; the only timer is the 3 s before a turn in rule 3:

1. A victim is left alone while a transaction of ours on it is open, or landed in a slot the read has not reached.
2. A takeover portfolio is shown with our own credits added for every transaction its read has not reached.
3. A transaction names every leg of its takeover portfolio, so while one is open the set of legs must not change: the portfolio takes only markets it already holds or,
   if the open one gives it a new leg, only more of that market and side. A leg that has waited 3 s only for this gets the portfolio next: nothing else enters it before.
   A leg at least twice as large as all that is open into the portfolio gets it at once, without the 3 s.
   There is at most one such turn per 10 slots, and legs that were refused before share one of their own, so legs that always refuse cannot shut a market out. A
   transaction that has not landed 30 slots after it was signed counts as lost for its portfolio (not for its victim, see 1), except for a leg less than half its size, and
   except when a second one is lost there too. If it lands after all, one of the two fails, and that victim waits until the failure is final.
4. Only a bank at least as new as the plan can refuse a plan. An older bank, no answer in 1.5 s, or any error of a node or of our own RPC layer is no verdict: a
   **liquidation is sent and the program judges it**. A refresh is sent only on a verdict; it gets 8 s for one, without holding up the tick (which waits 1.5 s at most).

An open transaction is settled only by the chain: confirmed; an error once it is **finalized**; or unlanded once its blockhash provably expired. Until then the same bytes are sent
again every 2 s; the tick waits 0.5 s for a node to take them and then goes on. At most 12 hand-overs are under way at once, half of them kept for liquidations no node has taken
yet; what finds no free hand is not signed, so a slow endpoint gets no line of ageing transactions. A hand-over is repeated after 8 s and given up after 20 s. There is no preflight: our own simulation replaces it. At most 4 liquidations are signed per tick, one per victim. A refused leg goes behind the others; after three
refusals one such leg per tick is tried.

Portfolio discovery never holds up a tick: a scan gets 1 s, then its result is used by a later read. If scans fail, the known portfolios are served as before and health says so.

Among portfolios that can take a whole leg the one with the most free capital is used, so a pool shares what it takes over. An untagged pool keeps its last flat portfolio for
the other side as long as another one can take the leg.

A slice leaves 1 % of the takeover portfolio's equity unused, 5 % after a refusal or on a read known to be 4 or more slots old, 16 % after more. If nothing fits with that much room the
smaller margin is used.

`src/lean/sim/` is a simulator of all this (chain, lagging nodes, lost sends, restarts) that runs the real liquidator source on a virtual clock. Try a case of your own in `sim/invariants.ts`.

## Which Core is deployed: `coreRules`

Top-level key of the stack manifest (`LEAN_STACK_MANIFEST`; without a stack manifest, of `LEAN_MANIFEST`). It names the health test Liquidate makes on a leg without bad debt:

* `leg-v1` (also when the key is missing): the leg alone, free capital + its locked margin + its PnL < its MM.
* `portfolio-v1` (devnet track): the whole portfolio, equity < total MM, or in mode 1 the leg's own equity < half its MM; a leg at or above its own MM can only be taken while no other
  leg is under its MM. An unpaid gain counts as equity while its market is ACTIVE and fresh, also the gain of a closed leg (whose market the keeper then adds to the transaction).

Any other value stops the start. Set it in the same step as the Core upgrade and restart the service; without a restart the keepers change over after the next discovery pass. With the wrong
value the log says `coreRules ... is not the health test of the deployed Core` when the program refuses 116; a keeper left on `portfolio-v1` with the old Core gets no refusal, it misses legs.

A victim that is healthy only because of an unpaid gain is not sent. The losers of that gain's market are settled first (RefreshLeg, or mode 0 when bankrupt, which winds the market down once
its buffer is empty and so ends the credit), then the victim is judged again on the next read. That is at most 4 extra refreshes per tick, one per losing leg in 25 slots.
A loser whose cash is itself an unpaid gain gets its winning legs refreshed first in the same transaction, unless insurance would front one of them. There is no daily limit: `planned for unpaid gains`
in the log counts these refreshes. While the price keeps moving for the victim, its newest gain can stay unpaid.

`src/lean/portfolio-rule.test.ts` checks both rules against the two real programs (`scripts/golden/`).

## Takeover portfolios

Liquidate mode 1 credits the victim's side to the takeover portfolio, and the program refuses a portfolio that holds the opposite side on that market. This keeper never unloads a slice.
So split the pool by side, and **use at least two portfolios per side** (the keeper warns at start if there are fewer): with one, legs on different markets wait for each other's
sends. In 96 simulated falls on 2 or 4 markets the bad debt was $1,678 with one portfolio per side, $613 with two and $466 with three.

* `LIQ_PORTFOLIO_LONG` / `LIQ_PORTFOLIOS_LONG` (comma list): take over long legs only. `LIQ_PORTFOLIO_SHORT` / `LIQ_PORTFOLIOS_SHORT`: short legs only. The manifest's
  `liquidator.portfolios.long` / `.short` do the same when no `LIQ_PORTFOLIO*` env is set. A key named both ways is refused at start.
* `LIQ_PORTFOLIO` / `LIQ_PORTFOLIOS`: either side, wherever the program accepts it. They can all fill up with one side.
* A portfolio holds at most 8 markets. A whole leg is preferred over a slice, then a tagged portfolio, then one that already holds only this side, then a flat one.

**With no free takeover capital** a solvent leg under maintenance margin cannot be liquidated at all: the program allows only a takeover. It stays open until the price has used up its
margin; then the keeper closes it in mode 0, the market's buffer pays what is missing, and the other side is deleveraged. Health says so before anything is at risk
(`ALARM no free takeover capital for longs`), and `crank.freeTakeover` shows what is left per side. Add capital to a portfolio or add a funded one (owner = the liquidator key) and restart.

## Known costs of the liquidator

Measured in the simulator `src/lean/sim/`; expect the order of magnitude, not the cents.

| Situation | Cost |
|---|---|
| Several markets fall together, one portfolio per side | see above; next to nothing when transactions land within 2 s, about 80 % of it when landing takes 6 s |
| Nothing lands for 30 to 50 s, 4 to 7 legs on as many markets, one portfolio | up to 2 liquidations fail on chain, $8 to $24 of bad debt (up to 4 failures and $33 to $44 before the rewrite) |
| A send is lost, the next leg is on another market, one portfolio | that leg waits about 13 s; if it is under half the size of the lost one, until that one lands or its blockhash expires (about 60 s) |
| The same: the victim of the lost send itself | it waits about 65 s, because signing earlier could liquidate it twice; in a fall it is then closed in mode 0 and costs $2 to $20 |
| The same: one large send lost in each portfolio, 4 to 12 legs just under half its size on other markets | those legs cost $15 to $32 in two falls |
| Only the status lookups fail for 60 s, two markets fall, one portfolio | our transactions land but look lost: a leg waits up to 60 s. Bad debt $0 at -6 bps per 0.8 s, $0.50 at -8, $8 at -12, $12 at -15 ($60 before the rewrite) |
| Status lookups or block heights get no answer at all (they hang) | they hold the tick for 3 s, again every 8 s (every 20 s over http). Up to #576 every lookup held it for 30 s: a leg falling at risk was signed after 33 s instead of 7 s, and 60 longs in a steep fall cost $1,268, now $0 (longest wait 5.6 s) |
| The same through the request pacer on a free endpoint (12 sends per 10 s) | $448 ($1,147 up to #576); that fall costs $104 there with every lookup answered, because of the send limit. Nothing at half the speed |
| A read or a blockhash gets no answer | the tick stops for up to 30 s: without them nothing can be planned or signed. Health says so after 6 s and one poll interval |
| Many small legs and one large one on another market fall together (-40 bps per 0.8 s), landing takes 2 to 5 s | the 3 s before a turn cost $1,168 with two portfolios per side and $1,614 with one in 7 falls (#576); since a large leg does not wait, $0 and $304. Nothing at half the speed |
| Price of that rule: several markets of like size fall together | 2 % more bad debt in 1,152 falls ($11,642, was $11,392), all of it when landing takes 4 to 6 s |
| Handing a transaction to the node takes 9 s for good, 60 legs in a steep fall | $5 of bad debt per fall, 48 s longest wait (before the rewrite $690, and most legs were never served); nothing in a slower fall or at 5 s |
| Every send hangs for 60 s, one endpoint | the legs are closed in mode 0 afterwards; 6 legs cost $121 ($105 before the rewrite) |
| Legs on other markets that the program always refuses, one portfolio | a leg on the held market waits up to 4 s when landing takes 1 s, 9 s at 4 s, 18 s at 8 s (3, 4 and 9 s without such legs); no bad debt |
| One RPC answer claims a slot far ahead | "reads stand still" or "slots behind" may be reported falsely for up to 56 s. If it is 50 to 151 slots ahead and a send is then lost, a leg on another market waits 29 to 54 s instead of 9 s |
| Takeover portfolios keep what they take | they lose capital while the price moves on: $20,256 in 210 worlds ($15,091 before the rewrite, which left more to the market buffer) |

## Liquidator alarms

| Health reason (code 1) | Meaning |
|---|---|
| `N at-risk leg(s) unserved` | no takeover portfolio can take them now; the log names the side and what to add |
| `ALARM <legs> at risk for Ns: <why>` | every leg at risk for over 6 s, by reason, whatever the cause; also while the ticks fail (code 2) |
| `ALARM portfolio discovery failing for Ns` | known portfolios are served, a new one at risk is not seen |
| `ALARM the last read was N slots behind ...` | over 15 slots behind the newest bank any answer came from in the last 20 to 40 s |
| `ALARM reads stand still at slot S for Ns (the tick waits for ...)` | reads have not advanced for over 6 s, or the tick itself has hung for 6 s and one poll interval; the bracket names the request it waits for. Expect it often on an endpoint whose ticks take longer than that |
| `N signed tx(s) in flight > 75s` | fate unknown for longer than a blockhash lives |
| `ALARM b of the last n liquidations failed on chain` | at least 6 and at least 40 % in 10 min |
| `ALARM no free takeover capital for <side>s` | see above |
| `N refresh(es) backing off`, stale or non-ACTIVE market, journal not written, wrong side in a tagged portfolio, `HOLDING` | as named |

Counters in `crank`: `liqSent`, `liqFailedOnChain`, `liqUnjudged` (sent although no simulation ran on a bank as new as the plan) and `liqUnjudgedFailed`.

The failed-sends alarm: in 500 hostile simulated worlds (`sim/calib.ts alarm 101 250`) 14.4 % of liquidations failed on chain and 2 worlds raised the alarm; when the program refuses
everything it comes within a minute with 8 legs at risk. A failed transaction costs its fee and holds its victim about 13 s.

What no alarm can show: every node equally behind with nothing in flight, and a leg opened and bankrupt between two portfolio discoveries. `LEAN_DISCOVER_MS` is therefore 10000 on mainnet
with one scan of the dex (`LEAN_DISCOVERY=dex`), and 30000 with `legs` on the other clusters, which run on shared free endpoints; set `LEAN_DISCOVER_MS=10000 LEAN_DISCOVERY=dex` once devnet has a keyed one.

## Not covered

* Unloading a taken-over slice (Toly's `UNLOAD` to the OracleAmm), capital recycling and funder top-ups: a taken-over slice
  stays in the takeover portfolio (more of the same side stacks onto it while the capital lasts), health says HOLDING.
* ClearDeadLeg / wind-down completion / resolved-market claims.
* Spend budget governor (Toly's `SpendLedger`); the per-tick caps and the hourly push brake are the only limits.
* Long-tail price sources and the mark smoothing standing rule (a `SpotSource` per long-tail source; the relay crank above takes its price
  from the relay's source account).
* FeedRelay mode-0 relays (Push + the oracle adapter crank), SetHalt/unhalt (guardian only), choosing a relay source.
* Mainnet.
