#!/usr/bin/env node
// Writes config.json from COCO_* env vars, filling missing ones from the openmax component config; prompts for what is
// still missing only when stdin is a TTY. Then declares the template session-start shards and, on zylos-core 1.x, sets
// up the Dashboard API key. Refuses first, before anything is written, when the openmax component already carries the
// built-in Market client (cws-marketplace#166).
import { runInstall } from './lib/install.js';
import { installShards } from './lib/shards.js';
import { provisionDashboardKey } from './lib/dashboard-key.js';
import { EXIT_CONFIG, resolveDataDir } from '../src/config.js';
import { defaultZylosDir } from '../src/shards.js';
import { detectBuiltinMarket, refusalLines } from '../src/builtin.js';

const builtin = detectBuiltinMarket(defaultZylosDir(process.env));
if (builtin.builtin) {
  for (const line of refusalLines(builtin)) console.error(`[om-marketplace-client] ${line}`);
  process.exit(EXIT_CONFIG);
}

const code = await runInstall({
  env: process.env,
  isTTY: process.stdin.isTTY === true && process.stdout.isTTY === true,
  dataDir: resolveDataDir(process.env),
});
installShards();
await provisionDashboardKey({ dataDir: resolveDataDir(process.env) });
process.exit(code);
