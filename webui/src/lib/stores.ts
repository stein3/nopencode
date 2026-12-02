import { get, writable } from 'svelte/store'
import { hist, type OcMessage, type OcQueue } from './api'
import { genTally, inTally } from './gentokens'
import { msgModel } from './util'

// Engine reverts don't delete messages — they mark a revert point on the
// session and the next prompt physically prunes. Until then every client must
// truncate its own view at this boundary.
export interface RevertPoint {
  messageID?: string
  partID?: string
}

export interface Tab {
  id: string // session id — or a local `pending-*` id until first send
  title: string
  // pi only: workspace directory — picked for pending tabs by the new-session
  // dialog, learned from the engine/history for opened ones. Drives the tab
  // bar chip and the sidebar's workspace groups. Absent on opencode engines.
  cwd?: string
  messages: OcMessage[] // loaded window, chronological — NOT necessarily the whole session
  live: boolean // engine-backed vs pure history snapshot
  busy?: boolean
  // engine is generating a compaction summary (session.next.compaction.* SSE)
  // — the transcript shows an inline indicator until ended/idle clears it
  compacting?: boolean
  // refetch pending — INTERNAL fetch bookkeeping (applyMessages uses it to force
  // a swap past the identical-id-set optimization). Never render it: it is set
  // by every background GET /message, so a dot built on it flashes on idle tabs.
  dirty?: boolean
  // turn-failure tiles (SSE session.error). Persisted server-side by
  // chatserver (sidecar webui.db) so they survive reloads; cleared on the
  // next prompt dispatch.
  errors?: { message: string; t: number }[]
  errorsFetched?: boolean // persisted errors loaded for this tab (once per open)
  revert?: RevertPoint | null
  pending?: boolean // not created on the engine yet
  partial?: boolean // older messages exist on the engine but aren't loaded yet
  loadingOlder?: boolean // backfill fetch in flight (transcript shows a spinner)
  loading?: boolean // initial content fetch in flight (shows "Loading…")
  jumpTo?: string // message id the transcript should scroll to once rendered
  // draft text handed to the composer of a not-yet-mounted pane (fork-refill:
  // the forked-from message's text lands editable in the new tab's box)
  prefill?: string
}

// A tab that has no engine session yet: ctrl+t makes a `pending-*` tab and the
// session is created on the first send (App.realizeSession). Nothing keyed by a
// pending id is a real session id, so never hit /session/{id}/* with one.
export function isPendingTab(id?: string | null): boolean {
  return !!id && id.startsWith('pending-')
}

// ---- open-tab persistence (issue #1) --------------------------------------
// Restores the previously-open session tabs (order + active) after a reload.
// pending-* tabs are deliberately excluded (not engine sessions yet); the
// list is capped to bound startup cost (each restore fetches ~80 messages).
const OPEN_TABS_KEY = 'opencode.openTabs'
const OPEN_TABS_CAP = 20

export interface OpenTabsState {
  ids: string[]
  active: string
}

export function loadOpenTabs(): OpenTabsState | null {
  try {
    const raw = localStorage.getItem(OPEN_TABS_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed?.ids)) return null
    const ids = parsed.ids.filter((x: unknown) => typeof x === 'string' && !x.startsWith('pending-'))
    return { ids: ids.slice(0, OPEN_TABS_CAP), active: typeof parsed.active === 'string' ? parsed.active : '' }
  } catch {
    return null
  }
}

function makeTabs() {
  const { subscribe, update, set } = writable<Tab[]>([])
  const { subscribe: subActive, set: setActiveStore } = writable('')
  const openIds = new Set<string>()
  let activeId = ''

  // debounced localStorage write — only the open-set/order/active mutators
  // (open/close/rekey/setActive) call this, never the streaming ones
  let persistTimer: ReturnType<typeof setTimeout> | undefined
  function persistSoon() {
    clearTimeout(persistTimer)
    persistTimer = setTimeout(persistNow, 250)
  }
  function persistNow() {
    let ids: string[] = []
    subscribe((all) => {
      ids = all.map((t) => t.id).filter((id) => !id.startsWith('pending-')).slice(0, OPEN_TABS_CAP)
    })()
    try {
      localStorage.setItem(OPEN_TABS_KEY, JSON.stringify({ v: 1, ids, active: activeId }))
    } catch {
      /* private mode */
    }
  }

  return {
    subscribe,
    active: { subscribe: subActive },
    isopen(id: string) {
      return openIds.has(id)
    },
    open(t: Tab, activate = true) {
      openIds.add(t.id)
      // Snapshot the current global default when the tab first appears. This
      // runs for boot restores, sidebar opens, forks and Ctrl+T alike; a later
      // pick in ANY tab changes `selectedModel` but cannot retarget this tab.
      seedSessionDefault(t.id, get(selectedModel))
      update((tabs) => {
        const i = tabs.findIndex((x) => x.id === t.id)
        if (i >= 0)
          return tabs.map((tab, idx) =>
            idx === i
              ? {
                  ...tab,
                  ...t,
                  // A re-open must never blank a loaded transcript. Callers
                  // pass `messages: []` as "nothing known yet" (openHistory →
                  // openLive chains, boot restore) and refill right after —
                  // but when the refill fails (engine blip) the tab used to
                  // stay EMPTY. An empty incoming list is a placeholder, not a
                  // snapshot; a non-empty one replaces the window as before.
                  messages: t.messages.length || !tab.messages.length ? t.messages : tab.messages,
                }
              : tab,
          )
        return [...tabs, t]
      })
      if (activate) {
        activeId = t.id
        setActiveStore(t.id)
      }
      persistSoon()
    },
    close(id: string) {
      openIds.delete(id)
      update((tabs) => {
        const i = tabs.findIndex((x) => x.id === id)
        const next = tabs.filter((x) => x.id !== id)
        if (activeId === id) {
          activeId = next[Math.min(i, next.length - 1)]?.id ?? ''
          setActiveStore(activeId)
        }
        return next
      })
      persistSoon()
    },
    patch(id: string, p: Partial<Tab>) {
      update((tabs) => tabs.map((t) => (t.id === id ? { ...t, ...p } : t)))
    },
    // swap a placeholder tab for the real session, preserving position
    rekey(oldId: string, next: Tab) {
      openIds.delete(oldId)
      openIds.add(next.id)
      update((all) => all.map((t) => (t.id === oldId ? next : t)))
      if (activeId === oldId) {
        activeId = next.id
        setActiveStore(next.id)
      }
      persistSoon()
    },
    // synchronous read of one tab (for command handlers outside reactivity)
    snapshot(id: string): Tab | undefined {
      let found: Tab | undefined
      subscribe((all) => (found = all.find((t) => t.id === id)))()
      return found
    },
    // Insert-or-update one part in place — the engine sends full snapshots,
    // so this gives us true streaming without a full refetch per token burst.
    upsertPart(sid: string, mid: string, part: any) {
      update((all) =>
        all.map((t) => {
          if (t.id !== sid) return t
          const existing = t.messages.find((x) => x.id === mid)
          // bare base: the message.part.updated event carries only the part —
          // no agent/model info. setMeta fills those from the message.updated
          // event that follows moments later. Do NOT default role here — it
          // causes queued user messages to render as assistant until setMeta
          // arrives. The Transcript renderer handles undefined role gracefully.
          const base =
            existing ??
            { id: mid, time: { created: Date.now() }, parts: [] }
          const others = t.messages.filter((x) => x.id !== mid)
          const parts = [...(base.parts ?? [])]
          const i = parts.findIndex((p) => p.id === part.id)
          if (i >= 0) parts[i] = { ...parts[i], ...part }
          else parts.push(part)
          const updated = { ...base, parts }
          return { ...t, messages: [...others, updated] }
        }),
      )
    },

    // Apply one incremental delta from message.part.delta events.
    appendDelta(sid: string, mid: string, pid: string, field: string, delta: string) {
      update((all) =>
        all.map((t) => {
          if (t.id !== sid) return t
          const m = t.messages.find((x) => x.id === mid)
          if (!m) return t // unknown yet; snapshot/refetch will materialize it
          const parts = (m.parts ?? []).map((p) => {
            if (p.id !== pid) return p
            if (field === 'text' || field === undefined)
              return { ...p, text: (p.text ?? '') + delta }
            if (field === 'metadata' && p.type === 'tool') return p // ignore for now
            return p
          })
          return { ...t, messages: t.messages.map((x) => (x === m ? { ...m, parts } : x)) }
        }),
      )
    },

    // Correct role/metadata once message.updated delivers the authoritative info.
    // Upserts when the message doesn't exist yet (race: message.updated arrived
    // before message.part.updated → upsertPart hasn't created it). Without this,
    // queued user messages would render with no role and fall back to 'opencode'.
    setMeta(sid: string, info: any) {
      if (!info?.id) return
      // assistant info carries flat modelID/providerID, user info nests them
      // under `model` — msgModel reads both so user rows keep their badge
      const mm = msgModel(info)
      update((all) =>
        all.map((t) => {
          if (t.id !== sid) return t
          const existing = t.messages.find((x) => x.id === info.id)
          if (existing) {
            return {
              ...t,
              messages: t.messages.map((x) =>
                x.id === info.id
                  ? {
                      ...x,
                      role: info.role ?? x.role,
                      agent: info.agent ?? x.agent,
                      modelID: mm.modelID ?? x.modelID,
                      providerID: mm.providerID ?? x.providerID,
                      // merge, don't replace: a later event's { created } must not
                      // drop a `completed` stamped by an earlier one
                      time: { ...x.time, ...info.time },
                      error: info.error ?? x.error,
                      // live message.updated carries the per-message token tally;
                      // without this the badge only appears after a refetch
                      tokens: info.tokens ?? x.tokens,
                    }
                  : x,
              ),
            }
          }
          // Message not yet materialized — create it with authoritative metadata
          // including parts from info so it renders correctly before refetch
          const created: any = {
            id: info.id,
            role: info.role ?? 'assistant',
            agent: info.agent ?? undefined,
            modelID: mm.modelID,
            providerID: mm.providerID,
            time: info.time ?? { created: Date.now() },
            error: info.error,
            tokens: info.tokens,
            parts: Array.isArray(info.parts) ? info.parts : [],
          }
          return { ...t, messages: [...t.messages, created] }
        }),
      )
    },
    // Remove one sidecar error tile by index (dismiss button)
    dismissError(id: string, idx: number) {
      update((tabs) =>
        tabs.map((t) => {
          if (t.id !== id) return t
          const errors = [...(t.errors ?? [])]
          errors.splice(idx, 1)
          return { ...t, errors }
        }),
      )
    },
    // Clear all sidecar errors for a session (e.g. on idle — the error
    // condition has resolved; persisted via DELETE on the chatserver)
    clearErrors(id: string) {
      update((tabs) => tabs.map((t) => (t.id === id ? { ...t, errors: [] } : t)))
    },
    setActive(id: string) {
      activeId = id
      setActiveStore(id)
      persistSoon()
    },
    getActive(): string {
      return activeId
    },
    // immediate flush for the restore path (App prunes dead ids after restoring)
    persist: persistNow,
  }
}

