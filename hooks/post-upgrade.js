#!/usr/bin/env node
// Keeps the template session-start shard declarations and hooks in place across upgrades, and on zylos-core 1.x the
// Dashboard API key.
import { installShards } from './lib/shards.js';
import { provisionDashboardKey } from './lib/dashboard-key.js';
import { resolveDataDir } from '../src/config.js';
import { defaultZylosDir } from '../src/shards.js';
import { detectBuiltinMarket, refusalLines } from '../src/builtin.js';

// An Agent that already runs this client keeps it across the upgrade; the operator is only told to switch over.
const builtin = detectBuiltinMarket(defaultZylosDir(process.env));
if (builtin.builtin) {
  for (const line of ['notice:', ...refusalLines(builtin, { refused: false })]) console.error(`[om-marketplace-client] ${line}`);
}

installShards();
await provisionDashboardKey({ dataDir: resolveDataDir(process.env) });
process.exit(0);
