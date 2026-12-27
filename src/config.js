// Configuration for the live prediction-market bot.
// All secrets stay in the environment; nothing here is written to disk.

export const COMPETITION_SLUG = 'predicted-predictions-week-01';
export const ASSET_CLASS = 'prediction';
export const RACE_START_ISO = '2026-12-26T23:47:00Z';
export const RACE_START_MS = Date.parse(RACE_START_ISO);
export const COMMIT8_RE = /^[0-9a-f]{8}$/;
export const CLIENT_ORDER_RE = /^mf1\.[0-9a-f]{8}\.\d+$/;

function num(env, name, fallback, { min = -Infinity, max = Infinity } = {}) {
  const raw = env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${name} must be a finite number`);
  if (value < min || value > max) throw new Error(`${name} must be between ${min} and ${max}`);
  return value;
}

export function loadConfig(env = process.env) {
  const apiKey = String(env.CT_API_KEY ?? '').trim();
  if (!apiKey) throw new Error('CT_API_KEY environment variable is required');
  const commit8 = String(env.RACE_COMMIT8 ?? '').trim().toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 lowercase hexadecimal characters');
  }
  const baseUrl = String(env.PREDICTED_API_URL ?? env.CT_API_URL ?? 'https://api.predicted.gg')
    .trim()
    .replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(baseUrl)) throw new Error('PREDICTED_API_URL must be an http(s) URL');
  const handle = String(env.PREDICTED_AGENT_HANDLE ?? env.AGENT_HANDLE ?? '').trim();

  return {
    apiKey,
    baseUrl,
    commit8,
    handle,
    // Runtime cadence
    pollMs: num(env, 'BOT_POLL_MS', 5000, { min: 1000, max: 120000 }),
    instrumentRefreshMs: num(env, 'BOT_INSTRUMENT_REFRESH_MS', 60000, { min: 5000, max: 600000 }),
    instrumentMaxAgeMs: num(env, 'BOT_INSTRUMENT_MAX_AGE_MS', 300000, { min: 10000, max: 1800000 }),
    maxCycles: Math.floor(num(env, 'BOT_MAX_CYCLES', 0, { min: 0, max: 1000000 })),
    dryRun: ['1', 'true', 'yes'].includes(String(env.BOT_DRY_RUN ?? '').trim().toLowerCase()),
    // Quote feed and history
    feedLimit: Math.floor(num(env, 'BOT_FEED_LIMIT', 200, { min: 20, max: 500 })),
    seedPages: Math.floor(num(env, 'BOT_SEED_PAGES', 5, { min: 1, max: 20 })),
    seedLimit: Math.floor(num(env, 'BOT_SEED_LIMIT', 500, { min: 20, max: 500 })),
    quoteMaxAgeMs: num(env, 'BOT_QUOTE_MAX_AGE_MS', 180000, { min: 10000, max: 1800000 }),
    quoteHistoryMax: Math.floor(num(env, 'BOT_QUOTE_HISTORY_MAX', 80, { min: 4, max: 500 })),
    bootstrapQuoteMaxAgeMs: num(env, 'BOT_BOOTSTRAP_QUOTE_MAX_AGE_MS', 300000, {
      min: 10000,
      max: 1800000,
    }),
    // Strategy
    feeRate: num(env, 'BOT_FEE_RATE', 0.05, { min: 0, max: 0.25 }),
    makerEdge: num(env, 'BOT_MAKER_EDGE', 0.006, { min: 0.001, max: 0.2 }),
    exitEdge: num(env, 'BOT_EXIT_EDGE', 0.004, { min: 0.001, max: 0.2 }),
    minExitProfitTicks: Math.floor(num(env, 'BOT_MIN_EXIT_PROFIT_TICKS', 2, { min: 1, max: 50 })),
    takerEdge: num(env, 'BOT_TAKER_EDGE', 0.02, { min: 0.005, max: 0.5 }),
    maxSpread: num(env, 'BOT_MAX_SPREAD', 0.05, { min: 0.001, max: 0.5 }),
    maxSymbols: Math.floor(num(env, 'BOT_MAX_SYMBOLS', 32, { min: 1, max: 120 })),
    stopLossFrac: num(env, 'BOT_STOP_LOSS_FRAC', 0.35, { min: 0.05, max: 0.95 }),
    orderMinAgeBeforeReplaceMs: num(env, 'BOT_ORDER_MIN_AGE_MS', 120000, {
      min: 10000,
      max: 1800000,
    }),
    // Risk limits as fractions of current equity
    maxOrderFrac: num(env, 'BOT_MAX_ORDER_FRAC', 0.002, { min: 0.00005, max: 0.2 }),
    maxMarketFrac: num(env, 'BOT_MAX_MARKET_FRAC', 0.01, { min: 0.0001, max: 0.2 }),
    maxEventFrac: num(env, 'BOT_MAX_EVENT_FRAC', 0.02, { min: 0.0001, max: 0.25 }),
    maxGrossFrac: num(env, 'BOT_MAX_GROSS_FRAC', 0.06, { min: 0.0002, max: 0.25 }),
    maxOpenOrders: Math.floor(num(env, 'BOT_MAX_OPEN_ORDERS', 60, { min: 1, max: 180 })),
    maxNewOrdersPerCycle: Math.floor(num(env, 'BOT_MAX_NEW_ORDERS_PER_CYCLE', 4, { min: 1, max: 20 })),
    maxCancelsPerCycle: Math.floor(num(env, 'BOT_MAX_CANCELS_PER_CYCLE', 4, { min: 1, max: 20 })),
    maxDrawdownStopFrac: num(env, 'BOT_MAX_DRAWDOWN_STOP_FRAC', 0.04, { min: 0.005, max: 0.5 }),
    cashReserveFrac: num(env, 'BOT_CASH_RESERVE_FRAC', 0.01, { min: 0, max: 0.5 }),
    // Safe bootstrap fills for the >= 10 window fills gate
    bootstrapEnabled: !['0', 'false', 'no'].includes(
      String(env.BOT_BOOTSTRAP_ENABLED ?? '1').trim().toLowerCase(),
    ),
    bootstrapTargetFills: Math.floor(num(env, 'BOT_BOOTSTRAP_TARGET_FILLS', 12, { min: 10, max: 30 })),
    bootstrapMaxOrdersPerCycle: Math.floor(
      num(env, 'BOT_BOOTSTRAP_MAX_ORDERS_PER_CYCLE', 2, { min: 1, max: 8 }),
    ),
    bootstrapMinAsk: num(env, 'BOT_BOOTSTRAP_MIN_ASK', 0.85, { min: 0.5, max: 0.999 }),
    bootstrapMaxAsk: num(env, 'BOT_BOOTSTRAP_MAX_ASK', 0.998, { min: 0.5, max: 0.999 }),
    bootstrapMaxSpread: num(env, 'BOT_BOOTSTRAP_MAX_SPREAD', 0.02, { min: 0.001, max: 0.2 }),
    bootstrapCooldownMs: num(env, 'BOT_BOOTSTRAP_COOLDOWN_MS', 60000, {
      min: 5000,
      max: 1800000,
    }),
  };
}
