<script lang="ts" context="module">
  import { oc } from '../lib/api'
  import { extractVariants, isPendingTab } from '../lib/stores'

  // One fetch for all tabs. Fetched once and cached.
  let levelsPromise: Promise<ReturnType<typeof extractVariants>> | null = null
  async function thinkingLevels() {
    if (!levelsPromise) {
      levelsPromise = (async () => {
        const map = extractVariants((await oc.providers().catch(() => [])) ?? [])
        if (!Object.keys(map).length) levelsPromise = null
        return map
      })()
    }
    return levelsPromise
  }

  // A pick must reach the engine too, so other clients of this session see the
  // same level; a dead engine never blocks the UI (same policy as the model picker).
  function pushSessionModel(sid: string, ref: { providerID: string; modelID: string; variant?: string }) {
    // A pending tab has no session on the engine yet; realizeSession passes the
    // pick (variant included) to createSession instead.
    if (!sid || isPendingTab(sid)) return
    oc.setSessionModel(sid, ref).catch(() => {})
  }
</script>

<script lang="ts">
  import { onMount, tick } from 'svelte'
  import {
    selectedModel,
    sessionModels,
    sessionSyncedModels,
    sessionDefaults,
    setSessionModel,
    sessionVariants,
    setSessionVariant,
    type ModelRef,
    type VariantMap,
  } from '../lib/stores'

  // Per-session thinking level, scoped to THIS pane's tab/session — same
  // scoping rule as the agent / model pickers next to this one.
  export let sid: string

  let variantMap: VariantMap = {}
  let open = false
  let wrap: HTMLDivElement
  let menuEl: HTMLDivElement | null = null

  // Narrow screens: pin the menu to the viewport, not the button (same approach
  // as AgentPicker / ComposerModelPicker.positionMenu).
  async function positionMenu() {
    await tick()
    if (!menuEl || !wrap) return
    if (!window.matchMedia('(max-width: 480px)').matches) return
    const w = wrap.getBoundingClientRect()
    menuEl.style.left = `${4 - w.left}px`
    menuEl.style.right = 'auto'
    menuEl.style.width = `${window.innerWidth - 8}px`
    menuEl.style.maxWidth = 'none'
  }
  $: if (open) positionMenu()

  onMount(async () => {
    variantMap = await thinkingLevels()
  })

  $: effective = $sessionModels[sid] ?? $sessionSyncedModels[sid] ?? $sessionDefaults[sid] ?? $selectedModel
  $: modelKey = effective ? `${effective.providerID}/${effective.modelID}` : ''
  $: variants = modelKey ? variantMap[modelKey] ?? [] : []
  $: picked = $sessionVariants[sid]
  $: curLevel = picked ?? effective?.variant ?? ''

  $: defaultEntry = variants.find((v) => v.isDefault)
  $: defaultId = defaultEntry?.id ?? effective?.variant ?? ''

  $: hasLevels = variants.some((v) => v.id !== defaultId)
  $: curLabel =
    (curLevel ? variants.find((v) => v.id === curLevel)?.label || curLevel : '') ||
    (defaultId ? variants.find((v) => v.id === defaultId)?.label || defaultId : '') ||
    'default'

  function pick(level: string) {
    // Clicking the entry marked as the default means “stop overriding”, which is
    // the '' tombstone (stores): NOT nullish, so it outvotes a variant carried
    // on the model ref and every send path then omits variant from the body.
    // When the catalogue marks no default, clicking the level already in effect
    // is the same gesture — otherwise nothing could ever clear a pick.
    const toDefault = level === defaultId || (!defaultId && level === curLevel)
    setSessionVariant(sid, toDefault ? '' : level)
    const m = effective
    if (m && sid) {
      const ref: ModelRef = {
        providerID: m.providerID,
        modelID: m.modelID,
        ...(toDefault ? {} : { variant: level }),
      }
      // keep this device's model pick's own variant in step with the level, so
      // its validity check and the send chain can't drift from what is shown
      if ($sessionModels[sid]) setSessionModel(sid, ref)
      // and record it on the session itself, so the engine (and every other
      // client of this session) sees the same level
      pushSessionModel(sid, ref)
    }
    open = false
  }

  function onOutside(e: PointerEvent) {
    if (!open || !wrap) return
    if (!wrap.contains(e.target as Node)) open = false
  }

  function onKeydown(e: KeyboardEvent) {
    if (open && e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      open = false
    }
  }
