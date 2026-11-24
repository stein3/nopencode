<script lang="ts">
  import { onMount, afterUpdate } from 'svelte'
  import { tabs, showThinking, showTimestamps, toast, type Tab, pendingQuestions, type PendingQuestion, lightbox, engineRetries, clearEngineRetry, engineMetrics, compactionStates, clearCompactionState, type EngineMetrics } from '../lib/stores'
  import { oc, hist, isSessionBusy, type OcMessage } from '../lib/api'
  import { refetchNow } from '../lib/sse'
  import { md } from '../lib/markdown'
  import { isImagePath, imageDataUrl } from '../lib/images'
  import { extLabel, isImageMime } from '../lib/attachments'
  import { isAborted, roleLabel, taskNoticeOf, copyText } from '../lib/util'
  import { codeCopy } from '../lib/codeCopy'
  import { outFirstLine, outLineCount, previewLine, toolOutputOf, outputPlaceholder } from '../lib/outpreview'
  import { genTally } from '../lib/gentokens'
  import {
    estChars, estTokens, fmtTok, toolTokTip, userTokTip,
    TOOL_TOK_MIN, TOOL_TOK_BIG,
  } from '../lib/intokens'
  import { retryState, cancelRetry, nextPayloadKind } from '../lib/retries'
  import ModelSelect from './ModelSelect.svelte'
  import QuestionPicker from './QuestionPicker.svelte'

  export let tab: Tab
  // App wires this to a full-history backfill; only called while tab.partial
  export let onLoadOlder: () => Promise<unknown> = async () => {}
  // fired after a successful revert with the reverted message's text so the
  // composer can offer it back as an editable draft
  export let onReverted: (text: string) => void = () => {}

  let scroller: HTMLElement
  let feed: HTMLElement

  const renderCache = new Map<string, string>()

  // name → description for labeling `skill` tool calls; loaded once per mount
  let skillsIndex: Record<string, string> = {}

  // Streaming throttle: while a part is actively growing, serve the last
  // rendered HTML for up to ~120ms instead of re-parsing the whole
  // accumulated text on every delta (marked+DOMPurify+hljs over N chars × N
  // deltas is quadratic). live=false bypasses this entirely, so the final,
  // full-quality render (real hljs colors) always lands when the turn
  // finishes.
  const streamThrottle = new Map<string, { len: number; html: string; at: number }>()
  const STREAM_THROTTLE_MS = 120
  // A stale serve inside the window MUST guarantee a later render: if the
  // burst's final delta is the last store change (quiet runner / test fakes,
  // vs prod's continuous deltas + part.updated snapshots), nothing else
  // re-invokes the template and the old HTML sticks until an unrelated tab
  // patch — the "streamed text missing until I click" failure. One pending
  // timer bumps a counter the live {@html} expressions carry as an argument.
  let throttleTick = 0
  let throttleTimer: ReturnType<typeof setTimeout> | undefined
  function scheduleThrottleRefresh(remaining: number) {
    if (throttleTimer !== undefined) return
    throttleTimer = setTimeout(() => {
      throttleTimer = undefined
      throttleTick++
    }, Math.max(remaining, 0))
  }

  // headings=false: user-role text renders heading lines literally (they
  // paste console/code where `#` is a comment — see keepHeadings in
  // markdown.ts). Role is immutable per part, so the id+length cache keys
  // below can't mix modes for one key.
  function html(part: any, live?: boolean, _throttleTick?: number, headings = true): string {
    if (part.type !== 'text' && part.type !== 'reasoning') return ''
    const id = String(part.id ?? 'x')
    const text = part.text ?? ''
    // length in key so streaming appends invalidate the cached render
    const key = `${id}:${text.length}`
    if (live) {
      const th = streamThrottle.get(id)
      // unchanged since the last live render (completed sibling part of the
      // streaming message) → serve as-is; deltas are append-only, so equal
      // length means equal text
      if (th && text.length === th.len) return th.html
      // grew inside the throttle window → keep the stale HTML, but schedule
      // the fresh parse for when the window expires (see throttleTick)
      if (th && text.length > th.len && Date.now() - th.at < STREAM_THROTTLE_MS) {
        scheduleThrottleRefresh(STREAM_THROTTLE_MS - (Date.now() - th.at))
        return th.html
      }
      // live renders go into streamThrottle ONLY: they may contain the cheap
      // plaintext-fallback fences, so they must never satisfy a later
      // final-quality renderCache lookup at the same length
      const safe = md(text, true, headings)
      streamThrottle.set(id, { len: text.length, html: safe, at: Date.now() })
      return safe
    }
    // part stopped streaming → its throttle entry is dead weight
    streamThrottle.delete(id)
    const hit = renderCache.get(key)
    if (hit) return hit
    // final render: full-quality parse (real hljs colors), cached for reloads
    const safe = md(text, false, headings)
    if (renderCache.size > 400) renderCache.clear()
    renderCache.set(key, safe)
    return safe
  }

  // The engine only marks a revert point; messages are pruned on the next
  // prompt. Mirror the official clients and cut the view at the boundary now.
  function applyRevert(msgs: OcMessage[], r: Tab['revert']): OcMessage[] {
    if (!r?.messageID) return msgs
    const i = msgs.findIndex((m) => m.id === r.messageID)
    if (i < 0) return msgs
    if (!r.partID) return msgs.slice(0, i)
    const m = msgs[i]
    const parts = m.parts ?? []
    const pi = parts.findIndex((p) => p.id === r.partID)
    return [...msgs.slice(0, i), { ...m, parts: pi < 0 ? parts : parts.slice(0, pi) }]
  }

  $: msgs = applyRevert(tab.messages, tab.revert).filter(
    // errored assistant messages can have zero renderable parts (provider died
    // before anything streamed) — keep them so their inline tile shows;
    // file parts are composer attachments — attachment-only user messages
    // must still appear
    (m) =>
      !!m.error ||
      m.parts?.some(
        (p) => p.type === 'text' || p.type === 'tool' || p.type === 'reasoning' || p.type === 'file' || p.type === 'compaction',
      ),
  )
  $: lastMsg = msgs.at(-1)

  // User messages still awaiting their assistant turn. The engine runs
  // queued prompts strictly in order, so every user message after the last
  // assistant message is pending: its head is the one being processed (the
  // thinking/streaming UI already says so), the rest are queued.
  $: queuedIds = deriveQueued(msgs, tab.busy)
  function deriveQueued(list: OcMessage[], busy?: boolean): Set<string> {
    const out = new Set<string>()
    if (!busy) return out
    let lastAssistant = -1
    list.forEach((m, i) => {
      if (m.role === 'assistant') lastAssistant = i
    })
    let seenHead = false
    for (let i = lastAssistant + 1; i < list.length; i++) {
      if (list[i].role !== 'user') continue
      // engine-injected subagent task results aren't pending prompts — never
      // badge them "queued" and don't let them consume the head slot
      if (taskNoticeOf(list[i])) continue
      if (!seenHead) seenHead = true
      else out.add(list[i].id)
    }
    return out
  }
  // The newest reasoning part of the running turn: auto-expanded while it
  // streams, pinned to its bottom, collapsed once the turn finishes. (The old
  // `p.id === <boolean>` comparison could never match, so live blocks never
  // opened on their own.)
  $: liveReasoningId = tab.busy
    ? (lastMsg?.parts ?? []).filter((p) => p.type === 'reasoning').at(-1)?.id
    : undefined
  let liveThinkEl: HTMLElement
  let thinkStuck = true

  function onThinkScroll() {
    if (!liveThinkEl) return
    thinkStuck = nearBottom(liveThinkEl, 24)
  }

  // ---- stick-to-bottom ----------------------------------------------------
  // Follow new content (streaming text, thinking blocks, tool cards, images)
  // while the reader is at the bottom; stop as soon as they scroll up to read
  // back, resume when they return. A ResizeObserver on the feed catches every
  // height change — delta appends don't change part counts, so a message-level
  // trigger alone would miss most of the stream.
  //
  // Inactive panes are display:none: their observer goes quiet (box stays
  // 0×0), and on re-show the browser restores an old scrollTop onto the now-
  // taller content, firing a synthetic scroll that would clear `stuck` before
  // follow()'s rAF gets to run (rAF callbacks run after scroll-event dispatch).
  // Guarded three ways: activation re-pins, scrolls from hidden state are
  // ignored, and only real upward movement (>2px in onScroll — covers wheel,
  // touch, scrollbar drag, autoscroll, keys) unsticks.
  // Re-sticking additionally requires DOWNWARD progress (#7): a wheel notch
  // travels ~100px, inside the old 120px positional slop, so the scroll event
  // trailing a wheel-up re-declared "at bottom" and the next RO tick yanked
  // the reader back mid-gesture.
  export let active = false
  // Pane dormancy (App keeps only recent panes rendered): skip the message-row
  // each-block entirely. Data lives on the Tab in the stores, so clearing this
  // renders the full view synchronously from memory; activation force-pins to
  // bottom, so no scroll position needs preserving across dormancy.
  export let dormant = false
  let stuck = true
  let wasActive = true // don't fight openHistory anchor scrolling on mount

  // Tight slop: genuine returns to the bottom end clamped at distance 0, so
  // anything more than a couple of pixels shy is a reader parked to read.
  function nearBottom(el: HTMLElement, slop = 24): boolean {
    return el.scrollHeight - el.scrollTop - el.clientHeight < slop
  }

  $: {
    if (active && !wasActive) {
      stuck = true
      follow(true) // force past any restore-scroll that lands after us
    }
    wasActive = active
  }

  // Anchor jumps (e.g. search hits into backfilled history): the node may
  // appear several ticks after tab.jumpTo is set, and follow()-snapping must
  // stand down once we're parked on it — otherwise RO callbacks yank us back
  // to the bottom while rows are still inserting.
  $: if (tab.jumpTo && document.getElementById(`m-${tab.jumpTo}`)) {
    stuck = false
    document.getElementById(`m-${tab.jumpTo}`)?.scrollIntoView({ block: 'start' })
    tabs.patch(tab.id, { jumpTo: undefined })
  }

  let lastTop = 0
  // A follow() write's scroll event dispatches on the NEXT frame and looks
  // exactly like a user scroll down to the bottom — it must not re-arm the
  // pin (issue #7). The flag is set only when a write actually moves
  // scrollTop and is consumed by the first scroll dispatch after it. It must
  // NEVER be reset at follow() call time: a follow() called between a write
  // and its dispatch (RO fires every growth flush) used to clear the old
  // followRan flag that way, so the write's own event re-armed the pin right
  // after a wheel-up and yanked the reader back to the bottom.
  let suppressRearm = false
  // e2e diagnostics: scrollstick reads pin state off the DOM
  $: if (scroller) scroller.dataset.stuck = String(stuck)
  function onScroll() {
    // offsetParent is null under display:none — restore/clamp noise, not user.
    // Keep lastTop in sync anyway: a stale baseline would read the first
    // scroll after re-show as "up" and kill the pin right after activation.
    if (!scroller || !scroller.offsetParent) {
      lastTop = scroller?.scrollTop ?? 0
      return
    }
    const goingUp = scroller.scrollTop < lastTop
    const upBy = lastTop - scroller.scrollTop
    lastTop = scroller.scrollTop
    // ANY real upward scroll is the user reading back — kill the pin. The old
    // wheel/touch/key handlers alone miss scrollbar drags, middle-click
    // autoscroll and every other non-wheel input: `stuck` stayed true and the
    // next ResizeObserver tick yanked the reader back to the bottom
    // mid-gesture (flicker while dragging, snap-back on release).
    // !nearBottom is load-bearing: a browser SHRINK CLAMP (live message gets
    // shorter mid-stream — part.updated snapshot behind local deltas, fence
    // cap flip, {@html} image swap) also fires an upward scroll event, but it
    // always lands AT the new bottom. Unstick on those killed auto-follow for
    // the rest of the turn (re-arm needs a downward scroll the user never
    // sends). A genuine scroll-up leaves the bottom corner; a clamp doesn't.
    if (goingUp && upBy > 2 && !nearBottom(scroller)) {
      stuck = false
    }
    // The scroll event trailing a follow() write looks exactly like a user
    // scroll to the bottom and must not re-arm the pin (#7): consume the flag
    // that write set. It is set only on an actual scrollTop change and
    // consumed by the FIRST dispatch after it — never reset at follow() call
    // time, because a growth-driven follow() between write and dispatch used
    // to clear the old followRan flag and let the write's own event re-arm
    // right after a wheel-up (the yank-back this whole file exists for).
    else if (suppressRearm) suppressRearm = false
    // Positional re-arm, kept for scrollbar drags alone — a drag carries no
    // input event to hang intent on. Wheel/touch/keys go through rearmSoon()
    // below, which is an exact clamp test; this positional read still races
    // growth when scroll events dispatch late under jank (known residual).
    else if (!goingUp && nearBottom(scroller)) stuck = true
    // Backfill in flight: keep the anchor live. afterUpdate restores
    // scrollTop = scrollHeight - anchorFromBottom, which discards any scroll
    // the user did during the await and teleports them back to the frozen
    // position. Re-basing on every scroll event makes the restore preserve
    // their real position shifted by exactly the prepended height.
    if (anchoring) anchorFromBottom = scroller.scrollHeight - scroller.scrollTop
    void maybeLoadOlder()
  }


  // Input-driven re-arm: scrolling DOWN (wheel / touch / arrow+page keys) is
  // the user's intent to reach the bottom. Checked one frame later (after the
  // browser applies the scroll) rather than from the scroll event — under
  // main-thread jank scroll events dispatch 20-90ms late, by which time
  // streaming growth has already pushed the view past a tight positional
  // corner and the re-arm silently missed (S5: "wheels reached the bottom but
  // the pin never came back"). Only DOWN input reaches here, so wheel-UP can
  // never re-arm (issue #7) — the check itself is an exact clamp test, see cap.
  function rearmSoon() {
    if (!scroller) return
    // bottom as of the input; the input's own scroll happens after this
    // handler, so "scrollTop still at the old cap next frame" proves the
    // scroll CLAMPED at the bottom — exact, unlike a slop guess, and immune
    // to growth that lands in between (it raises the cap, not scrollTop).
    const cap = scroller.scrollHeight - scroller.clientHeight
    requestAnimationFrame(() => {
      if (scroller?.offsetParent && scroller.scrollTop >= cap - 2) stuck = true
    })
  }

  function onWheel(e: WheelEvent) {
    if (e.deltaY < 0) stuck = false
    else if (e.deltaY > 0) rearmSoon()
  }

  let touchY = 0
  function onTouchStart(e: TouchEvent) {
    touchY = e.touches[0]?.clientY ?? 0
  }
  function onTouchMove(e: TouchEvent) {
    const y = e.touches[0]?.clientY ?? 0
    if (y > touchY + 6) stuck = false // downward drag = scrolling up = reading back
    else if (y < touchY - 6) rearmSoon() // finger up = scrolling down toward the corner
    touchY = y
  }

  function onKey(e: KeyboardEvent) {
    // reading keys act on the transcript unless typed into a field
    const t = e.target as HTMLElement | null
    if (t?.closest?.('input, textarea, select') || t?.isContentEditable) return
    if (!active || dormant) return // hidden/kept panes must not react
    if (e.key === 'Home') {
      e.preventDefault()
      stuck = false // else RO/follow yanks back to bottom
      if (tab.jumpTo) tabs.patch(tab.id, { jumpTo: undefined }) // cancel pending anchor jump
      if (scroller) scroller.scrollTop = 0
    } else if (e.key === 'End') {
      e.preventDefault()
      stuck = true // stay pinned for streaming after the jump
      if (tab.jumpTo) tabs.patch(tab.id, { jumpTo: undefined })
      follow(true)
    } else if (e.key === 'ArrowUp' || e.key === 'PageUp') {
      stuck = false
    } else if (e.key === 'ArrowDown' || e.key === 'PageDown') {
      rearmSoon()
    }
  }

  let forceQueued = false
  function follow(force = false) {
    if ((!stuck && !force) || !scroller) return
    const apply = () => {
      if (!scroller?.offsetParent) return
      if (tab.jumpTo) return // an anchor jump owns scrolling until it parks
      if (!stuck && !force) return // wheel-up landed between schedule and run
      const before = scroller.scrollTop
      scroller.scrollTop = scroller.scrollHeight
      // Re-baseline: the next scroll dispatch must compare against where WE
      // put the view, not the pre-clamp position. Otherwise a shrink clamp
      // followed by fast growth reads as a user scroll-up (!nearBottom)
      // and unsticks auto-follow for the rest of the turn.
      lastTop = scroller.scrollTop
      if (scroller.scrollTop !== before) suppressRearm = true
    }
    if (force) {
      // activation / End: land after any browser restore-scroll (rAF, coalesced)
      if (forceQueued) return
      forceQueued = true
      requestAnimationFrame(() => {
        forceQueued = false
        apply()
      })
      return
    }
    // streaming path: write synchronously from the ResizeObserver callback —
    // it runs after layout, BEFORE this frame's paint, so a glued view never
    // paints a one-frame lag (the ~84-105px sample blips). Scroll events
    // still dispatch next frame, which is what suppressRearm covers.
    apply()
  }

  // ---- older-history backfill -------------------------------------------
  // Triggered near the top of a partial transcript. The prepend grows content
  // ABOVE the reader, so keep the distance from viewport-top to content-bottom
  // constant across the update — that pins the same rows under the reader's
  // eyes instead of jumping them.
  let anchoring = false
  let anchorFromBottom = 0

  // Auto-paging stops here; deeper history is opt-in via the button so an
  // idle scroll-up can't silently grow the DOM into thousands of nodes.
  const AUTO_PAGE_CAP = 400

  async function maybeLoadOlder(auto = true) {
    if (!tab.partial || tab.loadingOlder || anchoring || !onLoadOlder) return
    if (auto && tab.messages.length > AUTO_PAGE_CAP) return
    if (!scroller || !scroller.offsetParent) return
    if (scroller.scrollTop > 900) return
    anchoring = true
    anchorFromBottom = scroller.scrollHeight - scroller.scrollTop
    try {
      await onLoadOlder()
    } catch {}
  }

  afterUpdate(() => {
    if (!anchoring || tab.loadingOlder) return
    anchoring = false
    requestAnimationFrame(() => {
      if (!scroller?.offsetParent) return
      scroller.scrollTop = Math.max(0, scroller.scrollHeight - anchorFromBottom)
      void maybeLoadOlder() // reader still near the top → keep paging upward
    })
  })

  onMount(() => {
    const ro = new ResizeObserver(() => {
      // Feed grew: if the reader is pinned, glue them down before paint.
      // A reader who scrolled up (stuck=false) is never yanked back.
      follow()
    })
    if (feed) ro.observe(feed)
    follow()
    void maybeLoadOlder() // short windows can sit near the top without any scroll event
    oc.skills()
      .then((list) => {
        skillsIndex = Object.fromEntries((list ?? []).map((s: any) => [s.name, s.description ?? '']))
      })
      .catch(() => {})
    return () => ro.disconnect()
  })

  // Pin the streaming think-body to its newest text. afterUpdate because a
  // ResizeObserver can't do this: max-height caps the box size, so the box
  // stops changing while content keeps growing. Reader scroll-up inside the
  // block (thinkStuck=false) is respected until they return to its bottom.
  //
  // Every delta triggers an update, and reading scrollHeight forces layout —
  // so gate on busy/pin/visibility and coalesce to one rAF write per frame
  // instead of a synchronous read+write per delta. A pin already scheduled
  // still lands even if busy flips mid-frame (finishing turns end scrolled).
  let thinkPinPending = false
  afterUpdate(() => {
    if (!(tab.busy && liveThinkEl && thinkStuck && !document.hidden)) return
    if (thinkPinPending) return
    thinkPinPending = true
    requestAnimationFrame(() => {
      thinkPinPending = false
      if (!liveThinkEl || !thinkStuck || document.hidden) return
      liveThinkEl.scrollTop = liveThinkEl.scrollHeight
    })
  })

  function partsOf(m: any): any[] {
    const ps = m?.parts ?? []
    // A compaction row's TYPED part carries the summary and the numbers. The
    // bridge also sends a plain text part for a client with no branch for that
    // type — rendering both would duplicate the summary, so once we know how to
    // draw the box, the interim part is ignored (and comes out of the bridge).
    if (ps.some((p: any) => p?.type === 'compaction')) return ps.filter((p: any) => p?.type !== 'text')
    return ps
  }

  // ---- compaction box: engine progress ------------------------------------
  const numOr = (n: any) => (typeof n === 'number' && Number.isFinite(n) ? n.toLocaleString() : '–')
  function cmpBar(m: EngineMetrics): string {
    const read = m.prompt_read
    const total = m.prompt_total
    if (typeof read !== 'number' || typeof total !== 'number' || total <= 0) return '0%'
    return Math.min(100, Math.round((read / total) * 100)) + '%'
  }

  // reasoning parts stream in before the answer; show the latest as "Thinking"
  function thinkingText(parts: any[]): string {
    const r = parts.filter((p) => p.type === 'reasoning' && (p.text ?? '').trim())
    return r.length ? r[r.length - 1].text : ''
  }

  function firstInput(st: any, keys: string[]): string {
    const inp = st?.input ?? {}
    for (const k of keys) {
      const v = inp[k]
      if (typeof v === 'string' && v.trim()) return v.trim()
    }
    return ''
  }

  // ---- expanded tool detail ----------------------------------------------
  // Show the pertinent arguments instead of raw state JSON.
  const SHELL_RE = /bash|shell|cmd/

  function isShellTool(p: any): boolean {
    return SHELL_RE.test(String(p.tool ?? '').toLowerCase())
  }

  function shellCommand(p: any): string {
    return firstInput(p.state ?? {}, ['command', 'cmd', 'script'])
  }

  // read-tool parts that loaded a file render inline media: pictures as a
  // thumbnail, .scad as a live 3D render
  function readFileOf(p: any): string | null {
    if (!/read|view|cat|open/.test(String(p.tool ?? '').toLowerCase())) return null
    const path = p.state?.input?.filePath ?? p.state?.input?.file_path ?? p.state?.input?.path
    return typeof path === 'string' ? path : null
  }

  function imageOf(p: any): string | null {
    const path = readFileOf(p)
    return path && isImagePath(path) ? path : null
  }

  function scadOf(p: any): string | null {
    // a failed read has no source to compile — don't spend the wasm on it
    if (isToolErr(p)) return null
    const path = readFileOf(p)
    return path && /\.scad$/i.test(path) ? path : null
  }

  function openLightbox(src: string, caption?: string) {
    lightbox.set({ src, caption })
  }

  // ---- which tool output boxes are expanded --------------------------------
  // A closed <details> keeps its content in the DOM, so the output BODY is
  // rendered conditionally instead: `read`/`fetch_content` results run to 50 KB
  // and a long transcript holds dozens of them. Keyed on the part id (callID /
  // tool name as fallback) — that is what stays stable while a part is
  // re-upserted frame after frame.
  let openOut = new Set<string>()
  function outKeyOf(p: any): string {
    return String(p.id ?? p.callID ?? p.tool ?? '')
  }
  function toggleOut(e: Event, key: string) {
    if ((e.currentTarget as HTMLDetailsElement | null)?.open) openOut.add(key)
    else openOut.delete(key)
    openOut = openOut // a Set is mutated in place: reassign so Svelte re-renders
  }
  function isGrepTool(p: any): boolean {
    return /grep|find|search/.test(String(p.tool ?? '').toLowerCase())
  }

  // Match count for a grep-style output. The engine's own "Found N matches"
  // header is authoritative; fall back to counting its per-hit "Line N:" rows
  // (content mode). Returns null when nothing countable is present.
  function grepMatchCount(out: string): number | null {
    const m = out.match(/^Found (\d+) matches?/m)
    if (m) return Number(m[1])
    const hits = out.match(/^\s+Line \d+:/gm)
    return hits ? hits.length : null
  }

  function toolError(p: any): string {
    const e = p.state?.error
    if (!e) return ''
    if (typeof e === 'string') return e
    return e.message ?? JSON.stringify(e)
  }

  // ---- turn-error tiles -----------------------------------------------------
  // Two sources render the same red tile: (a) the engine stamps `error` on the
  // assistant message for mid-turn failures (persisted, TUI-parity), and (b)
  // the sidecar `tab.errors` for instant fails that never created a message.
  // Aborts (MessageAbortedError) are muted, never red — same as the TUI.
  function errText(e: any): string {
    if (!e) return ''
    if (typeof e === 'string') return e
    return e.data?.message ?? e.message ?? e.name ?? 'error'
  }

  function isToolErr(p: any): boolean {
    return p.state?.status === 'error'
  }

  // Dismiss a sidecar error tile: remove from in-memory state + persist deletion
  function dismissSidecarError(idx: number) {
    tabs.dismissError(tab.id, idx)
    hist.clearSessionErrors(tab.id).catch(() => {})
  }

  // roleLabel/isAborted live in lib/util — shared with the commands.ts
  // export/copy/timeline header builders so they match these row labels

  // sidecar tiles whose text already renders inline on a message are dropped
  $: inlineErrTexts = new Set(msgs.filter((m) => m.error && !isAborted(m.error)).map((m) => errText(m.error)))
  $: sidecarErrors = (tab.errors ?? []).filter((e) => !inlineErrTexts.has(e.message))

  // pending auto-retry countdown (lib/retries); hidden while a dispatch is
  // in flight (secondsLeft 0) — the busy spinner covers that window
  $: retry = $retryState[tab.id]?.secondsLeft > 0 ? $retryState[tab.id] : undefined
  // humanized countdown: "5m 12s", "1h 3m", "0:05"
  const mmss = (s: number) => {
    if (s >= 3600) {
      const h = Math.floor(s / 3600)
      const m = Math.floor((s % 3600) / 60)
      return `${h}h ${m}m`
    }
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
  }
  // what the pending attempt will send: the short stall-nudge (original prompt
  // already delivered to the engine) or a verbatim resend of an undelivered
  // payload. Re-derived from $retryState each tick so it can't go stale.
  $: payloadKind =
    $retryState[tab.id]?.secondsLeft > 0 ? nextPayloadKind(tab.id) : undefined

  // engine-side retry (session.status SSE events) — separate from
  // the webui's own auto-retry loop; shows the engine's server-side stall
  // banner with countdown + stop/undo-resend actions
  $: engineRetry = $engineRetries[tab.id]
  // engine telemetry for THIS session (SSE session.status type:'engine' AND the
  // /session/status poll — the poll is what survives a dropped stream)
  $: engineM = $engineMetrics[tab.id] as EngineMetrics | undefined
  // the compaction's state + pi's failure reason, neither of which the bridge
  // can put anywhere else for a summary that never produced a transcript entry
  $: cmpState = $compactionStates[tab.id]
  // a finished-but-bad summary. `running` must be excluded explicitly: the running
  // branch above no longer claims every running compaction (it needs telemetry to
  // draw a bar), and without this a summary with no engine to ask rendered as
  // "Compaction failed" (held by e2e/embedded/compact-indicator.test.mjs CASE A).
  $: cmpFailure = !!cmpState && cmpState.state !== 'ok' && cmpState.state !== 'running'
  // live countdown to the next attempt (re-derived each second)
  $: engineRetryCountdown = engineRetry?.next ? Math.max(0, Math.ceil((engineRetry.next - Date.now()) / 1000)) : 0
  // ticker: only while a banner is visible
  let retryTick: ReturnType<typeof setInterval> | undefined
  $: if (engineRetry && engineRetry.next) {
    if (!retryTick) retryTick = setInterval(() => { engineRetry = $engineRetries[tab.id] }, 1000)
  } else if (retryTick) {
    clearInterval(retryTick)
    retryTick = undefined
  }

  // ---- engine retry: abort / undo-resend ----------------------------------
  let aborting = false
  async function stopEngineRetry() {
    if (aborting) return
    aborting = true
    try {
      await oc.abort(tab.id)
    } catch { /* abort errors are informational */ }
    clearEngineRetry(tab.id)
    aborting = false
  }
  // TUI-parity chain: abort → revert to last user message → refill composer
  async function undoResendEngineRetry() {
    aborting = true
    try {
      try { await oc.abort(tab.id) } catch { /* ignore: abort cleans up */ }
      // find the last real user message (exclude synthetic task-notice rows)
      const lastUser = [...tab.messages].reverse().find((m) => m.role === 'user' && !taskNoticeOf(m))
      if (!lastUser) { toast('no user message to revert to'); aborting = false; return }
      const text = (lastUser.parts ?? [])
        .filter((p) => p.type === 'text' && (p.text ?? '').trim())
        .map((p) => p.text ?? '')
        .join('\n\n')
      // Abort may return before a queued turn starts — retry revert with delay
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const s = await oc.revertTo(tab.id, lastUser.id)
          tabs.patch(tab.id, { revert: s.revert ?? null })
          refetchNow(tab.id)
          clearEngineRetry(tab.id)
          if (text.trim()) onReverted(text)
          break
        } catch (e: any) {
          if (!isSessionBusy(e)) { toast(`undo failed: ${e.message ?? e}`); break }
          if (attempt < 2) await new Promise((r) => setTimeout(r, 300 + attempt * 200))
          else toast('session still busy — try again')
        }
      }
    } catch (e: any) {
      toast(`undo failed: ${e.message ?? e}`)
    }
    aborting = false
  }

  // ---- summary-line badges ------------------------------------------------
  function isTruncated(p: any): boolean {
    return p.state?.metadata?.truncated === true
  }

  function toolDuration(p: any): string {
    const t = p.state?.time
    if (!t || typeof t.start !== 'number' || typeof t.end !== 'number' || t.end < t.start) return ''
    const ms = t.end - t.start
    if (ms < 1000) return `${ms}ms`
    const s = ms / 1000
    if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)}s`
    return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`
  }

  // ---- diffs (edit/write/apply_patch) -------------------------------------
  type DiffLine = {
    k: 'add' | 'del' | 'hunk' | 'meta' | 'ctx'
    s: string
    oldLine?: number
    newLine?: number
  }

  function diffLines(text: string): DiffLine[] {
    const out: DiffLine[] = []
    let oldN: number | undefined
    let newN: number | undefined
    const lines = text.split('\n')
    for (let idx = 0; idx < lines.length; idx++) {
      const s = lines[idx]
      // skip leading and trailing blank lines (artifact of split on trailing \n)
      if (s === '' && (idx === 0 || idx === lines.length - 1)) continue

      // Parse @@ -old,count +new,count @@ hunk headers for line numbers
      const hunkMatch = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(s)
      if (hunkMatch) {
        oldN = parseInt(hunkMatch[1], 10)
        newN = parseInt(hunkMatch[2], 10)
        out.push({
          k: 'meta',
          s,
        })
        continue
      }

      // File headers
      if (s.startsWith('+++') || s.startsWith('---') || s.startsWith('*** Update File') || s.startsWith('*** Add File') || s.startsWith('*** Delete File')) {
        out.push({ k: 'meta', s })
        continue
      }

      // Diff content lines — assign line numbers and advance counters
      if (s.startsWith('+')) {
        out.push({ k: 'add', s, newLine: newN })
        if (newN !== undefined) newN++
      } else if (s.startsWith('-')) {
        out.push({ k: 'del', s, oldLine: oldN })
        if (oldN !== undefined) oldN++
      } else if (s.startsWith(' ') || s === '') {
        out.push({ k: 'ctx', s, oldLine: oldN, newLine: newN })
        if (oldN !== undefined) oldN++
        if (newN !== undefined) newN++
      }
    }
    return out
  }

  function patchTextOf(p: any): string {
    const st = p.state ?? {}
    const md = st.metadata ?? {}
    const patch =
      (typeof md.filediff?.patch === 'string' && md.filediff.patch) ||
      (typeof md.diff === 'string' && md.diff) ||
      ''
    if (patch) return patch
    // write has no before-image: synthesize an all-adds pseudo diff
    const c = st.input?.content ?? st.input?.newString
    return typeof c === 'string' && c.trim()
      ? c.replace(/\n$/, '').split('\n').map((l) => '+' + l).join('\n')
      : ''
  }

  // ---- question tool -------------------------------------------------------
  const QUESTION_RE = /^question/

  function isQuestionTool(p: any): boolean {
    return QUESTION_RE.test(String(p.tool ?? '').toLowerCase())
  }

  // The engine holds the turn open until a question is answered; match the
  // pending request to its tool part via callID (fall back to session-level
  // match when the part's callID is unknown, e.g. single pending question).
  // NOTE: takes the store value as a parameter so the {@const} expression
  // re-runs when it changes (template calls can't see deps inside the fn).
  function findPending(p: any, pend: PendingQuestion[]) {
    const mine = pend.filter((q) => !q.sessionID || q.sessionID === tab.id)
    if (!mine.length) return undefined
    const byCall = p.callID ? mine.find((q) => q.tool?.callID === p.callID) : undefined
    return byCall ?? (mine.length === 1 ? mine[0] : undefined)
  }

  function questionRows(p: any): { q: any; picked: string[] }[] {
    const qs = p.state?.input?.questions
    if (!Array.isArray(qs)) return []
    const ans = p.state?.metadata?.answers
    return qs.map((q: any, i: number) => {
      const a = Array.isArray(ans) ? ans[i] : undefined
      const picked = Array.isArray(a) ? a : a != null ? [a] : []
      return { q, picked }
    })
  }

  type DetailBlock = { label: string; value: string; block?: boolean; kind?: 'text' | 'diff' }

  function addDetail(rows: DetailBlock[], label: string, v: unknown): void {
    if (v == null) return
    const s = typeof v === 'string' ? v : Array.isArray(v) || typeof v === 'object' ? JSON.stringify(v, null, 2) : String(v)
    if (!s.trim()) return
    rows.push({ label, value: s.trim(), block: s.includes('\n') || s.length > 90 })
  }

  // One row per relevant argument; long/multi-line values render as blocks.
  function toolDetails(p: any): DetailBlock[] {
    const st = p.state ?? {}
    const inp = st.input ?? {}
    const tool = String(p.tool ?? '').toLowerCase()
    const rows: DetailBlock[] = []
    if (SHELL_RE.test(tool)) {
      addDetail(rows, 'command', inp.command ?? inp.cmd ?? inp.script)
      if (st.metadata?.exit !== undefined) addDetail(rows, 'exit', String(st.metadata.exit))
    } else if (/glob/.test(tool)) {
      addDetail(rows, 'pattern', inp.pattern)
      addDetail(rows, 'path', inp.path)
    } else if (/grep|find|search/.test(tool)) {
      addDetail(rows, 'pattern', inp.pattern ?? inp.query ?? inp.regex)
      addDetail(rows, 'include', inp.include ?? inp.file_pattern)
      addDetail(rows, 'path', inp.path)
    } else if (/read|view|cat|open/.test(tool)) {
      addDetail(rows, 'file', inp.filePath ?? inp.file_path ?? inp.path)
      const from = inp.offset ?? inp.start_line
      const to = inp.limit ?? inp.end_line
      if (from != null || to != null) addDetail(rows, 'lines', `${from ?? 0}–${to ?? ''}`)
    } else if (/list|ls|tree/.test(tool)) {
      addDetail(rows, 'path', inp.path ?? inp.dirPath)
    } else if (/edit|write|patch|save|multiedit|apply_patch/.test(tool)) {
      addDetail(rows, 'file', inp.filePath ?? inp.file_path ?? inp.path)
      const patch = patchTextOf(p)
      if (patch) rows.push({ label: 'diff', value: patch, kind: 'diff', block: true })
    } else if (/skill/.test(tool)) {
      const name = firstInput(st, ['name'])
      const desc = skillsIndex[name]
      addDetail(rows, 'description', desc || name)
    } else if (/fetch|web|http/.test(tool)) {
      addDetail(rows, 'url', inp.url ?? inp.link)
    } else if (/task|agent|subagent/.test(tool)) {
      addDetail(rows, 'description', inp.description)
      addDetail(rows, 'prompt', inp.prompt)
    } else if (/todo/.test(tool)) {
      const todos = Array.isArray(inp.todos) ? inp.todos : []
      const box = (s: string) => (s === 'completed' ? '[x]' : '[-]')
      if (todos.length)
        addDetail(rows, 'todos', todos.map((t: any) => `${box(t.status)} ${t.content ?? t.description ?? ''}`).join('\n'))
    }
    if (!rows.length) {
      // fallback: the call's arguments only (never the whole state blob)
      for (const [k, v] of Object.entries(inp)) {
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') addDetail(rows, k.replace(/_/g, ' '), v)
      }
      if (!rows.length && typeof st.title === 'string' && st.title.trim()) addDetail(rows, 'title', st.title)
    }
    const err = toolError(p)
    if (err) addDetail(rows, 'error', err)
    return rows
  }

  function clip(s: string, n = 120): string {
    const one = s.replace(/\s+/g, ' ').trim()
    return one.length > n ? one.slice(0, n - 1) + '…' : one
  }

  // First content line inside <task_result>/<task_error> of an engine-injected
  // subagent result — preview for the collapsed row.
  function taskPreview(text: string): string {
    return outFirstLine(text.split(/<task_result>|<task_error>/)[1] ?? '')
  }

  // Inner content of <task_result>/<task_error>. The envelope must never go
  // through markdown: marked passes <summary> through DOMPurify as a LIVE
  // element, so the unstripped text would re-render its own header line
  // inside the expanded body.
  function taskBody(text: string): string {
    const m = /<task_(?:result|error)>\n?([\s\S]*?)\n?<\/task_(?:result|error)>/.exec(text)
    return m ? m[1] : text
  }

  // One-line summary per tool: read → file, glob → pattern, bash → command…
  // Falls back to the engine's own title, then any string argument.
  function toolStatusGlyph(p: any): string {
    const status = typeof (p.state ?? {}).status === 'string' ? p.state.status : ''
    return status === 'error' ? '✗ ' : status === 'running' || status === 'pending' ? '⏳ ' : ''
  }

  function toolDetail(p: any): string {
    const st = p.state ?? {}
    const tool = String(p.tool ?? '').toLowerCase()
    let detail = ''
    if (/bash|shell|cmd/.test(tool)) {
      detail = firstInput(st, ['command', 'cmd', 'script'])
    } else if (/glob/.test(tool)) {
      const path = firstInput(st, ['path'])
      detail = firstInput(st, ['pattern']) + (path ? ` in ${path}` : '')
    } else if (/grep|find|search/.test(tool)) {
      const inc = firstInput(st, ['include', 'file_pattern'])
      const path = firstInput(st, ['path'])
      detail =
        firstInput(st, ['pattern', 'query', 'regex']) +
        (inc ? ` (${inc})` : '') +
        (path ? ` in ${path}` : '')
    } else if (/read|view|cat|open|list|ls|tree/.test(tool)) {
      detail = firstInput(st, ['filePath', 'file_path', 'path'])
    } else if (/edit|write|patch|save|multiedit/.test(tool)) {
      detail = firstInput(st, ['filePath', 'file_path', 'path'])
    } else if (/fetch|web|http/.test(tool)) {
      detail = firstInput(st, ['url', 'link'])
    } else if (/task|agent|subagent/.test(tool)) {
      detail = firstInput(st, ['description', 'prompt'])
    } else if (QUESTION_RE.test(tool)) {
      const qs = st.input?.questions
      if (Array.isArray(qs) && qs.length) {
        const q = qs[0]
        detail = (q.header ? q.header + ': ' : '') + (q.question ?? '')
      }
    } else if (/skill/.test(tool)) {
      const name = firstInput(st, ['name'])
      detail = skillsIndex[name] || name
    } else if (/todo/.test(tool)) {
      const n = Array.isArray(st.input?.todos) ? st.input.todos.length : 0
      if (n) detail = `${n} todo${n === 1 ? '' : 's'}`
    }
    if (!detail) detail = typeof st.title === 'string' && st.title.trim() ? st.title.trim() : ''
    if (!detail) {
      const inp = st?.input ?? {}
      const v = Object.values(inp).find((x) => typeof x === 'string' && x.trim())
      if (v) detail = v as string
    }
    return clip(detail)
  }

  // Per-tool-kind accent for the tool name in the summary line
  function toolColorClass(p: any): string {
    const tool = String(p.tool ?? '').toLowerCase()
    if (/bash|shell|cmd/.test(tool)) return 'tc-bash'
    if (/edit|write|patch|save|multiedit/.test(tool)) return 'tc-edit'
    if (/read|view|cat|open|list|ls|tree/.test(tool)) return 'tc-read'
    if (/glob|grep|find|search/.test(tool)) return 'tc-search'
    if (/fetch|web|http/.test(tool)) return 'tc-web'
    if (/task|agent|subagent/.test(tool)) return 'tc-agent'
    if (QUESTION_RE.test(tool)) return 'tc-question'
    if (/skill/.test(tool)) return 'tc-skill'
    if (/todo/.test(tool)) return 'tc-todo'
    return ''
  }

  // ---- per-BLOCK token stats ----------------------------------------------
  // The engine measures usage per MESSAGE (one step), never per part, so a
  // block's figure is the measured value for its OWN kind: `reasoning` tokens
  // belong to the thinking block, `output` tokens to the reply text. When a
  // message holds several blocks of one kind the measured total is split by
  // character share and marked ≈. A user row has no usage at all (the engine
  // bills whole STEPS), so its chip is the calibrated estimate of the text it
  // adds to the next step's prompt; a tool row's chip is already its own
  // estimate (`≈N tok` of result text, see lib/intokens.ts).
  //
  // The step's PROMPT total is not shown any more: it is the context that step
  // was sent, which the footer's context meter already reports — and its
  // colouring keyed off the PREVIOUS turn's output, which says nothing about
  // the block it sat on.
  interface BlkChip {
    label: string
    tip: string
    /** false = chars-derived estimate, rendered dimmer and prefixed ≈ */
    exact: boolean
  }

  const blkText = (p: any): string => p?.text ?? ''
  const blkKind = (m: any, type: string) =>
    (m.parts ?? []).filter((x: any) => x.type === type && blkText(x).trim())

  /** The one block that carries the step's clock: the last block that produced
   *  model text, or — for a tool-only step — its last block of any kind. */
  function chipTarget(m: any): any {
    const gen = (m.parts ?? []).filter(
      (x: any) => (x.type === 'text' || x.type === 'reasoning') && blkText(x).trim(),
    )
    return gen.at(-1) ?? (m.parts ?? []).at(-1)
  }

  function blockChips(m: any, p: any): BlkChip[] {
    const chars = blkText(p).length
    if (!chars) return []
    const isUser = (m.role ?? 'user') === 'user'
    const reasoning = p.type === 'reasoning'
    const out: BlkChip[] = []
    // engine usage arrives on the message, flattened or under .info depending
    // on the read path (history projection vs live SSE)
    const tk = m.tokens ?? m.info?.tokens
    // measured usage for THIS kind of block, this step
    const meas = isUser ? 0 : Number(tk?.[reasoning ? 'reasoning' : 'output']) || 0
    const sibs = blkKind(m, reasoning ? 'reasoning' : 'text')
    const share = sibs.reduce((s: number, x: any) => s + blkText(x).length, 0)
    if (meas > 0) {
      const split = sibs.length > 1 && share > 0
      const tok = split ? Math.round((meas * chars) / share) : meas
      out.push({
        label: `${split ? '≈' : ''}${fmtTok(tok)} tok`,
        exact: !split,
        tip: split
          ? `${meas.toLocaleString()} ${reasoning ? 'reasoning' : 'output'} tokens measured for this step, split over its ${sibs.length} ${reasoning ? 'thinking' : 'text'} blocks by length — this one holds ${chars.toLocaleString()} of ${share.toLocaleString()} chars`
          : `${meas.toLocaleString()} ${reasoning ? 'reasoning' : 'output'} tokens, as the engine reported them for this step`,
      })
    } else {
      const tok = estChars(chars)
      if (tok)
        out.push({
          label: `≈${fmtTok(tok)} tok`,
          exact: false,
          tip: isUser
            ? userTokTip(chars)
            : `~${tok.toLocaleString()} tokens estimated from ${chars.toLocaleString()} chars of ${reasoning ? 'thinking' : 'output'} — this step reported no usage, so it is a char count, not a tokenizer one`,
        })
    }
    // the step's clock, stamped once on its last generating block
    if (!isUser && p.id === chipTarget(m)?.id) {
      const gen = genTally(tk) ?? 0
      const { agentMs } = splitTiming(m)
      if (gen > 0 && agentMs > 0) {
        out.push({
          label: `${(agentMs / 1000).toFixed(1)}s`,
          exact: true,
          tip: `${gen.toLocaleString()} tokens produced in this step's agent time (tool execution excluded)`,
        })
        out.push({
          label: `${(gen / (agentMs / 1000)).toFixed(2)} t/s`,
          exact: true,
          tip: `generation rate over the step's agent time only`,
        })
      }
    }
    return out
  }
  // message duration = model generation + tool execution; the tool part's
  // state.time window sits at the tail of the message (verified against
  // history: next message's created ~5ms after tool end), so split it out
  function splitTiming(m: any): { agentMs: number; toolMs: number } {
    const start = m.time?.created
    const end = m.time?.completed
    const total = start && end ? Math.max(0, end - start) : 0
    let toolMs = 0
    for (const p of m.parts ?? []) {
      const t = p.type === 'tool' ? p.state?.time : null
      if (t?.start && t.end) toolMs += Math.max(0, t.end - t.start)
    }
    return { agentMs: Math.max(0, total - toolMs), toolMs }
  }
  const tsMs = (t?: number) => (t ? (t < 1e12 ? t * 1000 : t) : undefined)
  function timeStr(t?: number): string {
    const ms = tsMs(t)
    return ms ? new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''
  }
  // the visible stamp is clock-time only, so the calendar date — and how long
  // ago that really was, i.e. today or previously — lives in the hover
  function timeTip(m: any): string {
    const ms = tsMs(m.time?.created)
    if (!ms) return ''
    const when = new Date(ms).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
    const span = m.time?.completed ? `${when} → ${timeStr(m.time.completed)}` : when
    const age = Math.max(0, Date.now() - ms)
    const days = Math.floor(age / 86400000)
    return `${span} · ${days >= 1 ? `${days}d` : `${Math.floor(age / 60000)}m`} ago`
  }

  // TUI-parity: abort → retry operation when session is busy (e.g. engine
  // retry loop). The abort response waits for server-side finalizers, so the
  // immediately-following revert succeeds.
  async function abortForRevert(): Promise<void> {
    try { await oc.abort(tab.id) } catch { /* abort errors are informational */ }
  }

  async function revertTo(mid: string) {
    // capture the text first — the refetch below prunes the message from the
    // window, and the composer refill needs it
    const m = tab.messages.find((x) => x.id === mid)
    const text = (m?.parts ?? [])
      .filter((p) => p.type === 'text' && (p.text ?? '').trim())
      .map((p) => p.text ?? '')
      .join('\n\n')
    try {
      // response is the updated session info, incl. the revert point — apply
      // it immediately so the transcript updates without waiting for events
      const s = await oc.revertTo(tab.id, mid)
      tabs.patch(tab.id, { revert: s.revert ?? null })
      refetchNow(tab.id)
      if (text.trim()) onReverted(text)
    } catch (e: any) {
      if (isSessionBusy(e)) {
        // session is busy (engine retry loop, queued turn, etc.) — abort then
        // retry. The abort response waits for server-side finalizers, but a
        // queued message may immediately start a new turn. Retry the revert
        // with a short delay to let the session idle.
        try {
          await abortForRevert()
          clearEngineRetry(tab.id)
          // Wait for session to idle — abort stops the current turn but a
          // queued message may start immediately. Poll with backoff.
          let lastErr: any = e
          for (let attempt = 0; attempt < 3; attempt++) {
            await new Promise((r) => setTimeout(r, 300 + attempt * 200))
            try {
              const s = await oc.revertTo(tab.id, mid)
              tabs.patch(tab.id, { revert: s.revert ?? null })
              refetchNow(tab.id)
              if (text.trim()) onReverted(text)
              toast('stopped retrying — message reverted')
              return
            } catch (e2: any) {
              if (!isSessionBusy(e2)) throw e2
              lastErr = e2
            }
          }
          // All retries exhausted — abort one more time to stop the queued turn
          await abortForRevert()
          toast(`revert failed: ${lastErr.message ?? lastErr}`)
        } catch (e3: any) {
          toast(`revert failed: ${e3.message ?? e3}`)
        }
      } else {
        alert(`revert failed: ${e.message ?? e}`)
      }
    }
  }

  async function forkFrom(mid: string) {
    // engine copies everything BEFORE this message; its text is handed to the
    // new tab's composer (Tab.prefill → Composer onMount) so it can be edited
    // and resent there
    const m = tab.messages.find((x) => x.id === mid)
    const text = (m?.parts ?? [])
      .filter((p) => p.type === 'text' && (p.text ?? '').trim())
      .map((p) => p.text ?? '')
      .join('\n\n')
    try {
      const s = await oc.forkSession(tab.id, mid)
      // engine titles the fork itself ("… (fork #N)") — don't append again
      tabs.open({
        id: s.id,
        title: s.title ?? 'forked session',
        messages: [],
        live: true,
        prefill: text.trim() || undefined,
      })
      refetchNow(s.id)
      toast('session forked from message')
    } catch (e: any) {
      alert(`fork failed: ${e.message ?? e}`)
    }
  }

  async function copyMessage(mid: string) {
    const m = tab.messages.find((x) => x.id === mid)
    if (!m) return
    const text = (m.parts ?? [])
      .filter((p) => p.type === 'text' && (p.text ?? '').trim())
      .map((p) => p.text ?? '')
      .join('\n\n')
    if (!text.trim()) {
      toast('no text to copy')
      return
    }
    toast((await copyText(text)) ? 'copied' : 'copy failed')
  }

  // Fence copy button — delegated by the use:codeCopy action below (see
  // src/lib/codeCopy.ts for why it is not an on:click on this scroller).
