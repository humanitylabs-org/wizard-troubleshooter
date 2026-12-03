// #73 fresh-chat switch, in a real browser at phone size.
// Usage: start server.mjs hermetically (tests/ui/run-qa.mjs env) with CLAUDE_BIN pointing at a fake Claude that takes
// ~40 s to answer, then: PLAYWRIGHT=<playwright module> node tests/ui/fresh-chat-qa.cjs http://127.0.0.1:<port> <state dir> [outdir]
const fs = require('fs'), path = require('path');
const { chromium } = require(process.env.PLAYWRIGHT || 'playwright');
const [B, STATE, OUT = '.'] = process.argv.slice(2);
const H = { 'Content-Type': 'application/json', 'X-Wizard-Troubleshoot': '1' };
const api = (p, body) => fetch(`${B}/troubleshoot/api/${p}`, body ? { method: 'POST', headers: H, body: JSON.stringify(body) } : {}).then(r => r.json());
const flip = on => fetch(`${B}/troubleshoot/api/switches`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Wizard-Switch': '1' }, body: JSON.stringify({ id: 'fresh-chat', on }) }).then(r => r.json());
const r = [];
const ok = (n, c) => { r.push(`${c ? 'PASS' : 'FAIL'} ${n}`); console.log(`${c ? 'PASS' : 'FAIL'} ${n}`); };
const until = async (fn, ms = 20000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await new Promise(z => setTimeout(z, 250)); } return false; };
(async () => {
  // An automatic (guardian) chat from earlier, so the list has one to mark.
  const conv = path.join(STATE, 'conversations'); fs.mkdirSync(conv, { recursive: true });
  const at = new Date(Date.now() - 3600e3).toISOString();
  fs.writeFileSync(path.join(conv, 'a1a1a1a1a1a1a1a1.json'), JSON.stringify({ id: 'a1a1a1a1a1a1a1a1', title: 'The agent stopped answering', origin: 'guardian', createdAt: at, updatedAt: at, events: [{ type: 'text', role: 'owner', text: 'The agent stopped answering', seq: 1, at }, { type: 'text', role: 'agent', engine: 'claude', text: 'Restarted it; it answers again.', seq: 2, at }, { type: 'end', seq: 3, at }] }));
  await flip(true);
  const br = await chromium.launch({ executablePath: process.env.CHROME || undefined });
  const ctx = await br.newContext({ viewport: { width: 412, height: 860 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
  const p = await ctx.newPage();
  const vis = s => p.locator(s).isVisible();
  const fresh = async () => await vis('#welcome') && (await p.locator('.ts-msg').count()) === 0 && await p.locator('#input').inputValue() === '' && !(await vis('#chats'));
  await p.goto(B + '/about-blank-start'); // something to go Back to, like Wizard
  await p.goto(B + '/troubleshoot/'); await p.waitForSelector('.ts-chip.ts-main');
  ok('1: opens on a fresh chat; New chat and Repair chats are in the header', await fresh() && await vis('#newBtn') && await vis('#chatsBtn'));
  await p.locator('.ts-chip.ts-main').tap();
  await p.waitForSelector('#send.ts-stop', { timeout: 10000 });
  const running = (await api('repairs?limit=5')).running?.convId;
  ok('1: a chat never puts itself in the URL', !new URL(p.url()).hash && !!running);
  await p.locator('#newBtn').tap();
  ok('3: New chat mid-conversation gives a fresh chat', await fresh());
  ok('3: ...and stops nothing (the repair keeps running)', (await api('repairs?limit=5')).running?.convId === running);
  ok('2: the running repair is a banner on the fresh chat', await until(() => vis('#runBanner')) && /A repair is still running/.test(await p.locator('#runBanner').textContent()));
  await p.screenshot({ path: `${OUT}/fresh-banner.png` });
  // The shell restores a frame with the hash the old page wrote: still fresh, still only a banner.
  await p.goto(B + '/about-blank-start'); await p.goto(B + '/troubleshoot/#r=' + running); await p.waitForSelector('.ts-chip.ts-main'); await p.waitForTimeout(1500);
  ok('1: a restored #r= frame opens fresh and drops the hash', await fresh() && !new URL(p.url()).hash);
  ok('2: a running repair never takes over the screen when it opens', await until(() => vis('#runBanner')) && await fresh());
  await p.locator('#runOpen').tap();
  ok('2: Open it jumps into the running chat', await until(async () => (await p.locator('.ts-msg.ts-owner').count()) === 1 && await vis('#send.ts-stop')));
  await p.goBack();
  ok('5: Back from the chat goes to the Repair chats list', await until(() => vis('#chats')) && !(await vis('#scroll')));
  ok('4: the running chat is marked running', await until(async () => /running/.test(await p.locator('.ts-item').first().textContent())));
  await p.goBack();
  ok('5: Back from the list goes to the fresh chat', await until(fresh));
  await api('repair/stop', {});
  ok('repair stopped', await until(async () => !(await api('repairs?limit=5')).running, 30000));
  await p.locator('#chatsBtn').tap();
  await until(async () => (await p.locator('.ts-item').count()) >= 2);
  const items = await p.locator('.ts-item').allTextContents();
  ok('4: Repair chats lists every earlier chat, newest first', items.length === 2 && /My Wizard is down/.test(items[0]) && /The agent stopped answering/.test(items[1]));
  ok('4: an automatic chat says so, with its time', /started automatically/.test(items[1]) && /\d{1,2}:\d{2}/.test(items[1]));
  await p.screenshot({ path: `${OUT}/fresh-list.png` });
  await p.locator('.ts-item').nth(1).tap();
  ok('4: a tap opens that chat', await until(async () => /Restarted it/.test(await p.locator('#log').textContent())));
  await p.screenshot({ path: `${OUT}/fresh-chat-open.png` });
  await p.locator('#newBtn').tap();
  ok('3: New chat from an earlier chat goes to the fresh chat', await until(fresh));
  await p.goBack();
  ok('5: Back from the fresh chat leaves the Troubleshooter (to Wizard)', await until(() => !p.url().includes('/troubleshoot/')));
  // A link from a notification (the guardian's post) is the one way in to a chat.
  await p.goto(B + '/troubleshoot/#open=a1a1a1a1a1a1a1a1');
  ok('1: an explicit #open= link opens that chat', await until(async () => /Restarted it/.test(await p.locator('#log').textContent())));
  ok('1: ...and the link is cleared, so a restored frame opens fresh', !new URL(p.url()).hash);
  await p.goBack(); ok('5: link chat → Back → list', await until(() => vis('#chats')));
  await p.goBack(); ok('5: list → Back → fresh chat', await until(fresh));
  ok('nothing overflows horizontally', await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const odd = await p.evaluate(() => [...document.querySelectorAll('[class]')].flatMap(el => [...el.classList].filter(c => !c.startsWith('ts-'))));
  ok('every rendered class is namespaced' + (odd.length ? ': ' + odd.join(' ') : ''), !odd.length);
  await p.evaluate(() => { location.hash = '#open=a1a1a1a1a1a1a1a1'; });
  ok('1: a link the shell sends to an open window (hash only) opens that chat', await until(async () => /Restarted it/.test(await p.locator('#log').textContent()) && !new URL(p.url()).hash));
  await p.locator('#newBtn').tap(); await until(fresh);
  ok('the System details sheet no longer holds earlier chats', await (async () => { await p.locator('#pill').tap(); await p.waitForTimeout(1200); const h = await vis('#pastWrap'); await p.locator('#closeSheet').tap(); return !h; })());
  // Switch off: exactly the old page.
  await flip(false);
  await p.goto(B + '/about-blank-start'); await p.goto(B + '/troubleshoot/#r=a1a1a1a1a1a1a1a1');
  ok('off: no header buttons', await until(async () => (await p.locator('#log .ts-msg').count()) > 0) && !(await vis('#newBtn')) && !(await vis('#chatsBtn')));
  ok('off: #r= reopens the old chat as before', /Restarted it/.test(await p.locator('#log').textContent()) && new URL(p.url()).hash === '#r=a1a1a1a1a1a1a1a1');
  await br.close();
  fs.writeFileSync(path.join(OUT, 'fresh-chat-qa.txt'), r.join('\n') + '\n');
  process.exitCode = r.some(x => x.startsWith('FAIL')) ? 1 : 0;
})().catch(e => { console.error(e); process.exit(1); });
