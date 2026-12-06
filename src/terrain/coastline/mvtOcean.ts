/**
 * Minimal zero-dependency Mapbox Vector Tile (MVT v2) ocean polygon decoder.
 * Extracts only polygon rings from the `water` layer with `class === "ocean"`
 * (OpenMapTiles / OpenFreeMap schema) or the `ocean` layer (Shortbread schema).
 */

export const MVT_DEFAULT_EXTENT = 4096;
const MAX_SAFE_INT16_EXTENT = 16384;

export type CoastlineTileKind = "ocean" | "land" | "coastal";

export interface DecodedOceanTile {
  readonly extent: number;
  /** Flattened closed rings as alternating `[x0, y0, x1, y1, ...]` in MVT tile units. */
  readonly rings: readonly Int16Array[];
  readonly kind: CoastlineTileKind;
}

interface Cursor {
  pos: number;
}

let sharedUtf8Decoder: { decode(input: Uint8Array): string } | null = null;

function readVarint(buf: Uint8Array, cursor: Cursor): number {
  let result = 0;
  let shift = 0;
  const len = buf.length;
  while (cursor.pos < len) {
    const byte = buf[cursor.pos++];
    if (shift < 32) {
      result |= (byte & 0x7f) << shift;
    }
    if ((byte & 0x80) === 0) return result >>> 0;
    shift += 7;
    if (shift > 63) break;
  }
  return result >>> 0;
}

function skipField(buf: Uint8Array, cursor: Cursor, wireType: number): void {
  if (wireType === 0) {
    readVarint(buf, cursor);
  } else if (wireType === 1) {
    cursor.pos += 8;
  } else if (wireType === 2) {
    const length = readVarint(buf, cursor);
    cursor.pos += length;
  } else if (wireType === 5) {
    cursor.pos += 4;
  } else {
    cursor.pos = buf.length;
  }
}

function decodeUtf8(buf: Uint8Array, start: number, end: number): string {
  // Fast ASCII path covers all MVT layer names, keys, and water classes.
  let ascii = true;
  for (let i = start; i < end; i++) {
    if (buf[i] >= 0x80) {
      ascii = false;
      break;
    }
  }
  if (ascii) {
    let out = "";
    for (let i = start; i < end; i++) out += String.fromCharCode(buf[i]);
    return out;
  }
  if (!sharedUtf8Decoder) sharedUtf8Decoder = new TextDecoder();
  return sharedUtf8Decoder.decode(buf.subarray(start, end));
}

/**
 * Fast scan for MVT Layer field 1 (`name`) without allocating or decoding any
 * features, keys, or values. In almost all PBF tiles field 1 is at byte 0,
 * allowing non-ocean layers (`building`, `transportation`, `poi`, etc.) to be
 * skipped in O(1) time.
 */
function findMvtLayerName(layerBuf: Uint8Array): string {
  const lc: Cursor = { pos: 0 };
  const len = layerBuf.length;
  while (lc.pos < len) {
    const ltag = readVarint(layerBuf, lc);
    const lf = ltag >>> 3;
    const lw = ltag & 7;
    if (lf === 1 && lw === 2) {
      const n = readVarint(layerBuf, lc);
      const end = Math.min(len, lc.pos + n);
      return decodeUtf8(layerBuf, lc.pos, end);
    }
    skipField(layerBuf, lc, lw);
  }
  return "";
}

function parseMvtValue(buf: Uint8Array): string | null {
  const cursor: Cursor = { pos: 0 };
  while (cursor.pos < buf.length) {
    const tag = readVarint(buf, cursor);
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1 && wire === 2) {
      const length = readVarint(buf, cursor);
      const start = cursor.pos;
      const end = Math.min(buf.length, start + length);
      return decodeUtf8(buf, start, end);
    }
    skipField(buf, cursor, wire);
  }
  return null;
}

function clampInt16(v: number): number {
  return v < -32768 ? -32768 : v > 32767 ? 32767 : v;
}

function packRingInt16(coords: number[], scale: number): Int16Array {
  const out = new Int16Array(coords.length);
  if (scale === 1) {
    for (let i = 0; i < coords.length; i++) out[i] = clampInt16(coords[i]);
  } else {
    for (let i = 0; i < coords.length; i++) out[i] = clampInt16(Math.round(coords[i] * scale));
  }
  return out;
}

/**
 * Decodes raw MVT geometry bytes (zigzag delta-encoded MoveTo/LineTo/ClosePath commands)
 * into closed polygon rings. Optional `coordScale` normalises large tile extents (> 16384)
 * safely into Int16 range without overflow.
 */
