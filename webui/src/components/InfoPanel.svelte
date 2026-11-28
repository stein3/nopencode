<script lang="ts">
  import { onMount } from 'svelte'
  import { oc, hist, type HistSession } from '../lib/api'
  import { RECENT_PAGE } from '../lib/sse'
  import {
    selectedModel,
    sessionModels,
    sessionSyncedModels,
    sessionDefaults,
    sessionTodos,
    sessionMetrics,
    sessionKidMap,
    metricsFromMessages,
    permissions,
    pendingQuestions,
    sessionUnread,
    sessionListDirty,
    infoOpen,
    closeInfo,
    toast,
  } from '../lib/stores'
  import { relTime } from '../lib/util'
  import { toolOutputOf } from '../lib/outpreview'
  import { fmtTok, promptTally, toolTokRollup } from '../lib/intokens'
  import type { Tab } from '../lib/stores'
  import SidePanel from './SidePanel.svelte'

  export let tab: Tab | null
  // linked-session rows open the child session (App wires this to openHistory)
  export let onOpen: ((id: string) => void) | undefined = undefined

  // MCP + Plugins
  let mcpServers: Record<string, any> = {}
  let pluginState: Record<string, boolean> = {}
  let pluginList: string[] = []

  const PLUGIN_STATE_KEY = 'opencode.plugin.enabled'
  function readPluginState(): Record<string, boolean> {
    try { return JSON.parse(localStorage.getItem(PLUGIN_STATE_KEY) || '{}') } catch { return {} }
  }
  function writePluginState(state: Record<string, boolean>) {
    try { localStorage.setItem(PLUGIN_STATE_KEY, JSON.stringify(state)) } catch {}
  }

  function togglePlugin(name: string) {
    pluginState[name] = !(pluginState[name] ?? true)
    pluginState = pluginState
    writePluginState(pluginState)
    toast(`${name} ${pluginState[name] ? 'enabled' : 'disabled'}`)
  }

  let cost = 0
  // live SSE tallies (sessionMetrics) take precedence; fetchedTokens seeds
  // sessions with no SSE traffic yet. See tokenTally for why zero tallies are
  // skipped instead of shown as "0 context".
  let fetchedTokens = 0
  let limit = 0
  let fetchedTodos: any[] = []
  // Input-side cost of the fetched page of history (see lib/intokens.ts):
  // `fresh` = prompt tokens the provider had to process, `cached` = prompt cache
  // re-reads, `top` = which tools injected the most, `n` = tool results seen.
  let pStats = { fresh: 0, cached: 0, top: [] as { tool: string; tokens: number; calls: number }[], n: 0, msgs: 0 }

  function fmtK(n: number): string {
    if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M'
    if (n >= 1000) return Math.round(n / 1000) + 'K'
    return String(n)
  }

  function clearVals() {
    cost = 0
    fetchedTokens = 0
    fetchedTodos = []
    pStats = { fresh: 0, cached: 0, top: [], n: 0, msgs: 0 }
  }

  // Sum the prompt side over one page of messages. Deliberately per-page, not
  // session-lifetime: oc.messages() is capped at RECENT_PAGE, and a number that
  // quietly meant "some of the session" would be worse than one that is honest
  // about its window (the label prints pStats.msgs).
  function promptStatsOf(msgs: any[]): typeof pStats {
    let fresh = 0
    let cached = 0
    let n = 0
    const parts: { tool?: string; out?: string }[] = []
    for (const m of msgs ?? []) {
      const info = (m as any).info ?? m
      const pt = promptTally(info?.tokens)
      if (pt) {
        fresh += pt.fresh
        cached += pt.cached
      }
      // engine payloads carry parts BESIDE info (`{info, parts}`); history rows
      // are flat, so parts hang off the row itself
      for (const p of (m as any).parts ?? info?.parts ?? []) {
        if (p.type !== 'tool') continue
        const out = toolOutputOf(p.state)
        if (!out) continue
        n++
        parts.push({ tool: p.tool, out })
      }
    }
    return { fresh, cached, top: toolTokRollup(parts).slice(0, 3), n, msgs: (msgs ?? []).length }
  }

  const keyOf = (t: Tab | null) => `${t?.id ?? ''}:${t?.busy ? 1 : 0}`

  async function refresh() {
    const cur = tab
    if (!cur?.id || !cur.live || cur.pending) {
      // pure-history snapshot or not created on the engine yet: no data
      clearVals()
      return
    }
    const myKey = keyOf(cur)
    try {
      const [sess, msgs, td] = await Promise.all([
        oc.session(cur.id),
        oc.messages(cur.id, RECENT_PAGE),
        oc.todos(cur.id),
      ])
      // discard a stale response if the panel switched sessions meanwhile
      if (keyOf(tab) !== myKey) return
      cost = sess?.cost ?? 0
      fetchedTodos = Array.isArray(td) ? td : []
      fetchedTokens = metricsFromMessages(msgs ?? []).tokens ?? 0
      pStats = promptStatsOf(msgs ?? [])
    } catch {
      /* keep previous values */
    }
    try {
      mcpServers = await oc.mcps().catch(() => ({}))
    } catch {}
    try {
      const cfg: any = await oc.config()
      pluginList = cfg.plugin ?? []
    } catch {}
    pluginState = readPluginState()
  }

  let lastKey = ''
  let lastId = ''
  $: key = keyOf(tab)
  $: if (key !== lastKey) {
    // switching sessions: drop the previous session's numbers/todos instead of
    // flashing them while the new fetch is in flight
    if ((tab?.id ?? '') !== lastId) {
      lastId = tab?.id ?? ''
      clearVals()
    }
    lastKey = key
    refresh()
  }
  // live updates from todo.updated events, fetch as initial/fallback source
  $: todos = $sessionTodos[tab?.id ?? ''] ?? fetchedTodos
  // safety net: slow poll in case events are missed (e.g. reconnect gaps);
  // also re-pulls the linked-sessions list + busy states at the same cadence
  onMount(() => {
    const iv = setInterval(() => {
      refresh()
      refreshLinked()
    }, 30000)
    return () => { clearInterval(iv); clearTimeout(linkedDirtyTimer) }
  })
  // The limit describes the ACTIVE session's model, not the global default:
  // spelling out the chain keeps every store visible to Svelte's reactivity.
  $: sid = tab?.id ?? ''
  $: effModel = $sessionModels[sid] ?? $sessionSyncedModels[sid] ?? $sessionDefaults[sid] ?? $selectedModel
  let provs: any[] = []
  async function ensureProv() {
    if (!provs.length) provs = await oc.providers().catch(() => [])
  }
  void ensureProv()
  $: limit = (() => {
    if (!effModel) return 0
    return provs.find((p: any) => p.id === effModel.providerID)?.models?.[effModel.modelID]?.limit?.context ?? 0
  })()

  // live tallies stream in via SSE (message.updated → sessionMetrics) and
  // update DURING a turn; the keyed/interval refresh above only seeds values.
  // Rolled-up tokens: sum of descendant sessions' tokens (subagents).
  $: ownTokens = (tab?.live ? $sessionMetrics[tab.id]?.tokens : undefined) ?? fetchedTokens
  $: rolledUpTokens = (() => {
    const kidList = $sessionKidMap.get(tab?.id ?? '')
    if (!kidList) return 0
    let sum = 0
    for (const kid of kidList) {
      sum += $sessionMetrics[kid.id]?.tokens ?? kid.tokens ?? 0
    }
    return sum
  })()
  $: usedTokens = ownTokens + rolledUpTokens
  $: pct = limit ? Math.min(100, (ownTokens / limit) * 100) : 0
  // rolled-up cost from linked HistSession children (fetched via refreshLinked)
  $: rolledUpCost = kids.reduce((s, k) => s + (k.cost ?? 0), 0)

  // ---- linked sessions: DIRECT children of the active session --------------
  // Same title-suffix convention as the Sidebar (badge replaces "(@… subagent)").
  const SUB_SUFFIX = /\s*\(@\S+ subagent\)\s*$/

  let kids: HistSession[] = []
  let busyKids: Record<string, boolean> = {}
  let parentSession: HistSession | null = null

  function kidTitle(s: HistSession): string {
    if (!s.parent) return s.title || s.id.slice(0, 14)
    const t = (s.title || '').replace(SUB_SUFFIX, '').trim()
    return t || s.id.slice(0, 14)
  }
  function kidLabel(s: HistSession): string {
    return s.agent ? `@${s.agent}` : '@sub'
  }

  function clearLinked() {
    kids = []
    busyKids = {}
    parentSession = null
  }

  async function refreshLinked() {
    const cur = tab?.id
    if (!cur || cur.startsWith('pending-')) {
      clearLinked()
      return
    }
    try {
      const all = await hist.sessions()
      if ((tab?.id ?? '') !== cur) return // panel switched sessions meanwhile
      kids = all.filter((s) => s.parent === cur).sort((a, b) => b.updated - a.updated)
      const curSess = all.find((s) => s.id === cur)
      parentSession = curSess?.parent ? all.find((s) => s.id === curSess.parent) ?? null : null
    } catch {
      /* keep previous list */
    }
    try {
      const st = await oc.status()
      if ((tab?.id ?? '') !== cur) return
      const next: Record<string, boolean> = {}
      for (const [k, v] of Object.entries(st)) next[k] = (v?.type ?? v?.state) === 'busy'
      busyKids = next
    } catch {
      /* engine down — dots just never show busy */
    }
  }

  let lastLinkId = ''
  $: linkId = tab?.id ?? ''
  $: if (linkId !== lastLinkId) {
    lastLinkId = linkId
    clearLinked()
    refreshLinked()
  }

  let linkedDirtyTimer: ReturnType<typeof setTimeout> | undefined
  // react on the counter CHANGING, not staying >0: the original
  // `$sessionListDirty > 0 && !linkedDirtyTimer` re-fired the moment the timer
  // reset itself to undefined (assignment inside the statement re-triggers it),
  // rescheduling forever — an infinite 250ms history+status loop after any
  // dirty bump (rename, auto-title, …)
  let linkedDirtySeen = 0
  $: if ($sessionListDirty !== linkedDirtySeen) {
    linkedDirtySeen = $sessionListDirty
    if (!linkedDirtyTimer)
      linkedDirtyTimer = setTimeout(() => {
        linkedDirtyTimer = undefined
        refreshLinked()
      }, 250)
  }

  // dot precedence perm > ask > busy > unread — resolved per row here so the
  // derivation reads every store directly (template reactivity gotcha: reads
  // hidden behind method calls are invisible to the compiler)
  $: kidRows = kids.map((c) => ({
    s: c,
    dot: $permissions.some((p) => p.sessionID === c.id)
      ? 'perm'
      : $pendingQuestions.some((q) => q.sessionID === c.id)
        ? 'ask'
        : busyKids[c.id]
          ? 'busy'
          : $sessionUnread.has(c.id)
            ? 'unread'
            : '',
  }))

  $: parentRow = parentSession
    ? {
        s: parentSession,
        dot: $permissions.some((p) => p.sessionID === parentSession!.id)
          ? 'perm'
          : $pendingQuestions.some((q) => q.sessionID === parentSession!.id)
            ? 'ask'
            : busyKids[parentSession!.id]
              ? 'busy'
              : $sessionUnread.has(parentSession!.id)
                ? 'unread'
                : '',
      }
    : null

  const statusIcon: Record<string, string> = {
    completed: '☑',
    in_progress: '◐',
    pending: '☐',
    cancelled: '☒',
  }
