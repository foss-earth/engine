import type { TileCoord } from "./tileMath.js";

/** Default static GitHub Pages roots published by `foss-earth/gazetteer`. */
export const DEFAULT_GNIS_BASE_URL = "https://foss-earth.github.io/gazetteer-data/gnis/v1";
export const DEFAULT_PLSS_BASE_URL = "https://foss-earth.github.io/gazetteer-data/plss/v1";

/** Binary magic tags shared verbatim with `foss-earth/gazetteer` static packers. */
export const GNIS_BINARY_MAGIC = "FEGN";
export const PLSS_BINARY_MAGIC = "FEPL";

export const GNIS_CATEGORY_NAMES = [
  "summit",
  "ridge",
  "valley",
  "canyon",
  "cape",
  "island",
  "water",
  "stream",
  "spring",
  "waterfall",
  "glacier",
  "other",
] as const;

export type GnisCategory = (typeof GNIS_CATEGORY_NAMES)[number];

export interface GnisFeature {
  lonDeg: number;
  latDeg: number;
  name: string;
  category: GnisCategory;
  /** Cartographic prominence rank (`1` = most prominent, `20` = local detail). */
  rank: number;
  /** Elevation in metres when known, otherwise `null`. */
  elevationMeters: number | null;
}

export interface PlssLabel {
  x: number;
  y: number;
  text: string;
}

export interface PlssTileData {
  extent: number;
  lines: Int16Array[];
  labels: PlssLabel[];
}

export interface StaticTileManifest {
  schemaVersion?: number;
  dataset?: string;
  minZoom: number;
  maxZoom: number;
  tilePaths: string[];
}

const textDecoder = new TextDecoder("utf-8");

function readMagic(bytes: Uint8Array): string {
  if (bytes.byteLength < 4) return "";
  return String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
}

/**
 * Decode a compact `FEGN` v1 binary GNIS tile into physical landform and hydro
 * label records. Matches the exact wire format produced by `foss-earth/gazetteer`.
 */
