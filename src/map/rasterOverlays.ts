/**
 * Pure ES2022 catalog of free, keyless, CORS-enabled transparent and chart
 * raster overlays that can be composited onto 2D terrain basemaps from the
 * Layers tab. Every endpoint here was live-probed for HTTP 200, valid image
 * bytes, CORS headers, and free/open licensing.
 */

export interface RasterOverlayTileCoord {
  z: number;
  x: number;
  y: number;
}

export interface RasterOverlayBounds {
  readonly west: number;
  readonly south: number;
  readonly east: number;
  readonly north: number;
}

export interface RasterOverlaySource {
  /** Stable short overlay id (also used in cache keys). */
  readonly id: string;
  /** SettingsRegistry boolean parameter id (`map.overlay.*`). */
  readonly settingId: string;
  /** Short label shown in the Layers tree. */
  readonly label: string;
  /** Provider group id (matches `section` in `LAYERS_TAB`). */
  readonly providerId: string;
  /** Human-readable provider name. */
  readonly provider: string;
  /** Tooltip / settings description. */
  readonly description: string;
  /** Tile URL template with `{z}`, `{x}`, `{y}` placeholders. */
  readonly urlTemplate: string;
  /** Coarsest zoom served by the provider (tiles below this zoom are skipped). */
  readonly minZoom: number;
  /** Finest zoom served by the provider (deeper terrain tiles sample a sub-rect). */
  readonly maxZoom: number;
  /** Composite alpha multiplier (0..1). */
  readonly opacity: number;
  /** True when the overlay carries meaningful data over open ocean (e.g. seamarks, weather radar, aviation charts). */
  readonly overOcean: boolean;
  /** Optional geographic coverage; tiles outside this box are skipped. */
  readonly bounds?: RasterOverlayBounds;
  /** Optional short coverage tag rendered beside the layer label (e.g. `"US"`). */
  readonly badge?: string;
  /** Attribution text. */
  readonly attribution: string;
  /** Attribution / license page URL. */
  readonly attributionUrl: string;
}

export interface RasterOverlayProviderGroup {
  readonly id: string;
  readonly section: string;
  readonly label: string;
  readonly attributionUrl: string;
  readonly attributionLabel: string;
  readonly defaultOpen: boolean;
  readonly overlays: readonly RasterOverlaySource[];
}

export const USGS_HYDRO_OVERLAY_ID = "map.overlay.usgsHydro";
export const USGS_HYDRO_CACHED_URL_TEMPLATE =
  "https://basemap.nationalmap.gov/arcgis/rest/services/USGSHydroCached/MapServer/tile/{z}/{y}/{x}";
export const USGS_HYDRO_CACHED_MAX_ZOOM = 16;
export const USGS_HYDRO_CACHED_BOUNDS: RasterOverlayBounds = { west: -180, south: -14, east: 180, north: 72 };

const US_CONUS_AK_HI_BOUNDS: RasterOverlayBounds = { west: -179.5, south: 18, east: -64, north: 72 };
const US_NEXRAD_BOUNDS: RasterOverlayBounds = { west: -130, south: 20, east: -60, north: 55 };

