import { STARTER_CHECK_MS } from '../src/starter.js';
import { ACTIVATION_CHECK_MS } from '../src/activation.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { FAKE_KEY, ROOT, VALID_ENV, baseEnv, tmpHome } from './helpers.js';
import { fakeCursor, marketHarness, startFakeMarket } from './fake/market.js';
import { AGENT, ORG } from './fake/pull.js';
import { buildTasks, createRuntime, revocationEnforcer } from '../src/app.js';
import { StateLockedError } from '../src/state.js';
import { writeConfig } from '../src/config.js';
import { POLICY_SHA256 } from '../src/policy/pin.js';

test('one poll round pulls revocations, then intents; a second runtime is locked out', async (t) => {
  const { fake, lines } = await marketHarness(t);
  const logger = { debug() {}, info() {}, warn: (l) => lines.push(l), error: (l) => lines.push(l) };
  const config = { bff_url: fake.url, api_key: FAKE_KEY, org_id: ORG, member_id: AGENT, orgs: { [ORG]: { member_id: AGENT } } };
  const dataDir = path.join(tmpHome(), 'd');
  const zylosDir = path.join(tmpHome(), 'zylos');
  const skillsDir = path.join(zylosDir, '.claude', 'skills');
  fs.mkdirSync(path.join(skillsDir, 'notes'), { recursive: true });
  fs.writeFileSync(path.join(skillsDir, 'notes', 'SKILL.md'), '---\nname: notes\n---\n');
  const rt = createRuntime({ config, dataDir, logger, skillsDir, zylosDir });
  t.after(() => rt.state.close());
  assert.throws(() => createRuntime({ config, dataDir, logger, skillsDir, zylosDir }), StateLockedError);
  fake.script('POST', `/api/v1/orgs/${ORG}/revocations:query`, { status: 200, json: { items: [], next_cursor: fakeCursor(0), has_more: false } });
  fake.script('POST', `/api/v1/orgs/${ORG}/agents/${AGENT}/install-intents:query`,
    { status: 200, json: { items: [], has_more: false, next_after_seq: 3, policy_sha256: POLICY_SHA256 } });
  fake.script('GET', `/api/v1/orgs/${ORG}/agents/${AGENT}/skills`, { status: 200, json: { items: [] } });
  fake.script('POST', `/api/v1/orgs/${ORG}/agents/${AGENT}/local-skills:report`, { status: 200, json: { accepted: 1, dropped: 0, unchanged: false } });
  const poll = buildTasks(logger, rt).find((x) => x.name === 'poll');
  await poll.run();
  assert.deepEqual(fake.market().map((r) => r.path.split('/').at(-1)), ['revocations:query', 'install-intents:query', 'skills', 'local-skills:report']);
  assert.deepEqual(fake.market().at(-1).json.items, [{ location_id: 'notes', name: 'notes', source: 'local' }]);
  assert.equal(rt.state.read('intents', null).after_seq, 3);
  assert.deepEqual(Object.keys(rt.state.read('status', null).alerts), []);
  assert.equal(rt.state.read('status', null).runs.reconcile.outcome, 'ok');
  fake.script('POST', `/api/v1/orgs/${ORG}/agents/${AGENT}/install-intents:query`, { status: 204 });
  await poll.run();
  assert.equal(fake.market().filter((r) => r.path.endsWith('/skills')).length, 1, 'reconcile is not run every round');
  assert.equal(fake.market().filter((r) => r.path.endsWith(':report')).length, 1, 'the local skill report is not sent every round');
});

test('a poll round runs skill and template intents, then starter messages, then reconciles and reports local skills, also when they throw', async () => {
  const calls = [];
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const pull = { pull: async () => calls.push('pull') };
  const skills = { runRound: async () => { calls.push('skills'); throw new Error('boom'); } };
  const templates = { runNext: async () => { calls.push('templates'); throw new Error('templates'); } };
  const starter = { runAll: async () => calls.push('starter') };
  const reconcile = { maybeRun: async () => { calls.push('reconcile'); throw new Error('reconcile'); } };
  const localSkills = { maybeRun: async () => calls.push('local skills') };
  const poll = buildTasks(logger, { revocations: pull, intents: pull, skills, templates, starter, reconcile, localSkills }).find((x) => x.name === 'poll');
  await assert.rejects(poll.run(), /boom|templates|reconcile/);
  assert.deepEqual(calls, ['pull', 'pull', 'skills', 'templates', 'starter', 'reconcile', 'local skills']);
});

