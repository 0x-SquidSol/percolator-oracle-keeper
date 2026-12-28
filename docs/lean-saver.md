# The keeper of the public launch: saver, helper, outsider

Three small processes (`src/lean/saver`), started with `LEAN_KEEPER=saver|helper|outsider`. For the closed dex of the launch: every position sits in a seat against its market's pool.

| | does | if it stands still |
|---|---|---|
| **saver** | marks of markets with positions, seats under their line (op 22, Core Op 12), the stop of a pool (ops 21, 16, 23, Core Op 13) | pools and seats lose money. Two of them run, on two machines |
| **helper** | first prices, prices of empty markets, closes that owners ask for on the chain, losses that somebody's gain waits for, ended markets, records, fees | nobody loses money |
| **outsider** | reads the chain through nodes of its own, sends nothing, asks no keeper; its health file says whether the savers do their work | nobody is told: one runs on each machine, and the watch on the Mac says when its file is old |

They share no node, no key and no memory. Give each its own `LEAN_RPC_URL`, `LEAN_RPC_FALLBACKS` and `LEAN_KEYPAIR`, and at least three nodes to a saver. No node is taken by itself: without `LEAN_RPC_FALLBACKS` none of them starts (`off`: no others). They can not see each other's settings, so nothing checks that the nodes differ.

## One worker for each node
Inside a saver there is one worker for each of its nodes (`lanes.ts`), and nothing between them: each reads its own node, at its own pace, and sends what follows from that, through its own node first. So no node has to be believed, compared or outvoted, and one good node is enough, whatever the others say or do. The programs check everything themselves: a wrong picture costs a fee, not acting costs a buffer.

A worker whose node shows nothing newer for a minute is replaced by a new one that remembers nothing. The helper has a single worker; when its node stops, the next one takes over. The outsider has one for each node, and they are judged together (below).

Only what does not have to be believed is asked of the other nodes too: a transaction is given to them when it had no effect, a blockhash and the list of whom to look at when the own node gives none.

## The rules of the saver
1. **The chain decides.** What is due comes from the last answer alone (`work.ts`, pure). Whoever is due is sent for in every look that still shows it. Nobody is put off for what happened to him or to others, and there is no question whether the budget allows it.
2. **Nobody waits for another.** A look does not wait for what is on its way. One seat, or one pair, in a transaction, except where the refusal names who is at fault (marks, refreshes, op 22 for several pools) and in one op 22, which leaves out who is well. There the company is drawn anew each time and gets smaller when it did not work twice. When the program refuses an op 22 with several seats it does not say because of whom: each half goes alone at once, so the others lose a request and not a look.
3. **An answer counts only when it is complete.** Positions that we know have to add up to what the market counts itself; an account that is gone while its market still counts it is a wrong answer; the slot is the one in the bank's own clock, which is part of each answer. Else the node is asked again, and all seats are listed again. The pool's own portfolio is known from its config; no list has to show it (`LP_HIDDEN`). If it refuses a request with several markets in it, each half is asked for alone, so that an account that nobody may read hides its own market and no other.
4. **When there is more to do than places**, they are drawn by lot, each with the chance of the money that stands on it. So nobody can take all places, and nobody has none.
5. **The fee follows from one thing: how long this very piece of work has been waiting since it was sent first.** A mark is offered 4 times as much every 12 slots, up to `LEAN_FEE_MAX`; what is about a seat, which is rare and has money on it, is offered at the top when it is sent again. When it has landed or is not needed any more, the next one begins at the bottom. Nothing about fees is remembered, so 12 seconds in which nothing lands cost what they cost and no more (`FEE_FALLS`). What it may cost is rule 6.
6. **While it runs, a process pays at most 1 SOL a day above the lowest fee, whatever the reason** (`purse.ts`, `LEAN_FEE_DAY_SOL`), and never more than half of that at once. Each start gives it a quarter of a SOL anew, so a process that starts again every hour could pay 7; nobody but us starts one. The nodes share it equally. It is taken before anything is sent and never given back, for a node that says that it refused may have sent it. A higher fee is offered only when the purse has all of the difference, else the same work goes at the lowest fee, as often as before. **One half is kept for seats and positions; no mark may use it**, so marks can not use up what is there for somebody's money. With positions of $100 or more in one transaction all of it is theirs, with less only an upper part, with $20 a fifth. What counts is all that a transaction closes together, at the size of the positions and not of the money behind them: seven seats of $15 open all of it. So this keeps out single units, and not a stranger with many small seats; for him the limit is that he needs some 1,200 such transactions on a chain that refuses the lowest fee. Each half gets half of what comes in, and all of it when the other is full. So the most in a day is 1 SOL, half a SOL that was saved up, and the lowest fee for as many transactions as the rate allows: 0.92 SOL for each node at 120 requests a minute.
7. **Nothing goes out in a heap.** What is sent in one look follows the draw, the heaviest first, one after another at twice the rate the saver may ask at. A node that counts seconds refuses a heap, and the repeats would use up the room of the next look. What was sent twice and shows no effect is given to the next node as well, the same bytes: a node that says yes and forwards nothing holds nobody up. While more is due than there are places, a look reads fewer of the seats: who waits is due already. **Read is what may have changed:** the seats for which something was sent, with their owners when it was about their mark, and those near their line, whoever was read longest ago first. A list shows everybody at once and changes nobody's turn. So what has to be read is never more than what was sent, however many seats there are. Marks are drawn by the money behind them and by how far the mark is from the price; from 40 % on, or when it is old, all the money counts.