</script>

<svelte:window on:keydown={onKey} />

<div
  class="transcript"
  role="log"
  aria-label="Conversation for {tab.title || tab.id.slice(0, 12)}"
  bind:this={scroller}
  use:codeCopy
  on:scroll={onScroll}
  on:wheel={onWheel}
  on:touchstart|passive={onTouchStart}
  on:touchmove|passive={onTouchMove}
>
  <div class="feed" bind:this={feed}>
    {#if dormant}
      <!-- rows unmounted; Tab data stays in the stores -->
    {:else}
    {#if tab.loadingOlder}
      <div class="older">loading earlier messages…</div>
    {:else if tab.partial}
      <button class="older" on:click={() => maybeLoadOlder(false)}>↑ load earlier messages</button>
    {/if}
    {#if !tab.messages.length}
      <div class="empty">
        <div class="logo">Agent</div>
        {#if tab.loading}
          Loading…
        {:else if tab.live}
          Type below to start the conversation.
          <div class="modelrow"><ModelSelect sid={tab.id} /></div>
        {:else}
          No message data for this session.
        {/if}
      </div>
    {/if}
  {#each msgs as m (m.id)}
    {@const tn = taskNoticeOf(m)}
    <div
      class="msg"
      class:user={m.role === 'user' && !tn}
      class:subres={!!tn}
      class:suberr={tn?.state === 'error'}
      id={`m-${m.id}`}
    >
        <div class="head" title={m.role}>
        {#if tn}
          <!-- engine-injected subagent result — never styled as "You" -->
          <span class="role subrole">{tn.state === 'error' ? '✗' : '✓'} subagent</span>
          {#if tn.desc}<span class="tnote-desc" title={tn.desc}>{tn.desc}</span>{/if}
        {:else}
          <span class="role" class:errole={m.error && m.role !== 'user' && !isAborted(m.error)}>{roleLabel(m)}</span>
        {/if}
        {#if m.modelID}<span class="model-id" title={m.providerID ? `${m.providerID}/${m.modelID}` : m.modelID}>{m.modelID}</span>{/if}
        {#if queuedIds.has(m.id)}
          <span class="qbadge" title="waiting for the current reply to finish">queued</span>
        {/if}
        <span class="tail">
          <span class="acts">
            {#if !tn}
              <button class="act" title="Copy message text" on:click={() => copyMessage(m.id)}>📋</button>
              {#if m.role === 'user'}
                <button class="act" title="Revert session to before this message" on:click={() => revertTo(m.id)}>↩</button>
              {/if}
              <!-- fork is available on agent replies too: the engine copies
                   everything before the message, whatever its role -->
              <button class="act" title="Fork a new session from before this message" on:click={() => forkFrom(m.id)}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <circle cx="12" cy="18" r="3" />
                  <circle cx="6" cy="6" r="3" />
                  <circle cx="18" cy="6" r="3" />
                  <path d="M18 9v1a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V9" />
                  <line x1="12" y1="12" x2="12" y2="15" />
                </svg>
              </button>
            {/if}
          </span>
          {#if $showTimestamps}
            <span class="time" title={timeTip(m)}>{timeStr(m.time?.created)}</span>
          {/if}
        </span>
      </div>
      <div class="body">
        {#each partsOf(m) as p (p.id)}
          {#if p.type === 'text' && (p.text ?? '').trim()}
            {#if tn}
              <!-- subagent result body: collapsed by default, full markdown inside -->
              <details class="tnote">
                <summary>
                  <span class="tsum">{clip(taskPreview(p.text ?? ''), 120)}</span>
                  <span class="tcount">{(p.text ?? '').length.toLocaleString()} chars</span>
                </summary>
                <div class="tnote-body">{@html html({ ...p, text: taskBody(p.text ?? '') }, tab.busy && m === lastMsg, throttleTick)}</div>
              </details>
            {:else}
              {@const chips = blockChips(m, p)}
              <div class="txblk">
                {@html html(p, tab.busy && m === lastMsg, throttleTick, m.role !== 'user')}
                {#if chips.length}
                  <div class="blkstats">
                    {#each chips as c (c.label)}
                      <span class="stat" class:est={!c.exact} title={c.tip}>{c.label}</span>
                    {/each}
                  </div>
                {/if}
              </div>
            {/if}
          {:else if p.type === 'reasoning' && (p.text ?? '').trim()}
            <details class="thinking" open={$showThinking || p.id === liveReasoningId || undefined}>
              <summary>
                <span class="sum-text">💭 Thinking</span>
                {#each blockChips(m, p) as c (c.label)}
                  <span class="stat" class:est={!c.exact} title={c.tip}>{c.label}</span>
                {/each}
              </summary>
              {#if p.id === liveReasoningId}
                <div class="think-body" bind:this={liveThinkEl} on:scroll={onThinkScroll}>{@html html(p, tab.busy && p.id === liveReasoningId, throttleTick)}</div>
              {:else}
                <div class="think-body">{@html html(p)}</div>
              {/if}
            </details>
          {:else if p.type === 'tool'}
            {@const pq = findPending(p, $pendingQuestions)}
            {@const imgPath = imageOf(p)}
            {@const scadPath = scadOf(p)}
            {@const out = toolOutputOf(p.state)}
            {@const otok = estTokens(out)}
            {@const okey = outKeyOf(p)}
            {@const ph = outputPlaceholder(p.state?.status, !!toolError(p))}
            <div class="toolcard" class:toolerr={isToolErr(p)}>
              <details class="tool" open={pq ? true : undefined}>
                <summary>
                  <span class="sum-text">{#if isToolErr(p)}<span class="errglyph">✗ </span>{:else}{toolStatusGlyph(p)}{/if}<span class="tname {toolColorClass(p)}">{p.tool ?? 'tool'}</span>{#if pq}<span class="tsep">·</span><span class="qwait">awaiting your answer</span>{:else if toolDetail(p)}<span class="tsep">·</span><span>{toolDetail(p)}</span>{/if}</span>
                  {#if isTruncated(p)}<span class="badge warn">truncated</span>{/if}
                  {#if otok >= TOOL_TOK_MIN}<span class="badge tok" class:big={otok >= TOOL_TOK_BIG} title={toolTokTip(otok, out.length, isTruncated(p))}>≈{fmtTok(otok)} tok</span>{/if}
                  {#if toolDuration(p)}<span class="badge">{toolDuration(p)}</span>{/if}
                </summary>
                <div class="tool-body">
                  {#if isShellTool(p)}
                    <pre class="cmd">{shellCommand(p) || '…'}</pre>
                  {:else if isQuestionTool(p)}
                    {#if pq}
                      <QuestionPicker req={pq} />
                    {:else}
                      {#each questionRows(p) as qr}
                        <div class="qa">
                          <div class="qq">{qr.q.header ? qr.q.header + ': ' : ''}{qr.q.question}</div>
                          {#each qr.q.options ?? [] as opt (opt.label)}
                            <div class="opt" class:picked={qr.picked.includes(opt.label)}>
                              <span class="mark">✓</span>
                              <span class="otext"><b>{opt.label}</b>{#if opt.description}<span class="odesc"> — {opt.description}</span>{/if}</span>
                            </div>
                          {/each}
                          {#if !qr.q.options?.length && qr.picked.length}
                            <div class="opt picked"><span class="mark">✓</span><span class="otext">{qr.picked.join(', ')}</span></div>
                          {/if}
                        </div>
                      {/each}
                    {/if}
                  {:else}
                    {#each toolDetails(p) as d (d.label)}
                      {#if d.kind === 'diff'}
                        <div class="drow block"><span class="lbl">{d.label}</span><pre class="patch">{#each diffLines(d.value) as l, i (i)}<span class={l.k}><span class="ln">{#if l.oldLine != null}{l.oldLine}{/if}</span><span class="ln">{#if l.newLine != null}{l.newLine}{/if}</span><span class="lt">{l.s || ' '}</span></span>{/each}</pre></div>
                      {:else if d.block}
                        <div class="drow block"><span class="lbl">{d.label}</span><pre>{d.value}</pre></div>
                      {:else}
                        <div class="drow"><span class="lbl">{d.label}</span><span class="val">{d.value}</span></div>
                      {/if}
                    {/each}
                  {/if}
                </div>
              </details>
              {#if imgPath}
                {#await imageDataUrl(imgPath) then url}
                  <button
                    class="imgthumb"
                    title="{imgPath} — click to view full size"
                    on:click={() => openLightbox(url, imgPath)}
                  >
                    <img src={url} alt={imgPath} loading="lazy" />
                  </button>
                {:catch}
                  <!-- missing/unreadable: the plain tool card says enough -->
                {/await}
              {:else if scadPath}
                <!-- lazy: three.js + the openscad wasm worker are a lazy chunk -->
                {#await import('./ScadView.svelte') then ScadView}
                  <ScadView.default path={scadPath} />
                {/await}
              {/if}
              {#if out}
                <details class="outbox" on:toggle={(e) => toggleOut(e, okey)}>
                  <summary>
                    <span class="outline">{clip(previewLine(isShellTool(p), out), 150)}</span>
                    {#if outLineCount(out) > 1}<span class="ocount">{outLineCount(out)} lines</span>{/if}
                  </summary>
                  <!-- mounted only while open: `read`/`fetch_content` results run to
                       50 KB, and a closed <details> still keeps its content in the DOM -->
                  {#if openOut.has(okey)}
                    <pre class="out">{out}</pre>
                    {#if isGrepTool(p)}
                      {@const n = grepMatchCount(out)}
                      {#if n !== null}<div class="matchcount">({n} {n === 1 ? 'match' : 'matches'})</div>{/if}
                    {/if}
                  {/if}
                </details>
              {:else if ph}
                <div class="outbox outbox-empty">
                  <pre class="out">{ph}</pre>
                </div>
              {/if}
            </div>
          {:else if p.type === 'compaction'}
            <!-- context was summarised: the durable record. Collapsed by default
                 (a summary is thousands of chars and rarely what you scroll for),
                 accent-bordered so it reads as a system event, not an assistant
                 reply, and the numbers come from structured state — the bridge
                 ships pi's summary text raw on purpose. -->
            <details class="cmpbox">
              <summary>
                <span class="cmpglyph">⟳</span>
                <span class="cmphead">
                  Context compacted{p.state?.tokensBefore ? ` — ${p.state.tokensBefore.toLocaleString()} tokens summarised` : ''}{p.state?.tokensAfter ? ` → ${p.state.tokensAfter.toLocaleString()}` : ''}
                </span>
                <span class="cmpcount">{(p.text ?? '').length.toLocaleString()} chars</span>
              </summary>
              <div class="cmpbody">{@html html({ ...p, type: 'text' }, false, throttleTick, true)}</div>
            </details>
          {:else if p.type === 'file'}
            <!-- stored composer attachment: images open the lightbox,
                 everything else is a compact filename chip. Degraded shapes
                 (pure-history projection drops url/filename) render nothing. -->
            {#if typeof p.url === 'string' && p.url && isImageMime(p.mime)}
              <button
                class="msgimg"
                title="{p.filename ?? 'image'} — click to view full size"
                on:click={() => openLightbox(p.url, p.filename)}
              >
                <img src={p.url} alt={p.filename ?? 'attachment'} loading="lazy" />
              </button>
            {:else if p.filename}
              <span class="msgfile" title={p.mime ?? 'file'}>
                <span class="fext">{extLabel(p.filename)}</span>
                <span class="fname">{p.filename}</span>
              </span>
            {/if}
          {/if}
        {/each}

        {#if m.error && m.role !== 'user'}
          {#if isAborted(m.error)}
            <div class="aborted">session aborted</div>
          {:else}
            <div class="errtile-inline">
              <span class="etext">{errText(m.error)}</span>
            </div>
          {/if}
        {/if}
      </div>
    </div>
  {/each}
    {#each sidecarErrors as e, i (i)}
      <div class="msg errtile">
        <div class="head">
          <span class="role">Error</span>
          <button class="etile-dismiss" title="Dismiss" on:click={() => dismissSidecarError(i)}>×</button>
        </div>
        <div class="body">{e.message}</div>
      </div>
    {/each}
    {#if retry}
      <div class="retryline">
        <span class="rglyph">↻</span>
        <span>
          retrying in {mmss(retry.secondsLeft)} · attempt {retry.attempt} · {payloadKind === 'resend' ? 'resend' : 'continue-nudge'}
        </span>
        <button class="rcancel" title="Stop auto-retrying" on:click={() => cancelRetry(tab.id)}>cancel</button>
      </div>
    {/if}
    {#if engineRetry}
      <div class="retryline engineretry">
        <span class="rglyph">⟳</span>
        <span class="erinfo">
          {engineRetry.message} · attempt {engineRetry.attempt}
          {#if engineRetryCountdown > 0}
            · next try in {mmss(engineRetryCountdown)}
          {/if}
          {#if engineRetry.action?.link}
            · <a href={engineRetry.action.link} target="_blank" rel="noopener" class="erlink">{engineRetry.action.label ?? 'subscribe'}</a>
          {/if}
        </span>
        <button class="erbtn" disabled={aborting} title="Stop retrying" on:click={stopEngineRetry}>{aborting ? 'stopping…' : 'Stop'}</button>
        <button class="erbtn erundo" disabled={aborting} title="Undo & resend" on:click={undoResendEngineRetry}>↩ undo</button>
      </div>
    {/if}
    {#if (tab.compacting || cmpState?.state === 'running') && engineM}
      <!-- the summary's TELEMETRY, not its label: "Compacting session…" is the
           Footer's .status_indicator. pi emits NOTHING between compaction_start
           and compaction_end, so everything here comes from the engine probe:
           phase, prefill progress, rate. No probe (cloud / parked / wedged) →
           no box at all; the footer's dots carry it, never a stuck bar. -->
      <div class="cmpbox running" role="status">
        <span class="cmpglyph spin">⟳</span>
        <span class="cmphead">compaction summary{engineM.phase ? ` · ${engineM.phase}` : ''}</span>
        {#if engineM.ambiguous}
          <span class="cmpnum dim">engine busy · cannot say which session</span>
        {:else}
          <span class="cbar"><i style:width={cmpBar(engineM)}></i></span>
          <span class="cmpnum">
            {numOr(engineM.prompt_read)}/{numOr(engineM.prompt_total)}
            {#if engineM.generated}<span class="csep">·</span>{engineM.generated.toLocaleString()} tok{/if}
            {#if engineM.tok_s}<span class="csep">·</span>{engineM.tok_s} tok/s{/if}
            {#if engineM.source === 'derived'}<span class="capprox" title="no engine telemetry — estimated from the stream">≈</span>{/if}
          </span>
        {/if}
      </div>
    {:else if cmpFailure}
      <!-- a failed summary leaves NO transcript entry, and pi's own failure hook
           never reaches the bridge: this is the only place its reason survives. -->
      <div class="cmpbox {cmpState.state}" role="status">
        <span class="cmpglyph">{cmpState.state === 'cancelled' ? '⏸' : '✗'}</span>
        <span class="cmphead">
          {cmpState.state === 'cancelled' ? 'Compaction cancelled' : cmpState.state === 'rejected' ? 'Compaction refused' : 'Compaction failed'}
        </span>
        {#if cmpState.reason}<span class="cmpreason">{cmpState.reason}</span>{/if}
        <button class="cmpdismiss" title="Dismiss" on:click={() => clearCompactionState(tab.id)}>×</button>
      </div>
    {/if}
    {/if}
  </div>
</div>

<style>
  .transcript {
    flex: 1;
    overflow-y: auto;
    overflow-anchor: none;
    padding: 18px 0 0;
  }
  .empty {
    text-align: center;
    color: var(--fg-dim);
    margin-top: 18vh;
  }
  .older {
    display: block;
    margin: 10px auto;
    padding: 4px 14px;
    background: transparent;
    border: 1px solid var(--border);
    border-radius: 12px;
    color: var(--fg-dim);
    font-size: 11.5px;
    cursor: pointer;
  }
  button.older:hover {
    color: var(--fg);
    border-color: var(--accent);
  }
  .qbadge {
    font-size: 9.5px;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: var(--fg-dim);
    border: 1px dashed var(--border);
    border-radius: 8px;
    padding: 0 6px;
    line-height: 1.5;
    user-select: none;
    white-space: nowrap;
  }
  .logo {
    font-size: 22px;
    letter-spacing: 0.3em;
    margin-bottom: 8px;
    color: var(--accent);
  }
  .modelrow {
    display: flex;
    justify-content: center;
    justify-content: safe center;
    padding: 0 12px;
    box-sizing: border-box;
  }
  .msg {
    max-width: 860px;
    margin: 0 auto;
    padding: 5px 4px;
    user-select: text;
    cursor: text;
  }
  .msg.user {
    background: var(--bg-user);
    border-left: 2px solid var(--user-accent);
    border-radius: 6px;
  }
  /* engine-injected subagent task results — agent-pink identity (same #ec7ba4
     as @agent labels in Sidebar/InfoPanel/tool cards), never the blue user
     bubble. Failed tasks go red. */
  .msg.subres {
    background: rgba(236, 123, 164, 0.06);
    border-left: 2px solid #ec7ba4;
    border-radius: 6px;
  }
  .msg.subres.suberr {
    background: rgba(244, 135, 113, 0.07);
    border-left-color: var(--err);
  }
  .tnote-desc {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--fg-dim);
  }
  /* extra .msg/.head qualifiers out-rank the :global(.msg:not(.user)) .role
     accent rule that sits later in this stylesheet (same trick as .errole) */
  .msg .head .role.subrole {
    color: #ec7ba4;
  }
  .msg.suberr .head .role.subrole {
    color: var(--err);
  }
  /* collapsed result body */
  .tnote {
    margin: 2px 0;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--bg-code);
  }
  .tnote > summary {
    display: flex;
    gap: 8px;
    align-items: baseline;
    padding: 5px 10px;
    cursor: pointer;
    color: var(--fg-dim);
    font-size: 12px;
    user-select: none;
    list-style: none;
  }
  .tnote > summary::-webkit-details-marker {
    display: none;
  }
  .tnote > summary::before {
    content: '▸';
    flex: none;
    transition: transform 0.12s ease;
  }
  .tnote[open] > summary::before {
    transform: rotate(90deg);
  }
  .tnote > summary:hover {
    color: var(--fg);
  }
  .tnote .tsum {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .tnote .tcount {
    flex: none;
    margin-left: auto;
    font-size: 10.5px;
    opacity: 0.7;
  }
  .tnote-body {
    padding: 2px 10px 8px;
  }
  /* turn-failure tiles — the whole tile reads red (faint red wash, not just
     the side chip). Sources: engine-stamped message errors (inline) and the
     sidecar tab.errors (end of transcript). */
  .msg.errtile {
    background: rgba(244, 135, 113, 0.09);
    border: 1px solid rgba(244, 135, 113, 0.28);
    border-left: 2px solid var(--err);
    border-radius: 6px;
  }
  .errtile .head .role {
    color: var(--err);
  }
  .errtile .body {
    white-space: pre-wrap;
    word-break: break-word;
  }
  .etile-dismiss {
    margin-left: auto;
    background: none;
    border: none;
    color: var(--err);
    cursor: pointer;
    font-size: 16px;
    line-height: 1;
    padding: 0 4px;
    opacity: 0.6;
  }
  .etile-dismiss:hover {
    opacity: 1;
  }
  .errtile-inline {
    display: flex;
    gap: 8px;
    align-items: baseline;
    margin: 6px 0;
    padding: 6px 10px;
    background: rgba(244, 135, 113, 0.09);
    border: 1px solid rgba(244, 135, 113, 0.28);
    border-left: 2px solid var(--err);
    border-radius: 6px;
    font-size: 12.5px;
    line-height: 1.5;
  }
  /* red "Error" head label — extra selectors to out-rank the global
     :global(.msg:not(.user)) .role accent rule (which sits later in this
     stylesheet and would win a specificity tie) */
  .msg .head .role.errole {
    color: var(--err);
  }
  .errtile-inline .etext {
    min-width: 0;
    word-break: break-word;
    white-space: pre-wrap;
  }
  .aborted {
    margin: 4px 0;
    color: var(--fg-dim);
    font-size: 12px;
    font-style: italic;
  }
  /* pending auto-retry countdown under the error tiles */
  .retryline {
    display: flex;
    gap: 8px;
    align-items: baseline;
    max-width: 860px;
    margin: 0 auto;
    padding: 4px 18px;
    color: var(--err);
    font-size: 12px;
  }
  .retryline .rglyph {
    flex: none;
  }
  .retryline .rcancel {
    margin-left: auto;
    background: transparent;
    border: 1px solid var(--border);
    border-radius: 8px;
    color: var(--fg-dim);
    font-size: 10.5px;
    padding: 1px 8px;
    cursor: pointer;
  }
  .retryline .rcancel:hover {
    color: var(--fg);
    border-color: var(--err);
  }
  /* engine-side retry (session.status) — amber instead of red to
     distinguish from the webui's own auto-retry */
  .retryline.engineretry {
    color: #e0a030;
  }
  /* compaction: the running telemetry box and the durable row box.
     Both are accent-bordered so a system event never reads like a reply.
     The label + "no engine to ask" dots are NOT here any more — the Footer's
     .status_indicator owns them. */
  .cmpbox {
    max-width: 860px;
    margin: 6px auto;
    padding: 6px 14px;
    font-size: 12px;
    color: var(--fg-dim);
    border: 1px solid color-mix(in srgb, var(--accent) 35%, #555);
    border-left: 3px solid var(--accent);
    border-radius: 6px;
    background: color-mix(in srgb, var(--accent) 6%, transparent);
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .cmpbox > summary {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    cursor: pointer;
    list-style: none;
  }
  .cmpbox > summary::-webkit-details-marker { display: none; }
  .cmpbox[open] { display: block; }
  .cmpbox .cmphead { color: var(--fg); }
  .cmpbox .cmpcount { margin-left: auto; opacity: 0.6; }
  .cmpbox .cmpbody {
    margin-top: 8px;
    padding-top: 8px;
    border-top: 1px dashed color-mix(in srgb, var(--accent) 30%, transparent);
    color: var(--fg);
  }
  .cmpglyph { color: var(--accent); }
  .cmpglyph.spin { animation: cmpspin 2.4s linear infinite; display: inline-block; }
  @keyframes cmpspin { to { transform: rotate(360deg); } }
  .cmpbox.running .cbar {
    flex: 1;
    min-width: 60px;
    height: 4px;
    border-radius: 2px;
    background: color-mix(in srgb, var(--accent) 18%, transparent);
    overflow: hidden;
  }
  .cmpbox.running .cbar i {
    display: block;
    height: 100%;
    background: var(--accent);
    transition: width 0.6s ease-out;
  }
  .cmpbox .cmpnum { font-variant-numeric: tabular-nums; }
  .cmpbox .cmpnum.dim { opacity: 0.65; }
  .cmpbox .csep { opacity: 0.5; margin: 0 4px; }
  .cmpbox .capprox { opacity: 0.7; margin-left: 4px; }
  .cmpbox.failed,
  .cmpbox.cancelled,
  .cmpbox.rejected {
    border-color: color-mix(in srgb, #e0524f 40%, #555);
    border-left-color: #e0524f;
    background: color-mix(in srgb, #e0524f 7%, transparent);
  }
  .cmpbox.failed .cmpglyph,
  .cmpbox.cancelled .cmpglyph,
  .cmpbox.rejected .cmpglyph { color: #e0524f; }
  .cmpbox .cmpreason { color: var(--fg); opacity: 0.85; }
  .cmpbox .cmpdismiss {
    margin-left: auto;
    background: none;
    border: 0;
    color: inherit;
    cursor: pointer;
    font-size: 14px;
    line-height: 1;
  }
  .erinfo {
    flex: 1;
    min-width: 0;
  }
  .erlink {
    color: #e0a030;
    text-decoration: underline;
  }
  .erlink:hover {
    color: #f0c050;
  }
  .erbtn {
    margin-left: auto;
    background: transparent;
    border: 1px solid var(--border);
    border-radius: 8px;
    color: var(--fg-dim);
    font-size: 10.5px;
    padding: 1px 8px;
    cursor: pointer;
  }
  .erbtn:hover:not(:disabled) {
    color: var(--fg);
    border-color: #e0a030;
  }
  .erbtn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
  .erundo {
    margin-left: 4px;
  }
  /* errored tool calls stay panel-colored — red border + left accent + the ✗
     glyph, but normal text colors (full red is for turn-failure tiles) */
  .toolcard.toolerr {
    border-color: rgba(244, 135, 113, 0.3);
    border-left: 2px solid var(--err);
  }
  .toolcard .errglyph {
    color: var(--err);
  }
  .head {
    display: flex;
    gap: 8px;
    align-items: baseline;
    font-size: 11px;
    color: var(--fg-dim);
    margin-bottom: 4px;
    user-select: none;
  }
  .role {
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }
  :global(.msg:not(.user)) .role {
    color: var(--accent);
  }
  /* right-justified tail of the header row: the stamp sits at the far right
     and the hover-revealed .acts group tucks in to its left, so the timestamp
     never jumps sideways when the actions appear */
  .tail {
    display: inline-flex;
    align-items: baseline;
    gap: 8px;
    margin-left: auto;
  }
  .time {
    color: var(--fg-dim);
    white-space: nowrap;
  }
  /* one block's own token figure (blockChips above). `.est` marks a
     chars-derived estimate, not an engine-reported count. */
  .stat {
    color: var(--fg-dim);
    font-family: var(--mono);
    font-size: 11.5px;
    white-space: nowrap;
  }
  .stat.est {
    opacity: 0.65;
  }
  /* the block's stats sit under its own prose, right-aligned, so a step reads
     as thinking / tool / reply — each with its own number — not as a header
     total for the whole message */
  .blkstats {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 2px;
    user-select: none;
  }
  .model-id {
    font-family: var(--mono);
    color: var(--fg-dim);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 40%;
  }
  .acts {
    display: none;
    gap: 4px;
  }
  .msg:hover .acts {
    display: inline-flex;
  }
  .act {
    background: transparent;
    border: none;
    color: var(--fg-dim);
    cursor: pointer;
    font-size: 11px;
    padding: 0 4px;
    border-radius: 4px;
  }
  .act:hover {
    background: var(--bg-hover);
    color: var(--fg);
  }
  /* rendered markdown */
  .body {
    line-height: 1.55;
    font-size: 13.5px;
    word-wrap: break-word;
  }
  .body :global(pre) {
    background: var(--bg-code);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 10px 12px;
    overflow-x: auto;
    font-size: 12.5px;
    line-height: 1.45;
  }
  .body :global(code) {
    font-family: var(--mono);
    background: var(--bg-code);
    border-radius: 4px;
    padding: 1px 4px;
    font-size: 0.92em;
  }
  .body :global(pre code) {
    background: transparent;
    padding: 0;
  }
  /* The wrapper owns the box (background/border/radius); the <pre> inside only
     scrolls and pads, so the header row reads as part of the block instead of
     floating above it. */
  .transcript :global(.codeblock) {
    position: relative;
    background: var(--bg-code);
    border: 1px solid var(--border);
    border-radius: 6px;
    overflow: hidden;
  }
  .transcript :global(.codeblock pre) {
    background: transparent;
    border: 0;
    border-radius: 0;
    /* the context rules pad the <pre> 10px (8px in .think-body); under a header
       row that reads as a gap, so only the leading half-line is left */
    padding-top: 4px;
  }
  /* header row: language label left, copy button right, hairline underneath */
  .transcript :global(.code-head) {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 0 6px 0 12px;
    border-bottom: 1px solid var(--border);
  }
  .transcript :global(.code-lang) {
    font-family: var(--mono);
    font-size: 10px;
    letter-spacing: 0.04em;
    text-transform: lowercase;
    color: var(--fg-dim);
  }
  /* in a header row the button is just a flex child; with no header (fence had
     no language) it overlays the code's top-right on a matching background */
  .transcript :global(.code-copy) {
    margin-left: auto;
    padding: 1px 6px;
    font-family: var(--mono);
    font-size: 11px;
    line-height: 1.2;
    color: var(--fg-dim);
    background: transparent;
    border: 1px solid transparent;
    border-radius: 4px;
    cursor: pointer;
    opacity: 0.55;
  }
  .transcript :global(.codeblock.nohead > .code-copy) {
    position: absolute;
    top: 6px;
    right: 6px;
    background: var(--bg-code);
    border-color: var(--border);
  }
  /* keep the first line clear of that overlay button */
  .transcript :global(.codeblock.nohead pre) {
    padding-right: 44px;
  }
  .transcript :global(.codeblock:hover .code-copy),
  .transcript :global(.code-copy:focus-visible) {
    opacity: 1;
    color: var(--fg);
  }
  .transcript :global(.codeblock > .code-copy:hover),
  .transcript :global(.codeblock > .code-copy:focus-visible) {
    border-color: var(--fg-dim);
  }
  .body :global(a) {
    color: var(--accent);
  }
  .body :global(table) {
    border-collapse: collapse;
    margin: 8px 0;
    font-size: 12.5px;
    width: fit-content;
    max-width: 100%;
    display: block;
    overflow-x: auto;
  }
  .body :global(th),
  .body :global(td) {
    border: 1px solid var(--border);
    padding: 4px 10px;
    text-align: left;
    white-space: normal;
    overflow-wrap: normal;
    word-wrap: normal;
  }
  .body :global(th) {
    font-weight: 600;
    background: var(--bg-hover);
  }
  .body :global(tr:nth-child(even)) {
    background: var(--bg-hover);
  }
  .toolcard {
    margin: 6px 0;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--bg-panel);
    font-size: 12px;
  }
  details.tool {
    margin: 0;
    font-size: inherit;
  }
  details.tool summary {
    cursor: pointer;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 5px 10px;
    color: var(--fg-dim);
    user-select: none;
  }
  .sum-text {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .tname {
    font-weight: 600;
    color: var(--fg);
  }
  .tname.tc-bash {
    color: var(--warn);
  }
  .tname.tc-edit {
    color: var(--ok);
  }
  .tname.tc-read {
    color: var(--user-accent);
  }
  .tname.tc-search {
    color: var(--accent);
  }
  .tname.tc-web {
    color: var(--tool-web);
  }
  .tname.tc-agent {
    color: var(--tool-agent);
  }
  .tname.tc-question {
    color: var(--tool-question);
  }
  .qwait {
    color: var(--tool-question);
    animation: qpulse 1.6s ease-in-out infinite;
  }
  @keyframes qpulse {
    50% {
      opacity: 0.45;
    }
  }
  .tname.tc-skill {
    color: var(--tool-skill);
  }
  .tname.tc-todo {
    color: var(--tool-todo);
  }
  .tsep {
    opacity: 0.5;
    padding: 0 2px;
  }
  .badge {
    flex: none;
    font-size: 9px;
    font-weight: 600;
    letter-spacing: 0.04em;
    padding: 1px 6px;
    border-radius: 8px;
    background: var(--bg-hover);
    color: var(--fg-dim);
  }
  .badge.warn {
    color: var(--warn);
    box-shadow: inset 0 0 0 1px rgba(204, 167, 0, 0.35);
  }
  /* estimated input-token cost of a tool result (see lib/intokens.ts) */
  .badge.tok.big {
    color: var(--warn);
    box-shadow: inset 0 0 0 1px rgba(204, 167, 0, 0.25);
  }
  .tool-body {
    padding: 8px 10px;
    border-top: 1px solid var(--border);
    display: grid;
    gap: 6px;
  }
  .drow {
    display: flex;
    gap: 8px;
    align-items: baseline;
  }
  .drow.block {
    flex-direction: column;
    gap: 3px;
  }
  .drow .lbl {
    flex: none;
    min-width: 64px;
    color: var(--fg-dim);
    text-transform: uppercase;
    font-size: 10px;
    letter-spacing: 0.05em;
  }
  .drow .val {
    word-break: break-word;
    white-space: pre-wrap;
  }
  .tool-body pre {
    background: transparent;
    margin: 0;
    padding: 0;
    border: none;
    font-size: 11.5px;
    line-height: 1.45;
    white-space: pre-wrap;
    word-break: break-word;
    max-height: none;
  }
  .tool-body pre.patch {
    background: var(--bg-code);
    border-radius: 4px;
    padding: 6px 8px;
    font-size: 11px;
    white-space: pre;
    word-break: normal;
    overflow-x: auto;
  }
  .patch span {
    display: flex;
  }
  .patch .ln {
    display: inline-block;
    min-width: 3.5ch;
    text-align: right;
    padding-right: 8px;
    color: var(--fg-dim);
    opacity: 0.5;
    user-select: none;
    flex-shrink: 0;
    font-size: 10px;
  }
  .patch .lt {
    white-space: pre;
  }
  .patch .add {
    color: var(--ok);
    background: #2ea04326;
  }
  .patch .del {
    color: var(--err);
    background: #f8514926;
  }
  .patch .hunk,
  .patch .meta {
    color: var(--user-accent);
    opacity: 0.85;
  }
  .qa + .qa {
    border-top: 1px dashed var(--border);
    padding-top: 8px;
  }
  .qq {
    font-weight: 600;
    margin-bottom: 4px;
  }
  .opt {
    display: flex;
    gap: 6px;
    align-items: baseline;
    padding: 1.5px 0;
    color: var(--fg-dim);
  }
  .opt.picked {
    color: var(--fg);
  }
  .opt .mark {
    flex: none;
    width: 12px;
    color: var(--ok);
    font-weight: 700;
  }
  .opt:not(.picked) .mark {
    visibility: hidden;
  }
  .odesc {
    color: var(--fg-dim);
    font-weight: 400;
  }
  .toolcard .out {
    margin: 0;
    padding: 10px;
    border-top: 1px dashed var(--border);
    background: transparent;
    font-size: 11.5px;
    line-height: 1.45;
    overflow-x: auto;
    white-space: pre-wrap;
    word-break: break-word;
    color: var(--fg-dim);
  }
  /* a tool that produced nothing still gets the box, so every row reads alike */
  .outbox-empty {
    font-family: var(--mono);
    font-size: 11.5px;
    color: var(--fg-dim);
  }
  /* grep-tool match tally, pinned under the output text */
  .matchcount {
    padding: 0 10px 8px;
    font-family: var(--mono);
    font-size: 11px;
    color: var(--fg-dim);
    opacity: 0.75;
  }
  /* read-tool image thumbnail — visible without expanding the card; click
     opens the full-size lightbox */
  .imgthumb {
    display: block;
    margin: 8px 10px;
    padding: 0;
    width: min(240px, 100%);
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--bg-code);
    overflow: hidden;
    cursor: zoom-in;
  }
  .imgthumb:hover {
    border-color: var(--accent);
  }
  .imgthumb img {
    display: block;
    width: 100%;
    height: auto;
    max-height: 220px;
    object-fit: contain;
  }
  /* user-message attachments (stored file parts): images open the lightbox,
     everything else is a compact filename chip */
  .msgimg {
    display: block;
    margin: 6px 0;
    padding: 0;
    width: min(220px, 100%);
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--bg-code);
    overflow: hidden;
    cursor: zoom-in;
  }
  .msgimg:hover {
    border-color: var(--accent);
  }
  .msgimg img {
    display: block;
    width: 100%;
    height: auto;
    max-height: 200px;
    object-fit: cover;
  }
  .msgfile {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    margin: 3px 8px 3px 0;
    padding: 3px 9px 3px 4px;
    background: var(--bg-panel);
    border: 1px solid var(--border);
    border-radius: 6px;
    vertical-align: middle;
  }
  .msgfile .fext {
    font-family: var(--mono);
    font-size: 9px;
    font-weight: 700;
    letter-spacing: 0.04em;
    color: var(--accent);
    background: rgba(78, 201, 176, 0.08);
    border: 1px solid rgba(78, 201, 176, 0.28);
    border-radius: 4px;
    padding: 2px 4px;
  }
  .msgfile .fname {
    font-family: var(--mono);
    font-size: 11.5px;
    color: var(--fg);
    max-width: 260px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  details.outbox summary {
    display: flex;
    gap: 8px;
    align-items: baseline;
    cursor: pointer;
    padding: 6px 10px 6px 22px;
    border-top: 1px dashed var(--border);
    color: var(--fg-dim);
    font-family: var(--mono);
    font-size: 11.5px;
    user-select: none;
    list-style: none;
    position: relative;
  }
  details.outbox summary::-webkit-details-marker {
    display: none;
  }
  details.outbox summary::before {
    content: '▸';
    position: absolute;
    left: 9px;
  }
  details.outbox[open] summary::before {
    content: '▾';
  }
  details.outbox summary:hover {
    color: var(--fg);
  }
  .outline {
    min-width: 0;
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ocount {
    flex: none;
    opacity: 0.7;
  }
  details.thinking {
    margin: 6px 0;
    border: 1px dashed var(--border);
    border-radius: 6px;
    background: var(--bg-panel);
    font-size: 12px;
  }
  details.thinking summary {
    cursor: pointer;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 5px 10px;
    color: var(--fg-dim);
    user-select: none;
  }
  /* rendered markdown (see .body :global rules above); pre-wrap removed so
     block elements don't double-space against preserved newlines */
  .think-body {
    word-break: break-word;
    color: var(--fg-dim);
    padding: 8px 12px;
    border-top: 1px dashed var(--border);
    max-height: 260px;
    overflow-y: auto;
    line-height: 1.5;
  }
  .think-body :global(> :first-child) {
    margin-top: 0;
  }
  .think-body :global(> :last-child) {
    margin-bottom: 0;
  }
  .think-body :global(p) {
    margin: 0.4em 0;
  }
  .think-body :global(ul),
  .think-body :global(ol) {
    margin: 0.4em 0;
    padding-left: 1.4em;
  }
  .think-body :global(li) {
    margin: 0.15em 0;
  }
  .think-body :global(h1),
  .think-body :global(h2),
  .think-body :global(h3),
  .think-body :global(h4),
  .think-body :global(h5),
  .think-body :global(h6) {
    font-size: 12px;
    font-weight: 600;
    margin: 0.6em 0 0.3em;
  }
  .think-body :global(pre) {
    background: var(--bg-code);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 8px 10px;
    overflow-x: auto;
    font-size: 11.5px;
    line-height: 1.45;
  }
  .think-body :global(code) {
    font-family: var(--mono);
    background: var(--bg-code);
    border-radius: 4px;
    padding: 1px 4px;
    font-size: 0.92em;
  }
  .think-body :global(pre code) {
    background: transparent;
    padding: 0;
  }
  .think-body :global(a) {
    color: var(--accent);
  }
  .think-body :global(blockquote) {
    border-left: 2px solid var(--border);
    margin: 0.4em 0;
    padding-left: 0.8em;
  }

</style>
