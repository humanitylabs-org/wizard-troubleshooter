// #78 (switch app-crash-alerts): the guardian tells the owner once when an installed app keeps restarting. The
// integration tests run the real guardian against a fake `docker` and a fake Notifications app.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
process.env.TROUBLESHOOT_STATE ||= fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'ah-'));
const { look, lastLine, crashText } = await import('../lib/app-health.mjs');
const ROOT = path.resolve(import.meta.dirname, '..'), MIN = 60e3, T0 = Date.parse('2026-12-28T10:00:00Z');

const box = (restarts, status = 'running', more = {}) => ({ id: 'c1', name: 'photos', app: 'photos', service: 'photos', status, exitCode: 1, restarts, policy: 'unless-stopped', created: new Date(T0 - 1000).toISOString(), startedAt: '', ...more });
// Feed one container list per minute; returns the minutes at which an episode began and ended.
function play(minutes) {
  const h = {}, crashed = [], recovered = [];
  minutes.forEach((m, i) => { const r = look(h, m === null ? [] : [].concat(m), T0 + i * MIN); if (r.crashed.length) crashed.push(i); if (r.recovered.length) recovered.push(i); });
  return { crashed, recovered, h };
}

test('a crash loop is one episode, however long it lasts', () => {
  const r = play(Array.from({ length: 30 }, (_, i) => box(6 + i, i % 2 ? 'restarting' : 'running')));
  assert.deepEqual(r.crashed, [1]);
  assert.deepEqual(r.recovered, []);
});

test('Docker waiting to restart it on two looks in a row counts, also for a container with an old restart history', () => {
  const old = { created: '2026-11-01T00:00:00Z' };
  assert.deepEqual(play([box(40, 'restarting', old), box(40, 'restarting', old)]).crashed, [1]);
  assert.deepEqual(play([box(40, 'running', old), box(41, 'restarting', old), box(41, 'running', old), box(41, 'running', old)]).crashed, [], 'one crash is not a loop');
});

test('a few quick restarts while an app waits for its database are not a loop', () => {
  assert.deepEqual(play([box(4), box(4), box(4)]).crashed, []);
});

test('three restarts in a few minutes are a loop; three in an hour are not', () => {
  assert.deepEqual(play([box(0), box(1), box(2), box(3)]).crashed, [3]);
  assert.deepEqual(play(Array.from({ length: 60 }, (_, i) => box(Math.floor(i / 15)))).crashed, []);
});

test('again only after it ran quietly: a short pause is the same episode, a recovery starts a new one', () => {
  const loop = [box(5, 'restarting'), box(7, 'restarting')];
  assert.deepEqual(play([...loop, box(7), box(8, 'restarting'), box(9, 'restarting')]).crashed, [1]);
  const fixed = Array.from({ length: 5 }, () => box(0, 'running', { id: 'c2' }));
  const again = [box(5, 'restarting', { id: 'c3' }), box(7, 'restarting', { id: 'c3' })];
  const r = play([...loop, ...fixed, ...again]);
  assert.deepEqual(r.crashed, [1, 8]);
  assert.deepEqual(r.recovered, [5]);
  // The same container came back by itself; one more crash minutes later is not the old loop.
  assert.deepEqual(play([box(5, 'restarting'), box(7, 'restarting'), box(7), box(7), box(7), box(7), box(8)]).crashed, [1]);
});

test('stopping a crashing app is not a recovery, and a removed app is forgotten', () => {
  const loop = [box(5, 'restarting'), box(7, 'restarting')];
  const stopped = play([...loop, ...Array.from({ length: 20 }, () => box(7, 'exited'))]);
  assert.deepEqual(stopped.recovered, []);
  assert.ok(stopped.h.apps.photos);
  assert.deepEqual(play([...loop, ...Array(12).fill(null)]).h.apps, {});
});

test('a crashing helper is not hidden by the healthy rest of its app', () => {
  const web = box(0, 'running', { id: 'w', name: 'photos-web', service: 'web' });
  const r = play([[web, box(5, 'restarting')], [web, box(7, 'restarting')], [web, box(9, 'restarting')]]);
  assert.deepEqual(r.crashed, [1]);
  assert.equal(r.h.apps.photos.container, 'photos');
  assert.deepEqual(r.recovered, []);
});

test('an app that used up its on-failure restarts counts', () => {
  assert.deepEqual(play([box(2), box(5, 'exited', { policy: 'on-failure' })]).crashed, [1]);
});