export const RASTER_OVERLAY_PROVIDERS: readonly RasterOverlayProviderGroup[] = [
  {
    id: "waymarked",
    section: "waymarked",
    label: "Waymarked Trails",
    attributionUrl: "https://waymarkedtrails.org/",
    attributionLabel: "OSM",
    defaultOpen: false,
    overlays: [
      {
        id: "waymarked-hiking",
        settingId: "map.overlay.waymarkedHiking",
        label: "Hiking trails",
        providerId: "waymarked",
        provider: "Waymarked Trails",
        description: "Official signed long-distance and local hiking routes from OpenStreetMap (CC BY-SA 3.0 / ODbL).",
        urlTemplate: "https://tile.waymarkedtrails.org/hiking/{z}/{x}/{y}.png",
        minZoom: 0,
        maxZoom: 18,
        opacity: 0.92,
        overOcean: false,
        attribution: "Waymarked Trails, © OpenStreetMap contributors",
        attributionUrl: "https://hiking.waymarkedtrails.org/",
      },
      {
        id: "waymarked-cycling",
        settingId: "map.overlay.waymarkedCycling",
        label: "Cycling routes",
        providerId: "waymarked",
        provider: "Waymarked Trails",
        description: "Signed international, national, regional, and local cycling routes from OpenStreetMap.",
        urlTemplate: "https://tile.waymarkedtrails.org/cycling/{z}/{x}/{y}.png",
        minZoom: 0,
        maxZoom: 18,
        opacity: 0.92,
        overOcean: false,
        attribution: "Waymarked Trails, © OpenStreetMap contributors",
        attributionUrl: "https://cycling.waymarkedtrails.org/",
      },
      {
        id: "waymarked-mtb",
        settingId: "map.overlay.waymarkedMtb",
        label: "Mountain biking",
        providerId: "waymarked",
        provider: "Waymarked Trails",
        description: "Marked mountain-bike trails and singletrack routes from OpenStreetMap.",
        urlTemplate: "https://tile.waymarkedtrails.org/mtb/{z}/{x}/{y}.png",
        minZoom: 0,
        maxZoom: 18,
        opacity: 0.92,
        overOcean: false,
        attribution: "Waymarked Trails, © OpenStreetMap contributors",
        attributionUrl: "https://mtb.waymarkedtrails.org/",
      },
      {
        id: "waymarked-slopes",
        settingId: "map.overlay.waymarkedSlopes",
        label: "Winter slopes",
        providerId: "waymarked",
        provider: "Waymarked Trails",
        description: "Marked downhill ski, Nordic, and sledding routes from OpenStreetMap.",
        urlTemplate: "https://tile.waymarkedtrails.org/slopes/{z}/{x}/{y}.png",
        minZoom: 0,
        maxZoom: 18,
        opacity: 0.92,
        overOcean: false,
        attribution: "Waymarked Trails, © OpenStreetMap contributors",
        attributionUrl: "https://slopes.waymarkedtrails.org/",
      },
      {
        id: "waymarked-riding",
        settingId: "map.overlay.waymarkedRiding",
        label: "Horseback riding",
        providerId: "waymarked",
        provider: "Waymarked Trails",
        description: "Signed equestrian and bridleway routes from OpenStreetMap.",
        urlTemplate: "https://tile.waymarkedtrails.org/riding/{z}/{x}/{y}.png",
        minZoom: 0,
        maxZoom: 18,
        opacity: 0.92,
        overOcean: false,
        attribution: "Waymarked Trails, © OpenStreetMap contributors",
        attributionUrl: "https://riding.waymarkedtrails.org/",
      },
      {
        id: "waymarked-skating",
        settingId: "map.overlay.waymarkedSkating",
        label: "Inline skating",
        providerId: "waymarked",
        provider: "Waymarked Trails",
        description: "Signed paved inline-skating routes from OpenStreetMap.",
        urlTemplate: "https://tile.waymarkedtrails.org/skating/{z}/{x}/{y}.png",
        minZoom: 0,
        maxZoom: 18,
        opacity: 0.92,
        overOcean: false,
        attribution: "Waymarked Trails, © OpenStreetMap contributors",
        attributionUrl: "https://skating.waymarkedtrails.org/",
      },
    ],
  },
  {
    id: "openrailwaymap",
    section: "openrailwaymap",
    label: "OpenRailwayMap",
    attributionUrl: "https://www.openrailwaymap.org/",
    attributionLabel: "OSM",
    defaultOpen: false,
    overlays: [
      {
        id: "openrailway-standard",
        settingId: "map.overlay.openRailwayStandard",
        label: "Rail infrastructure",
        providerId: "openrailwaymap",
        provider: "OpenRailwayMap",
        description: "Global railway tracks, stations, yards, trams, and subways rendered from OpenStreetMap.",
        urlTemplate: "https://tiles.openrailwaymap.org/standard/{z}/{x}/{y}.png",
        minZoom: 0,
        maxZoom: 19,
        opacity: 0.95,
        overOcean: false,
        attribution: "OpenRailwayMap, © OpenStreetMap contributors",
        attributionUrl: "https://www.openrailwaymap.org/",
      },
      {
        id: "openrailway-maxspeed",
        settingId: "map.overlay.openRailwayMaxspeed",
        label: "Max rail speeds",
        providerId: "openrailwaymap",
        provider: "OpenRailwayMap",
        description: "Railway lines colour-coded by posted maximum line speed.",
        urlTemplate: "https://tiles.openrailwaymap.org/maxspeed/{z}/{x}/{y}.png",
        minZoom: 0,
        maxZoom: 19,
        opacity: 0.95,
        overOcean: false,
        attribution: "OpenRailwayMap, © OpenStreetMap contributors",
        attributionUrl: "https://www.openrailwaymap.org/",
      },
      {
        id: "openrailway-signals",
        settingId: "map.overlay.openRailwaySignals",
        label: "Railway signals",
        providerId: "openrailwaymap",
        provider: "OpenRailwayMap",
        description: "Railway signalling, train protection systems, and mileposts.",
        urlTemplate: "https://tiles.openrailwaymap.org/signals/{z}/{x}/{y}.png",
        minZoom: 0,
        maxZoom: 19,
        opacity: 0.95,
        overOcean: false,
        attribution: "OpenRailwayMap, © OpenStreetMap contributors",
        attributionUrl: "https://www.openrailwaymap.org/",
      },
    ],
  },
  {
    id: "openseamap",
    section: "openseamap",
    label: "OpenSeaMap",
    attributionUrl: "https://www.openseamap.org/",
    attributionLabel: "OSM",
    defaultOpen: false,
    overlays: [
      {
        id: "openseamap-seamarks",
        settingId: "map.overlay.openSeaMap",
        label: "Nautical seamarks",
        providerId: "openseamap",
        provider: "OpenSeaMap",
        description: "Global nautical buoys, lighthouses, beacons, harbours, and shipping channel marks (draws over ocean and coast).",
        urlTemplate: "https://tiles.openseamap.org/seamark/{z}/{x}/{y}.png",
        minZoom: 0,
        maxZoom: 18,
        opacity: 0.95,
        overOcean: true,
        attribution: "OpenSeaMap, © OpenStreetMap contributors",
        attributionUrl: "https://www.openseamap.org/",
      },
    ],
  },
  {
    id: "opensnowmap",
    section: "opensnowmap",
    label: "OpenSnowMap",
    attributionUrl: "https://www.opensnowmap.org/",
    attributionLabel: "OSM",
    defaultOpen: false,
    overlays: [
      {
        id: "opensnowmap-pistes",
        settingId: "map.overlay.openSnowMap",
        label: "Ski pistes & lifts",
        providerId: "opensnowmap",
        provider: "OpenSnowMap",
        description: "Global alpine ski runs by difficulty, Nordic trails, and aerial lifts from OpenStreetMap.",
        urlTemplate: "https://tiles.opensnowmap.org/pistes/{z}/{x}/{y}.png",
        minZoom: 0,
        maxZoom: 18,
        opacity: 0.92,
        overOcean: false,
        attribution: "OpenSnowMap, © OpenStreetMap contributors",
        attributionUrl: "https://www.opensnowmap.org/",
      },
    ],
  },
  {
    id: "faa",
    section: "faa",
    label: "FAA Aeronautical Charts",
    attributionUrl: "https://www.faa.gov/air_traffic/flight_info/aeronav/",
    attributionLabel: "FAA",
    defaultOpen: false,
    overlays: [
      {
        id: "faa-vfr-sectional",
        settingId: "map.overlay.faaVfrSectional",
        label: "VFR Sectional (z8–12)",
        providerId: "faa",
        provider: "FAA Aeronautical Information Services",
        description: "US FAA VFR Sectional aeronautical charts draped over terrain (zooms 8–12, US coverage, public domain).",
        urlTemplate: "https://tiles.arcgis.com/tiles/ssFJjBXIUyZDrSYZ/arcgis/rest/services/VFR_Sectional/MapServer/tile/{z}/{y}/{x}",
        minZoom: 8,
        maxZoom: 12,
        opacity: 0.88,
        overOcean: true,
        bounds: US_CONUS_AK_HI_BOUNDS,
        badge: "US",
        attribution: "Federal Aviation Administration, Aeronautical Information Services",
        attributionUrl: "https://www.faa.gov/air_traffic/flight_info/aeronav/digital_products/vfr/",
      },
      {
        id: "faa-ifr-low",
        settingId: "map.overlay.faaIfrLow",
        label: "IFR Enroute Low (z7–12)",
        providerId: "faa",
        provider: "FAA Aeronautical Information Services",
        description: "US FAA IFR Enroute Low Altitude charts draped over terrain (zooms 7–12, US coverage, public domain).",
        urlTemplate: "https://tiles.arcgis.com/tiles/ssFJjBXIUyZDrSYZ/arcgis/rest/services/IFR_AreaLow/MapServer/tile/{z}/{y}/{x}",
        minZoom: 7,
        maxZoom: 12,
        opacity: 0.88,
        overOcean: true,
        bounds: US_CONUS_AK_HI_BOUNDS,
        badge: "US",
        attribution: "Federal Aviation Administration, Aeronautical Information Services",
        attributionUrl: "https://www.faa.gov/air_traffic/flight_info/aeronav/digital_products/ifr/",
      },
      {
        id: "faa-ifr-high",
        settingId: "map.overlay.faaIfrHigh",
        label: "IFR Enroute High (z6–9)",
        providerId: "faa",
        provider: "FAA Aeronautical Information Services",
        description: "US FAA IFR Enroute High Altitude charts draped over terrain (zooms 6–9, US coverage, public domain).",
        urlTemplate: "https://tiles.arcgis.com/tiles/ssFJjBXIUyZDrSYZ/arcgis/rest/services/IFR_High/MapServer/tile/{z}/{y}/{x}",
        minZoom: 6,
        maxZoom: 9,
        opacity: 0.88,
        overOcean: true,
        bounds: US_CONUS_AK_HI_BOUNDS,
        badge: "US",
        attribution: "Federal Aviation Administration, Aeronautical Information Services",
        attributionUrl: "https://www.faa.gov/air_traffic/flight_info/aeronav/digital_products/ifr/",
      },
    ],
  },
  {
    id: "weather",
    section: "weather",
    label: "Weather & Reference",
    attributionUrl: "https://mesonet.agron.iastate.edu/ogc/",
    attributionLabel: "IEM / EOX",
    defaultOpen: false,
    overlays: [
      {
        id: "noaa-nexrad",
        settingId: "map.overlay.noaaNexrad",
        label: "NOAA NEXRAD Radar (live)",
        providerId: "weather",
        provider: "Iowa Environmental Mesonet / NOAA",
        description: "Live US NEXRAD base reflectivity weather radar mosaic served via Iowa Environmental Mesonet (public domain).",
        urlTemplate: "https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/nexrad-n0q-900913/{z}/{x}/{y}.png",
        minZoom: 0,
        maxZoom: 12,
        opacity: 0.72,
        overOcean: true,
        bounds: US_NEXRAD_BOUNDS,
        badge: "US",
        attribution: "NOAA / Iowa Environmental Mesonet",
        attributionUrl: "https://mesonet.agron.iastate.edu/ogc/",
      },
      {
        id: "eox-overlay",
        settingId: "map.overlay.eoxOverlay",
        label: "EOX Borders & Labels",
        providerId: "weather",
        provider: "EOX Maps",
        description: "Lightweight global raster reference overlay with borders, coastlines, and place labels by EOX Maps (OpenStreetMap data).",
        urlTemplate: "https://tiles.maps.eox.at/wmts/1.0.0/overlay_base_3857/default/g/{z}/{y}/{x}.png",
        minZoom: 0,
        maxZoom: 13,
        opacity: 0.9,
        overOcean: true,
        attribution: "EOX::Maps, © OpenStreetMap contributors",
        attributionUrl: "https://maps.eox.at/",
      },
    ],
  },
];

