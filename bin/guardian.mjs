#!/usr/bin/env node
// Wizard Guardian: runs every minute (wizard-guardian.timer), independent of the Agent Service and Hermes.
// For each broken link it restarts the piece, undoes a fresh Agent Service update if a restart doesn't help,
// and as a last resort starts a Troubleshooter repair through the box's Claude/ChatGPT/Tinfoil connection apps.
// GUARDIAN_ACT=0 (or --dry-run) makes it report-only.
// Every action is logged to the incident log (the Troubleshooter page shows it). The owner's Wizard thread hears
// only what he must act on (#68): a sign-in to renew, a restart only he can confirm, or an outage repairs did not
// clear in a day. One post per problem a day at most, never a running commentary of restarts and repairs.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import http from 'node:http';
import { CONFIG, CHECKS, ACTIONS, runChecks, doAction, deployInProgress, lastAgentRelease, logIncident, run, hermesRestartState } from '../lib/checks.mjs';
import { listPlans } from '../lib/repair-plan.mjs';
import { gatherEvidence, nameCause, causeKey, causeText, limitActive, agentHealth, hotfixIssue, fileHotfix, fixLive } from '../lib/outage-cause.mjs';
import { watchApps } from '../lib/app-health.mjs';
import '../lib/switches.mjs'; // clears a box's stored values of retired switches, also when the page server never restarts

const STATE = path.join(CONFIG.stateDir, 'guardian.json');
const TOKEN = path.join(CONFIG.stateDir, 'guardian.token');
const HOUR = 3600e3;
// A dead sign-in is not fixed by a restart or by undoing an update: the reply check and the agent's sign-in check (#62).
const NOT_A_RESTART = ['agent-reply', 'agent-signin'];
const MAX_FIXES_PER_HOUR = 3;
const ROLLBACK_WINDOW = 2 * HOUR; // undo only an update installed this recently
const AI_REPAIR_GAP = 2 * HOUR;
const PRE_UPDATE_LOOKBACK = 6 * HOUR; // the link must have been healthy this long before an update for the update to take the blame
const RESTART_MUST_HOLD = 30 * 60e3; // a restart that did not keep a piece working this long...
const RESTART_PAUSE = HOUR; // ...is not repeated for this long; the guardian escalates once instead
const RECUR_WINDOW = 2 * HOUR; // the same check failing again this soon means the last "recovery" fixed nothing
const BUSY_NOTE_GAP = 30 * 60e3; // at most one "Hermes is slow" note per half hour, however often it flaps
export const BUSY_TEXT = 'Hermes is taking a long time to accept new messages; your messages are queued and will send.';
// #68 (26 Nov 2026: 37 posts in 19 h about one false alarm; James: "Please do not put these in my inbox if nothing
// is needed from me."). Restarts, repairs, pauses and named causes go to the incident log only. The owner's thread
// gets a problem once a day at most, and an outage the guardian can't clear only after it has lasted this long.
export const OWNER_AFTER = +(process.env.GUARDIAN_OWNER_AFTER_H || 24) * HOUR;
const POST_AGAIN = 24 * HOUR;
const OWN_POST = ['agent-reply', 'agent-signin', 'replies-start']; // these have their own owner message
const STALL_ASK_AFTER = 5 * 60e3; // replies not starting this long, and the repair chat has not cleared it: ask the owner

// Replies not starting while Hermes says it is fine (8 Nov 2026). The guardian never restarts Hermes for this
// (that interrupts every agent's work). First the repair chat looks for the cause; if replies still are not
// starting 5 min in, one message asks the owner to confirm the restart on the Troubleshooter page. Returns what to do.
export function stallSteps(s, check, now, repairFree) {
  if (!check || check.ok) { const ended = s.stall; s.stall = null; return ended ? [{ step: 'ended', since: ended.since }] : []; }
  s.stall ||= { since: now };
  const steps = [];
  if (!s.stall.repairAsked && repairFree) { s.stall.repairAsked = now; steps.push({ step: 'repair' }); }
  if (!s.stall.ownerAsked && now - s.stall.since >= STALL_ASK_AFTER) { s.stall.ownerAsked = now; steps.push({ step: 'ask-owner' }); }
  return steps;
}

// The Troubleshooter page is the owner's way back, so the guardian watches it too: a page process that is
// running but no longer answering (Restart=always only covers one that exits) is restarted after two missed
// minutes, report-only mode included (it holds no owner work; a page that does not answer helps nobody).
const SELF_MISSES = 2;
export function selfWatchStep(s, answering) {
  if (answering) { s.selfMiss = 0; return null; }
  s.selfMiss = (s.selfMiss || 0) + 1;
  return s.selfMiss >= SELF_MISSES && s.selfMiss % SELF_MISSES === 0 ? 'restart' : null;
}
function pingSelf() {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port: +(process.env.TROUBLESHOOT_PORT || 9691), path: '/troubleshoot/api/ping', timeout: 8000 }, res => { res.resume(); resolve(res.statusCode === 200); });
    req.on('timeout', () => req.destroy(new Error('timeout'))); req.on('error', () => resolve(false));
  });
}

