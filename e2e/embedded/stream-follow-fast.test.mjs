// stream-follow-fast.test.mjs — regression: the transcript fell off the pin
// when a SHRINK CLAMP landed in the same frame gap as FAST streaming.
//
// Mechanism: a snapshot (or an {@html} image swap) makes the live message
// shorter, so the browser clamps scrollTop to the new bottom. onScroll
// compared that dispatch against lastTop — the pre-clamp position — saw an
// upward move, and checked !nearBottom. Under fast deltas the content had
// already grown >24px again by dispatch time, so the clamp read as a real
// scroll-up: stuck=false, and nothing re-arms it without a downward scroll.
// Fix: follow()'s own write re-baselines lastTop.
//
// The slow stream in stream-follow.test.mjs (45ms, 120 chars) never grows
// 24px between frames, which is why it never caught this.
//
// Checks:
//   P1  boot: transcript opens pinned to the bottom
//   P2  fast burst (~125 KB/s) while pinned: view stays glued
//   P3  repeated shrink snapshots during the fast burst: pin survives
//       (stuck stays true, view glued)
//
// Run:  node e2e/embedded/stream-follow-fast.test.mjs

import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { DIST, launchBrowser, sleep } from '../helpers/setup.mjs';

const PORT = 8192;
const BASE = `http://127.0.0.1:${PORT}`;
const SID = 'ses_followfast01';
const LIVE_MID = 'msg_a30';
const LIVE_PID = 'part_a30';

// ============================== fake engine =================================

const T0 = Date.now() - 120_000;
const MESSAGES = [];
for (let i = 1; i <= 60; i++) {
  const user = i % 2 === 1;
  MESSAGES.push({
    info: {
      id: user ? `msg_u${(i + 1) / 2}` : `msg_a${i / 2}`,
      role: user ? 'user' : 'assistant',
      agent: user ? 'build' : undefined,
      modelID: user ? undefined : 'x-preview-f-free',
      time: { created: T0 + i * 1800 },
    },
    parts: [
      {
        id: user ? `part_u${(i + 1) / 2}` : `part_a${i / 2}`,
        type: 'text',
        text: `${user ? 'request' : 'reply'} #${i}: ` + 'lorem ipsum dolor sit amet consectetur '.repeat(20),
      },
    ],
  });
}

