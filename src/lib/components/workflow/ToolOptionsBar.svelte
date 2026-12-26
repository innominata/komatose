<script lang="ts">
  import type { GlossaryTerm } from '$lib/types';
  let {
    tool,
    regionKinds = [],
    brushType = '',
    brushColor,
    onbrushtype,
    characters = [],
    characterId = '',
    busy = false,
    oncharacter,
    onmanagecharacters,
    onstopassign,
    onstopdelete,
    radius = $bindable(24),
    feather = $bindable(100),
    growAmount = $bindable(10),
    showWand = false,
    wand = $bindable(false),
    wandTolerance = $bindable(32),
    wandGrow = $bindable(1),
    polygonCount = 0,
    canCompletePolygon = false,
    nudgeAmount = $bindable(10),
    oncompletepolygon,
    onapplycrop,
    onapplysplit,
    onstopstyle,
    showNudge = false,
    onnudge,
  }: {
    tool: string;
    regionKinds?: import('$lib/regionCatalog').RegionKind[];
    brushType?: string;
    brushColor?: string;
    onbrushtype?: (id: string) => void;
    characters?: GlossaryTerm[];
    characterId?: string;
    busy?: boolean;
    oncharacter?: (id: string) => void;
    onmanagecharacters?: () => void;
    onstopassign?: () => void;
    onstopdelete?: () => void;
    radius?: number;
    feather?: number;
    growAmount?: number;
    /** Typeset text mask: offer the magic wand next to the brush. */
    showWand?: boolean;
    wand?: boolean;
    wandTolerance?: number;
    wandGrow?: number;
    polygonCount?: number;
    canCompletePolygon?: boolean;
    nudgeAmount?: number;
    oncompletepolygon?: () => void;
    onapplycrop?: () => void;
    onapplysplit?: () => void;
    onstopstyle?: () => void;
    showNudge?: boolean;
    onnudge?: (dx: number, dy: number) => void;
  } = $props();

  const TOOL_INFO: Record<string, { icon: string; label: string; hint: string }> = {
    'type-brush': { icon: 'bi-brush', label: 'Region type brush', hint: 'Choose a type, then click regions to apply it. Esc stops.' },
    'assign-character': { icon: 'bi-person-badge', label: 'Assign character', hint: 'Choose a character, then click dialogue or thought regions. Esc stops.' },
    'delete-region': { icon: 'bi-x-square', label: 'Delete region', hint: 'Click a region to delete it. Ctrl+Z or Undo brings it back. Esc stops.' },
    crop: { icon: "bi-crop", label: "Crop", hint: "Drag the crop box, then Apply." },
    split: { icon: "bi-vr", label: "Split page", hint: "Drag the line to where the page should split, then Apply." },
    "add-break": { icon: "bi-plus-lg", label: "Add page break", hint: "Click the strip to add a break. It snaps to solid-colour gaps; hold Alt to place it freely." },
    reorder: { icon: "bi-arrow-down-up", label: "Reorder reading flow", hint: "Click a starting region, then each following region in reading order." },
    brush: { icon: "bi-brush", label: "Mask brush", hint: "Paint over lettering to add it to the mask." },
    erase: { icon: "bi-eraser", label: "Erase mask", hint: "Paint to remove areas from the mask." },
    "mask-grow": { icon: "bi-arrows-angle-expand", label: "Grow mask", hint: "Click one continuous mask section to expand it by the set amount." },
    "rect-fill": { icon: "bi-square-half", label: "Fill rectangle", hint: "Drag a rectangle. It is filled with the colour sampled around it and applied at once; Undo steps back." },
    "bubble-fill": { icon: "bi-paint-bucket", label: "Fill speech bubble", hint: "Click inside an enclosed balloon. Fills it with the sampled background, leaving the outline." },
    "clone-stamp": { icon: "bi-copy", label: "Clone stamp", hint: "Right-click to set the source, click to lock the offset, then drag to paint." },
    blur: { icon: "bi-droplet-half", label: "Blur", hint: "Paint to blend an inpainted patch into the surrounding gradient." },
    restore: { icon: "bi-clock-history", label: "Restore", hint: "Paint the previous saved artwork back. Adjust feather for a hard or soft edge." },
    raw: { icon: "bi-image", label: "Paint raw", hint: "Paint the uncleaned prepared pixels back onto the working page." },
    polygon: { icon: "bi-pentagon", label: "Draw polygon", hint: "Click to add points. Shift-click a point to remove it. Enter saves." },
    "style-brush": { icon: "bi-brush-fill", label: "Style brush", hint: "Click other regions to apply the copied style. Esc stops." },
    censor: { icon: "bi-eye-slash-fill", label: "Censor box", hint: "Drag a box over content proofreader models refuse. It is painted solid black on the raw and typeset images they receive, and in exports with Censor ticked. Click × on a box to remove it." },
    "sample-pattern": { icon: "bi-eyedropper", label: "Sample pattern", hint: "Drag over an even patch of screentone, a few repeats wide. The repeating tile is cut out and added to the pattern library; a selected region uses it as its Pattern Overlay." },
  };
  const WAND_INFO: Record<string, { icon: string; label: string; hint: string }> = {
    brush: { icon: "bi-magic", label: "Mask wand", hint: "Click a colour to mask the connected area of similar colour around it. Alt-click to unmask." },
    erase: { icon: "bi-magic", label: "Unmask wand", hint: "Click a colour, such as a balloon outline, to remove the connected area of similar colour from the mask. Alt-click to mask." },
  };
  const wanding = $derived(showWand && wand && (tool === "brush" || tool === "erase"));
  const info = $derived(wanding ? WAND_INFO[tool] : TOOL_INFO[tool]);
  const brushTools = ["brush", "erase", "blur", "restore", "raw", "clone-stamp", "bubble-fill"];
  const show = $derived(
    brushTools.includes(tool) ||
      tool === "mask-grow" ||
      tool === "polygon" ||
      tool === "crop" ||
      tool === "split" ||
      tool === "add-break" ||
      tool === "rect-fill" ||
      tool === "sample-pattern" ||
      tool === "censor" ||
      tool === "reorder" ||
      tool === "style-brush" ||
      tool === 'type-brush' ||
      tool === 'assign-character' ||
      tool === 'delete-region' ||
      showNudge,
  );