export const tabs = makeTabs()

// ---- live per-session metrics (keeps the sidebar fresh for open tabs) ----
// The sidebar's sqlite snapshot only changes on reload; these values are
// maintained from SSE events and message fetches so open sessions show
// current tokens/cost/activity without a manual refresh.
export interface SessionMetrics {
  tokens?: number // context estimate: input+output+reasoning+cache of newest assistant message
  // generated tokens: output+reasoning summed over every assistant message of
  // the session (set only from a COMPLETE message list — a truncated page would
  // under-count and clobber a good value). This is what the sidebar row shows.
  generated?: number
  // fresh prompt tokens: input+cache.write over every assistant message, same
  // complete-list rule as `generated` — the sidebar adds it to `generated` for
  // the row total (gentokens.ts sessTok)
  prompt?: number
  cost?: number // engine-maintained session spend
  updated?: number // last activity, ms epoch
  messages?: number // message count from the live engine view
}

export const sessionMetrics = writable<Record<string, SessionMetrics>>({})

// ---- session parent→children map (for token roll-up in Footer/InfoPanel) ---
// Sidebar builds kidsMap from the full session list; this writable mirrors it
// so other components can compute rolled-up descendant tokens without
// duplicating the session-list fetch.
export const sessionKidMap = writable<Map<string, { id: string; tokens?: number }[]>>(new Map())

export function patchMetrics(sid: string, m: SessionMetrics) {
  if (!sid || sid.startsWith('pending-')) return
  sessionMetrics.update((all) => ({ ...all, [sid]: { ...all[sid], ...m } }))
}

// Sum an engine token object into a context-size estimate. Returns undefined
// when nothing is counted: aborted, empty-step, and provider-silent turns
// permanently leave an ALL-ZERO `tokens` object on the newest assistant
// message — treating that as "0 context" made sessions display "--" / 0%
// forever. Callers fall back to the newest message that actually reported.
export function tokenTally(t?: Record<string, any> | null): number | undefined {
  if (!t) return undefined
  const n =
    (t.input ?? 0) +
    (t.output ?? 0) +
    (t.reasoning ?? 0) +
    ((t.cache?.read ?? 0) + (t.cache?.write ?? 0))
  return n > 0 ? n : undefined
}

// Derive metrics from a raw engine messages payload (info-wrapped or flat).
// `complete` = payload wasn't truncated by a page limit; a truncated list
// must not override the sidebar's true sqlite message_count. `tokens` is
// omitted entirely when no message reported usage so patchMetrics keeps the
// last good value instead of clobbering it.
export function metricsFromMessages(msgs: any[], complete = true): SessionMetrics {
  const list = msgs ?? []
  const out: SessionMetrics = {}
  // generated = sum over ALL assistant messages, not the newest one: engine
  // session totals are cumulative sums of their messages (verified against the
  // engine DB), so a complete fetch reproduces the session's own total exactly.
  if (complete) {
    let gen = 0
    let prompt = 0
    for (const m of list) {
      const info = (m as any).info ?? m
      if ((info?.role ?? 'assistant') !== 'assistant') continue
      gen += genTally(info?.tokens) ?? 0
      prompt += inTally(info?.tokens) ?? 0
    }
    if (gen > 0) out.generated = gen
    if (prompt > 0) out.prompt = prompt
  }
  for (let i = list.length - 1; i >= 0; i--) {
    const info = (list[i] as any).info ?? list[i]
    if (((info?.role ?? 'assistant') !== 'assistant')) continue
    const t = tokenTally(info?.tokens)
    if (t === undefined) continue
    out.tokens = t
    break
  }
  if (complete) out.messages = list.length
  // The activity clock, from the same authoritative payload. Without this the
  // overlay's `updated` had ONE writer — a `session.updated` SSE frame — and a
  // session whose turn ended without one (abort, a compaction that failed, a
  // dropped stream) kept a stale row timestamp that nothing ever overwrote.
  // Same definition as the bridge's `lastActivityMs`: newest user/assistant
  // stamp; a partial page can only under-report, so it is `complete`-gated.
  if (complete) {
    let act = 0
    for (const m of list) {
      const info = (m as any).info ?? m
      const role = info?.role ?? 'assistant'
      if (role !== 'user' && role !== 'assistant') continue
      const t = Number(info?.time?.created) || 0
      if (t > act) act = t
    }
    if (act > 0) out.updated = act
  }
  return out
}

export interface PermRequest {
  id: string
  sessionID?: string
  /** engine field "permission": bash | edit | read | webfetch | ... */
  permission?: string
  patterns?: string[]
  metadata?: Record<string, any>
  tool?: { messageID?: string; callID?: string }
  type?: string
  title?: string
  raw: any
}

// ---- "done & unread" session lights ----
// A session that finished (idle/error) while another tab was being viewed
// gets flagged here so the sidebar shows a green dot until it's opened.
export const sessionUnread = writable<Set<string>>(new Set())

export function markSessionUnread(sid: string) {
  sessionUnread.update((s) => {
    if (s.has(sid)) return s
    const next = new Set(s)
    next.add(sid)
    return next
  })
}

export function clearSessionUnread(sid: string) {
  sessionUnread.update((s) => {
    if (!s.has(sid)) return s
    const next = new Set(s)
    next.delete(sid)
    return next
  })
}

export function preferredDefaultModel(providers: { id: string; models?: Record<string, any> }[]): ModelRef | null {
  // Prefer the `opencode` provider's free tier — generally available and cheap.
  // Avoid the first provider's first model: that's often a local runtime
  // (e.g. lemonade) that isn't running in this environment.
  const opencode = providers.find((p) => p.id === 'opencode')
  if (opencode?.models) {
    // legacy id, kept for back-compat with older engine catalogs
    if (opencode.models['x-preview-f-free']) {
      return { providerID: 'opencode', modelID: 'x-preview-f-free' }
    }
    // current primary free model, then any other free model (ids end in "-free")
    if (opencode.models['hy3-free']) {
      return { providerID: 'opencode', modelID: 'hy3-free' }
    }
    const free = Object.keys(opencode.models).find((id) => id.endsWith('-free'))
    if (free) return { providerID: 'opencode', modelID: free }
    // otherwise the first opencode model
    const first = Object.keys(opencode.models)[0]
    if (first) return { providerID: 'opencode', modelID: first }
  }
  // last resort: first provider's first model
  const first = providers[0]
  if (!first) return null
  const mid = Object.keys(first.models ?? {})[0]
  return mid ? { providerID: first.id, modelID: mid } : null
}

