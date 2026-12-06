import { DEG_TO_RAD, RAD_TO_DEG, WGS84_A, WGS84_B, ecefToGeodetic, type EcefCoord } from "../camera/cameraMath.js";
import { sagittaMeters } from "./imagery/imageryGeometry.js";
import { isAllSeaGrid, isSeaSample } from "./ocean.js";
import type { TerrainGrid, TerrainTile } from "./terrainGrid.js";

/**
 * Mapterhorn zoom level used to classify Google 3D Tiles footprints as open ocean.
 * At z = 5 each open-ocean Mapterhorn tile is ~52 bytes (512x512, ~2.45 km/px), and
 * live tile checks confirm tiny atolls (Maldives, Clipperton) retain non-zero samples.
 */
export const GOOGLE_OCEAN_MASK_ZOOM = 5;

/** Tiles wider than this bounding radius (hemisphere/continent roots) always refine normally. */
export const GOOGLE_OCEAN_MAX_RADIUS_METERS = 600_000;

/** Degenerate / Earth-centred root volumes stay excluded from ocean classification. */
export const GOOGLE_OCEAN_MIN_CENTER_RADIUS_METERS = 6_000_000;

/** Conservative latitude ceiling safely inside Web Mercator (±85.051128°). */
export const GOOGLE_OCEAN_MAX_LAT_DEG = 84;

/** Maximum longitude span (degrees) eligible for ocean classification. */
export const GOOGLE_OCEAN_MAX_LON_SPAN_DEG = 90;

/** Maximum number of mask tiles a single eligible 3D Tile footprint may span. */
export const GOOGLE_OCEAN_MAX_MASK_TILES = 4;

/** Conservative mesh-segment count across a Google 3D Tile for cell sagitta calculation. */
export const GOOGLE_OCEAN_SEGMENTS_ESTIMATE = 16;

/** One-pixel margin in 512-px Mapterhorn tile coordinates for mask-tile boundary checks. */
const MASK_TILE_EDGE_MARGIN = 1 / 512;

/** Initial and maximum retry backoff (ms) for transient mask fetch failures. */
const MASK_RETRY_BASE_MS = 2_000;
const MASK_RETRY_MAX_MS = 60_000;

const defaultNowMs = (): number =>
  typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();

export interface GoogleOceanBounds {
  readonly sphereCenter: EcefCoord;
  readonly sphereRadius: number;
  readonly obbPoints?: readonly EcefCoord[];
}

export interface MercatorRect {
  readonly u0: number;
  readonly u1: number;
  readonly v0: number;
  readonly v1: number;
}

/**
 * Projects a Google 3D Tile ECEF bounding volume onto a conservative Web Mercator
 * rectangle `[u0, u1] x [v0, v1]` in `[0, 1]^2` (where `u1` may exceed `1` across
 * the antimeridian). Unlike `googleBoundsMaskSlices`, supports large zoomed-out
 * tiles up to 3,500 km radius for global vector-coastline classification.
 * Returns `null` for hemisphere/global roots or polar volumes outside ±84.5°.
 */
