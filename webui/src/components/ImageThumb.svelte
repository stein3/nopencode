<script lang="ts">
  // One read-tool image preview. The resolved data URL lives here, not in a
  // template {#await}: the transcript re-renders on every stream/store update,
  // and re-evaluating imageDataUrl(path) once the preview cache's burst window
  // closes starts a NEW pending promise — the <img> is removed until the
  // refetch lands, shifting every card below it. Load on path change (and on
// returning to a hidden tab) instead; unrelated updates never restart it.
  import { lightbox } from '../lib/stores'
  import { imageDataUrl } from '../lib/images'

  export let path: string
  // Tab panes stay mounted while hidden. Coming back to a session is the
  // re-read point for a file that may have been overwritten; reloading in
  // place (without clearing src) keeps the old preview on screen meanwhile.
  export let active = true

  let src = ''
  let loaded = ''
  let wasActive = active
  let failed = false

  $: {
    const reactivated = active && !wasActive
    const pathChanged = path !== loaded
    // Track the falling edge too, even when no load is due: otherwise a
    // hidden pane's next activation never looks like a rising edge.
    wasActive = active
    if (pathChanged || reactivated) {
      loaded = path
      if (pathChanged) {
        src = ''
        failed = false
      }
      imageDataUrl(path).then(
        (url) => {
          if (loaded === path) src = url
        },
        () => {
          if (loaded === path) failed = true
        },
      )
    }
  }
</script>

{#if src}
  <button
    class="imgthumb"
    title="{path} — click to view full size"
    on:click={() => lightbox.set({ src, caption: path })}
  >
    <img {src} alt={path} loading="lazy" />
  </button>
{:else if failed}
  <!-- missing/unreadable: the plain tool card says enough -->
{/if}

<style>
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
</style>
