import fs from 'node:fs';
import path from 'node:path';
import { sendJson } from './http.js';
import { readJson, writeJsonAtomic } from './state.js';

// Read-only client of the zylos 1.x Dashboard API: session group observations through an API key limited to
// groups.read. The key is exchanged for a session token, which is kept in memory only.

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
export const KEY_SCOPE = 'groups.read';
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
const PRESENCE = new Set(['running', 'starting', 'not_running', 'unknown']);
const STATE_KINDS = new Set(['working', 'idle', 'starting', 'stopping', 'offline', 'unknown']);
const FLAGS = ['queued', 'blocked', 'waitingSlot', 'startFailed', 'unreadable', 'noResponse'];

export const dashboardConfigFile = (zylosDir) => path.join(zylosDir, 'components', 'dashboard', 'config.json');
export const keyFile = (dataDir) => path.join(dataDir, KEY_FILE);

// Only host and port are read from the Dashboard config; any other field (the password hash among them) is not kept.
// A missing, unreadable or invalid value falls back to its default; a wildcard listen address is reached on loopback.
export function dashboardAddress(zylosDir) {
  let cfg = null;
  try { cfg = JSON.parse(fs.readFileSync(dashboardConfigFile(zylosDir), 'utf8')); } catch { /* defaults */ }
  const rawHost = typeof cfg?.host === 'string' ? cfg.host.trim() : '';
  let host = WILDCARD[rawHost] ?? rawHost;
  if (!HOST_RE.test(host) && !(host.includes(':') && IPV6_RE.test(host))) host = DEFAULT_HOST;
  const n = typeof cfg?.port === 'string' && /^\d{1,5}$/.test(cfg.port) ? Number(cfg.port) : cfg?.port;
  const port = Number.isInteger(n) && n >= 1 && n <= 65535 ? n : DEFAULT_PORT;
  return { host, port, origin: `http://${host.includes(':') ? `[${host}]` : host}:${port}` };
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

// kind: 'no_credential' (no usable key file), 'credential' (key refused: 401, or 403 insufficient_scope), 'unreachable'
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

// True when the error means no session request can be made at all; the other kinds concern one request.
export const credentialUnavailable = (err) => err instanceof DashboardError && ['no_credential', 'credential', 'unreachable'].includes(err.kind);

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

// The fields of a group observation (detail or running list row) used to decide on a session request.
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

// Why a new-session request may not be made to the group now, or null when it may. The DM group of a
// starter message (dm) needs only a running group with a known run: the control queue delivers once it is idle.
// Others also need an idle state for minIdle seconds that is not stale, no tool running, and no blocked, queued or
// noResponse flag. The OpenMax turn check is the caller's.
export function requestBlocker(g, { dm = false, minIdle = 0 } = {}) {
  if (g.presence !== 'running') return 'not_running';
  if (!g.runId) return 'no_run';
  if (dm) return null;
  if (g.stale || g.stateKind === 'unknown') return 'unknown';
  if (g.stateKind !== 'idle') return 'busy';
  if (!(g.duration >= minIdle)) return 'idle_short';
  if (g.tool !== null) return 'tool_running';
  if (g.flags.includes('blocked')) return 'blocked';
  if (g.flags.includes('queued')) return 'queued';
  if (g.flags.includes('noResponse')) return 'no_response';
  return null;
}

// group(id) reads one group's detail; runningGroups() all running groups ({groups, listKnown}); check() makes sure a
// token is held (exchanging the key when needed) and throws as a request would.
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
    const { origin } = dashboardAddress(zylosDir);
    const label = 'dashboard POST /api/auth/token';
    try {
      const r = await send(new URL('/api/auth/token', origin), 'POST', { Authorization: `Bearer ${rec.key}`, Accept: 'application/json' }, label);
      if (r.status !== 200) throw classify(label, r, { exchange: true });
      const t = r.data?.token;
      if (typeof t !== 'string' || !TOKEN_RE.test(t)) throw new DashboardError(`${label}: no token in the answer`, { kind: 'invalid', status: r.status });
      const exp = Date.parse(r.data.expires_at);
      const ttl = num(r.data.ttl_seconds);
      const expiresAt = Number.isFinite(exp) ? exp : now() + (ttl !== null && ttl > 0 ? ttl * 1000 : DEFAULT_TOKEN_TTL_MS);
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
    const url = new URL(pathname, dashboardAddress(zylosDir).origin);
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
  };
}

const ADVICE = {
  no_credential: 'there is no Dashboard API key; it is issued by the post-install and post-upgrade hooks on zylos-core 1.0.0-beta.18 or later'
    + ' (run hooks/post-upgrade.js of this component to issue it)',
  credential: 'the Dashboard refused the API key; run hooks/post-upgrade.js of this component to issue a new one',
  unreachable: 'the Dashboard is not reachable; check that the zylos dashboard service is running',
};

// The CREDENTIAL_ALERT, raised while the Dashboard cannot be used (credentialUnavailable) and cleared once it can. The
// reason and its fix are logged at most once per CREDENTIAL_WARN_MS, and again when the reason changes.
export function createCredentialAlert({ state, logger, now = Date.now }) {
  let warnedAt = -Infinity;
  let warnedKind = null;
  return {
    unavailable(err) {
      const msg = `Dashboard unavailable (${err.message}): ${ADVICE[err.kind] ?? ADVICE.unreachable}; no new sessions are requested`;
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