export const permissions = writable<PermRequest[]>([])

// ---- pending question-tool requests (engine blocks the turn until answered) ----
// Shape (v1.18.x GET /question): { id, sessionID, questions: [{question, header,
// options: [{label, description}], multiple?, custom?}], tool?: {messageID, callID} }
export interface PendingQuestion {
  id: string
  sessionID?: string
  questions: any[]
  tool?: { messageID?: string; callID?: string }
}
export const pendingQuestions = writable<PendingQuestion[]>([])
export const sidebarOpen = writable(
  (() => {
    try {
      // On mobile, start closed so the transcript gets the full width; the
      // sidebar is opened via the edge swipe / burger. Desktop keeps it open.
      if (typeof window !== 'undefined' && window.matchMedia('(max-width: 900px)').matches) return false
      return true
    } catch {
      return true
    }
  })(),
)
export const searchQuery = writable('')
export const paletteOpen = writable(false)
// true while a ctrl+x leader chord is armed (drives the WhichKey hint strip)
export const chordPending = writable(false)
export const sessionTodos = writable<Record<string, any[]>>({})

// ---- pending engine queues (steer / follow-up armed during a turn) ----------
// pi holds these; the webui only projects what it is told. `undefined` means
// "never probed", `null` means "this backend has no queue API" (so the strip
// and the steer keybinding stay off). Never written from the composer: a
// client-side copy would be a second queue to reconcile.
export const sessionQueues = writable<Record<string, OcQueue | null>>({})

export function setSessionQueue(sid: string, q: OcQueue | null | undefined) {
  sessionQueues.update((m) => {
    const prev = m[sid]
    if (q === undefined || q === null) return prev === q ? m : { ...m, [sid]: q ?? null }
    const same =
      !!prev &&
      prev.steering.length === q.steering.length &&
      prev.followUp.length === q.followUp.length &&
      prev.steering.every((t, i) => t === q.steering[i]) &&
      prev.followUp.every((t, i) => t === q.followUp[i])
    return same ? m : { ...m, [sid]: q }
  })
}

export function dropSessionQueue(sid: string) {
  sessionQueues.update((m) => (sid in m ? (({ [sid]: _drop, ...rest }) => rest)(m) : m))
}

// ---- display preferences (persisted) ----
export function makePref(key: string, initial = true) {
  const KEY = 'opencode.' + key
  const w = writable<boolean>(
    (() => {
      try {
        const raw = localStorage.getItem(KEY)
        return raw === null ? initial : raw === '1'
      } catch {
        return initial
      }
    })(),
  )
  let cur = false
  w.subscribe((v) => (cur = v))
  function set(v: boolean) {
    w.set(v)
    try {
      localStorage.setItem(KEY, v ? '1' : '0')
    } catch {}
  }
  return { subscribe: w.subscribe, set, toggle: () => set(!cur) }
}

export const showThinking = makePref('showThinking', false) // /thinking expands all blocks
export const showTimestamps = makePref('showTimestamps', true)
export const hideSubagents = makePref('hideSubagents', true) // sidebar: hide @agent sessions by default
export const groupByWorkspace = makePref('groupByWorkspace', true) // sidebar: workspace headers over the session list

// ---- numeric preference helper (same localStorage pattern as makePref) ----
function makePrefNum(key: string, initial: number) {
  const KEY = 'opencode.' + key
  const w = writable<number>(
    (() => {
      try {
        const raw = localStorage.getItem(KEY)
        return raw === null ? initial : Number(raw) || initial
      } catch {
        return initial
      }
    })(),
  )
  w.subscribe((v) => {
    try {
      localStorage.setItem(KEY, String(v))
    } catch {}
  })
  return w
}

// ---- retry preferences (read by retries.ts) ----
export const autoRetry = makePref('autoRetry', true) // enable webui auto-retry for retryable errors
export const retryMaxAttempts = makePrefNum('retryMaxAttempts', 0) // 0 = unlimited
export const retryMaxDelay = makePrefNum('retryMaxDelay', 300) // cap on backoff delay (seconds)

// ---- engine-reported retry state (from session.status SSE events) ----
// The engine retries certain errors server-side (e.g. provider quota with
// retry-after header). These retries are separate from the webui's own
// auto-retry loop. This store tracks the engine's retry status per session
// so Transcript can render a distinct countdown banner.
export interface EngineRetry {
  attempt: number
  message: string
  next?: number // epoch ms of next attempt
  action?: { label?: string; link?: string; title?: string; reason?: string; provider?: string; message?: string }
  ts: number // event timestamp
}
export const engineRetries = writable<Record<string, EngineRetry>>({})

export function patchEngineRetry(sid: string, info: EngineRetry) {
  engineRetries.update((all) => ({ ...all, [sid]: info }))
}
export function clearEngineRetry(sid: string) {
  engineRetries.update((all) => {
    const next = { ...all }
    delete next[sid]
    return next
  })
}

// Hydrate engineRetry entries from the authoritative /session/status poll.
// For each OPEN tab: if the map says retry → patch (refresh ts); otherwise
// if a stale entry exists → clear. Call sites: SSE reconnect, tab-open,
// Sidebar's 10s busy poll.
export function syncEngineRetryFromStatus(
  map: Record<string, { type?: string; attempt?: number; message?: string; action?: any; next?: number }>,
) {
  // read current open tab ids via a snapshot
  let openSids: string[] = []
  tabs.subscribe((all) => { openSids = all.map((t) => t.id) })()
  engineRetries.update((all) => {
    let changed = false
    const next = { ...all }
    for (const sid of openSids) {
      const st = map[sid]
      if (st?.type === 'retry') {
        const existing = next[sid]
        const info: EngineRetry = {
          attempt: st.attempt ?? existing?.attempt ?? 1,
          message: st.message ?? existing?.message ?? 'provider error — retrying',
          next: st.next ?? existing?.next,
          action: st.action ?? existing?.action,
          ts: Date.now(),
        }
        // avoid tab-object swap churn when the data is substantively equal
        if (existing && existing.attempt === info.attempt && existing.message === info.message && existing.next === info.next) continue
        next[sid] = info
        changed = true
      } else if (next[sid]) {
        delete next[sid]
        changed = true
      }
    }
    return changed ? next : all
  })
}

// ---- engine telemetry (SSE session.status type:'engine' + /session/status `engine`)
// The bridge probes the model engine (phase, prefill progress, rate) and
// publishes the SAME shape on both surfaces. The poll is the one that survives a
// dropped stream — catchUp() and Sidebar's 10s tick re-derive live state from
// it — so this store is fed from both, exactly like engineRetries above.
// `source:'derived'` means there was no engine to ask and the bridge estimated
// from the agent's own deltas: render it as approximate. `prompt_total` may be
// null (no prefill bar) rather than a made-up total, and `ambiguous` means the
// engine could not say which session generated what — show no numbers at all.
export interface EngineMetrics {
  source: 'engine' | 'derived'
  at: number
  ambiguous?: boolean
  phase?: string | null
  prompt_read?: number | null
  prompt_total?: number | null
  generated?: number | null
  max_tokens?: number | null
  tok_s?: number | null
  prefill_ms?: number | null
  reused?: number | null // last COMPLETED request only — the engine reports it after the fact
  hit_rate?: number | null
}
export const engineMetrics = writable<Record<string, EngineMetrics>>({})

export function patchEngineMetrics(sid: string, m: EngineMetrics) {
  engineMetrics.update((all) => ({ ...all, [sid]: m }))
}
export function clearEngineMetrics(sid: string) {
  engineMetrics.update((all) => {
    if (!all[sid]) return all
    const next = { ...all }
    delete next[sid]
    return next
  })
}

// Hydrate from the authoritative /session/status poll (same call sites as
// syncEngineRetryFromStatus): SSE reconnect, tab open, the 10s busy poll.
export function syncEngineMetricsFromStatus(map: Record<string, any>) {
  let openSids: string[] = []
  tabs.subscribe((all) => { openSids = all.map((t) => t.id) })()
  engineMetrics.update((all) => {
    let changed = false
    const next = { ...all }
    for (const sid of openSids) {
      const e = map[sid]?.engine
      if (e && typeof e === 'object') {
        const existing = next[sid]
        if (existing && existing.at === e.at && existing.phase === e.phase && existing.generated === e.generated)
          continue
        next[sid] = e as EngineMetrics
        changed = true
      } else if (next[sid]) {
        delete next[sid]
        changed = true
      }
    }
    return changed ? next : all
  })
}