test('revocations are enforced on skills, then templates; a failure in one still runs the other and is rethrown', async () => {
  const calls = [];
  const skills = { enforceRevocations: () => calls.push('skills') };
  const templates = { sweepRevoked: () => calls.push('templates') };
  await revocationEnforcer({ skills, templates: () => templates })();
  assert.deepEqual(calls, ['skills', 'templates']);
  for (const broken of ['skills', 'templates']) {
    calls.length = 0;
    const boom = () => { calls.push(broken); throw new Error(broken); };
    const enforce = revocationEnforcer({
      skills: broken === 'skills' ? { enforceRevocations: boom } : skills, templates: () => (broken === 'templates' ? { sweepRevoked: boom } : templates),
    });
    await assert.rejects(enforce(), new RegExp(broken));
    assert.deepEqual(calls, ['skills', 'templates']);
  }
  await revocationEnforcer({ skills, templates: () => null })();
});

test('a poll round runs skill intents, then a template intent, even when the skill round throws', async () => {
  const calls = [];
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const pull = { pull: async () => calls.push('pull') };
  for (const fail of [false, true]) {
    calls.length = 0;
    const skills = { runRound: async () => { calls.push('skills'); if (fail) throw new Error('boom'); } };
    const templates = { runNext: async () => calls.push('templates') };
    const poll = buildTasks(logger, { revocations: pull, intents: pull, skills, templates }).find((x) => x.name === 'poll');
    if (fail) await assert.rejects(poll.run(), /boom/);
    else await poll.run();
    assert.deepEqual(calls, ['pull', 'pull', 'skills', 'templates']);
  }
});

test('the poll round is skipped while the token belongs to another member', async (t) => {
  const { fake, lines } = await marketHarness(t);
  const logger = { debug() {}, info() {}, warn: (l) => lines.push(l), error: (l) => lines.push(l) };
  const other = '7d3e2c1b-2222-4b3a-8c2d-eeeeeeeeeeee';
  const config = { bff_url: fake.url, api_key: FAKE_KEY, org_id: ORG, member_id: other, orgs: { [ORG]: { member_id: other } } };
  const rt = createRuntime({ config, dataDir: path.join(tmpHome(), 'd'), logger });
  t.after(() => rt.state.close());
  const poll = buildTasks(logger, rt).find((x) => x.name === 'poll');
  await poll.run();
  await poll.run();
  assert.equal(fake.market().length, 0);
  assert.match(rt.state.read('status', null).alerts.identity_mismatch.message, new RegExp(`belongs to member ${AGENT}`));
  assert.equal(lines.filter((l) => l.includes('belongs to member')).length, 1);
});

test('aborting the runtime signal ends an in-flight pull promptly', async (t) => {
  const { fake, lines } = await marketHarness(t);
  const logger = { debug() {}, info() {}, warn: (l) => lines.push(l), error: (l) => lines.push(l) };
  const config = { bff_url: fake.url, api_key: FAKE_KEY, org_id: ORG, member_id: AGENT, orgs: { [ORG]: { member_id: AGENT } } };
  const abort = new AbortController();
  const rt = createRuntime({ config, dataDir: path.join(tmpHome(), 'd'), logger, signal: abort.signal });
  t.after(() => rt.state.close());
  fake.script('POST', `/api/v1/orgs/${ORG}/revocations:query`, { status: 200, delayMs: 5000, json: { items: [], next_cursor: fakeCursor(0), has_more: false } });
  const started = Date.now();
  const run = rt.revocations.pull();
  setTimeout(() => abort.abort(), 100);
  assert.deepEqual(await run, { outcome: 'transient' });
  assert.ok(Date.now() - started < 2000);
});

test('SIGTERM right after start-up always exits cleanly and releases the lock', async () => {
  for (let i = 0; i < 5; i++) {
    const dataDir = path.join(tmpHome(), 'd');
    writeConfig({ ...VALID_ENV, COCO_BFF_URL: 'https://127.0.0.1:9/' }, dataDir);
    const child = spawn(process.execPath, [path.join(ROOT, 'src/main.js')], { env: baseEnv(dataDir) });
    let stdout = '';
    const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
    await new Promise((resolve) => {
      child.stdout.on('data', (d) => {
        stdout += d;
        if (stdout.includes('starting')) resolve();
      });
    });
    child.kill('SIGTERM');
    assert.deepEqual(await exited, { code: 0, signal: null });
    assert.equal(fs.existsSync(path.join(dataDir, 'state', 'lock')), false);
  }
});

