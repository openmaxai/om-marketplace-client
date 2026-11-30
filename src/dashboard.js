import fs from 'node:fs';
import path from 'node:path';
import { sendJson } from './http.js';
import { readJson, writeJsonAtomic } from './state.js';

// Client of the zylos 1.x Dashboard API through an API key limited to groups.read and groups.control: session group
// observations, and the restart of a group. The key is exchanged for a session token, which is kept in memory only.

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 3470;
export const DASHBOARD_TIMEOUT_MS = 10_000;
// A token is exchanged again this long before it expires.
export const TOKEN_REFRESH_MARGIN_MS = 60 * 60 * 1000;
// Used when the exchange answer gives no expiry.
export const DEFAULT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
// After a failed exchange no request is made for this long, doubling per failure up to EXCHANGE_BACKOFF_MAX_MS.
export const EXCHANGE_BACKOFF_MIN_MS = 60 * 1000;
export const EXCHANGE_BACKOFF_MAX_MS = 30 * 60 * 1000;
export const KEY_NAME = 'om-marketplace-client';
export const KEY_SCOPE = 'groups.read,groups.control';
// A group is restarted only after it has been idle this long.
export const RESTART_IDLE_MIN_SECONDS = 5;
export const KEY_FILE = 'dashboard-key.json';
export const CREDENTIAL_ALERT = 'dashboard_credential_unavailable';
// At most one warning per this period while the credential stays unavailable.
export const CREDENTIAL_WARN_MS = 24 * 60 * 60 * 1000;
const PAGE_LIMIT = 100;
const MAX_PAGES = 50;
const KEY_RE = /^zylos_ak_[A-Za-z0-9_-]{8,200}$/;
const TOKEN_RE = /^zylos_st_[A-Za-z0-9_-]{8,200}$/;
const HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
const IPV6_RE = /^[0-9A-Fa-f:.]{2,45}$/;
const CODE_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const WILDCARD = { '0.0.0.0': '127.0.0.1', '::': '::1' };
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
const PRESENCE = new Set(['running', 'starting', 'not_running', 'unknown']);
const STATE_KINDS = new Set(['working', 'idle', 'starting', 'stopping', 'offline', 'unknown']);
const FLAGS = ['queued', 'blocked', 'waitingSlot', 'startFailed', 'unreadable', 'noResponse'];
const SUBMISSIONS = new Set(['accepted', 'rejected', 'not_submitted', 'unknown']);
const REQUIRED_SCOPES = KEY_SCOPE.split(',');

// True when a scope (comma separated, in any order) grants every permission of KEY_SCOPE.
export function scopeCovers(scope) {
  if (typeof scope !== 'string') return false;
  const have = new Set(scope.split(',').map((x) => x.trim()));
  return REQUIRED_SCOPES.every((x) => have.has(x));
}

export const dashboardConfigFile = (zylosDir) => path.join(zylosDir, 'components', 'dashboard', 'config.json');
export const keyFile = (dataDir) => path.join(dataDir, KEY_FILE);

// Only host and port are read from the Dashboard config; any other field (the password hash among them) is not kept.
// A missing, unreadable or invalid value falls back to its default; a wildcard listen address is reached on loopback.
// The key travels over plain HTTP, so a host other than LOOPBACK gives origin null (not used).
export function dashboardAddress(zylosDir) {
  let cfg = null;
  try { cfg = JSON.parse(fs.readFileSync(dashboardConfigFile(zylosDir), 'utf8')); } catch { /* defaults */ }
  const rawHost = typeof cfg?.host === 'string' ? cfg.host.trim() : '';
  let host = WILDCARD[rawHost] ?? rawHost;
  if (!HOST_RE.test(host) && !(host.includes(':') && IPV6_RE.test(host))) host = DEFAULT_HOST;
  const n = typeof cfg?.port === 'string' && /^\d{1,5}$/.test(cfg.port) ? Number(cfg.port) : cfg?.port;
  const port = Number.isInteger(n) && n >= 1 && n <= 65535 ? n : DEFAULT_PORT;
  if (!LOOPBACK.has(host.toLowerCase())) return { host, port, origin: null };
  return { host, port, origin: `http://${host.includes(':') ? `[${host}]` : host}:${port}` };
}

// The origin of the Dashboard; throws a not_local DashboardError when its host is not a loopback address.
function originOf(zylosDir) {
  const { host, origin } = dashboardAddress(zylosDir);
  if (!origin) throw new DashboardError(`dashboard host ${host} is not a loopback address; not used`, { kind: 'not_local' });
  return origin;
}

