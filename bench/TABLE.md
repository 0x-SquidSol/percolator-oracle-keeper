Made by `bench/run.sh`; yardstick and words: bench/README.md. Seats of #595: keeper `launch`. The tables are of the heads named in them, not of the newest one: that one's short run is in the CI job `bench`.

# percolator-oracle-keeper#586, faed1d08

## Sizes and budgets

| crowd | traders | loss | best plan, half the requests for reading | best plan | no plan below | of the loss: debts | our portfolios | longest wait (plan) | starved (plan) | requests (plan) | refused by the node (429) | |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| takeovers launch 2/s | 60 in 3 | $15,650 of $79,232 | $162 | $45 | $0.00 | $11,759 | -$3,979 | 139 s (12 s) | 38 (0) | 1985 (241) | 1510 | FAIL |
| takeovers launch 25/s | 60 in 3 | $2,041 of $79,232 | $0.00 | $0.00 | $0.00 | $539 | -$17,097 | 80 s (0.4 s) | 21 (0) | 1540 (496) | 0 | FAIL |
| takeovers launch 200/s | 60 in 3 | $2,041 of $79,232 | $0.00 | $0.00 | $0.00 | $539 | -$17,097 | 80 s (0.4 s) | 21 (0) | 1540 (496) | 0 | FAIL |
| takeovers 50 2/s | 288 in 50 | $32,370 of $134,844 | $3,660 | $1,819 | $0.00 | $25,493 | -$1,609 | 190 s (55 s) | 274 (0) | 2272 (317) | 1694 | FAIL |
| takeovers 50 25/s | 288 in 50 | $8,832 of $134,844 | $179 | $42 | $0.00 | $4,419 | -$22,642 | 172 s (2.8 s) | 209 (0) | 3447 (3018) | 275 | FAIL |
| takeovers 50 200/s | 288 in 50 | $8,541 of $134,844 | $0.00 | $0.00 | $0.00 | $3,902 | -$20,576 | 172 s (0.4 s) | 206 (0) | 3230 (4479) | 0 | FAIL |
| takeovers 200 2/s | 771 in 200 | $61,695 of $249,391 | $15,868 | $11,033 | $0.00 | $48,721 | -$3,770 | 190 s (100 s) | 757 (327) | 2763 (354) | 2186 | FAIL |
| takeovers 200 25/s | 771 in 200 | $33,192 of $249,391 | $1,492 | $637 | $0.00 | $22,494 | -$20,901 | 172 s (8.0 s) | 714 (0) | 3988 (3183) | 420 | FAIL |
| takeovers 200 200/s | 771 in 200 | $31,259 of $249,391 | $25 | $2.03 | $0.00 | $20,535 | -$22,715 | 172 s (8.0 s) | 726 (0) | 3613 (13305) | 0 | FAIL |
| takeovers launch 2/s bounce | 60 in 3 | $14,421 of $79,232 | $113 | $32 | $0.00 | $11,690 | -$12,263 | 148 s (12 s) | 41 (0) | 2302 (303) | 1583 | FAIL |
| takeovers launch 25/s bounce | 60 in 3 | $1,293 of $79,232 | $0.00 | $0.00 | $0.00 | $149 | -$27,311 | 78 s (0.4 s) | 19 (0) | 2217 (616) | 0 | FAIL |
| takeovers launch 200/s bounce | 60 in 3 | $1,293 of $79,232 | $0.00 | $0.00 | $0.00 | $149 | -$27,311 | 78 s (0.4 s) | 19 (0) | 2217 (616) | 0 | FAIL |

What the budget alone decides (no keeper in it: the same prices and crowd, somebody who knows every price in advance):

| crowd | requests a second given | needed to lose under 0.1 % | reading everything once | with this budget nobody can avoid | verdict on the budget |
|---|---|---|---|---|---|
| takeovers launch 2/s | 2 | 1.56 | 2 requests, 1.0 s | $0.00; best plan known $45 | enough only if more than half goes to sending |
| takeovers launch 25/s | 25 | 1.56 | 2 requests, 0.1 s | $0.00; best plan known $0.00 | enough, 16 times over |
| takeovers launch 200/s | 200 | 1.56 | 2 requests, 0.0 s | $0.00; best plan known $0.00 | enough, 128 times over |
| takeovers 50 2/s | 2 | 15 | 4 requests, 2.0 s | $0.00; best plan known $1,819 | too small for this crowd: the rest is triage |
| takeovers 50 25/s | 25 | 15 | 4 requests, 0.2 s | $0.00; best plan known $42 | enough only if more than half goes to sending |
| takeovers 50 200/s | 200 | 15 | 4 requests, 0.0 s | $0.00; best plan known $0.00 | enough, 13 times over |
| takeovers 200 2/s | 2 | 46 | 12 requests, 6.0 s | $0.00; best plan known $11,033 | too small for this crowd: the rest is triage |
| takeovers 200 25/s | 25 | 46 | 12 requests, 0.5 s | $0.00; best plan known $637 | too small for this crowd: the rest is triage |
| takeovers 200 200/s | 200 | 46 | 12 requests, 0.1 s | $0.00; best plan known $2.03 | enough, 4 times over |
| takeovers launch 2/s bounce | 2 | 1.25 | 2 requests, 1.0 s | $0.00; best plan known $32 | enough only if more than half goes to sending |
| takeovers launch 25/s bounce | 25 | 1.25 | 2 requests, 0.1 s | $0.00; best plan known $0.00 | enough, 20 times over |
| takeovers launch 200/s bounce | 200 | 1.25 | 2 requests, 0.0 s | $0.00; best plan known $0.00 | enough, 160 times over |

## Cases of the reviews: 136 of 190 pass

