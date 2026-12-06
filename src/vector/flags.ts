import type { ContourUnits, VectorDensity, VectorStyleTheme } from "./style.js";

export const VECTOR_PROVIDER_ID = "map.vector.provider";
export const VECTOR_ROADS_ID = "map.vector.roads";
export const VECTOR_RAILWAYS_ID = "map.vector.railways";
export const VECTOR_TRAILS_ID = "map.vector.trails";
export const VECTOR_AEROWAYS_ID = "map.vector.aeroways";
export const VECTOR_BORDERS_ID = "map.vector.borders";
export const VECTOR_BUILDINGS_ID = "map.vector.buildings";
/** Legacy aggregate labels ID (superseded by granular `map.vector.labels.*` settings). */
export const VECTOR_LABELS_ID = "map.vector.labels";
export const VECTOR_LABEL_PLACES_ID = "map.vector.labels.places";
export const VECTOR_LABEL_ROADS_ID = "map.vector.labels.roads";
export const VECTOR_LABEL_WATER_ID = "map.vector.labels.water";
export const VECTOR_LABEL_NATURAL_ID = "map.vector.labels.natural";
export const VECTOR_LABEL_AIRPORTS_ID = "map.vector.labels.airports";
export const VECTOR_LABEL_CONTOURS_ID = "map.vector.labels.contours";
export const VECTOR_POIS_ID = "map.vector.pois";
export const VECTOR_CONTOURS_ID = "map.vector.contours";
export const VECTOR_CONTOUR_UNITS_ID = "map.vector.contourUnits";
export const VECTOR_HYDROGRAPHY_ID = "map.vector.hydrography";
export const VECTOR_PARKS_ID = "map.vector.parks";
export const VECTOR_LANDFORMS_ID = "map.vector.landforms";
export const VECTOR_PLSS_ID = "map.vector.plss";
export const VECTOR_STYLE_ID = "map.vector.style";
export const VECTOR_DENSITY_ID = "map.vector.density";
export const VECTOR_BUILDINGS_OVER_PHOTO_ID = "map.vector.buildingsOnPhotorealistic";
export const VECTOR_ROAD_LIFT_ID = "map.vector.roadLift";

export const VECTOR_SETTING_IDS = [
  VECTOR_PROVIDER_ID,
  VECTOR_ROADS_ID,
  VECTOR_RAILWAYS_ID,
  VECTOR_TRAILS_ID,
  VECTOR_AEROWAYS_ID,
  VECTOR_BORDERS_ID,
  VECTOR_BUILDINGS_ID,
  VECTOR_LABELS_ID,
  VECTOR_LABEL_PLACES_ID,
  VECTOR_LABEL_ROADS_ID,
  VECTOR_LABEL_WATER_ID,
  VECTOR_LABEL_NATURAL_ID,
  VECTOR_LABEL_AIRPORTS_ID,
  VECTOR_LABEL_CONTOURS_ID,
  VECTOR_POIS_ID,
  VECTOR_CONTOURS_ID,
  VECTOR_CONTOUR_UNITS_ID,
  VECTOR_HYDROGRAPHY_ID,
  VECTOR_PARKS_ID,
  VECTOR_LANDFORMS_ID,
  VECTOR_PLSS_ID,
  VECTOR_STYLE_ID,
  VECTOR_DENSITY_ID,
  VECTOR_BUILDINGS_OVER_PHOTO_ID,
  VECTOR_ROAD_LIFT_ID,
] as const;

