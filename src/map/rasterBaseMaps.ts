const cartoLogoOnDark = new URL("../../assets/providers/carto-logo-on-dark.svg", import.meta.url).href;
const cartoLogoOnLight = new URL("../../assets/providers/carto-logo-on-light.svg", import.meta.url).href;
const openStreetMapLogo = new URL("../../assets/providers/openstreetmap.png", import.meta.url).href;

export type RasterBaseMapProtocol = "xyz" | "arcgis-tile";

/** Photographic imagery, or a cartographic map with baked labels, contours or symbols. */
export type RasterImageryKind = "photographic" | "cartographic";

/** Grouping category used by the Basemap picker to keep global and regional sources tidy. */
export type RasterBaseMapCategory = "imagery" | "cartographic" | "relief" | "regional";

/**
 * A reviewed image variant at the same zoom: the same extent and content at a
 * higher pixel density, such as a provider's documented retina tiles. None is
 * ever inferred from a URL pattern, and a returned image of another size is
 * rejected.
 */
export interface RasterImageVariant {
  /** Stable id used in cache keys, e.g. "2x". */
  id: string;
  width: number;
  height: number;
  urlTemplate: string;
  /** The variant shows the standard tile's extent and cartographic content. */
  preservesContent: true;
}

/** Endpoint rules the imagery scheduler follows. */
export interface RasterRequestPolicy {
  /** Most concurrent requests to this endpoint; the resource profile may allow fewer. */
  maxConcurrent?: number;
  /** False where the provider's policy forbids prefetching beyond the view. */
  prefetch: boolean;
}

export interface RasterBaseMapSource {
  id: string;
  label: string;
  provider: string;
  protocol: RasterBaseMapProtocol;
  urlTemplate: string;
  attribution: string;
  /** The provider's page on how to credit its data, linked from the map's credit. */
  attributionUrl?: string;
  /** A square mark shown beside the provider's name at the size of a letter. */
  logo?: string;
  /**
   * A logo that spells the provider's name, shown instead of the mark and the
   * name: the provider's own artwork for dark and for light backgrounds, then
   * `label`, the basemap's name without the provider's.
   */
  wordmark?: { onDark: string; onLight: string; label: string };
  /** Photographic or cartographic; see RasterImageryKind. Cartographic when omitted. */
  kind?: RasterImageryKind;
  /** Display grouping in the Basemap picker. */
  category?: RasterBaseMapCategory;
  /** Changes when the provider's content or URL scheme changes; caches and missing-tile records key on it. */
  version?: string;
  /** Standard tile pixels; 256×256 when omitted. */
  tileSize?: { width: number; height: number };
  /** Reviewed same-zoom variants, least dense first. */
  variants?: readonly RasterImageVariant[];
  requestPolicy?: RasterRequestPolicy;
  minZoom?: number;
  /** The approved request ceiling. Provider metadata never raises it. */
  maxZoom?: number;
  /**
   * A key the provider requires: the parameter that holds it and the query
   * parameter it travels in. It is added to requests only, never saved in the
   * map cache or shown.
   */
  apiKey?: { parameter: string; query: string };
  /** Geographic coverage; outside it imagery is not refined. */
  bounds?: {
    west: number;
    south: number;
    east: number;
    north: number;
  };
  /** Display-encoded RGB (0..1) for procedural sea-level ocean tiles matching this basemap. */
  oceanColor?: readonly [number, number, number];
}

export const DEFAULT_RASTER_BASE_MAP_ID = "usgs-imagery";

/**
 * Sources their provider stopped serving (or composite aliases), each mapped to
 * the closest live basemap. Saved settings, presets and links that name one
 * open its replacement.
 *
 * USGS retired the Imagery Topo service on November 16, 2026
 * (https://www.usgs.gov/the-national-map-data-delivery/news/imagery-topo-base-map-retirement);
 * its tiles answer 404. Use USGS Imagery as the basemap and toggle overlays in
 * the Layers tab.
 */
export const RETIRED_RASTER_BASE_MAP_IDS: Readonly<Record<string, string>> = {
  "usgs-imagery-topo": "usgs-imagery",
  "imagery-topo": "usgs-imagery",
};

