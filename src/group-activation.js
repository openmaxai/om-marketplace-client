import { isCanonicalUuid, isSha256Hex } from './ids.js';
import { enqueueUrgent } from './reconcile.js';
import { credentialUnavailable, requestBlocker } from './dashboard.js';
import { readGroupMarker, readGroupMarkers } from './shard-emitter.js';
import { agyNoted, noteRuntimes } from './shards.js';

// Template activation on zylos-core 1.x. Every session start loads the current templates, so writing the template is
// the only step that must succeed; the rest is best effort. A template write (hire or update), or a removal that took a
// template out of its slot, is one write event at time T: each session group that was running before T (its marker is older than T, or missing) is restarted through
// the Dashboard once it is idle, at most once per event. Events, their target groups and the restarts made are kept
// in memory only. A starter message whose DM group is running waits for that group's marker to show the template,
// CONFIRM_WAIT_MS at most. The template loop never waits for a restart: a starter message waits WELCOME_LIST_WAIT_MS at
// most for the running groups to be listed, and is held when they are not listed by then.

export const CONFIRM_WAIT_MS = 5 * 60 * 1000;
// How often a held starter message looks at its group's marker, and how often its group is checked for a restart.
export const WELCOME_POLL_MS = 2000;
export const DM_RESTART_CHECK_MS = 5000;
export const WELCOME_LIST_WAIT_MS = 5000;
// A partial running-groups list is read again at each tick for this long after the event.
export const RELIST_MS = CONFIRM_WAIT_MS;
// A held starter message whose job is gone is forgotten this long after its hold ended.
const HOLD_FORGET_MS = 60 * 1000;
// Alerts are logged as a warning at most once per this period per type.
export const ALERT_PUSH_MS = 24 * 60 * 60 * 1000;
export const WELCOME_ALERT = 'welcome_released_unconfirmed';
const MAX_EVENTS = 50;

// The DM group of an OpenMax conversation: the one Origin group in single mode.
export const dmGroupId = (mode, conversationId) => (mode === 'single' ? 'origin' : mode === 'multi' && conversationId ? `openmax:dm-${conversationId}` : null);

// A state alert whose warning is logged at most once per ALERT_PUSH_MS per type; otherwise it is logged at info level.
export function createDailyAlerts({ state, logger, now = Date.now }) {
  const pushed = new Map();
  return {
    raise(type, message) {
      state.setAlert(type, message);
      if (now() - (pushed.get(type) ?? -Infinity) >= ALERT_PUSH_MS) {
        pushed.set(type, now());
        logger.warn(message);
      } else {
        logger.info(message);
      }
    },
  };
}

