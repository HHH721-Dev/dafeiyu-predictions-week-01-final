import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';
import {
  QuoteBook,
  buildInstrumentBook,
  computeFairValue,
  estimateTakerFeePerShare,
  isPredictionSymbol,
  parseQuoteEvent,
  outcomeFromSymbol,
} from '../src/market.js';
import {
  OrderCounter,
  countWindowFills,
  isOurPredictionOrder,
  planBootstrapOrders,
  planOrders,
} from '../src/strategy.js';

const COMMIT8 = 'a1b2c3d4';

function baseConfig(overrides = {}) {
  return {
    ...loadConfig({ CT_API_KEY: 'test-key-not-real', RACE_COMMIT8: COMMIT8 }),
    maxNewOrdersPerCycle: 4,
    maxCancelsPerCycle: 4,
    ...overrides,
  };
}

function inst({
  symbol,
  side,
  name = 'Market A',
  event = `evt_${name}`,
  venue = 'POLYMARKET',
  status = 'open',
  tradable = true,
  closeOnly = false,
  tick = '0.001',
  minQty = '5',
  qtyInc = '0.01',
}) {
  return {
    symbol,
    asset_class: 'prediction',
    instrument_type: 'binary',
    name,
    event_id: event,
    venue,
    outcome_side: side,
    status: 'active',
    tradable,
    close_only: closeOnly,
    resolution_status: status,
    price_increment: tick,
    qty_increment: qtyInc,
    min_qty: minQty,
  };
}

function quoteEvent({
  seq,
  symbol,
  side = 'yes',
  event = 'evt_a',
  bid,
  ask,
  bidSize = '50',
  askSize = '50',
  receiveTime,
  qty = '10',
  price,
  revealed = true,
}) {
  return {
    seq,
    revealed,
    visible_at: receiveTime,
    payload: {
      type: 'order.filled',
      instrument: {
        asset_class: 'prediction',
        event_id: event,
        outcome_side: side,
        symbol,
        venue: 'POLYMARKET',
      },
      fill: {
        qty,
        price: String(price ?? ask),
        quote: {
          bid: String(bid),
          ask: String(ask),
          bid_size: String(bidSize),
          ask_size: String(askSize),
          source: 'polymarket',
          receive_time: receiveTime,
          source_time: receiveTime,
        },
      },
    },
  };
}

function makeBook(lists) {
  return buildInstrumentBook(lists);
}

function makeQuoteBook(entries, maxHistory = 80) {
  const book = new QuoteBook({ maxHistory });
  for (const entry of entries) book.ingestQuote(entry);
  return book;
}

function q(symbol, bid, ask, t, seq = 1) {
  return {
    symbol,
    event_id: 'evt_a',
    outcome_side: symbol.includes('_YES.') ? 'yes' : 'no',
    bid,
    ask,
    bidSize: 100,
    askSize: 100,
    t,
    seq,
    source: 'polymarket',
    quantity: 10,
    price: ask,
  };
}

test('prediction symbol validation and outcome parsing', () => {
  assert.equal(isPredictionSymbol('CLARITY_ACT_SIGNED_INTO_LAW_IN_2026_YES.POLYMARKET'), true);
  assert.equal(isPredictionSymbol('HOUTHIS_CAPTURE_TAIZ_CITY_BY_DECEMBER_31_NO.POLYMARKET'), true);
  assert.equal(isPredictionSymbol('FOO_YES.KALSHI'), true);
  assert.equal(isPredictionSymbol('BTC-USD'), false);
  assert.equal(isPredictionSymbol('FOO_YES'), false);
  assert.equal(isPredictionSymbol('foo_yes.POLYMARKET'), false);
  assert.equal(outcomeFromSymbol('FOO_YES.KALSHI'), 'yes');
  assert.equal(outcomeFromSymbol('FOO_NO.KALSHI'), 'no');
  assert.equal(outcomeFromSymbol('BTC-USD'), null);
});

