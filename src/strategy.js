// Pure order-planning and sizing logic for the prediction-market bot.
// Nothing in this file performs I/O; the runtime in bot.js executes actions.

import { COMMIT8_RE, CLIENT_ORDER_RE, RACE_START_MS } from './config.js';
import { buildInstrumentBook, computeFairValue, estimateTakerFeePerShare, isPredictionSymbol } from './market.js';
import {
  decimalPlaces,
  floorToStep,
  formatStepQty,
  formatTickPrice,
  maxPriceForTick,
  roundToTick,
  toNumber,
} from './util.js';

export class OrderCounter {
  constructor(commit8, startMs = Date.now()) {
    const normalized = String(commit8 ?? '').toLowerCase();
    if (!COMMIT8_RE.test(normalized)) throw new Error('invalid commit8 for OrderCounter');
    this.commit8 = normalized;
    // Millisecond-based starting counter keeps ids increasing across restarts.
    this.nextN = BigInt(Math.max(1, Math.floor(startMs))) * 1000n;
  }

  next() {
    const id = `mf1.${this.commit8}.${this.nextN.toString(10)}`;
    this.nextN += 1n;
    if (!CLIENT_ORDER_RE.test(id)) throw new Error('generated client_order_id is invalid');
    return id;
  }
}

export function isOurPredictionOrder(order, commit8) {
  if (!order || typeof order !== 'object') return false;
  if (order.asset_class !== 'prediction') return false;
  if (!isPredictionSymbol(String(order.symbol ?? ''))) return false;
  const id = String(order.client_order_id ?? '');
  if (!CLIENT_ORDER_RE.test(id)) return false;
  return id.startsWith(`mf1.${commit8}.`);
}

export function countWindowFills(fills, raceStartMs = RACE_START_MS) {
  if (!Array.isArray(fills)) return 0;
  let count = 0;
  for (const fill of fills) {
    if (!fill || typeof fill !== 'object') continue;
    if (fill.asset_class !== 'prediction' && !isPredictionSymbol(String(fill.symbol ?? ''))) continue;
    const ts = Date.parse(fill.filled_at ?? fill.accepted_at ?? '');
    if (Number.isFinite(ts) && ts >= raceStartMs) count += 1;
  }
  return count;
}

export function planBootstrapOrders({
  now,
  account,
  instrumentBook,
  quoteBook,
  positions,
  openOrders,
  config,
  needed,
  cooldowns = new Map(),
}) {
  const equity = toNumber(account?.equity, 0);
  const cash = toNumber(account?.cash, 0);
  if (!(equity > 0) || !(cash > 0) || !(needed > 0)) return [];
  const myOrders = (openOrders ?? []).filter((o) => isOurPredictionOrder(o, config.commit8));
  const held = new Set();
  for (const [symbol, pos] of positions ?? []) {
    if (pos && toNumber(pos.qtyNum, 0) > 0) held.add(symbol);
  }
  const ordered = new Set(myOrders.map((o) => o.symbol));
  const seenGroups = new Set();
  const candidates = [];

  for (const symbol of instrumentBook.openSymbols) {
    if (!instrumentBook.isOpenAllowed(symbol)) continue;
    if (held.has(symbol) || ordered.has(symbol)) continue;
    if ((cooldowns.get(`${symbol}:bootstrap`) ?? 0) > now) continue;
    const instrument = instrumentBook.getOpen(symbol);
    if (!instrument) continue;
    const quote = quoteBook.latest(symbol);
    if (!quote) continue;
    if (now - quote.t > config.bootstrapQuoteMaxAgeMs) continue;
    if (!(quote.bid > 0 && quote.ask > quote.bid && quote.ask < 1)) continue;
    if (quote.ask < config.bootstrapMinAsk || quote.ask > config.bootstrapMaxAsk) continue;
    if (quote.ask - quote.bid > config.bootstrapMaxSpread) continue;
    const group = instrumentBook.groupKeyBySymbol.get(symbol) ?? symbol;
    if (seenGroups.has(group)) continue;
    seenGroups.add(group);
    candidates.push({ symbol, instrument, quote, group });
  }

  // Prefer more certain contracts (higher ask) with tighter spreads.
  candidates.sort((a, b) => {
    const askDiff = b.quote.ask - a.quote.ask;
    if (Math.abs(askDiff) > 1e-9) return askDiff;
    const spreadDiff =
      (a.quote.ask - a.quote.bid) - (b.quote.ask - b.quote.bid);
    if (Math.abs(spreadDiff) > 1e-12) return spreadDiff;
    return a.symbol.localeCompare(b.symbol);
  });

  const actions = [];
  for (const candidate of candidates) {
    if (actions.length >= needed) break;
    const { symbol, instrument, quote } = candidate;
    const minQty = toNumber(instrument.min_qty, 5);
    const qtyIncrement = toNumber(instrument.qty_increment, 0.01);
    if (!(minQty > 0) || !(qtyIncrement > 0)) continue;
    const qtyText = formatStepQty(minQty, qtyIncrement);
    const notional = toNumber(qtyText, 0) * quote.ask;
    if (!(notional > 0)) continue;
    if (notional > equity * 0.25) continue;
    if (notional > cash * 0.5) continue;
    actions.push({
      kind: 'bootstrap',
      symbol,
      side: 'buy',
      orderType: 'market',
      qty: qtyText,
      reason: 'bootstrap_fill',
      priority: 100,
    });
  }
  return actions;
}

