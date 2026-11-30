// wizard-app-manager#1165: the App installer (Runtipi's `runtipi` container) is a checked link with a one-tap start.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const APP = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const tmp = () => fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'ts-installer-'));

function box({ state, wam = 'ok' } = {}) {
  const dir = tmp();
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, 'runtipi'), { recursive: true });
  fs.writeFileSync(path.join(home, 'runtipi', 'docker-compose.yml'), 'services: {}\n');
  const log = path.join(dir, 'calls.log');
  const docker = path.join(dir, 'docker');
  const stateFile = path.join(dir, 'state.json');
  fs.writeFileSync(stateFile, state === undefined ? '' : JSON.stringify(state));
  fs.writeFileSync(docker, `#!/bin/sh\necho "docker $*" >> '${log}'\nif [ "$1" = inspect ]; then\n  if [ -s '${stateFile}' ]; then cat '${stateFile}'; exit 0; fi\n  echo "Error: No such object: runtipi" >&2; exit 1\nfi\nexit 0\n`, { mode: 0o755 });
  const wamBin = path.join(dir, 'wam');
  const wamBody = wam === 'old' ? `echo "wam: error: argument cmd: invalid choice: 'runtipi-start'" >&2; exit 2` : 'echo \'{"ok": true}\'';
  fs.writeFileSync(wamBin, `#!/bin/sh\necho "wam $*" >> '${log}'\n${wamBody}\n`, { mode: 0o755 });
  const base = { ...process.env };
  for (const k of Object.keys(base)) if (/^(TROUBLESHOOT_|GUARDIAN_|WAS_|TS_|TAILSCALE_|GATEWAY_|AUTH_|SHELL_|AGENT_|HERMES_|CLAUDE_|CHATGPT_|TINFOIL_|WIZARD_|DOCKER_|RUNTIPI_|WAM_)/.test(k)) delete base[k];
  const env = { ...base, HOME: home, TROUBLESHOOT_STATE: path.join(dir, 'state'), TS_SOCKET: path.join(dir, 'none.sock'),
    WAS_RELEASE_ROOT: path.join(dir, 'releases'), WAS_DEPLOY_BIN: path.join(dir, 'no-deploy'), CLAUDE_CONFIG_DIR: path.join(dir, 'no-claude'),
    CLAUDE_BIN: '/bin/false', CHATGPT_AUTH_FILE: path.join(dir, 'none.json'), TINFOIL_URL: 'http://127.0.0.1:9',
    TINFOIL_TOKEN_FILE: path.join(dir, 'none.json'), TAILSCALE_UNIT: '', GATEWAY_UNIT: '', AUTH_PORT: '', TROUBLESHOOTER_REPLY_PROBES: '0',
    DOCKER_BIN: docker, WAM_BIN: wamBin, RUNTIPI_ROOT: path.join(home, 'runtipi') };
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);
  return { env, calls, dir };
}

function node(script, env) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: APP, env, encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

const CHECK = "import { runChecks, ACTIONS } from './lib/checks.mjs'; const s = await runChecks({ repairEngineProbes: false }); console.log(JSON.stringify({ c: s.checks.find(c => c.id === 'app-installer') || null, a: ACTIONS['restart:app-installer'] || null }));";

test('a runtipi that lost the boot race is named, with a one-tap start through App Manager', () => {
  const b = box({ state: { Status: 'exited', Running: false, ExitCode: 1, Error: '' } });
  const { c, a } = node(CHECK, b.env);
  assert.equal(c.label, 'App installer');
  assert.equal(c.ok, false);
  assert.match(c.detail, /app installs, starts and stops fail/);
  assert.match(c.detail, /exit code 1/);
  assert.equal(c.fix, 'restart:app-installer');
  assert.equal(a.label, 'Start the app installer');
  assert.deepEqual(a.cmd, [b.env.WAM_BIN, ['runtipi-start']]);
  const r = node("import { doAction } from './lib/checks.mjs'; console.log(JSON.stringify(await doAction('restart:app-installer')));", b.env);
  assert.equal(r.ok, true);
  assert.ok(b.calls().includes('wam runtipi-start'), b.calls().join('\n'));
});

test('a stale Docker task is shown in plain words', () => {
  const b = box({ state: { Status: 'exited', Running: false, ExitCode: 128, Error: 'failed to create task for container: AlreadyExists: task 3f: already exists' } });
  const { c } = node(CHECK, b.env);
  assert.equal(c.ok, false);
  assert.match(c.detail, /Docker could not start it: failed to create task/);
});

test('an App Manager without runtipi-start falls back to docker start', () => {
  const b = box({ state: { Status: 'exited', Running: false, ExitCode: 0, Error: '' }, wam: 'old' });
  const r = node("import { doAction } from './lib/checks.mjs'; console.log(JSON.stringify(await doAction('restart:app-installer')));", b.env);
  assert.equal(r.ok, true, r.detail);
  assert.deepEqual(b.calls().filter(l => !l.startsWith('docker inspect')), ['wam runtipi-start', 'docker start runtipi']);
});

test('running is fine, unhealthy is not, and a box without Runtipi has no such check', () => {
  let b = box({ state: { Status: 'running', Running: true, ExitCode: 0, Health: { Status: 'healthy' } } });
  assert.equal(node(CHECK, b.env).c.ok, true);
  b = box({ state: { Status: 'running', Running: true, ExitCode: 0, Health: { Status: 'unhealthy' } } });
  assert.match(node(CHECK, b.env).c.detail, /not answering its health check/);
  b = box({ state: { Status: 'restarting', Running: true, Restarting: true, ExitCode: 1 } });
  assert.match(node(CHECK, b.env).c.detail, /keeps crashing/);
  b = box({});
  assert.match(node(CHECK, b.env).c.detail, /missing/);
  fs.rmSync(path.join(b.env.RUNTIPI_ROOT, 'docker-compose.yml'));
  assert.equal(node(CHECK, b.env).c, null);
});
