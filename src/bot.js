// Live 24/7 runtime: harvests public prediction quotes, maintains resolution
// gates, runs risk checks, and executes the pure strategy plan against
// predicted.gg using only Node's built-in APIs.

import { PredictedApi } from './api.js';
import {
  ASSET_CLASS,
  RACE_START_MS,
  loadConfig,
} from './config.js';
import {
  INSTRUMENT_STATUSES,
  QuoteBook,
  buildInstrumentBook,
  parseQuoteEvent,
} from './market.js';
import {
  OrderCounter,
  countWindowFills,
  isOurPredictionOrder,
  planBootstrapOrders,
  planOrders,
} from './strategy.js';
import { errorSummary, sleep, toNumber } from './util.js';

export function parsePositions(items) {
  const positions = new Map();
  for (const item of items ?? []) {
    if (!item || typeof item !== 'object') continue;
    const symbol = String(item.symbol ?? '');
    if (!symbol) continue;
    const qtyNum = toNumber(item.qty, NaN);
    if (!Number.isFinite(qtyNum)) continue;
    const avgCost = toNumber(item.avg_cost, NaN);
    const markPrice = toNumber(item.mark_price, NaN);
    positions.set(symbol, {
      symbol,
      qtyNum,
      qtyText: String(item.qty),
      avgCost: Number.isFinite(avgCost) ? avgCost : 0,
      markPrice: Number.isFinite(markPrice) ? markPrice : 0,
      resolutionStatus: String(item.resolution_status ?? ''),
    });
  }
  return positions;
}

export async function fetchInstrumentBook(api) {
  const entries = await Promise.all(
    INSTRUMENT_STATUSES.map(async (status) => {
      const list = await api.getInstruments(status);
      return [status, list];
    }),
  );
  return buildInstrumentBook(Object.fromEntries(entries));
}

export async function seedQuoteHistory({ api, quoteBook, seenSeqs, config, log = () => {} }) {
  const pages = [];
  let before = null;
  for (let page = 0; page < config.seedPages; page += 1) {
    let doc;
    try {
      doc = await api.getFeed({ before, limit: config.seedLimit });
    } catch (err) {
      log(`quote seed page ${page + 1} failed: ${errorSummary(err)}`);
      break;
    }
    if (!doc.items || doc.items.length === 0) break;
    pages.push(doc.items);
    before = doc.items[doc.items.length - 1].seq;
    if (!doc.has_more) break;
  }
  const events = pages.flat().sort((a, b) => Number(a.seq) - Number(b.seq));
  let quotes = 0;
  for (const event of events) {
    if (event?.revealed === false) continue;
    if (seenSeqs) seenSeqs.add(Number(event.seq));
    if (quoteBook.ingestEvent(event)) quotes += 1;
  }
  log(`seeded ${events.length} feed events into ${quotes} quote updates across ${quoteBook.series.size} symbols`);
  return quotes;
}

export async function pollQuotes({ api, quoteBook, seenSeqs, config }) {
  const doc = await api.getFeed({ limit: config.feedLimit });
  const items = [...(doc.items ?? [])].sort((a, b) => Number(a.seq) - Number(b.seq));
  let updates = 0;
  for (const event of items) {
    if (!event || event.revealed === false) continue;
    const seq = Number(event.seq);
    if (Number.isFinite(seq) && seenSeqs) {
      if (seenSeqs.has(seq)) continue;
      seenSeqs.add(seq);
    }
    if (quoteBook.ingestEvent(event)) updates += 1;
  }
  if (seenSeqs && seenSeqs.size > 20000) {
    // Bounded memory: clearing is safe because old events are ignored by the
    // QuoteBook's timestamp guard; only the latest window is re-read.
    seenSeqs.clear();
  }
  return updates;
}