</script>

{#if show}
  <div class="tool-options" data-find="tool-options" role="region" aria-label="Tool options" title={info?.hint ?? ''}>
    {#if info}
      <i class={`bi ${info.icon}`} aria-hidden="true"></i><strong>{info.label}</strong><span class="hint">{info.hint}</span>
    {/if}
    <span class="spacer"></span>
    {#if tool === 'type-brush'}
      <label><span class="type-color" style:background={brushColor}></span>Type
        <select aria-label="Region type to paint" value={brushType} disabled={busy}
          onchange={e => onbrushtype?.(e.currentTarget.value)}
          onkeydown={e => { if (e.key === 'Escape') onstopassign?.(); }}>
          {#each regionKinds as kind (kind.id)}<option value={kind.id}>{kind.label}</option>{/each}
        </select>
      </label>
      <button type="button" onclick={onstopassign}>Done painting</button>
    {/if}
    {#if tool === 'assign-character'}
      <label>Speaker<select value={characterId} disabled={busy} onchange={e => oncharacter?.(e.currentTarget.value)} aria-label="Character to assign">
        <option value="">Unknown / clear speaker</option>
        {#each characters as character (character.id)}<option value={character.id}>{character.translation}{character.source ? ` (${character.source})` : ''}</option>{/each}
      </select></label>
      <button type="button" onclick={onmanagecharacters}>Manage characters</button>
      <button type="button" onclick={onstopassign}>Done assigning</button>
    {/if}
    {#if tool === 'delete-region'}
      <button type="button" onclick={onstopdelete}>Done deleting</button>
    {/if}
    {#if showWand && (tool === "brush" || tool === "erase")}
      <div class="mode" role="group" aria-label="Text mask mode">
        <button type="button" aria-pressed={!wand} title="Paint with a round brush" onclick={() => (wand = false)}><i class="bi bi-brush" aria-hidden="true"></i> Brush</button>
        <button type="button" aria-pressed={wand} data-find="text-mask-wand" title="Select a connected area of similar colour" onclick={() => (wand = true)}><i class="bi bi-magic" aria-hidden="true"></i> Wand</button>
      </div>
    {/if}
    {#if wanding}
      <label title="How far a colour may differ from the clicked pixel, per channel (0–255)">Tolerance
        <input type="range" min="0" max="255" bind:value={wandTolerance} aria-label="Wand tolerance" />
        <input type="number" min="0" max="255" bind:value={wandTolerance} aria-label="Wand tolerance value" />
      </label>
      <label title="Grow the selection outwards to cover anti-aliased edges">Grow
        <input type="number" min="0" max="8" bind:value={wandGrow} aria-label="Wand grow pixels" />px
      </label>
    {:else if brushTools.includes(tool)}
      <div class="brush-size" role="toolbar" aria-label="Brush size">
        <label>Size
          <input type="range" min="2" max="120" bind:value={radius} aria-label="Brush size" />
          <input type="number" min="2" max="120" bind:value={radius} aria-label="Brush size pixels" />
        </label>
        {#each [8, 16, 32] as preset (preset)}
          <button type="button" aria-label={`Brush ${preset} pixels`} aria-pressed={radius === preset} onclick={() => (radius = preset)}>{preset}</button>
        {/each}
      </div>
    {/if}
    {#if tool === 'restore' || tool === 'raw'}
      <label>Feather
        <input type="range" min="0" max="100" step="1" bind:value={feather} aria-label="Brush feather" />
        <span class="feather-value">{feather}%</span>
      </label>
    {/if}
    {#if tool === "mask-grow"}
      <label>Grow amount
        <input type="number" min="1" max="80" bind:value={growAmount} aria-label="Grow mask by (px)" />
        px
      </label>
    {/if}
    {#if showNudge}
      <button type="button" onclick={() => onnudge?.(-1, 0)}>Nudge left</button>
      <button type="button" onclick={() => onnudge?.(1, 0)}>Nudge right</button>
      <button type="button" onclick={() => onnudge?.(0, -1)}>Nudge up</button>
      <button type="button" onclick={() => onnudge?.(0, 1)}>Nudge down</button>
      <label>Nudge px <input type="number" min="1" max="200" bind:value={nudgeAmount} aria-label="Nudge pixels" /></label>
    {/if}
    {#if tool === "polygon"}
      <span>{polygonCount} points</span>
      <button type="button" aria-label="Save polygon" disabled={!canCompletePolygon} onclick={() => oncompletepolygon?.()}>Save polygon</button>
    {/if}
    {#if tool === "crop"}
      <span>Drag a crop on the page.</span>
      <button type="button" onclick={() => onapplycrop?.()}>Apply crop</button>
    {/if}
    {#if tool === "split"}
      <span>Place the split, then apply.</span>
      <button type="button" onclick={() => onapplysplit?.()}>Apply split</button>
    {/if}
    {#if tool === "reorder"}
      <span>Click a starting region, then each following region in reading order.</span>
    {/if}
    {#if tool === "style-brush"}
      <span>Click regions to apply the copied style.</span>
      <button type="button" onclick={() => onstopstyle?.()}>Stop style brush</button>
    {/if}
    {#if tool === "crop" || tool === "split"}
      <label class="nudge">Nudge px <input type="number" min="1" max="200" bind:value={nudgeAmount} aria-label="Nudge pixels" /></label>
    {/if}
  </div>
{/if}

<style>
  .tool-options {
    position: absolute;
    top: 12px;
    right: 12px;
    z-index: 6;
    display: flex;
    align-items: center;
    gap: 10px;
    max-width: min(700px, calc(100% - 80px));
    padding: 8px 14px;
    border: 1px solid var(--hud-line);
    border-radius: 999px;
    background: var(--hud-bg-2);
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.08);
    font: 12px Inter, system-ui, sans-serif;
    color: var(--hud-text);
  }
  .type-color { width: 12px; height: 12px; border-radius: 3px; }
  .tool-options > .bi { color: var(--hud-teal-ink); }
  .tool-options strong { white-space: nowrap; font-weight: 600; }
  .hint { color: var(--hud-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; flex: 1 1 80px; }
  .spacer { flex: 0 0 8px; }
  .brush-size { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; flex: none; }
  .mode { display: inline-flex; gap: 4px; flex: none; }
  .tool-options input[type="range"] { width: 110px; padding: 0; accent-color: var(--hud-teal-ink); }
  .tool-options label { display: inline-flex; align-items: center; gap: 6px; margin: 0; white-space: nowrap; color: var(--hud-text); }
  .tool-options input[type="number"] { width: 60px; }
  .feather-value { min-width: 34px; text-align: right; }
  .tool-options button {
    border: 1px solid var(--hud-line);
    background: var(--hud-hover);
    color: var(--hud-text);
    border-radius: 5px;
    padding: 3px 8px;
    font: 500 12px Inter, system-ui, sans-serif;
    letter-spacing: 0;
    text-transform: none;
    white-space: nowrap;
  }
  .tool-options button[aria-pressed="true"] { border-color: var(--hud-teal-ink); color: var(--hud-teal-ink); background: var(--hud-teal-dim); }
</style>