</script>

<SidePanel title="Session Info" onClose={closeInfo}>
  <div class="sid-row">
    <span class="ttl" title={tab?.title}>{tab?.title ?? 'no session'}</span>
    {#if tab?.id}
      <span class="sid">{tab.id}</span>
    {/if}
  </div>

  <div class="sec">Context</div>
  <div class="grid">
    <span class="k">tokens</span><span class="v">{ownTokens ? fmtK(ownTokens) : '—'}</span>
    <span class="k">used</span>
    <span class="v">
      {#if limit}
        <span class="bar"><i style:width={`${pct}%`}></i></span> {pct.toFixed(0)}%
      {:else}
        —
      {/if}
    </span>
    <span class="k">spent</span><span class="v">${cost.toFixed(4)}</span>
    {#if rolledUpTokens || rolledUpCost}
      <span class="k dim">subagents</span><span class="v dim">{fmtK(rolledUpTokens)}</span>
      <span class="k dim">total (tokens)</span><span class="v dim">{fmtK(usedTokens)}</span>
      <span class="k dim">total (spent)</span><span class="v dim">${(cost + rolledUpCost).toFixed(4)}</span>
    {/if}
  </div>

  <!-- Input (prompt) side of the last page of history — the half the "tokens"
       row above deliberately leaves out. Summing prompt tokens over steps
       double-counts the context re-sent each turn, so the two halves stay
       separate rather than collapsing into one total. -->
  <div class="sec">
    Prompt cost
    <span class="dim" title="Measured over the {pStats.msgs} newest messages of this session (page cap {RECENT_PAGE}), not its whole life.">
      · last {pStats.msgs}
    </span>
  </div>
  <div class="grid">
    <span class="k" title="Prompt tokens the provider had to process: input + cache writes, summed over the loaded assistant steps.">new</span>
    <span class="v" title="Prompt tokens the provider had to process: input + cache writes, summed over the loaded assistant steps.">{pStats.fresh ? fmtTok(pStats.fresh) : '—'}</span>
    <span class="k" title="cache.read summed over the loaded steps: the conversation re-sent to the model on every step. Scales with turn count, not with work.">re-read</span>
    <span class="v" title="cache.read summed over the loaded steps: the conversation re-sent to the model on every step. Scales with turn count, not with work.">{pStats.cached ? fmtTok(pStats.cached) : '—'}</span>
    {#each pStats.top as t (t.tool)}
      <span class="k dim" title="{t.calls} result(s) from {t.tool}: estimated tokens they add to the prompt (chars × 0.305). Estimated, not billed.">{t.tool} ×{t.calls}</span>
      <span class="v dim" title="{t.calls} result(s) from {t.tool}: estimated tokens they add to the prompt (chars × 0.305). Estimated, not billed.">≈{fmtTok(t.tokens)}</span>
    {/each}
  </div>

  <div class="sec">Todo</div>
  {#if !todos.length}
    <div class="empty">nothing tracked</div>
  {:else}
    {#each todos as td, i (td.id ?? i)}
      <div class="todo">
        <span class="ic">{statusIcon[td.status] ?? '☐'}</span>
        <span class="t" class:done={td.status === 'completed'}>{td.content ?? td.title ?? td.description ?? '(unnamed)'}</span>
      </div>
    {/each}
  {/if}

  {#if parentRow}
    <div class="sec">Parent Session</div>
    <button class="kid" on:click={() => onOpen?.(parentRow.s.id)} title={parentRow.s.title}>
      <span class="dot {parentRow.dot}"></span>
      <span class="ag">{kidLabel(parentRow.s)}</span>
      <span class="ttext">{kidTitle(parentRow.s)}</span>
      <span class="rt">{relTime(parentRow.s.updated)}</span>
    </button>
  {/if}

  {#if kidRows.length}
    <div class="sec">Linked Sessions</div>
    {#each kidRows as r (r.s.id)}
      <button class="kid" on:click={() => onOpen?.(r.s.id)} title={r.s.title}>
        <span class="dot {r.dot}"></span>
        <span class="ag">{kidLabel(r.s)}</span>
        <span class="ttext">{kidTitle(r.s)}</span>
        <span class="rt">{relTime(r.s.updated)}</span>
      </button>
    {/each}
  {/if}

  <!-- MCP Servers -->
  {#if Object.keys(mcpServers).length}
    <div class="sec">MCP Servers</div>
    {#each Object.entries(mcpServers) as [name, srv] (name)}
      <div class="mcp-row">
        <span class="dot {(srv.status === 'connected') ? 'connected' : (srv.status === 'connecting' || srv.status === 'pending') ? 'busy' : ''}"></span>
        <span class="mcp-name">{name}</span>
        <span class="mcp-meta">{srv.type ?? 'local'}</span>
      </div>
    {/each}
  {/if}

  <!-- Plugins -->
  {#if pluginList.length}
    <div class="sec">Plugins</div>
    {#each pluginList as spec (spec)}
      {@const name = spec.includes('/') ? spec.split('/').pop()?.replace(/\.git$/, '') ?? spec : spec}
      {@const enabled = pluginState[name] ?? true}
      <div class="mcp-row">
        <span class="dot {enabled ? 'connected' : ''}"></span>
        <span class="mcp-name">{name}</span>
        <button class="plug-toggle" class:off={!enabled} on:click={() => togglePlugin(name)} title={enabled ? 'disable' : 'enable'}>
          <span class="plug-track"><span class="plug-thumb"></span></span>
        </button>
      </div>
    {/each}
  {/if}
</SidePanel>

<style>
  .sid-row {
    margin-bottom: 8px;
  }
  .ttl {
    font-weight: 600;
    font-size: 13px;
    display: block;
    overflow-wrap: anywhere;
    white-space: normal;
  }
  .sid {
    font-size: 10px;
    font-family: var(--mono);
    color: var(--fg-dim);
    display: block;
    margin-top: 2px;
    overflow-wrap: anywhere;
    word-break: break-all;
  }
  .sec {
    margin: 16px 0 6px;
    font-size: 10.5px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--fg-dim);
  }
  .grid {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 5px 12px;
    font-size: 12.5px;
  }
  .k {
    color: var(--fg-dim);
  }
  .k.dim {
    color: var(--fg-dim);
    opacity: 0.65;
    font-size: 11px;
  }
  .v.dim {
    opacity: 0.65;
    font-size: 11px;
  }
  .v {
    text-align: right;
    font-family: var(--mono);
    font-size: 11.5px;
  }
  .bar {
    display: inline-block;
    width: 64px;
    height: 6px;
    background: var(--bg-hover);
    border-radius: 3px;
    overflow: hidden;
    vertical-align: middle;
    margin-right: 6px;
  }
  .bar i {
    display: block;
    height: 100%;
    background: var(--accent);
  }
  .empty {
    color: var(--fg-dim);
    font-size: 12px;
    padding: 2px 0;
  }
  .todo {
    display: flex;
    gap: 8px;
    align-items: baseline;
    font-size: 12.5px;
    padding: 3px 0;
  }
  .todo .ic {
    color: var(--accent);
    flex-shrink: 0;
  }
  .todo .t.done {
    text-decoration: line-through;
    color: var(--fg-dim);
  }
  /* linked sessions — solid status dots, no animations (repo rule); scoped
     duplication of Sidebar's dot classes is the repo convention */
  .kid {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    text-align: left;
    background: transparent;
    border: none;
    border-radius: 6px;
    color: var(--fg);
    padding: 5px 6px;
    cursor: pointer;
    font-family: inherit; /* no global button reset in app.css */
    font-size: 12px;
  }
  .kid:hover {
    background: var(--bg-hover);
  }
  .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    flex-shrink: 0;
    background: transparent;
  }
  .dot.unread {
    background: var(--ok);
    opacity: 0.7;
  }
  .dot.busy {
    background: var(--warn);
  }
  /* source order = precedence: perm > ask > busy > unread (mirrors Sidebar) */
  .dot.ask {
    background: var(--err);
  }
  .dot.perm {
    background: var(--err);
  }
  .ag {
    color: #ec7ba4;
    font-weight: 600;
    font-size: 11px;
    flex: none;
  }
  .ttext {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .rt {
    color: var(--fg-dim);
    font-size: 10.5px;
    flex: none;
    margin-left: auto;
  }
  /* MCP/Plugins rows */
  .mcp-row {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 4px 0;
    font-size: 12px;
  }
  .dot.connected { background: var(--ok); }
  .mcp-name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex: 1;
  }
  .mcp-meta {
    color: var(--fg-dim);
    font-size: 10.5px;
    flex-shrink: 0;
  }
  /* tiny inline toggle for plugins */
  .plug-toggle {
    flex-shrink: 0;
    background: none;
    border: none;
    padding: 0;
    cursor: pointer;
  }
  .plug-track {
    display: block;
    width: 24px;
    height: 13px;
    border-radius: 7px;
    background: color-mix(in srgb, var(--ok) 35%, transparent);
    border: 1px solid var(--ok);
    transition: background 0.12s, border-color 0.12s;
    position: relative;
  }
  .plug-toggle.off .plug-track {
    background: var(--bg-hover);
    border-color: var(--border);
  }
  .plug-thumb {
    display: block;
    position: absolute;
    top: 1px;
    left: 1px;
    width: 9px;
    height: 9px;
    border-radius: 50%;
    background: var(--ok);
    transition: transform 0.12s, background 0.12s;
  }
  .plug-toggle.off .plug-thumb {
    transform: translateX(11px);
    background: var(--fg-dim);
  }
</style>