</script>

<svelte:window on:pointerdown={onOutside} on:keydown={onKeydown} />

{#if variants.length && hasLevels}
  <div class="wrap" bind:this={wrap}>
    <button
      class="cur"
      class:open={open}
      aria-haspopup="listbox"
      aria-expanded={open}
      aria-label={'Thinking level for new messages in this session: ' + curLabel}
      title={'Thinking level for new messages (this session): ' + curLabel}
      on:click={() => (open = !open)}
    >
      <span class="k">think</span>
      <span class="lbl">{curLabel}</span>
      <span class="chev">▾</span>
    </button>
    {#if open}
      <div class="menu" bind:this={menuEl} role="listbox" aria-label="Thinking level">
        <div class="sec-head">thinking level</div>
        {#each variants as v (v.id)}
          {@const isDef = v.id === defaultId}
          <button
            class="m"
            class:on={curLevel === v.id || (curLevel === '' && isDef)}
            role="option"
            aria-selected={curLevel === v.id || (curLevel === '' && isDef)}
            title={isDef ? 'the model default thinking level' : v.description || v.label}
            on:click={() => pick(v.id)}
          >
            <span class="nm">{v.label}</span>
            {#if isDef}
              <span class="ds">model default</span>
            {:else if v.description}
              <span class="ds">{v.description}</span>
            {/if}
          </button>
        {/each}
      </div>
    {/if}
  </div>
{/if}

<style>
  .wrap {
    position: relative;
    display: inline-flex;
    flex: none; /* never fight the textarea's flex: 1 */
    align-self: center;
  }
  /* tokens mirror the neighbouring model / agent pickers' collapsed button */
  .cur {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    background: transparent;
    border: 1px solid var(--border);
    color: var(--fg-dim);
    border-radius: 6px;
    font-size: 11px;
    padding: 2px 8px;
    cursor: pointer;
    max-width: 150px;
    overflow: hidden;
    white-space: nowrap;
  }
  .cur:hover {
    color: var(--fg);
    border-color: var(--accent);
  }
  .cur.open {
    border-color: var(--accent);
    color: var(--fg);
  }
  .cur.open .chev {
    transform: rotate(180deg);
  }
  .k {
    flex-shrink: 0;
    opacity: 0.62;
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }
  .lbl {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .chev {
    flex-shrink: 0;
    opacity: 0.7;
    font-size: 9px;
  }
  /* opens UPWARD — the composer sits at viewport bottom */
  .menu {
    position: absolute;
    bottom: calc(100% + 6px);
    left: 0;
    background: var(--bg-panel);
    border: 1px solid var(--border);
    border-radius: 10px;
    min-width: 190px;
    max-width: calc(100vw - 8px);
    max-height: 40vh;
    overflow-y: auto;
    z-index: 80;
    box-shadow: 0 14px 40px rgba(0, 0, 0, 0.5);
    padding: 4px;
  }
  .m {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 10px;
    width: 100%;
    text-align: left;
    background: transparent;
    border: none;
    border-left: 2px solid transparent;
    border-radius: 5px;
    color: var(--fg);
    font-size: 12px;
    padding: 5px 10px;
    cursor: pointer;
  }
  .m:hover {
    background: var(--bg-hover);
  }
  .m.on {
    border-left-color: var(--accent);
    color: var(--accent);
  }
  .nm {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }
  .ds {
    font-size: 10px;
    color: var(--fg-dim);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    flex-shrink: 0;
    max-width: 110px;
  }
  .sec-head {
    font-size: 10px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--fg-dim);
    padding: 8px 10px 3px;
    user-select: none;
  }
  @media (max-width: 480px) {
    .cur {
      max-width: 110px;
      padding: 2px 6px;
    }
    .menu {
      left: 4px;
      right: 4px;
      width: auto;
      min-width: 0;
      max-width: none;
    }
  }
</style>
