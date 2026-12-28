import { projectAnchor, type AnchorMotion } from "./anchorMotion.js";
import { createNativeMapSettlement } from "./nativeMapSettlement.js";
import type { createMapTextureLoader } from "./imagery/mapTextureLoader.js";
import type { BoundedMapTextureRequest, LoadedMapTexture } from "./imagery/boundedMapTextureLoader.js";
import type { HeaderImageRequest } from "@foss-earth/images/browser";
import { finishOwnedCleanup } from "./ownedCleanup.js";
import { createTerrainMesh, DEFAULT_TILE_SEGMENTS, terrainMeshTarget } from "./terrainMesh.js";
import { visibleCellLeaves } from "./visibleCellLeaves.js";
import { createTerrainInterest, type createTerrainTileLoader, type TerrainInterest } from "../terrain/terrainLoader.js";
import { createTerrainMeshWorkers, type TerrainMeshWorkerPoolStats } from "../browser/terrainMeshWorkers.js";
import type { TerrainMeshWorkerPort } from "../browser/terrainMeshWorkerProtocol.js";
import { createTerrainHeightBatches, type TerrainHeightBatchStats } from "../browser/terrainHeightBatches.js";
import type { HeightBatchWorkerPort } from "../browser/terrainHeightBatchProtocol.js";
import { wasmCorePlan } from "../settings/catalogue/wasm.js";
import type { WorkerPoolTimers } from "../browser/workerPool.js";
import {
  Color3,
  Frustum,
  Mesh,
  StandardMaterial,
  Texture,
  TransformNode,
  type Scene,
  type BaseTexture,
} from "@babylonjs/core";

import { resolveTerrainSource, sampleTerrainGrid, type TerrainGrid, type TerrainSource, type TerrainTile } from "../terrain/terrainGrid.js";
import { DEFAULT_OCEAN_COLOR, oceanPatch, regionLevel } from "../terrain/ocean.js";
import { GLOBAL_TERRAIN } from "../terrain/globalTerrain.js";
import { createRasterSurfaceSampler } from "./rasterSurfaceSampler.js";
import type { SurfaceHit } from "../surface/contracts.js";
import { terrainRegionCellCorners, terrainRegionTilePriority, terrainRegionSupportTilePriority, type TerrainRegionDemand, type TerrainRegionOutlineSink } from "./terrainRegionBounds.js";
import type { TerrainRegionCoverage } from "../surface/terrainRegion.js";
import type { SurfaceOwnerChange } from "../surface/currentReadiness.js";
import type { TerrainPerformanceCapture } from "../terrain/terrainPerformanceCapture.js";
import { retryDelayMs, type RetryDelay } from "../terrain/retryDelay.js";
import {
  meshPositions, patchesForGeometryCommit, stageTerrainPositions, stitchTerrainEdges, updateTerrainPositions, uploadStagedTerrainPositions,
  type StagedTerrainPositions,
} from "./meshRefinement.js";
import type { GlobeViewState } from "../view.js";
import { WEB_MERCATOR_MAX_LAT_DEG, lonLatToMercator, mercatorX, mercatorY, tileContains } from "../terrain/imagery/imageryGeometry.js";
import { createImageryRuntime, type ImageryDiagnostics, type ImageryFocusRequest, type ImageryRuntime, type ImageryRuntimeOptions } from "./imagery/createImageryRuntime.js";
import { IMAGERY_TABLE_MAX_CELLS_LOG2 } from "../terrain/imagery/imageryAtlasLayout.js";
import type { Material, MaterialPluginBase } from "@babylonjs/core";
import type { ImageryLoader } from "../terrain/imagery/imageryResidency.js";
import type { RasterBaseMapSource } from "../map/rasterBaseMaps.js";
import type { SettingsRegistry } from "@g-ai/tabs-ui/settings";
import { IMAGERY_LIMIT_IDS, IMAGERY_TUNING_IDS, imageryLimitsFrom, imageryTuningFrom } from "../settings/imageryParameters.js";
import { attachTerrainDecal } from "./terrainDecal.js";
import { attachTerrainRegionHighlight } from "./terrainRegionHighlight.js";
import { OceanSurfaceMaterialPlugin, type OceanSurfaceMode } from "./imagery/oceanSurfacePlugin.js";
import {
  attachHydroOverlayPlugin,
  createRasterOverlayCache,
  type HydroOverlayMaterialPlugin,
} from "./imagery/hydroOverlayPlugin.js";
import {
  RASTER_OVERLAY_SETTING_IDS,
  RASTER_OVERLAY_SOURCES,
  type RasterOverlaySource,
} from "../map/rasterOverlays.js";
import {
  attachTerrainHillshade,
  setTerrainHillshadeEnabled,
  TERRAIN_HILLSHADE_ID,
} from "./imagery/terrainHillshadePlugin.js";
import { noteTerrainSnowMaterial } from "./imagery/terrainSnowPlugin.js";
import type { CoastlineRuntime } from "./imagery/coastlineTexture.js";
import { readImageryView, imageryViewChanged } from "./imagery/imageryView.js";
import type { ImageryView } from "../terrain/imagery/imageryGeometry.js";
import { selectTerrain, TERRAIN_PROXIMITY_DEFAULTS, type TerrainFocus, type TerrainLeaf, type TerrainProximityConfig, type TerrainRefinePoint, type TerrainSelection } from "../terrain/terrainSelector.js";
import { createAutoDetailController, type AutoDetailDecision } from "../terrain/autoDetail.js";

/** Reviewed provider dimensions supplied by the host. An omitted MIME is
 * validated from response headers/bytes by the common file service, never URL. */
export interface RasterMapTextureMetadata {
  file: HeaderImageRequest;
  declaredBytes: number;
  priority: number;
}
export interface AsyncRasterMapTextures {
  resolve(source: Readonly<RasterBaseMapSource>, tile: Readonly<{ z: number; x: number; y: number }>, url: string): RasterMapTextureMetadata;
  /** Resolves only when the retained texture is ready. Rejections must clean
   * unpublished resources; a late result is disposed by the runtime. */
  acquire(file: HeaderImageRequest, request: BoundedMapTextureRequest): Promise<LoadedMapTexture>;
  createAbortController(): AbortController;
}

/** Segments along a tile's side when the caller gives none: `map.terrain.tileSegments`'s default. */
const UNAVAILABLE_DETAIL: RasterDetailFeedback = Object.freeze({
  support: "unavailable",
  reason: "Detail for 2D basemaps is not available yet.",
  pending: false,
  limits: [],
  activeTarget: null,
  loadedTarget: null,
  effectiveTarget: null,
});

export type { RasterDetailFeedback, RasterTerrainState, RasterAutoDetailState, RasterTileMetrics } from "../map/runtimeContracts.js";
import type { RasterDetailFeedback, RasterTerrainState, RasterAutoDetailState, RasterTileMetrics } from "../map/runtimeContracts.js";

export interface RasterTilesRuntimeOptions {
  scene: Scene;
  source: RasterBaseMapSource;
  worldRoot?: TransformNode;
  /** @deprecated Unused: the runtime selects on every update that finds a change. */
  alwaysRefresh?: boolean;
  /**
   * @deprecated Terrain is chosen from the scene's active camera and
   * `map.focus.*`; the view state no longer decides it. Ignored.
   */
  getViewState?: () => GlobeViewState | null;
  getSurfaceHeightMeters?: (latDeg: number, lonDeg: number) => number | null;
  terrainSource?: TerrainSource;
  performanceCapture?: TerrainPerformanceCapture;
  /**
   * @deprecated The quality profiles are retired: terrain detail is
   * `map.detail.terrain.*` and adjusts itself by `map.auto.*`. Ignored.
   */
  quality?: unknown;
  /** Mesh segments along each side of a tile; the runtime passes `map.terrain.tileSegments`. */
  segments?: number;
  /** Requested imagery detail offset; see RasterDetailPolicy. */
  detailOffset?: number;
  /**
   * "atlas" selects imagery by projected pixel size and draws it from a paged
   * atlas, independently of terrain. "legacy" binds one image to each terrain
   * mesh. Legacy when omitted; applications pass DEFAULT_RASTER_IMAGERY.
   */
  imagery?: "atlas" | "legacy";
  /** Loads atlas imagery; the required host loader when omitted. For tests and embedded hosts. */
  imageryLoader?: ImageryLoader<AbortSignal>;
  /** Called when detail delivery or support changes. */
  onDetailFeedback?: () => void;
  /**
   * The registry the runtime reads its budgets and tuning from and follows:
   * `map.imagery.*` and `map.terrain.*`. Required from the host.
   */
  settings: SettingsRegistry;
  /** Same host clock and wake scheduler used by renderer/navigation. */
  nowMs(): number;
  after(callback: () => void, delayMs: number): () => void;
  /** Generic backend compatibility; source map gamma/filtering retained. */
  loadMapTexture?: ReturnType<typeof createMapTextureLoader>;
  /** Optional shared streaming vector-coastline SDF runtime for smooth per-pixel ocean masking. */
  coastline?: CoastlineRuntime;
  /** Optional bounded async per-mesh path; takes precedence over the legacy
   * synchronous factory. Uses the host's one broker/cache/uploader/frame pump. */
  asyncMapTextures?: AsyncRasterMapTextures;
  attachTerrainLighting(material: Material): MaterialPluginBase;
  createTerrainLoader(source: TerrainSource | undefined, onBytes: ((bytes: number) => void) | undefined,
    trackMemory: boolean, onPreparationMs?: (milliseconds: number) => void,
    onHttpError?: (info: { status: number; url: string; tile: TerrainTile }) => void): TerrainLoaderPort;
  /** Actual renderer atlas, shared acquisition loader and cancellation ports. */
  imageryPorts: Pick<ImageryRuntimeOptions, "device" | "managedAtlas" | "restoreManagedDevice" | "capabilities" | "loader" | "releaseOwnedLoader" | "createAbortController">;
  /** Existing source CPU yield budget was 2 ms; host maps its named setting here. */
  meshRebuildCpuMs(): number;
  log: { warn(...values: unknown[]): void };
  /** A region of terrain and imagery to load around a focus point, beyond or instead of the view. */
  getFocus?: () => ImageryFocusRequest | null;
  /**
   * The point terrain and imagery the camera sees are measured from, in ECEF
   * metres: `map.focus.refineBasemapFrom`. Null or omitted: the camera's view.
   */
  getRefinePoint?: () => { x: number; y: number; z: number } | null;
  /** Orbit focus for proximity, independent of the LOS refine-point choice. */
  getTerrainRegions?: () => readonly TerrainRegionDemand[];
  getProximityFocusPoint?: () => { x: number; y: number; z: number } | null;
  /** Called when automatic adjustment moves detail, for the host's log. */
  onDetailAdjusted?: (decision: AutoDetailDecision) => void;
  /** Texture samples for per-tile imagery; read when a texture is created. */
  anisotropy?: () => number;
  /** How failed terrain and imagery downloads back off, ms: `map.retryDelay`; read at each failure. */
  retryDelay?: () => RetryDelay;
  /** Something drawn changed outside an update: draw a frame. */
  requestRender: () => void;
  /**
   * Run `update` again soon, without drawing for it: the host draws when
   * `getDrawRevision` changes. Defaults to `requestRender`.
   */
  requestWork?: () => void;
  onLoadStart?: () => void;
  onDownloadBytes?: (bytes: number) => void;
  onLoadEnd?: (visibleTiles: number, activeTiles: number) => void;
  onLoadError?: (error: Error, url: string) => void;
  onTerrainHttpError?: (info: { status: number; url: string; tile: TerrainTile }) => void;
  /** Called after displayed/query commits and asynchronous or suspended status changes. */
  onSurfaceChange?: (change: SurfaceOwnerChange) => void;
  onDebugEvent?: (event: string, detail?: Record<string, unknown>) => void;
  /** Worker factory for preparing terrain mesh geometry off the main thread. */
  createTerrainMeshWorker?: () => TerrainMeshWorkerPort | null;
  /** Maximum number of terrain mesh workers. 0 or absent: prepare on page. */
  terrainMeshWorkers?: () => number;
  /** One lazy worker for immutable imagery height batches, separate from mesh preparation. */
  createTerrainHeightWorker?: () => HeightBatchWorkerPort | null;
  /**
   * Opt-in: Robust orbit LOD, preventing coarse stand-in elevation overwrites,
   * retaining orbit cache, avoiding frustum-edge ancestor blocking, and refining
   * terrain under the camera eye to avoid safe-space upward jolts.
   */
  robustOrbitLOD?: boolean;
}

export interface RasterTilesRuntime {
  readonly source: RasterBaseMapSource;
  update(): void;
  /** Whether a selected tile is loading, without collecting diagnostic counts. */
  hasPendingTiles?(): boolean;
  getLoadingDiagnostics?(): {
    activeElevationRequests: number;
    queuedElevationRequests: number;
    pendingTiles: number;
    /** Tiles the current selection needs whose last load, or terrain detail, failed and waits to be asked again. */
    failedTiles: number;
  };
  /** Replace imagery in-place; elevation grids and displayed terrain stay put. */
  setSource(source: RasterBaseMapSource): void;
  /** Stream a replacement elevation source onto the current displayed mesh. */
  setTerrainSource(source: TerrainSource): void;
  /**
   * While suspended, nothing is selected and no request starts: `update`
   * returns at once and queued elevation waits. Downloads already running
   * finish except for speculative imagery. Resuming selects again on the next frame.
   */
  setSuspended(suspended: boolean): void;
  getMetrics(): RasterTileMetrics;
  /** Visible loaded tiles split into sea and land, using the same filter as `getMetrics`. */
  getVisibleSurfaceCounts(): { sea: number; land: number };
  /** True when an enabled, loaded, non-failed imagery tile covers the given WGS84 coordinate. */
  hasVisibleCoverageAt(latDeg: number, lonDeg: number): boolean;
  /**
   * The region's tiles at a tier's elevation level, or at the finest the
   * elevation source and the finest terrain level allow. `outline` receives
   * the box of each tile still to load.
   */
  getRegionCoverage(demand: TerrainRegionDemand, tier: "minimum" | "final", outline?: TerrainRegionOutlineSink): TerrainRegionCoverage;
  getSupportCoverage(demand: TerrainRegionDemand): TerrainRegionCoverage;
  getRevision(): number;
  /**
   * Changes whenever what this map draws may have changed: a tile shown,
   * hidden or disposed while shown, its geometry, the surface, or its imagery.
   */
  getDrawRevision(): number;
  sample(latDeg: number, lonDeg: number): SurfaceHit | null;
  /** Height-only contact query; avoids building point/normal objects for decoded grids. */
  sampleHeight?(latDeg: number, lonDeg: number): { heightMeters: number; quality: number } | null;
  /**
   * Request imagery detail as an offset. With `map.detail.linkTerrainToImagery`
   * the terrain mesh's target follows, a level per halving; the displayed
   * surface changes only through ordinary tile adoption.
   */
  setDetailTarget(offset: number): void;
  /** The terrain target in use and what the last selection chose. */
  getTerrainState(): RasterTerrainState;
  /** Where automatic adjustment has moved detail, and why. */
  getAutoDetailState(): RasterAutoDetailState;
  getDetailFeedback(): RasterDetailFeedback;
  /** The imagery path in use and, for the atlas, what it is doing. */
  getImageryDiagnostics(): { mode: "atlas" | "legacy"; atlas: ImageryDiagnostics | null };
  /** The source whose imagery is on screen; it lags a switch until the new source can cover the globe. */
  getDisplayedSourceId(): string;
  reportFrame(now: number, frameMs: number, suspended: boolean): void;
  /** Background terrain mesh target geometry preparation pool statistics, if workers are active. */
  getTerrainMeshStats?(): TerrainMeshWorkerPoolStats | null;
  getTerrainHeightStats?(): TerrainHeightBatchStats | null;
  dispose(): void;
}
export interface SettledRasterTilesRuntime extends RasterTilesRuntime { whenSettled(): Promise<void> }

interface TileCoord {
  z: number;
  x: number;
  y: number;
}

interface RasterTileRecord {
  tile: TileCoord;
  key: string;
  mesh: Mesh;
  material: StandardMaterial;
  texture: BaseTexture | null;
  textureHandle: LoadedMapTexture | null;
  cancelPendingImagery: (() => void) | null;
  disposed: boolean;
  loaded: boolean;
  failed: boolean;
  settled: boolean;
  grid?: TerrainGrid;
  /** Original adopted grid before procedural ocean flattening, for live toggle. */
  rawGrid?: TerrainGrid;
  /** Finest decoded heights, available to contact queries before mesh preparation. */
  decodedGrid?: TerrainGrid;
  /** Original decoded grid before procedural ocean flattening. */
  rawDecodedGrid?: TerrainGrid;
  oceanPlugin: OceanSurfaceMaterialPlugin;
  hydroPlugin: HydroOverlayMaterialPlugin | null;
  sea: boolean;
  classifiedMode: OceanSurfaceMode;
  textureLoaded: boolean;
  reapplyOcean(): void;
  imageryReady: boolean;
  elevationOnly: boolean;
  inCore: boolean;
  priority: number;
  setSelection(elevationOnly: boolean, inCore: boolean, priority: number): void;
  cancelPendingMesh: (() => void) | null;
  terrainPending: boolean;
  target: Float32Array;
  /** Incoming grid quality, published only beside its committed positions. */
  targetTerrainZoom: number;
  imageryGeneration: number;
  replaceImagery(source: RasterBaseMapSource, generation: number): void;
  terrainGeneration: number;
  appliedTerrainGeneration: number;
  replaceTerrain(loadTerrain: LoadTerrain, generation: number): void;
  /** This tile's claim on the elevation it asked for, released when it is disposed. */
  terrainInterest: TerrainInterest;
  /** When failed detail elevation is requested again; Infinity when none failed. */
  terrainRetryAt: number;
  terrainFailures: number;
  /** When failed deferred legacy per-tile imagery is retried; Infinity when none failed. */
  imageryRetryAt: number;
  imageryRetryFailures: number;
  /** Atlas imagery only: checks whether fallback coverage can now draw this patch. */
  refreshImagery(): void;
  /** Lowest and highest adopted heights, for imagery culling. */
  heightBounds: { min: number; max: number } | null;
}

