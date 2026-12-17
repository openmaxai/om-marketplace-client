import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT, VALID_ENV, delay, runHook, tmpHome } from './helpers.js';
import { EXIT_CONFIG, writeConfig } from '../src/config.js';
import { processStartId, setLockHooks } from '../src/state.js';
import { CLIENT_VERSION } from '../src/version.js';
import {
  YIELD_FILE, builtinDataDir, builtinRunning, clearYieldMarker, detectBuiltinMarket, embedsMarket, openmaxSkillDir, versionCore, writeYieldMarker,
} from '../src/builtin.js';

// A fake zylos dir with an installed openmax skill: version in package.json (or SKILL.md), with or without src/market.
function zylosWith({ version = null, skillMdVersion = null, module = false } = {}) {
  const zylos = path.join(tmpHome(), 'zylos');
  const skill = openmaxSkillDir(zylos);
  fs.mkdirSync(skill, { recursive: true });
  if (version) fs.writeFileSync(path.join(skill, 'package.json'), JSON.stringify({ name: 'zylos-openmax', version }));
  if (skillMdVersion) fs.writeFileSync(path.join(skill, 'SKILL.md'), `---\nname: openmax\nversion: ${skillMdVersion}\n---\n# openmax\n`);
  if (module) {
    fs.mkdirSync(path.join(skill, 'src', 'market'), { recursive: true });
    fs.writeFileSync(path.join(skill, 'src', 'market', 'main.js'), '');
  }
  return zylos;
}

// Makes the built-in module's state lock look held by a live process (this test process, as the child sees it).
function holdBuiltinLock(zylos, { pid = process.pid, start = processStartId(process.pid) } = {}) {
  const dir = path.join(builtinDataDir(zylos), 'state');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'lock'), JSON.stringify({ pid, start, kind: 'embedded', nonce: '00' }));
}

const hookEnv = (zylos, dataDir) => ({ PATH: process.env.PATH, HOME: path.dirname(zylos), ZYLOS_DIR: zylos, OM_MARKETPLACE_CLIENT_HOME: dataDir });

test('openmax versions from 2.41.0 on, its prereleases included, carry the built-in market module', () => {
  assert.deepEqual(versionCore('2.41.0-beta.3'), [2, 41, 0]);
  assert.deepEqual(versionCore('v3.0.1'), [3, 0, 1]);
  for (const v of ['2.41.0', '2.41.0-beta.1', '2.41.1', '2.42.0', '3.0.0', 'v2.41.0']) assert.equal(embedsMarket(v), true, v);
  for (const v of ['2.40.3', '2.40.99', '1.99.0', '0.1.0', null, '', 'latest', '2.41']) assert.equal(embedsMarket(v), false, String(v));
});

test('detection: no openmax, or one older than 2.41.0 without src/market, is not built-in', () => {
  const none = path.join(tmpHome(), 'zylos');
  assert.deepEqual(detectBuiltinMarket(none), { builtin: false, skillDir: openmaxSkillDir(none), version: null, signals: [] });
  const old = detectBuiltinMarket(zylosWith({ version: '2.40.3' }));
  assert.equal(old.builtin, false);
  assert.equal(old.version, '2.40.3');
});

test('detection: the module entry file or a 2.41.0+ version is each enough', () => {
  assert.deepEqual(detectBuiltinMarket(zylosWith({ version: '2.42.0', module: true })).signals, ['module_entry', 'openmax_version']);
  assert.deepEqual(detectBuiltinMarket(zylosWith({ version: '2.41.0-beta.2', module: true })).signals, ['module_entry', 'openmax_version']);
  assert.deepEqual(detectBuiltinMarket(zylosWith({ module: true })).signals, ['module_entry']);
  const moved = detectBuiltinMarket(zylosWith({ version: '2.50.0' }));
  assert.deepEqual([moved.builtin, moved.signals], [true, ['openmax_version']]);
  const fromSkillMd = detectBuiltinMarket(zylosWith({ skillMdVersion: '2.41.0' }));
  assert.deepEqual([fromSkillMd.builtin, fromSkillMd.version], [true, '2.41.0']);
});

