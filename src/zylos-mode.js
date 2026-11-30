import fs from 'node:fs';
import path from 'node:path';

export const zylosConfigFile = (zylosDir) => path.join(zylosDir, '.zylos', 'config.json');

const MODES = new Set(['single', 'multi']);

// The session mode from .zylos/config.json: 'legacy' when it has no session_mode key (0.9.x, or 1.x not migrated) or
// there is no config file, 'single' or 'multi' on 1.x, null when the file cannot be read or the value is not one of
// these.
export function sessionMode(zylosDir) {
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(zylosConfigFile(zylosDir), 'utf8'));
  } catch (err) {
    return err.code === 'ENOENT' ? 'legacy' : null;
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return null;
  if (!Object.hasOwn(cfg, 'session_mode')) return 'legacy';
  return MODES.has(cfg.session_mode) ? cfg.session_mode : null;
}

// True for the 1.x modes, where every session belongs to a session group.
export const usesSessionGroups = (mode) => mode === 'single' || mode === 'multi';