type LoadTerrain = (tile: TileCoord, progress: (grid: TerrainGrid) => void, interest: TerrainInterest, prioritize: boolean) => Promise<TerrainGrid>;
type TerrainTileLoader = ReturnType<typeof createTerrainTileLoader<Blob, AbortSignal>>;
/** A host's elevation loader. Without holding patches or reporting arrivals, each tile loads its coarse patch, then its own. */
export type TerrainLoaderPort = Omit<TerrainTileLoader, "holdPatch" | "whenLoaded"> & Partial<Pick<TerrainTileLoader, "holdPatch" | "whenLoaded">>;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}


type ZoomLimits = Pick<RasterBaseMapSource, "minZoom" | "maxZoom">;

function tileKey(tile: TileCoord): string {
  return `${tile.z}/${tile.x}/${tile.y}`;
}

/** The tile a key names, or null for a key no whole tile has. */
function keyTile(key: string): TileCoord | null {
  const [z, x, y, ...rest] = key.split("/").map(Number);
  return rest.length === 0 && tileKey({ z, x, y }) === key && [z, x, y].every(Number.isInteger) ? { z, x, y } : null;
}

/** Imagery revisions whose changed terrain tiles are kept, and the most such tiles given at once. */
const MAX_IMAGERY_CHANGES = 64, MAX_IMAGERY_CHANGED_TILES = 512;

function buildTileUrl(source: RasterBaseMapSource, tile: TileCoord): string {
  return source.urlTemplate
    .replace(/\{z\}/g, String(tile.z))
    .replace(/\{x\}/g, String(tile.x))
    .replace(/\{y\}/g, String(tile.y));
}

const heightsHasNegativeCache = new WeakMap<Float32Array, boolean>();

function heightsHasNegative(h: Float32Array): boolean {
  const cached = heightsHasNegativeCache.get(h);
  if (cached !== undefined) return cached;
  let found = false;
  for (let i = 0; i < h.length; i++) {
    if (h[i] < 0) { found = true; break; }
  }
  heightsHasNegativeCache.set(h, found);
  return found;
}

function gridHasNegativeHeights(grid: TerrainGrid): boolean {
  if (heightsHasNegative(grid.heights)) return true;
  if (grid.neighbors) {
    for (let i = 0; i < grid.neighbors.length; i++) {
      if (heightsHasNegative(grid.neighbors[i].heights)) return true;
    }
  }
  return false;
}

function sameTerrainGridValues(a: TerrainGrid, b: TerrainGrid): boolean {
  if (a === b) return true;
  if (a.z !== b.z || a.x !== b.x || a.y !== b.y || a.size !== b.size) return false;
  const ah = a.heights, bh = b.heights;
  if (ah !== bh) {
    if (ah.length !== bh.length) return false;
    for (let i = 0; i < ah.length; i++) {
      if (ah[i] !== bh[i]) return false;
    }
  }
  return true;
}

function sameFlattenedGrid(a: TerrainGrid | undefined, b: TerrainGrid | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (!sameTerrainGridValues(a, b)) return false;
  const an = a.neighbors, bn = b.neighbors;
  if (an === bn) return true;
  if (!an || !bn || an.length !== bn.length) return false;
  for (let i = 0; i < an.length; i++) {
    if (!sameTerrainGridValues(an[i], bn[i])) return false;
  }
  return true;
}

function allocHeightsCopy(src: Float32Array): Float32Array {
  if (typeof SharedArrayBuffer !== "undefined" && src.buffer instanceof SharedArrayBuffer) {
    const out = new Float32Array(new SharedArrayBuffer(src.byteLength));
    out.set(src);
    return out;
  }
  return new Float32Array(src);
}

const sharedZeroHeightsCache = new Map<number, { plain?: Float32Array; shared?: Float32Array }>();

function getZeroHeightsFor(h: Float32Array): Float32Array {
  const isShared = typeof SharedArrayBuffer !== "undefined" && h.buffer instanceof SharedArrayBuffer;
  let entry = sharedZeroHeightsCache.get(h.length);
  if (!entry) {
    entry = {};
    sharedZeroHeightsCache.set(h.length, entry);
  }
  if (isShared) {
    if (!entry.shared) {
      entry.shared = new Float32Array(new SharedArrayBuffer(h.byteLength));
      heightsHasNegativeCache.set(entry.shared, false);
    }
    return entry.shared;
  }
  if (!entry.plain) {
    entry.plain = new Float32Array(h.length);
    heightsHasNegativeCache.set(entry.plain, false);
  }
  return entry.plain;
}

function flattenSingleCoastlineGrid(
  grid: TerrainGrid,
  forceZero: boolean,
  coastline: CoastlineRuntime,
): TerrainGrid {
  const h = grid.heights;
  if (!heightsHasNegative(h)) return grid;
  if (forceZero) {
    return { ...grid, heights: getZeroHeightsFor(h) };
  }
  if (coastline.flattenNegativeHeights) {
    const out = coastline.flattenNegativeHeights(h, grid.z, grid.x, grid.y, grid.size, allocHeightsCopy);
    return out ? { ...grid, heights: out } : grid;
  }
  const { size, x, y, z } = grid;
  const invN = 1 / (2 ** z);
  const invSize = 1 / size;
  let out: Float32Array | null = null;
  for (let row = 0; row < size; row++) {
    const v = (y + (row + 0.5) * invSize) * invN;
    const rowOff = row * size;
    for (let col = 0; col < size; col++) {
      const idx = rowOff + col;
      if (h[idx] < 0) {
        const u = (x + (col + 0.5) * invSize) * invN;
        if (coastline.isOceanPoint(u, v)) {
          if (!out) out = allocHeightsCopy(h);
          out[idx] = 0;
        }
      }
    }
  }
  return out ? { ...grid, heights: out } : grid;
}

function flattenCoastlinePatch(
  grid: TerrainGrid,
  mode: OceanSurfaceMode,
  coastline: CoastlineRuntime,
): TerrainGrid {
  if (mode === "land") return oceanPatch(grid);
  if (!gridHasNegativeHeights(grid)) return grid;
  const flat = flattenSingleCoastlineGrid(grid, mode === "ocean", coastline);
  const neighbors = grid.neighbors;
  if (!neighbors || neighbors.length === 0) return flat;
  let nextNeighbors: TerrainGrid[] | null = null;
  for (let i = 0; i < neighbors.length; i++) {
    const n = neighbors[i];
    const fn = flattenSingleCoastlineGrid(n, false, coastline);
    if (fn !== n) {
      if (!nextNeighbors) nextNeighbors = neighbors.slice();
      nextNeighbors[i] = fn;
    }
  }
  if (!nextNeighbors) return flat;
  return { ...flat, neighbors: nextNeighbors };
}

