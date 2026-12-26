import type { WorkerRegion } from "./ocr";
import { isSamTsL } from "../samTsL";

/**
 * Cross-checking text detectors.
 *
 * No single detector is right on every page: RT-DETR knows bubbles from free
 * lettering but invents low-confidence boxes on artwork, Comic Text Detector is
 * tight but misses stylised and tiny text, PaddleOCR only reports lines it can
 * actually read, COO finds sound effects, and SAM-TS-L segments lettering pixels.
 * A box that several of them agree on is almost always text, so agreement is
 * what lets a weak single-detector box through. Everything else needs a score
 * high enough to stand alone.
 */

export type DetectorSource = "rtdetr" | "ctd" | "paddle" | "coo" | "sam-ts-l";

type Box = [number, number, number, number];

export const FUSION = {
  /** A lone box needs at least this score. Anything weaker needs a second detector. */
  alone: { rtdetrBubble: 0.5, rtdetrFree: 0.6, ctd: 0.6 },
  /** Two boxes with this intersection-over-union are one piece of lettering. */
  sameIou: 0.4,
  /** Boxes this alike are one piece of lettering even when the detectors disagree on its class. */
  sameAnyClassIou: 0.6,
  /** A smaller box this far inside a larger one is a fragment of it (one column of a bubble). */
  fragmentInside: 0.8,
  /** A seed this far inside a slightly larger box is that box drawn tighter. */
  looseRatio: 0.3,
  /** Weaker overlap that still counts as a second opinion. */
  voteInside: 0.6,
  voteRatio: 0.15,
  /** A block that swallows this many other regions is a line-grouping artefact. */
  containerHolds: 2,
  /** Bubble boxes at least this sure are walls: lettering in two balloons never merges. */
  wallScore: 0.5,
  /**
   * Lettering pixels no box claimed become their own region. Inside a balloon the
   * box detectors are near complete; outside they silently miss captions, titles
   * and stylised effects that the pixel mask still marks.
   */
  adoptLettering: true,
  /** An unclaimed block overlapping a region less than this is not that region's text. */
  claimedInside: 0.3,
  /** A box that covers at least this much of a block, but not all of it, has clipped it and grows. */
  clipInside: 0.5,
  /** A clipped box grows at most to this multiple of its own area. */
  clipGrowth: 2,
  /** Adopted blocks this close, as a share of the larger block's short side, are one piece of lettering. */
  reachShare: 0.5,
  /** And never further apart than this, in page pixels. */
  reachMax: 96,
  /** Score of a region only the lettering mask found. */
  adoptedScore: 0.5,
  /** A block the mask fills more than this is a shape, not lettering (lettering stays under a third). */
  solidFill: 0.6,
  /** Nor is one whose strokes are this share of its short side. */
  solidStroke: 0.4,
};

const TEXT = new Set(["text", "text_bubble", "text_free"]);
const PRIORITY: DetectorSource[] = ["coo", "rtdetr", "ctd", "paddle", "sam-ts-l"];

export function detectorSource(region: Pick<WorkerRegion, "backend">): DetectorSource | undefined {
  const backend = String(region.backend ?? "").toLowerCase();
  if (backend.startsWith("coo")) return "coo";
  if (backend === "rtdetr" || backend === "ctd" || backend === "paddle") return backend;
  if (isSamTsL(backend)) return "sam-ts-l";
  return undefined;
}

function area(b: Box) {
  return Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
}

function intersection(a: Box, b: Box) {
  return (
    Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) *
    Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]))
  );
}

function iou(a: Box, b: Box) {
  const i = intersection(a, b);
  const u = area(a) + area(b) - i;
  return u > 0 ? i / u : 0;
}

/** Fraction of `inner` that lies inside `outer`. */
function inside(inner: Box, outer: Box) {
  const a = area(inner);
  return a > 0 ? intersection(inner, outer) / a : 0;
}

function ratio(a: Box, b: Box) {
  const large = Math.max(area(a), area(b));
  return large > 0 ? Math.min(area(a), area(b)) / large : 0;
}

type Candidate = WorkerRegion & { source: DetectorSource };

/** Bubble text and free lettering are different things even when one sits inside the other. */
function classesCompatible(a: string, b: string) {
  return a === b || a === "text" || b === "text";
}

type Balloon = { box: Box; score: number };

