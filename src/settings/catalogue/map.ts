import { DEFAULT_RASTER_BASE_MAP_ID, RASTER_BASE_MAP_SOURCES, RETIRED_RASTER_BASE_MAP_IDS } from "../../map/rasterBaseMaps.js";
import { TERRAIN_SOURCES } from "../../terrain/terrainGrid.js";
import {
  GOOGLE_DETAIL_STEP,
  GOOGLE_ERROR_TARGET_BOUNDS,
  RASTER_DETAIL_ENVELOPE,
  RASTER_DETAIL_STEP,
} from "../../terrain/mapDetailPolicy.js";
import type { ParameterSpec } from "@g-ai/tabs-ui/settings";

/** Tab id for the globe's Basemap tab (rendered in the UI as `"Basemap"`). */
export const BASEMAP_TAB = "basemap";
/** Tab id for the Ocean tab (rendered in the UI as `"Ocean"`). */
export const OCEAN_TAB = "ocean";
/** Tab id for the 2D/sphere overview Map tab (rendered in the UI as `"Map"`). */
export const MAP_TAB = "map";

/** Default ocean coastline buffer (m) past vector land where map tiles are still fetched and blended. */
export const DEFAULT_OCEAN_COAST_BUFFER_METERS = 10_000;

/** Bounds for `map.ocean.coastBufferMeters`. */
export const OCEAN_COAST_BUFFER_BOUNDS = { min: 0, max: 100_000 } as const;

/** Default seabed depth cutoff (m below sea level) shallower than which coastal ocean map tiles are still fetched. */
export const DEFAULT_OCEAN_MIN_FETCH_DEPTH_METERS = 100;

/** Bounds for `map.ocean.minFetchDepthMeters`. */
export const OCEAN_MIN_FETCH_DEPTH_BOUNDS = { min: 0, max: 500 } as const;

/** Default Beer–Lambert optical water clarity length (m) for shallow-to-deep ocean haze. */
export const DEFAULT_OCEAN_WATER_CLARITY_METERS = 40;

/** Bounds for `map.ocean.waterClarityMeters`. */
export const OCEAN_WATER_CLARITY_BOUNDS = { min: 0, max: 200 } as const;

export const OCEAN_PARAMETERS: readonly ParameterSpec[] = [
  {
    id: "map.ocean",
    label: "Ocean surface",
    description: "Render open-ocean areas beyond the vector coastline as a sea-level surface instead of downloading and subdividing ocean map tiles. Flat mode keeps the ocean flat at 0 m ASL and blends coastal imagery into ocean colour by depth without underwater haze or Fresnel shading to save GPU resources.",
    unit: "none",
    kind: "choice",
    choices: [
      { id: "surface", label: "Sea-level surface" },
      { id: "flat", label: "Flat (low power)" },
      { id: "off", label: "Map tiles" },
    ],
    default: "surface",
    defaultReason: "Skips ocean map tile downloads and keeps ocean meshes flat at sea level along the vector coastline.",
    home: { tab: OCEAN_TAB, section: "surface", level: "main" },
    appliesLive: true,
    source: "src/babylon/createRasterTilesRuntime.ts",
  },
  {
    id: "map.ocean.coastBufferMeters",
    label: "Coastline buffer",
    description: "Extra distance past the vector coastline where map tiles are still fetched and blended before switching to the sea-level ocean surface.",
    unit: "m",
    kind: "number",
    bounds: () => OCEAN_COAST_BUFFER_BOUNDS,
    step: 1_000,
    scale: "linear",
    default: DEFAULT_OCEAN_COAST_BUFFER_METERS,
    defaultReason: "10 km preserves coastal shallows and smooth shoreline transitions while skipping open-ocean tile downloads.",
    home: { tab: OCEAN_TAB, section: "surface", level: "main" },
    appliesLive: true,
    source: "src/terrain/coastline/coastlineStore.ts",
  },
  {
    id: "map.ocean.minFetchDepthMeters",
    label: "Ocean fetch depth",
    description: "Maximum seabed depth below sea level where coastal ocean map tiles are still fetched when bathymetry is available; deeper water is skipped because water haze hides the seabed.",
    unit: "m",
    kind: "number",
    bounds: () => OCEAN_MIN_FETCH_DEPTH_BOUNDS,
    step: 10,
    scale: "linear",
    default: DEFAULT_OCEAN_MIN_FETCH_DEPTH_METERS,
    defaultReason: "By 100 m depth, Beer–Lambert water absorption makes the seabed opaque so deeper ocean tiles can be skipped without a visible seam.",
    home: { tab: OCEAN_TAB, section: "surface", level: "main" },
    appliesLive: true,
    source: "src/terrain/coastline/coastlineStore.ts",
  },
  {
    id: "map.ocean.waterClarityMeters",
    label: "Water clarity",
    description: "Optical attenuation length for Beer–Lambert underwater haze along coastlines and shallow shelves. 0 m disables water haze for a crisp shoreline cut.",
    unit: "m",
    kind: "number",
    bounds: () => OCEAN_WATER_CLARITY_BOUNDS,
    step: 5,
    scale: "linear",
    default: DEFAULT_OCEAN_WATER_CLARITY_METERS,
    defaultReason: "40 m matches clear oceanic water: turquoise shallow shelves fade smoothly into opaque deep ocean before 100 m depth.",
    home: { tab: OCEAN_TAB, section: "surface", level: "main" },
    appliesLive: true,
    source: "src/babylon/imagery/oceanSurfacePlugin.ts",
  },
];