Two savers, and the workers of one, do the same work several times; the program refuses or leaves out all but the first. That costs fees and nothing else (see "What it costs").

## What it promises
> Whatever strangers do, and whatever all nodes of a saver but one do, a pool past its stop has one of its winners marked or closed within **75 slots**, always, and seats under their line are closed.

For the seats 75 slots is what was measured, and chance has a part in it: with one saver whose only good node loses 44 of 100 transactions, one seat in 1,401 random worlds was under its line for 76, because the saver began anew just then and four sends in a row were lost. It was not broke. A second saver, or a second good node, is the answer.

`e2e/machine.ts` tries to break this sentence, on the real programs, with a clock of its own. A seed makes a world: 1 to 3 pools close to their stop, 1 to 11 winners each, losers, a crowd that opens and closes all the time, in every fourth one up to 400 small seats in the first pool and somebody who opens more elsewhere, strangers who mark first, pushers that agree seldom, slots of 200 to 400 ms, transactions that land late, one or two savers, restarts, and nodes: one that is within the limits, and up to three more that are dead, stand still, forge their clock, hide accounts and lists, lose every transaction, or are bad in smaller ways. Whether a pool is past its stop and a seat under its line, the programs are asked themselves after every slot; no function of the saver judges the saver. A mark alone counts as served there, so there is a second measure: how long the pool holds what it holds without that one of its winners gets smaller, 110 slots at most; from seed 28,000,000 on every other world has a pool that gets one unit after the other, and 20 to 80 winners who ask for something as soon as they are marked. An outsider runs beside it: it may not say 2 while a saver works (but for a pool that is handed one unit after the other, see below), and in every sixth world nobody saves, and it has to, also when somebody cranks every 95 slots or marks winners. `e2e/cases.test.ts`, `crowds.test.ts` and `watched.test.ts` have every way in which a keeper of ours failed before.

The limits for the one: it answers 2 requests a second, is at most 35 slots late, leaves no account out, and none of its other troubles (it refuses, hangs, fails, loses half of what it gets) lasts longer than 4 s at a time.

| 4,877 worlds with a saver (27 Dec, programs of c51, the code before rule 6) | median | 95 % | 99 % | worst |
|---|---|---|---|---|
| slots until a winner of a pool past its stop is served | 4 | 16 | 31 | 66 |
| slots until a seat under its line is closed | 0 | 8 | 19 | 46 |
| slots that a mark stands half a percent or more from its price | 14 | 27 | 38 | 59 |

