import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import { DIST, E2E_DIR, launchBrowser, screenshot, sleep, poll } from '../helpers/setup.mjs';

// Verifies image-read thumbnails + full-size lightbox (fully mocked payloads):
//  1. completed read of a real PNG → thumbnail <img> with data:image/png src
//  2. clicking the thumb opens the lightbox overlay (full-size img + caption)
//  3. Esc closes the lightbox
//  4. read of a MISSING image → no thumbnail rendered
//  5. read of a NON-image file → no thumbnail rendered
//  6. re-read of an OVERWRITTEN image path shows the new bytes, not the cached
//     first screenshot

const PORT = 8181;
const BASE = `http://127.0.0.1:${PORT}`;
const SID = 'ses_imgthumb';
const SID2 = 'ses_imgthumb_b';
const PNG_PATH = '/workspace/shot.png';
const MISSING_IMG = '/workspace/gone.png';
const TXT_PATH = '/workspace/notes.md';

const PNG_B64 = fs.readFileSync(path.join(E2E_DIR, 'rename-dialog.png')).toString('base64');
// v2 = same path, different bytes. Built here because e2e/rename-dialog.png is
// a 66-byte 1x1 PNG and no other repo PNG is small enough to inline.
function tinyPng(width, rgb) {
  const crcTable = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable.push(c >>> 0);
  }
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(Buffer.concat([Buffer.from(type), data])));
    return Buffer.concat([len, Buffer.from(type), data, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type RGB
  const raw = Buffer.alloc(1 + width * 3); // one scanline, filter byte 0
  for (let x = 0; x < width; x++) raw.set(rgb, 1 + x * 3);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}
const PNG_V2_B64 = tinyPng(2, [255, 0, 0]);
if (PNG_V2_B64 === PNG_B64) throw new Error('the two PNG fixtures must differ');

const results = [];
let pageErrors = [];
let pngReads = 0;

function check(c, name, pass, note = '') {
  results.push({ c, name, pass: !!pass, note });
  console.log(`  [${pass ? 'PASS' : 'FAIL'}] ${c} · ${name}${note ? ` — ${note}` : ''}`);
}

// ---- minimal dist server ---------------------------------------------------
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

const server = http.createServer((req, res) => {
  const p = (req.url ?? '/').split('?')[0];
  const rel = p === '/' ? '/index.html' : p;
  try {
    const full = fs.realpathSync(path.join(DIST, rel));
    if (!full.startsWith(fs.realpathSync(DIST))) return res.writeHead(403).end();
    const b = fs.readFileSync(full);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(full)] ?? 'application/octet-stream',
      'Content-Length': b.length,
    });
    res.end(b);
  } catch {
    res.writeHead(404).end('not found');
  }
});

await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

const MSGS = [
  {
    info: { id: 'msg_u1', role: 'user', time: { created: 1000 } },
    parts: [{ id: 'p0', type: 'text', text: 'check the screenshot please' }],
  },
  {
    info: { id: 'msg_a1', role: 'assistant', time: { created: 2000 } },
    parts: [
      { id: 'p1', type: 'text', text: 'Looking at the image now.' },
      {
        id: 'p2',
        type: 'tool',
        tool: 'read',
        state: { status: 'completed', input: { filePath: PNG_PATH }, output: 'Image read successfully' },
      },
      {
        id: 'p3',
        type: 'tool',
        tool: 'read',
        state: { status: 'error', input: { filePath: MISSING_IMG }, error: 'File not found' },
      },
      {
        id: 'p4',
        type: 'tool',
        tool: 'read',
        state: {
          status: 'completed',
          input: { filePath: TXT_PATH },
          output: `<path>${TXT_PATH}</path>\n<content>\nhello\n</content>`,
          metadata: { preview: 'hello' },
        },
      },
    ],
  },
];

const MSGS_B = [
  {
    info: { id: 'msg_b1', role: 'user', time: { created: 3000 } },
    parts: [{ id: 'b0', type: 'text', text: 'other session' }],
  },
];

const browser = await launchBrowser();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
page.on('pageerror', (e) => pageErrors.push(e.message));

async function handle(route) {
  const req = route.request();
  const p = new URL(req.url()).pathname;
  const m = req.method();
  const json = (b) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(b) });
  if (m === 'GET' && p === `/oc/session/${SID}/message`) return json(MSGS);
  if (m === 'GET' && p === `/oc/session/${SID2}/message`) return json(MSGS_B);
  if (m === 'GET' && p === `/oc/session/${SID}`) return json({ id: SID, title: 'mock', revert: null });
  if (m === 'GET' && p === `/oc/session/${SID2}`) return json({ id: SID2, title: 'mock b', revert: null });
  if (m === 'GET' && p === '/oc/file/content') {
    const q = new URL(req.url()).searchParams.get('path') ?? '';
    // mirror engine shapes: raster → binary/base64, anything else → empty text
    if (q === PNG_PATH) {
      pngReads++;
      return json({ type: 'binary', content: pngReads === 1 ? PNG_B64 : PNG_V2_B64 });
    }
    return json({ type: 'text', content: '' });
  }
  if (p === '/oc/session/status') return json({});
  if (p === '/oc/config/providers')
    return json({ providers: [{ id: 'opencode', models: { 'x-preview-f-free': { id: 'x-preview-f-free' } } }] });
  if (p === '/oc/command' || p === '/oc/permission' || p === '/oc/question' || p === '/oc/skill') return json([]);
  if (p === '/api/history/sessions')
    return json([
      { id: SID, title: 'imgthumb render mock', created: 1, updated: 9, message_count: MSGS.length, cost: 0 },
      { id: SID2, title: 'other session mock', created: 2, updated: 8, message_count: MSGS_B.length, cost: 0 },
    ]);
  if (p === `/api/history/session/${SID}/errors`) return json([]);
  if (p === '/oc/event') return route.fulfill({ status: 200, contentType: 'text/event-stream', body: '' });
  return route.fallback();
}
await page.route('**/oc/**', handle);
await page.route('**/api/**', handle);

