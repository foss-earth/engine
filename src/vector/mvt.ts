import { readUtf8, readVarint, skipField, zigzag, type PbfCursor } from "./pbf.js";

export const MVT_DEFAULT_EXTENT = 4096;
const MAX_PATH_VERTS = 8000;
const MAX_FEATURES = 20000;

export type MvtGeomType = 1 | 2 | 3;

export interface MvtPath {
  /** Interleaved tile x,y. */
  xy: Int16Array;
  closed: boolean;
}

export interface MvtFeature {
  /** Optional MVT feature id (field 1), when present and within JS safe integer range. */
  id?: number;
  type: MvtGeomType;
  properties: Record<string, string | number | boolean>;
  paths: MvtPath[];
}

export interface MvtLayer {
  name: string;
  extent: number;
  features: MvtFeature[];
}

const KEEP_KEYS = new Set([
  "class", "subclass", "brunnel", "layer", "ramp", "oneway", "indoor",
  "name", "name:latin", "name:en", "ref", "rank", "capital",
  "render_height", "render_min_height", "hide_3d",
  // Boundary (country/state/county), airport, peak, and semantic-ID attributes.
  "admin_level", "adm0_l", "adm0_r", "maritime", "disputed",
  "iata", "icao", "ele", "wikidata", "iso_a2", "population", "intermittent",
  // Shortbread 1.1 (VersaTiles) equivalents.
  "kind", "name_en", "bridge", "tunnel", "link", "service",
  "height", "min_height", "amenity", "tourism", "shop", "leisure", "highway",
]);

function clampInt16(value: number): number {
  if (value < -32768) return -32768;
  if (value > 32767) return 32767;
  return value;
}

function pack(coords: number[]): Int16Array {
  const out = new Int16Array(coords.length);
  for (let i = 0; i < coords.length; i++) out[i] = clampInt16(coords[i]);
  return out;
}

/** Mapbox Vector Tile geometry commands into paths. */
export function decodeMvtGeometry(geom: Uint8Array): MvtPath[] {
  const cursor: PbfCursor = { pos: 0 };
  const paths: MvtPath[] = [];
  let x = 0;
  let y = 0;
  let current: number[] | null = null;
  const flush = (closed: boolean): void => {
    if (!current || current.length < 2) {
      current = null;
      return;
    }
    paths.push({ xy: pack(current), closed });
    current = null;
  };
  const end = geom.length;
  while (cursor.pos < end) {
    const command = readVarint(geom, cursor);
    const id = command & 7;
    const count = command >>> 3;
    if (id === 1) {
      flush(false);
      for (let i = 0; i < count && cursor.pos < end; i++) {
        x += zigzag(readVarint(geom, cursor));
        y += zigzag(readVarint(geom, cursor));
        if (i > 0 && current && current.length >= 2) {
          paths.push({ xy: pack(current), closed: false });
        }
        current = [x, y];
      }
    } else if (id === 2) {
      if (!current) current = [];
      for (let i = 0; i < count && cursor.pos < end && current.length < MAX_PATH_VERTS * 2; i++) {
        x += zigzag(readVarint(geom, cursor));
        y += zigzag(readVarint(geom, cursor));
        current.push(x, y);
      }
    } else if (id === 7) {
      flush(true);
    } else {
      break;
    }
  }
  flush(false);
  return paths;
}

function readValue(buf: Uint8Array): string | number | boolean | null {
  const cursor: PbfCursor = { pos: 0 };
  while (cursor.pos < buf.length) {
    const tag = readVarint(buf, cursor);
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1 && wire === 2) {
      const length = readVarint(buf, cursor);
      const start = cursor.pos;
      cursor.pos = Math.min(buf.length, start + length);
      return readUtf8(buf, start, cursor.pos);
    }
    if (field === 2 && wire === 5) {
      const value = new DataView(buf.buffer, buf.byteOffset + cursor.pos, 4).getFloat32(0, true);
      cursor.pos += 4;
      return value;
    }
    if (field === 3 && wire === 1) {
      const value = new DataView(buf.buffer, buf.byteOffset + cursor.pos, 8).getFloat64(0, true);
      cursor.pos += 8;
      return value;
    }
    if (wire === 0 && (field === 4 || field === 5 || field === 6)) {
      const value = readVarint(buf, cursor);
      if (value > Number.MAX_SAFE_INTEGER) return null;
      return field === 6 ? zigzag(value) : value;
    }
    if (field === 7 && wire === 0) return readVarint(buf, cursor) !== 0;
    skipField(buf, cursor, wire);
  }
  return null;
}

function layerName(buf: Uint8Array, start: number, end: number): string {
  const cursor: PbfCursor = { pos: start };
  while (cursor.pos < end) {
    const tag = readVarint(buf, cursor);
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1 && wire === 2) {
      const length = readVarint(buf, cursor);
      const from = cursor.pos;
      return readUtf8(buf, from, Math.min(end, from + length));
    }
    skipField(buf, cursor, wire);
  }
  return "";
}

