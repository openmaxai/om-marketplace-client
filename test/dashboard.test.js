import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, mode, tmpHome } from './helpers.js';
import {
  CREDENTIAL_ALERT, CREDENTIAL_WARN_MS, DASHBOARD_TIMEOUT_MS, DashboardError, EXCHANGE_BACKOFF_MAX_MS, EXCHANGE_BACKOFF_MIN_MS, KEY_NAME, KEY_SCOPE,
  TOKEN_REFRESH_MARGIN_MS, createCredentialAlert, createDashboard, credentialUnavailable, dashboardAddress, dashboardConfigFile, keyFile, observation,
  readKey, removeKey, requestBlocker, writeKey, RESTART_IDLE_MIN_SECONDS, scopeCovers,
} from '../src/dashboard.js';

const KEY = 'zylos_ak_TESTKEY0123456789abcdef'; // gitleaks:allow (fake test fixture)
const KEY2 = 'zylos_ak_TESTKEY2222222222abcdef'; // gitleaks:allow (fake test fixture)
const tok = (n) => `zylos_st_TESTTOKEN${String(n).padStart(8, '0')}`;
const T0 = Date.parse('2026-11-30T00:00:00Z');

function setup({ dashboardConfig = undefined, key = KEY } = {}) {
  const zylosDir = tmpHome();
  const dataDir = path.join(tmpHome(), 'data');
  fs.mkdirSync(dataDir, { mode: 0o700 });
  if (dashboardConfig !== undefined) {
    fs.mkdirSync(path.dirname(dashboardConfigFile(zylosDir)), { recursive: true });
    fs.writeFileSync(dashboardConfigFile(zylosDir), typeof dashboardConfig === 'string' ? dashboardConfig : JSON.stringify(dashboardConfig));
  }
  if (key) writeKey(dataDir, key, { now: () => T0 });
  return { zylosDir, dataDir };
}

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const fail = (status, code) => json(status, { ok: false, error: { code, message: 'x' } });

// A fake Dashboard: answers the token exchange with a fresh token unless `exchange` says otherwise, and each GET with
// `routes[pathname]` (a function of the request). Records every call.
function fakeDashboard({ exchange = null, routes = {}, clock = { t: T0 } } = {}) {
  const calls = [];
  let issued = 0;
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const call = { url: u, method: init.method, auth: init.headers.Authorization, redirect: init.redirect };
    calls.push(call);
    if (u.pathname === '/api/auth/token') {
      if (exchange) return exchange(call, calls);
      issued += 1;
      return json(200, { ok: true, token: tok(issued), expires_at: new Date(clock.t + 86400_000).toISOString(), ttl_seconds: 86400, scope: KEY_SCOPE });
    }
    const route = routes[u.pathname];
    return route ? route(call, calls) : fail(404, 'not_found');
  };
  return { fetchImpl, calls, clock, exchanges: () => calls.filter((c) => c.url.pathname === '/api/auth/token'), gets: () => calls.filter((c) => c.method === 'GET') };
}

const make = (s, fake, extra = {}) => createDashboard({ zylosDir: s.zylosDir, dataDir: s.dataDir, fetchImpl: fake.fetchImpl, now: () => fake.clock.t, ...extra });

const GROUP = {
  id: 'openmax:dm-c1', presence: 'running', side: 'running', state: { kind: 'idle', since: '2026-11-30T00:00:00Z' }, duration: 400,
  flags: {}, currentAction: { tool: null, message: null, receivedAt: null }, run: { runId: 'run-1', sessionId: 'sess-1', createdAt: null },
  runtimeInfo: { runtime: 'claude' }, raw: 'not kept',
};