export function decodeGnisTile(buf: ArrayBuffer | Uint8Array): GnisFeature[] {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (bytes.byteLength < 16 || readMagic(bytes) !== GNIS_BINARY_MAGIC) return [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint16(4, true);
  if (version !== 1) return [];
  const count = view.getUint32(8, true);
  const strByteLen = view.getUint32(12, true);
  const strStart = 16;
  const recStart = strStart + strByteLen;
  if (recStart + count * 20 > bytes.byteLength) return [];

  const strBytes = bytes.subarray(strStart, recStart);
  const out: GnisFeature[] = [];
  for (let i = 0; i < count; i++) {
    const off = recStart + i * 20;
    const lonDeg = view.getFloat32(off, true);
    const latDeg = view.getFloat32(off + 4, true);
    const nameOffset = view.getUint32(off + 8, true);
    const nameLength = view.getUint16(off + 12, true);
    const categoryIdx = view.getUint8(off + 14);
    const rank = view.getUint8(off + 15);
    const elevRaw = view.getInt16(off + 16, true);
    if (nameOffset + nameLength > strBytes.byteLength) continue;
    const name = textDecoder.decode(strBytes.subarray(nameOffset, nameOffset + nameLength));
    if (!name) continue;
    out.push({
      lonDeg,
      latDeg,
      name,
      category: GNIS_CATEGORY_NAMES[categoryIdx] ?? "other",
      rank: Math.max(1, rank),
      elevationMeters: elevRaw === -32768 ? null : elevRaw,
    });
  }
  return out;
}

/**
 * Decode a compact `FEPL` v1 binary BLM PLSS Township/Range tile into tile-local
 * grid polylines and township labels. Matches `foss-earth/gazetteer`.
 */
export function decodePlssTile(buf: ArrayBuffer | Uint8Array): PlssTileData {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (bytes.byteLength < 16 || readMagic(bytes) !== PLSS_BINARY_MAGIC) {
    return { extent: 4096, lines: [], labels: [] };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint16(4, true);
  if (version !== 1) return { extent: 4096, lines: [], labels: [] };
  const extent = view.getUint16(6, true) || 4096;
  const lineCount = view.getUint32(8, true);
  const labelCount = view.getUint32(12, true);
  let pos = 16;

  const lines: Int16Array[] = [];
  for (let i = 0; i < lineCount; i++) {
    if (pos + 2 > bytes.byteLength) break;
    const ptCount = view.getUint16(pos, true);
    pos += 2;
    const coordsBytes = ptCount * 4;
    if (pos + coordsBytes > bytes.byteLength) break;
    const line = new Int16Array(ptCount * 2);
    for (let j = 0; j < ptCount * 2; j++) {
      line[j] = view.getInt16(pos + j * 2, true);
    }
    pos += coordsBytes;
    if (ptCount >= 2) lines.push(line);
  }

  const labels: PlssLabel[] = [];
  if (pos + 4 <= bytes.byteLength) {
    const strByteLen = view.getUint32(pos, true);
    pos += 4;
    if (pos + strByteLen <= bytes.byteLength) {
      const strBytes = bytes.subarray(pos, pos + strByteLen);
      pos += strByteLen;
      for (let i = 0; i < labelCount; i++) {
        if (pos + 12 > bytes.byteLength) break;
        const x = view.getInt16(pos, true);
        const y = view.getInt16(pos + 2, true);
        const textOffset = view.getUint32(pos + 4, true);
        const textLength = view.getUint16(pos + 8, true);
        pos += 12;
        if (textOffset + textLength > strBytes.byteLength) continue;
        const text = textDecoder.decode(strBytes.subarray(textOffset, textOffset + textLength));
        if (text) labels.push({ x, y, text });
      }
    }
  }
  return { extent, lines, labels };
}

export interface StaticTileLookupResult<T> {
  tile: TileCoord;
  data: T;
}

export interface StaticTopoTileClient<T> {
  /**
   * Look up decoded data covering `coord` (falling back up the quadtree to the
   * nearest published ancestor tile in `manifest.json`). Triggers an async fetch
   * only when the manifest confirms the tile exists; never issues a 404 probe.
   */
  getForTile(coord: TileCoord): StaticTileLookupResult<T> | null;
  /** True once the manifest failed to load (e.g. dataset not yet deployed). */
  isUnavailable(): boolean;
  /** Dispose pending requests and cached tiles. */
  dispose(): void;
}

export interface StaticTopoResponse {
  readonly ok: boolean;
  json(): Promise<unknown>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type StaticTopoFetch = (url: string) => Promise<StaticTopoResponse>;

export interface StaticTopoTileClientOptions {
  baseUrl: string;
  /** Defaults to the global `fetch`. Only `ok`, `json()` and `arrayBuffer()` are read. */
  fetchFn?: StaticTopoFetch;
  maxCachedTiles?: number;
  onUpdate?: () => void;
}

function normalizeTileKey(rawPath: string): string {
  return rawPath.replace(/^\/+/, "").replace(/\.[a-z0-9]+$/i, "");
}

function createStaticTopoClient<T>(
  decode: (buf: ArrayBuffer) => T,
  options: StaticTopoTileClientOptions,
): StaticTopoTileClient<T> {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const fetchFn = options.fetchFn ?? (typeof fetch === "function" ? fetch.bind(globalThis) : undefined);
  const maxCachedTiles = Math.max(16, options.maxCachedTiles ?? 96);

  let manifestState: "idle" | "loading" | "ready" | "unavailable" = "idle";
  let minZoom = 0;
  let maxZoom = 0;
  const tilePathByKey = new Map<string, string>();
  const cache = new Map<string, T>();
  const inflight = new Set<string>();
  let disposed = false;

  const loadManifest = (): void => {
    if (disposed || manifestState !== "idle" || !fetchFn) return;
    manifestState = "loading";
    void fetchFn(`${baseUrl}/manifest.json`)
      .then(async response => {
        if (!response.ok) {
          manifestState = "unavailable";
          return;
        }
        const json = (await response.json()) as Partial<StaticTileManifest>;
        if (!Array.isArray(json.tilePaths)) {
          manifestState = "unavailable";
          return;
        }
        minZoom = typeof json.minZoom === "number" ? json.minZoom : 0;
        maxZoom = typeof json.maxZoom === "number" ? json.maxZoom : 14;
        for (const raw of json.tilePaths) {
          if (typeof raw !== "string" || !raw) continue;
          tilePathByKey.set(normalizeTileKey(raw), raw.replace(/^\/+/, ""));
        }
        manifestState = tilePathByKey.size > 0 ? "ready" : "unavailable";
        if (!disposed && manifestState === "ready") options.onUpdate?.();
      })
      .catch(() => {
        manifestState = "unavailable";
      });
  };

  const resolveTile = (coord: TileCoord): { key: string; path: string; tile: TileCoord } | null => {
    const startZ = Math.min(coord.z, maxZoom);
    for (let z = startZ; z >= minZoom; z--) {
      const shift = coord.z - z;
      const x = shift >= 0 ? coord.x >> shift : coord.x;
      const y = shift >= 0 ? coord.y >> shift : coord.y;
      const key = `${z}/${x}/${y}`;
      const path = tilePathByKey.get(key);
      if (path) return { key, path, tile: { z, x, y } };
    }
    return null;
  };

  const requestTile = (key: string, path: string): void => {
    if (disposed || inflight.has(key) || !fetchFn) return;
    inflight.add(key);
    void fetchFn(`${baseUrl}/${path}`)
      .then(async response => {
        if (!response.ok) return;
        const buf = await response.arrayBuffer();
        if (disposed) return;
        cache.set(key, decode(buf));
        while (cache.size > maxCachedTiles) {
          const oldest = cache.keys().next().value;
          if (oldest === undefined) break;
          cache.delete(oldest);
        }
        options.onUpdate?.();
      })
      .catch(() => {
        // Non-fatal: static topo enrichment is best-effort and never interrupts navigation.
      })
      .finally(() => {
        inflight.delete(key);
      });
  };

  return {
    getForTile(coord: TileCoord): StaticTileLookupResult<T> | null {
      if (disposed) return null;
      if (manifestState === "idle") {
        loadManifest();
        return null;
      }
      if (manifestState !== "ready") return null;
      const match = resolveTile(coord);
      if (!match) return null;
      const cached = cache.get(match.key);
      if (cached !== undefined) {
        // Refresh LRU order.
        cache.delete(match.key);
        cache.set(match.key, cached);
        return { tile: match.tile, data: cached };
      }
      requestTile(match.key, match.path);
      return null;
    },
    isUnavailable(): boolean {
      return manifestState === "unavailable";
    },
    dispose(): void {
      disposed = true;
      cache.clear();
      inflight.clear();
      tilePathByKey.clear();
    },
  };
}

export function createStaticGnisClient(
  options: Partial<StaticTopoTileClientOptions> = {},
): StaticTopoTileClient<GnisFeature[]> {
  return createStaticTopoClient(decodeGnisTile, {
    baseUrl: options.baseUrl ?? DEFAULT_GNIS_BASE_URL,
    fetchFn: options.fetchFn,
    maxCachedTiles: options.maxCachedTiles,
    onUpdate: options.onUpdate,
  });
}

export function createStaticPlssClient(
  options: Partial<StaticTopoTileClientOptions> = {},
): StaticTopoTileClient<PlssTileData> {
  return createStaticTopoClient(decodePlssTile, {
    baseUrl: options.baseUrl ?? DEFAULT_PLSS_BASE_URL,
    fetchFn: options.fetchFn,
    maxCachedTiles: options.maxCachedTiles,
    onUpdate: options.onUpdate,
  });
}