| case | from | loss (possible) | longest wait | starved | markets ended | |
|---|---|---|---|---|---|---|
| CONTROL | r1 | $0.79 ($0.00) | 1.2 s | 0 of 1 | 0 | pass |
| PLACES | r1 F1 | $0.78 ($0.00) | 8.8 s | 0 of 17 | 0 | pass |
| STALE | r1 F1 | $0.79 ($0.00) | 3.2 s | 0 of 3 | 0 | pass |
| PAUSE | r1 F1 | $0.79 ($0.00) | 1.6 s | 0 of 3 | 0 | pass |
| CUT200_2 | r1 F2 | $0.00 ($0.00) | 0.0 s | 0 of 201 | 0 | pass |
| CUT200_200 | r1 F2 | $0.00 ($0.00) | 0.0 s | 0 of 201 | 0 | pass |
| CUT150_200 | r1 F2 | $0.00 ($0.00) | 0.0 s | 0 of 151 | 0 | pass |
| CREW1BUSY | r2 F1 | $13 ($0.00) | 2.8 s | 0 of 201 | 0 | pass |
| GIFT0 | r3 F1 | $3.19 ($0.00) | 1.2 s | 0 of 1 | 0 | pass |
| GIFT12 | r3 F1 | $3.20 ($0.00) | 3.2 s | 0 of 13 | 0 | pass |
| USER12 | r3 F1 | $3.28 ($0.00) | 3.2 s | 0 of 13 | 0 | pass |
| END12 | r3 F1 | $127 ($0.00) | 3.2 s | 0 of 13 | 0 | pass |
| MULT150 | r1 | $0.00 ($0.00) | 0.0 s | 0 of 151 | 0 | pass |
| CROWD500 | r1 | $0.77 ($0.00) | 1.6 s | 0 of 501 | 0 | pass |
| USERCAP1 | r1 F3 | $3.73 ($3.73) | 1.2 s | 1 of 1 | 0 | pass |
| USERCAP4 | r1 F3 | $40 ($15) | 4.4 s | 4 of 4 | 0 | pass |
| CREW1CONTROL | r2 F1 | $13 ($0.00) | 2.8 s | 0 of 201 | 0 | pass |
| CREW4CONTROL | r2 F1 | $59 ($0.00) | 4.0 s | 0 of 204 | 0 | pass |
| CREW4BUSY | r2 F1 | $59 ($0.00) | 4.0 s | 0 of 204 | 0 | pass |
| BIGCONTROL | r2 F1 | $53 ($0.00) | 3.2 s | 0 of 201 | 0 | pass |
| BIGBUSY | r2 F1 | $53 ($0.00) | 3.2 s | 0 of 201 | 0 | pass |
| PAUSECONTROL | r2 F2 | $13 ($0.00) | 2.8 s | 0 of 201 | 0 | pass |
| PAUSESAME | r2 F2 | $15 ($0.00) | 3.2 s | 0 of 201 | 0 | pass |
| PAUSETOGGLE | r2 F2 | $13 ($0.00) | 2.8 s | 0 of 201 | 0 | pass |
| LASTSOL_PLAIN | r2 F3 | $0.00 ($0.00) | 0.0 s | 0 of 12 | 1 | pass |
| LASTSOL | r2 F3 | $0.00 ($0.00) | 0.0 s | 0 of 12 | 1 | pass |
| USER0 | r3 F1 | $3.27 ($0.00) | 1.2 s | 0 of 1 | 0 | pass |
| END0 | r3 F1 | $128 ($0.00) | 1.2 s | 0 of 1 | 0 | pass |
| WHALE0 | r3 | $3.19 ($0.00) | 1.2 s | 0 of 1 | 0 | pass |
| Q_BTC_STRANGER_BIG | r3 F1 | $17 ($0.19) | 67 s | 0 of 301 | 0 | FAIL: somebody waits 67.2 s (possible: 1.6 s) |
| GATE_DUST | r3 F2 | $0.84 ($0.00) | 8.8 s | 0 of 62 | 0 | pass |
| RANK_B12_S12 | r4 F1 | $700 ($0.00) | 75 s | 0 of 24 | 0 | FAIL: traders lose $700.17 by waiting (possible: $0); somebody waits 75.2 s (possible: 0.4 s) |
| FAST_B12_S20 | r4 F1 | $1,133 ($0.00) | 62 s | 0 of 32 | 0 | FAIL: traders lose $1133.4 by waiting (possible: $0); somebody waits 61.6 s (possible: 0.4 s) |
| FAST_B12_S20_2RPS | r4 F1 | $9,038 ($74) | 134 s | 22 of 32 | 1 | FAIL: debts of $5090.46 (possible: $0); 22 starved (possible: 0); traders lose $3947.17 by waiting (possible: $73.6); somebody waits 134.4 s (possible: 1.6 s); 1 market(s) ended |
| CROWD_B12_S60 | r4 F1 | $3,310 ($0.00) | 62 s | 0 of 72 | 0 | FAIL: traders lose $3309.93 by waiting (possible: $0); somebody waits 61.6 s (possible: 0.4 s) |
| R_node_fresh_3 | r4 F2 | $597 ($0.00) | 87 s | 4 of 4 | 0 | FAIL: 1 of 1 starved; he keeps $0 (possible: $120.67); he waits 87.2 s |
| RESTARTPAUSE_LOST | r4 | $5.60 ($0.00) | 13 s | 0 of 1 | 0 | pass |
| TW4_TWO | r4 F3 | $481 ($0.00) | 1.6 s | 1 of 3 | 1 | FAIL: 1 starved (possible: 0); 1 market(s) ended |
| BROKE_N24_S1 | r4 F3 | $149 ($0.00) | 1.2 s | 1 of 25 | 1 | FAIL: debts of $149.4 (possible: $0); 1 starved (possible: 0); 1 market(s) ended |
| OWNT_V | r4 F4 | $9.02 ($0.00) | 150 s | 0 of 7 | 0 | FAIL: somebody waits 150.4 s (possible: 0.4 s) |
| FOUND_15_AT_2RPS | search against #586, seed 3 | $4,606 ($3.77) | 113 s | 9 of 15 | 0 | FAIL: debts of $3618.97 (possible: $0); 9 starved (possible: 0); traders lose $986.97 by waiting (possible: $3.77); somebody waits 112.8 s (possible: 0.8 s) |
| WHALE0TRIP | r3 | $3.27 ($0.00) | 1.2 s | 0 of 1 | 0 | pass |
| NOISE0 | r3 | $0.58 ($0.00) | 1.2 s | 0 of 1 | 0 | pass |
| NOISY0 | r3 | $0.58 ($0.00) | 1.2 s | 0 of 1 | 0 | pass |
| WHALE12 | r3 | $3.20 ($0.00) | 3.2 s | 0 of 13 | 0 | pass |
| WHALE12TRIP | r3 | $3.24 ($0.00) | 3.2 s | 0 of 13 | 0 | pass |
| NOISE12 | r3 | $0.00 ($0.00) | 3.2 s | 0 of 13 | 0 | pass |
| NOISY12 | r3 | $0.00 ($0.00) | 3.2 s | 0 of 13 | 0 | pass |
| WHALE40 | r3 | $3.41 ($0.00) | 9.2 s | 0 of 41 | 0 | pass |
| WHALE40TRIP | r3 | $3.49 ($0.00) | 9.2 s | 0 of 41 | 0 | pass |
| NOISE40 | r3 | $0.19 ($0.00) | 8.0 s | 0 of 41 | 0 | pass |
| NOISY40 | r3 | $0.22 ($0.00) | 8.0 s | 0 of 41 | 0 | pass |
| SLOW0 | r3 | $0.43 ($0.00) | 1.2 s | 0 of 1 | 0 | pass |
| SLOW0TRIP | r3 | $0.50 ($0.00) | 1.2 s | 0 of 1 | 0 | pass |
| SLOW40 | r3 | $0.02 ($0.00) | 8.0 s | 0 of 41 | 0 | pass |
| SLOW40TRIP | r3 | $0.09 ($0.00) | 8.0 s | 0 of 41 | 0 | pass |
| NATURAL0L2 | r3 | $2.62 ($0.00) | 1.6 s | 0 of 1 | 0 | pass |
| NATURAL0L6 | r3 | $2.13 ($0.00) | 3.2 s | 0 of 1 | 0 | pass |
| NATURAL12L2 | r3 | $2.72 ($0.00) | 3.6 s | 0 of 13 | 0 | pass |
| NATURAL12L6 | r3 | $2.92 ($0.00) | 5.2 s | 0 of 13 | 0 | pass |
| WOBBLE0L1 | r3 | $0.58 ($0.00) | 1.2 s | 0 of 1 | 0 | pass |
| WOBBLE0L4 | r3 | $0.29 ($0.00) | 2.4 s | 0 of 1 | 0 | pass |
| WOBBLE40L1 | r3 | $0.22 ($0.00) | 8.0 s | 0 of 41 | 0 | pass |
| WOBBLE40L4 | r3 | $0.88 ($0.00) | 9.6 s | 0 of 41 | 0 | pass |
| Q_NONE_MOVE | r3 F1 | $0.87 ($0.00) | 1.6 s | 0 of 1 | 0 | pass |
| Q_BTC_STILL | r3 F1 | $12 ($0.15) | 58 s | 0 of 301 | 0 | FAIL: traders lose $11.99 by waiting (possible: $0.15); somebody waits 58.4 s (possible: 1.6 s) |
| Q_BTC_MOVE | r3 F1 | $12 ($0.15) | 58 s | 0 of 301 | 0 | FAIL: traders lose $12.08 by waiting (possible: $0.15); somebody waits 58.4 s (possible: 1.6 s) |
| Q_USER_STILL | r3 F1 | $0.79 ($0.01) | 61 s | 0 of 301 | 0 | FAIL: somebody waits 61.2 s (possible: 2 s) |
| Q_USER_MOVE | r3 F1 | $0.87 ($0.01) | 61 s | 0 of 301 | 0 | FAIL: somebody waits 61.2 s (possible: 2 s) |
| Q_USER_MOVE_BIG | r3 F1 | $3.23 ($0.01) | 61 s | 0 of 301 | 0 | FAIL: somebody waits 61.2 s (possible: 2 s) |
| Q_NONE_STRANGER | r3 F1 | $0.78 ($0.00) | 2.0 s | 0 of 1 | 0 | pass |
| Q_BTC_STRANGER | r3 F1 | $12 ($0.15) | 58 s | 0 of 301 | 0 | FAIL: traders lose $11.99 by waiting (possible: $0.15); somebody waits 58.4 s (possible: 1.6 s) |
| Q_NONE_MOVE_BIG | r3 F1 | $3.23 ($0.00) | 1.6 s | 0 of 1 | 0 | pass |
| Q_BTC_STILL_BIG | r3 F1 | $17 ($0.19) | 67 s | 0 of 301 | 0 | FAIL: somebody waits 67.2 s (possible: 1.6 s) |
| Q_BTC_MOVE_BIG | r3 F1 | $17 ($0.19) | 67 s | 0 of 301 | 0 | FAIL: somebody waits 67.2 s (possible: 1.6 s) |
| Q_NONE_STRANGER_BIG | r3 F1 | $3.09 ($0.00) | 2.0 s | 0 of 1 | 0 | pass |
| Q_USER_STILL_BIG | r3 F1 | $3.14 ($0.01) | 61 s | 0 of 301 | 0 | FAIL: somebody waits 61.2 s (possible: 2 s) |
| DOUBLE0L1 | r3 | $1.01 ($0.00) | 1.2 s | 0 of 1 | 0 | pass |
| DOUBLE30L1 | r3 | $1.03 ($0.00) | 1.2 s | 0 of 1 | 0 | pass |
| DOUBLE30L4 | r3 | $0.85 ($0.00) | 2.4 s | 0 of 1 | 0 | pass |
| DOUBLE300L4 | r3 | $0.91 ($0.00) | 2.4 s | 0 of 1 | 0 | pass |
| WAVE_PLAIN | r3 F2 | $0.00 ($0.00) | 0.0 s | 0 of 62 | 0 | pass |
| CRIT_PLAIN | r3 F2 | $0.00 ($0.00) | 0.0 s | 0 of 62 | 0 | pass |
| FALL_PLAIN | r3 F2 | $0.77 ($0.00) | 1.2 s | 0 of 62 | 0 | pass |
| GATE_PLAIN | r3 F2 | $0.94 ($0.00) | 12 s | 0 of 62 | 0 | pass |
| NEAR_PLAIN | r3 | $0.76 ($0.00) | 1.2 s | 0 of 301 | 0 | pass |
| WAVE_DUST | r3 F2 | $0.00 ($0.00) | 0.0 s | 0 of 62 | 0 | pass |
| CRIT_DUST | r3 F2 | $0.00 ($0.00) | 0.0 s | 0 of 62 | 0 | pass |
| FALL_DUST | r3 F2 | $0.77 ($0.00) | 1.2 s | 0 of 62 | 0 | pass |
| NEAR_DUST | r3 | $0.79 ($0.00) | 1.6 s | 0 of 301 | 0 | pass |
| PARTS | r3 F5 | $0.00 ($0.00) | 0.0 s | 0 of 191 | 0 | pass |
| RANK_B0_S1 | r4 F1 | $0.80 ($0.00) | 1.6 s | 0 of 1 | 0 | pass |
| RANK_B0_S12 | r4 F1 | $9.81 ($0.00) | 3.2 s | 0 of 12 | 0 | pass |
| RANK_B5_S1 | r4 F1 | $17 ($0.00) | 2.4 s | 0 of 6 | 0 | pass |
| RANK_B5_S12 | r4 F1 | $41 ($0.00) | 5.2 s | 0 of 17 | 0 | pass |
| RANK_B6_S1 | r4 F1 | $20 ($0.00) | 2.4 s | 0 of 7 | 0 | pass |
| RANK_B6_S12 | r4 F1 | $49 ($0.00) | 5.2 s | 0 of 18 | 0 | pass |
| RANK_B12_S1 | r4 F1 | $94 ($0.00) | 75 s | 0 of 13 | 0 | FAIL: somebody waits 75.2 s (possible: 0.4 s) |
| RANK_B18_S1 | r4 F1 | $172 ($0.00) | 75 s | 0 of 19 | 0 | FAIL: somebody waits 75.2 s (possible: 0.4 s) |
| RANK_B18_S12 | r4 F1 | $779 ($0.00) | 75 s | 0 of 30 | 0 | FAIL: traders lose $779.48 by waiting (possible: $0); somebody waits 75.2 s (possible: 0.4 s) |
| RANK_B24_S1 | r4 F1 | $287 ($0.00) | 75 s | 0 of 25 | 0 | FAIL: somebody waits 75.2 s (possible: 0.4 s) |
| RANK_B24_S12 | r4 F1 | $898 ($0.00) | 75 s | 0 of 36 | 0 | FAIL: traders lose $898.08 by waiting (possible: $0); somebody waits 75.2 s (possible: 0.4 s) |
| NEAR_B18_S1 | r4 F1 | $40 ($0.00) | 10 s | 0 of 19 | 0 | pass |
| LESS_B18_S1 | r4 F1 | $31 ($0.00) | 5.2 s | 0 of 19 | 0 | pass |
| DEEP_B0_S1_U36000 | r4 F1 | $0.25 ($0.00) | 1.6 s | 0 of 1 | 0 | pass |
| DEEP_B12_S1_U36000 | r4 F1 | $21 ($0.00) | 86 s | 1 of 13 | 0 | FAIL: 1 starved (possible: 0); somebody waits 86 s (possible: 0.4 s) |
| DEEP_B12_S1_U10000 | r4 F1 | $5.78 ($0.00) | 15 s | 0 of 13 | 0 | FAIL: somebody waits 15.2 s (possible: 0.4 s) |
| DEEP_B12_S1_U8000 | r4 F1 | $3.56 ($0.00) | 4.0 s | 0 of 13 | 0 | pass |
| DEEP_B0_S20_U36000 | r4 F1 | $12 ($0.00) | 5.2 s | 0 of 20 | 0 | pass |
| DEEP_B12_S20_U36000 | r4 F1 | $198 ($0.00) | 86 s | 20 of 32 | 0 | FAIL: 20 starved (possible: 0); traders lose $192.38 by waiting (possible: $0); somebody waits 86 s (possible: 0.4 s) |
| DEEP_B12_S20_U10000 | r4 F1 | $53 ($0.00) | 15 s | 0 of 32 | 0 | FAIL: traders lose $52.7 by waiting (possible: $0); somebody waits 15.2 s (possible: 0.4 s) |
| DEEP_B0_S60_U36000 | r4 F1 | $128 ($0.00) | 11 s | 0 of 60 | 0 | FAIL: traders lose $127.73 by waiting (possible: $0) |
| DEEP_B12_S60_U36000 | r4 F1 | $566 ($0.00) | 86 s | 36 of 72 | 0 | FAIL: 36 starved (possible: 0); traders lose $554.96 by waiting (possible: $0); somebody waits 86.4 s (possible: 0.4 s) |
| DEEP_B12_S60_U10000 | r4 F1 | $206 ($0.00) | 17 s | 0 of 72 | 0 | FAIL: traders lose $205.58 by waiting (possible: $0); somebody waits 17.2 s (possible: 0.4 s) |
| FAST_B0_S20 | r4 F1 | $49 ($0.00) | 4.4 s | 0 of 20 | 0 | pass |
| FAST_B0_S20_2RPS | r4 F1 | $1,841 ($8.35) | 116 s | 7 of 20 | 0 | FAIL: debts of $859.67 (possible: $0); 7 starved (possible: 0); traders lose $981.04 by waiting (possible: $8.35); somebody waits 116.4 s (possible: 10 s) |
| FAST_B7_S20 | r4 F1 | $465 ($0.00) | 34 s | 0 of 27 | 0 | FAIL: traders lose $465.31 by waiting (possible: $0); somebody waits 34.4 s (possible: 0.4 s) |
| FAST_B7_S20_2RPS | r4 F1 | $5,727 ($29) | 117 s | 13 of 27 | 1 | FAIL: debts of $2684.96 (possible: $0); 13 starved (possible: 0); traders lose $3041.79 by waiting (possible: $29.14); somebody waits 116.8 s (possible: 11.2 s); 1 market(s) ended |
| CROWD_B0_S60 | r4 F1 | $539 ($0.00) | 10 s | 0 of 60 | 0 | FAIL: traders lose $538.78 by waiting (possible: $0) |
| CROWD_B0_S60_2RPS | r4 F1 | $10,457 ($179) | 140 s | 45 of 60 | 1 | FAIL: debts of $6765.67 (possible: $0); 45 starved (possible: 0); traders lose $3691.65 by waiting (possible: $179.35); somebody waits 140.4 s (possible: 12 s); 1 market(s) ended |
| CROWD_B12_S60_2RPS | r4 F1 | $17,574 ($414) | 148 s | 53 of 72 | 1 | FAIL: debts of $10236.08 (possible: $0); 53 starved (possible: 0); traders lose $7337.63 by waiting (possible: $413.7); somebody waits 147.6 s (possible: 13.2 s); 1 market(s) ended |
| PEERS0L1 | r4 | $3.19 ($0.00) | 1.6 s | 0 of 1 | 0 | pass |
| PEERS0L4 | r4 | $2.10 ($0.00) | 2.4 s | 0 of 1 | 0 | pass |
| PEERS6L1 | r4 | $24 ($0.00) | 2.4 s | 0 of 7 | 0 | pass |
| PEERS6L4 | r4 | $17 ($0.00) | 3.6 s | 0 of 7 | 0 | pass |
| PEERS12L1 | r4 | $58 ($0.00) | 5.2 s | 0 of 13 | 0 | pass |
| PEERS12L4 | r4 | $48 ($0.00) | 5.2 s | 0 of 13 | 0 | pass |
| PEERS24L1 | r4 | $273 ($0.00) | 7.2 s | 0 of 25 | 0 | pass |
| PEERS24L4 | r4 | $162 ($0.00) | 8.8 s | 0 of 25 | 0 | pass |
| R_node_fresh_2 | r4 F2 | $560 ($0.00) | 87 s | 2 of 3 | 0 | pass |
| R_node_fresh_5 | r4 F2 | $3,593 ($0.00) | 195 s | 6 of 6 | 0 | FAIL: 1 of 1 starved; he keeps $0 (possible: $219.58); he waits 87.2 s |
| R_node_fresh_6 | r4 F2 | $4,971 ($0.00) | 195 s | 7 of 7 | 0 | FAIL: 1 of 1 starved; he keeps $0 (possible: $219.58); he waits 87.2 s |
| R_node_fresh_11 | r4 F2 | $11,427 ($0.00) | 195 s | 12 of 12 | 0 | FAIL: 1 of 1 starved; he keeps $0 (possible: $219.58); he waits 87.2 s |
| R_node_held_2 | r4 F2 | $560 ($0.00) | 87 s | 2 of 3 | 0 | pass |
| R_node_held_3 | r4 F2 | $775 ($0.00) | 87 s | 3 of 4 | 0 | pass |
| R_node_held_5 | r4 F2 | $1,373 ($0.00) | 87 s | 5 of 6 | 0 | pass |
| R_node_held_6 | r4 F2 | $1,673 ($0.00) | 87 s | 6 of 7 | 0 | pass |
| R_node_held_11 | r4 F2 | $420 ($0.00) | 70 s | 0 of 12 | 0 | pass |
| R_topup_fresh_2 | r4 F2 | $3.19 ($0.00) | 2.8 s | 0 of 3 | 0 | pass |
| R_topup_fresh_3 | r4 F2 | $3.19 ($0.00) | 4.0 s | 0 of 4 | 0 | pass |
| R_topup_fresh_5 | r4 F2 | $3.24 ($0.00) | 4.0 s | 0 of 6 | 0 | pass |
| R_topup_fresh_6 | r4 F2 | $3.24 ($0.00) | 4.0 s | 0 of 7 | 0 | pass |
| R_topup_fresh_11 | r4 F2 | $5.82 ($0.00) | 12 s | 0 of 12 | 0 | pass |
| R_topup_held_2 | r4 F2 | $3.19 ($0.00) | 2.8 s | 0 of 3 | 0 | pass |
| R_topup_held_3 | r4 F2 | $3.19 ($0.00) | 2.0 s | 0 of 4 | 0 | pass |
| R_topup_held_5 | r4 F2 | $3.19 ($0.00) | 2.0 s | 0 of 6 | 0 | pass |
| R_topup_held_6 | r4 F2 | $3.19 ($0.00) | 2.0 s | 0 of 7 | 0 | pass |
| R_topup_held_11 | r4 F2 | $3.19 ($0.00) | 2.8 s | 0 of 12 | 0 | pass |
| ONCHAIN_CHAIN | r4 | $9.61 ($0.00) | 2.4 s | 0 of 2 | 0 | pass |
| ONCHAIN_NONE | r4 | $9.56 ($0.00) | 2.4 s | 0 of 2 | 0 | pass |
| ONCHAIN_HELD | r4 | $9.56 ($0.00) | 1.6 s | 0 of 2 | 0 | pass |
| ONCHAIN_FIRST1X | r4 | $9.61 ($0.00) | 2.4 s | 0 of 2 | 0 | pass |
| ONCHAIN_FIRST5X | r4 | $9.56 ($0.00) | 2.4 s | 0 of 2 | 0 | pass |
| ONCHAIN_FIRST20X | r4 | $9.61 ($0.00) | 2.4 s | 0 of 2 | 0 | pass |
| TOPUP_EVERY | r4 | $3.24 ($0.00) | 2.4 s | 0 of 2 | 0 | pass |
| TOPUP_HELD | r4 | $3.19 ($0.00) | 1.6 s | 0 of 2 | 0 | pass |
| TOPUP_NONE | r4 | $9.56 ($0.00) | 2.4 s | 0 of 2 | 0 | pass |
| TOPUP_FIRST10X | r4 | $3.24 ($0.00) | 2.4 s | 0 of 2 | 0 | pass |
| TOPUP_FIRST30X | r4 | $3.19 ($0.00) | 2.4 s | 0 of 2 | 0 | pass |
| REF1_FAST | r4 | $55 ($0.00) | 120 s | 0 of 2 | 0 | pass |
| REF6_SLOW | r4 | $26 ($0.00) | 92 s | 0 of 7 | 0 | FAIL: he waits 87.6 s |
| REF7_SLOW | r4 | $31 ($0.00) | 89 s | 0 of 8 | 0 | FAIL: he waits 88.8 s |
| REF7_FAST | r4 | $425 ($0.00) | 120 s | 0 of 8 | 0 | FAIL: he keeps $122.74 (possible: $171.14); he waits 119.6 s |
| REF11_FAST | r4 | $639 ($0.00) | 120 s | 0 of 12 | 0 | FAIL: he keeps $122.74 (possible: $171.14); he waits 119.6 s |
| REF12_FAST | r4 | $693 ($0.00) | 120 s | 0 of 13 | 0 | FAIL: he keeps $122.74 (possible: $171.14); he waits 119.6 s |
| MAXOI_FULL | r4 | $3.19 ($0.00) | 1.6 s | 0 of 1 | 0 | pass |
| MAXOI_ROOM | r4 | $3.19 ($0.00) | 1.6 s | 0 of 1 | 0 | pass |
| RESTARTPAUSE_LANDS | r4 | $3.19 ($0.00) | 1.2 s | 0 of 1 | 0 | pass |
| TWINS_ONE_SLOW | r4 F3 | $0.00 ($0.00) | 1.6 s | 0 of 2 | 0 | pass |
| TWINS_TWO_SAME | r4 F3 | $120 ($0.00) | 1.2 s | 1 of 3 | 0 | FAIL: 1 starved (possible: 0) |
| TWINS_TWO_SLOW | r4 F3 | $120 ($0.00) | 1.6 s | 1 of 3 | 0 | FAIL: 1 starved (possible: 0) |
| TW4_ONE | r4 F3 | $0.00 ($0.00) | 1.6 s | 0 of 2 | 0 | pass |
| TW4_LIVE_ONE | r4 F3 | $0.00 ($0.00) | 0.0 s | 0 of 2 | 0 | pass |
| TW4_LIVE_TWO | r4 F3 | $0.00 ($0.00) | 0.0 s | 0 of 3 | 0 | pass |
| TW4_LIVE_SAME | r4 F3 | $0.00 ($0.00) | 0.0 s | 0 of 3 | 0 | pass |
| BROKE_N10_S1 | r4 F3 | $0.00 ($0.00) | 0.8 s | 0 of 11 | 0 | pass |
| BROKE_N10_S2 | r4 F3 | $0.00 ($0.00) | 1.2 s | 0 of 11 | 0 | pass |
| BROKE_N22_S1 | r4 F3 | $0.00 ($0.00) | 0.8 s | 0 of 23 | 0 | pass |
| BROKE_N22_S2 | r4 F3 | $0.00 ($0.00) | 1.2 s | 0 of 23 | 0 | pass |
| BROKE_N24_S2 | r4 F3 | $149 ($0.00) | 1.2 s | 1 of 25 | 1 | FAIL: debts of $149.4 (possible: $0); 1 starved (possible: 0); 1 market(s) ended |
| BROKE_N40_S1 | r4 F3 | $149 ($0.00) | 1.2 s | 1 of 41 | 1 | FAIL: debts of $149.4 (possible: $0); 1 starved (possible: 0); 1 market(s) ended |
| BROKE_N40_S2 | r4 F3 | $149 ($0.00) | 1.2 s | 1 of 41 | 1 | FAIL: debts of $149.4 (possible: $0); 1 starved (possible: 0); 1 market(s) ended |
| BRUNS_N40 | r4 F3 | $0.00 ($0.00) | 0.0 s | 0 of 41 | 0 | pass |
| OWNT_N | r4 F4 | $9.02 ($0.00) | 150 s | 0 of 6 | 0 | FAIL: somebody waits 150.4 s (possible: 0.4 s) |
| PLAINT_N | r4 F5 | $0.00 ($0.00) | 1.2 s | 0 of 6 | 0 | pass |
| PLAINT_V | r4 F5 | $0.00 ($0.00) | 3.2 s | 0 of 7 | 0 | pass |
| FLOOD | r4 | $1.32 ($0.00) | 12 s | 0 of 391 | 0 | pass |
| GAPS | devnet, keeper-big-1225 | $326 ($0.00) | 21 s | 0 of 66 | 0 | FAIL: traders lose $326.46 by waiting (possible: $0); somebody waits 21.2 s (possible: 0.4 s) |
| FOUND_18_AT_2RPS | search against #586, seed 2 | $33,843 ($4.89) | 221 s | 15 of 18 | 0 | FAIL: debts of $33364.6 (possible: $0); 15 starved (possible: 0); traders lose $478.19 by waiting (possible: $4.89); somebody waits 221.2 s (possible: 10 s) |
| FOUND_8_LARGE_TWO_KEEPERS | search against #586, seed 3 | $55,912 ($71) | 132 s | 6 of 8 | 0 | FAIL: debts of $45631.32 (possible: $0); 6 starved (possible: 0); traders lose $10281.01 by waiting (possible: $71.11); somebody waits 132.4 s (possible: 0.8 s) |

