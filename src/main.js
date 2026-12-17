#!/usr/bin/env node
// Checks for openmax's running built-in Market client before anything else is loaded, so a yielding process exits
// within milliseconds of pm2 marking it online (cws-marketplace#166); the rest of the client is imported only after.
import { resolveDataDir, EXIT_CONFIG } from './config.js';
import { defaultZylosDir } from './shards.js';
import { yieldToBuiltin } from './builtin.js';

const flush = (stream) => new Promise((resolve) => stream.write('', resolve));

const yielded = yieldToBuiltin({ dataDir: resolveDataDir(process.env), zylosDir: defaultZylosDir(process.env) });
let code;
if (yielded) {
  for (const line of yielded) process.stderr.write(`${new Date().toISOString()} [error] ${line}\n`);
  // EX_CONFIG: pm2 stops the app instead of restarting it.
  code = EXIT_CONFIG;
} else {
  const { main } = await import('./app.js');
  code = await main();
}
// Exit explicitly: a supervisor's IPC channel (pm2) keeps the event loop alive, so exitCode alone never ends the process.
await Promise.all([flush(process.stdout), flush(process.stderr)]);
process.exit(code);
