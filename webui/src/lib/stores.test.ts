import { test } from 'node:test'
import assert from 'node:assert/strict'
import { get } from 'svelte/store'
import { registerHooks } from 'node:module'

// stores.ts (like most of the webui's lib) imports its siblings extensionless
// ('./api') — Vite resolves that, Node's type stripping does not. The hook is
// registered BEFORE the dynamic import below; a static import would resolve
// before the hook body ever ran.
registerHooks({
  resolve(specifier: string, context: any, nextResolve: any) {
    try {
      return nextResolve(specifier, context)
    } catch (err) {
      if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) {
        return nextResolve(`${specifier}.ts`, context)
      }
      throw err
    }
  },
})
// Node has no localStorage; stores.ts tolerates that (try/catch everywhere),
// but the width persistence needs one BEFORE the import — the module reads it
// at init.
const mem = new Map<string, string>()
;(globalThis as any).localStorage = {
  getItem: (k: string) => (mem.has(k) ? mem.get(k)! : null),
  setItem: (k: string, v: string) => void mem.set(k, String(v)),
  removeItem: (k: string) => void mem.delete(k),
}
const {
  drawer,
  tabs,
  infoOpen,
  openDrawer,
  closeDrawer,
  toggleDrawer,
  toggleDrawerLast,
  toggleInfo,
  clampDrawerWidth,
  setDrawerWidth,
  saveDrawerWidth,
  storedDrawerWidth,
  metricsFromMessages,
  compactionStates,
  clearCompactionState,
  syncCompactionFromStatus,
  extractVariants,
  variantValidFor,
  sessionVariant,
  setSessionVariant,
  selectedModel,
  sessionDefault,
  seedSessionDefault,
  syncSessionDefault,
  rekeySessionDefault,
  effectiveSessionModel,
  setSessionModel,
  setSessionSynced,
  openModelPicker,
  modelPickerOpen,
  isPendingTab,
  ensureDefaultModel,
} = await import('./stores.ts')

// The drawer and Info share the right edge (one at a time), so opening the
// drawer hides Info — but it must give the space BACK. The latch lives in
// stores.ts: `infoSuppressed` means "the drawer closed Info", not "Info was
// closed", and an explicit Info toggle clears it outright.
test('closing the drawer gives Info back when the drawer took it', () => {
  infoOpen.set(true)
  openDrawer('files')
  assert.equal(get(infoOpen), false, 'opening the drawer hides Info')
  closeDrawer()
  assert.equal(get(drawer).open, false)
  assert.equal(get(infoOpen), true, 'closing it gives Info back')
})

test('no Info is resurrected when none was showing', () => {
  infoOpen.set(false)
  toggleDrawerLast() // open
  assert.equal(get(drawer).open, true)
  toggleDrawerLast() // close
  assert.equal(get(infoOpen), false, 'it stays closed')
})

test('the latch survives a tab switch while the drawer is open', () => {
  infoOpen.set(true)
  openDrawer('files')
  toggleDrawer('changes') // stays open, changes tab
  assert.equal(get(drawer).tab, 'changes')
  assert.equal(get(drawer).open, true)
  closeDrawer()
  assert.equal(get(infoOpen), true, 'the tab switch must not consume the latch')
})

test('an explicit Info toggle supersedes the restore', () => {
  infoOpen.set(true)
  openDrawer('files') // suppresses, latch set
  toggleInfo() // user takes the space back by hand
  assert.equal(get(infoOpen), true)
  assert.equal(get(drawer).open, false, 'opening Info closes the drawer')
  toggleInfo() // and closes Info again by hand
  closeDrawer() // drawer already closed — nothing to give back
  assert.equal(get(infoOpen), false, 'no resurrection after an explicit close')
})

