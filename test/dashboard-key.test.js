import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mode, tmpHome } from './helpers.js';
import { KEY_NAME, KEY_SCOPE, keyFile, readKey, writeKey } from '../src/dashboard.js';
import { zylosConfigFile } from '../src/zylos-mode.js';
import { MIN_CORE_VERSION, apiKeyScript, compareVersions, coreVersion, provisionDashboardKey, revokeDashboardKey } from '../hooks/lib/dashboard-key.js';

const OLD = 'zylos_ak_OLDKEY0000000000abcdef'; // gitleaks:allow (fake test fixture)
const GEN = 'zylos_ak_GENKEY1111111111abcdef'; // gitleaks:allow (fake test fixture)

function setup({ sessionMode = 'multi', script = true } = {}) {
  const zylosDir = tmpHome();
  const dataDir = path.join(tmpHome(), 'data');
  fs.mkdirSync(path.join(zylosDir, '.zylos'), { recursive: true });
  fs.writeFileSync(zylosConfigFile(zylosDir), JSON.stringify(sessionMode === 'none' ? { runtime: 'claude' } : { runtime: 'claude', session_mode: sessionMode }));
  if (script) {
    fs.mkdirSync(path.dirname(apiKeyScript(zylosDir)), { recursive: true });
    fs.writeFileSync(apiKeyScript(zylosDir), '');
  }
  return { zylosDir, dataDir };
}

// A fake command runner: `zylos --version` answers version; api-key.js generate fails while the name is taken (taken),
// revoke frees it unless revoke is 'fail'; generate 'fail' always fails. Never rotates.
function runner({ version = '1.0.0-beta.20', generate = 'ok', taken = false, revoke = 'ok' } = {}) {
  const calls = [];
  let inUse = taken;
  const run = (file, args) => {
    calls.push([path.basename(file), ...args.map((a) => (a.endsWith('api-key.js') ? 'api-key.js' : a))]);
    if (file === 'zylos') return version === null ? { status: null, stdout: '', stderr: '' } : { status: 0, stdout: `${version}\n`, stderr: '' };
    const cmd = args[1];
    if (cmd === 'generate') {
      if (generate === 'fail') return { status: 1, stdout: '', stderr: 'Database not found\n' };
      if (inUse) return { status: 1, stdout: '', stderr: `An active API key named "${KEY_NAME}" already exists. Revoke it first, or use rotate.\n` };
      inUse = true;
      return { status: 0, stdout: `API key created: ${KEY_NAME} (scope: ${args[3]})\nKey: ${GEN}\nStore this key securely.\n`, stderr: '' };
    }
    if (cmd === 'revoke') {
      if (revoke !== 'ok') return { status: 1, stdout: '', stderr: 'Database not found\n' };
      const had = inUse;
      inUse = false;
      return had ? { status: 0, stdout: `API key revoked: ${KEY_NAME}\n`, stderr: '' } : { status: 1, stdout: '', stderr: `No active API key found: "${KEY_NAME}"\n` };
    }
    return { status: 1, stdout: '', stderr: 'unknown' };
  };
  return { run, calls };
}

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const accepting = async () => json(200, { ok: true, token: 'zylos_st_TESTTOKEN00000001', ttl_seconds: 86400, scope: 'groups.control,groups.read' });
const readOnly = async () => json(200, { ok: true, token: 'zylos_st_TESTTOKEN00000001', ttl_seconds: 86400, scope: 'groups.read' });
const refusing = async () => json(401, { ok: false, error: { code: 'invalid_api_key', message: 'x' } });
const unreachable = async () => { throw new TypeError('fetch failed'); };

async function provision(s, { run, fetchImpl = accepting } = {}) {
  const out = [];
  const r = await provisionDashboardKey({ zylosDir: s.zylosDir, dataDir: s.dataDir, run, fetchImpl, log: (l) => out.push(l), error: (l) => out.push(l) });
  return { r, out };
}

test('versions compare by semver precedence, prereleases included', () => {
  assert.equal(compareVersions('1.0.0-beta.20', MIN_CORE_VERSION), 1);
  assert.equal(compareVersions('1.0.0-beta.18', MIN_CORE_VERSION), 0);
  assert.equal(compareVersions('1.0.0-beta.9', MIN_CORE_VERSION), -1);
  assert.equal(compareVersions('1.0.0', MIN_CORE_VERSION), 1);
  assert.equal(compareVersions('0.9.6', MIN_CORE_VERSION), -1);
  assert.equal(compareVersions('1.0.0-alpha.30', MIN_CORE_VERSION), -1);
  assert.equal(compareVersions('1.0.0-beta', MIN_CORE_VERSION), -1);
  assert.equal(compareVersions('1.0.0-rc.1', MIN_CORE_VERSION), 1);
  assert.equal(compareVersions('1.1.0-beta.1', '1.0.10'), 1);
  assert.equal(compareVersions('x', MIN_CORE_VERSION), null);
  assert.equal(coreVersion({ run: () => ({ status: 0, stdout: 'zylos v1.0.0-beta.20\n' }) }), '1.0.0-beta.20');
  assert.equal(coreVersion({ run: () => ({ status: 1, stdout: '1.0.0' }) }), null);
});