// A drain somebody else started (an update, a reload) that holds the owner's messages back (replies not starting)
// for GUARDIAN_DRAIN_FORCE_MIN: the guardian stops the wait, as the owner's "Restart your agent now" would. Scheduled
// tasks and other background work never lock the owner out for longer than that (9 Nov 2026: 10 min of refused
// messages behind a 30 min drain cap). An owner-asked restart bounds itself sooner (HERMES_FORCE_AFTER_S).
export const DRAIN_FORCE_MS = +(process.env.GUARDIAN_DRAIN_FORCE_MIN || 10) * 60e3;
export function drainForceDue(rs, stall, now) {
  if (!rs || !['draining', 'requested'].includes(rs.state) || rs.forcedAt || rs.ours) return false;
  if (!stall || stall.ok) return false;
  return !!rs.drainSince && now - rs.drainSince >= DRAIN_FORCE_MS;
}

// Restart-loop guard (7 Nov 2026: four Agent Service restarts in an hour while Hermes was the slow part; each one
// cut off work in flight). If the last restart of this piece did not keep it working for 30 min, hold restarts of it
// for the next hour. `fresh` is true only on the run that starts the hold, so the escalation happens once.
export function restartHold(s, id, now) {
  const hold = s.restartHold?.[id];
  if (hold && now < hold.until) return { held: true, fresh: false, hold };
  const last = s.lastFix?.[id];
  if (last && now - last < RESTART_MUST_HOLD) return { held: true, fresh: true, hold: { since: now, until: now + RESTART_PAUSE, lastFix: last } };
  return { held: false };
}

// Recurrence = unfixed (13 Nov 2026, #46: four Agent Service outages in under three hours, each "recovered" by a
// restart while a phone kept resending one request). Records this outage's start for each failing check and returns
// how many earlier outages of the same check began in the last two hours (0 = a first outage).
export function outageRecurrence(s, ids, now) {
  s.outageStarts ||= {};
  for (const [id, times] of Object.entries(s.outageStarts)) {
    const kept = times.filter(t => now - t < RECUR_WINDOW);
    if (kept.length) s.outageStarts[id] = kept; else delete s.outageStarts[id];
  }
  let before = 0;
  for (const id of ids) {
    const prior = s.outageStarts[id] || [];
    before = Math.max(before, prior.length);
    s.outageStarts[id] = [...prior, now];
  }
  return before;
}
const ordinal = n => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' })[n % 10] || 'th'}`;
// What the guardian says when an outage ends. A repeat is never called fixed.
export function recoveryText(outage, now) {
  const mins = Math.max(1, Math.round((now - outage.since) / 60e3));
  if (!outage.repeat) return { log: `Wizard is working again (problem lasted about ${mins} min).`, ok: true,
    post: `**Wizard is working again.** The problem that started at ${bkk(outage.since)} (${ZONE_NAME}) is fixed; it lasted about ${mins} min. Details: /troubleshoot/` };
  const n = outage.repeat + 1;
  const said = `Wizard is answering again for now, but this is the ${ordinal(n)} time in 2 hours the same problem has stopped it, so it isn't fixed yet`;
  return { log: `${said} (this time it lasted about ${mins} min).`, ok: false,
    post: `**${said}.** This time it started at ${bkk(outage.since)} (${ZONE_NAME}) and lasted about ${mins} min. Wizard is looking for the cause. Details: /troubleshoot/` };
}

// Busy = the piece answers but is waiting on Hermes (see lib/checks.mjs). One plain note when it starts and one
// when it ends, never one a minute. Returns the notes to log.
export function busyNotes(s, checks, now) {
  const busy = checks.filter(c => c.busy);
  const notes = [];
  if (busy.length) {
    s.busy ||= { since: now, noted: false };
    if (!s.busy.noted && now - (s.busyNotedAt || 0) >= BUSY_NOTE_GAP) {
      s.busy.noted = true;
      s.busyNotedAt = now;
      notes.push({ kind: 'busy', checks: busy.map(c => c.id), text: BUSY_TEXT });
    }
  } else if (s.busy) {
    const mins = Math.max(1, Math.round((now - s.busy.since) / 60e3));
    if (s.busy.noted) notes.push({ kind: 'busy-ended', text: `Hermes is accepting new messages normally again (it was slow for about ${mins} min).` });
    s.busy = null;
  }
  return notes;
}

// Undo an update only when the evidence says the update caused the failure: it was installed recently,
// this link never failed in the hours before it, it is not a version we already undid or rolled back to.
// A problem that predates the update (load, a slow disk, a bug in an older version) is never "fixed" by
// undoing the newest release — that can remove the very fix for it.
export function updateCausedIt(s, id, release, now) {
  if (now - release.changedAt >= ROLLBACK_WINDOW) return false;
  if (s.rolledBack?.[id] === release.target || s.rolledBackTo?.[id] === release.target) return false;
  const before = (s.failTimes?.[id] || []).filter(t => t < release.changedAt && release.changedAt - t < PRE_UPDATE_LOOKBACK);
  return before.length === 0;
}
// GUARDIAN_ACT=0: report-only (checks, counts and logs what it would do, never restarts, rolls back or starts a repair).
const DRY = process.argv.includes('--dry-run') || process.env.GUARDIAN_ACT === '0';
const THREAD = process.env.GUARDIAN_THREAD || '';

