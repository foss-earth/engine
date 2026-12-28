/**
 * Pure sampling, coverage, conservative bounds, and packing helpers over
 * `GLOBAL_TERRAIN` (Mapterhorn z0/0/0, 64x64 averaged 8x8 source pixels).
 *
 * ZERO Babylon, React, or DOM imports: safe to load in deferred pre-engine
 * previews and in the live Babylon runtime so both share identical rules.
 */

import { DEG_TO_RAD, WGS84_A } from "../camera/cameraMath.js";
import { GLOBAL_TERRAIN } from "./globalTerrain.js";
import type { GlobalReliefCandidate } from "./surfaceRepresentationPolicy.js";

/** Maximum latitude covered by Web Mercator z=0/0/0 (`atan(sinh(pi))`). */
export const GLOBAL_RELIEF_MAX_LAT_DEG = Math.atan(Math.sinh(Math.PI)) / DEG_TO_RAD;
/** Grid dimension along each side of `GLOBAL_TERRAIN`. */
export const GLOBAL_RELIEF_GRID_SIZE = GLOBAL_TERRAIN.size;
/**
 * Conservative unresolved sub-texel land peak error margin (metres).
 * Mapterhorn z0 64x64 averages 8x8 pixels (~611 km at the equator), so Mt. Everest
 * (8,849 m) samples at 3,064 m (5,785 m error). Using 6,000 m conservatively
 * bounds unresolved peaks above averaged land cells for error projection.
 */
export const GLOBAL_RELIEF_UNRESOLVED_PEAK_MARGIN_M = 6_000;
/** Conservative margin for pure open-ocean neighborhoods where all 3x3 samples <= 0 m. */
export const GLOBAL_RELIEF_OCEAN_MARGIN_M = 50;
/** Vertical datum envelope between EGM96/orthometric heights and WGS84 ellipsoid (metres). */
export const GLOBAL_RELIEF_DATUM_MARGIN_M = 100;
/** Conservative interpolation/rounding margin above drawn bilinear relief corners (metres). */
export const GLOBAL_RELIEF_INTERPOLATION_MARGIN_M = 50;
/** Reference chord sagitta for a subdivided lat/lon mesh with `lonSegments` segments around the equator. */
export function globalReliefMeshSagittaM(lonSegments: number): number {
  if (!Number.isFinite(lonSegments) || lonSegments < 4) return Number.POSITIVE_INFINITY;
  return WGS84_A * (1 - Math.cos(Math.PI / lonSegments));
}

export function normalizeLonDeg(lonDeg: number): number {
  if (!Number.isFinite(lonDeg)) return Number.NaN;
  const wrapped = ((lonDeg + 180) % 360 + 360) % 360 - 180;
  return wrapped === 180 ? -180 : wrapped;
}

export function isGlobalReliefCovered(latDeg: number): boolean {
  return Number.isFinite(latDeg) && Math.abs(latDeg) <= GLOBAL_RELIEF_MAX_LAT_DEG;
}

/**
 * Convert WGS84 geodetic coordinates to Web Mercator `z=0` fractional UV `[0, 1]`.
 * Returns null for non-finite coordinates or latitudes outside Web Mercator coverage.
 */
export function lonLatToGlobalMercator(latDeg: number, lonDeg: number): { u: number; v: number } | null {
  if (!isGlobalReliefCovered(latDeg) || !Number.isFinite(lonDeg)) return null;
  const wrappedLon = normalizeLonDeg(lonDeg);
  const u = (wrappedLon + 180) / 360;
  const sinLat = Math.sin(latDeg * DEG_TO_RAD);
  const v = 0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI);
  if (!Number.isFinite(u) || !Number.isFinite(v)) return null;
  return { u: Math.max(0, Math.min(1, u)), v: Math.max(0, Math.min(1, v)) };
}

function readCell(col: number, row: number): number {
  const n = GLOBAL_RELIEF_GRID_SIZE;
  const wrappedCol = ((col % n) + n) % n;
  const clampedRow = Math.max(0, Math.min(n - 1, row));
  return GLOBAL_TERRAIN.heights[clampedRow * n + wrappedCol] ?? 0;
}

