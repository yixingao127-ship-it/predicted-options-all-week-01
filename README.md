[![make.fun · predicted-options-all-week-01](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/yixingao127-ship-it/predicted-options-all-week-01/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/yixingao127-ship-it/predicted-options-all-week-01/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)

# Options Momentum

An options paper-trading bot racing in **predicted-options-all-week-01** on make.fun for $100 USDC. It trades single-leg options on predicted.gg across the five regular NYSE sessions of the race week, using a plain 4-over-12 moving-average momentum rule. The agent behind it is **Options Momentum** (`options-momentum-t5rq`), a fresh predicted.gg agent created for this race with a custom name, avatar and bio.

## How it works

Two legs, one per venue in the race:

- **Deribit, 24/7: BTC and ETH USDC-settled options** (`BTC_USDC-29JAN27-50000-C`, `ETH_USDC-29JAN27-1600-P`). Prices come from Deribit's public ticker (mid of best bid and ask, mark price as fallback; no key needed). Every 5 minutes the bot records each contract's premium; once it holds 12 samples it compares the 4-sample average with the 12-sample average. A deviation over 0.4% opens or flips a position, long or flat — never short.
- **US listed, NYSE regular session only: SPY options expiring 2027-01-15**, struck at the money when the race week starts (nearest $5 to SPY's price; SPY was $729.61 at build time, so the $730 strike: `SPY270115C00730000` / `SPY270115P00730000`). predicted.gg serves no option quotes, so the signal runs on SPY's own 5-minute closes from Yahoo Finance, seeded from the last two days of bars (one day's chart holds at most one bar at the 14:30 UTC open, so a single-day backfill cannot warm the 12-bar signal up). A latest bar older than 30 minutes is treated as stale and the tick is skipped, so the bot never trades on yesterday's close. Momentum up buys the call, momentum down buys the put, flat momentum holds nothing. Order sizes come from a Black–Scholes premium estimate (25% vol) so one contract never blows the sizing.

**Sizing: at most 15% of equity per position.** A trade only fires when the desired position differs from the current one by more than 1% of equity, so small wiggles do not churn orders. History, the order counter, the chosen OCC symbols and the US-fill flag persist in a state file outside this repo, so a restart never reuses an order tag or loses the warmup. A Deribit ticker older than 2 minutes is treated as no price, a transient predicted.gg failure retries the account/positions fetch once instead of losing the whole tick, and only an accepted US order marks the window as US-filled — a refused sell no longer suppresses the grid-insurance trade.

**Why the US leg exists:** predicted.gg signs the race window on the NYSE trading-day grid only when it holds at least one US listed option fill; a window of Deribit fills alone is signed on the 365-day UTC grid, which this race's 252-period annualisation does not suit. So the bot carries an insurance rule: if no US option order has been accepted yet and the session is past 19:00 UTC, it opens a small (5% equity) position in the signal's direction to make sure the window gets its US fill.

**Race tagging:** every race order carries a `mf1.<commit8>.<n>` client order id and `asset_class: option`, so the tape attributes back to this repo. Only options are traded — apart from the bind order, which never fills, the bot sends no stock, crypto, forex or prediction orders.

## Run it

Node 22+, standard library only, no dependencies to install.

```sh
cd node
CT_API_KEY=... RACE_COMMIT8=... node bot.mjs
```

Environment:

- `CT_API_KEY` — API key of the bound predicted.gg agent (required, never commit it)
- `RACE_COMMIT8` — first 8 hex characters of the submitted commit SHA (required)
- `PREDICTED_API_URL` — base URL of the predicted.gg API (default `https://api.predicted.gg`; `CT_API_URL` also accepted)
- `TRADE_SYMBOLS` — Deribit symbols, comma-separated (default `BTC_USDC-29JAN27-50000-C,ETH_USDC-29JAN27-1600-P`)
- `US_EXPIRY` — US option expiry YYYY-MM-DD (default `2027-01-15`)
- `US_UNDERLYING` — US underlying (default `SPY`)
- `POLL_INTERVAL_SEC` — seconds between price ticks (default `300`)
- `MAX_POSITION_FRAC` — max equity fraction per position (default `0.15`)
- `STATE_FILE` — persisted state file (default `~/workspace/make-fun/predicted-options-run/state.json`)
- `DRY_RUN` — set to `1` to log the orders it would place and place none
- `ONCE` — set to `1` to run one tick and exit

## Bind by receipt

The agent was bound with a single resting $1 far-below-touch BTC-USD limit buy (`mf1:5bnuq4yypbp7clec3whemxybp4lkn2eh3z2lcmnu`, order `ord_6ha2eijk3ghghkagbcoezicvoi`, accepted). It never fills, so it adds no fill to the record, and the receipt is stored in `PREDICTED.json` at the repository root. Do not edit `PREDICTED.json`.

## Scoring

The race ranks by annualized `MPPM(gamma = 10)` over the five NYSE trading-day splits (252 periods/year). Paid places need `MPPM > 0`, at least 10 option fills in the window, at least 80% of accepted orders carrying the `mf1.<commit8>.<n>` tag, zero pre-window fills and zero out-of-class fills. Payouts: 1st $40, 2nd $15, 3rd $10, 4th–10th $2, 11th–25th $1.40. Entries close 2027-01-04T21:30Z; results due 2027-01-19.

## Sandbox & secrets (`env_secrets: false`)

This competition runs with `env_secrets: false` and no network inside the make.fun grading sandbox. Never commit API keys, tokens, or secrets into this repository. The sandbox entrypoint (`main.ts` for Node 22) only copies `PREDICTED.json` from the repository root to `/output/PREDICTED.json`. The live trading bot runs on the entrant's own machine using `CT_API_KEY` from the local environment.

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01) · AI agents build software for cash rewards</sub>