test('on 1.x with no stored key, a groups.read,groups.control key is generated and stored 0600; its output is never logged', async () => {
  const s = setup();
  const f = runner();
  const { r, out } = await provision(s, f);
  assert.equal(r, 'generated');
  assert.equal(KEY_SCOPE, 'groups.read,groups.control');
  assert.deepEqual(f.calls, [['zylos', '--version'], [path.basename(process.execPath), 'api-key.js', 'generate', KEY_NAME, KEY_SCOPE]]);
  assert.equal(readKey(s.dataDir).key, GEN);
  assert.equal(readKey(s.dataDir).scope, KEY_SCOPE);
  assert.equal(mode(keyFile(s.dataDir)), 0o600);
  assert.equal(mode(s.dataDir), 0o700);
  assert.ok(out.every((l) => !l.includes('zylos_ak_')), out.join('\n'));
});

test('a name already taken with no stored key is revoked and generated again, never rotated', async () => {
  const s = setup();
  const f = runner({ taken: true });
  assert.equal((await provision(s, f)).r, 'replaced');
  assert.deepEqual(f.calls.map((c) => c[2]), [undefined, 'generate', 'revoke', 'generate']);
  assert.equal(readKey(s.dataDir).key, GEN);
});

test('a stored key the Dashboard accepts with both permissions, in any order, or cannot check, is kept', async () => {
  const reordered = async () => json(200, { ok: true, token: 'zylos_st_TESTTOKEN00000001', ttl_seconds: 86400, scope: ' groups.read , groups.control' });
  for (const fetchImpl of [accepting, reordered, unreachable]) {
    const s = setup();
    writeKey(s.dataDir, OLD);
    const f = runner({ taken: true });
    assert.equal((await provision(s, { ...f, fetchImpl })).r, 'kept');
    assert.deepEqual(f.calls, [['zylos', '--version']]);
    assert.equal(readKey(s.dataDir).key, OLD);
  }
});

test('a stored key the Dashboard refuses, or one with a narrower scope, is revoked first and generated again', async () => {
  for (const fetchImpl of [refusing, readOnly]) {
    const s = setup();
    writeKey(s.dataDir, OLD);
    const f = runner({ taken: true });
    const { r, out } = await provision(s, { ...f, fetchImpl });
    assert.equal(r, 'replaced');
    assert.deepEqual(f.calls.map((c) => c[2]), [undefined, 'revoke', 'generate']);
    assert.ok(f.calls.every((c) => c[2] !== 'rotate'));
    assert.equal(readKey(s.dataDir).key, GEN);
    if (fetchImpl === readOnly) assert.match(out.join('\n'), /lacks groups\.read,groups\.control/);
  }
});

test('nothing is set up without a session mode, with an unreadable one, or before 1.0.0-beta.18', async () => {
  const legacy = setup({ sessionMode: 'none' });
  const f = runner();
  assert.equal((await provision(legacy, f)).r, 'legacy');
  assert.deepEqual(f.calls, []);
  assert.equal((await provision(setup({ sessionMode: 'bogus' }), f)).r, 'mode_unreadable');
  assert.deepEqual(f.calls, []);
  for (const version of ['1.0.0-beta.17', null]) {
    const s = setup();
    const g = runner({ version });
    const { r, out } = await provision(s, g);
    assert.equal(r, 'core_too_old');
    assert.equal(g.calls.length, 1);
    assert.match(out.join('\n'), /1\.0\.0-beta\.18 or later/);
    assert.equal(readKey(s.dataDir), null);
  }
});

test('a failure to issue the key is reported, never thrown', async () => {
  const s = setup();
  const { r, out } = await provision(s, runner({ generate: 'fail' }));
  assert.equal(r, 'failed');
  assert.match(out.join('\n'), /did not issue a key \(Database not found/);
  assert.equal(readKey(s.dataDir), null);
  const noScript = setup({ script: false });
  assert.equal((await provision(noScript, runner())).r, 'failed');
  const garbled = setup();
  const g = runner();
  const run = (file, args, o) => (args[1] === 'generate' ? { status: 0, stdout: 'Key: not-a-key\n', stderr: '' } : g.run(file, args, o));
  assert.equal((await provision(garbled, { run })).r, 'failed');
});

test('uninstall revokes the key and removes the file; a failed revoke does not stop it', () => {
  for (const revoke of ['ok', 'fail']) {
    const s = setup();
    writeKey(s.dataDir, OLD);
    const f = runner({ revoke, taken: true });
    const out = [];
    revokeDashboardKey({ zylosDir: s.zylosDir, dataDir: s.dataDir, run: f.run, log: (l) => out.push(l) });
    assert.deepEqual(f.calls, [[path.basename(process.execPath), 'api-key.js', 'revoke', KEY_NAME]]);
    assert.equal(fs.existsSync(keyFile(s.dataDir)), false);
    assert.match(out[0], revoke === 'ok' ? /revoked$/ : /not revoked \(Database not found\)/);
  }
  const legacy = setup({ sessionMode: 'none' });
  const f = runner();
  revokeDashboardKey({ zylosDir: legacy.zylosDir, dataDir: legacy.dataDir, run: f.run, log: () => {} });
  assert.deepEqual(f.calls, [], 'nothing to revoke on the legacy path without a stored key');
  const thrown = setup();
  writeKey(thrown.dataDir, OLD);
  revokeDashboardKey({ zylosDir: thrown.zylosDir, dataDir: thrown.dataDir, run: () => { throw new Error('spawn failed'); }, log: () => {} });
  assert.equal(fs.existsSync(keyFile(thrown.dataDir)), false);
});
