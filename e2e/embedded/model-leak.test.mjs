// A per-session model pick must not change the model of OTHER open tabs.
// Port 8195. Embedded fake engine, no live chatserver/engine needed.
//
// The webui's global `opencode.model` is the default for NEW sessions. Older
// tabs without their own pick used to read it live: a session whose engine
// reports no model, or a not-yet-realized pending tab, silently followed a
// pick made in another tab — both in the picker label and in the prompt body.
//
// Cases:
//   L1 tabs with an engine model still show it; a tab without one shows the default
//   L2 a pick in an engine-backed tab does not change any other tab
//   L3 a pick in a pending tab does not change another pending tab
//   L4 the untouched tabs send THEIR model, not the picked one
//   L5 a default snapshot survives reload, but a brand-new tab uses the last pick
//
// Run: node e2e/embedded/model-leak.test.mjs

import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { DIST, launchBrowser, sleep } from '../helpers/setup.mjs';

const PORT = 8195;
const BASE = `http://127.0.0.1:${PORT}`;
const PANE = '.tabpane[style*="flex"]';
const A = 'ses_leak_A'; // engine reports NO model — the old global fallback
const B = 'ses_leak_B'; // engine reports preview
const ALPHA = 'ox-alpha-free';
const PREVIEW = 'x-preview-f-free';
const PICKED = 'big-pickle';