// ---- resizable drawer ------------------------------------------------------
// The clamp is the whole policy; the drag action is DOM glue around it. The
// 0.28 transcript floor is the SAME number fsbox-check asserts on the rendered
// layout (main.clientWidth >= viewport * 0.28) — the test pins that they have
// not drifted apart.
test('clampDrawerWidth holds the 340px floor and the transcript share', async () => {
  const { TRANSCRIPT_FLOOR } = await import('./stores.ts')
  assert.equal(TRANSCRIPT_FLOOR, 0.28, 'fsbox-check asserts exactly this floor on the rendered layout')

  // below the floor: 340 wins (matches .diffwrap's min-width)
  assert.equal(clampDrawerWidth(100, 1000, 1280), 340)
  // above the ceiling: the transcript keeps 28% of the viewport
  const max = clampDrawerWidth(10000, 1000, 1280)
  assert.equal(max, 1000 - Math.ceil(1280 * 0.28))
  assert.equal(1000 - max >= 1280 * 0.28, true, 'main keeps its share')
  // a sane value passes through untouched
  assert.equal(clampDrawerWidth(520, 1000, 1280), 520)
  // tiny window: the min wins over a ceiling that fell below it
  assert.equal(clampDrawerWidth(500, 400, 500), 340)
})

test('the drawer width survives a reload and garbage does not', () => {
  setDrawerWidth(520)
  saveDrawerWidth()
  assert.equal(storedDrawerWidth(), 520)
  mem.set('opencode.drawer.width', 'wide')
  assert.equal(storedDrawerWidth(), null, 'non-numeric is not a width')
  mem.set('opencode.drawer.width', '-20')
  assert.equal(storedDrawerWidth(), null, 'negative is not a width')
  mem.set('opencode.drawer.width', '0')
  assert.equal(storedDrawerWidth(), null, 'zero is not a width')
  // valid again, and it also feeds the live store
  setDrawerWidth(400)
  saveDrawerWidth()
  assert.equal(storedDrawerWidth(), 400)
})

// A re-open (sidebar row click, boot restore, openHistory → openLive chains)
// must never blank a loaded transcript: callers pass `messages: []` as
// "nothing known yet" and refill right after — but when the refill fails
// (engine blip, slow fetch) the tab used to stay EMPTY. See the
// reopen-clobber.test.mjs e2e regression for the full wiring.
test('re-opening a tab with an empty message list keeps the loaded transcript', () => {
  tabs.open({ id: 'ses_keep', title: 't', messages: [{ info: { id: 'm1' }, parts: [] }, { info: { id: 'm2' }, parts: [] }], live: true })
  tabs.open({ id: 'ses_keep', title: 't', messages: [], live: true })
  const t = get(tabs).find((x) => x.id === 'ses_keep')
  assert.deepEqual(
    t.messages.map((m: any) => m.info.id),
    ['m1', 'm2'],
    'the empty re-open list is a placeholder, not a snapshot',
  )
})

test('re-opening a tab with a real snapshot replaces the loaded window', () => {
  tabs.open({ id: 'ses_swap', title: 't', messages: [{ info: { id: 'm1' }, parts: [] }], live: true })
  tabs.open({ id: 'ses_swap', title: 't', messages: [{ info: { id: 'm9' }, parts: [] }], live: true })
  const t = get(tabs).find((x) => x.id === 'ses_swap')
  assert.deepEqual(t.messages.map((m: any) => m.info.id), ['m9'], 'a non-empty snapshot still wins')
})

// ---- the activity clock on the refetch path --------------------------------
// `sessionMetrics[sid].updated` had exactly ONE writer: a `session.updated` SSE
// frame. pi-web gates those frames on a projection signature that deliberately
// EXCLUDES time.updated, so a session whose turn ended without one (abort, a
// failed compaction, a dropped stream) kept its row timestamp pinned, and the
// transcript refetch — the one payload that always lands — had no clock to
// overwrite it with. metricsFromMessages must supply it.
test('metricsFromMessages carries the newest user/assistant stamp as updated', () => {
  const msgs = [
    { info: { id: 'u1', role: 'user', time: { created: 5_000 } } },
    { info: { id: 'a1', role: 'assistant', time: { created: 9_000 }, tokens: { output: 3 } } },
  ]
  assert.equal(metricsFromMessages(msgs, true).updated, 9_000)
})