test('SIGTERM during an in-flight pull aborts it and exits promptly', async (t) => {
  const fake = await startFakeMarket({ apiKey: FAKE_KEY, memberId: VALID_ENV.COCO_MEMBER_ID });
  t.after(fake.close);
  fake.script('POST', `/api/v1/orgs/${VALID_ENV.COCO_ORG_ID}/revocations:query`,
    { status: 200, delayMs: 8000, json: { items: [], next_cursor: fakeCursor(0), has_more: false } });
  const dataDir = path.join(tmpHome(), 'd');
  writeConfig({ ...VALID_ENV, COCO_BFF_URL: fake.url }, dataDir);
  const child = spawn(process.execPath, [path.join(ROOT, 'src/main.js')], { env: baseEnv(dataDir), stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  const deadline = Date.now() + 5000;
  while (!fake.market().some((r) => r.path.endsWith('/revocations:query'))) {
    assert.ok(Date.now() < deadline, 'pull started');
    await new Promise((r) => setTimeout(r, 20));
  }
  const sent = Date.now();
  child.kill('SIGTERM');
  assert.deepEqual(await exited, { code: 0, signal: null });
  assert.ok(Date.now() - sent < 2000, 'in-flight pull aborted, not awaited');
  assert.equal(fs.existsSync(path.join(dataDir, 'state', 'lock')), false);
});

test('starter messages waiting for a free DM are checked by their own task', async () => {
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  let waited = 0;
  const tasks = buildTasks(logger, { starter: { runWaiting: async () => { waited++; } } });
  const task = tasks.find((x) => x.name === 'starter');
  assert.equal(task.baseMs, STARTER_CHECK_MS);
  await task.run();
  assert.equal(waited, 1);
  assert.equal(buildTasks(logger, {}).some((x) => x.name === 'starter'), false);
});

test('template activation is checked by its own task, every 30 s, apart from the poll round', async () => {
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const ticks = [];
  const withActivation = buildTasks(logger, { activation: { tick: async () => ticks.push(1) } });
  const task = withActivation.find((x) => x.name === 'activation');
  assert.equal(task.baseMs, ACTIVATION_CHECK_MS);
  await task.run();
  assert.deepEqual(ticks, [1]);
  assert.equal(buildTasks(logger, {}).some((x) => x.name === 'activation'), false);
});

test('starter messages held for their DM session group are checked every 2 s, only while one is held', async () => {
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const calls = [];
  let held = 0;
  const activation = { tick: async () => {}, holding: () => held, holdTick: async () => calls.push('hold') };
  const starter = { runWaiting: async () => {}, runHeld: async () => calls.push('held') };
  const task = buildTasks(logger, { activation, starter }).find((x) => x.name === 'welcome');
  assert.equal(task.baseMs, 2000);
  await task.run();
  assert.deepEqual(calls, []);
  held = 1;
  await task.run();
  assert.deepEqual(calls, ['hold', 'held']);
});

// Like pm2: a 'message' listener on the IPC channel keeps the process alive after main() returns.
async function runSupervised(t, dataDir) {
  const hold = path.join(tmpHome(), 'hold-ipc.cjs');
  fs.writeFileSync(hold, "process.on('message', () => {});\n");
  const child = spawn(process.execPath, ['--require', hold, path.join(ROOT, 'src/main.js')],
    { env: baseEnv(dataDir), stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  t.after(() => clearTimeout(timer));
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  const exited = await new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  return { ...exited, stderr };
}

test('a configuration error exits with 78 even when a supervisor IPC channel holds the event loop', async (t) => {
  const r = await runSupervised(t, path.join(tmpHome(), 'd'));
  assert.deepEqual([r.code, r.signal], [78, null]);
  assert.match(r.stderr, /cannot start: config not found/);
});

test('a start-up error that is not a configuration error exits with 1 so pm2 restarts the service', async (t) => {
  const dataDir = path.join(tmpHome(), 'd');
  writeConfig({ ...VALID_ENV, COCO_BFF_URL: 'https://127.0.0.1:9/' }, dataDir);
  fs.writeFileSync(path.join(dataDir, 'state'), '');
  const r = await runSupervised(t, dataDir);
  assert.deepEqual([r.code, r.signal], [1, null]);
  assert.match(r.stderr, /cannot start:/);
});

test('the pm2 ecosystem stops the service on exit 78 instead of restarting it', async () => {
  const { default: eco } = await import(path.join(ROOT, 'ecosystem.config.cjs'));
  assert.ok(eco.apps[0].stop_exit_codes.includes(78));
});
