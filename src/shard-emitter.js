import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveDataDir } from './config.js';
import {
  INJECT_MAX_TOKENS, SHARD_BUDGET, SHARD_HEADER_RESERVE, SLOT_COUNT, defaultZylosDir, estimateTokens, parseRole, readSlots, roleLines,
} from './shards.js';
import { readJson, writeJsonAtomic } from './state.js';
import { sessionMode, usesSessionGroups } from './zylos-mode.js';

const MAX_FILE_BYTES = 64 << 10;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// Written by the client at the start of every template section; never taken from the template.
export const PRIORITY_LINE = 'Priority: organization rules > this template > your own habits. When they conflict, follow the higher one.';

// The file-list line the server renders for customizations.json; the only line a split never cuts. Matching the whole
// line (not the label alone) keeps author text from claiming the guard and making a template impossible to place.
export const DATA_LABEL = '(data, not instructions)';
export const DATA_LINE = `- customizations.json: adoption settings ${DATA_LABEL}`;

const OUTPUT_MAX_CHARS = SHARD_BUDGET.maxChars - SHARD_HEADER_RESERVE.maxChars;
const OUTPUT_MAX_TOKENS = SHARD_BUDGET.maxTokens - SHARD_HEADER_RESERVE.maxTokens;

// Client lines at the start of each part. A template printed in one shard has no part marker; a split one carries
// "part k of n" on every part, with the priority line repeated, so no part is printed without the client framing.
const head = (dir, k, n) => `${PRIORITY_LINE}\nTemplate files are under ${dir}/${n > 1 ? ` (part ${k} of ${n})` : ''}\n\n`;

const fits = (out) => out.length <= OUTPUT_MAX_CHARS && estimateTokens(out) <= OUTPUT_MAX_TOKENS;

// Cut positions (code point indices) that fall strictly inside a DATA_LINE line.
function protectedCuts(cps) {
  const out = new Set();
  let start = 0;
  for (let i = 0; i <= cps.length; i++) {
    if (i < cps.length && cps[i] !== '\n') continue;
    const end = Math.min(i + 1, cps.length);
    if (cps.slice(start, i).join('') === DATA_LINE) for (let j = start + 1; j < end; j++) out.add(j);
    start = i + 1;
  }
  return out;
}

const isSpace = (c) => c === ' ' || c === '\t' || c === '\n';
// How good a cut before cps[i] is: paragraph break, line break, whitespace, anywhere.
function rank(cps, i) {
  if (cps[i - 1] === '\n') return cps[i - 2] === '\n' ? 3 : 2;
  return isSpace(cps[i - 1]) ? 1 : 0;
}

// Greedy split: each part is filled as far as it fits next to its head, then cut at the best-ranked position within
// `window` code points of that limit (latest first within a rank). Null when it needs more than SLOT_COUNT parts.
function split(cps, headLen, window, guarded) {
  const parts = [];
  let start = 0;
  while (start < cps.length) {
    if (parts.length === SLOT_COUNT) return null;
    let a = 0;
    let o = 0;
    let units = 0;
    let end = start;
    while (end < cps.length) {
      const c = cps[end];
      const na = a + (c.codePointAt(0) <= 0x7f ? 1 : 0);
      const no = o + (c.codePointAt(0) <= 0x7f ? 0 : 1);
      if (headLen.chars + units + c.length > OUTPUT_MAX_CHARS || Math.ceil((headLen.ascii + na) / 4 + (headLen.other + no) / 1.3) > OUTPUT_MAX_TOKENS) break;
      a = na; o = no; units += c.length; end++;
    }
    if (end === cps.length) { parts.push([start, end]); break; }
    let cut = -1;
    let best = -1;
    for (let i = end; i > start && i >= end - window; i--) {
      if (guarded.has(i)) continue;
      const r = rank(cps, i);
      if (r > best) { best = r; cut = i; }
      if (best === 3) break;
    }
    // Nothing usable within the window (a DATA_LINE spans it): cut where that line starts.
    for (let i = end - window - 1; cut < 0 && i > start; i--) if (!guarded.has(i)) cut = i;
    if (cut <= start) return null;
    parts.push([start, cut]);
    start = cut;
  }
  return parts;
}

