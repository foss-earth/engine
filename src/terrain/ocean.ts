import type { TerrainGrid, TerrainTile } from "./terrainGrid.js";
import { sagittaMeters, tileAngularSpan, type TileId } from "./imagery/imageryGeometry.js";

/**
 * Samples below this height (metres) are treated as deep ocean: deeper than the
 * Dead Sea shore so dry land is not misclassified while AWS Terrarium open-ocean
 * bathymetry is recognized.
 */
export const SEA_FLOOR_METERS = -450;

/** Fallback display-encoded ocean RGB when a basemap source specifies none. */
export const DEFAULT_OCEAN_COLOR: readonly [number, number, number] = Object.freeze([0.06, 0.15, 0.28]);

const LAND = 0;
const ZERO_SEA = 1;
const DEEP_SEA = 2;
type GridKind = typeof LAND | typeof ZERO_SEA | typeof DEEP_SEA;

const MAX_REGION_LEVEL_CACHE = 4096;

const gridKindCache = new WeakMap<Float32Array, GridKind>();
const bandSources = new WeakMap<TerrainGrid, { kind: GridKind; source?: WeakRef<TerrainGrid> }>();
const zeroedHeightsCache = new WeakMap<Float32Array, Float32Array>();
const oceanPatchCache = new WeakMap<TerrainGrid, TerrainGrid>();
const regionLevelCache = new WeakMap<TerrainGrid, Map<string, number | null>>();

/**
 * Whether a single elevation sample is sea: exactly 0 m (Mapterhorn ocean void)
 * or strictly below `SEA_FLOOR_METERS` (AWS Terrarium open-ocean bathymetry).
 * `NaN` counts as land.
 */
export function isSeaSample(heightMeters: number): boolean {
  return heightMeters === 0 || (Number.isFinite(heightMeters) && heightMeters < SEA_FLOOR_METERS);
}

function classifyHeights(heights: Float32Array): GridKind {
  const cached = gridKindCache.get(heights);
  if (cached !== undefined) return cached;
  if (heights.length === 0) {
    gridKindCache.set(heights, LAND);
    return LAND;
  }
  let hasDeep = false;
  for (let i = 0; i < heights.length; i++) {
    const h = heights[i];
    if (h === 0) continue;
    if (Number.isFinite(h) && h < SEA_FLOOR_METERS) {
      hasDeep = true;
      continue;
    }
    gridKindCache.set(heights, LAND);
    return LAND;
  }
  const kind: GridKind = hasDeep ? DEEP_SEA : ZERO_SEA;
  gridKindCache.set(heights, kind);
  return kind;
}

/** True when `grid` has at least one sample and every sample satisfies `isSeaSample`. */
export function isAllSeaGrid(grid: TerrainGrid): boolean {
  return classifyHeights(grid.heights) !== LAND;
}

/** A 2 × 2 corner needs the whole tile's coastal classification, not its pixels. */
export function rememberNeighborBands(grid: TerrainGrid, bands: readonly TerrainGrid[]): void {
  const info = { kind: classifyHeights(grid.heights), source: typeof WeakRef === "function" ? new WeakRef(grid) : undefined };
  for (const band of bands) bandSources.set(band, info);
}

/** The full grid a band was sliced from, while another owner still holds it. */
export function neighborBandSource(band: TerrainGrid): TerrainGrid | undefined {
  return bandSources.get(band)?.source?.deref();
}

/**
 * Replaces an all-sea elevation grid with sea level (0 m) without mutating the
 * input. When `source` is supplied (for a neighbour band sub-grid), the sea test
 * runs against the full source neighbour so every pixel transforms identically
 * wherever it is sampled. Already-zero grids (Mapterhorn) are returned as-is.
 */
export function seaLevelGrid(grid: TerrainGrid, source?: TerrainGrid): TerrainGrid {
  const authority = source ?? grid;
  const kind = classifyHeights(authority.heights);
  if (kind === LAND) return grid;
  if (kind === ZERO_SEA || classifyHeights(grid.heights) === ZERO_SEA) return grid;
  let zeroed = zeroedHeightsCache.get(grid.heights);
  if (!zeroed) {
    const shared = typeof SharedArrayBuffer === "function" && grid.heights.buffer instanceof SharedArrayBuffer;
    zeroed = shared
      ? new Float32Array(new SharedArrayBuffer(grid.heights.byteLength))
      : new Float32Array(grid.heights.length);
    zeroedHeightsCache.set(grid.heights, zeroed);
    gridKindCache.set(zeroed, ZERO_SEA);
  }
  return { ...grid, heights: zeroed };
}