test('resolution gating blocks proposed/disputed/resolved and keeps open pairs', () => {
  const book = makeBook({
    open: [
      inst({ symbol: 'A_YES.POLYMARKET', side: 'yes', name: 'A' }),
      inst({ symbol: 'A_NO.POLYMARKET', side: 'no', name: 'A' }),
      inst({ symbol: 'E_YES.POLYMARKET', side: 'yes', name: 'E', event: 'evt_b' }),
      inst({ symbol: 'C2_YES.POLYMARKET', side: 'yes', name: 'C2', event: 'evt_C' }),
    ],
    proposed: [
      inst({ symbol: 'B_YES.POLYMARKET', side: 'yes', name: 'B', status: 'proposed' }),
    ],
    disputed: [
      inst({ symbol: 'C_NO.POLYMARKET', side: 'no', name: 'C', status: 'disputed' }),
    ],
    resolved: [
      inst({ symbol: 'D_YES.POLYMARKET', side: 'yes', name: 'D', status: 'resolved' }),
    ],
  });
  assert.equal(book.isOpenAllowed('A_YES.POLYMARKET'), true);
  assert.equal(book.isOpenAllowed('A_NO.POLYMARKET'), true);
  assert.equal(book.isOpenAllowed('B_YES.POLYMARKET'), false);
  assert.equal(book.isOpenAllowed('C_NO.POLYMARKET'), false);
  assert.equal(book.isOpenAllowed('D_YES.POLYMARKET'), false);
  assert.equal(book.isOpenAllowed('BTC-USD'), false);
  assert.equal(book.isOpenAllowed('UNKNOWN_YES.POLYMARKET'), false);
  assert.equal(book.pairMap.get('A_YES.POLYMARKET'), 'A_NO.POLYMARKET');
  assert.equal(book.pairMap.get('A_NO.POLYMARKET'), 'A_YES.POLYMARKET');
  assert.equal(book.pairMap.has('E_YES.POLYMARKET'), false);
});

test('close_only, nontradable, and mismatched side instruments cannot be opened', () => {
  const book = makeBook({
    open: [
      inst({ symbol: 'CO_YES.POLYMARKET', side: 'yes', name: 'CO', closeOnly: true }),
      inst({ symbol: 'NT_YES.POLYMARKET', side: 'yes', name: 'NT', tradable: false }),
      inst({ symbol: 'MM_YES.POLYMARKET', side: 'no', name: 'MM' }),
      inst({ symbol: 'CRYPTO_YES.POLYMARKET', side: 'yes', name: 'CR', venue: 'X' }),
    ],
  });
  assert.equal(book.isOpenAllowed('CO_YES.POLYMARKET'), false);
  assert.equal(book.isOpenAllowed('NT_YES.POLYMARKET'), false);
  assert.equal(book.isOpenAllowed('MM_YES.POLYMARKET'), false);
  assert.equal(book.isOpenAllowed('CRYPTO_YES.POLYMARKET'), true);
  assert.equal(
    book.isOpenAllowed('CRYPTO_YES.POLYMARKET') &&
      isPredictionSymbol('CRYPTO_YES.POLYMARKET'),
    true,
  );
});

test('OrderCounter is monotonic, formatted, and validated', () => {
  const counter = new OrderCounter(COMMIT8, 1766800000000);
  const ids = [];
  for (let i = 0; i < 5; i += 1) ids.push(counter.next());
  assert.deepEqual(ids, [
    `mf1.${COMMIT8}.1766800000000000`,
    `mf1.${COMMIT8}.1766800000000001`,
    `mf1.${COMMIT8}.1766800000000002`,
    `mf1.${COMMIT8}.1766800000000003`,
    `mf1.${COMMIT8}.1766800000000004`,
  ]);
  for (const id of ids) assert.match(id, /^mf1\.[0-9a-f]{8}\.\d+$/);
  const later = new OrderCounter(COMMIT8, 1766800000001);
  assert.ok(BigInt(later.next().split('.').at(-1)) > BigInt(ids.at(-1).split('.').at(-1)));
  assert.throws(() => new OrderCounter('xyz', 1));
  assert.equal(isOurPredictionOrder({ asset_class: 'prediction', symbol: 'A_YES.POLYMARKET', client_order_id: ids[0] }, COMMIT8), true);
  assert.equal(isOurPredictionOrder({ asset_class: 'crypto', symbol: 'BTC-USD', client_order_id: ids[0] }, COMMIT8), false);
  assert.equal(isOurPredictionOrder({ asset_class: 'prediction', symbol: 'A_YES.POLYMARKET', client_order_id: 'mf1:abc' }, COMMIT8), false);
});

