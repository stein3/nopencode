// Thinking level is its own composer picker, next to the model picker.
// Port 8188. Embedded fake engine (model-sync.test.mjs shape), no live
// chatserver/engine needed.
//
// Scenario mirrored: a session whose model offers thinking levels (engine
// `model.variants`). The model picker is ONE click; the level is picked in the
// neighbouring selector and must reach the next prompt as body.variant.
//
// Cases:
//   A variant-less model            → no thinking selector at all
//   B pick a level-capable model    → one click, no second menu page; selector shows the default entry's label
//   C the menu is the ladder itself  → the default is an ENTRY carrying "model default", never an extra row
//   C pick "High"                   → label + localStorage + prompt body.variant
//   D click the default entry       → stored '' (explicit clear beats a variant on the model ref)
//   E reload                        → the pick persists and still ships
//   F switch to a variant-less model→ selector disappears again (nothing stale is sent)
//
// Run: cd ../webui && npm run build && node e2e/embedded/thinking-picker.test.mjs

import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { DIST, launchBrowser, screenshot, sleep } from '../helpers/setup.mjs';

const PORT = 8188;
const BASE = `http://127.0.0.1:${PORT}`;
const SID = 'ses_thinkpick1';
const PANE = '.tabpane[style*="flex"]';

const THINKER = 'thinker-one'; // offers thinking levels
const PLAIN = 'plain-model'; // offers none

// ============================== fake engine =================================

const state = {
  promptBodies: [],
  modelSets: [], // POST /api/session/{id}/model bodies (the engine's session model)
  messages: [],
  sessionModel: { providerID: 'acme', id: PLAIN, variant: 'default' },
};

const SESSIONS = [
  {
    id: SID,
    title: 'thinking picker probe',
    created: Date.now() - 600_000,
    updated: Date.now() - 60_000,
    message_count: 0,
    cost: 0,
    model: PLAIN,
    model_provider: 'acme',
  },
];

const PROVIDERS = [
  {
    id: 'acme',
    name: 'Acme',
    models: {
      [THINKER]: {
        id: THINKER,
        name: 'Thinker One',
        variants: {
          default: {}, // the engine's own default entry of the ladder
          off: { label: 'off', disabled: true },
          low: { label: 'low', description: 'a little thinking' },
          high: { label: 'High', description: 'a lot of thinking' },
        },
      },
      [PLAIN]: { id: PLAIN, name: 'Plain Model' },
    },
  },
];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
  '.txt': 'text/plain',
};

function readBody(req) {
  return new Promise((resolve) => {
    let buf = '';
    req.on('data', (c) => (buf += c));
    req.on('end', () => resolve(buf));
  });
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
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      const timer = setTimeout(() => {
        try {
          res.write(`data: ${JSON.stringify({ type: 'session.idle', properties: { sessionID: SID } })}\n\n`);
        } catch { /* dropped */ }
      }, 200);
      req.on('close', () => clearTimeout(timer));
      return;
    }

    if (p === '/api/history/sessions') return json(res, SESSIONS);
    if (p.endsWith('/errors')) return json(res, []);
    if (p.startsWith('/api/history/session/')) return json(res, []);

    if (p === '/oc/session/status') return json(res, {});
    if (p === '/oc/permission') return json(res, []);

    // the pickers' "set the session's model" write — variant included
    const mSet = p.match(/^\/oc\/api\/session\/([^/]+)\/model$/);
    if (mSet && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      state.modelSets.push(body);
      if (body.model) {
        state.sessionModel = { providerID: body.model.providerID, id: body.model.id, variant: body.model.variant || 'default' };
      }
      return json(res, {});
    }

    const mMsg = p.match(/^\/oc\/session\/([^/]+)\/message$/);
    if (mMsg && req.method === 'GET') return json(res, state.messages);

    const mPrompt = p.match(/^\/oc\/session\/([^/]+)\/prompt_async$/);
    if (mPrompt && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      state.promptBodies.push({ sid: mPrompt[1], body });
      if (body.model) state.sessionModel = { providerID: body.model.providerID, id: body.model.modelID, variant: body.variant || 'default' };
      state.messages.push({
        info: {
          id: 'msg_u' + state.promptBodies.length,
          role: 'user',
          sessionID: mPrompt[1],
          time: { created: Date.now() },
          model: body.model ? { providerID: body.model.providerID, modelID: body.model.modelID } : undefined,
        },
        parts: [{ id: 'prt_u' + state.promptBodies.length, type: 'text', text: body?.parts?.[0]?.text ?? '' }],
      });
      res.writeHead(204);
      return res.end();
    }

    // GET /oc/session/{id} — carries the session model every client reads
    if (p.match(/^\/oc\/session\/[^/]+$/) && req.method === 'GET')
      return json(res, { id: SID, title: 'thinking picker probe', revert: null, cost: 0, model: state.sessionModel });
    if (p === '/oc/session' && req.method === 'POST')
      return json(res, { id: SID, title: 'thinking picker probe', revert: null });

    if (p === '/oc/config/providers') return json(res, { providers: PROVIDERS });
    if (p === '/oc/path') return json(res, { directory: '/workspace' });
    if (p === '/oc/mcp') return json(res, {});
    if (p.startsWith('/oc/')) return json(res, []);

    const rel = p === '/' ? '/index.html' : p;
    const full = fs.realpathSync(path.join(DIST, rel));
    if (!full.startsWith(fs.realpathSync(DIST)) || !fs.statSync(full).isFile())
      return json(res, { error: 'missing' }, 404);
    const ct = MIME[path.extname(full)] ?? 'application/octet-stream';
    const b = fs.readFileSync(full);
    res.writeHead(200, { 'Content-Type': ct, 'Content-Length': b.length, 'Cache-Control': 'no-store' });
    res.end(b);
  } catch (e) {
    try { json(res, { error: String(e) }, 500); } catch { /* SSE */ }
  }
});