export function googleBoundsMercatorRect(bounds: GoogleOceanBounds): MercatorRect | null {
  const { sphereCenter, sphereRadius, obbPoints } = bounds;
  if (!Number.isFinite(sphereRadius) || sphereRadius <= 0 || sphereRadius > 3_500_000) {
    return null;
  }
  const centerNorm = Math.hypot(sphereCenter.x, sphereCenter.y, sphereCenter.z);
  if (!Number.isFinite(centerNorm) || centerNorm < 3_000_000) {
    return null;
  }
  const centerGeo = ecefToGeodetic(sphereCenter.x, sphereCenter.y, sphereCenter.z);
  const centerLatDeg = centerGeo.latRad * RAD_TO_DEG;
  const centerLonDeg = centerGeo.lonRad * RAD_TO_DEG;
  if (!Number.isFinite(centerLatDeg) || !Number.isFinite(centerLonDeg)) return null;

  const maxLatLimit = 84.5;
  const sphereHalfLatDeg = (sphereRadius / WGS84_B) * RAD_TO_DEG;
  if (Math.abs(centerLatDeg) + sphereHalfLatDeg > maxLatLimit) return null;

  let minLat: number;
  let maxLat: number;
  let westLon: number;
  let eastLon: number;

  if (obbPoints && obbPoints.length > 0) {
    minLat = centerLatDeg;
    maxLat = centerLatDeg;
    let minDeltaLon = 0;
    let maxDeltaLon = 0;
    for (let i = 0; i < obbPoints.length; i++) {
      const pt = obbPoints[i];
      if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y) || !Number.isFinite(pt.z)) return null;
      const geo = ecefToGeodetic(pt.x, pt.y, pt.z);
      const latDeg = geo.latRad * RAD_TO_DEG;
      const lonDeg = geo.lonRad * RAD_TO_DEG;
      if (!Number.isFinite(latDeg) || !Number.isFinite(lonDeg)) return null;
      if (Math.abs(latDeg) > maxLatLimit) return null;
      if (latDeg < minLat) minLat = latDeg;
      if (latDeg > maxLat) maxLat = latDeg;
      const delta = ((lonDeg - centerLonDeg + 540) % 360) - 180;
      if (delta < minDeltaLon) minDeltaLon = delta;
      if (delta > maxDeltaLon) maxDeltaLon = delta;
    }
    const lonSpanDeg = maxDeltaLon - minDeltaLon;
    if (lonSpanDeg > 170) return null;
    const maxAbsLatDeg = Math.max(Math.abs(minLat), Math.abs(maxLat));
    const halfLonRad = Math.min(Math.PI / 2 - 1e-4, (lonSpanDeg * 0.5) * DEG_TO_RAD);
    const polewardBulgeDeg = Math.max(
      0,
      Math.atan(Math.tan(maxAbsLatDeg * DEG_TO_RAD) / Math.cos(halfLonRad)) * RAD_TO_DEG - maxAbsLatDeg,
    );
    const chordPadDeg = ((sphereRadius * sphereRadius) / (2 * WGS84_B * WGS84_B)) * RAD_TO_DEG + 0.01;
    const latPadDeg = chordPadDeg + polewardBulgeDeg;
    minLat -= latPadDeg;
    maxLat += latPadDeg;
    if (Math.abs(minLat) > maxLatLimit || Math.abs(maxLat) > maxLatLimit) return null;
    westLon = centerLonDeg + minDeltaLon - chordPadDeg;
    eastLon = centerLonDeg + maxDeltaLon + chordPadDeg;
  } else {
    minLat = centerLatDeg - sphereHalfLatDeg;
    maxLat = centerLatDeg + sphereHalfLatDeg;
    const cosLat = Math.cos(Math.max(Math.abs(minLat), Math.abs(maxLat)) * DEG_TO_RAD);
    const sinHalfLon = cosLat > 0 ? sphereRadius / (WGS84_B * cosLat) : 1;
    if (!(sinHalfLon < 1)) return null;
    const sphereHalfLonDeg = Math.asin(sinHalfLon) * RAD_TO_DEG;
    if (sphereHalfLonDeg * 2 > 170) return null;
    westLon = centerLonDeg - sphereHalfLonDeg;
    eastLon = centerLonDeg + sphereHalfLonDeg;
  }

  let u0 = (westLon + 180) / 360;
  let u1 = (eastLon + 180) / 360;
  if (u0 < 0) {
    u0 += 1;
    u1 += 1;
  } else if (u0 >= 1) {
    u0 -= 1;
    u1 -= 1;
  }
  const v0 = Math.max(0, Math.min(1, latToMercatorTileY(maxLat, 1)));
  const v1 = Math.max(0, Math.min(1, latToMercatorTileY(minLat, 1)));
  if (!(v0 <= v1 && u0 <= u1)) return null;
  return { u0, u1, v0, v1 };
}

export interface MaskSlice {
  readonly z: number;
  readonly x: number;
  readonly y: number;
  readonly u0: number;
  readonly u1: number;
  readonly v0: number;
  readonly v1: number;
}

function latToMercatorTileY(latDeg: number, tilesPerAxis: number): number {
  const rad = latDeg * DEG_TO_RAD;
  const sin = Math.sin(rad);
  const clampedSin = Math.max(-0.999999, Math.min(0.999999, sin));
  return (0.5 - Math.log((1 + clampedSin) / (1 - clampedSin)) / (4 * Math.PI)) * tilesPerAxis;
}

/**
 * Geometric error (metres) of a flat open-ocean Google 3D Tile of bounding radius
 * `radiusMeters`: the ellipsoid sagitta of a single estimated mesh cell.
 */
