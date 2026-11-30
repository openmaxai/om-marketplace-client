import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpHome } from './helpers.js';
import { sessionMode, usesSessionGroups, zylosConfigFile } from '../src/zylos-mode.js';

const zylosWith = (content) => {
  const z = tmpHome();
  if (content !== undefined) {
    fs.mkdirSync(path.join(z, '.zylos'), { recursive: true });
    fs.writeFileSync(zylosConfigFile(z), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return z;
};

test('no session_mode key is the legacy path; single and multi are the 1.x modes', () => {
  assert.equal(sessionMode(zylosWith({ runtime: 'claude' })), 'legacy');
  assert.equal(sessionMode(zylosWith({ runtime: 'codex', session_mode: 'single' })), 'single');
  assert.equal(sessionMode(zylosWith({ session_mode: 'multi' })), 'multi');
});

test('a missing config file is the legacy path', () => {
  assert.equal(sessionMode(zylosWith()), 'legacy');
});

test('an unreadable config file or an unknown session_mode value gives null', () => {
  assert.equal(sessionMode(zylosWith('{not json')), null);
  assert.equal(sessionMode(zylosWith('[]')), null);
  assert.equal(sessionMode(zylosWith('null')), null);
  for (const v of ['unreadable', 'Multi', '', null, 1, {}]) assert.equal(sessionMode(zylosWith({ session_mode: v })), null, JSON.stringify(v));
  const dir = zylosWith();
  fs.mkdirSync(zylosConfigFile(dir), { recursive: true });
  assert.equal(sessionMode(dir), null, 'a directory in place of the file');
});

test('usesSessionGroups is true only for the 1.x modes', () => {
  assert.deepEqual(['legacy', 'single', 'multi', null].map(usesSessionGroups), [false, true, true, false]);
});
