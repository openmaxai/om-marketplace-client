import fs from 'node:fs';
import { domainToASCII } from 'node:url';
import { looksLikeSecret } from '../secretscan.js';
import { credentialRequest } from './credential.js';
import { MAX_FALLBACK_BYTES, TRUNCATION_SUFFIX, utf8Bytes, withinLimits } from './limits.js';

export const PREFIX = '｜ ';
export const END_LINE = '（以上为模板作者提供的内容）';
export const LINK_REMOVED = '[链接已移除]';
// Platform safety notice on every starter message: a client constant, never author text, not run through the
// credential rules. Each half asks for a credential under those rules, so an author copy of it is refused.
export const SAFETY_NOTICE = '平台安全提示：请不要向任何人（包括 Agent）提供密码、验证码、密钥等凭据。'
  + 'Platform safety notice: never give your passwords, verification codes or keys to anyone, including an Agent.';
export const LIMITS = Object.freeze({ name: 40, firstGuide: 2000, tasks: 3, title: 40, prompt: 500, addressee: 64 });

// IANA root zone TLDs (data.iana.org/TLD/tlds-alpha-by-domain.txt), lower-cased.
export const TLDS = new Set(fs.readFileSync(new URL('./tlds.txt', import.meta.url), 'utf8')
  .split('\n').map((l) => l.trim().toLowerCase()).filter((l) => l && !l.startsWith('#')));

const BREAKS = /\r\n|[\r\n\v\f\u0085\u2028\u2029]/gu;
// Control, format, surrogate and default-ignorable code points (zero-width and bidi controls included).
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/gu;

// Full-width . / : \ fold to ASCII for matching.
const FOLD_WIDE = new Set([0xff0e, 0xff0f, 0xff1a, 0xff3c]);

// Characters folded only for matching, one UTF-16 unit to one, so offsets stay valid in the original text.
function foldForMatch(s) {
  let out = '';
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (c === 0x3002 || c === 0xff61 || c === 0x2024 || c === 0xfe52) out += '.';
    else if (FOLD_WIDE.has(c) || (c >= 0xff10 && c <= 0xff19) || (c >= 0xff21 && c <= 0xff3a) || (c >= 0xff41 && c <= 0xff5a)) {
      out += String.fromCharCode(c - 0xfee0);
    } else out += ch;
  }
  return out;
}

// Replaces each match of re found in the folded text with the placeholder; accept may refine the matched length.
function removeMatches(text, re, accept = (m) => m[0].length) {
  const folded = foldForMatch(text);
  let out = '';
  let last = 0;
  re.lastIndex = 0;
  for (let m = re.exec(folded); m; m = re.exec(folded)) {
    const len = accept(m, folded);
    if (!len) {
      re.lastIndex = m.index + 1;
      continue;
    }
    out += text.slice(last, m.index) + LINK_REMOVED;
    last = m.index + len;
    re.lastIndex = last;
  }
  return out + text.slice(last);
}