try {
  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 20000 });
  const item = page.locator('.sidebar button.item', { hasText: 'imgthumb render mock' }).first();
  await item.waitFor({ timeout: 15000 });
  await item.click();

  // 1. thumbnail appears with a decoded data URL
  const thumb = page.locator('#m-msg_a1 .toolcard .imgthumb img').first();
  await thumb.waitFor({ timeout: 8000 });
  const src = await thumb.getAttribute('src');
  check('T', 'thumbnail data:image/png src', src?.startsWith('data:image/png;base64,iVBOR') === true, src?.slice(0, 40));
  check('T', 'first read fetched the file once', pngReads === 1, `fetches: ${pngReads}`);

  // 2. click opens the lightbox
  await thumb.click();
  const lbImg = page.locator('.overlay .frame img');
  await lbImg.waitFor({ timeout: 4000 });
  const lbSrc = await lbImg.getAttribute('src');
  const cap = await page.locator('.overlay .cap').innerText();
  check('T', 'lightbox shows same image', lbSrc === src);
  check('T', 'caption is file path', cap === PNG_PATH, cap);
  await screenshot(page, 'imgthumb-lightbox');

  // 3. Esc closes
  await page.keyboard.press('Escape');
  await page.waitForTimeout(150);
  check('T', 'Esc closes lightbox', (await page.locator('.overlay').count()) === 0);

  // 4+5. no thumbs for missing image / non-image reads
  const cards = page.locator('#m-msg_a1 .toolcard');
  check(
    'T',
    'exactly one thumbnail in the message',
    (await page.locator('#m-msg_a1 .imgthumb').count()) === 1,
    'missing/non-image reads render none',
  );
  console.log('     toolcards:', await cards.count());

  // F. Re-render storm: after the preview cache's 1.5s burst, an unrelated
  // transcript update must not tear the settled thumbnail down and refetch
  // it. Missing frames shift every card below the preview and fight the
  // transcript's stick-to-bottom logic.
  await sleep(1800);
  await page.evaluate(() => {
    window.__thumbWatch = { samples: 0, missing: 0, y: [] };
    window.__thumbTimer = setInterval(() => {
      const w = window.__thumbWatch;
      w.samples++;
      const img = document.querySelector('#m-msg_a1 .imgthumb');
      if (!img) w.missing++;
      else w.y.push(Math.round(img.getBoundingClientRect().y));
    }, 20);
  });
  const beforeY = await page.locator('#m-msg_a1 .toolcard').nth(1).evaluate((el) => el.getBoundingClientRect().y);
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press('Control+p');
    await page.locator('.panel input').fill('timestamps');
    await page.keyboard.press('Enter');
    await sleep(120);
  }
  const watch = await page.evaluate(() => {
    clearInterval(window.__thumbTimer);
    return window.__thumbWatch;
  });
  const afterY = await page.locator('#m-msg_a1 .toolcard').nth(1).evaluate((el) => el.getBoundingClientRect().y);
  check(
    'T',
    're-renders never remove the settled thumbnail',
    watch.missing === 0,
    `${watch.missing}/${watch.samples} missing frames`,
  );
  check('T', 're-renders do not refetch the image', pngReads === 1, `fetches: ${pngReads}`);
  check('T', 'following tool card does not jump', Math.abs(afterY - beforeY) <= 1, `y ${beforeY} → ${afterY}`);

  // 6. leave the session past the burst window and come back — the thumbnail
  // must show the new bytes, not the first screenshot
  const other = page.locator('.sidebar button.item', { hasText: 'other session mock' }).first();
  await other.click();
  await page.locator('#m-msg_b1').first().waitFor({ timeout: 8000 });
  await sleep(1800);
  await page.locator('.sidebar button.item', { hasText: 'imgthumb render mock' }).first().click();
  const thumb2 = page.locator('#m-msg_a1 .toolcard .imgthumb img').first();
  await thumb2.waitFor({ timeout: 8000 });
  const src2 = await thumb2.getAttribute('src');
  check(
    'T',
    're-read of an overwritten image shows the new bytes',
    src2 === `data:image/png;base64,${PNG_V2_B64}`,
    `${pngReads} fetches; src ${src2?.slice(0, 34)} (first was ${src?.slice(0, 34)})`,
  );

  await screenshot(page, 'imgthumb');
} finally {
  try {
    await browser.close();
  } finally {
    await new Promise((r) => server.close(r));
  }
}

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