test('the address comes only from host and port of the Dashboard config, with defaults', () => {
  assert.deepEqual(dashboardAddress(setup().zylosDir), { host: '127.0.0.1', port: 3470, origin: 'http://127.0.0.1:3470' });
  assert.equal(dashboardAddress(setup({ dashboardConfig: { host: '127.0.0.1', port: 3471, auth: { password_hash: 'h' } } }).zylosDir).origin, 'http://127.0.0.1:3471');
  assert.equal(dashboardAddress(setup({ dashboardConfig: { port: '3472' } }).zylosDir).origin, 'http://127.0.0.1:3472');
  assert.equal(dashboardAddress(setup({ dashboardConfig: { host: 'localhost' } }).zylosDir).origin, 'http://localhost:3470');
  assert.equal(dashboardAddress(setup({ dashboardConfig: { host: '0.0.0.0' } }).zylosDir).origin, 'http://127.0.0.1:3470');
  assert.equal(dashboardAddress(setup({ dashboardConfig: { host: '::' } }).zylosDir).origin, 'http://[::1]:3470');
  assert.equal(dashboardAddress(setup({ dashboardConfig: { host: '::1', port: 4000 } }).zylosDir).origin, 'http://[::1]:4000');
  for (const bad of [{ host: 'evil.test/x', port: 0 }, { host: 'a b', port: 70000 }, { host: 7, port: 1.5 }, { host: '', port: '-1' }]) {
    assert.equal(dashboardAddress(setup({ dashboardConfig: bad }).zylosDir).origin, 'http://127.0.0.1:3470', JSON.stringify(bad));
  }
  assert.equal(dashboardAddress(setup({ dashboardConfig: '{oops' }).zylosDir).origin, 'http://127.0.0.1:3470');
});

test('a Dashboard host that is not a loopback address is never contacted: the key is not sent and the Dashboard counts as unusable', async () => {
  for (const host of ['10.0.0.5', 'dashboard.example.com', 'fe80::1', '127.0.0.2']) {
    const s = setup({ dashboardConfig: { host } });
    assert.equal(dashboardAddress(s.zylosDir).origin, null, host);
    const fake = fakeDashboard();
    const d = make(s, fake);
    for (const call of [() => d.check(), () => d.group('origin'), () => d.runningGroups(), () => d.restart('origin', { runId: 'run-1' })]) {
      const err = await call().catch((e) => e);
      assert.equal(err.kind, 'not_local', host);
      assert.ok(credentialUnavailable(err));
    }
    assert.deepEqual(fake.calls, [], `nothing sent to ${host}`);
  }
  const state = { alerts: {}, setAlert(k, m) { this.alerts[k] = m; return true; }, clearAlert() {} };
  const lines = [];
  createCredentialAlert({ state, logger: { warn: (l) => lines.push(l), info: () => {} } })
    .unavailable(new DashboardError('dashboard host 10.0.0.5 is not a loopback address; not used', { kind: 'not_local' }));
  assert.match(state.alerts[CREDENTIAL_ALERT], /not a loopback address.*only to 127\.0\.0\.1, ::1 or localhost/);
});

test('the key file is written 0600 with name, scope and creation time; an unusable file reads as no key', () => {
  const s = setup();
  assert.equal(mode(keyFile(s.dataDir)), 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(keyFile(s.dataDir), 'utf8')), { name: KEY_NAME, scope: KEY_SCOPE, key: KEY, created_at: new Date(T0).toISOString() });
  assert.equal(readKey(s.dataDir).key, KEY);
  assert.throws(() => writeKey(s.dataDir, 'not-a-key'));
  fs.chmodSync(keyFile(s.dataDir), 0o644);
  assert.equal(readKey(s.dataDir), null, 'readable by others');
  fs.writeFileSync(keyFile(s.dataDir), JSON.stringify({ key: 'zylos_st_session' }), { mode: 0o600 });
  fs.chmodSync(keyFile(s.dataDir), 0o600);
  assert.equal(readKey(s.dataDir), null, 'not an API key');
  removeKey(s.dataDir);
  removeKey(s.dataDir);
  assert.equal(readKey(s.dataDir), null);
  const link = setup({ key: null });
  fs.symlinkSync(keyFile(s.dataDir), keyFile(link.dataDir));
  assert.equal(readKey(link.dataDir), null, 'a symlink');
});

test('the key is exchanged once for a token kept in memory; requests carry only the token', async () => {
  const s = setup({ dashboardConfig: { port: 3471 } });
  const fake = fakeDashboard({ routes: { '/api/groups/openmax%3Adm-c1': () => json(200, GROUP) } });
  const d = make(s, fake);
  const g = await d.group('openmax:dm-c1');
  await d.group('openmax:dm-c1');
  assert.equal(fake.exchanges().length, 1);
  assert.equal(fake.exchanges()[0].auth, `Bearer ${KEY}`);
  assert.equal(fake.exchanges()[0].url.origin, 'http://127.0.0.1:3471');
  assert.deepEqual(fake.gets().map((c) => c.auth), [`Bearer ${tok(1)}`, `Bearer ${tok(1)}`]);
  assert.ok(fake.calls.every((c) => c.redirect === 'manual'));
  assert.equal(fake.gets()[0].url.search, '', 'no extras requested for a non-Origin group');
  assert.deepEqual(g, {
    id: 'openmax:dm-c1', presence: 'running', stateKind: 'idle', stale: false, duration: 400, tool: null, flags: [], runId: 'run-1', sessionId: 'sess-1', runtime: 'claude',
  });
  assert.deepEqual(fs.readdirSync(s.dataDir), ['dashboard-key.json'], 'the token is not written');
});

