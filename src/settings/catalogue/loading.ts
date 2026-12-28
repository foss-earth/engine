import { DEFAULT_RETRY_DELAY_MS } from "../../terrain/retryDelay.js";
import {
  DEFAULT_SPHERE_MIN_CLEARANCE_M,
  MAX_SPHERE_MIN_CLEARANCE_M,
  MIN_SPHERE_MIN_CLEARANCE_M,
  SPHERE_MIN_CLEARANCE_SETTING_ID,
} from "../../terrain/surfaceRepresentationPolicy.js";
import { FORECAST_DEFAULTS, MAX_LOOKAHEAD_MS, MAX_PREDICTION_SLOTS } from "../../terrain/imagery/forecastLimits.js";
import type { DeviceContext, ParameterBounds, ParameterSpec } from "@g-ai/tabs-ui/settings";
import { BASEMAP_TAB } from "./map.js";
import { DEFAULT_SAVED_TILE_JOBS } from "../mapCacheParameters.js";

const MiB = 1024 * 1024;
/** One atlas page slot: 288 px square with its gutter, RGBA, with mips. */
const SLOT_BYTES = 288 * 288 * 4 * (4 / 3);
/** The smallest atlas the imagery runtime can use: 24 slots and a page table. */
const MIN_ATLAS_MIB = 32;
/** Bounded default when a browser omits deviceMemory on a capable modern non-touch renderer. */
const CAPABLE_DESKTOP_UNKNOWN_MEMORY_MIB = 256;
/** Conservative uplift for high-core touch devices when deviceMemory is omitted. */
const CAPABLE_TOUCH_UNKNOWN_MEMORY_MIB = 192;
/** Conservative fallback when renderer capabilities or device class are unknown or constrained. */
const CONSERVATIVE_UNKNOWN_MEMORY_MIB = 128;
/** Maximum 2D texture array layers guaranteed by WebGL 2 and WebGPU. */
const MAX_ATLAS_LAYERS = 256;
/** Maximum page slots addressable by a 16-bit RG page-table entry. */
const MAX_ATLAS_SLOTS = 65536;

function rendererModeLabel(mode: string | null): string {
  if (mode === "webgpu") return "WebGPU";
  if (mode === "webgl2") return "WebGL 2";
  if (mode === "webgl") return "WebGL";
  return "the renderer";
}

/**
 * The largest single-layer and multi-layer atlas a renderer can hold, in MiB:
 * on WebGL 1, one power-of-two 2D texture up to 4096 px; on WebGL 2 and WebGPU,
 * a 2D texture array scaling across layers up to 8192 MiB. Null until the
 * renderer is known.
 */
export function atlasLimitMiB(context: Pick<DeviceContext, "rendererMode" | "maxTextureSize">): { mib: number; side: number; maxMib: number } | null {
  if (!context.maxTextureSize) return null;
  const side = context.rendererMode === "webgl"
    ? 2 ** Math.floor(Math.log2(Math.min(4096, context.maxTextureSize)))
    : context.maxTextureSize;
  const slots = Math.floor(side / 288) ** 2;
  const mib = Math.floor((slots * SLOT_BYTES + 1024 * 1024 * 4) / MiB);
  const maxSlots = context.rendererMode === "webgl" ? slots : Math.min(MAX_ATLAS_SLOTS, slots * MAX_ATLAS_LAYERS);
  const maxMib = Math.min(8192, Math.floor((maxSlots * SLOT_BYTES + 1024 * 1024 * 4) / MiB));
  return { mib, side, maxMib };
}

function gpuBudgetBounds(context: DeviceContext): ParameterBounds {
  const limit = atlasLimitMiB(context);
  if (!limit) return { min: MIN_ATLAS_MIB, max: 8192, reason: "the renderer's texture limit is not known until it starts" };
  return { min: MIN_ATLAS_MIB, max: Math.max(MIN_ATLAS_MIB, limit.maxMib), reason: `the largest atlas a ${limit.side} px texture holds` };
}

export function gpuBudgetDefault(context: DeviceContext): { value: number; derivedFrom: string } {
  const bounds = gpuBudgetBounds(context);
  const limit = atlasLimitMiB(context);
  const singleLayerMax = limit ? Math.max(MIN_ATLAS_MIB, limit.mib) : bounds.max;
  let share: number;
  let origin: string;
  if (context.deviceMemoryGiB) {
    share = Math.round((context.deviceMemoryGiB * 1024) / 32);
    origin = `1/32 of the ${context.deviceMemoryGiB} GiB the browser reports`;
  } else {
    const modern = context.rendererMode === "webgpu" || context.rendererMode === "webgl2";
    const largeTexture = typeof context.maxTextureSize === "number" && context.maxTextureSize >= 8192;
    const cores = typeof context.hardwareConcurrency === "number" ? context.hardwareConcurrency : 0;
    if (modern && largeTexture && !context.touch && cores >= 4) {
      share = CAPABLE_DESKTOP_UNKNOWN_MEMORY_MIB;
      origin = `${share} MiB, because this browser does not report device memory, using ${rendererModeLabel(context.rendererMode)} (${context.maxTextureSize} px textures) and ${cores} threads`;
    } else if (modern && largeTexture && context.touch && cores >= 8) {
      share = CAPABLE_TOUCH_UNKNOWN_MEMORY_MIB;
      origin = `${share} MiB, because this browser does not report device memory, using ${rendererModeLabel(context.rendererMode)} (${context.maxTextureSize} px textures) and ${cores} threads on a touch device`;
    } else {
      share = CONSERVATIVE_UNKNOWN_MEMORY_MIB;
      origin = `${share} MiB, because this browser does not say how much memory the device has`;
    }
  }
  const value = Math.max(bounds.min, Math.min(singleLayerMax, share));
  return {
    value,
    derivedFrom: `${origin}${value !== share ? `, limited to ${value} MiB by ${bounds.reason ?? "the bounds"}` : ""}`,
  };
}

