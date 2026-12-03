<script lang="ts">
  import { onMount } from "svelte";
  import type { ImageRow } from "$lib/types";

  /**
   * Prepare › More › Normalize page widths. Lists the chapter's page widths with a count of
   * each, previews every other page scaled to the chosen width beside the pages that keep it,
   * and applies the resize as one page edit.
   */
  let {
    images,
    onclose,
    onapply,
  }: {
    images: ImageRow[];
    onclose: () => void;
    onapply: (body: Record<string, unknown>) => Promise<unknown>;
  } = $props();

  let dialog: HTMLDialogElement;
  let applying = $state(false);
  let showBefore = $state(false);

  const widths = $derived.by(() => {
    const counts = new Map<number, number>();
    for (const image of images) counts.set(image.width, (counts.get(image.width) ?? 0) + 1);
    return [...counts].map(([width, count]) => ({ width, count })).sort((a, b) => b.count - a.count || a.width - b.width);
  });
  // The most common width is usually the one the chapter was meant to have.
  let chosen = $state(0);
  $effect(() => {
    if (!widths.some((w) => w.width === chosen)) chosen = widths[0]?.width ?? 0;
  });
  const changing = $derived(images.filter((image) => image.width !== chosen));
  const scaledHeight = (image: ImageRow) => Math.max(1, Math.round(image.height * (chosen / image.width)));
  /** Preview pixels per page pixel at the kept width. */
  const PREVIEW_WIDTH = 240;
  const scale = $derived(chosen ? PREVIEW_WIDTH / chosen : 0);

  async function apply() {
    if (!changing.length || applying) return;
    applying = true;
    try {
      const result = await onapply({ op: "normalize-widths", width: chosen, imageIds: changing.map((image) => image.id) });
      if (result) onclose();
    } finally {
      applying = false;
    }
  }

  onMount(() => dialog.showModal());
</script>

<dialog
  bind:this={dialog}
  class="normalize-dialog"
  data-find="normalize-widths-dialog"
  aria-labelledby="normalize-widths-title"
  oncancel={(e) => {
    if (applying) e.preventDefault();
    else onclose();
  }}
>
  <header>
    <strong id="normalize-widths-title">Normalize page widths</strong>
    <button type="button" class="close" disabled={applying} onclick={onclose} aria-label="Close">×</button>
  </header>
  {#if widths.length < 2}
    <p>Every page in this chapter is already {widths[0]?.width ?? 0} px wide. Nothing to normalize.</p>
  {:else}
    <fieldset class="widths" data-find="normalize-widths-options" disabled={applying}>
      <legend>Keep pages at this width; the rest are scaled to match, keeping their proportions.</legend>
      {#each widths as w (w.width)}
        <label class:on={chosen === w.width}>
          <input type="radio" name="normalize-width" value={w.width} bind:group={chosen} />
          <span class="w">{w.width} px</span>
          <span class="n">{w.count} page{w.count === 1 ? "" : "s"}</span>
        </label>
      {/each}
    </fieldset>
    <div class="controls">
      <span class="summary" data-find="normalize-widths-summary">
        {changing.length} page{changing.length === 1 ? "" : "s"} will be scaled to {chosen} px wide.
        Regions, masks, cleaning and lettering move with them. Undo page edit restores them.
      </span>
      <label class="toggle"><input type="checkbox" bind:checked={showBefore} /> Show current sizes</label>
      <button type="button" class="apply" data-find="normalize-widths-apply" disabled={!changing.length || applying} onclick={() => void apply()}>
        {applying ? "Resizing…" : `Resize ${changing.length} page${changing.length === 1 ? "" : "s"}`}
      </button>
    </div>
    <div class="strip" data-find="normalize-widths-preview" aria-label="Chapter preview at the kept width">
      {#each images as image, i (image.id)}
        {@const resized = image.width !== chosen}
        {@const shownWidth = (resized && showBefore ? image.width : chosen) * scale}
        {@const shownHeight = (resized && showBefore ? image.height : scaledHeight(image)) * scale}
        <figure class:resized>
          <figcaption>
            <span>Page {i + 1}</span>
            {#if resized}
              <span class="dims">{image.width} × {image.height} → {chosen} × {scaledHeight(image)}</span>
            {:else}
              <span class="dims kept">{image.width} × {image.height} · kept</span>
            {/if}
          </figcaption>
          <img src={`/api/images/${image.id}?v=${image.updatedAt}`} alt={`Page ${i + 1}${resized ? ` scaled to ${chosen} px wide` : ""}`} loading="lazy"
            width={Math.round(shownWidth)} height={Math.round(shownHeight)} />
        </figure>
      {/each}
    </div>
  {/if}
</dialog>

<style>
  .normalize-dialog {
    width: min(900px, 96vw);
    max-height: 94vh;
    padding: 18px;
    background: var(--hud-bg, #20232a);
    color: var(--hud-text, #eee);
    border: 1px solid var(--hud-line, #555);
    border-radius: 12px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .normalize-dialog:not([open]) {
    display: none;
  }
  .normalize-dialog::backdrop {
    background: #0009;
  }
  header,
  .controls {
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
  }
  header {
    justify-content: space-between;
  }
  p,
  .summary,
  legend {
    font-size: 0.88rem;
  }
  .summary {
    flex: 1 1 280px;
    color: var(--hud-muted, #aab);
  }
  button {
    font: inherit;
    color: inherit;
    background: var(--hud-bg-2, #30343d);
    border: 1px solid var(--hud-line, #777);
    border-radius: 5px;
    padding: 5px 9px;
    cursor: pointer;
  }
  button:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .apply {
    border-color: #59c9a5;
  }
  .widths {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin: 0;
    padding: 0;
    border: 0;
  }
  .widths legend {
    margin-bottom: 8px;
  }
  .widths label {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 10px;
    border: 1px solid var(--hud-line, #555);
    border-radius: 6px;
    cursor: pointer;
  }
  .widths label.on {
    border-color: #59c9a5;
    background: #59c9a51a;
  }
  .widths .w {
    font-weight: 700;
    font-variant-numeric: tabular-nums;
  }
  .widths .n {
    color: var(--hud-muted, #aab);
    font-size: 0.85rem;
  }
  .toggle {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 0.85rem;
  }
  .strip {
    overflow: auto;
    min-height: 200px;
    flex: 1 1 auto;
    padding: 8px;
    background: var(--hud-canvas, #15171c);
    border-radius: 8px;
    display: flex;
    flex-direction: column;
    align-items: safe center;
    gap: 10px;
  }
  figure {
    margin: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
  }
  figcaption {
    display: flex;
    gap: 10px;
    font-size: 0.75rem;
    color: var(--hud-muted, #aab);
  }
  .dims {
    font-variant-numeric: tabular-nums;
  }
  .resized .dims {
    color: #ffb47e;
  }
  img {
    display: block;
    max-width: none;
    background: #fff;
    outline: 1px solid var(--hud-line, #555);
  }
  .resized img {
    outline: 2px solid #ffb47e;
  }
</style>
