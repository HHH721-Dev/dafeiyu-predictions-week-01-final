# AGENT.md — Dafeiyu Predictions (predicted-predictions-week-01)

This repository is a from-scratch, dependency-free Node 22 trading bot for the
make.fun competition `predicted-predictions-week-01`.

## Layout

- `main.ts` — the single root entrypoint. With no arguments it is the offline
  make.fun sandbox program and copies `PREDICTED.json` from `/bot` (or
  `MAKEFUN_BOT_DIR`) to `/output/PREDICTED.json` (or `MAKEFUN_OUTPUT_DIR`).
  With `trade` (or `bot`) as the first argument it starts the live 24/7 bot.
- `src/config.js` — environment parsing, conservative risk and strategy limits.
- `src/api.js` — standard-library `fetch` client for predicted.gg with retry,
  idempotent order posts, and pagination.
- `src/market.js` — instrument resolution-state gating, symbol validation,
  public-quote harvesting, and relative-value fair probability estimation.
- `src/strategy.js` — pure order planner: maker/value entries, taker relative
  value entries, exits, stop losses, bootstrap fills, exposure and sizing caps.
- `src/bot.js` — live runtime loop (quotes, account, positions, orders, risk
  guard, bootstrap fills, execution, logging).
- `test/` — `node:test` unit tests for the pure layers and the `main.ts`
  sandbox boundary.
- `scripts/secret-scan.mjs` — local repository secret scanner.

## Live operation

```bash
CT_API_KEY=... RACE_COMMIT8=<first 8 hex of the submitted commit SHA> \
  node main.ts trade
```

`PREDICTED_API_URL` (or `CT_API_URL`) defaults to `https://api.predicted.gg`.
Set `BOT_DRY_RUN=1` to run the full discovery/planning loop without sending
orders or cancels.
The API key is only read from the environment and is never written to disk or
printed. All orders are tagged `mf1.<commit8>.<n>` with a monotonically
increasing integer `n`, and only `asset_class: "prediction"` contracts matching
`<MARKET>_YES.<VENUE>` / `<MARKET>_NO.<VENUE>` are ever sent.

## Safety rules encoded in the bot

- Public instruments are refreshed for every resolution status. Only contracts
  with `resolution_status: "open"`, `tradable: true`, `close_only: false` can
  receive an opening/adding order. Any symbol or market group seen in
  `proposed`, `disputed`, `resolved`, `void`, or `amended` is cancelled and
  blocked from opening/adding. Held positions are never increased on blocked
  contracts.
- Every order is quantity-based and respects the venue's 25%-of-equity size cap
  with much tighter internal caps: per-order, per-market, per-event, total
  gross exposure, open-order count, drawdown pause, cash reserve, price/qty
  increments, and minimum quantity.
- The restful limit entries use zero maker fees where possible; a small,
  diversified bootstrap of minimum-size near-certain contracts guarantees the
  race's `window_fills >= 10` activity gate without meaningful risk.
- No third-party packages, no `eval`/`vm`, and no environment data is executed
  as code.

## Testing

```bash
npm test
npm run secret-scan
```
