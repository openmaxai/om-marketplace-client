import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AGENT, ORG, U, pullHarness } from './fake/pull.js';
import { tmpHome } from './helpers.js';
import { ACTIVATION_CHECK_MS, createActivation } from '../src/activation.js';
import { CREDENTIAL_ALERT, DashboardError } from '../src/dashboard.js';
import {
  ALERT_PUSH_MS, CONFIRM_WAIT_MS, DM_RESTART_CHECK_MS, RELIST_MS, WELCOME_ALERT, WELCOME_LIST_WAIT_MS, createDailyAlerts, dmGroupId,
} from '../src/group-activation.js';
import { createReconciler } from '../src/reconcile.js';
import { GROUP_MARKER_DIR, groupMarkerFile } from '../src/shard-emitter.js';

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const A1 = U(51);
const A2 = U(52);
const S1 = sha('bundle-1');
const S2 = sha('bundle-2');
const DM = 'openmax:dm-cv-1';
const OTHER = 'telegram:team';
const C10 = `/api/v1/orgs/${ORG}/agents/${AGENT}/reconcile`;
const recordAll = (req) => ({ status: 200, json: { results: req.json.items.map((_, index) => ({ index, outcome: 'recorded' })) } });

// A fake Dashboard client: groups maps id to its detail observation; restart answers with `answer(id)` (accepted by
// default). Every call is recorded.
function fakeDashboard() {
  const groups = new Map();
  const calls = [];
  const d = {
    groups,
    calls,
    failure: null,
    restartFailure: null,
    listKnown: true,
    // Group ids left out of the running list (a partial list when listKnown is false).
    hidden: new Set(),
    listGate: null,
    answer: () => ({ outcome: 'accepted', reason: null, requestId: 'req-1' }),
    onRestart: () => {},
    restarts: () => calls.filter((c) => c[0] === 'restart'),
    async check() { if (d.failure) throw d.failure; },
    async runningGroups() {
      calls.push(['list']);
      if (d.listGate) await d.listGate;
      if (d.failure) throw d.failure;
      return {
        groups: [...groups.values()].filter((g) => g.presence !== 'not_running' && !d.hidden.has(g.id)).map((g) => ({ ...g, runId: null, sessionId: null })),
        listKnown: d.listKnown,
      };
    },
    async group(id) {
      calls.push(['group', id]);
      if (d.failure) throw d.failure;
      const g = groups.get(id);
      if (!g) throw new DashboardError('dashboard GET: HTTP 404', { kind: 'not_found', status: 404 });
      return { ...g };
    },
    async restart(id, run) {
      calls.push(['restart', id, run]);
      if (d.restartFailure) throw d.restartFailure;
      const res = d.answer(id);
      d.onRestart(id, res);
      return res;
    },
  };
  return d;
}

const idle = (id, over = {}) => ({
  id, presence: 'running', stateKind: 'idle', stale: false, duration: 60, tool: null, flags: [], runId: `run-${id}`, sessionId: `sess-${id}`, runtime: 'claude', ...over,
});

