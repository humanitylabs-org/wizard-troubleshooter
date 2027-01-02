// Wizard Troubleshooter HTTP service: /troubleshoot/ on the private gateway, served straight from this
// process. Owner identity comes from the Tailscale peer (same policy as the gateway's sign-in bridge, but
// checked here so the page keeps working when that bridge, the Agent Service or Hermes is down).
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { CONFIG, runChecks, ACTIONS, doAction, logIncident, readIncidents, lastAgentRelease, httpGet } from './lib/checks.mjs';
import { startRepair, loadConv, listConvs, busy, stopRepair, bridgeToken, bridgeRequest, decideApproval, attachmentFile } from './lib/repair.mjs';
import { plansOn, planState, listPlans, approvePlan, dismissPlan, undoPlan } from './lib/repair-plan.mjs';
import { toolDefs } from './lib/toolloop.mjs';
import { listing as switchListing, setSwitch, SWITCHES, switchOn } from './lib/switches.mjs';
import { allSignins, engineOrder, ENGINES, selectedEngine, saveEngine, appLink, META, claudePlace } from './lib/providers.mjs';
import { TERMINAL_STEPS } from './lib/agent-signin.mjs';

function guardianToken() {
  const f = path.join(CONFIG.stateDir, 'guardian.token');
  try { return fs.readFileSync(f, 'utf8').trim(); } catch {}
  const t = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(f, t, { mode: 0o600 });
  return t;
}

// Browser owner boundary (wizard-os#133). With the box's WIZARD_BROWSER_BOUNDARY switch on, the Wizard shell loads
// this page sandboxed (it shows repair chat output), so its calls arrive with `Origin: null`: the opaque origin every
// sandboxed app frame shares, so it proves nothing by itself. A null-origin call counts only when it carries the page
// key this server put in the page it served (no other origin can read that page), and only then gets a CORS answer.
// Without the switch the page is never sandboxed, no call says `Origin: null`, and nothing changes.
function pageKey() {
  const f = path.join(CONFIG.stateDir, 'page.key'); // kept across restarts, so an open page keeps working
  try { const k = fs.readFileSync(f, 'utf8').trim(); if (/^[\w-]{43}$/.test(k)) return k; } catch {}
  const k = crypto.randomBytes(32).toString('base64url');
  try { fs.mkdirSync(CONFIG.stateDir, { recursive: true }); fs.writeFileSync(f, k, { mode: 0o600 }); } catch {}
  return k;
}
const PAGE_KEY = pageKey();
const PAGE_KEY_HEADER = 'x-wizard-troubleshoot-page';
function sandboxedPageCall(req) {
  const k = req.headers[PAGE_KEY_HEADER];
  return req.headers.origin === 'null' && typeof k === 'string' && k.length === PAGE_KEY.length && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(PAGE_KEY));
}

// Sign-in recovery card (wizard-os#133). The page wants to know when the Agent Service has re-sent the message that
// waited for a sign-in. A sandboxed page may not call the Agent Service at all (it refuses every `Origin: null` call),
// and with the boundary on even a top-level page needs the shell-only token, which no page outside the shell holds.
// So this server asks for the page, box-local. WIZARD_SHELL_TOKEN_FILE (written by `wam troubleshooter`) names the
// App Manager's token file; it is read on every call and sent only when it holds a token, so `wam browser-boundary
// on|off` takes effect without a restart. The answer is cut down to two flags.
const SHELL_TOKEN_HEADER = 'x-wizard-shell-token';
function shellToken() {
  const f = process.env.WIZARD_SHELL_TOKEN_FILE;
  if (!f) return '';
  try { const t = fs.readFileSync(f, 'utf8').trim(); return /^[a-f0-9]{64}$/.test(t) ? t : ''; } catch { return ''; }
}
async function providerRecovery(runId) {
  const tok = shellToken();
  const r = await httpGet({ port: CONFIG.agentPort, path: '/wizard/v1/provider-recovery?run_id=' + encodeURIComponent(runId), timeout: 5000, headers: tok ? { [SHELL_TOKEN_HEADER]: tok } : {} });
  if (r.status === 404) return [404, { error: 'run_not_found' }];
  if (r.status !== 200) return [502, { error: 'The Agent Service did not answer.' }];
  let j = {}; try { j = JSON.parse(r.body); } catch { return [502, { error: 'The Agent Service did not answer.' }]; }
  return [200, { sent: j?.sent === true, resent: j?.resent === true }];
}

