import type { ContourUnits } from "./style.js";

const FEET_PER_METER = 3.280839895013123;
const METERS_PER_FOOT = 0.3048;

export interface ContourInterval {
  /** Spacing between consecutive contour lines in metres. */
  minorMeters: number;
  /** Spacing between index (heavy, labeled) contour lines in metres. */
  indexMeters: number;
  /** Integer step in display units (metres or feet) per minor line. */
  minorDisplayStep: number;
  units: ContourUnits;
}

export interface ContourLine {
  /** Elevation in metres. */
  elevationMeters: number;
  /** True for every 5th (index) contour line. */
  index: boolean;
  /** Tile-local polyline coordinates `[x0, y0, x1, y1, ...]` in `0..extent`. */
  points: Int16Array;
}

export interface ContourLabel {
  elevationMeters: number;
  text: string;
  x: number;
  y: number;
}

export interface ContourTileData {
  extent: number;
  units: ContourUnits;
  minorMeters: number;
  lines: ContourLine[];
  labels: ContourLabel[];
}

export interface ExtractContoursOptions {
  zoom: number;
  units?: ContourUnits;
  extent?: number;
  smooth?: boolean;
  maxLines?: number;
  maxLabels?: number;
}

/**
 * Choose USGS-style zoom-adaptive contour intervals (metric by default,
 * imperial feet supported via `map.vector.contourUnits`). Every 5th contour is
 * an index contour. Returns `null` below z10 where contours would clutter the globe.
 */
export function contourIntervalForZoom(zoom: number, units: ContourUnits = "metric"): ContourInterval | null {
  if (!Number.isFinite(zoom) || zoom < 10) return null;
  if (units === "imperial") {
    const minorFeet = zoom >= 15 ? 20
      : zoom >= 14 ? 40
        : zoom >= 12.5 ? 100
          : zoom >= 11 ? 200
            : 500;
    const minorMeters = minorFeet * METERS_PER_FOOT;
    return {
      minorMeters,
      indexMeters: minorMeters * 5,
      minorDisplayStep: minorFeet,
      units,
    };
  }
  const minorMeters = zoom >= 15 ? 10
    : zoom >= 14 ? 20
      : zoom >= 12.5 ? 50
        : zoom >= 11 ? 100
          : 200;
  return {
    minorMeters,
    indexMeters: minorMeters * 5,
    minorDisplayStep: minorMeters,
    units: "metric",
  };
}

export function emptyContourTileData(units: ContourUnits = "metric", extent = 4096): ContourTileData {
  return { extent, units, minorMeters: 0, lines: [], labels: [] };
}

export function collectContourTileTransferables(data: ContourTileData): ArrayBuffer[] {
  const seen = new Set<ArrayBuffer>();
  for (const line of data.lines) {
    const buf = line.points.buffer;
    if (buf instanceof ArrayBuffer && !seen.has(buf)) seen.add(buf);
  }
  return [...seen];
}

function smoothGrid(heights: Float32Array, cols: number, rows: number): Float32Array {
  const out = new Float32Array(heights.length);
  out.set(heights);
  for (let r = 1; r < rows - 1; r++) {
    const rowOff = r * cols;
    const upOff = rowOff - cols;
    const dnOff = rowOff + cols;
    for (let c = 1; c < cols - 1; c++) {
      out[rowOff + c] = (
        heights[upOff + c - 1] + 2 * heights[upOff + c] + heights[upOff + c + 1]
        + 2 * heights[rowOff + c - 1] + 4 * heights[rowOff + c] + 2 * heights[rowOff + c + 1]
        + heights[dnOff + c - 1] + 2 * heights[dnOff + c] + heights[dnOff + c + 1]
      ) * 0.0625;
    }
  }
  return out;
}

