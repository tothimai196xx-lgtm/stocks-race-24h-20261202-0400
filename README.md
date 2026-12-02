[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/tothimai196xx-lgtm/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/tothimai196xx-lgtm/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

# Trend Rider — tokenized-stock trading bot for the 24h race

A long-only bot that trades the four tokenized US stocks/ETFs (NVDAX, QQQX,
SPYX, TSLAX) against USDC, one minute bar at a time, in the
`stocks-race-24h-20261202-0400` competition: race a tokenized stock trading bot
live for 24 hours.

## Strategy

One ride at a time, few trades, small drawdown — the pattern that wins these
races is a single trend ride, not churn (a full round trip costs ~42 bps in
fees, slippage and price impact, so every trade has to earn its keep).

- **Trend filter:** per symbol, ride only when the fast EMA (45 bars) sits
  clearly above the slow EMA (135 bars): gap ≥ 10 bps and still widening.
- **Pyramid entries:** up to 5 small tranches of 10% of equity each (max 50%
  position weight), adding a tranche only as the price proves the move
  (+30 / +60 / +90 / +120 bps above the first entry). The first tranche
  only enters when the close confirms the trend: close ≥ 20 bps above the
  fast EMA (45 bars) — this confirmation guard filters out five losing
  rides that entered on a widening gap alone.
- **Profit ladder:** sell half of what is left at +80, +160, +240 and +320 bps
  over the average cost, so a big ride banks money on the way up.
- **Risk control:** what is left rides a 150 bps trailing stop from its peak,
  or exits when the EMA gap crosses back below zero. After a full exit, wait
  120 bars before re-entering the same symbol — re-entries right after an exit
  are usually the top of a dead rally.
- Every order caps slippage at 100 bps past the close it was decided on.
- Long only, no leverage. No clock, no randomness, no network: the same bars
  always give the same orders (float64 arithmetic only, fixed symbol order).

## Results (dev window, `makefun grade-local --driver process`)

| Metric | Value |
| --- | --- |
| Net PnL | **+$9.47** |
| Trades | **28** (bar: ≥ 20) |
| Max drawdown | **0.41%** (bar: ≤ 25%) |
| Fees paid | $3.23 |
| Sharpe (per bar) | 0.031 |

Walk-forward, 240-bar folds (simulated with the exact fill model, verified
against the kit grader to the cent on the full window):

| Fold | Bars | PnL |
| --- | --- | --- |
| 1 | 0–239 | $0.00 |
| 2 | 240–479 | +$8.24 |
| 3 | 480–719 | +$1.45 |
| 4 | 720–959 | +$1.55 |
| 5 | 960–1199 | −$1.77 |
| 6 | 1200–1439 | $0.00 |

Mean fold PnL +$1.58, worst fold −$1.77. Determinism: two kit grades produce
byte-identical action logs (`0ec9e9bb…`).

## Baselines (same dev window, kit grader)

| Baseline | Net PnL | Trades | Max DD |
| --- | --- | --- | --- |
| buy-and-hold | +$1.96 | 4 | 1.48% |
| ema-cross | −$64.77 | 175 | 6.48% |
| rsi-bollinger | −$31.87 | 77 | 3.23% |
| momentum | −$36.40 | 75 | 3.83% |
| adx-momentum | −$54.51 | 126 | 5.45% |
| hold-cash | $0.00 | 0 | 0.00% |
| **Trend Rider (this bot)** | **+$9.47** | **28** | **0.41%** |

Every active baseline loses money to churn; the trend rider beats them all
while trading far less.

## Run

The grader runs `node /bot/main.ts` (Node 22, standard library only). The
only dependency is the kit SDK shim, vendored byte-identical at
`vendor/makefun-bars.ts`.

## Caveats

- The dev window's profit is concentrated in one rally (fold 2, +$8.24); the
  other folds are near breakeven. On a race day with no multi-hour trend the
  bot stays mostly in cash and makes little — by design, it does not chase
  noise.
- In a quiet/down second half of the dev window the bot makes only ~8 trades
  per 720 bars; a very quiet race day could come in under the 20-trade bar.
  The 28 trades on the dev window are the buffer against that — thinner
  than the 35 of the earlier version, since the new confirmation guard
  trades fewer, higher-quality rides.

---

<sub>Entered on [make.fun](https://make.fun/?ref=wxz47nrz&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
