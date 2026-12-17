import fs from 'node:fs';
import path from 'node:path';
import { verifiedLockHolder, writeJsonAtomic } from './state.js';
import { CLIENT_VERSION } from './version.js';

// Since openmax 2.41.0 the Market client ships inside the openmax component as a built-in module (src/market, run by
// comm-bridge). This standalone client must not run next to it: both would pull the same install orders and write the
// same template shards (cws-marketplace#166).
export const OPENMAX_SKILL = 'openmax';
// The first openmax release whose package carries src/market (its 2.41.0-beta.N prereleases did too).
export const EMBEDDED_SINCE = '2.41.0';
// The file openmax's supervisor forks to run the module (src/lib/market-supervisor.js MARKET_MODULE_PATH).
export const MODULE_ENTRY = path.join('src', 'market', 'main.js');
export const REMOVE_HINT = 'zylos remove om-marketplace-client';
// Written in this client's data dir when the service stays off because the built-in module runs; openmax's
// standalone-client guard reads it so a yielded client does not keep the built-in module off (agreed contract).
export const YIELD_FILE = 'yielded.json';
export const YIELD_TO = 'openmax-builtin';
export const YIELD_REASON = 'builtin_lock_held';

export const openmaxSkillDir = (zylosDir) => path.join(zylosDir, '.claude', 'skills', OPENMAX_SKILL);
// openmax's market module data dir; its state lock is <dir>/state/lock, in this client's lock format.
export const builtinDataDir = (zylosDir) => path.join(zylosDir, 'components', OPENMAX_SKILL, 'market');

const CORE_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/;

// [major, minor, patch] of a version string, prerelease and build ignored; null when it is not one.
export function versionCore(v) {
  const m = typeof v === 'string' ? CORE_RE.exec(v.trim()) : null;
  return m ? m.slice(1, 4).map(Number) : null;
}

// True when v's core is at least EMBEDDED_SINCE. A prerelease of 2.41.0 counts: the betas shipped the module.
export function embedsMarket(v) {
  const have = versionCore(v);
  if (!have) return false;
  const want = versionCore(EMBEDDED_SINCE);
  for (let i = 0; i < 3; i++) if (have[i] !== want[i]) return have[i] > want[i];
  return true;
}

// The installed openmax version: package.json, else the SKILL.md frontmatter; null when neither can be read.
export function openmaxVersion(skillDir) {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(skillDir, 'package.json'), 'utf8'))?.version;
    if (typeof v === 'string' && v.trim()) return v.trim();
  } catch { /* fall back to SKILL.md */ }
  try {
    const text = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
    return /^version:\s*['"]?([^'"\s]+)['"]?\s*$/m.exec(fm)?.[1] ?? null;
  } catch {
    return null;
  }
}

/**
 * Whether the installed openmax component carries the built-in Market module. Two signals, either one is enough:
 * - the module's entry file <skills>/openmax/src/market/main.js exists (what openmax actually runs);
 * - the openmax version is EMBEDDED_SINCE or later (still caught if a later openmax moves the module).
 * Returns { builtin, version, signals: [...] }. No openmax, or an older one without the file, is not built-in.
 */
export function detectBuiltinMarket(zylosDir) {
  const skillDir = openmaxSkillDir(zylosDir);
  const version = openmaxVersion(skillDir);
  const signals = [];
  if (fs.existsSync(path.join(skillDir, MODULE_ENTRY))) signals.push('module_entry');
  if (embedsMarket(version)) signals.push('openmax_version');
  return { builtin: signals.length > 0, skillDir, version, signals };
}

// The pid of a live process holding the built-in module's state lock (it is running), else null.
export function builtinRunning(zylosDir) {
  try {
    return verifiedLockHolder(builtinDataDir(zylosDir));
  } catch {
    return null;
  }
}

export function writeYieldMarker(dataDir, { now = () => new Date(), version = CLIENT_VERSION } = {}) {
  const record = { yielded_to: YIELD_TO, version, at: now().toISOString(), reason: YIELD_REASON };
  writeJsonAtomic(path.join(dataDir, YIELD_FILE), record);
  return record;
}

// Removed when the service starts normally, so a real standalone run counts again. Missing is fine.
export function clearYieldMarker(dataDir) {
  try { fs.unlinkSync(path.join(dataDir, YIELD_FILE)); } catch (err) { if (err.code !== 'ENOENT') throw err; }
}

/**
 * The service's first step (src/main.js runs it before loading the rest of the client, so a yielding process ends
 * while pm2 has barely seen it online). While the built-in module runs: writes the yield marker in dataDir (only when
 * the data dir exists; a refused install has none) and returns the lines to log; otherwise null.
 */
export function yieldToBuiltin({ dataDir, zylosDir }) {
  const pid = builtinRunning(zylosDir);
  if (!pid) return null;
  const lines = [`cannot start: the Agent Market client built into OpenMax is running (pid ${pid}, data dir ${builtinDataDir(zylosDir)}); `
    + `this standalone client is not needed and stays off. Remove it with \`${REMOVE_HINT}\`.`];
  if (fs.existsSync(dataDir)) {
    try {
      writeYieldMarker(dataDir);
    } catch (err) {
      lines.push(`cannot write ${path.join(dataDir, YIELD_FILE)} (${err.code || err.message}); openmax may keep its built-in module off until this client is removed`);
    }
  }
  return lines;
}

// Operator lines for an install refused (refused: true) or an upgrade that only warns. zylos-core's terminal install
// treats a failing post-install as non-fatal and still prints its success line, so the refusal says it did not apply.
export function refusalLines(found, { refused = true } = {}) {
  const which = found.version ? `openmax ${found.version}` : 'the installed openmax component';
  return [
    ...(refused ? ['INSTALL REFUSED: om-marketplace-client was NOT installed for use, even if zylos reports it as installed.'] : []),
    `The Agent Market client is built into OpenMax: ${which} at ${found.skillDir} already includes it (since openmax ${EMBEDDED_SINCE}).`,
    refused
      ? 'The standalone om-marketplace-client is not needed on this Agent and must not run next to the built-in one; nothing was configured, and its service will not run.'
      : 'The standalone om-marketplace-client is no longer needed on this Agent; it keeps running until it is removed.',
    `Remove it with \`${REMOVE_HINT}\`.`,
  ];
}