interface Quantity {
  id: string;
  label: string;
  description: string;
  unit: ParameterSpec["unit"];
  min: number;
  max: number;
  fallback: number;
  reason: string;
  source: string;
  section?: "loading" | "selection" | "terrain-selection";
  level?: "main" | "all";
  scale?: "linear" | "log2";
  step?: number;
}

function quantity(spec: Quantity): ParameterSpec {
  return {
    id: spec.id,
    label: spec.label,
    description: spec.description,
    unit: spec.unit,
    kind: "number",
    bounds: () => ({ min: spec.min, max: spec.max }),
    scale: spec.scale ?? "linear",
    ...(spec.step !== undefined ? { step: spec.step } : {}),
    default: spec.fallback,
    defaultReason: spec.reason,
    home: { tab: BASEMAP_TAB, section: spec.section ?? "loading", level: spec.level ?? "all" },
    appliesLive: true,
    source: spec.source,
  };
}

const IMAGERY_RUNTIME = "src/babylon/imagery/createImageryRuntime.ts";
const IMAGERY_FORECAST = "src/babylon/imagery/imageryPrediction.ts";
const RASTER_RUNTIME = "src/babylon/createRasterTilesRuntime.ts";
const GOOGLE_RUNTIME = "src/babylon/createTilesRuntime.ts";
const MAP_CACHE = "src/browser/mapCache.ts";
const SELECTOR = "src/terrain/imagery/imagerySelector.ts";
const TERRAIN_SELECTOR = "src/terrain/terrainSelector.ts";
const STARTING_VALUE = "The starting calibration of the projected-imagery work; not yet measured across devices.";