// ---- last compaction outcome (bridge entry.compaction -> /session/status) ----
// pi appends NO transcript entry for a failed or cancelled compaction, and its
// session_compact_failed hook never leaves the extension runner, so this poll
// entry is the only place a summary failure survives into a component. `ok` also
// arrives here — the transcript row is the durable view of that, so the box only
// renders running/terminal states.
export interface CompactionState {
  state: 'running' | 'ok' | 'failed' | 'cancelled' | 'rejected'
  reason?: string | null
  at?: number
  tokensBefore?: number | null
}
export const compactionStates = writable<Record<string, CompactionState>>({})

// A dismissal must OUTLIVE the poll that re-seeds it. The bridge's
// `entry.compaction` is sticky on purpose — pi leaves no durable trace of a
// cancelled/failed summary (no JSONL entry, and its failure hook never leaves
// the extension runner), so that live record is the only thing that survives,
// and the webui re-derives live state from the status poll by design. Deleting
// the store entry (the transcript's ×) was therefore undone by the next 10s
// tick, the sidebar poll and catchUp() on stream re-open: the alert was
// undismissable. The × records a per-session WATERMARK of the record it
// dismissed — the sticky record stays (it is a contract with both bridges, not
// a bug to unwind), but a poll offering an outcome at or before that watermark
// is already seen. Persisted, so a reload does not resurrect it either; a NEW
// compaction carries a later `at` and alerts again.
const CMP_DISMISSED_KEY = 'opencode.compactionDismissed'
interface CmpDismissal {
  at: number // the dismissed record's own `at` (engine clock), 0 if it had none
  sig: string // engine clock is absent -> fall back to the exact outcome
}
const cmpSig = (c: any) => `${c?.state ?? ''}|${c?.reason ?? ''}`
let cmpDismissed: Record<string, CmpDismissal> = (() => {
  try {
    return JSON.parse(localStorage.getItem(CMP_DISMISSED_KEY) || '{}') as Record<string, CmpDismissal>
  } catch {
    return {} /* private mode etc. */
  }
})()

function cmpDismissedSeen(sid: string, c: any): boolean {
  const d = cmpDismissed[sid]
  if (!d) return false
  const at = Number(c.at)
  // compare the engine's clock to the engine's clock — never to Date.now(), the
  // browser may be minutes off the host running the bridge. A record with no
  // usable timestamp can only be matched by its exact outcome.
  if (Number.isFinite(at)) return at <= d.at
  return d.sig === cmpSig(c)
}

function rememberCmpDismissal(sid: string, c: CompactionState) {
  const at = Number(c.at)
  cmpDismissed[sid] = {
    at: Number.isFinite(at) ? Math.max(at, cmpDismissed[sid]?.at ?? 0) : cmpDismissed[sid]?.at ?? 0,
    sig: cmpSig(c),
  }
  // bounded: newest first, and anything older than a bridge's plausible lifetime
  // can no longer come back on a poll
  const cutoff = Date.now() - 30 * 864e5
  const keep = Object.fromEntries(
    Object.entries(cmpDismissed)
      .filter(([s, d]) => s === sid || d.at >= cutoff)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, 200),
  )
  cmpDismissed = keep
  try {
    localStorage.setItem(CMP_DISMISSED_KEY, JSON.stringify(keep))
  } catch {
    /* private mode etc. — the in-memory map still covers this page load */
  }
}

export function patchCompactionState(sid: string, s: CompactionState) {
  compactionStates.update((all) => ({ ...all, [sid]: s }))
}
export function clearCompactionState(sid: string) {
  let cur: CompactionState | undefined
  compactionStates.subscribe((all) => (cur = all[sid]))()
  if (cur) rememberCmpDismissal(sid, cur)
  compactionStates.update((all) => {
    if (!all[sid]) return all
    const next = { ...all }
    delete next[sid]
    return next
  })
}

export function syncCompactionFromStatus(map: Record<string, any>) {
  let openSids: string[] = []
  tabs.subscribe((all) => { openSids = all.map((t) => t.id) })()
  compactionStates.update((all) => {
    let changed = false
    const next = { ...all }
    for (const sid of openSids) {
      const c = map[sid]?.compaction
      if (c && typeof c === 'object') {
        // the × has already seen this outcome — never display it again, and drop
        // a stale copy the SSE path may have put there in the meantime
        if (cmpDismissedSeen(sid, c)) {
          if (next[sid]) {
            delete next[sid]
            changed = true
          }
          continue
        }
        const existing = next[sid]
        if (existing && existing.state === c.state && existing.reason === c.reason && existing.at === c.at) continue
        next[sid] = c as CompactionState
        changed = true
      } else if (next[sid]) {
        delete next[sid]
        changed = true
      }
    }
    return changed ? next : all
  })
}

// ---- theme store (string-valued, not boolean) ----
const THEME_KEY = 'opencode.theme'
export const theme = writable<string>(
  (() => {
    try {
      return localStorage.getItem(THEME_KEY) || 'graphite'
    } catch {
      return 'graphite'
    }
  })(),
)
theme.subscribe((v) => {
  try {
    localStorage.setItem(THEME_KEY, v)
  } catch {}
})

// ---- sidebar: EXPANDED subagent groups (persisted set of parent sessionIDs) ----
// Inverted on purpose: an empty set = every group collapsed (the default), and
// unknown/new parents collapse automatically without any migration.
const SUB_EXPANDED_KEY = 'opencode.subExpanded'
export const subExpanded = (() => {
  let initial = new Set<string>()
  try {
    const raw = localStorage.getItem(SUB_EXPANDED_KEY)
    if (raw) initial = new Set(JSON.parse(raw) as string[])
  } catch {
    /* private mode etc. */
  }
  const w = writable(initial)
  let cur = initial
  w.subscribe((v) => (cur = v))
  return {
    subscribe: w.subscribe,
    toggle(id: string) {
      const next = new Set(cur)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      w.set(next)
      try {
        localStorage.setItem(SUB_EXPANDED_KEY, JSON.stringify([...next]))
      } catch {}
    },
  }
})()

// ---- externally-triggered model picker ----
// A PULSE aimed at ONE pane, not a latch. Every open tab renders its own pane
// and therefore its own ComposerModelPicker (sid = tab id); the old boolean was
// consumed by all of them, so every menu opened at once, and because each
// picker also installs a window capture-phase keydown listener — stopPropagation
// there does NOT stop the sibling listeners on the same target — one keyboard
// selection committed the pick to every open session
// (e2e/embedded/model-chord.test.mjs). Consumers open only when the ACTIVE tab
// is theirs; openModelPicker() clears the flag itself so a pane mounted after
// the chord can never pick the pulse up late.
export const modelPickerOpen = writable(false)

export function openModelPicker() {
  modelPickerOpen.set(true)
  modelPickerOpen.set(false)
}

// ---- settings page (gear button in the sidebar) ----
export const settingsOpen = writable(false)

// ---- rename-session dialog target (sid + current title); null = closed ----
export const renameTarget = writable<{ sid: string; title: string } | null>(null)

// ---- sidebar session-list refresh signal ----
// Bump this counter from any code path that mutates the session list
// (create, rename, cross-client SSE title change) to trigger an immediate
// sidebar reload instead of waiting for the 60 s poll.
export const sessionListDirty = writable(0)

// The list is a SERVER SNAPSHOT (opencode.db / pi's JSONL files) and that
// snapshot LAGS THE WIRE: measured on the bridge, a new session's file existed
// 15 ms after its first SSE frame but /api/history/sessions could not show the
// row for 1510 ms (its file listing is cached, and pi writes a transcript only
// once it has content). So a reload fired ON the event re-fetches the
// PRE-change snapshot and nothing retries — that is why bumping this counter on
// every event looked right and still left the list lagging. Two separate
// signals, because the two cases have opposite timing requirements:
//
//   markSessionListDirty()   WE changed the list and awaited the write — reload
//                            now (a snappy local action must not wait).
//   noteSessionListActivity() the WIRE says some session changed — reload on a
//                            delay, throttled to one per window however many
//                            frames arrive. Each window fires LIST_ACTIVITY_MS
//                            after its FIRST frame and re-arms while activity
//                            continues, so a turn refreshes as it goes AND once
//                            more after the last frame (the settled row).
const LIST_ACTIVITY_MS = 1200
let listTimer: ReturnType<typeof setTimeout> | undefined
let listPending = false
function bumpSessionList() {
  sessionListDirty.update((n) => n + 1)
}
export function markSessionListDirty() {
  bumpSessionList()
}
/**
 * "Some session changed somewhere — the list needs a re-read." Call from ANY
 * session-scoped event, including sessions with no open tab here. Safe to call
 * per frame: it SCHEDULES, it does not fetch.
 */