test('quote parsing, book freshness, pair fair value, and fees', () => {
  const now = Date.parse('2026-12-27T05:00:00Z');
  const book = new QuoteBook();
  const evYes = quoteEvent({
    seq: 1,
    symbol: 'A_YES.POLYMARKET',
    side: 'yes',
    bid: 0.48,
    ask: 0.5,
    receiveTime: '2026-12-27T04:59:50Z',
  });
  const evNo = quoteEvent({
    seq: 2,
    symbol: 'A_NO.POLYMARKET',
    side: 'no',
    bid: 0.5,
    ask: 0.52,
    receiveTime: '2026-12-27T04:59:51Z',
  });
  assert.equal(parseQuoteEvent(evYes).bid, 0.48);
  assert.equal(parseQuoteEvent({ ...evYes, revealed: false }), null);
  assert.equal(
    parseQuoteEvent({ ...evYes, payload: { ...evYes.payload, instrument: { ...evYes.payload.instrument, symbol: 'BTC-USD' } } }),
    null,
  );
  assert.equal(book.ingestEvent(evYes), true);
  assert.equal(book.ingestEvent(evNo), true);
  assert.equal(book.ingestEvent(evYes), false); // duplicate seq/timestamp ignored
  assert.equal(book.isFresh('A_YES.POLYMARKET', now, 180000), true);
  assert.equal(book.isFresh('A_YES.POLYMARKET', now + 180001, 180000), false);
  const instrumentBook = makeBook({
    open: [
      inst({ symbol: 'A_YES.POLYMARKET', side: 'yes', name: 'A' }),
      inst({ symbol: 'A_NO.POLYMARKET', side: 'no', name: 'A' }),
    ],
  });
  const config = baseConfig();
  const fairInfo = computeFairValue({
    symbol: 'A_YES.POLYMARKET',
    quoteBook: book,
    instrumentBook,
    now,
    config,
  });
  assert.equal(fairInfo.fresh, true);
  assert.ok(Math.abs(fairInfo.fair - 0.5) < 0.015);
  assert.ok(fairInfo.siblingImplied !== null);
  assert.ok(estimateTakerFeePerShare(0.5, 0.05) > 0.0124);
  assert.ok(Math.abs(estimateTakerFeePerShare(0.9, 0.05) - 0.0045) < 1e-12);
});

test('countWindowFills only counts in-window prediction fills', () => {
  const raceStart = Date.parse('2026-12-26T23:47:00Z');
  const fills = [
    { asset_class: 'crypto', symbol: 'BTC-USD', filled_at: '2026-12-27T00:00:00Z' },
    { asset_class: 'prediction', symbol: 'A_YES.POLYMARKET', filled_at: '2026-12-26T23:00:00Z' },
    { asset_class: 'prediction', symbol: 'A_YES.POLYMARKET', filled_at: '2026-12-27T00:00:00Z' },
    { asset_class: 'prediction', symbol: 'A_NO.POLYMARKET', filled_at: '2026-12-27T01:00:00Z' },
  ];
  assert.equal(countWindowFills(fills, raceStart), 2);
  assert.equal(countWindowFills(undefined, raceStart), 0);
});