None of all 5,122 broke the promise. Each has other nodes, 1,879 have the crowds: the pools kept 96.5 % or more of their money, no buffer paid anything, nobody went broke. In the 245 where nobody saves the outsider said 2 each time it had to. The run on the last code is in the text of the pull request. A worker makes a full turn about every 1 to 5 s, by `LEAN_RPC_PER_MIN`.

**What it can not do.**
- All its nodes are bad at once: dead, late, or hiding the same seat. (An outsider whose nodes are all late by the same says what was true then.) Three nodes of three providers are the least for a saver. When all hide the same seat, nobody closes him; the saver says that the market does not add up, and the outsider, with other nodes, says it too (`R2_F3`).
- Fewer than 2 requests a second from its best node for more than a few seconds. The bench (`bench/README.md`) says how many seats fit into a rate: 200 seats that fall together are out after 25 s at 2 a second, 2 s at 25.
- **A node that invents answers.** The nodes of a saver are a paid provider and a spare of ours; such a one may hang, be late, refuse or be away. One that shows healthy seats as broke does not keep the others from serving a pool (`LIAR`), but its worker sends for what it is shown and pays for it: 8 SOL a day in that test for as long as its part of the purse lasts (0.08 SOL at a start), then at most 0.33 and the lowest fee, 1.25 in all at 120 requests a minute. When a key loses more than "What it costs" says, take the node out; a small balance on the key and a lower `LEAN_FEE_MAX` keep the loss small.
- A best node that leaves half of its lists out can hide the record of a new market for a while: its first mark came after 93 slots in one of 6,721 random worlds of the run before (5006265). Nothing was past its stop there, and nobody lost anything.
- A market whose pushers agree on nothing for 150 slots: no program takes a price then (`HISTORY_02`).
- A key without SOL. The outsider watches it (`LEAN_WATCH_KEYS`).
- A chain that takes nothing below a high fee for a long time, while the purse has something in it (rule 6): each mark waits up to 48 slots until its fee is there, and with a best node that is 35 slots late about 85. A pool that gets to its stop is served within 45 slots all the same (`REVIEW_S6`), and while it waits its mark costs nothing.
- **The same chain for hours: marks fall behind.** It uses up what marks may pay, without anybody's doing; right after a start there is nothing for them yet. From then on they have 1 SOL a day, half of that while the kept half fills up again. Four markets whose prices change by up to 0.2 % every second: the mark is 0.3 % from its price in the middle, 1.1 % in 5 of 100 slots, 2.1 % at most (0.1, 0.3 and 0.5 on a chain that takes the lowest fee). With up to 1 % every second: 3.6 %, 18.7 % and 22 % (0.6, 2.0 and 4.1 on a chain that takes the lowest fee; 1.5, 5.1 and 10.8 with 3 SOL a day). The outsider says 2 for a mark that is far away for long; more of `LEAN_FEE_DAY_SOL` is the answer. Seats under their line and pools past their stop are served all the same: beside 60 other seats a pool past its stop is served within 12 slots, and of 60 seats of $150 that fall beside three restless markets none is under its line for more than 13, with one saver or two, also when somebody else moves the mark; nobody went broke and no buffer paid in any of 21 such worlds (`PURSE`). **What it costs somebody who closes then**: a close pays the worse of mark and price, so a winner gets what the old mark says. The price moved by 20 % in one step, and a winner of $1,000 closed on such a chain: $36 of his $200 after 300 slots, $74 to $82 after 1,000 ($191 and $200 on a chain that takes the lowest fee). He keeps his money and can wait, or crank himself at a higher fee. And the helper offers the lowest fee only, so a wish on the chain (op 15) is not filled there until the chain takes that again, or somebody else settles it.
- **The same chain when the kept half is empty too: no promise.** Then the 60 seats are under their line for up to 119 slots with two savers, and with one saver 4 to 17 of them went broke and the buffer paid $13 to $102. A quarter of a SOL is some 1,200 transactions with seven seats each at the highest fee, landed or not, over the nodes of a saver, or 1,400 to 2,000 closes of one winner, within a few hours and with $100 or more in each: several crashes of 400 seats one after another, or a stranger with as much money.
- **With many open seats an owner's close on the chain (op 15) can run out** (#620). It is over after 150 slots, about 36 s, and the helper reads the seats in turns to find it. With 400 seats that have a position 12 of 20 such closes were not filled in time at 120 requests a minute, 18 of 20 at 60. The same happens beside a stranger who asks with 40 seats for one unit each, again and again (6 of 10 at 60, #623), and with 400 launched markets that nobody trades (4 of 12, #624). This is the way out while the order servers are away; a signed order does not depend on it. The position and its money stay as they were, only its price goes on: the owner asks again, settles his close himself (op 16), or closes with a signed order. **Nothing here says it when it happens** (#625): the outsider does not look at these closes. The repair of all four is #628.