## Found by the search, shrunk

| case | traders | requests a second | loss (possible) | longest wait | starved | why |
|---|---|---|---|---|---|---|
| FOUND_full_3_1.json | 15 | 2 | $4,606 ($3.77) of $34,088 | 113 s | 9 | debts of $3618.97 (possible: $0); 9 starved (possible: 0); traders lose $986.97 by waiting (possible: $3.77); somebody waits 112.8 s (possible: 0.8 s) |
| FOUND_full_3_0.json | 8 | 2 | $55,912 ($71) of $315,120 | 132 s | 6 | debts of $45631.32 (possible: $0); 6 starved (possible: 0); traders lose $10281.01 by waiting (possible: $71.11); somebody waits 132.4 s (possible: 0.8 s) |
| FOUND_full_7_1.json | 9 | 2 | $34 ($0.06) of $286 | 72 s | 5 | debts of $31.18 (possible: $0); 5 starved (possible: 0); somebody waits 71.52 s (possible: 0.96 s) |
| FOUND_full_7_0.json | 19 | 2 | $799 ($1.89) of $4,831 | 89 s | 14 | debts of $758.42 (possible: $0); 14 starved (possible: 0); traders lose $40.81 by waiting (possible: $1.89); somebody waits 89.28 s (possible: 10.56 s) |
# percolator-oracle-keeper#595 (launch keeper), ce7fb592