function createTileRecord(
  options: RasterTilesRuntimeOptions,
  source: RasterBaseMapSource,
  tile: TileCoord,
  onSettled: (record: RasterTileRecord) => void,
  loadTerrain: LoadTerrain,
  onChanged: (record: RasterTileRecord) => void,
  onRetryScheduled: (at: number) => void,
  imagery: ImageryRuntime | null,
  work: ReturnType<typeof createNativeMapSettlement>,
  meshWorkers?: ReturnType<typeof createTerrainMeshWorkers> | null,
  checkPageParity?: (checkTile: TileCoord, checkGrid: TerrainGrid, preparedPositions: Float32Array) => void,
  demand?: { elevationOnly: boolean; inCore: boolean; priority: number },
  onDecoded?: (record: RasterTileRecord) => void,
  initialTerrainGeneration = 0,
  ocean?: { enabled: () => boolean; flattenGrid: (tile: TileCoord, rawGrid: TerrainGrid) => TerrainGrid; updateSea: (record: RasterTileRecord, allowReapply?: boolean) => void },
): RasterTileRecord {
  const { scene } = options;
  const key = tileKey(tile);
  const mesh = createTerrainMesh(options, tile, options.getSurfaceHeightMeters ? undefined : GLOBAL_TERRAIN);
  const material = new StandardMaterial(`raster-basemap-material-${source.id}-${key}`, scene);
  // No mesh draws with this material until the mesh takes it at the end of
  // this function. Until then each dirty mark only walks every mesh in the
  // scene to find none using it, so they are blocked.
  material.blockDirtyMechanism = true;
  // Shades whole-tile ocean patches with a uniform sea colour before terrain lighting.
  const oceanPlugin = new OceanSurfaceMaterialPlugin(material);
  // Opt-in cached USGSHydroCached transparent PNG overlay (priority 250; off by default).
  const hydroPlugin = attachHydroOverlayPlugin(material);
  // Opt-in snow cover (priority 255; off by default, joins only once turned on).
  noteTerrainSnowMaterial(material);
  // Opt-in cartographic NW terrain hillshade (priority 275; off by default).
  attachTerrainHillshade(material);
  // Shows the tile's imagery under the scene's terrain light, when a sky model sets one.
  options.attachTerrainLighting(material);
  // Its surface inside a shown aircraft region is tinted red.
  attachTerrainRegionHighlight(material);
  attachTerrainDecal(material);
  const record: RasterTileRecord = {
    key,
    tile,
    mesh,
    material,
    texture: null,
    textureHandle: null,
    cancelPendingImagery: null,
    disposed: false,
    loaded: false,
    failed: false,
    settled: false,
    imageryReady: false,
    elevationOnly: demand?.elevationOnly ?? false,
    inCore: demand?.inCore ?? false,
    priority: demand?.priority ?? 0,
    setSelection: () => {},
    cancelPendingMesh: null,
    terrainPending: true,
    grid: options.getSurfaceHeightMeters ? undefined : GLOBAL_TERRAIN,
    oceanPlugin,
    hydroPlugin,
    sea: false,
    classifiedMode: "land",
    textureLoaded: false,
    reapplyOcean: () => {},
    target: meshPositions(mesh),
    targetTerrainZoom: mesh.metadata.terrainZoom ?? -1,
    imageryGeneration: 0,
    replaceImagery: () => {},
    terrainGeneration: initialTerrainGeneration,
    appliedTerrainGeneration: initialTerrainGeneration,
    replaceTerrain: () => {},
    terrainInterest: createTerrainInterest(),
    terrainRetryAt: Infinity,
    terrainFailures: 0,
    imageryRetryAt: Infinity,
    imageryRetryFailures: 0,
    refreshImagery: () => {},
    heightBounds: mesh.metadata.heightBounds,
  };

  let terrainReady = false;
  let applyInFlight = 0;
  let meshSafetyPriority = false;
  const finish = () => {
    const ready = record.imageryReady || (record.elevationOnly && terrainReady && applyInFlight === 0);
    if (record.loaded !== ready) { record.loaded = ready; onChanged(record); }
    if (!record.settled && ready && terrainReady && applyInFlight === 0) onSettled(record);
  };
  let targetSeq = 0;
  let pendingMeshGrid: TerrainGrid | undefined;
  const applyGrid = (
    rawGrid: TerrainGrid | undefined,
    generation: number,
    force = false,
    preFlattenedGrid?: TerrainGrid,
  ): Promise<void> | void => {
    if (record.disposed || record.mesh.isDisposed() || generation !== record.terrainGeneration) return;
    const grid = preFlattenedGrid !== undefined
      ? preFlattenedGrid
      : (rawGrid && ocean?.enabled() ? ocean.flattenGrid(tile, rawGrid) : rawGrid);
    if (!force) {
      // Decoding can finish before either worker result is adopted. A late
      // coarse stand-in must not cancel the finer job that is already queued.
      if (grid && record.decodedGrid && grid.z < record.decodedGrid.z) return;
      const currentZoom = Math.max(record.mesh.metadata.terrainZoom, record.targetTerrainZoom);
      if (grid && record.appliedTerrainGeneration === generation && grid.z <= currentZoom) return;
    }
    if (rawGrid && (!record.rawDecodedGrid || rawGrid.z > record.rawDecodedGrid.z || (force && rawGrid.z === record.rawDecodedGrid.z))) {
      record.rawDecodedGrid = rawGrid;
      record.decodedGrid = grid;
      onDecoded?.(record);
    }
    const seq = ++targetSeq;
    record.cancelPendingMesh?.();
    record.cancelPendingMesh = null;
    pendingMeshGrid = undefined;
    const started = options.performanceCapture ? options.nowMs() : 0;
    // Callback elevation is sampled once, when the mesh is built.
    if (options.getSurfaceHeightMeters) return;
    const adopt = (positions: Float32Array, heightBounds: { min: number; max: number }, beforeChange?: () => void) => {
      record.target = positions;
      record.rawGrid = rawGrid;
      record.grid = grid;
      record.heightBounds = heightBounds;
      record.appliedTerrainGeneration = generation;
      record.targetTerrainZoom = grid?.z ?? -1;
      ocean?.updateSea(record, false);
      if (started && options.performanceCapture) {
        options.performanceCapture.counters.preparationCpuMs += options.nowMs() - started;
      }
      beforeChange?.();
      onChanged(record);
    };
    // Targets follow the mesh they are uploaded to. After a segments change,
    // a tile keeps its old mesh until its turn in the rebuild queue.
    const meshSegments = () => record.mesh.metadata.segments as number;
    // The page works a target out only when it uses it: without workers, or
    // when a worker's answer fails or no longer fits the mesh.
    const onPage = () => {
      const target = terrainMeshTarget({ segments: meshSegments() }, tile, grid);
      adopt(target.positions, target.heightBounds);
    };
    if (!meshWorkers || !grid) {
      onPage();
      return;
    }
    applyInFlight++;
    const controller = options.imageryPorts.createAbortController();
    const cancelMesh = () => controller.abort();
    record.cancelPendingMesh = cancelMesh;
    pendingMeshGrid = grid;
    meshSafetyPriority = record.inCore;
    return meshWorkers.prepare({
      tile,
      grid,
      segments: meshSegments(),
      withUvs: false,
    }, { priority: record.priority, signal: controller.signal }).then(prepared => {
      if (controller.signal.aborted || record.mesh.isDisposed() || generation !== record.terrainGeneration || seq !== targetSeq) return;
      // The mesh was rebuilt with other segments while this job ran.
      if (prepared.geometry.segments !== meshSegments()) { onPage(); return; }
      adopt(prepared.geometry.targetPositions, prepared.geometry.heightBounds,
        checkPageParity ? () => checkPageParity(tile, grid, prepared.geometry.targetPositions) : undefined);
    }).catch(() => {
      if (controller.signal.aborted || record.mesh.isDisposed() || generation !== record.terrainGeneration || seq !== targetSeq) return;
      onPage();
    }).finally(() => {
      if (record.cancelPendingMesh === cancelMesh) { record.cancelPendingMesh = null; pendingMeshGrid = undefined; meshSafetyPriority = false; }
      applyInFlight--;
      finish();
    });
  };
  // A provider or setting can change before the first elevation arrives,
  // and its completion is then discarded. The replacement is still
  // responsible for settling this record once it arrives.
  const settleTerrain = () => {
    if (terrainReady) return;
    terrainReady = true;
    finish();
  };
  const requestTerrain = (nextLoadTerrain: LoadTerrain, generation: number) => {
    if (record.terrainGeneration !== generation) {
      record.cancelPendingMesh?.();
      record.rawDecodedGrid = undefined;
      record.decodedGrid = undefined;
      onDecoded?.(record);
    }
    record.terrainGeneration = generation;
    record.terrainPending = true;
    record.terrainRetryAt = Infinity;
    const terrain = options.getSurfaceHeightMeters ? Promise.resolve(undefined)
      : nextLoadTerrain(tile, grid => applyGrid(grid, generation), record.terrainInterest, record.inCore);
    void work.track(terrain.then(grid => {
      const maybePromise = applyGrid(grid, generation);
      const afterApply = () => {
        if (record.disposed || record.mesh.isDisposed() || generation !== record.terrainGeneration) return;
        record.terrainPending = false;
        record.terrainFailures = 0;
        settleTerrain();
      };
      if (maybePromise && typeof (maybePromise as Promise<void>).then === "function") {
        return (maybePromise as Promise<void>).then(afterApply);
      }
      afterApply();
    }).catch(error => {
      if (record.disposed || record.mesh.isDisposed() || generation !== record.terrainGeneration) return;
      record.terrainPending = false;
      options.onLoadError?.(error instanceof Error ? error : new Error(String(error)), `terrain:${key}`);
      // Keep the best geometry already available when detail fails, and ask
      // again later: coarse startup terrain must not become permanent.
      record.terrainFailures += 1;
      record.terrainRetryAt = options.nowMs() + retryDelayMs(record.terrainFailures, options.retryDelay?.());
      onRetryScheduled(record.terrainRetryAt);
      settleTerrain();
    }));
  };
  record.reapplyOcean = () => {
    if (record.disposed || record.mesh.isDisposed()) return;
    const useOcean = ocean?.enabled() ?? false;
    let nextDecoded: TerrainGrid | undefined;
    if (record.rawDecodedGrid) {
      nextDecoded = useOcean && ocean ? ocean.flattenGrid(tile, record.rawDecodedGrid) : record.rawDecodedGrid;
      if (!sameFlattenedGrid(nextDecoded, record.decodedGrid)) {
        record.decodedGrid = nextDecoded;
        onDecoded?.(record);
      }
    }
    // Prefer the finest decoded grid of the current generation so a live toggle
    // neither misses an in-flight initial worker nor downgrades a finer job.
    const candidate = record.rawDecodedGrid ?? (record.appliedTerrainGeneration === record.terrainGeneration ? record.rawGrid : undefined);
    if (candidate) {
      const nextGrid = candidate === record.rawDecodedGrid && nextDecoded !== undefined
        ? nextDecoded
        : (useOcean && ocean ? ocean.flattenGrid(tile, candidate) : candidate);
      const currentGrid = record.cancelPendingMesh ? pendingMeshGrid : record.grid;
      if (!sameFlattenedGrid(nextGrid, currentGrid)) {
        ocean?.updateSea(record, false);
        void applyGrid(candidate, record.terrainGeneration, true, nextGrid);
        return;
      }
    }
    ocean?.updateSea(record, false);
  };
  record.replaceTerrain = requestTerrain;
  requestTerrain(loadTerrain, initialTerrainGeneration);
  let imageryRequestSeq = 0;
  let deferredImagery = false;
  const retirePendingImagery = () => {
    imageryRequestSeq += 1;
    const previousCancel = record.cancelPendingImagery;
    record.cancelPendingImagery = null;
    try { previousCancel?.(); }
    catch (error) { try { options.log.warn("Previous map acquisition cancellation failed.", error); } catch { /* supplied diagnostic failure */ } }
  };
  const scheduleDeferredImageryRetry = () => {
    deferredImagery = true;
    record.imageryRetryFailures += 1;
    record.imageryRetryAt = options.nowMs() + retryDelayMs(record.imageryRetryFailures, options.retryDelay?.());
    onRetryScheduled(record.imageryRetryAt);
  };
  const loadImagery = (nextSource: RasterBaseMapSource, generation: number) => {
    const url = buildTileUrl(nextSource, tile);
    const requestSeq = ++imageryRequestSeq;
    record.imageryRetryAt = Infinity;
    options.onDebugEvent?.("imagery-request-start", { key, source: nextSource.id, generation, url });
    // A source can switch before its first image settles. The replacement is
    // still responsible for activating this record once it arrives.
    const activatesRecord = !record.imageryReady;
    if (options.asyncMapTextures) {
      const ports = options.asyncMapTextures;
      const previousCancel = record.cancelPendingImagery;
      record.cancelPendingImagery = null;
      // Retire the earlier publication token before invoking host cancellation.
      try { previousCancel?.(); }
      catch (error) { try { options.log.warn("Previous map acquisition cancellation failed.", error); } catch { /* supplied diagnostic failure */ } }
      let controller: AbortController | undefined;
      let cancelled = false;
      const cancel = (): void => { if (cancelled) return; cancelled = true; controller?.abort(); };
      record.cancelPendingImagery = cancel;
      const current = (): boolean => !cancelled && !record.disposed && !record.mesh.isDisposed()
        && generation === record.imageryGeneration && requestSeq === imageryRequestSeq && !controller?.signal.aborted;
      void work.track((async () => {
        let incoming: LoadedMapTexture | undefined, published = false;
        const failures: unknown[] = [];
        try {
          // Initial failure settlement must follow cache insertion, even when
          // a supplied metadata resolver/acquirer throws synchronously.
          await Promise.resolve();
          if (!current()) return;
          controller = ports.createAbortController();
          if (!current()) { controller.abort(); return; }
          const metadata = ports.resolve(nextSource, tile, url);
          const file = Object.freeze({ ...metadata.file });
          incoming = await ports.acquire(file, { declaredBytes: metadata.declaredBytes, priority: metadata.priority,
            signal: controller.signal, overlap: record.texture !== null, onBytes: bytes => options.onDownloadBytes?.(bytes) });
          if (!current()) { const stale = incoming; incoming = undefined; stale.dispose(); return; }
          if (!incoming.isCurrent()) throw new Error("Map acquisition returned a stale texture.");
          if (incoming.uploaded.kind !== "2d") throw new Error("Raster map acquisition requires a 2D texture.");
          if (incoming.texture.getScene() !== scene) throw new Error("Map acquisition returned a texture from another scene.");
          incoming.texture.wrapU = Texture.CLAMP_ADDRESSMODE;
          incoming.texture.wrapV = Texture.CLAMP_ADDRESSMODE;
          incoming.texture.anisotropicFilteringLevel = options.anisotropy?.() ?? 1;
          // Recheck after supplied readings/configuration before publication.
          if (!current() || !incoming.isCurrent()) throw new Error("Map acquisition became stale before publication.");
          const outgoingHandle = record.textureHandle, outgoingTexture = record.texture;
          material.diffuseTexture = incoming.texture;
          record.texture = incoming.texture; record.textureHandle = incoming;
          record.textureLoaded = true;
          record.imageryRetryFailures = 0;
          record.imageryRetryAt = Infinity;
          published = true;
          if (record.cancelPendingImagery === cancel) record.cancelPendingImagery = null;
          let outgoingReleased = false;
          finishOwnedCleanup([
            () => { if (outgoingHandle && outgoingHandle !== incoming) outgoingHandle.dispose(); else if (!outgoingHandle && outgoingTexture && outgoingTexture !== incoming!.texture) outgoingTexture.dispose(); outgoingReleased = true; },
            // A throwing disposer has not proved handback. Keep the incoming
            // overlap charge conservatively until its own eventual release.
            () => { if (outgoingReleased) incoming!.settleReplacement(); },
            () => { ocean?.updateSea(record, false); },
            () => { if (activatesRecord) { record.imageryReady = true; finish(); } else options.requestRender(); },
            () => options.onDebugEvent?.("texture-material-assignment", { key, source: nextSource.id, generation }),
            () => options.onDebugEvent?.("imagery-request-success", { key, source: nextSource.id, generation }),
          ], "Map publication and outgoing cleanup failed.");
        } catch (error) { failures.push(error); }
        finally {
          if (!published) try { incoming?.dispose(); } catch (error) { failures.push(error); }
          if (record.cancelPendingImagery === cancel) record.cancelPendingImagery = null;
        }
        if (!failures.length) return;
        const failure = failures.length === 1 ? failures[0] : new AggregateError(failures, "Map acquisition and cleanup failed.");
        if (!current()) { options.log.warn("Retired map acquisition ended with a failure.", failure); return; }
        const error = failure instanceof Error ? failure : new Error(String(failure));
        finishOwnedCleanup([
          () => options.onLoadError?.(error, url),
          () => options.onDebugEvent?.("imagery-request-error", { key, source: nextSource.id, generation, url, error: error.message }),
          () => {
            if (!published && current()) {
              if (activatesRecord && !record.settled && !record.sea) {
                record.failed = true;
                onSettled(record);
              } else if (!record.textureLoaded && !record.sea) {
                scheduleDeferredImageryRetry();
              }
            }
          },
        ], "Map error reporting and initial settlement failed.");
      })().catch(error => {
        // Every resource has already been retired. A throwing supplied error
        // observer must not create an unhandled rejection or retry publication.
        work.recordCleanupFailure(error);
        try { options.log.warn("Map acquisition observer failed.", error); } catch { /* supplied diagnostic failure */ }
      }));
      return;
    }
    let texture: Texture | null = null;
    let finishNative!: () => void;
    work.track(new Promise<void>(resolve => { finishNative = resolve; }));
    try { texture = options.loadMapTexture!(url, scene,
      () => {
        try {
        if (!texture || record.mesh.isDisposed() || generation !== record.imageryGeneration || requestSeq !== imageryRequestSeq) {
          if (texture) {
            if (record.texture === texture) { record.texture = null; material.diffuseTexture = null; }
            texture.dispose();
          }
          return;
        }
        const oldTexture = record.texture;
        record.texture = texture;
        record.textureLoaded = true;
        record.imageryRetryFailures = 0;
        record.imageryRetryAt = Infinity;
        material.diffuseTexture = texture;
        ocean?.updateSea(record, false);
        options.onDebugEvent?.("texture-material-assignment", { key, source: nextSource.id, generation });
        if (oldTexture && oldTexture !== texture) oldTexture.dispose();
        if (activatesRecord) {
          record.imageryReady = true;
          finish();
        } else {
          options.requestRender?.();
        }
        options.onDebugEvent?.("imagery-request-success", { key, source: nextSource.id, generation });
        } catch (error) { work.recordCleanupFailure(error); throw error; } finally { finishNative(); }
      },
      (message, exception) => {
        try {
        if (record.mesh.isDisposed() || generation !== record.imageryGeneration || requestSeq !== imageryRequestSeq) {
          if (texture && texture !== record.texture) texture.dispose();
          return;
        }
        if (texture && texture !== record.texture) texture.dispose();
        const detail = exception instanceof Error ? exception.message : String(message ?? "unknown texture load error");
        options.onDebugEvent?.("imagery-request-error", { key, source: nextSource.id, generation, url, error: detail });
        options.onLoadError?.(new Error(detail), url);
        if (activatesRecord && !record.settled && !record.sea) {
          record.failed = true;
          onSettled(record);
        } else if (!record.textureLoaded && !record.sea) {
          scheduleDeferredImageryRetry();
        }
        // During a hot swap the old texture remains visible after a failure.
        } catch (error) { work.recordCleanupFailure(error); throw error; } finally { finishNative(); }
      },
      (bytes) => options.onDownloadBytes?.(bytes),
    ); } catch (error) { finishNative(); throw error; }
    texture.wrapU = Texture.CLAMP_ADDRESSMODE;
    texture.wrapV = Texture.CLAMP_ADDRESSMODE;
    texture.anisotropicFilteringLevel = options.anisotropy?.() ?? 1;
    // New records have no usable old texture, so attach their pending texture
    // immediately. Existing records keep their previous map until replacement.
    if (!record.texture) {
      record.texture = texture;
      material.diffuseTexture = texture;
    }
  };
  const setSelectionDemand = (elevationOnly: boolean, inCore: boolean, priority: number) => {
    const promoteMesh = inCore && !meshSafetyPriority && record.cancelPendingMesh && record.decodedGrid;
    record.elevationOnly = elevationOnly; record.inCore = inCore; record.priority = priority;
    // Requeue an earlier ordinary mesh task at safety-core priority. Aborting
    // its token also prevents a late reply from falling back onto the page.
    if (promoteMesh) void applyGrid(record.rawDecodedGrid ?? record.decodedGrid, record.terrainGeneration, true);
    finish();
  };
  material.specularColor = Color3.Black();
  material.emissiveColor = Color3.White();
  material.disableLighting = true;
  material.backFaceCulling = false;

  if (imagery) {
    // Imagery comes from the atlas: the patch is drawable once fallback
    // coverage is resident, and no image is ever bound to this mesh.
    imagery.attachPatch(key, tile, material);
    record.refreshImagery = () => {
      if (record.imageryReady || record.mesh.isDisposed()) return;
      if (!record.sea && !imagery.hasCoverage(tile)) return;
      record.imageryReady = true;
      finish();
    };
    ocean?.updateSea(record, false);
    record.refreshImagery();
  } else {
    let requestedSource = source;
    const retryReady = () => record.imageryRetryAt === Infinity || options.nowMs() >= record.imageryRetryAt;
    record.replaceImagery = (nextSource, generation) => {
      requestedSource = nextSource;
      record.imageryGeneration = generation;
      record.imageryRetryAt = Infinity;
      record.imageryRetryFailures = 0;
      if (record.elevationOnly || record.sea) {
        deferredImagery = true;
        if (record.sea && !record.textureLoaded) retirePendingImagery();
        if (record.sea && !record.imageryReady && !record.mesh.isDisposed()) {
          record.imageryReady = true;
          finish();
        }
        return;
      }
      deferredImagery = false;
      loadImagery(nextSource, generation);
    };
    record.refreshImagery = () => {
      if (record.mesh.isDisposed()) return;
      if (record.sea) {
        if (!record.textureLoaded) {
          retirePendingImagery();
          deferredImagery = true;
          record.imageryRetryAt = Infinity;
        }
        if (!record.imageryReady) {
          record.imageryReady = true;
          finish();
        }
        return;
      }
      if (!record.elevationOnly && deferredImagery && retryReady()) {
        deferredImagery = false;
        loadImagery(requestedSource, record.imageryGeneration);
      }
    };
    record.setSelection = (elevationOnly, inCore, priority) => {
      const needsImagery = record.elevationOnly && !elevationOnly && !record.sea && (!record.imageryReady || deferredImagery) && retryReady();
      if (needsImagery) deferredImagery = false;
      setSelectionDemand(elevationOnly, inCore, priority);
      if (needsImagery) loadImagery(requestedSource, record.imageryGeneration);
    };
    ocean?.updateSea(record, false);
    record.replaceImagery(source, 0);
  }
  if (imagery) record.setSelection = setSelectionDemand;
  unblockUnusedMaterial(material);
  mesh.material = material;

  return record;
}

/**
 * Lets a material's dirty marks through again, for a material no mesh uses
 * yet. Babylon's public setter would then mark every submesh using it, a walk
 * of every mesh in the scene that finds none, so its flag is cleared directly.
 */
function unblockUnusedMaterial(material: StandardMaterial): void {
  const internal = material as unknown as { _blockDirtyMechanism?: boolean };
  if (typeof internal._blockDirtyMechanism === "boolean") internal._blockDirtyMechanism = false;
  else material.blockDirtyMechanism = false;
}

function disposeTile(record: RasterTileRecord): void {
  if (record.disposed) return;
  record.disposed = true;
  const cancel = record.cancelPendingImagery, handle = record.textureHandle, texture = record.texture;
  record.cancelPendingImagery = null; record.textureHandle = null; record.texture = null;
  finishOwnedCleanup([() => record.terrainInterest.release(), () => record.cancelPendingMesh?.(), () => cancel?.(), () => { if (handle) handle.dispose(); else texture?.dispose(); },
    () => record.material.dispose(), () => record.mesh.dispose()], "Raster tile cleanup failed.");
}

interface DesiredEntry {
  tile: TileCoord;
  key: string;
  baseZoom: number;
  leaf: TerrainLeaf;
}

interface DisplayBuildResult {
  covered: boolean;
  keys: string[];
}

/** Parameters that change which terrain tiles a selection chooses. */
const TERRAIN_SELECTION_IDS = new Set([
  "map.terrain.maxLevel",
  "map.terrain.errorPerSpacing",
  "map.terrain.tileSegments",
  "map.terrain.maxTiles",
  "map.terrain.refineAbove",
  "map.terrain.coarsenBelow",
  "map.terrain.robustOrbitLOD",
  "map.terrain.proximityAnchor",
  "map.terrain.proximityBlendMode",
  "map.terrain.proximityBlendPower",
  "map.terrain.losWeight",
  "map.terrain.losGazeExponent",
  "map.terrain.losPeripheralFloor",
  "map.terrain.proximityWeight",
  "map.terrain.proximityCoreMeters",
  "map.terrain.proximityRadiusMeters",
  "map.terrain.proximityHeightMeters",
  "map.terrain.proximityFalloffExponent",
  "map.terrain.proximityLookaheadSeconds",
  "map.terrain.minProximityZoom",
  "map.ocean",
  "map.ocean.coastBufferMeters",
  "map.ocean.minFetchDepthMeters",
]);