// ================================ checks ====================================

const results = [];
let pageErrors = [];

function check(c, name, pass, note = '') {
  results.push({ c, name, pass: !!pass, note });
  console.log(`  [${pass ? 'PASS' : 'FAIL'}] ${c} · ${name}${note ? ` — ${note}` : ''}`);
}

const thinkBtn = (page) => page.locator(`${PANE} button[title^="Thinking level for new messages"]`);
const thinkLabel = async (page) => ((await thinkBtn(page).textContent()) ?? '').replace(/\s+/g, ' ').trim();
const thinkMenuBtns = (page) => page.locator(`${PANE} .menu:visible button.m`);
// the button whose subtitle says "model default" — the default must be an ENTRY
// of the ladder, never a row the client adds next to it
const defaultRowText = async (page) => {
  const rows = await thinkMenuBtns(page).all();
  for (const r of rows) {
    const t = ((await r.textContent()) ?? '').replace(/\s+/g, ' ');
    if (/model default/.test(t)) return t.trim();
  }
  return '';
};
const storedVariant = (page) =>
  page.evaluate((sid) => {
    const raw = localStorage.getItem('opencode.sessionVariants');
    if (!raw) return null;
    const obj = JSON.parse(raw);
    return sid in obj ? obj[sid] : null;
  }, SID);

async function openModelMenu(page) {
  await page.click(`${PANE} button[title="Model for next message"]`);
  await page.locator(`${PANE} .menu`).waitFor({ state: 'visible', timeout: 5000 });
}

async function send(page, text) {
  await page.fill(`${PANE} #composer-input:visible`, text);
  await page.keyboard.press('Enter');
  await sleep(1200);
}

// ================================ run =======================================