export function noteSessionListActivity() {
  if (listTimer) {
    listPending = true // still moving: one more window after this one lands
    return
  }
  listTimer = setTimeout(() => {
    listTimer = undefined
    bumpSessionList()
    if (listPending) {
      listPending = false
      noteSessionListActivity()
    }
  }, LIST_ACTIVITY_MS)
}

// ---- full-size image viewer (read-tool thumbnails); null = closed ----
export const lightbox = writable<{ src: string; caption?: string } | null>(null)

// ---- transient toast ----
export const toastMsg = writable('')
let toastTimer: ReturnType<typeof setTimeout> | undefined
export function toast(msg: string, ms = 2600) {
  toastMsg.set(msg)
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => toastMsg.set(''), ms)
}

// ---- command registry reactivity ----
// bumped when engine commands/skills finish loading so menus refresh
export const cmdVersion = writable(0)

// ---- generic dialog (list rows or plain text), driven by commands.ts ----
export interface DialogRow {
  label: string
  desc?: string
  hint?: string
  onPick?: () => void
}
export interface DialogSpec {
  title: string
  rows?: DialogRow[]
  pre?: string // monospace block (diff, status…)
  note?: string
}
export const dialog = writable<DialogSpec | null>(null)

const INFO_KEY = 'opencode.infoOpen'
export const infoOpen = writable(
  (() => {
    try {
      // On mobile, start closed so the transcript gets the full width; the
      // info panel is opened via the edge swipe. Desktop respects persisted.
      if (typeof window !== 'undefined' && window.matchMedia('(max-width: 900px)').matches) return false
      return localStorage.getItem(INFO_KEY) !== '0'
    } catch {
      return true
    }
  })(),
)
export function toggleInfo() {
  infoOpen.update((v) => {
    // symmetric with openDrawer: opening Info closes the Files/Changes drawer
    if (v === false) drawer.update((d) => ({ ...d, open: false }))
    // an explicit toggle owns the space from here on: whatever the drawer
    // suppressed is no longer the drawer's to give back
    infoSuppressed = false
    try {
      localStorage.setItem(INFO_KEY, v ? '0' : '1')
    } catch {}
    return !v
  })
}
export function closeInfo() {
  infoSuppressed = false
  infoOpen.set(false)
  try { localStorage.setItem(INFO_KEY, '0') } catch {}
}

// ---- right drawer: Files | Changes ----------------------------------------
// ONE drawer, two tabs. The webui already stacks three right drawers
// (info, diff, MCP); a fourth is unusable on a phone, so the file browser and
// the diff pane share a host and a segmented control picks which renders.
// Ctrl+D toggles the WHOLE drawer and restores whichever tab was used last
// (drawer.tab already is that, and it is persisted); ctrl+x f pins Files and
// ctrl+x d pins Changes.
export type DrawerTab = 'files' | 'changes'
const DRAWER_TAB_KEY = 'opencode.drawer.tab'

function storedDrawerTab(): DrawerTab {
  // A drawer nobody has switched inside yet opens on FILES: the control that
  // opens it is a folder icon, and 'changes' was only ever the default while this
  // host held a single pane. Since the button and Ctrl+D now RESTORE this value
  // instead of naming a tab, its default is the drawer's front door — so an
  // unrecognised value falls back to Files too, never to the legacy pane.
  let v: string | null = null
  try {
    v = localStorage.getItem(DRAWER_TAB_KEY)
  } catch {}
  return v === 'changes' ? 'changes' : 'files'
}

export const drawer = writable<{ open: boolean; tab: DrawerTab }>({ open: false, tab: storedDrawerTab() })

// The drawer and Info share the right edge (one at a time), so the drawer's
// open HIDES Info — and must hand the space back on close. The latch is not
// "Info was closed" but "the drawer is what closed it": an Info the user closed
// by hand must stay closed (stored.test.ts pins both directions). Deliberately
// module state, not localStorage: it is a trip-level debt, not a preference.
let infoSuppressed = false

function suppressInfo() {
  if (get(infoOpen)) infoSuppressed = true
  infoOpen.set(false)
}

function restoreInfo() {
  if (!infoSuppressed) return
  infoSuppressed = false
  infoOpen.set(true)
}

export function setDrawerTab(tab: DrawerTab) {
  drawer.update((d) => ({ ...d, tab }))
  try { localStorage.setItem(DRAWER_TAB_KEY, tab) } catch {}
}

export function openDrawer(tab: DrawerTab) {
  setDrawerTab(tab)
  // Two right drawers at once crushes the transcript: at a 1280px viewport
  // info + drawer leaves the conversation ~180px wide (caught in the fsbox
  // screenshot, invisible to every overflow assertion). One right drawer at a
  // time — whichever the user asked for last.
  suppressInfo()
  drawer.update((d) => ({ ...d, open: true }))
}

/** Open on `tab`; if that tab is already showing, close (the toggle semantics). */
export function toggleDrawer(tab: DrawerTab) {
  drawer.update((d) => {
    const next = { open: !(d.open && d.tab === tab), tab }
    try { localStorage.setItem(DRAWER_TAB_KEY, tab) } catch {}
    if (next.open) suppressInfo()
    else restoreInfo()
    return next
  })
}

/**
 * Ctrl+D. There is no separate "last used tab" tracker: drawer.tab IS that —
 * setDrawerTab writes it on every switch and persists it, so restoring it after
 * a close is the whole feature. Closes an open drawer, opens a closed one, and
 * never disguises a tab-switch as a toggle.
 */
export function toggleDrawerLast() {
  drawer.update((d) => {
    const next = { open: !d.open, tab: d.tab }
    if (next.open) suppressInfo()
    else restoreInfo()
    return next
  })
}

export function closeDrawer() {
  drawer.update((d) => {
    if (d.open) restoreInfo() // only a real close owes the space back
    return { ...d, open: false }
  })
}

// ---- drawer width (drag to resize) -----------------------------------------
// The drawer may eat the transcript's space down to TRANSCRIPT_FLOOR of the
// viewport and no further — the same 0.28 fsbox-check asserts on the rendered
// layout (main.clientWidth >= viewport * 0.28), and stores.test.ts pins that
// the two numbers have not drifted apart. 340px matches .diffwrap's CSS
// min-width. All the policy is in clampDrawerWidth; the drag handler in App is
// DOM glue around it.
export const TRANSCRIPT_FLOOR = 0.28
export const DRAWER_MIN_WIDTH = 340
const WIDTH_KEY = 'opencode.drawer.width'

export function clampDrawerWidth(px: number, shared: number, viewport: number): number {
  // `shared` is what drawer + transcript currently split (their combined
  // width), so a clamp computed against it stays honest whatever the sidebar is
  // doing. The transcript's share rounds UP: a drawer ceiling of round(641.6)
  // would leave main at 358px, under the 358.4px floor and red in fsbox-check.
  // When the ceiling falls under the floor — a tiny window — the floor wins: an
  // unusable-but-draggable drawer beats one that swallows the screen.
  const floor = Math.ceil(viewport * TRANSCRIPT_FLOOR)
  const ceil = Math.max(DRAWER_MIN_WIDTH, shared - floor)
  return Math.min(Math.max(Math.round(px), DRAWER_MIN_WIDTH), ceil)
}

export const drawerWidth = writable<number | null>(storedDrawerWidth())

export function setDrawerWidth(px: number) {
  drawerWidth.set(px)
}

export function saveDrawerWidth() {
  try {
    localStorage.setItem(WIDTH_KEY, String(get(drawerWidth) ?? ''))
  } catch {}
}

export function storedDrawerWidth(): number | null {
  try {
    const raw = localStorage.getItem(WIDTH_KEY)
    if (raw == null || raw === '') return null
    const n = Number(raw)
    // anything a resize could not have produced is not a width
    return Number.isFinite(n) && n > 0 ? n : null
  } catch {
    return null
  }
}

// Bumped when a turn ends (SSE session.idle). The Files tab re-reads git status
// on this and nothing else: no filesystem watcher, no polling — the transcript
// already says when the agent stopped moving.
export const fsTick = writable(0)
export function bumpFsTick() {
  fsTick.update((n) => n + 1)
}