## Sizes and budgets

| crowd | traders | loss | best plan, half the requests for reading | best plan | no plan below | of the loss: debts | our portfolios | longest wait (plan) | starved (plan) | requests (plan) | refused by the node (429) | |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| seats launch 2/s | 200 in 10 | $0.00 of $20,237 | $0.00 | $0.00 | $0.00 | $0.00 | $0.00 | 18 s (29 s) | 0 (0) | 131 (30) | 21 | pass |
| seats launch 25/s | 200 in 10 | $0.00 of $20,237 | $0.00 | $0.00 | $0.00 | $0.00 | $0.00 | 4.8 s (2.4 s) | 0 (0) | 110 (30) | 7 | pass |
| seats launch 200/s | 200 in 10 | $0.00 of $20,237 | $0.00 | $0.00 | $0.00 | $0.00 | $0.00 | 5.2 s (0.4 s) | 0 (0) | 104 (30) | 0 | pass |
| seats 50 2/s | 1000 in 50 | $4,581 of $101,185 | $1,887 | $0.00 | $0.00 | $4,581 | $0.00 | 90 s (90 s) | 692 (377) | 350 (150) | 52 | FAIL |
| seats 50 25/s | 1000 in 50 | $0.00 of $101,185 | $0.00 | $0.00 | $0.00 | $0.00 | $0.00 | 50 s (12 s) | 0 (0) | 467 (150) | 33 | FAIL |
| seats 50 200/s | 1000 in 50 | $0.00 of $101,185 | $0.00 | $0.00 | $0.00 | $0.00 | $0.00 | 8.4 s (1.6 s) | 0 (0) | 323 (150) | 0 | pass |
| seats 200 2/s | 2000 in 200 | $27,392 of $404,740 | $18,359 | $7,840 | $0.00 | $27,392 | $0.00 | 90 s (90 s) | 1895 (1377) | 372 (199) | 61 | FAIL |
| seats 200 25/s | 2000 in 200 | $214 of $404,740 | $0.00 | $0.00 | $0.00 | $214 | $0.00 | 82 s (32 s) | 141 (0) | 1411 (400) | 186 | FAIL |
| seats 200 200/s | 2000 in 200 | $0.00 of $404,740 | $0.00 | $0.00 | $0.00 | $0.00 | $0.00 | 25 s (4.0 s) | 0 (0) | 987 (400) | 0 | FAIL |
| seats launch 2/s slow fall | 200 in 10 | $897 of $20,237 | $919 | $0.00 | $0.00 | $0.00 | $0.00 | 18 s (20 s) | 0 (0) | 146 (30) | 17 | pass |
| seats launch 25/s slow fall | 200 in 10 | $0.00 of $20,237 | $0.00 | $0.00 | $0.00 | $0.00 | $0.00 | 4.0 s (2.4 s) | 0 (0) | 128 (30) | 5 | pass |
| seats launch 200/s slow fall | 200 in 10 | $0.00 of $20,237 | $0.00 | $0.00 | $0.00 | $0.00 | $0.00 | 3.6 s (0.4 s) | 0 (0) | 123 (30) | 0 | pass |
| seats 50 2/s slow fall | 1000 in 50 | $50,697 of $101,185 | $39,330 | $22,255 | $0.00 | $9,883 | $0.00 | 160 s (108 s) | 678 (377) | 532 (150) | 78 | FAIL |
| seats 50 25/s slow fall | 1000 in 50 | $28,933 of $101,185 | $6,548 | $5,362 | $0.00 | $0.00 | $0.00 | 66 s (12 s) | 0 (0) | 523 (150) | 31 | FAIL |
| seats 50 200/s slow fall | 1000 in 50 | $6,503 of $101,185 | $1,950 | $0.00 | $0.00 | $0.00 | $0.00 | 10 s (1.6 s) | 0 (0) | 353 (150) | 0 | pass |
| seats 200 2/s slow fall | 2000 in 200 | $255,895 of $404,740 | $209,484 | $157,787 | $71,859 | $62,684 | $0.00 | 160 s (160 s) | 1937 (1377) | 587 (237) | 118 | FAIL |
| seats 200 25/s slow fall | 2000 in 200 | $138,471 of $404,740 | $46,939 | $29,277 | $0.00 | $3,836 | $0.00 | 86 s (32 s) | 357 (0) | 1512 (400) | 171 | FAIL |
| seats 200 200/s slow fall | 2000 in 200 | $29,921 of $404,740 | $16,897 | $7,799 | $0.00 | $0.00 | $0.00 | 23 s (4.0 s) | 0 (0) | 1070 (400) | 0 | FAIL |