const sseClients = new Set();
function sseEmit(type, properties = {}) {
  const frame = `data: ${JSON.stringify({ type, properties })}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(frame);
    } catch {
      /* dropped client */
    }
  }
}

const burst = { timer: undefined, remaining: 0, sent: 0 };
function startBurst(n, size, iv) {
  stopBurst();
  burst.remaining = n;
  burst.timer = setInterval(() => {
    if (burst.remaining-- <= 0) return stopBurst();
    burst.sent++;
    sseEmit('message.part.delta', {
      sessionID: SID,
      messageID: LIVE_MID,
      partID: LIVE_PID,
      field: 'text',
      delta: ' stream-delta token blah '.repeat(Math.max(1, Math.round(size / 26))),
    });
  }, iv);
}
function stopBurst() {
  if (burst.timer) clearInterval(burst.timer);
  burst.timer = undefined;
}

// Engine snapshot that REPLACES the live part's text with something shorter
// than the delta-ahead accumulation — the live message shrinks, the browser
// clamps scrollTop.
function shrinkSnapshot() {
  sseEmit('message.part.updated', {
    part: {
      id: LIVE_PID,
      messageID: LIVE_MID,
      sessionID: SID,
      type: 'text',
      text: 'snapshot behind local deltas — shrunken '.repeat(3),
    },
  });
}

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
    if (p === '/__ctl') {
      const ctl = JSON.parse((await readBody(req)) || '{}');
      if (ctl.burst) startBurst(ctl.burst.n ?? 200, ctl.burst.size ?? 120, ctl.burst.iv ?? 45);
      if (ctl.stop) stopBurst();
      if (ctl.shrink) shrinkSnapshot();
      return json(res, { ok: true });
    }

    if (p === '/oc/event') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    if (p.startsWith('/oc/session/') && p.endsWith('/prompt_async') && req.method === 'POST') {
      await readBody(req);
      res.writeHead(204);
      res.end();
      return;
    }
    if (p === '/api/history/sessions')
      return json(res, [
        {
          id: SID,
          title: 'stream-follow-fast-probe',
          created: T0,
          updated: Date.now(),
          message_count: MESSAGES.length,
          cost: 0,
        },
      ]);
    if (p.endsWith('/errors')) {
      if (req.method === 'GET') return json(res, []);
      return json(res, { ok: true });
    }
    if (p.startsWith('/api/history/session/')) return json(res, []);
    if (p === '/oc/session/status') return json(res, {});
    if (p.startsWith('/oc/session/') && p.endsWith('/message')) return json(res, MESSAGES);
    if (p.startsWith('/oc/session/'))
      return json(res, { id: SID, title: 'stream-follow-fast-probe', revert: null });
    if (p === '/oc/config/providers')
      return json(res, {
        providers: [{ id: 'opencode', models: { 'x-preview-f-free': { id: 'x-preview-f-free' } } }],
      });
    if (p === '/oc/path') return json(res, { directory: '/workspace' });
    if (p === '/oc/mcp') return json(res, {});
    if (p.startsWith('/oc/')) return json(res, []);

    const rel = p === '/' ? '/index.html' : p;
    const full = fs.realpathSync(path.join(DIST, rel));
    if (!full.startsWith(fs.realpathSync(DIST)) || !fs.statSync(full).isFile())
      return json(res, { error: 'missing' }, 404);
    const b = fs.readFileSync(full);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(full)] ?? 'application/octet-stream',
      'Content-Length': b.length,
      'Cache-Control': 'no-store',
    });
    res.end(b);
  } catch (e) {
    try {
      json(res, { error: String(e) }, 500);
    } catch {
      /* headers already sent (SSE) */
    }
  }
});

// ================================ checks ====================================

const results = [];
const pageErrors = [];
function check(c, name, pass, note = '') {
  results.push({ c, name, pass: !!pass, note });
  console.log(`  [${pass ? 'PASS' : 'FAIL'}] ${c} · ${name}${note ? ` — ${note}` : ''}`);
}

const PANE = '.tabpane[style*="flex"] .transcript';

// Post-layout samples: the transcript's own ResizeObserver runs first (it was
// registered at mount), so a second observer on the feed sees the state that
// gets painted — glued or not — without forcing a layout from an arbitrary task.
async function sampleAfterLayout(page, ms) {
  return page.evaluate(
    ({ ms, PANE }) =>
      new Promise((res) => {
        const el = document.querySelector(PANE);
        const feed = el.querySelector('.feed');
        const out = [];
        const stuckSeen = new Set();
        const ro = new ResizeObserver(() => {
          stuckSeen.add(el.dataset.stuck);
          out.push(el.scrollHeight - el.scrollTop - el.clientHeight);
        });
        ro.observe(feed);
        setTimeout(() => {
          ro.disconnect();
          res({ dist: out.length ? out : [0], stuck: [...stuckSeen] });
        }, ms);
      }),
    { ms, PANE },
  );
}

const ctl = (payload) =>
  fetch(`${BASE}/__ctl`, { method: 'POST', body: JSON.stringify(payload) }).then((r) => r.json());

// ================================ run =======================================

try {
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  page.on('pageerror', (e) => pageErrors.push(e.message));

  try {
    await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.locator('.sidebar button.item', { hasText: 'stream-follow-fast-probe' }).waitFor({ timeout: 15000 });
    await page.locator('.tabpane[style*="flex"] .msg').last().waitFor({ timeout: 15000 });
    await sleep(400); // settle mount-time follow()

    // ---- P1 boot pin --------------------------------------------------------
    console.log('\nCASE P1 — transcript boots pinned to the bottom');
    const d1 = await page.evaluate((PANE) => {
      const el = document.querySelector(PANE);
      return el.scrollHeight - el.scrollTop - el.clientHeight;
    }, PANE);
    check('P1', 'opened at bottom (distance < 24)', d1 < 24, `distance=${d1}`);

    // ---- P2 fast stream -----------------------------------------------------
    console.log('\nCASE P2 — fast burst while pinned: view stays glued');
    await ctl({ burst: { n: 300, size: 2000, iv: 16 } });
    const p2 = await sampleAfterLayout(page, 1500);
    const p2max = Math.max(...p2.dist);
    check('P2', 'view glued under fast growth (max distance < 80)', p2max < 80, `max=${p2max}`);
    check('P2', 'pin never released', !p2.stuck.includes('false'), `stuck seen=${p2.stuck.join(',')}`);
    await ctl({ stop: true });
    await sleep(300);

    // ---- P3 shrink clamps inside the fast burst -----------------------------
    console.log('\nCASE P3 — shrink snapshots during a fast burst must not unpin');
    await ctl({ burst: { n: 300, size: 1500, iv: 16 } });
    for (let i = 0; i < 8; i++) {
      await sleep(200);
      await ctl({ shrink: true });
    }
    const p3 = await sampleAfterLayout(page, 800);
    const p3max = Math.max(...p3.dist);
    const p3final = p3.dist[p3.dist.length - 1];
    check('P3', 'pin survived the clamps (never released)', !p3.stuck.includes('false'), `stuck seen=${p3.stuck.join(',')}`);
    check('P3', 'view still glued (max distance < 80)', p3max < 80, `max=${p3max} final=${p3final}`);
    await ctl({ stop: true });

    // ---- page health --------------------------------------------------------
    check('H', 'no page errors', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
  } finally {
    await browser.close().catch(() => {});
  }
} finally {
  stopBurst();
  await new Promise((r) => server.close(r));
}

// =============================== summary ====================================

const failed = results.filter((r) => !r.pass);
console.log('\n================ SUMMARY ================');
for (const r of results) console.log(`  [${r.pass ? 'PASS' : 'FAIL'}] ${r.c} · ${r.name}${r.note ? ` — ${r.note}` : ''}`);
console.log(`\nChecks: ${results.length} | failed: ${failed.length}`);
process.exit(failed.length ? 1 : 0);
