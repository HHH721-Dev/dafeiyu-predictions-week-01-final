// Prediction-market metadata, resolution-state gating, public quote book, and
// relative-value fair probability estimation.

import { clamp, toNumber } from './util.js';

export const PREDICTION_SYMBOL_RE = /^[A-Z0-9_]+_(YES|NO)\.[A-Z0-9_]+$/;
export const BLOCKED_STATUSES = new Set(['proposed', 'disputed', 'resolved', 'void', 'amended']);
export const INSTRUMENT_STATUSES = ['open', 'proposed', 'disputed', 'resolved', 'void', 'amended'];

export function isPredictionSymbol(symbol) {
  return typeof symbol === 'string' && PREDICTION_SYMBOL_RE.test(symbol);
}

export function outcomeFromSymbol(symbol) {
  if (!isPredictionSymbol(symbol)) return null;
  return symbol.includes('_YES.') ? 'yes' : 'no';
}

export function marketGroupKey(instrument) {
  const venue = String(instrument?.venue ?? '').trim().toUpperCase();
  const name = String(instrument?.name ?? '').trim().toUpperCase();
  if (venue && name) return `${venue}|${name}`;
  const symbol = String(instrument?.symbol ?? '');
  return symbol.replace(/_(YES|NO)\.[^.]+$/, '');
}

export function buildInstrumentBook(listsByStatus = {}) {
  const instruments = new Map();
  const openInstruments = new Map();
  const deniedSymbols = new Set();
  const deniedGroups = new Set();
  const deniedEvents = new Set();

  for (const [listStatus, list] of Object.entries(listsByStatus)) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue;
      const symbol = String(raw.symbol ?? '');
      if (!isPredictionSymbol(symbol)) continue;
      if (raw.asset_class !== 'prediction') continue;
      const status = String(raw.resolution_status ?? listStatus ?? 'open').toLowerCase();
      const sideSuffix = outcomeFromSymbol(symbol);
      const side = String(raw.outcome_side ?? '').toLowerCase();
      const instrument = { ...raw, symbol, resolution_status: status };
      instruments.set(symbol, instrument);

      const group = marketGroupKey(instrument);
      if (status !== 'open' && BLOCKED_STATUSES.has(status)) {
        deniedSymbols.add(symbol);
        deniedGroups.add(group);
        if (instrument.event_id) deniedEvents.add(String(instrument.event_id));
        continue;
      }
      if (status !== 'open') continue;
      if (raw.tradable !== true) continue;
      if (raw.close_only === true) continue;
      if (!sideSuffix || side !== sideSuffix) continue;
      openInstruments.set(symbol, instrument);
    }
  }

  const groups = new Map();
  for (const instrument of openInstruments.values()) {
    const group = marketGroupKey(instrument);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(instrument);
  }
  const pairMap = new Map();
  for (const group of groups.values()) {
    if (group.length !== 2) continue;
    const yes = group.find((i) => String(i.outcome_side).toLowerCase() === 'yes');
    const no = group.find((i) => String(i.outcome_side).toLowerCase() === 'no');
    if (!yes || !no) continue;
    pairMap.set(yes.symbol, no.symbol);
    pairMap.set(no.symbol, yes.symbol);
  }

  const groupKeyBySymbol = new Map();
  for (const instrument of instruments.values()) {
    groupKeyBySymbol.set(instrument.symbol, marketGroupKey(instrument));
  }

  function isOpenAllowed(symbol) {
    const instrument = openInstruments.get(symbol);
    if (!instrument) return false;
    if (deniedSymbols.has(symbol)) return false;
    const group = groupKeyBySymbol.get(symbol) ?? marketGroupKey(instrument);
    if (deniedGroups.has(group)) return false;
    // Be conservative: if any contract in the same event has entered a
    // proposed/disputed/resolved/void/amended lifecycle, no new risk is opened
    // anywhere in that event until the next instrument refresh confirms it.
    if (instrument.event_id && deniedEvents.has(String(instrument.event_id))) return false;
    return true;
  }

  return {
    instruments,
    openSymbols: new Set(openInstruments.keys()),
    pairMap,
    groupKeyBySymbol,
    deniedSymbols,
    deniedGroups,
    deniedEvents,
    get(symbol) {
      return instruments.get(symbol) ?? null;
    },
    getOpen(symbol) {
      return openInstruments.get(symbol) ?? null;
    },
    isOpenAllowed,
  };
}

