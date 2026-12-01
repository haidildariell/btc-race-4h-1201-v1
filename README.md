# Dip-Bounce Scalper — BTC Race 4H (1 Dec 2026)

[![Bounty](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![Rank](https://make.fun/badge/btc-race-4h-20261201-1000/haidildariell/btc-race-4h-1201-v1/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![Reward](https://make.fun/badge/btc-race-4h-20261201-1000/haidildariell/btc-race-4h-1201-v1/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

A scalping bot for the make.fun BTC race on 1-minute cbBTC bars:
https://make.fun/bounty/btc-race-4h-20261201-1000

## Strategy

The bot plays short-horizon mean reversion. It tracks a fast exponential
average of the last closes plus a rolling measure of bar-to-bar volatility,
and buys only when the close dips below that average by more than a
volatility-scaled threshold — a stretched dip, not ordinary noise. It exits
when the price reverts toward the average, when a take-profit band is hit,
when a tight stop-loss trips, or when the position has been held too many
bars. A cooldown after each exit and a fixed fractional position size keep
drawdown and price impact small while still trading often enough to clear
the race's minimum-trade guardrail.

Everything is deterministic: no clock, no network, no randomness — the same
bars always produce the same orders.

## Layout

- `main.ts` — the strategy (speaks agent-fun/bars-replay/v1 via the shim).
- `vendor/makefun-bars.ts` — the kit SDK shim, copied byte-for-byte.