test('post-install refuses on an Agent whose openmax has the built-in market module and writes nothing', () => {
  const zylos = zylosWith({ version: '2.42.0', module: true });
  const dataDir = path.join(tmpHome(), 'data', 'om-marketplace-client');
  const r = runHook('post-install.js', { env: { ...hookEnv(zylos, dataDir), ...VALID_ENV } });
  assert.equal(r.status, EXIT_CONFIG, r.stderr);
  assert.match(r.stderr, /INSTALL REFUSED: om-marketplace-client was NOT installed for use, even if zylos reports it as installed/);
  assert.match(r.stderr, /built into OpenMax: openmax 2\.42\.0/);
  assert.match(r.stderr, /its service will not run/);
  assert.match(r.stderr, /zylos remove om-marketplace-client/);
  assert.equal(fs.existsSync(dataDir), false, 'no data dir or config.json');
  assert.equal(fs.existsSync(path.join(zylos, '.zylos')), false, 'no shard declarations');
});

test('post-install still installs next to an openmax older than 2.41.0', () => {
  const zylos = zylosWith({ version: '2.40.3' });
  const dataDir = path.join(tmpHome(), 'data', 'om-marketplace-client');
  const r = runHook('post-install.js', { env: { ...hookEnv(zylos, dataDir), ...VALID_ENV } });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /INSTALL REFUSED/);
  assert.ok(fs.existsSync(path.join(dataDir, 'config.json')));
});

test('post-upgrade only warns on an Agent with the built-in module and keeps the client', () => {
  const zylos = zylosWith({ version: '2.41.0', module: true });
  const dataDir = path.join(tmpHome(), 'data', 'om-marketplace-client');
  writeConfig(VALID_ENV, dataDir);
  const r = runHook('post-upgrade.js', { env: hookEnv(zylos, dataDir) });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /notice:/);
  assert.match(r.stderr, /keeps running until it is removed/);
  assert.ok(fs.existsSync(path.join(dataDir, 'config.json')));
});

test('the built-in module counts as running only while a live process holds its state lock', (t) => {
  setLockHooks({ startId: () => 'boot-a:1000' });
  t.after(() => setLockHooks({ startId: (pid) => processStartId(pid) }));
  const zylos = zylosWith({ version: '2.42.0', module: true });
  assert.equal(builtinRunning(zylos), null, 'no lock');
  holdBuiltinLock(zylos, { pid: 424242, start: 'boot-a:1000' });
  assert.equal(builtinRunning(zylos), 424242);
  holdBuiltinLock(zylos, { start: 'boot-x:1' });
  assert.equal(builtinRunning(zylos), null, 'stale start id');
  holdBuiltinLock(zylos, { pid: 424242, start: null });
  assert.equal(builtinRunning(zylos), null, 'no start id');
});

function runService(t, env, { until } = {}) {
  const child = spawn(process.execPath, [path.join(ROOT, 'src/main.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
  t.after(() => { clearTimeout(timer); child.kill('SIGKILL'); });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal, stderr })));
  if (until) {
    // Stops a service that keeps running once until() holds (checked every 50 ms).
    (async () => {
      while (child.exitCode === null && child.signalCode === null) {
        if (until()) { child.kill('SIGTERM'); return; }
        await delay(50);
      }
    })();
  }
  return exited;
}

const readMarker = (dataDir) => JSON.parse(fs.readFileSync(path.join(dataDir, YIELD_FILE), 'utf8'));