test('metricsFromMessages ignores non-conversation roles for the clock', () => {
  const msgs = [
    { info: { id: 'a1', role: 'assistant', time: { created: 9_000 } } },
    { info: { id: 't1', role: 'tool', time: { created: 500_000 } } },
  ]
  assert.equal(metricsFromMessages(msgs, true).updated, 9_000)
})

test('a PARTIAL page emits no updated (it can only under-report the clock)', () => {
  const msgs = [{ info: { id: 'a1', role: 'assistant', time: { created: 9_000 } } }]
  assert.equal('updated' in metricsFromMessages(msgs, false), false)
  assert.equal('updated' in metricsFromMessages([], true), false)
})

// ---- a dismissed compaction alert must stay dismissed ----------------------
// The bridge's `entry.compaction` is STICKY on purpose (pi writes no transcript
// entry for a failed/cancelled summary, so that poll record is the only thing
// that survives), and syncCompactionFromStatus re-derives the box from it on
// every status poll. So the × cannot just delete the store entry — the next
// poll is contractually obliged to put it back (pi-web
// test/compaction-dismiss-check.mjs).
const CMP_SID = 'ses_cmp_dismiss'
const cmpOpen = () =>
  tabs.open({ id: CMP_SID, title: 't', cwd: '/tmp', messages: [], parts: new Map(), live: true })
const cmpPoll = (rec: any) => ({ [CMP_SID]: { type: 'idle', compaction: rec } })
const cmpBox = () => get(compactionStates)[CMP_SID]

test('dismissing a compaction alert survives the next status poll', () => {
  cmpOpen()
  const rec = { state: 'cancelled', reason: null, at: 1_700_000_000_000 }
  syncCompactionFromStatus(cmpPoll(rec))
  assert.equal(cmpBox()?.state, 'cancelled', 'the cancelled record seeds the box')
  clearCompactionState(CMP_SID)
  assert.equal(cmpBox(), undefined, 'the × clears it')
  // the 10s watchdog tick, the sidebar poll, and catchUp() on stream re-open
  for (let i = 0; i < 3; i++) syncCompactionFromStatus(cmpPoll(rec))
  assert.equal(cmpBox(), undefined, 'the SAME record does not put it back')
})

test('a dismissal is per-record: a newer compaction failure alerts again', () => {
  cmpOpen()
  const at = 1_700_000_000_000
  syncCompactionFromStatus(cmpPoll({ state: 'failed', reason: 'boom', at }))
  clearCompactionState(CMP_SID)
  syncCompactionFromStatus(cmpPoll({ state: 'failed', reason: 'boom', at: at + 60_000 }))
  assert.equal(cmpBox()?.state, 'failed', 'a new compaction, same failure text, still alerts')
})

test('the dismissal is persisted, so a reload does not resurrect the alert', () => {
  cmpOpen()
  const rec = { state: 'rejected', reason: 'too small', at: 1_700_000_300_000 }
  syncCompactionFromStatus(cmpPoll(rec))
  clearCompactionState(CMP_SID)
  // some localStorage entry must carry the dismissal (sid + that record's `at`),
  // which is what a fresh page load re-reads instead of re-showing the box
  const carried = [...mem.values()].some((v) => v.includes(CMP_SID) && v.includes('1700000300000'))
  assert.ok(carried, 'the dismissal (session + record `at`) is written to localStorage')
})

// ---- the sidebar row's two live halves -------------------------------------
// The row shows fresh INPUT + generated OUT (lib/gentokens.ts sessTok), so the
// overlay must carry BOTH sums and both must stay `complete`-gated: a truncated
// page would under-count and clobber the snapshot the row fell back to.
test('metricsFromMessages sums generated AND fresh input over every assistant message', () => {
  const msgs = [
    // user-message usage never counts — the engine bills whole STEPS
    { info: { id: 'u1', role: 'user', tokens: { input: 777, output: 999 } } },
    { info: { id: 'a1', role: 'assistant', tokens: { input: 1000, output: 120, reasoning: 30, cache: { read: 9000, write: 11 } } } },
    { info: { id: 'a2', role: 'assistant', tokens: { input: 500, output: 80 } } },
  ]
  const m = metricsFromMessages(msgs, true)
  assert.equal(m.generated, 230, 'output + reasoning over both steps')
  assert.equal(m.prompt, 1511, 'input + cache.write; cache.read excluded')
})