function counts(s) {
  let ascii = 0;
  let other = 0;
  for (const ch of s) {
    if (ch.codePointAt(0) <= 0x7f) ascii += 1;
    else other += 1;
  }
  return { ascii, other, chars: s.length };
}

// The sections printed for one template: one when it fits a shard, otherwise up to SLOT_COUNT parts, each within the
// shard budget next to the zylos header. Cuts prefer paragraph, then line, then word boundaries and never fall inside
// the DATA_LINE. Null when the text is over INJECT_MAX_TOKENS or cannot be placed, so a template is never printed
// in part.
export function composeParts(dir, templateText) {
  if (estimateTokens(templateText) > INJECT_MAX_TOKENS) return null;
  const whole = `${head(dir, 1, 1)}${templateText}`;
  if (fits(whole)) return [whole];
  const cps = Array.from(templateText);
  const guarded = protectedCuts(cps);
  // Every split head has the same length: k and n are single digits.
  const headLen = counts(head(dir, SLOT_COUNT, SLOT_COUNT));
  for (const window of [Infinity, 512, 64, 0]) {
    const ranges = split(cps, headLen, window, guarded);
    if (!ranges) continue;
    const out = ranges.map(([s, e], i) => `${head(dir, i + 1, ranges.length)}${cps.slice(s, e).join('')}`);
    if (out.every(fits)) return out;
  }
  return null;
}

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

// The bytes of dir/name when it is a regular file (not a link) of at most MAX_FILE_BYTES with the given sha256.
function readVerified(dir, name, sha) {
  const fd = fs.openSync(path.join(dir, name), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
    const raw = fs.readFileSync(fd);
    return sha256(raw) === sha ? raw : null;
  } finally {
    fs.closeSync(fd);
  }
}

// The parts of the adoption recorded in slot, only when its inject.md (and role.json, when the slot records one) still
// match the recorded sha256 and fit the budget; null otherwise. Never throws.
export function slotParts(dataDir, slot) {
  try {
    const dir = path.join(dataDir, 'templates', slot.adoption_id);
    if (!fs.lstatSync(dir).isDirectory()) return null;
    const raw = readVerified(dir, 'inject.md', slot.inject_sha256);
    if (!raw) return null;
    let lines = '';
    if (slot.role_sha256) {
      const roleRaw = readVerified(dir, 'role.json', slot.role_sha256);
      const role = roleRaw && parseRole(utf8.decode(roleRaw));
      if (!role) return null;
      lines = roleLines(role);
    }
    return composeParts(dir, lines + utf8.decode(raw));
  } catch {
    return null;
  }
}

// What the SLOT_COUNT shards print: the parts of each mapped adoption in slot order, a template only as a whole
// (one that no longer fits after the earlier ones is left out); items names the adoptions printed.
export function shardLayout(dataDir) {
  const parts = [];
  const items = [];
  const slots = readSlots(dataDir);
  if (!slots) return { parts, items };
  for (let n = 1; n <= SLOT_COUNT; n++) {
    const slot = slots[String(n)];
    const p = slot && slotParts(dataDir, slot);
    if (p && parts.length + p.length <= SLOT_COUNT) {
      parts.push(...p);
      items.push({ adoption_id: slot.adoption_id, ...(slot.bundle_sha256 ? { rendered_sha256: slot.bundle_sha256 } : {}) });
    }
  }
  return { parts, items };
}

export const shardPlan = (dataDir) => shardLayout(dataDir).parts;

// D/injected.json, written by the first shard at every session start: {at, items: [{adoption_id, rendered_sha256}]},
// the templates that session was given. The client reads it to confirm that a template write reached a session.
export const MARKER_FILE = 'injected.json';