const PORT = +(process.env.PORT || 9691);
const PREFIX = '/troubleshoot';
// Direct line: a second loopback listener that Tailscale Serve publishes on its own HTTPS port, so the page is
// reachable even when the HTTPS gateway (Caddy), the Wizard shell, the Agent Service and Hermes are all down.
// TROUBLESHOOT_DIRECT_PORT is the loopback port; TROUBLESHOOT_DIRECT_URL is the origin devices use for it.
const DIRECT_PORT = +(process.env.TROUBLESHOOT_DIRECT_PORT || 0);
const DIRECT_URL = String(process.env.TROUBLESHOOT_DIRECT_URL || '').replace(/\/+$/, '');
const ORIGINS = new Set([...String(process.env.WIZARD_PRIVATE_ORIGINS || (process.env.WIZARD_PUBLIC_NAME ? `https://${process.env.WIZARD_PUBLIC_NAME}` : '')).split(','), DIRECT_URL].map(s => s.trim()).filter(Boolean));
// The shell (on the gateway origins) may frame the direct line when its own /troubleshoot/ route is down.
const FRAMERS = [...ORIGINS].filter(o => o !== DIRECT_URL && /^https:\/\/[\w.-]+(?::\d+)?$/.test(o)).map(o => ' ' + o).join('');
const WEB = path.join(path.dirname(new URL(import.meta.url).pathname), 'web');
const PAGE = path.join(WEB, 'index.html');
// The shell's shared kit (tokens, UI kit, app client), read straight from the shell's files on disk so the page
// never waits on the shell or Agent Service process. Missing files fall back to the page's own system colours.
const SHELL_WEB = process.env.SHELL_WEB_DIR || [path.join(process.env.HOME || '', '.local/share/wizard-ux/current/web'), path.join(process.env.HOME || '', 'apps/wizard-os-home/web')].find(d => { try { return fs.statSync(path.join(d, 'kit')).isDirectory(); } catch { return false; } }) || '';
const KIT = { 'wizard-tokens.css': ['kit/wizard-tokens.css', 'text/css'], 'wizard-ui.css': ['kit/wizard-ui.css', 'text/css'], 'app-client.js': ['core/app-client.js', 'text/javascript'] };
const DEV_OPEN = process.env.TROUBLESHOOT_DEV_NO_AUTH === '1'; // local tests only
// #47: the guardian's one plain status about an outage that keeps coming back, until its fix
// is live or the outages have stopped for an hour (#82). Only the text and the filed issue reach the page.
function knownCause() {
  try { const k = JSON.parse(fs.readFileSync(path.join(CONFIG.stateDir, 'guardian.json'), 'utf8')).knownCause; return k?.text ? { text: String(k.text), since: k.since, issue: k.issue || '', url: k.url || '' } : null; } catch { return null; }
}
// Where the real peer address comes from. caddy: the private gateway sets X-Private-Peer from the connection.
// tailscale-serve: Tailscale Serve proxies from loopback and overwrites X-Forwarded-For with the peer's tailnet address
// (client copies are replaced, verified on oscarvps), so only a loopback connection carrying it is trusted.
const FRONT = process.env.TROUBLESHOOT_FRONT || 'caddy';
const WHOIS_SOCKET = process.env.TS_WHOIS_SOCKET || CONFIG.tailscaleSocket;
// Optional allow-list of tailnet logins (comma separated). Empty: any human (untagged) principal on the tailnet.
const OWNERS = new Set(String(process.env.TROUBLESHOOT_OWNERS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
function peerAddress(req) {
  if (FRONT === 'tailscale-serve' || (DIRECT_PORT && req.socket.localPort === DIRECT_PORT)) {
    const ra = req.socket.remoteAddress;
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ra)) return null;
    const xff = req.headers['x-forwarded-for'];
    return typeof xff === 'string' && !xff.includes(',') ? xff.trim() : null;
  }
  const ip = req.headers['x-private-peer'];
  return typeof ip === 'string' ? ip : null;
}

