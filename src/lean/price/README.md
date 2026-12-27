# One way to a price

The price robots, the orders feed and "how much may be open" all stand on this folder. The create page counts depth and cap the same way.

**Whom it trusts.** Decided on 26 Dec 2026: we read the pools through the provider we pay for. Places 1 and 3 are both Helius, with two keys of one account; place 2 is api.mainnet-beta. **So Helius is trusted: if it is wrong at both places the price is wrong, if it is late at both (say 40 slots) the price is that old, and if it is away there is no price at all.** With three different operators the same code trusts none of them.

**What it withstands.** Any ONE of the three places alone may lie, lag, hang or refuse, for any time, while honest ones refuse now and then or are held back by our own limits: no wrong price. Slots of 200 to 600 ms. A restart at any moment. Outside of that the answer is *no price*. Inside of it the answer may be *no price* too, see 6.

**1. Strike out any one.** `strike.ts` makes every number. It counts when it holds whichever ONE provider is struck out: it lies between the lowest and the highest that the others have said, for each of the three; and if somebody then stands alone, there is no number. The wrong one is among those struck out, so the number lies within what the right ones have said. Two that say the same, and the middle one of three, are cases of it. There is no tolerance between providers. **Who has not spoken has said nothing**: that a provider is late, refuses, or was not asked because of our own limits is never taken for a word. All words of one question count: a provider that was asked before and after another one spans what that one says. Where the rule leaves a range, a buyer pays its top, a seller gets its bottom, the robots take its middle.

**2. Own word.** For an order each provider is asked for its newest slot after the order came, and its state counts from 6 slots after that one on. Slots of two providers are never compared. The robots' looks, each 3 s, ask for no slot; so a look serves only orders that came 3.6 s before it was asked (6 slots of 600 ms).

**3. Time only asks.** Every clock here says when to ask again, none makes a number. After 9 s an order has no price.

**4. The robots' price** is the mean of the looks of the last 20 s: at least three over at least 8 s, so there is none when the newest is 15 s old. Two pools must agree within the feed's spread; of three the middle one counts. No rule judges a move. The program moves a market by 10 % in 150 slots at most, and the room below makes a push cost more than it brings.

**5. One picture.** All pools of a token come in one call, of one slot. Anything missing: that picture says nothing. A pool that a whole picture shows dead is another thing: "A dead pool" below. For the depth the tick arrays (bins) around the price come with them; where a provider gives few accounts a call, in parts: they do not move with the price. An answer is unpacked to 16 KB for each account asked and no further.

**The room**, USD a side: `min($20,000, 0.11 % x fee/25 bp x counted depth + 0.05 % x 24 h DEX volume)`.
* counted depth: only of the pools that somebody has to move to move the price that we use: one of one, both of two, **of three the two smallest** (the middle price is theirs). The volume counts in the part that this is of the depth of all. Of a pool it is twice the smaller side, in USD. Of an ordinary pool that is all there is in it. Of a pool with steps it is what an ordinary pool would hold that is nowhere harder to push within 25 % of the price. The fee is the lowest of the listed pools, and counts up to 25 bp.
* the providers' words on it are struck out as in 1, once a minute, and count for 2.2 minutes, to the second: so the room has followed money that left after that time, whoever refuses or stays at the old depth. The third is asked when the words of the first two would not last until the next minute. No number: no room. A minute that one wrong provider could not have made so low alone is remembered: the room follows the least of the last hour, falls at once and rises by 10 % of the target an hour, only in such minutes, from nothing when the store was lost.
* devnet: never under $200, because its money is not real. Mainnet has no such floor.

**Keys** are in a header, from a file of their own (`settings.ts`). A provider's text is never written anywhere: an error is a number, and a provider is `node 1`, `node 2`, `node 3`.

**6. Providers and their limits** are settings only: `maxAccounts` (a call), `callsPerSecond` (of one process; orders do not pass it either). As they run, for three robots and one feed at one address:

