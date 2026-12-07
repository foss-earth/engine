/**
 * Streaming multi-resolution vector coastline & bathymetry store and Signed
 * Distance Field (SDF) window builder.
 *
 * Supports two streaming backends:
 *  1. Static `foss-earth/ocean-data` binary dataset (`oceanDataBaseUrl`):
 *     global `FODI` quadtree index (`index.bin`, ~5 KB gz), 4x4 delta-varint
 *     `FODC` coastline supertiles (`z in {4, 6, 8, 10, 12}`), and 4x4 quantized
 *     `FODB` bathymetry supertiles (`z in {4, 6, 8}` from ETOPO 2022 / GEBCO).
 *  2. Automatic OpenFreeMap MVT vector tile fallback (`z in {4, 6, 8, 10, 12}`)
 *     with bundled `z = 2` global coastline bootstrap when `oceanDataBaseUrl`
 *     is unset or unreachable.
 *
 * Produces two 512x512 R8 SDF textures (`globalSdf` + padded sliding 4x4
 * `detailSdf`), an aligned 256x256 RG8 bathymetry depth texture (`detailDepth`),
 * and consistent CPU tile-bounds classification (`"ocean" | "coastal" | "land"`)
 * shared by both 2D raster basemaps and Google Photorealistic 3D Tiles.
 */

import { DEG_TO_RAD, WGS84_A } from "../../camera/cameraMath.js";
import {
  COASTLINE_SDF_MAX_TEXELS,
  computeCoastlineSdf,
  computeCoastlineSdfCropped,
  rasterizeOceanRingsRegion,
  rasterizeOceanTileInto,
  sampleSdfPoint,
  sampleSdfRange,
  type CoastlineSdfGrid,
} from "./coastlineSdf.js";
import type { CoastlineSdfJob, CoastlineSdfJobResult, CoastlineSdfRunner } from "./coastlineSdfJob.js";
import {
  getGlobalCoastlineTiles,
  GLOBAL_COASTLINE_TILES_PER_AXIS,
} from "./globalCoastline.js";
import {
  decodeMvtOceanTile,
  MVT_DEFAULT_EXTENT,
  type CoastlineTileKind,
  type DecodedOceanTile,
} from "./mvtOcean.js";
import {
  createUniformBathymetryTile,
  decodeBathymetrySupertile,
  decodeCoastlineSupertile,
  decodeDepthMeters,
  decodeOceanDataIndex,
  OCEAN_DATA_BATHY_TILE_SIZE,
  OCEAN_DATA_SUPERTILE_SPAN,
  OceanIndexFlag,
  queryOceanIndexCell,
  queryOceanIndexRange,
  type BathymetryTile,
  type OceanDataIndex,
} from "./oceanDataFormat.js";

import {
  OPENFREEMAP_TILEJSON_URL,
  OPENFREEMAP_FALLBACK_PBF_TEMPLATE,
} from "../../vector/tilejson.js";
export { OPENFREEMAP_TILEJSON_URL, OPENFREEMAP_FALLBACK_PBF_TEMPLATE };

/** Size (width & height in texels) of both global and detail SDF textures. */
export const COASTLINE_SDF_TEXTURE_SIZE = 512;

/** Number of tiles per axis in the sliding detail SDF window (`4 x 4` = 128 px/tile). */
export const COASTLINE_DETAIL_WINDOW_TILES = 4;

/** Size (width & height in texels) of the sliding detail bathymetry depth texture (`4 * 64 = 256`). */
export const COASTLINE_DEPTH_TEXTURE_SIZE = COASTLINE_DETAIL_WINDOW_TILES * OCEAN_DATA_BATHY_TILE_SIZE;

/** Block size (16x16 texels) for the 16x16 bathymetry min-depth acceleration grid. */
const DEPTH_BLOCK_SIZE = 16;
const DEPTH_BLOCK_COLS = COASTLINE_DEPTH_TEXTURE_SIZE / DEPTH_BLOCK_SIZE; // 16

/** Width in texels of the smooth crossfade border at the edges of the detail SDF window. */
export const COASTLINE_DETAIL_FADE_TEXELS = 4;

/** Padded occupancy grid dimension for detail EDT (`512 + 2 * 64 = 640`). */
const DETAIL_PADDED_SIZE = COASTLINE_SDF_TEXTURE_SIZE + 2 * COASTLINE_SDF_MAX_TEXELS;

/** Discrete streaming vector tile zoom tiers (z = 4 covers orbital altitudes seamlessly). */
export const COASTLINE_DETAIL_TIERS = [4, 6, 8, 10, 12] as const;
export type CoastlineDetailTier = (typeof COASTLINE_DETAIL_TIERS)[number];

/** Discrete streaming bathymetry zoom tiers (`FODB` supertiles). */
export const COASTLINE_BATHY_TIERS = [4, 6, 8] as const;
export type CoastlineBathyTier = (typeof COASTLINE_BATHY_TIERS)[number];

/** Maximum altitude (m) below which streamed coastline detail stays active (full orbital space). */
const DETAIL_STREAM_MAX_ALT_METERS = 25_000_000;

/** Default retry backoff bounds (ms) for transient network errors. */
const RETRY_BASE_MS = 2_000;
const RETRY_MAX_MS = 60_000;

/** Maximum cached decoded vector & bathymetry tiles (LRU eviction beyond this). */
const MAX_CACHED_TILES = 1024;
const MAX_CACHED_BATHY_TILES = 512;
const MAX_CLASSIFY_CACHE_ENTRIES = 4096;

/** Equator circumference in metres. */
export const EARTH_CIRCUMFERENCE_METERS = 2 * Math.PI * WGS84_A;

const defaultNowMs = (): number =>
  typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();

const scheduleMicrotask = (fn: () => void): void => {
  if (typeof queueMicrotask === "function") {
    queueMicrotask(fn);
  } else {
    void Promise.resolve().then(fn);
  }
};

// Precomputed center-first slot traversal order for the 4x4 detail window + 1-tile EDT halo.
const INTERIOR_SLOTS: ReadonlyArray<{ readonly dx: number; readonly dy: number }> = (() => {
  const list: Array<{ dx: number; dy: number; dist: number }> = [];
  const half = (COASTLINE_DETAIL_WINDOW_TILES - 1) * 0.5;
  for (let dy = 0; dy < COASTLINE_DETAIL_WINDOW_TILES; dy++) {
    for (let dx = 0; dx < COASTLINE_DETAIL_WINDOW_TILES; dx++) {
      const ddx = dx - half;
      const ddy = dy - half;
      list.push({ dx, dy, dist: ddx * ddx + ddy * ddy });
    }
  }
  list.sort((a, b) => a.dist - b.dist);
  return list.map(({ dx, dy }) => ({ dx, dy }));
})();

const COAST_SLOTS: ReadonlyArray<{ readonly dx: number; readonly dy: number }> = (() => {
  const halo: Array<{ dx: number; dy: number; dist: number }> = [];
  const half = (COASTLINE_DETAIL_WINDOW_TILES - 1) * 0.5;
  for (let dy = -1; dy <= COASTLINE_DETAIL_WINDOW_TILES; dy++) {
    for (let dx = -1; dx <= COASTLINE_DETAIL_WINDOW_TILES; dx++) {
      if (dx >= 0 && dx < COASTLINE_DETAIL_WINDOW_TILES && dy >= 0 && dy < COASTLINE_DETAIL_WINDOW_TILES) continue;
      const ddx = dx - half;
      const ddy = dy - half;
      halo.push({ dx, dy, dist: ddx * ddx + ddy * ddy });
    }
  }
  halo.sort((a, b) => a.dist - b.dist);
  return [...INTERIOR_SLOTS, ...halo.map(({ dx, dy }) => ({ dx, dy }))];
})();

// WeakMap cache of 128x128 rasterized coastal tile masks (automatically GC'd with LRU eviction).
const tileMaskCache128 = new WeakMap<DecodedOceanTile, Uint8Array>();

export interface CoastlineDetailWindow {
  readonly zoom: CoastlineDetailTier;
  /** Westernmost tile column (wrapped into `[0, 2^zoom)`). */
  readonly x0: number;
  /** Northernmost tile row (`[0, 2^zoom - COASTLINE_DETAIL_WINDOW_TILES]`). */
  readonly y0: number;
  readonly tiles: number;
  /** Equator metres per single SDF texel in this window. */
  readonly metersPerTexelAtEquator: number;
}

export interface CoastlineDetailDepthGrid {
  readonly window: CoastlineDetailWindow;
  readonly width: number;
  readonly height: number;
  /** Quantized `0..255` non-linear depth codes aligned 1:1 with `window` (`0` = land, `255` = abyssal). */
  readonly r8: Uint8Array;
  /** Per-texel validity mask aligned 1:1 with `r8` (`255` = loaded bathymetry, `0` = unloaded slot). */
  readonly validMask: Uint8Array;
}

export interface CoastlineStoreStats {
  readonly cachedTiles: number;
  readonly cachedBathyTiles: number;
  readonly pendingTiles: number;
  readonly failedTiles: number;
  readonly detailZoom: number | null;
  readonly hasOceanDataIndex: boolean;
  readonly hasBathymetry: boolean;
}

/** Minimal DOM-free fetch response surface for streaming coastline & bathymetry tiles. */
export interface CoastlineFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  arrayBuffer(): Promise<ArrayBuffer>;
  json(): Promise<unknown>;
}

/** Minimal DOM-free fetch function signature compatible with `globalThis.fetch`. */
export type CoastlineFetch = (
  url: string,
  init?: { mode?: string; signal?: unknown },
) => Promise<CoastlineFetchResponse>;

export interface CoastlineStoreOptions {
  /** Custom fetch implementation (defaults to `globalThis.fetch`); `null` keeps the store offline. */
  fetch?: CoastlineFetch | null;
  /**
   * Optional base URL of a static `foss-earth/ocean-data` deployment (e.g. GitHub Pages)
   * serving `index.bin`, `coast/z{z}/{sx}/{sy}.fodc`, and `bathy/z{z}/{sx}/{sy}.fodb`.
   * Falls back seamlessly to OpenFreeMap MVT when unset or unreachable.
   */
  oceanDataBaseUrl?: string;
  /** Optional explicit PBF URL template (`{z}/{x}/{y}`), bypassing TileJSON lookup. */
  tileUrlTemplate?: string;
  /** TileJSON URL used when `tileUrlTemplate` is omitted. */
  tileJsonUrl?: string;
  /** Disable network streaming (bundled z = 2 global coastline only). */
  offline?: boolean;
  /** Maximum concurrent network fetches (default 6). */
  maxInFlight?: number;
  /** Monotonic clock in ms. */
  nowMs?: () => number;
  /** Called whenever streamed vector or bathymetry data updates the SDF or depth buffers. */
  onChange?: () => void;
  /** Optional byte accounting callback for download meter. */
  onDownloadBytes?: (bytes: number) => void;
  /**
   * Optional host-supplied runner (a worker) for the distance transforms, created
   * on first use. Without one, or after it fails, the store computes them on the
   * calling thread. With one, reads return the previous field until the new one arrives.
   */
  createSdfRunner?: () => CoastlineSdfRunner | null;
}

export interface CoastlineStore {
  /** Updates the sliding detail SDF & bathymetry window for the current camera and coastal buffer. */
  updateView(latDeg: number, lonDeg: number, altMeters: number, bufferMeters: number): void;
  /**
   * Classifies a Web Mercator rectangle `[u0, u1] x [v0, v1]` in `[0, 1]^2`
   * (where `u1` may exceed `1` across the antimeridian) against `land + bufferMeters`
   * and optional `minFetchDepthMeters` (seabed shallower than `-minFetchDepthMeters` ASL
   * stays `"coastal"` so shallow reefs/banks load imagery and blend through water haze).
   */
  classifyMercatorBounds(
    u0: number,
    u1: number,
    v0: number,
    v1: number,
    bufferMeters: number,
    minFetchDepthMeters?: number,
  ): CoastlineTileKind;
  /** Convenience wrapper for a Web Mercator `(z, x, y)` tile. */
  classifyTile(
    z: number,
    x: number,
    y: number,
    bufferMeters: number,
    minFetchDepthMeters?: number,
  ): CoastlineTileKind;
  /** Returns whether normalized Web Mercator point `(u, v)` lies on the ocean side of the active SDF (`dist > 0`). */
  isOceanPoint(u: number, v: number): boolean;
  /**
   * Fast batch flattener for DEM height grids: replaces negative ocean samples (`< 0`
   * where active SDF > 0) with `0 m` ASL using hoisted SDF lookup, returning a copied
   * `Float32Array` via `allocCopy` only when at least one sample changes (else `null`).
   */
  flattenNegativeHeights(
    heights: Float32Array,
    z: number,
    x: number,
    y: number,
    size: number,
    allocCopy: (src: Float32Array) => Float32Array,
  ): Float32Array | null;
  /** Global 512x512 R8 SDF (built lazily on first call). */
  getGlobalSdf(): CoastlineSdfGrid;
  /** Active sliding 4x4 detail 512x512 R8 SDF, or `null` when orbital / inland. */
  getDetailSdf(): { window: CoastlineDetailWindow; sdf: CoastlineSdfGrid } | null;
  /** Active sliding 4x4 detail 256x256 R8 bathymetry depth grid aligned with `detailSdf`, or `null` when unavailable. */
  getDetailDepth(): CoastlineDetailDepthGrid | null;
  /** Monotonic revision incremented whenever SDF or bathymetry buffers change. */
  getRevision(): number;
  getGlobalRevision(): number;
  getDetailRevision(): number;
  getDetailDepthRevision(): number;
  setPaused(paused: boolean): void;
  getStats(): CoastlineStoreStats;
  dispose(): void;
}

function latToMercatorV(latDeg: number): number {
  const sin = Math.max(-0.999999, Math.min(0.999999, Math.sin(latDeg * DEG_TO_RAD)));
  return 0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI);
}

function mercatorVToLatRad(v: number): number {
  const clamped = Math.max(0, Math.min(1, v));
  return Math.atan(Math.sinh(Math.PI * (1 - 2 * clamped)));
}

function metersPerTexelAtEquator(zoom: number, tilesPerWindow: number): number {
  const texelsPerTile = COASTLINE_SDF_TEXTURE_SIZE / tilesPerWindow;
  return EARTH_CIRCUMFERENCE_METERS / ((2 ** zoom) * texelsPerTile);
}

/**
 * Picks the target detail zoom tier for a given altitude and coastal buffer.
 * Keeps streamed `z = 6` up to `1,500 km` ASL and `z = 4` through orbital space
 * (`25,000 km` ASL), while ensuring `COASTLINE_SDF_MAX_TEXELS` (64 texels)
 * always covers `bufferMeters` with smooth margin at the camera latitude.
 */