// The Mac window (Wizard for Mac, try-wizard's guest local proxy). The window has no tailnet address: the proxy is the
// owner's own Mac, reached over a root-only socket, and it names itself `X-Forwarded-For: wizard-mac-window` with the
// node owner's `Tailscale-User-Login` (local-proxy-owner.inc). Any loopback program could send those headers, so the
// claim counts only from a root-owned loopback socket (the proxy's nginx runs as root; the agent, apps and this user
// can't open one), the same rule as the App Manager's Store listener (store_install.peer_uid). Without it the
// Troubleshooter answered the Mac window "Open this from one of your own devices", exactly when Wizard was down.
const MAC_WINDOW_HOP = 'wizard-mac-window';
const MAC_WINDOW_UID = +(process.env.TROUBLESHOOT_MAC_WINDOW_UID || 0); // tests only: the uid that counts as the proxy
function loopbackPeerUid(req) {
  const rp = req.socket.remotePort, lp = req.socket.localPort;
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) || !rp || !lp) return null;
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let rows; try { rows = fs.readFileSync(f, 'utf8').split('\n').slice(1); } catch { continue; }
    for (const r of rows) {
      const c = r.trim().split(/\s+/);
      if (c.length < 8) continue;
      if (parseInt(c[1].split(':').pop(), 16) === rp && parseInt(c[2].split(':').pop(), 16) === lp) return +c[7];
    }
  }
  return null;
}
function macWindow(req) {
  return req.headers['x-forwarded-for'] === MAC_WINDOW_HOP && loopbackPeerUid(req) === MAC_WINDOW_UID;
}
// The owner the window may act as: the configured owner list, else this node's own (human) tailnet login.
function windowOwner(req) {
  const login = req.headers['tailscale-user-login'];
  if (typeof login !== 'string' || !/^[a-zA-Z0-9._+@-]{1,254}$/.test(login)) return null;
  const l = login.toLowerCase();
  if (OWNERS.size) return OWNERS.has(l) ? login : null;
  return selfLogin && selfLogin.toLowerCase() === l ? login : null;
}

