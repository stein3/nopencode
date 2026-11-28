// swipe-guard.test.mjs — edge swipes must belong to the panel gesture alone.
//
// A horizontal drag that is already doing something else — scrolling the tab
// strip, panning a wide code block or table, orbiting a 3D viewer, or a
// two-finger gesture — must never ALSO open the sidebar/info panel. The
// ScadView fix stopped that leak on the orbit canvas; this covers the
// general window-level handler in App.svelte.
//
// Real CDP touch events, not synthetic DOM events: the handler is a bubbling
// window listener, so only a browser-generated gesture proves the leak.
//
// Run: node e2e/embedded/swipe-guard.test.mjs

import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { DIST, launchBrowser, sleep } from '../helpers/setup.mjs';

const PORT = Number(process.env.PORT) || 8196;
const BASE = `http://127.0.0.1:${PORT}`;
const SID = 'ses_swipeguard';
const W = 390;
const H = 844;

const LONG = 'x'.repeat(400);
const TABLE = [
  '| left | right |',
  '| --- | --- |',
  `| ${LONG} | ${LONG} |`,
].join('\n');
const TEXT = [
  'Swipe guard fixture with a wide table and a wide code block.',
  '',
  TABLE,
  '',
  '```ts',
  `const veryLongLine = '${LONG}'`,
  '```',
].join('\n');

const session = { id: SID, title: 'swipe guard fixture', updated: Date.now() };
const messages = [
  {
    info: { id: 'msg_sg1', role: 'assistant', time: { created: Date.now() - 60_000 } },
    parts: [
      { id: 'part_sg1', type: 'text', text: TEXT },
      {
        id: 'part_sg2',
        type: 'tool',
        tool: 'write',
        state: {
          status: 'completed',
          input: { filePath: '/workspace/wide.ts', content: `const wide = '${LONG}';\n` },
        },
      },
    ],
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
  '.webmanifest': 'application/manifest+json',
};

const server = http.createServer((req, res) => {
  const p = (req.path_url ??= req.url.split('?')[0]);
  const json = (obj, code = 200) => {
    const b = Buffer.from(JSON.stringify(obj));
    res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': b.length });
    res.end(b);
  };
  try {
    if (p === '/api/history/sessions') return json([session]);
    if (p === `/oc/session/${SID}/message`) return json(messages);
    if (p === `/oc/session/${SID}`) return json(session);
    if (p === '/oc/session') return json([session]);
    if (p === '/oc/permission' || p === '/oc/agent' || p === '/oc/command' || p === '/oc/skill')
      return json([]);
    if (p === '/oc/session/status') return json({});
    if (p.startsWith('/api/') || p.startsWith('/oc/')) return json({});
    const rel = p === '/' ? '/index.html' : p;
    const full = fs.realpathSync(path.join(DIST, rel));
    if (!full.startsWith(fs.realpathSync(DIST)) || !fs.statSync(full).isFile())
      return json({ error: 'missing' }, 404);
    const b = fs.readFileSync(full);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(full)] ?? 'application/octet-stream',
      'Content-Length': b.length,
      'Cache-Control': 'no-store',
    });
    res.end(b);
  } catch {
    try {
      json({ error: 'missing' }, 404);
    } catch {}
  }
});

await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

const results = [];
const pageErrors = [];
function check(c, name, pass, note = '') {
  results.push({ c, name, pass: !!pass, note });
  console.log(`  [${pass ? 'PASS' : 'FAIL'}] ${c} · ${name}${note ? ` — ${note}` : ''}`);
}

// One CDP gesture with N fingers. Each finger keeps its id so Chrome dispatches
// a real multi-touch sequence (touches.length === 2), not two single taps.
async function touchSwipe(cdp, from, to, steps = 8) {
  const points = (i) =>
    from.map((p, j) => ({
      id: j + 1,
      x: p.x + ((to[j].x - p.x) * i) / steps,
      y: p.y + ((to[j].y - p.y) * i) / steps,
    }));
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: points(0) });
  for (let i = 1; i <= steps; i++)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: points(i) });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

async function panels(page) {
  return {
    sidebar: await page.locator('aside.sidebar').count(),
    info: await page.locator('aside.panel').count(),
  };
}

