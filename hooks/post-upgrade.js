#!/usr/bin/env node
// Keeps the template session-start shard declarations and hooks in place across upgrades, and on zylos-core 1.x the
// Dashboard API key.
import { installShards } from './lib/shards.js';
import { provisionDashboardKey } from './lib/dashboard-key.js';
import { resolveDataDir } from '../src/config.js';

installShards();
await provisionDashboardKey({ dataDir: resolveDataDir(process.env) });
process.exit(0);