export const MAP_SOURCE_PARAMETERS: readonly ParameterSpec[] = [
  {
    id: "map.source.basemap",
    label: "Basemap",
    description: "The map drawn on the globe: Google 3D Tiles with their own terrain, or a 2D basemap draped over the elevation provider.",
    unit: "none",
    kind: "choice",
    choices: [
      { id: "google", label: "Google 3D Tiles" },
      ...RASTER_BASE_MAP_SOURCES.map(source => ({ id: source.id, label: source.label })),
    ],
    default: DEFAULT_RASTER_BASE_MAP_ID,
    defaultReason: "USGS imagery needs no key; an app with a Google key makes Google 3D Tiles the default.",
    // A basemap its provider retired opens as its replacement.
    legacyValues: Object.entries(RETIRED_RASTER_BASE_MAP_IDS).map(([value, replacement]) => ({ value, replacement })),
    home: { tab: BASEMAP_TAB, section: "source", level: "main" },
    appliesLive: true,
    source: "src/settings/mapRuntimeConfig.ts",
  },
  {
    id: "map.source.elevation",
    label: "Elevation provider",
    description: "Where 2D basemaps get their terrain heights. Google 3D Tiles bring their own.",
    unit: "none",
    kind: "choice",
    choices: TERRAIN_SOURCES.map(source => ({ id: source.id, label: source.label })),
    default: TERRAIN_SOURCES[0].id,
    defaultReason: "Mapterhorn serves global terrain without a key.",
    home: { tab: BASEMAP_TAB, section: "source", level: "main" },
    appliesLive: true,
    source: "src/terrain/terrainTiles.ts",
  },
  ...OCEAN_PARAMETERS,
  {
    id: "map.source.googleKey",
    label: "Google Maps API key",
    description: "The key Google 3D Tiles are requested with. Saving applies immediately; select Google 3D Tiles to use it. It is sent to Google only, and kept on this device.",
    unit: "none",
    kind: "text",
    default: "",
    defaultReason: "No key is built in; `?gkey=` saves one on this device and leaves the address bar.",
    home: { tab: BASEMAP_TAB, section: "source", level: "main" },
    appliesLive: true,
    source: "src/babylon/createTilesRuntime.ts",
    sensitive: true,
  },
  {
    id: "map.source.cartoKey",
    label: "CARTO API key",
    description: "The key CARTO basemaps are requested with. It is sent to CARTO only, and kept on this device.",
    unit: "none",
    kind: "text",
    default: "",
    defaultReason: "No key is built in. Without one, CARTO answers with an \"API key required\" tile.",
    home: { tab: BASEMAP_TAB, section: "source", level: "main" },
    appliesLive: true,
    source: "src/map/rasterBaseMaps.ts",
    sensitive: true,
  },
];