async function harness(t, { mode = 'multi' } = {}) {
  const h = await pullHarness(t, { orgs: {} });
  const dash = fakeDashboard();
  const reconcile = createReconciler({ api: h.api, state: h.state, orgs: h.orgs, skills: null, logger: h.logger, now: h.now });
  const m = { value: mode };
  const make = (extra = {}) => createActivation({
    state: h.state, dataDir: h.dataDir, zylosDir: tmpHome(), logger: h.logger, im: { available: () => false }, now: h.now,
    flush: () => reconcile.flushUrgent(), mode: () => m.value, dashboard: dash, control: { enqueue: async () => { throw new Error('no control queue on 1.x'); } },
    ...extra,
  });
  const adopt = (id, s) => h.state.update('adoptions', {}, (d) => { d[id] = { adoption_id: id, org_id: ORG, state: 'active', bundle_sha256: s }; });
  // A session of the group started at `at`, given these adoptions.
  const marker = (group, items, at = h.clock.t) => {
    fs.mkdirSync(path.join(h.dataDir, GROUP_MARKER_DIR), { recursive: true });
    fs.writeFileSync(groupMarkerFile(h.dataDir, group), JSON.stringify({
      group, run_id: 'r', session_id: 's', at: new Date(at).toISOString(), items: items.map(([adoption_id, rendered_sha256]) => ({ adoption_id, rendered_sha256 })),
    }));
  };
  const advance = (ms) => { h.clock.t += ms; };
  const write = async (a, id = A1, s = S1) => {
    adopt(id, s);
    a.recordWrite({ adoptionId: id, renderedSha: s, at: new Date(h.clock.t).toISOString() });
    await a.settled();
  };
  const reports = () => h.fake.requests.filter((r) => r.path === C10).flatMap((r) => r.json.items);
  const alerts = () => h.state.read('status', { alerts: {} }).alerts;
  const restarted = () => dash.restarts().map((c) => c[1]);
  return { ...h, dash, m, make, adopt, marker, advance, write, reports, alerts, restarted };
}

test('a template write restarts every running group whose session started before it, once, with the run and session of its detail', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(DM, idle(DM));
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.groups.set('telegram:fresh', idle('telegram:fresh'));
  f.dash.groups.set('telegram:off', idle('telegram:off', { presence: 'not_running' }));
  f.marker(OTHER, [], f.clock.t - 60_000);
  f.advance(1000);
  const a = f.make();
  f.marker('telegram:fresh', [], f.clock.t);
  await f.write(a);
  assert.deepEqual(f.restarted().sort(), [DM, OTHER]);
  assert.deepEqual(f.dash.restarts().find((c) => c[1] === DM)[2], { runId: `run-${DM}`, sessionId: `sess-${DM}` });
  assert.ok(!f.dash.calls.some((c) => c[1] === 'telegram:off'), 'a group not running is not listed');
  for (let i = 0; i < 3; i++) {
    f.advance(ACTIVATION_CHECK_MS);
    assert.equal(await a.tick(), 'groups');
  }
  assert.equal(f.restarted().length, 2, 'at most once per group per write');
});

for (const [name, over] of [
  ['busy', { stateKind: 'working' }],
  ['starting', { stateKind: 'starting' }],
  ['stale', { stale: true }],
  ['in an unknown state', { stateKind: 'unknown' }],
  ['idle less than 5 s', { duration: 4 }],
  ['running a tool', { tool: 'Bash' }],
  ['queued', { flags: ['queued'] }],
  ['blocked', { flags: ['blocked'] }],
  ['without a response', { flags: ['noResponse'] }],
  ['without a known run', { runId: null }],
]) {
  test(`a group ${name} is not restarted; it is checked again at the next tick and restarted once it is idle`, async (t) => {
    const f = await harness(t);
    f.dash.groups.set(OTHER, idle(OTHER, over));
    const a = f.make();
    await f.write(a);
    f.advance(ACTIVATION_CHECK_MS);
    await a.tick();
    assert.deepEqual(f.restarted(), []);
    f.dash.groups.set(OTHER, idle(OTHER, { duration: 5 }));
    f.advance(ACTIVATION_CHECK_MS);
    await a.tick();
    assert.deepEqual(f.restarted(), [OTHER]);
    f.advance(ACTIVATION_CHECK_MS);
    await a.tick();
    assert.deepEqual(f.restarted(), [OTHER]);
  });
}

test('a busy group whose session renews before it is idle, or that stops, is not restarted', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER, { stateKind: 'working' }));
  f.dash.groups.set(DM, idle(DM, { stateKind: 'working' }));
  const a = f.make();
  await f.write(a);
  f.advance(10_000);
  f.marker(OTHER, [[A1, S1]]);
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.groups.delete(DM);
  f.advance(ACTIVATION_CHECK_MS);
  await a.tick();
  assert.deepEqual(f.restarted(), []);
  assert.equal(f.dash.calls.filter((c) => c[0] === 'group' && c[1] === OTHER).length, 1, 'the renewed marker is seen before any detail read');
});

