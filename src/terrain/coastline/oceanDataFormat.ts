/**
 * Binary codecs for the static `foss-earth/ocean-data` dataset:
 *
 *  - `FODI` (`index.bin`): global quadtree ocean classification index (`z = 8`,
 *    2 bits/cell = 16 KB raw / ~5 KB gzipped).
 *  - `FODC` (`coast/z{z}/{sx}/{sy}.fodc`): 4x4 delta-varint coastline supertile
 *    stripped of non-ocean OSM features (1 HTTP GET fills an entire 4x4 window).
 *  - `FODB` (`bathy/z{z}/{sx}/{sy}.fodb`): 4x4 non-linear quantized `Uint8`
 *    bathymetry supertile (`64x64` per tile = `256x256` per supertile).
 *
 * Every decoder performs strict bounds validation and returns `null` on corrupt
 * or truncated input without throwing or over-allocating.
 */

import type { DecodedOceanTile } from "./mvtOcean.js";

/** Default tiles per supertile axis (`4 x 4` = 16 tiles per file). */
export const OCEAN_DATA_SUPERTILE_SPAN = 4;

/** Default bathymetry grid samples per tile axis (`64 x 64`, `256 x 256` per 4x4 supertile). */
export const OCEAN_DATA_BATHY_TILE_SIZE = 64;

/** Default global quadtree index zoom (`256 x 256` cells, 16,384 payload bytes). */
export const OCEAN_DATA_INDEX_ZOOM = 8;

/** 2-bit global quadtree cell classifications in `FODI`. */
export const OceanIndexFlag = {
  /** Open ocean strictly deeper than -500 m ASL (skip coastline & bathymetry fetches). */
  DEEP_OCEAN: 0,
  /** Strictly inland (skip coastline & bathymetry fetches). */
  INLAND: 1,
  /** Intersects vector shoreline (fetch coastline + bathymetry). */
  COASTAL: 2,
  /** Open ocean containing seabed shallower than -500 m ASL (fetch bathymetry). */
  SHALLOW_OPEN_OCEAN: 3,
} as const;

export type OceanIndexFlagValue = (typeof OceanIndexFlag)[keyof typeof OceanIndexFlag];

export interface OceanDataIndex {
  readonly zoom: number;
  readonly tilesPerAxis: number;
  /** Maximum coastline supertile zoom hosted (`0` = unspecified, default tiers). */
  readonly maxCoastZoom: number;
  /** Maximum bathymetry supertile zoom hosted (`0` = unspecified, default tiers). */
  readonly maxBathyZoom: number;
  /** Packed 2-bit cell flags (4 cells per byte, LSB-first). */
  readonly flags: Uint8Array;
}

export interface CoastlineSupertile {
  readonly zoom: number;
  readonly span: number;
  readonly extent: number;
  readonly sx: number;
  readonly sy: number;
  /** `span * span` decoded ocean tiles in row-major order (`dy * span + dx`). */
  readonly tiles: readonly DecodedOceanTile[];
}

export interface BathymetryTile {
  readonly size: number;
  /** Uniform quantized depth code (`0..255`), or `null` when `samples` is populated. */
  readonly uniformCode: number | null;
  /** `size * size` quantized depth codes when non-uniform, or `null` when uniform. */
  readonly samples: Uint8Array | null;
  /** Minimum quantized depth code present in this tile (`0..255`). */
  readonly minCode: number;
  /** Maximum quantized depth code present in this tile (`0..255`). */
  readonly maxCode: number;
}

export interface BathymetrySupertile {
  readonly zoom: number;
  readonly span: number;
  readonly tileSize: number;
  readonly sx: number;
  readonly sy: number;
  /** `span * span` bathymetry tiles in row-major order (`dy * span + dx`). */
  readonly tiles: readonly BathymetryTile[];
}

const MAX_RINGS_PER_TILE = 16_384;
const MAX_VERTICES_PER_RING = 65_536;
const MAX_SUPERTILE_SPAN = 8;
const MAX_BATHY_TILE_SIZE = 128;

// ---------------------------------------------------------------------------
// Non-linear perceptual Uint8 bathymetry depth encoding
//
// 0        -> 0 m (land / shoreline)
// 1..180   -> 0.5..90.0 m at 0.5 m precision
// 181..240 -> 95..390 m at 5.0 m precision
// 241..254 -> 590..3,190 m at 200 m precision
// 255      -> >= 3,200 m (decoded as 4,000 m)
// ---------------------------------------------------------------------------