interface Segment {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function edgePoint(
  edge: number,
  c: number,
  r: number,
  tl: number,
  tr: number,
  br: number,
  bl: number,
  level: number,
  scaleX: number,
  scaleY: number,
): [number, number] {
  const interp = (a: number, b: number): number => {
    const denom = b - a;
    if (Math.abs(denom) < 1e-6) return 0.5;
    const t = (level - a) / denom;
    return t < 0 ? 0 : t > 1 ? 1 : t;
  };
  // Edges: 0 = top (tl->tr), 1 = right (tr->br), 2 = bottom (bl->br), 3 = left (tl->bl)
  if (edge === 0) return [Math.round((c + interp(tl, tr)) * scaleX), Math.round(r * scaleY)];
  if (edge === 1) return [Math.round((c + 1) * scaleX), Math.round((r + interp(tr, br)) * scaleY)];
  if (edge === 2) return [Math.round((c + interp(bl, br)) * scaleX), Math.round((r + 1) * scaleY)];
  return [Math.round(c * scaleX), Math.round((r + interp(tl, bl)) * scaleY)];
}

/**
 * Standard marching squares edge-pair lookup for bitmask:
 * bit 0 (1) = tl >= level, bit 1 (2) = tr >= level, bit 2 (4) = br >= level, bit 3 (8) = bl >= level.
 * Cases 5 and 10 are saddles resolved dynamically with the cell centre average.
 */
const MS_EDGE_PAIRS: ReadonlyArray<readonly [number, number] | null> = [
  null,    // 0
  [3, 0],  // 1: tl
  [0, 1],  // 2: tr
  [3, 1],  // 3: tl, tr
  [1, 2],  // 4: br
  null,    // 5: saddle (tl, br)
  [0, 2],  // 6: tr, br
  [3, 2],  // 7: tl, tr, br
  [2, 3],  // 8: bl
  [0, 2],  // 9: tl, bl
  null,    // 10: saddle (tr, bl)
  [1, 2],  // 11: tl, tr, bl
  [3, 1],  // 12: br, bl
  [0, 1],  // 13: tl, br, bl
  [3, 0],  // 14: tr, br, bl
  null,    // 15
];

function pointKey(x: number, y: number): number {
  return ((x + 16384) << 15) | (y + 16384);
}

function stitchSegments(segments: readonly Segment[]): Int16Array[] {
  const n = segments.length;
  if (n === 0) return [];
  const adjacency = new Map<number, number[]>();
  const addAdj = (key: number, idx: number): void => {
    let list = adjacency.get(key);
    if (!list) {
      list = [];
      adjacency.set(key, list);
    }
    list.push(idx);
  };
  for (let i = 0; i < n; i++) {
    const s = segments[i];
    if (s.x0 === s.x1 && s.y0 === s.y1) continue;
    addAdj(pointKey(s.x0, s.y0), i);
    addAdj(pointKey(s.x1, s.y1), i);
  }
  const used = new Uint8Array(n);
  const polylines: Int16Array[] = [];

  const extend = (chain: number[], forward: boolean): void => {
    while (true) {
      const tipX = forward ? chain[chain.length - 2] : chain[0];
      const tipY = forward ? chain[chain.length - 1] : chain[1];
      const candidates = adjacency.get(pointKey(tipX, tipY));
      if (!candidates) break;
      let nextIdx = -1;
      for (let i = 0; i < candidates.length; i++) {
        if (!used[candidates[i]]) {
          nextIdx = candidates[i];
          break;
        }
      }
      if (nextIdx < 0) break;
      used[nextIdx] = 1;
      const seg = segments[nextIdx];
      const nx = seg.x0 === tipX && seg.y0 === tipY ? seg.x1 : seg.x0;
      const ny = seg.x0 === tipX && seg.y0 === tipY ? seg.y1 : seg.y0;
      if (forward) {
        chain.push(nx, ny);
      } else {
        chain.unshift(nx, ny);
      }
    }
  };

  for (let i = 0; i < n; i++) {
    if (used[i]) continue;
    const seg = segments[i];
    if (seg.x0 === seg.x1 && seg.y0 === seg.y1) continue;
    used[i] = 1;
    const chain = [seg.x0, seg.y0, seg.x1, seg.y1];
    extend(chain, true);
    extend(chain, false);
    if (chain.length >= 4) {
      polylines.push(Int16Array.from(chain));
    }
  }
  return polylines;
}

function formatElevationLabel(indexMultiple: number, interval: ContourInterval): string {
  const value = Math.round(indexMultiple * interval.minorDisplayStep);
  return interval.units === "imperial" ? `${value} ft` : `${value} m`;
}

/**
 * Extract stitched iso-elevation contours and index-contour elevation labels
 * directly from a tile's sampled elevation height grid (metres) using
 * saddle-disambiguated marching squares. Zero network requests; works globally.
 */
export function extractContoursFromHeightGrid(
  heights: Float32Array,
  cols: number,
  rows: number,
  options: ExtractContoursOptions,
): ContourTileData {
  const units: ContourUnits = options.units ?? "metric";
  const extent = options.extent ?? 4096;
  const interval = contourIntervalForZoom(options.zoom, units);
  if (!interval || cols < 2 || rows < 2 || heights.length < cols * rows) {
    return emptyContourTileData(units, extent);
  }

  const grid = options.smooth === false ? heights : smoothGrid(heights, cols, rows);
  let minH = Infinity;
  let maxH = -Infinity;
  const total = cols * rows;
  for (let i = 0; i < total; i++) {
    const h = grid[i];
    if (!Number.isFinite(h)) continue;
    if (h < minH) minH = h;
    if (h > maxH) maxH = h;
  }
  // Skip sea/flat tiles with negligible relief above sea level.
  if (!Number.isFinite(minH) || !Number.isFinite(maxH) || maxH <= 0.5 || maxH - minH < interval.minorMeters * 0.15) {
    return emptyContourTileData(units, extent);
  }

  const firstK = Math.max(1, Math.ceil(Math.max(0.5, minH) / interval.minorMeters));
  const lastK = Math.floor(maxH / interval.minorMeters);
  if (lastK < firstK) return emptyContourTileData(units, extent);

  // Guard steep cliffs so one tile never produces hundreds of contour levels.
  let stepK = 1;
  const rawLevels = lastK - firstK + 1;
  if (rawLevels > 48) {
    stepK = Math.ceil(rawLevels / 48);
  }

  const scaleX = extent / (cols - 1);
  const scaleY = extent / (rows - 1);
  const maxLines = options.maxLines ?? 240;
  const maxLabels = options.maxLabels ?? 10;
  const lines: ContourLine[] = [];
  const labels: ContourLabel[] = [];
  const segments: Segment[] = [];

  for (let k = firstK; k <= lastK && lines.length < maxLines; k += stepK) {
    const level = k * interval.minorMeters;
    const isIndex = k % 5 === 0;
    segments.length = 0;

    for (let r = 0; r < rows - 1; r++) {
      const row0 = r * cols;
      const row1 = row0 + cols;
      for (let c = 0; c < cols - 1; c++) {
        const tl = grid[row0 + c];
        const tr = grid[row0 + c + 1];
        const bl = grid[row1 + c];
        const br = grid[row1 + c + 1];
        const mask = (tl >= level ? 1 : 0) | (tr >= level ? 2 : 0) | (br >= level ? 4 : 0) | (bl >= level ? 8 : 0);
        if (mask === 0 || mask === 15) continue;
        if (mask === 5 || mask === 10) {
          const center = 0.25 * (tl + tr + br + bl);
          const pairs: readonly [number, number][] = mask === 5
            ? (center >= level ? [[3, 2], [0, 1]] : [[3, 0], [1, 2]])
            : (center >= level ? [[3, 0], [1, 2]] : [[0, 1], [2, 3]]);
          for (const [e0, e1] of pairs) {
            const [x0, y0] = edgePoint(e0, c, r, tl, tr, br, bl, level, scaleX, scaleY);
            const [x1, y1] = edgePoint(e1, c, r, tl, tr, br, bl, level, scaleX, scaleY);
            segments.push({ x0, y0, x1, y1 });
          }
          continue;
        }
        const pair = MS_EDGE_PAIRS[mask];
        if (!pair) continue;
        const [x0, y0] = edgePoint(pair[0], c, r, tl, tr, br, bl, level, scaleX, scaleY);
        const [x1, y1] = edgePoint(pair[1], c, r, tl, tr, br, bl, level, scaleX, scaleY);
        segments.push({ x0, y0, x1, y1 });
      }
    }

    const stitched = stitchSegments(segments);
    let labeledThisLevel = false;
    for (const points of stitched) {
      if (lines.length >= maxLines) break;
      lines.push({ elevationMeters: level, index: isIndex, points });
      if (isIndex && !labeledThisLevel && labels.length < maxLabels && points.length >= 6) {
        const midIdx = Math.floor(points.length / 4) * 2;
        const mx = points[midIdx];
        const my = points[midIdx + 1];
        // Keep labels away from tile borders where adjacent tiles might duplicate them.
        if (mx > extent * 0.1 && mx < extent * 0.9 && my > extent * 0.1 && my < extent * 0.9) {
          labels.push({
            elevationMeters: level,
            text: formatElevationLabel(k, interval),
            x: mx,
            y: my,
          });
          labeledThisLevel = true;
        }
      }
    }
  }

  return {
    extent,
    units,
    minorMeters: interval.minorMeters,
    lines,
    labels,
  };
}

export function metersToDisplayElevation(meters: number, units: ContourUnits): number {
  return units === "imperial" ? meters * FEET_PER_METER : meters;
}
