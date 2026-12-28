// Installed apps that keep restarting (#78, switch app-crash-alerts). The agent on a standard box has no Docker access,
// so the guardian, which runs on the host every minute, watches the app containers instead: one notification under the
// app when it keeps crashing, and nothing more until it has run quietly again and breaks anew. The same state goes
// next to the app registry (app-health.json), where the Agent Service's `wizard_apps` tool reads it for the agents.
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG, CHECKS, run, logIncident } from './checks.mjs';
import { launcherFiles } from './launchers.mjs';
import { mcpCall } from './outage-cause.mjs';
import { scrub } from './toolloop.mjs';
import { switchOn } from './switches.mjs';

export const SWITCH = 'app-crash-alerts';
const MIN = 60e3;
const WINDOW = 5 * MIN; // "a few minutes": this many restarts within it is a crash loop
const RESTARTS = 3;
const CALM = 3 * MIN; // up this long without a restart = healthy again; longer than the pause between two restarts of a loop
const GONE = 10 * MIN; // an app without containers this long was removed, not recreated by an update
const LINE_MAX = 300;

// Only the fields needed: a full inspect would carry the app's environment, secrets included.
const FORMAT = '{"id":{{json .Id}},"name":{{json .Name}},"urn":{{json (index .Config.Labels "runtipi.appurn")}},'
  + '"service":{{json (index .Config.Labels "com.docker.compose.service")}},"status":{{json .State.Status}},'
  + '"exitCode":{{json .State.ExitCode}},"startedAt":{{json .State.StartedAt}},"created":{{json .Created}},'
  + '"restarts":{{json .RestartCount}},"policy":{{json .HostConfig.RestartPolicy.Name}}}';

const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