/** The id a saved or linked basemap means now: a retired one's replacement, otherwise itself. */
export function currentRasterBaseMapId(id: string): string {
  return Object.hasOwn(RETIRED_RASTER_BASE_MAP_IDS, id) ? RETIRED_RASTER_BASE_MAP_IDS[id]! : id;
}

export const RASTER_BASE_MAP_SOURCES: readonly RasterBaseMapSource[] = [
  // ── Global & US Satellite Imagery ──────────────────────────────────────────
  {
    id: "usgs-imagery",
    label: "USGS Imagery",
    provider: "USGS The National Map",
    protocol: "arcgis-tile",
    urlTemplate: "https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/{z}/{y}/{x}",
    kind: "photographic",
    category: "imagery",
    version: "1",
    tileSize: { width: 256, height: 256 },
    requestPolicy: { prefetch: true },
    attribution: "USGS The National Map",
    attributionUrl: "https://www.usgs.gov/information-policies-and-instructions/acknowledging-or-crediting-usgs",
    minZoom: 0,
    maxZoom: 16,
    bounds: { west: -180, south: -14, east: 180, north: 72 },
    oceanColor: [0.06, 0.15, 0.28],
  },
  {
    id: "eox-s2cloudless",
    label: "Sentinel-2 Cloudless",
    provider: "EOX Maps",
    protocol: "xyz",
    urlTemplate: "https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2025_3857/default/g/{z}/{y}/{x}.jpg",
    kind: "photographic",
    category: "imagery",
    version: "2025",
    tileSize: { width: 256, height: 256 },
    requestPolicy: { prefetch: true },
    attribution: "Sentinel-2 cloudless - https://s2maps.eu by EOX IT Services GmbH (Contains modified Copernicus Sentinel data 2025)",
    attributionUrl: "https://s2maps.eu/",
    minZoom: 0,
    maxZoom: 14,
    oceanColor: [0.05, 0.13, 0.25],
  },
  {
    id: "nasa-blue-marble",
    label: "NASA Blue Marble",
    provider: "NASA GIBS",
    protocol: "xyz",
    urlTemplate: "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/BlueMarble_NextGeneration/default/GoogleMapsCompatible_Level8/{z}/{y}/{x}.jpeg",
    kind: "photographic",
    category: "imagery",
    version: "1",
    tileSize: { width: 256, height: 256 },
    requestPolicy: { prefetch: true },
    attribution: "NASA Earth Observatory / GIBS",
    attributionUrl: "https://earthdata.nasa.gov/eosdis/science-system-description/eosdis-components/gibs",
    minZoom: 0,
    maxZoom: 8,
    oceanColor: [0.04, 0.12, 0.26],
  },
  {
    id: "eox-black-marble",
    label: "Earth at Night",
    provider: "EOX Maps / NASA",
    protocol: "xyz",
    urlTemplate: "https://tiles.maps.eox.at/wmts/1.0.0/blackmarble_3857/default/g/{z}/{y}/{x}.jpg",
    kind: "photographic",
    category: "imagery",
    version: "1",
    tileSize: { width: 256, height: 256 },
    requestPolicy: { prefetch: true },
    attribution: "NASA Earth Observatory / EOX::Maps",
    attributionUrl: "https://maps.eox.at/",
    minZoom: 0,
    maxZoom: 8,
    oceanColor: [0.02, 0.03, 0.06],
  },

  // ── Global Cartographic & Community Maps ───────────────────────────────────
  {
    id: "osm-standard",
    label: "OpenStreetMap",
    provider: "OpenStreetMap",
    protocol: "xyz",
    urlTemplate: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
    kind: "cartographic",
    category: "cartographic",
    version: "1",
    tileSize: { width: 256, height: 256 },
    // The OSM tile policy forbids bulk prefetch: visible demand only.
    requestPolicy: { prefetch: false },
    attribution: "OpenStreetMap contributors",
    attributionUrl: "https://www.openstreetmap.org/copyright",
    logo: openStreetMapLogo,
    minZoom: 0,
    maxZoom: 19,
    oceanColor: [0.6667, 0.8275, 0.8745],
  },
  {
    id: "open-topo-map",
    label: "OpenTopoMap",
    provider: "OpenTopoMap",
    protocol: "xyz",
    urlTemplate: "https://tile.opentopomap.org/{z}/{x}/{y}.png",
    kind: "cartographic",
    category: "cartographic",
    version: "1",
    tileSize: { width: 256, height: 256 },
    requestPolicy: { prefetch: false },
    attribution: "OpenTopoMap, OpenStreetMap contributors",
    attributionUrl: "https://opentopomap.org/about",
    minZoom: 0,
    maxZoom: 17,
    oceanColor: [0.02, 0.365, 0.62],
  },
  {
    id: "cyclosm",
    label: "CyclOSM",
    provider: "CyclOSM / OSM France",
    protocol: "xyz",
    urlTemplate: "https://a.tile-cyclosm.openstreetmap.fr/cyclosm/{z}/{x}/{y}.png",
    kind: "cartographic",
    category: "cartographic",
    version: "1",
    tileSize: { width: 256, height: 256 },
    requestPolicy: { prefetch: false },
    attribution: "CyclOSM, © OpenStreetMap contributors",
    attributionUrl: "https://www.cyclosm.org/",
    logo: openStreetMapLogo,
    minZoom: 0,
    maxZoom: 19,
    oceanColor: [0.6667, 0.8275, 0.8745],
  },
  {
    id: "osm-hot",
    label: "Humanitarian OSM",
    provider: "HOT / OSM France",
    protocol: "xyz",
    urlTemplate: "https://a.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png",
    kind: "cartographic",
    category: "cartographic",
    version: "1",
    tileSize: { width: 256, height: 256 },
    requestPolicy: { prefetch: false },
    attribution: "Humanitarian OpenStreetMap Team, © OpenStreetMap contributors",
    attributionUrl: "https://www.hotosm.org/",
    logo: openStreetMapLogo,
    minZoom: 0,
    maxZoom: 19,
    oceanColor: [0.6667, 0.8275, 0.8745],
  },
  {
    id: "osm-fr",
    label: "OSM France",
    provider: "OpenStreetMap France",
    protocol: "xyz",
    urlTemplate: "https://a.tile.openstreetmap.fr/osmfr/{z}/{x}/{y}.png",
    kind: "cartographic",
    category: "cartographic",
    version: "1",
    tileSize: { width: 256, height: 256 },
    requestPolicy: { prefetch: false },
    attribution: "OpenStreetMap France, © OpenStreetMap contributors",
    attributionUrl: "https://www.openstreetmap.fr/",
    logo: openStreetMapLogo,
    minZoom: 0,
    maxZoom: 19,
    oceanColor: [0.6667, 0.8275, 0.8745],
  },
  {
    id: "osm-de",
    label: "OSM Germany",
    provider: "FOSSGIS / OSM Germany",
    protocol: "xyz",
    urlTemplate: "https://tile.openstreetmap.de/{z}/{x}/{y}.png",
    kind: "cartographic",
    category: "cartographic",
    version: "1",
    tileSize: { width: 256, height: 256 },
    requestPolicy: { prefetch: false },
    attribution: "OpenStreetMap Germany, © OpenStreetMap contributors",
    attributionUrl: "https://www.openstreetmap.de/",
    logo: openStreetMapLogo,
    minZoom: 0,
    maxZoom: 18,
    oceanColor: [0.6667, 0.8275, 0.8745],
  },
  {
    id: "openmaps-hiking",
    label: "OpenHikingMap",
    provider: "OpenMaps.fr",
    protocol: "xyz",
    urlTemplate: "https://tile.openmaps.fr/openhikingmap/{z}/{x}/{y}.png",
    kind: "cartographic",
    category: "cartographic",
    version: "1",
    tileSize: { width: 256, height: 256 },
    requestPolicy: { prefetch: false },
    attribution: "OpenMaps.fr, © OpenStreetMap contributors",
    attributionUrl: "https://openmaps.fr/",
    minZoom: 0,
    maxZoom: 18,
    oceanColor: [0.65, 0.82, 0.92],
  },
  {
    id: "carto-positron",
    label: "CARTO Positron",
    provider: "CARTO",
    protocol: "xyz",
    urlTemplate: "https://basemaps.cartocdn.com/light_all/{z}/{x}/{y}.png",
    kind: "cartographic",
    category: "cartographic",
    version: "1",
    tileSize: { width: 256, height: 256 },
    // CARTO documents a double-density "@2x" suffix; 512×512 checked 2026-09-24.
    variants: [{ id: "2x", width: 512, height: 512, urlTemplate: "https://basemaps.cartocdn.com/light_all/{z}/{x}/{y}@2x.png", preservesContent: true }],
    requestPolicy: { prefetch: true },
    attribution: "OpenStreetMap contributors, CARTO",
    attributionUrl: "https://carto.com/attributions",
    // The query name is not yet checked against a working key.
    apiKey: { parameter: "map.source.cartoKey", query: "api_key" },
    wordmark: { onDark: cartoLogoOnDark, onLight: cartoLogoOnLight, label: "Positron" },
    minZoom: 0,
    maxZoom: 20,
    oceanColor: [0.8314, 0.8549, 0.8627],
  },
  {
    id: "carto-dark-matter",
    label: "CARTO Dark Matter",
    provider: "CARTO",
    protocol: "xyz",
    urlTemplate: "https://basemaps.cartocdn.com/dark_all/{z}/{x}/{y}.png",
    kind: "cartographic",
    category: "cartographic",
    version: "1",
    tileSize: { width: 256, height: 256 },
    variants: [{ id: "2x", width: 512, height: 512, urlTemplate: "https://basemaps.cartocdn.com/dark_all/{z}/{x}/{y}@2x.png", preservesContent: true }],
    requestPolicy: { prefetch: true },
    attribution: "OpenStreetMap contributors, CARTO",
    attributionUrl: "https://carto.com/attributions",
    apiKey: { parameter: "map.source.cartoKey", query: "api_key" },
    wordmark: { onDark: cartoLogoOnDark, onLight: cartoLogoOnLight, label: "Dark Matter" },
    minZoom: 0,
    maxZoom: 20,
    oceanColor: [0.149, 0.149, 0.149],
  },

  // ── Terrain & Shaded Relief ────────────────────────────────────────────────
  {
    id: "eox-terrain-light",
    label: "EOX Terrain Light",
    provider: "EOX Maps",
    protocol: "xyz",
    urlTemplate: "https://tiles.maps.eox.at/wmts/1.0.0/terrain-light_3857/default/g/{z}/{y}/{x}.jpg",
    kind: "cartographic",
    category: "relief",
    version: "1",
    tileSize: { width: 256, height: 256 },
    requestPolicy: { prefetch: true },
    attribution: "Terrain Light by EOX::Maps (Natural Earth, SRTM, EU-DEM)",
    attributionUrl: "https://maps.eox.at/",
    minZoom: 0,
    maxZoom: 13,
    oceanColor: [0.82, 0.88, 0.93],
  },
  {
    id: "usgs-shaded-relief",
    label: "USGS Shaded Relief",
    provider: "USGS The National Map",
    protocol: "arcgis-tile",
    urlTemplate: "https://basemap.nationalmap.gov/arcgis/rest/services/USGSShadedReliefOnly/MapServer/tile/{z}/{y}/{x}",
    kind: "cartographic",
    category: "relief",
    version: "1",
    tileSize: { width: 256, height: 256 },
    requestPolicy: { prefetch: true },
    attribution: "USGS The National Map (3DEP)",
    attributionUrl: "https://www.usgs.gov/information-policies-and-instructions/acknowledging-or-crediting-usgs",
    minZoom: 0,
    maxZoom: 16,
    bounds: { west: -180, south: -14, east: 180, north: 72 },
    oceanColor: [0.76, 0.84, 0.91],
  },
  {
    id: "nasa-blue-marble-bathymetry",
    label: "NASA Relief & Bathymetry",
    provider: "NASA GIBS",
    protocol: "xyz",
    urlTemplate: "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/BlueMarble_ShadedRelief_Bathymetry/default/GoogleMapsCompatible_Level8/{z}/{y}/{x}.jpeg",
    kind: "photographic",
    category: "relief",
    version: "1",
    tileSize: { width: 256, height: 256 },
    requestPolicy: { prefetch: true },
    attribution: "NASA Earth Observatory / GIBS",
    attributionUrl: "https://earthdata.nasa.gov/eosdis/science-system-description/eosdis-components/gibs",
    minZoom: 0,
    maxZoom: 8,
    oceanColor: [0.05, 0.14, 0.29],
  },
  {
    id: "natural-earth-relief",
    label: "Natural Earth Relief",
    provider: "OpenFreeMap / Natural Earth",
    protocol: "xyz",
    urlTemplate: "https://tiles.openfreemap.org/natural_earth/ne2sr/{z}/{x}/{y}.png",
    kind: "cartographic",
    category: "relief",
    version: "1",
    tileSize: { width: 512, height: 512 },
    requestPolicy: { prefetch: true },
    attribution: "Natural Earth, hosted by OpenFreeMap",
    attributionUrl: "https://openfreemap.org/",
    minZoom: 0,
    maxZoom: 6,
    oceanColor: [0.64, 0.79, 0.89],
  },

  // ── National & Regional Open Government Basemaps ───────────────────────────
  {
    id: "usgs-topo",
    label: "USGS Topo",
    provider: "USGS The National Map",
    protocol: "arcgis-tile",
    urlTemplate: "https://basemap.nationalmap.gov/arcgis/rest/services/USGSTopo/MapServer/tile/{z}/{y}/{x}",
    kind: "cartographic",
    category: "regional",
    version: "1",
    tileSize: { width: 256, height: 256 },
    requestPolicy: { prefetch: true },
    attribution: "USGS The National Map",
    attributionUrl: "https://www.usgs.gov/information-policies-and-instructions/acknowledging-or-crediting-usgs",
    minZoom: 0,
    maxZoom: 16,
    bounds: { west: -180, south: -14, east: 180, north: 72 },
    oceanColor: [0.65, 0.82, 0.96],
  },
  {
    id: "usgs-hydro",
    label: "USGS Hydrography (US)",
    provider: "USGS The National Map",
    protocol: "arcgis-tile",
    urlTemplate: "https://basemap.nationalmap.gov/arcgis/rest/services/USGSHydroCached/MapServer/tile/{z}/{y}/{x}",
    kind: "cartographic",
    category: "regional",
    version: "1",
    tileSize: { width: 256, height: 256 },
    requestPolicy: { prefetch: true },
    attribution: "USGS The National Map (NHD)",
    attributionUrl: "https://www.usgs.gov/information-policies-and-instructions/acknowledging-or-crediting-usgs",
    minZoom: 0,
    maxZoom: 16,
    bounds: { west: -180, south: -14, east: 180, north: 72 },
    oceanColor: [0.65, 0.82, 0.96],
  },
  {
    id: "swisstopo-swissimage",
    label: "swisstopo Imagery (CH)",
    provider: "swisstopo",
    protocol: "xyz",
    urlTemplate: "https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.swissimage/default/current/3857/{z}/{x}/{y}.jpeg",
    kind: "photographic",
    category: "regional",
    version: "1",
    tileSize: { width: 256, height: 256 },
    requestPolicy: { prefetch: true },
    attribution: "© swisstopo",
    attributionUrl: "https://www.swisstopo.admin.ch/en/terms-of-use-free-geodata-and-geoservices",
    minZoom: 2,
    maxZoom: 19,
    bounds: { west: 5.9, south: 45.8, east: 10.6, north: 47.9 },
    oceanColor: [0.06, 0.15, 0.28],
  },
  {
    id: "swisstopo-pixelkarte",
    label: "swisstopo Topo (CH)",
    provider: "swisstopo",
    protocol: "xyz",
    urlTemplate: "https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.pixelkarte-farbe/default/current/3857/{z}/{x}/{y}.jpeg",
    kind: "cartographic",
    category: "regional",
    version: "1",
    tileSize: { width: 256, height: 256 },
    requestPolicy: { prefetch: true },
    attribution: "© swisstopo",
    attributionUrl: "https://www.swisstopo.admin.ch/en/terms-of-use-free-geodata-and-geoservices",
    minZoom: 2,
    maxZoom: 18,
    bounds: { west: 5.9, south: 45.8, east: 10.6, north: 47.9 },
    oceanColor: [0.7, 0.84, 0.95],
  },
  {
    id: "ign-fr-ortho",
    label: "IGN Imagery (FR)",
    provider: "IGN Géoplateforme",
    protocol: "xyz",
    urlTemplate: "https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=ORTHOIMAGERY.ORTHOPHOTOS&STYLE=normal&FORMAT=image/jpeg&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}",
    kind: "photographic",
    category: "regional",
    version: "1",
    tileSize: { width: 256, height: 256 },
    requestPolicy: { prefetch: true },
    attribution: "IGN-F / Géoplateforme (Etalab Open License)",
    attributionUrl: "https://geoservices.ign.fr/cgu-licences",
    minZoom: 2,
    maxZoom: 18,
    bounds: { west: -5.5, south: 41.3, east: 9.8, north: 51.2 },
    oceanColor: [0.06, 0.15, 0.28],
  },
  {
    id: "ign-fr-plan",
    label: "IGN Plan v2 (FR)",
    provider: "IGN Géoplateforme",
    protocol: "xyz",
    urlTemplate: "https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2&STYLE=normal&FORMAT=image/png&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}",
    kind: "cartographic",
    category: "regional",
    version: "1",
    tileSize: { width: 256, height: 256 },
    requestPolicy: { prefetch: true },
    attribution: "IGN-F / Géoplateforme (Etalab Open License)",
    attributionUrl: "https://geoservices.ign.fr/cgu-licences",
    minZoom: 2,
    maxZoom: 18,
    bounds: { west: -5.5, south: 41.3, east: 9.8, north: 51.2 },
    oceanColor: [0.68, 0.83, 0.94],
  },
  {
    id: "ign-es-pnoa",
    label: "IGN PNOA Imagery (ES)",
    provider: "IGN España",
    protocol: "xyz",
    urlTemplate: "https://www.ign.es/wmts/pnoa-ma?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=OI.OrthoimageCoverage&STYLE=default&FORMAT=image/jpeg&TILEMATRIXSET=GoogleMapsCompatible&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}",
    kind: "photographic",
    category: "regional",
    version: "1",
    tileSize: { width: 256, height: 256 },
    requestPolicy: { prefetch: true },
    attribution: "PNOA © Instituto Geográfico Nacional de España (CC BY 4.0)",
    attributionUrl: "https://www.ign.es/",
    minZoom: 2,
    maxZoom: 18,
    bounds: { west: -18.5, south: 27.5, east: 4.6, north: 43.9 },
    oceanColor: [0.06, 0.15, 0.28],
  },
  {
    id: "basemap-at-ortho",
    label: "basemap.at Imagery (AT)",
    provider: "basemap.at",
    protocol: "xyz",
    urlTemplate: "https://mapsneu.wien.gv.at/basemap/bmaporthofoto30cm/normal/google3857/{z}/{y}/{x}.jpeg",
    kind: "photographic",
    category: "regional",
    version: "1",
    tileSize: { width: 256, height: 256 },
    requestPolicy: { prefetch: true },
    attribution: "Datenquelle: basemap.at (CC BY 4.0)",
    attributionUrl: "https://basemap.at/",
    minZoom: 2,
    maxZoom: 19,
    bounds: { west: 9.4, south: 46.3, east: 17.2, north: 49.1 },
    oceanColor: [0.06, 0.15, 0.28],
  },
  {
    id: "basemap-at-geoland",
    label: "basemap.at Map (AT)",
    provider: "basemap.at",
    protocol: "xyz",
    urlTemplate: "https://mapsneu.wien.gv.at/basemap/geolandbasemap/normal/google3857/{z}/{y}/{x}.png",
    kind: "cartographic",
    category: "regional",
    version: "1",
    tileSize: { width: 256, height: 256 },
    requestPolicy: { prefetch: true },
    attribution: "Datenquelle: basemap.at (CC BY 4.0)",
    attributionUrl: "https://basemap.at/",
    minZoom: 2,
    maxZoom: 19,
    bounds: { west: 9.4, south: 46.3, east: 17.2, north: 49.1 },
    oceanColor: [0.7, 0.84, 0.94],
  },
  {
    id: "pdok-nl-ortho",
    label: "PDOK Imagery (NL)",
    provider: "PDOK Netherlands",
    protocol: "xyz",
    urlTemplate: "https://service.pdok.nl/hwh/luchtfotorgb/wmts/v1_0/Actueel_orthoHR/EPSG:3857/{z}/{x}/{y}.jpeg",
    kind: "photographic",
    category: "regional",
    version: "1",
    tileSize: { width: 256, height: 256 },
    requestPolicy: { prefetch: true },
    attribution: "PDOK / Beeldmateriaal Nederland (CC BY 4.0)",
    attributionUrl: "https://www.pdok.nl/",
    minZoom: 2,
    maxZoom: 19,
    bounds: { west: 3.2, south: 50.7, east: 7.3, north: 53.7 },
    oceanColor: [0.06, 0.15, 0.28],
  },
  {
    id: "pdok-nl-brt",
    label: "PDOK BRT Map (NL)",
    provider: "PDOK Netherlands",
    protocol: "xyz",
    urlTemplate: "https://service.pdok.nl/brt/achtergrondkaart/wmts/v2_0/standaard/EPSG:3857/{z}/{x}/{y}.png",
    kind: "cartographic",
    category: "regional",
    version: "1",
    tileSize: { width: 256, height: 256 },
    requestPolicy: { prefetch: true },
    attribution: "PDOK / Kadaster (CC BY 4.0)",
    attributionUrl: "https://www.pdok.nl/",
    minZoom: 2,
    maxZoom: 19,
    bounds: { west: 3.2, south: 50.7, east: 7.3, north: 53.7 },
    oceanColor: [0.68, 0.83, 0.94],
  },
  {
    id: "kartverket-no-topo",
    label: "Kartverket Topo (NO)",
    provider: "Kartverket Norway",
    protocol: "xyz",
    urlTemplate: "https://cache.kartverket.no/v1/wmts/1.0.0/topo/default/webmercator/{z}/{y}/{x}.png",
    kind: "cartographic",
    category: "regional",
    version: "1",
    tileSize: { width: 256, height: 256 },
    requestPolicy: { prefetch: true },
    attribution: "© Kartverket (CC BY 4.0)",
    attributionUrl: "https://www.kartverket.no/en/api-and-data",
    minZoom: 2,
    maxZoom: 18,
    bounds: { west: 4.0, south: 57.5, east: 31.5, north: 71.5 },
    oceanColor: [0.7, 0.86, 0.96],
  },
  {
    id: "kartverket-no-nautical",
    label: "Kartverket Nautical (NO)",
    provider: "Kartverket Norway",
    protocol: "xyz",
    urlTemplate: "https://cache.kartverket.no/v1/wmts/1.0.0/sjokartraster/default/webmercator/{z}/{y}/{x}.png",
    kind: "cartographic",
    category: "regional",
    version: "1",
    tileSize: { width: 256, height: 256 },
    requestPolicy: { prefetch: true },
    attribution: "© Kartverket (CC BY 4.0)",
    attributionUrl: "https://www.kartverket.no/en/api-and-data",
    minZoom: 2,
    maxZoom: 16,
    bounds: { west: 4.0, south: 57.5, east: 31.5, north: 71.5 },
    oceanColor: [0.75, 0.89, 0.97],
  },
  {
    id: "gsi-jp-photo",
    label: "GSI Imagery (JP)",
    provider: "GSI Japan",
    protocol: "xyz",
    urlTemplate: "https://cyberjapandata.gsi.go.jp/xyz/seamlessphoto/{z}/{x}/{y}.jpg",
    kind: "photographic",
    category: "regional",
    version: "1",
    tileSize: { width: 256, height: 256 },
    requestPolicy: { prefetch: true },
    attribution: "Geospatial Information Authority of Japan (GSI)",
    attributionUrl: "https://maps.gsi.go.jp/development/ichiran.html",
    minZoom: 2,
    maxZoom: 18,
    bounds: { west: 122.5, south: 20.0, east: 154.0, north: 46.0 },
    oceanColor: [0.06, 0.15, 0.28],
  },
  {
    id: "gsi-jp-std",
    label: "GSI Standard (JP)",
    provider: "GSI Japan",
    protocol: "xyz",
    urlTemplate: "https://cyberjapandata.gsi.go.jp/xyz/std/{z}/{x}/{y}.png",
    kind: "cartographic",
    category: "regional",
    version: "1",
    tileSize: { width: 256, height: 256 },
    requestPolicy: { prefetch: true },
    attribution: "Geospatial Information Authority of Japan (GSI)",
    attributionUrl: "https://maps.gsi.go.jp/development/ichiran.html",
    minZoom: 2,
    maxZoom: 18,
    bounds: { west: 122.5, south: 20.0, east: 154.0, north: 46.0 },
    oceanColor: [0.68, 0.83, 0.94],
  },
  {
    id: "ga-au-national",
    label: "Geoscience Australia (AU)",
    provider: "Geoscience Australia",
    protocol: "arcgis-tile",
    urlTemplate: "https://services.ga.gov.au/gis/rest/services/NationalBaseMap/MapServer/tile/{z}/{y}/{x}",
    kind: "cartographic",
    category: "regional",
    version: "1",
    tileSize: { width: 256, height: 256 },
    requestPolicy: { prefetch: true },
    attribution: "© Commonwealth of Australia (Geoscience Australia, CC BY 4.0)",
    attributionUrl: "https://www.ga.gov.au/copyright",
    minZoom: 2,
    maxZoom: 16,
    bounds: { west: 112.0, south: -44.5, east: 155.0, north: -9.5 },
    oceanColor: [0.68, 0.84, 0.94],
  },
  {
    id: "geoportal-pl-ortho",
    label: "Geoportal Imagery (PL)",
    provider: "GUGiK Geoportal Poland",
    protocol: "xyz",
    urlTemplate: "https://mapy.geoportal.gov.pl/wss/service/PZGIK/ORTO/WMTS/StandardResolution?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=ORTOFOTOMAPA&STYLE=default&FORMAT=image/jpeg&TILEMATRIXSET=EPSG:3857&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}",
    kind: "photographic",
    category: "regional",
    version: "1",
    tileSize: { width: 256, height: 256 },
    requestPolicy: { prefetch: true },
    attribution: "GUGiK Geoportal.gov.pl (Open Geodata)",
    attributionUrl: "https://www.geoportal.gov.pl/",
    minZoom: 2,
    maxZoom: 18,
    bounds: { west: 14.0, south: 49.0, east: 24.3, north: 55.0 },
    oceanColor: [0.06, 0.15, 0.28],
  },
];