for (const outcome of ['rejected', 'not_submitted', 'unknown', 'stale_target', 'identity_unavailable', 'already_stopped']) {
  test(`a restart answered ${outcome} is given up: never asked again, nothing looked up`, async (t) => {
    const f = await harness(t);
    f.dash.groups.set(OTHER, idle(OTHER));
    f.dash.answer = () => ({ outcome, reason: outcome === 'rejected' ? 'manual_restart_pending' : null, requestId: null });
    const a = f.make();
    await f.write(a);
    for (let i = 0; i < 3; i++) {
      f.advance(ACTIVATION_CHECK_MS);
      await a.tick();
    }
    assert.deepEqual(f.restarted(), [OTHER]);
    assert.deepEqual(f.dash.calls.filter((c) => c[0] === 'group').length, 1);
    assert.match(f.lines.join('\n'), outcome === 'already_stopped' ? new RegExp(`group ${OTHER} .*had already stopped`) : new RegExp(`restart of group ${OTHER}.* ${outcome}`));
  });
}

test('two writes before the restarted session starts restart the group once; a session in between gets its own restart', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER));
  const a = f.make();
  await f.write(a, A1, S1);
  f.advance(5000);
  await f.write(a, A2, S2);
  f.advance(ACTIVATION_CHECK_MS);
  await a.tick();
  assert.deepEqual(f.restarted(), [OTHER], 'the first restart is accepted and its session has not started');
  f.advance(10_000);
  f.marker(OTHER, [[A1, S1], [A2, S2]]);
  f.advance(10_000);
  await f.write(a, A1, S1);
  assert.deepEqual(f.restarted(), [OTHER, OTHER], 'a session started after the restart: the next write restarts it again');
});

test('the restart time is taken before the request: a session marker written before the answer confirms the starter message', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(DM, idle(DM, { stateKind: 'working' }));
  const a = f.make();
  await f.write(a);
  assert.ok(await a.welcome(A1, { conversationId: 'cv-1' }));
  f.dash.groups.set(DM, idle(DM));
  // The new session writes its marker while the restart request is still being answered.
  f.dash.onRestart = () => { f.advance(1); f.marker(DM, [[A1, S1]]); f.advance(1000); };
  f.advance(DM_RESTART_CHECK_MS);
  await a.holdTick();
  assert.deepEqual(f.restarted(), [DM]);
  assert.equal(a.welcomeHold(A1), 'confirmed');
  assert.equal(f.alerts()[WELCOME_ALERT], undefined);
  f.dash.onRestart = () => {};
  f.advance(10_000);
  await f.write(a, A2, S2);
  assert.deepEqual(f.restarted(), [DM, DM], 'the session after the restart is seen: a later write restarts the group again');
});

test('an accepted restart that brings no session stops counting as pending after CONFIRM_WAIT_MS', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER));
  const a = f.make();
  await f.write(a);
  assert.deepEqual(f.restarted(), [OTHER]);
  f.advance(CONFIRM_WAIT_MS - 1000);
  await f.write(a, A2, S2);
  assert.deepEqual(f.restarted(), [OTHER], 'still pending');
  f.advance(1000);
  await f.write(a, A1, S2);
  assert.deepEqual(f.restarted(), [OTHER, OTHER], 'expired: the next write restarts it again');
});

test('a restart request that fails is given up and logged as such', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.restartFailure = new DashboardError('dashboard POST: HTTP 400', { kind: 'invalid', status: 400 });
  const a = f.make();
  await f.write(a);
  f.dash.restartFailure = null;
  for (let i = 0; i < 2; i++) {
    f.advance(ACTIVATION_CHECK_MS);
    await a.tick();
  }
  assert.deepEqual(f.restarted(), [OTHER]);
  const log = f.lines.join('\n');
  assert.match(log, new RegExp(`restart of group ${OTHER} .*failed \\(dashboard POST: HTTP 400\\); not tried again`));
  assert.doesNotMatch(log, /checked again later/);
});

