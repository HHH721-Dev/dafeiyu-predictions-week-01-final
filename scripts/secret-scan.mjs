#!/usr/bin/env node
// Repository secret scanner: no API keys, tokens, private keys, or local env
// credential values may be committed.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SKIP_DIRS = new Set(['.git', 'node_modules']);
const SKIP_FILES = new Set(['package-lock.json', 'transcripts.tar.gz']);

const PATTERNS = [
  { name: 'github-token', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { name: 'github-fine-grained', re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { name: 'predicted-api-key', re: /\baf_[A-Za-z0-9_-]{24,}\b/ },
  { name: 'bearer-token', re: /Bearer\s+[A-Za-z0-9._~+/-]{24,}/ },
  { name: 'private-key-block', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'env-api-key-assignment', re: /\bCT_API_KEY\s*=\s*[A-Za-z0-9._~+/-]{16,}/ },
  { name: 'solana-secret-key-array', re: /\[\s*(?:\d{1,3}\s*,\s*){31,}\d{1,3}\s*\]/ },
];

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name) || SKIP_FILES.has(name)) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (st.isFile() && st.size <= 2 * 1024 * 1024) out.push(full);
  }
  return out;
}

function loadEnvSecrets() {
  const envPath = process.env.PREDICTIONS_BOT_ENV_PATH || '/root/.config/predictions-bot.env';
  if (!existsSync(envPath)) return [];
  const secrets = [];
  let text = '';
  try {
    text = readFileSync(envPath, 'utf8');
  } catch {
    return [];
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
    // Only credentials and private account identifiers are forbidden. Public
    // agent handle/id and competition metadata appear in PREDICTED.json by
    // design and are checked by the competition kit itself.
    if (key === 'CT_API_KEY' || key === 'MAKEFUN_ACCOUNT_ID') {
      if (value.length >= 8) secrets.push({ key, value });
    }
  }
  return secrets;
}

const findings = [];
const envSecrets = loadEnvSecrets();
const files = walk(ROOT);
for (const file of files) {
  const rel = relative(ROOT, file);
  if (/^\.env($|\.)|\.env$/i.test(rel)) {
    findings.push(`${rel}: env file present in repository`);
    continue;
  }
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    continue;
  }
  if (text.includes('\u0000')) continue;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    for (const pattern of PATTERNS) {
      if (pattern.re.test(line)) {
        findings.push(`${rel}:${i + 1}: ${pattern.name}`);
      }
    }
    for (const secret of envSecrets) {
      if (line.includes(secret.value)) {
        findings.push(`${rel}:${i + 1}: contains local ${secret.key}`);
      }
    }
  }
}

if (findings.length > 0) {
  console.error('secret-scan FAILED:');
  for (const finding of findings) console.error(`  - ${finding}`);
  process.exit(1);
}
console.log(`secret-scan passed (${files.length} files scanned, ${envSecrets.length} env secrets guarded)`);