const MCP_KEY = 'opencode.mcpOpen'
export const mcpOpen = writable(
  (() => {
    try {
      // On small/mobile viewports, never auto-open the MCP panel on load —
      // it dominates the narrow screen. Desktop respects the persisted choice.
      const isMobile = typeof window !== 'undefined' && window.matchMedia('(max-width: 600px)').matches
      if (isMobile) return false
      return localStorage.getItem(MCP_KEY) === '1'
    } catch {
      return false
    }
  })(),
)
export function toggleMcp() {
  mcpOpen.update((v) => {
    try {
      localStorage.setItem(MCP_KEY, v ? '0' : '1')
    } catch {}
    return !v
  })
}
export function closeMcp() {
  mcpOpen.set(false)
  try { localStorage.setItem(MCP_KEY, '0') } catch {}
}

// ---- plugins panel (non-persisted) ----
export const pluginsOpen = writable(false)
export function closePlugins() {
  pluginsOpen.set(false)
}

// ---- selected model (persisted) ----
export interface ModelRef {
  providerID: string
  modelID: string
  variant?: string
}

const MODEL_KEY = 'opencode.model'
function loadModel(): ModelRef | null {
  try {
    const raw = localStorage.getItem(MODEL_KEY)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

function makeModel() {
  const { subscribe, set } = writable<ModelRef | null>(loadModel())
  return {
    subscribe,
    save(m: ModelRef | null) {
      set(m)
      try {
        if (m) localStorage.setItem(MODEL_KEY, JSON.stringify(m))
        else localStorage.removeItem(MODEL_KEY)
      } catch {
        /* private mode */
      }
    },
  }
}

export const selectedModel = makeModel()

// ---- per-session DEFAULT model (the global picker, frozen at tab open) ----
// `selectedModel` is still written by every pick: it is the default for the NEXT
// new session. It must NOT remain the live fallback for tabs that are already
// open — otherwise a pick in one pane changes the model of every other pane
// whose engine has no model to report (or which is still a pending tab).
// Each tab therefore snapshots the default when it opens; the snapshot is
// persisted so a reload with a newer global cannot move it either.
const SESSION_DEFAULTS_KEY = 'opencode.sessionDefaults'
const SESSION_DEFAULTS_CAP = 200

function loadSessionDefaults(): Record<string, ModelRef> {
  try {
    const raw = localStorage.getItem(SESSION_DEFAULTS_KEY)
    const obj = raw ? JSON.parse(raw) : null
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      const out: Record<string, ModelRef> = {}
      for (const [k, v] of Object.entries(obj))
        if (k && v && typeof v === 'object' && typeof (v as any).providerID === 'string' && typeof (v as any).modelID === 'string')
          out[k] = v as ModelRef
      return out
    }
  } catch {
    /* private mode */
  }
  return {}
}

function persistSessionDefaults(all: Record<string, ModelRef>) {
  try {
    localStorage.setItem(SESSION_DEFAULTS_KEY, JSON.stringify(all))
  } catch {
    /* private mode */
  }
}

export const sessionDefaults = writable<Record<string, ModelRef>>(loadSessionDefaults())

export function sessionDefault(sid: string): ModelRef | undefined {
  if (!sid) return undefined
  let v: ModelRef | undefined
  sessionDefaults.subscribe((all) => (v = all[sid]))()
  return v
}

function writeSessionDefault(sid: string, model: ModelRef | undefined, overwrite: boolean) {
  if (!sid || !model) return
  sessionDefaults.update((all) => {
    if (!overwrite && all[sid]) return all
    const next: Record<string, ModelRef> = { ...all, [sid]: model }
    const keys = Object.keys(next)
    for (const k of keys.slice(0, Math.max(0, keys.length - SESSION_DEFAULTS_CAP))) delete next[k]
    persistSessionDefaults(next)
    return next
  })
}

// First time a tab is seen: remember the default AS IT IS THEN. A stored
// snapshot wins — it was made on an earlier visit for this same session.
export function seedSessionDefault(sid: string, model: ModelRef | null | undefined) {
  writeSessionDefault(sid, model ?? undefined, false)
}

// The engine is authoritative for a session's model. When it reports one,
// refresh the snapshot too: if it later goes silent, that last known model is
// a better fallback than whatever the global picker happens to say now.
export function syncSessionDefault(sid: string, model: ModelRef | undefined) {
  writeSessionDefault(sid, model, true)
}

function dropSessionDefault(sid: string) {
  sessionDefaults.update((all) => {
    if (!(sid in all)) return all
    const next = { ...all }
    delete next[sid]
    persistSessionDefaults(next)
    return next
  })
}

// A pending-* tab realized into a real session: carry its snapshot across the
// id swap (call right after tabs.rekey).
export function rekeySessionDefault(oldId: string, newId: string) {
  if (!oldId || oldId === newId) return
  const cur = sessionDefault(oldId)
  if (!cur) return
  writeSessionDefault(newId, cur, true)
  dropSessionDefault(oldId)
}

// Called by both model pickers on mount. The FIRST usable model is a true
// default and applies to tabs already open; later explicit picks only move
// `selectedModel` for future sessions and never touch an existing snapshot.
export function ensureDefaultModel(providers: { id: string; models?: Record<string, any> }[]) {
  if (get(selectedModel)) return
  const def = preferredDefaultModel(providers)
  if (!def) return
  selectedModel.save(def)
  let ids: string[] = []
  tabs.subscribe((all) => (ids = all.map((t) => t.id)))()
  for (const id of ids) seedSessionDefault(id, def)
}

// ---- per-session agent pick (composer "agent for new messages") ----
// Scoped to ONE session on purpose: a pick must never leak into other tabs or
// new sessions. Keyed by tab/session id; a missing key = Auto = omit the
// `agent` field from the prompt payload so the engine uses that session's
// default. Written ONLY by explicit user picks in AgentPicker — never echo
// session.agent / SSE session.updated data back into it. Persisted per
// session (recency-pruned) so reloading mid-task keeps the session's pick.
const SESSION_AGENTS_KEY = 'opencode.sessionAgents'
const SESSION_AGENTS_CAP = 200

function loadSessionAgents(): Record<string, string> {
  try {
    const raw = localStorage.getItem(SESSION_AGENTS_KEY)
    const obj = raw ? JSON.parse(raw) : null
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      const out: Record<string, string> = {}
      for (const [k, v] of Object.entries(obj)) if (k && typeof v === 'string') out[k] = v
      return out
    }
  } catch {
    /* private mode */
  }
  return {}
}

function persistSessionAgents(all: Record<string, string>) {
  try {
    localStorage.setItem(SESSION_AGENTS_KEY, JSON.stringify(all))
  } catch {
    /* private mode */
  }
}

export const sessionAgents = writable<Record<string, string>>(loadSessionAgents())

// Sync read for send paths outside Svelte reactivity (Composer.submit,
// retries.fire). Always keyed by the REAL session id being prompted.
export function sessionAgent(sid: string): string | undefined {
  if (!sid) return undefined
  let v: string | undefined
  sessionAgents.subscribe((all) => (v = all[sid]))()
  return v
}

// Insertion order doubles as recency order: the picked sid is re-appended
// last and the oldest entries past the cap fall off.
export function setSessionAgent(sid: string, agent: string | undefined) {
  if (!sid) return
  sessionAgents.update((all) => {
    const next: Record<string, string> = {}
    for (const [k, v] of Object.entries(all)) if (k !== sid) next[k] = v
    if (agent) next[sid] = agent
    const keys = Object.keys(next)
    for (const k of keys.slice(0, Math.max(0, keys.length - SESSION_AGENTS_CAP))) delete next[k]
    persistSessionAgents(next)
    return next
  })
}

// A pending-* tab realized into a real session: carry its pick across the id
// swap (call right after tabs.rekey).
export function rekeySessionAgent(oldId: string, newId: string) {
  if (!oldId || oldId === newId) return
  const cur = sessionAgent(oldId)
  if (cur === undefined) return
  setSessionAgent(newId, cur)
  setSessionAgent(oldId, undefined)
}

// ---- per-session variant pick (thinking level) ----
// Same pattern as sessionAgents/sessionModels: scoped to ONE session, keyed
// by tab/session id. A missing key = no variant override (engine default).
// A stored EMPTY STRING is an explicit "use the model default": it is not
// nullish, so `sessionVariant(sid) ?? model.variant` stops there, and every
// send path omits a falsy variant from the body — i.e. an explicit clear
// beats a variant carried on the model ref. Written ONLY by explicit user
// picks in the thinking / model pickers.
const SESSION_VARIANTS_KEY = 'opencode.sessionVariants'
const SESSION_VARIANTS_CAP = 200

