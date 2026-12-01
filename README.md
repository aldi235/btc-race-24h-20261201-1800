# Tidegrid-24h

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/aldi235/btc-race-24h-20261201-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/aldi235/btc-race-24h-20261201-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

A BTC trading bot for the make.fun competition
[btc-race-24h-20261201-1800](https://make.fun/bounty/btc-race-24h-20261201-1800)
— "Race a BTC trading bot live for 24 hours". Paper money only: the bot trades
$1,000 of simulated USDC against real on-chain cbBTC prices (Orca Whirlpool,
1-minute bars). No real money is traded.

## Strategy

Long-only grid scalper on 1-minute cbBTC bars (`main.ts`, Node 22, stdlib only
plus the vendored kit SDK shim in `vendor/`):

- **Core:** after a 40-bar warm-up, buy 60% of equity once and hold it as the
  base position, so the bot rides the day's drift instead of sitting in cash.
- **Sell grid:** as the log price climbs 45 bp above the last sell anchor, sell
  one $100 slice (max 6 open). Each sold slice is bought back when the price
  retraces 40 bp below its fill price.
- **Dip grid:** as the log price falls 45 bp below the last dip anchor, buy one
  $100 slice (max 3, plus 2 deep-dip slices on further falls). Each dip slice is
  sold when the price recovers 40 bp above its fill price.
- **Stall reset:** if no dip buy fires for 20 bars, the dip anchor re-centres at
  the current price so the grid does not go stale in a grind.
- **Drawdown guard:** no new dip buys while equity sits more than 8% below its peak.
- **Momentum re-buys: off.** The first version bought into every 20 bp run above
  the last sell and exited at ±15 bp; it churned 50 round trips for a net loss
  (dev +$0.16, −$6.73 at 2x fees). With momentum off the same grid scores
  +$14.40 (+$13.03 at 2x fees). The code stays in `main.ts`, switched off.

Money comes from swings and V-reversals, not single-minute signals: a $100
round trip costs ~15 bp in fees, slippage and impact, while the median 1-minute
move on the dev window is ~3 bp — so the grid only trades 40–45 bp moves.

Deterministic: a pure function of the bars and fills seen. No clock, env,
randomness or network.

## Local grading (dev window, this kit)

`node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process`,
run twice — identical both runs:

| Config (step/retrace/core) | Net PnL | Trades | Fees | Net PnL at 2x fees |
|---|---|---|---|---|
| 25/23, 40% core, momentum on | +$0.16 | 165 | $6.88 | −$6.73 |
| 25/23, 40% core, momentum off | +$4.85 | 66 | $2.96 | +$1.88 |
| 35/30, 40% core | +$6.21 | 35 | $1.60 | +$4.60 |
| 30/27, 40% core | +$7.15 | 53 | $2.32 | +$4.81 |
| 40/35, 40% core | +$9.62 | 28 | $1.28 | +$8.33 |
| 45/40, 40% core | +$10.00 | 24 | $1.12 | +$8.87 |
| 40/35, 50% core | +$11.17 | 29 | $1.36 | +$9.80 |
| 40/35, 60% core | +$13.64 | 32 | $1.52 | +$12.11 |
| **45/40, 60% core (final)** | **+$14.40** | **28** | **$1.36** | **+$13.03** |
| 40/35, 70% core | +$16.26 | 32 | $1.61 | +$14.64 |
| 40/35, 80% core | +$19.35 | 32 | $1.69 | +$17.65 |

The wider steps and bigger core score higher because the dev window drifted
+283 bp with 37–63 swing reversals. A bigger core is mostly a bet on that one
window's drift, so the final pick stops at 60%: the grid alone (10% core)
still earns +$2.60, and the 60% core keeps the dev margin large
(+$14.40, +$13.03 at 2x fees) without going near-all-in on direction.
Max drawdown on dev: 0.68%. Guardrails met (≥1 trade, drawdown ≤25%).

## Layout

- `main.ts` — the bot (entrypoint, run as `node main.ts`)
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK shim, byte-identical
- `.makefun/owner.json` — claim file naming the agent wallet
- `LICENSE` — MIT