export function googleOceanTileErrorMeters(radiusMeters: number): number {
  if (!Number.isFinite(radiusMeters) || radiusMeters <= 0) return 0;
  const cellAngularSpan = Math.min(Math.PI, (2 * radiusMeters) / (WGS84_A * GOOGLE_OCEAN_SEGMENTS_ESTIMATE));
  return sagittaMeters(cellAngularSpan);
}

/**
 * Projects a Google 3D Tile's ECEF bounding volume onto the Web Mercator mask tiles
 * at `zoom` that conservatively enclose it (including curvature, high-latitude
 * poleward edge bulge, and antimeridian wrap).
 * Returns `null` when the tile is too large, near a pole, or invalid.
 */
export function googleBoundsMaskSlices(
  bounds: GoogleOceanBounds,
  zoom = GOOGLE_OCEAN_MASK_ZOOM,
): readonly MaskSlice[] | null {
  if (!Number.isInteger(zoom) || zoom < 0 || zoom > 22) return null;
  const { sphereCenter, sphereRadius, obbPoints } = bounds;
  if (!Number.isFinite(sphereRadius) || sphereRadius <= 0 || sphereRadius > GOOGLE_OCEAN_MAX_RADIUS_METERS) {
    return null;
  }
  const centerNorm = Math.hypot(sphereCenter.x, sphereCenter.y, sphereCenter.z);
  if (!Number.isFinite(centerNorm) || centerNorm < GOOGLE_OCEAN_MIN_CENTER_RADIUS_METERS) {
    return null;
  }
  const centerGeo = ecefToGeodetic(sphereCenter.x, sphereCenter.y, sphereCenter.z);
  const centerLatDeg = centerGeo.latRad * RAD_TO_DEG;
  const centerLonDeg = centerGeo.lonRad * RAD_TO_DEG;
  if (!Number.isFinite(centerLatDeg) || !Number.isFinite(centerLonDeg)) return null;

  const sphereHalfLatDeg = (sphereRadius / WGS84_B) * RAD_TO_DEG;
  if (Math.abs(centerLatDeg) + sphereHalfLatDeg > GOOGLE_OCEAN_MAX_LAT_DEG) return null;

  let minLat: number;
  let maxLat: number;
  let westLon: number;
  let eastLon: number;

  if (obbPoints && obbPoints.length > 0) {
    minLat = centerLatDeg;
    maxLat = centerLatDeg;
    let minDeltaLon = 0;
    let maxDeltaLon = 0;
    for (let i = 0; i < obbPoints.length; i++) {
      const p = obbPoints[i];
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) return null;
      const geo = ecefToGeodetic(p.x, p.y, p.z);
      const latDeg = geo.latRad * RAD_TO_DEG;
      const lonDeg = geo.lonRad * RAD_TO_DEG;
      if (!Number.isFinite(latDeg) || !Number.isFinite(lonDeg)) return null;
      if (Math.abs(latDeg) > GOOGLE_OCEAN_MAX_LAT_DEG) return null;
      if (latDeg < minLat) minLat = latDeg;
      if (latDeg > maxLat) maxLat = latDeg;
      const delta = ((lonDeg - centerLonDeg + 540) % 360) - 180;
      if (delta < minDeltaLon) minDeltaLon = delta;
      if (delta > maxDeltaLon) maxDeltaLon = delta;
    }
    const lonSpanDeg = maxDeltaLon - minDeltaLon;
    if (lonSpanDeg > GOOGLE_OCEAN_MAX_LON_SPAN_DEG) return null;
    // Account for both spherical surface bulge between corners AND the poleward
    // midpoint bow of an east-west straight ECEF chord at high latitude:
    //   phi_mid = atan(tan(phi_corner) / cos(deltaLon / 2)).
    const maxAbsLatDeg = Math.max(Math.abs(minLat), Math.abs(maxLat));
    const halfLonRad = Math.min(Math.PI / 2 - 1e-4, (lonSpanDeg * 0.5) * DEG_TO_RAD);
    const polewardBulgeDeg = Math.max(
      0,
      Math.atan(Math.tan(maxAbsLatDeg * DEG_TO_RAD) / Math.cos(halfLonRad)) * RAD_TO_DEG - maxAbsLatDeg,
    );
    const chordPadDeg = ((sphereRadius * sphereRadius) / (2 * WGS84_B * WGS84_B)) * RAD_TO_DEG + 0.01;
    const latPadDeg = chordPadDeg + polewardBulgeDeg;
    minLat -= latPadDeg;
    maxLat += latPadDeg;
    if (Math.abs(minLat) > GOOGLE_OCEAN_MAX_LAT_DEG || Math.abs(maxLat) > GOOGLE_OCEAN_MAX_LAT_DEG) return null;
    westLon = centerLonDeg + minDeltaLon - chordPadDeg;
    eastLon = centerLonDeg + maxDeltaLon + chordPadDeg;
  } else {
    minLat = centerLatDeg - sphereHalfLatDeg;
    maxLat = centerLatDeg + sphereHalfLatDeg;
    const cosLat = Math.cos(Math.max(Math.abs(minLat), Math.abs(maxLat)) * DEG_TO_RAD);
    const sinHalfLon = cosLat > 0 ? sphereRadius / (WGS84_B * cosLat) : 1;
    if (!(sinHalfLon < 1)) return null;
    const sphereHalfLonDeg = Math.asin(sinHalfLon) * RAD_TO_DEG;
    if (sphereHalfLonDeg * 2 > GOOGLE_OCEAN_MAX_LON_SPAN_DEG) return null;
    westLon = centerLonDeg - sphereHalfLonDeg;
    eastLon = centerLonDeg + sphereHalfLonDeg;
  }

  const n = 2 ** zoom;
  const fx0 = ((westLon + 180) / 360) * n - MASK_TILE_EDGE_MARGIN;
  const fx1 = ((eastLon + 180) / 360) * n + MASK_TILE_EDGE_MARGIN;
  const fy0 = latToMercatorTileY(maxLat, n) - MASK_TILE_EDGE_MARGIN;
  const fy1 = latToMercatorTileY(minLat, n) + MASK_TILE_EDGE_MARGIN;

  const tyMin = Math.floor(fy0);
  const tyMax = Math.floor(fy1);
  if (!(tyMin >= 0 && tyMax < n && tyMin <= tyMax)) return null;

  const txMin = Math.floor(fx0);
  const txMax = Math.floor(fx1);
  const count = (txMax - txMin + 1) * (tyMax - tyMin + 1);
  if (!(count > 0 && count <= GOOGLE_OCEAN_MAX_MASK_TILES)) return null;

  const slices: MaskSlice[] = [];
  for (let ty = tyMin; ty <= tyMax; ty++) {
    const v0 = Math.max(0, fy0 - ty);
    const v1 = Math.min(1, fy1 - ty);
    for (let tx = txMin; tx <= txMax; tx++) {
      const u0 = Math.max(0, fx0 - tx);
      const u1 = Math.min(1, fx1 - tx);
      const x = ((tx % n) + n) % n;
      slices.push({ z: zoom, x, y: ty, u0, u1, v0, v1 });
    }
  }
  return slices;
}