export async function runLiveBot(env = process.env, deps = {}) {
  const config = loadConfig(env);
  const api =
    deps.api ??
    new PredictedApi({
      baseUrl: config.baseUrl,
      apiKey: config.apiKey,
    });
  const log = deps.log ?? ((...args) => console.log(new Date().toISOString(), ...args));
  const quoteBook = new QuoteBook({ maxHistory: config.quoteHistoryMax });
  const seenSeqs = new Set();
  const orderCounter = new OrderCounter(config.commit8, deps.startMs ?? Date.now());
  const cooldowns = new Map();
  const stopController = new AbortController();
  let stopRequested = false;
  let instrumentBook = null;
  let lastInstrumentsAt = 0;
  let highWaterEquity = 0;
  let lastBootstrapAttemptAt = 0;
  let lastStatusLogAt = 0;
  let cycleCount = 0;
  let exitCode = 0;

  const requestStop = () => {
    stopRequested = true;
    stopController.abort();
  };
  if (deps.installSignalHandlers !== false) {
    process.once('SIGINT', requestStop);
    process.once('SIGTERM', requestStop);
  }

  log(
    `starting Dafeiyu Predictions bot (asset_class=${ASSET_CLASS}, commit8=${config.commit8}, baseUrl=${config.baseUrl}, pollMs=${config.pollMs}, dryRun=${config.dryRun})`,
  );

  await seedQuoteHistory({ api, quoteBook, seenSeqs, config, log });

  const runOneCycle = async () => {
    cycleCount += 1;
    const now = Date.now();

    if (!instrumentBook || now - lastInstrumentsAt >= config.instrumentRefreshMs) {
      try {
        instrumentBook = await fetchInstrumentBook(api);
        lastInstrumentsAt = Date.now();
        log(
          `instruments refreshed: open=${instrumentBook.openSymbols.size} all=${instrumentBook.instruments.size} denied=${instrumentBook.deniedSymbols.size}`,
        );
      } catch (err) {
        log(`instrument refresh failed: ${errorSummary(err)}`);
      }
    }
    const instrumentsStale =
      !instrumentBook || Date.now() - lastInstrumentsAt > config.instrumentMaxAgeMs;

    let quoteUpdates = 0;
    try {
      quoteUpdates = await pollQuotes({ api, quoteBook, seenSeqs, config });
    } catch (err) {
      log(`quote feed poll failed: ${errorSummary(err)}`);
    }

    const [account, positionItems, rawOpenOrders, fills] = await Promise.all([
      api.getAccount(),
      api.getPositions(),
      api.getOpenOrders(200),
      api.getFills(500),
    ]);
    const positions = parsePositions(positionItems);
    const myOrders = (rawOpenOrders ?? []).filter((order) =>
      isOurPredictionOrder(order, config.commit8),
    );
    const equity = toNumber(account?.equity, 0);
    const cash = toNumber(account?.cash, 0);
    if (equity > 0) highWaterEquity = Math.max(highWaterEquity, equity);
    const drawdown = highWaterEquity > 0 ? Math.max(0, 1 - equity / highWaterEquity) : 0;
    const drawdownHalted = drawdown > config.maxDrawdownStopFrac;
    const windowFills = countWindowFills(fills, RACE_START_MS);

    let bootstrapPlaced = 0;
    if (
      config.bootstrapEnabled &&
      instrumentBook &&
      !instrumentsStale &&
      equity > 0 &&
      windowFills < config.bootstrapTargetFills &&
      now - lastBootstrapAttemptAt >= 3000
    ) {
      const needed = Math.min(
        config.bootstrapTargetFills - windowFills,
        config.bootstrapMaxOrdersPerCycle,
      );
      const actions = planBootstrapOrders({
        now,
        account,
        instrumentBook,
        quoteBook,
        positions,
        openOrders: myOrders,
        config,
        needed,
        cooldowns,
      });
      if (actions.length > 0) lastBootstrapAttemptAt = now;
      for (const action of actions) {
        if (bootstrapPlaced >= config.bootstrapMaxOrdersPerCycle) break;
        try {
          const clientOrderId = orderCounter.next();
          const orderRequest = {
            client_order_id: clientOrderId,
            symbol: action.symbol,
            asset_class: ASSET_CLASS,
            side: 'buy',
            type: 'market',
            qty: action.qty,
            time_in_force: 'gtc',
          };
          if (config.dryRun) {
            bootstrapPlaced += 1;
            log(
              `dry-run bootstrap BUY ${action.symbol} qty=${action.qty} id=${clientOrderId} reason=${action.reason}`,
            );
            continue;
          }
          const accepted = await api.postOrder(orderRequest);
          bootstrapPlaced += 1;
          log(
            `bootstrap order ${action.symbol} qty=${action.qty} id=${clientOrderId} status=${accepted?.order?.status ?? 'accepted'}`,
          );
        } catch (err) {
          cooldowns.set(`${action.symbol}:bootstrap`, Date.now() + config.bootstrapCooldownMs);
          log(`bootstrap refused ${action.symbol}: ${errorSummary(err)}`);
        }
      }
    }

    const plan = instrumentBook
      ? planOrders({
          now,
          account,
          positions,
          openOrders: myOrders,
          instrumentBook,
          quoteBook,
          config,
          drawdownHalted: drawdownHalted || instrumentsStale,
          cooldowns,
        })
      : { cancels: [], places: [], notes: ['instruments unavailable'] };

    let cancelled = 0;
    for (const action of plan.cancels.slice(0, config.maxCancelsPerCycle)) {
      if (config.dryRun) {
        cancelled += 1;
        log(`dry-run cancel ${action.symbol} order=${action.orderId} reason=${action.reason}`);
        continue;
      }
      try {
        await api.cancelOrder(action.orderId);
        cancelled += 1;
        log(`cancel ${action.symbol} order=${action.orderId} reason=${action.reason}`);
      } catch (err) {
        log(`cancel failed ${action.symbol} order=${action.orderId}: ${errorSummary(err)}`);
      }
    }

    let placed = 0;
    if (bootstrapPlaced === 0 && !instrumentsStale) {
      for (const action of plan.places) {
        if (placed >= config.maxNewOrdersPerCycle) break;
        try {
          const clientOrderId = orderCounter.next();
          const orderRequest = {
            client_order_id: clientOrderId,
            symbol: action.symbol,
            asset_class: ASSET_CLASS,
            side: action.side,
            type: action.orderType,
            qty: action.qty,
            time_in_force: 'gtc',
          };
          if (action.orderType === 'limit') orderRequest.limit_price = action.limitPrice;
          if (action.positionEffect) orderRequest.position_effect = action.positionEffect;
          if (config.dryRun) {
            placed += 1;
            log(
              `dry-run ${action.kind} ${action.side} ${action.symbol} qty=${action.qty}` +
                `${action.limitPrice ? ` @${action.limitPrice}` : ''} id=${clientOrderId}` +
                `${action.positionEffect ? ` effect=${action.positionEffect}` : ''} reason=${action.reason}`,
            );
            continue;
          }
          const accepted = await api.postOrder(orderRequest);
          placed += 1;
          if (action.kind === 'stop_loss') {
            cooldowns.set(`${action.symbol}:stop_loss`, Date.now() + 60000);
          }
          log(
            `${action.kind} ${action.side} ${action.symbol} qty=${action.qty}` +
              `${action.limitPrice ? ` @${action.limitPrice}` : ''} id=${clientOrderId} ` +
              `status=${accepted?.order?.status ?? 'accepted'}` +
              `${action.positionEffect ? ` effect=${action.positionEffect}` : ''}`,
          );
        } catch (err) {
          const reason = err?.details?.reason || err?.code || '';
          if (action.kind === 'stop_loss') {
            cooldowns.set(`${action.symbol}:stop_loss`, Date.now() + 60000);
          } else {
            cooldowns.set(
              `${action.symbol}:${action.kind}`,
              Date.now() + Math.min(config.orderMinAgeBeforeReplaceMs, 120000),
            );
          }
          log(
            `${action.kind} refused ${action.symbol}` +
              `${reason ? ` (${reason})` : ''}: ${errorSummary(err)}`,
          );
        }
      }
    }

    const nowEnd = Date.now();
    if (nowEnd - lastStatusLogAt >= 30000 || cycleCount <= 2) {
      lastStatusLogAt = nowEnd;
      log(
        `status equity=${equity.toFixed(2)} cash=${cash.toFixed(2)} positions=${positions.size} ` +
          `openOrders=${myOrders.length} quotes=${quoteBook.series.size} quoteUpdates=${quoteUpdates} ` +
          `windowFills=${windowFills} drawdown=${(drawdown * 100).toFixed(2)}%` +
          `${drawdownHalted ? ' HALTED_NEW_ENTRIES' : ''}` +
          `${instrumentsStale ? ' INSTRUMENTS_STALE' : ''} ` +
          `placed=${placed} cancelled=${cancelled} notes=${plan.notes.join(';') || 'none'}`,
      );
    }
  };

  const stopPromise = new Promise((resolve) => {
    if (deps.stopSignal) {
      if (deps.stopSignal.aborted) resolve();
      else deps.stopSignal.addEventListener('abort', resolve, { once: true });
    }
  });

  try {
    while (!stopRequested) {
      try {
        await runOneCycle();
      } catch (err) {
        log(`cycle error: ${errorSummary(err)}`);
      }
      if (config.maxCycles > 0 && cycleCount >= config.maxCycles) break;
      if (stopRequested) break;
      await Promise.race([sleep(config.pollMs, stopController.signal), stopPromise]);
    }
  } catch (err) {
    exitCode = 1;
    log(`fatal runtime error: ${errorSummary(err)}`);
  } finally {
    if (deps.installSignalHandlers !== false) {
      process.removeListener('SIGINT', requestStop);
      process.removeListener('SIGTERM', requestStop);
    }
  }
  log(`bot stopped after ${cycleCount} cycle(s)`);
  return { cycles: cycleCount, exitCode, highWaterEquity };
}