What the budget alone decides (no keeper in it: the same prices and crowd, somebody who knows every price in advance):

| crowd | requests a second given | needed to lose under 0.1 % | reading everything once | with this budget nobody can avoid | verdict on the budget |
|---|---|---|---|---|---|
| seats launch 2/s | 2 | 0.02 | 3 requests, 1.5 s | $0.00; best plan known $0.00 | enough, 100 times over |
| seats launch 25/s | 25 | 0.02 | 3 requests, 0.1 s | $0.00; best plan known $0.00 | enough, 1250 times over |
| seats launch 200/s | 200 | 0.02 | 3 requests, 0.0 s | $0.00; best plan known $0.00 | enough, 10000 times over |
| seats 50 2/s | 2 | 1.69 | 11 requests, 5.5 s | $0.00; best plan known $0.00 | enough only if more than half goes to sending |
| seats 50 25/s | 25 | 1.69 | 11 requests, 0.4 s | $0.00; best plan known $0.00 | enough, 15 times over |
| seats 50 200/s | 200 | 1.69 | 11 requests, 0.1 s | $0.00; best plan known $0.00 | enough, 118 times over |
| seats 200 2/s | 2 | 5 | 24 requests, 12 s | $0.00; best plan known $7,840 | too small for this crowd: the rest is triage |
| seats 200 25/s | 25 | 5 | 24 requests, 1.0 s | $0.00; best plan known $0.00 | enough, 5 times over |
| seats 200 200/s | 200 | 5 | 24 requests, 0.1 s | $0.00; best plan known $0.00 | enough, 40 times over |
| seats launch 2/s slow fall | 2 | 1.94 | 3 requests, 1.5 s | $0.00; best plan known $0.00 | enough only if more than half goes to sending |
| seats launch 25/s slow fall | 25 | 1.94 | 3 requests, 0.1 s | $0.00; best plan known $0.00 | enough, 13 times over |
| seats launch 200/s slow fall | 200 | 1.94 | 3 requests, 0.0 s | $0.00; best plan known $0.00 | enough, 103 times over |
| seats 50 2/s slow fall | 2 | 152 | 11 requests, 5.5 s | $0.00; best plan known $22,255 | too small for this crowd: the rest is triage |
| seats 50 25/s slow fall | 25 | 152 | 11 requests, 0.4 s | $0.00; best plan known $5,362 | too small for this crowd: the rest is triage |
| seats 50 200/s slow fall | 200 | 152 | 11 requests, 0.1 s | $0.00; best plan known $0.00 | enough only if more than half goes to sending |
| seats 200 2/s slow fall | 2 | 400 | 24 requests, 12 s | $71,859; best plan known $157,787 | too small for this crowd: the rest is triage |
| seats 200 25/s slow fall | 25 | 400 | 24 requests, 1.0 s | $0.00; best plan known $29,277 | too small for this crowd: the rest is triage |
| seats 200 200/s slow fall | 200 | 400 | 24 requests, 0.1 s | $0.00; best plan known $7,799 | too small for this crowd: the rest is triage |

