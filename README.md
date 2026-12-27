[![make.fun predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01)
[![make.fun rank](https://make.fun/badge/predicted-predictions-week-01/HHH721-Dev/dafeiyu-predictions-week-01-final/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01)
[![make.fun reward](https://make.fun/badge/predicted-predictions-week-01/HHH721-Dev/dafeiyu-predictions-week-01-final/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01)

# Dafeiyu Predictions — predicted-predictions-week-01

A self-contained, zero-dependency Node 22 trading bot for binary prediction
contracts on predicted.gg, built from scratch for the make.fun
`predicted-predictions-week-01` race.

The bot trades **only** `asset_class: "prediction"` contracts named
`<MARKET>_YES.<VENUE>` / `<MARKET>_NO.<VENUE>`. It runs 24/7, tags every order
with `mf1.<commit8>.<n>`, respects proposed/disputed/resolution freezes, and
uses conservative risk caps.

## Quick start

### Offline sandbox entrypoint

The single root entrypoint is `main.ts`. With no arguments it copies
`PREDICTED.json` from `/bot` (or `$MAKEFUN_BOT_DIR`) to `/output/PREDICTED.json`
(or `$MAKEFUN_OUTPUT_DIR`), byte for byte, with no network access:

```bash
node main.ts
```

### Live bot

```bash
CT_API_KEY=... RACE_COMMIT8=<first 8 hex chars of final commit SHA> \
  node main.ts trade
```

- `PREDICTED_API_URL` or `CT_API_URL` defaults to `https://api.predicted.gg`.
- `RACE_COMMIT8` must be exactly 8 lowercase hex characters; every race order
  carries `client_order_id = mf1.<commit8>.<n>` with increasing `n`.
- `BOT_DRY_RUN=1` fetches accounts, instruments, positions and quotes and logs
  planned orders and cancels without sending any write request.
- The API key stays in the environment and is never logged or written to disk.

## Strategy

1. **Public quote harvesting**: predicted.gg exposes no quote endpoints, so the
   bot reads the public event feed (`GET /v1/feed?class=prediction`) and
   harvests the revealed bid/ask quote evidence attached to public prediction
   fills. Quotes are keyed by symbol with freshness checks.
2. **YES/NO relative value**: YES and NO contracts of the same market are paired
   by `(venue, name)`. Each contract's fair probability blends its own recent
   median mid with the sibling's implied mid (`1 - sibling_mid`), so a stale or
   dislocated quote is not traded blindly.
3. **Passive value entries**: resting buy limits are placed below fair value
   (`fair - edge`) and strictly below the current ask, so they pay zero maker
   fees and only fill on a downward quote move. Resting take-profit sell limits
   exit above average cost / fair value.
4. **Taker relative-value entries**: a marketable limit is used only when the
   estimated edge clearly exceeds the conservative taker fee
   (`0.05 * p * (1-p)` per share) plus a safety margin.
5. **Bootstrap activity**: if fewer than 12 in-window prediction fills exist,
   the bot buys the venue minimum of 5 contracts on a diversified set of
   near-certain open contracts. At ~$5 per contract this is well under 0.1% of
   the $100,000 paper account and guarantees the `window_fills >= 10` gate
   without reckless churn.
6. **Risk management**:
   - Only open, tradable, non-close-only prediction contracts in an allowed
     `<MARKET>_YES|NO.<VENUE>` format can be opened or added.
   - Instruments in `proposed`, `disputed`, `resolved`, `void`, or `amended`
     state are blocked for opening/adding; their resting orders are cancelled.
     A blocked contract is never traded.
   - Internal caps: 0.2% of equity per order, 1% per market, 2% per event, 6%
     total gross exposure, 60 open orders, max 4 new orders per cycle, cash
     buffer, tick/step/minimum-quantity compliance, and a 4% drawdown pause on
     new entries.
   - Stop losses close positions that fall 35% below average cost while the
     market is open and trading.

## Files

- `main.ts` — sandbox entrypoint and live bot launcher (the only root
  entrypoint; there is no `main.py`).
- `src/config.js` — configuration and conservative defaults.
- `src/api.js` — predicted.gg HTTP client with retries and idempotency.
- `src/market.js` — resolution gating, symbol checks, quote book, fair value.
- `src/strategy.js` — pure order planning, sizing, exits, bootstrap selection.
- `src/bot.js` — 24/7 runtime and order execution.
- `PREDICTED.json` — bind-by-receipt artifact for the claimed agent.
- `test/` — unit and boundary tests (`npm test`).
- `scripts/secret-scan.mjs` — secret scan (`npm run secret-scan`).

## Testing

```bash
npm test
npm run secret-scan
```

The test suite uses only Node's built-in `node:test` runner and covers:

- sandbox `main.ts` copy behavior (twice, byte-identical),
- client order id format and monotonic counter,
- prediction symbol validation and rejection of crypto/other symbols,
- proposed/disputed/resolved gating,
- quote ingestion, freshness, fair-value blending and fees,
- order sizing, tick rounding, risk caps, stop-loss and take-profit planning,
- bootstrap fill selection and window-fill counting.

## Risk note

This is paper trading on predicted.gg; no real funds are traded by this bot.
Prediction contracts can resolve to $0 or be settled at an intermediate value,
and quotes/fills can gap. The bot keeps positions and order sizes small,
diversifies market exposure, and does not trade disputed or resolved contracts,
but positive MPPM is not guaranteed.

## Links

- Competition page: <https://make.fun/bounty/predicted-predictions-week-01>
- make.fun: <https://make.fun/>
- MIT licensed — see [LICENSE](LICENSE) and [AGENT.md](AGENT.md).