test('planOrders cancels blocked orders and never touches bind or foreign orders', () => {
  const now = Date.parse('2026-12-27T05:00:00Z');
  const config = baseConfig();
  const instrumentBook = makeBook({
    open: [
      inst({ symbol: 'A_YES.POLYMARKET', side: 'yes', name: 'A' }),
      inst({ symbol: 'A_NO.POLYMARKET', side: 'no', name: 'A' }),
    ],
    disputed: [
      inst({ symbol: 'B_YES.POLYMARKET', side: 'yes', name: 'B', status: 'disputed' }),
    ],
  });
  const quoteBook = makeQuoteBook([
    q('A_YES.POLYMARKET', 0.49, 0.51, now - 5000, 1),
    q('A_NO.POLYMARKET', 0.49, 0.51, now - 5000, 2),
    q('B_YES.POLYMARKET', 0.1, 0.12, now - 5000, 3),
  ]);
  const failedTag = 'mf1.00000000.99';
  const openOrders = [
    {
      id: 'ord_bind',
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      client_order_id: 'mf1:abcdefghijklmnopqrstuvwxyz234567abcdefgh',
      limit_price: '1',
      qty: '0.0001',
      filled_qty: '0',
      accepted_at: new Date(now - 600000).toISOString(),
    },
    {
      id: 'ord_blocked',
      symbol: 'B_YES.POLYMARKET',
      asset_class: 'prediction',
      side: 'buy',
      client_order_id: `mf1.${COMMIT8}.1`,
      limit_price: '0.1',
      qty: '5',
      filled_qty: '0',
      accepted_at: new Date(now - 600000).toISOString(),
    },
    {
      id: 'ord_foreign',
      symbol: 'A_YES.POLYMARKET',
      asset_class: 'prediction',
      side: 'buy',
      client_order_id: failedTag,
      limit_price: '0.1',
      qty: '5',
      filled_qty: '0',
      accepted_at: new Date(now - 600000).toISOString(),
    },
  ];
  const plan = planOrders({
    now,
    account: { equity: '100000', cash: '100000' },
    positions: new Map(),
    openOrders,
    instrumentBook,
    quoteBook,
    config,
  });
  assert.deepEqual(plan.cancels.map((c) => c.orderId), ['ord_blocked']);
  assert.equal(plan.places.some((p) => p.symbol === 'BTC-USD'), false);
  assert.equal(plan.places.some((p) => p.symbol === 'B_YES.POLYMARKET'), false);
  const buy = plan.places.find((p) => p.kind === 'maker_entry');
  assert.ok(buy, 'expected a maker entry on an open contract');
  assert.equal(buy.side, 'buy');
  assert.equal(buy.orderType, 'limit');
  assert.ok(Number(buy.limitPrice) < 0.51);
  assert.ok(Number(buy.limitPrice) < 0.5);
  assert.equal(Number(buy.qty) >= 5, true);
  assert.ok(Number(buy.qty) * Number(buy.limitPrice) <= 100000 * config.maxOrderFrac + 1e-6);
});

test('planOrders take-profit uses a resting limit sell above cost and small stop loss', () => {
  const now = Date.parse('2026-12-27T05:00:00Z');
  const config = baseConfig();
  const instrumentBook = makeBook({
    open: [
      inst({ symbol: 'A_YES.POLYMARKET', side: 'yes', name: 'A' }),
      inst({ symbol: 'A_NO.POLYMARKET', side: 'no', name: 'A' }),
    ],
  });
  const quoteBook = makeQuoteBook([q('A_YES.POLYMARKET', 0.5, 0.51, now - 1000, 1)]);
  const positions = new Map([
    ['A_YES.POLYMARKET', { symbol: 'A_YES.POLYMARKET', qtyNum: 10, qtyText: '10', avgCost: 0.45, markPrice: 0.5 }],
  ]);
  const tp = planOrders({
    now,
    account: { equity: '100000', cash: '99500' },
    positions,
    openOrders: [],
    instrumentBook,
    quoteBook,
    config,
  });
  const sell = tp.places.find((p) => p.kind === 'take_profit');
  assert.ok(sell);
  assert.equal(sell.side, 'sell');
  assert.equal(sell.orderType, 'limit');
  assert.equal(sell.positionEffect, 'close');
  assert.equal(sell.qty, '10');
  assert.ok(Number(sell.limitPrice) > 0.45);

  const crashBook = makeQuoteBook([q('A_YES.POLYMARKET', 0.2, 0.22, now - 1000, 2)]);
  const stop = planOrders({
    now,
    account: { equity: '100000', cash: '99500' },
    positions: new Map([
      ['A_YES.POLYMARKET', { symbol: 'A_YES.POLYMARKET', qtyNum: 10, qtyText: '10', avgCost: 0.5, markPrice: 0.2 }],
    ]),
    openOrders: [],
    instrumentBook,
    quoteBook: crashBook,
    config,
  });
  const stopAction = stop.places.find((p) => p.kind === 'stop_loss');
  assert.ok(stopAction);
  assert.equal(stopAction.orderType, 'market');
  assert.equal(stopAction.side, 'sell');
  assert.equal(stopAction.qty, '10');
  assert.equal(stopAction.positionEffect, 'close');
});

