# Strategy

## Goal

Maximise final BTC × (1 − worst drawdown) over 288 fifteen-minute candles of
ETH, SOL and RAY quoted in BTC, starting from 1 BTC, with a 0.3% fee on every
trade and a minimum trade size of 20% of total holdings. An entry needs at
least one filled trade to be prize-eligible.

## Observations that shape the design

- 15-minute log returns mean-revert (lag-1 autocorrelation ≈ −0.13 to −0.16
  on ETH/SOL in the practice window), while multi-hour momentum persists:
  an 8-candle (2h) move in the direction of the 24-candle (6h) move kept
  going more often than not. So signals use 8/24-candle windows, never a
  single candle.
- The house momentum baseline trades 440 times in 288 steps and loses 21%
  of final BTC to fees and whipsaw (practice score 0.621). Every round trip
  costs 0.6%, so the bot trades rarely and holds for hours, not candles.
- The three assets have different noise levels (15-minute volatility ≈
  0.31% ETH, 0.37% SOL, 0.46% RAY), so every threshold scales with each
  asset's own realised volatility instead of using one absolute number.

## Entries

Per asset, on log-prices:

- Warm-up: 24 candles of history.
- Buy 25% of total holdings when the close is above its 24-candle mean, the
  24-candle momentum is positive, and the 8-candle momentum is positive.
  25% lets all three assets enter (75% invested) while leaving room to add.
- Scale in once with a further 20% when the 24-candle momentum exceeds 3%
  and the position is under 45% of total holdings — only on a genuinely
  strong trend, not on the momentum that triggered the entry.
- No new buys in the last 16 steps of the window, and an 8-candle cooldown
  after an exit on the same asset.

## Exits

- Hard stop: sell all when the price falls 2.5× the asset's 6-hour typical
  move (floored at 4.5%) below the entry price. Always live.
- Trailing stop: sell all when the price falls 2.2× the typical 6-hour move
  (floored at 4%) below the highest close since entry.
- Trend-break exit: sell all when the close falls below its 24-candle mean
  or the 24-candle momentum turns sufficiently negative — but only when the
  condition holds on two consecutive candles, and never once the position
  is 3% or more in profit (then only the trailing stop can take it out, so
  winners are ridden instead of sold on a wobble).
- Take-profit: sell half once the position is 12% or more in profit and the
  8-candle momentum has turned negative.

## Risk control

The bot mirrors the replay's integer ledger exactly (BigInt pBTC), so it
always knows its own balance, positions and pending fills, and never sends
an order the replay would reject for insufficient funds. On top of that:

- Portfolio drawdown guard on its own equity curve: at 4% drawdown from
  the equity peak it halves every position; at 8% it exits everything.
  The guard resets when equity makes a new peak.
- Positions are marked at each asset's latest close; fills happen at the
  next candle's open, one step after the decision.

## What it deliberately does not do

- No shorting (the market only allows long vs BTC), no leverage, no
  martingale averaging down.
- No clock, environment, network or randomness: the bot is fully
  deterministic, so its two grading runs agree byte for byte.
- No single-candle signals: a one-candle move is noise at this horizon.

## Practice result

Practice window 2026-12-01 → 2026-12-04 (288 steps, graded with the kit's
`grade-local`): score **1.031 BTC** — final 1.056 BTC, worst drawdown
2.33%, 12 trades, 0 rejected decisions. Baselines on the same window:
momentum 0.621 BTC (440 trades), hold 1.000 BTC (0 trades, ineligible).
A time-reversed copy of the practice window (synthetic down market) scores
≈ 0.91, i.e. the bot gives back little when the trend runs against it.