export function parseQuoteEvent(event) {
  if (!event || event.revealed === false) return null;
  const payload = event.payload;
  if (!payload || typeof payload !== 'object') return null;
  const instrument = payload.instrument;
  const fill = payload.fill;
  if (!instrument || !fill || !fill.quote) return null;
  if (instrument.asset_class !== 'prediction') return null;
  const symbol = String(instrument.symbol ?? '');
  if (!isPredictionSymbol(symbol)) return null;
  if (payload.type && payload.type !== 'order.filled' && payload.type !== 'order.partially_filled') {
    return null;
  }
  const quote = fill.quote;
  const bid = toNumber(quote.bid, NaN);
  const ask = toNumber(quote.ask, NaN);
  if (!Number.isFinite(bid) || !Number.isFinite(ask)) return null;
  if (!(bid > 0 && ask > 0 && bid < ask && ask < 1)) return null;
  const sourceTimeMs = Date.parse(quote.source_time ?? '');
  const receiveTimeMs = Date.parse(quote.receive_time ?? '');
  const visibleMs = Date.parse(event.visible_at ?? '');
  const createdMs = Date.parse(payload.created_at ?? '');
  const t = [receiveTimeMs, sourceTimeMs, visibleMs, createdMs].find(Number.isFinite);
  if (!Number.isFinite(t)) return null;
  const seq = Number(event.seq ?? 0);
  return {
    symbol,
    event_id: String(instrument.event_id ?? ''),
    outcome_side: String(instrument.outcome_side ?? outcomeFromSymbol(symbol) ?? ''),
    bid,
    ask,
    bidSize: Math.max(0, toNumber(quote.bid_size, 0)),
    askSize: Math.max(0, toNumber(quote.ask_size, 0)),
    t,
    seq,
    source: String(quote.source ?? ''),
    quantity: Math.max(0, toNumber(fill.qty, 0)),
    price: toNumber(fill.price, 0),
  };
}

export class QuoteBook {
  constructor({ maxHistory = 80 } = {}) {
    this.maxHistory = maxHistory;
    this.series = new Map();
  }

  ingestQuote(parsed) {
    if (!parsed || !isPredictionSymbol(parsed.symbol)) return false;
    if (!(parsed.bid > 0 && parsed.ask > parsed.bid && parsed.ask < 1)) return false;
    let entry = this.series.get(parsed.symbol);
    if (!entry) {
      entry = {
        latest: null,
        history: [],
        activity: 0,
        volume: 0,
      };
      this.series.set(parsed.symbol, entry);
    }
    entry.activity += 1;
    entry.volume += Math.max(0, parsed.quantity * (parsed.price || parsed.ask || 0));
    const latest = entry.latest;
    if (latest) {
      if (parsed.t < latest.t - 1000) return false;
      if (parsed.t < latest.t) return false;
      if (parsed.t === latest.t && parsed.seq <= latest.seq) return false;
    }
    entry.latest = parsed;
    const lastPoint = entry.history[entry.history.length - 1];
    const mid = (parsed.bid + parsed.ask) / 2;
    const changed = !lastPoint ||
      Math.abs(lastPoint.mid - mid) > 1e-12 ||
      lastPoint.bid !== parsed.bid ||
      lastPoint.ask !== parsed.ask;
    if (changed) {
      if (lastPoint && parsed.t < lastPoint.t) {
        // Keep history chronological; only append newer observations.
      } else {
        entry.history.push({ t: parsed.t, bid: parsed.bid, ask: parsed.ask, mid });
        if (entry.history.length > this.maxHistory) entry.history.shift();
      }
    }
    return true;
  }

  ingestEvent(event) {
    const parsed = parseQuoteEvent(event);
    if (!parsed) return false;
    return this.ingestQuote(parsed);
  }

  latest(symbol) {
    return this.series.get(symbol)?.latest ?? null;
  }

  history(symbol) {
    return this.series.get(symbol)?.history ?? [];
  }

  activity(symbol) {
    return this.series.get(symbol)?.activity ?? 0;
  }

  mid(symbol) {
    const q = this.latest(symbol);
    return q ? (q.bid + q.ask) / 2 : null;
  }

  medianMid(symbol) {
    const points = this.history(symbol);
    if (points.length === 0) return null;
    const window = points.slice(-40).map((p) => p.mid).sort((a, b) => a - b);
    const mid = Math.floor(window.length / 2);
    if (window.length % 2 === 1) return window[mid];
    return (window[mid - 1] + window[mid]) / 2;
  }

  isFresh(symbol, now, maxAgeMs) {
    const q = this.latest(symbol);
    return Boolean(q && now - q.t <= maxAgeMs);
  }

  symbols() {
    return [...this.series.keys()];
  }
}

export function computeFairValue({ symbol, quoteBook, instrumentBook, now, config }) {
  const ownLatest = quoteBook.latest(symbol);
  if (!ownLatest) return null;
  const ageMs = Math.max(0, now - ownLatest.t);
  const fresh = ageMs <= config.quoteMaxAgeMs;
  const ownMedian = quoteBook.medianMid(symbol);
  if (!Number.isFinite(ownMedian)) return null;

  let siblingImplied = null;
  let siblingSymbol = null;
  const pair = instrumentBook.pairMap.get(symbol);
  if (pair) {
    const sibling = quoteBook.latest(pair);
    if (sibling && now - sibling.t <= config.quoteMaxAgeMs) {
      const implied = 1 - (sibling.bid + sibling.ask) / 2;
      if (Number.isFinite(implied) && implied > 0 && implied < 1) {
        siblingImplied = implied;
        siblingSymbol = pair;
      }
    }
  }

  let fair;
  if (siblingImplied !== null) fair = 0.5 * ownMedian + 0.5 * siblingImplied;
  else fair = ownMedian;
  fair = clamp(fair, 0.005, 0.995);
  return {
    fair,
    ownMedian,
    siblingImplied,
    siblingSymbol,
    ownLatest,
    ageMs,
    fresh,
  };
}

export function estimateTakerFeePerShare(price, feeRate = 0.05) {
  if (!(price > 0 && price < 1) || !(feeRate >= 0)) return 0;
  return feeRate * price * (1 - price);
}