| place | robots | feed |
|---|---|---|
| 1 Helius, key | no limit | no limit |
| 2 api.mainnet-beta, free, about 1.5 calls a second for one address, then shut for 10 s | 0.3 | 0.6 |
| 3 Helius, a second key (`"sameOperator": true`, else it is refused) | no limit | no limit |
| 3 publicnode, free, 10 accounts, 120 calls a minute for one address (not in use) | 0.3 | 0.9 |

A provider that says "too many" is left alone for as long as it says, at most 10 s. A provider with a limit is asked for the first time when three calls are there, 3 to 10 s after a start: so a process that starts again and again makes no more calls than one that runs.

**How many tokens** (`carries` in `index.ts`; the robots refuse to start with more and serve no more, and the orders feed serves who is on two of the three robots' lists: `../pushfeed/README.md`). A look needs two providers and the mean needs three looks in 20 s, so what counts is the accounts of a look: 3 for a pool of PumpSwap, Raydium AMM v4 or CPMM, 1 for Raydium CLMM, Orca or Meteora DAMM v2, 2 more for all tokens together. A pool with fine steps (under about 5 ticks on Orca, 7 on Raydium) counts 3; a pool of these two kinds counts 3 too until two providers have shown its steps: its depth, read once a minute, takes 14 to 80 accounts. So 33 tokens with three such pools fit into 300; all of them have room then (made-up time, Orca pools; it starts after 2 minutes). `PFP_MAX_TOKENS` gives each token three.

| place 3 | tokens | accounts of their pools |
|---|---|---|
| with a key and no limit | 200 | 600 |
| publicnode | 60 | 98 |

Up to there no robot misses a price in made-up time while all are well. **We run 100 tokens and 300 accounts, because of the plan:** Helius Business gives 100 M calls a month and 200 a second for the whole account, a list of accounts (getProgramAccounts) counts ten, and with an overage limit of 0 it stops when they are used up. Both keys are one account: one month's sum for both, and we count on one limit a second for both. Three robots and one feed, one ordinary pool a token:

| tokens | calls a second, an order each 2 s | a month | while strangers send ten orders a second | a month |
|---|---|---|---|---|
| 10 | 3.7 | 9.5 M | 7.5 | 19 M |
| 50 | 6.3 | 16 M | 10 | 26 M |
| 100 | 12 | 31 M | 16 | 41 M |
| 200 | 20 | 52 M | 24 | 62 M |
| 200 with three dear pools each (1,800 accounts: robots and feed serve 33 of them) | 53 | 137 M | 57 | 148 M |

What else runs on the account behind the devnet gateway took 22.5 M a month on 26 Dec (13.8 hours, 88 users' markets) and grows with the markets. Many pools on one token cost the feed no more calls than one, as they read the same accounts.

**A token without a price** (its pool is dead, or its two pools stand apart) is asked for again at once for 3 s, and then with each look at the others, for as long as that lasts. It takes the third place's word each time, which the others mostly do without. Three robots, places 1 and 3, in made-up time (`calls.test.ts`): 10 tokens 3.0 M calls a month, 7.5 M when one of them has no price; 100 tokens 18.6 M, 20.7 M when 40 have none.

**One place at fault.** The robots go on whichever it is; orders are fewer. Ten markets on real providers, an order every 2 s, 26 Dec 2026, about 33 orders a scene:

| away, lying or 40 slots late | robots without a price | orders filled |
|---|---|---|
| any one place, Helius in places 1 and 3 | 0 % | 70 to 100 % |
| publicnode in place 3; place 1 or 2 | 23 to 99 % | 12 to 36 % |
| publicnode in place 3, itself | 0 to 44 % | 9 to 85 % |

In made-up time it looks worse, because there api.mainnet-beta refuses one call of ten besides (ten markets, 100 s, 6 and 12 seeds). Orders that are filled in the 6 s that an order server waits: 24 to 65 % while place 1 or 3 hangs, 47 to 88 % while it lies or is late, all while place 2 is at fault or nobody is. Robots without a price: on average 6 to 11 %, at worst 31 % and 24 s in a row while place 1 or 3 hangs, else under 1 %.

**Helius away.** Nobody has a price; the robots have one again within 20 s after. While a market has no price nobody can open **or close** through the order servers, and its pool stops opening at 100 slots and liquidating at 150. **And there is an end that is worse:** when the mark of a market is older than its `maxStaleness` (4,500 slots, set when the market is made, for good), anybody may end the market for good at that mark. 4,500 slots were 18 minutes on devnet on 26 Dec (0.24 s a slot, 12 hours; 30 minutes at 0.4 s). They count from the last crank, not from the last price, and the keeper renews a price that stands still only at 3,375 slots: of 88 markets the oldest mark was 3,305 slots old. **So the first market can be ended 4 to 5 minutes after Helius goes away, one whose price moves after 18.**

**A dead pool** (`dead.test.ts`, oracle-keeper#618). A whole picture can show that nobody can trade in a pool now: it is closed, empty, frozen, or has no liquidity at its price. Its owners took the money out, or the token has left the prices that they offer at. Such a pool has no vote.
* **Of three pools the two others go on**, by the rule for two: their mean, when they agree within the feed's spread. That price always lies between the two. For the room the dead pool counts $0 with the fee it had, and the volume counts nothing, as nobody can tell whose it was: so no room grows because a pool dies. It is back at once with its vote, and at 10 % an hour with its room.
* **One pool that is left of two or of three never goes on alone: no price.** Else whoever empties the deep pool, or pushes it past its last step, sets the price with a small one, against positions that the room of both let be opened. A feed keeps its pools for good, so there is none until money lies at the price again. Anybody can put it there, and a few dollars are enough.
* What is missing or cannot be read is no dead pool: no price, as before.
* **It is said:** `dead` in the health text of robots and feed names pool and reason, when two providers have shown it within a minute, and in the same way a pool that is missing or cannot be read, and the pool that says what SOL costs, at every token that needs it; each robot writes `PFP ALERT kind=dead_pool` with `price=goes_on` or `price=none`. **At `price=none` the clock above runs: 4 to 5 minutes at the least, 18 at the most, then anybody can end the token's markets at the old mark.** No program of ours can hold that up without a price, and an old price posted as a new one would let people trade on it. What can be won is bounded by the room.

**Not solved, and said so:** a feed of one or two pools with a dead one has no price (above; of the 30 feeds on devnet on 27 Dec 20 have one pool, 10 have two, none has three); while one of three is dead each of the two others alone can move the price by half of the feed's spread or stop it, as in a feed of two; a pool with steps whose vault is frozen keeps its vote, as only the reading of its depth sees that; two providers that are wrong together, and Helius alone, as it has two places; somebody who owns all of a token's liquidity; two pools that disagree stop the market; of two pools that agree a small one can move the mean by 1 %, while the room counts both; when the deep one of three pools is emptied its volume of the last 24 hours still counts in part, so the room may rise, by 10 % an hour; who owns two of a token's three pools can empty them later and set its price with a few dollars, but then its room is nearly nothing (on devnet the $200; the ten launch markets have two pools at most); a one-pool token follows a push that is held, by 10 % a minute, and the room bounds what that brings; a token whose only pool is nearly empty still has that pool's price, its room is nearly nothing, but positions that were open stay open. One that is wrong can still choose within what the pools really had while an order was waiting.

`strike.ts` the rule · `nodes.ts` providers · `pools.ts` what a picture says · `index.ts` the question · `room.ts` how much may be open · `market.ts` feed policy to market, volume · `settings.ts` providers from a file · `corpus/` every old attack as a case (another team's) · `quorum.test.ts` one wrong provider under the settings above · `dead.test.ts` pools that nobody can trade in