/**
 * Whether every elevation sample covering `slice` (plus a 1-pixel safety margin)
 * inside `grid` is sea. All-sea grids return `true` in O(1) via `isAllSeaGrid`.
 */
export function isGridSliceSea(grid: TerrainGrid, slice: MaskSlice): boolean {
  const { size, heights } = grid;
  if (size <= 0 || heights.length < size * size) return false;
  if (
    !Number.isFinite(slice.u0)
    || !Number.isFinite(slice.u1)
    || !Number.isFinite(slice.v0)
    || !Number.isFinite(slice.v1)
  ) {
    return false;
  }
  if (isAllSeaGrid(grid)) return true;

  const px0 = Math.max(0, Math.floor(slice.u0 * size) - 1);
  const px1 = Math.min(size - 1, Math.ceil(slice.u1 * size));
  const py0 = Math.max(0, Math.floor(slice.v0 * size) - 1);
  const py1 = Math.min(size - 1, Math.ceil(slice.v1 * size));
  if (!(px0 <= px1 && py0 <= py1)) return false;

  for (let row = py0; row <= py1; row++) {
    const base = row * size;
    for (let col = px0; col <= px1; col++) {
      if (!isSeaSample(heights[base + col])) return false;
    }
  }
  return true;
}

export interface GoogleOceanMaskOptions {
  loadGrid: (tile: TerrainTile) => Promise<TerrainGrid | null>;
  zoom?: number;
  maxInFlight?: number;
  nowMs?: () => number;
  onMaskLoaded?: () => void;
  /** Called when a failed mask tile frees a previously saturated `maxInFlight` slot. */
  onSaturationCleared?: () => void;
}

export interface GoogleOceanMaskStats {
  loadedTiles: number;
  pendingTiles: number;
  failedTiles: number;
}