/** Which loaded-detail drawing the HUD rail uses. */
export const MAP_DETAIL_LOADED_PRESENTATION_ID = "map.detail.loadedPresentation";

const RASTER_BOUNDS = { min: RASTER_DETAIL_ENVELOPE.coarsest, max: RASTER_DETAIL_ENVELOPE.finest };
const GOOGLE_BOUNDS = { min: GOOGLE_ERROR_TARGET_BOUNDS.finest, max: GOOGLE_ERROR_TARGET_BOUNDS.coarsest };
/** Terrain mesh error targets, px: from finer than a pixel to where relief is gone. */
const TERRAIN_BOUNDS = { min: 0.5, max: 64 };
/** In log2 px: a quarter of a level, as for 2D imagery. */
const TERRAIN_DETAIL_STEP = 0.25;

export const MAP_DETAIL_PARAMETERS: readonly ParameterSpec[] = [
  {
    id: "map.detail.imagery.range",
    label: "2D imagery detail range",
    description: "The part of the scale the detail rail spans for 2D basemaps, in levels finer (+) or coarser (−) than Normal.",
    unit: "levels",
    kind: "range",
    bounds: () => RASTER_BOUNDS,
    step: RASTER_DETAIL_STEP,
    scale: "linear",
    track: { reversed: true, ramp: "detail" },
    default: { min: RASTER_DETAIL_ENVELOPE.coarsest, max: RASTER_DETAIL_ENVELOPE.finest },
    defaultReason: "Every offset the imagery selector supports.",
    home: { tab: BASEMAP_TAB, section: "detail", level: "main" },
    appliesLive: true,
    source: "src/shell/mapDetailController.ts",
  },
  {
    id: "map.detail.imagery.default",
    label: "2D imagery default detail",
    description: "The detail 2D basemaps start at, in levels finer (+) or coarser (−) than Normal, where one image pixel covers about one screen pixel.",
    unit: "levels",
    kind: "number",
    named: [{ id: "normal", label: "Normal" }],
    bounds: () => RASTER_BOUNDS,
    step: RASTER_DETAIL_STEP,
    scale: "linear",
    track: { reversed: true, ramp: "detail" },
    default: "normal",
    defaultReason: "Normal: one image pixel on about one screen pixel.",
    home: { tab: BASEMAP_TAB, section: "detail", level: "main" },
    appliesLive: true,
    source: "src/shell/mapDetailController.ts",
  },
  {
    id: "map.detail.google.range",
    label: "Google detail range",
    description: "The part of the scale the detail rail spans for Google 3D Tiles: the screen-space error the mesh may leave, in pixels. Smaller is finer and loads more.",
    unit: "px",
    kind: "range",
    bounds: () => GOOGLE_BOUNDS,
    step: GOOGLE_DETAIL_STEP,
    scale: "log2",
    track: { ramp: "detail" },
    default: { min: 4, max: 64 },
    defaultReason: "From 4 px, near the finest most devices sustain, to 64 px, where the mesh visibly coarsens.",
    home: { tab: BASEMAP_TAB, section: "detail", level: "main" },
    appliesLive: true,
    source: "src/shell/mapDetailController.ts",
  },
  {
    id: "map.detail.google.default",
    label: "Google default detail",
    description: "The screen-space error Google 3D Tiles start at: a number of pixels, or a recommendation.",
    unit: "px",
    kind: "number",
    named: [
      { id: "renderer-default", label: "Recommended by the tiles renderer" },
      { id: "device-hints", label: "Recommended from this device's processor and memory" },
    ],
    bounds: () => GOOGLE_BOUNDS,
    step: GOOGLE_DETAIL_STEP,
    scale: "log2",
    track: { ramp: "detail" },
    default: 32,
    defaultReason: "32 px, coarser than the 20 px Google's tiles plugin recommends: fewer tiles to load and draw. Tried on the flight on 8 November 2026 and kept for speed.",
    home: { tab: BASEMAP_TAB, section: "detail", level: "main" },
    appliesLive: true,
    source: "src/shell/mapDetailController.ts",
  },
  {
    id: "map.detail.terrain.range",
    label: "Terrain mesh detail range",
    description: "The screen-space error the 2D basemaps' terrain mesh may show, in pixels: where the linked detail rail and automatic adjustment may move it. Smaller is finer and loads more.",
    unit: "px",
    kind: "range",
    bounds: () => TERRAIN_BOUNDS,
    step: TERRAIN_DETAIL_STEP,
    scale: "log2",
    track: { ramp: "detail" },
    default: { min: 2, max: 16 },
    defaultReason: "From 2 px, Cesium's default for terrain, to 16 px, where relief visibly flattens.",
    home: { tab: BASEMAP_TAB, section: "detail", level: "main" },
    appliesLive: true,
    source: "src/babylon/createRasterTilesRuntime.ts",
  },
  {
    id: "map.detail.terrain.default",
    label: "Terrain mesh default detail",
    description: "The screen-space error the terrain mesh aims for, in pixels, before the detail rail or automatic adjustment move it: a tile splits while its geometric error projects larger than this.",
    unit: "px",
    kind: "number",
    bounds: () => TERRAIN_BOUNDS,
    step: TERRAIN_DETAIL_STEP,
    scale: "log2",
    track: { ramp: "detail" },
    default: 4,
    defaultReason: "About the error terrain showed under the camera before this became a setting.",
    home: { tab: BASEMAP_TAB, section: "detail", level: "main" },
    appliesLive: true,
    source: "src/babylon/createRasterTilesRuntime.ts",
  },
  {
    id: "map.detail.linkTerrainToImagery",
    label: "Detail rail moves terrain too",
    description: "On, each level the 2D detail rail moves finer halves the terrain mesh's error, within its range; off, the rail moves imagery only.",
    unit: "none",
    kind: "boolean",
    default: true,
    defaultReason: "Finer imagery on coarse relief looks wrong, and coarser imagery rarely needs fine relief.",
    home: { tab: BASEMAP_TAB, section: "detail", level: "main" },
    appliesLive: true,
    source: "src/babylon/createRasterTilesRuntime.ts",
  },
  {
    id: MAP_DETAIL_LOADED_PRESENTATION_ID,
    label: "Loaded detail on the rail",
    description: "What the detail rail draws for tiles that are on screen. Tile distribution is a bar for each band of visible tiles. I-beam is the previous single marker.",
    unit: "none",
    kind: "choice",
    choices: [
      { id: "distribution", label: "Tile distribution" },
      { id: "marker", label: "I-beam" },
    ],
    default: "distribution",
    defaultReason: "The rail shows how many visible tiles sit at each detail. I-beam keeps the previous marker.",
    home: { tab: BASEMAP_TAB, section: "detail", level: "main" },
    appliesLive: true,
    source: "src/map/mapDetailSlider.ts",
  },
  {
    id: "map.detail.imageryPath",
    label: "2D imagery path",
    description: "How 2D imagery is chosen and drawn: by its projected pixel size from a paged atlas, or one image per terrain tile.",
    unit: "none",
    kind: "choice",
    choices: [
      { id: "atlas", label: "Projected atlas" },
      { id: "legacy", label: "Per terrain tile" },
    ],
    default: "atlas",
    defaultReason: "Released with the evidence in validation/evidence/map-detail/; per-tile imagery is the rollback.",
    home: { tab: BASEMAP_TAB, section: "detail", level: "all" },
    appliesLive: false,
    source: "src/babylon/createRasterTilesRuntime.ts",
  },
  {
    id: "map.focus.mode",
    label: "Load around",
    description: "What decides the ground that loads: what the camera sees, everything within the radius of the focus point in every direction, or both. Around the focus point, turning the camera loads nothing new.",
    unit: "none",
    kind: "choice",
    choices: [
      { id: "view", label: "View", description: "What the camera sees, refined by its projected size. The least memory and bandwidth." },
      { id: "around", label: "Around the focus point", description: "Everything within the radius, refined as if seen from the focus point; beyond it only what covers the globe coarsely. The most memory." },
      { id: "both", label: "View and focus point", description: "The union of both: turning the camera loads only what lies beyond the radius." },
    ],
    default: "view",
    defaultReason: "What the camera sees costs the least memory and bandwidth.",
    home: { tab: BASEMAP_TAB, section: "detail", level: "main" },
    appliesLive: true,
    source: "src/terrain/imagery/imagerySelector.ts",
  },
  {
    id: "map.focus.point",
    label: "Focus point",
    description: "The point the region is loaded around. An app may add its own, such as an aircraft.",
    unit: "none",
    kind: "choice",
    choices: [{ id: "orbit-target", label: "Orbit target" }],
    dynamicChoices: true,
    default: "orbit-target",
    defaultReason: "The point the camera turns around.",
    home: { tab: BASEMAP_TAB, section: "detail", level: "main" },
    appliesLive: true,
    source: "src/settings/cameraSettings.ts",
  },
  {
    id: "map.focus.radius",
    label: "Focus radius",
    description: "How far from the focus point the region reaches in every direction. Larger loads more.",
    unit: "m",
    kind: "number",
    bounds: () => ({ min: 250, max: 200_000 }),
    scale: "log2",
    step: 0.05,
    default: 10_000,
    defaultReason: "A starting value; the reading beside it estimates the imagery pages it implies.",
    home: { tab: BASEMAP_TAB, section: "detail", level: "main" },
    appliesLive: true,
    source: "src/terrain/imagery/imagerySelector.ts",
  },
  {
    id: "map.focus.horizonCull",
    label: "Skip ground below the focus point's horizon",
    description: "Ground the focus point cannot see over the curve of the Earth is not loaded for the region.",
    unit: "none",
    kind: "boolean",
    default: true,
    defaultReason: "Nothing near the focus point can see it.",
    home: { tab: BASEMAP_TAB, section: "detail", level: "all" },
    appliesLive: true,
    source: "src/terrain/imagery/imagerySelector.ts",
  },
  {
    id: "map.focus.detailBelow.imagery",
    label: "Finest 2D imagery around the focus point",
    description: "The finest 2D imagery the region may ask for, in levels around Normal; the view's own request still applies to what it sees.",
    unit: "levels",
    kind: "number",
    named: [{ id: "detail", label: "As the detail setting" }],
    bounds: () => RASTER_BOUNDS,
    step: RASTER_DETAIL_STEP,
    scale: "linear",
    track: { reversed: true, ramp: "detail" },
    default: "detail",
    defaultReason: "The region asks for what the Detail setting asks for.",
    home: { tab: BASEMAP_TAB, section: "detail", level: "all" },
    appliesLive: true,
    source: "src/babylon/imagery/createImageryRuntime.ts",
  },
  {
    id: "map.focus.detailBelow.google",
    label: "Finest Google detail around the focus point",
    description: "The smallest screen-space error the region may ask Google 3D Tiles for; the view's own request still applies to what it sees.",
    unit: "px",
    kind: "number",
    named: [{ id: "detail", label: "As the detail setting" }],
    bounds: () => GOOGLE_BOUNDS,
    step: GOOGLE_DETAIL_STEP,
    scale: "log2",
    track: { ramp: "detail" },
    default: "detail",
    defaultReason: "The region asks for what the Detail setting asks for.",
    home: { tab: BASEMAP_TAB, section: "detail", level: "all" },
    appliesLive: true,
    source: "src/babylon/createTilesRuntime.ts",
  },
  {
    id: "map.focus.refineFrom",
    label: "Refine Google mesh from",
    description: "The point Google 3D Tiles measure distance from when choosing mesh detail for what the camera sees: the camera, or the focus point.",
    unit: "none",
    kind: "choice",
    choices: [
      { id: "camera", label: "Camera" },
      { id: "focus", label: "Focus point" },
    ],
    default: "camera",
    defaultReason: "The camera is where the mesh is seen from.",
    home: { tab: BASEMAP_TAB, section: "detail", level: "main" },
    appliesLive: true,
    source: "src/babylon/createTilesRuntime.ts",
  },
  {
    id: "map.focus.refineBasemapFrom",
    label: "Refine 2D basemaps from",
    description: "What 2D imagery and terrain measure detail from for what the camera sees: the focus point, so turning or tilting the camera around it changes no detail and loads nothing again, or the camera.",
    unit: "none",
    kind: "choice",
    choices: [
      { id: "focus", label: "Focus point", description: "Detail falls off with distance from the focus point, as seen from the camera's distance to it. Turning or tilting around the point keeps what is loaded." },
      { id: "camera", label: "Camera", description: "Detail follows how large the ground looks from the camera: ground nearer the camera than the focus point gets more, and turning or tilting changes what loads." },
    ],
    default: "focus",
    defaultReason: "Turning or tilting the camera around the point it looks at should not reload the map.",
    home: { tab: BASEMAP_TAB, section: "detail", level: "main" },
    appliesLive: true,
    source: "src/terrain/imagery/imagerySelector.ts",
  },
];