// Repair plans run a full shell, so approving one needs more than the loopback headers every local process could
// forge: the connection must come from the HTTPS front itself (Caddy or tailscaled, found through ss and
// /proc/<pid>/exe), and an owner list must be configured. Other uids' sockets show no process and are refused.
const TRUSTED_PROXIES = new Set(String(process.env.REPAIR_TRUSTED_PROXIES || 'caddy,caddy-private-gateway,tailscaled').split(',').map(s => s.trim()).filter(Boolean));
// The front's socket must belong to this service's own uid (ss shows other users' processes without a pid, so
// those are refused) and its binary must be a configured front. A same-uid process could fake that, but it can
// already do everything a plan can, so the check guards exactly the callers that matter: other uids and agents.
async function frontProcess(req) {
  const rp = req.socket.remotePort, lp = req.socket.localPort;
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) || !rp || !lp) return null;
  const out = await new Promise(resolve => execFile('ss', ['-tnpeH', 'state', 'established', `( sport = :${rp} and dport = :${lp} )`], { encoding: 'utf8', timeout: 3000 }, (e, o) => resolve(e ? '' : o)));
  const pid = out.match(/pid=(\d+)/)?.[1], uid = out.match(/\buid:(\d+)/)?.[1];
  if (!pid || (uid !== undefined && +uid !== process.getuid())) return null;
  try {
    const exe = path.basename(fs.readlinkSync(`/proc/${pid}/exe`));
    return TRUSTED_PROXIES.has(exe) ? exe : null;
  } catch { return null; }
}
// This server's own tailnet addresses: a request that comes back in through the front from the box itself (for
// example an agent curling the Wizard address) carries the node owner's login and must never approve a repair.
let selfIPs = new Set();
let selfLogin = ''; // the node owner's login (Self.UserID in tailscaled's status); the Mac window's owner when no list is set
// Resolves once tailscaled answered (or failed), so the Mac window's first request after a restart can wait for
// the node login instead of being refused once.
function loadSelfIPs() {
  return new Promise(resolve => {
    const req = http.get({ socketPath: WHOIS_SOCKET, path: '/localapi/v0/status', headers: { Host: 'local-tailscaled.sock' }, timeout: 4000 }, res => {
      let body = ''; res.on('data', d => { if (body.length < 4 << 20) body += d; });
      res.on('end', () => { try {
        const st = JSON.parse(body), ips = st?.Self?.TailscaleIPs;
        if (Array.isArray(ips) && ips.length) selfIPs = new Set(ips.map(String));
        const login = st?.User?.[st?.Self?.UserID]?.LoginName;
        if (typeof login === 'string' && !st?.Self?.Tags?.length) selfLogin = login;
      } catch {} resolve(); });
      res.on('error', () => resolve());
    });
    req.on('timeout', () => req.destroy()); req.on('error', () => resolve());
  });
}
async function planGate(who, req) {
  if (DEV_OPEN) return '';
  if (!OWNERS.size) return 'Repair plans need TROUBLESHOOT_OWNERS set to the owner login on this server.';
  if (!who || !OWNERS.has(String(who).toLowerCase())) return 'Only the owner can approve repairs.';
  if (macWindow(req)) return ''; // the owner's own Mac through its root-only window door (see macWindow)
  const ip = peerAddress(req);
  if (!selfIPs.size) loadSelfIPs();
  if (!ip || selfIPs.has(ip) || !selfIPs.size) return 'Approve repairs from your own device, not from this server.';
  if (!await frontProcess(req)) return 'Approve repairs from your Wizard address, not from this server.';
  return '';
}
function validPeer(ip) {
  return net.isIP(ip) === 4 ? /^100\./.test(ip) && +ip.split('.')[1] >= 64 && +ip.split('.')[1] <= 127
    : net.isIP(ip) === 6 && ip.toLowerCase().startsWith('fd7a:115c:a1e0:');
}
function principalFromWhois(data) {
  const node = data?.Node, user = data?.UserProfile;
  if (!node || node.Tags?.length || !user || node.User !== user.ID) return null;
  const login = user.LoginName;
  return typeof login === 'string' && /^[a-zA-Z0-9._+@-]{1,254}$/.test(login) ? login : null;
}
const whoCache = new Map();
function whois(ip) {
  const hit = whoCache.get(ip);
  if (hit && Date.now() - hit.at < 60e3) return Promise.resolve(hit.login);
  return new Promise(resolve => {
    const req = http.get({ socketPath: WHOIS_SOCKET, path: '/localapi/v0/whois?addr=' + encodeURIComponent(ip), headers: { Host: 'local-tailscaled.sock' }, timeout: 2500 }, res => {
      let body = '';
      res.on('data', d => { body += d; if (body.length > 131072) req.destroy(); });
      res.on('end', () => {
        let login = null;
        try { if (res.statusCode === 200) login = principalFromWhois(JSON.parse(body)); } catch {}
        if (login) whoCache.set(ip, { login, at: Date.now() });
        resolve(login);
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== 'string';
  res.writeHead(status, {
    'Content-Type': isJson ? 'application/json; charset=utf-8' : 'text/html; charset=utf-8',
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow', ...headers,
  });
  res.end(isJson ? JSON.stringify(body) : body);
}
function readBody(req, max = 32768) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', d => { b += d; if (b.length > max) { reject(Object.assign(new Error('Too large'), { status: 413 })); req.destroy(); } });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch { reject(Object.assign(new Error('Bad JSON'), { status: 400 })); } });
  });
}

let statusCache = null;
async function status(fresh) {
  if (!fresh && statusCache && Date.now() - statusCache.t < 3000) return statusCache.v;
  const v = await runChecks({ force: !!fresh });
  statusCache = { t: Date.now(), v };
  return v;
}

const handler = async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    let p = url.pathname;
    if (!p.startsWith(PREFIX)) return send(res, 404, { error: 'Not found' });
    p = p.slice(PREFIX.length) || '/';
    if (req.method === 'POST' && p === '/internal/repair-tools') {
      const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
      const supplied = req.headers.authorization || '', expected = 'Bearer ' + bridgeToken;
      if (!local || req.headers.origin || req.headers['x-forwarded-for'] || supplied.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) return send(res, 403, { error: 'Forbidden' });
      return send(res, 200, await bridgeRequest(await readBody(req, 131072)));
    }

    // Identity: Caddy sets X-Private-Peer from the real Tailscale connection; client copies are stripped.
    let who = 'dev';
    if ((req.method === 'GET' || req.method === 'HEAD') && p === '/api/ping') return send(res, 200, { ok: true }); // reachability only; reveals nothing
    if (req.method === 'POST' && p === '/api/guardian-repair') {
      const tok = req.headers['x-guardian-token'], want = guardianToken();
      const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) && !req.headers['x-private-peer'] && !req.headers['x-forwarded-for'] && !req.headers['tailscale-user-login'];
      if (!local || typeof tok !== 'string' || tok.length !== want.length || !crypto.timingSafeEqual(Buffer.from(tok), Buffer.from(want))) return send(res, 403, { error: 'Forbidden' });
      const b = await readBody(req);
      return send(res, 202, await startRepair({ message: b.message, engine: 'auto', origin: 'guardian' }));
    }
    if (!DEV_OPEN) {
      const ip = peerAddress(req);
      if (macWindow(req)) { if (!OWNERS.size && !selfLogin) await loadSelfIPs(); who = windowOwner(req); }
      else {
        who = ip && validPeer(ip) ? await whois(ip) : null;
        const claimed = req.headers['tailscale-user-login'];
        if (who && typeof claimed === 'string' && claimed.toLowerCase() !== who.toLowerCase()) who = null; // Serve's header must agree with whois
      }
      if (who && OWNERS.size && !OWNERS.has(who.toLowerCase())) { logIncident({ kind: 'refused', by: who }); who = null; }
      if (!who) return send(res, 403, p.startsWith('/api/') ? { error: 'Open this from one of your own devices on your private network.' } : '<!doctype html><meta name=viewport content="width=device-width"><body style="background:#0b0d12;color:#e8eaf0;font:16px system-ui;padding:24px">Open this from one of your own devices on your private network.</body>');
    }
    // The sandboxed repair page (see PAGE_KEY): its preflight learns only which headers it may send; every real call
    // needs the page key, and only then may the page read the answer. Any other `Origin: null` call is refused.
    const sandboxed = req.headers.origin === 'null';
    if (sandboxed) {
      if (req.method === 'OPTIONS' && p.startsWith('/api/')) {
        res.writeHead(204, { 'Access-Control-Allow-Origin': 'null', 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Content-Type, X-Wizard-Troubleshoot, X-Wizard-Troubleshoot-Page', 'Access-Control-Max-Age': '600', Vary: 'Origin', 'Cache-Control': 'no-store' });
        return res.end();
      }
      if (!p.startsWith('/api/') || !sandboxedPageCall(req)) return send(res, 403, { error: 'Cross-site request refused.' });
      res.setHeader('Access-Control-Allow-Origin', 'null'); res.setHeader('Vary', 'Origin');
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const origin = req.headers.origin;
      if (!DEV_OPEN && !sandboxed && (!origin || !ORIGINS.has(origin))) return send(res, 403, { error: 'Cross-site request refused.' });
      // wizard.app-switches/1 flips (the Tracker's Try it) send X-Wizard-Switch: 1 instead.
      if (req.headers['x-wizard-troubleshoot'] !== '1' && !(p === '/api/switches' && req.headers['x-wizard-switch'] === '1')) return send(res, 403, { error: 'Missing request header.' });
    }

    const km = p.match(/^\/kit\/([\w.-]+)$/);
    if ((req.method === 'GET' || req.method === 'HEAD') && km && KIT[km[1]]) {
      let body = ''; try { body = SHELL_WEB ? fs.readFileSync(path.join(SHELL_WEB, KIT[km[1]][0]), 'utf8') : ''; } catch {}
      return send(res, 200, body || '/* shell kit unavailable: system colours */', { 'Content-Type': `${KIT[km[1]][1]}; charset=utf-8`, 'Cache-Control': 'no-cache' });
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && (p === '/' || p === '/index.html')) return send(res, 200, fs.readFileSync(PAGE, 'utf8').replace('__TROUBLESHOOT_PAGE_KEY__', PAGE_KEY).replace('__TROUBLESHOOT_SWITCHES__', SWITCHES.filter(w => switchOn(w.id)).map(w => w.id).join(' ')), {
      'Content-Security-Policy': `default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'; script-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'${FRAMERS}`,
    });
    if ((req.method === 'GET' || req.method === 'HEAD') && p === '/api/ping') return send(res, 200, { ok: true });
    if (req.method === 'GET' && p === '/api/status') {
      const s = await status(url.searchParams.get('fresh') === '1');
      let extra = {};
      if (url.searchParams.get('accounts') === '1') { const accounts = await allSignins(); extra = { accounts, order: engineOrder('auto'), engine: selectedEngine(accounts) }; }
      const expired = s.checks.find(c => !c.ok && c.state === 'expired');
      const eng = expired && ENGINES.find(e => META[e].name === expired.provider || expired.id === `reply-${e}`);
      // #62: the main agent's Claude login is often the server's own (`claude` → `/login` on the server renews it), not
      // the Claude app's. Never send the owner to the Claude app for that one.
      const agentLogin = s.checks.find(c => c.id === 'agent-signin');
      const onServer = eng === 'claude' && (['agent-reply', 'agent-signin'].includes(expired.id) ? agentLogin?.login === 'server' : claudePlace().login === 'server');
      const reconnect = !eng ? null : onServer
        ? { engine: eng, ...META[eng], app: 'Claude (server sign-in)', open: '', installed: null, server: true, howToFix: TERMINAL_STEPS, state: 'expired' }
        : { engine: eng, ...META[eng], ...appLink(eng), state: 'expired' };
      return send(res, 200, { ...s, ...extra, reconnect, direct: DIRECT_URL ? `${DIRECT_URL}${PREFIX}/` : null, release: await lastAgentRelease(), repair: busy() || null, knownCause: knownCause(), actions: Object.fromEntries(Object.entries(ACTIONS).map(([k, a]) => [k, { label: a.label, warn: a.warn || '', ...(a.onlyWhenNeeded ? { onlyWhenNeeded: true } : {}) }])) });
    }
    if (req.method === 'GET' && p === '/api/switches') return send(res, 200, switchListing());
    if (req.method === 'POST' && p === '/api/switches') {
      const b = await readBody(req);
      try { return send(res, 200, setSwitch(b.id, b.on)); } catch (e) { return send(res, e.status || 400, { error: e.message }); }
    }
    if (req.method === 'GET' && p === '/api/provider-recovery') {
      const runId = url.searchParams.get('run_id') || '';
      if (!/^[\w.:-]{1,128}$/.test(runId)) return send(res, 400, { error: 'run_id' });
      const [code, body] = await providerRecovery(runId);
      return send(res, code, body);
    }
    if (req.method === 'GET' && p === '/api/incidents') return send(res, 200, { incidents: readIncidents(40) });
    if (req.method === 'POST' && p === '/api/action') {
      const { action } = await readBody(req);
      if (!ACTIONS[action]) return send(res, 400, { error: 'Unknown action' });
      logIncident({ kind: 'owner-action', action, by: who });
      const r = await doAction(action);
      logIncident({ kind: 'owner-action-result', action, ok: r.ok, detail: r.detail });
      statusCache = null;
      return send(res, r.ok ? 200 : 500, { ...r, status: await status(true) });
    }
    if (req.method === 'GET' && p === '/api/engines') { const engines = await allSignins(); return send(res, 200, { engines, order: engineOrder('auto'), selected: selectedEngine(engines), tools: toolDefs(), permissions: 'shared-owner-approved-allowlist' }); }
    if (req.method === 'POST' && p === '/api/engine') { const b = await readBody(req); return send(res, 200, { selected: saveEngine(b.engine) }); }
    // Past sessions (read-only list, newest first). ?limit=1..50, default 10.
    if (req.method === 'GET' && p === '/api/repairs') return send(res, 200, { repairs: listConvs(url.searchParams.get('limit') || 10), running: busy() || null });
    if (req.method === 'POST' && p === '/api/repair') {
      const b = await readBody(req, 36 << 20); // up to four screenshots
      if (b.images !== undefined && !Array.isArray(b.images)) return send(res, 400, { error: 'images must be a list' });
      const engine = ['auto', ...ENGINES].includes(b.engine) ? b.engine : 'auto';
      const r = await startRepair({ convId: b.id || null, message: b.message, engine, images: b.images });
      logIncident({ kind: 'repair-started', conversation: r.id, engine, by: who });
      return send(res, 202, r);
    }
    if (req.method === 'POST' && p === '/api/repair/stop') return send(res, 200, { stopped: stopRepair() });
    if (req.method === 'POST' && p === '/api/repair/approve') {
      const b = await readBody(req);
      if (typeof b.approved !== 'boolean') return send(res, 400, { error: 'Approval must be boolean' });
      const r = decideApproval(b.approvalId, b.id, b.approved);
      logIncident({ kind: 'repair-approval', by: who, approvalId: b.approvalId, approved: r.approved });
      return send(res, 200, r);
    }
    // Owner-approved repair plans. Approval carries the digest of the exact plan the page showed.
    if (req.method === 'GET' && p === '/api/plans') return send(res, 200, { on: plansOn(), plans: listPlans({ convId: url.searchParams.get('conv') || undefined, limit: 20 }) });
    const pm = p.match(/^\/api\/plan\/([a-f0-9]{16})(?:\/(approve|dismiss|undo))?$/);
    if (pm && req.method === 'GET' && !pm[2]) { const st = planState(pm[1]); return st ? send(res, 200, st) : send(res, 404, { error: 'Not found' }); }
    if (pm && req.method === 'POST' && pm[2]) {
      const refused = pm[2] !== 'dismiss' && await planGate(who, req);
      if (refused) { logIncident({ kind: 'refused', by: who, detail: `repair plan ${pm[2]}: ${refused}` }); return send(res, 403, { error: refused }); }
      const b = await readBody(req);
      const r = pm[2] === 'approve' ? approvePlan(pm[1], b.digest, who) : pm[2] === 'dismiss' ? dismissPlan(pm[1], who) : undoPlan(pm[1], who);
      return send(res, pm[2] === 'approve' ? 202 : 200, r);
    }
    const am = p.match(/^\/api\/attachment\/([a-f0-9]{16})\/([a-f0-9]{16})$/);
    if (req.method === 'GET' && am) {
      const a = attachmentFile(am[1], am[2]);
      if (!a) return send(res, 404, { error: 'Not found' });
      res.writeHead(200, { 'Content-Type': a.type, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'" });
      return res.end(fs.readFileSync(a.file));
    }
    const m = p.match(/^\/api\/repair\/([a-f0-9]{16})$/);
    if (req.method === 'GET' && m) {
      const c = loadConv(m[1]);
      if (!c) return send(res, 404, { error: 'Not found' });
      const since = +(url.searchParams.get('since') || 0);
      return send(res, 200, { id: c.id, title: c.title, createdAt: c.createdAt || null, origin: c.origin, running: !!c.running, events: c.events.filter(e => e.seq > since) });
    }
    return send(res, 404, { error: 'Not found' });
  } catch (e) {
    return send(res, e.status || 500, { error: e.message || 'Error' });
  }
};
const server = http.createServer(handler);
if (!DEV_OPEN) { loadSelfIPs(); setInterval(loadSelfIPs, 10 * 60e3).unref(); }
server.requestTimeout = 0; // actions such as a rollback can take minutes
server.listen(PORT, process.env.HOST || '127.0.0.1', () => console.log(`Wizard Troubleshooter on 127.0.0.1:${PORT}${PREFIX}/`));
if (DIRECT_PORT && DIRECT_PORT !== PORT) {
  const direct = http.createServer(handler);
  direct.requestTimeout = 0;
  direct.listen(DIRECT_PORT, '127.0.0.1', () => console.log(`Direct line (Tailscale Serve) on 127.0.0.1:${DIRECT_PORT}${PREFIX}/ → ${DIRECT_URL || '(no public URL set)'}`));
}
