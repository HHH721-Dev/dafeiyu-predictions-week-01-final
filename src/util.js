// Small numeric and formatting helpers shared by the market and strategy layers.

export function clamp(value, lo, hi) {
  return Math.min(hi, Math.max(lo, value));
}

export function decimalPlaces(value) {
  const text = String(value);
  if (!text.includes('.')) return 0;
  return text.split('.')[1].length;
}

export function floorToStep(value, step) {
  if (!(step > 0) || !Number.isFinite(value)) return 0;
  const places = Math.max(decimalPlaces(value), decimalPlaces(step));
  const scale = 10 ** places;
  const stepUnits = Math.round(step * scale);
  const valueUnits = Math.round(value * scale);
  if (stepUnits <= 0) return 0;
  return (Math.floor(valueUnits / stepUnits + 1e-9) * stepUnits) / scale;
}

export function roundToTick(value, tick, mode = 'floor') {
  if (!(tick > 0) || !Number.isFinite(value)) return 0;
  const places = Math.max(decimalPlaces(tick), decimalPlaces(value));
  const scale = 10 ** places;
  const tickUnits = Math.round(tick * scale);
  const valueUnits = value * scale;
  if (tickUnits <= 0) return 0;
  let q;
  if (mode === 'floor') q = Math.floor(valueUnits / tickUnits + 1e-9);
  else if (mode === 'ceil') q = Math.ceil(valueUnits / tickUnits - 1e-9);
  else q = Math.round(valueUnits / tickUnits);
  return Number(((q * tickUnits) / scale).toFixed(places));
}

export function formatTickPrice(value, tick) {
  const rounded = roundToTick(value, tick, 'floor');
  return rounded.toFixed(decimalPlaces(tick));
}

export function maxPriceForTick(tick) {
  if (!(tick > 0)) return 0.999;
  return roundToTick(1 - tick, tick, 'floor');
}

export function minPriceForTick(tick) {
  return roundToTick(tick, tick, 'ceil');
}

export function formatStepQty(value, step) {
  const floored = floorToStep(value, step);
  const places = decimalPlaces(step);
  return floored.toFixed(places);
}

export function toNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', done);
      resolve();
    }
    signal?.addEventListener?.('abort', done, { once: true });
  });
}

export function errorSummary(err) {
  if (!err) return 'unknown error';
  const code = err.code ? `${err.code}: ` : '';
  const status = err.status ? `HTTP ${err.status} ` : '';
  const message = err.message ?? String(err);
  return `${status}${code}${message}`.slice(0, 500);
}