function centre(b: Box): [number, number] {
  return [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
}

/** The smallest sure balloon holding the box's centre, if any. */
function balloonOf(b: Box, balloons: Balloon[]): Balloon | undefined {
  const [x, y] = centre(b);
  return balloons
    .filter((w) => x >= w.box[0] && x <= w.box[2] && y >= w.box[1] && y <= w.box[3])
    .sort((a, c) => area(a.box) - area(c.box))[0];
}

/** Two boxes in different balloons are different lettering, however much they overlap. */
function walled(a: Box, b: Box, balloons: Balloon[]) {
  const wa = balloonOf(a, balloons), wb = balloonOf(b, balloons);
  return !!wa && !!wb && wa !== wb;
}

function gap(a: Box, b: Box) {
  const dx = Math.max(0, Math.max(a[0], b[0]) - Math.min(a[2], b[2]));
  const dy = Math.max(0, Math.max(a[1], b[1]) - Math.min(a[3], b[3]));
  return Math.hypot(dx, dy);
}

function union(a: Box, b: Box): Box {
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
}

/** `c` repeats the lettering `seed` already describes. */
function repeats(c: Candidate, seed: Candidate, balloons: Balloon[] = []) {
  if (walled(c.box, seed.box, balloons)) return false;
  if (iou(c.box, seed.box) >= FUSION.sameAnyClassIou) return true;
  if (!classesCompatible(c.cls, seed.cls)) return false;
  if (iou(c.box, seed.box) >= FUSION.sameIou) return true;
  // A smaller box inside the seed is a fragment of it: one column, one line.
  if (area(c.box) < area(seed.box)) return inside(c.box, seed.box) >= FUSION.fragmentInside;
  // A box only a little larger than the seed is the same lettering with a looser margin.
  return inside(seed.box, c.box) >= FUSION.fragmentInside && ratio(c.box, seed.box) >= FUSION.looseRatio;
}

function secondOpinion(a: Candidate, b: Candidate) {
  if (a.source === b.source) return false;
  if (iou(a.box, b.box) >= FUSION.sameAnyClassIou) return true;
  if (!classesCompatible(a.cls, b.cls)) return false;
  if (iou(a.box, b.box) >= FUSION.sameIou) return true;
  return (
    ratio(a.box, b.box) >= FUSION.voteRatio &&
    Math.max(inside(a.box, b.box), inside(b.box, a.box)) >= FUSION.voteInside
  );
}

/** Per-series fusion choices, as opposed to the tuned thresholds in FUSION. */
export type FusionOptions = {
  /**
   * False when RT-DETR boxes need another detector to agree, whatever their score: on some
   * art styles (round white faces and eyes) it finds "bubbles" with high confidence.
   */
  rtdetrAlone?: boolean;
};

function standsAlone(c: Candidate, options: FusionOptions = {}) {
  switch (c.source) {
    case "coo":
      return true;
    case "paddle":
      // Reported only for lines the recogniser could read.
      return true;
    case "rtdetr":
      if (options.rtdetrAlone === false) return false;
      return c.score >= (c.cls === "text_free" ? FUSION.alone.rtdetrFree : FUSION.alone.rtdetrBubble);
    case "ctd":
      return c.score >= FUSION.alone.ctd;
    case "sam-ts-l":
      // A pixel mask is evidence, not a region proposal.
      return false;
  }
}

export type FusedRegion = WorkerRegion & {
  /** Detectors that reported this lettering, best first. */
  sources: DetectorSource[];
  /** Each detector's best score for this lettering (members and second opinions). */
  scores?: Partial<Record<DetectorSource, number>>;
};

/**
 * Merge raw detector output into one list of text regions, one per piece of
 * lettering. `bubble` regions pass through untouched for grouping and cleaning.
 * Regions without a recognisable `backend` are kept as-is, so a custom detector
 * still works.
 */
export function fuseDetections(
  regions: WorkerRegion[],
  opts: {
    /** Detectors that ran, even if they found nothing. Fewer than two text detectors means no cross-check. */
    ran?: DetectorSource[];
    /** Smallest side, in page pixels, of a region only the lettering mask found. */
    minAdoptPx?: number;
  } & FusionOptions = {},
): FusedRegion[] {
  const passthrough: FusedRegion[] = [];
  const text: Candidate[] = [];
  for (const region of regions) {
    const source = TEXT.has(region.cls) ? detectorSource(region) : undefined;
    if (source) text.push({ ...region, source });
    else passthrough.push({ ...region, sources: [] });
  }

  const rank = (source: DetectorSource) => PRIORITY.indexOf(source);
  const balloons: Balloon[] = passthrough
    .filter((r) => r.cls === "bubble" && r.score >= FUSION.wallScore)
    .map((r) => ({ box: r.box as Box, score: r.score }));
  // A lone text detector has nobody to check it, so its own threshold stands.
  const detectors = new Set<DetectorSource>(
    [...(opts.ran ?? text.map((c) => c.source))].filter((s) => s === "rtdetr" || s === "ctd" || s === "paddle"),
  );
  const crossChecked = detectors.size > 1;
  // With no box detector at all, SAM-TS-L's segments are the only proposals there are.
  const samTsLOnly = detectors.size === 0;
  // A single mask can span distinct balloons. Its area makes it a poor
  // individual vote, but it corroborates the lettering in both balloons.
  const spanning = new Map<Candidate, Candidate[]>();
  for (const mask of text.filter(c => c.source === "sam-ts-l")) {
    const held = text.filter(c => c.source === "rtdetr" && c.cls === "text_bubble" &&
      c.score >= 0.9 && inside(c.box, mask.box) >= FUSION.fragmentInside && balloonOf(c.box, balloons));
    if (new Set(held.map(c => balloonOf(c.box, balloons))).size >= 2) spanning.set(mask, held);
  }
  const supported = new Set([...spanning.values()].flat());
  const backed = text
    .filter((c) => {
      if (spanning.has(c)) return false;
      if (supported.has(c)) return true;
      if (c.source === "sam-ts-l") return samTsLOnly || text.some((d) => secondOpinion(c, d));
      // A lone box detector has nobody to check it, except RT-DETR when told to wait for a second opinion.
      const unchecked = !crossChecked && !(c.source === "rtdetr" && opts.rtdetrAlone === false);
      return unchecked || standsAlone(c, opts) || text.some((d) => secondOpinion(c, d));
    })
    .sort((a, b) => rank(a.source) - rank(b.source) || b.score - a.score);

  // Seeds in priority order. A later box either repeats a seed or starts one.
  // Comparing against seeds only, never members, keeps one oversized box from
  // chaining separate pieces of lettering together.
  const seeds: { lead: Candidate; members: Candidate[] }[] = [];
  for (const c of backed) {
    // CTD can group dialogue from two joined balloons into one block. It is
    // corroborating evidence for those seeds, not a third geometry seed.
    // Check before repeats: the block can also resemble just one of its lobes.
    if (c.source === "ctd") {
      const held = seeds.filter((s) => s.lead.source !== "coo" &&
        inside(s.lead.box, c.box) >= FUSION.voteInside &&
        area(s.lead.box) < area(c.box) * 0.7);
      if (held.length >= FUSION.containerHolds) continue;
    }
    const homes = seeds.filter((s) => repeats(c, s.lead, balloons));
    if (homes.length) {
      const best = homes.sort((a, b) => iou(c.box, b.lead.box) - iou(c.box, a.lead.box) || area(a.lead.box) - area(b.lead.box))[0];
      best.members.push(c);
      continue;
    }
    // A line-grouped block spanning several seeds is not lettering of its own.
    if (c.source === "paddle" || c.source === "sam-ts-l") {
      // Sound effects drawn beside a line of dialogue do not make its block an artefact.
      const held = seeds.filter((s) => s.lead.source !== "coo" && inside(s.lead.box, c.box) >= FUSION.fragmentInside && area(s.lead.box) < area(c.box) * 0.7);
      if (held.length >= FUSION.containerHolds) {
        continue;
      }
    }
    seeds.push({ lead: c, members: [c] });
  }

  if (FUSION.adoptLettering && !samTsLOnly) adoptLettering(seeds, text.filter(c => !spanning.has(c)), balloons, opts.minAdoptPx ?? 0);

  const fused: FusedRegion[] = seeds.map(({ lead, members }) => {
    // Only RT-DETR and COO say whether lettering sits in a bubble.
    const classed = members.find((m) => m.source === "rtdetr" || m.source === "coo");
    const sources = new Set<DetectorSource>(members.map((m) => m.source));
    const scores: Partial<Record<DetectorSource, number>> = {};
    const note = (c: Candidate) => { scores[c.source] = Math.max(scores[c.source] ?? 0, Math.round(c.score * 1000) / 1000); };
    members.forEach(note);
    for (const [mask, held] of spanning) {
      if (held.some(c => members.includes(c))) { sources.add(mask.source); note(mask); }
    }
    for (const d of text) if (!members.includes(d) && members.some((m) => secondOpinion(m, d))) { sources.add(d.source); note(d); }
    const { source: _source, ...rest } = lead;
    return {
      ...rest,
      cls: classed && classed.cls !== "text" ? classed.cls : lead.cls,
      // The mask's blocks carry a fixed score; lettering only it found ranks below a confident box.
      score: members.every((m) => m.source === "sam-ts-l")
        ? FUSION.adoptedScore
        : Math.max(...members.filter((m) => m.source !== "sam-ts-l").map((m) => m.score)),
      sources: [...sources].sort((a, b) => PRIORITY.indexOf(a) - PRIORITY.indexOf(b)),
      scores,
    };
  });
  return [...passthrough, ...fused];
}

/**
 * Pixel-first pass over the lettering mask's blocks, after the box detectors
 * have been merged. A block a box cut short grows that box. A block no box
 * claimed is still lettering: it becomes a region of its own, labelled inside
 * or outside a balloon by the bubble boxes, and blocks within one glyph of
 * each other in the same place are joined so a sound effect the boxes cut in
 * pieces is one region. Recognition later drops any that hold no text.
 *
 * Adapted from Manga Cleaner's text groups (github.com/k-omiq/Bear), with the
 * author's permission.
 */
function adoptLettering(seeds: { lead: Candidate; members: Candidate[] }[], text: Candidate[], balloons: Balloon[], minPx: number) {
  const blocks = text.filter((c) => c.source === "sam-ts-l");
  const boxed = seeds.filter((s) => s.lead.source !== "sam-ts-l");
  const loose: Candidate[] = [];
  // A box holding most of a block, but not all, cut the lettering short.
  const clipped = (s: { lead: Candidate }, block: Candidate) =>
    inside(block.box, s.lead.box) >= FUSION.clipInside && inside(block.box, s.lead.box) < 1 &&
    area(union(s.lead.box, block.box)) <= area(s.lead.box) * FUSION.clipGrowth;
  for (const block of blocks) {
    const home = boxed.find((s) => s.members.includes(block));
    if (home) {
      if (clipped(home, block)) home.lead = { ...home.lead, box: union(home.lead.box, block.box) };
      continue;
    }
    if (seeds.some((s) => s.members.includes(block))) continue;
    const near = boxed.filter((s) => !walled(block.box, s.lead.box, balloons));
    const claimed = near.filter((s) => inside(block.box, s.lead.box) >= FUSION.claimedInside);
    if (claimed.length) {
      const clip = claimed.find((s) => clipped(s, block));
      if (clip) {
        clip.lead = { ...clip.lead, box: union(clip.lead.box, block.box) };
        clip.members.push(block);
      }
      continue;
    }
    // A solid shape (a white bar, a highlight) fills its box with strokes as thick as the box.
    const side = Math.min(block.box[2] - block.box[0], block.box[3] - block.box[1]);
    if ((block.fill ?? 0) > FUSION.solidFill || (block.stroke ?? 0) > side * FUSION.solidStroke) continue;
    // A block spanning several regions is a line-grouping artefact.
    if (boxed.filter((s) => inside(s.lead.box, block.box) >= FUSION.fragmentInside).length >= FUSION.containerHolds) continue;
    // A clipped first or last glyph can sit entirely outside the text
    // box. Require a unique adjacent line in the same balloon.
    const wall = balloonOf(block.box, balloons);
    const adjacent = wall && near.filter(({ lead }) =>
      lead.cls === "text_bubble" && balloonOf(lead.box, balloons) === wall &&
      area(block.box) <= area(lead.box) * 0.1 &&
      block.box[1] >= lead.box[1] && block.box[3] <= lead.box[3] &&
      gap(block.box, lead.box) <= side * FUSION.reachShare &&
      area(union(block.box, lead.box)) <= area(lead.box) * 1.2);
    if (adjacent?.length === 1) {
      const seed = adjacent[0];
      seed.lead = { ...seed.lead, box: union(seed.lead.box, block.box) };
      seed.members.push(block);
      continue;
    }
    loose.push(block);
  }
  // Join loose blocks within reach of each other in the same place.
  const parent = loose.map((_, i) => i);
  const root = (i: number): number => (parent[i] === i ? i : (parent[i] = root(parent[i])));
  for (let i = 0; i < loose.length; i++)
    for (let j = i + 1; j < loose.length; j++) {
      const a = loose[i].box, b = loose[j].box;
      if (balloonOf(a, balloons) !== balloonOf(b, balloons)) continue;
      const glyph = Math.max(Math.min(a[2] - a[0], a[3] - a[1]), Math.min(b[2] - b[0], b[3] - b[1]));
      if (gap(a, b) <= Math.min(FUSION.reachMax, glyph * FUSION.reachShare)) parent[root(j)] = root(i);
    }
  const groups = new Map<number, Candidate[]>();
  loose.forEach((block, i) => groups.set(root(i), [...(groups.get(root(i)) ?? []), block]));
  for (const members of groups.values()) {
    const box = members.map((m) => m.box).reduce(union);
    if (Math.min(box[2] - box[0], box[3] - box[1]) < minPx) continue;
    seeds.push({
      lead: { ...members[0], box, cls: balloonOf(box, balloons) ? "text_bubble" : "text_free" },
      members,
    });
  }
}
