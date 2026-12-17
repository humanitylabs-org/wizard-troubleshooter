// #73 (on for everyone, approved at show-and-tell 17 Dec 2026): James opened the Troubleshooter while Wizard wasn't
// answering and landed in an old repair chat with no obvious way out. Now every open is always a fresh chat (New
// chat and Repair chats in the header, a banner for a running repair). The former off-by-default switch is retired.
// The page's behaviour itself is tried in a real browser by tests/ui/fresh-chat-qa.cjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
process.env.TROUBLESHOOT_STATE = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'fc-'));
// A box that had the switch flipped keeps another switch value but loses this one.
fs.writeFileSync(path.join(process.env.TROUBLESHOOT_STATE, 'switches.json'), JSON.stringify({ 'fresh-chat': false, other: true }));
const SW = await import('../lib/switches.mjs');
const { stuckText } = await import('../bin/guardian.mjs');
const ROOT = path.resolve(import.meta.dirname, '..');

test('the fresh-chat switch is gone: no switch listed, unknown to POST, its stored value cleared', () => {
  const l = SW.listing();
  assert.equal(l.contract, 'wizard.app-switches/1');
  assert.ok(!l.switches.some(w => w.id === 'fresh-chat'));
  assert.throws(() => SW.setSwitch('fresh-chat', true));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(process.env.TROUBLESHOOT_STATE, 'switches.json'), 'utf8')), { other: true });
});

test("the guardian's 'a repair needs your OK' link always uses the explicit #open=", () => {
  const plan = { title: 'Restart the agent', conv: 'feedfacecafe0001' };
  assert.match(stuckText(['Agent Service'], 24, plan), /\/troubleshoot\/#open=feedfacecafe0001$/);
});

const closedPort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
test('the served page no longer names a fresh-chat switch, and the fresh-chat controls are always there', async t => {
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
  const html = await page();
  assert.equal(meta(html), '', 'no switch named: fresh-chat is on for everyone, not a switch');
  assert.match(html, /id="newBtn"[^>]*aria-label="New chat"|aria-label="New chat"[^>]*id="newBtn"/);
  assert.match(html, /aria-label="Repair chats"/);
  assert.doesNotMatch(html, /id="newBtn"[^>]* hidden/);
  const [code, l] = await fetch(`http://127.0.0.1:${port}/troubleshoot/api/switches`).then(async r => [r.status, await r.json()]);
  assert.equal(code, 200);
  assert.ok(!l.switches.some(w => w.id === 'fresh-chat'));
});
