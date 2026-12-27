# What the rewrite-v1 keeper remembers from one round to the next

Every field of every class in `src/lean/rewrite`, who can change it, and what it decides. `fields.test.ts` fails when a field is missing here or a row names one that does not exist.
"Ours" = the markets of the manifest, "users'" = launched markets. "Stranger" = anybody with a wallet: he can send tokens to a portfolio, trade, crank, launch markets.
Nothing in this table is part of the order of urgent work except the marks and speeds of our markets, and what the chain says about the trader himself (`plan.ts`: `atStake`, `roundsLeft`, `inTime`).

## Can delay or shape urgent work on ours

| field | who can change it | what it decides | what limits it |
|---|---|---|---|
| `Liquidator.speeds` | whoever cranks: a stranger's crank moves the mark as the program allows | rounds left, so the order among those in trouble; never who is in it | the same for all traders of a market; falls back by a fifth in a round |
| `Liquidator.apart`, `Liquidator.turn` | whoever makes the program refuse somebody's takeover in a shared transaction (a gift) | for 60 s he shares transactions only with others who were refused. `turn`: with one shared transaction in a round, which of the two groups has it | his rank and his place alone stay; neither group can take the last transaction of the other |
| `Liquidator.sent`, `Batcher.marks` | our own sends; refusals | the same kind of work on that trader is not sent twice for 8 slots (closing) or 15 (save); users' work and refreshes pause after refusals, 5 s to 10 min | urgent work of ours never pauses after a refusal |
| `Liquidator.saving`, `Liquidator.paid` | who owes a gain, or is owed one | whether he waits up to 15 slots for a gain that saves him, once in 150 slots | only when the refresh really went out; else he is taken over in the same round |
| `Outbox.recs` | our own sends; whether a leader takes them | a victim is left alone while a takeover of him may still land; the portfolio while a new position of it is not seen; more money left out after an error on chain | until its blockhash is dead (60 to 90 s). Filling blocks can bring that about |
| `Outbox.dropped` | our own sends | a read from before the newest forgotten takeover decides nothing | only a node 512 slots behind |
| `Outbox.blockedUntilMs`, `Outbox.journalError` | the disk | no takeover for 180 s after a journal that cannot be read, or while none can be written | an alarm (health code 2) |
| `Outbox.settling` | the node | the question about our takeovers never runs twice at once, separately for ours and users' | time limit of the request |
| `Chain.crowds` | the node, and whoever shares its limit | after a 429 the closings that were not sent yet wait for the next round | |
| `Chain.limit`, `Chain.answers`, `Chain.refusals` | the node, and whoever shares its limit | how many requests a round may ask, so how many takeovers share a transaction | never less than 5 a round; gone after 60 s without a refusal; not less than what the node did answer |
| `Chain.roundMs`, `Chain.left_`, `Chain.count`, `Chain.asked` | our own requests | the same: requests since the last round, left in this one, asked in the last ones | the same |
| `Chain.slack` | the node | how long an answer is waited for, 1 to 3 times 8 s | one quick answer brings it back |
| `Chain.bh`, `Chain.asking` | the node | the blockhash, for 20 s, up to 25 s when no new one is to be had; one question at a time | |
| `Chain.own`, `Bucket.tokens`, `Bucket.atMs` | our own requests, for ours only | shared transactions in a round (2 to 10), what is not urgent, the pace | urgent work never waits for it |
| `Keeper.stats` | the node | `roundMs`: after a round over 5 s fewer places; `rounds`: users' requests in one of four at least | |
| `Keeper.markets`, `Keeper.slots` | the chain | the newest answer about each market; an older one is not used | |
| `Book.rows` | the chain | the newest answer about each portfolio; one with positions is only forgotten when its own read says so | |
| `Keeper.lamports` | everybody who causes work | below `LEAN_PAYER_CRIT_SOL` nothing for users' markets | work for users is limited by `userPurse` |
| `Keeper.foreignMs` | who holds positions in markets that we do not serve | which 60 of those are read in this round: by dollars on ours times the time since the last read | nobody waits for ever |
| `Keeper.gone` | the node | a market that does not show for 2 minutes is dropped; ours come back by themselves | |
| `Keeper.unixSeen`, `Keeper.clockMs` | the chain | the time of the last block, for the age of prices | the program judges it again |
| `Registry.launches`, `Registry.served` | the chain; strangers add launches | which markets are served | ours are always in, first in every read |
| `Registry.cfgs` | the owner of our launcher | the guardian that a relay must have | a launch needs the owner of its own launcher cfg |
| `Prices.behind` | the feed | the pace: a round a second while a mark of ours follows its feed | |
| `Prices.seen`, `Prices.fundMs` | whoever cranks | whether our last crank showed; a crank for funding once a minute | |
| `Prices.feeds` | the feed | the feed's price and age, for users' takeovers | |
| `Prices.readAt`, `Prices.unsure` | our own reads; the feed | a feed that one answer did not bring keeps its price for 10 s, and gets older meanwhile; a feed with too wide a range gets no price, and that is no alarm of ours | |
| `Liquidator.hot`, `Liquidator.waiting` | who is in trouble | the pace; how many requests the next round needs on a crowded node | |

