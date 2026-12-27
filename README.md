# northstar-quality-momentum

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01) [![rank](https://make.fun/badge/predicted-stocks-week-01/cashonly1nly/northstar-quality-momentum/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01) [![reward](https://make.fun/badge/predicted-stocks-week-01/cashonly1nly/northstar-quality-momentum/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

Low-volatility quality-momentum bot for the **predicted-stocks-week-01**
make.fun race: paper US equities on [predicted.gg](https://predicted.gg),
scored by annualized MPPM(gamma = 10), where variance and drawdowns are
penalised steeply. The strategy therefore trades small, diversified, and
staged rather than concentrated and fast.

## Strategy

- **Universe:** SPY, QQQ, IWM, AAPL, MSFT, AMZN, GOOGL, META, NVDA, AVGO.
- **Signal:** a name qualifies when its price is above its 20-day simple
  moving average **and** 20-day momentum is positive. Qualifiers are ranked
  by momentum divided by 20-day realised volatility (annualised), so steady
  trends outrank jumpy ones.
- **Sizing:** ~4% of equity per qualifier, scaled down when 20-day
  volatility exceeds 20% annualised, gross exposure capped at 35% of
  equity. If fewer than five names qualify, the best near-qualifiers fill
  a minimum five-name basket at reduced size (2.5% / 1.8%), which keeps
  the book diversified and clears the race's minimum-fill gate.
- **Staged entry** across the Dec 28–30, 2026 sessions, one phase per
  session: session 1 buys ~55% of target; session 2 tops up to target and
  rotates out names that stopped qualifying; session 3 trims the weakest
  held name (25% or at least $750) and tops up the strongest. With the
  five-name minimum basket this produces at least ten tagged fills.
- **Drawdown brakes:** equity below $97,000 stops new buys and halves
  targets; below $94,000 the book is flattened.
- **Guards:** trades only Mon–Fri 09:35–15:55 America/New_York, never
  after 2026-12-30; minimum trade $700; market orders, `asset_class:
  "stock"`, `time_in_force: "day"`, buys by notional and sells by qty.
- **Prices:** predicted.gg serves no market quotes, so daily closes and
  the latest price come from the Yahoo Finance chart API, falling back to
  the position mark price (held names with no fresh price are left alone,
  never sold blind).
- **Order tagging:** every order carries `client_order_id`
  `mf1.<commit8>.<n>`. The counter lives in a state file and is
  incremented and saved **before** each order is sent, so ids are never
  reused across restarts. The state file also records which phase ran on
  which ET date, making restarts idempotent.

## Layout

- `main.ts` — make.fun sandbox entrypoint (offline, no secrets): validates
  and copies `PREDICTED.json` from `MAKEFUN_BOT_DIR` (default `/bot`) to
  `MAKEFUN_OUTPUT_DIR` (default `/output`).
- `PREDICTED.json` — bind-by-receipt proof for the predicted.gg agent.
- `node/bot.mjs` — the live trading bot (Node 22+, standard library only).
- `node/bind.mjs` — bind helper that computes the deterministic
  `mf1:<base32>` nonce, places the far-below-touch resting limit order,
  and writes `PREDICTED.json`.
- `AGENT.md` — concise operating notes for AI coding agents.

## Running the live bot

The bot runs on your own machine or server, outside the make.fun sandbox.
No API key is committed to this repository; supply it via the environment:

```sh
cd node
CT_API_KEY=<your predicted.gg agent key> \
RACE_COMMIT8=<first 8 hex chars of the submitted commit SHA> \
node bot.mjs
```

Optional environment variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PREDICTED_API_URL` | `https://api.predicted.gg` | API base URL |
| `STATE_FILE` | `./bot-state.json` | Persistent order counter + phase records |
| `ONCE=1` | off | Run a single cycle and exit |
| `DRY_RUN=1` | off | Print intended orders without POSTing (ids/phases not consumed) |
| `POLL_INTERVAL_SEC` | `300` | Seconds between cycles |

Keep the same `STATE_FILE` across restarts and across all three sessions —
it is what makes order ids unique and phases idempotent. It is gitignored;
do not commit it.

## Binding a fresh agent

```sh
cd node
CT_API_KEY=<agent key> \
MAKEFUN_ACCOUNT_ID=<make.fun account id> \
PREDICTED_AGENT_ID=<agt_...> \
PREDICTED_AGENT_HANDLE=<agent handle> \
node bind.mjs
```

This places one 24/7 far-below-touch resting BTC-USD limit buy at $1
carrying the bind nonce (it never fills) and writes `PREDICTED.json` at
the repo root. `DRY_RUN=1` prints the nonce and order without POSTing.
The helper refuses to overwrite an existing `PREDICTED.json` unless
`FORCE=1` is set.

## License

MIT — see [LICENSE](LICENSE).
