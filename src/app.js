import os from 'node:os';
import path from 'node:path';
import { ConfigError, EXIT_CONFIG, loadConfig, resolveDataDir } from './config.js';
import { CLIENT_VERSION } from './version.js';
import { createLogger } from './logger.js';
import { createScheduler, POLL_INTERVAL_MS } from './scheduler.js';
import { WATCH_INTERVAL_MS, createProposalWatch } from './agent/proposal-watch.js';
import { createAuth } from './auth.js';
import { createMarketHttp } from './http.js';
import { createMarketApi } from './market-api.js';
import { StateLockedError, openState } from './state.js';
import { createOrgs } from './orgs.js';
import { createIntentPuller } from './intents.js';
import { createRevocationPuller } from './revocations.js';
import { createSkills } from './skills.js';
import { createTemplates } from './templates.js';
import { STARTER_CHECK_MS, createStarter } from './starter.js';
import { createOpenmaxIm } from './starter/im.js';
import { createReconciler, enqueueUrgent, revokedEntry } from './reconcile.js';
import { ACTIVATION_CHECK_MS, createActivation } from './activation.js';
import { WELCOME_POLL_MS } from './group-activation.js';
import { createDashboard } from './dashboard.js';
import { createLocalSkillReporter } from './localscan.js';
import { defaultZylosDir } from './shards.js';
import { clearYieldMarker } from './builtin.js';
import { vendoredPolicyMatchesPin } from './policy/pin.js';
import { EXIT, execute, spool } from './commands.js';

// Revocations are pulled before intents in every round so that a later install sees the newest revoked set; then the
// queued skill intents run, then at most one template intent, then the queued starter messages, then reconcile when it
// is due (reconcile.maybeRun), so a scan never runs alongside an install; the local skill report comes last, on the
// same cadence. A round is skipped while the token's member id contradicts the configured one.
export function pollRound(logger, { revocations, intents, skills, templates, starter, reconcile, localSkills, identity, now = Date.now } = {}) {
  return async () => {
    if (!revocations || !intents) return logger.debug('poll: not wired');
    if (identity && !(await identity())) return undefined;
    try {
      await revocations.pull();
    } finally {
      await intents.pull();
    }
    try {
      try {
        await skills?.runRound();
      } finally {
        try {
          await templates?.runNext();
        } finally {
          await starter?.runAll();
        }
      }
    } finally {
      try {
        await reconcile?.maybeRun();
      } finally {
        await localSkills?.maybeRun();
      }
    }
    return { minDelayMs: Math.max(revocations.notBefore?.() ?? 0, intents.notBefore?.() ?? 0) - now() };
  };
}

// CLI requests waiting in `commands` run first, one at a time; a sync request is answered when the round ends.
// pollNow runs the poll round at once (an install request was confirmed).
export function buildTasks(logger, runtime = {}, commands = null, { pollNow = () => {} } = {}) {
  const round = pollRound(logger, runtime);
  const starterTask = runtime.starter ? [{ name: 'starter', baseMs: STARTER_CHECK_MS, run: () => runtime.starter.runWaiting() }] : [];
  // Independent of the poll round: confirms template activation, or asks the idle Agent for a new session. A template
  // write held for the Codex slot hooks runs at once when they appear.
  const activationTask = runtime.activation
    ? [{ name: 'activation', baseMs: ACTIVATION_CHECK_MS, run: () => runtime.activation.tick({ onHooksReady: pollNow }) }] : [];
  // On zylos-core 1.x, while a starter message waits for its DM session group: checked every WELCOME_POLL_MS.
  const welcomeTask = runtime.activation?.holding && runtime.starter
    ? [{
      name: 'welcome',
      baseMs: WELCOME_POLL_MS,
      run: async () => {
        if (!runtime.activation.holding()) return;
        await runtime.activation.holdTick();
        await runtime.starter.runHeld();
      },
    }] : [];
  const proposalTask = runtime.proposals ? [{ name: 'proposals', baseMs: WATCH_INTERVAL_MS, run: () => runtime.proposals.tick({ onConfirmed: pollNow }) }] : [];
  return [
    ...activationTask,
    ...starterTask,
    ...welcomeTask,
    ...proposalTask,
    {
      name: 'poll',
      baseMs: POLL_INTERVAL_MS,
      run: async () => {
        const reqs = commands?.claim() ?? [];
        const syncs = reqs.filter((r) => r.cmd === 'sync');
        for (const r of reqs.filter((x) => x.cmd !== 'sync')) {
          let res;
          try { res = await execute(runtime, r); } catch (err) { res = { code: EXIT.FAILED, message: err.message }; }
          commands.answer(r.id, res);
        }
        try {
          const out = await round();
          for (const r of syncs) commands.answer(r.id, { code: EXIT.OK, message: 'poll round finished' });
          return out;
        } catch (err) {
          for (const r of syncs) commands.answer(r.id, { code: EXIT.FAILED, message: `poll round failed: ${err.message}` });
          throw err;
        }
      },
    },
  ];
}

