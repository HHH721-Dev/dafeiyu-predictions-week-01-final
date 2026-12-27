import test from 'node:test';
import assert from 'node:assert/strict';
import { QuoteBook } from '../src/market.js';
import { pollQuotes, runLiveBot, seedQuoteHistory } from '../src/bot.js';

const COMMIT8 = 'a1b2c3d4';

function inst(symbol, side, name, extra = {}) {
  return {
    symbol,
    asset_class: 'prediction',
    instrument_type: 'binary',
    name,
    event_id: extra.event_id ?? `evt_${name}`,
    venue: 'POLYMARKET',
    outcome_side: side,
    status: 'active',
    tradable: true,
    close_only: false,
    resolution_status: extra.resolution_status ?? 'open',
    price_increment: '0.001',
    qty_increment: '0.01',
    min_qty: '5',
  };
}

function feedEvent(seq, symbol, side, bid, ask, iso, revealed = true) {
  return {
    seq,
    revealed,
    visible_at: iso,
    payload: {
      type: 'order.filled',
      instrument: {
        asset_class: 'prediction',
        event_id: 'evt_feed',
        outcome_side: side,
        symbol,
        venue: 'POLYMARKET',
      },
      fill: {
        qty: '5',
        price: String(ask),
        quote: {
          bid: String(bid),
          ask: String(ask),
          bid_size: '100',
          ask_size: '100',
          source: 'polymarket',
          receive_time: iso,
          source_time: iso,
        },
      },
    },
  };
}

class FakeApi {
  constructor() {
    this.posts = [];
    this.cancels = [];
    this.feedCalls = 0;
    const now = Date.now();
    this.feedItems = [
      feedEvent(101, 'A_NO.POLYMARKET', 'no', 0.965, 0.97, new Date(now - 3000).toISOString()),
      feedEvent(102, 'B_NO.POLYMARKET', 'no', 0.955, 0.96, new Date(now - 2000).toISOString()),
      feedEvent(103, 'A_YES.POLYMARKET', 'yes', 0.02, 0.03, new Date(now - 1000).toISOString()),
    ];
  }

  async getInstruments(status) {
    const base = [
      inst('A_NO.POLYMARKET', 'no', 'Market A'),
      inst('A_YES.POLYMARKET', 'yes', 'Market A'),
      inst('B_NO.POLYMARKET', 'no', 'Market B'),
      inst('B_YES.POLYMARKET', 'yes', 'Market B'),
      inst('C_NO.POLYMARKET', 'no', 'Market C'),
      inst('C_YES.POLYMARKET', 'yes', 'Market C'),
    ];
    if (status === 'open') return base;
    if (status === 'disputed') {
      return [inst('C_NO.POLYMARKET', 'no', 'Market C', { resolution_status: 'disputed' })];
    }
    return [];
  }

  async getAccount() {
    return { equity: '100000', cash: '100000', buying_power: '100000' };
  }

  async getPositions() {
    return [];
  }

  async getOpenOrders() {
    return [];
  }

  async getFills() {
    return [];
  }

  async getFeed() {
    this.feedCalls += 1;
    return { items: this.feedItems, has_more: false, next_cursor: null };
  }

  async postOrder(body) {
    this.posts.push(body);
    return { order: { id: `ord_${this.posts.length}`, status: 'accepted' }, receipt: {} };
  }

  async cancelOrder(id) {
    this.cancels.push(id);
    return { status: 'cancel_requested' };
  }
}