/** Encodes positive water depth in metres (`0` = land, `> 0` = depth below sea level) to `0..255`. */
export function encodeDepthMeters(depthMeters: number): number {
  if (!Number.isFinite(depthMeters) || depthMeters <= 0) return 0;
  if (depthMeters <= 90) {
    return Math.min(180, Math.max(1, Math.round(depthMeters * 2)));
  }
  if (depthMeters <= 390) {
    return Math.min(240, 180 + Math.round((depthMeters - 90) / 5));
  }
  if (depthMeters < 3_200) {
    return Math.min(254, 240 + Math.round((depthMeters - 390) / 200));
  }
  return 255;
}

/** Decodes a quantized depth code (`0..255`, continuous float supported for bilinear filtering) to metres. */
export function decodeDepthMeters(code: number): number {
  if (!Number.isFinite(code) || code <= 0) return 0;
  if (code <= 180) return code * 0.5;
  if (code <= 240) return 90 + (code - 180) * 5;
  if (code < 255) return 390 + (code - 240) * 200;
  return 4_000;
}

// ---------------------------------------------------------------------------
// Byte buffer / varint helpers
// ---------------------------------------------------------------------------

function writeUvarint(out: number[], value: number): void {
  let v = value >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
}

function writeSvarint(out: number[], value: number): void {
  const n = value | 0;
  const zz = ((n << 1) ^ (n >> 31)) >>> 0;
  writeUvarint(out, zz);
}

interface Cursor {
  pos: number;
}

function readUvarint(buf: Uint8Array, cur: Cursor): number | null {
  let result = 0;
  let shift = 0;
  while (cur.pos < buf.length) {
    const b = buf[cur.pos++];
    if (shift === 28 && b > 0x0f) return null;
    result |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return result >>> 0;
    shift += 7;
    if (shift > 28) return null;
  }
  return null;
}

function readSvarint(buf: Uint8Array, cur: Cursor): number | null {
  const zz = readUvarint(buf, cur);
  if (zz === null) return null;
  return (zz >>> 1) ^ -(zz & 1);
}

function readU16LE(buf: Uint8Array, off: number): number {
  return buf[off] | (buf[off + 1] << 8);
}

function readU32LE(buf: Uint8Array, off: number): number {
  return (buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) | (buf[off + 3] << 24)) >>> 0;
}

function writeU16LE(out: Uint8Array, off: number, val: number): void {
  out[off] = val & 0xff;
  out[off + 1] = (val >>> 8) & 0xff;
}

function writeU32LE(out: Uint8Array, off: number, val: number): void {
  out[off] = val & 0xff;
  out[off + 1] = (val >>> 8) & 0xff;
  out[off + 2] = (val >>> 16) & 0xff;
  out[off + 3] = (val >>> 24) & 0xff;
}

function matchMagic(buf: Uint8Array, a: number, b: number, c: number, d: number): boolean {
  return buf.length >= 4 && buf[0] === a && buf[1] === b && buf[2] === c && buf[3] === d;
}

// ---------------------------------------------------------------------------
// FODI — Global Quadtree Ocean Index
// ---------------------------------------------------------------------------

/** Packs an array of `4^zoom` 2-bit flags into a `FODI` binary buffer. */
export function encodeOceanDataIndex(
  zoom: number,
  cellFlags: Uint8Array,
  tierCaps?: { maxCoastZoom?: number; maxBathyZoom?: number },
): Uint8Array {
  if (!Number.isInteger(zoom) || zoom < 1 || zoom > 10) {
    throw new RangeError(`Unsupported FODI zoom: ${zoom}`);
  }
  const cells = (1 << zoom) * (1 << zoom);
  if (cellFlags.length !== cells) {
    throw new RangeError(`Expected ${cells} cell flags for z=${zoom}, got ${cellFlags.length}`);
  }
  const payloadBytes = cells >>> 2;
  const out = new Uint8Array(12 + payloadBytes);
  // "FODI"
  out[0] = 0x46;
  out[1] = 0x4f;
  out[2] = 0x44;
  out[3] = 0x49;
  out[4] = 1; // version
  out[5] = zoom;
  out[6] = Math.max(0, Math.min(20, Math.round(tierCaps?.maxCoastZoom ?? 0))) & 0xff;
  out[7] = Math.max(0, Math.min(20, Math.round(tierCaps?.maxBathyZoom ?? 0))) & 0xff;
  writeU32LE(out, 8, payloadBytes);
  for (let i = 0; i < payloadBytes; i++) {
    const base = i << 2;
    out[12 + i] =
      (cellFlags[base] & 0x3)
      | ((cellFlags[base + 1] & 0x3) << 2)
      | ((cellFlags[base + 2] & 0x3) << 4)
      | ((cellFlags[base + 3] & 0x3) << 6);
  }
  return out;
}