function loadSessionVariants(): Record<string, string> {
  try {
    const raw = localStorage.getItem(SESSION_VARIANTS_KEY)
    const obj = raw ? JSON.parse(raw) : null
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      const out: Record<string, string> = {}
      for (const [k, v] of Object.entries(obj)) if (k && typeof v === 'string') out[k] = v
      return out
    }
  } catch {
    /* private mode */
  }
  return {}
}

function persistSessionVariants(all: Record<string, string>) {
  try {
    localStorage.setItem(SESSION_VARIANTS_KEY, JSON.stringify(all))
  } catch {
    /* private mode */
  }
}

export const sessionVariants = writable<Record<string, string>>(loadSessionVariants())

export function sessionVariant(sid: string): string | undefined {
  if (!sid) return undefined
  let v: string | undefined
  sessionVariants.subscribe((all) => (v = all[sid]))()
  return v
}

export function setSessionVariant(sid: string, variant: string | undefined) {
  if (!sid) return
  sessionVariants.update((all) => {
    const next: Record<string, string> = {}
    for (const [k, v] of Object.entries(all)) if (k !== sid) next[k] = v
    if (variant !== undefined) next[sid] = variant
    const keys = Object.keys(next)
    for (const k of keys.slice(0, Math.max(0, keys.length - SESSION_VARIANTS_CAP))) delete next[k]
    persistSessionVariants(next)
    return next
  })
}

export function rekeySessionVariant(oldId: string, newId: string) {
  if (!oldId || oldId === newId) return
  const cur = sessionVariant(oldId)
  if (cur === undefined) return
  setSessionVariant(newId, cur)
  setSessionVariant(oldId, undefined)
}

// ---- per-session model pick (composer "model for new messages") ----
// Same pattern as sessionAgents: scoped to ONE session, keyed by tab/session
// id. A missing key falls back to the global `selectedModel` (or the engine
// config default). Written ONLY by explicit user picks in ComposerModelPicker.
// Persisted per session so reloading mid-task keeps the session's pick.
const SESSION_MODELS_KEY = 'opencode.sessionModels'
const SESSION_MODELS_CAP = 200

function loadSessionModels(): Record<string, ModelRef> {
  try {
    const raw = localStorage.getItem(SESSION_MODELS_KEY)
    const obj = raw ? JSON.parse(raw) : null
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      const out: Record<string, ModelRef> = {}
      for (const [k, v] of Object.entries(obj))
        if (k && typeof v === 'object' && v && typeof (v as any).providerID === 'string' && typeof (v as any).modelID === 'string')
          out[k] = v as ModelRef
      return out
    }
  } catch {
    /* private mode */
  }
  return {}
}

function persistSessionModels(all: Record<string, ModelRef>) {
  try {
    localStorage.setItem(SESSION_MODELS_KEY, JSON.stringify(all))
  } catch {
    /* private mode */
  }
}

export const sessionModels = writable<Record<string, ModelRef>>(loadSessionModels())

// Sync read for send paths outside Svelte reactivity (Composer.submit,
// retries.fire). Always keyed by the REAL session id being prompted.
export function sessionModel(sid: string): ModelRef | undefined {
  if (!sid) return undefined
  let v: ModelRef | undefined
  sessionModels.subscribe((all) => (v = all[sid]))()
  return v
}

// Insertion order doubles as recency order: the picked sid is re-appended
// last and the oldest entries past the cap fall off.
export function setSessionModel(sid: string, model: ModelRef | undefined) {
  if (!sid) return
  sessionModels.update((all) => {
    const next: Record<string, ModelRef> = {}
    for (const [k, v] of Object.entries(all)) if (k !== sid) next[k] = v
    if (model) next[sid] = model
    const keys = Object.keys(next)
    for (const k of keys.slice(0, Math.max(0, keys.length - SESSION_MODELS_CAP))) delete next[k]
    persistSessionModels(next)
    return next
  })
}

// A pending-* tab realized into a real session: carry its pick across the id
// swap (call right after tabs.rekey).
export function rekeySessionModel(oldId: string, newId: string) {
  if (!oldId || oldId === newId) return
  const cur = sessionModel(oldId)
  if (cur === undefined) return
  setSessionModel(newId, cur)
  setSessionModel(oldId, undefined)
}

// ---- the session's model AS THE ENGINE KNOWS IT (not persisted) ----
// Cross-client coordination: the engine persists the session's active model
// (GET /session/{id}.model — set by every prompt that carries one, from any
// client), so each client re-reads it on tab open instead of trusting its own
// localStorage. Cache only, refreshed on every open, never written by user
// picks: `sessionModels` (an explicit pick on THIS device) stays ahead of it
// in every read chain, so hydration can never clobber a fresh pick — that was
// the old "model didn't stick" bug, which wrote session.model into
// `selectedModel` itself.
export const sessionSyncedModels = writable<Record<string, ModelRef>>({})

// Sync read for send paths outside Svelte reactivity (Composer.submit,
// retries.fire).
export function sessionSynced(sid: string): ModelRef | undefined {
  if (!sid) return undefined
  let v: ModelRef | undefined
  sessionSyncedModels.subscribe((all) => (v = all[sid]))()
  return v
}

export function setSessionSynced(sid: string, model: ModelRef | undefined) {
  if (!sid) return
  sessionSyncedModels.update((all) => {
    if (!model) {
      if (!(sid in all)) return all
      const next = { ...all }
      delete next[sid]
      return next
    }
    return { ...all, [sid]: model }
  })
}

// Engine ModelRef is {providerID, id, variant?} and reports variant:"default"
// whenever no variant is set — treat that as unset so a variant-less model
// never gets an explicit "default" it might reject.
export function refFromEngine(
  m?: { providerID?: string; id?: string; variant?: string } | null,
): ModelRef | undefined {
  if (!m?.providerID || !m?.id) return undefined
  return {
    providerID: m.providerID,
    modelID: m.id,
    ...(m.variant && m.variant !== 'default' ? { variant: m.variant } : {}),
  }
}

// Precedence for the NEXT prompt: this device's explicit pick > the engine's
// session model (any client's last prompt) > the model this tab snapshotted
// when it opened > the global picker (only for a tab with no snapshot).
// Every send path goes through this so they can't drift apart.
export function effectiveSessionModel(
  sid: string,
  global: ModelRef | null | undefined,
): ModelRef | undefined {
  return sessionModel(sid) ?? sessionSynced(sid) ?? sessionDefault(sid) ?? global ?? undefined
}

// ---- recently used models (persisted, most recent first) ----
const RECENTS_KEY = 'opencode.modelRecents'
const RECENTS_CAP = 6

function loadRecentsRaw(): ModelRef[] {
  try {
    const raw = localStorage.getItem(RECENTS_KEY)
    const arr = raw ? JSON.parse(raw) : []
    return Array.isArray(arr)
      ? arr.filter((m) => m && typeof m.providerID === 'string' && typeof m.modelID === 'string')
      : []
  } catch {
    return []
  }
}

// store (not a plain localStorage read) so consumers' reactive statements re-run
// on recordRecent — functions reading localStorage are invisible to the Svelte compiler
export const recentModels = writable<ModelRef[]>(loadRecentsRaw())

// call only from user actions (same invariant as selectedModel) — never from SSE echoes
export function recordRecent(m: ModelRef) {
  recentModels.update((list) => {
    const next = [m, ...list.filter((r) => r.providerID !== m.providerID || r.modelID !== m.modelID)].slice(
      0,
      RECENTS_CAP,
    )
    try {
      localStorage.setItem(RECENTS_KEY, JSON.stringify(next))
    } catch {
      /* private mode */
    }
    return next
  })
}

// Variant helpers for the providers cache (fetched once per picker open).
// A model's "variants" ARE its selectable thinking levels; `description` is
// passed through when the engine supplies one (menu hint only), and
// `isDefault` marks the level the engine itself calls the default — opencode
// ships a `default` variant id and reports `variant:"default"` when nothing is
// set, so it is an entry of the ladder, NOT an extra row the client invents.
export interface VariantInfo {
  id: string
  label: string
  description?: string
  isDefault?: boolean
}
export type VariantMap = Record<string, VariantInfo[]>
export function extractVariants(providers: { id: string; models?: Record<string, any> }[]): VariantMap {
  const out: VariantMap = {}
  for (const p of providers) {
    for (const [mid, m] of Object.entries(p.models ?? {})) {
      const variants = (m as any).variants
      if (variants && typeof variants === 'object') {
        const list = Object.keys(variants)
          .filter((v) => !variants[v]?.disabled)
          .map((v) => ({
            id: v,
            label: typeof variants[v]?.label === 'string' ? variants[v].label : v,
            ...(typeof variants[v]?.description === 'string' ? { description: variants[v].description } : {}),
            ...(variants[v]?.default === true || v === 'default' ? { isDefault: true } : {}),
          }))
        if (list.length) out[`${p.id}/${mid}`] = list
      }
    }
  }
  return out
}