const RASTER_BASE_MAP_BY_ID = new Map(RASTER_BASE_MAP_SOURCES.map((source) => [source.id, source]));

export function resolveRasterBaseMapSource(source: string | RasterBaseMapSource | null | undefined): RasterBaseMapSource {
  if (source && typeof source !== "string") {
    return source;
  }

  const sourceId = typeof source === "string" ? currentRasterBaseMapId(source) : "";
  return RASTER_BASE_MAP_BY_ID.get(sourceId)
    ?? RASTER_BASE_MAP_BY_ID.get(DEFAULT_RASTER_BASE_MAP_ID)
    ?? RASTER_BASE_MAP_SOURCES[0];
}

export function isKnownRasterBaseMapId(value: string | null | undefined): boolean {
  return typeof value === "string" && RASTER_BASE_MAP_BY_ID.has(value);
}
/**
 * The source as requested with its key: the key joins each URL template and
 * the version changes, so images fetched without it are not reused. Without a
 * key, or for a source that needs none, the source itself.
 */
export function withSourceKey(source: RasterBaseMapSource, key: string): RasterBaseMapSource {
  const trimmed = key.trim();
  if (!source.apiKey || !trimmed) return source;
  const query = `${source.apiKey.query}=${encodeURIComponent(trimmed)}`;
  const addKey = (template: string): string => `${template}${template.includes("?") ? "&" : "?"}${query}`;
  return {
    ...source,
    urlTemplate: addKey(source.urlTemplate),
    version: `${source.version}-keyed`,
    ...(source.variants ? { variants: source.variants.map(variant => ({ ...variant, urlTemplate: addKey(variant.urlTemplate) })) } : {}),
  };
}