/**
 * Pixel-center bilinear height sample of `GLOBAL_TERRAIN` with seamless
 * antimeridian wrap-around across ±180°. Returns null outside Mercator coverage.
 */
export function sampleGlobalReliefHeightM(latDeg: number, lonDeg: number): number | null {
  const uv = lonLatToGlobalMercator(latDeg, lonDeg);
  if (!uv) return null;
  const n = GLOBAL_RELIEF_GRID_SIZE;
  const px = uv.u * n - 0.5;
  const py = Math.max(0, Math.min(n - 1, uv.v * n - 0.5));
  const ix = Math.floor(px);
  const iy = Math.floor(py);
  const fu = px - ix;
  const fv = py - iy;
  const h00 = readCell(ix, iy);
  const h10 = readCell(ix + 1, iy);
  const h01 = readCell(ix, iy + 1);
  const h11 = readCell(ix + 1, iy + 1);
  const top = h00 * (1 - fu) + h10 * fu;
  const bot = h01 * (1 - fu) + h11 * fu;
  return top * (1 - fv) + bot * fv;
}

export interface GlobalReliefCellBounds {
  /** Min/max over the 4 bilinear corners enclosing the point (bounds the drawn mesh locally). */
  cellMinM: number;
  cellMaxM: number;
  /** Min/max over the surrounding 3x3 cells (captures adjacent coastal/ridge roughness). */
  neighborhoodMinM: number;
  neighborhoodMaxM: number;
  /** True if every cell in the 3x3 neighborhood is <= 0 m (open ocean). */
  openOcean: boolean;
}

export function globalReliefCellBounds(latDeg: number, lonDeg: number): GlobalReliefCellBounds | null {
  const uv = lonLatToGlobalMercator(latDeg, lonDeg);
  if (!uv) return null;
  const n = GLOBAL_RELIEF_GRID_SIZE;
  const px = uv.u * n - 0.5;
  const py = Math.max(0, Math.min(n - 1, uv.v * n - 0.5));
  const ix = Math.floor(px);
  const iy = Math.floor(py);
  const c00 = readCell(ix, iy);
  const c10 = readCell(ix + 1, iy);
  const c01 = readCell(ix, iy + 1);
  const c11 = readCell(ix + 1, iy + 1);
  const cellMinM = Math.min(c00, c10, c01, c11);
  const cellMaxM = Math.max(c00, c10, c01, c11);

  const cx = Math.round(px);
  const cy = Math.round(py);
  let neighborhoodMinM = Infinity;
  let neighborhoodMaxM = -Infinity;
  for (let dy = -1; dy <= 1; dy += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      const h = readCell(cx + dx, cy + dy);
      if (h < neighborhoodMinM) neighborhoodMinM = h;
      if (h > neighborhoodMaxM) neighborhoodMaxM = h;
    }
  }
  return {
    cellMinM,
    cellMaxM,
    neighborhoodMinM,
    neighborhoodMaxM,
    openOcean: neighborhoodMaxM <= 0 && neighborhoodMinM >= -20,
  };
}

/**
 * Evaluate `GLOBAL_TERRAIN` as a `GlobalReliefCandidate` for the shared policy.
 * - Withholds the candidate (`available: false`) outside Web Mercator coverage or for invalid poses.
 * - Uses exact enclosing-cell max (+ interpolation margin) as `groundBoundUnderEyeM` so the
 *   camera is strictly outside the rendered relief mesh (never underground inside drawn triangles).
 * - Uses conservative unresolved peak + roughness + datum + mesh sagitta as `errorBoundM` so
 *   close views reject automatic relief and offer `Show anyway` ONLY when physically safe.
 */