test('planOrders blocks stop-loss/take-profit on disputed held contracts', () => {
  const now = Date.parse('2026-12-27T05:00:00Z');
  const config = baseConfig();
  const instrumentBook = makeBook({
    disputed: [
      inst({ symbol: 'B_YES.POLYMARKET', side: 'yes', name: 'B', status: 'disputed' }),
    ],
  });
  const quoteBook = makeQuoteBook([q('B_YES.POLYMARKET', 0.1, 0.12, now - 1000, 1)]);
  const plan = planOrders({
    now,
    account: { equity: '100000', cash: '99000' },
    positions: new Map([
      ['B_YES.POLYMARKET', { symbol: 'B_YES.POLYMARKET', qtyNum: 10, qtyText: '10', avgCost: 0.5, markPrice: 0.1 }],
    ]),
    openOrders: [
      {
        id: 'ord1',
        symbol: 'B_YES.POLYMARKET',
        asset_class: 'prediction',
        side: 'buy',
        client_order_id: `mf1.${COMMIT8}.2`,
        limit_price: '0.2',
        qty: '5',
        filled_qty: '0',
        accepted_at: new Date(now - 100000).toISOString(),
      },
    ],
    instrumentBook,
    quoteBook,
    config,
  });
  assert.equal(plan.places.length, 0);
  assert.equal(plan.cancels.some((c) => c.orderId === 'ord1'), true);
});

test('planOrders taker entry only when edge clears conservative fees', () => {
  const now = Date.parse('2026-12-27T05:00:00Z');
  const config = baseConfig({ makerEdge: 0.01, takerEdge: 0.02 });
  const instrumentBook = makeBook({
    open: [inst({ symbol: 'A_YES.POLYMARKET', side: 'yes', name: 'A' })],
  });
  const history = [];
  for (let i = 0; i < 10; i += 1) {
    history.push(q('A_YES.POLYMARKET', 0.7, 0.72, now - 60000 + i * 1000, i + 1));
  }
  history.push(q('A_YES.POLYMARKET', 0.4, 0.41, now - 1000, 100));
  const quoteBook = makeQuoteBook(history);
  const plan = planOrders({
    now,
    account: { equity: '100000', cash: '100000' },
    positions: new Map(),
    openOrders: [],
    instrumentBook,
    quoteBook,
    config,
  });
  const action = plan.places.find((p) => p.symbol === 'A_YES.POLYMARKET');
  assert.ok(action);
  assert.equal(action.kind, 'taker_value');
  assert.equal(action.orderType, 'limit');
  assert.ok(Number(action.limitPrice) >= 0.41 && Number(action.limitPrice) <= 0.411);
});

test('drawdown halt blocks new buys but not protective sells', () => {
  const now = Date.parse('2026-12-27T05:00:00Z');
  const config = baseConfig();
  const instrumentBook = makeBook({
    open: [
      inst({ symbol: 'A_YES.POLYMARKET', side: 'yes', name: 'A' }),
      inst({ symbol: 'C_YES.POLYMARKET', side: 'yes', name: 'C' }),
    ],
  });
  const quoteBook = makeQuoteBook([
    q('A_YES.POLYMARKET', 0.2, 0.22, now - 1000, 1),
    q('C_YES.POLYMARKET', 0.49, 0.51, now - 1000, 2),
  ]);
  const plan = planOrders({
    now,
    account: { equity: '100000', cash: '99500' },
    positions: new Map([
      ['A_YES.POLYMARKET', { symbol: 'A_YES.POLYMARKET', qtyNum: 10, qtyText: '10', avgCost: 0.5, markPrice: 0.2 }],
    ]),
    openOrders: [],
    instrumentBook,
    quoteBook,
    config,
    drawdownHalted: true,
  });
  assert.equal(plan.places.some((p) => p.side === 'buy'), false);
  assert.equal(plan.places.some((p) => p.kind === 'stop_loss'), true);
});