test('a partial running list is read again at the next ticks, RELIST_MS at most; groups found later are targets too', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.groups.set('telegram:late', idle('telegram:late'));
  f.dash.hidden.add('telegram:late');
  f.dash.listKnown = false;
  const a = f.make();
  await f.write(a);
  assert.deepEqual(f.restarted(), [OTHER]);
  f.dash.hidden.clear();
  f.advance(ACTIVATION_CHECK_MS);
  await a.tick();
  assert.deepEqual(f.restarted(), [OTHER, 'telegram:late'], 'restarted once, the first group not again');
  const lists = () => f.dash.calls.filter((c) => c[0] === 'list').length;
  f.advance(RELIST_MS);
  await a.tick();
  const n = lists();
  f.advance(ACTIVATION_CHECK_MS);
  await a.tick();
  assert.equal(lists(), n, 'not listed again after RELIST_MS');
});

test('starter message: a DM group missing from a partial list is looked up by its detail', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(DM, idle(DM, { stateKind: 'working' }));
  f.dash.hidden.add(DM);
  f.dash.listKnown = false;
  const a = f.make();
  await f.write(a);
  assert.deepEqual(await a.welcome(A1, { conversationId: 'cv-1' }), { until: f.clock.t + CONFIRM_WAIT_MS, group: DM });
  f.dash.groups.set(DM, idle(DM));
  f.advance(DM_RESTART_CHECK_MS);
  await a.holdTick();
  assert.deepEqual(f.restarted(), [DM]);
  const g = await harness(t);
  g.dash.listKnown = false;
  const b = g.make();
  await g.write(b);
  assert.equal(await b.welcome(A1, { conversationId: 'cv-1' }), null, 'not found: sent at once');
});

test('starter message: the template loop waits WELCOME_LIST_WAIT_MS at most for the list; the message is held and released once its group is not running', async (t) => {
  const f = await harness(t);
  let open;
  f.dash.listGate = new Promise((resolve) => { open = resolve; });
  const a = f.make();
  f.adopt(A1, S1);
  a.recordWrite({ adoptionId: A1, renderedSha: S1, at: new Date(f.clock.t).toISOString() });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = a.welcome(A1, { conversationId: 'cv-1' });
  t.mock.timers.tick(WELCOME_LIST_WAIT_MS);
  const hold = await w;
  t.mock.timers.reset();
  assert.equal(hold.group, DM);
  assert.equal(a.welcomeHold(A1), 'held');
  open();
  await a.settled();
  await a.holdTick();
  assert.equal(a.welcomeHold(A1), 'not_running');
  assert.equal(f.alerts()[WELCOME_ALERT], undefined);
});

