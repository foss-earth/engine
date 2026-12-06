import type { TileCoord } from "./tileMath.js";

/** Default OpenFreeMap TileJSON endpoint (resolves to immutable versioned PBF URL). */
export const OPENFREEMAP_TILEJSON_URL = "https://tiles.openfreemap.org/planet";

/** Direct fallback PBF template if TileJSON resolution fails. */
export const OPENFREEMAP_FALLBACK_TEMPLATE = "https://tiles.openfreemap.org/planet/latest/{z}/{x}/{y}.pbf";

/** Alias shared by coastline and vector overlay consumers. */
export const OPENFREEMAP_FALLBACK_PBF_TEMPLATE = OPENFREEMAP_FALLBACK_TEMPLATE;

export type VectorSchemaId = "openmaptiles";

export interface VectorProviderSpec {
  readonly id: string;
  readonly label: string;
  readonly schema: VectorSchemaId;
  readonly tileJsonUrl?: string;
  readonly template?: string;
  readonly minZoom: number;
  readonly maxZoom: number;
  readonly attribution: string;
}

/**
 * Provider-agnostic vector overlay table. Every OpenMapTiles-compatible host
 * shares the same worker MVT decoder and styling pipeline.
 */
export const VECTOR_PROVIDERS: Readonly<Record<string, VectorProviderSpec>> = {
  openfreemap: {
    id: "openfreemap",
    label: "OpenFreeMap",
    schema: "openmaptiles",
    tileJsonUrl: OPENFREEMAP_TILEJSON_URL,
    template: OPENFREEMAP_FALLBACK_TEMPLATE,
    minZoom: 0,
    maxZoom: 14,
    attribution: "OpenFreeMap (OpenMapTiles, © OpenStreetMap contributors)",
  },
  versatiles: {
    id: "versatiles",
    label: "VersaTiles",
    schema: "openmaptiles",
    tileJsonUrl: "https://tiles.versatiles.org/tiles/osm/tiles.json",
    template: "https://tiles.versatiles.org/tiles/osm/{z}/{x}/{y}",
    minZoom: 0,
    maxZoom: 14,
    attribution: "VersaTiles (© OpenStreetMap contributors)",
  },
};

export interface TileSource {
  template: string;
  minZoom: number;
  maxZoom: number;
  attribution?: string;
}

export const FALLBACK_SOURCE: TileSource = {
  template: OPENFREEMAP_FALLBACK_TEMPLATE,
  minZoom: 0,
  maxZoom: 14,
  attribution: VECTOR_PROVIDERS.openfreemap.attribution,
};

export function resolveVectorProvider(providerId?: string): VectorProviderSpec {
  if (providerId && providerId in VECTOR_PROVIDERS) return VECTOR_PROVIDERS[providerId];
  return VECTOR_PROVIDERS.openfreemap;
}

export function parseTileJson(value: unknown): TileSource | null {
  if (!value || typeof value !== "object") return null;
  const record = value as { tiles?: unknown; minzoom?: unknown; maxzoom?: unknown; attribution?: unknown };
  const tiles = Array.isArray(record.tiles) ? record.tiles : [];
  const template = tiles.find((item): item is string => typeof item === "string" && item.includes("{z}") && item.includes("{x}") && item.includes("{y}"));
  if (!template) return null;
  const minZoom = typeof record.minzoom === "number" && Number.isFinite(record.minzoom) ? Math.max(0, Math.floor(record.minzoom)) : 0;
  const maxZoom = typeof record.maxzoom === "number" && Number.isFinite(record.maxzoom) ? Math.floor(record.maxzoom) : 14;
  const attribution = typeof record.attribution === "string" ? record.attribution : undefined;
  return { template, minZoom, maxZoom: Math.max(minZoom, maxZoom), attribution };
}

export function tileUrl(source: TileSource, tile: TileCoord): string {
  return source.template.replaceAll("{z}", String(tile.z)).replaceAll("{x}", String(tile.x)).replaceAll("{y}", String(tile.y));
}