/** Decodes a `FODI` global quadtree ocean index, returning `null` if invalid or truncated. */
export function decodeOceanDataIndex(buf: Uint8Array): OceanDataIndex | null {
  if (buf.length < 12 || !matchMagic(buf, 0x46, 0x4f, 0x44, 0x49)) return null;
  if (buf[4] !== 1) return null;
  const zoom = buf[5];
  if (zoom < 1 || zoom > 10) return null;
  const maxCoastZoom = buf[6];
  const maxBathyZoom = buf[7];
  const tilesPerAxis = 1 << zoom;
  const expectedBytes = (tilesPerAxis * tilesPerAxis) >>> 2;
  const payloadBytes = readU32LE(buf, 8);
  if (payloadBytes !== expectedBytes || buf.length < 12 + payloadBytes) return null;
  return {
    zoom,
    tilesPerAxis,
    maxCoastZoom,
    maxBathyZoom,
    flags: buf.slice(12, 12 + payloadBytes),
  };
}

/** Reads the 2-bit flag for index cell `(x, y)` (wraps `x`, clamps `y`). */
export function queryOceanIndexCell(index: OceanDataIndex, x: number, y: number): OceanIndexFlagValue {
  const n = index.tilesPerAxis;
  const cx = ((x % n) + n) % n;
  const cy = Math.max(0, Math.min(n - 1, y));
  const cell = cy * n + cx;
  return ((index.flags[cell >>> 2] >>> ((cell & 0x3) << 1)) & 0x3) as OceanIndexFlagValue;
}

/**
 * Summarizes all `FODI` cells overlapping normalized Web Mercator bounds
 * `[u0, u1] x [v0, v1]` (handling antimeridian `u1 > 1` wrap).
 */
export function queryOceanIndexRange(
  index: OceanDataIndex,
  u0: number,
  u1: number,
  v0: number,
  v1: number,
): {
  readonly hasDeepOcean: boolean;
  readonly hasInland: boolean;
  readonly hasCoastal: boolean;
  readonly hasShallowOcean: boolean;
} {
  const n = index.tilesPerAxis;
  const loV = Math.max(0, Math.min(v0, v1));
  const hiV = Math.min(1, Math.max(v0, v1));
  const loU = Math.min(u0, u1);
  const hiU = Math.max(u0, u1);
  const y0 = Math.max(0, Math.min(n - 1, Math.floor(loV * n)));
  const y1 = Math.max(y0, Math.min(n - 1, Math.ceil(hiV * n) - 1));
  const x0 = Math.floor(loU * n);
  const x1 = Math.min(x0 + n - 1, Math.max(x0, Math.ceil(hiU * n) - 1));

  let mask = 0;
  for (let y = y0; y <= y1; y++) {
    const row = y * n;
    for (let xRaw = x0; xRaw <= x1; xRaw++) {
      const x = ((xRaw % n) + n) % n;
      const cell = row + x;
      const flag = (index.flags[cell >>> 2] >>> ((cell & 0x3) << 1)) & 0x3;
      mask |= 1 << flag;
      if (mask === 0xf) break;
    }
    if (mask === 0xf) break;
  }
  return {
    hasDeepOcean: (mask & (1 << OceanIndexFlag.DEEP_OCEAN)) !== 0,
    hasInland: (mask & (1 << OceanIndexFlag.INLAND)) !== 0,
    hasCoastal: (mask & (1 << OceanIndexFlag.COASTAL)) !== 0,
    hasShallowOcean: (mask & (1 << OceanIndexFlag.SHALLOW_OPEN_OCEAN)) !== 0,
  };
}

// ---------------------------------------------------------------------------
// FODC — 4x4 Coastline Supertile
// ---------------------------------------------------------------------------