## How many seats
A seat that is calm costs nothing: its owner alone can change it, and the list shows that. What takes requests is closing. Seats that get under their line **together** are closed within 75 slots (240 ms each) by one worker up to these numbers (`CROWD_FALLS`; seven fit into one transaction):

| requests a minute | seats | longest under its line |
|---|---|---|
| 120 | 180 | 71 slots |
| 240 | 400 | 70 slots |

Above that they are closed too, later: 200 at 120 a minute took 82 slots. With more than **400 seats** that have a position, on all markets together, the outsider says 1. The limit for the launch should be there.

These numbers are for seats in one market. **The number of markets that fall together counts too**: each needs a mark of its own about every 25 slots, and only two to four of them fitted into one transaction. The same 160 seats, with $4,000 of positions in all, spread over more markets, whose prices all fall by 40 % in 180 s; one worker, two seeds, the longest time that a seat was under its line (`e2e/spread.ts`):

| markets | 120 a minute | 240 a minute |
|---|---|---|
| 1 | 70 to 88 slots | 22 to 32 |
| 5 | 76 to 84 | not measured |
| 10 | 110 to 142 | 22 to 48 |
| 20 | 152 to 158 | 48 to 52 |
| 40 | 258 to 264, and 88 of 160 still open after 600 slots | 80 to 102 |

Nobody was broke at the mark in these runs and no buffer paid, but with 40 markets at 120 a minute the marks were up to 35 % above their prices. So one worker at 120 a minute is enough for about five markets that fall together, at 240 for about twenty.

Winners of a pool past its stop: with 400 small ones beside a large one, at 120 a minute, one of them is served within 8 slots all the time, the large one is marked after 4 and closed after 23 (`CROWD_WINS`). To close all 400 takes many minutes; the mark waits meanwhile. Small seats on the pool's own side, 400 and 600 of them, with somebody who opens more elsewhere all the time: 19 to 21 slots (`REVIEW_S1`; 1,303 with the head before).

## How many requests it needs
One pool of $50,000 past its stop, one saver, one node that refuses everything above the rate, slots of 240 ms. "Served": the longest time without one of the winners being marked or closed. "Over": slots until the pool was well again.

| requests a minute | 5 winners | 20 winners | 60 winners | 20 winners and 100 other seats |
|---|---|---|---|---|
| 60 | served 13, over 44 | 14, 161 | 18, 521 | 15, 253 |
| 120 | 4, 16 | 5, 56 | 8, 183 | 7, 112 |
| 240 | 3, 11 | 7, 29 | 8, 78 | 13, 49 |

The pool kept 97.3 % or more of its money in all of them, because its mark waits. So: 120 is the least for a node of a saver, 240 is what it should have. A pool with more winners needs more time, not more money.