test('a PARTIAL page emits neither token sum', () => {
  const msgs = [{ info: { id: 'a1', role: 'assistant', tokens: { input: 1000, output: 120 } } }]
  assert.equal('generated' in metricsFromMessages(msgs, false), false)
  assert.equal('prompt' in metricsFromMessages(msgs, false), false)
})

// ---- thinking levels (model "variants") ------------------------------------
// The composer's thinking picker is keyed by `provider/model`, so the map, the
// cross-model validity check and the store's "explicit default" tombstone are
// the whole contract; the component is DOM glue around them.
test('extractVariants keeps thinking levels, drops disabled ones, keeps descriptions', () => {
  const map = extractVariants([
    {
      id: 'acme',
      models: {
        'r1': { variants: { low: { label: 'Low' }, high: {}, off: { disabled: true } } },
        'plain': {},
        'all-off': { variants: { off: { disabled: true } } },
        'r2': { variants: { high: { description: ' deepest ' } } },
        // what the opencode engine actually ships: a `default` entry of the ladder
        'r3': { variants: { default: {}, low: { default: true } } },
      },
    },
  ] as any)
  assert.deepEqual(Object.keys(map), ['acme/r1', 'acme/r2', 'acme/r3'], 'only models with a usable level appear')
  assert.deepEqual(
    map['acme/r1'],
    [{ id: 'low', label: 'Low' }, { id: 'high', label: 'high' }],
    'disabled dropped; a level without a label falls back to its id',
  )
  assert.deepEqual(map['acme/r2'], [{ id: 'high', label: 'high', description: ' deepest ' }])
  assert.deepEqual(
    map['acme/r3'],
    [{ id: 'default', label: 'default', isDefault: true }, { id: 'low', label: 'low', isDefault: true }],
    'the id `default` and a record marked default:true are both the default ENTRY (no synthetic row)',
  )
})

test('variantValidFor lets a level survive only when the new model offers it', () => {
  const map = { 'a/m1': [{ id: 'high', label: 'high' }] }
  assert.equal(variantValidFor(map, 'a/m1', 'high'), true)
  assert.equal(variantValidFor(map, 'a/m2', 'high'), false, 'the new model never offered high')
  assert.equal(variantValidFor(map, 'a/m2', undefined), true, 'nothing to carry over')
  assert.equal(variantValidFor(map, 'a/m2', ''), true, 'an explicit default is model-independent')
})

// ---- per-session model default -------------------------------------------
// `selectedModel` is the default for NEW tabs, not the live model of tabs that
// are already open. Each tab snapshots it on open; without that snapshot a
// pick in any tab rewrote the global and silently switched every other tab
// whose engine had no model of its own (see model-leak.test.mjs).
const MODEL_A = { providerID: 'p', modelID: 'a' }
const MODEL_B = { providerID: 'p', modelID: 'b' }
const MODEL_C = { providerID: 'p', modelID: 'c' }

test('a session default does not follow later changes to the global picker', () => {
  selectedModel.save(MODEL_A)
  seedSessionDefault('ses_default_stable', MODEL_A)
  assert.equal(effectiveSessionModel('ses_default_stable', MODEL_B)?.modelID, 'a')

  selectedModel.save(MODEL_B) // a pick in some OTHER tab
  assert.equal(effectiveSessionModel('ses_default_stable', MODEL_B)?.modelID, 'a', 'the old tab keeps its model')
  // A tab with no snapshot still uses the old live-global behaviour.
  assert.equal(effectiveSessionModel('ses_default_unseeded', MODEL_B)?.modelID, 'b')
})

