// #75 (12 Dec 2026): Claude subscription turns failed in Wizard and Telegram. Claude refused Hermes's request with an
// HTTP 400 ("out of extra usage"), but the main agent's reply check said only "The reply check did not receive OK." The
// check now stays failed, names the provider that refused it, and says it is neither a connection nor a sign-in problem
// nor a confirmed usage limit. The guardian never tells the owner to sign in again (or pay) for it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { providerRejection, replyResult } from '../lib/reply-health.mjs';
import { agentReply } from '../lib/agent-reply.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const tmp = () => fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'provider-rejection-'));
// Never send this machine's own Hermes key to the fake Hermes.
process.env.HERMES_ENV_FILE = path.join(tmp(), 'no-env'); delete process.env.API_SERVER_KEY;
const listen = (h, where) => new Promise(r => { const s = http.createServer(h); where ? s.listen(where, () => r(s)) : s.listen(0, '127.0.0.1', () => r(s)); });
// Anthropic's error as Hermes relays it (redacted request id).
const CLAUDE_400 = "Error code: 400 - {'type': 'error', 'error': {'type': 'invalid_request_error', 'message': \"You're out of extra usage. Add more at claude.ai/settings/usage and keep going.\"}, 'request_id': 'req_fixture000000'}";
const WORDS = /refused the reply check.*not a connection or sign-in problem.*does not confirm a usage limit/;

async function hermes(code, body) {
  const s = await listen((q, r) => { q.resume(); q.on('end', () => { r.writeHead(code, { 'Content-Type': 'application/json' }); r.end(JSON.stringify(body)); }); });
  return { port: s.address().port, close: () => s.close() };
}
async function check(code, body, { provider = '' } = {}) {
  const dir = tmp(), home = path.join(dir, 'hermes'); fs.mkdirSync(home);
  if (provider) fs.writeFileSync(path.join(home, 'config.yaml'), `model:\n  provider: ${provider}\n`);
  const h = await hermes(code, body);
  try { return await agentReply({ stateDir: dir, hermesPort: h.port, hermesHome: home }, null, { force: true }); } finally { h.close(); }
}

test('a provider refusal relayed in an HTTP 200 reply is a failed check that names Claude, not "did not receive OK"', async () => {
  for (const content of [`API call failed after 3 retries: HTTP 400: ${CLAUDE_400}`, "Claude Subscription rejected the request and retrying won't help. Pick another model with /model."]) {
    const r = await check(200, { choices: [{ message: { content } }] });
    assert.equal(r.ok, false); assert.equal(r.skipped, undefined); assert.equal(r.state, 'unavailable', 'not expired, not limited');
    assert.equal(r.rejected, true); assert.equal(r.provider, 'Claude');
    assert.match(r.detail, /^Claude refused the reply check/); assert.match(r.detail, WORDS);
    assert.doesNotMatch(r.detail, /sign in again|reconnect|pay|buy|credit|did not receive OK/i);
  }
  assert.match((await check(200, { choices: [{ message: { content: `HTTP 400: ${CLAUDE_400}` } }] })).detail, /\(HTTP 400\)/);
});

test('a direct HTTP 400 from Hermes carrying the provider error names Claude and the code', async () => {
  const r = await check(400, { error: { message: CLAUDE_400, type: 'invalid_request_error' } });
  assert.equal(r.ok, false); assert.equal(r.state, 'unavailable'); assert.equal(r.rejected, true); assert.equal(r.provider, 'Claude');
  assert.match(r.detail, /^Claude refused the reply check \(HTTP 400\)\./); assert.match(r.detail, WORDS);
});

test("a refusal that names no provider is named from Hermes's config; Hermes's own 400 stays a failed reply", async () => {
  const r = await check(200, { choices: [{ message: { content: 'HTTP 400: invalid_request_error' } }] }, { provider: 'anthropic' });
  assert.equal(r.provider, 'Claude'); assert.match(r.detail, /^Claude refused/);
  const own = await check(400, { error: { message: "Missing 'messages' field", type: 'invalid_request_error' } });
  assert.equal(own.ok, false); assert.equal(own.rejected, undefined); assert.match(own.detail, /failed a real reply \(HTTP 400\)/);
});

test('a real OK still passes; other answers, sign-ins and limits keep their own words', async () => {
  assert.equal((await check(200, { choices: [{ message: { content: 'OK' } }] })).ok, true);
  assert.equal(replyResult('Hello! How can I help?').detail, 'The reply check did not receive OK.');
  assert.equal(replyResult('No Anthropic credentials found. Please sign in.').state, 'expired');
  assert.equal(replyResult("You've hit your weekly limit").state, 'limited');
  assert.equal(providerRejection('OK'), null); assert.equal(providerRejection('I think the request was fine.'), null);
  assert.deepEqual(providerRejection(CLAUDE_400, 400), { code: 400 });
});

