/** Reusable series graphics and independent page placements, in native pixels. */
export type CleanAsset = {
  id: string;
  name: string;
  hash: string;
  width: number;
  height: number;
};
export type PlacedAsset = CleanAsset & {
  assetId: string;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  opacity: number;
};
export const ASSET_DRAG_TYPE = "application/x-komatose-clean-asset";

type Box = Pick<import("./types").LineRow, "x" | "y" | "w" | "h">;

/** Asset positions are native-pixel centres. Test both rectangles' axes so a
 * rotated card doesn't exclude neighbouring lettering in its empty corners. */
export function intersectsAsset(box: Box, size: { width: number; height: number }, assets?: PlacedAsset[]) {
  const { x, y, w, h } = box;
  if (!assets?.length || x == null || y == null || !w || !h) return false;
  const rx = (w * size.width) / 2,
    ry = (h * size.height) / 2;
  return assets.some((a) => {
    if (a.opacity <= 0) return false;
    const angle = (a.rotation * Math.PI) / 180;
    const c = Math.cos(angle),
      s = Math.sin(angle);
    const dx = x * size.width + rx - a.x,
      dy = y * size.height + ry - a.y;
    const ax = a.width / 2,
      ay = a.height / 2;
    return (
      Math.abs(dx) < rx + Math.abs(c * ax) + Math.abs(s * ay) - 1e-6 &&
      Math.abs(dy) < ry + Math.abs(s * ax) + Math.abs(c * ay) - 1e-6 &&
      Math.abs(dx * c + dy * s) < ax + Math.abs(c * rx) + Math.abs(s * ry) - 1e-6 &&
      Math.abs(dy * c - dx * s) < ay + Math.abs(s * rx) + Math.abs(c * ry) - 1e-6
    );
  });
}

export function assetCoversPage(a: PlacedAsset, size: { width: number; height: number }) {
  const angle = (a.rotation * Math.PI) / 180;
  const c = Math.cos(angle),
    s = Math.sin(angle);
  return (
    a.opacity > 0 &&
    [0, size.width].every((x) =>
      [0, size.height].every(
        (y) =>
          Math.abs((x - a.x) * c + (y - a.y) * s) <= a.width / 2 + 1e-6 &&
          Math.abs((y - a.y) * c - (x - a.x) * s) <= a.height / 2 + 1e-6,
      ),
    )
  );
}