/**
 * Applies `seaLevelGrid` consistently to a patch's centre grid and every attached
 * neighbour or neighbour band. Returns `grid` unchanged when nothing transforms.
 */
export function oceanPatch(grid: TerrainGrid): TerrainGrid {
  const cached = oceanPatchCache.get(grid);
  if (cached) return cached;
  const center = seaLevelGrid(grid);
  const neighbors = grid.neighbors;
  let result: TerrainGrid;
  if (!neighbors || neighbors.length === 0) {
    result = center;
  } else {
    let changed = center !== grid;
    const nextNeighbors = new Array<TerrainGrid>(neighbors.length);
    for (let i = 0; i < neighbors.length; i++) {
      const neighbor = neighbors[i];
      const mapped = bandSources.get(neighbor)?.kind === LAND ? neighbor : seaLevelGrid(neighbor);
      if (mapped !== neighbor) changed = true;
      nextNeighbors[i] = mapped;
    }
    result = changed ? { ...center, neighbors: nextNeighbors } : grid;
  }
  oceanPatchCache.set(grid, result);
  return result;
}

function sampleOwnGrid(grid: TerrainGrid, x: number, y: number): number {
  const px = Math.max(0, Math.min(grid.size - 1, (x - grid.x) * grid.size - 0.5));
  const py = Math.max(0, Math.min(grid.size - 1, (y - grid.y) * grid.size - 0.5));
  const ix = Math.floor(px), iy = Math.floor(py);
  const jx = Math.min(ix + 1, grid.size - 1), jy = Math.min(iy + 1, grid.size - 1);
  const u = px - ix, v = py - iy;
  const a = grid.heights[iy * grid.size + ix] * (1 - u) + grid.heights[iy * grid.size + jx] * u;
  const b = grid.heights[jy * grid.size + ix] * (1 - u) + grid.heights[jy * grid.size + jx] * u;
  return a * (1 - v) + b * v;
}

function neighborPixelEquals(grid: TerrainGrid, neighbors: readonly TerrainGrid[], col: number, row: number, level: number): boolean {
  // Mirrors `samplePixel` in terrainGrid.ts so polar clamps, z = 0 antimeridian wraps,
  // and missing-neighbour fallbacks all sample the exact same source pixel.
  const n = 2 ** grid.z;
  const tx = ((grid.x + (col + 0.5) / grid.size) % n + n) % n;
  const ty = Math.max(0, Math.min(n - 1e-9, grid.y + (row + 0.5) / grid.size));
  let source = grid;
  if (Math.floor(tx) !== grid.x || Math.floor(ty) !== grid.y) {
    for (let i = 0; i < neighbors.length; i++) {
      const neighbor = neighbors[i];
      const scale = 2 ** (neighbor.z - grid.z);
      if (Math.floor(tx * scale) === neighbor.x && Math.floor(ty * scale) === neighbor.y) {
        source = neighbor;
        break;
      }
    }
  }
  const scale = 2 ** (source.z - grid.z);
  return sampleOwnGrid(source, tx * scale, ty * scale) === level;
}

function neighborHaloMatches(
  grid: TerrainGrid,
  rawMinX: number,
  rawMaxX: number,
  rawMinY: number,
  rawMaxY: number,
  level: number,
  isZeroSea: boolean,
): boolean {
  const neighbors = grid.neighbors;
  if (!neighbors) return true;
  const { size } = grid;
  const touchesWest = rawMinX < 0;
  const touchesEast = rawMaxX >= size;
  const touchesNorth = rawMinY < 0;
  const touchesSouth = rawMaxY >= size;
  if (!touchesWest && !touchesEast && !touchesNorth && !touchesSouth) return true;
  if (isZeroSea && level === 0) {
    let allZero = true;
    for (let i = 0; i < neighbors.length; i++) {
      if (classifyHeights(neighbors[i].heights) !== ZERO_SEA) { allZero = false; break; }
    }
    if (allZero) return true;
  }
  const rowStart = Math.max(-1, rawMinY);
  const rowEnd = Math.min(size, rawMaxY);
  const colStart = Math.max(0, rawMinX);
  const colEnd = Math.min(size - 1, rawMaxX);
  if (touchesWest) {
    for (let row = rowStart; row <= rowEnd; row++) {
      if (!neighborPixelEquals(grid, neighbors, -1, row, level)) return false;
    }
  }
  if (touchesEast) {
    for (let row = rowStart; row <= rowEnd; row++) {
      if (!neighborPixelEquals(grid, neighbors, size, row, level)) return false;
    }
  }
  if (touchesNorth) {
    for (let col = colStart; col <= colEnd; col++) {
      if (!neighborPixelEquals(grid, neighbors, col, -1, level)) return false;
    }
  }
  if (touchesSouth) {
    for (let col = colStart; col <= colEnd; col++) {
      if (!neighborPixelEquals(grid, neighbors, col, size, level)) return false;
    }
  }
  return true;
}