/** Encodes a `span x span` grid of decoded ocean tiles into a `FODC` binary buffer. */
export function encodeCoastlineSupertile(supertile: CoastlineSupertile): Uint8Array {
  const { zoom, span, extent, sx, sy, tiles } = supertile;
  if (!Number.isInteger(span) || span < 1 || span > MAX_SUPERTILE_SPAN) {
    throw new RangeError(`Invalid FODC supertile span: ${span}`);
  }
  if (tiles.length !== span * span) {
    throw new RangeError(`Expected ${span * span} tiles, got ${tiles.length}`);
  }
  const body: number[] = [];
  for (let i = 0; i < tiles.length; i++) {
    const tile = tiles[i];
    if (tile.kind === "land") {
      body.push(0);
    } else if (tile.kind === "ocean") {
      body.push(1);
    } else {
      body.push(2);
      const rings = tile.rings;
      writeUvarint(body, rings.length);
      for (let r = 0; r < rings.length; r++) {
        const ring = rings[r];
        const vertexCount = ring.length >>> 1;
        writeUvarint(body, vertexCount);
        let px = 0;
        let py = 0;
        for (let v = 0; v < vertexCount; v++) {
          const x = Math.round(ring[v * 2]);
          const y = Math.round(ring[v * 2 + 1]);
          writeSvarint(body, x - px);
          writeSvarint(body, y - py);
          px = x;
          py = y;
        }
      }
    }
  }
  const out = new Uint8Array(16 + body.length);
  // "FODC"
  out[0] = 0x46;
  out[1] = 0x4f;
  out[2] = 0x44;
  out[3] = 0x43;
  out[4] = 1; // version
  out[5] = zoom & 0xff;
  out[6] = span & 0xff;
  out[7] = 0; // flags
  writeU16LE(out, 8, extent);
  writeU16LE(out, 10, sx);
  writeU16LE(out, 12, sy);
  writeU16LE(out, 14, 0);
  out.set(body, 16);
  return out;
}

/** Decodes a `FODC` 4x4 coastline supertile, returning `null` if invalid or truncated. */
export function decodeCoastlineSupertile(buf: Uint8Array): CoastlineSupertile | null {
  if (buf.length < 16 || !matchMagic(buf, 0x46, 0x4f, 0x44, 0x43)) return null;
  if (buf[4] !== 1) return null;
  const zoom = buf[5];
  const span = buf[6];
  if (span < 1 || span > MAX_SUPERTILE_SPAN) return null;
  const extent = readU16LE(buf, 8);
  if (extent < 1) return null;
  const sx = readU16LE(buf, 10);
  const sy = readU16LE(buf, 12);

  const cur: Cursor = { pos: 16 };
  const tileCount = span * span;
  const tiles: DecodedOceanTile[] = [];
  for (let t = 0; t < tileCount; t++) {
    if (cur.pos >= buf.length) return null;
    const kindByte = buf[cur.pos++];
    if (kindByte === 0) {
      tiles.push({ extent, rings: [], kind: "land" });
    } else if (kindByte === 1) {
      tiles.push({ extent, rings: [], kind: "ocean" });
    } else if (kindByte === 2) {
      const ringCount = readUvarint(buf, cur);
      if (ringCount === null || ringCount > MAX_RINGS_PER_TILE) return null;
      const rings: Int16Array[] = [];
      for (let r = 0; r < ringCount; r++) {
        const vertexCount = readUvarint(buf, cur);
        if (vertexCount === null || vertexCount > MAX_VERTICES_PER_RING) return null;
        // Minimum 2 bytes per vertex (at least 1 byte each for dx and dy).
        if (cur.pos + vertexCount * 2 > buf.length) return null;
        const coords = new Int16Array(vertexCount * 2);
        let px = 0;
        let py = 0;
        for (let v = 0; v < vertexCount; v++) {
          const dx = readSvarint(buf, cur);
          const dy = readSvarint(buf, cur);
          if (dx === null || dy === null) return null;
          px += dx;
          py += dy;
          if (px < -32768 || px > 32767 || py < -32768 || py > 32767) return null;
          coords[v * 2] = px;
          coords[v * 2 + 1] = py;
        }
        if (vertexCount >= 3) rings.push(coords);
      }
      tiles.push({ extent, rings, kind: rings.length > 0 ? "coastal" : "land" });
    } else {
      return null;
    }
  }
  return { zoom, span, extent, sx, sy, tiles };
}

// ---------------------------------------------------------------------------
// FODB — 4x4 Bathymetry Supertile
// ---------------------------------------------------------------------------