test('model precedence is local pick > engine model > session default > global', () => {
  seedSessionDefault('ses_default_order', MODEL_A)
  assert.equal(effectiveSessionModel('ses_default_order', MODEL_B)?.modelID, 'a')

  setSessionSynced('ses_default_order', MODEL_B)
  assert.equal(effectiveSessionModel('ses_default_order', MODEL_C)?.modelID, 'b', 'engine model wins over the snapshot')

  setSessionModel('ses_default_order', MODEL_C)
  assert.equal(effectiveSessionModel('ses_default_order', MODEL_B)?.modelID, 'c', 'explicit local pick wins')

  setSessionModel('ses_default_order', undefined)
  assert.equal(effectiveSessionModel('ses_default_order', MODEL_B)?.modelID, 'b')
  setSessionSynced('ses_default_order', undefined)
  assert.equal(effectiveSessionModel('ses_default_order', MODEL_B)?.modelID, 'a', 'snapshot is the last fallback')
})

test('a pending tab default follows it to the real session and survives reload', () => {
  seedSessionDefault('pending_default_rekey', MODEL_A)
  rekeySessionDefault('pending_default_rekey', 'ses_default_rekeyed')
  assert.equal(sessionDefault('pending_default_rekey'), undefined)
  assert.equal(sessionDefault('ses_default_rekeyed')?.modelID, 'a')
  assert.equal(mem.get('opencode.sessionDefaults')?.includes('ses_default_rekeyed'), true, 'persisted, not just in memory')

  syncSessionDefault('ses_default_rekeyed', MODEL_C)
  assert.equal(sessionDefault('ses_default_rekeyed')?.modelID, 'c', 'an engine-reported model becomes the snapshot')
})

test('the first known default seeds already-open tabs, later picks do not', () => {
  selectedModel.save(null)
  tabs.open({ id: 'ses_default_first', title: 't', messages: [], live: true })
  ensureDefaultModel([{ id: 'p', models: { first: { id: 'first' } } }] as any)
  assert.equal(get(selectedModel)?.modelID, 'first')
  assert.equal(sessionDefault('ses_default_first')?.modelID, 'first', 'initial default applies to open tabs')

  selectedModel.save(MODEL_B) // explicit pick elsewhere
  assert.equal(sessionDefault('ses_default_first')?.modelID, 'first', 'only the FIRST default seeds them')
})

test('the thinking store distinguishes a clear from never having picked', () => {
  setSessionVariant('ses_think_a', 'high')
  assert.equal(sessionVariant('ses_think_a'), 'high')
  // '' is NOT nullish, so `sessionVariant(sid) ?? model.variant` stops on it:
  // that is how an explicit "model default" beats a variant on the model ref.
  setSessionVariant('ses_think_a', '')
  assert.equal(sessionVariant('ses_think_a'), '')
  assert.equal('' ?? 'high', '')
  // undefined drops the key entirely — no override at all (rekey/copy semantics)
  setSessionVariant('ses_think_b', 'low')
  setSessionVariant('ses_think_b', undefined)
  assert.equal(sessionVariant('ses_think_b'), undefined)
})

// The ctrl+x m chord is a PULSE aimed at ONE pane, not a latch. Every open tab
// renders a pane and therefore subscribes a ComposerModelPicker; a latched
// `true` (or an unscoped consumer) opened all of them, and since each picker
// also owns a window capture-phase keydown listener, one Enter committed the
// pick to every open session — the "model changed on the session I had open
// before, not the new one" bug. The picker's scoping to tabs.getActive() is
// pinned in e2e/embedded/model-chord.test.mjs; this pins the store contract it
// depends on: exactly one true, and nothing left for a late subscriber.
test('openModelPicker pulses once and leaves nothing to latch', () => {
  const seen: boolean[] = []
  const un = modelPickerOpen.subscribe((v) => seen.push(v))
  openModelPicker()
  assert.deepEqual(seen, [false, true, false], 'one pulse, then cleared')
  const late: boolean[] = []
  const un2 = modelPickerOpen.subscribe((v) => late.push(v))
  assert.deepEqual(late, [false], 'a pane mounted after the chord does not open late')
  un()
  un2()
  assert.equal(isPendingTab('pending-ab12cd34'), true, 'pending tabs are not engine sessions')
  assert.equal(isPendingTab('ses_ab12cd34'), false)
  assert.equal(isPendingTab(''), false, 'empty is not pending, it is just no session')
})
