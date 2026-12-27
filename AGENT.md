# AGENT.md — northstar-quality-momentum (predicted-stocks-week-01)

Concise instructions for AI coding agents working on this entry.

## Architecture & constraints

- **No environment secrets in the sandbox**: `env_secrets: false`. Never
  embed or read secrets in code submitted for sandbox execution. The
  sandbox entrypoint (`main.ts`, Node 22 stdlib only) runs offline,
  validates `PREDICTED.json`, and copies it from `MAKEFUN_BOT_DIR`
  (default `/bot`) to `MAKEFUN_OUTPUT_DIR` (default `/output`).
- **Live execution**: `node/bot.mjs` runs outside the sandbox on the
  entrant's own machine against `https://api.predicted.gg` (override via
  `PREDICTED_API_URL`) with `CT_API_KEY` and `RACE_COMMIT8` from the
  environment. Never commit keys or the bot state file.
- **Zero third-party dependencies**: Node 22 standard library only.

## Wire checklist

1. **Bind nonce**:
   `"mf1:" + lowercase_unpadded_rfc4648_base32(sha256("makefun predicted bind v1\n" + slug + "\n" + makefunAccountId + "\n" + agentId))[:40]`
   (44 chars matching `^mf1:[a-z2-7]{40}$`). `node/bind.mjs` computes it.
2. **PREDICTED.json** at repo root: `{ "handle": ..., "order": {...},
   "receipt": {...} }` from one 24/7 far-below-touch resting `BTC-USD`
   limit buy (`asset_class: "crypto"`, `qty: "0.0001"`, `limit_price:
   "1"`, `time_in_force: "gtc"`) carrying `client_order_id = <nonce>`. It
   never fills, so `out_of_class_fills` stays `0`. Keep `handle`
   populated; the API looks agents up by handle.
3. **Order tagging**: every race order carries
   `client_order_id = "mf1.<commit8>.<n>"`, with `<n>` from the persistent
   state-file counter, incremented and saved before sending. Maintain
   >= 80% tagged share and >= 10 window fills in `asset_class: "stock"`.
4. **Objective**: maximize annualized `MPPM(gamma = 10)` (252 periods/year)
   and minimize `max_drawdown`. Avoid high-variance lottery sizing.

## Strategy in this repo

Low-volatility quality momentum over SPY, QQQ, IWM, AAPL, MSFT, AMZN,
GOOGL, META, NVDA, AVGO. Qualify on price > 20-day SMA and 20-day
momentum > 0; rank by momentum / 20-day volatility; ~4% of equity per
qualifier, volatility-scaled, 35% gross cap, five-name minimum basket.
Staged across Dec 28–30, 2026 ET sessions: 55% entry, top-up/rotate,
trim-weakest/top-up-strongest. Equity < $97,000: no buys, targets halved.
Equity < $94,000: flatten. Trade only Mon–Fri 09:35–15:55
America/New_York and not after 2026-12-30. Prices from the Yahoo Finance
chart API with position `mark_price` fallback. `DRY_RUN=1` prints
intended orders without POSTing or consuming ids/phases; `ONCE=1` runs a
single cycle. Pure helpers (`analyzeSeries`, `selectBasket`,
`computeTargets`, `planOrders`, `etParts`, `phaseForDate`) are exported
from `node/bot.mjs` for unit tests.
