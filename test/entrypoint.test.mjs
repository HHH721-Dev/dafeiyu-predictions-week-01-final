import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

test('root has exactly one supported entrypoint and PREDICTED.json is valid', () => {
  assert.equal(existsSync(join(ROOT, 'main.ts')), true);
  assert.equal(existsSync(join(ROOT, 'main.py')), false);
  const bind = JSON.parse(readFileSync(join(ROOT, 'PREDICTED.json'), 'utf8'));
  assert.equal(typeof bind.handle, 'string');
  assert.match(bind.handle, /^[a-z0-9][a-z0-9-]{1,39}$/);
  assert.match(bind.order.client_order_id, /^mf1:[a-z2-7]{40}$/);
  assert.equal(bind.receipt.signature.length > 20, true);
});

test('sandbox boundary copies PREDICTED.json byte-identically, twice', () => {
  const work = mkdtempSync(join(tmpdir(), 'pred-entry-'));
  const botDir = join(work, 'bot');
  const outDir = join(work, 'out');
  mkdirSync(botDir, { recursive: true });
  const payload = readFileSync(join(ROOT, 'PREDICTED.json'));
  writeFileSync(join(botDir, 'PREDICTED.json'), payload);
  try {
    for (let run = 0; run < 2; run += 1) {
      const res = spawnSync(process.execPath, ['main.ts'], {
        cwd: ROOT,
        env: {
          ...process.env,
          MAKEFUN_BOT_DIR: botDir,
          MAKEFUN_OUTPUT_DIR: outDir,
          RACE_COMMIT8: '',
        },
        encoding: 'utf8',
      });
      assert.equal(res.status, 0, res.stderr);
      const copied = readFileSync(join(outDir, 'PREDICTED.json'));
      assert.equal(Buffer.compare(copied, payload), 0);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
