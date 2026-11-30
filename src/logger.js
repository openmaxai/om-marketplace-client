const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
// Dashboard API keys and session tokens.
const SECRET_RE = /\b(zylos_(?:ak|st)_)[A-Za-z0-9_-]+/g;

export const redact = (msg) => String(msg).replace(SECRET_RE, '$1[redacted]');

export function createLogger(level = 'info', sink = console) {
  const min = LEVELS[level] ?? LEVELS.info;
  const emit = (lvl, out) => (msg) => {
    if (LEVELS[lvl] >= min) out(`${new Date().toISOString()} [${lvl}] ${redact(msg)}`);
  };
  return {
    debug: emit('debug', sink.log),
    info: emit('info', sink.log),
    warn: emit('warn', sink.error),
    error: emit('error', sink.error),
  };
}