test('the last log line: the newest, the error output when both came together, without colours or secrets', () => {
  assert.equal(lastLine('2026-12-28T10:00:01Z starting\n2026-12-28T10:00:02Z \x1b[31mboom token=abcdefghij\x1b[0m\n2026-12-28T10:00:03Z '), 'boom token=[redacted]');
  assert.equal(lastLine('2026-12-28T10:00:02.000200Z starting', '2026-12-28T10:00:02.000100Z PermissionError'), 'PermissionError');
  assert.equal(lastLine('2026-12-28T10:00:09Z out of memory', '2026-12-28T10:00:02Z old warning'), 'out of memory');
  assert.equal(lastLine(''), '');
  assert.match(crashText({ restarts: 1, exitCode: 137, line: '' }), /logged nothing.*exit code 137/);
  assert.match(crashText({ restarts: 1, exitCode: 137, line: null }), /could not be read/);
});

// ---- the real guardian ----
const listen = (h, where) => new Promise(r => { const s = http.createServer(h); where ? s.listen(where, () => r(s)) : s.listen(0, '127.0.0.1', () => r(s)); });
async function rig(t, { on = true, answers = true } = {}) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'ah-box-'));
  const state = path.join(dir, 'state'), woh = path.join(dir, 'woh'), shared = path.join(dir, 'runtipi/app-data/wizard-os');
  for (const d of [state, woh, shared]) fs.mkdirSync(d, { recursive: true });
  const sent = [], ctl = { answers };
  const api = await listen((q, r) => {
    let b = ''; q.on('data', d => { b += d; }); q.on('end', () => {
      r.setHeader('Content-Type', 'application/json');
      if (q.url !== '/mcp') return r.end('{}');
      if (!ctl.answers) { r.statusCode = 503; return r.end('{}'); }
      sent.push(JSON.parse(b).params); r.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: '{"sent":true}' }] } }));
    });
  });
  t.after(() => { api.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const port = String(api.address().port);
  fs.writeFileSync(path.join(woh, 'apps.json'), JSON.stringify({ apps: [{ id: 'notifications', name: 'Notifications', status: 'running', mcp: { url: `http://127.0.0.1:${port}/mcp` } }, { id: 'photos', name: 'My Photos', status: 'running' }] }));
  if (on) fs.writeFileSync(path.join(state, 'switches.json'), JSON.stringify({ 'app-crash-alerts': true }));
  const docker = path.join(dir, 'docker'), now = path.join(dir, 'containers');
  fs.writeFileSync(docker, `#!${process.execPath}
const fs = require('fs'), [cmd] = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(path.join(dir, 'calls'))}, cmd + '\\n');
const list = JSON.parse(fs.readFileSync(${JSON.stringify(now)}, 'utf8'));
if (cmd === 'ps') console.log(list.map(c => c.id).join('\\n'));
if (cmd === 'inspect') for (const c of list) console.log(JSON.stringify(c));
if (cmd === 'logs') { console.log('2026-12-28T10:00:01Z starting'); console.error('2026-12-28T10:00:02Z PermissionError: /data is not writable'); }
`, { mode: 0o755 });
  const env = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HOME: dir, TROUBLESHOOT_STATE: state, TS_SOCKET: path.join(dir, 'no.sock'), WIZARD_OS_HOME: woh, RUNTIPI_ROOT: path.join(dir, 'runtipi'),
    DOCKER_BIN: docker, RUNTIPI_CONTAINER: '', AGENT_PORT: port, HERMES_PORT: port, SHELL_PORT: port, GATEWAY_PORT: port, TROUBLESHOOT_PORT: port, AUTH_PORT: '', TAILSCALE_UNIT: '', GATEWAY_UNIT: '',
    SHELL_CONTAINER: 'wizard-ux', AGENT_UNIT: '', AGENT_CONTAINER: '', HERMES_UNIT: '', HERMES_CONTAINER: '', RUN_KEEPER_UNIT: '', TROUBLESHOOT_UNIT: '', WAS_RELEASE_ROOT: path.join(dir, 'x'), WAS_DEPLOY_BIN: path.join(dir, 'x'),
    WAM_BIN: '/bin/false', TROUBLESHOOTER_REPLY_PROBES: '0', GUARDIAN_THREAD: '', GUARDIAN_ACT: '0' };
  const minute = async (restarts, status = 'restarting', args = [], name = 'photos') => {
    fs.writeFileSync(now, JSON.stringify([{ id: 'c1', name: `/${name}`, urn: `${name}:wizardapps`, service: name, status, exitCode: 1, startedAt: new Date().toISOString(), created: new Date(Date.now() - MIN).toISOString(), restarts, policy: 'unless-stopped' }]));
    const p = spawn(process.execPath, ['bin/guardian.mjs', ...args], { cwd: ROOT, env }); let out = '';
    p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { out += d; });
    assert.equal(await new Promise(r => p.on('close', r)), 0, out);
    return out;
  };
  const health = d => { try { return JSON.parse(fs.readFileSync(path.join(d, 'app-health.json'), 'utf8')); } catch { return null; } };
  const incidents = () => { try { return fs.readFileSync(path.join(state, 'incidents.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)); } catch { return []; } };
  return { minute, sent, ctl, health, incidents, woh, shared, state, dir };
}

test('one notification under the app with its last log line, and the same state for the agents', async t => {
  const b = await rig(t);
  for (const n of [5, 7, 8]) await b.minute(n);
  assert.equal(b.sent.length, 1);
  assert.equal(b.sent[0].name, 'notify');
  assert.equal(b.sent[0].arguments.app, 'photos');
  assert.equal(b.sent[0].arguments.title, 'My Photos keeps crashing');
  assert.match(b.sent[0].arguments.message, /^Last log line: "PermissionError: \/data is not writable"\.\nIt has restarted 7 times/);
  for (const d of [b.woh, b.shared]) assert.equal(b.health(d).restarting[0].last_log_line, 'PermissionError: /data is not writable');
  assert.ok(b.incidents().some(i => i.kind === 'outage' && /My Photos keeps crashing/.test(i.text)));
});

test('a private app: the owner hears it by name, its log line goes nowhere an agent can read', async t => {
  const b = await rig(t);
  const f = path.join(b.woh, 'apps.json'), reg = JSON.parse(fs.readFileSync(f, 'utf8'));
  reg.apps[1].privacy = 'private'; fs.writeFileSync(f, JSON.stringify(reg));
  for (const n of [5, 7]) await b.minute(n);
  assert.equal(b.sent[0].arguments.title, 'My Photos keeps crashing');
  assert.doesNotMatch(JSON.stringify([b.sent, b.health(b.woh), b.incidents()]), /PermissionError/);
});

test('no readable app registry: the log line is not kept anywhere', async t => {
  const b = await rig(t);
  fs.writeFileSync(path.join(b.woh, 'apps.json'), 'broken');
  for (const n of [5, 7]) await b.minute(n);
  assert.equal(b.health(b.woh).restarting.length, 1);
  assert.doesNotMatch(JSON.stringify([b.health(b.woh), b.incidents()]), /PermissionError/);
});

test('a notification that could not be sent is tried again, once it goes through never repeated', async t => {
  const b = await rig(t, { answers: false });
  for (const n of [5, 7, 8]) await b.minute(n);
  assert.equal(b.incidents().filter(i => i.kind === 'report-failed').length, 1);
  b.ctl.answers = true;
  for (const n of [9, 10]) await b.minute(n);
  assert.equal(b.sent.length, 1);
});

test('switch off: Docker is not asked, nothing is sent or written, and turning it off removes the shared state', async t => {
  const b = await rig(t, { on: false });
  for (const n of [5, 7, 8]) await b.minute(n);
  assert.equal(b.sent.length, 0);
  assert.equal(b.health(b.woh), null);
  assert.ok(!fs.existsSync(path.join(b.dir, 'calls')));
  fs.writeFileSync(path.join(b.state, 'switches.json'), JSON.stringify({ 'app-crash-alerts': true }));
  await b.minute(9);
  assert.ok(b.health(b.shared));
  fs.writeFileSync(path.join(b.state, 'switches.json'), JSON.stringify({ 'app-crash-alerts': false }));
  await b.minute(9);
  assert.equal(b.health(b.shared), null);
  assert.equal(JSON.parse(fs.readFileSync(path.join(b.state, 'guardian.json'), 'utf8')).appHealth, undefined);
});

test('--dry-run only prints, and Wizard\'s own containers are left to their own checks', async t => {
  const b = await rig(t);
  await b.minute(5);
  assert.match(await b.minute(7, 'restarting', ['--dry-run']), /My Photos keeps crashing: would notify the owner/);
  assert.equal(b.sent.length, 0);
  for (const n of [5, 7, 8]) await b.minute(n, 'restarting', [], 'wizard-ux');
  assert.equal(b.sent.length, 0);
});