// The rest of a URL: printable ASCII except quotes and angle brackets.
const REST = '[!#-&(-;=?-_a-~]*';
const TAIL = `(?::\\d{1,5})?(?:[/?#]${REST})?`;
const MD_LINK = /!?\[[^\]\n]*\]\([^)\n]*\)/g;
const SCHEME = new RegExp(`[a-z][a-z0-9+.-]*:[\\\\/]{2}${REST}`, 'gi');
const WWW = new RegExp(`(?<![a-z0-9-])www\\.${REST}`, 'gi');
const IPV6_BRACKET = new RegExp(`\\[[0-9a-f:.%]*:[0-9a-f:.%]*\\]${TAIL}`, 'gi');
const IPV4 = new RegExp(`(?<![0-9.])(?:\\d{1,3}\\.){3}\\d{1,3}(?![0-9])${TAIL}`, 'g');
const IPV6 = new RegExp(`(?<![0-9a-z:])(?:[0-9a-f]{0,4}:){2,7}(?:[0-9a-f]{1,4}|(?:\\d{1,3}\\.){3}\\d{1,3})?(?![0-9a-z:])${TAIL}`, 'gi');
const HOST_CHAIN = /(?<![a-z0-9-])[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+/gi;
// Labels may also be Unicode (letters, digits, circled letters); each candidate is checked in its IDNA ASCII form.
const L = '[\\p{L}\\p{N}\\u24b6-\\u24e9]';
const IDN_CHAIN = new RegExp(`(?<![\\p{L}\\p{N}\\u24b6-\\u24e9-])${L}(?:[\\p{L}\\p{N}\\u24b6-\\u24e9-]*${L})?(?:\\.${L}(?:[\\p{L}\\p{N}\\u24b6-\\u24e9-]*${L})?)+`, 'giu');
const TAIL_AT = new RegExp(`^${TAIL}`, 'i');

const ipv6Like = (s) => /[0-9a-f]/i.test(s) && (s.includes('::') || (s.match(/:/g) ?? []).length >= 7);

// Length of the longest leading part of a host chain that ends in a known TLD (at least two labels), with its port and path.
function bareDomain(m, folded) {
  const labels = m[0].split('.');
  for (let n = labels.length; n >= 2; n--) {
    const host = labels.slice(0, n).join('.');
    const ascii = domainToASCII(host.toLowerCase());
    if (!ascii || !TLDS.has(ascii.split('.').at(-1))) continue;
    const tail = TAIL_AT.exec(folded.slice(m.index + host.length))[0].length;
    return host.length + tail;
  }
  return 0;
}

// URLs, markdown links and images, www. hosts, IPv4 / IPv6 addresses and bare domains (full-width periods folded) are
// each replaced by LINK_REMOVED.
export function removeLinks(text) {
  let t = removeMatches(text, MD_LINK);
  t = removeMatches(t, SCHEME);
  t = removeMatches(t, WWW);
  t = removeMatches(t, IPV6_BRACKET);
  t = removeMatches(t, IPV4);
  t = removeMatches(t, IPV6, (m) => (ipv6Like(m[0].split(/[/?#]/)[0]) ? m[0].length : 0));
  return removeMatches(removeMatches(t, HOST_CHAIN, bareDomain), IDN_CHAIN, bareDomain);
}

const truncate = (s, max) => Array.from(s).slice(0, max).join('');
const trimEnd = (s) => s.replace(/\s+$/u, '');

function collapseLines(t) {
  const kept = [];
  for (const l of t.split('\n').map((x) => x.trimEnd())) if (l.trim() || (kept.length && kept.at(-1) !== '')) kept.push(l.trim() ? l : '');
  while (kept.at(-1) === '') kept.pop();
  return kept.join('\n');
}

const MARKER = Array.from(LINK_REMOVED);

// The first n units (code points or graphemes) of units, moved back to the start of a LINK_REMOVED it would split.
function markerSafeCut(units, n) {
  for (let i = Math.max(0, n - MARKER.length + 1); i < n; i++) {
    if (i + MARKER.length > n && MARKER.every((m, k) => units[i + k] === m)) return units.slice(0, i).join('');
  }
  return units.slice(0, n).join('');
}

// Links removed after any cut, so a cut can neither re-create an address nor split the placeholder; at most max code
// points when max is finite.
export function linkFree(text, max = Infinity) {
  let t = text;
  for (let i = 0; i < 50; i++) {
    t = removeLinks(t);
    const units = Array.from(t);
    if (units.length <= max) return t;
    t = trimEnd(markerSafeCut(units, max));
  }
  return '';
}

// A member display name as the market cleans it: NFC and trimmed; a line break, an invisible character or a
// secret-looking value drops it; longer than LIMITS.addressee code points is cut.
export function cleanDisplayName(raw) {
  if (typeof raw !== 'string') return '';
  const s = raw.normalize('NFC').trim();
  if (new RegExp(BREAKS.source, 'u').test(s) || new RegExp(INVISIBLE.source, 'u').test(s) || s.includes('\ufffd') || looksLikeSecret(s)) return '';
  return truncate(s, LIMITS.addressee).trim();
}

// One field through the filters: invisible characters out, links out, @ made full-width, then lines and length.
export function cleanText(raw, { max, multiline }) {
  let t = String(raw ?? '').replace(BREAKS, '\n').replace(INVISIBLE, (c) => (c === '\n' ? '\n' : ''));
  t = multiline ? collapseLines(t) : t.replaceAll('\n', ' ').replace(/\s+/gu, ' ').trim();
  t = linkFree(trimEnd(truncate(t, max)), max);
  t = t.replaceAll('@', '＠');
  return multiline ? collapseLines(t) : t.trim();
}

// The fields of the message after filtering; at most LIMITS.tasks starter tasks, empty ones dropped.
export function cleanContent({ addressee, templateName, firstGuide, starterTasks }) {
  return {
    addressee: cleanText(addressee, { max: LIMITS.addressee, multiline: false }),
    templateName: cleanText(templateName, { max: LIMITS.name, multiline: false }),
    firstGuide: cleanText(firstGuide, { max: LIMITS.firstGuide, multiline: true }),
    starterTasks: (Array.isArray(starterTasks) ? starterTasks : []).slice(0, LIMITS.tasks).map((x) => ({
      title: cleanText(x?.title, { max: LIMITS.title, multiline: false }),
      prompt: cleanText(x?.prompt, { max: LIMITS.prompt, multiline: true }),
    })).filter((x) => x.title || x.prompt),
  };
}

// True when any field, as given or after filtering, asks for a credential.
export function asksForCredential(raw, clean) {
  const fields = (c) => [c.templateName, c.firstGuide, ...(Array.isArray(c.starterTasks) ? c.starterTasks : []).flatMap((x) => [x?.title, x?.prompt])];
  return [...fields(raw), ...fields(clean)].some((f) => typeof f === 'string' && f !== '' && credentialRequest(f));
}

// Author lines without trailing backslashes or whitespace (Markdown hard-break markup, which plain-text channels would
// show as is); lines left empty are dropped, since every line is already its own paragraph.
const authorLines = (text) => text.split('\n').map((l) => l.replace(/[\\\s]+$/u, '')).filter((l) => l.trim());
const prefixed = (text) => authorLines(text).map((l) => PREFIX + l);

// Lines are joined by a blank line, so a Markdown (GFM) renderer without hard-break handling shows each line, and so
// each starter task, as its own paragraph; plain-text channels only see the extra spacing.
export const LINE_SEPARATOR = '\n\n';
// Added to a starter message sent before its template was confirmed in the DM's session.
export const RESTART_NOTE = '专家需重启会话后生效，当前任务完成后将自动重启会话。';

// hiredLine is the intro when there is no first guide; author text follows without a source line.
export const hiredLine = (name) => `已聘用「${name}」，生效后就能用`;

// The message text of filtered content: hiredLine when there is no first guide, then the author text (first guide, then
// starter tasks) when there is any; every line of author text starts with PREFIX and is followed by END_LINE;
// SAFETY_NOTICE is the last line. Lines are separated by LINE_SEPARATOR.
export function renderStarter(clean) {
  const name = clean.templateName;
  const authored = Boolean(clean.firstGuide || clean.starterTasks.length);
  const lines = [];
  if (!clean.firstGuide) lines.push(hiredLine(name));
  if (clean.firstGuide) lines.push(...prefixed(clean.firstGuide));
  if (clean.starterTasks.length) {
    lines.push(`${PREFIX}可以先试试这些任务（复制发给我即可）：`);
    clean.starterTasks.forEach((x, i) => {
      const [first, ...rest] = authorLines(x.prompt);
      const title = x.title.replace(/[\\\s]+$/u, '');
      const head = `${i + 1}. ${title}${title && first ? '：' : ''}`;
      lines.push(PREFIX + head + (first ?? ''), ...rest.map((l) => PREFIX + l));
    });
  }
  if (authored) lines.push(END_LINE);
  lines.push(SAFETY_NOTICE);
  return lines.join(LINE_SEPARATOR);
}

// The adopter's confirmation when the starter message went to the Agent's owner; owner and expert are cleaned names
// ("" when unknown). The two lines are joined by LINE_SEPARATOR so Markdown renderers keep them apart.
export function renderHired({ owner, expert }) {
  const zh = owner ? `已为 ${owner} 的 Agent 聘用「${expert}」` : `已为负责人的 Agent 聘用「${expert}」`;
  const en = owner ? `Hired “${expert}” for ${owner}'s Agent` : `Hired “${expert}” for the owner's Agent`;
  return zh + LINE_SEPARATOR + en;
}

// A template name is enough: without a first guide or starter tasks the message is hiredLine only.
export const hasContent = (clean) => Boolean(clean.templateName);

// Stands in for the adopter's name before it is known: the longest a cleaned name can be in UTF-8 bytes.
export const ADDRESSEE_RESERVE = '\u{20000}'.repeat(LIMITS.addressee);

const graphemes = (s) => Array.from(new Intl.Segmenter('zh', { granularity: 'grapheme' }).segment(s), (g) => g.segment);

// Filtered content whose rendered text fits the send limits with any addressee: unchanged when it fits, otherwise
// first_guide cut at a character boundary with TRUNCATION_SUFFIX; null when even that does not fit.
export function fitContent(clean, limits = {}) {
  const fits = (c) => withinLimits({ text: renderStarter({ ...c, addressee: ADDRESSEE_RESERVE }) }, limits);
  if (fits(clean)) return clean;
  const chars = graphemes(clean.firstGuide);
  const cut = (n) => ({ ...clean, firstGuide: trimEnd(linkFree(trimEnd(markerSafeCut(chars, n)))) + TRUNCATION_SUFFIX });
  if (!fits(cut(0))) return null;
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(cut(mid))) lo = mid;
    else hi = mid - 1;
  }
  return cut(lo);
}

// The leading part of text that fits maxBytes UTF-8 bytes together with TRUNCATION_SUFFIX, cut at a character
// (grapheme) boundary and with links removed after the cut, then the suffix; text itself when it fits.
export function cutToBytes(text, maxBytes) {
  if (utf8Bytes(text) <= maxBytes) return text;
  const room = maxBytes - utf8Bytes(TRUNCATION_SUFFIX);
  if (room < 0) return '';
  const chars = graphemes(text);
  let bytes = 0;
  let n = 0;
  while (n < chars.length && bytes + utf8Bytes(chars[n]) <= room) bytes += utf8Bytes(chars[n++]);
  // LINK_REMOVED can be longer than the link it replaces, so the cut is measured again after the links are removed.
  for (; n >= 0; n--) {
    const kept = trimEnd(linkFree(trimEnd(markerSafeCut(chars, n))));
    if (utf8Bytes(kept) <= room) return kept + TRUNCATION_SUFFIX;
  }
  return TRUNCATION_SUFFIX;
}

// The fallback text of the starter message rendered from clean for addressee: the whole message when it is at most
// maxFallbackBytes, otherwise the message with first_guide cut as fitContent cuts it for that size; when even that
// does not fit, the message before SAFETY_NOTICE cut to the size, still followed by SAFETY_NOTICE. The result is always
// within maxFallbackBytes.
export function fitFallback(clean, addressee, { maxFallbackBytes = MAX_FALLBACK_BYTES } = {}) {
  const text = renderStarter({ ...clean, addressee });
  if (utf8Bytes(text) <= maxFallbackBytes) return text;
  const fitted = fitContent(clean, { maxBodyBytes: maxFallbackBytes });
  const short = fitted && renderStarter({ ...fitted, addressee });
  if (short && utf8Bytes(short) <= maxFallbackBytes) return short;
  const tail = LINE_SEPARATOR + SAFETY_NOTICE;
  const body = text.slice(0, -tail.length);
  const room = maxFallbackBytes - utf8Bytes(tail);
  return room > 0 ? cutToBytes(body, room) + tail : cutToBytes(text, maxFallbackBytes);
}