test('a removal that unslotted a template is a write event: each running group whose session predates it is restarted once', async (t) => {
  const f = await harness(t);
  f.fake.script('POST', C10, recordAll, recordAll);
  f.dash.groups.set(DM, idle(DM));
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.groups.set('telegram:fresh', idle('telegram:fresh'));
  f.dash.groups.set('telegram:off', idle('telegram:off', { presence: 'not_running' }));
  const a = f.make();
  f.adopt(A1, S1);
  f.adopt(A2, S2);
  f.marker(DM, [[A1, S1], [A2, S2]], f.clock.t - 60_000);
  f.marker(OTHER, [[A1, S1], [A2, S2]], f.clock.t - 60_000);
  f.state.update('adoptions', {}, (d) => { d[A1].state = 'removed'; });
  const at = f.clock.t;
  f.marker('telegram:fresh', [[A2, S2]], at);
  assert.equal(a.recordRemove({ adoptionId: A1, at: new Date(at).toISOString() }), 'pending');
  await a.settled();
  assert.deepEqual(f.restarted().sort(), [DM, OTHER]);
  assert.deepEqual(f.dash.restarts().find((c) => c[1] === OTHER)[2], { runId: `run-${OTHER}`, sessionId: `sess-${OTHER}` });
  assert.ok(!f.dash.calls.some((c) => c[1] === 'telegram:off'));
  assert.equal(f.state.read('adoptions', {})[A1].written_at, undefined, 'a removal records no write time');
  assert.equal(await a.welcome(A1, { conversationId: 'cv-1' }), null, 'no starter message is held for a removal');
  // The restarted sessions start without the removed adoption: nothing is reported for it, nothing restarted again.
  f.advance(10_000);
  f.marker(DM, [[A2, S2]]);
  f.marker(OTHER, [[A2, S2]]);
  for (let i = 0; i < 3; i++) {
    f.advance(ACTIVATION_CHECK_MS);
    await a.tick();
  }
  assert.equal(f.restarted().length, 2, 'at most once per group per removal');
  assert.ok(!f.reports().some((r) => r.adoption_id === A1));
});

test('a removal event follows the write-event rules: busy groups wait, a pending accepted restart is not repeated', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.groups.set(DM, idle(DM, { stateKind: 'working' }));
  const a = f.make();
  await f.write(a, A1, S1);
  assert.deepEqual(f.restarted(), [OTHER]);
  f.advance(5000);
  a.recordRemove({ adoptionId: A2, at: new Date(f.clock.t).toISOString() });
  await a.settled();
  assert.deepEqual(f.restarted(), [OTHER], 'the restart of the write is still pending; DM is busy');
  f.dash.groups.set(DM, idle(DM));
  f.advance(ACTIVATION_CHECK_MS);
  await a.tick();
  assert.deepEqual(f.restarted(), [OTHER, DM], 'DM restarted once for both events');
});

test('no write event, no restart: ticks with idle running groups and old markers restart nothing', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.groups.set(DM, idle(DM));
  f.adopt(A1, S1);
  f.marker(OTHER, [[A1, sha('older')]], f.clock.t - 3600_000);
  const a = f.make();
  for (let i = 0; i < 5; i++) {
    f.advance(ACTIVATION_CHECK_MS);
    await a.tick();
  }
  assert.deepEqual(f.restarted(), []);
  assert.ok(!f.dash.calls.some((c) => c[0] === 'list'));
});

test('a template file edited by hand restarts nothing and is reported as inject missing exactly once', async (t) => {
  const f = await harness(t);
  f.fake.script('POST', C10, recordAll, recordAll, recordAll);
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.groups.set(DM, idle(DM));
  const a = f.make();
  await f.write(a);
  f.advance(10_000);
  f.marker(OTHER, [[A1, S1]]);
  f.marker(DM, [[A1, S1]]);
  await a.tick();
  assert.deepEqual(f.reports(), [{ kind: 'template_activated', adoption_id: A1, rendered_sha256: S1 }]);
  const before = f.restarted().length;
  // The file is edited: the shard no longer prints it, so the next sessions start without it.
  for (const group of [OTHER, DM, OTHER]) {
    f.advance(ACTIVATION_CHECK_MS);
    f.marker(group, []);
    await a.tick();
  }
  assert.equal(f.restarted().length, before, 'no restart');
  assert.deepEqual(f.reports().slice(1), [{ kind: 'template_inject_missing', adoption_id: A1, rendered_sha256: S1 }]);
  assert.equal(f.reports().length, 2);
});

test('template_activated is reported once the first group shows the written sha; a marker from before the write reports nothing', async (t) => {
  const f = await harness(t);
  f.fake.script('POST', C10, recordAll, recordAll);
  const a = f.make();
  f.marker(OTHER, [[A1, S1]], f.clock.t - 1000);
  await f.write(a);
  await a.tick();
  assert.deepEqual(f.reports(), []);
  f.advance(1000);
  f.marker(DM, [[A1, S1]]);
  await a.tick();
  f.advance(1000);
  f.marker(OTHER, [[A1, S1]]);
  await a.tick();
  assert.deepEqual(f.reports(), [{ kind: 'template_activated', adoption_id: A1, rendered_sha256: S1 }]);
});