async function resetPanels(page) {
  for (const [sel, title] of [
    ['aside.panel', 'Toggle info panel'],
    ['aside.sidebar', 'Toggle sidebar'],
  ]) {
    let guard = 0;
    while ((await page.locator(sel).count()) && guard++ < 4) {
      // A drawer overlays the burger after a failed case; click through JS so
      // cleanup still works when the assertion it is cleaning up after failed.
      await page.evaluate(
        (t) => document.querySelector(`.burger[title="${t}"]`)?.click(),
        title,
      );
      await sleep(120);
    }
  }
}

try {
  const browser = await launchBrowser();
  const ctx = await browser.newContext({
    viewport: { width: W, height: H },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => pageErrors.push(e.message));
  await page.route('**/oc/event', (route) => route.abort());
  await page.route('**/oc/session/status', (route) => route.abort());
  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 20000 });
  const cdp = await ctx.newCDPSession(page);
  await page.locator('.body pre').first().waitFor({ timeout: 15000 });
  await sleep(350); // let the /oc/workspaces probe settle before adding tabs

  // Enough tabs that the strip itself scrolls horizontally.
  for (let i = 0; i < 7; i++) await page.locator('.tabbar .add').click();
  await page.locator(`.tabbar [data-sid="${SID}"]`).click();
  await sleep(200);
  const bar = await page.locator('.tabbar').evaluate((el) => ({
    scrollable: el.scrollWidth > el.clientWidth + 1,
    y: el.getBoundingClientRect().y + el.getBoundingClientRect().height / 2,
  }));
  check('setup', 'tab strip is horizontally scrollable', bar.scrollable, JSON.stringify(bar));

  // Neutral target: the empty padding at the right/left end of the topbar.
  // The transcript itself can become horizontally scrollable when it holds a
  // wide patch, so a point there would no longer be a plain edge gesture.
  const topbar = await page.locator('.topbar').boundingBox();
  const neutralY = topbar.y + topbar.height / 2;

  console.log('\nCASE A — a swipe that scrolls the tab strip is not a panel swipe');
  await touchSwipe(cdp, [{ x: W - 8, y: bar.y }], [{ x: W - 98, y: bar.y }]);
  await sleep(200);
  let st = await panels(page);
  check('A1', 'right-edge tab-strip swipe does not open Info', st.info === 0, JSON.stringify(st));
  await touchSwipe(cdp, [{ x: 8, y: bar.y }], [{ x: 98, y: bar.y }]);
  await sleep(200);
  st = await panels(page);
  check('A2', 'left-edge tab-strip swipe does not open the sidebar', st.sidebar === 0, JSON.stringify(st));
  await resetPanels(page);

  console.log('\nCASE B — panning a wide code block or table is not a panel swipe');
  await page.locator('.toolcard details.tool summary').first().click();
  const code = page.locator('.tool-body pre.patch').first();
  await code.scrollIntoViewIfNeeded();
  const cb = await code.boundingBox();
  const codeScroll = await code.evaluate((el) => {
    for (let n = el; n && n !== document.body; n = n.parentElement)
      if (n.scrollWidth > n.clientWidth + 1 && /(auto|scroll)/.test(getComputedStyle(n).overflowX))
        return { owner: n.className || n.tagName, sw: n.scrollWidth, cw: n.clientWidth };
    return { owner: '', sw: 0, cw: 0 };
  });
  check(
    'setup',
    'patch/code block scrolls horizontally and reaches both edge zones',
    !!cb && codeScroll.sw > codeScroll.cw + 1 && cb.x <= 80 && cb.x + cb.width >= W - 80,
    JSON.stringify({ cb, codeScroll }),
  );
  if (cb) {
    const cy = cb.y + Math.min(cb.height / 2, 16);
    await touchSwipe(cdp, [{ x: W - 8, y: cy }], [{ x: W - 98, y: cy }]);
    await sleep(200);
    st = await panels(page);
    check('B1', 'right-edge code pan does not open Info', st.info === 0, JSON.stringify(st));
    await touchSwipe(cdp, [{ x: 8, y: cy }], [{ x: 98, y: cy }]);
    await sleep(200);
    st = await panels(page);
    check('B2', 'left-edge code pan does not open the sidebar', st.sidebar === 0, JSON.stringify(st));
  }
  await resetPanels(page);

  const table = page.locator('.body table').first();
  await table.scrollIntoViewIfNeeded();
  const tb = await table.boundingBox();
  check('setup', 'table reaches an edge zone', !!tb && (tb.x <= 80 || tb.x + tb.width >= W - 80), JSON.stringify(tb));
  if (tb && tb.x + tb.width >= W - 80) {
    const ty = tb.y + Math.min(tb.height / 2, 12);
    await touchSwipe(cdp, [{ x: W - 8, y: ty }], [{ x: W - 98, y: ty }]);
    await sleep(200);
    st = await panels(page);
    check('B3', 'right-edge table pan does not open Info', st.info === 0, JSON.stringify(st));
  }
  await resetPanels(page);

  console.log('\nCASE C — two fingers never make a panel swipe');
  await touchSwipe(
    cdp,
    [
      { x: W - 8, y: neutralY },
      { x: W - 8, y: neutralY + 18 },
    ],
    [
      { x: W - 98, y: neutralY },
      { x: W - 98, y: neutralY + 18 },
    ],
  );
  await sleep(200);
  st = await panels(page);
  check('C1', 'two-finger right-edge swipe does not open Info', st.info === 0, JSON.stringify(st));
  await touchSwipe(
    cdp,
    [
      { x: 8, y: neutralY },
      { x: 8, y: neutralY + 18 },
    ],
    [
      { x: 98, y: neutralY },
      { x: 98, y: neutralY + 18 },
    ],
  );
  await sleep(200);
  st = await panels(page);
  check('C2', 'two-finger left-edge swipe does not open the sidebar', st.sidebar === 0, JSON.stringify(st));
  await resetPanels(page);

  console.log('\nCASE D — an ordinary one-finger edge swipe still opens the panel');
  await touchSwipe(cdp, [{ x: W - 8, y: neutralY }], [{ x: W - 98, y: neutralY }]);
  await sleep(200);
  st = await panels(page);
  check('D1', 'plain right-edge swipe opens Info', st.info === 1, JSON.stringify(st));
  await resetPanels(page);
  await touchSwipe(cdp, [{ x: 8, y: neutralY }], [{ x: 98, y: neutralY }]);
  await sleep(200);
  st = await panels(page);
  check('D2', 'plain left-edge swipe opens the sidebar', st.sidebar === 1, JSON.stringify(st));
  await resetPanels(page);

  console.log('\nCASE E — the shared filter does not break swipe-to-close');
  await touchSwipe(cdp, [{ x: W - 8, y: neutralY }], [{ x: W - 98, y: neutralY }]);
  await sleep(200);
  const head = await page.locator('aside.panel .head').boundingBox();
  const hy = head.y + head.height / 2;
  await touchSwipe(cdp, [{ x: W - 100, y: hy }], [{ x: W - 35, y: hy }]);
  await sleep(200);
  check('E1', 'plain swipe inside the drawer still closes it', (await page.locator('aside.panel').count()) === 0);
  await touchSwipe(cdp, [{ x: W - 8, y: neutralY }], [{ x: W - 98, y: neutralY }]);
  await sleep(200);
  await touchSwipe(
    cdp,
    [
      { x: W - 100, y: hy },
      { x: W - 100, y: hy + 14 },
    ],
    [
      { x: W - 35, y: hy },
      { x: W - 35, y: hy + 14 },
    ],
  );
  await sleep(200);
  check('E2', 'two-finger swipe inside the drawer does not close it', (await page.locator('aside.panel').count()) === 1);
  await resetPanels(page);

  check('F', 'no uncaught page errors', pageErrors.length === 0, pageErrors.join(' | '));
  await browser.close();
} finally {
  await new Promise((r) => server.close(r));
}

console.log('\n================ SUMMARY ================');
let fails = 0;
for (const r of results) {
  const tag = r.pass ? 'PASS' : 'FAIL';
  console.log(`  [${tag}] ${r.name}${r.note ? ` — ${r.note}` : ''}`);
  if (!r.pass) fails++;
}
console.log(`\n${results.length - fails}/${results.length} passed`);
process.exit(fails ? 1 : 0);