export interface VectorFlags {
  /** OpenMapTiles vector tile provider ID (e.g. `"openfreemap"` or `"versatiles"`). */
  provider?: string;
  /** Motorways, highways, streets, and service roads. */
  roads: boolean;
  /** Rail lines (standard rail, light rail, subway surface tracks). */
  railways?: boolean;
  /** Off-road tracks, hiking trails, and foot/cycle paths. */
  trails?: boolean;
  /** Airport runways and taxiways. */
  aeroways?: boolean;
  /** Country (admin_level 2), state/province (4), and county (6) borders. */
  borders?: boolean;
  buildings: boolean;
  /**
   * Aggregate label flag for backwards compatibility. When granular `label*` flags
   * are undefined (e.g. in unit tests), they inherit this boolean.
   */
  labels: boolean;
  /** Continents, countries, states, cities, towns, villages, suburbs, islands. */
  labelPlaces?: boolean;
  /** Street names and highway route shields. */
  labelRoads?: boolean;
  /** Oceans, seas, lakes, rivers, and stream names. */
  labelWater?: boolean;
  /** Mountain peaks, parks, and natural landmarks. */
  labelNatural?: boolean;
  /** Airport names and IATA/ICAO codes. */
  labelAirports?: boolean;
  /** Index elevation numbers along generated contour lines. */
  labelContours?: boolean;
  pois: boolean;
  /** Client-generated iso-elevation contours from streamed elevation tiles. */
  contours?: boolean;
  /** Contour interval and elevation label units (defaults to metric metres). */
  contourUnits?: ContourUnits;
  /** Waterways and inland water shorelines. */
  hydrography?: boolean;
  /** National parks, protected areas, and public-land boundaries. */
  parks?: boolean;
  /** USGS GNIS physical landform and hydro enrichment labels (manifest-gated). */
  landforms?: boolean;
  /** US BLM PLSS Township/Range cadastral lines and labels (manifest-gated, opt-in). */
  plss?: boolean;
  /** Cartographic palette (`"topo-imagery"` tuned for dark aerial orthoimagery). */
  style?: VectorStyleTheme;
  buildingsOverPhotorealistic: boolean;
  photorealistic: boolean;
  density: VectorDensity;
  /** Metres to raise road ribbons off the ground. */
  roadLift: number;
}

export interface VectorSettingsReader {
  has(id: string): boolean;
  get(id: string): unknown;
}

export function resolvedLabelPlaces(flags: VectorFlags): boolean {
  return flags.labelPlaces ?? flags.labels;
}

export function resolvedLabelRoads(flags: VectorFlags): boolean {
  return flags.labelRoads ?? flags.labels;
}

export function resolvedLabelWater(flags: VectorFlags): boolean {
  return flags.labelWater ?? flags.labels;
}

export function resolvedLabelNatural(flags: VectorFlags): boolean {
  return flags.labelNatural ?? flags.labels;
}

export function resolvedLabelAirports(flags: VectorFlags): boolean {
  return flags.labelAirports ?? flags.labels;
}

export function resolvedLabelContours(flags: VectorFlags): boolean {
  return flags.labelContours ?? flags.labels;
}

/** Whether any OpenMapTiles label category is enabled. */
export function anyMvtLabelEnabled(flags: VectorFlags): boolean {
  return (
    resolvedLabelPlaces(flags)
    || resolvedLabelRoads(flags)
    || resolvedLabelWater(flags)
    || resolvedLabelNatural(flags)
    || resolvedLabelAirports(flags)
  );
}

/** Whether any screen label layer (MVT, contour, or static topo) is enabled. */
export function anyLabelEnabled(flags: VectorFlags): boolean {
  return (
    anyMvtLabelEnabled(flags)
    || (Boolean(flags.contours) && resolvedLabelContours(flags))
    || Boolean(flags.landforms)
    || Boolean(flags.plss)
  );
}