test('a tick or a write event that fails does not stop the next; a restarted component resumes no restart', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER, { stateKind: 'working' }));
  const a = f.make();
  await f.write(a);
  const realGroup = f.dash.group;
  f.dash.group = async () => { throw new DashboardError('dashboard GET: HTTP 502', { kind: 'unavailable', status: 502 }); };
  f.advance(ACTIVATION_CHECK_MS);
  assert.equal(await a.tick(), 'groups');
  f.dash.group = realGroup;
  f.dash.groups.set(OTHER, idle(OTHER));
  f.advance(ACTIVATION_CHECK_MS);
  await a.tick();
  assert.deepEqual(f.restarted(), [OTHER]);

  const g = await harness(t);
  g.dash.groups.set(OTHER, idle(OTHER, { stateKind: 'working' }));
  await g.write(g.make());
  g.dash.groups.set(OTHER, idle(OTHER));
  const again = g.make();
  for (let i = 0; i < 3; i++) {
    g.advance(ACTIVATION_CHECK_MS);
    await again.tick();
  }
  assert.deepEqual(g.restarted(), [], 'nothing of the earlier write is kept');
});

test('without a usable Dashboard nothing is restarted, the credential alert is raised and the next write tries again', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.failure = new DashboardError('no Dashboard API key', { kind: 'no_credential' });
  const a = f.make();
  await f.write(a);
  assert.deepEqual(f.restarted(), []);
  assert.match(f.alerts()[CREDENTIAL_ALERT].message, /no Dashboard API key/);
  f.dash.failure = null;
  f.advance(ACTIVATION_CHECK_MS);
  await a.tick();
  assert.deepEqual(f.restarted(), [], 'the failed write event is not retried');
  assert.equal(f.alerts()[CREDENTIAL_ALERT], undefined);
  await f.write(a, A2, S2);
  assert.deepEqual(f.restarted(), [OTHER]);
});

test('a restart refused for the key (401 or 403) ends the write event: no other group is restarted for it', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(OTHER, idle(OTHER));
  f.dash.groups.set(DM, idle(DM));
  f.dash.restartFailure = new DashboardError('dashboard POST: HTTP 403 insufficient_scope', { kind: 'credential', status: 403, code: 'insufficient_scope' });
  const a = f.make();
  await f.write(a);
  assert.equal(f.restarted().length, 1);
  assert.ok(f.alerts()[CREDENTIAL_ALERT]);
  f.dash.restartFailure = null;
  f.advance(ACTIVATION_CHECK_MS);
  await a.tick();
  assert.equal(f.restarted().length, 1);
});

test('starter message: a tick between the write and the welcome does not lose an event already handled', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(DM, idle(DM));
  const a = f.make();
  await f.write(a);
  assert.deepEqual(f.restarted(), [DM], 'the idle DM group is restarted at once');
  await a.tick();
  assert.deepEqual(await a.welcome(A1, { conversationId: 'cv-1' }), { until: f.clock.t + CONFIRM_WAIT_MS, group: DM });
  f.advance(1000);
  f.marker(DM, [[A1, S1]]);
  assert.equal(a.welcomeHold(A1), 'confirmed');
  f.advance(CONFIRM_WAIT_MS);
  await a.tick();
  assert.equal(await a.welcome(A1, { conversationId: 'cv-1' }), null, 'a handled event is dropped after CONFIRM_WAIT_MS');
});

test('single mode: a tick between the write and the welcome does not lose an event already handled', async (t) => {
  const f = await harness(t, { mode: 'single' });
  f.dash.groups.set('origin', idle('origin'));
  const a = f.make();
  await f.write(a);
  assert.deepEqual(f.restarted(), ['origin']);
  await a.tick();
  assert.equal((await a.welcome(A1)).group, 'origin');
});

