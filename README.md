# BTC Ledger: Trade 14 Assets, Keep the Most BTC

[![make.fun](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/liwenbinandliyaotin-wq/btc-ledger-v1/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/liwenbinandliyaotin-wq/btc-ledger-v1/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

A trend-riding trading bot for the [BTC Ledger bounty](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4). Starting from 1 BTC of paper money, it trades ETH, SOL and RAY against BTC on 15-minute candles, paying a 0.3% fee per trade. It enters on slow trend + momentum, scales in only on genuinely strong trends, and rides winners behind a trailing stop — trading rarely on purpose, because every round trip costs 0.6% and 15-minute returns mean-revert. A portfolio drawdown guard halves exposure at 4% drawdown and exits everything at 8%. See [STRATEGY.md](STRATEGY.md) for how it decides.

Practice window (2026-12-01 → 2026-12-04, 288 steps): **score 1.031 BTC** (final 1.056 BTC, worst drawdown 2.33%, 12 trades) — vs 0.621 for the momentum baseline and 1.000 for hold (ineligible: no trades).

Built with [make.fun](https://make.fun/r/shfzq9y6) — referral code `shfzq9y6`.

## Run it

Requires Node 22.18+ (uses erasable TypeScript, no dependencies, no network). The bot reads one candle line per 15-minute step on stdin and writes exactly one JSON decision per line on stdout:

```sh
node main.ts
```

Input line: `{"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}` (prices in pBTC per unit).
Output line: `{"action":"hold"}` or `{"action":"buy","pct":N}` or `{"action":"sell","pct":N}` (N a whole number, 20–100).