export function readVectorFlags(
  settings: VectorSettingsReader,
  photorealistic: boolean,
  out: VectorFlags,
): VectorFlags {
  const on = (id: string): boolean => settings.has(id) && settings.get(id) === true;
  const legacyLabels = on(VECTOR_LABELS_ID);
  const labelOn = (id: string): boolean => (settings.has(id) ? settings.get(id) === true : legacyLabels);

  const providerRaw = settings.has(VECTOR_PROVIDER_ID) ? settings.get(VECTOR_PROVIDER_ID) : "openfreemap";
  out.provider = typeof providerRaw === "string" && providerRaw.length > 0 ? providerRaw : "openfreemap";

  out.roads = on(VECTOR_ROADS_ID);
  out.railways = on(VECTOR_RAILWAYS_ID);
  out.trails = on(VECTOR_TRAILS_ID);
  out.aeroways = on(VECTOR_AEROWAYS_ID);
  out.borders = on(VECTOR_BORDERS_ID);
  out.buildings = on(VECTOR_BUILDINGS_ID);
  out.labelPlaces = labelOn(VECTOR_LABEL_PLACES_ID);
  out.labelRoads = labelOn(VECTOR_LABEL_ROADS_ID);
  out.labelWater = labelOn(VECTOR_LABEL_WATER_ID);
  out.labelNatural = labelOn(VECTOR_LABEL_NATURAL_ID);
  out.labelAirports = labelOn(VECTOR_LABEL_AIRPORTS_ID);
  out.labelContours = settings.has(VECTOR_LABEL_CONTOURS_ID) ? settings.get(VECTOR_LABEL_CONTOURS_ID) === true : legacyLabels;
  out.labels = out.labelPlaces || out.labelRoads || out.labelWater || out.labelNatural || out.labelAirports;
  out.pois = on(VECTOR_POIS_ID);
  out.contours = on(VECTOR_CONTOURS_ID);
  out.hydrography = on(VECTOR_HYDROGRAPHY_ID);
  out.parks = on(VECTOR_PARKS_ID);
  out.landforms = on(VECTOR_LANDFORMS_ID);
  out.plss = on(VECTOR_PLSS_ID);

  const unitsRaw = settings.has(VECTOR_CONTOUR_UNITS_ID) ? settings.get(VECTOR_CONTOUR_UNITS_ID) : "metric";
  out.contourUnits = unitsRaw === "imperial" ? "imperial" : "metric";

  const styleRaw = settings.has(VECTOR_STYLE_ID) ? settings.get(VECTOR_STYLE_ID) : "default";
  out.style = styleRaw === "topo-imagery" ? "topo-imagery" : "default";

  out.buildingsOverPhotorealistic = on(VECTOR_BUILDINGS_OVER_PHOTO_ID);
  out.photorealistic = photorealistic;
  const density = settings.has(VECTOR_DENSITY_ID) ? settings.get(VECTOR_DENSITY_ID) : "balanced";
  out.density = density === "sparse" || density === "dense" ? density : "balanced";
  const lift = settings.has(VECTOR_ROAD_LIFT_ID) ? Number(settings.get(VECTOR_ROAD_LIFT_ID)) : 2;
  out.roadLift = Number.isFinite(lift) ? Math.min(10, Math.max(0, lift)) : 2;
  return out;
}

export function buildingsShown(flags: VectorFlags): boolean {
  if (!flags.buildings) return false;
  return !flags.photorealistic || flags.buildingsOverPhotorealistic;
}

/** Whether OpenMapTiles vector tiles need to be fetched for the active flags. */
export function vectorMvtEnabled(flags: VectorFlags): boolean {
  return (
    flags.roads
    || Boolean(flags.railways)
    || Boolean(flags.trails)
    || Boolean(flags.aeroways)
    || Boolean(flags.borders)
    || Boolean(flags.hydrography)
    || Boolean(flags.parks)
    || anyMvtLabelEnabled(flags)
    || flags.pois
    || buildingsShown(flags)
  );
}

/** Any vector or topo overlay layer allowed to draw. Nothing here means zero tile work. */
export function vectorContentEnabled(flags: VectorFlags): boolean {
  return (
    vectorMvtEnabled(flags)
    || Boolean(flags.contours)
    || Boolean(flags.landforms)
    || Boolean(flags.plss)
  );
}