test('single mode: the Origin group is the one target and the DM group of a starter message', async (t) => {
  const f = await harness(t, { mode: 'single' });
  f.dash.groups.set('origin', idle('origin', { stateKind: 'working' }));
  const a = f.make();
  await f.write(a);
  const hold = await a.welcome(A1);
  assert.equal(hold.group, 'origin');
  assert.equal(dmGroupId('single', null), 'origin');
  assert.equal(dmGroupId('multi', 'c9'), 'openmax:dm-c9');
  assert.equal(dmGroupId('multi', null), null);
});

test('starter message: sent at once when its DM group is not running; held while it runs until its marker shows the template', async (t) => {
  const f = await harness(t);
  const a = f.make();
  f.dash.groups.set(OTHER, idle(OTHER));
  await f.write(a);
  assert.equal(await a.welcome(A1, { conversationId: 'cv-1' }), null, 'the DM group is not running');

  f.dash.groups.set(DM, idle(DM));
  f.advance(1000);
  await f.write(a);
  const hold = await a.welcome(A1, { conversationId: 'cv-1' });
  assert.deepEqual(hold, { until: f.clock.t + CONFIRM_WAIT_MS, group: DM });
  assert.ok(f.restarted().includes(DM), 'an idle DM group is restarted at once');
  assert.equal(a.holding(), 1);
  assert.equal(a.welcomeHold(A1), 'held');
  f.advance(3000);
  f.marker(DM, [[A1, sha('other')]]);
  assert.equal(a.welcomeHold(A1), 'held', 'the marker must show the written sha');
  f.marker(DM, [[A1, S1]]);
  assert.equal(a.welcomeHold(A1), 'confirmed');
  assert.equal(a.holding(), 0);
  assert.equal(f.alerts()[WELCOME_ALERT], undefined);
});

test('starter message: a busy DM group is checked every 5 s while the message is held and restarted once idle', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(DM, idle(DM, { stateKind: 'working' }));
  const a = f.make();
  await f.write(a);
  assert.ok(await a.welcome(A1, { conversationId: 'cv-1' }));
  const checks = () => f.dash.calls.filter((c) => c[0] === 'group' && c[1] === DM).length;
  const n = checks();
  f.advance(DM_RESTART_CHECK_MS - 1);
  await a.holdTick();
  assert.equal(checks(), n);
  f.advance(1);
  await a.holdTick();
  assert.equal(checks(), n + 1);
  f.dash.groups.set(DM, idle(DM));
  f.advance(DM_RESTART_CHECK_MS);
  await a.holdTick();
  assert.deepEqual(f.restarted(), [DM]);
  f.advance(DM_RESTART_CHECK_MS);
  await a.holdTick();
  assert.deepEqual(f.restarted(), [DM]);
});

test('starter message: released after 5 minutes without its marker, with the alert naming the group, the restart and the wait', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(DM, idle(DM, { stateKind: 'working' }));
  const a = f.make();
  await f.write(a);
  await a.welcome(A1, { conversationId: 'cv-1' });
  f.advance(CONFIRM_WAIT_MS - 1);
  assert.equal(a.welcomeHold(A1), 'held');
  f.advance(1);
  assert.equal(a.welcomeHold(A1), 'expired');
  assert.match(f.alerts()[WELCOME_ALERT].message, new RegExp(`group ${DM}.*restart: waiting_busy, waited 300 s`));
  assert.equal(a.welcomeHold(A1), 'lost');
});