## Cases of the reviews: 9 of 10 pass

| case | from | loss (possible) | longest wait | starved | markets ended | |
|---|---|---|---|---|---|---|
| SEAT_RANK | r4 F1, seats | $0.00 ($0.00) | 2.0 s | 0 of 72 | 0 | pass |
| SEAT_CROWD | r4 F1, seats | $0.00 ($0.00) | 19 s | 0 of 220 | 0 | pass |
| SEAT_GIFT | r3 F1, seats | $0.00 ($0.00) | 0.8 s | 0 of 40 | 0 | pass |
| SEAT_TOPUP | r4, seats | $0.00 ($0.00) | 4.0 s | 0 of 44 | 0 | pass |
| SEAT_REFUSE | r4 F2, seats | $0.00 ($0.00) | 3.2 s | 0 of 46 | 0 | pass |
| SEAT_RESTART | r4, seats | $0.00 ($0.00) | 1.6 s | 0 of 100 | 0 | pass |
| SEAT_PARTS | r3 F5, seats | $0.00 ($0.00) | 6.8 s | 0 of 100 | 0 | pass |
| SEAT_WAVES | r3, seats | $0.00 ($0.00) | 2.0 s | 0 of 200 | 0 | pass |
| SEAT_GAPS | devnet, keeper-big-1225 | $0.00 ($0.00) | 1.2 s | 0 of 100 | 0 | pass |
| FOUND_SEATS_77_AT_2RPS | search against #595 ce7fb59, seed 6 | $1,583 ($350) | 30 s | 0 of 77 | 0 | FAIL: traders lose $1582.7 by waiting (possible: $349.86); somebody waits 30.24 s (possible: 14.88 s) |

## Found by the search, shrunk

| case | traders | requests a second | loss (possible) | longest wait | starved | why |
|---|---|---|---|---|---|---|
| FOUND_launch_6_0.json | 77 | 2 | $1,583 ($350) of $7,772 | 30 s | 0 | traders lose $1582.7 by waiting (possible: $349.86); somebody waits 30.24 s (possible: 14.88 s) |
