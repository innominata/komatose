<script lang="ts">
  import type { PaletteId } from "../ToolPalette.svelte";

  /** A tool to switch to, or (with `run`) a one-click action such as Fit bubble. */
  type ToolDef = { id: PaletteId | "fit-bubble" | "region-bounds"; icon: string; title: string; group: string; run?: () => void; off?: boolean };

  const ALL: Record<string, ToolDef> = {
    'assign-character': { id: 'assign-character', icon: 'bi-person-badge', title: 'Assign character', group: '' },
    'type-brush': { id: 'type-brush', icon: 'bi-brush', title: 'Region type brush', group: '' },
    'delete-region': { id: 'delete-region', icon: 'bi-x-square', title: 'Delete regions by clicking them', group: '' },
    select: { id: "select", icon: "bi-cursor", title: "Select (V)", group: "" },
    region: { id: "region", icon: "bi-bounding-box", title: "Draw region (R)", group: "" },
    "read-area": { id: "read-area", icon: "bi-eye", title: "Read area with image model", group: "" },
    "detect-area": { id: "detect-area", icon: "bi-bounding-box-circles", title: "Detect lettering in an area (T)", group: "Mask" },
    censor: { id: "censor", icon: "bi-eye-slash-fill", title: "Censor box: black out for proofreaders and censored exports", group: "" },
    reorder: { id: "reorder", icon: "bi-arrow-down-up", title: "Reorder reading flow (O)", group: "" },
    crop: { id: "crop", icon: "bi-crop", title: "Crop", group: "" },
    split: { id: "split", icon: "bi-vr", title: "Split page", group: "" },
    "add-break": { id: "add-break", icon: "bi-plus-lg", title: "Add page break (N)", group: "" },
    boundary: {id:'boundary',icon:'bi-arrows-collapse-vertical',title:'Move page boundary',group:''},
    brush: { id: "brush", icon: "bi-brush", title: "Mask brush (B)", group: "Mask" },
    erase: { id: "erase", icon: "bi-eraser", title: "Erase mask (E)", group: "Mask" },
    "mask-grow": { id: "mask-grow", icon: "bi-arrows-angle-expand", title: "Grow mask (G)", group: "Mask" },
    "bubble-fill": { id: "bubble-fill", icon: "bi-paint-bucket", title: "Fill speech bubble (F)", group: "Touch up" },
    "rect-fill": { id: "rect-fill", icon: "bi-square-half", title: "Fill rectangle (sampled flat fill) (Q)", group: "Touch up" },
    "clone-stamp": { id: "clone-stamp", icon: "bi-copy", title: "Clone stamp (C)", group: "Touch up" },
    blur: { id: "blur", icon: "bi-droplet-half", title: "Blur (L)", group: "Touch up" },
    restore: { id: "restore", icon: "bi-clock-history", title: "Restore (H)", group: "Touch up" },
    raw: { id: "raw", icon: "bi-image", title: "Paint raw (S)", group: "Touch up" },
    polygon: { id: "polygon", icon: "bi-pentagon", title: "Draw polygon", group: "Geometry" },
    "style-brush": { id: "style-brush", icon: "bi-brush-fill", title: "Style brush", group: "" },
    "sample-pattern": { id: "sample-pattern", icon: "bi-eyedropper", title: "Sample pattern from page", group: "Pattern" },
    rectangle: { id: "rectangle", icon: "bi-square", title: "Draw rectangle", group: "Geometry" },
    oval: { id: "oval", icon: "bi-circle", title: "Draw oval", group: "Geometry" },
    zoom: { id: "zoom", icon: "bi-zoom-in", title: "Zoom (Z)", group: "" },
  };

  let {
    step,
    tool,
    canEdit = true,
    canClean = true,
    canUpload = true,
    pageMode = "pages",
    showPolygon = false,
    canCopyStyle = false,
    geometryActions,
    onselect,
  }: {
    step: string;
    tool: string;
    canEdit?: boolean;
    canClean?: boolean;
    canUpload?: boolean;
    pageMode?: "pages" | "strip";
    showPolygon?: boolean;
    canCopyStyle?: boolean;
    /** Typeset geometry shortcuts for the selected region, shown under the Geometry tools. */
    geometryActions?: { fitBubble: () => void; regionBounds: () => void; disabled: boolean };
    onselect: (id: PaletteId) => void;
  } = $props();

  const tools = $derived.by((): ToolDef[] => {
    const zoom = ALL.zoom;
    if (step === "Prepare")
      return pageMode === "strip"
        // The strip view edits breaks directly, replacing the reslice and boundary tools.
        ? [ALL.select, ...(canUpload ? [ALL["add-break"], ALL.crop] : []), zoom]
        : [ALL.select, ...(canUpload ? [ALL.crop, ALL.split, ALL.boundary] : []), zoom];
    if (step === "Translate" || step === "Review")
      return canEdit ? [ALL.select, ALL.region, ALL["read-area"], ALL.reorder, ...(step === 'Review' ? [ALL['assign-character'], ALL['type-brush'], ALL['delete-region']] : []), ALL.censor, zoom] : [ALL.select, ...(step === 'Review' && canClean ? [ALL['type-brush']] : []), zoom];
    if (step === "Clean")
      return canClean
        ? [
            ALL.select,
            { ...ALL.brush, group: "Mask" },
            ALL.erase,
            ALL["mask-grow"],
            ...(canEdit ? [ALL["detect-area"]] : []),
            ALL["bubble-fill"],
            ALL["rect-fill"],
            ALL["clone-stamp"],
            ALL.blur,
            ALL.restore,
            ALL.raw,
            zoom,
          ]
        : [ALL.select, zoom];
    if (step === "Typeset")
      return canClean
        ? [
            ALL.select,
            ALL["style-brush"],
            { ...ALL.brush, title: "Text mask brush (B)", group: "Text mask" },
            { ...ALL.erase, title: "Erase text mask (E)", group: "Text mask" },
            ...(showPolygon ? [ALL.polygon, ALL.rectangle, ALL.oval] : []),
            ALL["sample-pattern"],
            ...(showPolygon && geometryActions ? [
              { id: "fit-bubble", icon: "bi-crosshair", title: "Fit bubble (enclosed interior)", group: "Auto",
                run: geometryActions.fitBubble, off: geometryActions.disabled },
              { id: "region-bounds", icon: "bi-bounding-box", title: "Set polygon to region bounds", group: "Auto",
                run: geometryActions.regionBounds, off: geometryActions.disabled },
            ] satisfies ToolDef[] : []),
            zoom,
          ]
        : [ALL.select, zoom];
    return [zoom];
  });

  const groups = $derived.by(() => {
    const out: { name: string; tools: ToolDef[] }[] = [];
    for (const item of tools) {
      const name = item.group;
      const last = out[out.length - 1];
      if (!last || last.name !== name) out.push({ name, tools: [item] });
      else last.tools.push(item);
    }
    return out;
  });