export function planOrders({
  now,
  account,
  positions,
  openOrders,
  instrumentBook,
  quoteBook,
  config,
  drawdownHalted = false,
  cooldowns = new Map(),
}) {
  const result = { cancels: [], places: [], notes: [] };
  const equity = toNumber(account?.equity, 0);
  const cash = toNumber(account?.cash, 0);
  if (!(equity > 0)) {
    result.notes.push('equity unavailable or non-positive');
    return result;
  }

  const posMap = positions instanceof Map ? positions : new Map();
  const myOrders = (openOrders ?? []).filter((o) => isOurPredictionOrder(o, config.commit8));
  const cancels = [];
  const cancelIds = new Set();
  const openOrdersActive = [];

  // 1) Cancel any order whose symbol/group is no longer open (proposed,
  //    disputed, resolved, void, amended, close_only, missing, or wrong format).
  for (const order of myOrders) {
    if (!instrumentBook.isOpenAllowed(order.symbol)) {
      cancels.push({
        orderId: order.id,
        symbol: order.symbol,
        side: order.side,
        reason: 'not_open',
        priority: 100,
      });
      cancelIds.add(order.id);
    } else {
      openOrdersActive.push(order);
    }
  }

  const latestFreshQuote = (symbol) => {
    const q = quoteBook.latest(symbol);
    if (!q) return null;
    if (now - q.t > config.quoteMaxAgeMs) return null;
    return q;
  };

  // 2) Exposure accounting from current positions plus working buy orders.
  const symbolExposure = new Map();
  const eventExposure = new Map();
  let grossExposure = 0;
  const positionReferencePrice = (symbol, pos) => {
    const q = latestFreshQuote(symbol);
    if (q) return (q.bid + q.ask) / 2;
    const mark = toNumber(pos?.markPrice, NaN);
    if (Number.isFinite(mark) && mark > 0) return mark;
    return toNumber(pos?.avgCost, 0);
  };

  for (const [symbol, pos] of posMap) {
    if (!pos || !(toNumber(pos.qtyNum, 0) > 0)) continue;
    const instrument = instrumentBook.getOpen(symbol) ?? instrumentBook.get(symbol);
    const notional = toNumber(pos.qtyNum, 0) * positionReferencePrice(symbol, pos);
    symbolExposure.set(symbol, (symbolExposure.get(symbol) ?? 0) + notional);
    if (instrument?.event_id) {
      eventExposure.set(
        instrument.event_id,
        (eventExposure.get(instrument.event_id) ?? 0) + notional,
      );
    }
    grossExposure += notional;
  }

  let reservedBuyNotional = 0;
  for (const order of openOrdersActive) {
    if (order.side !== 'buy') continue;
    const remaining = Math.max(
      0,
      toNumber(order.qty, 0) - toNumber(order.filled_qty, 0),
    );
    const price =
      toNumber(order.limit_price, NaN) || quoteBook.mid(order.symbol) || 0;
    const notional = remaining * price;
    reservedBuyNotional += notional;
    symbolExposure.set(order.symbol, (symbolExposure.get(order.symbol) ?? 0) + notional);
    const instrument = instrumentBook.getOpen(order.symbol) ?? instrumentBook.get(order.symbol);
    if (instrument?.event_id) {
      eventExposure.set(
        instrument.event_id,
        (eventExposure.get(instrument.event_id) ?? 0) + notional,
      );
    }
    grossExposure += notional;
  }
  let cashAvailable = Math.max(
    0,
    cash - reservedBuyNotional - equity * config.cashReserveFrac,
  );

  const ordersBySymbolSide = new Map();
  for (const order of openOrdersActive) {
    const key = `${order.symbol}:${order.side}`;
    if (!ordersBySymbolSide.has(key)) ordersBySymbolSide.set(key, []);
    ordersBySymbolSide.get(key).push(order);
  }

  const places = [];

  // 3) Manage existing positions: stop loss, otherwise resting take-profit exit.
  for (const [symbol, pos] of posMap) {
    if (!pos || !(toNumber(pos.qtyNum, 0) > 0)) continue;
    // Blocked/resolved contracts get no orders at all; resting orders on them
    // were queued for cancellation above.
    if (!instrumentBook.isOpenAllowed(symbol)) continue;
    const instrument = instrumentBook.getOpen(symbol);
    if (!instrument) continue;
    const tick = toNumber(instrument.price_increment, 0.001);
    if (!(tick > 0)) continue;
    const quote = latestFreshQuote(symbol);
    const avgCost = toNumber(pos.avgCost, 0);
    const mark = quote ? quote.bid : toNumber(pos.markPrice, avgCost);
    const sells = ordersBySymbolSide.get(`${symbol}:sell`) ?? [];
    const buys = ordersBySymbolSide.get(`${symbol}:buy`) ?? [];
    const stopCooldown = cooldowns.get(`${symbol}:stop_loss`) ?? 0;

    if (
      avgCost > 0 &&
      mark > 0 &&
      mark <= avgCost * (1 - config.stopLossFrac) &&
      stopCooldown <= now
    ) {
      // Never place a closing order while an opening buy order is still live.
      if (buys.length > 0) {
        for (const buy of buys) {
          if (!cancelIds.has(buy.id)) {
            cancels.push({
              orderId: buy.id,
              symbol,
              side: 'buy',
              reason: 'stop_loss_cancel_buy',
              priority: 98,
            });
            cancelIds.add(buy.id);
          }
        }
        continue;
      }
      if (sells.length > 0) {
        for (const sell of sells) {
          if (!cancelIds.has(sell.id)) {
            cancels.push({
              orderId: sell.id,
              symbol,
              side: 'sell',
              reason: 'stop_loss_cancel_sell',
              priority: 96,
            });
            cancelIds.add(sell.id);
          }
        }
        continue;
      }
      if (pos.qtyText) {
        places.push({
          kind: 'stop_loss',
          symbol,
          side: 'sell',
          orderType: 'market',
          qty: pos.qtyText,
          positionEffect: 'close',
          reason: 'stop_loss',
          priority: 95,
        });
      }
      continue;
    }

    if (sells.length === 0) {
      const fairInfo = computeFairValue({
        symbol,
        quoteBook,
        instrumentBook,
        now,
        config,
      });
      const fair = fairInfo ? fairInfo.fair : quote ? (quote.bid + quote.ask) / 2 : avgCost;
      if (!(fair > 0 && fair < 1)) continue;
      const maxPrice = maxPriceForTick(tick);
      const minProfit = Math.max(config.exitEdge, config.minExitProfitTicks * tick);
      const rawTarget = Math.max(
        avgCost + minProfit,
        fair + config.exitEdge,
        quote ? quote.ask : 0,
      );
      let target = roundToTick(Math.min(maxPrice, rawTarget), tick, 'ceil');
      if (!(target > 0) || target > maxPrice) target = maxPrice;
      if (!(target > tick)) continue;
      if (!pos.qtyText) continue;
      places.push({
        kind: 'take_profit',
        symbol,
        side: 'sell',
        orderType: 'limit',
        qty: pos.qtyText,
        limitPrice: formatTickPrice(target, tick),
        positionEffect: 'close',
        reason: 'take_profit',
        priority: 85,
      });
    }
  }

  // 4) Cancel stale resting buy orders whose limit is no longer below fair value.
  for (const order of openOrdersActive) {
    if (order.side !== 'buy') continue;
    if (cancelIds.has(order.id)) continue;
    if (!instrumentBook.isOpenAllowed(order.symbol)) continue;
    const quote = latestFreshQuote(order.symbol);
    if (!quote) continue;
    const fairInfo = computeFairValue({
      symbol: order.symbol,
      quoteBook,
      instrumentBook,
      now,
      config,
    });
    if (!fairInfo || !fairInfo.fresh) continue;
    const acceptedAt = Date.parse(order.accepted_at ?? '');
    const age = Number.isFinite(acceptedAt) ? now - acceptedAt : Infinity;
    const limit = toNumber(order.limit_price, NaN);
    if (!Number.isFinite(limit)) continue;
    if (age >= config.orderMinAgeBeforeReplaceMs && limit > fairInfo.fair - config.makerEdge * 0.5) {
      cancels.push({
        orderId: order.id,
        symbol: order.symbol,
        side: 'buy',
        reason: 'stale_buy',
        priority: 50,
      });
      cancelIds.add(order.id);
    }
  }

  // 5) Opening entries: passive value/maker limit, or a rare taker entry when
  //    the edge over conservative taker fees is large.
  const existingSymbols = new Set();
  for (const [symbol, pos] of posMap) {
    if (pos && toNumber(pos.qtyNum, 0) > 0) existingSymbols.add(symbol);
  }
  for (const order of myOrders) existingSymbols.add(order.symbol);
  const canAddOrders = myOrders.length < config.maxOpenOrders;

  if (canAddOrders && !drawdownHalted && cashAvailable > 0) {
    const candidates = [];
    for (const symbol of instrumentBook.openSymbols) {
      if (!instrumentBook.isOpenAllowed(symbol)) continue;
      if (existingSymbols.has(symbol)) continue;
      const instrument = instrumentBook.getOpen(symbol);
      if (!instrument) continue;
      const quote = latestFreshQuote(symbol);
      if (!quote) continue;
      const spread = quote.ask - quote.bid;
      if (!(spread > 0) || spread > config.maxSpread) continue;
      const fairInfo = computeFairValue({
        symbol,
        quoteBook,
        instrumentBook,
        now,
        config,
      });
      if (!fairInfo || !fairInfo.fresh) continue;
      candidates.push({
        symbol,
        instrument,
        quote,
        fairInfo,
        activity: quoteBook.activity(symbol),
        age: fairInfo.ageMs,
      });
    }
    candidates.sort((a, b) => {
      if (b.activity !== a.activity) return b.activity - a.activity;
      if (a.age !== b.age) return a.age - b.age;
      return a.symbol.localeCompare(b.symbol);
    });
    const topCandidates = candidates.slice(0, config.maxSymbols);

    for (const cand of topCandidates) {
      const { symbol, instrument, quote, fairInfo } = cand;
      const tick = toNumber(instrument.price_increment, 0.001);
      const qtyIncrement = toNumber(instrument.qty_increment, 0.01);
      const minQty = toNumber(instrument.min_qty, 5);
      if (!(tick > 0) || !(qtyIncrement > 0) || !(minQty > 0)) continue;
      const maxPrice = maxPriceForTick(tick);
      if (!(quote.ask > tick && quote.ask < maxPrice + 1e-9)) continue;
      const fair = fairInfo.fair;

      const sizeBuy = (price) => {
        if (!(price > 0)) return null;
        const orderCap = equity * config.maxOrderFrac;
        const symbolCap =
          equity * config.maxMarketFrac - (symbolExposure.get(symbol) ?? 0);
        const eventCap = instrument.event_id
          ? equity * config.maxEventFrac - (eventExposure.get(instrument.event_id) ?? 0)
          : orderCap;
        const grossCap = equity * config.maxGrossFrac - grossExposure;
        const maxNotional = Math.min(orderCap, symbolCap, eventCap, grossCap, cashAvailable);
        if (!(maxNotional > 0)) return null;
        const qty = floorToStep(maxNotional / price, qtyIncrement);
        if (!(qty > 0) || qty + 1e-9 < minQty) return null;
        if (qty * price > equity * 0.25 + 1e-9) return null;
        const qtyText = qty.toFixed(decimalPlaces(qtyIncrement));
        const notional = qty * price;
        return { qty, qtyText, notional };
      };

      const feePerShare = estimateTakerFeePerShare(quote.ask, config.feeRate);
      const takerEdge = fair - (quote.ask + feePerShare);
      if (takerEdge >= config.takerEdge) {
        let limit = roundToTick(Math.min(maxPrice, quote.ask), tick, 'ceil');
        if (!(limit > 0 && limit <= maxPrice)) continue;
        if (limit >= fair - tick * 0.5) continue;
        const size = sizeBuy(limit);
        if (!size) continue;
        places.push({
          kind: 'taker_value',
          symbol,
          side: 'buy',
          orderType: 'limit',
          qty: size.qtyText,
          limitPrice: formatTickPrice(limit, tick),
          reason: 'taker_value',
          priority: 70,
        });
        symbolExposure.set(symbol, (symbolExposure.get(symbol) ?? 0) + size.notional);
        if (instrument.event_id) {
          eventExposure.set(
            instrument.event_id,
            (eventExposure.get(instrument.event_id) ?? 0) + size.notional,
          );
        }
        grossExposure += size.notional;
        cashAvailable = Math.max(0, cashAvailable - size.notional);
        continue;
      }

      const rawLimit = Math.min(quote.ask - tick, fair - config.makerEdge);
      if (!(rawLimit > tick)) continue;
      const limit = roundToTick(rawLimit, tick, 'floor');
      if (!(limit >= tick && limit < quote.ask - 1e-12 && limit <= maxPrice)) continue;
      const size = sizeBuy(limit);
      if (!size) continue;
      places.push({
        kind: 'maker_entry',
        symbol,
        side: 'buy',
        orderType: 'limit',
        qty: size.qtyText,
        limitPrice: formatTickPrice(limit, tick),
        reason: 'value_maker',
        priority: 20,
      });
      symbolExposure.set(symbol, (symbolExposure.get(symbol) ?? 0) + size.notional);
      if (instrument.event_id) {
        eventExposure.set(
          instrument.event_id,
          (eventExposure.get(instrument.event_id) ?? 0) + size.notional,
        );
      }
      grossExposure += size.notional;
      cashAvailable = Math.max(0, cashAvailable - size.notional);
    }
  }

  cancels.sort((a, b) => b.priority - a.priority || String(a.orderId).localeCompare(String(b.orderId)));
  places.sort((a, b) => b.priority - a.priority || a.symbol.localeCompare(b.symbol));
  result.cancels = cancels.slice(0, config.maxCancelsPerCycle);
  result.places = places.slice(0, config.maxNewOrdersPerCycle);
  return result;
}

export { buildInstrumentBook };