test('quote seeding and polling deduplicate, skip hidden events, and reveal them later', async () => {
  const api = new FakeApi();
  const quoteBook = new QuoteBook();
  const seen = new Set();
  const config = { seedPages: 1, seedLimit: 500, feedLimit: 200 };
  const seeded = await seedQuoteHistory({ api, quoteBook, seenSeqs: seen, config });
  assert.ok(seeded >= 3);
  assert.equal(quoteBook.series.size, 3);
  assert.equal(await pollQuotes({ api, quoteBook, seenSeqs: seen, config }), 0);

  // A hidden event is not marked seen; it is ingested when revealed later.
  api.feedItems = [
    feedEvent(201, 'D_NO.POLYMARKET', 'no', 0.9, 0.91, '2026-12-27T05:00:00Z', false),
    feedEvent(202, 'E_NO.POLYMARKET', 'no', 0.8, 0.81, '2026-12-27T05:00:01Z', true),
  ];
  assert.equal(await pollQuotes({ api, quoteBook, seenSeqs: seen, config }), 1);
  assert.equal(seen.has(201), false);
  assert.equal(quoteBook.latest('D_NO.POLYMARKET'), null);
  api.feedItems = [
    feedEvent(201, 'D_NO.POLYMARKET', 'no', 0.9, 0.91, '2026-12-27T05:00:00Z', true),
    feedEvent(202, 'E_NO.POLYMARKET', 'no', 0.8, 0.81, '2026-12-27T05:00:01Z', true),
  ];
  assert.equal(await pollQuotes({ api, quoteBook, seenSeqs: seen, config }), 1);
  assert.equal(quoteBook.latest('D_NO.POLYMARKET').ask, 0.91);
});

test('runLiveBot dry-run seeds quotes and plans bootstrap without any writes', async () => {
  const api = new FakeApi();
  const logs = [];
  const result = await runLiveBot(
    {
      CT_API_KEY: 'unit-test-key',
      RACE_COMMIT8: COMMIT8,
      BOT_DRY_RUN: '1',
      BOT_MAX_CYCLES: '1',
      BOT_SEED_PAGES: '1',
      BOT_FEED_LIMIT: '20',
      BOT_POLL_MS: '1000',
    },
    { api, log: (...args) => logs.push(args.join(' ')), installSignalHandlers: false },
  );
  assert.equal(result.cycles, 1);
  assert.equal(api.posts.length, 0);
  assert.equal(api.cancels.length, 0);
  assert.equal(logs.some((line) => line.includes('dry-run bootstrap BUY')), true);
});

test('runLiveBot with bootstrap disabled dry-runs strategy entries', async () => {
  const api = new FakeApi();
  const logs = [];
  const result = await runLiveBot(
    {
      CT_API_KEY: 'unit-test-key',
      RACE_COMMIT8: COMMIT8,
      BOT_DRY_RUN: '1',
      BOT_BOOTSTRAP_ENABLED: '0',
      BOT_MAX_CYCLES: '1',
      BOT_SEED_PAGES: '1',
      BOT_FEED_LIMIT: '20',
      BOT_POLL_MS: '1000',
    },
    { api, log: (...args) => logs.push(args.join(' ')), installSignalHandlers: false },
  );
  assert.equal(result.cycles, 1);
  assert.equal(api.posts.length, 0);
  assert.equal(logs.some((line) => line.includes('dry-run maker_entry')), true);
  assert.equal(api.cancels.length, 0);
});

test('runLiveBot executes only prediction-tagged bootstrap orders with monotonic ids', async () => {
  const api = new FakeApi();
  const logs = [];
  const result = await runLiveBot(
    {
      CT_API_KEY: 'unit-test-key',
      RACE_COMMIT8: COMMIT8,
      BOT_MAX_CYCLES: '1',
      BOT_SEED_PAGES: '1',
      BOT_FEED_LIMIT: '20',
      BOT_POLL_MS: '1000',
      BOT_BOOTSTRAP_MAX_ORDERS_PER_CYCLE: '2',
    },
    { api, log: (...args) => logs.push(args.join(' ')), installSignalHandlers: false },
  );
  assert.equal(result.cycles, 1);
  assert.equal(api.posts.length, 2);
  const ids = [];
  for (const body of api.posts) {
    assert.equal(body.asset_class, 'prediction');
    assert.match(body.symbol, /^[A-Z0-9_]+_(YES|NO)\.[A-Z0-9_]+$/);
    assert.match(body.client_order_id, /^mf1\.a1b2c3d4\.\d+$/);
    ids.push(BigInt(body.client_order_id.split('.').at(-1)));
    assert.equal(body.type, 'market');
    assert.equal(body.side, 'buy');
    assert.equal(body.qty, '5.00');
  }
  assert.ok(ids[1] > ids[0]);
  assert.equal(api.cancels.length, 0);
});