## Two copies
One on the Mac and one on AWS, each with a key and nodes of its own. 30 seats get under their line one after another while the price falls by 60 % (`COPIES`). The longest time that one of them stayed under it, slots of 240 ms:

| | slots |
|---|---|
| both well | 3 |
| one hangs for good, the other is well | 1 |
| one hangs, the other may ask 2 times a second | 4 |
| one hangs, the other has a node 35 slots behind | 37 |
| both have a node 35 slots behind | 37 |
| one says a wrong slot and hides accounts, the other loses half of what it sends | 24 |

All were closed, no buffer paid, and no transaction landed for nothing. A seat is broke some 190 slots after its line in a crash (measured on c40).

Each copy has one node here. With a second or third good node the lines with a late or hanging node become the first one (`AW6_F1A`, `AW6_F5`).

## What it costs
A transaction costs 0.0000053 SOL at the lowest fee. Four markets whose prices change by up to 0.2 % every second, all day (up to eight marks fit into one transaction; measured on c51):

| | transactions a minute | SOL a day |
|---|---|---|
| one saver, one node | 45 | 0.34 |
| two savers, one node each | 64 | 0.49 |
| one saver, three nodes | 83 | 0.64 |
| two savers, three nodes each | 143 | 1.10 |

`LEAN_RPC_PER_MIN` is the ceiling: 120 a minute for a node are 0.9 SOL a day for its worker at the lowest fee. Higher fees come on top only for what was sent and still shows: with a node that is 35 slots late all day the worker pays 0.38 SOL a day in these four markets instead of 0.34.

The fee is paid for the units that a transaction asks for, not for those that it takes. So the saver asks for 25,000 for each instruction, one more for each seat of an op 22, which is at least twice what they need; the machine and the fixed cases fail when a transaction takes more than half of what it asked for. Somebody who hands a pool past its stop one unit whenever it holds none, all day, pays 0.2 to 0.3 SOL a day himself and costs us about 0.5 for a saver with one node, 2.8 for two with three each (`HANDS`; 97 before), more for one whose node is 35 slots late (4 SOL a day while its purse lasts, then 1 and the lowest fee). With a single winner his second close in a row goes at the highest fee; that made 6 SOL a day for the six workers and is now held by the purse: 2 a day for a key at 240 requests a minute, nearly all of it at the lowest fee (`PURSE`). The outsider says 1 when a key pays more than 2 SOL a day. On devnet this is nothing; for mainnet marks could be sent by one worker in turn.

