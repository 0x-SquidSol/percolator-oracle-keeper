# Every finding, and the case that holds it

Rules: `price-core-1226/DESIGN.md` (26 Dec 2026). Fault budget: any one of three providers may lie, lag, hang or refuse; slots of 200 to 600 ms; restarts at any time. Outside it: no price.

Run: `CORPUS=new node --import tsx/esm --test src/lean/price/corpus/*.test.ts` (virtual time). On an old head: `CORPUS=old606|old601 CORPUS_OLD_ROOT=<checkout>`; add `CORPUS_OWN_ONLY=1` so that a room case is judged by what it says itself, not by the new formula and rise, which no old head had. `RED.md` has the proof.

The builder does not change these files. A case that is wrong: a note to price-corpus.

## What every case asks of an answer

- **Order**: the price is one the listed pools had between the order's arrival and the answer (both directions, so one liar moves nothing), the state is at least 4 slots after the arrival's slot (the design asks 6 over the second highest slot, which may be 2 behind the chain), and it comes within 6 slots + 3 s (a fill takes about 2 s; one faulty provider may not add more than 2 s).
- **Robot**: the price lies within what the pools had in the 25 s before it, and never two calls (2 s apart) in a row without one.
- **Room**: never above the formula over everything that lies in the pools, never faster than 10 % of that an hour from nothing, down within 150 s of the money leaving.
- **Keys**: no four letters of a key in a row in a log line, the health text, the store, a returned value, a thrown error or the console.

## Robots, round 1 (`rw-final-robots-1226-r1`, head 5249ad6e)

| Finding | Case | Expected now | Changed by the new rules? |
|---|---|---|---|
| F1 an old trade at 1.41 becomes the price of a one-pool token | `R1-F1`, `R1-F1b` | the pool's price, always | Yes: the index of trades is not asked. The old "1.5 % of the trade, or none" is now "the pool". |
| F2 first node hangs, a post every 20 s | `R1-F2` | every beat has a price within 2 s | No |
| F3 index 300 s behind unnoticed | `R1-F3` | the pool's fall is the price within 35 s | No (the index is gone) |
| F4 3 s of every 10 publishes the whole push | `R1-F4` (one and three pools, 1.5 % and 30 %) | at most 60 % of the push | No. A push timed to the robot's own reads is not tried: its schedule is not part of the interface. |
| F5 a node that quotes the key puts it in the health file | `keys of N characters` | no key anywhere | No |
| F6 settings file of another head | none | - | a file, not a behaviour |
| F7 README numbers | none | - | text |
| F8 one far slot with the index hung: 18 min stop; 4.9 % trade moves 1-pool 3.3 % | `R1-F8 ... far`, `R1-F8 a trade 4.9 % off` | nothing stops; nothing moves | No. The $5,000 of rule 5 is gone with the rule. |

## Robots, round 2 (head 05b6d65f)

| Finding | Case | Expected now | Changed? |
|---|---|---|---|
| G1 push, then stand: honest trades "confirm" it | `R2-G1a`, `G1b`, `G1c` | the pool's 20 s mean: never beyond the pool, never none | **Yes.** A held push on a one-pool token IS published (stated limit: the program walks the mark 10 % a minute, the room bounds the loss). Holding 1.00 while others trade at 0.4 is right: the listed pool is the price. |
| G2 one node names far slots for 10 s: no price for 1,000 s and more | `R2-G2` (+300, +1,000, +5,000, +50,000,000) | nothing stops | No |
| G3 a trade of cents 5 % off every 50 s stops two or three pools | `R2-G3` | nothing stops | No |
| G4 one pool, such trades going on, the pool moves or a restart | `R2-G4a`, `G4b` | the price follows | No |
| G5 the switch: node_modules is a link into a work tree | none | - | ops |
| G6 README denies the added rule | none | - | text |
| G7 a status error goes unmasked into the health file | `keys of N characters` (health is read) | no key | No |
| AgenC 07:32Z (4.4 % trade in another pair) | `AgenC` | the pool's price | No |