test('the yield marker has the agreed shape, is written 0600 by rename and removed idempotently', () => {
  const dataDir = tmpHome();
  const at = new Date('2026-12-16T01:02:03.000Z');
  const rec = writeYieldMarker(dataDir, { now: () => at });
  assert.deepEqual(rec, { yielded_to: 'openmax-builtin', version: CLIENT_VERSION, at: '2026-12-16T01:02:03.000Z', reason: 'builtin_lock_held' });
  assert.deepEqual(readMarker(dataDir), rec);
  assert.equal(fs.statSync(path.join(dataDir, YIELD_FILE)).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dataDir), [YIELD_FILE], 'no temp file left');
  clearYieldMarker(dataDir);
  clearYieldMarker(dataDir);
  assert.deepEqual(fs.readdirSync(dataDir), []);
});

test('0.13.0 running beside the built-in module, upgraded to 0.13.1: the client yields (exit 78) and leaves yielded.json', async (t) => {
  const zylos = zylosWith({ version: '2.42.0', module: true });
  const dataDir = path.join(tmpHome(), 'data', 'om-marketplace-client');
  // What 0.13.0 left: a config.json in its data dir. The built-in module runs (live lock holder).
  writeConfig({ ...VALID_ENV, COCO_BFF_URL: 'https://127.0.0.1:9/' }, dataDir);
  holdBuiltinLock(zylos);
  const up = runHook('post-upgrade.js', { env: hookEnv(zylos, dataDir) });
  assert.equal(up.status, 0, up.stderr);
  const r = await runService(t, hookEnv(zylos, dataDir));
  assert.deepEqual([r.code, r.signal], [78, null]);
  assert.match(r.stderr, new RegExp(`built into OpenMax is running \\(pid ${process.pid}`));
  assert.match(r.stderr, /zylos remove om-marketplace-client/);
  const marker = readMarker(dataDir);
  assert.deepEqual({ ...marker, at: null }, { yielded_to: 'openmax-builtin', version: CLIENT_VERSION, at: null, reason: 'builtin_lock_held' });
  assert.ok(Math.abs(Date.parse(marker.at) - Date.now()) < 60_000, marker.at);
  assert.equal(fs.existsSync(path.join(dataDir, 'state')), false, 'no state opened');
  assert.ok(fs.existsSync(path.join(dataDir, 'config.json')), 'config.json kept');
});

test('a refused install has no data dir, so a yielding service writes no marker', async (t) => {
  const zylos = zylosWith({ version: '2.42.0', module: true });
  const dataDir = path.join(tmpHome(), 'data', 'om-marketplace-client');
  holdBuiltinLock(zylos);
  const r = await runService(t, hookEnv(zylos, dataDir));
  assert.deepEqual([r.code, r.signal], [78, null]);
  assert.equal(fs.existsSync(dataDir), false);
});

test('a normal start (built-in module not running) removes the yield marker', async (t) => {
  const zylos = zylosWith({ version: '2.42.0', module: true });
  const dataDir = path.join(tmpHome(), 'data', 'om-marketplace-client');
  writeConfig({ ...VALID_ENV, COCO_BFF_URL: 'https://127.0.0.1:9/' }, dataDir);
  writeYieldMarker(dataDir);
  // A stale lock (start id of no live process) does not count as running.
  holdBuiltinLock(zylos, { start: 'boot-x:1' });
  const marker = path.join(dataDir, YIELD_FILE);
  const r = await runService(t, hookEnv(zylos, dataDir), { until: () => !fs.existsSync(marker) });
  assert.equal(fs.existsSync(marker), false, r.stderr);
  assert.deepEqual([r.code, r.signal], [0, null], r.stderr);
  assert.doesNotMatch(r.stderr, /built into OpenMax/);
});

test('the service is not stopped by an installed but idle built-in module', async (t) => {
  // openmax keeps its module off while this client is installed: the client goes on to its normal start-up checks.
  const zylos = zylosWith({ version: '2.42.0', module: true });
  const dataDir = path.join(tmpHome(), 'data', 'om-marketplace-client');
  const r = await runService(t, hookEnv(zylos, dataDir));
  assert.deepEqual([r.code, r.signal], [78, null]);
  assert.match(r.stderr, /cannot start: config not found/);
  assert.doesNotMatch(r.stderr, /built into OpenMax/);
});