// Is this thinking level still valid for this model? A pick made against one
// model must not leak to another that never offered it.
export function variantValidFor(map: VariantMap, key: string, variant: string | undefined): boolean {
  if (!variant) return true
  return !!map[key]?.some((v) => v.id === variant)
}

export function clearRecentModels() {
  recentModels.set([])
  try {
    localStorage.removeItem(RECENTS_KEY)
  } catch {
    /* private mode */
  }
}

// ---- per-session metadata (stars, tags) ------------------------------------
// Server is the source of truth; localStorage is a boot cache for instant
// paint plus a one-time migration source for legacy client-only data.
export interface SessionMeta {
  star?: boolean
  tag?: string
}

const SESSION_META_KEY = 'opencode.sessionMeta'
const SESSION_META_CAP = 200

function loadSessionMeta(): Record<string, SessionMeta> {
  try {
    const raw = localStorage.getItem(SESSION_META_KEY)
    const obj = raw ? JSON.parse(raw) : null
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      const out: Record<string, SessionMeta> = {}
      let changed = false
      for (const [k, v] of Object.entries(obj)) {
        if (k && typeof v === 'object' && v !== null) {
          const vObj = v as Record<string, any>
          // legacy migration: folder > tags[0] → tag
          const tag = vObj.tag ?? vObj.folder ?? (Array.isArray(vObj.tags) && vObj.tags.length ? vObj.tags[0] : undefined)
          const migrated: SessionMeta = {
            ...(vObj.star && { star: true }),
            ...(tag && { tag }),
          }
          if (JSON.stringify(migrated) !== JSON.stringify(vObj)) changed = true
          out[k] = migrated
        }
      }
      if (changed) persistSessionMeta(out)
      return out
    }
  } catch {
    /* private mode */
  }
  return {}
}

// Cache-write — persists the local snapshot so a fast reload has instant data.
// The recency cap is applied HERE ONLY (a localStorage size bound): insertion
// order is recency (mutators re-append the touched sid), so we keep the newest
// CAP keys. It must NEVER prune the in-memory store — evicting a tagged/starred
// entry there makes the session look untagged to the sidebar filters until the
// next server hydrate (bug: tagging one session while the "untagged" filter was
// active evicted the oldest entries and they flooded back into the view).
function persistSessionMeta(all: Record<string, SessionMeta>) {
  try {
    const keys = Object.keys(all)
    const skip = Math.max(0, keys.length - SESSION_META_CAP)
    const capped: Record<string, SessionMeta> = {}
    for (let i = skip; i < keys.length; i++) capped[keys[i]] = all[keys[i]]
    localStorage.setItem(SESSION_META_KEY, JSON.stringify(capped))
  } catch {
    /* private mode */
  }
}

export const sessionMeta = writable<Record<string, SessionMeta>>(loadSessionMeta())

// Sync read for paths outside Svelte reactivity
export function getSessionMeta(sid: string): SessionMeta | undefined {
  if (!sid) return undefined
  let v: SessionMeta | undefined
  sessionMeta.subscribe((all) => (v = all[sid]))()
  return v
}

// Recency-capped mutation — re-appends the sid as most-recently-updated
function mutateMeta(sid: string, patch: SessionMeta) {
  if (!sid) return
  sessionMeta.update((all) => {
    const next: Record<string, SessionMeta> = {}
    for (const [k, v] of Object.entries(all)) if (k !== sid) next[k] = v
    next[sid] = { ...all[sid], ...patch }
    persistSessionMeta(next)
    return next
  })
}

export function toggleStar(sid: string) {
  if (!sid || sid.startsWith('pending-')) return
  const newStarred = !getSessionMeta(sid)?.star
  sessionMeta.update((all) => {
    const cur = all[sid]
    const starred = !(cur?.star)
    const next: Record<string, SessionMeta> = {}
    for (const [k, v] of Object.entries(all)) if (k !== sid) next[k] = v
    if (starred) next[sid] = { ...cur, star: true }
    else if (cur) {
      const { star: _, ...rest } = cur
      if (rest.tag) next[sid] = rest
    }
    persistSessionMeta(next)
    return next
  })
  hist.setSessionMeta(sid, { star: newStarred }).catch(() => toast('star save failed'))
}

export function setTag(sid: string, tag?: string) {
  if (!sid || sid.startsWith('pending-')) return
  if (tag !== undefined) {
    // Setting a tag — merge via mutateMeta
    mutateMeta(sid, { tag })
  } else {
    // Clearing tag — remove the tag field; drop the sid entry entirely when
    // no star remains (mirrors toggleStar's unstar cleanup)
    sessionMeta.update((all) => {
      const cur = all[sid]
      const next: Record<string, SessionMeta> = {}
      for (const [k, v] of Object.entries(all)) if (k !== sid) next[k] = v
      if (cur) {
        const { tag: _, ...rest } = cur
        if (rest.star) next[sid] = rest
      }
      persistSessionMeta(next)
      return next
    })
  }
  hist.setSessionMeta(sid, { tag: tag ?? null }).catch(() => toast('tag save failed'))
}

// Collect all unique tag values across all sessions
export function allTags(meta: Record<string, SessionMeta>): string[] {
  const set = new Set<string>()
  for (const v of Object.values(meta)) {
    if (v.tag) set.add(v.tag)
  }
  return [...set].sort()
}

// ---- server-backed meta: apply authoritative state from the session list ----
// Called on every sidebar session-list load. The localStorage cache provides
// instant paint at boot; this replaces it with server truth. A one-time
// migration pushes any legacy local-only meta not yet on the server.
let metaMigrated = (() => {
  try { return localStorage.getItem('opencode.sessionMetaMigrated') === '1' }
  catch { return false }
})()

export function applyServerMeta(list: { id: string; star?: boolean; tag?: string }[]) {
  // Start from the EXISTING store so local-only entries (optimistic updates
  // whose PUTs haven't landed yet) survive the merge.  Only entries present
  // in the server list are overwritten; absent entries stay as-is.
  let cur: Record<string, SessionMeta> = {}
  sessionMeta.subscribe((all) => { cur = all })()

  const next: Record<string, SessionMeta> = { ...cur }

  for (const s of list) {
    const m: SessionMeta = {}
    if (s.star === true) m.star = true
    if (s.tag) m.tag = s.tag
    if (m.star || m.tag) next[s.id] = m
    else delete next[s.id] // server says no star+tag → remove
  }

  // One-time migration: push locally-cached meta not yet on the server
  if (!metaMigrated) {
    for (const [sid, m] of Object.entries(cur)) {
      if (next[sid]) continue // server already has this entry
      if (m.star || m.tag) {
        next[sid] = m
        hist.setSessionMeta(sid, { star: !!m.star, tag: m.tag ?? null }).catch(() => {})
      }
    }
    metaMigrated = true
    try { localStorage.setItem('opencode.sessionMetaMigrated', '1') } catch {}
  }

  sessionMeta.set(next)
  persistSessionMeta(next)
}

// Remove a session's meta on delete — local cache + server
export function dropSessionMeta(sid: string) {
  if (!sid || sid.startsWith('pending-')) return
  sessionMeta.update((all) => {
    const next: Record<string, SessionMeta> = {}
    for (const [k, v] of Object.entries(all)) if (k !== sid) next[k] = v
    persistSessionMeta(next)
    return next
  })
  hist.deleteSessionMeta(sid)
}

// ---- destructive: wipe every local preference --------------------------------
// Every app key in localStorage is namespaced `opencode.` (prefs, model/agent
// picks, recents, open-tab restore, expanded subagent groups), so the settings
// page's "clear all local data" only removes those — anything else on the
// origin is left alone. Server-side sessions are untouched. Stars/tags are
// server-backed and survive this wipe (only the localStorage cache + migration
// flag are cleared). The caller should location.reload() right after so stores
// re-seed from the clean state.
export function clearLocalData() {
  try {
    const doomed: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (k && k.startsWith('opencode.')) doomed.push(k)
    }
    for (const k of doomed) localStorage.removeItem(k)
  } catch {
    /* private mode */
  }
}
