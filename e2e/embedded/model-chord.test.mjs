// The ctrl+x m model-picker chord belongs to ONE pane: the active tab.
// Port 8196. Embedded fake engine, no live chatserver/engine needed.
//
// Every open tab has its own pane and its own ComposerModelPicker (sid = tab
// id). The chord used to flip a GLOBAL boolean that every mounted picker
// consumed, so all panes' menus opened at once — and because each picker also
// installs its own window CAPTURE keydown listener, and stopPropagation() on a
// capture listener does not stop the sibling listeners on the same target, a
// keyboard selection committed to EVERY open session: the previously-open tab
// got a durable sessionModels pick plus a real POST /session/{id}/model, while
// the new (pending) tab's POST 404'd. Net symptom: "the model changed for the
// session I had open before, not the new one".
//
// Cases:
//   M1 the chord opens the picker in the ACTIVE pane only
//   M2 a keyboard pick changes only that tab; no engine write for the other tab
//   M3 the picked model still reaches the new session (create + first prompt)
//   M4 a mouse pick after the chord is scoped the same way
//   M5 switching tabs closes the abandoned menu; keystrokes reach the composer
//
// Run: node e2e/embedded/model-chord.test.mjs

import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { DIST, launchBrowser, sleep } from '../helpers/setup.mjs';

const PORT = 8196;
const BASE = `http://127.0.0.1:${PORT}`;
const PANE = '.tabpane[style*="flex"]';
const A = 'ses_chord_A'; // engine-backed session, reports PREVIEW
const ALPHA = 'ox-alpha-free'; // the global default at boot
const PREVIEW = 'x-preview-f-free';
const PICKED = 'big-pickle';
const PICKED2 = 'aaa-second-pick';

const state = {
  models: { [A]: { providerID: 'opencode', id: PREVIEW } },
  prompts: [], // prompt_async bodies
  created: [], // POST /oc/session bodies
  modelPosts: [], // POST /oc/api/session/{id}/model
};
const SESSIONS = [{ id: A, title: A, created: 1, updated: 1, message_count: 0 }];
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.ttf': 'font/ttf', '.woff': 'font/woff', '.woff2': 'font/woff2', '.map': 'application/json',
};
function readBody(req) {
  return new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b)); });
}
function json(res, obj, code = 200) {
  const b = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': b.length });
  res.end(b);
}

const server = http.createServer(async (req, res) => {
  const p = (req.path_url ??= req.url.split('?')[0]);
  try {
    if (p === '/oc/event') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(': connected\n\n');
      req.on('close', () => {});
      return;
    }
    if (p === '/api/history/sessions') return json(res, SESSIONS);
    if (p.startsWith('/api/history/session/')) return json(res, []);
    if (p.endsWith('/errors')) return json(res, []);
    if (p === '/oc/session/status') return json(res, {});
    if (p === '/oc/permission') return json(res, []);
    if (p.match(/^\/oc\/session\/[^/]+\/message$/)) return json(res, []);
    if (p === '/oc/config/providers')
      return json(res, { providers: [{ id: 'opencode', models: Object.fromEntries([ALPHA, PREVIEW, PICKED, PICKED2].map((id) => [id, { id }])) }] });
    if (p === '/oc/path') return json(res, { directory: '/workspace' });
    if (p === '/oc/mcp') return json(res, {});
    // bare-engine shape: Ctrl+T creates a pending tab directly, no workspace dialog
    if (p.startsWith('/oc/workspaces')) return json(res, {});
    if (p === '/oc/session' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const id = `created_${state.created.length + 1}`;
      // NOTE createSession's body field is engine-shaped: model.id, not modelID
      state.created.push({ id, model: body.model?.id });
      state.models[id] = body.model ? { providerID: body.model.providerID, id: body.model.id } : null;
      return json(res, { id, title: 'new', revert: null, model: state.models[id] ?? undefined }, 201);
    }
    const mSet = p.match(/^\/oc\/api\/session\/([^/]+)\/model$/);
    if (mSet && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      state.modelPosts.push({ sid: mSet[1], model: body.model?.id });
      if (body.model?.id) state.models[mSet[1]] = { providerID: body.model.providerID, id: body.model.id };
      return json(res, { ok: true });
    }
    const mSess = p.match(/^\/oc\/session\/([^/]+)$/);
    if (mSess && req.method === 'GET') {
      const id = mSess[1];
      return json(res, { id, title: id, revert: null, model: state.models[id] ?? undefined });
    }
    const mPrompt = p.match(/^\/oc\/session\/([^/]+)\/prompt_async$/);
    if (mPrompt && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      state.prompts.push({ sid: mPrompt[1], model: body.model?.modelID });
      res.writeHead(204);
      return res.end();
    }
    if (p.startsWith('/oc/')) return json(res, []);
    const rel = p === '/' ? '/index.html' : p;
    const full = fs.realpathSync(path.join(DIST, rel));
    if (!full.startsWith(fs.realpathSync(DIST)) || !fs.statSync(full).isFile()) return json(res, { error: 'missing' }, 404);
    const b = fs.readFileSync(full);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] ?? 'application/octet-stream', 'Content-Length': b.length, 'Cache-Control': 'no-store' });
    res.end(b);
  } catch (e) {
    try { json(res, { error: String(e) }, 500); } catch { /* SSE */ }
  }
});