try {
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.on('pageerror', (e) => pageErrors.push(e.message));

  try {
    await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.locator(`${PANE} button[title="Model for next message"]`).waitFor({ timeout: 15000 });

    // ---- A: the model offers no levels, so the selector is not there -------
    console.log('\nPHASE 1 — a variant-less model gets no thinking selector');
    check('A', 'thinking selector hidden for a model without levels', (await thinkBtn(page).count()) === 0);

    // ---- B: picking a level-capable model is ONE click ---------------------
    console.log('\nPHASE 2 — model pick is one click; the selector takes over');
    await openModelMenu(page);
    await page.click(`${PANE} .menu button.m:has-text("Thinker One")`);
    await sleep(400);
    check(
      'B',
      'model menu closed on the first click (no second "thinking level" page)',
      (await page.locator(`${PANE} .menu`).count()) === 0,
    );
    check('B', 'no leftover "back to models" affordance', (await page.locator(`text=back to models`).count()) === 0);
    check('B', 'thinking selector now visible', (await thinkBtn(page).count()) === 1);
    check('B', 'it starts on the model default', (await thinkLabel(page)) === 'think default ▾', await thinkLabel(page));

    // its menu lists ONLY the enabled catalogue levels — no synthetic default
    await thinkBtn(page).click();
    const menuTxt = (await page.locator(`${PANE} .menu:visible`).innerText()).replace(/\s+/g, ' ');
    check('C', 'menu offers the enabled levels only', /\bdefault\b/.test(menuTxt) && /\blow\b/.test(menuTxt) && /High/.test(menuTxt), menuTxt);
    check('C', 'a disabled level is not offered', !/\boff\b/.test(menuTxt), menuTxt);
    check('C', 'no extra "default" row beside the ladder', (await thinkMenuBtns(page).count()) === 3, String(await thinkMenuBtns(page).count()));
    check(
      'C',
      'the subtitle sits on the entry that IS the default',
      (await defaultRowText(page)) === 'default model default',
      JSON.stringify(await defaultRowText(page)),
    );
    check('C', 'only one entry is marked model default', (await page.locator(`${PANE} .menu:visible .ds:has-text("model default")`).count()) === 1);

    // ---- C: pick "High" ---------------------------------------------------
    console.log('\nPHASE 3 — pick a level');
    await screenshot(page, 'thinking-picker-menu');
    await page.click(`${PANE} .menu:visible button.m:has-text("High")`);
    await sleep(300);
    check('C', 'button shows the picked level', /High/.test(await thinkLabel(page)), await thinkLabel(page));
    check('C', 'stored per session', (await storedVariant(page)) === 'high', String(await storedVariant(page)));
    const lastSet = state.modelSets.at(-1) ?? {};
    check(
      'C',
      'the engine was told the level too',
      lastSet?.model?.id === THINKER && lastSet?.model?.variant === 'high',
      JSON.stringify(lastSet),
    );
    await send(page, 'thinking high');
    check(
      'C',
      'prompt #1 carries variant:"high"',
      state.promptBodies.at(-1)?.body?.variant === 'high' && state.promptBodies.at(-1)?.body?.model?.modelID === THINKER,
      JSON.stringify(state.promptBodies.at(-1)?.body?.model) + ' / ' + state.promptBodies.at(-1)?.body?.variant,
    );

    // ---- D: back to the default entry -------------------------------------
    console.log('\nPHASE 4 — the default entry is an explicit clear, not an unset');
    await thinkBtn(page).click();
    await page.click(`${PANE} .menu:visible button.m:has-text("default")`);
    await sleep(300);
    check('D', 'button shows default', (await thinkLabel(page)) === 'think default ▾', await thinkLabel(page));
    check('D', "stored as an explicit ''", (await storedVariant(page)) === '', JSON.stringify(await storedVariant(page)));
    await send(page, 'thinking default');
    check(
      'D',
      'prompt #2 carries no variant',
      !state.promptBodies.at(-1)?.body?.variant,
      JSON.stringify(state.promptBodies.at(-1)?.body),
    );

    // ---- E: a reload keeps the pick ---------------------------------------
    console.log('\nPHASE 5 — reload');
    await thinkBtn(page).click();
    await page.click(`${PANE} .menu:visible button.m:has-text("low")`);
    await sleep(300);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator(`${PANE} button[title="Model for next message"]`).waitFor({ timeout: 15000 });
    check('E', 'pick survives reload', /low/.test(await thinkLabel(page)), await thinkLabel(page));
    await send(page, 'thinking after reload');
    check('E', 'the reloaded tab still ships it', state.promptBodies.at(-1)?.body?.variant === 'low', state.promptBodies.at(-1)?.body?.variant);

    // ---- F: a variant-less model hides it again ---------------------------
    console.log('\nPHASE 6 — switch to a variant-less model');
    await openModelMenu(page);
    await page.click(`${PANE} .menu button.m:has-text("Plain Model")`);
    await sleep(400);
    check('F', 'thinking selector hidden again', (await thinkBtn(page).count()) === 0);
    await send(page, 'plain again');
    check(
      'F',
      'no stale level leaks to a model that never offered one',
      !state.promptBodies.at(-1)?.body?.variant && state.promptBodies.at(-1)?.body?.model?.modelID === PLAIN,
      JSON.stringify(state.promptBodies.at(-1)?.body),
    );

    await screenshot(page, 'thinking-picker-final');
  } finally {
    await browser.close();
  }
} finally {
  await new Promise((r) => server.close(r));
}

// =============================== summary ====================================

console.log('\n================ SUMMARY ================');
let fails = 0;
for (const r of results) {
  const tag = r.pass ? 'PASS' : 'FAIL';
  console.log(`  [${tag}] ${r.name}${r.note ? ` — ${r.note}` : ''}`);
  if (!r.pass) fails++;
}
if (pageErrors.length) {
  console.log(`\npage errors observed (${pageErrors.length}):`);
  for (const e of [...new Set(pageErrors)].slice(0, 5)) console.log('  •', e.slice(0, 220));
}
console.log('\nChecks:', results.length, '| failed:', fails);
process.exitCode = fails ? 1 : 0;
