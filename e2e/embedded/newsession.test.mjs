// newsession.test.mjs — embedded fake-engine test for the New session modal.
//
// Two contracts, both born from bug reports:
//  1. LAYOUT — the start button shares a row with the path input and the
//     type-ahead list flows BELOW that row in normal document flow, so a long
//     list can never cover the button (it used to be position:absolute and the
//     menu ate the button, click included).
//  2. KEYS — ↵ ALWAYS starts the session with the TYPED value; Tab accepts the
//     highlighted row. (↵ used to accept a highlighted row instead, so getting
//     what you had typed took pressing ↵ twice.)
//
// Port 8190. Run: node e2e/embedded/newsession.test.mjs

import path from 'node:path'
import fs from 'node:fs'
import http from 'node:http'
import { DIST, launchBrowser, screenshot, sleep } from '../helpers/setup.mjs'

const PORT = 8190
const BASE = `http://127.0.0.1:${PORT}`

// A fake directory tree deep enough that the type-ahead list reaches the footer.
const FS = {
  '/workspace': ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'omega', 'theta'],
  '/workspace/alpha': ['src', 'docs', 'test'],
  '/workspace/alpha/src': ['main', 'lib'],
}

// mirrors chatserver.complete_directories: list child dirs of the prefix's dir,
// filtered by the trailing (partial) name.
function completeDirectories(prefix) {
  const dir = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix.slice(0, prefix.lastIndexOf('/'))
  const base = prefix.endsWith('/') ? prefix : dir + '/'
  const stem = base.slice(base.lastIndexOf('/') + 1)
  return (FS[dir] ?? []).filter((k) => k.startsWith(stem)).map((k) => ({ name: k, path: base + k }))
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.ttf': 'font/ttf',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.map': 'application/json', '.txt': 'text/plain',
}

function json(res, obj, code = 200) {
  const b = Buffer.from(JSON.stringify(obj))
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': b.length })
  res.end(b)
}

const server = http.createServer(async (req, res) => {
  const p = (req.path_url ??= req.url.split('?')[0])
  try {
    if (p === '/__state') return json(res, {})
    if (p === '/__ctl') return json(res, { ok: true })

    if (p === '/oc/event') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive',
      })
      res.write(': connected\n\n')
      req.on('close', () => {})
      return
    }

    if (p === '/api/history/sessions') return json(res, [])
    if (p.startsWith('/api/history/session/')) return json(res, [])
    if (p.endsWith('/errors')) {
      if (req.method === 'GET') return json(res, [])
      return json(res, { ok: true })
    }

    // ---- the picker's two routes (must precede the /oc/* catch-all) --------
    if (p === '/oc/workspaces')
      return json(res, { root: '/workspace', chips: [{ name: 'workspace', path: '/workspace' }] })
    if (p === '/oc/fs/dirs')
      return json(res, { items: completeDirectories(new URL(req.url, BASE).searchParams.get('prefix') ?? '') })

    if (p === '/oc/session/status') return json(res, {})
    if (p.startsWith('/oc/session/') && p.endsWith('/message')) return json(res, [])
    if (p.startsWith('/oc/session/')) return json(res, { id: 'ses_newses01', title: 'probe', revert: null })
    if (p === '/oc/session' && req.method === 'POST') return json(res, { id: 'ses_newses01', title: 'New Session', revert: null })
    if (p === '/oc/session' && req.method === 'DELETE') return json(res, { ok: true })
    if (p === '/oc/config/providers')
      return json(res, { providers: [{ id: 'opencode', models: { 'x-free': { id: 'x-free' } } }] })
    if (p === '/oc/path') return json(res, { directory: '/workspace' })
    if (p === '/oc/mcp') return json(res, {})
    if (p.startsWith('/oc/')) return json(res, [])

    const rel = p === '/' ? '/index.html' : p
    const full = fs.realpathSync(path.join(DIST, rel))
    if (!full.startsWith(fs.realpathSync(DIST)) || !fs.statSync(full).isFile())
      return json(res, { error: 'missing' }, 404)
    const b = fs.readFileSync(full)
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(full)] ?? 'application/octet-stream',
      'Content-Length': b.length, 'Cache-Control': 'no-store',
    })
    res.end(b)
  } catch (e) {
    try { json(res, { error: String(e) }, 500) } catch { /* headers sent */ }
  }
})

