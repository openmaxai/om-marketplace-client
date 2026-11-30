#!/usr/bin/env node
// Writes config.json from COCO_* env vars, filling missing ones from the openmax component config; prompts for what is
// still missing only when stdin is a TTY. Then declares the template session-start shards and, on zylos-core 1.x, sets
// up the Dashboard API key.
import { runInstall } from './lib/install.js';
import { installShards } from './lib/shards.js';
import { provisionDashboardKey } from './lib/dashboard-key.js';
import { resolveDataDir } from '../src/config.js';

const code = await runInstall({
  env: process.env,
  isTTY: process.stdin.isTTY === true && process.stdout.isTTY === true,
  dataDir: resolveDataDir(process.env),
});
installShards();
await provisionDashboardKey({ dataDir: resolveDataDir(process.env) });
process.exit(code);