test('the Origin detail is read without its optional extras', async () => {
  const s = setup();
  const fake = fakeDashboard({ routes: { '/api/groups/origin': () => json(200, { ...GROUP, id: 'origin' }) } });
  assert.equal((await make(s, fake).group('origin')).id, 'origin');
  assert.equal(fake.gets()[0].url.search, '?include=');
});

test('the token is exchanged again an hour before it expires', async () => {
  const s = setup();
  const fake = fakeDashboard({ routes: { '/api/groups/origin': () => json(200, GROUP) } });
  const d = make(s, fake);
  await d.check();
  fake.clock.t += 86400_000 - TOKEN_REFRESH_MARGIN_MS - 1;
  await d.check();
  assert.equal(fake.exchanges().length, 1);
  fake.clock.t += 1;
  await d.group('origin');
  assert.equal(fake.exchanges().length, 2);
  assert.equal(fake.gets()[0].auth, `Bearer ${tok(2)}`);
});

test('a token without an expiry falls back to ttl_seconds', async () => {
  const s = setup();
  const fake = fakeDashboard({ exchange: () => json(200, { ok: true, token: tok(9), ttl_seconds: 7200 }) });
  const d = make(s, fake);
  await d.check();
  fake.clock.t += 7200_000 - TOKEN_REFRESH_MARGIN_MS - 1;
  await d.check();
  assert.equal(fake.exchanges().length, 1);
  fake.clock.t += 1;
  await d.check();
  assert.equal(fake.exchanges().length, 2);
});

test('a 401 on a read exchanges the key again and retries once', async () => {
  const s = setup();
  let n = 0;
  const fake = fakeDashboard({ routes: { '/api/groups/origin': () => (++n === 1 ? fail(401, 'unauthorized') : json(200, GROUP)) } });
  const d = make(s, fake);
  assert.equal((await d.group('origin')).runId, 'run-1');
  assert.deepEqual(fake.gets().map((c) => c.auth), [`Bearer ${tok(1)}`, `Bearer ${tok(2)}`]);

  const always = fakeDashboard({ routes: { '/api/groups/origin': () => fail(401, 'unauthorized') } });
  const err = await make(setup(), always).group('origin').catch((e) => e);
  assert.ok(err instanceof DashboardError);
  assert.deepEqual([err.kind, err.status, err.code], ['credential', 401, 'unauthorized']);
  assert.equal(always.gets().length, 2, 'retried once only');
  assert.ok(credentialUnavailable(err));
});

test('errors are classified: refused key, missing scope, unreachable, not found, unavailable, invalid', async () => {
  const cases = [
    [{ exchange: () => fail(401, 'invalid_api_key') }, 'credential', 'invalid_api_key'],
    [{ routes: { '/api/groups/origin': () => fail(403, 'insufficient_scope') } }, 'credential', 'insufficient_scope'],
    [{ exchange: () => { throw new TypeError('fetch failed'); } }, 'unreachable', 'NETWORK_ERROR'],
    [{ exchange: () => fail(503, 'unavailable') }, 'unreachable', 'unavailable'],
    [{ exchange: () => new Response(null, { status: 302, headers: { location: 'http://x/' } }) }, 'unreachable', 'REDIRECT_REFUSED'],
    [{ exchange: () => json(200, { ok: true, token: 'nope' }) }, 'invalid', null],
    [{ routes: { '/api/groups/origin': () => fail(404, 'GROUP_NOT_FOUND') } }, 'not_found', 'GROUP_NOT_FOUND'],
    [{ routes: { '/api/groups/origin': () => fail(502, 'GROUP_CATALOG_UNREADABLE') } }, 'unavailable', 'GROUP_CATALOG_UNREADABLE'],
    [{ routes: { '/api/groups/origin': () => fail(400, 'SESSION_GROUP_INVALID') } }, 'invalid', 'SESSION_GROUP_INVALID'],
    [{ routes: { '/api/groups/origin': () => new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } }) } }, 'invalid', null],
  ];
  for (const [opts, kind, code] of cases) {
    const err = await make(setup(), fakeDashboard(opts)).group('origin').catch((e) => e);
    assert.ok(err instanceof DashboardError, `${kind} ${code}: ${err}`);
    assert.deepEqual([err.kind, err.code], [kind, code]);
    assert.equal(credentialUnavailable(err), ['credential', 'unreachable'].includes(kind));
    assert.ok(!err.message.includes(KEY) && !err.message.includes('zylos_st_'), 'no credential in the message');
  }
  const none = await make(setup({ key: null }), fakeDashboard()).check().catch((e) => e);
  assert.equal(none.kind, 'no_credential');
  assert.ok(credentialUnavailable(none));
  assert.equal(credentialUnavailable(new Error('x')), false);
});