// ================================ checks ====================================

const results = []
function check(name, pass, note = '') {
  results.push({ name, pass: !!pass, note })
  console.log(`  [${pass ? 'PASS' : 'FAIL'}] ${name}${note ? ` — ${note}` : ''}`)
}

const boxes = (page) =>
  page.evaluate(() => {
    const r = (el) => {
      if (!el) return null
      const b = el.getBoundingClientRect()
      return { x: b.x, y: b.y, w: b.width, h: b.height, bottom: b.bottom, right: b.right }
    }
    const panel = document.querySelector('.panel[role="dialog"]')
    return {
      input: r(document.querySelector('#ws-cwd')),
      go: r(panel?.querySelector('.go')),
      ac: r(document.querySelector('.ac')),
      rows: [...document.querySelectorAll('.acrow')].map(r),
      tabs: document.querySelectorAll('.tabbar .tab').length,
      wsLabels: [...document.querySelectorAll('.tabbar .tab .ws')].map((e) => e.textContent.trim()),
      last: localStorage.getItem('piws.last'),
    }
  })

const openDialog = async (page) => {
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('oc:new-chat')))
  await page.waitForSelector('#ws-cwd', { state: 'visible', timeout: 6000 })
  await page.locator('#ws-cwd').click() // focus inside the panel so ↵/Tab reach it
  await page.waitForFunction(() => document.querySelectorAll('.acrow').length >= 1, null, { timeout: 6000 })
}

// ================================ run =======================================

const pageErrors = []
let browser