/**
 * Returns the constant finite height of all samples in `grid` covering `tile`
 * (including a one-pixel bilinear-interpolation margin and any attached
 * neighbour halo), or `null` if the samples differ, contain non-finite values,
 * or `grid` does not cover `tile`.
 *
 * A tile is flat when this returns a number, and sea when it returns `0`.
 */
export function regionLevel(grid: TerrainGrid, tile: TerrainTile): number | null {
  const { size, heights } = grid;
  if (tile.z < grid.z || size <= 0 || heights.length < size * size) return null;
  const dz = tile.z - grid.z;
  const scale = 2 ** dz;
  if (Math.floor(tile.x / scale) !== grid.x || Math.floor(tile.y / scale) !== grid.y) return null;

  const isZeroSea = classifyHeights(heights) === ZERO_SEA;
  // A coarse mixed grid with fewer than 2x2 samples across the queried tile
  // cannot distinguish flat ground from sub-pixel relief.
  if (!isZeroSea && size / scale < 2) return null;

  let byKey = regionLevelCache.get(grid);
  const cacheKey = `${tile.z}/${tile.x}/${tile.y}`;
  if (byKey) {
    const cached = byKey.get(cacheKey);
    if (cached !== undefined) return cached;
  }

  const x0 = (tile.x / scale - grid.x) * size;
  const x1 = ((tile.x + 1) / scale - grid.x) * size;
  const y0 = (tile.y / scale - grid.y) * size;
  const y1 = ((tile.y + 1) / scale - grid.y) * size;
  const rawMinX = Math.floor(x0 - 0.5);
  const rawMaxX = Math.ceil(x1 - 0.5);
  const rawMinY = Math.floor(y0 - 0.5);
  const rawMaxY = Math.ceil(y1 - 0.5);

  let result: number | null = null;
  if (isZeroSea) {
    result = neighborHaloMatches(grid, rawMinX, rawMaxX, rawMinY, rawMaxY, 0, true) ? 0 : null;
  } else {
    const minX = Math.max(0, rawMinX);
    const maxX = Math.min(size - 1, rawMaxX);
    const minY = Math.max(0, rawMinY);
    const maxY = Math.min(size - 1, rawMaxY);
    if (minX <= maxX && minY <= maxY) {
      const first = heights[minY * size + minX];
      if (Number.isFinite(first)) {
        let constant = true;
        for (let row = minY; row <= maxY && constant; row++) {
          const base = row * size;
          for (let col = minX; col <= maxX; col++) {
            if (heights[base + col] !== first) {
              constant = false;
              break;
            }
          }
        }
        if (constant) {
          const level = first === 0 ? 0 : first;
          if (neighborHaloMatches(grid, rawMinX, rawMaxX, rawMinY, rawMaxY, level, false)) result = level;
        }
      }
    }
  }

  if (!byKey) {
    byKey = new Map();
    regionLevelCache.set(grid, byKey);
  } else if (byKey.size >= MAX_REGION_LEVEL_CACHE) {
    byKey.clear();
  }
  byKey.set(cacheKey, result);
  return result;
}

/**
 * Geometric error (metres) of a flat terrain tile: the ellipsoid sagitta of one
 * mesh cell, instead of a heightmap's unknown-relief spacing allowance.
 */
export function flatTileErrorMeters(tile: TileId, segments: number): number {
  return sagittaMeters(tileAngularSpan(tile) / Math.max(1, segments));
}