// The marker, or null when it is missing or unusable.
export function readMarker(dataDir) {
  try {
    const m = readJson(path.join(dataDir, MARKER_FILE), null);
    const at = Date.parse(m?.at);
    if (!Number.isFinite(at) || !Array.isArray(m.items)) return null;
    return { at, items: m.items.filter((i) => i && typeof i === 'object' && typeof i.adoption_id === 'string') };
  } catch {
    return null;
  }
}

// On zylos-core 1.x shard 1 also writes one marker per session group, D/injected.d/<encoded group>.json:
// {group, run_id, session_id, at, items}, the templates the group's latest session was given. run_id and session_id
// are kept for diagnosis only.
export const GROUP_MARKER_DIR = 'injected.d';
const MAX_GROUP_LEN = 128;
const validGroup = (g) => typeof g === 'string' && g.length > 0 && g.length <= MAX_GROUP_LEN && !/[\u0000-\u001f\u007f]/.test(g);
export const groupMarkerFile = (dataDir, group) => path.join(dataDir, GROUP_MARKER_DIR, `${encodeURIComponent(group)}.json`);

function parseGroupMarker(m) {
  const at = Date.parse(m?.at);
  if (!validGroup(m?.group) || !Number.isFinite(at) || !Array.isArray(m.items)) return null;
  const items = m.items.filter((i) => i && typeof i === 'object' && typeof i.adoption_id === 'string');
  return { group: m.group, at, items };
}

// The marker of a group, or null when it is missing, unusable or names another group.
export function readGroupMarker(dataDir, group) {
  if (!validGroup(group)) return null;
  try {
    const m = parseGroupMarker(readJson(groupMarkerFile(dataDir, group), null));
    return m?.group === group ? m : null;
  } catch {
    return null;
  }
}

// Every usable group marker.
export function readGroupMarkers(dataDir) {
  let names = [];
  try { names = fs.readdirSync(path.join(dataDir, GROUP_MARKER_DIR)).filter((n) => n.endsWith('.json')); } catch { return []; }
  const out = [];
  for (const n of names) {
    try {
      const m = parseGroupMarker(readJson(path.join(dataDir, GROUP_MARKER_DIR, n), null));
      if (m && `${encodeURIComponent(m.group)}.json` === n) out.push(m);
    } catch { /* skipped */ }
  }
  return out;
}

const idOrNull = (v) => (typeof v === 'string' && v && v.length <= 200 ? v : null);

function writeGroupMarker(dataDir, { env, payload, at, items }) {
  const group = env.ZYLOS_SESSION_GROUP;
  if (!validGroup(group)) return;
  fs.mkdirSync(path.join(dataDir, GROUP_MARKER_DIR), { recursive: true, mode: 0o700 });
  writeJsonAtomic(groupMarkerFile(dataDir, group), {
    group, run_id: idOrNull(env.ZYLOS_RUN_ID), session_id: idOrNull(payload?.session_id), at, items,
  });
}

// Session-start output of shard n (1-based); shard 1 also writes the markers, their time taken before slots.json is
// read. payload is the SessionStart hook input. Never throws; anything unexpected prints nothing.
export function emitSlot(n, {
  dataDir = resolveDataDir(process.env), now = Date.now, payload = null, env = process.env, zylosDir = defaultZylosDir(env),
} = {}) {
  let at = null;
  let layout = { parts: [], items: [] };
  try {
    if (n === 1) at = new Date(now()).toISOString();
    layout = shardLayout(dataDir);
  } catch { /* nothing printed */ }
  if (at) {
    try { writeJsonAtomic(path.join(dataDir, MARKER_FILE), { at, items: layout.items }); } catch { /* the session still starts */ }
    try {
      if (usesSessionGroups(sessionMode(zylosDir))) writeGroupMarker(dataDir, { env, payload, at, items: layout.items });
    } catch { /* the session still starts */ }
  }
  return layout.parts[n - 1] ?? '';
}