export const RASTER_OVERLAY_SOURCES: readonly RasterOverlaySource[] = RASTER_OVERLAY_PROVIDERS.flatMap(
  group => group.overlays,
);

export const RASTER_OVERLAY_SETTING_IDS: readonly string[] = RASTER_OVERLAY_SOURCES.map(
  overlay => overlay.settingId,
);

export const RASTER_OVERLAY_BY_SETTING_ID: ReadonlyMap<string, RasterOverlaySource> = new Map(
  RASTER_OVERLAY_SOURCES.map(overlay => [overlay.settingId, overlay]),
);

export function rasterOverlayTileUrl(overlay: Pick<RasterOverlaySource, "urlTemplate">, tile: RasterOverlayTileCoord): string {
  return overlay.urlTemplate
    .replaceAll("{z}", String(tile.z))
    .replaceAll("{x}", String(tile.x))
    .replaceAll("{y}", String(tile.y));
}

export function isTileInRasterOverlayRange(
  overlay: Pick<RasterOverlaySource, "minZoom" | "bounds">,
  tile: RasterOverlayTileCoord,
): boolean {
  if (tile.z < overlay.minZoom) return false;
  if (!overlay.bounds) return true;
  const n = 2 ** tile.z;
  const westDeg = (tile.x / n) * 360 - 180;
  const eastDeg = ((tile.x + 1) / n) * 360 - 180;
  const northRad = Math.atan(Math.sinh(Math.PI * (1 - (2 * tile.y) / n)));
  const southRad = Math.atan(Math.sinh(Math.PI * (1 - (2 * (tile.y + 1)) / n)));
  const northDeg = (northRad * 180) / Math.PI;
  const southDeg = (southRad * 180) / Math.PI;
  return eastDeg >= overlay.bounds.west
    && westDeg <= overlay.bounds.east
    && northDeg >= overlay.bounds.south
    && southDeg <= overlay.bounds.north;
}

export function resolveRasterOverlayTile(
  overlay: Pick<RasterOverlaySource, "maxZoom">,
  tile: RasterOverlayTileCoord,
): {
  tile: RasterOverlayTileCoord;
  uOffset: number;
  vOffset: number;
  uvScale: number;
} {
  if (tile.z <= overlay.maxZoom) {
    return { tile, uOffset: 0, vOffset: 0, uvScale: 1 };
  }
  const shift = tile.z - overlay.maxZoom;
  const factor = 2 ** shift;
  const hx = tile.x >> shift;
  const hy = tile.y >> shift;
  return {
    tile: { z: overlay.maxZoom, x: hx, y: hy },
    uOffset: (tile.x - hx * factor) / factor,
    vOffset: (tile.y - hy * factor) / factor,
    uvScale: 1 / factor,
  };
}
