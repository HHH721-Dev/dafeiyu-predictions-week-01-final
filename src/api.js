// Minimal predicted.gg HTTP client using only Node's built-in fetch.
// The API key is read from config and only ever sent in the Authorization header.

import { sleep } from './util.js';

export class ApiError extends Error {
  constructor(message, { status = 0, code = '', details = null, retryable = false } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.retryable = retryable;
  }
}

function retryDelayMs(res, attempt, baseMs) {
  const header = res?.headers?.get?.('retry-after');
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(30000, seconds * 1000);
    const date = Date.parse(header);
    if (Number.isFinite(date)) return Math.min(30000, Math.max(0, date - Date.now()));
  }
  return Math.min(8000, baseMs * 2 ** attempt);
}

export class PredictedApi {
  constructor({ baseUrl, apiKey, fetchImpl = globalThis.fetch, retryBaseMs = 300 }) {
    if (typeof fetchImpl !== 'function') throw new Error('fetch is unavailable');
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.apiKey = apiKey;
    this.fetchImpl = fetchImpl;
    this.retryBaseMs = retryBaseMs;
  }

  async request(path, { method = 'GET', body, retries = 3, okStatuses = [], signal } = {}) {
    const url = `${this.baseUrl}${path}`;
    const headers = {
      accept: 'application/json',
      authorization: `Bearer ${this.apiKey}`,
    };
    let payload;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }

    let lastError = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      let res;
      try {
        res = await this.fetchImpl(url, { method, headers, body: payload, signal });
      } catch (err) {
        lastError = new ApiError(`network error: ${err?.message ?? err}`, { retryable: true });
        if (attempt < retries) {
          await sleep(Math.min(8000, this.retryBaseMs * 2 ** attempt), signal);
          continue;
        }
        throw lastError;
      }

      const text = await res.text();
      let doc = null;
      if (text) {
        try {
          doc = JSON.parse(text);
        } catch {
          doc = null;
        }
      }
      if (res.ok || okStatuses.includes(res.status)) return doc;

      const retryable =
        res.status === 429 || res.status === 503 || res.status === 500 || res.status === 502 ||
        res.status === 504;
      lastError = new ApiError(
        doc?.message ?? (text.slice(0, 240) || `HTTP ${res.status}`),
        {
          status: res.status,
          code: doc?.code ?? '',
          details: doc?.details ?? null,
          retryable,
        },
      );
      if (retryable && attempt < retries) {
        await sleep(retryDelayMs(res, attempt, this.retryBaseMs), signal);
        continue;
      }
      throw lastError;
    }
    throw lastError ?? new ApiError('request failed');
  }

  async getInstruments(resolutionStatus = 'open') {
    const items = [];
    let cursor = '';
    for (let page = 0; page < 20; page += 1) {
      const query = new URLSearchParams({
        asset_class: 'prediction',
        resolution_status: resolutionStatus,
        limit: '500',
      });
      if (cursor) query.set('cursor', cursor);
      const doc = await this.request(`/v1/instruments?${query.toString()}`);
      const pageItems = Array.isArray(doc?.items) ? doc.items : [];
      items.push(...pageItems);
      if (!doc?.has_more || !doc?.next_cursor || pageItems.length === 0) break;
      cursor = String(doc.next_cursor);
    }
    return items;
  }

  async getAccount() {
    return this.request('/v1/account');
  }

  async getPositions() {
    const doc = await this.request('/v1/positions');
    return Array.isArray(doc?.items) ? doc.items : [];
  }

  async getOpenOrders(limit = 200) {
    const query = new URLSearchParams({ status: 'open', limit: String(limit) });
    const doc = await this.request(`/v1/orders?${query.toString()}`);
    return Array.isArray(doc?.items) ? doc.items : [];
  }

  async getFills(limit = 500) {
    const query = new URLSearchParams({ limit: String(limit) });
    const doc = await this.request(`/v1/fills?${query.toString()}`);
    return Array.isArray(doc?.items) ? doc.items : [];
  }

  async getFeed({ before, after, limit = 200 } = {}) {
    const query = new URLSearchParams({ class: 'prediction', limit: String(limit) });
    if (before !== undefined && before !== null) query.set('before', String(before));
    if (after !== undefined && after !== null) query.set('after', String(after));
    const doc = await this.request(`/v1/feed?${query.toString()}`);
    return {
      items: Array.isArray(doc?.items) ? doc.items : [],
      has_more: Boolean(doc?.has_more),
      next_cursor: doc?.next_cursor ?? null,
    };
  }

  async postOrder(orderRequest) {
    return this.request('/v1/orders', {
      method: 'POST',
      body: orderRequest,
      retries: 3,
    });
  }

  async cancelOrder(orderId) {
    return this.request(`/v1/orders/${encodeURIComponent(orderId)}`, {
      method: 'DELETE',
      retries: 2,
      okStatuses: [404, 409],
    });
  }
}