export function createRasterTilesRuntime(options: RasterTilesRuntimeOptions): SettledRasterTilesRuntime {
  const work = createNativeMapSettlement();
  const hasTileAcquisition = Boolean(options.loadMapTexture || options.asyncMapTextures);
  if (options.imagery !== "atlas" && !hasTileAcquisition) throw new Error("Raster maps need an explicit legacy or async texture acquisition port.");
  const capture = options.performanceCapture;
  const settings = options.settings;
  const isRobustOrbitLOD = (): boolean => Boolean(options.robustOrbitLOD ?? settings.get("map.terrain.robustOrbitLOD"));
  const setting = (id: string): number => {
    const value = settings.get(id);
    return typeof value === "number" ? value : Number.NaN;
  };
  const range = (id: string): { min: number; max: number } => {
    const value = settings.get(id);
    return typeof value === "object" && value !== null && "min" in value ? value : { min: Number.NaN, max: Number.NaN };
  };
  let imagerySource = options.source;
  let lastDisplayedSourceId = options.source.id;
  const oceanSources = new Map<string, RasterBaseMapSource>([[options.source.id, options.source]]);
  const sameOceanColor = (a?: readonly [number, number, number], b?: readonly [number, number, number]): boolean =>
    a === b || (Boolean(a && b) && a![0] === b![0] && a![1] === b![1] && a![2] === b![2]);
  let imageryGeneration = 0;
  const oceanEnabled = (): boolean => (settings.has("map.ocean") ? settings.get("map.ocean") !== "off" : true);
  const coastBufferMeters = (): number => {
    if (!settings.has("map.ocean.coastBufferMeters")) return 0;
    const value = settings.get("map.ocean.coastBufferMeters");
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
  };
  const minFetchDepthMeters = (): number => {
    if (!settings.has("map.ocean.minFetchDepthMeters")) return 0;
    const value = settings.get("map.ocean.minFetchDepthMeters");
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
  };
  const rasterOverlaySettingSet = new Set<string>(RASTER_OVERLAY_SETTING_IDS);
  const activeRasterOverlays = (): RasterOverlaySource[] => RASTER_OVERLAY_SOURCES.filter(
    overlay => settings.has(overlay.settingId) && settings.get(overlay.settingId) === true,
  );
  const rasterOverlaySignature = (overlays: readonly RasterOverlaySource[]): string => overlays.map(o => o.id).join(",");
  const hillshadeEnabled = (): boolean => settings.has(TERRAIN_HILLSHADE_ID) && settings.get(TERRAIN_HILLSHADE_ID) === true;
  let appliedOcean = oceanEnabled();
  let appliedRasterOverlays = activeRasterOverlays();
  let appliedRasterOverlaySig = rasterOverlaySignature(appliedRasterOverlays);
  let overlaysDirty = appliedRasterOverlays.length > 0;
  let appliedHillshade = hillshadeEnabled();
  setTerrainHillshadeEnabled(options.scene, appliedHillshade);
  let appliedCoastBuffer = coastBufferMeters();
  let appliedMinFetchDepth = minFetchDepthMeters();
  // Tile-record callbacks retain this object, so a new segment count also
  // reaches meshes prepared after the change.
  const meshOptions: RasterTilesRuntimeOptions = {
    ...options,
    robustOrbitLOD: isRobustOrbitLOD(),
    segments: Math.round(setting("map.terrain.tileSegments")),
    anisotropy: () => Math.round(setting("map.imagery.anisotropy")),
    retryDelay: () => {
      const seconds = range("map.retryDelay");
      return { min: seconds.min * 1000, max: seconds.max * 1000 };
    },
  };

  // Detail: the rail's imagery request, the terrain target it sets when
  // linked, and how far automatic adjustment has coarsened both.
  let requestedOffset = options.detailOffset ?? 0;
  const autoTuning = () => {
    const goal = settings.get("map.auto.frameTimeGoal");
    const cap = settings.get("renderer.frameRateCap");
    return {
      goalMs: typeof goal === "number" ? goal : null,
      leastGoalMs: typeof cap === "number" && cap > 0 ? 1000 / cap : 0,
      coarsenAbove: setting("map.auto.coarsenAbove"),
      refineBelow: setting("map.auto.refineBelow"),
      windowMs: setting("map.auto.window"),
      coarsenWindows: Math.round(setting("map.auto.coarsenWindows")),
      refineWindows: Math.round(setting("map.auto.refineWindows")),
      step: setting("map.auto.step"),
      intervalMs: setting("map.auto.interval"),
    };
  };
  const autoDetail = createAutoDetailController(autoTuning());
  const terrainAuto = (): boolean => settings.get("map.auto.terrainDetail") !== false;
  const imageryAuto = (): boolean => settings.get("map.auto.imageryDetail") !== false;
  /** The terrain target before adjustment: the default, moved a level per level of the rail when linked, within its range. */
  const requestedTerrainTarget = (): number => {
    const bounds = range("map.detail.terrain.range");
    const base = setting("map.detail.terrain.default");
    const imageryDefault = settings.get("map.detail.imagery.default");
    const linked = settings.get("map.detail.linkTerrainToImagery") !== false;
    const target = linked ? base * 2 ** ((typeof imageryDefault === "number" ? imageryDefault : 0) - requestedOffset) : base;
    return clamp(target, bounds.min, bounds.max);
  };
  const terrainTarget = (): number => {
    const requested = requestedTerrainTarget();
    return terrainAuto() ? Math.min(range("map.detail.terrain.range").max, requested * 2 ** autoDetail.getAdjustment()) : requested;
  };
  const imageryOffset = (): number => {
    if (!imageryAuto()) return requestedOffset;
    return Math.max(Math.min(requestedOffset, range("map.detail.imagery.range").min), requestedOffset - autoDetail.getAdjustment());
  };
  /** How far the enabled details can still coarsen from their requests, in levels. */
  const autoRoom = (): number => Math.max(
    terrainAuto() ? Math.log2(range("map.detail.terrain.range").max / requestedTerrainTarget()) : 0,
    imageryAuto() && imageryRuntime ? requestedOffset - range("map.detail.imagery.range").min : 0,
    0,
  );
  let terrainSource = options.terrainSource;
  let suspended = false;
  const createTerrainLoader = () => {
    const loader = options.createTerrainLoader(terrainSource, options.onDownloadBytes, Boolean(capture),
      capture ? milliseconds => { capture.counters.preparationCpuMs += milliseconds; } : undefined,
      options.onTerrainHttpError);
    loader.setPaused(suspended);
    return loader;
  };
  let terrain = createTerrainLoader();
  let terrainGeneration = 0;
  const terrainPlan = options.settings && options.settings.has("wasm.tier")
    ? wasmCorePlan(options.settings, "terrain")
    : null;
  const useMeshWorker = terrainPlan?.placement === "worker" && Boolean(options.createTerrainMeshWorker);
  const activeTimers = new Map<number, () => void>();
  let nextTimerId = 0;
  const poolTimers: WorkerPoolTimers = {
    setTimeout(cb, ms) {
      const id = ++nextTimerId;
      const cancel = options.after(() => {
        activeTimers.delete(id);
        cb();
      }, ms);
      activeTimers.set(id, cancel);
      return id;
    },
    clearTimeout(id) {
      const cancel = activeTimers.get(id as number);
      if (cancel) {
        activeTimers.delete(id as number);
        cancel();
      }
    },
  };
  const meshWorkers = useMeshWorker
    ? createTerrainMeshWorkers({
        createWorker: options.createTerrainMeshWorker!,
        workers: options.terrainMeshWorkers ?? (() => 2),
        generation: () => terrainGeneration,
        requestedBackend: () => (terrainPlan!.kernel === "single" ? "wasm" : "typescript"),
        timers: poolTimers,
        nowMs: options.nowMs,
        idleMs: 30_000,
        onError: err => options.log?.warn?.("Terrain mesh worker error", err),
      })
    : null;

  let pageParityChecked = false;
  const checkPageParity = (checkTile: TileCoord, checkGrid: TerrainGrid, preparedPositions: Float32Array) => {
    if (pageParityChecked) return;
    pageParityChecked = true;
    const ref = terrainMeshTarget(options, checkTile, checkGrid);
    const matches = preparedPositions.length === ref.positions.length
      && Array.from(preparedPositions).every((v, i) => Object.is(v, ref.positions[i]));
    if (!matches) {
      options.log?.warn?.("[terrain native] Page-level parity mismatch between terrainMeshTarget and worker geometry");
    }
  };
  const coarserElevation = (): number => Math.max(0, Math.round(setting("map.terrain.coarserElevation")) || 0);
  let appliedCoarserElevation = coarserElevation();
  // Persistent cache: tiles stay alive after they leave the desired set so we
  // can keep showing them (or use them as best-effort fallbacks) without
  // re-downloading. Eviction is LRU and bound by `map.terrain.cachedTiles`.
  const cache = new Map<string, RasterTileRecord>();
  const lastUsedTick = new Map<string, number>();
  const retryAfter = new Map<string, number>();
  const imageryFailures = new Map<string, number>();
  let visibleTileKeys = new Set<string>();
  let visibleRecords: RasterTileRecord[] = [];
  let coverageRecordsDirty = false;
  let targetLeafKeys = new Set<string>(), targetInternalKeys = new Set<string>();
  let targetBaseZoom: number | null = null;
  let evictionDirty = false;
  let tick = 0;
  let lastDesired: DesiredEntry[] = [];
  // The tiles the last selection chose and the parents above them it keeps loaded.
  let neededKeys = new Set<string>();
  // A selection ran since unneeded loading tiles were last dropped.
  let selectedSinceDrop = false;
  let loadingCount = 0;
  let loadCycleActive = false;
  let disposed = false;
  let revision = 0;
  /** Shown tiles enabled, disabled or disposed; with `revision` and the imagery's, what the map draws. */
  let drawChanges = 0;
  /** Surface and imagery changes counted only while a tile is shown: hidden tiles draw nothing. */
  let shownChanges = 0, lastContentRevision = 0;
  const drawRevision = (): number => {
    const content = revision + (imageryRuntime?.getDrawRevision() ?? 0);
    if (content !== lastContentRevision) {
      lastContentRevision = content;
      if (visibleRecords.some(record => !record.mesh.isDisposed() && record.mesh.isEnabled())) shownChanges += 1;
    }
    return drawChanges + shownChanges;
  };
  const requestWork = (): void => (options.requestWork ?? options.requestRender)();
  // Imagery reads adopted grids/bounds and coverage, rather than the finer
  // decoded contact index. Unrelated decode arrivals must not invalidate all
  // cached imagery tile hulls and height batches.
  let imageryRevision = 0;
  // The terrain tiles each of the last imagery revisions changed, oldest
  // first; null where any height may have changed.
  const imageryChanges: Array<{ revision: number; tiles: TileCoord[] | null }> = [];
  const changeImagery = (tiles: TileCoord[] | null): void => {
    imageryRevision += 1;
    imageryChanges.push({ revision: imageryRevision, tiles });
    if (imageryChanges.length > MAX_IMAGERY_CHANGES) imageryChanges.shift();
  };
  const surfaceSampler = createRasterSurfaceSampler(() => revision, capture?.counters);
  function decodedGridsChanged(changed: boolean): void {
    if (changed && !disposed) {
      revision += 1;
      options.requestRender();
      options.onSurfaceChange?.("geometry");
    }
  }
  function refreshDecodedGrids(): void {
    let changed = surfaceSampler.clearDecodedGrids();
    if (isRobustOrbitLOD()) for (const record of cache.values()) {
      if (record.terrainGeneration === terrainGeneration && record.decodedGrid) {
        changed = surfaceSampler.setDecodedGrid(record.key, record.decodedGrid) || changed;
      }
    }
    decodedGridsChanged(changed);
  }
  function decodedGridArrived(record: RasterTileRecord): void {
    if (disposed || record.disposed) return;
    decodedGridsChanged(surfaceSampler.setDecodedGrid(record.key,
      isRobustOrbitLOD() && record.terrainGeneration === terrainGeneration ? record.decodedGrid ?? null : null));
  }
  const heightPlan = settings.has("wasm.tier") ? wasmCorePlan(settings, "imagery") : null;
  const heightBatches = heightPlan?.placement === "worker" && options.createTerrainHeightWorker
    ? createTerrainHeightBatches({ kernel: heightPlan.kernel, createWorker: options.createTerrainHeightWorker,
        now: options.nowMs, schedule: callback => { options.after(callback, 0); }, after: options.after }) : null;
  let geometryDirty = false;
  const dirtyGeometryKeys = new Set<string>();
  let visibilityDirty = false;
  const meshRebuildQueue = new Set<string>();
  /** A throwing disposer has not proved handback; retain that owner for teardown. */
  const retiredMeshes = new Set<Mesh>();
  // What the last terrain selection was made from, and what it chose.
  let selectionDirty = true;
  let selectedView: ImageryView | null = null;
  let selectedRegions = "";
  const regionDemandKey = (demands: readonly TerrainRegionDemand[]): string =>
    demands.length === 0 ? "[]" : JSON.stringify(demands.map(d => [d.region, d.final, d.supportRequired]));
  let regionDemands: readonly TerrainRegionDemand[] = [];
  let selectedFocus: TerrainFocus | null = null;
  let selectedRefine: TerrainRefinePoint | null = null;
  let selectedProximity: TerrainProximityConfig | undefined;
  let computedProximity: TerrainProximityConfig | undefined;
  let proximityTuning: Omit<TerrainProximityConfig, "start" | "end" | "secondary" | "forward"> | undefined;
  let proximityAnchor: unknown, proximityLookahead = 1.5, proximityStationary = false;
  let previousEye: AnchorMotion | null = null, previousFocus: AnchorMotion | null = null;
  let selectedAt = -Infinity;
  let selection: TerrainSelection | null = null;
  let neededLeafKeys = new Set<string>();
  let frustumPlanes: ReturnType<typeof Frustum.GetPlanes> | null = null;
  let selectedTarget = Number.NaN;
  // A tile's heights arrived since the last selection, which may measure it differently now.
  let heightsArrived = false;
  // Adopted terrain levels, finest first, for imagery height queries.
  let visibleLevels: number[] = [];
  /**
   * visibleTileKeys at each of visibleLevels, as row * 2^z + column, and the
   * keys and levels it was taken from. Null cells: a level whose keys have no
   * such number, asked by key instead. Leaves: the records no finer record's
   * tile is inside, or null when a level is asked by key.
   */
  let visibleCells: { keys: Set<string>; size: number; levels: number[]; leaves: Set<RasterTileRecord> | null;
    byLevel: Array<{ z: number; n: number; cells: Map<number, RasterTileRecord> | null }> } | null = null;
  const indexedVisibleCells = (): NonNullable<typeof visibleCells> => {
    // The keys change by replacement or deletion, the levels by replacement.
    if (visibleCells?.keys === visibleTileKeys && visibleCells.size === visibleTileKeys.size && visibleCells.levels === visibleLevels) return visibleCells;
    const byLevel = visibleLevels.map(z => ({ z, n: 2 ** z, cells: (z <= 26 ? new Map<number, RasterTileRecord>() : null) as Map<number, RasterTileRecord> | null }));
    const byZ = new Map(byLevel.map(level => [level.z, level]));
    for (const record of visibleRecords) {
      const { z, x, y } = record.tile, level = byZ.get(z);
      if (!level?.cells) continue;
      // Exact below 2^53 for whole tiles of the level; any other key is asked by key.
      if (Number.isInteger(x) && Number.isInteger(y) && x >= 0 && x < level.n && y >= 0 && y < level.n && record.key === `${z}/${x}/${y}`) level.cells.set(y * level.n + x, record);
      else level.cells = null;
    }
    const indexed = byLevel.every(level => level.cells) ? byLevel as Array<{ z: number; n: number; cells: Map<number, RasterTileRecord> }> : null;
    visibleCells = { keys: visibleTileKeys, size: visibleTileKeys.size, levels: visibleLevels, leaves: indexed && visibleCellLeaves(indexed), byLevel };
    return visibleCells;
  };

  const coveringVisibleRecord = (tile: TileCoord): RasterTileRecord | null => {
    let { z, x, y } = tile;
    for (;;) {
      const key = `${z}/${x}/${y}`;
      if (visibleTileKeys.has(key)) return cache.get(key) ?? null;
      if (z === 0) return null;
      z -= 1; x >>= 1; y >>= 1;
    }
  };
  /**
   * The height range terrain selection measures a tile with: the tile's own
   * heights once they arrive, otherwise its nearest ancestor's. Not only
   * visible tiles: a split tile's children replace it on screen, and its
   * range must not widen to the fallback then, or a reselection with nothing
   * moved would choose differently.
   */
  const activeOceanColor = (): readonly [number, number, number] => {
    const displayedId = imageryRuntime?.getDisplayedSourceId?.();
    if (displayedId) lastDisplayedSourceId = displayedId;
    const id = imageryRuntime ? lastDisplayedSourceId : imagerySource.id;
    const source = oceanSources.get(id) ?? imagerySource;
    return source.oceanColor ?? DEFAULT_OCEAN_COLOR;
  };
  const minOceanGridZoom = (): number => {
    const source = resolveTerrainSource(terrainSource);
    // Mapterhorn serves 512px tiles (~2.45 km/px at z=5); 256px sources (AWS Terrarium) reach that pixel size at z=6.
    return Math.min(source.id === "mapterhorn" ? 5 : 6, source.maxZoom);
  };
  const isTrustedOceanGrid = (record: RasterTileRecord): boolean => Boolean(
    record.grid
    && record.grid !== GLOBAL_TERRAIN
    && record.appliedTerrainGeneration === terrainGeneration
    && record.grid.z >= minOceanGridZoom(),
  );
  const knownLevel = (tile: TileCoord): number | null => {
    if (!oceanEnabled()) return null;
    let best: RasterTileRecord | null = null;
    let { z, x, y } = tile;
    for (;;) {
      const record = cache.get(`${z}/${x}/${y}`);
      if (record && isTrustedOceanGrid(record) && (!best || record.grid!.z > best.grid!.z)) best = record;
      if (z === 0) break;
      z -= 1; x >>= 1; y >>= 1;
    }
    return best ? regionLevel(best.grid!, tile) : null;
  };
  const tileOceanMode = (tile: TileCoord): OceanSurfaceMode => {
    if (!oceanEnabled()) return "land";
    if (options.coastline) {
      return options.coastline.classifyTile(tile.z, tile.x, tile.y, coastBufferMeters(), minFetchDepthMeters());
    }
    return knownLevel(tile) === 0 ? "ocean" : "land";
  };
  const flattenOceanGrid = (tile: TileCoord, rawGrid: TerrainGrid): TerrainGrid => {
    if (!oceanEnabled()) return rawGrid;
    if (options.coastline) {
      return flattenCoastlinePatch(rawGrid, tileOceanMode(tile), options.coastline);
    }
    return oceanPatch(rawGrid);
  };
  const updateRecordSea = (record: RasterTileRecord, allowReapply = true, coastlineUpdated = false): boolean => {
    const mode = tileOceanMode(record.tile);
    const sea = mode === "ocean";
    const changed = record.sea !== sea;
    const modeChanged = record.classifiedMode !== mode;
    record.sea = sea;
    record.classifiedMode = mode;
    if (changed && appliedRasterOverlays.length > 0) overlaysDirty = true;
    // While procedural ocean is enabled, hold the shader on uniform "ocean"
    // during an ocean -> coastal/land transition until imagery arrives (atlas
    // coverage in atlas mode, or a loaded per-tile texture in legacy mode) so
    // previously skipped ocean tiles never flash dark-grey or white placeholders.
    const holdUntilCovered = Boolean(
      oceanEnabled()
      && !sea
      && record.oceanPlugin.getMode() === "ocean"
      && (imageryRuntime ? !imageryRuntime.hasCoverage(record.tile) : !record.textureLoaded),
    );
    const shaderMode: OceanSurfaceMode = holdUntilCovered ? "ocean" : mode;
    if (record.oceanPlugin.setOceanMode(shaderMode, activeOceanColor()) && !record.mesh.isDisposed() && record.mesh.isEnabled()) {
      drawChanges += 1;
    }
    if (sea || !imageryRuntime) record.refreshImagery();
    const raw = record.rawDecodedGrid ?? (record.appliedTerrainGeneration === terrainGeneration ? record.rawGrid : undefined);
    if (
      allowReapply
      && options.coastline
      && (changed || modeChanged || (coastlineUpdated && mode === "coastal"))
      && record.terrainGeneration === terrainGeneration
      && raw
      && gridHasNegativeHeights(raw)
    ) {
      record.reapplyOcean();
    }
    return changed;
  };
  const syncSeaUnder = (tile: TileCoord | null, coastlineUpdated = false): boolean => {
    let changed = false;
    for (const record of cache.values()) {
      if (tile && !tileContains(tile, record.tile)) continue;
      if (updateRecordSea(record, true, coastlineUpdated)) changed = true;
    }
    return changed;
  };
  const syncOceanColors = (): void => {
    const color = activeOceanColor();
    for (const record of cache.values()) {
      const mode = record.oceanPlugin.getMode();
      if (mode !== "land" && record.oceanPlugin.setOceanMode(mode, color) && !record.mesh.isDisposed() && record.mesh.isEnabled()) {
        drawChanges += 1;
      }
    }
  };
  // Only sea-level ocean drops terrain zoom to sagitta error: non-sea flat tiles
  // (airports, polders, inland lakes) still display imagery and need fine terrain
  // patches so maxLevelFor (patch.z + IMAGERY_TABLE_MAX_CELLS_LOG2) never caps imagery.
  const knownFlat = (tile: TileCoord): boolean => {
    if (!oceanEnabled()) return false;
    if (options.coastline) {
      return options.coastline.classifyTile(tile.z, tile.x, tile.y, coastBufferMeters(), minFetchDepthMeters()) === "ocean";
    }
    return knownLevel(tile) === 0;
  };
  const knownHeightBounds = (tile: TileCoord): { min: number; max: number } | null => {
    let { z, x, y } = tile;
    for (;;) {
      const record = cache.get(`${z}/${x}/${y}`);
      if (record?.heightBounds && record.appliedTerrainGeneration === terrainGeneration
        && ((record.grid && record.grid !== GLOBAL_TERRAIN) || (options.getSurfaceHeightMeters && record.loaded))) return record.heightBounds;
      if (z === 0) return null;
      z -= 1; x >>= 1; y >>= 1;
    }
  };
  // What imagery selection may know about the surface: adopted terrain only.
  // It never asks for finer heights to decide imagery.
  const imagerySurface = {
    ...(heightBatches ? { heightsAt(coordinates: Float64Array): Float64Array {
      const result = new Float64Array(coordinates.length / 2); result.fill(NaN);
      const groups = new Map<TerrainGrid, { xy: number[]; indices: number[] }>();
      const { byLevel: levels, leaves } = indexedVisibleCells();
      // The last leaf found, in its cell at its level: the levels hold no finer
      // record in that cell, so they would find the leaf again for a point there.
      let leaf: RasterTileRecord | null = null, leafGrid: TerrainGrid | undefined, leafGroup: { xy: number[]; indices: number[] } | undefined;
      let leafN = 0, leafColumn = 0, leafRow = 0, leafScale = 0;
      // Probes repeat a row's latitude; a longitude converts for less than a lookup.
      let lat0 = NaN, y0 = NaN, lat1 = NaN, y1 = NaN;
      for (let i = 0; i < result.length; i++) {
        const lat = coordinates[i * 2], lon = coordinates[i * 2 + 1], wx = mercatorX(lon);
        let wy = y0;
        if (lat !== lat0) { wy = lat === lat1 ? y1 : mercatorY(lat); lat1 = lat0; y1 = y0; lat0 = lat; y0 = wy; }
        if (leaf && leaf.grid === leafGrid && Math.floor(wx * leafN) === leafColumn && Math.floor(wy * leafN) === leafRow) {
          leafGroup!.xy.push(wx * leafN * leafScale, wy * leafN * leafScale); leafGroup!.indices.push(i);
          continue;
        }
        let grid: TerrainGrid | undefined;
        for (const { z, n, cells } of levels) {
          const x = wx * n, y = wy * n, column = Math.floor(x), row = Math.floor(y);
          const record = cells ? column >= 0 && column < n && row >= 0 && row < n ? cells.get(row * n + column) : undefined
            : visibleTileKeys.has(`${z}/${column}/${row}`) ? cache.get(`${z}/${column}/${row}`) : undefined;
          if (!record) continue;
          grid = record.grid;
          if (grid) {
            const scale = 2 ** (grid.z - z);
            let group = groups.get(grid);
            if (!group) { group = { xy: [], indices: [] }; groups.set(grid, group); }
            group.xy.push(x * scale, y * scale); group.indices.push(i);
            if (leaves?.has(record)) { leaf = record; leafGrid = grid; leafGroup = group; leafN = n; leafColumn = column; leafRow = row; leafScale = scale; }
          }
          break;
        }
        if (!grid) result[i] = options.getSurfaceHeightMeters?.(lat, lon) ?? NaN;
      }
      for (const [grid, group] of groups) {
        const heights = heightBatches.sample(grid, new Float64Array(group.xy));
        group.indices.forEach((at, i) => { result[at] = heights[i]; });
      }
      return result;
    } } : {}),
    heightAt(latDeg: number, lonDeg: number): number | null {
      // One Mercator position, scaled to each level: lonLatToTileXY's bits.
      let world: { x: number; y: number } | null = null;
      for (const { z, n, cells } of indexedVisibleCells().byLevel) {
        world ??= lonLatToMercator(lonDeg, latDeg);
        const x = world.x * n, y = world.y * n, column = Math.floor(x), row = Math.floor(y);
        // The key is only made for the visible tile: a column and row outside the level are no tile's.
        const record = cells ? column >= 0 && column < n && row >= 0 && row < n ? cells.get(row * n + column) : undefined
          : visibleTileKeys.has(`${z}/${column}/${row}`) ? cache.get(`${z}/${column}/${row}`) : undefined;
        if (!record) continue;
        if (record.grid) {
          const scale = 2 ** (record.grid.z - z);
          return sampleTerrainGrid(record.grid, x * scale, y * scale);
        }
        break;
      }
      return options.getSurfaceHeightMeters?.(latDeg, lonDeg) ?? null;
    },
    // A point's height is its finest visible record's grid's, so it changes only
    // where a record came, went or changed. Heights from a callback change
    // without saying where.
    ...(options.getSurfaceHeightMeters ? {} : { changedSince(since: number): TileCoord[] | null {
      if (since > imageryRevision || since < imageryRevision - imageryChanges.length) return null;
      const tiles: TileCoord[] = [];
      for (const change of imageryChanges) {
        if (change.revision <= since) continue;
        if (!change.tiles) return null;
        tiles.push(...change.tiles);
      }
      // Past a few hundred, every kept tile is asked again for less.
      return tiles.length <= MAX_IMAGERY_CHANGED_TILES ? tiles : null;
    } }),
    boundsFor(tile: TileCoord): { min: number; max: number } {
      const bounds = knownHeightBounds(tile) ?? coveringVisibleRecord(tile)?.heightBounds;
      return bounds ? { min: bounds.min - 50, max: bounds.max + 50 } : { min: -500, max: 9000 };
    },
    isSea(tile: TileCoord): boolean {
      if (!oceanEnabled()) return false;
      if (options.coastline) {
        return options.coastline.classifyTile(tile.z, tile.x, tile.y, coastBufferMeters(), minFetchDepthMeters()) === "ocean";
      }
      const cover = coveringVisibleRecord(tile);
      if (cover) return cover.sea;
      // Tile is coarser than the visible terrain patches underneath it: only
      // skip imagery when visible sea patches partition the entire tile.
      let covered = 0;
      for (const record of visibleRecords) {
        if (!tileContains(tile, record.tile)) continue;
        if (!record.sea) return false;
        covered += 4 ** (tile.z - record.tile.z);
      }
      return covered === 1;
    },
    maxLevelFor(tile: TileCoord): number {
      const record = coveringVisibleRecord(tile);
      return record ? record.tile.z + IMAGERY_TABLE_MAX_CELLS_LOG2 : Infinity;
    },
    getRevision: () => imageryRevision,
  };

  let imageryRuntime: ImageryRuntime | null = null;
  let imageryUnavailableReason: string | null = null;
  let lastGpuBudgetNote: string | null = null;
  const syncGpuBudgetNote = (): void => {
    if (!imageryRuntime) return;
    const nextNote = imageryRuntime.getDiagnostics().allocationError;
    if (nextNote === lastGpuBudgetNote) return;
    lastGpuBudgetNote = nextNote;
    settings.setNote("map.imagery.gpuBudget", nextNote);
  };
  try { if (options.imagery === "atlas") {
    const created = createImageryRuntime({
      ...options.imageryPorts, now: options.nowMs, after: options.after, log: options.log,
      scene: options.scene,
      worldRoot: options.worldRoot ?? null,
      source: imagerySource,
      offset: options.detailOffset ?? 0,
      limits: imageryLimitsFrom(settings),
      tuning: imageryTuningFrom(settings),
      getFocus: options.getFocus,
      getPredictionFocus: options.getProximityFocusPoint,
      getRefinePoint: options.getRefinePoint,
      surface: imagerySurface,
      loader: options.imageryLoader ?? options.imageryPorts.loader,
      requestRender: requestWork,
      onDownloadBytes: options.onDownloadBytes,
      onError: (error, url) => options.onLoadError?.(error, url),
      onFeedback: () => {
        syncGpuBudgetNote();
        options.onDetailFeedback?.();
      },
      onCoverageChange: () => {
        for (const record of cache.values()) {
          record.refreshImagery();
          updateRecordSea(record, false);
        }
        syncOceanColors();
        visibilityDirty = true;
        requestWork();
        // The displayed source may have changed: its credit follows.
        options.onDetailFeedback?.();
      },
    });
    if (created.supported || options.imageryPorts.managedAtlas) {
      // Explicit managed admission never silently falls back to hidden native
      // per-tile allocation. Keep its truthful unavailable/retry feedback.
      imageryRuntime = created;
      syncGpuBudgetNote();
      if (settings.has("map.imagery.showPredictions") && settings.get("map.imagery.showPredictions") === true) created.setPredictionVisible(true);
    } else {
      // Report it rather than hide it: the map still draws, but detail is unavailable.
      imageryUnavailableReason = created.getFeedback().reason ?? "Projected imagery is not supported by this renderer.";
      created.dispose();
      if (!hasTileAcquisition) throw new Error(`Raster atlas fallback needs an explicit legacy or async texture acquisition port: ${imageryUnavailableReason}`);
      options.log.warn("[imagery]", imageryUnavailableReason, "Using per-tile imagery.");
    }
  } } catch (error) {
    finishOwnedCleanup([() => imageryRuntime?.dispose(), () => terrain.dispose()], "Raster construction and cleanup failed.", [error]);
    throw error;
  }
  // Detail follows its request, the link and automatic adjustment wherever
  // they change: imagery at once, terrain at the next selection.
  let appliedOffset = requestedOffset;
  function applyDetail(): void {
    const decision = autoDetail.setRoom(autoRoom());
    if (decision) options.onDetailAdjusted?.(decision);
    const offset = imageryOffset();
    if (offset !== appliedOffset) {
      appliedOffset = offset;
      imageryRuntime?.setOffset(offset);
    }
    requestWork();
  }
  applyDetail();

  // Budgets and tuning follow the registry wherever they change.
  let appliedLimits = JSON.stringify(imageryLimitsFrom(settings));
  let appliedTuning = JSON.stringify(imageryTuningFrom(settings));
  const limitIds = new Set<string>(IMAGERY_LIMIT_IDS);
  const tuningIds = new Set<string>(IMAGERY_TUNING_IDS);
  const hydroCache = createRasterOverlayCache(options.scene, () => {
    if (disposed) return;
    overlaysDirty = true;
    drawChanges += 1;
    options.requestRender?.();
  });
  function syncHydroOverlays(): void {
    if (appliedRasterOverlays.length === 0) {
      overlaysDirty = false;
      return;
    }
    const moreWork = hydroCache.syncVisible(
      visibleRecords.map(record => ({
        tile: record.tile,
        plugin: record.hydroPlugin,
        isSea: record.sea,
      })),
      appliedRasterOverlays,
    );
    overlaysDirty = moreWork;
    if (moreWork) {
      drawChanges += 1;
      options.requestRender?.();
    }
  }
  const unsubscribeSettings = settings.subscribe(changed => {
    if (disposed) return;
    const ids = [...changed];
    // A note or a reading changes a parameter's state, not its value: only new values apply.
    const limits = ids.some(id => limitIds.has(id)) ? imageryLimitsFrom(settings) : null;
    const tuning = ids.some(id => tuningIds.has(id)) ? imageryTuningFrom(settings) : null;
    const newLimits = limits !== null && JSON.stringify(limits) !== appliedLimits;
    const newTuning = tuning !== null && JSON.stringify(tuning) !== appliedTuning;
    if (newLimits) { appliedLimits = JSON.stringify(limits); imageryRuntime?.setLimits(limits); }
    if (newTuning) { appliedTuning = JSON.stringify(tuning); imageryRuntime?.setTuning(tuning); }
    // A budget the renderer could not allocate says so where it was changed.
    if ((newLimits || newTuning) && imageryRuntime) syncGpuBudgetNote();
    if (changed.has("map.imagery.showPredictions")) imageryRuntime?.setPredictionVisible(settings.get("map.imagery.showPredictions") === true);
    if (changed.has("map.imagery.anisotropy")) {
      const samples = Math.round(setting("map.imagery.anisotropy"));
      for (const record of cache.values()) if (record.texture) record.texture.anisotropicFilteringLevel = samples;
    }
    if (changed.has("map.terrain.tileSegments")) {
      const segments = Math.round(setting("map.terrain.tileSegments"));
      if (segments !== meshOptions.segments) {
        meshOptions.segments = segments;
        for (const key of cache.keys()) meshRebuildQueue.add(key);
        selectionDirty = true;
      }
    }
    if (changed.has(TERRAIN_HILLSHADE_ID) && hillshadeEnabled() !== appliedHillshade) {
      appliedHillshade = hillshadeEnabled();
      setTerrainHillshadeEnabled(options.scene, appliedHillshade);
      drawChanges += 1;
      options.requestRender?.();
    }
    if (ids.some(id => rasterOverlaySettingSet.has(id))) {
      const nextOverlays = activeRasterOverlays();
      const nextSig = rasterOverlaySignature(nextOverlays);
      if (nextSig !== appliedRasterOverlaySig) {
        appliedRasterOverlays = nextOverlays;
        appliedRasterOverlaySig = nextSig;
        if (appliedRasterOverlays.length > 0) {
          overlaysDirty = true;
        } else {
          overlaysDirty = false;
          hydroCache.clear([...cache.values()].map(record => record.hydroPlugin));
        }
        drawChanges += 1;
        options.requestRender?.();
      }
    }
    if (changed.has("map.ocean") && oceanEnabled() !== appliedOcean) {
      appliedOcean = oceanEnabled();
      for (const record of cache.values()) {
        if (record.terrainGeneration === terrainGeneration) record.reapplyOcean();
        else updateRecordSea(record, false);
      }
      changeImagery(null);
      selectionDirty = true;
      visibilityDirty = true;
    }
    if (
      (changed.has("map.ocean.coastBufferMeters") && coastBufferMeters() !== appliedCoastBuffer)
      || (changed.has("map.ocean.minFetchDepthMeters") && minFetchDepthMeters() !== appliedMinFetchDepth)
    ) {
      appliedCoastBuffer = coastBufferMeters();
      appliedMinFetchDepth = minFetchDepthMeters();
      if (oceanEnabled()) {
        syncSeaUnder(null);
        changeImagery(null);
        selectionDirty = true;
        visibilityDirty = true;
      }
    }
    if (changed.has("map.terrain.coarserElevation") && coarserElevation() !== appliedCoarserElevation) {
      appliedCoarserElevation = coarserElevation();
      terrainGeneration += 1;
      refreshDecodedGrids();
      if (syncSeaUnder(null)) changeImagery(null);
      // The displayed terrain stays until each tile's new elevation arrives.
      // Choosing again asks for the coarser tiles kept above them, whose
      // finer elevation would otherwise keep their children from showing;
      // tiles only in the cache ask again if they are needed.
      for (const key of new Set([...lastDesired.map(entry => entry.key), ...visibleTileKeys])) cache.get(key)?.replaceTerrain(loadDetail, terrainGeneration);
      selectionDirty = true;
    }
    if (ids.some(id => id.startsWith("map.auto.") || id === "renderer.frameRateCap")) autoDetail.setTuning(autoTuning());
    if (ids.some(id => TERRAIN_SELECTION_IDS.has(id))) {
      selectionDirty = true;
      proximityTuning = undefined;
      meshOptions.robustOrbitLOD = isRobustOrbitLOD();
      if (changed.has("map.terrain.robustOrbitLOD")) refreshDecodedGrids();
    }
    if (changed.has("map.terrain.cachedTiles") || changed.has("map.terrain.maxTiles") || changed.has("map.terrain.robustOrbitLOD")) evictionDirty = true;
    if (ids.some(id => TERRAIN_SELECTION_IDS.has(id) || id.startsWith("map.auto.") || id.startsWith("map.detail."))) applyDetail();
    options.requestRender?.();
  });
  const unsubscribeCoastline = options.coastline?.subscribe(() => {
    if (disposed || !oceanEnabled()) return;
    const seaChanged = syncSeaUnder(null, true);
    if (seaChanged) {
      changeImagery(null);
      selectionDirty = true;
      visibilityDirty = true;
    }
    requestWork();
    options.requestRender?.();
  }) ?? (() => {});
  // With projected imagery, terrain levels no longer follow the imagery
  // provider's cap and tile size: `map.terrain.maxLevel` bounds them.
  const zoomLimits = (): ZoomLimits => (imageryRuntime ? { minZoom: 0, maxZoom: Math.round(setting("map.terrain.maxLevel")) } : imagerySource);
  const disposeRecord = (record: RasterTileRecord): void => {
    if (!record.mesh.isDisposed() && record.mesh.isEnabled()) drawChanges += 1;
    decodedGridsChanged(surfaceSampler.setDecodedGrid(record.key, null));
    // The material and mesh are disposed with the tile, so the detached
    // patch's dirty mark would walk every mesh in the scene for nothing.
    record.material.blockDirtyMechanism = true;
    finishOwnedCleanup([() => imageryRuntime?.detachPatch(record.key), () => disposeTile(record)], "Raster patch cleanup failed.");
  };

  function getMetrics(): RasterTileMetrics {
    let visibleTiles = 0;
    for (const record of visibleRecords) {
      if (record.mesh.isEnabled() && record.loaded && !record.failed) visibleTiles += 1;
    }
    return { visibleTiles, activeTiles: cache.size };
  }

  function getVisibleSurfaceCounts(): { sea: number; land: number } {
    let sea = 0;
    let land = 0;
    for (const record of visibleRecords) {
      if (record.mesh.isEnabled() && record.loaded && !record.failed) {
        if (record.sea) sea += 1;
        else land += 1;
      }
    }
    return { sea, land };
  }

  function hasVisibleCoverageAt(latDeg: number, lonDeg: number): boolean {
    if (!Number.isFinite(latDeg) || !Number.isFinite(lonDeg)) return false;
    if (Math.abs(latDeg) > WEB_MERCATOR_MAX_LAT_DEG) return false;
    if (visibleLevels.length === 0) return false;
    const z = Math.min(visibleLevels[0], 26);
    const n = 2 ** z;
    const at = lonLatToMercator(lonDeg, latDeg);
    const x = ((Math.floor(at.x * n) % n) + n) % n;
    const y = Math.max(0, Math.min(n - 1, Math.floor(at.y * n)));
    const record = coveringVisibleRecord({ z, x, y });
    return Boolean(record && record.mesh.isEnabled() && record.loaded && !record.failed && !record.elevationOnly);
  }

  function beginLoad(): void {
    loadingCount += 1;
    if (!loadCycleActive) {
      loadCycleActive = true;
      options.onLoadStart?.();
    }
    options.onSurfaceChange?.("loading");
  }

  function emitLoadEndIfIdle(): void {
    if (!loadCycleActive || loadingCount !== 0) return;
    loadCycleActive = false;
    const metrics = getMetrics();
    options.onLoadEnd?.(metrics.visibleTiles, metrics.activeTiles);
  }

  // Failed loads are requested again through tile selection, which otherwise
  // runs only when the camera moves. Terrain preparation holds it still.
  let nextRetryAt = Infinity;
  let scheduledRetryAt = Infinity;
  let retryTimer: (() => void) | undefined;
  let selectionTimer: (() => void) | undefined;
  function clearSelectionTimer(): void {
    const stop = selectionTimer;
    selectionTimer = undefined;
    stop?.();
  }
  function clearRetryTimer(): void {
    const stop = retryTimer;
    retryTimer = undefined;
    scheduledRetryAt = Infinity;
    stop?.();
  }
  function scheduleSelectionReselect(at: number): void {
    if (disposed || suspended || selectionTimer) return;
    selectionTimer = options.after(() => {
      selectionTimer = undefined;
      if (!disposed && !suspended) requestWork();
    }, Math.max(0, at - options.nowMs()));
  }
  function scheduleRetry(at: number): void {
    if (disposed) return;
    if (at < nextRetryAt) nextRetryAt = at;
    if (suspended) return;
    if (retryTimer && at >= scheduledRetryAt) return;
    clearRetryTimer();
    scheduledRetryAt = at;
    retryTimer = options.after(() => {
      retryTimer = undefined;
      scheduledRetryAt = Infinity;
      if (!disposed && !suspended) requestWork();
    }, Math.max(0, at - options.nowMs()));
  }

  function finishLoad(record: RasterTileRecord): void {
    if (disposed || record.settled) return;
    record.settled = true;
    evictionDirty = true;
    loadingCount = Math.max(0, loadingCount - 1);
    if (record.failed) {
      // Drop failed tiles from the cache so we can retry on next request.
      const wasTrusted = isTrustedOceanGrid(record);
      cache.delete(record.key);
      let invalidated = false;
      if (visibleTileKeys.delete(record.key)) {
        coverageRecordsDirty = true;
        revision += 1;
        changeImagery([record.tile]);
        invalidated = true;
        visibleRecords = visibleRecords.filter(visible => visible !== record);
        surfaceSampler.setCoverage(visibleRecords);
      }
      if (wasTrusted && syncSeaUnder(record.tile) && !invalidated) changeImagery([record.tile]);
      const failures = (imageryFailures.get(record.key) ?? 0) + 1;
      imageryFailures.set(record.key, failures);
      const retryAt = options.nowMs() + retryDelayMs(failures, meshOptions.retryDelay?.());
      retryAfter.set(record.key, retryAt);
      scheduleRetry(retryAt);
      lastUsedTick.delete(record.key);
      disposeRecord(record);
    } else {
      imageryFailures.delete(record.key);
    }
    // Adopt loaded coverage at the next update, before simulation and rendering.
    visibilityDirty = true;
    requestWork();
    emitLoadEndIfIdle();
    options.onSurfaceChange?.("loading");
  }

  function ensureCached(tile: TileCoord, leaf?: TerrainLeaf): void {
    const key = tileKey(tile);
    const elevationOnly = Boolean(isRobustOrbitLOD() && leaf?.inProximity && leaf.inFrustum === false);
    const inCore = Boolean(leaf?.inCore);
    const priority = Math.round(leaf?.errorPx ?? 0) + (inCore ? 1_000_000 : 0);
    const existing = cache.get(key);
    if (existing) {
      const becameCore = inCore && !existing.inCore;
      if (existing.settled && existing.elevationOnly && !elevationOnly && !existing.imageryReady) {
        existing.settled = false;
        beginLoad();
      }
      existing.setSelection(elevationOnly, inCore, priority);
      if (becameCore && existing.terrainPending && existing.terrainGeneration === terrainGeneration) {
        // Promote a center already waiting from an earlier non-core selection.
        void terrain.load(elevationTile(tile), true, existing.terrainInterest).catch(() => {});
      }
      if (existing.terrainGeneration !== terrainGeneration) existing.replaceTerrain(loadProgressive, terrainGeneration);
      else if (existing.terrainRetryAt !== Infinity) {
        // The coarse surface stays displayed; only the failed detail is requested.
        if (options.nowMs() >= existing.terrainRetryAt) existing.replaceTerrain(loadDetail, terrainGeneration);
        else scheduleRetry(existing.terrainRetryAt);
      }
      if (existing.imageryRetryAt !== Infinity) {
        if (options.nowMs() >= existing.imageryRetryAt) existing.refreshImagery();
        else scheduleRetry(existing.imageryRetryAt);
      }
      return;
    }
    const retryAt = retryAfter.get(key) ?? 0;
    if (options.nowMs() < retryAt) {
      scheduleRetry(retryAt);
      return;
    }
    beginLoad();
    const record = createTileRecord(meshOptions, imagerySource, tile, finishLoad, loadProgressive, changed => {
      const seaChanged = syncSeaUnder(changed.tile);
      if (visibleTileKeys.has(changed.key) || seaChanged) changeImagery([changed.tile]);
      geometryDirty = true;
      dirtyGeometryKeys.add(changed.key);
      visibilityDirty = true;
      heightsArrived = true;
      requestWork();
      options.onSurfaceChange?.("loading");
    }, scheduleRetry, imageryRuntime, work, meshWorkers, checkPageParity, { elevationOnly, inCore, priority }, decodedGridArrived, terrainGeneration, { enabled: oceanEnabled, flattenGrid: flattenOceanGrid, updateSea: updateRecordSea });
    cache.set(key, record);
    if (visibleTileKeys.has(key)) coverageRecordsDirty = true;
    evictionDirty = true;
  }

  /** The elevation tile a terrain tile takes its heights from: its own, or its ancestor `map.terrain.coarserElevation` levels up. */
  function elevationTile(tile: TileCoord): TileCoord {
    const levels = Math.min(tile.z, coarserElevation());
    if (!levels) return tile;
    return { z: tile.z - levels, x: Math.floor(tile.x / 2 ** levels), y: Math.floor(tile.y / 2 ** levels) };
  }

  function loadDetail(tile: TileCoord, _progress: (grid: TerrainGrid) => void, interest: TerrainInterest, prioritize: boolean): Promise<TerrainGrid> {
    return terrain.loadPatch(elevationTile(tile), interest, prioritize);
  }

  function loadProgressive(tile: TileCoord, progress: (grid: TerrainGrid) => void, interest: TerrainInterest, prioritize: boolean): Promise<TerrainGrid> {
    const requested = elevationTile(tile);
    const coarseZoom = Math.max(0, Math.min(requested.z, requested.z - 4));
    const scale = 2 ** (requested.z - coarseZoom);
    const coarse = { z: coarseZoom, x: Math.floor(requested.x / scale), y: Math.floor(requested.y / scale) };
    const loader = terrain;
    // The coarse patch is wanted only until this tile's own elevation arrives.
    const coarseInterest = createTerrainInterest();
    interest.onRelease(() => coarseInterest.release());
    // Another tile may already wait for these, from earlier in the queue than this one would ask.
    loader.holdPatch?.(requested, interest);
    if (coarseZoom < requested.z) loader.holdPatch?.(coarse, coarseInterest);
    // The tile's own elevation starts at once. The coarse patch is only a stand-in, shown if it arrives first.
    const detail = loader.loadPatch(requested, interest, prioritize);
    if (coarseZoom < requested.z) {
      void (async () => {
        try {
          const shown = await Promise.race([loader.loadPatch(coarse, coarseInterest, prioritize), ...loader.whenLoaded ? [loader.whenLoaded(requested, coarseInterest).then(() => null)] : []]);
          if (shown) progress(shown);
        } catch { /* Retain the current displayed surface. */ }
        coarseInterest.release();
      })();
    }
    return detail;
  }

  function touchAncestors(tile: TileCoord, baseZoom: number): void {
    let z = tile.z;
    let x = tile.x;
    let y = tile.y;
    while (z >= baseZoom) {
      const key = `${z}/${x}/${y}`;
      if (cache.has(key)) lastUsedTick.set(key, tick);
      if (z === baseZoom) break;
      z -= 1;
      x >>= 1;
      y >>= 1;
    }
  }

  function isLoadedTile(key: string): boolean {
    const record = cache.get(key);
    return Boolean(record && record.loaded && !record.failed);
  }

  function buildDisplayKeys(
    tile: TileCoord,
    leafKeys: ReadonlySet<string>,
    internalKeys: ReadonlySet<string>,
  ): DisplayBuildResult {
    const key = tileKey(tile);
    const loaded = isLoadedTile(key);
    if (!internalKeys.has(key)) {
      if (isRobustOrbitLOD() && leafKeys.has(key)) {
        const rec = cache.get(key);
        const outOfFrustum = frustumPlanes && rec ? !rec.mesh.isInFrustum(frustumPlanes) : !neededLeafKeys.has(key);
        if (outOfFrustum) {
          return { covered: true, keys: [key] };
        }
      }
      return leafKeys.has(key) && loaded ? { covered: true, keys: [key] } : { covered: false, keys: [] };
    }

    const childZ = tile.z + 1;
    const childX = tile.x * 2;
    const childY = tile.y * 2;
    const children = [
      buildDisplayKeys({ z: childZ, x: childX, y: childY }, leafKeys, internalKeys),
      buildDisplayKeys({ z: childZ, x: childX + 1, y: childY }, leafKeys, internalKeys),
      buildDisplayKeys({ z: childZ, x: childX, y: childY + 1 }, leafKeys, internalKeys),
      buildDisplayKeys({ z: childZ, x: childX + 1, y: childY + 1 }, leafKeys, internalKeys),
    ];
    const childKeys = children.flatMap((child) => child.keys);
    if (children.every((child) => child.covered)) {
      const quality = cache.get(key)?.mesh.metadata.terrainZoom ?? -1;
      if (isRobustOrbitLOD()) {
        const inFrustumKeys = childKeys.filter(child => neededLeafKeys.has(child));
        const hasReadyChild = inFrustumKeys.length > 0
          ? inFrustumKeys.some(child => (cache.get(child)?.mesh.metadata.terrainZoom ?? -1) >= quality)
          : childKeys.every(child => (cache.get(child)?.mesh.metadata.terrainZoom ?? -1) >= quality);
        const inFrustumZeroLeak = quality > 0 && inFrustumKeys.some(child => (cache.get(child)?.mesh.metadata.terrainZoom ?? -1) === 0);
        if (!loaded || (hasReadyChild && !inFrustumZeroLeak) || (childKeys.some(child => visibleTileKeys.has(child)) && !inFrustumZeroLeak)) {
          return { covered: true, keys: childKeys };
        }
      } else {
        if (!loaded || childKeys.every(child => cache.get(child)!.mesh.metadata.terrainZoom >= quality)
          || childKeys.some(child => visibleTileKeys.has(child))) {
          return { covered: true, keys: childKeys };
        }
      }
    }
    return loaded ? { covered: true, keys: [key] } : { covered: false, keys: childKeys };
  }

  function recomputeVisibility(): void {
    visibilityDirty = false;
    frustumPlanes = isRobustOrbitLOD() && options.scene.activeCamera
      ? Frustum.GetPlanes(options.scene.activeCamera.getTransformationMatrix())
      : null;
    const leafKeys = targetLeafKeys, internalKeys = targetInternalKeys, baseZoom = targetBaseZoom;
    const representatives = new Set<string>();
    if (baseZoom !== null) {
      const rootCount = 2 ** baseZoom;
      for (let y = 0; y < rootCount; y += 1) {
        for (let x = 0; x < rootCount; x += 1) {
          for (const key of buildDisplayKeys({ z: baseZoom, x, y }, leafKeys, internalKeys).keys) {
            representatives.add(key);
          }
        }
      }
    }
    const oldVisible = visibleTileKeys;
    const changed = oldVisible.size !== representatives.size || [...representatives].some(key => !oldVisible.has(key));
    const ownersChanged = coverageRecordsDirty;
    coverageRecordsDirty = false;
    if (changed || ownersChanged) {
      const previousOwners = ownersChanged ? new Set(visibleRecords) : null;
      // Heights may differ only where a tile came, went or changed owner.
      const touched: Array<TileCoord | null> = [];
      for (const key of representatives) if (!oldVisible.has(key) || (previousOwners && !previousOwners.has(cache.get(key)!))) {
        dirtyGeometryKeys.add(key);
        touched.push(keyTile(key));
      }
      for (const key of oldVisible) if (!representatives.has(key)) touched.push(keyTile(key));
      geometryDirty = true;
      // Visibility itself changes queried coverage, including removal of the
      // final patch when there is no geometry left for commitTerrain to write.
      revision += 1;
      changeImagery(touched.every(tile => tile !== null) ? touched as TileCoord[] : null);
    }
    if (changed || ownersChanged) {
      visibleTileKeys = representatives;
      visibleRecords = [];
      const levels = new Set<number>();
      for (const key of representatives) {
        const record = cache.get(key);
        if (!record) continue;
        visibleRecords.push(record);
        levels.add(record.tile.z);
      }
      visibleLevels = [...levels].sort((a, b) => b - a);
      evictionDirty = true;
      if (appliedRasterOverlays.length > 0) overlaysDirty = true;
    }
    for (const [key, record] of cache) {
      const visible = representatives.has(key) && record.loaded && !record.failed && !record.elevationOnly;
      if (visible === record.mesh.isEnabled()) {
        if (visible) lastUsedTick.set(key, tick);
        continue;
      }
      if (visible) options.onDebugEvent?.("tile-visible", { key });
      record.mesh.setEnabled(visible);
      drawChanges += 1;
      imageryRuntime?.setPatchVisible(key, visible);
      if (visible) lastUsedTick.set(key, tick);
    }
    if (changed || ownersChanged) surfaceSampler.setCoverage(visibleRecords);
  }

  /**
   * Tiles that left the selection before their elevation arrived are dropped,
   * and with them the downloads they still wait for that no other tile wants.
   * Kept, they would download ahead of the tiles the view needs, since the
   * queue is first in, first out, and hold the load cycle open until then.
   */
  function dropUnneeded(): void {
    for (const [key, record] of cache) {
      if (record.settled || neededKeys.has(key) || visibleTileKeys.has(key)) continue;
      const wasTrusted = isTrustedOceanGrid(record);
      cache.delete(key);
      lastUsedTick.delete(key);
      record.settled = true;
      loadingCount = Math.max(0, loadingCount - 1);
      disposeRecord(record);
      if (wasTrusted && syncSeaUnder(record.tile)) changeImagery([record.tile]);
    }
  }

  function evictIfNeeded(): void {
    if (!evictionDirty) return;
    evictionDirty = false;
    // Required/displayed tiles and their ancestors are protected below. Do
    // not silently enlarge the budget for unrelated historical tiles.
    const maxCachedTiles = Math.round(setting("map.terrain.cachedTiles"));
    if (cache.size <= maxCachedTiles) return;
    const candidates: Array<{ key: string; tick: number }> = [];
    for (const [key, record] of cache) {
      // Never evict what the current selection needs: its tiles and their
      // parents. The budget is for tiles that have left it. A parent evicted
      // here would be created and loaded again by the next selection, and that
      // one caused by its arrival, without end while the view stays still.
      if (neededKeys.has(key)) continue;
      if (visibleTileKeys.has(key)) continue;
      if (!record.settled) continue;       // don't evict in-flight loads
      candidates.push({ key, tick: lastUsedTick.get(key) ?? 0 });
    }
    candidates.sort((a, b) => a.tick - b.tick);
    let toEvict = cache.size - maxCachedTiles;
    for (const { key } of candidates) {
      if (toEvict <= 0) break;
      const record = cache.get(key);
      if (!record) continue;
      const wasTrusted = isTrustedOceanGrid(record);
      cache.delete(key);
      lastUsedTick.delete(key);
      disposeRecord(record);
      if (wasTrusted && syncSeaUnder(record.tile)) changeImagery([record.tile]);
      toEvict -= 1;
    }
  }

  /** The focus region as terrain measures it: from the camera's distance to the point. */
  function terrainFocus(view: ImageryView | null): TerrainFocus | null {
    const request = options.getFocus?.();
    if (!request || !view) return null;
    const { position } = request;
    return {
      mode: request.mode,
      position: { ...position },
      radiusMeters: request.radiusMeters,
      minDistanceMeters: Math.hypot(view.camera.x - position.x, view.camera.y - position.y, view.camera.z - position.z),
      horizonCull: request.horizonCull,
    };
  }

  /** The point terrain the camera sees is measured from: no nearer than the camera is to it. */
  function terrainRefine(view: ImageryView | null): TerrainRefinePoint | null {
    const position = options.getRefinePoint?.();
    if (!position || !view) return null;
    return { position: { ...position }, minDistanceMeters: Math.hypot(view.camera.x - position.x, view.camera.y - position.y, view.camera.z - position.z) };
  }

  /** Track physical anchor motion on every update, independently of selection throttling. */
  function terrainProximity(view: ImageryView | null, focus: TerrainFocus | null, refine: TerrainRefinePoint | null, now: number): TerrainProximityConfig | undefined {
    if (!isRobustOrbitLOD() || !view) { previousEye = null; previousFocus = null; computedProximity = undefined; return; }
    const focusPosition = options.getProximityFocusPoint?.() ?? refine?.position ?? focus?.position ?? view.camera;
    if (proximityTuning && proximityStationary && previousEye && previousFocus
      && previousEye.position.x === view.camera.x && previousEye.position.y === view.camera.y && previousEye.position.z === view.camera.z
      && previousFocus.position.x === focusPosition.x && previousFocus.position.y === focusPosition.y && previousFocus.position.z === focusPosition.z) {
      previousEye.at = now; previousFocus.at = now;
      return computedProximity;
    }
    if (!proximityTuning) {
      const value = (id: string, fallback: number): number => {
        const result = setting(`map.terrain.${id}`);
        return Number.isFinite(result) ? result : fallback;
      };
      proximityLookahead = value("proximityLookaheadSeconds", 1.5);
      proximityAnchor = settings.get("map.terrain.proximityAnchor");
      const blend = settings.get("map.terrain.proximityBlendMode");
      proximityTuning = {
        coreMeters: value("proximityCoreMeters", TERRAIN_PROXIMITY_DEFAULTS.coreMeters),
        radiusMeters: value("proximityRadiusMeters", TERRAIN_PROXIMITY_DEFAULTS.radiusMeters),
        heightMeters: value("proximityHeightMeters", TERRAIN_PROXIMITY_DEFAULTS.heightMeters),
        falloffExponent: value("proximityFalloffExponent", TERRAIN_PROXIMITY_DEFAULTS.falloffExponent),
        proximityWeight: value("proximityWeight", TERRAIN_PROXIMITY_DEFAULTS.proximityWeight),
        losWeight: value("losWeight", TERRAIN_PROXIMITY_DEFAULTS.losWeight),
        losGazeExponent: value("losGazeExponent", TERRAIN_PROXIMITY_DEFAULTS.losGazeExponent),
        losPeripheralFloor: value("losPeripheralFloor", TERRAIN_PROXIMITY_DEFAULTS.losPeripheralFloor),
        blendMode: blend === "power-norm" || blend === "weighted-sum" ? blend : "max",
        blendPower: value("proximityBlendPower", TERRAIN_PROXIMITY_DEFAULTS.blendPower),
        minProximityZoom: value("minProximityZoom", TERRAIN_PROXIMITY_DEFAULTS.minProximityZoom),
      };
    }
    const lookahead = proximityLookahead;
    const eye = projectAnchor(view.camera, previousEye, now, lookahead);
    const focused = projectAnchor(focusPosition, previousFocus, now, lookahead);
    previousEye = { position: eye.start, at: now };
    previousFocus = { position: focused.start, at: now };
    const anchor = proximityAnchor;
    proximityStationary = eye.start.x === eye.end.x && eye.start.y === eye.end.y && eye.start.z === eye.end.z
      && focused.start.x === focused.end.x && focused.start.y === focused.end.y && focused.start.z === focused.end.z;
    return computedProximity = {
      ...proximityTuning,
      ...(anchor === "focus" ? focused : eye),
      ...(anchor === "eye" || anchor === "focus" ? {} : { secondary: focused }),
    };
  }

  function proximityChanged(a: TerrainProximityConfig | undefined, b: TerrainProximityConfig | undefined): boolean {
    if (a === b) return false;
    if (!a || !b) return a !== b;
    const moved = (x: { x: number; y: number; z: number }, y: { x: number; y: number; z: number }) => Math.hypot(x.x - y.x, x.y - y.y, x.z - y.z) > 0.5;
    if (moved(a.start, b.start) || moved(a.end, b.end)) return true;
    if (!a.secondary || !b.secondary) return a.secondary !== b.secondary;
    return moved(a.secondary.start, b.secondary.start) || moved(a.secondary.end, b.secondary.end);
  }

  /** A change in the refine point worth a new selection: it moved, or the camera's distance to it changed. */
  function refineChanged(a: TerrainRefinePoint | null, b: TerrainRefinePoint | null): boolean {
    if (!a || !b) return a !== b;
    const moved = Math.hypot(a.position.x - b.position.x, a.position.y - b.position.y, a.position.z - b.position.z);
    return moved > 0.5 || Math.abs(a.minDistanceMeters - b.minDistanceMeters) > 0.02 * Math.max(1, a.minDistanceMeters);
  }

  /** A change in the focus region worth a new selection: the point moved, or what it asks for changed. */
  function focusChanged(a: TerrainFocus | null, b: TerrainFocus | null): boolean {
    if (!a || !b) return a !== b;
    const moved = Math.hypot(a.position.x - b.position.x, a.position.y - b.position.y, a.position.z - b.position.z);
    const nearer = Math.abs(a.minDistanceMeters - b.minDistanceMeters) > 0.02 * Math.max(1, a.minDistanceMeters);
    return a.mode !== b.mode || moved > 0.5 || nearer || a.radiusMeters !== b.radiusMeters || a.horizonCull !== b.horizonCull;
  }

  function commitTerrain(): void {
    if (!geometryDirty || dirtyGeometryKeys.size === 0) return;
    const changed: RasterTileRecord[] = [];
    for (const key of dirtyGeometryKeys) if (visibleTileKeys.has(key)) {
      const record = cache.get(key);
      if (record) changed.push(record);
    }
    if (changed.length === 0) return;
    const failures: unknown[] = [];
    // Each mesh is uploaded once, with its seams, rather than its target first.
    const staged: StagedTerrainPositions = new Map();
    try {
      for (const record of changed) {
        stageTerrainPositions(staged, record.mesh, record.target, capture?.counters);
        record.mesh.metadata.terrainZoom = record.targetTerrainZoom;
      }
      // A replacement is a discrete commit. Stitch the committed tiles and the
      // visible neighbors that read them. Unrelated tiles keep their last upload.
      const dirtyKeys = new Set(changed.map(record => record.key));
      stitchTerrainEdges(patchesForGeometryCommit(visibleRecords, dirtyKeys), capture?.counters, staged);
      uploadStagedTerrainPositions(staged, capture?.counters);
      for (const record of changed) dirtyGeometryKeys.delete(record.key);
      geometryDirty = false;
    } catch (error) {
      failures.push(error);
      // What was staged before the failure still reaches the meshes, as it did
      // when every write went straight to them.
      try { uploadStagedTerrainPositions(staged, capture?.counters); } catch (uploadError) { failures.push(uploadError); }
    }
    // A throwing upload/seam operation may have changed some CPU triangles.
    // Invalidate retained evidence even then; keep dirty work for a later retry.
    revision += 1;
    finishOwnedCleanup([() => options.onSurfaceChange?.("geometry")], "Terrain commit and observation failed.", failures);
  }

  /** Prepare hidden replacements before committed quality can admit them.
   * Hidden buffers do not belong to the displayed/query surface. A failed
   * preparation leaves its old quality and usable visible ancestor in place.
   */
  function prepareHiddenTerrain(): void {
    if (dirtyGeometryKeys.size === 0) return;
    const started = options.nowMs();
    let prepared = false;
    for (const key of dirtyGeometryKeys) {
      const record = cache.get(key);
      if (visibleTileKeys.has(key) && !record?.elevationOnly) continue;
      if (!record || record.mesh.isDisposed()) { dirtyGeometryKeys.delete(key); continue; }
      if (!record.loaded || record.failed) continue;
      updateTerrainPositions(record.mesh, record.target);
      record.mesh.metadata.terrainZoom = record.targetTerrainZoom;
      if (capture) capture.counters.geometryWrites++;
      dirtyGeometryKeys.delete(key);
      prepared = true;
      if (options.nowMs() - started >= options.meshRebuildCpuMs()) break;
    }
    if (prepared) visibilityDirty = true;
    geometryDirty = dirtyGeometryKeys.size > 0;
    for (const key of dirtyGeometryKeys) {
      const record = cache.get(key);
      if ((!visibleTileKeys.has(key) || record?.elevationOnly) && record?.loaded && !record.failed) {
        requestWork();
        break;
      }
    }
  }

  /**
   * Changing quality replaces a few cached meshes at a time. It never rebuilds
   * the whole globe in one simulation frame, and it retains the elevation grid
   * so collision and rendering keep describing the same surface.
   */
  function processMeshRebuilds(): void {
    if (meshRebuildQueue.size === 0) return;
    const started = options.nowMs();
    let rebuilt = false;
    for (const key of meshRebuildQueue) {
      meshRebuildQueue.delete(key);
      const record = cache.get(key);
      if (!record || record.mesh.isDisposed()) continue;
      const oldMesh = record.mesh;
      const replacement = createTerrainMesh(meshOptions, record.tile, record.grid);
      replacement.material = record.material;
      replacement.setEnabled(oldMesh.isEnabled());
      record.mesh = replacement;
      record.target = meshPositions(replacement);
      record.targetTerrainZoom = replacement.metadata.terrainZoom ?? -1;
      record.heightBounds = replacement.metadata.heightBounds;
      if (visibleTileKeys.has(key)) changeImagery([record.tile]);
      if (oldMesh.isEnabled()) {
        revision += 1;
        surfaceSampler.setCoverage([...visibleTileKeys].map(key => cache.get(key)!).filter(Boolean));
      }
      dirtyGeometryKeys.add(key);
      geometryDirty = true;
      rebuilt = true;
      retiredMeshes.add(oldMesh);
      try { oldMesh.setEnabled(false); oldMesh.dispose(); retiredMeshes.delete(oldMesh); }
      catch (error) { finishOwnedCleanup([() => options.onSurfaceChange?.("geometry")], "Mesh replacement and observation failed.", [error]); }
      // Cap preparation work so an explicit quality change cannot make the
      // flight hitch in the way the LOD system is meant to prevent.
      if (options.nowMs() - started >= options.meshRebuildCpuMs()) break;
    }
    if (rebuilt) {
      surfaceSampler.setCoverage([...visibleTileKeys].map(key => cache.get(key)!).filter(Boolean));
    }
    if (meshRebuildQueue.size > 0) requestWork();
  }

  function selectTiles(view: ImageryView | null, focus: TerrainFocus | null, refine: TerrainRefinePoint | null, proximity: TerrainProximityConfig | undefined): void {
    clearSelectionTimer();
    selectionDirty = false;
    selectedSinceDrop = true;
    heightsArrived = false;
    selectedView = view;
    selectedRegions = regionDemandKey(regionDemands);
    selectedFocus = focus;
    selectedRefine = refine;
    selectedProximity = proximity;
    selectedAt = options.nowMs();
    selectedTarget = terrainTarget();
    tick += 1;

    const limits = zoomLimits();
    const previous = selection;
    selection = selectTerrain({
      view,
      focus,
      refineFrom: refine,
      targetPx: selectedTarget,
      errorPerSpacing: setting("map.terrain.errorPerSpacing"),
      segments: meshOptions.segments ?? DEFAULT_TILE_SEGMENTS,
      minLevel: limits.minZoom ?? 0,
      maxLevel: limits.maxZoom ?? 18,
      maxTiles: Math.round(setting("map.terrain.maxTiles")),
      hysteresis: { refineAbove: setting("map.terrain.refineAbove"), coarsenBelow: setting("map.terrain.coarsenBelow") },
      previous: previous && { split: previous.split, leaves: new Set(previous.leaves.map(leaf => leaf.key)) },
      robustOrbitLOD: isRobustOrbitLOD(),
      proximity,
      regionRequirement: (tile, heights) => {
        let level = -1, priority = Infinity;
        for (const demand of regionDemands) {
          const rank = terrainRegionTilePriority(demand, tile, heights);
          const support = terrainRegionSupportTilePriority(demand, tile, heights);
          if (rank === null && support === null) continue;
          const supportZoom = demand.region.ground?.rasterZoom ?? demand.minimum.rasterZoom;
          level = Math.max(level, rank === null ? supportZoom
            : support === null ? demand.final.rasterZoom
              : Math.max(demand.final.rasterZoom, supportZoom));
          priority = Math.min(priority, rank ?? support!);
        }
        return level < 0 ? null : { level, priority };
      },
      boundsFor: tile => {
        const bounds = knownHeightBounds(tile);
        return bounds ? { min: bounds.min - 50, max: bounds.max + 50 } : { min: -500, max: 9000 };
      },
      flatFor: knownFlat,
    });
    neededLeafKeys = new Set(selection.leaves.filter(leaf => leaf.inFrustum ?? leaf.needed).map(leaf => leaf.key));
    const baseZoom = selection.rootLevel;
    // Nearest needed first, so a flight does not wait behind distant tiles.
    lastDesired = selection.leaves.map(leaf => ({ tile: leaf.tile, key: leaf.key, baseZoom, leaf }));

    // Queue loads for any desired tile not yet cached; touch ancestors so
    // already-loaded coarser tiles survive LRU while we wait for detail.
    // Real coarse parents are useful immediately while finer leaves stream.
    const parents = new Map<string, TileCoord>();
    for (const entry of lastDesired) {
      let { z, x, y } = entry.tile;
      while (z > entry.baseZoom) {
        z--; x = Math.floor(x / 2); y = Math.floor(y / 2);
        parents.set(`${z}/${x}/${y}`, { z, x, y });
      }
    }
    targetLeafKeys = new Set(lastDesired.map(entry => entry.key));
    targetInternalKeys = new Set(parents.keys());
    for (const key of targetLeafKeys) targetInternalKeys.delete(key);
    targetBaseZoom = lastDesired.length ? baseZoom : null;
    // Preserve the focus-first ordering above. Enqueuing every ancestor
    // first makes cold-cache flight preparation download the globe before
    // the terrain under the aircraft can become ready.
    for (const entry of lastDesired) {
      ensureCached(entry.tile, entry.leaf);
      touchAncestors(entry.tile, baseZoom);
    }
    for (const tile of [...parents.values()].sort((a, b) => a.z - b.z)) ensureCached(tile);
    neededKeys = new Set([...lastDesired.map(entry => entry.key), ...parents.keys()]);
    evictionDirty = true;

    visibilityDirty = true;
  }

  function captureResources(now: number): void {
    if (!capture?.needsResources(now)) return;
    let cachedTriangles = 0, adoptedTriangles = 0, meshBytes = 0, textureBytes = 0;
    const grids: TerrainGrid[] = [], seen = new Set<TerrainGrid>(), buffers = new Set<ArrayBufferLike>();
    for (const record of cache.values()) {
      if (record.grid) grids.push(record.grid);
      if (record.rawGrid) grids.push(record.rawGrid);
      if (record.decodedGrid) grids.push(record.decodedGrid);
      if (record.rawDecodedGrid) grids.push(record.rawDecodedGrid);
      const triangles = record.mesh.getTotalIndices() / 3;
      cachedTriangles += triangles;
      if (visibleTileKeys.has(record.key)) adoptedTriangles += triangles;
      // Conservative CPU + GPU estimate for position/normal/UV/index storage and
      // retained target/morph arrays. Decoder/driver allocations are unavailable.
      meshBytes += record.mesh.getTotalVertices() * 8 * 12 + triangles * 3 * 12 + record.target.byteLength;
      if (record.texture) {
        const size = record.texture.getSize();
        textureBytes += size.width * size.height * 4 * 4 / 3;
      }
    }
    textureBytes += imageryRuntime?.getDiagnostics().atlas?.estimatedGpuBytes ?? 0;
    for (let grid = grids.pop(); grid; grid = grids.pop()) {
      if (seen.has(grid)) continue;
      seen.add(grid); buffers.add(grid.heights.buffer);
      grids.push(...grid.neighbors ?? []);
    }
    const retainedDemBytes = [...buffers].reduce((sum, buffer) => sum + buffer.byteLength, 0);
    const dem = terrain.getMetrics();
    capture.recordResources({ adoptedTiles: visibleTileKeys.size, cachedTiles: cache.size, adoptedTriangles,
      cachedTriangles, meshBytes, textureBytes, decodedDemBytes: dem.decodedBytes, retainedDemBytes, pendingTiles: loadingCount,
      activeDemRequests: dem.active, queuedDemRequests: dem.queued,
      ...(dem.encodedBytes === undefined ? {} : { encodedDemBytes: dem.encodedBytes }),
      ...(dem.reused === undefined ? {} : { reusedDemGrids: dem.reused }),
      ...(dem.decodedDemTiles === undefined ? {} : { decodedDemTiles: dem.decodedDemTiles }),
      ...(dem.redecodedDemTiles === undefined ? {} : { redecodedDemTiles: dem.redecodedDemTiles }) }, now);
  }

  return {
    get source(): RasterBaseMapSource { return imagerySource; },
    getRegionCoverage(demand, tier, outline) {
      const result: TerrainRegionCoverage = { readyTiles: 0, totalTiles: 0, pendingTiles: 0, unavailable: false };
      // The finest elevation shown here: tiles stop at the finest terrain level,
      // a tile's heights come `coarserElevation` levels up, and the source's
      // last level serves every finer one. A target beyond them is not waited for.
      const level = Math.min(demand[tier].rasterZoom, zoomLimits().maxZoom ?? 18);
      const required = Math.min(Math.max(0, level - Math.max(0, Math.round(setting("map.terrain.coarserElevation")))), resolveTerrainSource(terrainSource).maxZoom);
      if (!selection || selectedRegions !== regionDemandKey(options.getTerrainRegions?.() ?? [])) {
        result.totalTiles = result.pendingTiles = 1; return result;
      }
      for (const leaf of selection.leaves) {
        const bounds = knownHeightBounds(leaf.tile) ?? { min: -500, max: 9000 };
        if (terrainRegionTilePriority(demand, leaf.tile, bounds) === null) continue;
        result.totalTiles++;
        let { z, x, y } = leaf.tile;
        let ready = false;
        while (z >= selection.rootLevel) {
          const key = `${z}/${x}/${y}`, record = cache.get(key);
          if (record && visibleTileKeys.has(key) && record.loaded && !record.failed
            && record.appliedTerrainGeneration === terrainGeneration && !dirtyGeometryKeys.has(key)
            && (record.mesh.metadata.terrainZoom ?? -1) >= required) { ready = true; break; }
          z--; x = Math.floor(x / 2); y = Math.floor(y / 2);
        }
        if (ready) result.readyTiles++;
        else { result.pendingTiles++; outline?.(terrainRegionCellCorners(leaf.tile, bounds)); }
      }
      return result;
    },
    getSupportCoverage(demand) {
      const result: TerrainRegionCoverage = { readyTiles: 0, totalTiles: 0, pendingTiles: 0, unavailable: false };
      const level = Math.min((demand.region.ground ?? demand.minimum).rasterZoom, zoomLimits().maxZoom ?? 18);
      const required = Math.min(Math.max(0, level - Math.max(0, Math.round(setting("map.terrain.coarserElevation")))), resolveTerrainSource(terrainSource).maxZoom);
      if (!selection || selectedRegions !== regionDemandKey(options.getTerrainRegions?.() ?? [])) {
        result.totalTiles = result.pendingTiles = 1; return result;
      }
      const supportDemand = { ...demand, bounds: demand.supportBounds };
      for (const leaf of selection.leaves) {
        const bounds = knownHeightBounds(leaf.tile) ?? { min: -500, max: 9000 };
        if (terrainRegionTilePriority(supportDemand, leaf.tile, bounds) === null) continue;
        result.totalTiles++;
        let { z, x, y } = leaf.tile;
        let ready = false;
        while (z >= selection.rootLevel) {
          const key = `${z}/${x}/${y}`, record = cache.get(key);
          if (record && visibleTileKeys.has(key) && record.loaded && !record.failed
            && record.appliedTerrainGeneration === terrainGeneration && !dirtyGeometryKeys.has(key)
            && (record.mesh.metadata.terrainZoom ?? -1) >= required) { ready = true; break; }
          z--; x = Math.floor(x / 2); y = Math.floor(y / 2);
        }
        if (ready) result.readyTiles++;
        else result.pendingTiles++;
      }
      return result;
    },
    hasPendingTiles() {
      if (loadingCount > 0) return true;
      for (const key of neededKeys) {
        const record = cache.get(key);
        if (record?.settled && (record.terrainPending || record.cancelPendingMesh)) return true;
      }
      return false;
    },
    getLoadingDiagnostics() {
      const requests = terrain.getMetrics();
      let failedTiles = 0, pendingReplacements = 0;
      for (const key of neededKeys) {
        const record = cache.get(key);
        // A failed tile leaves the cache until it is asked again; failed detail keeps the coarse surface.
        if (record ? record.terrainRetryAt !== Infinity : imageryFailures.has(key)) failedTiles += 1;
        if (record?.settled && (record.terrainPending || record.cancelPendingMesh)) pendingReplacements++;
      }
      return {
        activeElevationRequests: requests.active,
        queuedElevationRequests: requests.queued,
        pendingTiles: loadingCount + pendingReplacements,
        failedTiles,
      };
    },
    update(): void {
      if (disposed || suspended) return;
      const started = capture ? options.nowMs() : 0, oldRevision = revision;
      const previousPreparation = capture?.counters.preparationCpuMs ?? 0;
      regionDemands = options.getTerrainRegions?.() ?? [];
      if (regionDemandKey(regionDemands) !== selectedRegions) selectionDirty = true;
      const view = readImageryView(options.scene, options.worldRoot ?? null);
      const focus = terrainFocus(view);
      const refine = terrainRefine(view);
      const now = options.nowMs();
      const proximity = terrainProximity(view, focus, refine, now);
      const retryDue = nextRetryAt !== Infinity && now >= nextRetryAt;
      // A still camera and focus point have no new coverage to select unless
      // a failed load is due again, or heights arrived that measure a tile
      // better: a still view settles on what it would choose again. Around a
      // focus point the view decides nothing, so turning the camera selects
      // nothing.
      const moved = (focus?.mode !== "around" && imageryViewChanged(selectedView, view)) || focusChanged(selectedFocus, focus)
        || refineChanged(selectedRefine, refine) || proximityChanged(selectedProximity, proximity);
      if (selectionDirty || retryDue || terrainTarget() !== selectedTarget) {
        nextRetryAt = Infinity;
        clearRetryTimer();
        selectTiles(view, focus, refine, proximity);
      } else if (moved || heightsArrived) {
        // While the view moves or heights arrive, select at most every
        // interval; the view it stops at, and the last heights, are always
        // selected for via one cancellable deadline instead of polling each frame.
        const interval = setting("map.terrain.reselectWhileMoving");
        if (now - selectedAt >= interval) selectTiles(view, focus, refine, proximity);
        else scheduleSelectionReselect(selectedAt + interval);
      }
      prepareHiddenTerrain();
      if (visibilityDirty) recomputeVisibility();
      processMeshRebuilds();
      // One atomic terrain replacement after coverage adoption, including
      // stationary/paused frames. There is no continuous CPU morph.
      commitTerrain();
      // Imagery sees the committed surface and only uploads pages/tables.
      imageryRuntime?.update();
      // New imagery can unlock usable startup coverage. Commit it before any
      // final owner notification publishes displayed geometry evidence.
      if (visibilityDirty) { recomputeVisibility(); commitTerrain(); }
      if (appliedRasterOverlays.length > 0 && overlaysDirty) syncHydroOverlays();
      if (selectedSinceDrop) { selectedSinceDrop = false; dropUnneeded(); }
      evictIfNeeded();
      emitLoadEndIfIdle();
      options.onSurfaceChange?.("geometry");
      if (capture) {
        // Mesh construction is already recorded as preparation; do not count it twice.
        capture.counters.updateCpuMs += options.nowMs() - started - (capture.counters.preparationCpuMs - previousPreparation);
        capture.counters.revisionChanges += revision - oldRevision;
        captureResources(options.nowMs());
      }
    },
    setSource(source): void {
      if (disposed) return;
      // The same source with a key added or changed is a new source: its requests differ.
      if (source.id === imagerySource.id && source.version === imagerySource.version && source.urlTemplate === imagerySource.urlTemplate) {
        const policyChanged = source.requestPolicy?.prefetch !== imagerySource.requestPolicy?.prefetch
          || source.requestPolicy?.maxConcurrent !== imagerySource.requestPolicy?.maxConcurrent;
        if (policyChanged) imageryRuntime?.setSource(source);
        if (policyChanged || !sameOceanColor(source.oceanColor, imagerySource.oceanColor)) {
          oceanSources.set(source.id, source);
          imagerySource = source;
          syncOceanColors();
          options.requestRender?.();
        }
        return;
      }
      oceanSources.set(source.id, source);
      if (imageryRuntime) {
        // Imagery only: no mesh, grid or selection of terrain changes.
        imagerySource = source;
        imageryRuntime.setSource(source);
        syncOceanColors();
        options.requestRender?.();
        return;
      }
      imagerySource = source;
      imageryGeneration += 1;
      for (const record of cache.values()) record.replaceImagery(source, imageryGeneration);
      syncOceanColors();
      // A provider may have different useful bounds/levels. Selection updates
      // independently from the DEM and does not revise the physical surface.
      selectionDirty = true;
      options.requestRender?.();
    },
    setSuspended(next): void {
      if (suspended === next || disposed) return;
      suspended = next;
      terrain.setPaused(next);
      if (next) {
        clearSelectionTimer();
        clearRetryTimer();
        imageryRuntime?.resetPrediction();
      } else {
        selectionDirty = true;
        if (nextRetryAt !== Infinity) scheduleRetry(nextRetryAt);
        options.requestRender?.();
      }
      options.onSurfaceChange?.("status");
    },
    setTerrainSource(source): void {
      if (disposed || terrainSource?.id === source.id) return;
      terrain.dispose();
      terrainSource = source;
      terrain = createTerrainLoader();
      terrainGeneration += 1;
      refreshDecodedGrids();
      if (syncSeaUnder(null)) {
        changeImagery(null);
        selectionDirty = true;
      }
      // Keep the adopted mesh live until its replacement grid commits. Current
      // desired and visible tiles get priority; cache-only tiles switch lazily
      // if they later become useful again.
      const requested = new Set([...lastDesired.map(entry => entry.key), ...visibleTileKeys]);
      for (const key of requested) {
        const record = cache.get(key);
        if (record) record.replaceTerrain(loadProgressive, terrainGeneration);
      }
      options.requestRender?.();
      options.onSurfaceChange?.("loading");
    },
    getMetrics,
    getVisibleSurfaceCounts,
    hasVisibleCoverageAt,
    getRevision: () => revision,
    getDrawRevision: drawRevision,
    setDetailTarget(offset): void {
      if (!Number.isFinite(offset) || offset === requestedOffset) return;
      requestedOffset = offset;
      applyDetail();
    },
    getDetailFeedback: () => {
      if (!imageryRuntime) return imageryUnavailableReason ? { ...UNAVAILABLE_DETAIL, reason: imageryUnavailableReason, limits: ["backend"] } : UNAVAILABLE_DETAIL;
      const feedback = imageryRuntime.getFeedback();
      // Coarser than the rail asks because frames were slow: the rail says so.
      return appliedOffset < requestedOffset && !feedback.limits.includes("frame-time")
        ? { ...feedback, limits: [...feedback.limits, "frame-time"] }
        : feedback;
    },
    getImageryDiagnostics: () => ({ mode: imageryRuntime ? "atlas" : "legacy", atlas: imageryRuntime?.getDiagnostics() ?? null }),
    getDisplayedSourceId: () => imageryRuntime?.getDisplayedSourceId() ?? imagerySource.id,
    getTerrainState: () => ({
      targetPx: terrainTarget(),
      requestedTargetPx: requestedTerrainTarget(),
      selectedTiles: selection?.leaves.length ?? 0,
      neededTiles: selection?.leaves.filter(leaf => leaf.needed).length ?? 0,
      truncated: selection?.truncated ?? false,
    }),
    getAutoDetailState: () => ({
      ...autoDetail.getState(),
      terrainEnabled: terrainAuto(),
      imageryEnabled: imageryAuto() && imageryRuntime !== null,
      requestedOffset,
      offset: imageryOffset(),
    }),
    reportFrame(now, frameMs, suspended): void {
      const decision = autoDetail.observe(now, frameMs, suspended);
      if (!decision) return;
      options.onDetailAdjusted?.(decision);
      applyDetail();
    },
    sample(lat, lon) {
      if (!capture) return surfaceSampler.sample(lat, lon);
      const started = options.nowMs();
      const hit = surfaceSampler.sample(lat, lon);
      capture.counters.sampleCpuMs += options.nowMs() - started;
      return hit;
    },
    sampleHeight(lat, lon) {
      if (!capture) return surfaceSampler.sampleHeight(lat, lon);
      const started = options.nowMs();
      const hit = surfaceSampler.sampleHeight(lat, lon);
      capture.counters.sampleCpuMs += options.nowMs() - started;
      return hit;
    },
    getTerrainMeshStats: () => meshWorkers?.stats() ?? null,
    getTerrainHeightStats: () => heightBatches?.stats() ?? null,
    whenSettled: () => work.whenSettled(),
    dispose(): void {
      if (disposed) return;
      work.close();
      disposed = true;
      revision += 1;
      const records = [...cache.values()], retired = [...retiredMeshes], ownedImagery = imageryRuntime;
      clearSelectionTimer();
      clearRetryTimer();
      retiredMeshes.clear();
      imageryRuntime = null;
      for (const record of records) record.settled = true;
      cache.clear();
      visibleRecords = [];
      targetLeafKeys.clear(); targetInternalKeys.clear(); targetBaseZoom = null;
      lastUsedTick.clear();
      retryAfter.clear();
      imageryFailures.clear();
      dirtyGeometryKeys.clear();
      meshRebuildQueue.clear();
      lastDesired = [];
      neededKeys = new Set();
      neededLeafKeys.clear();
      loadingCount = 0;
      loadCycleActive = false;
      try { finishOwnedCleanup([
        unsubscribeSettings, unsubscribeCoastline, () => hydroCache.dispose(), () => setTerrainHillshadeEnabled(options.scene, false), () => terrain.dispose(), () => ownedImagery?.dispose(), () => meshWorkers?.dispose(), () => heightBatches?.dispose(),
        ...records.map(record => () => disposeTile(record)),
        ...retired.map(mesh => () => mesh.dispose()),
        () => surfaceSampler.setCoverage([]), () => surfaceSampler.clearDecodedGrids(),
        () => options.onSurfaceChange?.("disposed"),
      ], "Raster runtime cleanup failed."); } catch (error) { work.recordCleanupFailure(error); throw error; }
    },
  };
}