// The stored key record {name, scope, key, created_at}, or null when there is none or it is unusable (not a regular
// file, readable by others, or not a key).
export function readKey(dataDir) {
  const file = keyFile(dataDir);
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || (process.platform !== 'win32' && (st.mode & 0o077) !== 0)) return null;
    const rec = readJson(file, null);
    return rec && typeof rec === 'object' && typeof rec.key === 'string' && KEY_RE.test(rec.key) ? rec : null;
  } catch {
    return null;
  }
}

export function writeKey(dataDir, key, { now = Date.now } = {}) {
  if (!KEY_RE.test(key)) throw new Error('not a Dashboard API key');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  writeJsonAtomic(keyFile(dataDir), { name: KEY_NAME, scope: KEY_SCOPE, key, created_at: new Date(now()).toISOString() });
}

export function removeKey(dataDir) {
  fs.rmSync(keyFile(dataDir), { force: true });
}

// kind: 'no_credential' (no usable key file), 'not_local' (the configured host is not a loopback address), 'credential'
// (key refused: 401, or 403 insufficient_scope), 'unreachable'
// (network error, timeout, redirect, 5xx on the exchange), 'not_found' (404), 'unavailable' (5xx on a read, such as
// an unreadable group catalog), 'invalid' (other refusal, or an answer that cannot be read). Messages carry the
// method, path, status and code only.
export class DashboardError extends Error {
  constructor(message, { kind, status = 0, code = null } = {}) {
    super(message);
    this.name = 'DashboardError';
    Object.assign(this, { kind, status, code });
  }
}

// True when the error means no group can be restarted at all; the other kinds concern one request.
export const credentialUnavailable = (err) => err instanceof DashboardError && ['no_credential', 'not_local', 'credential', 'unreachable'].includes(err.kind);

const errorCode = (data) => {
  const c = data?.error?.code ?? data?.code;
  return typeof c === 'string' && CODE_RE.test(c) ? c : null;
};

function classify(label, r, { exchange = false } = {}) {
  const code = errorCode(r.data);
  let kind = 'invalid';
  if (r.status === 401 || (r.status === 403 && code === 'insufficient_scope')) kind = 'credential';
  else if (r.status === 404) kind = 'not_found';
  else if (r.status >= 500) kind = exchange ? 'unreachable' : 'unavailable';
  return new DashboardError(`${label}: HTTP ${r.status}${code ? ` ${code}` : ''}`, { kind, status: r.status, code });
}

const str = (v) => (typeof v === 'string' && v ? v : null);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// The fields of a group observation (detail or running list row) used to decide on a restart.
export function observation(raw, id = null) {
  const g = raw && typeof raw === 'object' ? raw : {};
  const flags = g.flags && typeof g.flags === 'object' && !Array.isArray(g.flags) ? g.flags : {};
  const run = g.run && typeof g.run === 'object' ? g.run : null;
  return {
    id: str(g.id) ?? id,
    presence: PRESENCE.has(g.presence) ? g.presence : 'unknown',
    stateKind: STATE_KINDS.has(g.state?.kind) ? g.state.kind : 'unknown',
    stale: g.state?.stale === true,
    duration: num(g.duration),
    tool: str(g.currentAction?.tool),
    flags: FLAGS.filter((k) => flags[k] != null && flags[k] !== false),
    runId: str(run?.runId),
    sessionId: str(run?.sessionId),
    runtime: str(g.runtimeInfo?.runtime) ?? str(g.runtime),
  };
}

// Why the group may not be restarted now, or null when it may: it must be running with a known run, idle for minIdle
// seconds (not stale), with no tool running and no blocked, queued or noResponse flag.
export function requestBlocker(g, { minIdle = RESTART_IDLE_MIN_SECONDS } = {}) {
  if (g.presence !== 'running') return 'not_running';
  if (!g.runId) return 'no_run';
  if (g.stale || g.stateKind === 'unknown') return 'unknown';
  if (g.stateKind !== 'idle') return 'busy';
  if (!(g.duration >= minIdle)) return 'idle_short';
  if (g.tool !== null) return 'tool_running';
  if (g.flags.includes('blocked')) return 'blocked';
  if (g.flags.includes('queued')) return 'queued';
  if (g.flags.includes('noResponse')) return 'no_response';
  return null;
}

const reasonOf = (data) => [data?.rejectionCode, data?.reason, errorCode(data)].find((c) => typeof c === 'string' && CODE_RE.test(c)) ?? null;

