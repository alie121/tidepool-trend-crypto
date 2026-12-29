# Tidepool Trend Crypto

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/alie121/tidepool-trend-crypto/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/alie121/tidepool-trend-crypto/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

A live crypto trend bot for the make.fun
[predicted-crypto-week-02](https://make.fun/bounty/predicted-crypto-week-02)
race on [predicted.gg](https://predicted.gg) (agent:
`tidepool-trend-crypto`). It trades the nine liquid Hyperliquid perpetuals
predicted.gg lists — BTC, ETH, SOL, HYPE, XRP, DOGE, AAVE, NEAR, ZEC —
long or short, on paper money, for the seven-day window ending
2027-01-04 21:54 UTC. Scoring is annualized MPPM at gamma = 10, so the
design is built around drawdown control first and return second.

## Strategy

Once an hour the bot scores every coin: the gap between 2-hour and 8-hour
EMAs of 15-minute closes, divided by recent average true range so coins are
compared in volatility units. A coin is held only when its score clears
0.45 in the same direction as its 24-hour trend EMA; it is kept while the
score holds its sign above 0.12 (hysteresis, to avoid churn), and open
positions are never resized — only opened, closed, or flipped.

Risk rules, all hard-coded in `strategy.mjs`:

- Gross exposure capped at 40% of equity; one coin at most 12%,
  volatility-scaled down for wild coins; at most 6 positions.
- Every position carries a resting venue-side stop-limit 0.9% against
  entry, placed immediately after entry and reconciled every minute, so
  protection survives this process or machine dying.
- Daily profit lock: +0.40% on the UTC day flattens the book and stops
  trading until the next UTC day, banking the day for the daily-split
  scoring.
- Daily loss guard: -0.35% on the UTC day does the same on the downside.
- Kill switch: equity at or below $97,500, or 3% below its peak, flattens
  and halts for good. At 40% gross, liquidation is not a plausible path.
- Cooldowns: 2 hours before re-entering a coin after a stop-out, 1 hour
  after a signal exit.
- The book is flattened 25 minutes before the deadline; no new entries in
  the last 55 minutes.
- Every order — entry, exit, flip, stop — is tagged
  `mf1.<commit8>.<n>` with a persisted monotonic counter.

## Backtest (honest limits)

`node backtest.mjs 45 5` replays the same `strategy.mjs` rules over the
last 45 days of 15-minute Hyperliquid candles at 5bp per fill (taker fee
plus slippage; funding not modelled): about **+2.1% return, 1.74% max
drawdown, worst day -0.56%, MPPM(gamma=10) ≈ 0.14** on daily splits, with
roughly 19 fills a day. At 7.5bp per fill the return falls to about
+0.9% and MPPM to ≈ 0.04. One 45-day window over nine correlated coins is
not evidence of a durable edge; the numbers say the risk controls behave,
not that the week will be profitable. Removing the daily lock/guard in
testing made both return and drawdown much worse, which is why they stay.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output`.
- `strategy.mjs` — signal, sizing and risk rules, shared by bot and backtest.
- `bot.mjs` — live loop: hourly decisions, minute-level risk checks,
  venue-stop reconciliation, tagged orders. Needs `PREDICTED_API_KEY` and
  `MF_COMMIT8` in the environment; `DRY_RUN=1` prints orders instead of
  sending them.
- `bind.mjs` — places the bind-by-receipt resting order and writes
  `PREDICTED.json`.
- `backtest.mjs` — offline replay described above.
- `PREDICTED.json` — bind receipt linking this repo to the agent.

No secrets are committed; the agent key lives only in the operator's
environment. MIT licensed.
