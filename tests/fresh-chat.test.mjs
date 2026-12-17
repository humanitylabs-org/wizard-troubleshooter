// #73 (2 Dec 2026): James opened the Troubleshooter while Wizard wasn't answering and landed in an old repair chat with
// no obvious way out. The fresh-chat switch makes every open a fresh chat (New chat and Repair chats in the header, a
// banner for a running repair). Off by default; with it off the page and the guardian behave as before.
// The page's behaviour itself is tried in a real browser by tests/ui/fresh-chat-qa.cjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
process.env.TROUBLESHOOT_STATE = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'fc-'));
const SW = await import('../lib/switches.mjs');
const { stuckText } = await import('../bin/guardian.mjs');
const ROOT = path.resolve(import.meta.dirname, '..');
const swFile = path.join(process.env.TROUBLESHOOT_STATE, 'switches.json');

test('fresh-chat is an app switch, off by default, linked to #73', () => {
  const w = SW.listing().switches.find(s => s.id === 'fresh-chat');
  assert.ok(w, 'listed');
  assert.equal(w.default, false);
  assert.equal(w.reason, 'preference', 'DECISIONS #119: a kept switch names its reason');
  assert.equal(w.on, false);
  assert.deepEqual(w.issues, ['humanitylabs-org/wizard-troubleshooter#73']);
});

test("the guardian's 'a repair needs your OK' link: #r= with the switch off, the explicit #open= with it on", () => {
  const plan = { title: 'Restart the agent', conv: 'feedfacecafe0001' };
  fs.rmSync(swFile, { force: true });
  assert.match(stuckText(['Agent Service'], 24, plan), /\/troubleshoot\/#r=feedfacecafe0001$/);
  fs.writeFileSync(swFile, JSON.stringify({ 'fresh-chat': true }));
  assert.match(stuckText(['Agent Service'], 24, plan), /\/troubleshoot\/#open=feedfacecafe0001$/);
  fs.rmSync(swFile, { force: true });
});

const closedPort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
test('the served page names the switches that are on, so it opens fresh without waiting for a call', async t => {
  const state = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'fc-http-'));
  const base = { ...process.env };
  for (const k of Object.keys(base)) if (/^(TROUBLESHOOT_|GUARDIAN_|WAS_|TS_|TAILSCALE_|GATEWAY_|AUTH_|SHELL_|AGENT_|HERMES_|CLAUDE_|CHATGPT_|TINFOIL_|WIZARD_|DOCKER_)/.test(k)) delete base[k];
  const closed = await closedPort();
  const env = { ...base, HOME: state, TROUBLESHOOT_STATE: state, TROUBLESHOOT_DEV_NO_AUTH: '1', TS_SOCKET: path.join(state, 'no.sock'), WAS_RELEASE_ROOT: path.join(state, 'releases'),
    CLAUDE_CONFIG_DIR: path.join(state, 'no-claude'), CLAUDE_BIN: '/bin/false', CHATGPT_AUTH_FILE: path.join(state, 'none.json'), TINFOIL_URL: 'http://127.0.0.1:9',
    TINFOIL_TOKEN_FILE: path.join(state, 'none.json'), TAILSCALE_UNIT: '', GATEWAY_UNIT: '', AUTH_PORT: '', DOCKER_BIN: '/bin/false', AGENT_PORT: String(closed), HERMES_PORT: String(closed),
    GATEWAY_PORT: String(closed), SHELL_PORT: String(closed), AGENT_HEALTH_TIMEOUT_MS: '400' };
  let child, port;
  for (let attempt = 0; attempt < 5 && !child; attempt++) {
    port = 20000 + Math.floor(Math.random() * 20000);
    const c = spawn(process.execPath, ['server.mjs'], { cwd: ROOT, env: { ...env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
    const up = await new Promise(resolve => { let out = ''; const tm = setTimeout(() => resolve(false), 5000); c.stdout.on('data', d => { out += d; if (out.includes(`:${port}/troubleshoot`)) { clearTimeout(tm); resolve(true); } }); c.on('exit', () => { clearTimeout(tm); resolve(false); }); });
    if (up) child = c; else c.kill();
  }
  t.after(() => { child.kill(); fs.rmSync(state, { recursive: true, force: true }); });
  const page = () => fetch(`http://127.0.0.1:${port}/troubleshoot/`).then(r => r.text());
  const meta = html => html.match(/<meta name="wizard-troubleshoot-switches" content="([^"]*)">/)?.[1];
  assert.equal(meta(await page()), '', 'off: no switch named');
  const flip = on => fetch(`http://127.0.0.1:${port}/troubleshoot/api/switches`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Wizard-Switch': '1' }, body: JSON.stringify({ id: 'fresh-chat', on }) }).then(r => r.json());
  assert.equal((await flip(true)).switches.find(s => s.id === 'fresh-chat').on, true);
  const on = await page();
  assert.equal(meta(on), 'fresh-chat');
  assert.match(on, /id="newBtn"[^>]*aria-label="New chat"|aria-label="New chat"[^>]*id="newBtn"/);
  assert.match(on, /aria-label="Repair chats"/);
  await flip(false);
  assert.equal(meta(await page()), '');
});
