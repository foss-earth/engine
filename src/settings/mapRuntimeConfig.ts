import {
  currentRasterBaseMapId,
  DEFAULT_RASTER_BASE_MAP_ID,
  isKnownRasterBaseMapId,
  resolveRasterBaseMapSource,
  type RasterBaseMapSource,
} from "../map/rasterBaseMaps.js";
import { resolveTerrainSource, type TerrainSource } from "../terrain/terrainGrid.js";
import { SPHERE_MIN_CLEARANCE_SETTING_ID, validateSphereMinClearanceM } from "../terrain/surfaceRepresentationPolicy.js";
import type { SettingsRegistry } from "@g-ai/tabs-ui/settings";

/** A host-owned credential never enters URL, preference or settings export layers. */
export type GoogleTilesAccess =
  | { status: "ready"; apiKey: string }
  | { status: "pending" | "auth" | "denied" | "missing" | "timeout" | "network" | "service" };

export interface GoogleTilesKeyProvider {
  kind: "provider";
  /** Publish current access and subsequent changes only while Google is wanted. */
  subscribe(listener: (access: GoogleTilesAccess) => void): () => void;
}

export interface MapRuntimeConfig {
  googleApiKey: string | null;
  rasterBaseMap: RasterBaseMapSource;
  terrainSource: TerrainSource;
  /**
   * @deprecated Always undefined: the quality profiles are retired, and
   * `?terrainQuality` sets `map.detail.terrain.*` for the visit instead.
   */
  rasterQuality?: undefined;
  /** How 2D basemap imagery is selected and drawn; see RasterImageryMode. */
  rasterImagery: RasterImageryMode;
  preferGoogleTiles: boolean;
}

/**
 * "atlas" selects 2D imagery by its projected pixel size, independently of
 * terrain; "legacy" binds one image to each terrain tile.
 */
export type RasterImageryMode = "atlas" | "legacy";

/**
 * Retained committed Earth default. This extracted package has not been qualified
 * yet; the original host rollback remains `?rasterImagery=legacy`.
 */
export const DEFAULT_RASTER_IMAGERY: RasterImageryMode = "atlas";

export interface ResolveMapRuntimeConfigOptions {
  googleApiKey?: string | null;
  /** An authenticated host owns credentials for this visit, including recovery. */
  googleCredential?: GoogleTilesKeyProvider | { kind: "hosted" } | null;
  baseMap?: string | RasterBaseMapSource | null;
  preferGoogleTiles?: boolean;
  terrainSource?: string | TerrainSource | null;
  /** @deprecated Ignored: see MapRuntimeConfig.rasterQuality. */
  rasterQuality?: unknown;
  rasterImagery?: RasterImageryMode | null;
  /**
   * A query to read instead of the page's, in a registry of its own: for tests
   * and previews. The host registry remains mandatory and owns the page query.
   */
  searchParams?: Pick<URLSearchParams, "get">;
  /** The required host registry to read and to give the app's defaults to. */
  settings: SettingsRegistry;
  /**
   * A signed-in session is using hosted tiles, so a key saved earlier on the
   * device is not the credential for this visit. An explicit `googleApiKey`
   * still is.
   */
  ignoreSavedGoogleKey?: boolean;
}