test('the guardian names the refusal and never tells the owner to sign in again or pay', async t => {
  const dir = tmp(), state = path.join(dir, 'state'), home = path.join(dir, 'home'), runtipi = path.join(dir, 'runtipi');
  for (const d of [state, path.join(home, '.hermes/hermes-agent/venv/bin'), runtipi]) fs.mkdirSync(d, { recursive: true });
  const reports = path.join(dir, 'reports'), repairs = [];
  fs.writeFileSync(path.join(home, '.hermes/hermes-agent/venv/bin/python'), `#!${process.execPath}\nconst fs=require('node:fs');fs.appendFileSync(${JSON.stringify(reports)}, '=== post\\n'+fs.readFileSync(process.argv.at(-1),'utf8')+'\\n');\n`, { mode: 0o755 });
  const h = (q, r) => {
    const send = b => { r.setHeader('Content-Type', 'application/json'); r.end(JSON.stringify(b)); };
    if (q.url === '/troubleshoot/api/guardian-repair') { let b = ''; q.on('data', d => { b += d; }); return q.on('end', () => { repairs.push(b); send({ id: 'feedfacecafe0075' }); }); }
    if (q.url === '/v1/chat/completions') { q.resume(); return send({ choices: [{ message: { content: `HTTP 400: ${CLAUDE_400}` } }] }); }
    if (q.url.startsWith('/localapi/')) return send({ BackendState: 'Running', Self: { DNSName: 'fixture.' } });
    if (q.url === '/health') return send({ status: 'ok' });
    if (q.url === '/wizard/health') return send({ status: 'ok', upstream_reachable: true, queue: { replies_not_started: 0, replies_not_started_s: 0, replies_given_up_15m: 0 } });
    if (q.url.startsWith('/wizard-os-home/')) { r.setHeader('Content-Security-Policy', "frame-src 'self' https://fixture:9691; connect-src 'self' https://fixture:9691"); return r.end('ok'); }
    send({});
  };
  const api = await listen(h), sock = path.join(dir, 'ts.sock'), ts = await listen(h, sock);
  t.after(() => { api.close(); ts.close(); });
  const port = String(api.address().port);
  const env = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HOME: home, TROUBLESHOOT_STATE: state, TS_SOCKET: sock, AGENT_PORT: port, HERMES_PORT: port, SHELL_PORT: port,
    GATEWAY_PORT: port, TROUBLESHOOT_PORT: port, AUTH_PORT: '', TAILSCALE_UNIT: '', GATEWAY_UNIT: '', SHELL_CONTAINER: '', AGENT_UNIT: '', HERMES_UNIT: '', RUN_KEEPER_UNIT: '',
    TROUBLESHOOT_UNIT: '', WAS_RELEASE_ROOT: path.join(dir, 'no-release'), WAS_DEPLOY_BIN: path.join(dir, 'no-deploy'), DOCKER_BIN: '/bin/false', RUNTIPI_ROOT: runtipi,
    APP_ADDRESSES: '0', HERMES_ENV_FILE: path.join(dir, 'no-env'), GUARDIAN_THREAD: 'fixture-thread', GUARDIAN_TZ: 'UTC' };
  // The reply check fails a second time in a row (threshold 2): an outage.
  fs.writeFileSync(path.join(state, 'guardian.json'), JSON.stringify({ fails: { 'agent-reply': 1 }, fixes: {}, outage: null, lastAiRepair: 0, rolledBack: {} }));
  const p = spawn(process.execPath, ['bin/guardian.mjs'], { cwd: ROOT, env }); let err = '';
  p.stderr.on('data', d => { err += d; }); p.stdout.resume();
  assert.equal(await new Promise(r => p.on('close', r)), 0, err);
  const posts = fs.existsSync(reports) ? fs.readFileSync(reports, 'utf8') : '';
  assert.match(posts, /Wizard can't reply: Claude refused the reply check \(HTTP 400\)/);
  assert.match(posts, /Signing in again will not change this/);
  assert.doesNotMatch(posts, /tap Sign in again|reconnect|buy|pay /i);
  assert.equal(repairs.length, 1); assert.match(repairs[0], /Do not tell the owner to pay, buy credits or sign in again/); assert.doesNotMatch(repairs[0], /Check which sign-in expired/);
  const log = fs.readFileSync(path.join(state, 'incidents.jsonl'), 'utf8');
  assert.match(log, /Claude refused the reply check/); assert.doesNotMatch(log, /sign in again from the Troubleshooter/);
});
