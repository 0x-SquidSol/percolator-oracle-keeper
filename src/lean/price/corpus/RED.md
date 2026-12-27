# Red on the old heads

Made from the run logs of 26 Dec 2026. Old heads run through `old/old606.ts` and `old/old601.ts`; #606 has no order or room, #601 has no robot, so those cases are skipped there.
Room cases on old heads are judged by their own words (`CORPUS_OWN_ONLY=1`): no old head had the new formula or a limit on the rise, so with those every old room case is red and proves nothing about its finding.
`green` in the first column of results means this suite does not show that finding: the note says so.

## In short

- 43 rows. **29 are red for their own finding** (G1 for the new expected answer) on the head it was found on. Those repaired later are green on the final head, as they should be.
- **7 are NOT REPRODUCED**: feed 1 numbers 3, 4, 5, 6; feed 2 number 1c; feed 3 numbers 2 and 6a. Their cases still bind the new package, but nothing here proves they would have caught the old fault.
- 7 are not red for a stated reason: robots F5 and G7 (the health file is outside the price part), AgenC and prices-06 (the head is right), F1-8 and F2-6 (the answer changed or holds by the interface), prices-07 (#606 has no room, #601 repaired it).

| Round | Finding | Cases | On the head it was found on | On the final old head | Note |
|---|---|---|---|---|---|
| robots 1 | F1 | R1-F1, R1-F1b | 5249ad6e: **red** 2 of 2: robot: 145 of 189 wrong. robot had no price from 40s to 116s | 05b6d65f: **red** 1 of 2: robot: 1 of 189 wrong. robot had no price from 40s to 60s | On 05b6d65f only a 20 s stop is left: the round 1 veto case is repaired there. |
| robots 1 | F2 | R1-F2 | 5249ad6e: **red** 1 of 1: 10 beats waited more than 2 s, the first at 40s: 2.6s | 05b6d65f: **red** 1 of 1: 4 beats waited more than 2 s, the first at 40s: 2.6s | On 05b6d65f only the first beats after the node hangs are late. |
| robots 1 | F3 | R1-F3 | 5249ad6e: **red** 1 of 1: robot: 1 of 79 wrong. robot had no price from 60s to 84s | 05b6d65f: **red** 1 of 1: robot: 1 of 79 wrong. robot had no price from 60s to 84s | Red as a stop: the head gives no price where the pool's fall is due. |
| robots 1 | F4 | R1-F4 | 5249ad6e: **red** 4 of 4: 0.91 % of a 1.5 % push | 05b6d65f: **red** 4 of 4: 0.91 % of a 1.5 % push |  |
| robots 1 | F5 | keys of N [robot] | 5249ad6e: green (8) | 05b6d65f: green (8) | Not red: the health file is written by pusher.ts, outside what the old adapter runs. The new package's log, health, store and errors are all read by these cases. |
| robots 1 | F8 | R1-F8 | 5249ad6e: **red** 1 of 1: robot: 99 of 104 wrong. robot at 40s: 1.03327 is not in [1.00000, 1.00000] | 05b6d65f: green (1) | Repaired by 05b6d65f. |
| robots 2 | G1 | R2-G1a/b/c | 05b6d65f: **red** 3 of 3: robot: 1 of 129 wrong. robot had no price from 30s to 286s | 05b6d65f: same head | The expected answer changed: a held push on a one-pool token is now published. The head is red for giving no price, not for publishing the push. |
| robots 2 | G2 | R2-G2 | 05b6d65f: **red** 4 of 4: robot: 1 of 79 wrong. robot had no price from 64s to 186s | 05b6d65f: same head |  |
| robots 2 | G3 | R2-G3 | 05b6d65f: **red** 2 of 2: robot: 1 of 129 wrong. robot had no price from 40s to 286s | 05b6d65f: same head |  |
| robots 2 | G4 | R2-G4a/b | 05b6d65f: **red** 2 of 2: robot: 2 of 79 wrong. robot had no price from 40s to 60s | 05b6d65f: same head |  |
| robots 2 | G7 | keys of N [robot] | 05b6d65f: green (8) | 05b6d65f: same head | Not red, as F5. |
| robots 2 | AgenC | AgenC | 05b6d65f: green (1) | 05b6d65f: same head | Not red, rightly: the review's own replay shows this head holding the pool's price; the fault was in the robots deployed before it. |
| feed 1 | 1 | F1-1 | 3154f6cd: **red** 2 of 6: orders: 25 of 29 wrong. order long at 41.8s: no price | d4ab032e: green (6) | Repaired by d4ab032e. |
| feed 1 | 2 | F1-2 | 3154f6cd: **red** 1 of 3: orders: 34 of 38 wrong. order long at 41.8s: no price | d4ab032e: green (3) | Repaired by d4ab032e. |
| feed 1 | 3 | F1-3, F1-3b | 3154f6cd: green (3) | d4ab032e: **red** 1 of 4: (two nodes, as the head's launch script sets) orders: 3 of 66 wrong. order long at 94.5s: answered after 6.3s | NOT REPRODUCED: up to 150 ms of age, which needed real websocket timing (the red on d4ab032e is a late answer, not an old price). The new rule is held by every order case (the state is slots after the arrival). |
| feed 1 | 4 | F1-4, F1-4b | 3154f6cd: green (2) | d4ab032e: green (2) | NOT REPRODUCED: the harm was the age of prices nobody had asked for; the interface prices on demand, so only the orders that are asked are judged. |
| feed 1 | 5 | F1-5 | 3154f6cd: green (1) | d4ab032e: green (1) | NOT REPRODUCED, also with a position 8 ticks wide: the review's bytes set the vaults by hand. The case stands for the new package. |
| feed 1 | 6 | F1-6, F1-6b, F1-6c | 3154f6cd: green (1) | d4ab032e: green (1) | NOT REPRODUCED, as number 4. |
| feed 1 | 7 | F1-7 | 3154f6cd: **red** 1 of 1: 0.00 before, 20000.00 after it forgot, of 683 the new depth gives | d4ab032e: **red** 1 of 1: 0.00 before, 20000.00 after it forgot, of 683 the new depth gives |  |
| feed 1 | 8 | F1-8 | 3154f6cd: green (3) | d4ab032e: green (3) | The expected answer changed: no call budget is asserted, only that a node's limit stops nothing. |
| feed 1 | 9 | keys of N [order] | 3154f6cd: **red** 8 of 8: a key got out, in the log line that quotes the node's refusal | d4ab032e: **red** 6 of 8: a key got out, in the log line that quotes the node's refusal |  |
| feed 1 | 10 | F1-10/F3-6 | 3154f6cd: **red** 2 of 4: orders: 2 of 41 wrong. order short at 65.7s: answered after 6.4s | d4ab032e: **red** 1 of 4: orders: 2 of 41 wrong. order long at 68.0s: answered after 8.2s |  |
| feed 2 | 1a | F2-1a | 84bc5f3f: **red** 1 of 1: orders: 260 of 738 wrong. order long at 200.2s: no price | d4ab032e: green (1) | Repaired by d4ab032e. |
| feed 2 | 1b | F2-1b, F3-5 | 84bc5f3f: **red** 4 of 5: orders: 25 of 25 wrong. order long at 48.5s: priced 1.1000, must have none | d4ab032e: **red** 4 of 5: orders: 25 of 25 wrong. order long at 48.5s: priced 1.1000, must have none |  |
| feed 2 | 1c | F2-1c | 84bc5f3f: green (1) | d4ab032e: green (1) | NOT REPRODUCED: the $32 in and out did not fall between the head's two reads in the one way that does it. |
| feed 2 | 2 | F2-2 | 84bc5f3f: **red** 1 of 2: 1104.18 before the money left, 1104.18 400 s after | d4ab032e: **red** 1 of 2: 1104.18 before the money left, 1104.18 400 s after | F2-2b is the red one: money that leaves the price stays counted. |
| feed 2 | 3 | F2-3, F2-3b | 84bc5f3f: **red** 1 of 6: orders: 29 of 29 wrong. order long at 30.0s: no price | d4ab032e: green (6) | Repaired by d4ab032e. |
| feed 2 | 4 | F2-4 | 84bc5f3f: **red** 2 of 9: orders: 26 of 29 wrong. order long at 30.0s: 1.12287 is not in [1.07458, 1.09408] | d4ab032e: green (9) | Repaired by d4ab032e. |
| feed 2 | 5 | F2-5 | 84bc5f3f: **red** 2 of 3: orders: 16 of 21 wrong. order short at 76.6s: no price | d4ab032e: **red** 2 of 3: (two nodes, as the head's launch script sets) orders: 20 of 21 wrong. order long at 79.6s: no price | Repaired by d4ab032e only with a third source; with the two nodes its launch script sets it is still red. |
| feed 2 | 6 | F2-6 | 84bc5f3f: green (3) | d4ab032e: green (3) | Not red through the interface. In the new package it holds by design: no time is taken from a provider. |
| feed 2 | 7 | keys of 4, 5, 7, 8 | 84bc5f3f: **red** 4 of 4: a key got out, in the log line that quotes the node's refusal | d4ab032e: **red** 4 of 4: a key got out, in the log line that quotes the node's refusal |  |
| feed 3 | 1 | F3-1a/b/c | d4ab032e: **red** 1 of 4: orders: 26 of 41 wrong. order short at 65.7s: 1.08754 is not in [1.09189, 1.12736] | d4ab032e: same head |  |
| feed 3 | 2 | F3-2, F3-2b | d4ab032e: green (1) | d4ab032e: same head | NOT REPRODUCED, with two nodes or three. |
| feed 3 | 3 | F3-3a/b | d4ab032e: **red** 2 of 2: (two nodes, as the head's launch script sets) orders: 16 of 19 wrong. order long at 90.8s: 1.06602 is not in [1.00200, 1 | d4ab032e: same head |  |
| feed 3 | 4 | F3-4 | d4ab032e: **red** 1 of 3: orders: 6 of 38 wrong. order short at 61.7s: answered after 6.8s | d4ab032e: same head |  |
| feed 3 | 5 | F3-5, F3-5b | d4ab032e: **red** 3 of 4: orders: 25 of 25 wrong. order long at 48.5s: priced 1.1000, must have none | d4ab032e: same head |  |
| feed 3 | 6a | F3-6 against SOL | d4ab032e: green (2) | d4ab032e: same head | NOT REPRODUCED: 2 of 2,986 reads in the review. The one-picture property is asked of the new package. |
| feed 3 | 6b | keys of 4 to 11 [order] | d4ab032e: **red** 5 of 5: a key got out, in the log line that quotes the node's refusal | d4ab032e: same head |  |
| feed 3 | 6c | F1-10/F3-6 | d4ab032e: **red** 1 of 4: orders: 2 of 41 wrong. order long at 68.0s: answered after 8.2s | d4ab032e: same head |  |
| older | prices-04 | prices-04 | 05b6d65f: **red** 1 of 1: robot: 1 of 39 wrong. robot had no price from 30s to 76s | d4ab032e: green (1) | #606 is red as a stop. #601 takes no old trade. |
| older | prices-05 | prices-05 | 05b6d65f: **red** 1 of 1: robot: 56 of 56 wrong. robot at 76s: 1.0000, must have none | d4ab032e: **red** 1 of 1: orders: 27 of 27 wrong. order short at 61.7s: priced 1.0000, must have none |  |
| older | prices-06 | prices-06 | 05b6d65f: green (2) | d4ab032e: green (2) | Green, rightly: both heads already refuse. |
| older | prices-07 | prices-07 | 05b6d65f: no case for this head | d4ab032e: green (1) | #606 has no room. |

Not behaviour, so no case: robots F6 and F7, G5, G6; feed 1 number 11; feed 2 number 8; feed 3 number 6d.