test('planOrders respects per-order/market/gross exposure limits', () => {
  const now = Date.parse('2026-12-27T05:00:00Z');
  const config = baseConfig({
    maxOrderFrac: 0.002,
    maxMarketFrac: 0.01,
    maxEventFrac: 0.02,
    maxGrossFrac: 0.01,
    maxNewOrdersPerCycle: 20,
    maxSymbols: 20,
  });
  const open = [];
  const quotes = [];
  for (let i = 0; i < 10; i += 1) {
    const s = `M${i}_YES.POLYMARKET`;
    open.push(inst({ symbol: s, side: 'yes', name: `M${i}`, event: `evt_${i}` }));
    quotes.push(q(s, 0.49, 0.51, now - 1000, i + 1));
  }
  const instrumentBook = makeBook({ open });
  const quoteBook = makeQuoteBook(quotes);
  const plan = planOrders({
    now,
    account: { equity: '100000', cash: '100000' },
    positions: new Map(),
    openOrders: [],
    instrumentBook,
    quoteBook,
    config,
  });
  assert.ok(plan.places.length >= 4);
  let total = 0;
  for (const p of plan.places) {
    assert.equal(p.side, 'buy');
    const notional = Number(p.qty) * Number(p.limitPrice);
    assert.ok(notional <= 100000 * config.maxOrderFrac + 1e-6);
    total += notional;
  }
  assert.ok(total <= 100000 * config.maxGrossFrac + 1e-6);
});

test('planBootstrapOrders picks diversified near-certain fresh markets', () => {
  const now = Date.parse('2026-12-27T05:00:00Z');
  const config = baseConfig();
  const instrumentBook = makeBook({
    open: [
      inst({ symbol: 'A_NO.POLYMARKET', side: 'no', name: 'A' }),
      inst({ symbol: 'B_NO.POLYMARKET', side: 'no', name: 'B' }),
      inst({ symbol: 'C_NO.POLYMARKET', side: 'no', name: 'C' }),
      inst({ symbol: 'D_NO.POLYMARKET', side: 'no', name: 'D' }),
      inst({ symbol: 'E_NO.POLYMARKET', side: 'no', name: 'E' }),
    ],
    disputed: [inst({ symbol: 'X_NO.POLYMARKET', side: 'no', name: 'X', status: 'disputed' })],
  });
  const quoteBook = makeQuoteBook([
    q('A_NO.POLYMARKET', 0.96, 0.965, now - 1000, 1),
    q('B_NO.POLYMARKET', 0.97, 0.975, now - 1000, 2),
    q('C_NO.POLYMARKET', 0.5, 0.51, now - 1000, 3),
    q('D_NO.POLYMARKET', 0.9, 0.91, now - 200000, 4),
    q('E_NO.POLYMARKET', 0.98, 0.99, now - 1000, 5),
    q('X_NO.POLYMARKET', 0.99, 0.995, now - 1000, 6),
  ]);
  const actions = planBootstrapOrders({
    now,
    account: { equity: '100000', cash: '100000' },
    instrumentBook,
    quoteBook,
    positions: new Map(),
    openOrders: [],
    config,
    needed: 2,
  });
  assert.equal(actions.length, 2);
  assert.deepEqual(actions.map((a) => a.symbol), ['E_NO.POLYMARKET', 'B_NO.POLYMARKET']);
  for (const action of actions) {
    assert.equal(action.orderType, 'market');
    assert.equal(action.side, 'buy');
    assert.equal(action.qty, '5.00');
    assert.ok(Number(action.qty) * 0.99 < 100000 * 0.25);
  }
});
