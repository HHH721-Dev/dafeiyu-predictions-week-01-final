import test from 'node:test';
import assert from 'node:assert/strict';
import { PredictedApi } from '../src/api.js';

test('PredictedApi retries 429 with Retry-After and keeps the same idempotent order body', async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
    if (calls.length === 1) {
      return new Response(JSON.stringify({ code: 'rate_limited', message: 'slow down' }), {
        status: 429,
        headers: { 'retry-after': '0' },
      });
    }
    return new Response(JSON.stringify({ order: { id: 'ord_1', status: 'accepted' } }), {
      status: 202,
      headers: { 'content-type': 'application/json' },
    });
  };
  const api = new PredictedApi({
    baseUrl: 'https://api.example.test/',
    apiKey: 'unit-test-key',
    fetchImpl: fakeFetch,
    retryBaseMs: 1,
  });
  const body = {
    client_order_id: 'mf1.a1b2c3d4.123',
    symbol: 'A_YES.POLYMARKET',
    asset_class: 'prediction',
    side: 'buy',
    type: 'limit',
    qty: '5.00',
    limit_price: '0.500',
    time_in_force: 'gtc',
  };
  const out = await api.postOrder(body);
  assert.equal(out.order.id, 'ord_1');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].body, calls[1].body);
  assert.equal(calls[0].url, 'https://api.example.test/v1/orders');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.authorization, 'Bearer unit-test-key');
});

test('PredictedApi treats cancel 404/409 as already final', async () => {
  const fakeFetch = async () => new Response(JSON.stringify({ code: 'not_found' }), { status: 404 });
  const api = new PredictedApi({
    baseUrl: 'https://api.example.test',
    apiKey: 'unit-test-key',
    fetchImpl: fakeFetch,
    retryBaseMs: 1,
  });
  const out = await api.cancelOrder('ord_missing');
  assert.equal(out.code, 'not_found');
});