/** Builds a `BathymetryTile` from a `size x size` grid of quantized `0..255` codes (collapses uniform tiles). */
export function createBathymetryTile(size: number, samples: Uint8Array): BathymetryTile {
  if (samples.length !== size * size) {
    throw new RangeError(`Expected ${size * size} bathymetry samples, got ${samples.length}`);
  }
  let minCode = 255;
  let maxCode = 0;
  for (let i = 0; i < samples.length; i++) {
    const c = samples[i];
    if (c < minCode) minCode = c;
    if (c > maxCode) maxCode = c;
  }
  if (minCode === maxCode) {
    return { size, uniformCode: minCode, samples: null, minCode, maxCode };
  }
  return { size, uniformCode: null, samples, minCode, maxCode };
}

/** Creates a uniform `BathymetryTile` (e.g. pure land `0` or abyssal ocean `255`). */
export function createUniformBathymetryTile(size: number, code: number): BathymetryTile {
  const c = Math.max(0, Math.min(255, Math.round(code)));
  return { size, uniformCode: c, samples: null, minCode: c, maxCode: c };
}

/** Encodes a `span x span` grid of bathymetry tiles into a `FODB` binary buffer. */
export function encodeBathymetrySupertile(supertile: BathymetrySupertile): Uint8Array {
  const { zoom, span, tileSize, sx, sy, tiles } = supertile;
  if (!Number.isInteger(span) || span < 1 || span > MAX_SUPERTILE_SPAN) {
    throw new RangeError(`Invalid FODB supertile span: ${span}`);
  }
  if (!Number.isInteger(tileSize) || tileSize < 1 || tileSize > MAX_BATHY_TILE_SIZE) {
    throw new RangeError(`Invalid FODB tile size: ${tileSize}`);
  }
  if (tiles.length !== span * span) {
    throw new RangeError(`Expected ${span * span} tiles, got ${tiles.length}`);
  }
  const gridBytes = tileSize * tileSize;
  let totalBytes = 16;
  for (let i = 0; i < tiles.length; i++) {
    const t = tiles[i];
    totalBytes += t.uniformCode !== null ? 2 : 1 + gridBytes;
  }
  const out = new Uint8Array(totalBytes);
  // "FODB"
  out[0] = 0x46;
  out[1] = 0x4f;
  out[2] = 0x44;
  out[3] = 0x42;
  out[4] = 1; // version
  out[5] = zoom & 0xff;
  out[6] = span & 0xff;
  out[7] = tileSize & 0xff;
  writeU16LE(out, 8, sx);
  writeU16LE(out, 10, sy);
  writeU32LE(out, 12, 0);

  let pos = 16;
  for (let i = 0; i < tiles.length; i++) {
    const t = tiles[i];
    if (t.uniformCode !== null) {
      out[pos++] = 0;
      out[pos++] = t.uniformCode & 0xff;
    } else if (t.samples && t.samples.length === gridBytes) {
      out[pos++] = 1;
      out.set(t.samples, pos);
      pos += gridBytes;
    } else {
      throw new Error(`Bathymetry tile ${i} has invalid sample buffer length`);
    }
  }
  return out;
}

/** Decodes a `FODB` 4x4 bathymetry supertile, returning `null` if invalid or truncated. */
export function decodeBathymetrySupertile(buf: Uint8Array): BathymetrySupertile | null {
  if (buf.length < 16 || !matchMagic(buf, 0x46, 0x4f, 0x44, 0x42)) return null;
  if (buf[4] !== 1) return null;
  const zoom = buf[5];
  const span = buf[6];
  const tileSize = buf[7];
  if (span < 1 || span > MAX_SUPERTILE_SPAN) return null;
  if (tileSize < 1 || tileSize > MAX_BATHY_TILE_SIZE) return null;
  const sx = readU16LE(buf, 8);
  const sy = readU16LE(buf, 10);

  const gridBytes = tileSize * tileSize;
  const tileCount = span * span;
  const tiles: BathymetryTile[] = [];
  let pos = 16;
  for (let i = 0; i < tileCount; i++) {
    if (pos >= buf.length) return null;
    const mode = buf[pos++];
    if (mode === 0) {
      if (pos >= buf.length) return null;
      const code = buf[pos++];
      tiles.push(createUniformBathymetryTile(tileSize, code));
    } else if (mode === 1) {
      if (pos + gridBytes > buf.length) return null;
      const samples = buf.slice(pos, pos + gridBytes);
      pos += gridBytes;
      tiles.push(createBathymetryTile(tileSize, samples));
    } else {
      return null;
    }
  }
  return { zoom, span, tileSize, sx, sy, tiles };
}