const state = {
  models: {
    [A]: null,
    [B]: { providerID: 'opencode', id: PREVIEW },
  },
  prompts: [],
  created: 0,
};
const SESSIONS = [A, B].map((id) => ({ id, title: id, created: 1, updated: 1, message_count: 0 }));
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
      return json(res, { providers: [{ id: 'opencode', models: Object.fromEntries([ALPHA, PREVIEW, PICKED].map((id) => [id, { id }])) }] });
    if (p === '/oc/path') return json(res, { directory: '/workspace' });
    if (p === '/oc/mcp') return json(res, {});
    // bare-engine shape: Ctrl+T creates a pending tab directly, no workspace dialog
    if (p.startsWith('/oc/workspaces')) return json(res, {});
    if (p === '/oc/session' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const id = `created_${++state.created}`;
      state.models[id] = body.model ? { providerID: body.model.providerID, id: body.model.modelID } : null;
      return json(res, { id, title: 'new', revert: null, model: state.models[id] ?? undefined }, 201);
    }
    const mSet = p.match(/^\/oc\/api\/session\/([^/]+)\/model$/);
    if (mSet && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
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
      state.prompts.push({ sid: mPrompt[1], model: body.model });
      if (body.model) state.models[mPrompt[1]] = { providerID: body.model.providerID, id: body.model.modelID };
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
let pageErrors = [];
function check(c, name, pass, note = '') {
  results.push({ c, name, pass: !!pass, note });
  console.log(`  [${pass ? 'PASS' : 'FAIL'}] ${c} · ${name}${note ? ` — ${note}` : ''}`);
}
const label = (page) => page.locator(`${PANE} button[title="Model for next message"] .lbl`).innerText();
async function activate(page, sid) {
  await page.click(`.tabbar .tab[data-sid="${sid}"]`);
  await page.waitForTimeout(250);
}
async function pick(page, name) {
  await page.click(`${PANE} button[title="Model for next message"]`);
  await page.locator(`${PANE} .menu`).waitFor({ state: 'visible' });
  await page.click(`${PANE} .menu button.m:has-text("${name}")`);
  await page.waitForTimeout(250);
}
async function send(page, text) {
  await page.fill(`${PANE} #composer-input:visible`, text);
  await page.keyboard.press('Enter');
  await sleep(500);
}
const stored = (page, key) => page.evaluate((k) => localStorage.getItem(k), key);

try {
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.on('pageerror', (e) => pageErrors.push(e.message));
  await page.addInitScript(({ ids, active, model }) => {
    // Only seed the FIRST load: a reload in phase 5 must keep the picks made
    // by the app, including the global default for new tabs.
    if (!localStorage.getItem('opencode.openTabs'))
      localStorage.setItem('opencode.openTabs', JSON.stringify({ v: 1, ids, active }));
    if (!localStorage.getItem('opencode.model')) localStorage.setItem('opencode.model', JSON.stringify(model));
  }, { ids: [A, B], active: A, model: { providerID: 'opencode', modelID: ALPHA } });
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
  await page.locator(`.tabbar .tab[data-sid="${B}"]`).waitFor({ timeout: 15000 });
  await sleep(1000);

  // Two not-yet-realized tabs must also snapshot the default while they are
  // created, before any pick changes the global setting.
  await page.keyboard.press('Control+t'); await sleep(250);
  const pendingD = await page.locator('.tabbar .tab.active').getAttribute('data-sid');
  await page.keyboard.press('Control+t'); await sleep(250);
  const pendingE = await page.locator('.tabbar .tab.active').getAttribute('data-sid');
  check('L1', 'two pending tabs opened', pendingD !== pendingE && pendingD.startsWith('pending-') && pendingE.startsWith('pending-'), `${pendingD}, ${pendingE}`);

  console.log('\nPHASE 1 — initial labels');
  await activate(page, A);
  const a0 = (await label(page)).trim();
  await activate(page, B);
  const b0 = (await label(page)).trim();
  await activate(page, pendingD);
  const d0 = (await label(page)).trim();
  await activate(page, pendingE);
  const e0 = (await label(page)).trim();
  check('L1', `A has no engine model, shows default (${ALPHA})`, a0 === ALPHA, a0);
  check('L1', `B follows its engine model (${PREVIEW})`, b0 === PREVIEW, b0);
  check('L1', `both pending tabs show default (${ALPHA})`, d0 === ALPHA && e0 === ALPHA, `${d0}, ${e0}`);

  console.log('\nPHASE 2 — pick in an engine-backed tab');
  await activate(page, B); await pick(page, PICKED);
  await activate(page, A); const a1 = (await label(page)).trim();
  await activate(page, pendingD); const d1 = (await label(page)).trim();
  await activate(page, pendingE); const e1 = (await label(page)).trim();
  check('L2', 'A keeps its own model', a1 === ALPHA, a1);
  check('L2', 'pending tabs keep their own model', d1 === ALPHA && e1 === ALPHA, `${d1}, ${e1}`);
  const global1 = JSON.parse((await stored(page, 'opencode.model')) || 'null');
  check('L2', 'last pick remains the global NEW-session default', global1?.modelID === PICKED, JSON.stringify(global1));

  console.log('\nPHASE 3 — pick inside one pending tab');
  await activate(page, pendingD); await pick(page, PREVIEW);
  await activate(page, pendingE); const e2 = (await label(page)).trim();
  check('L3', 'the sibling pending tab does not follow', e2 === ALPHA, e2);
  await send(page, 'from pending E');
  const ePrompt = state.prompts.at(-1);
  check('L4', 'its first prompt carries its own model', ePrompt?.model?.modelID === ALPHA, JSON.stringify(ePrompt));

  console.log('\nPHASE 4 — A\'s next prompt still uses its own model');
  await activate(page, A); await send(page, 'from A');
  const aPrompt = state.prompts.at(-1);
  check('L4', 'A prompt model unchanged after another tab\'s pick', aPrompt?.sid === A && aPrompt?.model?.modelID === ALPHA, JSON.stringify(aPrompt));

  console.log('\nPHASE 5 — reload, then a brand-new tab');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator(`.tabbar .tab[data-sid="${B}"]`).waitFor({ timeout: 15000 });
  await sleep(800);
  await activate(page, A);
  const a2 = (await label(page)).trim();
  check('L5', 'A keeps its snapshot across reload', a2 === ALPHA, a2);
  await page.keyboard.press('Control+t'); await sleep(300);
  const fresh = (await label(page)).trim();
  check('L5', `a new tab inherits the last pick (${PREVIEW})`, fresh === PREVIEW, fresh);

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
