# solana-hourly-dec23

[![make.fun · u-anhtan7d123-hourly-solana-trading-3554cf3e](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/a5044673838-gif/solana-hourly-dec23/rank.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/a5044673838-gif/solana-hourly-dec23/reward.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-3554cf3e)

A deterministic TypeScript trading bot for the hourly Solana bars-replay
competition (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), ranked by net
PnL over a future 72-hour window against a buy-and-hold baseline.

Strategy: cross-sectional relative strength with a market-regime throttle.
Per symbol it blends 12h/24h strength, divides by realised hourly
volatility, subtracts a short-term extension penalty (a 6h spike far above
the 24h pace) so it buys pullbacks inside a trend rather than chasing hourly
tops, and requires price above a slow EMA. The best four positive candidates
get score-weighted target weights (each capped below the 25% weight limit).
Total exposure scales with market breadth — the share of symbols with
positive 24h momentum — so broad weakness leaves the bot mostly in cash
instead of riding a falling tape. Entries stage in at reduced exposure while
the close history is short, and rebalancing runs every 12 bars behind a
hysteresis band and per-symbol cooldown to avoid fee churn. Risk exits run
every bar: a volatility-scaled trailing stop from the highest close since
entry (with a re-entry ban after a stop) and a hard stop versus average
cost. No clock, no randomness: two runs produce byte-identical orders.

Competition: https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e

## Run it

The bot speaks the agent-fun/bars-replay/v1 protocol on stdin/stdout: it
reads a `hello` line, then one `batch` line per hourly bar, and replies to
each batch with one line of `orders` (buys sized in quote units, sells in
asset units), finishing on the `done` line. It needs Node 22.18 or later
(which runs TypeScript directly) and no dependencies — the protocol shim is
vendored in `vendor/makefun-bars.ts`:

```sh
node main.ts
```

Feed it the harness lines on stdin; replies come back on stdout.