## Decides only work for users' markets, or what is not urgent

| field | who can change it | what it decides |
|---|---|---|
| `Liquidator.front` | who is in trouble on ours | users' work leaves those traders alone |
| `Liquidator.hotUser`, `Prices.behindUser`, `Keeper.heated` | users' markets | the pace while the budget is at least half full, paid by them |
| `Liquidator.refreshed` | our own sends | a loser is refreshed once a minute |
| `Keeper.userPurse`, `Chain.bucket`, `Chain.had` | everything that is sent | what users' markets may use; what is not urgent, once in 10 minutes all the same |
| `Keeper.budgets`, `MarketBudgets.of` | who trades in a user's market | transactions a minute for that one market |
| `Keeper.late` | the node | answers for users' markets that came after their round, used in the next |
| `Keeper.busy`, `Keeper.background` | the node | one scan of each kind, and one lot of users' work, at a time |
| `Keeper.served`, `Keeper.cut`, `Keeper.unseen` | strangers' launches | the markets of this round; what is over the limit; a new one brings the next round soon |
| `Keeper.moved`, `Controllers.soonMs`, `Controllers.scanMs`, `Controllers.stale`, `Controllers.rcs` | our own work; controllers of launched markets | cranks of controllers and records that say too much |
| `Keeper.told`, `Keeper.wake`, `Watch.ids` | whoever posts a price | a crank now instead of in the next round, and the next round at once. By the same rules, budgets and marks as in a round |
| `Book.lastMs`, `Book.ownMs`, `Book.failMs`, `Book.badSinceMs`, `Book.shape`, `Book.changed`, `Book.changedUser`, `Book.soon`, `Book.seen`, `Book.gap` | whoever trades | when all portfolios are listed again. Trades on users' markets do not delay the list for ours, but one list at a time: one under way for users delays ours by at most 20 s |
| `Registry.counts`, `Registry.scanned`, `Registry.lastScanMs`, `Registry.failMs`, `Registry.fails`, `Registry.short` | strangers' launches; the node | when the launcher records are listed again |
| `Payouts.nextMs`, `Payouts.ways`, `Payouts.stuck`, `Payouts.list` | who collects fees | the fees of launched markets, 2 transactions a round at most |

## More about the node

| field | who can change it | what it decides | what limits it |
|---|---|---|---|
| `Controllers.pools` | the chain | markets whose pool was seen are read in every round, and served before others without one when there are more than `LEAN_MAX_MARKETS` | a pool can not go away |
| `Prices.stuck` | who can make a token fall by 99 % | a mark of so few atoms that no step is possible: no crank is sent there, health says it (code 1) | looked at anew in every round |
| `Chain.slotMs`, `Chain.odd`, `Chain.votes`, `Chain.resets` | a broken node; another cluster behind the same gateway | an answer from a slot that can not be there yet is not used. It is believed when for 2 s nearly half of the last answers (12 s, at least 60) say so, or all; when most of 10 s are far below the newest slot, that one is given up, and what was remembered by it with it | a node that answers seldom changes nothing |
| `Chain.askedMs`, `Chain.once` | the node | an open question for a blockhash is waited for 1.5 s, then the old one serves; when there is none any more a new question goes out, up to three times | 25 s at most |

The processes of the public launch (`../saver`) remember other things: [lean-saver.md](lean-saver.md) has their table.

## Only for the log and the health file

`Liquidator.stats`, `Liquidator.risk` (since when each is in trouble; also: read again in the next round, and after 30 s without anything to do no faster rounds for him), `Liquidator.alarms`, `Liquidator.userAlarms`, `Liquidator.said`, `Prices.alarms`, `Batcher.stats`, `Outbox.stats`, `Controllers.stats`, `Payouts.stats`, `Registry.stats`, `Watch.stats`, `Chain.calls`, `Chain.recent`, `Chain.failed` (sends without an answer in a row, and why).

## Fixed at the start, or only a number that goes up

`Liquidator.their`, `Liquidator.manifest`, `Liquidator.mine`, `Keeper.takers`, `Keeper.now`, `Keeper.o`, `Chain.fee`, `Chain.nonce` (no two transactions have the same bytes), `Chain.slot` (newest bank seen).
Parts of the keeper: `Keeper.chain`, `Keeper.registry`, `Keeper.book`, `Keeper.batch`, `Keeper.work`, `Keeper.prices`, `Keeper.liquidator`, `Keeper.outbox`, `Keeper.controllers`, `Keeper.payouts`, `Keeper.watch`.