test('a request that does not answer in time is ended and classified unreachable', async () => {
  const s = setup();
  const fetchImpl = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
  // The timeout timer does not hold the event loop open by itself.
  const keep = setInterval(() => {}, 1000);
  const err = await createDashboard({ zylosDir: s.zylosDir, dataDir: s.dataDir, fetchImpl, timeoutMs: 50 }).check().catch((e) => e).finally(() => clearInterval(keep));
  assert.deepEqual([err.kind, err.code], ['unreachable', 'TIMEOUT']);
  assert.equal(DASHBOARD_TIMEOUT_MS, 10_000);
});

test('a failed exchange is not retried before its backoff, which doubles up to 30 minutes; a new key is tried at once', async () => {
  const s = setup();
  let ok = false;
  const fake = fakeDashboard({ exchange: () => (ok ? json(200, { ok: true, token: tok(5), ttl_seconds: 86400 }) : fail(401, 'invalid_api_key')) });
  const d = make(s, fake);
  const tries = async () => { await d.check().catch(() => {}); return fake.exchanges().length; };
  assert.equal(await tries(), 1);
  assert.equal(await tries(), 1, 'within the backoff');
  let wait = EXCHANGE_BACKOFF_MIN_MS;
  for (let n = 2; n <= 8; n++) {
    fake.clock.t += wait - 1;
    assert.equal(await tries(), n - 1);
    fake.clock.t += 1;
    assert.equal(await tries(), n);
    wait = Math.min(wait * 2, EXCHANGE_BACKOFF_MAX_MS);
  }
  assert.equal(wait, EXCHANGE_BACKOFF_MAX_MS);
  writeKey(s.dataDir, KEY2);
  ok = true;
  await d.check();
  assert.equal(fake.exchanges().at(-1).auth, `Bearer ${KEY2}`);
  fake.clock.t += 1;
  await d.check();
  assert.equal(fake.exchanges().length, 9, 'a success ends the backoff and the token is reused');
});

test('concurrent reads share one exchange', async () => {
  const s = setup();
  const fake = fakeDashboard({ routes: { '/api/groups/origin': () => json(200, GROUP) } });
  const d = make(s, fake);
  await Promise.all([d.group('origin'), d.group('origin'), d.check()]);
  assert.equal(fake.exchanges().length, 1);
});

test('the running list is read page by page', async () => {
  const s = setup();
  const rows = (ids) => ids.map((id) => ({ id, state: { kind: 'working', since: null }, duration: 5, flags: { queued: { count: 1 } }, currentAction: { tool: 'Bash' } }));
  const fake = fakeDashboard({
    routes: {
      '/api/groups': (c) => (c.url.searchParams.get('cursor') === 'p2'
        ? json(200, { items: rows(['b']), nextCursor: null, listKnown: false })
        : json(200, { items: rows(['origin', 'a']), nextCursor: 'p2', listKnown: true })),
    },
  });
  const { groups, listKnown } = await make(s, fake).runningGroups();
  assert.deepEqual(groups.map((g) => g.id), ['origin', 'a', 'b']);
  assert.equal(listKnown, false);
  assert.deepEqual(groups[0], { id: 'origin', presence: 'running', stateKind: 'working', stale: false, duration: 5, tool: 'Bash', flags: ['queued'], runId: null, sessionId: null, runtime: null });
  assert.deepEqual(fake.gets().map((c) => [c.url.searchParams.get('side'), c.url.searchParams.get('limit'), c.url.searchParams.get('cursor')]),
    [['running', '100', null], ['running', '100', 'p2']]);
  const bad = fakeDashboard({ routes: { '/api/groups': () => json(200, { nextCursor: null }) } });
  assert.equal((await make(setup(), bad).runningGroups().catch((e) => e)).kind, 'invalid');
});

