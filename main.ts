// Single root entrypoint for predicted-predictions-week-01.
// No arguments: offline make.fun sandbox program; copy PREDICTED.json verbatim
// from the repository root (/bot, or MAKEFUN_BOT_DIR) to /output (or
// MAKEFUN_OUTPUT_DIR). With "trade" or "bot": start the live 24/7 bot.
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { runLiveBot } from './src/bot.js';

const command = process.argv[2] ?? '';

if (command === 'trade' || command === 'bot') {
  await runLiveBot();
} else {
  const botDir = (process.env.MAKEFUN_BOT_DIR ?? '/bot').trim() || '/bot';
  const outputDir = (process.env.MAKEFUN_OUTPUT_DIR ?? '/output').trim() || '/output';
  mkdirSync(outputDir, { recursive: true });
  try {
    copyFileSync(join(botDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
  } catch (err) {
    console.error(`PREDICTED.json could not be copied from ${botDir}: ${(err as Error).message}`);
    process.exit(1);
  }
}