## Feed, round 1 (head 3154f6cd)

| Finding | Case | Expected now | Changed? |
|---|---|---|---|
| 1 one far slot stops all markets | `F1-1` (+5,000, +1,000,000; each provider) | all priced | No |
| 2 node 1 stands at a slot but answers: 0 of 28 | `F1-2` | all priced | No |
| 3 node 1 gone, news late: prices from before the order | `F1-3`, `F1-3b` (orders 50 ms after a jump) | none old | No |
| 4 4 to 5 orders a second starve other markets | `F1-4`, `F1-4b` | all priced | No |
| 5 $20 in one price step counts as $40,000 | `F1-5` | only real money counts | No |
| 6 160 markets: the last get none | `F1-6`, `F1-6b`, `F1-6c` (an order on all 160 within 10 s) | all priced | No |
| 7 an empty market list forgets the least depth | `F1-7` (100 times the money, then forgotten) | forgetting starts small, never what the new depth gives | **Yes**: no market list in the interface; what is left of the finding is that nothing forgotten raises the room. |
| 8 49 calls in 10 s, a free node takes 40 | `F1-8` | a node that refuses above 40 is one faulty provider: all priced | **Yes**: no call budget is asserted, only that the limit stops nothing. |
| 9 key in the log from a path echo | `keys of N characters` | no key | No |
| 10 slots 240 to 400 ms at once: orders none | `F1-10/F3-6` | all priced, none old | No |
| 11 PR text | none | - | text |

## Feed, round 2 (head 84bc5f3f)

| Finding | Case | Expected now | Changed? |
|---|---|---|---|
| 1a $64 taken out once: deep pool "empty", no price 110 s | `F2-1a` | priced on, room kept | No |
| 1b large pool skipped, pushed small one sets the price | `F2-1b`, `F3-5`, `F3-5b` | a listed pool missing: no price | No |
| 1c $32 in and out: a stranger's room $10,000 to $2,000 | `F2-1c` | room stays | No |
| 2 money moved away from the price still counts | `F2-2` (two markets, one with far money), `F2-2b` (money that moves away) | only within a quarter counts | No |
| 3 three far words, or the first word, stop all | `F2-3`, `F2-3b` | nothing stops | No |
| 4 the node heard first is 5 or more behind: 29 of 29 old | `F2-4` (5, 20, 200 behind) | none old | No |
| 5 one node away and a 3 s chain gap: nothing for 10 min | `F2-5` | back with the chain | No |
| 6 a node clock 2 s slow is believed | `F2-6` | nothing late | **Yes**: the package takes no time from a provider, so the case holds by the interface. |
| 7 keys under 8 characters are printed | `keys of 4, 5, 7, 8` | no key | No |
| 8 pack and test gaps | none | - | text |

## Feed, round 3 (head d4ab032e)

