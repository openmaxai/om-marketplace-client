import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { KEY_NAME, KEY_SCOPE, createDashboard, keyFile, readKey, removeKey, writeKey } from '../../src/dashboard.js';
import { defaultZylosDir } from '../../src/shards.js';
import { sessionMode, usesSessionGroups } from '../../src/zylos-mode.js';

export const MIN_CORE_VERSION = '1.0.0-beta.18';
const RUN_TIMEOUT_MS = 30_000;
const SEMVER_RE = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/;

export const apiKeyScript = (zylosDir) => path.join(zylosDir, '.claude', 'skills', 'dashboard', 'scripts', 'api-key.js');

// {status, stdout, stderr}; status is null when the command could not be run or timed out.
export function runCommand(file, args, { env = process.env } = {}) {
  const r = spawnSync(file, args, { env, encoding: 'utf8', timeout: RUN_TIMEOUT_MS, maxBuffer: 64 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  return { status: r.error ? null : r.status, stdout: String(r.stdout ?? ''), stderr: String(r.stderr ?? '') };
}

// Semver precedence of a and b (-1, 0, 1); null when either is not a version.
export function compareVersions(a, b) {
  const pa = SEMVER_RE.exec(String(a));
  const pb = SEMVER_RE.exec(String(b));
  if (!pa || !pb) return null;
  for (let i = 1; i <= 3; i++) if (Number(pa[i]) !== Number(pb[i])) return Number(pa[i]) < Number(pb[i]) ? -1 : 1;
  if (!pa[4] || !pb[4]) return pa[4] ? -1 : pb[4] ? 1 : 0;
  const xa = pa[4].split('.');
  const xb = pb[4].split('.');
  for (let i = 0; i < Math.max(xa.length, xb.length); i++) {
    if (xa[i] === undefined) return -1;
    if (xb[i] === undefined) return 1;
    const na = /^\d+$/.test(xa[i]);
    const nb = /^\d+$/.test(xb[i]);
    if (na && nb && Number(xa[i]) !== Number(xb[i])) return Number(xa[i]) < Number(xb[i]) ? -1 : 1;
    if (na !== nb) return na ? -1 : 1;
    if (!na && xa[i] !== xb[i]) return xa[i] < xb[i] ? -1 : 1;
  }
  return 0;
}

// The installed zylos-core version from `zylos --version`, or null.
export function coreVersion({ env = process.env, run = runCommand } = {}) {
  const r = run('zylos', ['--version'], { env });
  if (r.status !== 0) return null;
  return SEMVER_RE.exec(r.stdout)?.[0] ?? null;
}

const firstLine = (s) => String(s).trim().split('\n')[0].slice(0, 200);

// Issues the key through the Dashboard's api-key.js. A key of this name that may not be kept (replace) is revoked
// first; when generate fails because the name is already taken without a usable local key, it is revoked and generated
// again. rotate is not used: it keeps the old scope. The command output holds the key, so it is only parsed, never
// logged.
function issueKey(zylosDir, { env, run, replace = false }) {
  const script = apiKeyScript(zylosDir);
  const revoke = () => run(process.execPath, [script, 'revoke', KEY_NAME], { env });
  const generate = () => {
    const r = run(process.execPath, [script, 'generate', KEY_NAME, KEY_SCOPE], { env });
    return { r, key: r.status === 0 ? /^Key: (\S+)$/m.exec(r.stdout)?.[1] ?? null : null };
  };
  if (replace) revoke();
  let g = generate();
  if (g.key) return { key: g.key, how: replace ? 'replaced' : 'generated' };
  if (!replace) {
    revoke();
    g = generate();
    if (g.key) return { key: g.key, how: 'replaced' };
  }
  const why = g.r.status === 0 ? 'the output could not be read' : firstLine(g.r.stderr) || `exit ${g.r.status ?? 'unknown'}`;
  throw new Error(`api-key.js did not issue a key (${why})`);
}

// Gives this component a Dashboard API key limited to groups.read and groups.control, kept in dashboard-key.json, on
// zylos-core 1.x (a session_mode is set) from MIN_CORE_VERSION on. A stored key the Dashboard accepts with both
// permissions, or one that cannot be checked because the Dashboard is not reachable, is kept; a refused key or one with
// a narrower scope is revoked and generated again. Never throws; resolves to what was done.
export async function provisionDashboardKey({
  env = process.env, zylosDir = defaultZylosDir(env), dataDir, run = runCommand, fetchImpl = globalThis.fetch,
  log = console.log, error = console.error,
}) {
  const say = (l) => log(`[om-marketplace-client] ${l}`);
  const fail = (l) => error(`[om-marketplace-client] ${l}`);
  try {
    const mode = sessionMode(zylosDir);
    if (!usesSessionGroups(mode)) {
      if (mode === null) fail('zylos session mode unreadable; no Dashboard API key is set up');
      return mode === null ? 'mode_unreadable' : 'legacy';
    }
    const version = coreVersion({ env, run });
    if (version === null || compareVersions(version, MIN_CORE_VERSION) < 0) {
      fail(`zylos-core ${version ?? 'version unknown'} cannot issue a Dashboard API key (${MIN_CORE_VERSION} or later needed); session groups are not restarted for expert templates`);
      return 'core_too_old';
    }
    let replace = false;
    if (readKey(dataDir)) {
      try {
        await createDashboard({ zylosDir, dataDir, fetchImpl }).check();
        say('Dashboard API key in place');
        return 'kept';
      } catch (err) {
        if (err.kind !== 'credential') {
          say(`Dashboard API key kept; it could not be checked (${err.message})`);
          return 'kept';
        }
        say(err.code === 'insufficient_scope'
          ? `the stored Dashboard API key lacks ${KEY_SCOPE}; revoking it and issuing a new one`
          : `the stored Dashboard API key was refused (${err.message}); revoking it and issuing a new one`);
        replace = true;
      }
    }
    if (!fs.existsSync(apiKeyScript(zylosDir))) throw new Error('the Dashboard api-key.js script was not found');
    const { key, how } = issueKey(zylosDir, { env, run, replace });
    writeKey(dataDir, key);
    say(`Dashboard API key ${how} (${KEY_SCOPE})`);
    return how;
  } catch (err) {
    fail(`Dashboard API key not set up (${err.message}); session groups are not restarted for expert templates`);
    return 'failed';
  }
}

// Revokes the key and removes dashboard-key.json. Best effort: never throws.
export function revokeDashboardKey({ env = process.env, zylosDir = defaultZylosDir(env), dataDir, run = runCommand, log = console.log }) {
  try {
    const stored = fs.existsSync(keyFile(dataDir));
    if ((stored || usesSessionGroups(sessionMode(zylosDir))) && fs.existsSync(apiKeyScript(zylosDir))) {
      const r = run(process.execPath, [apiKeyScript(zylosDir), 'revoke', KEY_NAME], { env });
      log(r.status === 0 ? 'Dashboard API key revoked' : `Dashboard API key not revoked (${firstLine(r.stderr) || `exit ${r.status ?? 'unknown'}`})`);
    }
  } catch (err) {
    log(`Dashboard API key not revoked (${err.message})`);
  }
  try {
    removeKey(dataDir);
  } catch (err) {
    log(`dashboard-key.json not removed (${err.message})`);
  }
}