export const MAP_LOADING_PARAMETERS: readonly ParameterSpec[] = [
  {
    id: "map.loading.drawOnlyChanges",
    label: "Draw only what changed while maps load",
    description: "While 2D map or Google tiles load and nothing moves, the maps' updates run without drawing, and a frame is drawn only when a tile, an image or a mesh changes what is shown. Off, every display frame is drawn for as long as anything loads. Applies where the host runs map work outside frames, as the FOSS Earth app does.",
    kind: "boolean",
    unit: "none",
    default: true,
    defaultReason: "The same pictures with a quarter of the frames: a cold load of the app with the camera still drew 3,385–3,398 frames, now 864–874, its render CPU fell by two thirds and its GPU time by three quarters (performance ledger P-112).",
    home: { tab: BASEMAP_TAB, section: "loading", level: "all" },
    appliesLive: true,
    source: "src/babylon/createGlobeRuntime.ts",
  },
  {
    id: SPHERE_MIN_CLEARANCE_SETTING_ID,
    label: "Minimum sphere preview altitude (km)",
    description: "Minimum eye clearance above conservative ground before the temporary globe preview or fallback sphere may appear (0–2,000 km; stored in metres). Zero disables only this distance cutoff; projected shape-error checks still apply.",
    unit: "m",
    kind: "number",
    bounds: () => ({ min: MIN_SPHERE_MIN_CLEARANCE_M, max: MAX_SPHERE_MIN_CLEARANCE_M }),
    scale: "linear",
    step: 1_000,
    default: DEFAULT_SPHERE_MIN_CLEARANCE_M,
    defaultReason: "100 km prevents low and mid-altitude views from sitting inside or clipping against a spherical stand-in before terrain loads.",
    home: { tab: BASEMAP_TAB, section: "loading", level: "main" },
    appliesLive: true,
    source: "src/terrain/surfaceRepresentationPolicy.ts",
  },
  {
    id: "map.terrain.proximityAnchor",
    label: "Proximity anchor",
    description: "Prepare nearby ground around the camera eye, the selected focus point, or both.",
    kind: "choice",
    unit: "none",
    choices: [{"id":"eye","label":"Eye"},{"id":"focus","label":"Focus"},{"id":"both","label":"Both"}],
    default: "both",
    defaultReason: "Starting proximity LOD tuning; applies while Robust orbit LOD is on.",
    home: { tab: BASEMAP_TAB, section: "terrain-selection", level: "all" },
    appliesLive: true,
    source: TERRAIN_SELECTOR,
  },
  {
    id: "map.terrain.proximityBlendMode",
    label: "Detail blend",
    description: "Combine view and proximity detail by their maximum, a smooth power norm, or their sum.",
    kind: "choice",
    unit: "none",
    choices: [{"id":"max","label":"Max"},{"id":"power-norm","label":"Power"},{"id":"weighted-sum","label":"Sum"}],
    default: "max",
    defaultReason: "Starting proximity LOD tuning; applies while Robust orbit LOD is on.",
    home: { tab: BASEMAP_TAB, section: "terrain-selection", level: "all" },
    appliesLive: true,
    source: TERRAIN_SELECTOR,
  },
  quantity({
    id: "map.terrain.proximityBlendPower", label: "Blend power", unit: "ratio", min: 1, max: 8, step: 0.5, fallback: 2, section: "terrain-selection",
    description: "How smoothly view and proximity detail combine in Power mode.",
    reason: "Starting proximity LOD tuning; applies while Robust orbit LOD is on.", source: TERRAIN_SELECTOR,
  }),
  quantity({
    id: "map.terrain.losWeight", label: "View weight", unit: "ratio", min: 0, max: 4, step: 0.05, fallback: 1, section: "terrain-selection",
    description: "How strongly visible terrain contributes to detail selection.",
    reason: "Starting proximity LOD tuning; applies while Robust orbit LOD is on.", source: TERRAIN_SELECTOR,
  }),
  quantity({
    id: "map.terrain.losGazeExponent", label: "Gaze exponent", unit: "ratio", min: 0, max: 8, step: 0.25, fallback: 0, section: "terrain-selection",
    description: "Concentrates visible detail toward the view center; zero weights the whole view equally.",
    reason: "Starting proximity LOD tuning; applies while Robust orbit LOD is on.", source: TERRAIN_SELECTOR,
  }),
  quantity({
    id: "map.terrain.losPeripheralFloor", label: "Peripheral floor", unit: "ratio", min: 0.05, max: 1, step: 0.05, fallback: 0.25, section: "terrain-selection",
    description: "The smallest share of view detail kept at the edges when gaze weighting is enabled.",
    reason: "Starting proximity LOD tuning; applies while Robust orbit LOD is on.", source: TERRAIN_SELECTOR,
  }),
  quantity({
    id: "map.terrain.proximityWeight", label: "Proximity weight", unit: "ratio", min: 0, max: 4, step: 0.05, fallback: 1, section: "terrain-selection",
    description: "How strongly nearby terrain contributes to detail selection; the safety core retains its minimum level independently.",
    reason: "Starting proximity LOD tuning; applies while Robust orbit LOD is on.", source: TERRAIN_SELECTOR,
  }),
  quantity({
    id: "map.terrain.proximityCoreMeters", label: "Safety core", unit: "m", min: 15, max: 2000, step: 0.1, fallback: 200, scale: "log2", section: "terrain-selection",
    description: "Nearby ground within this radius retains the minimum proximity detail.",
    reason: "Starting proximity LOD tuning; applies while Robust orbit LOD is on.", source: TERRAIN_SELECTOR,
  }),
  quantity({
    id: "map.terrain.proximityRadiusMeters", label: "Proximity radius", unit: "m", min: 50, max: 50000, step: 0.1, fallback: 1500, scale: "log2", section: "terrain-selection",
    description: "The outer horizontal radius of terrain refined around each anchor and its predicted motion.",
    reason: "Starting proximity LOD tuning; applies while Robust orbit LOD is on.", source: TERRAIN_SELECTOR,
  }),
  quantity({
    id: "map.terrain.proximityHeightMeters", label: "Proximity height", unit: "m", min: 20, max: 10000, step: 0.1, fallback: 600, scale: "log2", section: "terrain-selection",
    description: "The vertical clearance within which proximity detail applies.",
    reason: "Starting proximity LOD tuning; applies while Robust orbit LOD is on.", source: TERRAIN_SELECTOR,
  }),
  quantity({
    id: "map.terrain.proximityFalloffExponent", label: "Proximity falloff", unit: "ratio", min: 0.25, max: 4, step: 0.25, fallback: 1, section: "terrain-selection",
    description: "Shapes how proximity detail fades between the safety core and outer radius.",
    reason: "Starting proximity LOD tuning; applies while Robust orbit LOD is on.", source: TERRAIN_SELECTOR,
  }),
  quantity({
    id: "map.terrain.proximityLookaheadSeconds", label: "Motion lookahead", unit: "s", min: 0, max: 5, step: 0.1, fallback: 1.5, scale: "log2", section: "terrain-selection",
    description: "How far ahead along anchor motion to prepare nearby terrain.",
    reason: "Starting proximity LOD tuning; applies while Robust orbit LOD is on.", source: TERRAIN_SELECTOR,
  }),
  quantity({
    id: "map.terrain.minProximityZoom", label: "Minimum proximity level", unit: "levels", min: 0, max: 18, step: 1, fallback: 14, section: "terrain-selection",
    description: "The minimum terrain level in the safety core, independent of visual detail and limited by the finest terrain level.",
    reason: "Starting proximity LOD tuning; applies while Robust orbit LOD is on.", source: TERRAIN_SELECTOR,
  }),
  quantity({
    id: "map.terrain.maxProximityErrorPx", label: "Maximum proximity error", unit: "px", min: 1, max: 128, step: 0.25, fallback: 8, scale: "log2", section: "terrain-selection",
    description: "The largest Google 3D tile error allowed in the safety core, independent of visual detail.",
    reason: "Starting proximity LOD tuning; applies while Robust orbit LOD is on.", source: TERRAIN_SELECTOR,
  }),
  {
    id: "map.imagery.gpuBudget",
    label: "2D imagery GPU memory",
    description: "How much GPU memory the complete 2D imagery atlas mip chain and full transactional page-table texture may use. More keeps more imagery at full detail while the view moves; changing it reloads the imagery.",
    unit: "MiB",
    kind: "number",
    bounds: gpuBudgetBounds,
    scale: "log2",
    step: 0.05,
    default: gpuBudgetDefault,
    defaultReason: "A share of the browser's reported memory, or a bounded renderer-capability default (up to 256 MiB on non-touch WebGPU/WebGL 2 with at least 8192 px textures and 4 threads) when deviceMemory is unavailable, bounded by the renderer's single-layer texture limit. Includes both physical table versions used for managed transactional publication.",
    home: { tab: BASEMAP_TAB, section: "loading", level: "main" },
    alsoIn: [{ tab: "renderer", section: "main", level: "main" }],
    appliesLive: true,
    source: IMAGERY_RUNTIME,
  },
  quantity({
    id: "map.imagery.stagingBudget", label: "2D imagery waiting for upload", unit: "MiB", min: 1, max: 512, fallback: 16, scale: "log2",
    description: "Decoded imagery that may wait to go to the GPU, requests in flight included. More lets downloads run further ahead of uploads.",
    reason: STARTING_VALUE, source: "src/terrain/imagery/imageryResidency.ts",
  }),
  quantity({
    id: "map.imagery.concurrentRequests", label: "2D imagery requests at once", unit: "count", min: 1, max: 32, fallback: 16,
    description: "Imagery requests in flight at the same time. A source's own policy may allow fewer.",
    reason: "Sixteen. On the tour's first view at 80 ms a request, 16 elevation and imagery requests asleep the renderer in 2.9 s on a desktop and 13.4 s on a 4× phone proxy, against 5.7 s and 15.6 s at 6. HTTP/1.1 hosts still open six connections.", source: "src/terrain/imagery/imageryResidency.ts",
  }),
  quantity({
    id: "map.imagery.queuedRequests", label: "2D imagery requests queued", unit: "count", min: 8, max: 4096, fallback: 128, scale: "log2",
    description: "Imagery the view wants that may wait for a request. Beyond it, the least useful is left out until the view settles.",
    reason: STARTING_VALUE, source: "src/terrain/imagery/imageryResidency.ts",
  }),
  quantity({
    id: "map.imagery.uploadPerFrame", label: "2D imagery upload per frame", unit: "MiB", min: 0.25, max: 64, fallback: 2, scale: "log2",
    description: "Imagery written to the GPU in one frame. More fills in faster and costs more frame time while it does.",
    reason: STARTING_VALUE, source: IMAGERY_RUNTIME,
  }),
  quantity({
    id: "map.imagery.selectionTimePerFrame", label: "2D imagery selection time per frame", unit: "ms", min: 0.25, max: 16, fallback: 2, scale: "log2",
    description: "Processor time one frame may spend choosing and preparing imagery before it continues in the next.",
    reason: STARTING_VALUE, source: IMAGERY_RUNTIME,
  }),
  quantity({
    id: "map.imagery.missingRetryAfter", label: "Ask again for missing imagery after", unit: "s", min: 10, max: 86_400, fallback: 600, scale: "log2", step: 0.05,
    description: "How long an image the server says it does not have is remembered before it is asked for again. Meanwhile a coarser level stands in.",
    reason: "What the atlas remembered a missing image for before this became a parameter.", source: "src/terrain/imagery/imageryResidency.ts",
  }),
  {
    id: "map.retryDelay",
    label: "Retry after a failed download",
    description: "The wait before a failed terrain or 2D imagery download is tried again: the first wait, doubling with each failure in a row, up to the longest.",
    unit: "s",
    kind: "range",
    bounds: () => ({ min: 0.25, max: 600 }),
    scale: "log2",
    step: 0.05,
    default: { min: DEFAULT_RETRY_DELAY_MS.min / 1000, max: DEFAULT_RETRY_DELAY_MS.max / 1000 },
    defaultReason: "What failed downloads backed off by before this became a parameter.",
    home: { tab: BASEMAP_TAB, section: "loading", level: "all" },
    appliesLive: true,
    source: "src/terrain/retryDelay.ts",
  },
  quantity({
    id: "map.imagery.reselectWhileMoving", label: "2D imagery reselection while moving", unit: "ms", min: 0, max: 1000, fallback: 100, step: 10,
    description: "The shortest time between two choices of imagery while the view moves. The last view is always chosen for.",
    reason: STARTING_VALUE, source: IMAGERY_RUNTIME,
  }),
  {
    id: "map.imagery.loadedDetailEveryPublish",
    label: "2D imagery loaded detail on every update",
    description: "Measures the detail rail's loaded imagery each time new imagery is shown. Off, it measures at most once per 2D imagery reselection interval while tiles arrive, and always once they stop, so the rail can trail the map by that interval.",
    kind: "boolean",
    unit: "none",
    default: false,
    defaultReason: "The rail shows the same detail once tiles stop arriving, for less main-thread work while they arrive: the readout fell from about 60 to 50 ms/s in the app's phone drag at a 4× CPU slowdown (performance ledger P-074).",
    home: { tab: BASEMAP_TAB, section: "loading", level: "all" },
    appliesLive: true,
    source: IMAGERY_RUNTIME,
  },
  quantity({
    id: "map.imagery.anisotropy", label: "2D imagery anisotropic filtering", unit: "samples", min: 1, max: 16, fallback: 4, scale: "log2", step: 1,
    description: "Texture samples along a steep view of the ground: sharper imagery near the horizon, more GPU work per pixel.",
    reason: "What every map texture used before this became a setting.", source: "src/babylon/imagery/imageryAtlas.ts",
  }),
  quantity({
    id: "map.imagery.pageTablePatches", label: "2D imagery page tables", unit: "count", min: 16, max: 4096, fallback: 256, scale: "log2", step: 1,
    description: "Maximum visible terrain patches with detailed imagery page tables. Managed transactional updates reserve two physical blocks per patch inside the imagery GPU budget, so outgoing tables remain visible until incoming writes complete. A patch without one shows one page across it. Changing it reloads the imagery.",
    reason: "The page tables the atlas was built with before this became a setting. This counts logical patches; managed publication needs two physical versions per patch, fully charged to the same imagery GPU budget.", source: IMAGERY_RUNTIME,
  }),
  quantity({
    id: "map.terrain.cachedTiles", label: "Terrain tiles kept", unit: "count", min: 32, max: 4096, fallback: 160, scale: "log2", step: 0.05, level: "main",
    description: "Terrain tiles kept loaded, so returning to a place does not load it again. The tiles the view needs, those it shows and the coarser ones above them, are kept even beyond this.",
    reason: "What was kept by default before this became a setting.", source: RASTER_RUNTIME,
  }),
  quantity({
    id: "map.terrain.reselectWhileMoving", label: "Terrain reselection interval", unit: "ms", min: 0, max: 1000, fallback: 100, step: 10,
    description: "While the view moves or elevation arrives, terrain tiles are chosen again at most this often; the view it stops at, and the last elevation to arrive, are always chosen for.",
    reason: "The interval 2D imagery uses, so both follow the camera alike.", source: RASTER_RUNTIME,
  }),
  quantity({
    id: "map.terrain.maxLevel", label: "Finest terrain level", unit: "levels", min: 8, max: 20, fallback: 16, step: 1,
    description: "The finest terrain tile level 2D basemaps ask for. Imagery can be finer than the terrain it is drawn on.",
    reason: "The level terrain was capped at before this became a setting; its tiles are about 600 m across at the equator.", source: RASTER_RUNTIME,
  }),
  quantity({
    id: "map.terrain.coarserElevation", label: "Coarser elevation", unit: "levels", min: 0, max: 3, fallback: 0, step: 1,
    description: "Takes each terrain tile's heights from the elevation tile this many levels above it, which covers 4, 16 or 64 tiles. A 512-pixel elevation tile has 8 pixels for each of a 64-segment tile's segments, so even 3 levels keep about one pixel per vertex. Relief is smoother and heights can differ by metres. On the Minneapolis tour, 1 level downloaded and decoded about 60% less elevation and 3 levels about 75% less. Changing it loads the terrain again.",
    reason: "Each tile's own elevation, as terrain was loaded before this became a setting.", source: RASTER_RUNTIME,
  }),
  {
    id: "map.google.cacheTiles",
    label: "Google tiles kept",
    description: "Google 3D tiles kept after they leave the view: the renderer starts freeing unused ones above the lower end and must stay below the upper.",
    unit: "count",
    kind: "range",
    bounds: () => ({ min: 100, max: 100_000 }),
    scale: "log2",
    step: 0.05,
    default: { min: 6000, max: 8000 },
    defaultReason: "The tiles renderer's own defaults.",
    home: { tab: BASEMAP_TAB, section: "loading", level: "all" },
    appliesLive: true,
    source: GOOGLE_RUNTIME,
  },
  {
    id: "map.google.cacheBytes",
    label: "Google tile memory",
    description: "Memory for Google 3D tiles: the renderer starts freeing unused tiles above the lower end and must stay below the upper.",
    unit: "MiB",
    kind: "range",
    bounds: () => ({ min: 32, max: 8192 }),
    scale: "log2",
    step: 0.05,
    default: { min: 307.2, max: 409.6 },
    defaultReason: "The tiles renderer's own defaults, 0.3 and 0.4 GiB.",
    home: { tab: BASEMAP_TAB, section: "loading", level: "main" },
    alsoIn: [{ tab: "renderer", section: "main", level: "main" }],
    appliesLive: true,
    source: GOOGLE_RUNTIME,
  },
  quantity({
    id: "map.google.downloads", label: "Google downloads at once", unit: "count", min: 1, max: 100, fallback: 25,
    description: "Google 3D tile downloads in flight at the same time.",
    reason: "The tiles renderer's own default.", source: GOOGLE_RUNTIME,
  }),
  quantity({
    id: "map.google.parses", label: "Google tiles parsed at once", unit: "count", min: 1, max: 32, fallback: 5,
    description: "Downloaded Google 3D tiles decoded into meshes at the same time.",
    reason: "The tiles renderer's own default.", source: GOOGLE_RUNTIME,
  }),
  quantity({
    id: "map.cache.httpBytes", label: "Saved tiles", unit: "MiB", min: 0, max: 4096, fallback: 128, step: 1, level: "main",
    description: "Disk space for public map tiles the app keeps between visits. Google 3D tiles use the browser's own cache instead.",
    reason: "The limit the cache had before this became a setting.", source: MAP_CACHE,
  }),
  quantity({
    id: "map.cache.httpEntries", label: "Saved tiles, count", unit: "count", min: 0, max: 100_000, fallback: 1024, scale: "linear", step: 1,
    description: "How many public map tiles the app keeps between visits.",
    reason: "The limit the cache had before this became a setting.", source: MAP_CACHE,
  }),
  quantity({
    id: "map.cache.maxTileBytes", label: "Largest saved tile", unit: "MiB", min: 0.25, max: 64, fallback: 8, scale: "log2",
    description: "The largest public tile the temporary or saved cache can take, measured before compression.",
    reason: "The limit the cache had before this became a setting.", source: MAP_CACHE,
  }),
  quantity({
    id: "map.cache.writeJobs", label: "Pending saved tiles", unit: "count", min: 0, max: 32, fallback: DEFAULT_SAVED_TILE_JOBS, step: 1,
    description: "Limit how many public tiles are being measured or written for later visits. Zero still allows reads of saved tiles.",
    reason: "Limit extra response copies when browser storage is slow.", source: MAP_CACHE,
  }),
  quantity({
    id: "map.cache.temporaryMemory", label: "Temporary tiles in memory", unit: "MiB", min: 0, max: 2048, fallback: 0, step: 1,
    description: "Space for public tiles that permit reuse. Eligible new tiles stay in this session instead of being saved between visits. Images keep their original encoding. Set both temporary budgets to zero to turn this off.",
    reason: "Opt in only when retaining tile bodies helps more than the extra memory costs.", source: MAP_CACHE,
  }),
  quantity({
    id: "map.cache.temporaryStorage", label: "Temporary tiles in browser storage", unit: "MiB", min: 0, max: 4096, fallback: 0, step: 1,
    description: "When temporary memory fills, move older eligible tiles to browser storage for this session. With no memory budget, tiles go straight to storage. Changing temporary limits clears these tiles.",
    reason: "Avoid extra storage writes until a budget is chosen.", source: MAP_CACHE,
  }),
  quantity({
    id: "map.cache.temporaryEntries", label: "Temporary tile count", unit: "count", min: 0, max: 100000, fallback: 1024, step: 1,
    description: "Maximum number of temporary public tile bodies across memory and browser storage.",
    reason: "Matches the starting saved tile count and bounds the size of the index.", source: MAP_CACHE,
  }),
  quantity({
    id: "map.cache.temporaryJobs", label: "Pending temporary tiles", unit: "count", min: 0, max: 32, fallback: 2, step: 1,
    description: "Maximum number of bodies waiting for compression or storage. Extra tiles bypass the temporary cache.",
    reason: "Allows one tile to arrive while another is being stored.", source: MAP_CACHE,
  }),
  quantity({
    id: "map.cache.compressionMinBytes", label: "Compress tiles from", unit: { id: "bytes", text: "B" }, min: 0, max: 1048576, fallback: 4096, step: 256,
    description: "Try lossless gzip for non-image bodies at or above this size. A provider can forbid transformation.",
    reason: "Skip the stream setup cost for small replies.", source: MAP_CACHE,
  }),
  quantity({
    id: "map.cache.compressionSavings", label: "Minimum compression saving", unit: "fraction", min: 0, max: 1, fallback: 0.1, step: 0.01,
    description: "Keep gzip only when it saves at least this much of the original size. At 100% compression stays off.",
    reason: "Avoid decompression work for small savings.", source: MAP_CACHE,
  }),
];