test('an observation keeps only known values; anything else reads as unknown or absent', () => {
  assert.deepEqual(observation(null, 'x'), {
    id: 'x', presence: 'unknown', stateKind: 'unknown', stale: false, duration: null, tool: null, flags: [], runId: null, sessionId: null, runtime: null,
  });
  const g = observation({ presence: 'gone', state: { kind: 'idle', stale: true }, duration: '9', flags: { blocked: { reason: 'auth_failed' }, other: {}, queued: false }, run: { runId: '' } });
  assert.deepEqual([g.presence, g.stateKind, g.stale, g.duration, g.flags, g.runId], ['unknown', 'idle', true, null, ['blocked'], null]);
});

test('restart preconditions, the same for every group: running with a run, idle 5 s and not stale, no tool, no flag that holds it', () => {
  const base = observation(GROUP);
  const with_ = (over) => ({ ...base, ...over });
  assert.equal(RESTART_IDLE_MIN_SECONDS, 5);
  assert.equal(requestBlocker(base), null);
  assert.equal(requestBlocker(with_({ presence: 'starting' })), 'not_running');
  assert.equal(requestBlocker(with_({ presence: 'not_running' })), 'not_running');
  assert.equal(requestBlocker(with_({ runId: null })), 'no_run');
  assert.equal(requestBlocker(with_({ stale: true })), 'unknown');
  assert.equal(requestBlocker(with_({ stateKind: 'unknown' })), 'unknown');
  assert.equal(requestBlocker(with_({ stateKind: 'working' })), 'busy');
  assert.equal(requestBlocker(with_({ stateKind: 'starting' })), 'busy');
  assert.equal(requestBlocker(with_({ duration: 4 })), 'idle_short');
  assert.equal(requestBlocker(with_({ duration: null })), 'idle_short');
  assert.equal(requestBlocker(with_({ duration: 5 })), null);
  assert.equal(requestBlocker(with_({ tool: 'Bash' })), 'tool_running');
  assert.equal(requestBlocker(with_({ flags: ['blocked'] })), 'blocked');
  assert.equal(requestBlocker(with_({ flags: ['queued'] })), 'queued');
  assert.equal(requestBlocker(with_({ flags: ['noResponse'] })), 'no_response');
  assert.equal(requestBlocker(with_({ flags: ['startFailed', 'unreadable'] })), null);
});

test('the scope is compared as a set; an exchange whose scope lacks groups.control is a refused credential', async () => {
  assert.equal(scopeCovers('groups.control,groups.read'), true);
  assert.equal(scopeCovers('groups.read, groups.control,instance.read'), true);
  assert.equal(scopeCovers('groups.read'), false);
  assert.equal(scopeCovers('read'), false);
  assert.equal(scopeCovers(null), false);
  const narrow = fakeDashboard({ exchange: () => json(200, { ok: true, token: tok(1), ttl_seconds: 86400, scope: 'groups.read' }) });
  const err = await make(setup(), narrow).check().catch((e) => e);
  assert.deepEqual([err.kind, err.code], ['credential', 'insufficient_scope']);
  assert.ok(credentialUnavailable(err));
});

const RESTART = '/api/groups/openmax%3Adm-c1/actions/restart';
const restartWith = async (answer) => {
  const fake = fakeDashboard({ routes: { [RESTART]: answer } });
  const res = await make(setup(), fake).restart('openmax:dm-c1', { runId: 'run-1', sessionId: 'sess-1' }).catch((e) => e);
  return { res, posts: fake.calls.filter((c) => c.method === 'POST' && c.url.pathname === RESTART), fake };
};