const results = [];
const pageErrors = [];
function check(c, name, pass, note = '') {
  results.push({ c, name, pass: !!pass, note });
  console.log(`  [${pass ? 'PASS' : 'FAIL'}] ${c} · ${name}${note ? ` — ${note}` : ''}`);
}

// Per-pane snapshot: does THIS pane have the model picker's menu open, and
// what does its model button read? `button + .menu` is the picker's own menu
// (AgentPicker / thinking picker use different button titles), so no :has().
const panes = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('.tabpane')].map((p) => ({
      id: p.id.replace(/^app-pane-/, ''),
      shown: p.style.display !== 'none',
      menu: !!p.querySelector('button[title="Model for next message"] + .menu'),
      label: p.querySelector('button[title="Model for next message"] .lbl')?.textContent?.trim() ?? '',
    })),
  );
const label = (page) => page.locator(`${PANE} button[title="Model for next message"] .lbl`).innerText();
const shownPane = (page) => page.evaluate(() => document.querySelector('.tabpane[style*="flex"]')?.id.replace(/^app-pane-/, '') ?? '');
async function activate(page, sid) {
  await page.click(`.tabbar .tab[data-sid="${sid}"]`);
  await page.waitForTimeout(250);
}
async function chord(page) {
  await page.keyboard.press('Control+x');
  await page.waitForTimeout(120);
  await page.keyboard.press('m');
  await page.waitForTimeout(300);
}
async function send(page, text) {
  await page.fill(`${PANE} #composer-input:visible`, text);
  await page.keyboard.press('Enter');
  await sleep(700);
}
const storedJSON = (page, key) => page.evaluate((k) => { try { return JSON.parse(localStorage.getItem(k) || 'null') } catch { return null } }, key);