function decodeLayer(buf: Uint8Array, start: number, end: number): MvtLayer {
  const cursor: PbfCursor = { pos: start };
  let name = "";
  let extent = MVT_DEFAULT_EXTENT;
  const keys: (string | null)[] = [];
  const valueSlices: { start: number; end: number }[] = [];
  const featureSlices: { start: number; end: number }[] = [];
  while (cursor.pos < end) {
    const tag = readVarint(buf, cursor);
    const field = tag >>> 3;
    const wire = tag & 7;
    if (wire === 2 && (field === 1 || field === 2 || field === 3 || field === 4)) {
      const length = readVarint(buf, cursor);
      const from = cursor.pos;
      const to = Math.min(end, from + length);
      cursor.pos = to;
      if (field === 1) name = readUtf8(buf, from, to);
      else if (field === 3) {
        const text = readUtf8(buf, from, to);
        keys.push(KEEP_KEYS.has(text) ? text : null);
      } else if (field === 4) valueSlices.push({ start: from, end: to });
      else featureSlices.push({ start: from, end: to });
    } else if (field === 5 && wire === 0) {
      extent = readVarint(buf, cursor) || MVT_DEFAULT_EXTENT;
    } else {
      skipField(buf, cursor, wire);
    }
  }
  const features: MvtFeature[] = [];
  const limit = Math.min(featureSlices.length, MAX_FEATURES);
  for (let index = 0; index < limit; index++) {
    const slice = featureSlices[index];
    const feature = decodeFeature(buf, slice.start, slice.end, keys, valueSlices);
    if (feature.paths.length > 0) features.push(feature);
  }
  return { name, extent, features };
}

function decodeFeature(
  buf: Uint8Array,
  start: number,
  end: number,
  keys: readonly (string | null)[],
  valueSlices: readonly { start: number; end: number }[],
): MvtFeature {
  const cursor: PbfCursor = { pos: start };
  let id: number | undefined;
  let type: MvtGeomType = 2;
  let sawType = false;
  const tags: number[] = [];
  let geometry: Uint8Array | null = null;
  while (cursor.pos < end) {
    const tag = readVarint(buf, cursor);
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 1 && wire === 0) {
      const rawId = readVarint(buf, cursor);
      if (rawId > 0 && rawId <= Number.MAX_SAFE_INTEGER) id = rawId;
    } else if (field === 2 && wire === 2) {
      const length = readVarint(buf, cursor);
      const stop = Math.min(end, cursor.pos + length);
      while (cursor.pos < stop) tags.push(readVarint(buf, cursor));
    } else if (field === 2 && wire === 0) {
      tags.push(readVarint(buf, cursor));
    } else if (field === 3 && wire === 0) {
      const value = readVarint(buf, cursor);
      if (value === 1 || value === 2 || value === 3) {
        type = value;
        sawType = true;
      }
    } else if (field === 4 && wire === 2) {
      const length = readVarint(buf, cursor);
      const from = cursor.pos;
      const to = Math.min(end, from + length);
      geometry = buf.subarray(from, to);
      cursor.pos = to;
    } else {
      skipField(buf, cursor, wire);
    }
  }
  const properties: Record<string, string | number | boolean> = {};
  for (let i = 0; i + 1 < tags.length; i += 2) {
    const key = keys[tags[i]];
    const slice = valueSlices[tags[i + 1]];
    if (!key || !slice) continue;
    const value = readValue(buf.subarray(slice.start, slice.end));
    if (value !== null) properties[key] = value;
  }
  const paths = geometry && geometry.length > 0 ? decodeMvtGeometry(geometry) : [];
  if (!sawType) {
    if (paths.length > 0 && paths.every(path => path.closed)) type = 3;
    else if (paths.length > 0 && paths.every(path => path.xy.length === 2)) type = 1;
  }
  return id !== undefined ? { id, type, properties, paths } : { type, properties, paths };
}

/**
 * Decode the named layers of an MVT tile. Other layers are skipped after their name.
 * Only the key allow-list is retained, so translated `name:*` dictionaries are not kept.
 */
export function decodeMvtLayers(buf: Uint8Array, names: ReadonlySet<string>): MvtLayer[] {
  const cursor: PbfCursor = { pos: 0 };
  const layers: MvtLayer[] = [];
  while (cursor.pos < buf.length) {
    const tag = readVarint(buf, cursor);
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 3 && wire === 2) {
      const length = readVarint(buf, cursor);
      const start = cursor.pos;
      const end = Math.min(buf.length, start + length);
      cursor.pos = end;
      if (names.has(layerName(buf, start, end))) layers.push(decodeLayer(buf, start, end));
    } else {
      skipField(buf, cursor, wire);
    }
  }
  return layers;
}