// New revocations quarantine installed skills first, then template adoptions. Both always run; a failure is rethrown
// afterwards so the revocation cursor stays put and the page is enforced again. The revoked_disabled items queued by
// the skills step are reported at once.
export function revocationEnforcer({ skills, templates, reconcile = () => null }) {
  return async () => {
    let failure = null;
    for (const step of [() => skills?.enforceRevocations(), () => templates()?.sweepRevoked()]) {
      try { step(); } catch (err) { failure ??= err; }
    }
    await reconcile()?.flushUrgent();
    if (failure) throw failure;
  };
}

// Install-time variables must not linger in the service env; only names are logged.
export function scrubInstallEnv(env, logger) {
  const names = Object.keys(env).filter((k) => k.startsWith('COCO_')).sort();
  if (names.length) {
    logger.warn(`ignoring and removing install-time variables from the environment: ${names.join(', ')}; unset them after install`);
    for (const k of names) delete env[k];
  }
  return names;
}

// Checks once per process that the org-scoped token belongs to the configured member, so a key of another agent never
// continues this agent's cursors. A token without a member id claim, or a failed exchange, does not block.
function identityCheck({ config, auth, state, logger }) {
  let verified = false;
  return async () => {
    if (verified) return true;
    let claim;
    try {
      claim = await auth.memberId(config.org_id);
    } catch {
      return true;
    }
    if (claim && claim !== config.member_id) {
      const msg = `the API key belongs to member ${claim}, not the configured member ${config.member_id}; pulling is stopped until the configuration is fixed`;
      if (state.setAlert('identity_mismatch', msg)) logger.error(msg);
      return false;
    }
    verified = true;
    state.clearAlert('identity_mismatch');
    return true;
  };
}

// Opens the state store (single-instance lock) and builds the pull loops; aborting `signal` cancels in-flight requests.
export function createRuntime({
  config, dataDir, logger, fetchImpl, signal = null, skillsDir = path.join(process.env.HOME || os.homedir(), 'zylos', '.claude', 'skills'),
  zylosDir = defaultZylosDir(),
}) {
  const state = openState(dataDir, { bffUrl: config.bff_url, orgId: config.org_id, memberId: config.member_id });
  try {
    const pinned = vendoredPolicyMatchesPin();
    if (!pinned) {
      state.setAlert('policy_pin', 'vendored skill policy does not match its pin; installs are refused');
      logger.error('vendored skill policy does not match its pin; installs are refused');
    } else {
      state.clearAlert('policy_pin');
    }
    const auth = createAuth({ bffUrl: config.bff_url, apiKey: config.api_key, tokenDir: path.join(dataDir, 'tokens'), fetchImpl, logger, signal });
    const http = createMarketHttp({ bffUrl: config.bff_url, auth, fetchImpl, logger, signal });
    const api = createMarketApi({ http });
    const orgs = createOrgs({ config, state, auth, logger });
    const skills = createSkills({
      api, state, orgs, logger, bffUrl: config.bff_url, skillsDir, dataDir, emulatorOrigin: config.storage_emulator_origin ?? null, fetchImpl, signal,
      installsAllowed: pinned,
      onRevoked: (skillId, rec) => {
        const e = revokedEntry(skillId, rec);
        if (e) enqueueUrgent(state, [e], { logger });
      },
    });
    let templates = null;
    let reconcile = null;
    const revocations = createRevocationPuller({
      api, state, orgs, logger, enforce: revocationEnforcer({ skills, templates: () => templates, reconcile: () => reconcile }),
    });
    const im = createOpenmaxIm({ zylosDir });
    const dashboard = createDashboard({ zylosDir, dataDir, fetchImpl, signal });
    const activation = createActivation({ state, dataDir, zylosDir, logger, im, flush: () => reconcile?.flushUrgent(), dashboard });
    const starter = createStarter({
      api, state, orgs, logger, im, enabled: config.starter_message?.enabled !== false, activation,
      structured: config.starter_message?.structured !== false,
    });
    templates = createTemplates({
      api, state, orgs, logger, dataDir, zylosDir, revocations, emulatorOrigin: config.storage_emulator_origin ?? null, fetchImpl, signal, starter,
      activation,
    });
    reconcile = createReconciler({ api, state, orgs, skills, templates, logger, onInjectMissing: (id) => activation.dropTarget(id) });
    return {
      state,
      api,
      orgs,
      skills,
      identity: identityCheck({ config, auth, state, logger }),
      intents: createIntentPuller({ api, state, orgs, logger }),
      revocations,
      templates,
      starter,
      activation,
      reconcile,
      localSkills: createLocalSkillReporter({ api, state, orgs, logger, skillsDir, zylosDir }),
      proposals: createProposalWatch({ http, dataDir, logger }),
    };
  } catch (err) {
    state.close();
    throw err;
  }
}

