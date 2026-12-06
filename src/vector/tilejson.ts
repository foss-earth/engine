import type { TileCoord } from "./tileMath.js";

export const OPENFREEMAP_TILEJSON_URL = "https://tiles.openfreemap.org/planet";
export const OPENFREEMAP_FALLBACK_TEMPLATE = "https://tiles.openfreemap.org/planet/{z}/{x}/{y}.pbf";

export interface TileSource {
  template: string;
  minZoom: number;
  maxZoom: number;
}

export const FALLBACK_SOURCE: TileSource = {
  template: OPENFREEMAP_FALLBACK_TEMPLATE,
  minZoom: 0,
  maxZoom: 14,
};

export function parseTileJson(value: unknown): TileSource | null {
  if (!value || typeof value !== "object") return null;
  const record = value as { tiles?: unknown; minzoom?: unknown; maxzoom?: unknown };
  const tiles = Array.isArray(record.tiles) ? record.tiles : [];
  const template = tiles.find((item): item is string => typeof item === "string" && item.includes("{z}") && item.includes("{x}") && item.includes("{y}"));
  if (!template) return null;
  const minZoom = typeof record.minzoom === "number" && Number.isFinite(record.minzoom) ? Math.max(0, Math.floor(record.minzoom)) : 0;
  const maxZoom = typeof record.maxzoom === "number" && Number.isFinite(record.maxzoom) ? Math.floor(record.maxzoom) : 14;
  return { template, minZoom, maxZoom: Math.max(minZoom, maxZoom) };
}

export function tileUrl(source: TileSource, tile: TileCoord): string {
  return source.template.replaceAll("{z}", String(tile.z)).replaceAll("{x}", String(tile.x)).replaceAll("{y}", String(tile.y));
}