/** The flat Map tab's provider. Separate from the basemap the globe is draped with. */
export const OVERVIEW_PROVIDER_ID = "map.overview.provider";
export const OVERVIEW_PROVIDER_CURRENT = "current";
export const OVERVIEW_PROVIDER_CHARTS = "aeronautical";

/** Sphere drapes the same tiles on a globe. Mercator is the flat map. */
export const OVERVIEW_PROJECTION_ID = "map.overview.projection";
export const OVERVIEW_PROJECTION_SPHERE = "sphere";
export const OVERVIEW_PROJECTION_MERCATOR = "mercator";

export const OVERVIEW_MAP_PARAMETERS: readonly ParameterSpec[] = [
  {
    id: OVERVIEW_PROVIDER_ID,
    label: "Overview map",
    description: "The flat map in the Map tab: the current basemap from above, or another provider.",
    unit: "none",
    kind: "choice",
    choices: [
      { id: OVERVIEW_PROVIDER_CURRENT, label: "Current basemap" },
      { id: OVERVIEW_PROVIDER_CHARTS, label: "Aeronautical charts" },
      ...RASTER_BASE_MAP_SOURCES.map(source => ({ id: source.id, label: source.label })),
    ],
    default: OVERVIEW_PROVIDER_CHARTS,
    defaultReason: "The Map tab opens on aeronautical charts. The globe keeps its own basemap.",
    home: { tab: MAP_TAB, section: "source", level: "main" },
    appliesLive: true,
    source: "src/map/overviewMap.ts",
  },
  {
    id: OVERVIEW_PROJECTION_ID,
    label: "Map shape",
    description: "The Map tab draws a globe by default, draping the same tiles a flat map would. Aeronautical charts are published as flat tiles, so the sphere shows those tiles on the globe.",
    unit: "none",
    kind: "choice",
    choices: [
      { id: OVERVIEW_PROJECTION_SPHERE, label: "Sphere" },
      { id: OVERVIEW_PROJECTION_MERCATOR, label: "2D" },
    ],
    default: OVERVIEW_PROJECTION_SPHERE,
    defaultReason: "The Map tab opens on a globe. The same chart tiles are draped on it; 2D is the flat map.",
    home: { tab: MAP_TAB, section: "source", level: "main" },
    appliesLive: true,
    source: "src/map/overviewMap.ts",
  },
];