try {
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r))
  browser = await launchBrowser()
  try {
    const ctx = await browser.newContext({ viewport: { width: 1000, height: 900 } })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => pageErrors.push(e.message))
    await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded', timeout: 20000 })
    await page.waitForSelector('.sidebar', { timeout: 10000 })
    // the modal seeds its input from localStorage on open — pin it, then reload
    await page.evaluate(() => localStorage.setItem('piws.last', '/workspace/'))
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForSelector('.sidebar', { timeout: 10000 })
    await sleep(400)

    // ---- PASS 1: layout with the type-ahead list open ----------------------
    await openDialog(page)
    let b = await boxes(page)
    check('L0 · type-ahead list is open', b.rows.length === 8, `${b.rows.length} rows`)

    const inputMidY = b.input.y + b.input.h / 2
    const goMidY = b.go.y + b.go.h / 2
    check(
      'L1 · start button sits on the input row, to its right',
      b.go.x >= b.input.right - 1 && Math.abs(inputMidY - goMidY) <= 6,
      `input y=${b.input.y.toFixed(0)} h=${b.input.h.toFixed(0)} | go x=${b.go.x.toFixed(0)} y=${b.go.y.toFixed(0)}`,
    )
    check('L2 · the list starts below the input row', b.ac.y >= b.input.bottom - 1, `ac.y=${b.ac.y.toFixed(0)} input.bottom=${b.input.bottom.toFixed(0)}`)
    check('L3 · the list is at least as wide as the input', b.ac.w >= b.input.w - 1, `ac.w=${b.ac.w.toFixed(0)} input.w=${b.input.w.toFixed(0)}`)
    const hits = b.rows.filter((r) => r.x < b.go.right && r.right > b.go.x && r.y < b.go.bottom && r.bottom > b.go.y)
    check('L4 · no suggestion row overlaps the start button', hits.length === 0, `${hits.length}/${b.rows.length} rows overlap the button box`)
    let clickable = true
    try {
      await page.locator('.panel[role="dialog"] .go').click({ trial: true, timeout: 3000 })
    } catch { clickable = false }
    check('L5 · start button is clickable with the list open', clickable, 'trial click (hit-target test)')
    await screenshot(page, 'newsession-list-open')

    await page.keyboard.press('Escape') // close the list
    await page.waitForFunction(() => document.querySelectorAll('.acrow').length === 0, null, { timeout: 3000 })
    await page.keyboard.press('Escape') // close the dialog
    await page.waitForFunction(() => !document.querySelector('.panel[role="dialog"]'), null, { timeout: 3000 })
    b = await boxes(page)
    check('L6 · esc closes the dialog without opening a tab', b.tabs === 0, `${b.tabs} tabs`)

    // ---- PASS 2: ↵ always submits, with the typed value --------------------
    await openDialog(page)
    await page.keyboard.press('ArrowDown')
    const activeRow = await page.evaluate(() => document.querySelectorAll('.acrow.active').length)
    check('K0 · ArrowDown highlights a row', activeRow === 1, `${activeRow} .acrow.active`)
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => !document.querySelector('.panel[role="dialog"]'), null, { timeout: 3000 }).catch(() => {})
    b = await boxes(page)
    check('K1 · ↵ on a highlighted row STARTS the session', b.tabs === 1, `${b.tabs} tabs, dialog ${b.tabs === 0 ? 'still open' : 'closed'}`)
    check('K2 · ↵ submits the TYPED value, not the highlighted row', b.last === '/workspace/', `piws.last=${JSON.stringify(b.last)}`)
    check('K3 · the new tab carries the typed workspace', b.wsLabels.includes('workspace'), `tab .ws = ${JSON.stringify(b.wsLabels)}`)

    // ---- PASS 3: Tab still accepts the highlighted row ---------------------
    await openDialog(page)
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Tab')
    await sleep(250) // accept() re-runs suggest() for the accepted dir
    const afterTab = await page.locator('#ws-cwd').inputValue()
    const stillOpen = await page.locator('.panel[role="dialog"]').count()
    check('K4 · Tab accepts the row and keeps drilling (dialog stays open)', afterTab === '/workspace/alpha/' && stillOpen === 1, `value=${JSON.stringify(afterTab)} open=${stillOpen}`)
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => !document.querySelector('.panel[role="dialog"]'), null, { timeout: 3000 }).catch(() => {})
    b = await boxes(page)
    check('K5 · ↵ after a Tab accept starts with the accepted path', b.last === '/workspace/alpha/', `piws.last=${JSON.stringify(b.last)}`)

    // ---- PASS 4: a real click on the button, list open ---------------------
    await openDialog(page)
    b = await boxes(page)
    check('K6 · list is open again for the click test', b.rows.length >= 3, `${b.rows.length} rows`)
    let clicked = true
    try {
      await page.locator('.panel[role="dialog"] .go').click({ timeout: 3000 })
    } catch { clicked = false }
    await page.waitForFunction(() => !document.querySelector('.panel[role="dialog"]'), null, { timeout: 3000 }).catch(() => {})
    b = await boxes(page)
    check('K7 · clicking start with the list open closes it and opens a tab', clicked && b.tabs === 3, `clicked=${clicked} tabs=${b.tabs}`)
    await screenshot(page, 'newsession-done')

    check('E · no page errors', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '))
  } finally {
    await browser.close()
  }
} finally {
  await new Promise((r) => server.close(r))
}

// =============================== summary ====================================

console.log('\n================ SUMMARY ================')
let fails = 0
for (const r of results) {
  console.log(`  [${r.pass ? 'PASS' : 'FAIL'}] ${r.name}${r.note ? ` — ${r.note}` : ''}`)
  if (!r.pass) fails++
}
if (pageErrors.length) {
  console.log('\npage errors observed:')
  for (const e of [...new Set(pageErrors)].slice(0, 5)) console.log('  •', e.slice(0, 220))
}
console.log('\nChecks:', results.length, '| failed:', fails)
process.exitCode = fails ? 1 : 0
