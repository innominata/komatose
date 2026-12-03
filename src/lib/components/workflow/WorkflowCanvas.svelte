<script lang="ts" module>
  /**
   * Where the centre of the view sat on the current page, as a fraction of the page, and in
   * which step and view mode. Kept outside the component so it survives the canvas being
   * rebuilt when the step changes.
   */
  let viewAnchor: { pageId: string; step: string; mode: string; fx: number; fy: number } | null = null;
</script>

<script lang="ts">
  import PlacedAssetsCanvas from "./PlacedAssetsCanvas.svelte";
  import type { CensorRect } from "$lib/censor";
  import {ASSET_DRAG_TYPE,type CleanAsset,type PlacedAsset} from "$lib/cleanAssets";
  import type { ImageRow, LineRow } from "$lib/types";
  import { missingRegionCopy, missingRegionCopyLabel } from "$lib/exceptions";
  import { builtinRegionKinds, regionColor, regionKindLabel } from "$lib/regionCatalog";
  import { regionPaintOrder, translatePolygon } from "$lib/regionGeometry";
  import { polygonEdgeHandle, rotateNormalizedPoints } from "$lib/textTransform";
  import { interpolateBrushPixels } from "$lib/cloneStamp";
  import { blurSigma } from "$lib/blurBrush";
  import { regionTextPaths, smoothPath } from "$lib/textPath";
  import { regionAtPoint } from "$lib/regionTextDrop";
  import type {
    FittedLayout,
    MaskStroke,
    PageData,
    Point,
    RegionData,
    TextStyle,
    WorkflowDoc,
  } from "$lib/workflow";

  export type StudioDrawing = {
    start: Point;
    end: Point;
    points: Point[];
    vertex?: number;
    /** A Shift-drag of a polygon corner: slants that edge and ramps the text size along it. */
    ramp?: boolean;
    revision?: number;
    bounds?: { x: number; y: number; w: number; h: number };
    regionId?: string;
    corner?: number;
    regionRevision?: number;
    rotation?: { center: Point; polygon: Point[]; initial: number };
    skew?: { axis: "x" | "y"; initial: number; angle: number; center: Point; style: TextStyle };
    polygonDrag?: boolean;
  };

  type ScrollAction = (node: HTMLElement) => { destroy(): void };
  /** A page in the continuous view: its artwork as this step shows it, and its regions in order. */
  export type StripPage = { page: ImageRow; number: number; image: string; lines: LineRow[] };

  let {
    page,
    step,
    pageTool,
    tool,
    zoom,
    zooming,
    compare,
    reviewSideBySide = false,
    rawPageImage = "",
    showMask,
    showRegions,
    ghostRegions = false,
    canEdit,
    canClean,
    busy,
    lineId,
    radius,
    feather = 100,
    regionLabelScale,
    colorFor = (id) => regionColor(id, builtinRegionKinds()),
    labelFor = (id) => regionKindLabel(id, builtinRegionKinds()),
    speakerLabelFor = () => '',
    regionDirectorNote = () => undefined,
    pageImage,
    cloneSource = null,
    cloneOffset = null,
    cloneEpoch = 0,
    blurEpoch = 0,
    restoreEpoch = 0,
    onclonesource,
    pageDoc,
    regionDoc,
    selected,
    pageLines,
    strokes,
    drawing = $bindable(null),
    polygonDraft = $bindable([]),
    cropDraft = $bindable(null),
    splitPosition = $bindable(0.5),
    canvasWidth = $bindable(0),
    svgEl = $bindable(),
    prepElement = $bindable(),
    canvasScrollEl = $bindable(),
    selectedPolygon,
    scrollAction,
    regionLayout,
    regionTextMask,
    maskWand = false,
    overlayStyle,
    adjustedBounds,
    graphicAsset,
    placedAssets = [],
    censorRects = [],
    censorEditable = false,
    oncensordelete,
    selectedAssetId = "",
    editAssets = false,
    onassetselect = () => {},
    onassetschange = () => {},
    onassetdrop = () => {},
    ontextdrop,
    pendingFills = [],
    rotationCenter,
    rotationAngle,
    skewAngle,
    asset,
    openActions,
    prepDown,
    prepUp,
    prepPoint,
    down,
    move,
    up,
    dragRegion,
    selectLine,
    reorderFromId = "",
    onreorderclick,
    onstylebrush,
    onassigncharacter,
    ondeleteregion,
    startPolygonDrag,
    startRotation,
    rotationKey,
    startSkew,
    skewKey,
    oncompletepolygon,
    onact,
    onnotify,
    drawTextPath = false,
    ondrawtextpath,
    stripPages = [],
    onstrippage,
  }: {
    page: ImageRow | undefined;
    step: string;
    pageTool: string;
    tool: string;
    speakerLabelFor?: (id: string) => string;
    /** Director's note that it could not apply the saved proofread to a region, while current. */
    regionDirectorNote?: (line: LineRow) => string | undefined;
    onassigncharacter?: (id: string) => void;
    /** The Review step's Delete region tool: a click deletes the region. */
    ondeleteregion?: (id: string) => void;
    zoom: number;
    zooming: boolean;
    compare: boolean;
    reviewSideBySide?: boolean;
    rawPageImage?: string;
    showMask: boolean;
    showRegions: boolean;
    ghostRegions?: boolean;
    canEdit: boolean;
    canClean: boolean;
    busy: boolean;
    lineId: string;
    radius: number;
    feather?: number;
    regionLabelScale: number;
    colorFor?: (id: string) => string;
    labelFor?: (id: string) => string;
    pageImage: string;
    cloneSource?: Point | null;
    cloneOffset?: Point | null;
    cloneEpoch?: number;
    blurEpoch?: number;
    restoreEpoch?: number;
    onclonesource?: (point: Point) => void;
    pageDoc: WorkflowDoc<PageData> | undefined;
    regionDoc: WorkflowDoc<RegionData> | undefined;
    selected: LineRow | undefined;
    pageLines: LineRow[];
    strokes: MaskStroke[];
    drawing?: StudioDrawing | null;
    polygonDraft?: Point[];
    cropDraft?: { start: Point; end: Point } | null;
    splitPosition?: number;
    canvasWidth?: number;
    svgEl?: SVGSVGElement;
    prepElement?: HTMLDivElement;
    canvasScrollEl?: HTMLDivElement;
    selectedPolygon: Point[];
    scrollAction: ScrollAction;
    regionLayout: (id: string) => FittedLayout | undefined;
    regionTextMask: (id: string) => string | undefined;
    /** The text mask brush and erase are in magic wand mode: click, no brush circle. */
    maskWand?: boolean;
    overlayStyle: (line: LineRow, layout: { style: TextStyle }) => string | undefined;
    adjustedBounds: (d: StudioDrawing) => { x: number; y: number; w: number; h: number };
    graphicAsset?: (hash:string)=>string;
    placedAssets?: PlacedAsset[];
    /** Censor boxes to show (Translate/Review), in page fractions. */
    censorRects?: CensorRect[];
    /** The Censor tool is active: each box gets a remove button. */
    censorEditable?: boolean;
    oncensordelete?: (id: string) => void;
    selectedAssetId?: string;
    editAssets?: boolean;
    onassetselect?: (id:string)=>void;
    onassetschange?: (list:PlacedAsset[])=>void;
    onassetdrop?: (asset:CleanAsset,x:number,y:number)=>void;
    /** Text dropped on a region, e.g. a selection dragged from a proofreader reply. */
    ontextdrop?: (lineId: string, text: string) => void;
    /** Bubble-fill clicks waiting their turn (page fractions), the first one filling now. */
    pendingFills?: Point[];
    rotationCenter: (line: LineRow) => Point;
    rotationAngle: (d: StudioDrawing) => number;
    skewAngle: (d: StudioDrawing) => number;
    asset: (hash?: string) => string;
    openActions: (event: MouseEvent, imageId: string, lineId?: string) => void;
    prepDown: (e: PointerEvent) => void;
    prepUp: () => void;
    prepPoint: (e: PointerEvent) => Point;
    down: (e: PointerEvent) => void;
    move: (e: PointerEvent) => void;
    up: (e: PointerEvent) => void;
    dragRegion: (e: PointerEvent, line: LineRow, corner?: number) => void;
    selectLine: (id: string, origin: "page") => void;
    reorderFromId?: string;
    onreorderclick?: (id: string) => void;
    onstylebrush: (id: string) => void;
    startPolygonDrag: (e: PointerEvent) => void;
    startRotation: (e: PointerEvent) => void;
    rotationKey: (e: KeyboardEvent) => void;
    startSkew: (axis: "x" | "y", e: PointerEvent) => void;
    skewKey: (axis: "x" | "y", e: KeyboardEvent) => void;
    oncompletepolygon: () => void;
    onact: (body: Record<string, unknown>) => unknown;
    onnotify: (text: string) => void;
    /** Drawing a new text path for the selected region: clicks place its points. */
    drawTextPath?: boolean;
    ondrawtextpath?: (on: boolean) => void;
    /**
     * Every page of the chapter for the continuous view, which stacks them in one scrolling
     * column. The current page is the full editor; the others are previews, and clicking one,
     * or scrolling it to the middle of the view, makes it the current page.
     */
    stripPages?: StripPage[];
    /** A preview page was clicked (with the region under the click) or scrolled to the middle. */
    onstrippage?: (id: string, lineId?: string) => void;
  } = $props();

  let brushHover = $state<{ x: number; y: number } | null>(null);
  let cloneOverlay: HTMLCanvasElement | undefined = $state();
  let cloneSnapshot: HTMLCanvasElement | null = null;
  let clonePreviewKey = "";
  let clonePainted = 0;
  let blurSnapshot: HTMLCanvasElement | null = null;
  let blurFiltered = $state<HTMLCanvasElement | null>(null);
  let blurMask: HTMLCanvasElement | null = null;
  let blurPreviewKey = "";
  let blurPainted = 0;
  let restoreSnapshot = $state<HTMLCanvasElement | null>(null);
  let restorePreviewKey = "";
  let restorePainted = 0;
  let featherStamp: HTMLCanvasElement | null = null;
  let featherStampKey = "";
  let ovalHover = $state<Point | null>(null);

  // ── Type on paths ────────────────────────────────────────────────────
  let pathDrag = $state<{ path: number; index: number; points: Point[] } | null>(null);
  let pathDraft = $state<Point[]>([]);
  let draftHover = $state<Point | null>(null);
  const textPaths = $derived(step === "Typeset" && showRegions && selected && regionDoc ? regionTextPaths(regionDoc.data) : []);
  const livePaths = $derived(textPaths.map((p, i) => (pathDrag?.path === i ? pathDrag.points : p.points)));
  const pathEditable = $derived(!!(textPaths.length && canClean && !busy && !regionDoc?.data.locked && tool === "select" && !drawTextPath));
  $effect(() => {
    if (!drawTextPath) {
      pathDraft = [];
      draftHover = null;
    }
  });
  function savePaths(paths: Point[][]) {
    if (!selected || !regionDoc) return;
    void onact({
      action: "region", id: selected.id, expectedRevision: regionDoc.revision,
      data: { textPaths: paths.map((points, i) => ({ ...(textPaths[i] ?? {}), points })) },
    });
  }
  function withPath(i: number, points: Point[]) {
    return livePaths.map((p, k) => (k === i ? points : p));
  }
  function pathHandleDown(e: PointerEvent, path: number, i: number) {
    e.stopPropagation();
    if (!pathEditable) return;
    const pts = livePaths[path];
    if (e.shiftKey) {
      if (pts.length > 2) savePaths(withPath(path, pts.filter((_, n) => n !== i)));
      else onnotify("A text path needs at least two points. Remove the line in the Shape tab instead.");
      return;
    }
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    pathDrag = { path, index: i, points: pts.map((p) => ({ ...p })) };
  }
  function pathHandleMove(e: PointerEvent) {
    if (!pathDrag) return;
    const p = pagePointFromEvent(e);
    if (p) pathDrag.points[pathDrag.index] = p;
  }
  function pathHandleUp() {
    if (!pathDrag) return;
    const { path, points } = pathDrag;
    const before = textPaths[path]?.points ?? [];
    const moved = points.some((p, n) => p.x !== before[n]?.x || p.y !== before[n]?.y);
    pathDrag = null;
    if (moved) savePaths(withPath(path, points));
  }
  function pathHandleKey(e: KeyboardEvent, path: number, i: number) {
    const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (!step || !pathEditable || !page) return;
    e.preventDefault();
    e.stopPropagation();
    const n = e.shiftKey ? 10 : 1;
    savePaths(withPath(path, livePaths[path].map((p, k) => (k === i ? { x: p.x + (step[0] * n) / page!.width, y: p.y + (step[1] * n) / page!.height } : p))));
  }
  /** Double-click on a line: a new point on the nearest stretch between two of its handles. */
  function insertPathPoint(e: MouseEvent, path: number) {
    e.stopPropagation();
    const p = pagePointFromEvent(e);
    const pts = livePaths[path];
    if (!pathEditable || !p || !page || pts.length >= 64) return;
    const w = page.width, h = page.height;
    let best = 0, bestDist = Infinity;
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i], b = pts[i + 1];
      const dx = (b.x - a.x) * w, dy = (b.y - a.y) * h;
      const t = Math.max(0, Math.min(1, (((p.x - a.x) * w) * dx + ((p.y - a.y) * h) * dy) / (dx * dx + dy * dy || 1)));
      const d = Math.hypot((a.x - p.x) * w + t * dx, (a.y - p.y) * h + t * dy);
      if (d < bestDist) { bestDist = d; best = i; }
    }
    savePaths(withPath(path, [...pts.slice(0, best + 1), p, ...pts.slice(best + 1)]));
  }
  // Drawing a new line: each click places a point; double-click or Enter finishes.
  function draftDown(e: PointerEvent) {
    e.stopPropagation();
    e.preventDefault();
    const p = pagePointFromEvent(e);
    if (!p) return;
    pathDraft = [...pathDraft, p];
  }
  function finishDraft() {
    // The double-click that finishes also placed its point twice; keep it once.
    const pts = pathDraft.filter((p, i, all) => i === 0 || Math.hypot(p.x - all[i - 1].x, p.y - all[i - 1].y) > 2e-3);
    if (pts.length < 2) {
      onnotify("Click at least two points along the art to draw a line.");
      return;
    }
    if (!selected || !regionDoc) return;
    void onact({
      action: "region", id: selected.id, expectedRevision: regionDoc.revision,
      data: { textPaths: [...textPaths, { points: pts.slice(0, 64) }] },
    });
    ondrawtextpath?.(false);
  }
  function draftKey(e: KeyboardEvent) {
    if (!drawTextPath) return;
    if (e.key === "Escape") { e.preventDefault(); ondrawtextpath?.(false); }
    else if (e.key === "Enter") { e.preventDefault(); finishDraft(); }
    else if (e.key === "Backspace" && pathDraft.length) { e.preventDefault(); pathDraft = pathDraft.slice(0, -1); }
  }
  function livePolygon(points: Point[]): Point[] {
    const drag = drawing;
    if (drag?.polygonDrag)
      return translatePolygon(points, drag.end.x - drag.start.x, drag.end.y - drag.start.y);
    if (drag?.vertex != null && drag.vertex < points.length)
      return points.map((p, i) => (i === drag.vertex ? drag.end : p));
    if (drag?.rotation && page && drag.regionId === selected?.id) {
      const angle = rotationAngle(drag);
      if (!angle) return drag.rotation.polygon;
      return rotateNormalizedPoints(drag.rotation.polygon, drag.rotation.center, angle, page.width, page.height);
    }
    return points;
  }
  const ovalGuides = $derived.by(() => {
    if (step !== "Typeset" || tool !== "oval" || !page) return [];
    const box = drawing;
    const drawingOval = !!(
      box &&
      !box.rotation &&
      !box.skew &&
      box.vertex == null &&
      box.corner == null &&
      !box.regionId
    );
    if (drawingOval && box) {
      return [
        { axis: "h" as const, at: Math.min(box.start.y, box.end.y) },
        { axis: "h" as const, at: Math.max(box.start.y, box.end.y) },
        { axis: "v" as const, at: Math.min(box.start.x, box.end.x) },
        { axis: "v" as const, at: Math.max(box.start.x, box.end.x) },
      ];
    }
    if (!ovalHover) return [];
    return [
      { axis: "h" as const, at: ovalHover.y },
      { axis: "v" as const, at: ovalHover.x },
    ];
  });
  function trackHover(e: PointerEvent) {
    trackBrush(e);
    if (!page || tool !== "oval" || step !== "Typeset" || zooming) {
      ovalHover = null;
      return;
    }
    const box = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
    if (!box.width || !box.height) return;
    ovalHover = {
      x: Math.max(0, Math.min(1, (e.clientX - box.left) / box.width)),
      y: Math.max(0, Math.min(1, (e.clientY - box.top) / box.height)),
    };
  }
  function trackBrush(e: PointerEvent) {
    if (!page || !["brush", "erase", "clone-stamp", "blur", "restore", "raw"].includes(tool) || zooming) {
      brushHover = null;
      return;
    }
    const box = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
    if (!box.width || !box.height) return;
    brushHover = {
      x: Math.max(0, Math.min(page.width, ((e.clientX - box.left) / box.width) * page.width)),
      y: Math.max(0, Math.min(page.height, ((e.clientY - box.top) / box.height) * page.height)),
    };
  }
  function regionCenter(line: LineRow) {
    return {
      x: (line.x ?? 0) + (line.w ?? 0.2) / 2,
      y: (line.y ?? 0) + (line.h ?? 0.1) / 2,
    };
  }
  function textMaskCss(hash?: string) {
    if (!hash) return "";
    const url = asset(hash);
    return `mask-image:url("${url}");-webkit-mask-image:url("${url}");mask-size:100% 100%;-webkit-mask-size:100% 100%;mask-mode:luminance;-webkit-mask-source-type:luminance`;
  }
  /** The region a dragged text selection would land in, outlined while dragging. */
  let textDropId = $state("");
  const textDropLine = $derived(pageLines.find((l) => l.id === textDropId));
  function textDropTarget(e: DragEvent) {
    if (!ontextdrop || !canEdit || busy || compare || step === "Clean" || step === "Prepare") return undefined;
    const types = e.dataTransfer?.types ?? [];
    if (!types.includes("text/plain") || types.includes(ASSET_DRAG_TYPE) || types.includes("Files")) return undefined;
    const point = pagePointFromEvent(e);
    return point ? regionAtPoint(pageLines.filter((l) => l.sourceState !== "ignored"), point) : undefined;
  }
  function pagePointFromEvent(e: MouseEvent): Point | null {
    if (!svgEl) return null;
    const box = svgEl.getBoundingClientRect();
    if (!box.width || !box.height) return null;
    return {
      x: Math.max(0, Math.min(1, (e.clientX - box.left) / box.width)),
      y: Math.max(0, Math.min(1, (e.clientY - box.top) / box.height)),
    };
  }
  function handleContext(e: MouseEvent) {
    if (tool === "clone-stamp" && step === "Clean" && !zooming && page) {
      e.preventDefault();
      e.stopPropagation();
      const point = pagePointFromEvent(e);
      if (point) onclonesource?.(point);
      return;
    }
    if (page) openActions(e, page.id);
  }
  function clearCloneOverlay() {
    if (!cloneOverlay) return;
    const ctx = cloneOverlay.getContext("2d");
    if (ctx) ctx.clearRect(0, 0, cloneOverlay.width, cloneOverlay.height);
  }
  function stampClonePreview(points: Point[]) {
    if (!page || !cloneOverlay || !cloneSnapshot || !cloneOffset) return;
    if (cloneOverlay.width !== page.width || cloneOverlay.height !== page.height) {
      cloneOverlay.width = page.width;
      cloneOverlay.height = page.height;
    }
    const ctx = cloneOverlay.getContext("2d");
    if (!ctx) return;
    const ox = cloneOffset.x * page.width;
    const oy = cloneOffset.y * page.height;
    const pixels = interpolateBrushPixels(points, page.width, page.height);
    for (const dest of pixels) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(dest.x + 0.5, dest.y + 0.5, Math.max(1, radius), 0, Math.PI * 2);
      ctx.clip();
      ctx.drawImage(cloneSnapshot, ox, oy);
      ctx.restore();
    }
  }
  $effect(() => {
    if (tool !== "clone-stamp" || !page || !pageImage) {
      cloneSnapshot = null;
      clonePreviewKey = "";
      if (tool !== "blur" && tool !== "restore" && tool !== "raw") clearCloneOverlay();
      return;
    }
    const key = `${page.id}:${pageImage}:${page.width}x${page.height}:${cloneEpoch}`;
    if (clonePreviewKey === key && cloneSnapshot) return;
    const src = pageImage;
    const width = page.width;
    const height = page.height;
    const image = new Image();
    image.onload = () => {
      if (pageImage !== src) return;
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      canvas.getContext("2d")?.drawImage(image, 0, 0, width, height);
      cloneSnapshot = canvas;
      clonePreviewKey = key;
      clearCloneOverlay();
    };
    image.src = src;
  });
  $effect(() => {
    if (tool !== "clone-stamp" || !drawing || !cloneOffset) {
      clonePainted = 0;
      return;
    }
    const pts = drawing.points;
    if (clonePainted >= pts.length) return;
    stampClonePreview(clonePainted === 0 ? pts : pts.slice(clonePainted - 1));
    clonePainted = pts.length;
  });
  function featherStampCanvas(r: number, strength = 100) {
    const key = `${r}:${strength}`;
    if (featherStamp && featherStampKey === key) return featherStamp;
    const size = r * 2 + 1;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    if (strength === 0) {
      ctx.fillStyle = "white";
      ctx.beginPath();
      ctx.arc(r + 0.5, r + 0.5, r, 0, Math.PI * 2);
      ctx.fill();
    } else {
      const inner = 1 - strength / 100;
      const g = ctx.createRadialGradient(r + 0.5, r + 0.5, 0, r + 0.5, r + 0.5, r);
      g.addColorStop(0, "rgba(255,255,255,1)");
      if (inner > 0) g.addColorStop(inner, "rgba(255,255,255,1)");
      for (const t of [0.25, 0.5, 0.75, 1]) {
        const alpha = 1 - t * t * (3 - 2 * t);
        g.addColorStop(inner + (1 - inner) * t, `rgba(255,255,255,${alpha})`);
      }
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, size, size);
    }
    featherStamp = canvas;
    featherStampKey = key;
    return canvas;
  }
  function ensureBlurMask() {
    if (!page) return null;
    if (!blurMask || blurMask.width !== page.width || blurMask.height !== page.height) {
      blurMask = document.createElement("canvas");
      blurMask.width = page.width;
      blurMask.height = page.height;
    }
    return blurMask;
  }
  function makeBlurred(snapshot: HTMLCanvasElement, sigma: number) {
    const canvas = document.createElement("canvas");
    canvas.width = snapshot.width;
    canvas.height = snapshot.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(snapshot, 0, 0);
    ctx.filter = `blur(${sigma}px)`;
    ctx.globalCompositeOperation = "source-atop";
    ctx.drawImage(snapshot, 0, 0);
    ctx.filter = "none";
    ctx.globalCompositeOperation = "source-over";
    return canvas;
  }
  function rebuildBlurOverlay() {
    if (!page || !cloneOverlay || !blurFiltered || !blurMask) return;
    if (cloneOverlay.width !== page.width || cloneOverlay.height !== page.height) {
      cloneOverlay.width = page.width;
      cloneOverlay.height = page.height;
    }
    const ctx = cloneOverlay.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, cloneOverlay.width, cloneOverlay.height);
    ctx.drawImage(blurFiltered, 0, 0);
    ctx.globalCompositeOperation = "destination-in";
    ctx.drawImage(blurMask, 0, 0);
    ctx.globalCompositeOperation = "source-over";
  }
  function stampBlurPreview(points: Point[]) {
    if (!page || !cloneOverlay || !blurFiltered) return;
    const mask = ensureBlurMask();
    const kernel = featherStampCanvas(Math.max(1, radius));
    const maskCtx = mask?.getContext("2d");
    if (!mask || !kernel || !maskCtx) return;
    const pixels = interpolateBrushPixels(points, page.width, page.height);
    const r = Math.max(1, radius);
    for (const dest of pixels) {
      maskCtx.drawImage(kernel, dest.x - r, dest.y - r);
    }
    rebuildBlurOverlay();
  }
  $effect(() => {
    if (tool !== "blur" || !page || !pageImage) {
      blurSnapshot = null;
      blurFiltered = null;
      blurPreviewKey = "";
      if (tool !== "clone-stamp" && tool !== "restore" && tool !== "raw") clearCloneOverlay();
      return;
    }
    const key = `${page.id}:${pageImage}:${page.width}x${page.height}:${blurEpoch}:${radius}`;
    if (blurPreviewKey === key && blurFiltered) return;
    const src = pageImage;
    const width = page.width;
    const height = page.height;
    const sigma = blurSigma(radius);
    if (blurSnapshot && blurPreviewKey.startsWith(`${page.id}:${pageImage}:${width}x${height}:${blurEpoch}:`)) {
      blurFiltered = makeBlurred(blurSnapshot, sigma);
      blurPreviewKey = key;
      blurPainted = 0;
      const mask = ensureBlurMask();
      mask?.getContext("2d")?.clearRect(0, 0, mask.width, mask.height);
      clearCloneOverlay();
      return;
    }
    const image = new Image();
    image.onload = () => {
      if (pageImage !== src || tool !== "blur") return;
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      canvas.getContext("2d")?.drawImage(image, 0, 0, width, height);
      blurSnapshot = canvas;
      blurFiltered = makeBlurred(canvas, sigma);
      blurPreviewKey = key;
      blurPainted = 0;
      const mask = ensureBlurMask();
      mask?.getContext("2d")?.clearRect(0, 0, mask.width, mask.height);
      clearCloneOverlay();
    };
    image.src = src;
  });
  $effect(() => {
    if (tool !== "blur" || !drawing) {
      blurPainted = 0;
      return;
    }
    if (!blurFiltered) return;
    const pts = drawing.points;
    if (blurPainted === 0) {
      const mask = ensureBlurMask();
      mask?.getContext("2d")?.clearRect(0, 0, mask.width, mask.height);
      clearCloneOverlay();
    }
    if (blurPainted >= pts.length) return;
    stampBlurPreview(blurPainted === 0 ? pts : pts.slice(blurPainted - 1));
    blurPainted = pts.length;
  });
  function rebuildRestoreOverlay() {
    if (!page || !cloneOverlay || !restoreSnapshot || !blurMask) return;
    if (cloneOverlay.width !== page.width || cloneOverlay.height !== page.height) {
      cloneOverlay.width = page.width;
      cloneOverlay.height = page.height;
    }
    const ctx = cloneOverlay.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, cloneOverlay.width, cloneOverlay.height);
    ctx.drawImage(restoreSnapshot, 0, 0);
    ctx.globalCompositeOperation = "destination-in";
    ctx.drawImage(blurMask, 0, 0);
    ctx.globalCompositeOperation = "source-over";
  }
  function stampRestorePreview(points: Point[]) {
    if (!page || !cloneOverlay || !restoreSnapshot) return;
    const mask = ensureBlurMask();
    const kernel = featherStampCanvas(Math.max(1, radius), feather);
    const maskCtx = mask?.getContext("2d");
    if (!mask || !kernel || !maskCtx) return;
    const pixels = interpolateBrushPixels(points, page.width, page.height);
    const r = Math.max(1, radius);
    for (const dest of pixels) {
      maskCtx.drawImage(kernel, dest.x - r, dest.y - r);
    }
    rebuildRestoreOverlay();
  }
  const stampSrc = $derived(
    tool === "restore" && pageDoc?.data.previousArtwork
      ? asset(pageDoc.data.previousArtwork)
      : tool === "raw" && pageDoc?.data.prepared
        ? asset(pageDoc.data.prepared)
        : "",
  );
  const stampTool = $derived(tool === "restore" || tool === "raw");
  $effect(() => {
    if (!stampTool || !page || !stampSrc) {
      restoreSnapshot = null;
      restorePreviewKey = "";
      if (tool !== "clone-stamp" && tool !== "blur") clearCloneOverlay();
      return;
    }
    const key = `${page.id}:${tool}:${stampSrc}:${page.width}x${page.height}:${restoreEpoch}`;
    if (restorePreviewKey === key && restoreSnapshot) return;
    const src = stampSrc;
    const kind = tool;
    const width = page.width;
    const height = page.height;
    const image = new Image();
    image.onload = () => {
      if (stampSrc !== src || tool !== kind) return;
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      canvas.getContext("2d")?.drawImage(image, 0, 0, width, height);
      restoreSnapshot = canvas;
      restorePreviewKey = key;
      restorePainted = 0;
      const mask = ensureBlurMask();
      mask?.getContext("2d")?.clearRect(0, 0, mask.width, mask.height);
      clearCloneOverlay();
    };
    image.src = src;
  });
  $effect(() => {
    if (!stampTool || !drawing) {
      restorePainted = 0;
      return;
    }
    if (!restoreSnapshot) return;
    const pts = drawing.points;
    if (restorePainted === 0) {
      const mask = ensureBlurMask();
      mask?.getContext("2d")?.clearRect(0, 0, mask.width, mask.height);
      clearCloneOverlay();
    }
    if (restorePainted >= pts.length) return;
    stampRestorePreview(restorePainted === 0 ? pts : pts.slice(restorePainted - 1));
    restorePainted = pts.length;
  });
  const cloneDest = $derived.by(() => {
    if (tool !== "clone-stamp" || !page) return null;
    if (drawing) {
      const last = drawing.points[drawing.points.length - 1] ?? drawing.end;
      return { x: last.x * page.width, y: last.y * page.height };
    }
    return brushHover;
  });
  const cloneSourceCursor = $derived.by(() => {
    if (tool !== "clone-stamp" || !page || !cloneSource) return null;
    if (cloneOffset && cloneDest)
      return { x: cloneDest.x - cloneOffset.x * page.width, y: cloneDest.y - cloneOffset.y * page.height };
    return { x: cloneSource.x * page.width, y: cloneSource.y * page.height };
  });
  function scrollToActivePage() {
    const scroller = canvasScrollEl;
    const el = scroller?.querySelector("[data-active-page]");
    if (!scroller || !(el instanceof HTMLElement)) return;
    const s = scroller.getBoundingClientRect();
    const c = el.getBoundingClientRect();
    // The page's top near the top of the view, or a short page centred, so it covers the
    // middle of the view and stays the current page.
    const top = c.height >= s.height / 2 - 18 ? c.top - s.top - 18 : c.top - s.top - (s.height - c.height) / 2;
    ignoreScrollUntil = performance.now() + 150;
    scroller.scrollTo({
      left: scroller.scrollLeft + c.left - s.left - Math.max(0, (scroller.clientWidth - c.width) / 2),
      top: scroller.scrollTop + top,
    });
  }
  /** Updates which previews are drawn and, after a scroll, which page is current. */
  function trackStrip(fromScroll: boolean) {
    const scroller = canvasScrollEl;
    if (!continuous || !scroller || !page) return;
    const s = scroller.getBoundingClientRect();
    const mid = s.top + s.height / 2;
    const margin = s.height * 1.5;
    const near = new Set<string>();
    let centre = "";
    for (const el of scroller.querySelectorAll<HTMLElement>(":scope > [data-page-id]")) {
      const r = el.getBoundingClientRect();
      const id = el.dataset.pageId ?? "";
      if (r.bottom > s.top - margin && r.top < s.bottom + margin) near.add(id);
      if (r.top <= mid && r.bottom > mid) centre = id;
    }
    if (near.size !== nearIds.size || [...near].some((id) => !nearIds.has(id))) nearIds = near;
    if (!fromScroll || holding) return;
    // Just after this canvas scrolled to a page itself; look again once that has settled.
    const wait = ignoreScrollUntil - performance.now();
    if (wait > 0) {
      clearTimeout(settleTimer);
      settleTimer = setTimeout(() => trackStrip(true), wait + 10);
      return;
    }
    if (centre && centre !== page.id) {
      ownSwitch = centre;
      onstrippage?.(centre);
    }
  }
  let stripFrame = 0;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  function onStripScroll() {
    recordView();
    if (!continuous || stripFrame) return;
    stripFrame = requestAnimationFrame(() => {
      stripFrame = 0;
      trackStrip(true);
    });
  }
  // Zooming, resizing, or the chapter changing moves the previews: redraw the nearby ones.
  $effect(() => {
    void stripPages;
    void zoom;
    if (!continuous) return;
    const frame = requestAnimationFrame(() => trackStrip(false));
    return () => cancelAnimationFrame(frame);
  });
  function previewDown(e: PointerEvent, sp: StripPage) {
    if (e.button > 2) return;
    e.preventDefault();
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width;
    const y = (e.clientY - r.top) / r.height;
    const hit = showRegions && e.button === 0
      ? [...sp.lines].reverse().find((l) => x >= (l.x ?? 0) && x <= (l.x ?? 0) + (l.w ?? 0.2) && y >= (l.y ?? 0) && y <= (l.y ?? 0) + (l.h ?? 0.1))
      : undefined;
    ownSwitch = sp.page.id;
    onstrippage?.(sp.page.id, hit?.id);
  }
  function flowPath(from: LineRow, to: LineRow, width: number, height: number) {
    const a = regionCenter(from);
    const b = regionCenter(to);
    const x1 = a.x * width;
    const y1 = a.y * height;
    const x2 = b.x * width;
    const y2 = b.y * height;
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len = Math.hypot(dx, dy) || 1;
    const pull = Math.min(48, len * 0.22);
    return `M ${x1} ${y1} Q ${(x1 + x2) / 2 - (dy / len) * pull} ${(y1 + y2) / 2 + (dx / len) * pull} ${x2} ${y2}`;
  }
  // The page sits in a gutter of empty canvas so its edges and corners can be scrolled clear
  // of the floating toolbars. Not for side-by-side review (two pages share the row).
  // Entering a view or changing page centres the view back on the page.
  const continuous = $derived(step !== "Prepare" && !reviewSideBySide && !!page && stripPages.length > 1);
  const gutter = $derived(!continuous && (step === "Prepare" || !reviewSideBySide));
  const stripIndex = $derived(continuous && page ? stripPages.findIndex((sp) => sp.page.id === page!.id) : -1);
  const stripBefore = $derived(stripIndex > 0 ? stripPages.slice(0, stripIndex) : []);
  const stripAfter = $derived(stripIndex >= 0 ? stripPages.slice(stripIndex + 1) : []);
  /** The page this canvas made current itself (a click or a scroll): the view stays where it is. */
  let ownSwitch = "";
  let ignoreScrollUntil = 0;
  /** Previews within about a screen and a half of the view; the rest are blank placeholders. */
  let nearIds = $state<Set<string>>(new Set());
  const holding = $derived(!!drawing || polygonDraft.length > 0 || !!cropDraft || !!pathDrag || pathDraft.length > 0);
  /** The page element being edited, for placing the raw crop preview beside it. */
  let mainPageEl = $state<HTMLElement>();
  /** Where the Typeset raw crop preview sits, in the canvas container's coordinates. */
  let rawPeek = $state<{ left: number; top: number; width: number; height: number; docked: boolean } | null>(null);
  let rawPeekCollapsed = $state(false);
  const rawPeekCrop = $derived.by(() => {
    if (step !== "Typeset" || compare || !selected || !page || !rawPageImage) return null;
    const pad = 0.04;
    const w = selected.w ?? 0.2, h = selected.h ?? 0.1;
    const px = Math.min(w, h) * pad + 0.004;
    const x0 = Math.max(0, (selected.x ?? 0) - px), y0 = Math.max(0, (selected.y ?? 0) - px * (page.width / page.height));
    const x1 = Math.min(1, (selected.x ?? 0) + w + px), y1 = Math.min(1, (selected.y ?? 0) + h + px * (page.width / page.height));
    if (x1 <= x0 || y1 <= y0) return null;
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0, pw: (x1 - x0) * page.width, ph: (y1 - y0) * page.height };
  });
  function placeRawPeek() {
    const crop = rawPeekCrop, scroller = canvasScrollEl, el = mainPageEl;
    if (!crop || !scroller || !el) { rawPeek = null; return; }
    const parent = scroller.offsetParent instanceof HTMLElement ? scroller.offsetParent : scroller.parentElement;
    if (!parent) { rawPeek = null; return; }
    const s = scroller.getBoundingClientRect(), r = el.getBoundingClientRect(), o = parent.getBoundingClientRect();
    const viewRight = s.left + scroller.clientLeft + scroller.clientWidth;
    // The tool rail floats over the canvas's left edge.
    const rail = (scroller.closest(".canvas-and-panel") ?? parent).querySelector(".tool-rail");
    const viewLeft = Math.max(s.left + scroller.clientLeft, rail ? rail.getBoundingClientRect().right : 0);
    const viewTop = s.top + scroller.clientTop, viewBottom = viewTop + scroller.clientHeight;
    const margin = 14, minWidth = 150, maxWidth = 420;
    const leftGap = Math.max(0, r.left - viewLeft) - margin * 2;
    const rightGap = Math.max(0, viewRight - r.right) - margin * 2;
    const docked = Math.max(leftGap, rightGap) < minWidth;
    const room = docked ? 240 : Math.min(maxWidth, Math.max(leftGap, rightGap));
    const maxHeight = Math.max(80, Math.min(viewBottom - viewTop - margin * 2 - 30, docked ? 260 : 560));
    const scale = Math.min(room / crop.pw, maxHeight / crop.ph, 4);
    const width = Math.max(40, crop.pw * scale), height = Math.max(24, crop.ph * scale);
    let left: number;
    // Docked over the page: in the top corner away from the region, clear of the tool rail.
    const regionMid = r.left + (crop.x + crop.w / 2) * r.width;
    if (docked) left = regionMid > (viewLeft + viewRight) / 2 ? viewLeft + margin : viewRight - margin - width;
    else if (rightGap >= leftGap) left = r.right + margin + (rightGap - width) / 2;
    else left = viewLeft + margin + (leftGap - width) / 2;
    // Level with the region on screen, kept inside the view.
    const regionTop = r.top + crop.y * r.height + (crop.h * r.height - height) / 2;
    const top = docked ? viewTop + margin : Math.min(Math.max(regionTop, viewTop + margin + 22), viewBottom - margin - height);
    rawPeek = { left: left - o.left, top: top - o.top, width, height, docked };
  }
  let rawPeekFrame = 0;
  function queueRawPeek() {
    if (rawPeekFrame) return;
    rawPeekFrame = requestAnimationFrame(() => { rawPeekFrame = 0; placeRawPeek(); });
  }
  $effect(() => {
    void rawPeekCrop; void zoom; void mainPageEl;
    const scroller = canvasScrollEl;
    if (!rawPeekCrop || !scroller) { rawPeek = null; return; }
    queueRawPeek();
    const observer = new ResizeObserver(queueRawPeek);
    observer.observe(scroller);
    if (mainPageEl) observer.observe(mainPageEl);
    scroller.addEventListener("scroll", queueRawPeek, { passive: true });
    return () => { observer.disconnect(); scroller.removeEventListener("scroll", queueRawPeek); };
  });
  let overscrollFor = "";
  const viewMode = $derived(continuous ? "strip" : gutter ? "page" : "");
  function activePageEl() {
    const scroller = canvasScrollEl;
    const el = scroller?.querySelector("[data-active-page]") ?? scroller?.querySelector(".canvas-page.overscroll");
    return el instanceof HTMLElement ? el : null;
  }
  let anchorFrame = 0;
  /** Remembers the spot on the page at the centre of the view (throttled to a frame). */
  function recordView() {
    if (anchorFrame) return;
    anchorFrame = requestAnimationFrame(() => {
      anchorFrame = 0;
      const scroller = canvasScrollEl, el = activePageEl();
      if (!scroller || !el || !page || !viewMode) return;
      const s = scroller.getBoundingClientRect(), r = el.getBoundingClientRect();
      if (!r.width || !r.height) return;
      viewAnchor = { pageId: page.id, step, mode: viewMode,
        fx: (s.left + s.width / 2 - r.left) / r.width, fy: (s.top + s.height / 2 - r.top) / r.height };
    });
  }
  /** Scrolls so the remembered spot on the page is at the centre of the view again. */
  function restoreView(anchor: NonNullable<typeof viewAnchor>) {
    const scroller = canvasScrollEl, el = activePageEl();
    if (!scroller || !el) return false;
    const s = scroller.getBoundingClientRect(), r = el.getBoundingClientRect();
    ignoreScrollUntil = performance.now() + 150;
    scroller.scrollTo({
      left: scroller.scrollLeft + r.left + anchor.fx * r.width - (s.left + s.width / 2),
      top: scroller.scrollTop + r.top + anchor.fy * r.height - (s.top + s.height / 2),
    });
    return true;
  }
  $effect(() => {
    const key = page ? `${step}:${page.id}:${viewMode}` : "";
    if (key === overscrollFor) return;
    overscrollFor = key;
    if (!key || (!continuous && !gutter)) return;
    // Changing step or view mode on the same page keeps the view where it was on the page.
    const anchor = viewAnchor;
    if (anchor && anchor.pageId === page!.id && (anchor.step !== step || anchor.mode !== viewMode)) {
      ownSwitch = "";
      viewAnchor = { ...anchor, step, mode: viewMode };
      // Again a frame later, once panels that the new step opens or closes have settled.
      if (restoreView(anchor)) requestAnimationFrame(() => {
        restoreView(anchor);
        if (continuous) trackStrip(false);
      });
      return;
    }
    if (continuous) {
      // Without waiting a frame, so a region scroll that follows (a card picked in the list)
      // starts from this page rather than being undone by it.
      const own = ownSwitch === page!.id;
      ownSwitch = "";
      if (!own) scrollToActivePage();
      trackStrip(false);
      return;
    }
    requestAnimationFrame(() => {
      const scroller = canvasScrollEl;
      const canvas = scroller?.querySelector(".canvas-page.overscroll");
      if (!scroller || !(canvas instanceof HTMLElement)) return;
      const s = scroller.getBoundingClientRect();
      const c = canvas.getBoundingClientRect();
      scroller.scrollTo({
        left: scroller.scrollLeft + c.left - s.left - Math.max(0, (scroller.clientWidth - c.width) / 2),
        top: scroller.scrollTop + c.top - s.top - 18,
      });
    });
  });