export interface GoogleOceanMask {
  classify(bounds: GoogleOceanBounds, requestLoad: boolean, now?: number): boolean;
  /** Monotonic state version incremented on every mask tile load or failure. */
  getVersion(): number;
  /** Earliest future backoff expiry timestamp (ms) among idle failed mask tiles, or `Infinity`. */
  getNextRetryAt(now?: number): number;
  getStats(): GoogleOceanMaskStats;
  dispose(): void;
}

/**
 * Asynchronous coarse elevation mask cache for classifying Google 3D Tiles
 * bounding volumes as open ocean without ever assuming unloaded or failed tiles are sea.
 */
export function createGoogleOceanMask(options: GoogleOceanMaskOptions): GoogleOceanMask {
  const zoom = options.zoom ?? GOOGLE_OCEAN_MASK_ZOOM;
  const maxInFlight = Math.max(1, options.maxInFlight ?? 8);
  const nowMs = options.nowMs ?? defaultNowMs;
  const grids = new Map<string, TerrainGrid>();
  const failures = new Map<string, { attempts: number; retryAt: number }>();
  const pending = new Set<string>();
  let version = 0;
  let hadSaturation = false;
  let disposed = false;

  const recordFailure = (key: string, now: number): void => {
    const prev = failures.get(key);
    const attempts = (prev?.attempts ?? 0) + 1;
    const delay = Math.min(MASK_RETRY_MAX_MS, MASK_RETRY_BASE_MS * 2 ** (attempts - 1));
    failures.set(key, { attempts, retryAt: now + delay });
    version += 1;
    if (hadSaturation && pending.size < maxInFlight) {
      hadSaturation = false;
      options.onSaturationCleared?.();
    }
  };

  const requestTile = (tile: TerrainTile, key: string, now: number): void => {
    if (disposed || grids.has(key) || pending.has(key)) return;
    const failed = failures.get(key);
    if (failed && now < failed.retryAt) return;
    if (pending.size >= maxInFlight) {
      hadSaturation = true;
      return;
    }
    pending.add(key);
    let loadPromise: Promise<TerrainGrid | null>;
    try {
      loadPromise = Promise.resolve(options.loadGrid(tile));
    } catch {
      pending.delete(key);
      if (!disposed) recordFailure(key, now);
      return;
    }
    void loadPromise
      .then(grid => {
        pending.delete(key);
        if (disposed) return;
        if (grid) {
          failures.delete(key);
          grids.set(key, grid);
          version += 1;
          hadSaturation = false;
          options.onMaskLoaded?.();
        } else {
          recordFailure(key, nowMs());
        }
      })
      .catch(() => {
        pending.delete(key);
        if (disposed) return;
        recordFailure(key, nowMs());
      });
  };

  return {
    classify(bounds, requestLoad, now = nowMs()) {
      if (disposed) return false;
      const slices = googleBoundsMaskSlices(bounds, zoom);
      if (!slices || slices.length === 0) return false;
      let missingCount = 0;
      // Pass 1: fail fast on any loaded non-sea slice or active backoff failure
      // so we never issue wasted network fetches for sibling slices.
      for (let i = 0; i < slices.length; i++) {
        const slice = slices[i];
        const key = `${slice.z}/${slice.x}/${slice.y}`;
        const grid = grids.get(key);
        if (grid) {
          if (!isGridSliceSea(grid, slice)) return false;
          continue;
        }
        const failed = failures.get(key);
        if (failed && now < failed.retryAt) return false;
        missingCount += 1;
      }
      if (missingCount === 0) return true;
      // Pass 2: every loaded slice is sea; request missing slices if allowed.
      if (requestLoad) {
        for (let i = 0; i < slices.length; i++) {
          const slice = slices[i];
          const key = `${slice.z}/${slice.x}/${slice.y}`;
          if (!grids.has(key)) requestTile({ z: slice.z, x: slice.x, y: slice.y }, key, now);
        }
      }
      return false;
    },
    getVersion: () => version,
    getNextRetryAt(now = nowMs()) {
      let earliest = Infinity;
      for (const [key, failed] of failures) {
        if (!pending.has(key) && failed.retryAt > now && failed.retryAt < earliest) {
          earliest = failed.retryAt;
        }
      }
      return earliest;
    },
    getStats: () => ({
      loadedTiles: grids.size,
      pendingTiles: pending.size,
      failedTiles: failures.size,
    }),
    dispose() {
      disposed = true;
      hadSaturation = false;
      grids.clear();
      failures.clear();
      pending.clear();
    },
  };
}