const load = () => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return { fails: {}, fixes: {}, outage: null, lastAiRepair: 0, rolledBack: {} }; } };
const save = s => { fs.writeFileSync(STATE + '.tmp', JSON.stringify(s, null, 1), { mode: 0o600 }); fs.renameSync(STATE + '.tmp', STATE); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

export function guardianToken() {
  try { return fs.readFileSync(TOKEN, 'utf8').trim(); } catch {}
  const t = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(TOKEN, t, { mode: 0o600 });
  return t;
}

// The one way into the owner's thread: one post per problem (once per outage, and not again within a day after it
// ends and comes back), whatever happens every minute in between.
export function postDue(s, problem, now) {
  if (s.outage?.told?.includes(problem)) return false;
  return !(s.posted?.[problem] && now - s.posted[problem] < POST_AGAIN);
}
async function postOnce(s, problem, body, now) {
  s.posted ||= {};
  for (const [k, t] of Object.entries(s.posted)) if (now - t >= POST_AGAIN) delete s.posted[k];
  if (!postDue(s, problem, now)) return false;
  if (!await postThread(`guardian-${problem}-${now}`, body)) return false;
  s.posted[problem] = now;
  if (s.outage) s.outage.told = [...(s.outage.told || []), problem];
  return true;
}
// An outage restarts and the repair chat have not cleared for OWNER_AFTER: the one thing the owner can do. A repair
// plan waiting for his OK is a decision only he can make; otherwise the repair chat is where he picks it up.
export function stuckText(labels, hours, plan) {
  const head = `**${labels.join(', ')} ${labels.length > 1 ? 'have' : 'has'} not been working for ${hours} hours, and Wizard could not fix ${labels.length > 1 ? 'them' : 'it'} by itself.**`;
  return plan ? `${head} A repair is ready and needs your OK: open the Troubleshooter and tap Approve and run on "${plan.title}": /troubleshoot/${plan.conv ? `#open=${plan.conv}` : ''}`
    : `${head} Open the Troubleshooter and tell its repair chat what you see: /troubleshoot/`;
}
function waitingPlan() {
  try { const p = listPlans({ limit: 20 }).find(x => x.state === 'proposed'); return p ? { title: p.plan?.title || 'the proposed repair', conv: p.convId || '' } : null; } catch { return null; }
}

async function postThread(key, body) {
  if (!THREAD || DRY) return false;
  const f = path.join(CONFIG.stateDir, 'post.md');
  fs.writeFileSync(f, body);
  const py = path.join(os.homedir(), '.hermes/hermes-agent/venv/bin/python');
  const r = await run(py, [path.join(os.homedir(), '.hermes/scripts/wizard_thread_post.py'), THREAD, key, f], { timeout: 60000 });
  if (!r.ok) logIncident({ kind: 'report-failed', detail: (r.err || r.out).slice(-300) });
  return r.ok;
}

function startAiRepair(message) {
  return new Promise(resolve => {
    const body = JSON.stringify({ message, engine: 'auto' });
    const req = http.request({ host: '127.0.0.1', port: +(process.env.TROUBLESHOOT_PORT || 9691), path: '/troubleshoot/api/guardian-repair', method: 'POST', timeout: 10000,
      headers: { 'Content-Type': 'application/json', 'X-Guardian-Token': guardianToken(), 'Content-Length': Buffer.byteLength(body) } }, res => {
      let b = ''; res.on('data', d => { b += d; }); res.on('end', () => { try { resolve(res.statusCode < 300 ? JSON.parse(b) : null); } catch { resolve(null); } });
    });
    req.on('timeout', () => req.destroy()); req.on('error', () => resolve(null));
    req.end(body);
  });
}

const bare = s => String(s || '').replace(/\.$/, '');
// Times in reports use the owner's zone (GUARDIAN_TZ, e.g. Asia/Bangkok), else the server's own zone.
const ZONE = (() => { try { return new Intl.DateTimeFormat('en-GB', { timeZone: process.env.GUARDIAN_TZ || undefined }).resolvedOptions().timeZone; } catch { return Intl.DateTimeFormat().resolvedOptions().timeZone; } })();
const ZONE_NAME = ZONE.split('/').pop().replace(/_/g, ' ');
const bkk = d => new Date(d).toLocaleTimeString('en-GB', { timeZone: ZONE, hour: '2-digit', minute: '2-digit' });

// The one escalation when a restart did not hold: pause restarts of this piece, then ask for a repair (or, if one
// started recently, tell the owner). Never repeated while the pause lasts.
async function pauseRestarts(s, c, hold, now, actionsTaken) {
  const text = `Restarting ${c.label} at ${bkk(hold.lastFix)} (${ZONE_NAME} time) didn't keep it working (${bare(c.detail)}), so Wizard won't restart it again before ${bkk(hold.until)}.`;
  if (DRY) { console.log(`[dry-run] would pause restarts: ${text}`); return; }
  s.restartHold[c.id] = hold;
  if (now - (s.lastAiRepair || 0) > AI_REPAIR_GAP) {
    const r = await startAiRepair(`Automatic check: ${text} Find the cause, fix it, verify with the status script, and explain what you did in plain words.`);
    if (r?.id) {
      s.lastAiRepair = now;
      logIncident({ kind: 'restart-paused', check: c.id, until: hold.until, conversation: r.id, text: `${text} Wizard asked your AI subscription to find the cause.` });
      actionsTaken.push({ label: c.label, action: 'ai-repair', fixed: false, conversation: r.id });
      return;
    }
  }
  logIncident({ kind: 'restart-paused', check: c.id, until: hold.until, text: `${text} Details: /troubleshoot/` });
}

// #47: a repeat outage gets its cause named from the box's own evidence, contained (the
// Agent Service's per-device limit, or undoing a fresh update), one hotfix filed through the Tracker, and one plain
// status for the owner (s.knownCause, shown on the Troubleshooter page) until that fix is live or the outages have
// stopped for KNOWN_CAUSE_QUIET (#82). Returns the check ids the containment covers, so the restart loop leaves them
// alone this run.
const HOTFIX_AGAIN = 24 * HOUR; // one filed hotfix per cause a day, however often it comes back
const FIX_CHECK_GAP = 30 * 60e3;
const KNOWN_CAUSE_MAX = 7 * 24 * HOUR;
const KNOWN_CAUSE_QUIET = HOUR;
async function containRecurring(s, recurring, now) {
  const contained = new Set();
  if (!recurring.length || s.outage.cause) return contained;
  const ids = recurring.map(c => c.id);
  const starts = ids.flatMap(id => s.outageStarts?.[id] || []).sort((a, b) => a - b);
  const ev = await gatherEvidence(now - RECUR_WINDOW);
  // An Agent Service update can only take the blame for the Agent Service's own outages (#82: a Wizard screens blip was
  // blamed on one), and going back to an older release is the guardian's own undo, not an update.
  const agentStart = ids.includes('agent-service') ? s.outageStarts['agent-service'][0] : 0;
  const release = agentStart ? await lastAgentRelease() : null;
  const updated = release && s.rolledBackTo?.['agent-service'] !== release.target ? release : null;
  const cause = nameCause({ ...ev, release: updated, firstStart: agentStart, now });
  s.outage.cause = cause.kind;
  if (cause.kind === 'unknown') {
    logIncident({ kind: 'cause-unknown', text: `The box's logs don't show yet what keeps stopping ${recurring.map(c => c.label).join(', ')}; the repair chat looks further.` });
    return contained;
  }
  const key = causeKey(cause);
  let limiting = false, rolledBack = null, containment = '';
  if (cause.kind === 'update') {
    const act = ACTIONS['rollback:agent-service'] && s.rolledBack?.['agent-service'] !== cause.release ? 'rollback:agent-service' : null;
    if (act && DRY) { console.log(`[dry-run] keeps coming back right after update ${cause.release}: would ${act}`); containment = 'would undo the last update (report-only)'; }
    else if (act) {
      const r = await doAction(act);
      rolledBack = r.ok;
      s.rolledBack ||= {}; s.rolledBack['agent-service'] = cause.release;
      const back = await lastAgentRelease();
      if (back) s.rolledBackTo['agent-service'] = back.target;
      s.lastFix['agent-service'] = now;
      contained.add('agent-service');
      containment = r.ok ? `undid Agent Service release ${cause.release}` : `undoing release ${cause.release} failed`;
      logIncident({ kind: 'auto-fix-result', action: act, ok: r.ok, text: r.ok ? 'This started right after the last update, so Wizard undid that update.' : `Wizard could not undo the last update: ${bare(r.detail)}.` });
    }
  } else {
    limiting = limitActive(await agentHealth(), cause);
    if (limiting && DRY) { console.log(`[dry-run] the Agent Service already limits ${cause.method} ${cause.route}: would hold restarts`); containment = 'the Agent Service limits it (report-only)'; }
    else if (limiting) {
      // The limit keeps one device from freezing the service; a restart would only cut off work in flight.
      for (const id of ids) { s.restartHold[id] = { since: now, until: now + RESTART_PAUSE, lastFix: s.lastFix[id] || now, contained: key }; contained.add(id); }
      containment = `the Agent Service limits ${cause.method} ${cause.route} per device`;
    } else containment = 'none yet: this box\'s Agent Service has no per-device limit (wizard-agent-service#513), so Wizard restarts it when it freezes';
  }
  s.hotfixes ||= {};
  for (const [k, h] of Object.entries(s.hotfixes)) if (now - h.at >= HOTFIX_AGAIN) delete s.hotfixes[k];
  let filed = s.hotfixes[key];
  if (!filed) {
    const issue = hotfixIssue(cause, { loop: ev.loop, outages: starts, containment });
    if (DRY) console.log(`[dry-run] would file ${issue.repo}: ${issue.title}`);
    else {
      const r = await fileHotfix(issue);
      if (r.ok) { filed = s.hotfixes[key] = { at: now, url: r.url, ref: r.ref }; logIncident({ kind: 'hotfix-filed', cause: key, issue: r.ref, url: r.url, text: `Wizard asked for a fix: ${r.url || r.ref}` }); }
      else logIncident({ kind: 'hotfix-failed', cause: key, text: `Wizard could not file the fix request: ${String(r.error).slice(0, 200)}` });
    }
  }
  const text = causeText(cause, { limiting, rolledBack, filed: filed ? true : DRY ? null : false });
  logIncident({ kind: 'cause-found', ok: false, cause: key, containment, ...(filed ? { issue: filed.ref } : {}), text });
  if (DRY) { console.log(`[dry-run] cause: ${text}`); return contained; }
  const same = s.knownCause?.key === key;
  s.knownCause = { key, kind: cause.kind, text, since: same ? s.knownCause.since : now, issue: filed?.ref || '', url: filed?.url || '', checkedAt: now };
  return contained; // shown on the Troubleshooter page (s.knownCause); nothing for the owner to do, so no post (#68)
}
// The owner's status ends once Wizard has gone KNOWN_CAUSE_QUIET without an outage (#82: a blip's line stayed red for four
// days while every check was green), when the filed fix is live (checked at most every half hour), or after a week.
async function knownCauseDone(s, now) {
  const k = s.knownCause;
  if (!k) return;
  // A line named before #82 has no lastOutage yet: its last failed check says when.
  if (s.outage) k.lastOutage = now;
  else if (now - (k.lastOutage ||= Math.max(k.since, ...Object.values(s.failTimes).flat())) >= KNOWN_CAUSE_QUIET) { s.knownCause = null; return; }
  if (now - k.since >= KNOWN_CAUSE_MAX) { s.knownCause = null; return; }
  if (!k.issue || now - (k.checkedAt || 0) < FIX_CHECK_GAP || DRY) return;
  k.checkedAt = now;
  if (await fixLive(k.issue)) {
    s.knownCause = null;
    logIncident({ kind: 'recovered', ok: true, text: `The fix for what kept stopping Wizard is live (${k.issue}).` });
  }
}

async function main() {
  const s = load();
  const now = Date.now();
  // Report-only mode (GUARDIAN_ACT=0) still tells the owner: a notification repairs nothing.
  await watchApps(s, save, now, { dry: process.argv.includes('--dry-run') }).catch(e => console.error(`app health: ${e.message}`));
  if (await deployInProgress()) { console.log('Agent Service update in progress; checking again next minute.'); return; }
  // Hermetic runs (tests, rehearsals) use their own state folder and never touch the real page's unit unless named.
  const selfUnit = process.env.TROUBLESHOOT_UNIT ?? (process.env.TROUBLESHOOT_STATE ? '' : 'wizard-troubleshooter.service');
  if (selfUnit && selfWatchStep(s, await pingSelf()) === 'restart') {
    if (process.argv.includes('--dry-run')) console.log(`[dry-run] would restart ${selfUnit}: the Troubleshooter page is not answering`);
    else {
      const r = await run('systemctl', ['--user', 'restart', selfUnit], { timeout: 60000 });
      logIncident({ kind: 'auto-fix-result', action: 'restart:troubleshooter', ok: r.ok, text: r.ok ? 'The Troubleshooter page stopped answering, so Wizard restarted it.' : `The Troubleshooter page stopped answering and could not be restarted: ${(r.err || r.out).slice(-200)}` });
    }
  }
  const status = await runChecks();
  const byId = Object.fromEntries(CHECKS.map(c => [c.id, c]));
  const failing = status.checks.filter(c => !c.ok && !c.skipped);
  const actionsTaken = [];

  s.probeSeen ||= {};
  s.failTimes ||= {};
  s.rolledBackTo ||= {};
  s.lastFix ||= {};
  s.restartHold ||= {};
  for (const [id, hold] of Object.entries(s.restartHold)) if (now >= hold.until) delete s.restartHold[id];
  for (const c of status.checks) {
    // Busy is not broken: it never counts toward a restart or takes the blame for an update.
    if (!c.ok && !c.busy) s.failTimes[c.id] = [...(s.failTimes[c.id] || []).filter(t => now - t < PRE_UPDATE_LOOKBACK + ROLLBACK_WINDOW), now];
    if (c.ok || c.busy) s.fails[c.id] = 0;
    else if (!byId[c.id].replyProbe || (c.checkedAt && s.probeSeen[c.id] !== c.checkedAt)) s.fails[c.id] = (s.fails[c.id] || 0) + 1;
    if (c.checkedAt) s.probeSeen[c.id] = c.checkedAt;
  }
  for (const note of busyNotes(s, status.checks, now)) {
    console.log(`${DRY ? '[dry-run] ' : ''}${note.text}`);
    if (!process.argv.includes('--dry-run')) logIncident(note);
  }
  for (const c of status.checks.filter(c => c.busy)) console.log(`${DRY ? '[dry-run] ' : ''}busy, not restarting: ${c.label} - ${c.detail}`);

  const isCoreFailure = c => !c.ok && !c.busy && (byId[c.id].incident || (!byId[c.id].noAutoFix && (c.id !== 'agent-reply' || s.fails[c.id] >= 2)));

  // Outage bookkeeping (only core links count as "Wizard is down").
  const core = failing.filter(isCoreFailure);
  if (core.length && !s.outage) {
    const repeat = outageRecurrence(s, core.map(c => c.id), now);
    const again = core.filter(c => s.outageStarts[c.id].length > 1).map(c => c.id);
    s.outage = { since: now, first: core.map(c => `${c.label}: ${c.detail}`), ...(repeat ? { repeat, again } : {}) };
    const stalled = core.find(c => c.id === 'replies-start');
    const what = core.some(c => c.id === 'agent-reply') ? `Wizard can't reply: ${bare(core.find(c => c.id === 'agent-reply').detail)}`
      : stalled ? `Replies aren't starting: ${bare(stalled.detail)}` : `Problem found: ${core.map(c => `${c.label} (${bare(c.detail)})`).join('; ')}`;
    logIncident({ kind: 'outage', ...(repeat ? { recurring: repeat + 1 } : {}),
      text: repeat ? `This keeps coming back (the ${ordinal(repeat + 1)} time in 2 hours): ${what}. A restart only gets Wizard going for a while.` : what });
  }

  // #47: name, contain and file the cause of a repeat outage, before any restart.
  const contained = s.outage?.repeat
    ? await containRecurring(s, core.filter(c => !NOT_A_RESTART.includes(c.id) && (s.outage.again || []).includes(c.id)), now) : new Set();
  await knownCauseDone(s, now);

  const crashing = [];
  for (const c of failing) {
    const def = byId[c.id];
    if (contained.has(c.id)) continue; // contained above: limited per device, or the update was just undone
    if (c.busy) continue; // alive and waiting on Hermes: a restart cannot help and would cut off messages being sent
    if (c.crashLoop) { crashing.push(c); continue; } // systemd keeps restarting it already: another restart cannot fix it
    if (def.noAutoFix || c.id === 'agent-reply' || c.state === 'expired' || s.fails[c.id] < (def.threshold || 2)) continue;
    const recent = (s.fixes[c.id] || []).filter(t => now - t < HOUR);
    s.fixes[c.id] = recent;
    const release = def.rollback ? await lastAgentRelease() : null;
    const freshUpdate = release && updateCausedIt(s, c.id, release, now);
    // Escalation: restart first; if a restart already failed to help and an update is fresh, undo it.
    let action = null;
    if (recent.length >= 1 && freshUpdate) action = `rollback:${c.id}`;
    else {
      const guard = restartHold(s, c.id, now);
      if (guard.held) {
        if (guard.fresh) await pauseRestarts(s, c, guard.hold, now, actionsTaken);
        continue;
      }
      if (recent.length < MAX_FIXES_PER_HOUR) action = `restart:${c.id}`;
    }
    if (!action) continue;
    const healAnyway = def.safeFix && process.env.GUARDIAN_ACT === '0' && !process.argv.includes('--dry-run') && CONFIG.healAddressesInReportOnly;
    if (DRY && !healAnyway) { console.log('[dry-run] would', action, 'for', c.label, '-', c.detail); if (process.env.GUARDIAN_ACT === '0' && s.fails[c.id] === (def.threshold || 2)) logIncident({ kind: 'would-fix', action, text: `Report-only: ${c.label} wasn't working (${bare(c.detail)}); the guardian would ${action.startsWith('rollback') ? 'undo the last update' : 'restart it'}.` }); continue; }
    logIncident({ kind: 'auto-fix', action, text: `${c.label} wasn't working (${bare(c.detail)}). Wizard ${action.startsWith('rollback') ? 'is undoing the last update' : def.safeFix ? 'is repairing it' : 'is restarting it'}.` });
    const r = await doAction(action);
    recent.push(now);
    s.lastFix[c.id] = now;
    if (action.startsWith('rollback') && release) {
      s.rolledBack[c.id] = release.target;
      const back = await lastAgentRelease();
      if (back) s.rolledBackTo[c.id] = back.target; // never "undo" our own undo
    }
    await sleep(8000);
    const again = (await runChecks()).checks.find(x => x.id === c.id);
    const fixed = r.ok && again?.ok;
    // A drain restart (Hermes) lands minutes later: it is in progress, not a restart that didn't help.
    const pending = r.ok && r.pending && !fixed;
    actionsTaken.push({ label: c.label, action, fixed, pending, detail: c.detail, result: r.detail });
    logIncident({ kind: 'auto-fix-result', action, ok: fixed, ...(pending ? { pending: true } : {}), text: fixed ? (s.outage?.repeat ? `${c.label} answers again for now, but this keeps coming back.` : `${c.label} is working again.`) : pending ? `${c.label} is restarting: it finishes the replies in progress first, then comes back by itself.` : `${c.label} is still not working after ${action.startsWith('rollback') ? 'undoing the update' : 'a restart'}.` });
    if (fixed) s.fails[c.id] = 0;
  }

  // A repeat outage needs its cause found: the restart above only keeps Wizard usable meanwhile. Once per outage
  // (and per AI_REPAIR_GAP), never for a sign-in, which has its own repair chat below.
  const recurringCore = core.filter(c => !NOT_A_RESTART.includes(c.id) && (s.outage?.again || []).includes(c.id));
  if (s.outage?.repeat && !s.outage.causeAsked && recurringCore.length) {
    const n = s.outage.repeat + 1;
    const text = recurringCore.map(c => `- ${c.label}: ${c.detail}`).join('\n');
    if (DRY) console.log(`[dry-run] the same outage came back (${n} times in 2 h), would start a repair chat for the cause:\n${text}`);
    else if (now - (s.lastAiRepair || 0) > AI_REPAIR_GAP) {
      const named = s.knownCause && s.outage.cause && s.outage.cause !== 'unknown' ? `The box's logs point to: ${s.knownCause.text}${s.knownCause.url ? ` Hotfix filed: ${s.knownCause.url}.` : ''}\n` : '';
      const r = await startAiRepair(`Automatic check: this has stopped Wizard ${n} times in the last 2 hours. Each restart brought it back only for a while, so restarting is not the fix:\n${text}\n${named}Find what keeps causing it: the [event-loop] lines in the Agent Service journal (which routes stall), whether one device or client keeps resending the same request, and whether it began right after an update. Propose a repair for the cause (propose_repair), verify with check_status, and explain in plain words.`);
      if (r?.id) {
        s.lastAiRepair = now;
        s.outage.causeAsked = r.id;
        logIncident({ kind: 'repair-started', conversation: r.id, text: `${recurringCore.map(c => c.label).join(', ')} keeps failing again after restarts. Wizard asked your AI subscription to find the cause.` });
        actionsTaken.push({ label: recurringCore.map(c => c.label).join(', '), action: 'ai-repair', fixed: false, conversation: r.id });
      }
    }
  }

  // A crash loop needs its cause found, not another restart: the repair chat, once per AI_REPAIR_GAP.
  if (crashing.length) {
    const text = crashing.map(c => `- ${c.label}: ${c.detail}`).join('\n');
    if (DRY) console.log(`[dry-run] crash loop, would start a repair chat:\n${text}`);
    else if (now - (s.lastAiRepair || 0) > AI_REPAIR_GAP) {
      const r = await startAiRepair(`Automatic check: these keep crashing; systemd restarts them and they crash again:\n${text}\nRead the unit's journal for the error, find the cause, fix it (propose_repair for a code or config change), verify with check_status, and explain in plain words.`);
      if (r?.id) {
        s.lastAiRepair = now;
        logIncident({ kind: 'repair-started', conversation: r.id, text: `${crashing.map(c => c.label).join(', ')} keeps crashing. Wizard asked your AI subscription to find the cause.` });
        actionsTaken.push({ label: crashing.map(c => c.label).join(', '), action: 'ai-repair', fixed: false, conversation: r.id });
      }
    }
  }

  // A dead login cannot be restarted away. Start the independent repair chat after two real failures.
  // The agent's own sign-in check (#62) says the same without spending a message, and names where to renew it.
  const replyDown = core.find(c => c.id === 'agent-reply') || core.find(c => c.id === 'agent-signin');
  const signinFix = status.checks.find(c => c.id === 'agent-signin')?.howToFix || '';
  const serverLogin = status.checks.find(c => c.id === 'agent-signin')?.login === 'server';
  // #75: the provider refused the request (e.g. Claude's 400): not a sign-in, so never "sign in again" or "pay".
  const refused = !!replyDown?.rejected;
  if (replyDown && s.outage) {
    const how = refused ? 'Signing in again will not change this. Details: /troubleshoot/' : serverLogin ? `${signinFix} Details: /troubleshoot/` : 'Open the Troubleshooter and tap Sign in again to reconnect your account from this device: /troubleshoot/';
    await postOnce(s, 'signin', `**Wizard can't reply: ${bare(replyDown.detail)}.** ${replyDown.id === 'agent-signin' && !serverLogin ? 'Open the Troubleshooter: /troubleshoot/' : how}`, now);
  }
  if (replyDown && !DRY && !s.outage?.repairStarted) {
    const r = await startAiRepair(refused ? `Wizard can't reply: ${replyDown.detail} Find out from the agent's logs why ${replyDown.provider || 'the provider'} refused the request. Do not tell the owner to pay, buy credits or sign in again, and do not change credentials or billing settings.` : `Wizard can't reply: ${replyDown.detail} Check which sign-in expired. Do not restart services to fix a sign-in. ${serverLogin ? `The agent's sign-in is the server's own Claude login, which the Claude app cannot renew; tell the owner: ${signinFix}` : 'Explain how to reconnect through the connection app from the phone.'} Do not change credentials.`);
    if (r?.id) { s.lastAiRepair = now; s.outage.repairStarted = r.id; logIncident({ kind: 'repair-started', conversation: r.id, text: refused ? `Wizard can't reply. A backup repair chat has started to find out why ${replyDown.provider || 'the AI provider'} refused it.` : `Wizard can't reply. A backup repair chat has started; sign in again from the Troubleshooter.` }); }
  }

  // Replies not starting while Hermes looks healthy: the repair chat first, the owner only for the restart itself.
  const stall = status.checks.find(c => c.id === 'replies-start');
  const hermesCheck = status.checks.find(c => c.id === 'hermes');
  if (hermesCheck?.restarting && stall && !stall.ok) {
    const rs = await hermesRestartState();
    if (drainForceDue(rs, stall, now)) {
      const mins = Math.round((now - rs.drainSince) / 60e3);
      if (DRY) console.log(`[dry-run] a restart has held messages back for ${mins} min: would force-restart:hermes`);
      else {
        const r = await doAction('force-restart:hermes');
        logIncident({ kind: 'auto-fix-result', action: 'force-restart:hermes', ok: r.ok, pending: r.pending, text: `Your agent had been waiting ${mins} min for other work to finish before restarting, holding your messages back, so Wizard stopped the wait. That work resumes after the restart.` });
        actionsTaken.push({ label: 'Your agent (Hermes)', action: 'force-restart:hermes', fixed: r.ok && !r.pending, pending: r.pending, detail: `it had been waiting ${mins} min to restart` });
      }
    }
  }
  for (const { step } of stallSteps(s, stall && !stall.ok ? stall : null, now, now - (s.lastAiRepair || 0) > AI_REPAIR_GAP)) {
    if (step === 'ended') continue; // the outage bookkeeping below logs the recovery
    if (DRY) { console.log(`[dry-run] replies not starting: would ${step}`); continue; }
    if (step === 'repair') {
      const r = await startAiRepair(`Automatic check: replies are not starting. ${stall.detail} Hermes answers its health check, so a restart is not automatic. Look for the cause (Hermes logs, disk and memory, check_status). If nothing else clears it, propose run_fix restart:hermes and wait for the owner to confirm it. Explain in plain words.`);
      if (r?.id) { s.lastAiRepair = now; s.stall.repair = r.id; logIncident({ kind: 'repair-started', conversation: r.id, text: `Replies aren't starting. Wizard asked your AI subscription to find out why.` }); }
    } else if (step === 'ask-owner') {
      const mins = Math.max(1, Math.round((now - s.stall.since) / 60e3));
      const draining = status.checks.find(c => c.id === 'hermes')?.restarting;
      const text = draining ? `Replies haven't started for ${mins} min because your agent is waiting for other work to finish before it restarts. Open the Troubleshooter and tap Restart your agent now: /troubleshoot/`
        : `Replies haven't started for ${mins} min, though your agent says it is fine. Open the Troubleshooter and tap Restart your agent (Hermes) to confirm: /troubleshoot/`;
      logIncident({ kind: 'outage', text });
      await postOnce(s, 'stall', `**${text}**`, now);
    }
  }

  // Last resort for infrastructure: shared repair tools, never unapproved server access.
  const stuck = failing.filter(c => !NOT_A_RESTART.includes(c.id) && !byId[c.id].noAutoFix && s.fails[c.id] >= 6 && (s.fixes[c.id] || []).length >= 2);
  if (stuck.length && now - (s.lastAiRepair || 0) > AI_REPAIR_GAP && !DRY) {
    const msg = `Automatic check: Wizard has been broken for ${s.fails[stuck[0].id]} minutes and restarts did not fix it.\n` +
      stuck.map(c => `- ${c.label}: ${c.detail}`).join('\n') + `\nFind the cause, fix it, verify with the status script, and explain what you did in plain words.`;
    const r = await startAiRepair(msg);
    if (r?.id) {
      s.lastAiRepair = now;
      logIncident({ kind: 'repair-started', conversation: r.id, text: `Restarts didn't fix ${stuck.map(c => c.label).join(', ')}. Wizard asked your AI subscription to repair it.` });
      actionsTaken.push({ label: stuck.map(c => c.label).join(', '), action: 'ai-repair', fixed: false, conversation: r.id });
    }
  }

  // Recovery and reporting.
  const stillCore = (await (actionsTaken.length ? runChecks() : Promise.resolve(status))).checks.filter(isCoreFailure);
  const repeat = s.outage?.repeat || 0;
  if (s.outage && !stillCore.length) {
    const said = recoveryText(s.outage, now);
    logIncident({ kind: 'recovered', ...(said.ok ? {} : { ok: false, recurring: repeat + 1 }), text: said.log });
    s.outage = null; // logged only: the owner had nothing to do about the recovery (#68)
  }
  // Restarts and repairs above are in the incident log. The owner hears about an outage only once it has outlasted
  // them for OWNER_AFTER, with the one thing he can do; sign-ins and stalled replies have their own message above.
  const stuckNow = stillCore.filter(c => !OWN_POST.includes(c.id));
  if (s.outage && stuckNow.length && now - s.outage.since >= OWNER_AFTER) {
    const ids = stuckNow.map(c => c.id).sort().join('+');
    if (DRY) console.log(`[dry-run] still down after ${Math.round((now - s.outage.since) / HOUR)} h: would tell the owner`);
    else if (await postOnce(s, `down-${ids}`, stuckText(stuckNow.map(c => c.label), Math.round((now - s.outage.since) / HOUR), waitingPlan()), now))
      logIncident({ kind: 'owner-asked', checks: stuckNow.map(c => c.id), text: `Restarts and repairs have not fixed ${stuckNow.map(c => c.label).join(', ')} for a day, so Wizard told you in your Wizard chat.` });
  }
  save(s);
  console.log(JSON.stringify({ overall: status.overall, failing: failing.map(f => f.id), busy: status.checks.filter(c => c.busy).map(c => c.id), actions: actionsTaken.map(a => `${a.action}:${a.fixed}`) }));
}

if (process.argv[1] && import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href) main().catch(e => { console.error(e); process.exit(1); });