test('a restart is posted once with the observed run and session, and its answer mapped to an outcome', async () => {
  const bodies = [];
  const { res, posts } = await restartWith((c) => { bodies.push(c); return json(200, { ok: true, requestId: 'r-1', submission: 'accepted' }); });
  assert.deepEqual(res, { outcome: 'accepted', reason: null, requestId: 'r-1' });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].auth, `Bearer ${tok(1)}`);
  const cases = [
    [() => json(200, { ok: false, submission: 'rejected', rejectionCode: 'manual_restart_pending' }), 'rejected', 'manual_restart_pending'],
    [() => json(409, { ok: false, submission: 'rejected', rejectionCode: 'not_ready', error: { code: 'not_ready' } }), 'rejected', 'not_ready'],
    [() => json(409, { ok: false, error: { code: 'not_multi', message: 'x' } }), 'rejected', 'not_multi'],
    [() => json(200, { ok: false, submission: 'not_submitted' }), 'not_submitted', null],
    [() => json(502, { ok: false, submission: 'unknown', unknown: true, completion: 'unknown' }), 'unknown', null],
    [() => fail(502, 'RESULT_UNKNOWN'), 'unknown', 'RESULT_UNKNOWN'],
    [() => json(200, { ok: true }), 'unknown', null],
    [() => fail(409, 'stale_target'), 'stale_target', 'stale_target'],
    [() => json(409, { ok: false, submission: 'rejected', rejectionCode: 'identity_unavailable' }), 'identity_unavailable', 'identity_unavailable'],
    [() => json(200, { ok: false, submission: 'rejected', rejectionCode: 'already_stopped' }), 'already_stopped', 'already_stopped'],
    [() => fail(404, 'not_found'), 'rejected', 'not_found'],
  ];
  for (const [answer, outcome, reason] of cases) {
    const r = await restartWith(answer);
    assert.deepEqual([r.res.outcome, r.res.reason], [outcome, reason], JSON.stringify(answer()));
    assert.equal(r.posts.length, 1, 'never sent twice');
  }
});

test('a restart whose outcome is unknown, or whose key is refused, is never sent again', async () => {
  const slow = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
  const s = setup();
  let posts = 0;
  const fetchImpl = async (url, init) => {
    if (new URL(url).pathname === '/api/auth/token') return json(200, { ok: true, token: tok(1), ttl_seconds: 86400, scope: KEY_SCOPE });
    posts += 1;
    return slow(url, init);
  };
  const keep = setInterval(() => {}, 1000);
  const res = await createDashboard({ zylosDir: s.zylosDir, dataDir: s.dataDir, fetchImpl, timeoutMs: 50 })
    .restart('origin', { runId: 'run-1' }).finally(() => clearInterval(keep));
  assert.deepEqual([res.outcome, res.reason, posts], ['unknown', 'TIMEOUT', 1]);
  for (const [answer, code] of [[() => fail(401, 'invalid_session'), 'invalid_session'], [() => fail(403, 'insufficient_scope'), 'insufficient_scope']]) {
    const r = await restartWith(answer);
    assert.ok(r.res instanceof DashboardError);
    assert.deepEqual([r.res.kind, r.res.code, r.posts.length], ['credential', code, 1]);
  }
  const down = await restartWith(() => { throw new TypeError('fetch failed'); });
  assert.deepEqual([down.res.kind, down.posts.length], ['unreachable', 1]);
});

test('the client only ever posts restart: no interrupt or chop-chop call in the source', () => {
  const src = fs.readdirSync(path.join(ROOT, 'src'), { recursive: true })
    .filter((f) => f.endsWith('.js')).map((f) => fs.readFileSync(path.join(import.meta.dirname, '..', 'src', f), 'utf8')).join('\n');
  assert.ok(src.includes('/actions/restart'));
  assert.doesNotMatch(src, /actions\/interrupt|actions\/chop-chop|chop-chop|['"`]interrupt['"`]/);
});

test('the credential alert is raised with its fix, logged at most once a day per reason, and cleared once usable', () => {
  const alerts = new Map();
  const state = {
    setAlert: (k, m) => { const added = !alerts.has(k); alerts.set(k, m); return added; },
    clearAlert: (k) => alerts.delete(k),
  };
  const lines = [];
  const logger = { warn: (l) => lines.push(['warn', l]), info: (l) => lines.push(['info', l]) };
  const clock = { t: T0 };
  const a = createCredentialAlert({ state, logger, now: () => clock.t });
  const none = new DashboardError('no Dashboard API key', { kind: 'no_credential' });
  a.unavailable(none);
  a.unavailable(none);
  assert.equal(lines.length, 1);
  assert.match(alerts.get(CREDENTIAL_ALERT), /post-upgrade/);
  clock.t += CREDENTIAL_WARN_MS - 1;
  a.unavailable(none);
  assert.equal(lines.length, 1);
  clock.t += 1;
  a.unavailable(none);
  assert.equal(lines.length, 2);
  a.unavailable(new DashboardError('dashboard POST /api/auth/token: not reachable', { kind: 'unreachable' }));
  assert.equal(lines.length, 3, 'a new reason is logged');
  assert.match(alerts.get(CREDENTIAL_ALERT), /not reachable.*dashboard service/);
  a.available();
  assert.equal(alerts.has(CREDENTIAL_ALERT), false);
  assert.deepEqual(lines.at(-1)[0], 'info');
  a.available();
  assert.equal(lines.length, 4);
});