</script>

{#if tools.length}
  <div class="tool-rail" role="toolbar" aria-label="Tools">
    {#each groups as group (group.name + group.tools[0].id)}
      <div class="rail-group" role="group" aria-label={group.name || "Canvas tools"}>
        {#if group.name}<span class="rail-label" aria-hidden="true">{group.name}</span>{/if}
        {#each group.tools as item (item.id + item.title)}
          <button
            type="button"
            class="ed-rail-btn"
            class:active={!item.run && tool === item.id}
            title={item.title}
            aria-label={item.title}
            aria-pressed={item.run ? undefined : tool === item.id}
            data-find={item.id === "crop" ? "tool-crop" : item.id === "split" ? "tool-split" : item.id === "add-break" ? "tool-add-break" : item.id === "rect-fill" ? "tool-rect-fill" : item.id === "region" ? "tool-region" : item.id === "read-area" ? "tool-read-area" : item.id === "reorder" ? "tool-reorder" : item.id === "type-brush" ? "tool-type-brush" : item.id === "style-brush" ? "tool-style-brush" : item.id === "rectangle" ? "tool-rectangle" : item.id === "sample-pattern" ? "tool-sample-pattern" : item.id === "censor" ? "tool-censor" : item.run ? `rail-${item.id}` : ""}
            disabled={item.off || (["polygon", "rectangle", "oval"].includes(item.id) && !canClean) ||
              (item.id === "style-brush" && tool !== item.id && !canCopyStyle)}
            onclick={() => item.run ? item.run() : onselect(item.id as PaletteId)}
          >
            <i class="bi {item.icon}"></i>
          </button>
        {/each}
      </div>
    {/each}
  </div>
{/if}

<style>
  .tool-rail {
    position: absolute;
    left: 0;
    top: 12px;
    z-index: 6;
    display: flex;
    flex-direction: column;
    gap: 8px;
    align-items: center;
    max-height: calc(100% - 24px);
    overflow: auto;
    /* 4px from the frame edge, then the 22px label and its 6px gap. */
    padding-left: 32px;
    pointer-events: none;
    background: transparent;
    border: 0;
  }
  .rail-group {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    pointer-events: none;
  }
  /* The name used to sit in the stack and separate this cluster from the one above. */
  .rail-group:has(.rail-label) {
    margin-top: 28px;
  }
  .rail-label {
    position: absolute;
    top: 50%;
    right: calc(100% + 6px);
    z-index: 1;
    box-sizing: border-box;
    height: 22px;
    padding: 0 8px;
    display: grid;
    place-items: center;
    white-space: nowrap;
    /* Half the fixed height keeps the rotated pill's edge against the buttons. */
    translate: calc(50% - 11px) -50%;
    rotate: -90deg;
    border: 1px solid var(--hud-line);
    border-radius: 999px;
    background: var(--hud-bg-2);
    color: var(--hud-text);
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.08);
    font: 400 11px/1 "Inter", system-ui, sans-serif;
    text-transform: uppercase;
  }
  .ed-rail-btn {
    width: 40px;
    height: 40px;
    display: grid;
    place-items: center;
    border: 1px solid var(--hud-line);
    background: var(--hud-bg-2);
    color: var(--hud-text);
    border-radius: 50%;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.08);
    pointer-events: auto;
    cursor: pointer;
  }
  .ed-rail-btn:hover:not(:disabled) {
    border-color: var(--hud-teal-ink);
    color: var(--hud-teal-ink);
  }
  .ed-rail-btn.active, .ed-rail-btn[aria-pressed="true"] {
    background: var(--hud-teal-dim);
    color: var(--hud-teal-ink);
    border-color: var(--hud-teal-ink);
  }
  .ed-rail-btn:disabled {
    opacity: 0.4;
    cursor: default;
  }
</style>