// Every app container on the box, or null when Docker does not answer (which says nothing about the apps).
async function appContainers() {
  const ls = await run(CONFIG.docker, ['ps', '-aq', '--no-trunc', '--filter', 'label=runtipi.appurn'], { timeout: 10000 });
  if (!ls.ok) return null;
  const ids = ls.out.split('\n').filter(Boolean);
  if (!ids.length) return [];
  // A container removed in between fails the command but the others are still printed.
  const r = await run(CONFIG.docker, ['inspect', '--format', FORMAT, ...ids], { timeout: 10000 });
  const found = r.out.split('\n').flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } });
  if (!found.length) return null;
  // Wizard's own pieces have their own checks and repairs in the guardian.
  const own = new Set(CHECKS.map(c => c.container).filter(Boolean));
  return found.map(c => ({ ...c, name: c.name.replace(/^\//, ''), app: String(c.urn).split(':')[0] })).filter(c => c.app && !own.has(c.name));
}

// One look at the containers. Keeps restart counts per container and one episode per app in `h`; returns what changed:
// { crashed: [app ids], recovered: [{ id, ...episode }] }. An app is crash-looping when Docker is waiting to restart it on two looks in
// a row, or when it restarted RESTARTS times within WINDOW across at least two looks: a few quick restarts while an app
// waits for its database are not a loop.
export function look(h, containers, now) {
  h.containers ||= {};
  h.apps ||= {};
  const seen = {}, byApp = {};
  for (const c of containers) {
    const before = h.containers[c.id];
    const fresh = now - Date.parse(c.created) < WINDOW;
    // Docker starts counting again at 0 when somebody starts the container by hand.
    const by = before ? (c.restarts >= before.restarts ? c.restarts - before.restarts : c.restarts) : fresh ? c.restarts : 0;
    const rises = (before?.rises || []).filter(r => now - r.at <= WINDOW);
    if (by) rises.push({ at: now, by });
    const restarting = c.status === 'restarting';
    seen[c.id] = { restarts: c.restarts, restarting, rises };
    const recent = rises.reduce((n, r) => n + r.by, 0);
    const gaveUp = c.status === 'exited' && c.exitCode !== 0 && c.policy === 'on-failure' && recent >= RESTARTS;
    const looping = gaveUp || (restarting && !!before?.restarting) || ((restarting || by > 0) && recent >= RESTARTS && rises.length >= 2);
    (byApp[c.app] ||= []).push({ ...c, recent, looping, quiet: !restarting && !by && !gaveUp });
  }
  h.containers = seen;

  const crashed = [], recovered = [];
  for (const [id, list] of Object.entries(byApp)) {
    const bad = list.find(c => c.looping);
    let ep = h.apps[id];
    if (bad && !ep) { ep = h.apps[id] = { since: now }; crashed.push(id); }
    if (!ep) continue;
    ep.seen = now;
    if (bad) Object.assign(ep, { service: bad.service, container: bad.name, restarts: bad.recent, exitCode: bad.exitCode, startedAt: bad.status === 'running' ? bad.startedAt : '' });
    const same = list.filter(c => c.service === ep.service);
    const up = list.every(c => c.quiet) && (same.length ? same : list).some(c => c.status === 'running');
    if (!up) ep.quietSince = 0;
    else {
      ep.quietSince ||= now;
      if (now - ep.quietSince >= CALM) {
        delete h.apps[id];
        for (const c of list) seen[c.id].rises = []; // restarts of the old loop never count toward a new one
        recovered.push({ id, ...ep });
      }
    }
  }
  for (const [id, ep] of Object.entries(h.apps)) if (!byApp[id] && now - ep.seen >= GONE) delete h.apps[id];
  return { crashed, recovered };
}

// The last thing the app logged before it stopped, secrets masked. Docker stamps stdout and stderr separately, so lines
// written together can come out in either order: within a second of each other the error output is the reason.
export function lastLine(out, err = '') {
  const last = text => String(text).split('\n').map(l => l.match(/^(\S+) (.*)$/)).filter(m => m && m[2].trim()).at(-1);
  const o = last(out), e = last(err);
  const pick = e && (!o || Date.parse(o[1]) - Date.parse(e[1]) < 1000) ? e : o;
  const line = scrub((pick?.[2] || '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/[\x00-\x1f\x7f]/g, ' ').trim());
  return line.length > LINE_MAX ? `${line.slice(0, LINE_MAX)}…` : line;
}
async function logLine(ep) {
  const until = ep.startedAt ? ['--until', ep.startedAt] : []; // running again right now: skip its fresh start-up lines
  const r = await run(CONFIG.docker, ['logs', '--timestamps', '--tail', '50', ...until, ep.container], { timeout: 10000 });
  return r.ok ? lastLine(r.out, r.err) : null;
}

export function crashText(ep) {
  const times = ep.restarts >= RESTARTS ? `It has restarted ${ep.restarts} times in the last few minutes` : 'It keeps stopping and starting again';
  const why = ep.line ? `Last log line: "${ep.line}".` : ep.private ? `Exit code ${ep.exitCode}. This app is private, so its log is not shown here.`
    : ep.line === null ? `Exit code ${ep.exitCode}. Its log could not be read.` : `It logged nothing before it stopped (exit code ${ep.exitCode}).`;
  // The reason first: the inbox shows only the first two lines.
  return `${why}\n${times} and does not stay up. Ask your agent about it, or open the Troubleshooter.`;
}

// Same rule as the Agent Service's isPrivateApp (server/agents.mjs). Agents can read notifications and the shared
// state, so a private app's log line goes into neither.
const PRIVATE_SLOTS = ['meeting-transcripts', 'meeting-recording', 'transcript-redaction'];
const isPrivate = a => a?.privacy === 'private' || (Array.isArray(a?.provides) && a.provides.some(p => PRIVATE_SLOTS.includes(p)));
const registry = () => readJson(launcherFiles().apps)?.apps || [];
function notificationsUrl(apps) {
  return String(apps.find(a => a?.id === 'notifications')?.mcp?.url || '');
}

const healthFiles = () => { const f = launcherFiles(); return [...new Set([f.apps, f.shared].map(x => path.join(path.dirname(x), 'app-health.json')))]; };
function publish(h, now) {
  const apps = Object.entries(h.apps).map(([id, ep]) => ({ id: ep.id || id, name: ep.name, since: new Date(ep.since).toISOString(), last_log_line: ep.line || '' }));
  const body = JSON.stringify({ checked_at: new Date(now).toISOString(), restarting: apps }, null, 1) + '\n';
  for (const f of healthFiles()) {
    if (!fs.existsSync(path.dirname(f))) continue;
    try { fs.writeFileSync(f + '.tmp', body, { mode: 0o644 }); fs.renameSync(f + '.tmp', f); } catch (e) { console.error(`app health: ${e.message}`); }
  }
}

// One guardian minute. `s` is the guardian's state, `save` stores it: right after a notification went out, so a
// failure later in the same minute can never send it twice. `dry` (--dry-run) only prints.
export async function watchApps(s, save, now, { dry = false } = {}) {
  if (!switchOn(SWITCH)) {
    if (dry) return;
    if (s.appHealth) { delete s.appHealth; save(s); }
    for (const f of healthFiles()) try { fs.rmSync(f, { force: true }); } catch {}
    return;
  }
  const containers = await appContainers();
  if (!containers) return;
  const h = dry ? structuredClone(s.appHealth || {}) : (s.appHealth ||= {});
  const { crashed, recovered } = look(h, containers, now);
  const apps = registry();
  for (const id of crashed) {
    const ep = h.apps[id];
    const app = apps.find(a => (a?.app_id || a?.id) === id);
    ep.name = app?.name || id[0].toUpperCase() + id.slice(1);
    ep.id = app?.id || id;
    ep.private = !apps.length || isPrivate(app); // no readable registry: nobody can say it isn't private
    ep.line = ep.private ? '' : await logLine(ep);
    if (dry) console.log(`[dry-run] ${ep.name} keeps crashing: would notify the owner`);
    else logIncident({ kind: 'outage', app: id, text: `${ep.name} keeps crashing. ${ep.line ? `Last log line: ${ep.line}` : `Exit code ${ep.exitCode}.`}` });
  }
  if (dry) return;
  for (const ep of recovered) logIncident({ kind: 'recovered', app: ep.id, text: `${ep.name} is running again.` });
  save(s);
  for (const [id, ep] of Object.entries(h.apps)) {
    if (ep.told || ep.quietSince) continue; // told once, or already up again
    const r = await mcpCall(notificationsUrl(apps), 'notify', { app: ep.id, title: `${ep.name} keeps crashing`, message: crashText(ep), priority: 'high', tags: 'warning' }, { timeout: 10000 });
    if (!r.error) ep.told = now;
    else if (!ep.failed) { ep.failed = now; logIncident({ kind: 'report-failed', app: id, detail: `Could not send the notification about ${ep.name} (tries again every minute): ${r.error}` }); }
    save(s);
  }
  publish(h, now);
}
