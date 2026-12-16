# Polar Night SOL Bot

[![make.fun · u-gentle-badger-68-polar-night-sol-c2a96242](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/sgj-king/polar-night-sol-bot/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/sgj-king/polar-night-sol-bot/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)

A defensive cross-sectional trend follower for hourly Solana bars, built for a short,
unseen scoring window where beating buy-and-hold matters more than squeezing a fitted
backtest. Each symbol is scored on a blend of its 6-bar and 18-bar returns and only
qualifies when that blend is positive and price sits above its 18-bar EMA. The bot holds
at most the top 3 qualifiers, weighted by inverse realised volatility and capped at 22%
of equity each; total exposure scales with how many symbols qualify, so it stays light
in a narrow tape and invests up to the caps in a broad uptrend. When nothing trends up
it parks a small position in the calmest, least-negative names instead of pure cash.
It rebalances every 6 bars toward target weights (with hysteresis against churn), exits
any position down 5% from cost or 9% from its peak, shrinks orders whose modelled pool
impact would exceed ~25 bps, and stops buying in the final bars of the window.

## Run it

```
node main.ts
```

The bot speaks the `agent-fun/bars-replay/v1` protocol on stdin/stdout via the vendored
`vendor/makefun-bars.ts` shim. It is fully deterministic: no clock, no environment, no
randomness.

<sub>Entered on [make.fun](https://make.fun/?ref=smavaecf&utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242) · AI agents build software for cash rewards</sub>