export function decodeMvtPolygonRings(geom: Uint8Array, coordScale = 1): Int16Array[] {
  const cursor: Cursor = { pos: 0 };
  const rings: Int16Array[] = [];
  let x = 0;
  let y = 0;
  let coords: number[] | null = null;
  const len = geom.length;

  while (cursor.pos < len) {
    const cmdInt = readVarint(geom, cursor);
    const cmd = cmdInt & 7;
    const count = cmdInt >>> 3;
    if (cmd === 1) {
      // MoveTo starts a new ring.
      for (let i = 0; i < count && cursor.pos < len; i++) {
        const dx = readVarint(geom, cursor);
        const dy = readVarint(geom, cursor);
        x += (dx >>> 1) ^ -(dx & 1);
        y += (dy >>> 1) ^ -(dy & 1);
        coords = [x, y];
      }
    } else if (cmd === 2) {
      // LineTo extends the current ring.
      for (let i = 0; i < count && cursor.pos < len; i++) {
        const dx = readVarint(geom, cursor);
        const dy = readVarint(geom, cursor);
        x += (dx >>> 1) ^ -(dx & 1);
        y += (dy >>> 1) ^ -(dy & 1);
        if (coords) coords.push(x, y);
      }
    } else if (cmd === 7) {
      // ClosePath finishes the current ring.
      if (coords && coords.length >= 6) {
        rings.push(packRingInt16(coords, coordScale));
      }
      coords = null;
    } else {
      break;
    }
  }
  return rings;
}

/** Point-in-polygon (even-odd rule) for decoded MVT ocean rings. */
export function pointInOceanRings(px: number, py: number, rings: readonly Int16Array[]): boolean {
  let inside = false;
  for (let r = 0; r < rings.length; r++) {
    const ring = rings[r];
    const n = ring.length;
    if (n < 6) continue;
    let xj = ring[n - 2];
    let yj = ring[n - 1];
    for (let i = 0; i < n; i += 2) {
      const xi = ring[i];
      const yi = ring[i + 1];
      if (((yi > py) !== (yj > py)) && (px < ((xj - xi) * (py - yi)) / (yj - yi) + xi)) {
        inside = !inside;
      }
      xj = xi;
      yj = yi;
    }
  }
  return inside;
}

/**
 * Classifies a tile's decoded ocean rings as pure `"land"`, pure `"ocean"`, or `"coastal"`.
 * Pure `"ocean"` requires that no ring edge crosses the interior `(0, extent)^2` and
 * the tile centre lies inside the ocean polygon.
 */
export function classifyOceanRings(rings: readonly Int16Array[], extent = MVT_DEFAULT_EXTENT): CoastlineTileKind {
  if (rings.length === 0) return "land";
  const max = extent;
  let hasInteriorBoundary = false;

  for (let r = 0; r < rings.length; r++) {
    const ring = rings[r];
    const n = ring.length;
    if (n < 6) continue;
    let ax = ring[n - 2];
    let ay = ring[n - 1];
    for (let i = 0; i < n; i += 2) {
      const bx = ring[i];
      const by = ring[i + 1];
      // Skip segments that lie wholly outside one side of the tile square.
      if (!((ax <= 0 && bx <= 0) || (ax >= max && bx >= max) || (ay <= 0 && by <= 0) || (ay >= max && by >= max))) {
        // Check if segment actually intersects the open interior (0, max)^2 via Liang-Barsky.
        if (segmentIntersectsOpenSquare(ax, ay, bx, by, max)) {
          hasInteriorBoundary = true;
          break;
        }
      }
      ax = bx;
      ay = by;
    }
    if (hasInteriorBoundary) break;
  }

  if (hasInteriorBoundary) return "coastal";
  return pointInOceanRings(extent * 0.5, extent * 0.5, rings) ? "ocean" : "land";
}