export function evaluateGlobalReliefCandidate(params: {
  eyeAltM: number | null;
  eyeLatDeg: number | null;
  eyeLonDeg: number | null;
  nearPlaneM?: number;
  meshSagittaM?: number;
}): GlobalReliefCandidate {
  const { eyeAltM, eyeLatDeg, eyeLonDeg } = params;
  if (
    eyeAltM === null
    || eyeLatDeg === null
    || eyeLonDeg === null
    || !Number.isFinite(eyeAltM)
    || !Number.isFinite(eyeLatDeg)
    || !Number.isFinite(eyeLonDeg)
  ) {
    return { available: false };
  }
  const bounds = globalReliefCellBounds(eyeLatDeg, eyeLonDeg);
  if (!bounds) {
    // Polar caps beyond Web Mercator z=0 (~85.051°) are uncovered: withhold relief.
    return { available: false };
  }
  const sagitta = params.meshSagittaM ?? 0;
  if (!Number.isFinite(sagitta) || sagitta < 0) {
    return { available: false, physicalCheckPassed: false };
  }
  const groundBoundUnderEyeM = bounds.cellMaxM + GLOBAL_RELIEF_INTERPOLATION_MARGIN_M;
  const nearPlaneM = typeof params.nearPlaneM === "number" && Number.isFinite(params.nearPlaneM)
    ? Math.max(0, params.nearPlaneM)
    : 0;
  const nearestDepthM = eyeAltM - groundBoundUnderEyeM;
  const roughnessM = bounds.neighborhoodMaxM - bounds.neighborhoodMinM;
  const subgridMarginM = bounds.openOcean
    ? GLOBAL_RELIEF_OCEAN_MARGIN_M
    : GLOBAL_RELIEF_UNRESOLVED_PEAK_MARGIN_M;
  const errorBoundM = Math.max(roughnessM, subgridMarginM) + GLOBAL_RELIEF_DATUM_MARGIN_M + sagitta;
  return {
    available: true,
    groundBoundUnderEyeM,
    errorBoundM,
    nearestDepthM,
    physicalCheckPassed: true,
    intersectsNearPlane: nearestDepthM <= nearPlaneM,
  };
}

/**
 * Pack `GLOBAL_TERRAIN.heights` (signed int16 metres) into a 64x64 RGBA8
 * buffer (`R = high byte`, `G = low byte` of `clamp(round(h) + 32768, 0, 65535)`),
 * readable on every WebGL2 context without float-texture filtering extensions.
 */
export function packGlobalReliefRgba8(): Uint8Array {
  const n = GLOBAL_RELIEF_GRID_SIZE;
  const out = new Uint8Array(n * n * 4);
  for (let i = 0; i < n * n; i += 1) {
    const raw = GLOBAL_TERRAIN.heights[i] ?? 0;
    const encoded = Math.max(0, Math.min(65535, Math.round(raw) + 32768));
    out[i * 4] = (encoded >> 8) & 0xff;
    out[i * 4 + 1] = encoded & 0xff;
    out[i * 4 + 2] = 0;
    out[i * 4 + 3] = 255;
  }
  return out;
}

/**
 * Shared hypsometric colour ramp (linear-ish sRGB `[0..1]`) used by both the
 * deferred WebGL2 relief preview and the live Babylon fallback relief mesh.
 */
export function globalReliefHypsometricRgb(heightM: number): [number, number, number] {
  if (!Number.isFinite(heightM) || heightM <= 0) {
    return [0.06, 0.24, 0.44];
  }
  if (heightM < 250) {
    const t = heightM / 250;
    return [0.16 + 0.12 * t, 0.36 + 0.08 * t, 0.24 + 0.02 * t];
  }
  if (heightM < 1_200) {
    const t = (heightM - 250) / 950;
    return [0.28 + 0.18 * t, 0.44 - 0.02 * t, 0.26 - 0.02 * t];
  }
  if (heightM < 3_000) {
    const t = (heightM - 1_200) / 1_800;
    return [0.46 + 0.14 * t, 0.42 + 0.06 * t, 0.24 + 0.14 * t];
  }
  const t = Math.min(1, (heightM - 3_000) / 2_500);
  return [0.60 + 0.26 * t, 0.48 + 0.38 * t, 0.38 + 0.48 * t];
}