export const MAP_SELECTION_PARAMETERS: readonly ParameterSpec[] = [
  quantity({
    id: "map.imagery.focusLookaheadMs", label: "Focus lookahead", unit: "ms", min: 0, max: MAX_LOOKAHEAD_MS, fallback: 0, step: 25, section: "selection",
    description: "On 2D maps that allow prefetch, estimate where the moving focus or orbit target will be. Try 1500 ms when tracking an aircraft. Zero turns this off.",
    reason: "Keep extra network requests off until requested.", source: IMAGERY_RUNTIME,
  }),
  quantity({
    id: "map.imagery.eyeLookaheadMs", label: "Camera lookahead", unit: "ms", min: 0, max: MAX_LOOKAHEAD_MS, fallback: 0, step: 100, section: "selection",
    description: "On 2D maps that allow prefetch, estimate where the camera will be. Try 200 ms for orbiting. Zero turns this off.",
    reason: "Keep extra network requests off until requested.", source: IMAGERY_RUNTIME,
  }),
  quantity({
    id: "map.imagery.orbitShare", label: "Orbit alternatives", unit: "fraction", min: 0, max: 1, fallback: FORECAST_DEFAULTS.orbitShare, step: 0.05, section: "selection",
    description: "Share of the eye's weight given to three other positions around its orbit. Zero turns these alternatives off.",
    reason: "Begin with the camera's current motion alone.", source: IMAGERY_FORECAST,
  }),
  quantity({
    id: "map.imagery.turnDegrees", label: "Turn spread", unit: "deg", min: 0, max: 90, fallback: FORECAST_DEFAULTS.turnDegrees, step: 1, section: "selection",
    description: "How far the two predicted paths turn to either side of the current course. Zero follows the course only.",
    reason: "Begin with a straight course.", source: IMAGERY_FORECAST,
  }),
  quantity({
    id: "map.imagery.turnShare", label: "Turn weight", unit: "fraction", min: 0, max: 1, fallback: FORECAST_DEFAULTS.turnShare, step: 0.05, section: "selection",
    description: "Share of the focus weight given to the two turned paths when Turn spread is above zero.",
    reason: "Give the straight path as much weight as both turns together.", source: IMAGERY_FORECAST,
  }),
  quantity({
    id: "map.imagery.eyeShare", label: "Camera weight", unit: "fraction", min: 0, max: 1, fallback: FORECAST_DEFAULTS.eyeShare, step: 0.05, section: "selection",
    description: "Share of total priority given to the predicted camera position when both camera and focus predictions are available.",
    reason: "Favour the near-term camera estimate when both are available.", source: IMAGERY_FORECAST,
  }),
  quantity({
    id: "map.imagery.predictionSlots", label: "Extra predicted images", unit: "count", min: 0, max: MAX_PREDICTION_SLOTS, fallback: FORECAST_DEFAULTS.predictionSlots, step: 1, section: "selection",
    description: "Maximum additional images requested for each selection. Zero lets you preview predictions without downloading extra images.",
    reason: "Leave space for one camera and one focus image when the map has spare capacity.", source: IMAGERY_RUNTIME,
  }),
  quantity({
    id: "map.imagery.predictionMaxAgeMs", label: "Motion sample age", unit: "ms", min: 25, max: MAX_LOOKAHEAD_MS, fallback: FORECAST_DEFAULTS.predictionMaxAgeMs, step: 25, section: "selection",
    description: "Largest allowed time gap between motion samples used to predict the camera, focus and turns.",
    reason: "Discard stale motion after a pause or a stalled frame.", source: IMAGERY_FORECAST,
  }),
  {
    id: "map.imagery.showPredictions",
    label: "Show predicted tiles",
    description: "On a 2D map that allows prefetch, enable a lookahead to see predicted tiles. Brighter outlines have more weight. Cyan follows the camera and amber follows the focus. Solid outlines indicate an extra request. Dashed outlines added no request.",
    kind: "boolean",
    unit: "none",
    default: false,
    defaultReason: "Keep diagnostic outlines hidden during ordinary viewing.",
    home: { tab: BASEMAP_TAB, section: "selection", level: "all" },
    appliesLive: true,
    source: IMAGERY_RUNTIME,
  },
  quantity({
    id: "map.imagery.refineAbove", label: "Refine above", unit: "ratio", min: 1, max: 4, fallback: 1.2, step: 0.05, section: "selection",
    description: "While the view moves, a region shown at one level asks for a finer one when its pixels exceed the target by this much. Above 1, the view does not flicker between levels at the threshold.",
    reason: STARTING_VALUE, source: SELECTOR,
  }),
  quantity({
    id: "map.imagery.refineAtRest", label: "Refine at rest above", unit: "ratio", min: 1, max: 4, fallback: 1, step: 0.05, section: "selection",
    description: "Once the view stops, a region asks for a finer level when its pixels exceed the target by this much. At 1 the view settles on the imagery it would load from scratch, however it got there; at Refine above, a small move loads nothing more.",
    reason: "At 1, the imagery a view settles on does not depend on how it got there.", source: IMAGERY_RUNTIME,
  }),
  quantity({
    id: "map.imagery.coarsenBelow", label: "Coarsen below", unit: "ratio", min: 0.1, max: 1, fallback: 0.8, step: 0.05, section: "selection",
    description: "Finer imagery may give way to a coarser level once its parent's pixels are this far under the target.",
    reason: STARTING_VALUE, source: SELECTOR,
  }),
  quantity({
    id: "map.imagery.coarsenAfter", label: "Coarsen after", unit: "ms", min: 0, max: 10_000, fallback: 500, step: 50, section: "selection",
    description: "How long a region must stay coarse enough before its finer imagery gives way.",
    reason: STARTING_VALUE, source: SELECTOR,
  }),
  quantity({
    id: "map.imagery.pinFor", label: "Keep new detail for", unit: "ms", min: 0, max: 10_000, fallback: 1000, step: 50, section: "selection",
    description: "Newly shown finer imagery stays at least this long, so a small movement does not undo it.",
    reason: STARTING_VALUE, source: SELECTOR,
  }),
  quantity({
    id: "map.imagery.fallbackGap", label: "Stand-in gap", unit: "levels", min: 1, max: 10, fallback: 4, step: 1, section: "selection",
    description: "When a region would show imagery this many levels coarser than it asks for, a nearer ancestor is loaded first as a stand-in.",
    reason: STARTING_VALUE, source: IMAGERY_RUNTIME,
  }),
  quantity({
    id: "map.imagery.fallbackStep", label: "Stand-in step", unit: "levels", min: 1, max: 6, fallback: 3, step: 1, section: "selection",
    description: "How many levels above the wanted image the stand-in is: one image covering 4 to the power of this many.",
    reason: STARTING_VALUE, source: IMAGERY_RUNTIME,
  }),
  quantity({
    id: "map.imagery.maxNodes", label: "Selection limit", unit: "count", min: 1000, max: 200_000, fallback: 12_000, scale: "log2", step: 0.05, section: "selection",
    description: "The most regions one choice of imagery may examine. Where it runs out, the rest keep coarser imagery, and the Detail section and the log say this limit stopped them.",
    reason: STARTING_VALUE, source: SELECTOR,
  }),
  {
    id: "map.imagery.pageTableDepth",
    label: "Page table depth",
    description: "How many imagery levels finer than its terrain one patch's page table can reach.",
    unit: "levels",
    kind: "number",
    bounds: () => ({ min: 6, max: 6 }),
    default: 6,
    defaultReason: "A 64 × 64 table per patch, the block the shader reads.",
    home: { tab: BASEMAP_TAB, section: "selection", level: "all" },
    appliesLive: true,
    source: "src/terrain/imagery/imageryAtlasLayout.ts",
    readOnly: "Fixed by the shader's page-table layout.",
  },
];