// The outcome of a restart answer: accepted, rejected, not_submitted, unknown, stale_target (the run changed since it
// was read), identity_unavailable (the session changed, or the run is not readable yet) or already_stopped.
function restartOutcome(r) {
  const reason = reasonOf(r.data);
  const submission = SUBMISSIONS.has(r.data?.submission) ? r.data.submission : null;
  const requestId = str(r.data?.requestId);
  const lower = reason?.toLowerCase();
  if (lower === 'stale_target' || reason === 'TARGET_MISMATCH') return { outcome: 'stale_target', reason, requestId };
  if (lower === 'identity_unavailable' || lower === 'already_stopped') return { outcome: lower, reason, requestId };
  if (submission && (submission !== 'accepted' || (r.status >= 200 && r.status < 300))) return { outcome: submission, reason, requestId };
  if (r.status >= 500 || r.data?.unknown === true || reason === 'RESULT_UNKNOWN' || (r.status >= 200 && r.status < 300)) {
    return { outcome: 'unknown', reason, requestId };
  }
  return { outcome: 'rejected', reason: reason ?? `http_${r.status}`, requestId };
}

// group(id) reads one group's detail; runningGroups() all running groups ({groups, listKnown}); restart(id, run) asks
// for the restart of the group's observed run; check() makes sure a token is held (exchanging the key when needed) and
// throws as a request would.
export function createDashboard({
  zylosDir, dataDir, fetchImpl = globalThis.fetch, now = Date.now, timeoutMs = DASHBOARD_TIMEOUT_MS, signal = null,
}) {
  let token = null;
  let failures = 0;
  let retryAt = 0;
  let lastError = null;
  let failedKey = null;
  let exchanging = null;

  const send = (url, method, headers, label) => sendJson({ fetchImpl, url, method, headers, timeoutMs, label, signal }).catch((err) => {
    throw new DashboardError(`${label}: ${err.code === 'TIMEOUT' ? 'timed out' : err.code === 'REDIRECT_REFUSED' ? 'redirect refused' : 'not reachable'}`,
      { kind: 'unreachable', status: err.status ?? 0, code: err.code ?? null });
  });

  async function exchange() {
    const rec = readKey(dataDir);
    if (!rec) throw new DashboardError('no Dashboard API key', { kind: 'no_credential' });
    // A new key (issued again by the install hooks) is tried at once, whatever the backoff.
    if (now() < retryAt && rec.key === failedKey) throw lastError;
    const origin = originOf(zylosDir);
    const label = 'dashboard POST /api/auth/token';
    try {
      const r = await send(new URL('/api/auth/token', origin), 'POST', { Authorization: `Bearer ${rec.key}`, Accept: 'application/json' }, label);
      if (r.status !== 200) throw classify(label, r, { exchange: true });
      const t = r.data?.token;
      if (typeof t !== 'string' || !TOKEN_RE.test(t)) throw new DashboardError(`${label}: no token in the answer`, { kind: 'invalid', status: r.status });
      const exp = Date.parse(r.data.expires_at);
      const ttl = num(r.data.ttl_seconds);
      const expiresAt = Number.isFinite(exp) ? exp : now() + (ttl !== null && ttl > 0 ? ttl * 1000 : DEFAULT_TOKEN_TTL_MS);
      if (typeof r.data.scope === 'string' && !scopeCovers(r.data.scope)) {
        throw new DashboardError(`${label}: the key lacks ${KEY_SCOPE}`, { kind: 'credential', status: r.status, code: 'insufficient_scope' });
      }
      token = { value: t, refreshAt: expiresAt - TOKEN_REFRESH_MARGIN_MS };
      failures = 0;
      retryAt = 0;
      lastError = null;
      failedKey = null;
      return token.value;
    } catch (err) {
      token = null;
      failures += 1;
      retryAt = now() + Math.min(EXCHANGE_BACKOFF_MIN_MS * 2 ** (failures - 1), EXCHANGE_BACKOFF_MAX_MS);
      lastError = err;
      failedKey = rec.key;
      throw err;
    }
  }

  function getToken(force = false) {
    if (!force && token && now() < token.refreshAt) return Promise.resolve(token.value);
    exchanging ??= exchange().finally(() => { exchanging = null; });
    return exchanging;
  }

  async function get(pathname, query = {}) {
    const url = new URL(pathname, originOf(zylosDir));
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v));
    const label = `dashboard GET ${pathname}`;
    const call = async (force) => {
      const t = await getToken(force);
      return { t, r: await send(url, 'GET', { Authorization: `Bearer ${t}`, Accept: 'application/json' }, label) };
    };
    let { t, r } = await call(false);
    if (r.status === 401) {
      if (token?.value === t) token = null;
      ({ r } = await call(true));
    }
    if (r.status !== 200) throw classify(label, r);
    if (!r.data || typeof r.data !== 'object' || Array.isArray(r.data)) throw new DashboardError(`${label}: answer unreadable`, { kind: 'invalid', status: r.status });
    return r.data;
  }

  return {
    async check() {
      await getToken();
    },
    // The Origin keeps its extras by default; an empty include leaves them out.
    async group(id) {
      if (typeof id !== 'string' || !id) throw new TypeError('invalid group id');
      return observation(await get(`/api/groups/${encodeURIComponent(id)}`, id === 'origin' ? { include: '' } : {}), id);
    },
    async runningGroups() {
      const groups = [];
      let listKnown = true;
      let cursor = null;
      for (let page = 0; page < MAX_PAGES; page++) {
        const d = await get('/api/groups', { side: 'running', limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) });
        if (!Array.isArray(d.items)) throw new DashboardError('dashboard GET /api/groups: answer unreadable', { kind: 'invalid', status: 200 });
        for (const row of d.items) groups.push({ ...observation(row), presence: 'running' });
        if (d.listKnown === false) listKnown = false;
        cursor = str(d.nextCursor);
        if (!cursor) return { groups, listKnown };
      }
      return { groups, listKnown: false };
    },
    // Sent once, never repeated: a 401 or 403 insufficient_scope, or a Dashboard not reachable, throws; a timeout is
    // an unknown outcome. Resolves to {outcome, reason, requestId} (restartOutcome).
    async restart(id, { runId, sessionId = null }) {
      if (typeof id !== 'string' || !id || typeof runId !== 'string' || !runId) throw new TypeError('invalid restart target');
      const pathname = `/api/groups/${encodeURIComponent(id)}/actions/restart`;
      const label = `dashboard POST ${pathname}`;
      const url = new URL(pathname, originOf(zylosDir));
      const t = await getToken();
      let r;
      try {
        r = await sendJson({
          fetchImpl, url, method: 'POST', timeoutMs, label, signal,
          headers: { Authorization: `Bearer ${t}`, Accept: 'application/json', 'Content-Type': 'application/json' },
          body: { runId, sessionId: sessionId ?? null },
        });
      } catch (err) {
        if (err.code === 'TIMEOUT' || err.code === 'ABORTED') return { outcome: 'unknown', reason: err.code, requestId: null };
        throw new DashboardError(`${label}: ${err.code === 'REDIRECT_REFUSED' ? 'redirect refused' : 'not reachable'}`,
          { kind: 'unreachable', status: err.status ?? 0, code: err.code ?? null });
      }
      if (r.status === 401 || (r.status === 403 && errorCode(r.data) === 'insufficient_scope')) {
        if (token?.value === t) token = null;
        throw classify(label, r);
      }
      return restartOutcome(r);
    },
  };
}