test('starter message: sent at once with the alert when its DM cannot be named, and at once without when degraded', async (t) => {
  const f = await harness(t);
  f.dash.groups.set(DM, idle(DM));
  const a = f.make();
  await f.write(a);
  assert.equal(await a.welcome(A1, { conversationId: null }), null);
  assert.match(f.alerts()[WELCOME_ALERT].message, /dm_unresolved/);

  const g = await harness(t);
  g.dash.groups.set(DM, idle(DM));
  g.dash.failure = new DashboardError('dashboard POST /api/auth/token: not reachable', { kind: 'unreachable' });
  const b = g.make();
  await g.write(b);
  assert.equal(await b.welcome(A1, { conversationId: 'cv-1' }), null);
  assert.equal(g.alerts()[WELCOME_ALERT], undefined);

  const k = await harness(t);
  k.dash.groups.set(DM, idle(DM, { stateKind: 'working' }));
  const c = k.make();
  await k.write(c);
  assert.ok(await c.welcome(A1, { conversationId: 'cv-1' }));
  k.dash.groups.set(DM, idle(DM));
  k.dash.restartFailure = new DashboardError('dashboard POST: HTTP 401', { kind: 'credential', status: 401 });
  k.advance(DM_RESTART_CHECK_MS);
  await c.holdTick();
  assert.equal(c.welcomeHold(A1), 'degraded', 'a key refused while held releases the message without the note');
});

test('alerts are pushed as a warning at most once a day per type', () => {
  const set = new Map();
  const lines = [];
  const clock = { t: 0 };
  const al = createDailyAlerts({ state: { setAlert: (k, m) => set.set(k, m) }, logger: { warn: (l) => lines.push(['warn', l]), info: (l) => lines.push(['info', l]) }, now: () => clock.t });
  al.raise('x', 'one');
  al.raise('x', 'two');
  al.raise('y', 'three');
  clock.t += ALERT_PUSH_MS;
  al.raise('x', 'four');
  assert.deepEqual(lines.map((l) => l[0]), ['warn', 'info', 'warn', 'warn']);
  assert.equal(set.get('x'), 'four');
});

test('legacy path unchanged: without a session mode a write goes to the pending record and the Dashboard is never used', async (t) => {
  const f = await harness(t, { mode: 'legacy' });
  f.dash.groups.set(OTHER, idle(OTHER));
  const a = f.make();
  f.adopt(A1, S1);
  assert.equal(a.recordWrite({ adoptionId: A1, renderedSha: S1, at: new Date(f.clock.t).toISOString() }), 'pending');
  await a.settled();
  assert.deepEqual(f.state.read('activation', null).pending.targets, [{ adoption_id: A1, rendered_sha256: S1 }]);
  assert.equal(a.isPending(A1), true);
  assert.equal(a.groupMode(), null);
  assert.equal(await a.welcome(A1, { conversationId: 'cv-1' }), null, 'the runtime status is unknown: sent as before');
  await a.tick();
  assert.deepEqual(f.dash.calls, []);
  assert.equal(f.state.read('adoptions', {})[A1].written_at, undefined);
  assert.equal(fs.existsSync(path.join(f.dataDir, GROUP_MARKER_DIR)), false);
});

test('legacy path unchanged: without a session mode a removal goes to the pending record and the Dashboard is never used', async (t) => {
  const f = await harness(t, { mode: 'legacy' });
  f.dash.groups.set(OTHER, idle(OTHER));
  const a = f.make();
  assert.equal(a.recordRemove({ adoptionId: A1, at: new Date(f.clock.t).toISOString() }), undefined);
  await a.settled();
  assert.deepEqual(f.state.read('activation', null).pending.removed, [A1]);
  await a.tick();
  assert.deepEqual(f.dash.calls, []);
});

test('on 1.x the legacy record is left alone and holds nothing', async (t) => {
  const f = await harness(t, { mode: 'legacy' });
  const a = f.make();
  f.adopt(A1, S1);
  a.recordWrite({ adoptionId: A1, renderedSha: S1, at: new Date(f.clock.t).toISOString() });
  f.m.value = 'multi';
  assert.equal(a.isPending(A1), false);
  assert.equal(a.groupMode(), 'multi');
  await a.tick();
  assert.ok(f.state.read('activation', null).pending, 'kept for a return to the legacy path');
});