</script>

<svelte:window onkeydown={draftKey} />

{#snippet stripPreview(sp: StripPage)}
  <div
    class="canvas-page strip-preview"
    data-page-id={sp.page.id}
    style={`aspect-ratio:${sp.page.width}/${sp.page.height};--page-w:${zoom}%;width:var(--page-w)`}
    role="button"
    tabindex="-1"
    aria-label={`Page ${sp.number}. Click to edit it.`}
    onpointerdown={(e) => previewDown(e, sp)}
  >
    {#if nearIds.has(sp.page.id)}
      <img class="artwork" src={sp.image} alt={`Page ${sp.number}`} draggable="false" />
      {#if (step === "Typeset" || step === "Review") && !compare}{#each sp.lines.filter((l) => l.sourceState !== "ignored") as l (l.id)}{@const layout =
            regionLayout(l.id)}{#if layout}<div class="text-clip"><img
              class="text-overlay"
              style={[overlayStyle(l, layout), textMaskCss(regionTextMask(l.id))].filter(Boolean).join(";")}
              src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(layout.svg)}`}
              alt=""
            /></div>{/if}{/each}{/if}
      {#if showRegions && sp.lines.length}
        <svg viewBox={`0 0 ${sp.page.width} ${sp.page.height}`} aria-hidden="true" pointer-events="none">
          <g opacity={ghostRegions ? 0.1 : 1}>
            {#each sp.lines as l (l.id)}
              <rect
                class:ignored={l.sourceState === "ignored"}
                x={(l.x ?? 0) * sp.page.width}
                y={(l.y ?? 0) * sp.page.height}
                width={(l.w ?? 0.2) * sp.page.width}
                height={(l.h ?? 0.1) * sp.page.height}
                fill="transparent"
                stroke={colorFor(l.lineType)}
                stroke-opacity="1"
                stroke-width="1.5"
                vector-effect="non-scaling-stroke"
              />
            {/each}
          </g>
        </svg>
      {/if}
    {/if}
    <span class="strip-label">{sp.number}</span>
  </div>
{/snippet}

<div class="canvas-scroll" class:zoom-mode={zooming} class:continuous bind:this={canvasScrollEl} use:scrollAction onscroll={onStripScroll}>
  {#if page && step === "Prepare"}
    <div
      bind:this={prepElement}
      class="canvas-page prepare-page"
      class:overscroll={gutter}
      class:zoom-tool={zooming}
      style={`aspect-ratio:${page.width}/${page.height};--page-w:${zoom}%;width:var(--page-w)`}
      role="application"
      aria-label="Page preparation canvas"
      oncontextmenu={(e) => openActions(e, page.id)}
      onpointerdown={prepDown}
      onpointermove={(e) => {
        splitPosition = prepPoint(e).x;
        if (cropDraft)
          cropDraft = { ...cropDraft, end: prepPoint(e) };
      }}
      onpointerup={() => prepUp()}
      onpointercancel={() => (cropDraft = null)}
    >
      <img
        class="artwork"
        src={pageImage || `/api/images/${page.id}?v=${page.updatedAt}`}
        alt={page.originalName}
        draggable="false"
      />
      {#if pageTool === "split"}<div
          style={`position:absolute;left:${splitPosition * 100}%;top:0;height:100%;border-left:2px dashed #ff7050;pointer-events:none`}
        ></div>{/if}
      {#if cropDraft}<div
          style={`position:absolute;left:${Math.min(cropDraft.start.x, cropDraft.end.x) * 100}%;top:${Math.min(cropDraft.start.y, cropDraft.end.y) * 100}%;width:${Math.abs(cropDraft.start.x - cropDraft.end.x) * 100}%;height:${Math.abs(cropDraft.start.y - cropDraft.end.y) * 100}%;border:2px solid #68dac5;background:#68dac533;pointer-events:none`}
        ></div>{/if}
    </div>
  {:else if page}
    {#if reviewSideBySide}
      <div class="canvas-page review-raw-page" style={`aspect-ratio:${page.width}/${page.height};width:calc(${zoom / 2}% - 8px)`} aria-label="Raw page">
        <img class="artwork" src={rawPageImage} alt={`Raw page ${page.pageNumber ?? page.originalName}`} draggable="false" />
        <span class="review-page-label">Raw</span>
      </div>
    {/if}
    {#each stripBefore as sp (sp.page.id)}{@render stripPreview(sp)}{/each}
    <div
      bind:this={mainPageEl}
      class="canvas-page"
      class:overscroll={gutter}
      data-page-id={continuous ? page.id : undefined}
      data-active-page={continuous ? "" : undefined}
      bind:clientWidth={canvasWidth}
      class:zoom-tool={zooming}
      class:brush-tool={!zooming && (((tool === "brush" || tool === "erase") && !maskWand) || tool === "clone-stamp" || tool === "blur" || tool === "restore" || tool === "raw")}
      class:click-tool={!zooming && (tool === "bubble-fill" || tool === "mask-grow" || ((tool === "brush" || tool === "erase") && maskWand))}
      class:style-brush-tool={tool === "style-brush"}
      style={`aspect-ratio:${page.width}/${page.height};--page-w:${reviewSideBySide ? `calc(${zoom / 2}% - 8px)` : `${zoom}%`};width:var(--page-w)`}
      oncontextmenu={handleContext}
      ondragover={e=>{if(step==='Clean'&&canClean&&e.dataTransfer?.types.includes(ASSET_DRAG_TYPE)){e.preventDefault();e.dataTransfer.dropEffect='copy';return;}
        const target=textDropTarget(e);textDropId=target?.id??'';if(target&&e.dataTransfer){e.preventDefault();e.dataTransfer.dropEffect='copy';}}}
      ondragleave={e=>{if(!(e.relatedTarget instanceof Node&&e.currentTarget.contains(e.relatedTarget)))textDropId='';}}
      ondrop={e=>{const data=e.dataTransfer?.getData(ASSET_DRAG_TYPE);if(step==='Clean'&&canClean&&!busy&&data&&page){e.preventDefault();try{const a=JSON.parse(data);const r=e.currentTarget.getBoundingClientRect();onassetdrop(a,(e.clientX-r.left)/r.width*page.width,(e.clientY-r.top)/r.height*page.height);}catch{}return;}
        const target=textDropTarget(e);textDropId='';const text=e.dataTransfer?.getData('text/plain')??'';if(target&&text.trim()){e.preventDefault();ontextdrop?.(target.id,text);}}}
      role="group"
    >
      <img
        class="artwork"
        src={pageImage}
        alt={`Page ${page.pageNumber ?? page.originalName}`}
        draggable="false"
      />
      {#if continuous}<span class="strip-label current">{stripIndex + 1}</span>{/if}
      {#if reviewSideBySide}<span class="review-page-label">Normal</span>{/if}
      {#if !compare}<PlacedAssetsCanvas width={page.width} height={page.height} placements={placedAssets} selectedId={selectedAssetId} editable={step==='Clean'&&editAssets&&canClean&&!busy} asset={graphicAsset??asset} onselect={onassetselect} onchange={onassetschange}/>{/if}
      {#if step === "Clean" && (tool === "clone-stamp" || tool === "blur" || tool === "restore" || tool === "raw")}
        <canvas
          bind:this={cloneOverlay}
          class="clone-preview"
          width={page.width}
          height={page.height}
        ></canvas>
      {/if}
      {#if (step === "Typeset" || step === "Review") && !compare}{#each pageLines.filter((l) => l.sourceState !== "ignored" && !(["polygon", "rectangle", "oval"].includes(tool) && selected?.id === l.id)) as l}{@const layout =
            regionLayout(l.id)}{#if layout}<div class="text-clip"><img
              class="text-overlay"
              style={[overlayStyle(l, layout), textMaskCss(regionTextMask(l.id))].filter(Boolean).join(";")}
              src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(layout.svg)}`}
              alt=""
            /></div>{/if}{/each}{/if}
      {#if textDropLine && textDropLine.x != null && textDropLine.y != null}<div
          class="text-drop-target"
          aria-hidden="true"
          style={`left:${textDropLine.x * 100}%;top:${textDropLine.y * 100}%;width:${(textDropLine.w ?? 0) * 100}%;height:${(textDropLine.h ?? 0) * 100}%`}
        ></div>{/if}
      <svg
        bind:this={svgEl}
        viewBox={`0 0 ${page.width} ${page.height}`}
        role="application"
        aria-label="Page regions and cleaning mask"
        onpointerdown={down}
        onpointermove={(e) => {
          trackHover(e);
          move(e);
        }}
        onpointerup={up}
        onpointercancel={() => (drawing = null)}
        onlostpointercapture={() => (drawing = null)}
        onpointerleave={() => {
          brushHover = null;
          ovalHover = null;
        }}
      >
        {#if step === "Clean" && showMask}
          <defs>
            <mask id="removal-mask" maskUnits="userSpaceOnUse" x="0" y="0" width={page.width} height={page.height} style="mask-type: luminance">
              <rect width={page.width} height={page.height} fill="black" />
              {#if pageDoc?.data.mask}
                <image href={asset(pageDoc.data.mask)} width={page.width} height={page.height} />
              {/if}
              {#each [...strokes, ...(drawing && ["brush", "erase"].includes(tool) ? [{ points: drawing.points, radius, erase: tool === "erase" }] : [])] as stroke}
                <polyline points={stroke.points.map((p) => `${Math.min(page!.width - 1, Math.floor(p.x * page!.width))},${Math.min(page!.height - 1, Math.floor(p.y * page!.height))}`).join(" ")}
                  fill="none" stroke={stroke.erase ? "black" : "white"} stroke-width={Math.floor(stroke.radius) * 2} stroke-linecap="round" stroke-linejoin="round" />
                {#each stroke.points as p}
                  <circle cx={Math.min(page.width - 1, Math.floor(p.x * page.width))} cy={Math.min(page.height - 1, Math.floor(p.y * page.height))} r={Math.floor(stroke.radius)} fill={stroke.erase ? "black" : "white"} />
                {/each}
              {/each}
            </mask>
          </defs>
          <rect width={page.width} height={page.height} fill="#ff405c" opacity=".5" mask="url(#removal-mask)" pointer-events="none" />
        {/if}
        {#if step === "Typeset" && showMask && !compare && selected && (regionDoc?.data.textMask || (drawing && ["brush", "erase"].includes(tool)))}
          <defs>
            <mask id="text-conceal-mask" maskUnits="userSpaceOnUse" x="0" y="0" width={page.width} height={page.height} style="mask-type: luminance">
              <rect width={page.width} height={page.height} fill="black" />
              {#if regionDoc?.data.textMask}
                <image href={asset(regionDoc.data.textMask)} width={page.width} height={page.height} style="filter: invert(1)" />
              {/if}
              {#if drawing && ["brush", "erase"].includes(tool)}
                <polyline
                  points={drawing.points.map((p) => `${Math.min(page!.width - 1, Math.floor(p.x * page!.width))},${Math.min(page!.height - 1, Math.floor(p.y * page!.height))}`).join(" ")}
                  fill="none"
                  stroke={tool === "erase" ? "black" : "white"}
                  stroke-width={Math.floor(radius) * 2}
                  stroke-linecap="round"
                  stroke-linejoin="round"
                />
                {#each drawing.points as p}
                  <circle
                    cx={Math.min(page.width - 1, Math.floor(p.x * page.width))}
                    cy={Math.min(page.height - 1, Math.floor(p.y * page.height))}
                    r={Math.floor(radius)}
                    fill={tool === "erase" ? "black" : "white"}
                  />
                {/each}
              {/if}
            </mask>
          </defs>
          <rect width={page.width} height={page.height} fill="#6c4ce0" opacity=".4" mask="url(#text-conceal-mask)" pointer-events="none" />
        {/if}
        {#if brushHover && (((tool === "brush" || tool === "erase") && !maskWand) || tool === "blur" || tool === "restore" || tool === "raw")}
          <circle
            cx={brushHover.x}
            cy={brushHover.y}
            r={Math.max(1, radius)}
            fill="none"
            stroke="#10161f"
            stroke-width="3"
            vector-effect="non-scaling-stroke"
            pointer-events="none"
          />
          <circle
            cx={brushHover.x}
            cy={brushHover.y}
            r={Math.max(1, radius)}
            fill="none"
            stroke={tool === "restore" ? "#ffd28a" : tool === "raw" ? "#7ee0c8" : tool === "blur" ? "#9ec8ff" : "#f4f7fb"}
            stroke-width="1.25"
            vector-effect="non-scaling-stroke"
            pointer-events="none"
          />
          {#if tool === "blur" || tool === "restore" || tool === "raw"}
            <circle
              cx={brushHover.x}
              cy={brushHover.y}
              r={Math.max(1, radius * 0.35)}
              fill="none"
              stroke={tool === "restore" ? "#ffd28a" : tool === "raw" ? "#7ee0c8" : "#9ec8ff"}
              stroke-width="1"
              stroke-opacity="0.7"
              vector-effect="non-scaling-stroke"
              pointer-events="none"
            />
          {/if}
        {/if}
        {#if tool === "clone-stamp" && cloneSourceCursor}
          <circle
            cx={cloneSourceCursor.x}
            cy={cloneSourceCursor.y}
            r={Math.max(1, radius)}
            fill="none"
            stroke="#123e38"
            stroke-width="3"
            vector-effect="non-scaling-stroke"
            pointer-events="none"
          />
          <circle
            cx={cloneSourceCursor.x}
            cy={cloneSourceCursor.y}
            r={Math.max(1, radius)}
            fill="none"
            stroke="#62e5ce"
            stroke-width="1.25"
            vector-effect="non-scaling-stroke"
            pointer-events="none"
          />
          <line
            x1={cloneSourceCursor.x - 5}
            y1={cloneSourceCursor.y}
            x2={cloneSourceCursor.x + 5}
            y2={cloneSourceCursor.y}
            stroke="#62e5ce"
            stroke-width="1.25"
            vector-effect="non-scaling-stroke"
            pointer-events="none"
          />
          <line
            x1={cloneSourceCursor.x}
            y1={cloneSourceCursor.y - 5}
            x2={cloneSourceCursor.x}
            y2={cloneSourceCursor.y + 5}
            stroke="#62e5ce"
            stroke-width="1.25"
            vector-effect="non-scaling-stroke"
            pointer-events="none"
          />
        {/if}
        {#if tool === "clone-stamp" && cloneDest}
          <circle
            cx={cloneDest.x}
            cy={cloneDest.y}
            r={Math.max(1, radius)}
            fill="none"
            stroke="#10161f"
            stroke-width="3"
            vector-effect="non-scaling-stroke"
            pointer-events="none"
          />
          <circle
            cx={cloneDest.x}
            cy={cloneDest.y}
            r={Math.max(1, radius)}
            fill="none"
            stroke="#f4f7fb"
            stroke-width="1.25"
            vector-effect="non-scaling-stroke"
            pointer-events="none"
          />
        {/if}
        <g data-region-overlay opacity={ghostRegions ? 0.1 : 1}>
        {#if showRegions && step === "Review" && pageLines.length > 1}
          <defs>
            <marker id="region-flow-arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
              <path d="M0,0.6 L8,4 L0,7.4 Z" fill="#000" fill-opacity="0.25" />
            </marker>
          </defs>
          {#each pageLines.slice(0, -1) as l, i}
            <path
              class="flow-arrow"
              class:active={tool === "reorder"}
              class:from-pick={reorderFromId === l.id}
              d={flowPath(l, pageLines[i + 1], page.width, page.height)}
              fill="none"
              stroke="#000"
              stroke-width={reorderFromId === l.id ? 3 : 1.75}
              stroke-opacity="0.25"
              marker-end="url(#region-flow-arrow)"
              vector-effect="non-scaling-stroke"
              pointer-events="none"
            />
          {/each}
        {/if}
        {#each showRegions ? regionPaintOrder(pageLines) : [] as painted (painted.line.id)}
          {@const l = painted.line}
          {@const i = painted.index}
          {@const color = colorFor(l.lineType)}
          {@const overflow = !!regionLayout(l.id)?.overflow}
          {@const missing = step === "Review" ? missingRegionCopy(l) : null}
          {@const missingSource = missing === "source" || missing === "both"}
          {@const missingEnglish = missing === "english" || missing === "both"}
          {@const directorNote = ["Translate", "Review"].includes(step) ? regionDirectorNote(l) : undefined}
          {@const selectedRegion = lineId === l.id}
          {@const speaker = speakerLabelFor(l.id)}
          {@const label = `${i + 1} · ${labelFor(l.lineType)}${speaker && ['Review', 'Translate'].includes(step) ? ` · ${speaker}` : ''}`}
          {@const labelWidth = label.length * 6.6 + 12}
          {@const regionLeft = (l.x ?? 0) * page.width}
          {@const regionTop = (l.y ?? 0) * page.height}
          {@const regionRight = ((l.x ?? 0) + (l.w ?? 0.2)) * page.width}
          {@const regionBottom = ((l.y ?? 0) + (l.h ?? 0.1)) * page.height}
          {@const labelHeight = 15 * regionLabelScale}
          {@const labelGap = 3 * regionLabelScale}
          {@const labelX = Math.max(0, Math.min(regionLeft, page.width - (labelWidth - 4) * regionLabelScale))}
          {@const labelY = regionBottom + labelGap + labelHeight <= page.height || regionTop < labelGap + labelHeight
            ? regionBottom + labelGap : regionTop - labelGap - labelHeight}
          {@const numberOnLeft = regionLeft >= 23 * regionLabelScale}
          {@const numberOnRight = regionRight + 23 * regionLabelScale <= page.width}
          {@const numberX = numberOnLeft ? regionLeft - 13 * regionLabelScale
            : numberOnRight ? regionRight + 13 * regionLabelScale : regionLeft + 10 * regionLabelScale}
          {@const numberY = numberOnLeft || numberOnRight ? regionTop + 10 * regionLabelScale
            : regionTop >= 23 * regionLabelScale ? regionTop - 13 * regionLabelScale : regionBottom + 13 * regionLabelScale}
          <g
            class:ignored={l.sourceState === "ignored"}
            class:reorder-pick={reorderFromId === l.id}
            class:overflow
            class:missing-copy={!!missing}
            class:delete-target={tool === 'delete-region'}
            ><rect
              x={(l.x ?? 0) * page.width}
              y={(l.y ?? 0) * page.height}
              width={(l.w ?? 0.2) * page.width}
              height={(l.h ?? 0.1) * page.height}
              fill={lineId === l.id || reorderFromId === l.id ? `${color}18` : "transparent"}
              stroke={reorderFromId === l.id ? "#f0c14b" : overflow ? "#e24c4c" : missing ? "#f0c14b" : color}
              stroke-opacity="1"
              stroke-width={lineId === l.id || reorderFromId === l.id ? 3 : 1.5}
              stroke-dasharray={reorderFromId === l.id ? "6 4" : undefined}
              vector-effect="non-scaling-stroke"
              pointer-events={["select", "reorder", "style-brush", 'assign-character', 'delete-region'].includes(tool) ? "all" : "none"}
              role="button"
              tabindex="0"
              aria-label={`Region ${i + 1}, ${labelFor(l.lineType)}${speaker ? `, speaker ${speaker}` : ''}${overflow ? ", text overflow" : ""}${missing ? `, ${missingRegionCopyLabel(missing)}` : ""}${directorNote ? ", Director could not apply the saved proofread" : ""}`}
              aria-invalid={overflow || undefined}
              aria-describedby={selectedRegion ? `region-label-${l.id}` : undefined}
              aria-pressed={lineId === l.id}
              oncontextmenu={(e) => {
                e.stopPropagation();
                openActions(e, page.id, l.id);
              }}
              onpointerdown={(e) => {
                if (tool === "reorder" || tool === "style-brush" || tool === 'assign-character' || tool === 'delete-region') {
                  e.stopPropagation();
                  return;
                }
                if (step === "Translate" || step === "Review") dragRegion(e, l);
              }}
              onclick={(e) => {
                e.stopPropagation();
                if (tool === "reorder") onreorderclick?.(l.id);
                else if (tool === "style-brush") onstylebrush(l.id);
                else if (tool === 'assign-character') onassigncharacter?.(l.id);
                else if (tool === 'delete-region') ondeleteregion?.(l.id);
                else selectLine(l.id, "page");
              }}
              onkeydown={(e) => {
                if (e.key !== "Enter") return;
                if (tool === "reorder") onreorderclick?.(l.id);
                else if (tool === "style-brush") onstylebrush(l.id);
                else if (tool === 'assign-character') onassigncharacter?.(l.id);
                else if (tool === 'delete-region') ondeleteregion?.(l.id);
                else selectLine(l.id, "page");
              }}
            />
            <g
              class="region-num"
              pointer-events="none"
              aria-hidden="true"
              transform={`translate(${numberX} ${numberY}) scale(${regionLabelScale})`}
            >
              <circle r="10" fill={color} stroke="#000" stroke-opacity="0.35" />
              <text y="3.8" text-anchor="middle">{i + 1}</text>
            </g>
            {#if selectedRegion || (tool === 'assign-character' && speaker)}
              <g
                class="region-label"
                transform={`translate(${labelX} ${labelY}) scale(${regionLabelScale})`}
                pointer-events="none"
                aria-hidden="true"
              >
                <rect width={labelWidth - 4} height="15" fill={color} />
                <text id={`region-label-${l.id}`} x="4" y="11">{label}</text>
              </g>
            {/if}
            {#if overflow || missingSource || missingEnglish || directorNote}
              <g
                class="region-flags"
                transform={`translate(${Math.min(page.width - 4 * regionLabelScale, ((l.x ?? 0) + (l.w ?? 0.2)) * page.width)} ${Math.max(0, (l.y ?? 0) * page.height)}) scale(${regionLabelScale})`}
                pointer-events="none"
              >
                {#if overflow}
                  <g class="region-error">
                    <title>Text overflow</title>
                    <circle cx="-11" cy="11" r="9" fill="#e24c4c" />
                    <text x="-11" y="15.5" text-anchor="middle">!</text>
                  </g>
                {/if}
                {#if missingSource}
                  <g class="region-missing" transform={`translate(${overflow ? -22 : 0} 0)`}>
                    <title>No source text</title>
                    <circle cx="-11" cy="11" r="9" fill="#f0c14b" stroke="#10161f" stroke-width="1.5" />
                    <text x="-11" y="15.5" text-anchor="middle">S</text>
                  </g>
                {/if}
                {#if missingEnglish}
                  <g
                    class="region-missing"
                    transform={`translate(${(overflow ? -22 : 0) + (missingSource ? -22 : 0)} 0)`}
                  >
                    <title>No English text</title>
                    <circle cx="-11" cy="11" r="9" fill="#ff9f43" stroke="#10161f" stroke-width="1.5" />
                    <text x="-11" y="15.5" text-anchor="middle">E</text>
                  </g>
                {/if}
                {#if directorNote}
                  <g
                    class="region-missing region-director"
                    transform={`translate(${-22 * [overflow, missingSource, missingEnglish].filter(Boolean).length} 0)`}
                  >
                    <title>Director couldn't apply the saved proofread here. {directorNote}</title>
                    <circle cx="-11" cy="11" r="9" fill="#b48cff" stroke="#10161f" stroke-width="1.5" />
                    <text x="-11" y="15.5" text-anchor="middle">D</text>
                  </g>
                {/if}
              </g>
            {/if}</g
          >{/each}
        {#if showRegions && selected && canEdit && ["Translate", "Review"].includes(step)}
          {#each [[selected.x ?? 0, selected.y ?? 0], [(selected.x ?? 0) + (selected.w ?? 0.2), selected.y ?? 0], [(selected.x ?? 0) + (selected.w ?? 0.2), (selected.y ?? 0) + (selected.h ?? 0.1)], [selected.x ?? 0, (selected.y ?? 0) + (selected.h ?? 0.1)]] as [x, y], corner}
            <!-- Sized in screen pixels (regionLabelScale is page px per screen px), so the
                 handles stay easy to grab at any zoom: a 12 px square in a 28 px grab area. -->
            {@const grab = 28 * regionLabelScale}
            {@const mark = 12 * regionLabelScale}
            <g
              class="corner-handle"
              style:cursor={corner % 2 ? "nesw-resize" : "nwse-resize"}
              role="button"
              tabindex="0"
              aria-label={`Resize region corner ${corner + 1}`}
              onpointerdown={(e) =>
                dragRegion(e, selected!, corner)}
            >
              <rect x={x * page.width - grab / 2} y={y * page.height - grab / 2} width={grab} height={grab} fill="transparent" />
              <rect
                x={x * page.width - mark / 2}
                y={y * page.height - mark / 2}
                width={mark}
                height={mark}
                fill={colorFor(selected.lineType)}
                stroke="#fff"
                stroke-width={1.5 * regionLabelScale}
                pointer-events="none"
              />
            </g>
          {/each}
        {/if}
        {#if showRegions && drawing?.bounds}{@const bounds =
            adjustedBounds(drawing)}<rect
            x={bounds.x * page.width}
            y={bounds.y * page.height}
            width={bounds.w * page.width}
            height={bounds.h * page.height}
            fill={`${colorFor(selected?.lineType ?? "plain")}33`}
            stroke={colorFor(selected?.lineType ?? "plain")}
            stroke-width="2"
            vector-effect="non-scaling-stroke"
            pointer-events="none"
          />{/if}
        {#if showRegions && selected && step === "Typeset"}{@const pts = tool === "polygon" ? polygonDraft : livePolygon(selectedPolygon)}{#if pts.length}<polygon
            points={pts
              .map(
                (p) => `${p.x * page!.width},${p.y * page!.height}`,
              )
              .join(" ")}
            fill="none"
            stroke="#57b9ff"
            stroke-width="2"
            vector-effect="non-scaling-stroke"
            pointer-events={tool === "select" ? "all" : "none"}
            role="button"
            tabindex="0"
            aria-label="Move polygon"
            style={tool === "select" ? "cursor: grab" : undefined}
            onpointerdown={startPolygonDrag}
            oncontextmenu={(e) => {
              e.stopPropagation();
              if (page && selected) openActions(e, page.id, selected.id);
            }}
          />{/if}{#each pts as p, i}<circle
              cx={(drawing?.vertex === i ? drawing.end.x : p.x) *
                page.width}
              cy={(drawing?.vertex === i ? drawing.end.y : p.y) *
                page.height}
              r={tool === "polygon" && i === 0 ? 7 : 5}
              fill="#57b9ff"
              pointer-events={["style-brush", "bubble-fill", "rect-fill", "sample-pattern", "mask-grow", "clone-stamp", "blur", "restore", "raw"].includes(tool) ? "none" : undefined}
              role="button"
              tabindex="0"
              aria-label={tool === "polygon" && i === 0
                ? "Close polygon"
                : `Move polygon point ${i + 1}`}
              onpointerdown={(e) => {
                e.stopPropagation();
                if (!canClean || busy || !["select", "polygon"].includes(tool)) return;
                // Shift-drag a corner of a four-point polygon to ramp the text size along the
                // slanted edge; a Shift-click without moving still removes the point (on release).
                if (e.shiftKey && tool === "select" && selectedPolygon.length === 4 && !regionDoc?.data.geometryRotation) {
                  svgEl!.setPointerCapture(e.pointerId);
                  drawing = { start: p, end: p, points: [], vertex: i, ramp: true, revision: regionDoc?.revision };
                  return;
                }
                if (e.shiftKey) {
                  if (tool === "polygon") polygonDraft = polygonDraft.filter((_, n) => n !== i);
                  else if (selectedPolygon.length > 3) void onact({
                    action: "region", id: selected!.id, expectedRevision: regionDoc!.revision,
                    data: { polygon: selectedPolygon.filter((_, n) => n !== i), geometryApproved: false },
                  });
                  else onnotify("A saved polygon needs at least three points.");
                  return;
                }
                if (tool === "polygon") {
                  if (i === 0 && polygonDraft.length >= 3) void oncompletepolygon();
                  return;
                }
                if (tool !== "select") return;
                svgEl!.setPointerCapture(e.pointerId);
                drawing = {
                  start: p,
                  end: p,
                  points: [],
                  vertex: i,
                  revision: regionDoc?.revision,
                };
              }}
            />{/each}{/if}
        {#each livePaths as pathPoints, pi}
          {#if page && pathPoints.length >= 2}
            {@const curve = smoothPath(pathPoints.map((p) => ({ x: p.x * page!.width, y: p.y * page!.height })))}
            {@const used = !regionDoc?.data.layout?.onPath || regionDoc.data.layout.rows.some((r) => (r.path ?? 0) === pi)}
            <g class="text-path-edit">
              <polyline points={pathPoints.map((p) => `${p.x * page!.width},${p.y * page!.height}`).join(" ")}
                fill="none" stroke="#ff9f43" stroke-opacity="0.45" stroke-width="1" stroke-dasharray="3 4"
                vector-effect="non-scaling-stroke" pointer-events="none" />
              <polyline points={curve.map((p) => `${p.x},${p.y}`).join(" ")}
                fill="none" stroke="#ff9f43" stroke-width="2" stroke-opacity={used ? 1 : 0.5} stroke-dasharray={used ? undefined : "6 4"}
                vector-effect="non-scaling-stroke"
                pointer-events={pathEditable ? "stroke" : "none"}
                role="button" tabindex="-1" aria-label={`Text line ${pi + 1}; double-click to add a point`}
                style={pathEditable ? "cursor: copy" : undefined}
                ondblclick={(e) => insertPathPoint(e, pi)} />
              <text x={pathPoints[0].x * page.width - 10} y={pathPoints[0].y * page.height - 8} fill="#ff9f43" font-size="12" font-weight="700"
                text-anchor="end" pointer-events="none" style="paint-order: stroke" stroke="#2b1600" stroke-width="3">{pi + 1}</text>
              {#each pathPoints as p, i}
                <circle cx={p.x * page.width} cy={p.y * page.height} r={i === 0 ? 7 : 6}
                  fill={i === 0 ? "#ff9f43" : "#ffd3a8"} stroke="#5a2d00" stroke-width="1.5"
                  vector-effect="non-scaling-stroke"
                  pointer-events={pathEditable ? undefined : "none"}
                  style={pathEditable ? "cursor: move" : undefined}
                  role="button" tabindex="0"
                  aria-label={i === 0 ? `Text line ${pi + 1} start` : `Text line ${pi + 1} point ${i + 1}`}
                  onpointerdown={(e) => pathHandleDown(e, pi, i)}
                  onpointermove={pathHandleMove}
                  onpointerup={pathHandleUp}
                  onpointercancel={() => (pathDrag = null)}
                  onkeydown={(e) => pathHandleKey(e, pi, i)}
                  onclick={(e) => e.stopPropagation()}>
                  <title>{i === 0 ? `Line ${pi + 1} start. ` : ""}Drag to shape the text line; arrow keys nudge it (Shift for 10 px); Shift-click to remove.</title>
                </circle>
              {/each}
            </g>
          {/if}
        {/each}
        {#if drawTextPath && page && selected}
          <rect x="0" y="0" width={page.width} height={page.height} fill="transparent" style="cursor: crosshair"
            role="button" tabindex="0" aria-label="Draw a text line: click to place points, double-click or Enter to finish, Esc to cancel"
            onpointerdown={draftDown}
            onpointermove={(e) => (draftHover = pagePointFromEvent(e))}
            ondblclick={(e) => { e.stopPropagation(); finishDraft(); }}
            onkeydown={(e) => e.key === "Enter" && e.stopPropagation()} />
          {#if pathDraft.length}
            {@const pts = draftHover ? [...pathDraft, draftHover] : pathDraft}
            <polyline points={smoothPath(pts.map((p) => ({ x: p.x * page!.width, y: p.y * page!.height }))).map((p) => `${p.x},${p.y}`).join(" ")}
              fill="none" stroke="#ff9f43" stroke-width="2" stroke-dasharray="5 3" vector-effect="non-scaling-stroke" pointer-events="none" />
            {#each pathDraft as p}
              <circle cx={p.x * page.width} cy={p.y * page.height} r="5" fill="#ff9f43" stroke="#5a2d00" stroke-width="1.5" vector-effect="non-scaling-stroke" pointer-events="none" />
            {/each}
          {/if}
        {/if}
        {#if showRegions && selected && regionDoc && canClean && !regionDoc.data.locked && tool === "select" && step === "Typeset"}
          {@const rotating = drawing?.rotation && drawing.regionId === selected.id ? drawing : null}
          {@const center = rotationCenter(selected)}
          <g transform={rotating ? `rotate(${rotationAngle(rotating)} ${center.x * page.width} ${center.y * page.height})` : undefined}>
            <circle
              cx={((selected.x ?? 0) + (selected.w ?? 0.2) / 2) * page.width}
              cy={(selected.y ?? 0) * page.height}
              r="8" fill="#62e5ce" stroke="#123e38" stroke-width="2"
              vector-effect="non-scaling-stroke" style="cursor: grab"
              role="button" tabindex="0" aria-label="Rotate bubble geometry"
              onpointerdown={startRotation} onkeydown={rotationKey}
              onclick={(e) => e.stopPropagation()}>
              <title>Drag to rotate the bubble and its text. Arrow keys rotate 1°; Shift rotates 15°. Text rotation in Style adds an independent offset.</title>
            </circle>
          </g>
          {#if rotating}<text x={center.x * page.width} y={(selected.y ?? 0) * page.height - 15}
            fill="#62e5ce" text-anchor="middle" pointer-events="none">{rotationAngle(rotating)}°</text>{/if}
        {/if}
        {#if showRegions && selected && regionDoc && canClean && !regionDoc.data.locked && tool === "select" && step === "Typeset"}
          {@const skewing = drawing?.skew && drawing.regionId === selected.id ? drawing : null}
          {@const shape = livePolygon(selectedPolygon)}
          {@const right = polygonEdgeHandle(shape, "right")}
          {@const bottom = polygonEdgeHandle(shape, "bottom")}
          <polygon
            points={`${right.x * page.width},${right.y * page.height - 8} ${right.x * page.width + 8},${right.y * page.height} ${right.x * page.width},${right.y * page.height + 8} ${right.x * page.width - 8},${right.y * page.height}`}
            fill="#62e5ce" stroke="#123e38" stroke-width="2"
            vector-effect="non-scaling-stroke" style="cursor: ns-resize"
            role="button" tabindex="0" aria-label="Skew placed text vertically"
            onpointerdown={(e) => startSkew("y", e)} onkeydown={(e) => skewKey("y", e)}
            onclick={(e) => e.stopPropagation()}>
            <title>Drag the right edge up or down to skew vertically. Arrow keys change 1°; Shift changes 15°.</title>
          </polygon>
          <polygon
            points={`${bottom.x * page.width - 8},${bottom.y * page.height} ${bottom.x * page.width},${bottom.y * page.height + 8} ${bottom.x * page.width + 8},${bottom.y * page.height} ${bottom.x * page.width},${bottom.y * page.height - 8}`}
            fill="#62e5ce" stroke="#123e38" stroke-width="2"
            vector-effect="non-scaling-stroke" style="cursor: ew-resize"
            role="button" tabindex="0" aria-label="Skew placed text horizontally"
            onpointerdown={(e) => startSkew("x", e)} onkeydown={(e) => skewKey("x", e)}
            onclick={(e) => e.stopPropagation()}>
            <title>Drag the bottom edge left or right to skew horizontally. Arrow keys change 1°; Shift changes 15°.</title>
          </polygon>
          {#if skewing}<text
            x={(skewing.skew!.axis === "x" ? bottom.x : right.x) * page.width}
            y={(skewing.skew!.axis === "x" ? bottom.y : right.y) * page.height + (skewing.skew!.axis === "x" ? 22 : 0)}
            fill="#62e5ce" text-anchor="middle" pointer-events="none">{skewing.skew!.axis === "x" ? "H" : "V"} {skewAngle(skewing)}°</text>{/if}
        {/if}
        </g>
        {#if step === "Clean"}{#each pendingFills as fill, i (i)}<g class="pending-fill" class:active={i === 0} pointer-events="none"
            transform={`translate(${fill.x * page.width} ${fill.y * page.height})`}>
            <circle r={Math.max(6, page.width / 90)} />
            <text y={Math.max(6, page.width / 90) * 0.4} font-size={Math.max(8, page.width / 80)} text-anchor="middle">{i + 1}</text>
          </g>{/each}{/if}
        {#each censorRects as c (c.id)}{@const cx = c.x * page.width}{@const cy = c.y * page.height}{@const cw = c.w * page.width}{@const ch = c.h * page.height}{@const btn = Math.max(10, 11 * regionLabelScale)}<g class="censor-box">
          <rect x={cx} y={cy} width={cw} height={ch} fill="#000" fill-opacity="0.82" stroke="#e24c4c" stroke-width="1.5"
            stroke-dasharray="6 4" vector-effect="non-scaling-stroke" pointer-events="none" />
          {#if censorEditable && oncensordelete}<g class="censor-remove" role="button" tabindex="0" aria-label="Remove censor box"
              transform={`translate(${Math.min(cx + cw, page.width - btn)} ${Math.max(cy, btn)})`}
              onpointerdown={(e) => e.stopPropagation()}
              onclick={(e) => { e.stopPropagation(); oncensordelete(c.id); }}
              onkeydown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); oncensordelete(c.id); } }}>
            <circle r={btn} fill="#e24c4c" stroke="#fff" stroke-width="1.5" vector-effect="non-scaling-stroke" />
            <path d={`M${-btn * 0.4},${-btn * 0.4} L${btn * 0.4},${btn * 0.4} M${btn * 0.4},${-btn * 0.4} L${-btn * 0.4},${btn * 0.4}`} stroke="#fff" stroke-width="2" vector-effect="non-scaling-stroke" />
          </g>{/if}
        </g>{/each}
        {#if drawing && ["region", "read-area", "detect-area", "place-line", "rectangle", "rect-fill", "sample-pattern", "censor"].includes(tool)}<rect
            x={Math.min(drawing.start.x, drawing.end.x) *
              page.width}
            y={Math.min(drawing.start.y, drawing.end.y) *
              page.height}
            width={Math.abs(drawing.start.x - drawing.end.x) *
              page.width}
            height={Math.abs(drawing.start.y - drawing.end.y) *
              page.height}
            fill="#5be1c733"
            stroke="#62e5ce"
            pointer-events="none"
          />{/if}
        {#if drawing && tool === "oval"}<ellipse
            cx={((drawing.start.x + drawing.end.x) / 2) * page.width}
            cy={((drawing.start.y + drawing.end.y) / 2) * page.height}
            rx={(Math.abs(drawing.end.x - drawing.start.x) / 2) * page.width}
            ry={(Math.abs(drawing.end.y - drawing.start.y) / 2) * page.height}
            fill="#5be1c733"
            stroke="#62e5ce"
            pointer-events="none"
          />{/if}
        {#if ovalGuides.length}
          <g class="construction-guides" pointer-events="none">
            {#each ovalGuides as guide}
              {#each ['guide-outline', 'guide-highlight'] as layer}
              {#if guide.axis === "h"}
                <line
                  class={layer}
                  x1="0"
                  y1={guide.at * page.height}
                  x2={page.width}
                  y2={guide.at * page.height}
                />
              {:else}
                <line
                  class={layer}
                  x1={guide.at * page.width}
                  y1="0"
                  x2={guide.at * page.width}
                  y2={page.height}
                />
              {/if}
              {/each}
            {/each}
          </g>
        {/if}
      </svg>
    </div>
    {#each stripAfter as sp (sp.page.id)}{@render stripPreview(sp)}{/each}
  {:else}<p class="empty">
      Add images in Prepare to begin.
    </p>{/if}
</div>

{#if rawPeek && rawPeekCrop}
  {#if rawPeek.docked && rawPeekCollapsed}
    <button type="button" class="raw-peek-tab" style={`left:${rawPeek.left + rawPeek.width - 64}px;top:${rawPeek.top}px`}
      title="Show the raw crop of the selected region" onclick={() => (rawPeekCollapsed = false)}>
      <i class="bi bi-image" aria-hidden="true"></i> Raw
    </button>
  {:else}
    <figure class="raw-peek" class:docked={rawPeek.docked} data-find="typeset-raw-peek"
      style={`left:${rawPeek.left}px;top:${rawPeek.top}px;width:${rawPeek.width}px`}>
      <figcaption>
        <span>Raw</span>
        {#if rawPeek.docked}<button type="button" aria-label="Hide raw crop" title="Hide the raw crop"
          onclick={() => (rawPeekCollapsed = true)}><i class="bi bi-dash-lg" aria-hidden="true"></i></button>{/if}
      </figcaption>
      <div class="raw-peek-crop" style={`height:${rawPeek.height}px`}>
        <img src={rawPageImage} alt="Raw crop of the selected region" draggable="false" data-color-sample
          style={`width:${100 / rawPeekCrop.w}%;left:${(-rawPeekCrop.x / rawPeekCrop.w) * 100}%;top:${(-rawPeekCrop.y / rawPeekCrop.h) * 100}%;height:${100 / rawPeekCrop.h}%`} />
      </div>
    </figure>
  {/if}
{/if}

<style>
  .pending-fill circle { fill: #ffffffd9; stroke: var(--hud-teal-ink, #3fc2a4); stroke-width: 3; stroke-dasharray: 5 4; }
  .pending-fill.active circle { animation: fillspin 1s linear infinite; }
  .pending-fill text { fill: #10161f; font-family: Inter, system-ui, sans-serif; font-weight: 700; }
  @keyframes fillspin { to { stroke-dashoffset: -18; } }
  .text-drop-target {
    position: absolute;
    z-index: 6;
    pointer-events: none;
    border: 3px solid var(--hud-teal-ink, #3fc2a4);
    background: color-mix(in srgb, var(--hud-teal-ink, #3fc2a4) 22%, transparent);
    border-radius: 4px;
  }
  .canvas-scroll {
    flex: 1;
    min-width: 0;
    min-height: 0;
    overflow: auto;
    scrollbar-gutter: stable;
    display: flex;
    gap: 16px;
    background: var(--hud-canvas);
    padding: 18px 18px 64px;
  }
  .canvas-scroll.zoom-mode {
    overflow: hidden;
  }
  /* Continuous view: the pages stacked edge to edge, with the same gutter as one page. */
  .canvas-scroll.continuous {
    flex-direction: column;
    gap: 0;
    /* The current page's element is reused for whichever page becomes current. Chrome's scroll
       anchoring would follow that element to its new place and jump the view a page on, which
       makes the next page current, and so on to the end of the chapter. */
    overflow-anchor: none;
  }
  .canvas-scroll.continuous > .canvas-page {
    margin: 0 max(45%, calc((100% - var(--page-w)) / 2));
    align-self: flex-start;
    box-shadow: 0 0 30px rgba(0, 0, 0, 0.45);
  }
  .canvas-scroll.continuous > .canvas-page:first-child {
    margin-top: 45vh;
  }
  .canvas-scroll.continuous > .canvas-page:last-child {
    margin-bottom: 45vh;
  }
  .strip-preview {
    cursor: pointer;
  }
  .strip-label {
    position: absolute;
    top: 0;
    right: calc(100% + 10px);
    padding: 3px 7px;
    border-radius: 4px;
    font: 600 12px/1 Inter, system-ui, sans-serif;
    color: var(--hud-muted, #8a94a6);
    background: var(--hud-panel, #1b2230);
    pointer-events: none;
    white-space: nowrap;
  }
  .strip-label.current {
    color: #10161f;
    background: var(--hud-teal-ink, #3fc2a4);
  }
  .canvas-page {
    position: relative;
    width: 100%;
    flex: none;
    margin: auto;
    box-shadow: 0 6px 30px rgba(0, 0, 0, 0.6);
    background: white;
    line-height: 0;
    -webkit-user-select: none;
    user-select: none;
  }
  .canvas-page.overscroll {
    margin: 45vh max(45%, calc((100% - var(--page-w)) / 2));
    /* Without auto margins the flex row would stretch the height and override aspect-ratio. */
    align-self: flex-start;
  }
  .artwork {
    width: 100%;
    display: block;
  }
  .review-page-label {
    position: absolute;
    top: 8px;
    left: 8px;
    z-index: 3;
    padding: 5px 8px;
    border-radius: 5px;
    background: rgba(20, 25, 30, 0.82);
    color: white;
    font: 600 12px Inter, system-ui, sans-serif;
    line-height: 1;
    pointer-events: none;
  }
  .clone-preview {
    position: absolute;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
    pointer-events: none;
  }
  .canvas-page svg,
  .text-clip {
    position: absolute;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
    touch-action: none;
  }
  .canvas-page svg {
    overflow: visible;
  }
  .text-clip {
    overflow: hidden;
    pointer-events: none;
  }
  .text-overlay {
    display: block;
    width: 100%;
    height: 100%;
    pointer-events: none;
  }
  .canvas-page svg .ignored {
    opacity: 0.35;
  }
  .flow-arrow {
    stroke-linecap: round;
  }
  .reorder-pick {
    filter: drop-shadow(0 0 4px #f0c14b88);
  }
  .delete-target > rect {
    cursor: pointer;
  }
  .delete-target > rect:hover {
    stroke: #e24c4c;
    fill: #e24c4c33;
  }
  .region-label text {
    fill: #000;
    font: 600 10px Inter, system-ui, sans-serif;
  }
  .region-num text {
    fill: #000;
    font: 700 10.5px Inter, system-ui, sans-serif;
  }
  .region-error text {
    fill: #fff;
    font: 700 12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  .region-missing {
    filter: drop-shadow(0 1px 1px #0008);
  }
  .region-missing text {
    fill: #10161f;
    font: 700 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  .zoom-tool,
  .zoom-tool :global(*) {
    cursor: zoom-in !important;
  }
  .brush-tool,
  .brush-tool :global(*) {
    cursor: none;
  }
  .click-tool,
  .click-tool :global(*) {
    cursor: crosshair;
  }
  .style-brush-tool,
  .style-brush-tool :global(*) {
    cursor: crosshair;
  }
  .construction-guides line {
    stroke-linecap: square;
    vector-effect: non-scaling-stroke;
  }
  .construction-guides .guide-outline { stroke: #10131a; stroke-width: 5; }
  .construction-guides .guide-highlight { stroke: #fff34d; stroke-width: 2; stroke-dasharray: 9 5; }
  .empty {
    padding: 35px;
    color: var(--hud-muted);
  }
  .raw-peek {
    position: absolute;
    z-index: 4;
    margin: 0;
    padding: 0;
    border: 1px solid var(--hud-line, #2a3344);
    border-radius: 8px;
    overflow: hidden;
    background: var(--hud-bg-2, #1b2230);
    box-shadow: 0 6px 22px rgba(0, 0, 0, 0.45);
    pointer-events: none;
  }
  .raw-peek figcaption {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 4px 8px;
    font: 600 11px/1.2 Inter, system-ui, sans-serif;
    color: var(--hud-muted, #8a94a6);
  }
  .raw-peek figcaption button {
    pointer-events: auto;
    border: 0;
    padding: 0 2px;
    background: none;
    color: inherit;
    cursor: pointer;
  }
  .raw-peek-crop {
    position: relative;
    overflow: hidden;
    background: white;
  }
  .raw-peek-crop img {
    position: absolute;
    max-width: none;
    user-select: none;
  }
  .raw-peek-tab {
    position: absolute;
    z-index: 4;
    width: 64px;
    padding: 5px 8px;
    border: 1px solid var(--hud-line, #2a3344);
    border-radius: 8px;
    background: var(--hud-bg-2, #1b2230);
    color: var(--hud-text, #e6e9ef);
    font: 600 11px Inter, system-ui, sans-serif;
    cursor: pointer;
  }
  .censor-remove { cursor: pointer; }
  .censor-remove:focus-visible circle { stroke: #ffd28a; stroke-width: 3; }
</style>