const LOCK_RETRY_MS = 2000;
const SPOOL_CHECK_MS = 1000;

// Only a configuration error stops the service under pm2 (exit 78); any other start-up error restarts it.
const startupExit = (err) => (err instanceof ConfigError ? EXIT_CONFIG : EXIT.FAILED);

// Signal handlers are installed before any state is opened, so a stop request during start-up still releases the lock.
export async function main({ dataDir } = {}) {
  scrubInstallEnv(process.env, createLogger());
  dataDir ??= resolveDataDir(process.env);
  let config;
  try {
    config = loadConfig(dataDir);
  } catch (err) {
    createLogger().error(`cannot start: ${err.message}`);
    return startupExit(err);
  }
  const logger = createLogger(config.log_level);

  let runtime = null;
  let scheduler = null;
  let keepAlive = null;
  let lockWait = null;
  let stopping = false;
  const abort = new AbortController();
  let finish;
  const done = new Promise((resolve) => { finish = resolve; });
  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    logger.info(`${signal} received, shutting down`);
    clearInterval(keepAlive);
    lockWait?.();
    abort.abort();
    await scheduler?.stop();
    runtime?.state.close();
    finish(0);
  };
  const onTerm = () => shutdown('SIGTERM');
  const onInt = () => shutdown('SIGINT');
  process.once('SIGTERM', onTerm);
  process.once('SIGINT', onInt);

  logger.info(`om-marketplace-client ${CLIENT_VERSION} starting (bff_url=${config.bff_url}, org_id=${config.org_id})`);
  // A CLI command may hold the lock for a while; wait for it rather than exit.
  for (let waited = false; !stopping && !runtime;) {
    try {
      runtime = createRuntime({ config, dataDir, logger, signal: abort.signal });
    } catch (err) {
      if (err instanceof StateLockedError) {
        if (!waited) logger.warn(`${err.message}; waiting for it to finish`);
        waited = true;
        await new Promise((r) => { lockWait = r; setTimeout(r, LOCK_RETRY_MS); });
        continue;
      }
      process.off('SIGTERM', onTerm);
      process.off('SIGINT', onInt);
      logger.error(`cannot start: ${err.message}`);
      return startupExit(err);
    }
  }
  if (stopping) {
    runtime?.state.close();
    return done;
  }
  // It runs now, holding the state lock: a marker left by an earlier yield to openmax's built-in client goes, so
  // openmax's guard counts this client as the standalone one again (cws-marketplace#166).
  try {
    clearYieldMarker(dataDir);
  } catch (err) {
    logger.warn(`cannot remove the yield marker: ${err.message}`);
  }
  const commands = spool(dataDir);
  scheduler = createScheduler(buildTasks(logger, runtime, commands, { pollNow: () => scheduler?.runNow('poll') }), { logger });
  scheduler.start();
  keepAlive = setInterval(() => { if (commands.pending()) scheduler.runNow('poll'); }, SPOOL_CHECK_MS);
  return done;
}