export const MAP_TERRAIN_SELECTION_PARAMETERS: readonly ParameterSpec[] = [
  quantity({
    id: "map.terrain.meshRebuildTimePerFrame", label: "Terrain mesh rebuild time per frame", unit: "ms", min: 0.25, max: 16, fallback: 2, scale: "log2", section: "terrain-selection",
    description: "Processor time a frame may spend rebuilding terrain meshes after a segment change before continuing in the next frame.",
    reason: "The existing raster runtime yielded after 2 ms; this exposes that budget to the person using the globe.", source: RASTER_RUNTIME,
  }),
  quantity({
    id: "map.terrain.errorPerSpacing", label: "Error per vertex spacing", unit: "ratio", min: 0.05, max: 1, fallback: 0.25, step: 0.05, section: "terrain-selection",
    description: "How far the ground between a terrain tile's vertices is taken to stray from its mesh, as a share of their spacing. It turns a tile's size into the error the detail target is measured against.",
    reason: "The share Cesium uses for heightmap terrain.", source: TERRAIN_SELECTOR,
  }),
  quantity({
    id: "map.terrain.tileSegments", label: "Mesh segments per tile", unit: "count", min: 8, max: 256, fallback: 64, scale: "log2", step: 1, section: "terrain-selection",
    description: "How many segments each side of a terrain tile's mesh has. More gives each tile finer relief, so fewer, larger tiles meet the target; changing it rebuilds the meshes.",
    reason: "The segments the finest terrain tiles had by default before this became a setting.", source: RASTER_RUNTIME,
  }),
  quantity({
    id: "map.terrain.maxTiles", label: "Terrain selection limit", unit: "count", min: 64, max: 8192, fallback: 512, scale: "log2", step: 0.05, section: "terrain-selection",
    description: "The most terrain tiles one choice may cover the globe with. Where it runs out, the farthest regions stay coarser than the target.",
    reason: "About twice the tiles a horizon view at the default detail needs.", source: TERRAIN_SELECTOR,
  }),
  quantity({
    id: "map.terrain.refineAbove", label: "Refine above", unit: "ratio", min: 1, max: 4, fallback: 1.2, step: 0.05, section: "terrain-selection",
    description: "A terrain tile shown at one level splits when its error exceeds the target by this much. Above 1, terrain does not switch levels back and forth at the threshold.",
    reason: "The value 2D imagery starts from.", source: TERRAIN_SELECTOR,
  }),
  quantity({
    id: "map.terrain.coarsenBelow", label: "Coarsen below", unit: "ratio", min: 0.1, max: 1, fallback: 0.8, step: 0.05, section: "terrain-selection",
    description: "Split terrain gives way to its parent once the parent's error is this far under the target.",
    reason: "The value 2D imagery starts from.", source: TERRAIN_SELECTOR,
  }),
  {
    id: "map.terrain.robustOrbitLOD",
    label: "Robust orbit LOD",
    description: "Refines nearby terrain around the eye and predicted anchor motion independently of view detail, for raster basemaps and Google 3D Tiles. Retains recently viewed terrain, prevents coarse stand-ins from replacing fine elevation, and lets visible children settle independently of off-screen siblings.",
    kind: "boolean",
    unit: "none",
    default: false,
    defaultReason: "Opt-in fix for low-LOD retention and upward camera jolts during orbital camera motion.",
    home: { tab: BASEMAP_TAB, section: "terrain-selection", level: "all" },
    appliesLive: true,
    source: RASTER_RUNTIME,
  },
  {
    id: "map.terrain.hideCoarseStandIns",
    label: "Hide coarse stand-ins",
    description: "While finer Google 3D tiles load, coarser ones stay drawn in their place, and the coarsest span thousands of kilometres: one can contain the camera, float kilometres above the ground under it, show as a band across the horizon and lift the eye. On, such a tile is not drawn and is not ground while its geometric error exceeds both its distance from the eye and 16 times the eye's height. Off, it is drawn as before.",
    kind: "boolean",
    unit: "none",
    default: true,
    defaultReason: "Fixes coarse tiles drawn over the ground, and the camera rising to them, while Google 3D tiles load.",
    home: { tab: BASEMAP_TAB, section: "terrain-selection", level: "main" },
    appliesLive: true,
    source: "src/babylon/createTilesRuntime.ts",
  },
  {
    id: "map.terrain.horizonCull",
    label: "Skip Google tiles below the horizon",
    description: "On, the view does not load or draw a Google 3D tile that lies wholly below the horizon, with a 1 km margin under the ground: the ground in front hides it. While nearer tiles load, the far side no longer shows through their gaps, and the credits list only tiles in sight. A focus region and an aircraft's region still load their tiles. 2D basemaps always skip such ground.",
    kind: "boolean",
    unit: "none",
    default: true,
    defaultReason: "The ground in front hides these tiles, so the picture is the same with fewer tiles loaded and drawn (39 fewer drawn at a low horizon).",
    home: { tab: BASEMAP_TAB, section: "terrain-selection", level: "all" },
    appliesLive: true,
    source: GOOGLE_RUNTIME,
  },
];
