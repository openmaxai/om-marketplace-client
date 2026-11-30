import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLogger, redact } from '../src/logger.js';

test('Dashboard API keys and session tokens never reach the log', () => {
  const lines = [];
  const sink = { log: (l) => lines.push(l), error: (l) => lines.push(l) };
  const logger = createLogger('debug', sink);
  logger.info('key zylos_ak_AbC123-_x and token zylos_st_Zz9 in one line');
  logger.warn('Authorization: Bearer zylos_st_secretvalue');
  assert.match(lines[0], /key zylos_ak_\[redacted\] and token zylos_st_\[redacted\] in one line$/);
  assert.match(lines[1], /Bearer zylos_st_\[redacted\]$/);
  assert.ok(lines.every((l) => !/secretvalue|AbC123|Zz9/.test(l)));
  assert.equal(redact('plain zylos_ak_ text'), 'plain zylos_ak_ text');
});

test('the level filter still applies', () => {
  const lines = [];
  const logger = createLogger('warn', { log: (l) => lines.push(l), error: (l) => lines.push(l) });
  logger.info('x');
  logger.error('y');
  assert.equal(lines.length, 1);
  assert.match(lines[0], /\[error\] y$/);
});