export function selectCoastlineDetailZoom(
  altMeters: number,
  latDeg: number,
  bufferMeters: number,
): CoastlineDetailTier | null {
  if (!Number.isFinite(altMeters) || !Number.isFinite(latDeg) || altMeters > DETAIL_STREAM_MAX_ALT_METERS) return null;
  let desired: CoastlineDetailTier;
  if (altMeters > 1_500_000) desired = 4;
  else if (altMeters > 160_000) desired = 6;
  else if (altMeters > 35_000) desired = 8;
  else if (altMeters > 5_000) desired = 10;
  else desired = 12;

  const cosLat = Math.max(0.1, Math.cos(Math.min(84, Math.abs(latDeg)) * DEG_TO_RAD));
  const minRequiredRange = Math.max(100, bufferMeters * 1.25 + 150);
  for (let i = COASTLINE_DETAIL_TIERS.length - 1; i >= 0; i--) {
    const tier = COASTLINE_DETAIL_TIERS[i];
    if (tier > desired) continue;
    const rangeMeters = COASTLINE_SDF_MAX_TEXELS * metersPerTexelAtEquator(tier, COASTLINE_DETAIL_WINDOW_TILES) * cosLat;
    if (rangeMeters >= minRequiredRange) return tier;
  }
  return 4;
}

function selectBathyTierForDetail(detailZoom: CoastlineDetailTier): CoastlineBathyTier {
  if (detailZoom <= 4) return 4;
  if (detailZoom <= 6) return 6;
  return 8;
}

function clampTierToMax<T extends number>(desired: T, maxZoom: number, tiers: readonly T[]): T {
  if (maxZoom <= 0 || desired <= maxZoom) return desired;
  for (let i = tiers.length - 1; i >= 0; i--) {
    if (tiers[i] <= maxZoom) return tiers[i];
  }
  return tiers[0];
}

class HttpStatusError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

const PURE_OCEAN_TILE: DecodedOceanTile = { extent: MVT_DEFAULT_EXTENT, rings: [], kind: "ocean" };
const PURE_LAND_TILE: DecodedOceanTile = { extent: MVT_DEFAULT_EXTENT, rings: [], kind: "land" };
const UNIFORM_LAND_BATHY = createUniformBathymetryTile(OCEAN_DATA_BATHY_TILE_SIZE, 0);
const UNIFORM_ABYSSAL_BATHY = createUniformBathymetryTile(OCEAN_DATA_BATHY_TILE_SIZE, 255);

/**
 * Copies a rectangular sub-block from `srcOccupancy` (global 512x512) into a
 * `tileSize x tileSize` slot of `dstOccupancy` using nearest sampling.
 */
function fallbackFromGlobalOccupancy(
  globalOccupancy: Uint8Array,
  dstOccupancy: Uint8Array,
  dstWidth: number,
  dstX: number,
  dstY: number,
  tileSize: number,
  zoom: number,
  tx: number,
  ty: number,
): void {
  const n = 2 ** zoom;
  const gw = COASTLINE_SDF_TEXTURE_SIZE;
  const gh = COASTLINE_SDF_TEXTURE_SIZE;
  const invN = 1 / n;
  const invTile = 1 / tileSize;
  for (let row = 0; row < tileSize; row++) {
    const v = (ty + (row + 0.5) * invTile) * invN;
    const gy = Math.max(0, Math.min(gh - 1, Math.floor(v * gh)));
    const gRow = gy * gw;
    const dRow = (dstY + row) * dstWidth + dstX;
    for (let col = 0; col < tileSize; col++) {
      const u = (tx + (col + 0.5) * invTile) * invN;
      const gx = ((Math.floor(u * gw) % gw) + gw) % gw;
      dstOccupancy[dRow + col] = globalOccupancy[gRow + gx];
    }
  }
}

/**
 * Rasterizes a sub-rectangle of a coarser coastal vector tile into a finer slot
 * so coastal detail stays crisp while finer vector tiles are still streaming.
 */
function rasterizeCoarserCoastalSlot(
  ancestor: DecodedOceanTile,
  ancestorZoom: number,
  ancestorX: number,
  ancestorY: number,
  dstOccupancy: Uint8Array,
  dstWidth: number,
  dstX: number,
  dstY: number,
  tileSize: number,
  targetZoom: number,
  tx: number,
  ty: number,
): void {
  if (ancestor.kind === "ocean") {
    for (let row = 0; row < tileSize; row++) {
      const start = (dstY + row) * dstWidth + dstX;
      dstOccupancy.fill(1, start, start + tileSize);
    }
    return;
  }
  if (ancestor.kind === "land") {
    for (let row = 0; row < tileSize; row++) {
      const start = (dstY + row) * dstWidth + dstX;
      dstOccupancy.fill(0, start, start + tileSize);
    }
    return;
  }
  const dz = targetZoom - ancestorZoom;
  const subDiv = 2 ** dz;
  const localX = tx - ancestorX * subDiv;
  const localY = ty - ancestorY * subDiv;
  const subExtent = ancestor.extent / subDiv;
  rasterizeOceanRingsRegion(
    ancestor.rings,
    localX * subExtent,
    localY * subExtent,
    subExtent / tileSize,
    dstOccupancy,
    dstWidth,
    dstX,
    dstY,
    tileSize,
  );
}

/**
 * Blits a cached 128x128 coastal tile occupancy mask into `dst`, rasterizing
 * the tile at most once and caching its 16 KB mask in a WeakMap.
 */
function blitExactTileOccupancy(
  tile: DecodedOceanTile,
  dst: Uint8Array,
  dstWidth: number,
  dstX: number,
  dstY: number,
  tilePx: number,
): void {
  if (tile.kind === "land") {
    for (let row = 0; row < tilePx; row++) {
      const start = (dstY + row) * dstWidth + dstX;
      dst.fill(0, start, start + tilePx);
    }
    return;
  }
  if (tile.kind === "ocean") {
    for (let row = 0; row < tilePx; row++) {
      const start = (dstY + row) * dstWidth + dstX;
      dst.fill(1, start, start + tilePx);
    }
    return;
  }
  if (tilePx === 128) {
    let cached = tileMaskCache128.get(tile);
    if (!cached) {
      cached = new Uint8Array(128 * 128);
      rasterizeOceanTileInto(tile, cached, 128, 0, 0, 128);
      tileMaskCache128.set(tile, cached);
    }
    for (let row = 0; row < 128; row++) {
      dst.set(cached.subarray(row * 128, (row + 1) * 128), (dstY + row) * dstWidth + dstX);
    }
    return;
  }
  rasterizeOceanTileInto(tile, dst, dstWidth, dstX, dstY, tilePx);
}

/**
 * Copies or bilinearly upsamples a `BathymetryTile` (at `bathyZoom`) into a
 * `slotSize x slotSize` slot of the `256 x 256` `detailDepth` buffer (at `targetZoom >= bathyZoom`).
 */
function blitBathymetrySlot(
  tile: BathymetryTile,
  bathyZoom: number,
  bathyX: number,
  bathyY: number,
  dst: Uint8Array,
  dstWidth: number,
  dstX: number,
  dstY: number,
  slotSize: number,
  targetZoom: number,
  tx: number,
  ty: number,
): void {
  if (tile.uniformCode !== null || !tile.samples) {
    const code = tile.uniformCode ?? 0;
    for (let row = 0; row < slotSize; row++) {
      const start = (dstY + row) * dstWidth + dstX;
      dst.fill(code, start, start + slotSize);
    }
    return;
  }
  const src = tile.samples;
  const srcSize = tile.size;
  if (bathyZoom === targetZoom && srcSize === slotSize) {
    for (let row = 0; row < slotSize; row++) {
      dst.set(src.subarray(row * srcSize, (row + 1) * srcSize), (dstY + row) * dstWidth + dstX);
    }
    return;
  }
  const dz = Math.max(0, targetZoom - bathyZoom);
  const subDiv = 2 ** dz;
  const localX = tx - bathyX * subDiv;
  const localY = ty - bathyY * subDiv;
  const subSpan = srcSize / subDiv;
  const originX = localX * subSpan;
  const originY = localY * subSpan;

  for (let row = 0; row < slotSize; row++) {
    const sy = originY + ((row + 0.5) / slotSize) * subSpan - 0.5;
    const y0 = Math.max(0, Math.min(srcSize - 1, Math.floor(sy)));
    const y1 = Math.max(0, Math.min(srcSize - 1, y0 + 1));
    const fy = Math.max(0, Math.min(1, sy - y0));
    const sRow0 = y0 * srcSize;
    const sRow1 = y1 * srcSize;
    const dRow = (dstY + row) * dstWidth + dstX;
    for (let col = 0; col < slotSize; col++) {
      const sx = originX + ((col + 0.5) / slotSize) * subSpan - 0.5;
      const x0 = Math.max(0, Math.min(srcSize - 1, Math.floor(sx)));
      const x1 = Math.max(0, Math.min(srcSize - 1, x0 + 1));
      const fx = Math.max(0, Math.min(1, sx - x0));
      const top = src[sRow0 + x0] + (src[sRow0 + x1] - src[sRow0 + x0]) * fx;
      const bot = src[sRow1 + x0] + (src[sRow1 + x1] - src[sRow1 + x0]) * fx;
      dst[dRow + col] = Math.round(top + (bot - top) * fy);
    }
  }
}

function clampSdfTexels(t: number): number {
  return Math.max(-COASTLINE_SDF_MAX_TEXELS, Math.min(COASTLINE_SDF_MAX_TEXELS, t));
}

interface AbortHandle {
  readonly signal: unknown;
  abort(): void;
}

function createAbortHandle(): AbortHandle | null {
  const Ctor = (globalThis as unknown as { AbortController?: new () => AbortHandle }).AbortController;
  return typeof Ctor === "function" ? new Ctor() : null;
}