try {
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.on('pageerror', (e) => pageErrors.push(e.message));
  await page.addInitScript(({ ids, active, model }) => {
    localStorage.setItem('opencode.openTabs', JSON.stringify({ v: 1, ids, active }));
    if (!localStorage.getItem('opencode.model')) localStorage.setItem('opencode.model', JSON.stringify(model));
  }, { ids: [A], active: A, model: { providerID: 'opencode', modelID: ALPHA } });
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
  await page.locator(`.tabbar .tab[data-sid="${A}"]`).waitFor({ timeout: 15000 });
  await sleep(1200);

  // New session: a pending tab with no engine record yet. This is the state the
  // bug report describes — the previously-open tab is still mounted (hidden).
  await page.keyboard.press('Control+t');
  await sleep(350);
  const P = await shownPane(page);
  check('M1', 'Ctrl+T made a pending tab the active pane', P.startsWith('pending-'), P);
  {
    const before = await panes(page);
    check('M1', 'no picker menu open before the chord', before.every((x) => !x.menu), JSON.stringify(before));
  }

  console.log('\nPHASE 1 — the chord opens one pane');
  await chord(page);
  let snap = await panes(page);
  check('M1', 'exactly one menu open, in the active pane', snap.filter((s) => s.menu).length === 1 && snap.find((s) => s.menu)?.shown, JSON.stringify(snap));

  console.log('\nPHASE 2 — keyboard pick stays in the active tab');
  await page.keyboard.type('pickle');
  await sleep(200);
  await page.keyboard.press('Enter');
  await sleep(450);
  snap = await panes(page);
  const pend = snap.find((s) => s.id === P);
  const sessA = snap.find((s) => s.id === A);
  check('M1', 'the menu closed after the pick', snap.every((s) => !s.menu), JSON.stringify(snap));
  check('M2', `the new tab shows the picked model (${PICKED})`, pend?.label === PICKED, pend?.label);
  check('M2', `the other open tab keeps its own model (${PREVIEW})`, sessA?.label === PREVIEW, sessA?.label);
  check('M2', 'no engine model write for the other tab', !state.modelPosts.some((m) => m.sid === A), JSON.stringify(state.modelPosts));
  const picks = await storedJSON(page, 'opencode.sessionModels');
  check('M2', 'the pick is stored for the new tab only', picks && Object.keys(picks).length === 1 && !!picks[P], JSON.stringify(picks));

  console.log('\nPHASE 3 — the pick still reaches the new session');
  await send(page, 'first message in the new session');
  const created = state.created.at(-1);
  check('M3', `createSession carried the picked model`, created?.model === PICKED, JSON.stringify(created));
  const prompt = state.prompts.at(-1);
  check('M3', 'the first prompt carried the picked model', prompt?.model === PICKED, JSON.stringify(prompt));
  const realP = await shownPane(page);
  check('M3', 'the pending tab re-keyed to the created session', realP === created?.id, `${realP} vs ${created?.id}`);

  console.log('\nPHASE 4 — a mouse pick after the chord');
  await chord(page);
  snap = await panes(page);
  check('M4', 'chord again opens one menu', snap.filter((s) => s.menu).length === 1 && snap.find((s) => s.menu)?.shown, JSON.stringify(snap));
  await page.click(`${PANE} .menu button.m:has-text("${PICKED2}")`);
  await sleep(450);
  snap = await panes(page);
  const nowP = snap.find((s) => s.id === realP);
  check('M4', `the clicked tab shows ${PICKED2}`, nowP?.label === PICKED2, nowP?.label);
  check('M4', `the other tab still shows ${PREVIEW}`, snap.find((s) => s.id === A)?.label === PREVIEW, snap.find((s) => s.id === A)?.label);
  check('M4', 'engine write targeted the clicked tab only', state.modelPosts.every((m) => m.sid === realP), JSON.stringify(state.modelPosts));

  console.log('\nPHASE 5 — switching tabs abandons the open menu');
  await page.click(`${PANE} button[title="Model for next message"]`); // open by click
  await page.locator(`${PANE} button[title="Model for next message"] + .menu`).waitFor({ state: 'visible' });
  await activate(page, A);
  snap = await panes(page);
  check('M5', 'the abandoned pane no longer holds an open menu', snap.every((s) => !s.menu), JSON.stringify(snap));
  await page.click(`${PANE} #composer-input:visible`);
  await page.keyboard.type('zq');
  await sleep(200);
  const composerVal = await page.inputValue(`${PANE} #composer-input:visible`);
  check('M5', 'keystrokes reach the composer, not a hidden picker', composerVal === 'zq', JSON.stringify(composerVal));
  snap = await panes(page);
  check('M5', 'nothing moved the other tab\'s model', snap.find((s) => s.id === A)?.label === PREVIEW, JSON.stringify(snap));

  await browser.close();
} finally {
  await new Promise((r) => server.close(r));
}

console.log('\n================ SUMMARY ================');
let fails = 0;
for (const r of results) {
  console.log(`  [${r.pass ? 'PASS' : 'FAIL'}] ${r.name}${r.note ? ` — ${r.note}` : ''}`);
  if (!r.pass) fails++;
}
if (pageErrors.length) {
  console.log(`\npage errors observed (${pageErrors.length}):`);
  for (const e of [...new Set(pageErrors)].slice(0, 5)) console.log('  •', e.slice(0, 220));
}
console.log('\nChecks:', results.length, '| failed:', fails);
process.exitCode = fails ? 1 : 0;