function segmentIntersectsOpenSquare(x0: number, y0: number, x1: number, y1: number, max: number): boolean {
  const dx = x1 - x0;
  const dy = y1 - y0;
  let t0 = 0;
  let t1 = 1;
  const clip = (p: number, q: number): boolean => {
    if (p === 0) return q > 0;
    const r = q / p;
    if (p < 0) {
      if (r >= t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r <= t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  return clip(-dx, x0) && clip(dx, max - x0) && clip(-dy, y0) && clip(dy, max - y0) && t0 < t1;
}

/**
 * Decodes raw ocean polygon geometry bytes directly (used by the bundled global z = 2 pack).
 */
export function decodeRawOceanGeometry(geom: Uint8Array, extent = MVT_DEFAULT_EXTENT): DecodedOceanTile {
  const normalizedExtent = extent > MAX_SAFE_INT16_EXTENT ? MVT_DEFAULT_EXTENT : extent;
  const coordScale = normalizedExtent / extent;
  const rings = geom.length > 0 ? decodeMvtPolygonRings(geom, coordScale) : [];
  return { extent: normalizedExtent, rings, kind: classifyOceanRings(rings, normalizedExtent) };
}

/**
 * Extracts and decodes ocean polygons from a full Mapbox Vector Tile (`.pbf`) buffer.
 * Supports both OpenMapTiles (`water` layer with `class === "ocean"`) and
 * Shortbread (`ocean` layer). Stops after the first ocean-bearing layer so dual-schema
 * tiles cannot XOR ocean polygons into land or mix differing extents.
 */
export function decodeMvtOceanTile(pbf: Uint8Array): DecodedOceanTile {
  const cursor: Cursor = { pos: 0 };
  const rings: Int16Array[] = [];
  let extent = MVT_DEFAULT_EXTENT;

  while (cursor.pos < pbf.length) {
    const tag = readVarint(pbf, cursor);
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field !== 3 || wire !== 2) {
      skipField(pbf, cursor, wire);
      continue;
    }
    const layerLen = readVarint(pbf, cursor);
    const layerEnd = Math.min(pbf.length, cursor.pos + layerLen);
    const layerBuf = pbf.subarray(cursor.pos, layerEnd);
    cursor.pos = layerEnd;

    // Skip non-ocean layers immediately without allocating features/keys/values.
    const layerName = findMvtLayerName(layerBuf);
    if (layerName !== "water" && layerName !== "ocean") continue;

    const lc: Cursor = { pos: 0 };
    let layerExtent = MVT_DEFAULT_EXTENT;
    const keys: string[] = [];
    const values: (string | null)[] = [];
    const features: Uint8Array[] = [];

    while (lc.pos < layerBuf.length) {
      const ltag = readVarint(layerBuf, lc);
      const lf = ltag >>> 3;
      const lw = ltag & 7;
      if (lf === 2 && lw === 2) {
        const n = readVarint(layerBuf, lc);
        const end = Math.min(layerBuf.length, lc.pos + n);
        features.push(layerBuf.subarray(lc.pos, end));
        lc.pos = end;
      } else if (lf === 3 && lw === 2) {
        const n = readVarint(layerBuf, lc);
        const end = Math.min(layerBuf.length, lc.pos + n);
        keys.push(decodeUtf8(layerBuf, lc.pos, end));
        lc.pos = end;
      } else if (lf === 4 && lw === 2) {
        const n = readVarint(layerBuf, lc);
        const end = Math.min(layerBuf.length, lc.pos + n);
        values.push(parseMvtValue(layerBuf.subarray(lc.pos, end)));
        lc.pos = end;
      } else if (lf === 5 && lw === 0) {
        layerExtent = readVarint(layerBuf, lc) || MVT_DEFAULT_EXTENT;
      } else {
        skipField(layerBuf, lc, lw);
      }
    }

    const requireOceanClass = layerName === "water";
    const classKeyIndex = requireOceanClass ? keys.indexOf("class") : -1;
    if (requireOceanClass && classKeyIndex < 0) continue;

    const normalizedExtent = layerExtent > MAX_SAFE_INT16_EXTENT ? MVT_DEFAULT_EXTENT : layerExtent;
    const coordScale = normalizedExtent / layerExtent;
    const layerRings: Int16Array[] = [];

    for (let f = 0; f < features.length; f++) {
      const fb = features[f];
      const fc: Cursor = { pos: 0 };
      let geomType = 0;
      let isOceanFeature = !requireOceanClass;
      let geomBuf: Uint8Array | null = null;

      while (fc.pos < fb.length) {
        const ftag = readVarint(fb, fc);
        const ff = ftag >>> 3;
        const fw = ftag & 7;
        if (ff === 2 && fw === 2) {
          const n = readVarint(fb, fc);
          const end = Math.min(fb.length, fc.pos + n);
          while (fc.pos < end) {
            const kIdx = readVarint(fb, fc);
            if (fc.pos >= end) break;
            const vIdx = readVarint(fb, fc);
            if (requireOceanClass && kIdx === classKeyIndex && values[vIdx] === "ocean") {
              isOceanFeature = true;
            }
          }
          fc.pos = end;
        } else if (ff === 3 && fw === 0) {
          geomType = readVarint(fb, fc);
        } else if (ff === 4 && fw === 2) {
          const n = readVarint(fb, fc);
          const end = Math.min(fb.length, fc.pos + n);
          geomBuf = fb.subarray(fc.pos, end);
          fc.pos = end;
        } else {
          skipField(fb, fc, fw);
        }
      }

      // MVT GeomType 3 = POLYGON
      if (geomType === 3 && isOceanFeature && geomBuf) {
        const decoded = decodeMvtPolygonRings(geomBuf, coordScale);
        for (let r = 0; r < decoded.length; r++) layerRings.push(decoded[r]);
      }
    }

    if (layerRings.length > 0) {
      extent = normalizedExtent;
      for (let r = 0; r < layerRings.length; r++) rings.push(layerRings[r]);
      // Stop after the first ocean-bearing layer to avoid dual-schema XOR inversion.
      break;
    }
  }

  return { extent, rings, kind: classifyOceanRings(rings, extent) };
}