## Which programs
The tests run on the files of c51 (RiskController 6974447d, FeedRelay 7047de28, PushFeed f93d7ae6; percolator-lean#103). There the mark waits while a pool is past its stop, for whatever the pool still holds, one unit too (`REVIEW_S4`), so being late costs the pool nothing, and the 75 slots are no condition for its money. What stays is the time for seats under their line.

**A look before every crank, and the pool's accounts in it.** Saver and helper build their crank with one function (`moveMark`). The relay asks for the pool in each market that ever had a position, also when it is empty by now: a crank without it is refused (984), and after 4,500 slots nobody could open there again (`HELP_EMPTY`). Whoever closes a broke seat in the Core himself, past our controller, cuts the pool's position too. Since c51 the mark waits then, both ways, until somebody has looked at the pool. So each crank of ours is preceded by a look (op 21 without a seat) in the same transaction (`CUT`). After such a cut a unit can be worth no contract: the closes of the controller land on such a seat and change nothing, while the pool holds what stands against all of them together. The saver clears those seats in the Core (Op 13), so the mark does not stand there for ever (`DUST`: 27 slots, 62 with a node 20 slots late; 1,000 of 1,000 before). A pool that has held its position since before c51 learns of a cut only after its next order.

In a market with positions the mark goes to the price that the pushers agreed on, not to the limited one, by at most 1/1500 for each slot since the crank that moved it last, 25 slots at most, and only when the pushers have agreed since then. So asking more often moves it no further: the saver asks from 10 slots on (`PRICE_PACE`). Those slots do not count when the outsider judges the mark. The pushers have to agree at least every 25 slots; ours do every 15.

While the mark waits the relay writes nothing, so nothing is asked of it, whatever its age or the funding. Only after 3,938 slots without an update (of the 4,500 after which anybody may end a market) it takes one, and that is asked for.

**Whom the saver closes.** As many winners as it takes for what the pool holds, those who are marked first, then the largest; when that shows no effect, one more after 20 slots, three after 40, and so on. None when the pool holds nothing. Of a close it settles only the pool's part: a wish of the owner, with his price, is left for the helper. **What can stop an owner's order on the chain (op 15), at any price.** Anybody can mark a winner of a pool past its stop (op 21), and a stranger who hands that pool one unit after the other can do it again and again. Whoever is marked is not filled by the helper, and his order ends when two workers fill the same close, or, when it is more than some 100 slots old, with the first close by the pool. For the largest winner our own savers do the marking: his order was gone within 45 slots. His money and what is left of his position stay his. What he can miss is his price: an order of $100 at 1.04 was not filled while the price went to 1.06 and back ($4.50 less); one of $4,000 gained $83 instead of $520. He is not shut in: he can settle his order himself (op 16) or close with a signed order. With op 21 a stranger also chooses who is let go first; the programs allow that without any keeper. And the helper leaves an order alone that is older than 145 slots, about half a minute: the owner has to ask again (`WISH`). Whoever has a wish is not taken later than others for that reason: it was so for a day, and a stranger with 60 seats who asked for something as soon as he was marked made the pool keep one unit, and the mark stand, for as long as he liked (`WISH_LATE`).

**The close and the mark in one transaction.** While the mark waits, somebody can hand the pool one unit again after each close, and the mark has to wait again. So the transaction that closes a winner cranks as its last step: when the pool holds nothing at that moment, the mark goes on before anybody can do something in between (`ATOMS`: it stands for 17 slots at most and stays 0.3 % from the price; without that 74 slots and 5 %, in longer runs 284 and 10 %). When the program refuses such a transaction, the next try is the close alone (`ATOMS_ALONE`). With a node that is 35 slots late each round takes 80 slots, so the mark falls behind there all the same: another reason for a second good node.

Somebody can also wait until the pool holds nothing, and hand it one unit while a crank on its way is not there yet. So on a pool past its stop that holds nothing, each crank is preceded by the close of the largest seat of the side that wins, if its owner has no wish of his own there (`WISH`): it does nothing when the pool still holds nothing (`ATOMS_TIMED`: the mark stands for 16 slots at most, 40 with a node 20 slots late; 500 and 9 % behind without it). Did the mark not move for 40 slots, every other time the crank goes the other way: alone, in case that something is the matter with that seat, or with a seat that has a wish when nobody else wins.

**The mark and the close in one transaction.** From the relay's own numbers the saver knows where the next mark will be. Whoever is under his line there is closed by an op 22 in the same transaction, right after the crank, up to six seats with one mark. So nobody stands under his line between two transactions (`NEXT`: nine seats in a falling market, 0 slots; 6 before). The mark is sent alone as well, so that a refusal of the op 22 does not hold it up.

**Whom op 22 leaves alone.** While the agreed price is more than 1 % from the mark, it does nothing for a seat that has the maintenance margin at the mark (10 % at our launch, the line is 12.5 %), and says no error. Mostly the mark gets him first. For the rest the saver asks after 48 slots and again after as many, because the buffer pays when nobody has asked for 105. These asks go in transactions of their own, at the plain fee, and weigh an eighth when places are drawn (`WORK_WAITS`).

A price that rests is renewed after an eighth of its life (it was three quarters). When the provider of the prices goes away, nobody can end a launch market (4,500 slots) for at least 3,900 slots, 15 minutes at 240 ms. This costs 640 renewals a day for a market whose price never moves instead of 107, at most 0.005 SOL each day; up to eight fit into one transaction. Saver and helper never start the end of a market, with a price or without one: a person does that (`AWAY`).

The age of a price is that of the last agreement (`aggTime` of the feed), not that of the posts: a pusher keeps only its last post, so the posts can all be newer than what they agreed on (`AW10_AGREED`).

Op 23 closes what a side is worth above half of the pool's money; while the agreed price is more than 1 % from the mark, only what is above all of it. Saver and outsider count the same way, so op 22 waits for op 23 only when it does something (`WORK_TWO`, `AW3_WORLD_05`).

The FeedRelay has to be told once which RiskController it belongs to (`setControl`, after `initRelayRoot`), else it refuses every mark of a market with positions (984). It takes the RiskController of c40 or later only.

Configs of our launcher are found on the chain: only the launcher's upgrade authority can make one, and it names its exchange. The manifest needs one of them; the markets of a later one are taken over without a restart (`AW9_CFG`). A market on a public feed may have positions and no pool, as on the earlier exchange: it is marked, and its accounts are not seats, so nothing closes them here (`AW9_PYTH`).

## What strangers can cost us
Small markets: with 60 markets of $5 each whose prices never rest, at 120 requests a minute, the large pool is served within 20 slots instead of 5 (`TINY` has 40 of them). Each market with a position takes 6 of the 100 places of a request in every look, so 150 of them already take the whole rate of 120 a minute. A limit on the number of markets at the launch keeps that away.

Everything the helper does is paid with 0.000005 SOL a transaction, and never more often than its rate allows. A stranger who wants to cause work pays more himself: a launch, a trade, or the fee of his own wish. A creator who closes his token account after each payout gets a new one only when $5 of fees wait.

## Settings
`LEAN_KEEPER`, `LEAN_MANIFEST`, `LEAN_CLUSTER`, `LEAN_RPC_URL`, `LEAN_RPC_FALLBACKS`, `LEAN_RPC_PER_MIN` (for each node; saver: 120 or more), `LEAN_KEYPAIR`, `LEAN_LIVE` or `--live` (else nothing is signed or sent, and its node simulates each transaction: the log says `SENT … | DRY` or `REFUSED`), `LEAN_FEE_MAX`, `LEAN_FEE_DAY_SOL` (1: what a key may pay above the lowest fee in a day), `LEAN_HEALTH_FILE`; outsider: `LEAN_WATCH_KEYS`, `LEAN_PAYER_WARN_SOL`, `LEAN_PAYER_CRIT_SOL`, `LEAN_PAYER_DAY_SOL` (2).

The outsider's verdict follows from one rule: **for each market it holds the time at which it last read all of that market itself** (its account, its price, its pool, every seat in it), **and at which the seats it knows added up to what the market counts itself**. A list that leaves seats out makes that market unseen, whatever strangers open meanwhile (`REVIEW_S2`). No other market says anything about it.
- **0** only when each market was read by one of its nodes within the last minute and added up within the last two, the lists had something in them, and nothing was wrong.
- **2**, somebody has to come now: a market, or the lists, that nobody has read for a minute ("nobody has seen everything for ..."; also a market with positions that has no record of our launcher, and an empty or failed list, so it says 2 until the first market is there); a pool past its stop, a seat broke or under his margin, or a mark far from its price for longer than a saver needs. It is the time in which it was so, in sum: when it is well in between, that takes off as much as it was well, and no more (`ON_AND_OFF`). What a stranger can do, pay something in, mark a seat, close a small one, does not start it again; a marked winner only gives the pool until 100 slots instead of 60, because he may be let go a while after that (`STOP_MARKED`: 2 after 116 slots, before 785 and more). Nor does a crank: it takes off twice the slots that the relay gives for the way that the mark really went. So somebody who cranks every 50 or 95 slots does not hide that nobody saves (`REVIEW_S3`: 2 after 245 and 159 slots; at 50 it was 0 for ever). Who cranks every 25 slots gets the mark on at half of the pace that is possible, as a slow saver does, and of that nothing is said. A mark that waits for its pool, or for the next agreement of the pushers, is no reason. **It can say 2 while a saver works**: a stranger who hands a pool past its stop one unit after each close keeps it there, and a unit is no progress; 2 came after 90 to 135 slots though each unit was closed within 8. Look whether the winners are marked and closed (the saver's log says so); then nothing is to be done.
- **1**: one of its nodes does not show a market that another one shows (which), prices are old, more than 400 seats have a position, a pool is past its stop for 900 slots though somebody is let go all the time, the mark of a market without positions is older than half of its life (the helper stands), a key runs low, pays more than 2 SOL within a day or its balance can not be read, or money leaves a loss buffer.

Saver and helper write facts about themselves, no verdict. `nodes` in their health file has a line for each worker; `sinceLookMs` is the time since a look showed anything at a slot that had grown, and the only thing to end a process for; `unread` names the markets with positions that were not read for a minute. That is for the outsider to judge, not a reason to end a process that serves the others.

## What they remember
Nothing here decides whether somebody is served. A restart loses nothing.

| field | what for |
|---|---|
| `Reader.rows`, `Reader.marks`, `Reader.pools` | the newest answer about each portfolio, seat and market; never an older one |
| `Reader.places` | where the accounts of a market are: they never change |
| `Reader.slot`, `Reader.slotMs`, `Reader.moved` | the newest slot of its node, when that grew last, and whether it ever did |
| `Reader.cfgs`, `Reader.others`, `Reader.sought` | the configs of our launcher for our exchange and those for another one; when the record of a market was asked for last |
| `Reader.read`, `Reader.shown`, `Reader.whole` | when all of a market was read last, by itself, and when its seats added up |
| `Reader.listed`, `Reader.listMs`, `Reader.listing`, `Reader.more` | when all seats were listed; one list at a time; a market whose price has to be asked for in a second look |
| `Reader.empty` | the markets without a position, as last read |
| `Reader.said`, `Reader.lookMs`, `Reader.stats` | one line of the log a minute for each thing; facts |
| `Saver.due` | since when each thing is due, when it was sent first and last, and how often: for the fee, the company in op 22, and so that its effect is seen before it is sent again. Gone when the chain does not show it any more |
| `Saver.hash`, `Saver.asking`, `Saver.count`, `Saver.sends` | the blockhash, for 10 s, and one question for it at a time; no two transactions have the same bytes; facts |
| `Saver.short` | whether more was due than fitted |
| `Saver.jobs` | what was due at the last look: those for whom it was sent are read |
| `Saver.halves`, `Saver.halvesMost` | halves of a refused op 22 that this look has sent, and how many it may: the next look counts them as its own requests |
| `Nodes.calls`, `Nodes.asked` | how many requests were made |
| `Purse.any`, `Purse.kept`, `Purse.ms` | what is left for fees above the lowest, and when that was counted last |
| `Lanes.is`, `Lanes.at`, `Lanes.each` | the workers of now, the node of the helper, and how to end each |
| `Helper.records`, `Helper.counts`, `Helper.stale`, `Helper.pays` | the launcher's records, how many it counts, records that say too much, payouts: all read anew in each round |
| `Outsider.seen`, `Outsider.sol`, `Outsider.beganMs`, `Outsider.learntMs` | what is wrong, for how long in sum, and in which slot its market was judged last; the balances of the keys and what they paid within a day; when the markets were listed last |
| `Bench.seen` | when each market was read last by any of its nodes; a market is never forgotten, also when a worker begins anew |
| `Outsider.keys`, `Outsider.warn`, `Outsider.crit`, `Outsider.day`, `Outsider.drains`, `Drains.had`, `Drains.bare`, `Drains.falling`, `Drains.unlocked` | settings; how much each loss buffer had within the last hour, and who has a position and next to nothing locked for it |