export function createCoastlineStore(options: CoastlineStoreOptions = {}): CoastlineStore {
  const fetchFn: CoastlineFetch | null = options.fetch === null ? null
    : options.fetch ?? (typeof globalThis.fetch === "function" ? (globalThis.fetch.bind(globalThis) as unknown as CoastlineFetch) : null);
  const maxInFlight = Math.max(1, options.maxInFlight ?? 6);
  const nowMs = options.nowMs ?? defaultNowMs;
  const offline = options.offline === true || fetchFn === null;
  const tileJsonUrl = options.tileJsonUrl ?? OPENFREEMAP_TILEJSON_URL;
  const oceanDataBaseUrl = options.oceanDataBaseUrl ? options.oceanDataBaseUrl.replace(/\/+$/, "") : null;

  let resolvedTemplate: string | null = options.tileUrlTemplate ?? null;
  let templatePromise: Promise<string> | null = null;
  let disposed = false;
  let paused = false;

  // Static `foss-earth/ocean-data` index state (`FODI`).
  let oceanIndex: OceanDataIndex | null = null;
  let oceanDataMode: "uninitialized" | "loading-index" | "active" | "fallback" =
    oceanDataBaseUrl && !offline ? "uninitialized" : "fallback";
  let indexAbort: AbortHandle | null = null;
  let activeIndexToken: symbol | null = null;

  // Global 512x512 occupancy & SDF (built lazily on first use from bundled z = 2
  // with FODI z = 8 non-coastal overlay; arriving z = 4 and z = 6 tiles stamp
  // higher detail and coalesce into a single EDT on next read).
  let globalOccupancy: Uint8Array | null = null;
  let globalSdf: CoastlineSdfGrid | null = null;
  let globalDirty = false;
  let globalRevision = 0;
  // Tracks which z = 6 tiles (64x64) and non-coastal FODI z = 8 cells (256x256)
  // have already stamped into globalOccupancy so coarser z = 4 arrivals never
  // overwrite finer coastline detail.
  const globalZ6Stamped = new Uint8Array(64 * 64);
  const globalFodiStamped = new Uint8Array(256 * 256);

  // Streamed vector coastline tile cache (key: "z/x/y", LRU order via Map insertion).
  const tileCache = new Map<string, DecodedOceanTile>();
  // Streamed bathymetry tile cache (key: "z/x/y", LRU order via Map insertion).
  const bathyCache = new Map<string, BathymetryTile>();
  const pending = new Map<string, symbol>();
  const inFlightControllers = new Map<string, AbortHandle>();
  const failures = new Map<string, { attempts: number; retryAt: number }>();
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimerAt = Infinity;

  // Sliding 4x4 detail window state (computed on a 640x640 padded occupancy grid
  // with 64-texel border halo so coastlines up to 64 texels outside propagate cleanly).
  let activeWindow: CoastlineDetailWindow | null = null;
  let detailSdf: CoastlineSdfGrid | null = null;
  // The window `detailSdf` and the depth grid were built for: `activeWindow`,
  // except while a worker computes the field for a newer window.
  let detailSdfWindow: CoastlineDetailWindow | null = null;
  let detailRevision = 0;
  let detailDepthValid = false;
  let detailDepthRevision = 0;
  let revision = 0;
  let lastView: { latDeg: number; lonDeg: number; altMeters: number; bufferMeters: number } | null = null;

  // Burst coalescing for async tile arrivals (merges parallel tile resolutions into 1 EDT + 1 onChange).
  let pendingDetailSdfRebuild = false;
  let pendingDetailDepthRebuild = false;
  let pendingChangeNotify = false;
  let flushScheduled = false;

  // Steady-state frame caches.
  let fetchesSettledForWindow = false;
  let lastInlandKey = "";
  let lastInlandResult = false;
  const classifyTileCache = new Map<string, CoastlineTileKind>();
  interface FlattenHeightsCacheEntry {
    z: number;
    x: number;
    y: number;
    size: number;
    mode: 0 | 1 | 2;
    sdf: CoastlineSdfGrid | null;
    globalRev: number;
    detailRev: number;
    boxH1: number;
    boxH2: number;
    hasBoxHash: boolean;
    winZoom: number;
    winX0: number;
    winY0: number;
    winTiles: number;
    result: Float32Array | null;
  }
  let flattenScratch = new Float32Array(0);
  let straddleColInDetail = new Uint8Array(0);
  let straddleColDFx = new Float64Array(0);
  const flattenHeightsCache = new WeakMap<Float32Array, FlattenHeightsCacheEntry>();
  const sdfHashF32 = new Float32Array(1);
  const sdfHashU32 = new Uint32Array(sdfHashF32.buffer);
  const hashSdfSubBox = (
    sdf: CoastlineSdfGrid,
    su0: number,
    su1: number,
    sv0: number,
    sv1: number,
    wrapX: boolean,
  ): [number, number] | null => {
    const { width, height, distTexels } = sdf;
    const xMin = Math.floor(su0 * width - 0.5);
    const xMax = Math.floor(su1 * width - 0.5) + 1;
    const yMin = Math.max(0, Math.min(height - 1, Math.floor(sv0 * height - 0.5)));
    const yMax = Math.max(0, Math.min(height - 1, Math.floor(sv1 * height - 0.5) + 1));
    const spanX = wrapX ? (xMax - xMin + 1) : (Math.min(width - 1, xMax) - Math.max(0, xMin) + 1);
    const spanY = yMax - yMin + 1;
    if (spanX * spanY > 4096) return null;
    let h1 = 2166136261 >>> 0;
    let h2 = 335903614 >>> 0;
    const wMask = (width & (width - 1)) === 0 ? width - 1 : -1;
    const sx0 = wrapX ? xMin : Math.max(0, xMin);
    const sx1 = wrapX ? xMax : Math.min(width - 1, xMax);
    for (let y = yMin; y <= yMax; y++) {
      const row = y * width;
      for (let x = sx0; x <= sx1; x++) {
        const cx = wrapX
          ? (wMask >= 0 ? (x & wMask) : ((x % width) + width) % width)
          : x;
        sdfHashF32[0] = distTexels[row + cx];
        const bits = sdfHashU32[0];
        h1 = Math.imul(h1 ^ bits, 16777619) >>> 0;
        h2 = Math.imul(h2 ^ (bits + y * 131 + cx), 2246822519) >>> 0;
      }
    }
    return [h1, h2];
  };
  let classifyCacheRev = -1;
  let classifyCacheBuffer = -1;
  let classifyCacheDepth = -1;

  // Allocated on first rebuild; while a worker job runs it is transferred away.
  let detailPaddedOccupancy: Uint8Array | null = null;
  const detailDepthGrid = new Uint8Array(COASTLINE_DEPTH_TEXTURE_SIZE * COASTLINE_DEPTH_TEXTURE_SIZE);
  const detailDepthValidGrid = new Uint8Array(COASTLINE_DEPTH_TEXTURE_SIZE * COASTLINE_DEPTH_TEXTURE_SIZE);
  // 16x16 block summary for fast O(blocks) sampleMinDepthMeters queries.
  const detailDepthBlockMin = new Uint8Array(DEPTH_BLOCK_COLS * DEPTH_BLOCK_COLS);
  // 0 = no valid texels, 1 = partial valid texels, 2 = all valid texels.
  const detailDepthBlockValid = new Uint8Array(DEPTH_BLOCK_COLS * DEPTH_BLOCK_COLS);
  const tilePxPerSlot = COASTLINE_SDF_TEXTURE_SIZE / COASTLINE_DETAIL_WINDOW_TILES; // 128
  const haloTileScratch = new Uint8Array(tilePxPerSlot * tilePxPerSlot);
  const z4StampScratch = new Uint8Array(32 * 32);
  const z6StampScratch = new Uint8Array(8 * 8);

  // Off-thread distance transforms: one job in flight, runner created on first use.
  let sdfRunner: CoastlineSdfRunner | null = null;
  let sdfRunnerFailed = !options.createSdfRunner;
  let sdfJob: { id: number; target: "global" | "detail"; window: CoastlineDetailWindow | null } | null = null;
  let nextSdfJobId = 0;
  let spareGlobalOccupancy: Uint8Array | null = null;

  const applyFodiToOccupancy = (occ: Uint8Array, idx: OceanDataIndex): boolean => {
    const size = COASTLINE_SDF_TEXTURE_SIZE;
    const n = idx.tilesPerAxis;
    const finerThanZ4 = idx.zoom > 4;
    let changed = false;
    for (let gy = 0; gy < size; gy++) {
      const iy = Math.min(n - 1, Math.floor((gy + 0.5) * n / size));
      const z6y = gy >>> 3;
      const fodiY = gy >>> 1;
      const row = gy * size;
      for (let gx = 0; gx < size; gx++) {
        const z6x = gx >>> 3;
        if (globalZ6Stamped[z6y * 64 + z6x]) continue;
        const ix = Math.min(n - 1, Math.floor((gx + 0.5) * n / size));
        const flag = queryOceanIndexCell(idx, ix, iy);
        if (flag === OceanIndexFlag.COASTAL) continue;
        if (finerThanZ4) globalFodiStamped[fodiY * 256 + (gx >>> 1)] = 1;
        const val = flag === OceanIndexFlag.INLAND ? 0 : 1;
        if (occ[row + gx] !== val) {
          occ[row + gx] = val;
          changed = true;
        }
      }
    }
    return changed;
  };

  const ensureGlobalOccupancy = (): Uint8Array => {
    if (globalOccupancy) return globalOccupancy;
    const size = COASTLINE_SDF_TEXTURE_SIZE;
    const occ = new Uint8Array(size * size);
    const z2Tiles = getGlobalCoastlineTiles();
    const tilePx = size / GLOBAL_COASTLINE_TILES_PER_AXIS;
    for (let y = 0; y < GLOBAL_COASTLINE_TILES_PER_AXIS; y++) {
      for (let x = 0; x < GLOBAL_COASTLINE_TILES_PER_AXIS; x++) {
        rasterizeOceanTileInto(
          z2Tiles[y * GLOBAL_COASTLINE_TILES_PER_AXIS + x],
          occ,
          size,
          x * tilePx,
          y * tilePx,
          tilePx,
        );
      }
    }
    if (oceanIndex) applyFodiToOccupancy(occ, oceanIndex);
    globalOccupancy = occ;
    globalDirty = true;
    globalRevision += 1;
    revision += 1;
    return occ;
  };

  const stampFodiIntoGlobal = (idx: OceanDataIndex): boolean => {
    const occ = ensureGlobalOccupancy();
    const changed = applyFodiToOccupancy(occ, idx);
    if (changed) {
      globalDirty = true;
      globalRevision += 1;
      revision += 1;
    }
    return changed;
  };

  /** The runner, created on first use; `null` means compute on this thread. */
  const sdfRunnerPort = (): CoastlineSdfRunner | null => {
    if (sdfRunner || sdfRunnerFailed || disposed) return sdfRunner;
    try {
      // A host at its worker budget returns null; ask again at the next rebuild.
      sdfRunner = options.createSdfRunner?.() ?? null;
    } catch {
      sdfRunner = null;
    }
    return sdfRunner;
  };

  const postSdfJob = (
    runner: CoastlineSdfRunner,
    target: "global" | "detail",
    window: CoastlineDetailWindow | null,
    job: CoastlineSdfJob,
  ): void => {
    nextSdfJobId += 1;
    const id = nextSdfJobId;
    sdfJob = { id, target, window };
    let result: Promise<CoastlineSdfJobResult>;
    try {
      result = runner.run(job);
    } catch {
      failSdfRunner();
      return;
    }
    result.then(
      done => handleSdfResult(id, done),
      () => { if (sdfJob?.id === id) failSdfRunner(); },
    );
  };

  /** Copies the global occupancy for a worker job; the live grid keeps receiving stamps meanwhile. */
  const postGlobalSdfJob = (runner: CoastlineSdfRunner, occ: Uint8Array): void => {
    const copy = spareGlobalOccupancy && spareGlobalOccupancy.length === occ.length ? spareGlobalOccupancy : new Uint8Array(occ.length);
    spareGlobalOccupancy = null;
    copy.set(occ);
    globalDirty = false;
    postSdfJob(runner, "global", null, {
      occupancy: copy,
      fullWidth: COASTLINE_SDF_TEXTURE_SIZE,
      fullHeight: COASTLINE_SDF_TEXTURE_SIZE,
      padX: 0,
      padY: 0,
      outWidth: COASTLINE_SDF_TEXTURE_SIZE,
      outHeight: COASTLINE_SDF_TEXTURE_SIZE,
      wrapX: true,
    });
  };

  const ensureGlobal = (): { occupancy: Uint8Array; sdf: CoastlineSdfGrid } => {
    const occ = ensureGlobalOccupancy();
    if (!globalSdf) {
      // The first field is needed now, so it is always computed here.
      globalSdf = computeCoastlineSdf(occ, COASTLINE_SDF_TEXTURE_SIZE, COASTLINE_SDF_TEXTURE_SIZE, true);
      globalDirty = false;
    } else if (globalDirty) {
      const runner = sdfRunnerPort();
      if (!runner) {
        globalSdf = computeCoastlineSdf(occ, COASTLINE_SDF_TEXTURE_SIZE, COASTLINE_SDF_TEXTURE_SIZE, true);
        globalDirty = false;
      } else if (!sdfJob) {
        postGlobalSdfJob(runner, occ);
      }
      // Otherwise the reply to the job in flight posts this one.
    }
    return { occupancy: occ, sdf: globalSdf };
  };

  const clearRetryTimer = (): void => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    retryTimerAt = Infinity;
  };

  const abortAllInFlight = (): void => {
    if (indexAbort || activeIndexToken !== null) {
      if (indexAbort) {
        try {
          indexAbort.abort();
        } catch {
          // Ignore host AbortController errors.
        }
      }
      indexAbort = null;
      activeIndexToken = null;
      if (oceanDataMode === "loading-index") oceanDataMode = "uninitialized";
    }
    for (const ac of inFlightControllers.values()) {
      try {
        ac.abort();
      } catch {
        // Ignore host AbortController errors.
      }
    }
    inFlightControllers.clear();
    pending.clear();
    fetchesSettledForWindow = false;
  };

  const getCached = (key: string): DecodedOceanTile | undefined => {
    const hit = tileCache.get(key);
    if (!hit) return undefined;
    tileCache.delete(key);
    tileCache.set(key, hit);
    return hit;
  };

  const putCached = (key: string, tile: DecodedOceanTile): void => {
    tileCache.delete(key);
    tileCache.set(key, tile);
    while (tileCache.size > MAX_CACHED_TILES) {
      const oldest = tileCache.keys().next().value;
      if (oldest === undefined) break;
      tileCache.delete(oldest);
    }
  };

  const getCachedBathy = (key: string): BathymetryTile | undefined => {
    const hit = bathyCache.get(key);
    if (!hit) return undefined;
    bathyCache.delete(key);
    bathyCache.set(key, hit);
    return hit;
  };

  const putCachedBathy = (key: string, tile: BathymetryTile): void => {
    bathyCache.delete(key);
    bathyCache.set(key, tile);
    while (bathyCache.size > MAX_CACHED_BATHY_TILES) {
      const oldest = bathyCache.keys().next().value;
      if (oldest === undefined) break;
      bathyCache.delete(oldest);
    }
  };

  /** Finds the finest loaded coastline tile (exact or coarser tier in {4, 6, 8, 10, 12}) covering `(zoom, x, y)`. */
  const findLoadedCovering = (
    zoom: number,
    x: number,
    y: number,
  ): { tile: DecodedOceanTile; zoom: number; x: number; y: number } | null => {
    for (let i = COASTLINE_DETAIL_TIERS.length - 1; i >= 0; i--) {
      const tier = COASTLINE_DETAIL_TIERS[i];
      if (tier > zoom) continue;
      const shift = zoom - tier;
      const ax = x >>> shift;
      const ay = y >>> shift;
      const hit = getCached(`${tier}/${ax}/${ay}`);
      if (hit) return { tile: hit, zoom: tier, x: ax, y: ay };
    }
    return null;
  };

  /** Finds the finest loaded bathymetry tile (in {4, 6, 8}) covering `(zoom, x, y)`. */
  const findLoadedBathyCovering = (
    zoom: number,
    x: number,
    y: number,
  ): { tile: BathymetryTile; zoom: CoastlineBathyTier; x: number; y: number } | null => {
    for (let i = COASTLINE_BATHY_TIERS.length - 1; i >= 0; i--) {
      const tier = COASTLINE_BATHY_TIERS[i];
      if (tier > zoom) continue;
      const shift = zoom - tier;
      const ax = x >>> shift;
      const ay = y >>> shift;
      const hit = getCachedBathy(`${tier}/${ax}/${ay}`);
      if (hit) return { tile: hit, zoom: tier, x: ax, y: ay };
    }
    return null;
  };

  const populateTileOccupancy = (
    globalOcc: Uint8Array,
    dst: Uint8Array,
    dstWidth: number,
    dstX: number,
    dstY: number,
    tilePx: number,
    zoom: number,
    tx: number,
    ty: number,
  ): void => {
    const covering = findLoadedCovering(zoom, tx, ty);
    if (covering) {
      if (covering.zoom === zoom) {
        blitExactTileOccupancy(covering.tile, dst, dstWidth, dstX, dstY, tilePx);
      } else {
        rasterizeCoarserCoastalSlot(
          covering.tile,
          covering.zoom,
          covering.x,
          covering.y,
          dst,
          dstWidth,
          dstX,
          dstY,
          tilePx,
          zoom,
          tx,
          ty,
        );
      }
    } else {
      fallbackFromGlobalOccupancy(globalOcc, dst, dstWidth, dstX, dstY, tilePx, zoom, tx, ty);
    }
  };

  const resolveTileUrlTemplate = (): Promise<string> => {
    if (resolvedTemplate) return Promise.resolve(resolvedTemplate);
    if (templatePromise) return templatePromise;
    if (!fetchFn) {
      resolvedTemplate = OPENFREEMAP_FALLBACK_PBF_TEMPLATE;
      return Promise.resolve(resolvedTemplate);
    }
    templatePromise = fetchFn(tileJsonUrl, { mode: "cors" })
      .then(async res => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as { tiles?: unknown };
        const first = Array.isArray(data.tiles) && typeof data.tiles[0] === "string" ? data.tiles[0] : null;
        resolvedTemplate = first ?? OPENFREEMAP_FALLBACK_PBF_TEMPLATE;
        return resolvedTemplate;
      })
      .catch(() => {
        templatePromise = null;
        return OPENFREEMAP_FALLBACK_PBF_TEMPLATE;
      });
    return templatePromise;
  };

  const stampZ4IntoGlobal = (x: number, y: number, tile: DecodedOceanTile): boolean => {
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x >= 16 || y < 0 || y >= 16) return false;
    // At z = 4 (16 tiles/axis) on a 512x512 global grid, each z = 4 tile is 32x32 texels (4x4 z=6 sub-blocks).
    const occupancy = ensureGlobalOccupancy();
    const size = COASTLINE_SDF_TEXTURE_SIZE;
    const blockPx = size / 16; // 32
    rasterizeOceanTileInto(tile, z4StampScratch, blockPx, 0, 0, blockPx);
    const dstX = x * blockPx;
    const dstY = y * blockPx;
    let changed = false;
    for (let row = 0; row < blockPx; row++) {
      const gy = dstY + row;
      const z6y = gy >>> 3;
      const fodiY = gy >>> 1;
      const gRow = gy * size;
      const tRow = row * blockPx;
      for (let col = 0; col < blockPx; col++) {
        const gx = dstX + col;
        const z6x = gx >>> 3;
        if (globalZ6Stamped[z6y * 64 + z6x]) continue;
        if (globalFodiStamped[fodiY * 256 + (gx >>> 1)]) continue;
        if (occupancy[gRow + gx] !== z4StampScratch[tRow + col]) {
          occupancy[gRow + gx] = z4StampScratch[tRow + col];
          changed = true;
        }
      }
    }
    if (changed) {
      globalDirty = true;
      globalRevision += 1;
      revision += 1;
    }
    return changed;
  };

  const stampZ6IntoGlobal = (x: number, y: number, tile: DecodedOceanTile): boolean => {
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x >= 64 || y < 0 || y >= 64) return false;
    // At z = 6 (64 tiles/axis) on a 512x512 global grid, each z = 6 tile is exactly 8x8 texels.
    const occupancy = ensureGlobalOccupancy();
    const size = COASTLINE_SDF_TEXTURE_SIZE;
    const blockPx = size / 64; // 8
    rasterizeOceanTileInto(tile, z6StampScratch, blockPx, 0, 0, blockPx);
    const dstX = x * blockPx;
    const dstY = y * blockPx;
    globalZ6Stamped[y * 64 + x] = 1;
    let changed = false;
    for (let row = 0; row < blockPx; row++) {
      const gRow = (dstY + row) * size + dstX;
      const tRow = row * blockPx;
      for (let col = 0; col < blockPx; col++) {
        if (occupancy[gRow + col] !== z6StampScratch[tRow + col]) {
          occupancy[gRow + col] = z6StampScratch[tRow + col];
          changed = true;
        }
      }
    }
    if (changed) {
      globalDirty = true;
      globalRevision += 1;
      revision += 1;
    }
    return changed;
  };

  const rebuildDetailDepth = (win: CoastlineDetailWindow): boolean => {
    const tilesPerAxis = win.tiles;
    const slotPx = OCEAN_DATA_BATHY_TILE_SIZE; // 64
    const n = 2 ** win.zoom;
    let anyLoaded = false;

    for (let dy = 0; dy < tilesPerAxis; dy++) {
      const ty = win.y0 + dy;
      for (let dx = 0; dx < tilesPerAxis; dx++) {
        const tx = (win.x0 + dx) % n;
        const covering = findLoadedBathyCovering(win.zoom, tx, ty);
        if (covering) {
          anyLoaded = true;
          blitBathymetrySlot(
            covering.tile,
            covering.zoom,
            covering.x,
            covering.y,
            detailDepthGrid,
            COASTLINE_DEPTH_TEXTURE_SIZE,
            dx * slotPx,
            dy * slotPx,
            slotPx,
            win.zoom,
            tx,
            ty,
          );
          for (let row = 0; row < slotPx; row++) {
            const start = (dy * slotPx + row) * COASTLINE_DEPTH_TEXTURE_SIZE + dx * slotPx;
            detailDepthValidGrid.fill(255, start, start + slotPx);
          }
        } else {
          // Mark unloaded slot invalid (validMask = 0) so neither shader nor CPU
          // tile classification mistakes pending slots for 0 m shallow water.
          for (let row = 0; row < slotPx; row++) {
            const start = (dy * slotPx + row) * COASTLINE_DEPTH_TEXTURE_SIZE + dx * slotPx;
            detailDepthGrid.fill(0, start, start + slotPx);
            detailDepthValidGrid.fill(0, start, start + slotPx);
          }
        }
      }
    }

    // Build 16x16 block summary for O(blocks) sampleMinDepthMeters queries.
    if (anyLoaded) {
      const size = COASTLINE_DEPTH_TEXTURE_SIZE;
      for (let by = 0; by < DEPTH_BLOCK_COLS; by++) {
        const py0 = by << 4;
        for (let bx = 0; bx < DEPTH_BLOCK_COLS; bx++) {
          const px0 = bx << 4;
          let minC = 255;
          let validCount = 0;
          for (let y = py0; y < py0 + DEPTH_BLOCK_SIZE; y++) {
            const row = y * size + px0;
            for (let x = 0; x < DEPTH_BLOCK_SIZE; x++) {
              if (detailDepthValidGrid[row + x] !== 0) {
                validCount += 1;
                const c = detailDepthGrid[row + x];
                if (c < minC) minC = c;
              }
            }
          }
          const bi = by * DEPTH_BLOCK_COLS + bx;
          detailDepthBlockMin[bi] = minC;
          detailDepthBlockValid[bi] = validCount === 0 ? 0 : validCount === DEPTH_BLOCK_SIZE * DEPTH_BLOCK_SIZE ? 2 : 1;
        }
      }
    }

    pendingDetailDepthRebuild = false;
    const wasValid = detailDepthValid;
    detailDepthValid = anyLoaded;
    if (anyLoaded || wasValid) {
      detailDepthRevision += 1;
      revision += 1;
      return true;
    }
    return false;
  };

  /** Publishes a detail field; a field for a new window brings the depth grid with it. */
  const publishDetailSdf = (win: CoastlineDetailWindow, sdf: CoastlineSdfGrid): void => {
    const moved = detailSdfWindow !== win;
    detailSdf = sdf;
    detailSdfWindow = win;
    detailRevision += 1;
    revision += 1;
    if (moved) rebuildDetailDepth(win);
  };

  /**
   * Rebuilds the detail field for `win`. Returns true when the field was
   * published now, false when a worker job was posted or is still running.
   */
  const rebuildDetailSdf = (win: CoastlineDetailWindow): boolean => {
    const runner = sdfRunnerPort();
    if (runner && sdfJob) {
      // The reply to the job in flight posts this rebuild.
      pendingDetailSdfRebuild = true;
      return false;
    }
    pendingDetailSdfRebuild = false;
    const occupancy = detailPaddedOccupancy ?? new Uint8Array(DETAIL_PADDED_SIZE * DETAIL_PADDED_SIZE);
    detailPaddedOccupancy = occupancy;
    populateDetailOccupancy(win, occupancy);
    const job: CoastlineSdfJob = {
      occupancy,
      fullWidth: DETAIL_PADDED_SIZE,
      fullHeight: DETAIL_PADDED_SIZE,
      padX: COASTLINE_SDF_MAX_TEXELS,
      padY: COASTLINE_SDF_MAX_TEXELS,
      outWidth: COASTLINE_SDF_TEXTURE_SIZE,
      outHeight: COASTLINE_SDF_TEXTURE_SIZE,
      wrapX: false,
    };
    if (runner) {
      detailPaddedOccupancy = null;
      postSdfJob(runner, "detail", win, job);
      // A post that failed fell back to this thread and flagged the rebuild again.
      return false;
    }
    publishDetailSdf(win, computeCoastlineSdfCropped(
      job.occupancy, job.fullWidth, job.fullHeight, job.padX, job.padY, job.outWidth, job.outHeight, job.wrapX,
    ));
    return true;
  };

  const handleSdfResult = (id: number, result: CoastlineSdfJobResult): void => {
    const job = sdfJob;
    if (!job || job.id !== id) return;
    sdfJob = null;
    if (disposed) return;
    let changed = false;
    if (job.target === "global") {
      if (result.occupancy.length === COASTLINE_SDF_TEXTURE_SIZE * COASTLINE_SDF_TEXTURE_SIZE) spareGlobalOccupancy = result.occupancy;
      globalSdf = result.grid;
      globalRevision += 1;
      revision += 1;
      changed = true;
    } else {
      if (result.occupancy.length === DETAIL_PADDED_SIZE * DETAIL_PADDED_SIZE) detailPaddedOccupancy ??= result.occupancy;
      // A window that closed while the job ran (orbit, inland) has nothing to show.
      if (activeWindow && job.window) {
        publishDetailSdf(job.window, result.grid);
        changed = true;
      }
    }
    // Start what became due while this job ran.
    if (activeWindow && pendingDetailSdfRebuild) rebuildDetailSdf(activeWindow);
    else if (globalDirty && globalSdf) ensureGlobal();
    if (changed) options.onChange?.();
  };

  /** Stops using the runner; the lost job is redone on this thread. */
  const failSdfRunner = (): void => {
    sdfRunnerFailed = true;
    const runner = sdfRunner;
    sdfRunner = null;
    const job = sdfJob;
    sdfJob = null;
    try {
      runner?.dispose();
    } catch {
      // Ignore host worker teardown errors.
    }
    if (!job || disposed) return;
    if (job.target === "global") {
      globalDirty = true;
      // Readers uploaded the old field at the current revision; make them read again.
      globalRevision += 1;
      revision += 1;
    }
    scheduleDetailFlush(job.target === "detail" && activeWindow !== null, false, true);
  };

  const populateDetailOccupancy = (win: CoastlineDetailWindow, detailPaddedOccupancy: Uint8Array): void => {
    const globalOcc = ensureGlobalOccupancy();
    const pad = COASTLINE_SDF_MAX_TEXELS;
    const fullSize = DETAIL_PADDED_SIZE;
    const tilesPerAxis = win.tiles;
    const tilePx = tilePxPerSlot; // 128
    const n = 2 ** win.zoom;

    // 1. Populate the 4x4 interior tiles directly into [pad..pad+512) x [pad..pad+512).
    for (let dy = 0; dy < tilesPerAxis; dy++) {
      const ty = win.y0 + dy;
      for (let dx = 0; dx < tilesPerAxis; dx++) {
        const tx = (win.x0 + dx) % n;
        populateTileOccupancy(
          globalOcc,
          detailPaddedOccupancy,
          fullSize,
          pad + dx * tilePx,
          pad + dy * tilePx,
          tilePx,
          win.zoom,
          tx,
          ty,
        );
      }
    }

    // 2. Populate the 64-texel halo around all 4 edges & corners from adjacent tiles
    //    so coastlines within 64 texels outside the 4x4 window propagate smoothly inside.
    for (let dy = -1; dy <= tilesPerAxis; dy++) {
      const dstYRaw = pad + dy * tilePx;
      const copyY0 = Math.max(0, dstYRaw);
      const copyY1 = Math.min(fullSize, dstYRaw + tilePx);
      if (copyY0 >= copyY1) continue;
      const rawTy = win.y0 + dy;
      const clampPolarNorth = rawTy < 0;
      const clampPolarSouth = rawTy >= n;
      const ty = Math.max(0, Math.min(n - 1, rawTy));
      for (let dx = -1; dx <= tilesPerAxis; dx++) {
        if (dx >= 0 && dx < tilesPerAxis && dy >= 0 && dy < tilesPerAxis) continue;
        const dstXRaw = pad + dx * tilePx;
        const copyX0 = Math.max(0, dstXRaw);
        const copyX1 = Math.min(fullSize, dstXRaw + tilePx);
        if (copyX0 >= copyX1) continue;
        const tx = ((win.x0 + dx) % n + n) % n;
        populateTileOccupancy(globalOcc, haloTileScratch, tilePx, 0, 0, tilePx, win.zoom, tx, ty);
        const srcX0 = copyX0 - dstXRaw;
        const srcY0 = copyY0 - dstYRaw;
        const spanX = copyX1 - copyX0;
        const spanY = copyY1 - copyY0;
        for (let r = 0; r < spanY; r++) {
          const srcRow = clampPolarNorth ? 0 : clampPolarSouth ? tilePx - 1 : srcY0 + r;
          const srcOff = srcRow * tilePx + srcX0;
          const dstOff = (copyY0 + r) * fullSize + copyX0;
          detailPaddedOccupancy.set(haloTileScratch.subarray(srcOff, srcOff + spanX), dstOff);
        }
      }
    }
  };

  /** Executes any coalesced detail SDF / depth rebuilds immediately (sync on read, or microtask batch). */
  const flushPendingDetail = (notify: boolean): void => {
    if (disposed) {
      pendingDetailSdfRebuild = false;
      pendingDetailDepthRebuild = false;
      pendingChangeNotify = false;
      return;
    }
    let changed = pendingChangeNotify;
    if (activeWindow && pendingDetailSdfRebuild) {
      if (rebuildDetailSdf(activeWindow)) changed = true;
    } else {
      pendingDetailSdfRebuild = false;
    }
    // The depth grid follows the published field's window.
    if (activeWindow && detailSdfWindow && pendingDetailDepthRebuild) {
      if (rebuildDetailDepth(detailSdfWindow)) changed = true;
    } else {
      pendingDetailDepthRebuild = false;
    }
    if (notify) {
      pendingChangeNotify = false;
      if (changed) options.onChange?.();
    } else if (changed) {
      pendingChangeNotify = true;
    }
  };

  const scheduleDetailFlush = (sdfDirty: boolean, depthDirty: boolean, notifyChanged: boolean): void => {
    if (sdfDirty) pendingDetailSdfRebuild = true;
    if (depthDirty) pendingDetailDepthRebuild = true;
    if (notifyChanged) pendingChangeNotify = true;
    if (flushScheduled || disposed) return;
    flushScheduled = true;
    scheduleMicrotask(() => {
      flushScheduled = false;
      flushPendingDetail(true);
    });
  };

  const armRetryTimer = (earliestRetryAt: number, now: number): void => {
    if (!Number.isFinite(earliestRetryAt) || disposed || paused || offline) {
      clearRetryTimer();
      return;
    }
    if (retryTimer !== null && retryTimerAt === earliestRetryAt) return;
    clearRetryTimer();
    retryTimerAt = earliestRetryAt;
    const delayMs = Math.max(1, Math.ceil(earliestRetryAt - now));
    retryTimer = setTimeout(() => {
      retryTimer = null;
      retryTimerAt = Infinity;
      fetchesSettledForWindow = false;
      if (disposed || paused || !lastView) return;
      scheduleWindowFetches(lastView.latDeg, lastView.lonDeg, lastView.altMeters, lastView.bufferMeters);
    }, delayMs);
  };

  const windowTouchesTile = (win: CoastlineDetailWindow, zoom: number, x: number, y: number): boolean => {
    const n = 2 ** win.zoom;
    const shift = win.zoom - zoom;
    if (shift < 0) return false;
    for (let dy = -1; dy <= win.tiles; dy++) {
      const wy = Math.max(0, Math.min(n - 1, win.y0 + dy));
      if ((wy >>> shift) !== y) continue;
      for (let dx = -1; dx <= win.tiles; dx++) {
        const wx = ((win.x0 + dx) % n + n) % n;
        if ((wx >>> shift) === x) return true;
      }
    }
    return false;
  };

  const windowInteriorTouchesTile = (win: CoastlineDetailWindow, zoom: number, x: number, y: number): boolean => {
    const n = 2 ** win.zoom;
    const shift = win.zoom - zoom;
    if (shift < 0) return false;
    for (let dy = 0; dy < win.tiles; dy++) {
      const wy = win.y0 + dy;
      if ((wy >>> shift) !== y) continue;
      for (let dx = 0; dx < win.tiles; dx++) {
        const wx = (win.x0 + dx) % n;
        if ((wx >>> shift) === x) return true;
      }
    }
    return false;
  };

  /** Loads `index.bin` (`FODI`) when `oceanDataBaseUrl` is configured. */
  const ensureOceanDataIndex = (): void => {
    if (!oceanDataBaseUrl || !fetchFn || disposed || paused || offline) return;
    if (oceanDataMode !== "uninitialized") return;
    oceanDataMode = "loading-index";
    fetchesSettledForWindow = false;
    const token = Symbol("fodi");
    activeIndexToken = token;
    const ac = createAbortHandle();
    indexAbort = ac;
    const init: { mode: string; signal?: unknown } = { mode: "cors" };
    if (ac) init.signal = ac.signal;
    void fetchFn(`${oceanDataBaseUrl}/index.bin`, init)
      .then(async res => {
        if (!res.ok) throw new HttpStatusError(res.status);
        const buf = new Uint8Array(await res.arrayBuffer());
        if (disposed || paused || activeIndexToken !== token) return null;
        options.onDownloadBytes?.(buf.byteLength);
        return decodeOceanDataIndex(buf);
      })
      .then(idx => {
        if (activeIndexToken !== token) return;
        activeIndexToken = null;
        indexAbort = null;
        if (disposed || paused) return;
        fetchesSettledForWindow = false;
        lastInlandKey = "";
        if (!idx) {
          oceanDataMode = "fallback";
        } else {
          oceanIndex = idx;
          oceanDataMode = "active";
          const changed = stampFodiIntoGlobal(idx);
          if (activeWindow) {
            scheduleDetailFlush(true, false, changed || true);
          } else if (changed) {
            scheduleDetailFlush(false, false, true);
          }
        }
        if (lastView) {
          scheduleWindowFetches(lastView.latDeg, lastView.lonDeg, lastView.altMeters, lastView.bufferMeters);
        }
      })
      .catch(() => {
        if (activeIndexToken !== token) return;
        activeIndexToken = null;
        indexAbort = null;
        if (disposed || paused) return;
        fetchesSettledForWindow = false;
        oceanDataMode = "fallback";
        if (lastView) {
          scheduleWindowFetches(lastView.latDeg, lastView.lonDeg, lastView.altMeters, lastView.bufferMeters);
        }
      });
  };

  /** Requests a 4x4 `FODC` coastline supertile (`coast/z{z}/{sx}/{sy}.fodc`). */
  const requestCoastSupertile = (zoom: CoastlineDetailTier, sx: number, sy: number, now: number): number => {
    if (disposed || paused || offline || !fetchFn || !oceanDataBaseUrl) return Infinity;
    const span = OCEAN_DATA_SUPERTILE_SPAN;
    const baseX = sx * span;
    const baseY = sy * span;

    // Consult FODI index first: skip HTTP completely ONLY for strictly homogeneous pure inland or pure ocean supertiles.
    if (oceanIndex) {
      const n = 2 ** zoom;
      const range = queryOceanIndexRange(oceanIndex, baseX / n, (baseX + span) / n, baseY / n, (baseY + span) / n);
      const isPureInland = range.hasInland && !range.hasCoastal && !range.hasDeepOcean && !range.hasShallowOcean;
      const isPureOcean = (range.hasDeepOcean || range.hasShallowOcean) && !range.hasInland && !range.hasCoastal;
      if (isPureInland || isPureOcean) {
        const synthetic = isPureInland ? PURE_LAND_TILE : PURE_OCEAN_TILE;
        let changed = false;
        let touchesWindow = false;
        for (let dy = 0; dy < span; dy++) {
          for (let dx = 0; dx < span; dx++) {
            const tx = baseX + dx;
            const ty = baseY + dy;
            const tKey = `${zoom}/${tx}/${ty}`;
            if (!tileCache.has(tKey)) {
              putCached(tKey, synthetic);
              if (zoom === 4 && stampZ4IntoGlobal(tx, ty, synthetic)) changed = true;
              if (zoom === 6 && stampZ6IntoGlobal(tx, ty, synthetic)) changed = true;
              if (activeWindow && !touchesWindow && windowTouchesTile(activeWindow, zoom, tx, ty)) {
                touchesWindow = true;
              }
            }
          }
        }
        if (activeWindow && (changed || touchesWindow)) {
          scheduleDetailFlush(true, false, true);
        } else if (changed) {
          scheduleDetailFlush(false, false, true);
        }
        return Infinity;
      }
    }

    const reqKey = `fodc:${zoom}/${sx}/${sy}`;
    if (pending.has(reqKey)) return Infinity;
    const failed = failures.get(reqKey);
    if (failed && now < failed.retryAt) return failed.retryAt;
    if (pending.size >= maxInFlight) return Infinity;

    const token = Symbol(reqKey);
    pending.set(reqKey, token);
    const ac = createAbortHandle();
    if (ac) inFlightControllers.set(reqKey, ac);

    const url = `${oceanDataBaseUrl}/coast/z${zoom}/${sx}/${sy}.fodc`;
    const init: { mode: string; signal?: unknown } = { mode: "cors" };
    if (ac) init.signal = ac.signal;

    void fetchFn(url, init)
      .then(async res => {
        if (!res.ok) throw new HttpStatusError(res.status);
        const buf = new Uint8Array(await res.arrayBuffer());
        if (disposed || paused || pending.get(reqKey) !== token) return null;
        options.onDownloadBytes?.(buf.byteLength);
        const decoded = decodeCoastlineSupertile(buf);
        if (
          !decoded
          || decoded.zoom !== zoom
          || decoded.sx !== sx
          || decoded.sy !== sy
          || decoded.span !== OCEAN_DATA_SUPERTILE_SPAN
        ) {
          throw new Error("Invalid FODC payload");
        }
        return decoded;
      })
      .then(st => {
        if (pending.get(reqKey) !== token) return;
        pending.delete(reqKey);
        inFlightControllers.delete(reqKey);
        fetchesSettledForWindow = false;
        if (disposed || !st) return;
        failures.delete(reqKey);
        let changed = false;
        let touchesWindow = false;
        for (let dy = 0; dy < st.span; dy++) {
          for (let dx = 0; dx < st.span; dx++) {
            const tx = st.sx * st.span + dx;
            const ty = st.sy * st.span + dy;
            const raw = st.tiles[dy * st.span + dx];
            const stored = raw.kind === "ocean" ? PURE_OCEAN_TILE : raw.kind === "land" ? PURE_LAND_TILE : raw;
            putCached(`${st.zoom}/${tx}/${ty}`, stored);
            if (st.zoom === 4 && stampZ4IntoGlobal(tx, ty, stored)) changed = true;
            if (st.zoom === 6 && stampZ6IntoGlobal(tx, ty, stored)) changed = true;
            if (activeWindow && !touchesWindow && windowTouchesTile(activeWindow, st.zoom, tx, ty)) {
              touchesWindow = true;
            }
          }
        }
        if (activeWindow && touchesWindow) {
          scheduleDetailFlush(true, false, true);
        } else if (changed) {
          scheduleDetailFlush(false, false, true);
        }
        if (lastView && !paused) {
          scheduleWindowFetches(lastView.latDeg, lastView.lonDeg, lastView.altMeters, lastView.bufferMeters);
        }
      })
      .catch((err: unknown) => {
        if (pending.get(reqKey) !== token) return;
        pending.delete(reqKey);
        inFlightControllers.delete(reqKey);
        fetchesSettledForWindow = false;
        if (disposed || paused) return;
        const prev = failures.get(reqKey);
        const attempts = (prev?.attempts ?? 0) + 1;
        const isNotFound = err instanceof HttpStatusError && err.status === 404;
        const delay = isNotFound
          ? RETRY_MAX_MS * 10
          : Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (attempts - 1));
        failures.set(reqKey, { attempts, retryAt: nowMs() + delay });
        if (lastView) {
          scheduleWindowFetches(lastView.latDeg, lastView.lonDeg, lastView.altMeters, lastView.bufferMeters);
        }
      });
    return Infinity;
  };

  /** Requests a 4x4 `FODB` bathymetry supertile (`bathy/z{z}/{sx}/{sy}.fodb`). */
  const requestBathySupertile = (zoom: CoastlineBathyTier, sx: number, sy: number, now: number): number => {
    if (disposed || paused || offline || !fetchFn || !oceanDataBaseUrl) return Infinity;
    const span = OCEAN_DATA_SUPERTILE_SPAN;
    const baseX = sx * span;
    const baseY = sy * span;

    // Consult FODI index: skip HTTP completely ONLY for strictly homogeneous pure inland or pure deep-ocean supertiles.
    if (oceanIndex) {
      const n = 2 ** zoom;
      const range = queryOceanIndexRange(oceanIndex, baseX / n, (baseX + span) / n, baseY / n, (baseY + span) / n);
      const isPureInland = range.hasInland && !range.hasCoastal && !range.hasShallowOcean && !range.hasDeepOcean;
      const isPureAbyssal = range.hasDeepOcean && !range.hasInland && !range.hasCoastal && !range.hasShallowOcean;
      if (isPureInland || isPureAbyssal) {
        const synthetic = isPureInland ? UNIFORM_LAND_BATHY : UNIFORM_ABYSSAL_BATHY;
        let touchesWindow = false;
        for (let dy = 0; dy < span; dy++) {
          for (let dx = 0; dx < span; dx++) {
            const tx = baseX + dx;
            const ty = baseY + dy;
            const bKey = `${zoom}/${tx}/${ty}`;
            if (!bathyCache.has(bKey)) {
              putCachedBathy(bKey, synthetic);
              if (activeWindow && !touchesWindow && windowInteriorTouchesTile(activeWindow, zoom, tx, ty)) {
                touchesWindow = true;
              }
            }
          }
        }
        if (touchesWindow && activeWindow) {
          scheduleDetailFlush(false, true, false);
        }
        return Infinity;
      }
    }

    const reqKey = `fodb:${zoom}/${sx}/${sy}`;
    if (pending.has(reqKey)) return Infinity;
    const failed = failures.get(reqKey);
    if (failed && now < failed.retryAt) return failed.retryAt;
    if (pending.size >= maxInFlight) return Infinity;

    const token = Symbol(reqKey);
    pending.set(reqKey, token);
    const ac = createAbortHandle();
    if (ac) inFlightControllers.set(reqKey, ac);

    const url = `${oceanDataBaseUrl}/bathy/z${zoom}/${sx}/${sy}.fodb`;
    const init: { mode: string; signal?: unknown } = { mode: "cors" };
    if (ac) init.signal = ac.signal;

    void fetchFn(url, init)
      .then(async res => {
        if (!res.ok) throw new HttpStatusError(res.status);
        const buf = new Uint8Array(await res.arrayBuffer());
        if (disposed || paused || pending.get(reqKey) !== token) return null;
        options.onDownloadBytes?.(buf.byteLength);
        const decoded = decodeBathymetrySupertile(buf);
        if (
          !decoded
          || decoded.zoom !== zoom
          || decoded.sx !== sx
          || decoded.sy !== sy
          || decoded.span !== OCEAN_DATA_SUPERTILE_SPAN
          || decoded.tileSize !== OCEAN_DATA_BATHY_TILE_SIZE
        ) {
          throw new Error("Invalid FODB payload");
        }
        return decoded;
      })
      .then(st => {
        if (pending.get(reqKey) !== token) return;
        pending.delete(reqKey);
        inFlightControllers.delete(reqKey);
        fetchesSettledForWindow = false;
        if (disposed || !st) return;
        failures.delete(reqKey);
        let touchesWindow = false;
        for (let dy = 0; dy < st.span; dy++) {
          for (let dx = 0; dx < st.span; dx++) {
            const tx = st.sx * st.span + dx;
            const ty = st.sy * st.span + dy;
            putCachedBathy(`${st.zoom}/${tx}/${ty}`, st.tiles[dy * st.span + dx]);
            if (activeWindow && !touchesWindow && windowInteriorTouchesTile(activeWindow, st.zoom, tx, ty)) {
              touchesWindow = true;
            }
          }
        }
        if (activeWindow && touchesWindow) {
          scheduleDetailFlush(false, true, false);
        }
        if (lastView && !paused) {
          scheduleWindowFetches(lastView.latDeg, lastView.lonDeg, lastView.altMeters, lastView.bufferMeters);
        }
      })
      .catch((err: unknown) => {
        if (pending.get(reqKey) !== token) return;
        pending.delete(reqKey);
        inFlightControllers.delete(reqKey);
        fetchesSettledForWindow = false;
        if (disposed || paused) return;
        const prev = failures.get(reqKey);
        const attempts = (prev?.attempts ?? 0) + 1;
        const isNotFound = err instanceof HttpStatusError && err.status === 404;
        const delay = isNotFound
          ? RETRY_MAX_MS * 10
          : Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (attempts - 1));
        failures.set(reqKey, { attempts, retryAt: nowMs() + delay });
        if (lastView) {
          scheduleWindowFetches(lastView.latDeg, lastView.lonDeg, lastView.altMeters, lastView.bufferMeters);
        }
      });
    return Infinity;
  };

  /**
   * Attempts to start a single OpenFreeMap MVT tile fetch (fallback mode).
   * Returns the tile's retry timestamp when skipped due to backoff, or Infinity.
   */
  const requestMvtTile = (zoom: CoastlineDetailTier, x: number, y: number, now: number): number => {
    if (disposed || paused || offline || !fetchFn) return Infinity;
    const key = `${zoom}/${x}/${y}`;
    if (tileCache.has(key) || pending.has(key)) return Infinity;
    const failed = failures.get(key);
    if (failed && now < failed.retryAt) return failed.retryAt;
    if (pending.size >= maxInFlight) return Infinity;

    const token = Symbol(key);
    pending.set(key, token);
    const ac = createAbortHandle();
    if (ac) inFlightControllers.set(key, ac);

    void resolveTileUrlTemplate()
      .then(async template => {
        if (disposed || paused || pending.get(key) !== token) return null;
        const url = template
          .replace("{z}", String(zoom))
          .replace("{x}", String(x))
          .replace("{y}", String(y));
        const init: { mode: string; signal?: unknown } = { mode: "cors" };
        if (ac) init.signal = ac.signal;
        const res = await fetchFn(url, init);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = new Uint8Array(await res.arrayBuffer());
        if (disposed || paused || pending.get(key) !== token) return null;
        options.onDownloadBytes?.(buf.byteLength);
        return decodeMvtOceanTile(buf);
      })
      .then(decoded => {
        if (pending.get(key) !== token) return;
        pending.delete(key);
        inFlightControllers.delete(key);
        fetchesSettledForWindow = false;
        if (disposed || !decoded) return;
        failures.delete(key);
        const stored = decoded.kind === "ocean"
          ? PURE_OCEAN_TILE
          : decoded.kind === "land"
            ? PURE_LAND_TILE
            : decoded;
        putCached(key, stored);
        let changed = false;
        if (zoom === 4 && stampZ4IntoGlobal(x, y, stored)) changed = true;
        if (zoom === 6 && stampZ6IntoGlobal(x, y, stored)) changed = true;
        if (activeWindow && windowTouchesTile(activeWindow, zoom, x, y)) {
          scheduleDetailFlush(true, false, true);
        } else if (changed) {
          scheduleDetailFlush(false, false, true);
        }
        if (lastView && !paused) {
          scheduleWindowFetches(lastView.latDeg, lastView.lonDeg, lastView.altMeters, lastView.bufferMeters);
        }
      })
      .catch(() => {
        if (pending.get(key) !== token) return;
        pending.delete(key);
        inFlightControllers.delete(key);
        fetchesSettledForWindow = false;
        if (disposed || paused) return;
        const prev = failures.get(key);
        const attempts = (prev?.attempts ?? 0) + 1;
        const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (attempts - 1));
        failures.set(key, { attempts, retryAt: nowMs() + delay });
        if (lastView) {
          scheduleWindowFetches(lastView.latDeg, lastView.lonDeg, lastView.altMeters, lastView.bufferMeters);
        }
      });
    return Infinity;
  };

  const scheduleWindowFetches = (
    latDeg: number,
    lonDeg: number,
    altMeters: number,
    bufferMeters: number,
  ): void => {
    if (disposed || paused || offline || !activeWindow) {
      clearRetryTimer();
      return;
    }
    if (oceanDataMode === "uninitialized") {
      ensureOceanDataIndex();
      return;
    }
    if (oceanDataMode === "loading-index") return;

    const { sdf: gSdf } = ensureGlobal();
    const n = 2 ** activeWindow.zoom;
    const winU0 = activeWindow.x0 / n;
    const winU1 = (activeWindow.x0 + activeWindow.tiles) / n;
    const winV0 = activeWindow.y0 / n;
    const winV1 = (activeWindow.y0 + activeWindow.tiles) / n;

    if (oceanIndex) {
      const idxRange = queryOceanIndexRange(oceanIndex, winU0, winU1, winV0, winV1);
      if (idxRange.hasInland && !idxRange.hasCoastal && !idxRange.hasShallowOcean && !idxRange.hasDeepOcean) {
        clearRetryTimer();
        fetchesSettledForWindow = true;
        return;
      }
    } else {
      const globalCheck = sampleSdfRange(gSdf, winU0, winU1, winV0, winV1, true);
      if (globalCheck.maxTexels < -6) {
        clearRetryTimer();
        fetchesSettledForWindow = true;
        return;
      }
    }

    const now = nowMs();
    const targetZoom = activeWindow.zoom;
    let earliestRetryAt = Infinity;
    let allSatisfied = true;

    if (oceanDataMode === "active" && oceanDataBaseUrl) {
      // Clamp requested tiers to the published FODI dataset ceiling (0 = uncapped).
      const coastZoom = oceanIndex
        ? clampTierToMax(targetZoom, oceanIndex.maxCoastZoom, COASTLINE_DETAIL_TIERS)
        : targetZoom;
      const coastShift = targetZoom - coastZoom;

      // 1. Stream 4x4 FODC coastline supertiles for coastZoom (interior first, then halo; deduped by supertile).
      const requestedCoastSt = new Set<string>();
      for (let i = 0; i < COAST_SLOTS.length; i++) {
        if (pending.size >= maxInFlight) { allSatisfied = false; break; }
        const { dx, dy } = COAST_SLOTS[i];
        const tx = ((activeWindow.x0 + dx) % n + n) % n;
        const ty = Math.max(0, Math.min(n - 1, activeWindow.y0 + dy));
        const cx = tx >>> coastShift;
        const cy = ty >>> coastShift;
        if (tileCache.has(`${coastZoom}/${cx}/${cy}`)) continue;
        const sx = cx >>> 2;
        const sy = cy >>> 2;
        const stKey = `${coastZoom}/${sx}/${sy}`;
        if (requestedCoastSt.has(stKey)) continue;
        requestedCoastSt.add(stKey);
        const retryAt = requestCoastSupertile(coastZoom, sx, sy, now);
        if (retryAt < earliestRetryAt) earliestRetryAt = retryAt;
        if (!tileCache.has(`${coastZoom}/${cx}/${cy}`)) allSatisfied = false;
      }

      // 2. Stream 4x4 FODB bathymetry supertiles covering the 4x4 detail interior.
      const rawBathyZoom = selectBathyTierForDetail(targetZoom);
      const bathyZoom = oceanIndex
        ? clampTierToMax(rawBathyZoom, oceanIndex.maxBathyZoom, COASTLINE_BATHY_TIERS)
        : rawBathyZoom;
      const shift = targetZoom - bathyZoom;
      const requestedBathySt = new Set<string>();
      for (let i = 0; i < INTERIOR_SLOTS.length; i++) {
        if (pending.size >= maxInFlight) { allSatisfied = false; break; }
        const { dx, dy } = INTERIOR_SLOTS[i];
        const tx = (activeWindow.x0 + dx) % n;
        const ty = activeWindow.y0 + dy;
        const bx = tx >>> shift;
        const by = ty >>> shift;
        if (bathyCache.has(`${bathyZoom}/${bx}/${by}`)) continue;
        const sx = bx >>> 2;
        const sy = by >>> 2;
        const stKey = `${bathyZoom}/${sx}/${sy}`;
        if (requestedBathySt.has(stKey)) continue;
        requestedBathySt.add(stKey);
        const retryAt = requestBathySupertile(bathyZoom, sx, sy, now);
        if (retryAt < earliestRetryAt) earliestRetryAt = retryAt;
        if (!bathyCache.has(`${bathyZoom}/${bx}/${by}`)) allSatisfied = false;
      }

      armRetryTimer(earliestRetryAt, now);
      if (allSatisfied && pending.size === 0 && !Number.isFinite(earliestRetryAt)) {
        fetchesSettledForWindow = true;
      }
      void latDeg;
      void lonDeg;
      void altMeters;
      void bufferMeters;
      return;
    }

    // OpenFreeMap MVT fallback mode: walk coarse-to-fine through {4, 6, 8, 10, 12}.
    for (let i = 0; i < INTERIOR_SLOTS.length; i++) {
      if (pending.size >= maxInFlight) { allSatisfied = false; break; }
      const { dx, dy } = INTERIOR_SLOTS[i];
      const tx = (activeWindow.x0 + dx) % n;
      const ty = activeWindow.y0 + dy;

      if (targetZoom === 4) {
        const key = `4/${tx}/${ty}`;
        if (!tileCache.has(key)) {
          const retryAt = requestMvtTile(4, tx, ty, now);
          if (retryAt < earliestRetryAt) earliestRetryAt = retryAt;
          allSatisfied = false;
        }
        continue;
      }

      // Pure "land" short-circuits continental interiors at any tier >= 4.
      // Pure "ocean" short-circuits from z >= 8 onward (never at z <= 6, since
      // OpenMapTiles generalizes away small oceanic islands/atolls like Hawaii's
      // smaller islets or Wake/Clipperton at z <= 6).
      const startTierIdx = targetZoom >= 6 ? 1 : 0; // Start at z = 6 for z >= 6 views to save an extra round-trip.
      for (let t = startTierIdx; t < COASTLINE_DETAIL_TIERS.length; t++) {
        const tier = COASTLINE_DETAIL_TIERS[t];
        if (tier > targetZoom) break;
        const shift = targetZoom - tier;
        const ax = tx >>> shift;
        const ay = ty >>> shift;
        const hit = tileCache.get(`${tier}/${ax}/${ay}`);
        if (!hit) {
          const retryAt = requestMvtTile(tier, ax, ay, now);
          if (retryAt < earliestRetryAt) earliestRetryAt = retryAt;
          allSatisfied = false;
          break;
        }
        if (hit.kind === "land" || (hit.kind === "ocean" && tier >= 8)) {
          break;
        }
      }
    }
    armRetryTimer(earliestRetryAt, now);
    if (allSatisfied && pending.size === 0 && !Number.isFinite(earliestRetryAt)) {
      fetchesSettledForWindow = true;
    }
    void latDeg;
    void lonDeg;
    void altMeters;
    void bufferMeters;
  };

  /**
   * Samples the minimum ocean depth (in metres below sea level) across a Mercator
   * rectangle `[u0, u1] x [v0, v1]`, or returns `null` when no bathymetry/index is loaded.
   */
  const sampleMinDepthMeters = (u0: number, u1: number, v0: number, v1: number): number | null => {
    if (detailSdfWindow && detailDepthValid) {
      const n = 2 ** detailSdfWindow.zoom;
      const winSpan = detailSdfWindow.tiles / n;
      const winV0 = detailSdfWindow.y0 / n;
      const winV1 = winV0 + winSpan;
      const winU0 = detailSdfWindow.x0 / n;
      const uSpan = Math.max(0, u1 - u0);
      let relU0 = ((u0 - winU0) % 1 + 1) % 1;
      if (relU0 > 1 - 1e-9) relU0 = 0;
      const relU1 = relU0 + uSpan;
      const overlapsPrimary = relU1 > 0 && relU0 < winSpan;
      const overlapsWrapped = relU1 > 1;
      const overlapsDetail = v1 > winV0 && v0 < winV1 && (overlapsPrimary || overlapsWrapped);
      const fullyInside = v0 >= winV0 && v1 <= winV1 && relU0 >= 0 && relU1 <= winSpan;

      if (overlapsDetail) {
        const size = COASTLINE_DEPTH_TEXTURE_SIZE;
        const dv0 = Math.max(0, v0 - winV0) / winSpan;
        const dv1 = Math.min(winSpan, v1 - winV0) / winSpan;
        const py0 = Math.max(0, Math.floor(dv0 * size - 0.5));
        const py1 = Math.min(size - 1, Math.floor(dv1 * size + 0.5));
        let minCode = 255;
        let allValid = true;
        let anyValid = false;

        const scanRaw = (x0: number, x1: number, y0: number, y1: number): void => {
          for (let y = y0; y <= y1; y++) {
            const row = y * size;
            for (let x = x0; x <= x1; x++) {
              if (detailDepthValidGrid[row + x] === 0) {
                allValid = false;
                continue;
              }
              anyValid = true;
              const c = detailDepthGrid[row + x];
              if (c < minCode) minCode = c;
            }
          }
        };

        const scanSpan = (du0: number, du1: number): void => {
          const px0 = Math.max(0, Math.floor(du0 * size - 0.5));
          const px1 = Math.min(size - 1, Math.floor(du1 * size + 0.5));
          if (px0 > px1 || py0 > py1) return;
          if ((px1 - px0 + 1) >= DEPTH_BLOCK_SIZE && (py1 - py0 + 1) >= DEPTH_BLOCK_SIZE) {
            const bx0 = (px0 + DEPTH_BLOCK_SIZE - 1) >>> 4;
            const bx1 = ((px1 + 1) >>> 4) - 1;
            const by0 = (py0 + DEPTH_BLOCK_SIZE - 1) >>> 4;
            const by1 = ((py1 + 1) >>> 4) - 1;
            if (bx0 <= bx1 && by0 <= by1) {
              for (let by = by0; by <= by1; by++) {
                const bRow = by * DEPTH_BLOCK_COLS;
                for (let bx = bx0; bx <= bx1; bx++) {
                  const vState = detailDepthBlockValid[bRow + bx];
                  if (vState === 0) {
                    allValid = false;
                    continue;
                  }
                  if (vState === 1) allValid = false;
                  anyValid = true;
                  const c = detailDepthBlockMin[bRow + bx];
                  if (c < minCode) minCode = c;
                }
              }
              const midX0 = bx0 << 4;
              const midX1 = ((bx1 + 1) << 4) - 1;
              const midY0 = by0 << 4;
              const midY1 = ((by1 + 1) << 4) - 1;
              if (py0 < midY0) scanRaw(px0, px1, py0, midY0 - 1);
              if (midY1 < py1) scanRaw(px0, px1, midY1 + 1, py1);
              if (px0 < midX0) scanRaw(px0, midX0 - 1, midY0, midY1);
              if (midX1 < px1) scanRaw(midX1 + 1, px1, midY0, midY1);
              return;
            }
          }
          scanRaw(px0, px1, py0, py1);
        };

        if (overlapsPrimary) {
          scanSpan(Math.max(0, relU0) / winSpan, Math.min(winSpan, relU1) / winSpan);
        }
        if (overlapsWrapped) {
          const du1Wrap = Math.min(winSpan, relU1 - 1) / winSpan;
          if (du1Wrap > 0) scanSpan(0, du1Wrap);
        }

        if (fullyInside && allValid && anyValid) return decodeDepthMeters(minCode);
        if (oceanIndex) {
          const idxRange = queryOceanIndexRange(oceanIndex, u0, u1, v0, v1);
          const idxDepth = idxRange.hasCoastal || idxRange.hasInland || idxRange.hasShallowOcean ? 0 : 4_000;
          return anyValid ? Math.min(decodeDepthMeters(minCode), idxDepth) : idxDepth;
        }
        return anyValid ? decodeDepthMeters(minCode) : null;
      }
    }
    if (oceanIndex) {
      const idxRange = queryOceanIndexRange(oceanIndex, u0, u1, v0, v1);
      if (idxRange.hasCoastal || idxRange.hasInland || idxRange.hasShallowOcean) return 0;
      return 4_000;
    }
    return null;
  };

  return {
    updateView(latDeg, lonDeg, altMeters, bufferMeters) {
      if (disposed) return;
      if (!Number.isFinite(latDeg) || !Number.isFinite(lonDeg) || !Number.isFinite(altMeters)) return;
      const safeBuffer = Number.isFinite(bufferMeters) && bufferMeters > 0 ? bufferMeters : 0;
      lastView = { latDeg, lonDeg, altMeters, bufferMeters: safeBuffer };
      if (oceanDataMode === "uninitialized") ensureOceanDataIndex();

      const targetZoom = selectCoastlineDetailZoom(altMeters, latDeg, safeBuffer);
      if (targetZoom === null) {
        clearRetryTimer();
        fetchesSettledForWindow = true;
        if (activeWindow !== null) {
          activeWindow = null;
          detailSdf = null;
          detailSdfWindow = null;
          detailDepthValid = false;
          pendingDetailSdfRebuild = false;
          pendingDetailDepthRebuild = false;
          detailRevision += 1;
          detailDepthRevision += 1;
          revision += 1;
          options.onChange?.();
        }
        return;
      }

      const n = 2 ** targetZoom;
      const tiles = COASTLINE_DETAIL_WINDOW_TILES;
      const fx = (((lonDeg + 180) / 360) * n);
      const fy = latToMercatorV(latDeg) * n;

      // Fast steady-state path: when activeWindow already matches targetZoom and camera
      // stays within the 1.15-tile hysteresis box with settled fetches, skip all work in O(1).
      let needShift = !activeWindow || activeWindow.zoom !== targetZoom;
      if (activeWindow && activeWindow.zoom === targetZoom) {
        const curCenterX = activeWindow.x0 + tiles * 0.5;
        const curCenterY = activeWindow.y0 + tiles * 0.5;
        let dx = ((fx - curCenterX) % n + n) % n;
        if (dx > n * 0.5) dx -= n;
        const dy = Math.abs(fy - curCenterY);
        if (Math.abs(dx) > 1.15 || dy > 1.15) needShift = true;
      }

      if (!needShift && activeWindow && fetchesSettledForWindow && oceanDataMode !== "uninitialized" && oceanDataMode !== "loading-index") {
        return;
      }

      const candX0 = ((Math.floor(fx - tiles * 0.5) % n) + n) % n;
      const candY0 = Math.max(0, Math.min(n - tiles, Math.floor(fy - tiles * 0.5)));
      const inlandKey = `${targetZoom}/${candX0}/${candY0}/${globalRevision}/${oceanIndex ? 1 : 0}`;
      let strictlyInland: boolean;
      if (inlandKey === lastInlandKey) {
        strictlyInland = lastInlandResult;
      } else {
        if (oceanIndex) {
          const r = queryOceanIndexRange(oceanIndex, candX0 / n, (candX0 + tiles) / n, candY0 / n, (candY0 + tiles) / n);
          strictlyInland = r.hasInland && !r.hasCoastal && !r.hasShallowOcean && !r.hasDeepOcean;
        } else {
          const { sdf: gSdf } = ensureGlobal();
          const inlandCheck = sampleSdfRange(gSdf, candX0 / n, (candX0 + tiles) / n, candY0 / n, (candY0 + tiles) / n, true);
          strictlyInland = inlandCheck.maxTexels < -6;
        }
        lastInlandKey = inlandKey;
        lastInlandResult = strictlyInland;
      }

      if (strictlyInland) {
        clearRetryTimer();
        fetchesSettledForWindow = true;
        if (activeWindow !== null) {
          activeWindow = null;
          detailSdf = null;
          detailSdfWindow = null;
          detailDepthValid = false;
          pendingDetailSdfRebuild = false;
          pendingDetailDepthRebuild = false;
          detailRevision += 1;
          detailDepthRevision += 1;
          revision += 1;
          options.onChange?.();
        }
        return;
      }

      if (needShift) {
        activeWindow = {
          zoom: targetZoom,
          x0: candX0,
          y0: candY0,
          tiles,
          metersPerTexelAtEquator: metersPerTexelAtEquator(targetZoom, tiles),
        };
        fetchesSettledForWindow = false;
        // Publishing the field also rebuilds the depth grid for the new window.
        rebuildDetailSdf(activeWindow);
        options.onChange?.();
      }

      if (!fetchesSettledForWindow) {
        scheduleWindowFetches(latDeg, lonDeg, altMeters, safeBuffer);
      }
    },

    classifyMercatorBounds(u0, u1, v0, v1, bufferMeters, minFetchDepthMeters = 0) {
      if (disposed) return "land";
      if (pendingDetailSdfRebuild || pendingDetailDepthRebuild) flushPendingDetail(false);
      const safeBuffer = Number.isFinite(bufferMeters) && bufferMeters > 0 ? bufferMeters : 0;
      const safeMinDepth = Number.isFinite(minFetchDepthMeters) && minFetchDepthMeters > 0 ? minFetchDepthMeters : 0;

      const lat0 = mercatorVToLatRad(v0);
      const lat1 = mercatorVToLatRad(v1);
      const maxAbsLat = Math.max(Math.abs(lat0), Math.abs(lat1));
      const minAbsLat = (lat0 > 0) !== (lat1 > 0) ? 0 : Math.min(Math.abs(lat0), Math.abs(lat1));
      const minCosLat = Math.max(0.05, Math.cos(maxAbsLat));
      const maxCosLat = Math.max(0.05, Math.cos(minAbsLat));

      const maybePromoteShallowOcean = (): CoastlineTileKind => {
        if (safeMinDepth <= 0) return "ocean";
        const minDepth = sampleMinDepthMeters(u0, u1, v0, v1);
        if (minDepth !== null && minDepth < safeMinDepth) return "coastal";
        return "ocean";
      };

      if (detailSdfWindow && detailSdf) {
        const n = 2 ** detailSdfWindow.zoom;
        const winSpan = detailSdfWindow.tiles / n;
        const winV0 = detailSdfWindow.y0 / n;
        const winV1 = winV0 + winSpan;
        const fadeMargin = (COASTLINE_DETAIL_FADE_TEXELS / COASTLINE_SDF_TEXTURE_SIZE) * winSpan;

        const winU0 = detailSdfWindow.x0 / n;
        const uSpan = Math.max(0, u1 - u0);
        let relU0 = ((u0 - winU0) % 1 + 1) % 1;
        if (relU0 > 1 - 1e-9) relU0 = 0;
        let relU1 = relU0 + uSpan;
        if (relU0 > winSpan && relU1 > 1) {
          relU0 -= 1;
          relU1 -= 1;
        }

        const strictlyInsideDetail =
          v0 >= winV0 + fadeMargin
          && v1 <= winV1 - fadeMargin
          && relU0 >= fadeMargin
          && relU1 <= winSpan - fadeMargin;

        if (strictlyInsideDetail) {
          // Fast path: skip global SDF completely when tile is strictly inside detailSdf.
          const du0 = relU0 / winSpan;
          const du1 = relU1 / winSpan;
          const dv0 = (v0 - winV0) / winSpan;
          const dv1 = (v1 - winV0) / winSpan;
          const range = sampleSdfRange(detailSdf, du0, du1, dv0, dv1, false);
          const dMetersEq = detailSdfWindow.metersPerTexelAtEquator;
          const minDistMeters = clampSdfTexels(range.minTexels) * dMetersEq * minCosLat;
          const maxDistMeters = clampSdfTexels(range.maxTexels) * dMetersEq * maxCosLat;
          const safetyMeters = 1.5 * dMetersEq * maxCosLat;
          if (minDistMeters > safeBuffer + safetyMeters) return maybePromoteShallowOcean();
          if (maxDistMeters < -safetyMeters) return "land";
          return "coastal";
        }

        const overlapsPrimary = relU1 > 0 && relU0 < winSpan;
        const overlapsWrapped = relU1 > 1;
        const overlapsDetail = v1 > winV0 && v0 < winV1 && (overlapsPrimary || overlapsWrapped);

        if (overlapsDetail) {
          const { sdf: gSdf } = ensureGlobal();
          const gRange = sampleSdfRange(gSdf, u0, u1, v0, v1, true);
          const gMetersEq = EARTH_CIRCUMFERENCE_METERS / COASTLINE_SDF_TEXTURE_SIZE;
          const gMinMeters = clampSdfTexels(gRange.minTexels) * gMetersEq * minCosLat;
          const gMaxMeters = clampSdfTexels(gRange.maxTexels) * gMetersEq * maxCosLat;
          const gSafety = 1.5 * gMetersEq * maxCosLat;

          const dv0 = Math.max(0, v0 - winV0) / winSpan;
          const dv1 = Math.min(winSpan, v1 - winV0) / winSpan;
          let dMinTexels = Infinity;
          let dMaxTexels = -Infinity;
          if (overlapsPrimary) {
            const du0 = Math.max(0, relU0) / winSpan;
            const du1 = Math.min(winSpan, relU1) / winSpan;
            const r1 = sampleSdfRange(detailSdf, du0, du1, dv0, dv1, false);
            if (r1.minTexels < dMinTexels) dMinTexels = r1.minTexels;
            if (r1.maxTexels > dMaxTexels) dMaxTexels = r1.maxTexels;
          }
          if (overlapsWrapped) {
            const du1Wrap = Math.min(winSpan, relU1 - 1) / winSpan;
            if (du1Wrap > 0) {
              const r2 = sampleSdfRange(detailSdf, 0, du1Wrap, dv0, dv1, false);
              if (r2.minTexels < dMinTexels) dMinTexels = r2.minTexels;
              if (r2.maxTexels > dMaxTexels) dMaxTexels = r2.maxTexels;
            }
          }
          const dMetersEq = detailSdfWindow.metersPerTexelAtEquator;
          const dMinMeters = clampSdfTexels(dMinTexels) * dMetersEq * minCosLat;
          const dMaxMeters = clampSdfTexels(dMaxTexels) * dMetersEq * maxCosLat;
          const dSafety = 1.5 * dMetersEq * maxCosLat;
          if (gMinMeters > safeBuffer + gSafety && dMinMeters > safeBuffer + dSafety) return maybePromoteShallowOcean();
          if (gMaxMeters < -gSafety && dMaxMeters < -dSafety) return "land";
          return "coastal";
        }
      }

      const { sdf: gSdf } = ensureGlobal();
      const gRange = sampleSdfRange(gSdf, u0, u1, v0, v1, true);
      const gMetersEq = EARTH_CIRCUMFERENCE_METERS / COASTLINE_SDF_TEXTURE_SIZE;
      const gMinMeters = clampSdfTexels(gRange.minTexels) * gMetersEq * minCosLat;
      const gMaxMeters = clampSdfTexels(gRange.maxTexels) * gMetersEq * maxCosLat;
      const gSafety = 1.5 * gMetersEq * maxCosLat;

      if (gMinMeters > safeBuffer + gSafety) return maybePromoteShallowOcean();
      if (gMaxMeters < -gSafety) return "land";
      return "coastal";
    },

    classifyTile(z, x, y, bufferMeters, minFetchDepthMeters = 0) {
      if (disposed) return "land";
      if (pendingDetailSdfRebuild || pendingDetailDepthRebuild) flushPendingDetail(false);
      const safeBuffer = Number.isFinite(bufferMeters) && bufferMeters > 0 ? bufferMeters : 0;
      const safeMinDepth = Number.isFinite(minFetchDepthMeters) && minFetchDepthMeters > 0 ? minFetchDepthMeters : 0;
      if (
        classifyCacheRev !== revision
        || classifyCacheBuffer !== safeBuffer
        || classifyCacheDepth !== safeMinDepth
      ) {
        classifyTileCache.clear();
        classifyCacheRev = revision;
        classifyCacheBuffer = safeBuffer;
        classifyCacheDepth = safeMinDepth;
      }
      const key = `${z}/${x}/${y}`;
      const hit = classifyTileCache.get(key);
      if (hit !== undefined) return hit;
      const n = 2 ** z;
      const result = this.classifyMercatorBounds(x / n, (x + 1) / n, y / n, (y + 1) / n, safeBuffer, safeMinDepth);
      if (classifyTileCache.size >= MAX_CLASSIFY_CACHE_ENTRIES) classifyTileCache.clear();
      classifyTileCache.set(key, result);
      return result;
    },

    isOceanPoint(u, v) {
      if (disposed) return false;
      if (pendingDetailSdfRebuild) flushPendingDetail(false);
      if (detailSdfWindow && detailSdf) {
        const n = 2 ** detailSdfWindow.zoom;
        const winSpan = detailSdfWindow.tiles / n;
        const winV0 = detailSdfWindow.y0 / n;
        const winU0 = detailSdfWindow.x0 / n;
        let relU = ((u - winU0) % 1 + 1) % 1;
        if (relU > 1 - 1e-9) relU = 0;
        const du = relU / winSpan;
        const dv = (v - winV0) / winSpan;
        if (du >= 0 && du <= 1 && dv >= 0 && dv <= 1) {
          return sampleSdfPoint(detailSdf, du, dv, false) > 0;
        }
      }
      const { sdf: gSdf } = ensureGlobal();
      return sampleSdfPoint(gSdf, u, v, true) > 0;
    },

    flattenNegativeHeights(heights, z, x, y, size, allocCopy) {
      if (disposed) return null;
      if (pendingDetailSdfRebuild) flushPendingDetail(false);
      const invN = 1 / (2 ** z);
      const u0 = x * invN;
      const u1 = (x + 1) * invN;
      const v0 = y * invN;
      const v1 = (y + 1) * invN;

      let useDetail = false;
      let overlapsDetail = false;
      let winSpan = 0;
      let winV0 = 0;
      let relU0 = 0;
      let relU1 = 0;
      if (detailSdfWindow && detailSdf) {
        const wn = 2 ** detailSdfWindow.zoom;
        winSpan = detailSdfWindow.tiles / wn;
        winV0 = detailSdfWindow.y0 / wn;
        const winU0 = detailSdfWindow.x0 / wn;
        relU0 = ((u0 - winU0) % 1 + 1) % 1;
        if (relU0 > 1 - 1e-9) relU0 = 0;
        relU1 = relU0 + (u1 - u0);
        if (v0 >= winV0 && v1 <= winV0 + winSpan && relU0 >= 0 && relU1 <= winSpan) {
          useDetail = true;
          overlapsDetail = true;
        } else if (v1 > winV0 && v0 < winV0 + winSpan && (relU0 < winSpan || relU1 > 1)) {
          overlapsDetail = true;
        }
      }

      const gSdf = useDetail ? null : ensureGlobal().sdf;
      const cacheMode: 0 | 1 | 2 = useDetail ? 2 : overlapsDetail ? 1 : 0;
      const primarySdf: CoastlineSdfGrid | null = useDetail ? detailSdf! : (!overlapsDetail ? gSdf! : null);
      const gRev = useDetail ? -1 : globalRevision;
      const dRev = overlapsDetail ? detailRevision : -1;
      const cached = flattenHeightsCache.get(heights);
      let curBoxH1 = 0;
      let curBoxH2 = 0;
      let curHasBoxHash = false;
      const curWinZoom = detailSdfWindow ? detailSdfWindow.zoom : -1;
      const curWinX0 = detailSdfWindow ? detailSdfWindow.x0 : -1;
      const curWinY0 = detailSdfWindow ? detailSdfWindow.y0 : -1;
      const curWinTiles = detailSdfWindow ? detailSdfWindow.tiles : -1;
      const computeBoxHash = (): void => {
        if (curHasBoxHash) return;
        let h: [number, number] | null = null;
        if (primarySdf) {
          h = useDetail
            ? hashSdfSubBox(primarySdf, relU0 / winSpan, relU1 / winSpan, (v0 - winV0) / winSpan, (v1 - winV0) / winSpan, false)
            : hashSdfSubBox(primarySdf, u0, u1, v0, v1, true);
        } else if (cacheMode === 1 && detailSdf && relU1 <= 1) {
          const dU0 = Math.max(0, relU0 / winSpan);
          const dU1 = Math.min(1, relU1 / winSpan);
          const dV0 = Math.max(0, (v0 - winV0) / winSpan);
          const dV1 = Math.min(1, (v1 - winV0) / winSpan);
          if (dU1 >= dU0 && dV1 >= dV0) {
            h = hashSdfSubBox(detailSdf, dU0, dU1, dV0, dV1, false);
          }
        }
        if (h) {
          curBoxH1 = h[0];
          curBoxH2 = h[1];
          curHasBoxHash = true;
        }
      };
      if (
        cached
        && cached.z === z
        && cached.x === x
        && cached.y === y
        && cached.size === size
      ) {
        if (cached.mode === cacheMode) {
          if (primarySdf && cached.sdf === primarySdf) {
            return cached.result;
          }
          if (cached.globalRev === gRev && cached.detailRev === dRev) {
            return cached.result;
          }
          if (primarySdf && cached.hasBoxHash) {
            computeBoxHash();
            if (curHasBoxHash && curBoxH1 === cached.boxH1 && curBoxH2 === cached.boxH2) {
              cached.sdf = primarySdf;
              cached.globalRev = gRev;
              cached.detailRev = dRev;
              return cached.result;
            }
          } else if (
            cacheMode === 1
            && cached.globalRev === gRev
            && cached.hasBoxHash
            && cached.winZoom === curWinZoom
            && cached.winX0 === curWinX0
            && cached.winY0 === curWinY0
            && cached.winTiles === curWinTiles
          ) {
            computeBoxHash();
            if (curHasBoxHash && curBoxH1 === cached.boxH1 && curBoxH2 === cached.boxH2) {
              cached.detailRev = dRev;
              return cached.result;
            }
          }
        }
      }

      // Reuse a scratch copy when a previous cached result exists so unchanged tiles skip Float32Array/SAB allocation.
      const allocWorking = (src: Float32Array): Float32Array => {
        if (cached?.result && cached.result.length === src.length) {
          if (flattenScratch.length !== src.length) flattenScratch = new Float32Array(src.length);
          flattenScratch.set(src);
          return flattenScratch;
        }
        return allocCopy(src);
      };

      const cacheResult = (result: Float32Array | null): Float32Array | null => {
        let finalResult = result;
        if (result && cached?.result && cached.result.length === result.length) {
          let identical = true;
          const prev = cached.result;
          for (let i = 0; i < result.length; i++) {
            if (result[i] !== prev[i]) { identical = false; break; }
          }
          if (identical) {
            finalResult = prev;
          } else if (result === flattenScratch) {
            finalResult = allocCopy(result);
          }
        } else if (result === flattenScratch) {
          finalResult = allocCopy(result);
        }
        computeBoxHash();
        flattenHeightsCache.set(heights, {
          z,
          x,
          y,
          size,
          mode: cacheMode,
          sdf: primarySdf,
          globalRev: gRev,
          detailRev: dRev,
          boxH1: curBoxH1,
          boxH2: curBoxH2,
          hasBoxHash: curHasBoxHash,
          winZoom: curWinZoom,
          winX0: curWinX0,
          winY0: curWinY0,
          winTiles: curWinTiles,
          result: finalResult,
        });
        return finalResult;
      };

      // Fast whole-tile SDF bounding check: skip all per-pixel checks for pure land
      // (e.g. inland depressions) or zero all negatives directly for pure ocean.
      let activeSdf: CoastlineSdfGrid;
      let sdfWrapX: boolean;
      let su0: number;
      let sv0: number;
      let suStep: number;
      let svStep: number;

      if (useDetail) {
        activeSdf = detailSdf!;
        sdfWrapX = false;
        su0 = relU0 / winSpan;
        sv0 = (v0 - winV0) / winSpan;
        suStep = invN / (size * winSpan);
        svStep = invN / (size * winSpan);
        const range = sampleSdfRange(activeSdf, su0, relU1 / winSpan, sv0, (v1 - winV0) / winSpan, false);
        if (range.maxTexels <= 0) return cacheResult(null);
        if (range.minTexels > 0) {
          let out: Float32Array | null = null;
          for (let i = 0; i < heights.length; i++) {
            if (heights[i] < 0) {
              if (!out) out = allocWorking(heights);
              out[i] = 0;
            }
          }
          return cacheResult(out);
        }
      } else if (!overlapsDetail) {
        const range = sampleSdfRange(gSdf!, u0, u1, v0, v1, true);
        if (range.maxTexels <= 0) return cacheResult(null);
        if (range.minTexels > 0) {
          let out: Float32Array | null = null;
          for (let i = 0; i < heights.length; i++) {
            if (heights[i] < 0) {
              if (!out) out = allocWorking(heights);
              out[i] = 0;
            }
          }
          return cacheResult(out);
        }
        activeSdf = gSdf!;
        sdfWrapX = true;
        su0 = u0;
        sv0 = v0;
        suStep = invN / size;
        svStep = invN / size;
      } else {
        // Straddling detail window border (common at orbital zoom): fast whole-tile range check
        // + hoisted affine bilinear sampling with precomputed per-column lookup flags.
        const dSdf = detailSdf!;
        const gRange = sampleSdfRange(gSdf!, u0, u1, v0, v1, true);
        if (gRange.maxTexels <= 0 || gRange.minTexels > 0) {
          // Check overlapping sub-box of detailSdf; if both agree on pure land or pure ocean, skip bilinear loop.
          const ovV0 = Math.max(v0, winV0);
          const ovV1 = Math.min(v1, winV0 + winSpan);
          const ovSu0 = relU0 < winSpan ? relU0 / winSpan : 0;
          const ovSu1 = relU0 < winSpan ? Math.min(1, relU1 / winSpan) : Math.min(1, (relU1 - 1) / winSpan);
          const dRange = sampleSdfRange(dSdf, ovSu0, ovSu1, (ovV0 - winV0) / winSpan, (ovV1 - winV0) / winSpan, false);
          if (gRange.maxTexels <= 0 && dRange.maxTexels <= 0) return cacheResult(null);
          if (gRange.minTexels > 0 && dRange.minTexels > 0) {
            let out: Float32Array | null = null;
            for (let i = 0; i < heights.length; i++) {
              if (heights[i] < 0) {
                if (!out) out = allocWorking(heights);
                out[i] = 0;
              }
            }
            return cacheResult(out);
          }
        }
        const invSize = 1 / size;
        const stepUV = invN * invSize;
        const dW = dSdf.width, dH = dSdf.height, dDist = dSdf.distTexels;
        const dMaxX = dW - 1, dMaxY = dH - 1;
        const gW = gSdf!.width, gH = gSdf!.height, gDist = gSdf!.distTexels;
        const gMaxY = gH - 1;
        const gWMask = (gW & (gW - 1)) === 0 ? gW - 1 : -1;
        const wn = 2 ** detailSdfWindow!.zoom;
        const winU0 = detailSdfWindow!.x0 / wn;
        const winV1 = winV0 + winSpan;
        const invWinSpan = 1 / winSpan;
        const gFxStart = (u0 + 0.5 * stepUV) * gW - 0.5;
        const gFxStep = stepUV * gW;
        const dScaleX = invWinSpan * dW;
        // Precompute per-column detail membership once per tile instead of per pixel.
        if (straddleColInDetail.length < size) {
          straddleColInDetail = new Uint8Array(size);
          straddleColDFx = new Float64Array(size);
        }
        for (let col = 0; col < size; col++) {
          const u = u0 + (col + 0.5) * stepUV;
          let ru = u - winU0;
          ru = ru - Math.floor(ru);
          if (ru <= winSpan) {
            straddleColInDetail[col] = 1;
            straddleColDFx[col] = ru * dScaleX - 0.5;
          } else {
            straddleColInDetail[col] = 0;
          }
        }
        let out: Float32Array | null = null;

        for (let row = 0; row < size; row++) {
          const v = v0 + (row + 0.5) * stepUV;
          const inDetailRow = v >= winV0 && v <= winV1;
          const gFy = v * gH - 0.5;
          const gY0Raw = Math.floor(gFy);
          const gTy = gFy - gY0Raw;
          const gY0 = gY0Raw < 0 ? 0 : gY0Raw > gMaxY ? gMaxY : gY0Raw;
          const gY1 = gY0Raw + 1 < 0 ? 0 : gY0Raw + 1 > gMaxY ? gMaxY : gY0Raw + 1;
          const gR0 = gY0 * gW, gR1 = gY1 * gW;
          const rowOff = row * size;

          if (inDetailRow) {
            const dFy = (v - winV0) * invWinSpan * dH - 0.5;
            const dY0Raw = Math.floor(dFy);
            const dTy = dFy - dY0Raw;
            const dY0 = dY0Raw < 0 ? 0 : dY0Raw > dMaxY ? dMaxY : dY0Raw;
            const dY1 = dY0Raw + 1 < 0 ? 0 : dY0Raw + 1 > dMaxY ? dMaxY : dY0Raw + 1;
            const dR0 = dY0 * dW, dR1 = dY1 * dW;
            for (let col = 0; col < size; col++) {
              const idx = rowOff + col;
              if (heights[idx] < 0) {
                let distVal: number;
                if (straddleColInDetail[col]) {
                  const dFx = straddleColDFx[col];
                  const dX0Raw = Math.floor(dFx);
                  const dTx = dFx - dX0Raw;
                  const dX0 = dX0Raw < 0 ? 0 : dX0Raw > dMaxX ? dMaxX : dX0Raw;
                  const dX1 = dX0Raw + 1 < 0 ? 0 : dX0Raw + 1 > dMaxX ? dMaxX : dX0Raw + 1;
                  const a = dDist[dR0 + dX0], b = dDist[dR0 + dX1];
                  const c = dDist[dR1 + dX0], d = dDist[dR1 + dX1];
                  const top = a + (b - a) * dTx;
                  distVal = top + (c + (d - c) * dTx - top) * dTy;
                } else {
                  const gFx = gFxStart + col * gFxStep;
                  const gX0Raw = Math.floor(gFx);
                  const gTx = gFx - gX0Raw;
                  const gX0 = gWMask >= 0 ? (gX0Raw & gWMask) : (((gX0Raw % gW) + gW) % gW);
                  const gX1 = gWMask >= 0 ? ((gX0Raw + 1) & gWMask) : ((((gX0Raw + 1) % gW) + gW) % gW);
                  const a = gDist[gR0 + gX0], b = gDist[gR0 + gX1];
                  const c = gDist[gR1 + gX0], d = gDist[gR1 + gX1];
                  const top = a + (b - a) * gTx;
                  distVal = top + (c + (d - c) * gTx - top) * gTy;
                }
                if (distVal > 0) {
                  if (!out) out = allocWorking(heights);
                  out[idx] = 0;
                }
              }
            }
          } else if (gWMask >= 0) {
            for (let col = 0; col < size; col++) {
              const idx = rowOff + col;
              if (heights[idx] < 0) {
                const gFx = gFxStart + col * gFxStep;
                const gX0Raw = Math.floor(gFx);
                const gTx = gFx - gX0Raw;
                const gX0 = gX0Raw & gWMask;
                const gX1 = (gX0Raw + 1) & gWMask;
                const a = gDist[gR0 + gX0], b = gDist[gR0 + gX1];
                const c = gDist[gR1 + gX0], d = gDist[gR1 + gX1];
                const top = a + (b - a) * gTx;
                if (top + (c + (d - c) * gTx - top) * gTy > 0) {
                  if (!out) out = allocWorking(heights);
                  out[idx] = 0;
                }
              }
            }
          } else {
            for (let col = 0; col < size; col++) {
              const idx = rowOff + col;
              if (heights[idx] < 0) {
                const gFx = gFxStart + col * gFxStep;
                const gX0Raw = Math.floor(gFx);
                const gTx = gFx - gX0Raw;
                const gX0 = ((gX0Raw % gW) + gW) % gW;
                const gX1 = (((gX0Raw + 1) % gW) + gW) % gW;
                const a = gDist[gR0 + gX0], b = gDist[gR0 + gX1];
                const c = gDist[gR1 + gX0], d = gDist[gR1 + gX1];
                const top = a + (b - a) * gTx;
                if (top + (c + (d - c) * gTx - top) * gTy > 0) {
                  if (!out) out = allocWorking(heights);
                  out[idx] = 0;
                }
              }
            }
          }
        }
        return cacheResult(out);
      }

      // Tight inner loop directly sampling activeSdf.distTexels (hoisted affine mapping, branch-split wrapX).
      const { width, height, distTexels } = activeSdf;
      const fyStart = (sv0 + 0.5 * svStep) * height - 0.5;
      const fyStep = svStep * height;
      const fxStart = (su0 + 0.5 * suStep) * width - 0.5;
      const fxStep = suStep * width;
      const maxX = width - 1;
      const maxY = height - 1;
      const wMask = (width & maxX) === 0 ? maxX : -1;
      let out: Float32Array | null = null;

      if (sdfWrapX && wMask >= 0) {
        for (let row = 0; row < size; row++) {
          const fy = fyStart + row * fyStep;
          const y0Raw = Math.floor(fy);
          const ty = fy - y0Raw;
          const y0 = y0Raw < 0 ? 0 : y0Raw > maxY ? maxY : y0Raw;
          const y1 = y0Raw + 1 < 0 ? 0 : y0Raw + 1 > maxY ? maxY : y0Raw + 1;
          const r0 = y0 * width;
          const r1 = y1 * width;
          const rowOff = row * size;
          for (let col = 0; col < size; col++) {
            const idx = rowOff + col;
            if (heights[idx] < 0) {
              const fx = fxStart + col * fxStep;
              const x0Raw = Math.floor(fx);
              const tx = fx - x0Raw;
              const x0 = x0Raw & wMask;
              const x1 = (x0Raw + 1) & wMask;
              const a = distTexels[r0 + x0];
              const b = distTexels[r0 + x1];
              const c = distTexels[r1 + x0];
              const d = distTexels[r1 + x1];
              const top = a + (b - a) * tx;
              const bot = c + (d - c) * tx;
              if (top + (bot - top) * ty > 0) {
                if (!out) out = allocWorking(heights);
                out[idx] = 0;
              }
            }
          }
        }
      } else if (!sdfWrapX) {
        for (let row = 0; row < size; row++) {
          const fy = fyStart + row * fyStep;
          const y0Raw = Math.floor(fy);
          const ty = fy - y0Raw;
          const y0 = y0Raw < 0 ? 0 : y0Raw > maxY ? maxY : y0Raw;
          const y1 = y0Raw + 1 < 0 ? 0 : y0Raw + 1 > maxY ? maxY : y0Raw + 1;
          const r0 = y0 * width;
          const r1 = y1 * width;
          const rowOff = row * size;
          for (let col = 0; col < size; col++) {
            const idx = rowOff + col;
            if (heights[idx] < 0) {
              const fx = fxStart + col * fxStep;
              const x0Raw = Math.floor(fx);
              const tx = fx - x0Raw;
              const x0 = x0Raw < 0 ? 0 : x0Raw > maxX ? maxX : x0Raw;
              const x1 = x0Raw + 1 < 0 ? 0 : x0Raw + 1 > maxX ? maxX : x0Raw + 1;
              const a = distTexels[r0 + x0];
              const b = distTexels[r0 + x1];
              const c = distTexels[r1 + x0];
              const d = distTexels[r1 + x1];
              const top = a + (b - a) * tx;
              const bot = c + (d - c) * tx;
              if (top + (bot - top) * ty > 0) {
                if (!out) out = allocWorking(heights);
                out[idx] = 0;
              }
            }
          }
        }
      } else {
        for (let row = 0; row < size; row++) {
          const fy = fyStart + row * fyStep;
          const y0Raw = Math.floor(fy);
          const ty = fy - y0Raw;
          const y0 = y0Raw < 0 ? 0 : y0Raw > maxY ? maxY : y0Raw;
          const y1 = y0Raw + 1 < 0 ? 0 : y0Raw + 1 > maxY ? maxY : y0Raw + 1;
          const r0 = y0 * width;
          const r1 = y1 * width;
          const rowOff = row * size;
          for (let col = 0; col < size; col++) {
            const idx = rowOff + col;
            if (heights[idx] < 0) {
              const fx = fxStart + col * fxStep;
              const x0Raw = Math.floor(fx);
              const tx = fx - x0Raw;
              const x0 = ((x0Raw % width) + width) % width;
              const x1 = (((x0Raw + 1) % width) + width) % width;
              const a = distTexels[r0 + x0];
              const b = distTexels[r0 + x1];
              const c = distTexels[r1 + x0];
              const d = distTexels[r1 + x1];
              const top = a + (b - a) * tx;
              const bot = c + (d - c) * tx;
              if (top + (bot - top) * ty > 0) {
                if (!out) out = allocWorking(heights);
                out[idx] = 0;
              }
            }
          }
        }
      }
      return cacheResult(out);
    },

    getGlobalSdf: () => ensureGlobal().sdf,
    getDetailSdf: () => {
      if (pendingDetailSdfRebuild) flushPendingDetail(false);
      return detailSdfWindow && detailSdf ? { window: detailSdfWindow, sdf: detailSdf } : null;
    },
    getDetailDepth: () => {
      if (pendingDetailDepthRebuild) flushPendingDetail(false);
      return detailSdfWindow && detailDepthValid
        ? {
            window: detailSdfWindow,
            width: COASTLINE_DEPTH_TEXTURE_SIZE,
            height: COASTLINE_DEPTH_TEXTURE_SIZE,
            r8: detailDepthGrid,
            validMask: detailDepthValidGrid,
          }
        : null;
    },
    getRevision: () => {
      if (pendingDetailSdfRebuild || pendingDetailDepthRebuild) flushPendingDetail(false);
      return revision;
    },
    getGlobalRevision: () => globalRevision,
    getDetailRevision: () => {
      if (pendingDetailSdfRebuild) flushPendingDetail(false);
      return detailRevision;
    },
    getDetailDepthRevision: () => {
      if (pendingDetailDepthRebuild) flushPendingDetail(false);
      return detailDepthRevision;
    },

    setPaused(next) {
      if (paused === next) return;
      paused = next;
      if (paused) {
        clearRetryTimer();
        abortAllInFlight();
      } else {
        fetchesSettledForWindow = false;
        if (lastView) {
          scheduleWindowFetches(lastView.latDeg, lastView.lonDeg, lastView.altMeters, lastView.bufferMeters);
        }
      }
    },

    getStats: () => ({
      cachedTiles: tileCache.size,
      cachedBathyTiles: bathyCache.size,
      pendingTiles: pending.size,
      failedTiles: failures.size,
      detailZoom: activeWindow?.zoom ?? null,
      hasOceanDataIndex: oceanIndex !== null,
      hasBathymetry: detailDepthValid,
    }),

    dispose() {
      disposed = true;
      paused = true;
      clearRetryTimer();
      abortAllInFlight();
      activeWindow = null;
      detailSdf = null;
      detailSdfWindow = null;
      detailDepthValid = false;
      pendingDetailSdfRebuild = false;
      pendingDetailDepthRebuild = false;
      pendingChangeNotify = false;
      detailDepthValidGrid.fill(0);
      sdfJob = null;
      const runner = sdfRunner;
      sdfRunner = null;
      try {
        runner?.dispose();
      } catch {
        // Ignore host worker teardown errors.
      }
      detailPaddedOccupancy = null;
      spareGlobalOccupancy = null;
      oceanIndex = null;
      tileCache.clear();
      bathyCache.clear();
      classifyTileCache.clear();
      failures.clear();
    },
  };
}