const ADVICE = {
  no_credential: 'there is no Dashboard API key; it is issued by the post-install and post-upgrade hooks on zylos-core 1.0.0-beta.18 or later'
    + ' (run hooks/post-upgrade.js of this component to issue it)',
  credential: 'the Dashboard refused the API key; run hooks/post-upgrade.js of this component to issue a new one',
  unreachable: 'the Dashboard is not reachable; check that the zylos dashboard service is running',
  not_local: 'the Dashboard config names a host that is not this machine; the API key is sent only to 127.0.0.1, ::1 or localhost',
};

// The CREDENTIAL_ALERT, raised while the Dashboard cannot be used (credentialUnavailable) and cleared once it can. The
// reason and its fix are logged at most once per CREDENTIAL_WARN_MS, and again when the reason changes.
export function createCredentialAlert({ state, logger, now = Date.now }) {
  let warnedAt = -Infinity;
  let warnedKind = null;
  return {
    unavailable(err) {
      const msg = `Dashboard unavailable (${err.message}): ${ADVICE[err.kind] ?? ADVICE.unreachable}; session groups are not restarted for expert templates`;
      const added = state.setAlert(CREDENTIAL_ALERT, msg);
      if (added || err.kind !== warnedKind || now() - warnedAt >= CREDENTIAL_WARN_MS) {
        warnedAt = now();
        warnedKind = err.kind;
        logger.warn(msg);
      }
    },
    available() {
      if (warnedKind !== null) logger.info('Dashboard available again');
      warnedKind = null;
      warnedAt = -Infinity;
      state.clearAlert(CREDENTIAL_ALERT);
    },
  };
}