// credential: the Dashboard credential alert (createCredentialAlert); mode(): the zylos session mode.
export function createGroupActivation({
  state, dataDir, zylosDir, logger, dashboard, mode, credential, flush = async () => null, now = Date.now,
}) {
  const alerts = createDailyAlerts({ state, logger, now });
  let events = [];
  // Group -> when this component's last accepted restart of it was sent; dropped once a session started after it, or
  // CONFIRM_WAIT_MS after it was sent (the restart is then taken as not having happened).
  const accepted = new Map();
  // Groups being checked or restarted now, so two events never restart one group together.
  const inflight = new Set();
  // Adoption -> held starter message {group, ev, deadline, checkedAt}.
  const holds = new Map();
  let checkedAt = -Infinity;
  const tag = (ev) => `adoption ${ev.adoptionId}`;
  const what = (ev) => `${ev.removed ? 'removal' : 'write'} of ${tag(ev)}`;

  function drop(ev, id, why) {
    ev.targets.delete(id);
    ev.outcomes.set(id, why);
    logger.debug(`activation: group ${id} needs no restart for the ${what(ev)} (${why})`);
  }

  function degrade(ev, err) {
    ev.degraded = true;
    ev.targets.clear();
    if (credentialUnavailable(err)) credential.unavailable(err);
    else logger.warn(`activation: session groups not restarted for the ${what(ev)} (${err.message})`);
  }

  // One check of a target group: dropped when a session started at or after T, or after an accepted restart of it;
  // restarted once its detail shows it idle (requestBlocker); otherwise kept for the next check.
  async function step(ev, id) {
    if (inflight.has(id) || !ev.targets.has(id)) return;
    inflight.add(id);
    try {
      const m = readGroupMarker(dataDir, id);
      if (m && m.at >= ev.at) return drop(ev, id, 'renewed');
      const acc = accepted.get(id);
      if (acc !== undefined) {
        if ((!m || m.at <= acc) && now() - acc < CONFIRM_WAIT_MS) return drop(ev, id, 'restart_pending');
        accepted.delete(id);
      }
      let g;
      try {
        g = await dashboard.group(id);
      } catch (err) {
        if (err.kind === 'not_found') return drop(ev, id, 'gone');
        throw err;
      }
      if (g.presence === 'not_running') return drop(ev, id, 'not_running');
      const blocker = requestBlocker(g);
      if (blocker) {
        ev.outcomes.set(id, `waiting_${blocker}`);
        return undefined;
      }
      ev.targets.delete(id);
      const subj = `group ${id} for the ${what(ev)}`;
      const next = ev.removed ? 'its next session no longer has the template' : 'its next session loads the template';
      const sentAt = now();
      let res;
      try {
        res = await dashboard.restart(id, { runId: g.runId, sessionId: g.sessionId });
      } catch (err) {
        if (credentialUnavailable(err)) throw err;
        ev.outcomes.set(id, 'failed');
        logger.warn(`activation: restart of ${subj} failed (${err.message}); not tried again, ${next}`);
        return undefined;
      }
      ev.outcomes.set(id, res.outcome);
      if (res.outcome === 'accepted') {
        accepted.set(id, sentAt);
        logger.info(`activation: restart of ${subj} accepted${res.requestId ? ` (request ${res.requestId})` : ''}`);
      } else if (res.outcome === 'already_stopped') {
        logger.info(`activation: ${subj} had already stopped; ${next}`);
      } else {
        const log = res.outcome === 'stale_target' || res.outcome === 'identity_unavailable' ? 'info' : 'warn';
        logger[log](`activation: restart of ${subj} ${res.outcome}${res.reason && res.reason !== res.outcome ? ` (${res.reason})` : ''};`
          + ` not tried again, ${next}`);
      }
      return undefined;
    } finally {
      inflight.delete(id);
    }
  }

  // Checks the event's targets (only one when given); a Dashboard that cannot be used ends the event.
  async function checkTargets(ev, only = null) {
    for (const id of only ? [only] : [...ev.targets.keys()]) {
      if (ev.degraded) return;
      try {
        await step(ev, id);
      } catch (err) {
        if (credentialUnavailable(err)) degrade(ev, err);
        else logger.warn(`activation: group ${id} not checked for a restart (${err.message}); checked again later`);
      }
    }
  }

  // Takes a running group as a target when its session started before the write and it was not handled yet.
  function consider(ev, id) {
    ev.running.add(id);
    const m = readGroupMarker(dataDir, id);
    if ((!m || m.at < ev.at) && !ev.outcomes.has(id)) ev.targets.set(id, true);
  }

  // Lists the running groups and takes those whose session started before the write as targets. A partial list
  // (listKnown false) is read again at the next ticks, RELIST_MS at most; a failure to read it again is not a
  // degradation unless the Dashboard cannot be used.
  async function list(ev, again = false) {
    if (!dashboard) {
      ev.listedAll = true;
      ev.degraded = true;
      return;
    }
    let groups;
    let listKnown;
    try {
      ({ groups, listKnown } = await dashboard.runningGroups());
      credential.available();
    } catch (err) {
      if (again && !credentialUnavailable(err)) {
        logger.debug(`activation: running session groups not listed again for the ${what(ev)} (${err.message})`);
        return;
      }
      ev.listedAll = true;
      degrade(ev, err);
      return;
    }
    noteRuntimes(zylosDir, groups.map((g) => g.runtime).filter(Boolean), { complete: listKnown !== false });
    for (const g of groups) if (g.id) consider(ev, g.id);
    ev.listedAll = listKnown !== false;
    if (!ev.listedAll && now() - ev.startedAt >= RELIST_MS) {
      ev.listedAll = true;
      logger.info(`activation: running session groups of the ${what(ev)} still listed only in part; not listed again`);
    }
    if (!again || ev.listedAll) {
      logger.info(`activation: template ${what(ev)}: ${ev.targets.size} of ${ev.running.size} running session group(s) to restart once idle`
        + `${ev.listedAll ? '' : ' (partial list; read again later)'}`);
    }
  }

  // Whether the DM group of a held starter message runs: when the list is partial and does not name it, its detail
  // is read. Unknown counts as running.
  async function dmRunning(ev, group) {
    if (ev.running.has(group)) return true;
    if (ev.listedAll) return false;
    try {
      const g = await dashboard.group(group);
      if (g.presence === 'not_running') return false;
      consider(ev, group);
      return true;
    } catch (err) {
      return err.kind !== 'not_found';
    }
  }

  function confirmedIn(group, ev) {
    const m = readGroupMarker(dataDir, group);
    return Boolean(m && m.at > ev.at && m.items.some((i) => i.adoption_id === ev.adoptionId && i.rendered_sha256 === ev.sha));
  }

  // While a session group was last seen running agy, the running groups are listed at each tick so its hook file stops
  // being required once no agy group runs.
  async function refreshRuntimes() {
    if (!dashboard || !agyNoted(zylosDir)) return;
    try {
      const { groups, listKnown } = await dashboard.runningGroups();
      noteRuntimes(zylosDir, groups.map((g) => g.runtime).filter(Boolean), { complete: listKnown !== false });
    } catch (err) {
      logger.debug(`activation: session group runtimes not read (${err.message})`);
    }
  }

  const queue = (entries) => {
    const ok = entries.filter((e) => e.org_id);
    for (const e of entries.filter((x) => !x.org_id)) logger.warn(`activation: adoption ${e.item.adoption_id} has no org; not reported`);
    return enqueueUrgent(state, ok, { now, logger });
  };

  // Reports each active adoption against the group markers written since the last check and after its last write:
  // template_activated when a marker shows its sha, template_inject_missing when one does not. The report keys name the
  // write, so each is sent once per write. Never restarts anything.
  async function passive() {
    const markers = readGroupMarkers(dataDir).filter((m) => m.at > checkedAt).sort((a, b) => a.at - b.at);
    if (!markers.length) return;
    const adoptions = state.read('adoptions', {});
    const entries = [];
    for (const m of markers) {
      for (const [id, rec] of Object.entries(adoptions)) {
        const w = Date.parse(rec?.written_at);
        if (rec?.state !== 'active' || !isSha256Hex(rec.bundle_sha256) || !Number.isFinite(w) || !(m.at > w)) continue;
        const shown = m.items.some((i) => i.adoption_id === id && i.rendered_sha256 === rec.bundle_sha256);
        const kind = shown ? 'template_activated' : 'template_inject_missing';
        if (!shown) logger.warn(`activation: group ${m.group} started without template adoption ${id} as written; reported as inject missing`);
        entries.push({
          key: `${kind}:${id}:${rec.bundle_sha256}:${rec.written_at}:group`, org_id: rec.org_id,
          item: { kind, adoption_id: id, rendered_sha256: rec.bundle_sha256 },
        });
      }
    }
    checkedAt = markers.at(-1).at;
    const fresh = [...new Map(entries.map((e) => [e.key, e])).values()];
    if (fresh.length && queue(fresh) > 0) await flush();
  }

  function start(fields) {
    const ev = {
      ...fields, targets: new Map(), outcomes: new Map(), running: new Set(), degraded: false, listedAll: false, listDone: false, startedAt: now(),
    };
    events.push(ev);
    if (events.length > MAX_EVENTS) events = events.slice(-MAX_EVENTS);
    ev.listed = list(ev).catch((err) => { ev.listedAll = true; degrade(ev, err); }).finally(() => { ev.listDone = true; });
    ev.done = ev.listed.then(() => checkTargets(ev)).catch((err) => logger.warn(`activation: write event (${what(ev)}) failed (${err.message})`));
  }

  return {
    // A template write the market accepted, made at `at` (when the slots were changed): one write event.
    recordWrite({ adoptionId, renderedSha, at }) {
      if (!isCanonicalUuid(adoptionId) || !isSha256Hex(renderedSha)) return 'invalid';
      const t = Number.isFinite(Date.parse(at)) ? Date.parse(at) : now();
      state.update('adoptions', {}, (d) => {
        if (d[adoptionId]?.bundle_sha256 === renderedSha) d[adoptionId].written_at = new Date(t).toISOString();
      });
      start({ at: t, adoptionId, sha: renderedSha, removed: false });
      return 'pending';
    },

    // A template removal that took the adoption out of its slot at `at`: a write event too. No starter message follows.
    recordRemove({ adoptionId, at }) {
      if (!isCanonicalUuid(adoptionId)) return 'invalid';
      start({ at: Number.isFinite(Date.parse(at)) ? Date.parse(at) : now(), adoptionId, sha: null, removed: true });
      return 'pending';
    },

    // For the starter message of a just written adoption: null to send it now (its DM group is not running, already
    // shows the template, cannot be named, or the Dashboard cannot be used), else {until, group} to hold it. Waits
    // WELCOME_LIST_WAIT_MS at most for the running groups to be listed, never for a restart (the event makes it).
    async welcome(adoptionId, { conversationId = null } = {}) {
      const ev = events.findLast((e) => e.adoptionId === adoptionId && !e.removed);
      if (!ev) return null;
      let timer;
      const listed = await Promise.race([
        ev.listed.then(() => true),
        new Promise((resolve) => { timer = setTimeout(resolve, WELCOME_LIST_WAIT_MS, false); timer.unref?.(); }),
      ]);
      clearTimeout(timer);
      if (listed && ev.degraded) {
        logger.info(`activation: starter message of ${tag(ev)} sent at once: session groups cannot be restarted`);
        return null;
      }
      const group = dmGroupId(mode(), conversationId);
      if (!group) {
        alerts.raise(WELCOME_ALERT, `starter message of ${tag(ev)} sent before its template was confirmed (dm_unresolved)`);
        return null;
      }
      if (confirmedIn(group, ev) || (listed && !(await dmRunning(ev, group)))) return null;
      const hold = { group, ev, deadline: now() + CONFIRM_WAIT_MS, checkedAt: now(), running: listed ? true : null };
      holds.set(adoptionId, hold);
      logger.info(`activation: starter message of ${tag(ev)} waits until group ${group} has the template`
        + `${listed ? '' : ' (running session groups not listed yet)'}`);
      return { until: hold.deadline, group };
    },

    // The state of a held starter message: 'held', 'confirmed' (its group shows the template), 'degraded' (no restart
    // can come), 'not_running' (its group was found not running once listed), 'expired' (CONFIRM_WAIT_MS passed) or
    // 'lost' (not held by this process: the component restarted).
    welcomeHold(adoptionId) {
      const h = holds.get(adoptionId);
      if (!h) return 'lost';
      if (confirmedIn(h.group, h.ev)) {
        holds.delete(adoptionId);
        return 'confirmed';
      }
      if (h.ev.degraded) {
        holds.delete(adoptionId);
        return 'degraded';
      }
      if (h.running === false) {
        holds.delete(adoptionId);
        return 'not_running';
      }
      if (now() < h.deadline) return 'held';
      holds.delete(adoptionId);
      const restart = h.ev.outcomes.get(h.group) ?? 'none';
      const waited = Math.round((now() - h.deadline + CONFIRM_WAIT_MS) / 1000);
      alerts.raise(WELCOME_ALERT, `starter message of ${tag(h.ev)} sent before group ${h.group} was confirmed to have its template `
        + `(restart: ${restart}, waited ${waited} s)`);
      return 'expired';
    },

    holding: () => holds.size,

    // While starter messages are held: their DM groups are checked for a restart every DM_RESTART_CHECK_MS.
    async holdTick() {
      for (const [id, h] of holds) {
        if (now() - h.deadline >= HOLD_FORGET_MS) {
          holds.delete(id);
          continue;
        }
        if (h.ev.degraded || !h.ev.listDone) continue;
        if (h.running === null) {
          try {
            h.running = await dmRunning(h.ev, h.group);
          } catch (err) {
            logger.debug(`activation: DM group ${h.group} not looked up (${err.message})`);
          }
        }
        if (!h.ev.targets.has(h.group) || now() - h.checkedAt < DM_RESTART_CHECK_MS) continue;
        h.checkedAt = now();
        try {
          await checkTargets(h.ev, h.group);
        } catch (err) {
          logger.warn(`activation: DM group ${h.group} check failed (${err.message})`);
        }
      }
    },

    // Every ACTIVATION_CHECK_MS: the targets still waiting are checked again, and the markers reported.
    async tick() {
      await refreshRuntimes();
      for (const ev of [...events]) {
        try {
          await ev.listed;
          if (!ev.listedAll && !ev.degraded) await list(ev, true);
          await checkTargets(ev);
        } catch (err) {
          logger.warn(`activation: write event (${what(ev)}) not checked (${err.message})`);
        }
      }
      // A handled event is kept CONFIRM_WAIT_MS after it started so the starter message of its write still finds it.
      events = events.filter((e) => e.targets.size > 0 || !e.listedAll || now() - e.startedAt < CONFIRM_WAIT_MS);
      try {
        await passive();
      } catch (err) {
        logger.warn(`activation: session markers not checked (${err.message})`);
      }
      return 'groups';
    },

    // Resolves once every write event has been handled as far as it can be now.
    settled: () => Promise.all(events.map((e) => e.done)),
  };
}