export function getGoogleApiKeyFromSearchParams(searchParams: Pick<URLSearchParams, "get">): string | null {
  const key = searchParams.get("gkey") ?? searchParams.get("key") ?? searchParams.get("googleKey");
  if (!key) return null;
  const trimmed = key.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function getMapSourcePreferenceFromSearchParams(searchParams: Pick<URLSearchParams, "get">): string | null {
  const value = (searchParams.get("mapSource") ?? searchParams.get("tiles") ?? "").trim().toLowerCase();
  if (value === "google" || value === "google-3d-tiles") return "google";
  if (value === "fallback" || value === "fallback-globe") return DEFAULT_RASTER_BASE_MAP_ID;
  const current = currentRasterBaseMapId(value);
  return isKnownRasterBaseMapId(current) ? current : null;
}

/**
 * Saves the basemap choice, `map.source.basemap`: "google" or a raster source
 * id. The app's registry writes it to the address bar as `?mapSource=`.
 */
export function setMapSourcePreference(source: string, settings: SettingsRegistry): void {
  settings.set("map.source.basemap", source);
}

export function getTerrainSourcePreferenceFromSearchParams(searchParams: Pick<URLSearchParams, "get">): string | null {
  const value = (searchParams.get("elevationSource") ?? searchParams.get("terrainSource") ?? "").trim().toLowerCase();
  return value || null;
}

/** Saves the elevation provider, `map.source.elevation`, written to the address bar as `?elevationSource=`. */
export function setTerrainSourcePreference(source: string, settings: SettingsRegistry): void {
  settings.set("map.source.elevation", source);
}

/** A development and rollback switch: `?rasterImagery=atlas` or `legacy`; anything else is the default. */
export function getRasterImageryPreferenceFromSearchParams(searchParams: Pick<URLSearchParams, "get">): RasterImageryMode {
  const value = (searchParams.get("rasterImagery") ?? "").trim().toLowerCase();
  return value === "atlas" || value === "legacy" ? value : DEFAULT_RASTER_IMAGERY;
}

/**
 * The map the runtime starts with, from the `map.source.*` and
 * `map.detail.imageryPath` parameters. The host's options become the app's
 * defaults: a Google key makes Google 3D Tiles the default basemap, and a host
 * basemap the default 2D one. A saved or URL choice still wins.
 */
export function resolveMapRuntimeConfig(
  options: ResolveMapRuntimeConfigOptions,
): MapRuntimeConfig {
  const settings = options.settings;
  const configuredBaseMap = resolveRasterBaseMapSource(options.baseMap ?? DEFAULT_RASTER_BASE_MAP_ID);
  const savedKey = settings.get("map.source.googleKey");
  const provider = options.googleCredential?.kind === "provider";
  const googleApiKey = provider ? null : options.googleApiKey?.trim()
    || (!options.googleCredential && !options.ignoreSavedGoogleKey && typeof savedKey === "string" && savedKey.trim() ? savedKey.trim() : null);
  const preferGoogleTiles = options.preferGoogleTiles !== false;
  if (preferGoogleTiles && (googleApiKey || options.googleCredential)) {
    settings.setHostDefault("map.source.basemap", "google",
      googleApiKey ? "a Google Maps API key was given" : "the app provides access to Google 3D Tiles");
  } else if (options.baseMap && isKnownRasterBaseMapId(configuredBaseMap.id)) {
    settings.setHostDefault("map.source.basemap", configuredBaseMap.id, "the app's basemap");
  }
  const selected = String(settings.get("map.source.basemap"));
  const shouldUseGoogle = selected === "google";
  const imagery = settings.get("map.detail.imageryPath");

  return {
    // Keep the key available while a flat map is selected so a live switch
    // back to Google tiles does not need to reconstruct the application.
    googleApiKey,
    rasterBaseMap: selected === "google"
      ? configuredBaseMap
      : isKnownRasterBaseMapId(selected) ? resolveRasterBaseMapSource(selected) : configuredBaseMap,
    terrainSource: resolveTerrainSource(options.terrainSource ?? String(settings.get("map.source.elevation"))),
    rasterImagery: options.rasterImagery ?? (imagery === "legacy" ? "legacy" : DEFAULT_RASTER_IMAGERY),
    preferGoogleTiles: shouldUseGoogle,
  };
}

/**
 * Reads `map.preview.sphereMinClearanceM` from the shared registry in metres.
 * Returns null while the setting is missing/pending or invalid so callers
 * withhold sphere stand-ins until a valid value is known.
 */
export function getSphereMinClearanceM(settings: Pick<SettingsRegistry, "get" | "has">): number | null {
  if (!settings.has(SPHERE_MIN_CLEARANCE_SETTING_ID)) return null;
  return validateSphereMinClearanceM(settings.get(SPHERE_MIN_CLEARANCE_SETTING_ID));
}

/** Formats a `map.preview.sphereMinClearanceM` metre value for display in kilometres. */
export function formatSphereMinClearanceKm(meters: number): string {
  if (!Number.isFinite(meters) || meters < 0) return "—";
  const km = meters / 1_000;
  return Number.isInteger(km) ? `${km} km` : `${km.toFixed(1)} km`;
}

export function getActiveMapSourceId(
  status: { mode: string; rasterBaseMap: RasterBaseMapSource | null },
): string {
  if (status.mode === "google-tiles") return "google";
  return status.rasterBaseMap?.id ?? DEFAULT_RASTER_BASE_MAP_ID;
}