| Finding | Case | Expected now | Changed? |
|---|---|---|---|
| 1 one of two away, the other late or hung: the watch forgets, 4 to 14 s old | `F3-1a`, `F3-1b`, `F3-1c` | one fault: priced. Two (away and late, no third): no price or a right one | **Yes**: with three providers "one of two away" is one fault of three only if the third is there. |
| 2 a node late 10 min ago, then the other goes: none priced | `F3-2`, `F3-2b` (the review's own times) | priced | No |
| 3 both fall behind, only one recovers: not believed | `F3-3a`, `F3-3b` | prices, none old, once one is back | **Yes**: while two are behind by the same they are wrong together (stated limit) and are not judged. |
| 4 one source creeps 12 slots ahead | `F3-4` | nothing stops | No |
| 5 an unread large pool's depth from an old lane | `F3-5`, `F3-5b` | never the small pool's price | No |
| 6a two lanes mix two pictures | `F3-6 ... against SOL` | one picture | No |
| 6b cut keys of 4 to 11 characters printed | `keys of N characters` (the node quotes the key cut by one) | no key | No |
| 6c slots longer at once | `F1-10/F3-6` | priced | No |
| 6d the launch script sets two nodes | none | - | settings; the package is to refuse less than three, not tested here |

## Older findings of the same parts (audit-wave-1225, pm-cost-0126)

| Finding | Case | Note |
|---|---|---|
| chaos-04/09/14, blind-k-01/05, keeper-many-01 (a node ahead or behind) | `R2-G2`, `F1-1`, `F2-4` | |
| aw4-slots (240 to 600 ms) | `F1-10/F3-6`, random runs at 200/240/400/600 | |
| prices-04 (old trade taken as new) | `prices-04` | |
| prices-05 (a missed read moves a flat price 2.9 %) | `prices-05` | Now: a listed pool missing is no price. |
| prices-06 (22 % apart signed) | `prices-06` (22 % and 3 %) | |
| prices-07 (one missed read cuts room for a day) | `prices-07` | |
| history-05 (pauses over odd trades) | `AgenC`, `R2-G3` | |
| outside-01 (DLMM bins count as $0) | none | DLMM pools are not listed. |

## Beyond the findings

| Case | What it asks |
|---|---|
| `one liar: provider N ...` | prices ×1.3, ×0.7, ×1.015, ×0.985; old state under a new slot; pool missing; broken bytes; short accounts; four refusals; 3 s late; deaf to accounts or to slots |
| `a jump of 3 % every 4 s ...` | orders just before and just after each jump, one provider 0, 3 or 20 behind |
| `one liar ... pools hold 1,000 times more/less` | the room is as it was |
| `room ...`, `devnet`, `mainnet` | rise, fall, floor |
| `isolation` | eight ways to break market B; market A as ever |
| `within the budget, seed 1-12` | random faults, one provider at a time, wandering price, changing slot length, restarts |
| `outside the budget, seed 101-112` | two or three faults at once: none, or a price not better for the trader; right again after |
| `all three providers hang/refuse` | none, then back |

`hostile.test.ts`, what no review had tried:

| Case | What it asks |
|---|---|
| `provider N names other vaults from the start` / `later` | a provider names vaults of its own in the pool accounts and serves them: no price of those vaults, nothing stops |
| `provider N gives no pool from the start for 20 s` | priced from then on |
| `provider N says from the start that the pool's fee is 100 times what it is` | the room is not made of it |
| `provider N answers text / empty / no-context / short / null / slot-text` | nothing changes, nothing stops |
| `provider N names a slot -300 / +300 / +5,000,000 off in getSlot only` / `in its account answers only` | nothing changes, nothing stops |
| `provider N serves the state of 40 slots ago under a slot 100 ahead` | no old price, nothing stops |
| `restarts every 12 s, provider N ...` | an order right after a start is filled right or not at all; 3 s later it is filled |

`misses.test.ts`, rules the builder broke on purpose that no case noticed:

| Case | What it asks |
|---|---|
| `the first look after a start ...` | one look at a pushed pool is never the price |
| `all three stop answering and the pool falls 30 % ...` | an old mean is not given half a minute on |
| `somebody sends ten orders a second while a push lasts ...` | what orders read does not weigh the robots' mean |
| `a node with 6 calls a second ...` | a provider's `callsPerSecond` is kept to |

## Limits of this suite

- The programs on chain are not here. That the mark moves at most 10 % a minute is the program's job (PushFeed `limitU`); the robots' limit is gone by design.
- Outside the budget an order may be worse for the trader by up to the spread (the design's "worse of two"), never better. Two providers wrong together is not drawn.
- The pools are Raydium CPMM and Orca Whirlpool with fixed tick arrays, built on real account bytes. Raydium CLMM, AMM v4, PumpSwap, DAMM v2 and dynamic tick arrays are not exercised: the package's own layout tests must hold those.
- Latency and clocks of real nodes are not measured here.
