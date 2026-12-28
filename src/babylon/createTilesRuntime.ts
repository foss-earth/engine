import { describeGoogleTileFailure, GoogleTileError, readGoogleTileHttpFailure, safeGoogleTileError } from "../browser/describeGoogleTileFailure.js";
import { measureMapResponse } from "../browser/mapDownloadMeter.js";
import type { TilePayloadHost } from "../browser/tilePayloadCache.js";
import { createHostedTileSession, type HostedTileLimits } from "../browser/hostedTileSession.js";
import { createTileTextureBudget } from "./tileTextureBudget.js";
import { Frustum, Matrix, Plane, Vector3, type AbstractMesh, type Scene, type TransformNode } from "@babylonjs/core";
import type { Tile, TilesRendererBase, TilesRendererBaseEventMap } from "3d-tiles-renderer/core";
import type { GoogleCloudAuthPlugin } from "3d-tiles-renderer/core/plugins";
import type { SettingsRegistry } from "@g-ai/tabs-ui/settings";
import type { NumberRange } from "@g-ai/tabs-ui/settings";
import { isSphereBelowHorizon } from "../terrain/imagery/imageryGeometry.js";
import { ecefToGeodetic } from "../camera/cameraMath.js";
import type { TerrainLightingAdapter } from "./imagery/terrainLightPlugin.js";
import type { whenMeshesReady } from "@foss-earth/renderer/babylon";
import type { GoogleTileResourceTiming } from "../browser/describeGoogleTileFailure.js";
import type { SurfaceOwnerChange } from "../surface/currentReadiness.js";
import { createNativeMapSettlement, NativeMapStartupError } from "./nativeMapSettlement.js";
import { finishOwnedCleanup } from "./ownedCleanup.js";
import { createGoogleDetailDistribution, unavailableDetailDistribution } from "../terrain/detailDistribution.js";
import type { DetailDistribution } from "../terrain/mapDetailPolicy.js";
import { terrainRegionPriority, terrainRegionSupportIntersects, terrainRegionSupportPriority, type TerrainRegionDemand, type TerrainRegionOutlineSink } from "./terrainRegionBounds.js";
import { attachTerrainDecal } from "./terrainDecal.js";
import { attachTerrainRegionHighlight } from "./terrainRegionHighlight.js";
import type { TerrainRegionCoverage } from "../surface/terrainRegion.js";
import { blendTerrainErrors, TERRAIN_PROXIMITY_DEFAULTS } from "../terrain/terrainSelector.js";
import { MAPTERHORN, type TerrainGrid, type TerrainSource, type TerrainTile } from "../terrain/terrainGrid.js";
import {
  createGoogleOceanMask,
  googleBoundsMercatorRect,
  googleOceanTileErrorMeters,
  GOOGLE_OCEAN_MASK_ZOOM,
  type GoogleOceanMask,
} from "../terrain/googleOcean.js";
import type { CoastlineRuntime } from "./imagery/coastlineTexture.js";
import { attachTerrainHillshade } from "./imagery/terrainHillshadePlugin.js";
import { noteTerrainSnowMaterial } from "./imagery/terrainSnowPlugin.js";
import { attachWorldRasterOverlayPlugin } from "./imagery/worldRasterOverlayPlugin.js";
import {
  attachOceanSurfacePlugin,
  getOceanSurfacePlugin,
  GOOGLE_OCEAN_COLOR,
  type OceanSurfaceMode,
} from "./imagery/oceanSurfacePlugin.js";

/** Structural Babylon binding over the public core traversal contract. */
export interface GoogleTilesRenderer extends TilesRendererBase<TilesRendererBaseEventMap<TransformNode>> {
  group: TransformNode;
  checkCollisions: boolean;
  /** Explicit native-factory capability; replacing its calculator revokes the fast path. */
  nativeViewSnapshot?: {
    adapter: "babylonjs-0.4.24";
    calculateTileViewError(tile: TileWithBabylonBounds, target: TileViewErrorTarget): void;
  };
}

/** Minimal elevation loader surface used to classify open-ocean Google 3D Tiles. */
export interface GoogleOceanTerrainLoaderPort {
  load(tile: TerrainTile): Promise<TerrainGrid>;
  setPaused?(paused: boolean): void;
  dispose(): void;
}

/** Diagnostic snapshot of Google 3D Tiles procedural ocean classification and shading. */
export interface GoogleOceanStats {
  enabled: boolean;
  visibleSeaTiles: number;
  loadedMaskTiles: number;
  pendingMaskTiles: number;
  failedMaskTiles: number;
}

const GOOGLE_3D_TILES_ROOT_URL = "https://tile.googleapis.com/v1/3dtiles/root.json";

/** A person's own Maps key, or a signed-in session whose token the account service exchanges for that key. */
export type GoogleTilesCredential =
  | { kind: "device-key"; apiKey: string }
  | { kind: "hosted"; rootUrl: string; authorization(request?: { refresh?: boolean }): Promise<string> };

export interface GoogleTilesRuntimeOptions {
  scene: Scene;
  /**
   * Device-key shorthand. Ignored when `credential` is set. An empty key still
   * fails before any request on the device-key path.
   */
  apiKey?: string;
  credential?: GoogleTilesCredential;
  /**
   * Optional scene-space point used to choose Google tile refinement. The
   * active Babylon camera still controls the visible frustum.
   */
  getTerrainDetailAnchor?: () => Vector3 | null;
  /** Aircraft regions refined to their detail targets, independent of the camera. */
  getTerrainRegions?: () => readonly TerrainRegionDemand[];
  /**
   * A region loaded around a focus point, beyond or instead of the view:
   * `map.focus.*`. Read once per update. Null or omitted: the view only.
   */
  getFocus?: () => GoogleFocus | null;
  /** ECEF anchor, also available when no focus loading region is enabled. */
  getProximityFocus?: () => { x: number; y: number; z: number } | null;
  /** Monotonic clock for anchor prediction. Without a clock, velocity is zero. */
  nowMs?: () => number;
  onDownloadBytes?: (bytes: number) => void;
  /** A diagnostic stage, never a provider URI or signed session. */
  onLoadError?: (error: Error, stage: "root" | "content") => void;
  onStartupProgress?: (stage: "root" | "content" | "model") => void;
  onLoadStart?: () => void;
  onLoadEnd?: (visibleTiles: number, activeTiles: number) => void;
  /** The camera-visible loaded geometric error changed after a traversal. */
  onDetailFeedback?: () => void;
  /** Actual visibility/disposal/adoption or loading/suspension status changed. */
  onSurfaceChange?: (change: SurfaceOwnerChange) => void;
  /** Optional shared streaming vector-coastline SDF runtime for smooth per-pixel ocean masking. */
  coastline?: CoastlineRuntime;
  /** Optional coarse Mapterhorn elevation loader used when `map.ocean` is active without `coastline`. */
  createTerrainLoader?: (
    source: TerrainSource | undefined,
    onBytes: ((bytes: number) => void) | undefined,
    trackMemory: boolean,
  ) => GoogleOceanTerrainLoaderPort;
  /** Request another rendered frame when async ocean mask arrivals or setting changes alter shading/refinement. */
  requestRender?: () => void;
  /**
   * Run `update` again soon without forcing a scene draw: the host draws when
   * `getRevision` changes. Defaults to `requestRender`.
   */
  requestWork?: () => void;
  /** The registry holding `map.google.*`, followed live. Required from the host. */
  settings: SettingsRegistry;
  /** Third-party map traversal/parser consumes the supplied scene/device. */
  createTilesRenderer(rootUrl: string, scene: Scene): GoogleTilesRenderer;
  createAuthPlugin(options: { apiToken: string; autoRefreshToken: boolean; useRecommendedSettings: boolean }): GoogleCloudAuthPlugin;
  createAbortController(): AbortController;
  combineSignals(signals: readonly AbortSignal[]): AbortSignal;
  /** Bound to the host renderer's readiness/timer policy. */
  whenMeshesReady: typeof whenMeshesReady;
  lighting: Pick<TerrainLightingAdapter, "followTerrainLight">;
  responseRealm: { Response: typeof Response; TransformStream: typeof TransformStream;
    payloadHost?: TilePayloadHost & { after(callback: () => void, delayMs: number): () => void } };
  recordMapRequest(url: string): void;
  resourceTiming(url: string): GoogleTileResourceTiming | null;
  online(): boolean | undefined;
  origin(): string | undefined;
  log: { info(...values: unknown[]): void; error(...values: unknown[]): void };
}

export interface GoogleTilesRuntime {
  tiles: GoogleTilesRenderer;
  /**
   * The region's tiles at a tier's detail, or at the finest this map has there.
   * `outline` receives the box of each tile still to load.
   */
  getRegionCoverage(demand: TerrainRegionDemand, tier: "minimum" | "final", outline?: TerrainRegionOutlineSink): TerrainRegionCoverage;
  getSupportCoverage(demand: TerrainRegionDemand): TerrainRegionCoverage;
  /** Changes when the visible collision surface is replaced or removed. */
  getRevision(): number;
  /** What the `map.google.*` budgets bound right now. */
  getLoadingState(): GoogleLoadingState;
  /** Current procedural ocean mask & visible sea tile counts. */
  getOceanStats(): GoogleOceanStats;
  /** The renderer's pixel-based detail target, optionally overridden for a session. */
  getTerrainDetailState(): GoogleTerrainDetailState;
  setTerrainDetailTarget(errorTarget: number | null): void;
  update(): void;
  /**
   * While suspended, nothing is selected (`update` does nothing) and the
   * download and parse queues start no job; running jobs finish. Queued
   * tiles wait for the next selection.
   */
  setSuspended(suspended: boolean): void;
  dispose(): void;
}
export interface SettledGoogleTilesRuntime extends GoogleTilesRuntime { whenSettled(): Promise<void> }

/** What to load around a focus point. */
export interface GoogleFocus {
  /** "around": everything within the radius by distance from the point, the rest only coarsely. "both": that and the view. */
  mode: "around" | "both";
  /** ECEF metres, which is the tileset's own space. */
  position: { x: number; y: number; z: number };
  radiusMeters: number;
  /** The smallest error target the region may ask for, in px; null follows the renderer's. */
  finestErrorPx: number | null;
  horizonCull: boolean;
}

export interface GoogleLoadingState {
  cachedTiles: number;
  cachedBytes: number;
  /** Tiles waiting for a download slot. */
  queued: number;
  /** Downloads and parses running now, which `map.google.downloads` and `.parses` bound. */
  downloading: number;
  parsing: number;
  /** Downloaded tiles waiting for a parse slot. */
  waitingToParse: number;
  /**
   * Tiles whose children the renderer is still preparing. Until they are
   * ready it cannot ask for anything finer, though nothing is downloading.
   */
  preparingChildren: number;
}

const MiB = 1024 * 1024;
// Caps repeated root renewals even if every response supplies a new session ID.
const GOOGLE_SESSION_RENEWAL_COOLDOWN_MS = 30_000;
export const GOOGLE_LOADING_IDS = ["map.google.cacheTiles", "map.google.cacheBytes", "map.google.downloads", "map.google.parses"] as const;

/** The renderer's cache and queues as the `map.google.*` parameters say. */
function applyLoadingParameters(tiles: GoogleTilesRenderer, settings: SettingsRegistry, suspended = false): void {
  const count = settings.get<NumberRange>("map.google.cacheTiles");
  const bytes = settings.get<NumberRange>("map.google.cacheBytes");
  tiles.lruCache.minSize = Math.round(count.min);
  tiles.lruCache.maxSize = Math.round(count.max);
  tiles.lruCache.minBytesSize = bytes.min * MiB;
  tiles.lruCache.maxBytesSize = bytes.max * MiB;
  // Suspended, the queues hold what they have and start nothing.
  tiles.downloadQueue.maxJobs = suspended ? 0 : Math.round(settings.get<number>("map.google.downloads"));
  tiles.parseQueue.maxJobs = suspended ? 0 : Math.round(settings.get<number>("map.google.parses"));
}

/**
 * `errorTarget` is the 3D Tiles renderer's screen-space-error target in
 * pixels. It changes which children are selected for rendering; it is not an
 * elevation-accuracy measurement.
 */
export interface GoogleTerrainDetailState {
  defaultErrorTarget: number;
  errorTarget: number;
  overrideErrorTarget: number | null;
  /**
   * Largest screen-space geometric error of the loaded, camera-visible tile
   * set, in pixels. Independent of the request and refinement anchor. Null
   * means no measurable loaded coverage; Infinity means the camera is inside
   * a tile's bounds, so its projected error has no finite bound.
   */
  loadedErrorTarget: number | null;
  /** One count per drawable in-view tile. Null is not used; unavailable is explicit. */
  loadedDistribution: DetailDistribution;
}

const MIN_TERRAIN_ERROR_TARGET = 1;
const MAX_TERRAIN_ERROR_TARGET = 524_288;

interface TileViewErrorTarget {
  inView: boolean;
  error: number;
  distanceFromCamera: number;
}

interface TileWithBabylonBounds extends Tile {
  engineData: {
    boundingVolume: {
      distanceToPoint(point: Vector3): number;
      intersectsFrustum?(planes: Plane[]): boolean;
      sphere?: { centerWorld: Vector3; radiusWorld: number } | null;
      obb?: {
        points?: Vector3[];
        min?: Vector3; max?: Vector3; transform?: Matrix; inverseTransform?: Matrix;
        clampPoint?(point: Vector3, target: Vector3): Vector3;
      } | null;
    };
  };
}

/** A tile's bounding sphere in tileset space, from its sphere or the corners of its box. */
const tileSpheres = new WeakMap<object, { center: { x: number; y: number; z: number }; radius: number } | null>();
function tileSphere(tile: TileWithBabylonBounds): { center: { x: number; y: number; z: number }; radius: number } | null {
  const volume = tile.engineData?.boundingVolume;
  if (!volume) return null;
  const cached = tileSpheres.get(volume);
  if (cached !== undefined) return cached;
  let sphere: { center: { x: number; y: number; z: number }; radius: number } | null = null;
  if (volume.sphere) {
    const { centerWorld, radiusWorld } = volume.sphere;
    sphere = { center: { x: centerWorld.x, y: centerWorld.y, z: centerWorld.z }, radius: radiusWorld };
  } else if (volume.obb?.points?.length) {
    const points = volume.obb.points;
    const center = { x: 0, y: 0, z: 0 };
    for (const point of points) { center.x += point.x / points.length; center.y += point.y / points.length; center.z += point.z / points.length; }
    let radius = 0;
    for (const point of points) radius = Math.max(radius, Math.hypot(point.x - center.x, point.y - center.y, point.z - center.z));
    sphere = { center, radius };
  }
  tileSpheres.set(volume, sphere);
  return sphere;
}

interface GoogleTilesRendererWithViewError extends GoogleTilesRenderer {
  calculateTileViewError(tile: TileWithBabylonBounds, target: TileViewErrorTarget): void;
}

/** Keep the installed adapter's arithmetic and culling, preparing its fixed
 * camera/group state once at the first measurement of each traversal. The
 * factory's function identity makes this opt-in safe for custom renderer ports.
 */
function cacheNativeViewMeasurement(tiles: GoogleTilesRenderer, scene: Scene): void {
  const renderer = tiles as GoogleTilesRendererWithViewError;
  const capability = tiles.nativeViewSnapshot;
  if (capability?.adapter !== "babylonjs-0.4.24" || capability.calculateTileViewError !== renderer.calculateTileViewError) return;
  const calculate = renderer.calculateTileViewError.bind(renderer);
  const update = tiles.update.bind(tiles);
  const worldToTiles = Matrix.Identity(), cameraInTiles = Vector3.Zero();
  const worldPlanes = Array.from({ length: 6 }, () => new Plane(0, 0, 0, 0));
  const tilePlanes: Plane[] = [];
  let depth = 0, prepared = false, invalidatedDuringCapture = false;
  let orthographic = false, pixelSize = 0, denominator = 0;
  tiles.update = () => {
    depth++; prepared = false;
    try { update(); } finally { depth--; prepared = false; }
  };
  renderer.calculateTileViewError = (tile, target) => {
    if (depth === 0) { calculate(tile, target); return; }
    const volume = tile.engineData.boundingVolume;
    if (!volume.intersectsFrustum) { calculate(tile, target); return; }
    if (!prepared) {
      const camera = scene.activeCamera;
      if (!camera) { calculate(tile, target); return; }
      const engine = scene.getEngine();
      const scaling = engine.getHardwareScalingLevel();
      // The native adapter uses the full drawing buffer, including when the
      // camera has a partial viewport. Preserve that existing measurement.
      const width = engine.getRenderWidth() * scaling, height = engine.getRenderHeight() * scaling;
      const projectionMatrix = camera.getProjectionMatrix(), projection = projectionMatrix.m;
      const projectionVersion = projectionMatrix.updateFlag;
      orthographic = projection[15] === 1;
      if (orthographic) {
        const w = 2 / projection[0], h = 2 / projection[5];
        pixelSize = Math.max(h / height, w / width);
      } else denominator = (2 / projection[5]) / height;
      const groupMatrix = tiles.group.getWorldMatrix(), groupVersion = groupMatrix.updateFlag;
      groupMatrix.invertToRef(worldToTiles);
      const x = camera.globalPosition.x, y = camera.globalPosition.y, z = camera.globalPosition.z;
      Vector3.TransformCoordinatesToRef(camera.globalPosition, worldToTiles, cameraInTiles);
      // The adapter passes true despite the current Babylon declaration's
      // zero-argument signature; preserve the call for supplied camera types.
      const nativeCamera = camera as typeof camera & { getTransformationMatrix(force: boolean): Matrix };
      Frustum.GetPlanesToRef(nativeCamera.getTransformationMatrix(true), worldPlanes);
      for (let i = 0; i < 6; i++) tilePlanes[i] = worldPlanes[i].transform(worldToTiles);
      // Native reads the eye before querying the transformation matrix. Camera
      // subclasses can update their cached state in that later call: preserve
      // the first tile's old point, then recapture changed state for later tiles.
      invalidatedDuringCapture = x !== camera.globalPosition.x || y !== camera.globalPosition.y || z !== camera.globalPosition.z
        || projectionVersion !== projectionMatrix.updateFlag || groupVersion !== groupMatrix.updateFlag;
      prepared = true;
    }
    const distance = volume.distanceToPoint(cameraInTiles);
    const error = orthographic ? tile.geometricError / pixelSize : distance === 0 ? Infinity : tile.geometricError / (distance * denominator);
    const inView = volume.intersectsFrustum(tilePlanes);
    target.inView = inView;
    target.error = error;
    target.distanceFromCamera = distance;
    if (invalidatedDuringCapture) prepared = false;
  };
}

interface TileOceanClassification {
  readonly sea: boolean;
  readonly mode: OceanSurfaceMode;
  readonly radius: number;
}

/**
 * Clamps screen-space error of verified open-ocean Google 3D Tiles to their
 * ellipsoid cell sagitta before `observeLoadedError` and `applyViewMeasure`.
 * Handles cameras inside a coarse ocean tile's curved OBB (`distance === 0`,
 * native `error === Infinity`) by evaluating error at the camera's ellipsoid
 * altitude instead of leaving `Infinity * scale = Infinity`.
 */
function applyOceanViewError(
  tiles: GoogleTilesRenderer,
  scene: Scene,
  isOceanEnabled: () => boolean,
  classifyTile: (tile: Tile, requestLoad: boolean) => TileOceanClassification,
): void {
  const renderer = tiles as GoogleTilesRendererWithViewError;
  const innerCalculate = renderer.calculateTileViewError.bind(renderer);
  const innerUpdate = tiles.update.bind(tiles);
  const worldToTiles = Matrix.Identity();
  const cameraInTiles = Vector3.Zero();
  let updateDepth = 0;
  let prepared = false;
  let cameraAvailable = false;
  let isOrthographic = false;
  let orthographicPixelSize = 0;
  let screenSpaceErrorDenominator = 0;
  let cameraAltMeters = 1;

  const prepareCamera = (): void => {
    if (prepared && updateDepth > 0) return;
    prepared = updateDepth > 0;
    cameraAvailable = false;
    const camera = scene.activeCamera;
    if (!camera || !camera.globalPosition || typeof camera.getProjectionMatrix !== "function" || typeof scene.getEngine !== "function") {
      return;
    }
    const engine = scene.getEngine();
    if (!engine || typeof engine.getRenderWidth !== "function" || typeof engine.getRenderHeight !== "function") {
      return;
    }
    const scaling = typeof engine.getHardwareScalingLevel === "function" ? engine.getHardwareScalingLevel() : 1;
    const width = engine.getRenderWidth() * scaling;
    const height = engine.getRenderHeight() * scaling;
    const projection = camera.getProjectionMatrix().m;
    if (!projection || width <= 0 || height <= 0 || projection[5] === 0) return;
    isOrthographic = projection[15] === 1;
    if (isOrthographic) {
      if (projection[0] === 0) return;
      orthographicPixelSize = Math.max((2 / projection[5]) / height, (2 / projection[0]) / width);
      if (!(orthographicPixelSize > 0)) return;
    } else {
      screenSpaceErrorDenominator = (2 / projection[5]) / height;
      if (!(screenSpaceErrorDenominator > 0)) return;
    }
    if (typeof tiles.group?.getWorldMatrix === "function") {
      tiles.group.getWorldMatrix().invertToRef(worldToTiles);
      Vector3.TransformCoordinatesToRef(camera.globalPosition, worldToTiles, cameraInTiles);
    } else {
      cameraInTiles.copyFrom(camera.globalPosition);
    }
    const alt = ecefToGeodetic(cameraInTiles.x, cameraInTiles.y, cameraInTiles.z).altMeters;
    cameraAltMeters = Number.isFinite(alt) ? Math.max(1, Math.abs(alt)) : 1;
    cameraAvailable = true;
  };

  tiles.update = () => {
    updateDepth += 1;
    prepared = false;
    try { innerUpdate(); } finally { updateDepth -= 1; prepared = false; }
  };

  renderer.calculateTileViewError = (tile, target) => {
    innerCalculate(tile, target);
    if (!isOceanEnabled() || !target.inView) return;
    const info = classifyTile(tile, true);
    if (!info.sea || !(tile.geometricError > 0)) return;
    const effectiveError = Math.min(tile.geometricError, googleOceanTileErrorMeters(info.radius));
    prepareCamera();
    if (cameraAvailable && isOrthographic) {
      target.error = effectiveError / orthographicPixelSize;
      return;
    }
    if (cameraAvailable && !isOrthographic && (!Number.isFinite(target.error) || target.distanceFromCamera < cameraAltMeters)) {
      // Camera is inside or near the curved/padded OBB of a sea-level tile; true distance to 0 m ocean is at least cameraAltMeters.
      const effectiveDistance = Math.max(1, target.distanceFromCamera, cameraAltMeters);
      target.error = effectiveError / (effectiveDistance * screenSpaceErrorDenominator);
      return;
    }
    if (effectiveError < tile.geometricError && Number.isFinite(target.error)) {
      target.error = target.error * (effectiveError / tile.geometricError);
    }
  };
}

/**
 * On, the view leaves out a tile whose bounding sphere lies wholly below the
 * horizon of a sphere 1 km inside the ellipsoid's polar radius, seen from the
 * eye (`isSphereBelowHorizon`'s occluder). The ground is above that sphere
 * everywhere, so where it is drawn it hides such a tile.
 */
const HORIZON_CULL_ID = "map.terrain.horizonCull";

/** A coarse stand-in is hidden while its geometric error exceeds this many times the eye's height. */
const STAND_IN_HEIGHT_RATIO = 16;
/** The least eye height counted: near or below the ellipsoid, the eye's height there is not its height above the ground. */
const STAND_IN_MIN_HEIGHT_METERS = 100;

/**
 * While finer tiles load, the renderer keeps a loaded tile drawn in their
 * place, and Google's tile bounds overlap: a tile thousands of kilometres
 * across can contain the camera and stand in for its own distant subtree, its
 * coarse surface kilometres above the ground under the eye and a band across
 * the horizon. A tile with children whose geometric error exceeds its distance
 * from the eye is drawn only as such a stand-in: the traversal refines it at
 * any error target. It is hidden, and so is not ground, while its error also
 * exceeds `STAND_IN_HEIGHT_RATIO` times the eye's height. Coarse tiles nearer
 * the ground's own scale stay, as the finer tiles they stand in for are often
 * all that would show instead. The renderer still counts a hidden tile
 * visible; it is shown again here, unless the renderer has hidden it since.
 * Intentional open-ocean leaves (`isOceanTile(tile)`) are never hidden as
 * stand-ins because traversal deliberately stops refining them.
 * True when what is drawn changed.
 */
function createStandInFilter(
  tiles: GoogleTilesRenderer,
  scene: Scene,
  isOceanTile: (tile: Tile) => boolean,
): (enabled: boolean) => boolean {
  type StandIn = TileWithBabylonBounds & { engineData: { scene?: TransformNode | null } };
  const hidden = new Set<StandIn>();
  const worldToTiles = Matrix.Identity(), eye = Vector3.Zero();
  return enabled => {
    let changed = false;
    for (const tile of hidden) if (!tiles.visibleTiles.has(tile)) hidden.delete(tile);
    const camera = scene.activeCamera;
    if (!enabled || !camera) {
      for (const tile of hidden) tile.engineData.scene?.setEnabled(true);
      changed = hidden.size > 0;
      hidden.clear();
      return changed;
    }
    // The eye, in the tiles' frame, once a tile is coarse enough to need it.
    let coarsest: number | null = null;
    for (const tile of tiles.visibleTiles as Set<StandIn>) {
      const node = tile.engineData.scene;
      if (!node) continue;
      let hide = false;
      const traversal = (tile as Tile & { traversal?: { isLeaf?: boolean; error?: number } }).traversal;
      const isIntentionalOceanLeaf = isOceanTile(tile) && (!traversal || (typeof traversal.error === "number" ? traversal.error <= tiles.errorTarget : traversal.isLeaf === true));
      if (!isIntentionalOceanLeaf && tile.geometricError > STAND_IN_HEIGHT_RATIO * STAND_IN_MIN_HEIGHT_METERS && (tile.children?.length ?? 0) > 0) {
        if (coarsest === null) {
          tiles.group.getWorldMatrix().invertToRef(worldToTiles);
          Vector3.TransformCoordinatesToRef(camera.globalPosition, worldToTiles, eye);
          coarsest = STAND_IN_HEIGHT_RATIO * Math.max(STAND_IN_MIN_HEIGHT_METERS, ecefToGeodetic(eye.x, eye.y, eye.z).altMeters);
        }
        hide = tile.geometricError > coarsest && tile.geometricError > tile.engineData.boundingVolume.distanceToPoint(eye);
      }
      if (hide === hidden.has(tile)) continue;
      if (hide) hidden.add(tile); else hidden.delete(tile);
      node.setEnabled(!hide);
      changed = true;
    }
    return changed;
  };
}

const GOOGLE_TILE_LOADED = 4;

/** A tile the renderer can draw. Mocks without traversal internals still count. */
function tileDrawable(tile: Tile): boolean {
  const internal = tile.internal;
  if (!internal) return true;
  if (internal.hasRenderableContent === false) return false;
  return internal.loadingState === undefined || internal.loadingState === GOOGLE_TILE_LOADED;
}

/**
 * Reuse the traversal's camera measurement before any focus/anchor overrides.
 * The scalar stays the maximum. The distribution counts each drawable in-view
 * tile once, including when that maximum does not change.
 */
function observeLoadedError(tiles: GoogleTilesRenderer): () => { worst: number | null; distribution: DetailDistribution } {
  const samples = new WeakMap<Tile, { inView: boolean; error: number }>();
  const renderer = tiles as GoogleTilesRendererWithViewError;
  const calculate = renderer.calculateTileViewError.bind(renderer);
  renderer.calculateTileViewError = (tile, target) => {
    calculate(tile, target);
    const sample = samples.get(tile);
    if (sample) { sample.inView = target.inView === true; sample.error = target.error; }
    else samples.set(tile, { inView: target.inView === true, error: target.error });
  };
  return () => {
    let worst: number | null = null;
    const measured: Array<{ inView: boolean; error: number; drawable: boolean }> = [];
    // Selection is complete now: partially downloaded descendants and tiles
    // kept only for the focus region do not describe the displayed detail.
    // The maximum stays every in-view measurement. Counts skip tiles that
    // are not drawable yet.
    for (const tile of tiles.visibleTiles) {
      const sample = samples.get(tile);
      if (!sample?.inView) continue;
      if (tileDrawable(tile)) measured.push({ inView: true, error: sample.error, drawable: true });
      if (Number.isNaN(sample.error) || sample.error < 0) continue;
      worst = worst === null ? sample.error : Math.max(worst, sample.error);
    }
    return { worst, distribution: createGoogleDetailDistribution(1, measured) };
  };
}

interface GoogleTilesRendererWithParsing extends GoogleTilesRenderer {
  parseTile(buffer: ArrayBuffer, tile: Tile & { engineData: { scene: TransformNode | null } }, extension: string, uri: string, signal: AbortSignal): Promise<void>;
}

/** A parsed tile must remain unavailable to REPLACE traversal until it can draw. */
function prepareDrawableTiles(
  tiles: GoogleTilesRenderer, signal: AbortSignal, ports: Pick<GoogleTilesRuntimeOptions, "whenMeshesReady" | "combineSignals">,
  work: ReturnType<typeof createNativeMapSettlement>, prepare: (tile: Tile, model: TransformNode) => AbstractMesh[],
): void {
  const renderer = tiles as GoogleTilesRendererWithParsing;
  const parseTile = renderer.parseTile.bind(renderer);
  renderer.parseTile = (buffer, tile, extension, uri, tileSignal) => work.run(async () => {
    try {
      await parseTile(buffer, tile, extension, uri, ports.combineSignals([tileSignal, signal]));
      const model = tile.engineData.scene;
      if (!model || tileSignal.aborted || signal.aborted) return;
      // The adapter keeps the model disabled. Resolving parse marks the tile
      // LOADED and allows its parent to disappear on the next traversal.
      await ports.whenMeshesReady(prepare(tile, model), { signal: ports.combineSignals([tileSignal, signal]) });
    } catch (error) {
      throw safeGoogleTileError(error, "renderer");
    }
  });
}

/**
 * The Babylon adapter uses `scene.activeCamera` both for frustum culling and
 * for screen-space-error distance. Flight needs those concerns to be
 * independent: a chase camera can sit far behind the aircraft, while tiles
 * must still refine around the aircraft. Keep the adapter's frustum result,
 * then replace only its distance-derived error.
 *
 * A focus region changes what loads as well. Around a focus point, the view
 * decides nothing: tiles within the radius refine by their distance from the
 * point (never nearer than the camera is to it), in every direction, and the
 * rest of the globe shows only the tiles that cover it coarsely. With the view
 * as well, the region is added to what the camera sees. Rendering still culls
 * by the camera; only what is loaded changes.
 */
function applyViewMeasure(
  tiles: GoogleTilesRenderer,
  scene: Scene,
  getTerrainDetailAnchor: (() => Vector3 | null) | undefined,
  getFocus: (() => GoogleFocus | null) | undefined,
  settings: SettingsRegistry,
  getProximityFocus: GoogleTilesRuntimeOptions["getProximityFocus"],
  nowMs: GoogleTilesRuntimeOptions["nowMs"],
  getTerrainRegions: GoogleTilesRuntimeOptions["getTerrainRegions"],
  effectiveGeometricError: (tile: Tile, requestLoad: boolean) => number,
  isOceanTile: (tile: Tile, requestLoad: boolean) => boolean,
  getOceanRevision: () => number,
  session: ReturnType<typeof createHostedTileSession> | undefined,
  privateUris: WeakMap<Tile, string>,
  warmModel: (url: URL, backlog: number) => void,
): () => void {
  const renderer = tiles as GoogleTilesRendererWithViewError;
  const nativeCalculateTileViewError = renderer.calculateTileViewError.bind(renderer);
  const nativeUpdate = tiles.update.bind(tiles);
  const worldToTiles = Matrix.Identity();
  const anchorInTiles = Vector3.Zero();
  const cameraInTiles = Vector3.Zero();
  const focusInTiles = Vector3.Zero();
  const cameraForward = Vector3.Zero();
  const cameraWorld = Matrix.Identity();
  const closestAnchor = Vector3.Zero();
  const closestPoint = Vector3.Zero();
  const capsulePoint = Vector3.Zero();
  const boxStart = Vector3.Zero(), boxEnd = Vector3.Zero();
  const boxBreaks = new Float64Array(8);
  const eyeTrajectory = { start: Vector3.Zero(), end: Vector3.Zero(), previous: Vector3.Zero(), at: Number.NaN, active: false, version: 0 };
  const focusTrajectory = { start: Vector3.Zero(), end: Vector3.Zero(), previous: Vector3.Zero(), at: Number.NaN, active: false, version: 0 };
  const predicted = { start: Vector3.Zero(), end: Vector3.Zero(), previous: Vector3.Zero(), at: Number.NaN, active: false, version: 0 };
  let prediction: HostedTileLimits | undefined;
  let candidate: TileWithBabylonBounds | null = null;
  let bestDistance = Infinity;
  let tried = new WeakSet<Tile>();
  let lastGrant: HostedTileLimits | undefined;
  function backlog() {
    const stats = (tiles as unknown as { stats?: { queued: number; downloading: number; parsing: number } }).stats;
    return stats ? stats.queued + stats.downloading + stats.parsing : Infinity;
  }
  function warmCandidate(tile: TileWithBabylonBounds | null) {
    if (!tile?.content?.uri || !tile.internal?.basePath || tiles.lruCache.has(tile)
      || tiles.activeTiles.has(tile) || tiles.visibleTiles.has(tile)) return;
    const work = backlog();
    if (!session?.spare(work)) return;
    // Never follow an external tileset to discover further candidates.
    tried.add(tile);
    let url: URL;
    try { url = new URL(privateUris.get(tile) ?? tile.content.uri, tile.internal.basePath + "/"); } catch { return; }
    warmModel(url, work);
  }
  // The adapter's preprocessNode constructs a fresh immutable volume for each
  // tile. Reuse its measurement while every capsule/error input is identical.
  // Weak keys release these entries when the renderer evicts their tiles.
  const proximityMeasures = new WeakMap<TileWithBabylonBounds, { revision: number; volume: TileWithBabylonBounds["engineData"]["boundingVolume"]; measure: TileWithBabylonBounds["engineData"]["boundingVolume"]["distanceToPoint"]; geometricError: number; inView: boolean; error: number; distance: number }>();
  const proximityTarget = { inView: false, error: 0, distanceFromCamera: Infinity };
  let settingsDirty = true;
  let proximityRevision = 0, measuredEyeVersion = -1, measuredFocusVersion = -1, measuredOceanRevision = -1;
  let measuredProjection = Number.NaN, measuredOrthographic = false, measuredErrorTarget = Number.NaN;
  let distinctFocusTrajectory = false;
  let lookaheadSeconds = 1.5;
  let proximityAnchor: unknown = "both";
  let proximityEnabled = false;
  let coreMeters: number = TERRAIN_PROXIMITY_DEFAULTS.coreMeters;
  let radiusMeters: number = TERRAIN_PROXIMITY_DEFAULTS.radiusMeters;
  let falloffExponent: number = TERRAIN_PROXIMITY_DEFAULTS.falloffExponent;
  let proximityWeight: number = TERRAIN_PROXIMITY_DEFAULTS.proximityWeight;
  let losWeight: number = TERRAIN_PROXIMITY_DEFAULTS.losWeight;
  let gazeExponent: number = TERRAIN_PROXIMITY_DEFAULTS.losGazeExponent;
  let peripheralFloor: number = TERRAIN_PROXIMITY_DEFAULTS.losPeripheralFloor;
  let blendMode: "max" | "power-norm" | "weighted-sum" = TERRAIN_PROXIMITY_DEFAULTS.blendMode;
  let blendPower: number = TERRAIN_PROXIMITY_DEFAULTS.blendPower;
  let maxProximityErrorPx = 8;
  let hasDetailAnchor = false;
  let anchorAltMeters = 1;
  let focus: GoogleFocus | null = null;
  let regions: readonly TerrainRegionDemand[] = [];
  let focusMinDistance = 0;
  let focusAltMeters = 1;
  let focusErrorScale = 1;
  let focusViewer = { x: 0, y: 0, z: 0 };
  // `map.terrain.horizonCull`: the eye, in the tiles' frame, that the view's tiles are tested against.
  let horizonCull = false;
  const horizonEye = Vector3.Zero();
  let isOrthographic = false;
  let orthographicPixelSize = 0;
  let screenSpaceErrorDenominator = 0;

  const numberSetting = (id: string, fallback: number): number => {
    const value = settings.get(id);
    return typeof value === "number" && Number.isFinite(value) ? value : fallback;
  };
  const updateTrajectory = (trajectory: typeof eyeTrajectory, position: { x: number; y: number; z: number } | null, at: number,
    lookahead: number, maxDistance = Infinity): void => {
    const wasActive = trajectory.active;
    trajectory.active = position !== null;
    if (!position) { trajectory.at = Number.NaN; if (wasActive) trajectory.version++; return; }
    const elapsed = (at - trajectory.at) / 1000;
    const dx = position.x - trajectory.previous.x, dy = position.y - trajectory.previous.y, dz = position.z - trajectory.previous.z;
    const displacement = Math.hypot(dx, dy, dz);
    const scale = elapsed > 0 && displacement <= 2000
      ? Math.min(maxDistance / Math.max(1e-9, displacement), lookahead * Math.min(1 / elapsed, 1000 / Math.max(1e-9, displacement))) : 0;
    const endX = position.x + dx * scale, endY = position.y + dy * scale, endZ = position.z + dz * scale;
    if (!wasActive || !trajectory.start.equalsToFloats(position.x, position.y, position.z) || !trajectory.end.equalsToFloats(endX, endY, endZ)) trajectory.version++;
    trajectory.start.set(position.x, position.y, position.z);
    trajectory.end.set(endX, endY, endZ);
    trajectory.previous.copyFrom(trajectory.start);
    trajectory.at = at;
  };

  // A renderer update traverses many tiles. The anchor, focus, tile-group
  // transform, camera projection, and render size remain fixed for that
  // traversal, so calculate them once rather than per tile.
  tiles.update = () => {
    hasDetailAnchor = false;
    focus = null;
    regions = getTerrainRegions?.() ?? [];
    const anchor = getTerrainDetailAnchor?.() ?? null;
    const nextFocus = getFocus?.() ?? null;
    const camera = scene.activeCamera;
    // Ordinary view and safety selection are independent of this extra work.
    // Read the authenticated grant once per traversal, never once per tile.
    const grant = session?.current();
    if (grant !== lastGrant) { lastGrant = grant; tried = new WeakSet(); predicted.at = Number.NaN; }
    candidate = null;
    bestDistance = Infinity;
    if (grant) session?.reserveDemand(backlog());
    prediction = camera && grant && session?.spare(backlog()) ? grant : undefined;
    if (prediction) {
      updateTrajectory(predicted, getProximityFocus?.() ?? nextFocus?.position ?? null,
        nowMs?.() ?? 0, prediction.predictionSeconds, prediction.maxPredictionMeters);
      if (!predicted.active || predicted.start.equals(predicted.end)) prediction = undefined;
    } else {
      predicted.at = Number.NaN;
    }
    proximityEnabled = settings.get("map.terrain.robustOrbitLOD") === true && camera !== null && camera !== undefined;
    if ((anchor || nextFocus || proximityEnabled) && camera) {
      tiles.group.getWorldMatrix().invertToRef(worldToTiles);
      const engine = scene.getEngine();
      const hardwareScaling = engine.getHardwareScalingLevel();
      // The world's viewport, which can be part of a canvas other surfaces share.
      const width = engine.getRenderWidth() * camera.viewport.width * hardwareScaling;
      const height = engine.getRenderHeight() * camera.viewport.height * hardwareScaling;
      const projection = camera.getProjectionMatrix().m;
      isOrthographic = projection[15] === 1;
      orthographicPixelSize = Math.max(2 / projection[5] / height, 2 / projection[0] / width);
      screenSpaceErrorDenominator = 2 / projection[5] / height;
      if (anchor) {
        Vector3.TransformCoordinatesToRef(anchor, worldToTiles, anchorInTiles);
        const alt = ecefToGeodetic(anchorInTiles.x, anchorInTiles.y, anchorInTiles.z).altMeters;
        anchorAltMeters = Number.isFinite(alt) ? Math.max(1, Math.abs(alt)) : 1;
        hasDetailAnchor = true;
      }
      if (proximityEnabled) {
        if (settingsDirty) {
          const defaults = TERRAIN_PROXIMITY_DEFAULTS;
          coreMeters = numberSetting("map.terrain.proximityCoreMeters", defaults.coreMeters);
          radiusMeters = numberSetting("map.terrain.proximityRadiusMeters", defaults.radiusMeters);
          falloffExponent = numberSetting("map.terrain.proximityFalloffExponent", defaults.falloffExponent);
          proximityWeight = numberSetting("map.terrain.proximityWeight", defaults.proximityWeight);
          losWeight = numberSetting("map.terrain.losWeight", defaults.losWeight);
          gazeExponent = numberSetting("map.terrain.losGazeExponent", defaults.losGazeExponent);
          peripheralFloor = numberSetting("map.terrain.losPeripheralFloor", defaults.losPeripheralFloor);
          blendPower = numberSetting("map.terrain.proximityBlendPower", defaults.blendPower);
          maxProximityErrorPx = numberSetting("map.terrain.maxProximityErrorPx", 8);
          const mode = settings.get("map.terrain.proximityBlendMode");
          blendMode = mode === "power-norm" || mode === "weighted-sum" ? mode : "max";
          lookaheadSeconds = numberSetting("map.terrain.proximityLookaheadSeconds", 1.5);
          proximityAnchor = settings.get("map.terrain.proximityAnchor");
          settingsDirty = false;
          proximityRevision++;
        }
        Vector3.TransformCoordinatesToRef(camera.globalPosition, worldToTiles, cameraInTiles);
        // The inverse view maps camera +Z (or -Z in a right-handed scene) to its gaze.
        if (gazeExponent > 0 && losWeight > 0) {
          cameraForward.set(0, 0, scene.useRightHandedSystem ? -1 : 1);
          if (typeof camera.getViewMatrix === "function") {
            camera.getViewMatrix().invertToRef(cameraWorld);
            Vector3.TransformNormalToRef(cameraForward, cameraWorld, cameraForward);
          }
          Vector3.TransformNormalToRef(cameraForward, worldToTiles, cameraForward);
          cameraForward.normalize();
        }
        const at = nowMs?.() ?? 0;
        updateTrajectory(eyeTrajectory, proximityAnchor === "focus" ? null : cameraInTiles, at, lookaheadSeconds);
        updateTrajectory(focusTrajectory, proximityAnchor === "eye" ? null : getProximityFocus?.() ?? nextFocus?.position ?? (hasDetailAnchor ? anchorInTiles : null), at, lookaheadSeconds);
        distinctFocusTrajectory = focusTrajectory.active && (!eyeTrajectory.active || !focusTrajectory.start.equals(eyeTrajectory.start) || !focusTrajectory.end.equals(eyeTrajectory.end));
        const projection = isOrthographic ? orthographicPixelSize : screenSpaceErrorDenominator;
        const oceanRev = getOceanRevision();
        if (eyeTrajectory.version !== measuredEyeVersion || focusTrajectory.version !== measuredFocusVersion
          || projection !== measuredProjection || isOrthographic !== measuredOrthographic || tiles.errorTarget !== measuredErrorTarget
          || oceanRev !== measuredOceanRevision) proximityRevision++;
        measuredEyeVersion = eyeTrajectory.version; measuredFocusVersion = focusTrajectory.version;
        measuredProjection = projection; measuredOrthographic = isOrthographic; measuredErrorTarget = tiles.errorTarget;
        measuredOceanRevision = oceanRev;
      }
      if (nextFocus) {
        focus = nextFocus;
        focusInTiles.set(nextFocus.position.x, nextFocus.position.y, nextFocus.position.z);
        const focusAlt = ecefToGeodetic(focusInTiles.x, focusInTiles.y, focusInTiles.z).altMeters;
        focusAltMeters = Number.isFinite(focusAlt) ? Math.max(1, Math.abs(focusAlt)) : 1;
        Vector3.TransformCoordinatesToRef(camera.globalPosition, worldToTiles, cameraInTiles);
        focusMinDistance = Vector3.Distance(cameraInTiles, focusInTiles);
        const finest = nextFocus.finestErrorPx ?? tiles.errorTarget;
        focusErrorScale = tiles.errorTarget / Math.max(tiles.errorTarget, finest);
        const lift = 1 + focusMinDistance / Math.max(1, focusInTiles.length());
        focusViewer = { x: focusInTiles.x * lift, y: focusInTiles.y * lift, z: focusInTiles.z * lift };
      }
    }
    // Rays from a perspective eye: an orthographic view's rays are parallel, so no point's horizon applies.
    horizonCull = false;
    if (camera && settings.get(HORIZON_CULL_ID) === true && camera.getProjectionMatrix().m[15] !== 1) {
      tiles.group.getWorldMatrix().invertToRef(worldToTiles);
      Vector3.TransformCoordinatesToRef(camera.globalPosition, worldToTiles, horizonEye);
      horizonCull = true;
    }
    if (!proximityEnabled) {
      eyeTrajectory.at = focusTrajectory.at = Number.NaN;
      if (eyeTrajectory.active) eyeTrajectory.version++;
      if (focusTrajectory.active) focusTrajectory.version++;
      eyeTrajectory.active = focusTrajectory.active = false;
    }
    nativeUpdate();
    if (prediction) warmCandidate(candidate);
    candidate = null;
    prediction = undefined;
  };

  const errorAt = (tile: TileWithBabylonBounds, distance: number, requestLoad: boolean, seaMinDistance = 0): number => {
    const geometricError = effectiveGeometricError(tile, requestLoad);
    if (isOrthographic) return geometricError / orthographicPixelSize;
    let effectiveDistance = distance;
    if (seaMinDistance > 0 && effectiveDistance < seaMinDistance && isOceanTile(tile, requestLoad)) {
      effectiveDistance = seaMinDistance;
    }
    return effectiveDistance === 0 ? Infinity : geometricError / (effectiveDistance * screenSpaceErrorDenominator);
  };

  // Within each interval between local box-face crossings, clamping is affine.
  // Its world-space squared distance is a quadratic, so testing its minimum in
  // at most seven intervals gives the exact segment distance, including scaled
  // and sheared affine boxes, using the adapter's own clamping convention.
  const boxCapsuleDistance = (trajectory: typeof eyeTrajectory, box: NonNullable<TileWithBabylonBounds["engineData"]["boundingVolume"]["obb"]>): number => {
    const start = trajectory.start, end = trajectory.end;
    Vector3.TransformCoordinatesToRef(start, box.inverseTransform!, boxStart);
    Vector3.TransformCoordinatesToRef(end, box.inverseTransform!, boxEnd);
    const sx = boxStart.x, sy = boxStart.y, sz = boxStart.z;
    const dx = boxEnd.x - sx, dy = boxEnd.y - sy, dz = boxEnd.z - sz;
    const wx = end.x - start.x, wy = end.y - start.y, wz = end.z - start.z;
    const min = box.min!, max = box.max!, matrix = box.transform!.m;
    boxBreaks[0] = 0; boxBreaks[1] = 1;
    let count = 2;
    for (let axis = 0; axis < 3; axis++) {
      const origin = axis === 0 ? sx : axis === 1 ? sy : sz;
      const delta = axis === 0 ? dx : axis === 1 ? dy : dz;
      if (delta === 0) continue;
      for (let side = 0; side < 2; side++) {
        const bound = side === 0 ? min : max;
        const crossing = ((axis === 0 ? bound.x : axis === 1 ? bound.y : bound.z) - origin) / delta;
        if (!(crossing > 0 && crossing < 1)) continue;
        let insertion = count;
        while (insertion > 0 && boxBreaks[insertion - 1] > crossing) { boxBreaks[insertion] = boxBreaks[insertion - 1]; insertion--; }
        boxBreaks[insertion] = crossing; count++;
      }
    }
    let best = Infinity, bestFraction = 0;
    for (let interval = 1; interval < count; interval++) {
      const low = boxBreaks[interval - 1], high = boxBreaks[interval], middle = (low + high) / 2;
      const mx = sx + dx * middle, my = sy + dy * middle, mz = sz + dz * middle;
      const cx = mx < min.x ? min.x : mx > max.x ? max.x : sx;
      const cy = my < min.y ? min.y : my > max.y ? max.y : sy;
      const cz = mz < min.z ? min.z : mz > max.z ? max.z : sz;
      const cdx = mx < min.x || mx > max.x ? 0 : dx;
      const cdy = my < min.y || my > max.y ? 0 : dy;
      const cdz = mz < min.z || mz > max.z ? 0 : dz;
      const ax = start.x - (cx * matrix[0] + cy * matrix[4] + cz * matrix[8] + matrix[12]);
      const ay = start.y - (cx * matrix[1] + cy * matrix[5] + cz * matrix[9] + matrix[13]);
      const az = start.z - (cx * matrix[2] + cy * matrix[6] + cz * matrix[10] + matrix[14]);
      const bx = wx - (cdx * matrix[0] + cdy * matrix[4] + cdz * matrix[8]);
      const by = wy - (cdx * matrix[1] + cdy * matrix[5] + cdz * matrix[9]);
      const bz = wz - (cdx * matrix[2] + cdy * matrix[6] + cdz * matrix[10]);
      const denominator = bx * bx + by * by + bz * bz;
      const fraction = denominator > 0 ? Math.max(low, Math.min(high, -(ax * bx + ay * by + az * bz) / denominator)) : low;
      const rx = ax + bx * fraction, ry = ay + by * fraction, rz = az + bz * fraction;
      const squared = rx * rx + ry * ry + rz * rz;
      if (squared < best) { best = squared; bestFraction = fraction; }
      if (best === 0) break;
    }
    closestAnchor.set(start.x + wx * bestFraction, start.y + wy * bestFraction, start.z + wz * bestFraction);
    return Math.sqrt(best);
  };

  // Spheres use exact projection; the installed box contract uses the analytic
  // path above. Unknown/custom volumes retain the convex-distance fallback.
  const capsuleDistance = (tile: TileWithBabylonBounds, trajectory: typeof eyeTrajectory, radius = radiusMeters): number => {
    const volume = tile.engineData.boundingVolume;
    const start = trajectory.start, end = trajectory.end;
    const dx = end.x - start.x, dy = end.y - start.y, dz = end.z - start.z;
    const lengthSquared = dx * dx + dy * dy + dz * dz;
    let fraction = 0;
    const sphere = tileSphere(tile);
    if (sphere && lengthSquared > 0) {
      fraction = Math.max(0, Math.min(1, ((sphere.center.x - start.x) * dx + (sphere.center.y - start.y) * dy + (sphere.center.z - start.z) * dz) / lengthSquared));
    }
    closestAnchor.set(start.x + fraction * dx, start.y + fraction * dy, start.z + fraction * dz);
    if (sphere && Math.hypot(closestAnchor.x - sphere.center.x, closestAnchor.y - sphere.center.y, closestAnchor.z - sphere.center.z) - sphere.radius > radius) return Infinity;
    const projectedDistance = volume.distanceToPoint(closestAnchor);
    if (projectedDistance === 0 || lengthSquared === 0 || (volume.sphere && !volume.obb)) return projectedDistance;
    const box = volume.obb;
    if (!volume.sphere && box?.min && box.max && box.transform && box.inverseTransform
      && box.transform.m[3] === 0 && box.transform.m[7] === 0 && box.transform.m[11] === 0 && box.transform.m[15] === 1) return boxCapsuleDistance(trajectory, box);
    let low = 0, high = 1;
    let best = projectedDistance;
    let bestFraction = fraction;
    const startDistance = volume.distanceToPoint(start);
    if (startDistance < best) { best = startDistance; bestFraction = 0; }
    const endDistance = volume.distanceToPoint(end);
    if (endDistance < best) { best = endDistance; bestFraction = 1; }
    if (best === 0) {
      closestAnchor.copyFrom(bestFraction === 0 ? start : end);
      return 0;
    }
    for (let iteration = 0; iteration < 48; iteration++) {
      const left = low + (high - low) / 3, right = high - (high - low) / 3;
      capsulePoint.set(start.x + left * dx, start.y + left * dy, start.z + left * dz);
      const leftDistance = volume.distanceToPoint(capsulePoint);
      capsulePoint.set(start.x + right * dx, start.y + right * dy, start.z + right * dz);
      const rightDistance = volume.distanceToPoint(capsulePoint);
      if (leftDistance < best) { best = leftDistance; bestFraction = left; }
      if (rightDistance < best) { best = rightDistance; bestFraction = right; }
      if (best === 0) break;
      if (leftDistance < rightDistance) high = right;
      else low = left;
    }
    closestAnchor.set(start.x + bestFraction * dx, start.y + bestFraction * dy, start.z + bestFraction * dz);
    return best;
  };

  const proximityError = (tile: TileWithBabylonBounds, trajectory: typeof eyeTrajectory, target: TileViewErrorTarget): number => {
    if (!trajectory.active) return 0;
    const distance = capsuleDistance(tile, trajectory);
    if (distance > radiusMeters) return 0;
    const sphere = tileSphere(tile);
    if (sphere && isSphereBelowHorizon(closestAnchor, sphere.center, sphere.radius)) return 0;
    const u = Math.max(0, Math.min(1, (distance - coreMeters) / Math.max(1, radiusMeters - coreMeters)));
    const geometricError = effectiveGeometricError(tile, true);
    const sea = isOceanTile(tile, true);
    let proxDistance = Math.max(1, distance);
    if (sea) {
      const closestAlt = ecefToGeodetic(closestAnchor.x, closestAnchor.y, closestAnchor.z).altMeters;
      if (Number.isFinite(closestAlt)) proxDistance = Math.max(proxDistance, Math.abs(closestAlt));
    }
    let error = proximityWeight === 0 ? 0 : proximityWeight * (1 - u ** falloffExponent) * errorAt(tile, proxDistance, true);
    if (distance <= coreMeters) error = Math.max(error, tiles.errorTarget * (geometricError / maxProximityErrorPx));
    target.inView = true;
    target.distanceFromCamera = Math.min(target.distanceFromCamera, distance);
    return error;
  };

  const applyRegions = (tile: TileWithBabylonBounds, target: TileViewErrorTarget): void => {
    for (const demand of regions) {
      const distance = (point: Vector3) => tile.engineData.boundingVolume.distanceToPoint(point);
      const priority = terrainRegionPriority(demand, distance);
      const support = terrainRegionSupportPriority(demand, distance);
      if (priority === null && support === null) continue;
      const supportTarget = demand.region.ground?.googleErrorMeters ?? demand.minimum.googleErrorMeters;
      const errorMeters = priority === null ? supportTarget
        : support === null ? demand.final.googleErrorMeters
          : Math.min(demand.final.googleErrorMeters, supportTarget);
      target.inView = true;
      // Metres of geometric error, explicitly independent of camera SSE.
      target.error = Math.max(target.error, tiles.errorTarget * effectiveGeometricError(tile, true) / errorMeters * 1.001);
      // Sphere first; the cone follows predicted time to arrival.
      target.distanceFromCamera = Math.min(target.distanceFromCamera, priority ?? support!);
    }
    const candidateUri = privateUris.get(tile) ?? tile.content?.uri;
    if (!prediction || target.inView || !candidateUri || tile.geometricError > prediction.predictionErrorMeters
      || !/\.glb(?:\?|$)/.test(candidateUri) || tried.has(tile) || tiles.lruCache.has(tile)) return;
    const distance = capsuleDistance(tile, predicted, prediction.predictionRadiusMeters);
    if (distance > prediction.predictionRadiusMeters) return;
    const sphere = tileSphere(tile);
    if (sphere && isSphereBelowHorizon(closestAnchor, sphere.center, sphere.radius)) return;
    // Observe the traversal without making tiles visible, refining parents or
    // admitting siblings. Only the closest predicted arrival competes for IO.
    const arrival = Vector3.Distance(predicted.start, closestAnchor);
    if (arrival > 0 && arrival + distance < bestDistance) {
      bestDistance = arrival + distance;
      candidate = tile;
    }
  };

  renderer.calculateTileViewError = (tile, target) => {
    nativeCalculateTileViewError(tile, target);
    // The view's own result only: an anchor, focus region, proximity or aircraft region below adds tiles as before.
    if (horizonCull && target.inView) {
      const sphere = tileSphere(tile);
      if (sphere && isSphereBelowHorizon(horizonEye, sphere.center, sphere.radius)) target.inView = false;
    }
    if (hasDetailAnchor) {
      const distance = tile.engineData.boundingVolume.distanceToPoint(anchorInTiles);
      target.distanceFromCamera = distance;
      target.error = errorAt(tile, distance, target.inView, anchorAltMeters);
    }
    if (focus) {
      const distance = tile.engineData.boundingVolume.distanceToPoint(focusInTiles);
      const sphere = focus.horizonCull ? tileSphere(tile) : null;
      const hidden = sphere !== null && isSphereBelowHorizon(focusViewer, sphere.center, sphere.radius);
      const within = !hidden && distance <= focus.radiusMeters;
      const focusError = errorAt(tile, Math.max(1, distance, focusMinDistance), within, focusAltMeters) * focusErrorScale;
      if (focus.mode === "around") {
        // Every tile the point can see takes part; only those within the radius refine.
        target.inView = !hidden;
        target.error = within ? focusError : 0;
        target.distanceFromCamera = distance;
      } else if (within) {
        target.inView = true;
        target.error = Math.max(target.error, focusError);
        target.distanceFromCamera = Math.min(target.distanceFromCamera, distance);
      }
    }
    if (!proximityEnabled) { applyRegions(tile, target); return; }
    let gaze = 1;
    const sphere = target.inView && losWeight > 0 && gazeExponent > 0 ? tileSphere(tile) : null;
    if (sphere) {
      const obb = tile.engineData.boundingVolume.obb;
      if (obb?.clampPoint) {
        obb.clampPoint(cameraInTiles, closestPoint);
        closestPoint.subtractInPlace(cameraInTiles);
      } else {
        closestPoint.set(sphere.center.x - cameraInTiles.x, sphere.center.y - cameraInTiles.y, sphere.center.z - cameraInTiles.z);
        if (closestPoint.length() <= sphere.radius) closestPoint.setAll(0);
      }
      const length = closestPoint.length();
      const cosine = length > 0 ? Vector3.Dot(cameraForward, closestPoint) / length : 1;
      gaze = Math.max(peripheralFloor, Math.max(0, cosine) ** gazeExponent);
    }
    const losError = target.inView && losWeight > 0 ? losWeight * gaze * target.error : 0;
    let cached = proximityMeasures.get(tile);
    if (!cached || cached.revision !== proximityRevision || cached.volume !== tile.engineData.boundingVolume
      || cached.measure !== tile.engineData.boundingVolume.distanceToPoint || cached.geometricError !== tile.geometricError) {
      proximityTarget.inView = false; proximityTarget.distanceFromCamera = Infinity;
      const proxError = Math.max(proximityError(tile, eyeTrajectory, proximityTarget), distinctFocusTrajectory ? proximityError(tile, focusTrajectory, proximityTarget) : 0);
      if (!cached) { cached = { revision: 0, volume: tile.engineData.boundingVolume, measure: tile.engineData.boundingVolume.distanceToPoint, geometricError: 0, inView: false, error: 0, distance: Infinity }; proximityMeasures.set(tile, cached); }
      cached.revision = proximityRevision; cached.volume = tile.engineData.boundingVolume; cached.measure = tile.engineData.boundingVolume.distanceToPoint; cached.geometricError = tile.geometricError;
      cached.inView = proximityTarget.inView; cached.error = proxError; cached.distance = proximityTarget.distanceFromCamera;
    }
    if (cached.inView) { target.inView = true; target.distanceFromCamera = Math.min(target.distanceFromCamera, cached.distance); }
    const proxError = cached.error;
    target.error = blendTerrainErrors(losError, proxError, blendMode, blendPower);
    applyRegions(tile, target);
  };
  return () => { settingsDirty = true; };
}

function normaliseTerrainDetailTarget(errorTarget: number | null): number | null {
  if (errorTarget === null || !Number.isFinite(errorTarget)) return null;
  return Math.max(MIN_TERRAIN_ERROR_TARGET, Math.min(MAX_TERRAIN_ERROR_TARGET, errorTarget));
}

function credentialOf(options: GoogleTilesRuntimeOptions): GoogleTilesCredential {
  if (options.credential) return options.credential;
  return { kind: "device-key", apiKey: options.apiKey ?? "" };
}

function isTilesRoot(uri: string, rootUrl: string): boolean {
  try {
    return new URL(uri).href === new URL(rootUrl).href || new URL(uri, rootUrl).pathname.endsWith("/v1/3dtiles/root.json");
  } catch {
    return uri === rootUrl;
  }
}

interface TileCopyrightEvent {
  tile?: { engineData?: { metadata?: { asset?: { copyright?: string } } } };
  visible?: boolean;
}

interface HostedTileSet {
  errorTarget: number;
  visibleTiles: { size: number };
  addEventListener(type: string, listener: (event: TileCopyrightEvent) => void): void;
  removeEventListener(type: string, listener: (event: TileCopyrightEvent) => void): void;
}

/** Fetches tiles with the account token and keeps Google's copyright line, without putting the token on the query. */
function createHostedTilesPlugin(credential: Extract<GoogleTilesCredential, { kind: "hosted" }>, fetchImpl: typeof fetch,
  session: ReturnType<typeof createHostedTileSession> | undefined) {
  const root = new URL(credential.rootUrl);
  const counts = new Map<string, number>();
  const attribution = { value: "", type: "string", collapsible: true };
  let bound: ((event: TileCopyrightEvent) => void) | null = null;
  let boundTiles: HostedTileSet | null = null;
  const plugin = {
    name: "FOSS_EARTH_HOSTED_TILES",
    tiles: null as HostedTileSet | null,
    init(tiles: HostedTileSet) {
      tiles.errorTarget = 20;
      plugin.tiles = tiles;
      bound = event => {
        const line = event.tile?.engineData?.metadata?.asset?.copyright ?? "";
        if (!line) return;
        for (const credit of line.split(";")) {
          const next = (counts.get(credit) ?? 0) + (event.visible ? 1 : -1);
          if (next <= 0) counts.delete(credit);
          else counts.set(credit, next);
        }
      };
      boundTiles = tiles;
      tiles.addEventListener("tile-visibility-change", bound);
    },
    getAttributions(target: { value: string; type: string; collapsible: boolean }[]) {
      if (!plugin.tiles || plugin.tiles.visibleTiles.size === 0) return;
      attribution.value = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([credit]) => credit).join("; ");
      target.push(attribution);
    },
    async fetchData(uri: string, init?: RequestInit): Promise<Response> {
      const url = new URL(uri, root);
      if (url.origin !== root.origin || !url.pathname.startsWith("/v1/3dtiles/")) throw new Error("Unrecognized hosted tile origin or path.");
      url.searchParams.delete("key");
      const load = async (refresh: boolean): Promise<Response> => {
        let authorization: string;
        try { authorization = await credential.authorization(refresh ? { refresh: true } : undefined); }
        catch (error) { session?.reset(); throw error; }
        if (!authorization.startsWith("Bearer ") || authorization.trim().length < "Bearer ".length + 8) {
          session?.reset();
          throw new Error("Sign in again to use Google 3D Tiles.");
        }
        const headers = new Headers(init?.headers);
        headers.set("Authorization", authorization);
        const request: RequestInit = { ...init, headers, credentials: "omit", redirect: "error" };
        return session ? session.request(url, request, authorization, fetchImpl) : fetchImpl(url, request);
      };
      let response = await load(false);
      if (response.status === 401) response = await load(true);
      if (response.status === 401) throw new Error("Sign in again to use Google 3D Tiles.");
      if (response.status === 402) throw new Error("Google 3D Tiles are paused until the budget resets. Flat maps still work.");
      return response;
    },
    dispose() {
      if (bound && boundTiles) boundTiles.removeEventListener("tile-visibility-change", bound);
      bound = null;
      boundTiles = null;
      plugin.tiles = null;
    },
  };
  return plugin;
}

const NOT_SEA: TileOceanClassification = Object.freeze({ sea: false, mode: "land", radius: 0 });
const GOOGLE_OCEAN_MASK_MAX_IN_FLIGHT = 8;

export function createGoogleTilesRuntime(options: GoogleTilesRuntimeOptions): SettledGoogleTilesRuntime {
  const {
    scene,
    onLoadError,
    onLoadStart,
    onLoadEnd,
  } = options;
  const credential = credentialOf(options);
  const apiKey = credential.kind === "device-key" ? credential.apiKey.trim() : "";
  if (credential.kind === "device-key" && !apiKey) {
    throw new Error("Google Maps API key is empty.");
  }
  const rootUrl = credential.kind === "hosted" ? credential.rootUrl : GOOGLE_3D_TILES_ROOT_URL;

  const drawableLifetime = options.createAbortController();
  const tiles = options.createTilesRenderer(rootUrl, scene);
  const work = createNativeMapSettlement();
  const setupCleanup: (() => void)[] = [() => work.close(), () => drawableLifetime.abort(), () => tiles.dispose()];
  try {
  // Queue removal can reject its outer promise before an already running native
  // callback finishes. Track both; never use queue counters as retirement proof.
  const childQueue = (tiles as GoogleTilesRenderer & { processNodeQueue?: GoogleTilesRenderer["parseQueue"] }).processNodeQueue;
  for (const queue of [tiles.downloadQueue, tiles.parseQueue, ...(childQueue ? [childQueue] : [])]) {
    if (typeof queue.add !== "function") continue; // Legacy CPU doubles have no runnable queue.
    const add = queue.add.bind(queue);
    queue.add = (item, callback) => work.track(add(item, value => work.run(() => callback(value))));
    setupCleanup.push(() => queue.removeByFilter?.(() => true));
  }
  // Present in the installed 0.4.24 implementation, absent in its declarations.
  const rootOwner = tiles as GoogleTilesRenderer & { loadRootTileset?: () => Promise<unknown> };
  if (typeof rootOwner.loadRootTileset === "function") {
    const root = rootOwner.loadRootTileset.bind(tiles);
    rootOwner.loadRootTileset = () => work.run(async () => {
      try { return await root(); }
      catch (error) { throw safeGoogleTileError(error, "renderer"); }
    });
  }
  const settings = options.settings;
  let suspended = false;
  let disposed = false;
  let inTilesUpdate = false;
  const requestWork = (): void => {
    if (disposed || suspended) return;
    (options.requestWork ?? options.requestRender)?.();
  };
  const payloadHost = options.responseRealm.payloadHost;
  const hostedSession = credential.kind === "hosted" && payloadHost
    ? createHostedTileSession(rootUrl, payloadHost, (callback, ms) => payloadHost.after(callback, ms)) : undefined;
  if (hostedSession) setupCleanup.push(hostedSession.dispose);
  // 0.4.24 releases a network slot at response headers. Count bodies still
  // arriving and the entire parse queue when admitting the next batch.
  const downloads = tiles.downloadQueue;
  const state = (tiles as unknown as { stats?: { queued: number; downloading: number; parsing: number } }).stats;
  let held = false;
  if (hostedSession && state && typeof downloads.tryRunJobs === "function") {
    const run = downloads.tryRunJobs.bind(downloads);
    downloads.tryRunJobs = () => {
      const limit = hostedSession.current()?.maxBufferedModels;
      hostedSession.reserveDemand(state.downloading + state.parsing + state.queued);
      if (!limit || suspended || disposed) { held = false; return run(); }
      const configured = downloads.maxJobs;
      const running = (downloads as unknown as { currJobs: number }).currJobs;
      const slots = Math.max(0, limit - state.downloading - state.parsing);
      const cap = Math.min(configured, running + slots);
      held = cap < configured;
      downloads.maxJobs = cap;
      try { run(); } finally { downloads.maxJobs = configured; }
    };
  }
  function resumeHeldDownloads() {
    if (!held || suspended || disposed) return;
    const limit = hostedSession?.current()?.maxBufferedModels;
    if (!limit || (state && state.downloading + state.parsing < limit)) {
      held = false;
      downloads.scheduleJobRun();
      if (!inTilesUpdate) requestWork();
    }
  }

  const oceanEnabled = (): boolean =>
    Boolean(options.coastline || options.createTerrainLoader) && (settings.has("map.ocean") ? settings.get("map.ocean") !== "off" : true);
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
  let oceanLoader: GoogleOceanTerrainLoaderPort | null = null;
  let oceanMask: GoogleOceanMask | null = null;
  let oceanRevision = 0;
  let oceanSyncPending = false;
  let refreshViewSettings: () => void = () => {};
  const loadedModels = new Map<Tile, TransformNode>();
  let budget: ReturnType<typeof createTileTextureBudget> | undefined;
  let budgetGrant: HostedTileLimits | undefined;
  function trimUnusedModels() {
    const grant = hostedSession?.current();
    if (grant !== budgetGrant) {
      budgetGrant = grant;
      budget = grant?.maxGpuBytes && grant.maxEvictions && grant.maxEvictionChecks
        ? createTileTextureBudget(tiles, grant) : undefined;
      if (budget) for (const [tile, model] of loadedModels) budget.loaded(tile, model);
    }
    budget?.trim();
  }
  const oceanNowMs = options.nowMs ?? (typeof performance !== "undefined" && typeof performance.now === "function" ? () => performance.now() : Date.now);
  const tileOceanCache = new WeakMap<Tile, { revision: number; maskVersion: number; bufferMeters: number; minFetchDepth: number; enabled: boolean; requested: boolean; sea: boolean; mode: OceanSurfaceMode; radius: number; retryAt: number }>();
  const tileRectCache = new WeakMap<Tile, ReturnType<typeof googleBoundsMercatorRect>>();

  const syncModelOcean = (model: TransformNode, mode: OceanSurfaceMode): boolean => {
    let changed = false;
    for (const mesh of model.getChildMeshes()) {
      const material = mesh.material;
      if (!material) continue;
      // Never attach OceanSurfaceMaterialPlugin lazily after first draw: all Google tile
      // materials attach it in one fixed order before compilation so their UBO layouts match.
      const plugin = getOceanSurfacePlugin(material);
      if (plugin?.setOceanMode(mode, mode !== "land" ? GOOGLE_OCEAN_COLOR : undefined)) changed = true;
    }
    return changed;
  };

  const syncLoadedModelsOcean = (): void => {
    for (const [tile, model] of loadedModels) {
      syncModelOcean(model, classifyTile(tile, false).mode);
    }
  };

  const handleOceanMaskLoaded = (): void => {
    if (disposed) return;
    oceanRevision += 1;
    if (suspended || !oceanEnabled()) {
      if (suspended) oceanSyncPending = true;
      return;
    }
    syncLoadedModelsOcean();
    refreshViewSettings();
    options.onSurfaceChange?.("status");
    options.requestRender?.();
  };

  const handleOceanSaturationCleared = (): void => {
    if (disposed) return;
    oceanRevision += 1;
    if (suspended || !oceanEnabled()) {
      if (suspended) oceanSyncPending = true;
      return;
    }
    refreshViewSettings();
    options.requestRender?.();
  };

  const ensureOceanMask = (): GoogleOceanMask | null => {
    if (disposed || options.coastline || !oceanEnabled() || !options.createTerrainLoader) return null;
    if (oceanMask) return oceanMask;
    const loader = options.createTerrainLoader(MAPTERHORN, options.onDownloadBytes, false);
    loader.setPaused?.(suspended);
    oceanLoader = loader;
    const mask = createGoogleOceanMask({
      loadGrid: tile => work.run(() => loader.load(tile)),
      zoom: Math.min(GOOGLE_OCEAN_MASK_ZOOM, MAPTERHORN.maxZoom),
      maxInFlight: GOOGLE_OCEAN_MASK_MAX_IN_FLIGHT,
      nowMs: oceanNowMs,
      onMaskLoaded: handleOceanMaskLoaded,
      onSaturationCleared: handleOceanSaturationCleared,
    });
    oceanMask = mask;
    return mask;
  };

  const classifyTile = (tile: Tile, requestLoad: boolean): TileOceanClassification => {
    const enabled = oceanEnabled();
    if (!enabled || disposed) return NOT_SEA;
    const bounded = tile as TileWithBabylonBounds;
    if (options.coastline) {
      const coastlineRev = options.coastline.getRevision();
      const bufferMeters = coastBufferMeters();
      const minFetchDepth = minFetchDepthMeters();
      const cached = tileOceanCache.get(tile);
      if (
        cached
        && cached.revision === oceanRevision
        && cached.maskVersion === coastlineRev
        && cached.bufferMeters === bufferMeters
        && cached.minFetchDepth === minFetchDepth
        && cached.enabled === enabled
      ) {
        return cached;
      }
      const sphere = tileSphere(bounded);
      if (!sphere) return NOT_SEA;
      let rect = tileRectCache.get(tile);
      if (rect === undefined) {
        const obbPoints = bounded.engineData?.boundingVolume?.obb?.points;
        rect = googleBoundsMercatorRect({
          sphereCenter: sphere.center,
          sphereRadius: sphere.radius,
          obbPoints: obbPoints && obbPoints.length > 0 ? obbPoints : undefined,
        });
        tileRectCache.set(tile, rect);
      }
      // Hemisphere/global roots or polar volumes (rect === null) keep refining
      // normally (sea: false) while shading with the global coastline SDF mask.
      const mode: OceanSurfaceMode = rect
        ? options.coastline.classifyMercatorBounds(rect.u0, rect.u1, rect.v0, rect.v1, bufferMeters, minFetchDepth)
        : "coastal";
      const sea = mode === "ocean";
      const entry = {
        revision: oceanRevision,
        maskVersion: coastlineRev,
        bufferMeters,
        minFetchDepth,
        enabled,
        requested: true,
        sea,
        mode,
        radius: sphere.radius,
        retryAt: Infinity,
      };
      tileOceanCache.set(tile, entry);
      return entry;
    }
    const allowRequest = requestLoad && !suspended;
    const mask = allowRequest ? ensureOceanMask() : oceanMask;
    if (!mask) return NOT_SEA;
    const now = oceanNowMs();
    const currentMaskVersion = mask.getVersion();
    const cached = tileOceanCache.get(tile);
    if (
      cached
      && cached.revision === oceanRevision
      && cached.maskVersion === currentMaskVersion
      && cached.enabled === enabled
      && (!allowRequest || cached.sea || (cached.requested && now < cached.retryAt))
    ) {
      return cached;
    }
    const sphere = tileSphere(bounded);
    if (!sphere) return NOT_SEA;
    const obbPoints = bounded.engineData?.boundingVolume?.obb?.points;
    const sea = mask.classify({
      sphereCenter: sphere.center,
      sphereRadius: sphere.radius,
      obbPoints: obbPoints && obbPoints.length > 0 ? obbPoints : undefined,
    }, allowRequest, now);
    const saturated = allowRequest && mask.getStats().pendingTiles >= GOOGLE_OCEAN_MASK_MAX_IN_FLIGHT;
    const entry = {
      revision: oceanRevision,
      maskVersion: mask.getVersion(),
      bufferMeters: 0,
      minFetchDepth: 0,
      enabled,
      requested: allowRequest && !saturated,
      sea,
      mode: (sea ? "ocean" : "land") as OceanSurfaceMode,
      radius: sphere.radius,
      retryAt: sea ? Infinity : mask.getNextRetryAt(now),
    };
    tileOceanCache.set(tile, entry);
    return entry;
  };

  const isOceanTile = (tile: Tile, requestLoad = false): boolean => classifyTile(tile, requestLoad).sea;

  const effectiveGeometricError = (tile: Tile, requestLoad: boolean): number => {
    if (!(tile.geometricError > 0)) return tile.geometricError;
    const info = classifyTile(tile, requestLoad);
    if (!info.sea) return tile.geometricError;
    return Math.min(tile.geometricError, googleOceanTileErrorMeters(info.radius));
  };

  let proximityOceanEpoch = 0;
  let lastObservedOceanRevision = -1;
  let lastObservedMaskVersion = -1;
  let lastObservedBufferMeters = -1;
  let lastObservedMinFetchDepth = -1;
  let lastObservedRetryAt = Infinity;
  const getOceanMeasureRevision = (): number => {
    if (options.coastline) {
      const coastlineRev = options.coastline.getRevision();
      const bufferMeters = coastBufferMeters();
      const minFetchDepth = minFetchDepthMeters();
      if (
        oceanRevision !== lastObservedOceanRevision
        || coastlineRev !== lastObservedMaskVersion
        || bufferMeters !== lastObservedBufferMeters
        || minFetchDepth !== lastObservedMinFetchDepth
      ) {
        proximityOceanEpoch += 1;
        lastObservedOceanRevision = oceanRevision;
        lastObservedMaskVersion = coastlineRev;
        lastObservedBufferMeters = bufferMeters;
        lastObservedMinFetchDepth = minFetchDepth;
      }
      return proximityOceanEpoch;
    }
    const mask = oceanMask;
    const maskVersion = mask?.getVersion() ?? 0;
    const now = oceanNowMs();
    if (
      oceanRevision !== lastObservedOceanRevision
      || maskVersion !== lastObservedMaskVersion
      || now >= lastObservedRetryAt
    ) {
      proximityOceanEpoch += 1;
      lastObservedOceanRevision = oceanRevision;
      lastObservedMaskVersion = maskVersion;
      lastObservedRetryAt = mask ? mask.getNextRetryAt(now) : Infinity;
    }
    return proximityOceanEpoch;
  };

  setupCleanup.push(() => { oceanMask?.dispose(); oceanLoader?.dispose(); loadedModels.clear(); });

  // Material plugins invalidate Babylon's draw cache and can start a new
  // shader compile. Install them while the parent still covers this tile.
  const preparedModes = new WeakMap<TransformNode, OceanSurfaceMode>();
  const prepareModel = (tile: Tile, model: TransformNode, mode: OceanSurfaceMode) => {
    const meshes = model.getChildMeshes();
    for (const mesh of meshes) {
      mesh.metadata = { ...mesh.metadata, googleGeometricErrorMeters: tile.geometricError };
      // Attach OceanSurface unconditionally in fixed order (250 < TerrainLight 300 < TerrainRegionHighlight 400)
      // when ocean support is wired, so land, coastal, and ocean tiles share an identical UBO layout and shader cache key.
      if (mesh.material && (options.coastline || options.createTerrainLoader)) {
        const oceanPlugin = attachOceanSurfacePlugin(mesh.material);
        if (mode !== "land") oceanPlugin?.setOceanMode(mode, GOOGLE_OCEAN_COLOR);
      }
      // Snow (255, off by default) joins only once turned on.
      if (mesh.material) noteTerrainSnowMaterial(mesh.material);
      // Attach WorldRasterOverlay (260) and TerrainHillshade (275) unconditionally in fixed order
      // (250 OceanSurface < 260 WorldRasterOverlay < 275 TerrainHillshade < 300 TerrainLight < 400 TerrainRegionHighlight).
      if (mesh.material) attachWorldRasterOverlayPlugin(mesh.material);
      if (mesh.material) attachTerrainHillshade(mesh.material);
      // A tile whose material comes unlit is shown under the sky's light on the ground, as 2D imagery is.
      if (mesh.material) options.lighting.followTerrainLight(mesh.material);
      // Its surface inside a shown aircraft region is tinted red.
      if (mesh.material) {
        attachTerrainRegionHighlight(mesh.material);
        attachTerrainDecal(mesh.material);
      }
    }
    return meshes;
  };
  prepareDrawableTiles(tiles, drawableLifetime.signal, options, work, (tile, model) => {
    const mode = classifyTile(tile, false).mode;
    preparedModes.set(model, mode);
    return prepareModel(tile, model, mode);
  });
  cacheNativeViewMeasurement(tiles, scene);
  applyOceanViewError(tiles, scene, oceanEnabled, classifyTile);
  const filterStandIns = createStandInFilter(tiles, scene, tile => isOceanTile(tile, false));
  const readLoadedError = observeLoadedError(tiles);
  let loadedErrorTarget: number | null = null;
  let loadedDistribution: DetailDistribution = unavailableDetailDistribution("google", "google", 1, "Loaded detail has not been measured.");
  const privateUris = new WeakMap<Tile, string>();
  refreshViewSettings = applyViewMeasure(
    tiles,
    scene,
    options.getTerrainDetailAnchor,
    options.getFocus,
    options.settings,
    options.getProximityFocus,
    options.nowMs,
    options.getTerrainRegions,
    effectiveGeometricError,
    isOceanTile,
    getOceanMeasureRevision,
    hostedSession,
    privateUris,
    (url, backlog) => {
      if (!hostedSession || credential.kind !== "hosted") return;
      const pending = hostedSession.prefetch(url, backlog, options.createAbortController(),
        () => credential.authorization(), async (input, init) => {
          options.recordMapRequest(url.href);
          const response = await fetch(input, init);
          return options.onDownloadBytes ? measureMapResponse(response, options.onDownloadBytes, options.responseRealm) : response;
        });
      if (pending) work.track(pending);
    },
  );
  applyLoadingParameters(tiles, settings);
  const loadingIds = new Set<string>(GOOGLE_LOADING_IDS);
  let appliedOcean = oceanEnabled();
  let appliedCoastBuffer = coastBufferMeters();
  let appliedMinFetchDepth = minFetchDepthMeters();
  const unsubscribeSettings = settings.subscribe(changed => {
    if (disposed) return;
    if ([...changed].some(id => loadingIds.has(id))) applyLoadingParameters(tiles, settings, suspended);
    for (const id of changed) if (id.startsWith("map.terrain.")) { refreshViewSettings(); break; }
    let oceanSettingChanged = false;
    if (changed.has("map.ocean")) {
      const nextOcean = oceanEnabled();
      if (nextOcean !== appliedOcean) {
        appliedOcean = nextOcean;
        oceanSettingChanged = true;
        if (nextOcean) {
          if (!suspended && !options.coastline) ensureOceanMask();
          oceanLoader?.setPaused?.(suspended);
        } else {
          oceanLoader?.setPaused?.(true);
        }
      }
    }
    if (changed.has("map.ocean.coastBufferMeters")) {
      const nextBuffer = coastBufferMeters();
      if (nextBuffer !== appliedCoastBuffer) {
        appliedCoastBuffer = nextBuffer;
        if (oceanEnabled()) oceanSettingChanged = true;
      }
    }
    if (changed.has("map.ocean.minFetchDepthMeters")) {
      const nextDepth = minFetchDepthMeters();
      if (nextDepth !== appliedMinFetchDepth) {
        appliedMinFetchDepth = nextDepth;
        if (oceanEnabled()) oceanSettingChanged = true;
      }
    }
    if (oceanSettingChanged) {
      oceanRevision += 1;
      if (suspended) {
        oceanSyncPending = true;
      } else {
        oceanSyncPending = false;
        syncLoadedModelsOcean();
        refreshViewSettings();
        options.onSurfaceChange?.("status");
        options.requestRender?.();
      }
    }
  });
  setupCleanup.push(unsubscribeSettings);
  const unsubscribeCoastline = options.coastline?.subscribe(() => {
    if (disposed) return;
    oceanRevision += 1;
    if (suspended || !oceanEnabled()) {
      if (suspended) oceanSyncPending = true;
      return;
    }
    syncLoadedModelsOcean();
    refreshViewSettings();
    options.onSurfaceChange?.("status");
    options.requestRender?.();
  }) ?? (() => {});
  setupCleanup.push(unsubscribeCoastline);
  tiles.fetchOptions.mode = "cors";
  // A reload reuses the browser's copies of models and child tilesets. Their
  // URLs carry the session the root issued, so the root is revalidated instead
  // (Google answers 304 for an unchanged dataset, keeping the cached root and
  // its session) and everything else comes from the cache first. The browser
  // still owns HTTP storage and no-store.
  tiles.fetchOptions.cache = "force-cache";
  // Traverse directly to the requested detail, so cached leaf models draw
  // without loading every coarse parent first. Newer renderer releases expose
  // this through loadAncestors. Older releases only expose optimizedLoadStrategy.
  if (typeof (tiles as GoogleTilesRenderer & { loadAncestors?: unknown }).loadAncestors === "boolean") {
    (tiles as GoogleTilesRenderer & { loadAncestors: boolean }).loadAncestors = false;
  } else {
    tiles.optimizedLoadStrategy = true;
  }

  const hostedPlugin = credential.kind === "hosted" ? createHostedTilesPlugin(credential, fetch, hostedSession) : null;
  const authPlugin = hostedPlugin ?? options.createAuthPlugin({
    apiToken: apiKey,
    // GoogleCloudAuth refreshes on every 4xx when enabled, including missing
    // tiles and rate limits. Renewal is handled below only for content 401/403.
    autoRefreshToken: false,
    useRecommendedSettings: true,
  });
  if (hostedPlugin) setupCleanup.push(() => hostedPlugin.dispose());
  // The plugin owns authentication and request dispatch. Wrap its response
  // rather than replacing authentication or patching global fetch.
  const downloader = authPlugin as GoogleCloudAuthPlugin & {
    fetchData(uri: string, options: RequestInit): Promise<Response>;
  };
  // A cached session expires while the browser still holds the root that
  // issued it. Renewal fetches that root with the failed request's options, so
  // it must skip the cache, or it gets the expired session back and every
  // uncached model keeps failing. Hosted sessions refresh through the account
  // token instead, so they have no Google refresh hook.
  const auth = (authPlugin as {
    auth?: {
      sessionToken?: string | null;
      refreshToken?: (init: RequestInit) => Promise<unknown>;
      _tokenRefreshPromise?: Promise<unknown> | null;
    };
  }).auth;
  let failedSessionToken: string | null = null;
  let pendingSessionRefresh: { sessionToken: string; promise: Promise<void> } | null = null;
  let lastSessionRefreshAt = Number.NEGATIVE_INFINITY;
  const refreshExpiredSession = (sessionToken: string, init: RequestInit): Promise<void> => {
    if (!auth?.refreshToken || auth.sessionToken !== sessionToken) return Promise.resolve();
    if (failedSessionToken === sessionToken) return Promise.resolve();
    if (pendingSessionRefresh?.sessionToken === sessionToken) return pendingSessionRefresh.promise;
    if (pendingSessionRefresh) return pendingSessionRefresh.promise;
    if (performance.now() - lastSessionRefreshAt < GOOGLE_SESSION_RENEWAL_COOLDOWN_MS) {
      failedSessionToken = sessionToken;
      return Promise.resolve();
    }
    lastSessionRefreshAt = performance.now();

    const promise = Promise.resolve().then(async () => {
      await auth.refreshToken!({
        ...init,
        cache: "reload",
        // A tile eviction must not cancel a renewal shared by other requests.
        signal: drawableLifetime.signal,
      });
      if (auth.sessionToken === sessionToken) failedSessionToken = sessionToken;
    }).catch(error => {
      failedSessionToken = sessionToken;
      throw error;
    }).finally(() => {
      if (pendingSessionRefresh?.promise === promise) pendingSessionRefresh = null;
    });
    pendingSessionRefresh = { sessionToken, promise };
    return promise;
  };
  if (auth?.refreshToken) {
    const refreshToken = auth.refreshToken.bind(auth);
    auth.refreshToken = init => refreshToken({
      ...init,
      cache: init.cache === "no-cache" ? "no-cache" : "reload",
    }).catch((error: unknown) => {
      if ("_tokenRefreshPromise" in auth) auth._tokenRefreshPromise = null;
      throw error;
    });
  }
  // Both supported renderer versions print tile.content.uri to the console
  // *before* dispatching load-error. Keep session-bearing paths off the public
  // tile. The renderer's URL hook restores the exact address for transport.
  const pluginHooks = authPlugin as {
    preprocessNode?: (tile: Tile, tilesetDir: string, parentTile: Tile | null) => void;
    preprocessURL?: (url: string, tile: Tile | null) => string;
  };
  const basePreprocessNode = pluginHooks.preprocessNode?.bind(authPlugin);
  const basePreprocessURL = pluginHooks.preprocessURL?.bind(authPlugin);
  Object.assign(authPlugin, {
    preprocessNode(tile: Tile, tilesetDir: string, parentTile: Tile | null) {
      basePreprocessNode?.(tile, tilesetDir, parentTile);
      const uri = tile.content?.uri;
      if (!uri || !tile.content || privateUris.has(tile)) return;
      privateUris.set(tile, uri);
      tile.content.uri = /\.json(?:[?#]|$)/i.test(uri) ? "tileset.json" : "model.glb";
    },
    preprocessURL(url: string, tile: Tile | null) {
      const uri = tile && privateUris.get(tile);
      const restored = uri ? new URL(uri, url).href : url;
      return basePreprocessURL ? basePreprocessURL(restored, tile) : restored;
    },
  });
  const stages = new Set<string>();
  const progress = (stage: "root" | "content" | "model") => {
    if (disposed || stages.has(stage)) return;
    stages.add(stage);
    options.onStartupProgress?.(stage);
  };
  const fetchData = downloader.fetchData.bind(downloader);
  downloader.fetchData = (uri, fetchOptions) => work.run(async () => {
    if (!hostedSession) options.recordMapRequest(uri);
    const root = isTilesRoot(uri, rootUrl);
    const cache: RequestCache | undefined = root ? "no-cache" : fetchOptions.cache;
    progress(root ? "root" : "content");
    let response: Response;
    let sessionAtStart = auth?.sessionToken ?? null;
    try {
      const signal = options.combineSignals([drawableLifetime.signal, ...(fetchOptions.signal ? [fetchOptions.signal] : [])]);
      if (root && !hostedSession && auth?.refreshToken && sessionAtStart === null) {
        // GoogleCloudAuth normally fetches root.json once to discover its
        // session, then fetches root.json again for the renderer. Use that
        // single revalidating response for both jobs. refreshToken checks
        // response.ok before parsing, so a cold 4xx is reported as one
        // bounded root failure instead of triggering another auth attempt.
        const tileset = await auth.refreshToken({ ...fetchOptions, cache: "no-cache", signal });
        response = new options.responseRealm.Response(JSON.stringify(tileset), {
          status: 200,
          headers: { "cache-control": "no-store", "content-type": "application/json" },
        });
      } else {
        // If another content failure is still renewing, wait for the session
        // to settle before recording which token this request will use.
        if (auth?._tokenRefreshPromise) await auth._tokenRefreshPromise;
        sessionAtStart = auth?.sessionToken ?? null;
        response = await fetchData(uri, { ...fetchOptions, cache, signal });
      }
    } catch (error) {
      throw safeGoogleTileError(error, "network");
    }
    let failure: Awaited<ReturnType<typeof readGoogleTileHttpFailure>> | null = null;
    if (!root && response instanceof options.responseRealm.Response && (response.status === 401 || response.status === 403) && auth?.refreshToken) {
      failure = await readGoogleTileHttpFailure(response);
      // A late response belongs to the token this request started with. The
      // shared session may already have advanced while that response arrived.
      const rejectedSession = sessionAtStart ?? auth.sessionToken ?? null;
      if (rejectedSession && failedSessionToken !== rejectedSession) {
        try {
          if (sessionAtStart === rejectedSession) await refreshExpiredSession(rejectedSession, fetchOptions);
          if (auth.sessionToken && auth.sessionToken !== rejectedSession && failedSessionToken !== auth.sessionToken) {
            response = await fetchData(uri, {
              ...fetchOptions,
              cache,
              signal: options.combineSignals([drawableLifetime.signal, ...(fetchOptions.signal ? [fetchOptions.signal] : [])]),
            });
            failure = null;
            if (response instanceof options.responseRealm.Response && (response.status === 401 || response.status === 403)) {
              // This token has already had its one retry. Later failures for it
              // stop here instead of causing another createSession request.
              failedSessionToken = auth.sessionToken;
            }
          }
        } catch (error) {
          throw safeGoogleTileError(error, "network");
        }
      }
    }
    if (hostedSession?.isHit(response)) return response;
    if (hostedSession) options.recordMapRequest(uri);
    if (response instanceof options.responseRealm.Response && !response.ok) {
      const { status, body } = failure ?? await readGoogleTileHttpFailure(response);
      throw new GoogleTileError(`HTTP ${status}. ${body ?? "Tile request failed."}`, status);
    }
    return options.onDownloadBytes ? measureMapResponse(response, options.onDownloadBytes, options.responseRealm) : response;
  });
  tiles.registerPlugin(authPlugin);
  // GoogleCloudAuthPlugin applies its recommended 20 px target while it is
  // registered. Preserve that runtime default so "restore" is exact even if
  // the dependency changes it in a later release.
  const defaultErrorTarget = tiles.errorTarget;
  let overrideErrorTarget: number | null = null;
  let surfaceRevision = 0;
  const handleNeedsUpdate = (): void => {
    if (disposed || suspended || inTilesUpdate) return;
    requestWork();
  };

  const handleSurfaceChange = (): void => {
    if (disposed) return;
    surfaceRevision += 1;
    options.onSurfaceChange?.("geometry");
  };

  const handleLoadStart = (): void => {
    if (disposed) return;
    options.log.info("[tiles] Google 3D tiles loading started");
    onLoadStart?.();
    if (!disposed) options.onSurfaceChange?.("loading");
  };

  const handleLoadEnd = (): void => {
    if (disposed) return;
    const visibleTiles = tiles.visibleTiles.size;
    const activeTiles = tiles.activeTiles.size;

    options.log.info("[tiles] Google 3D tiles loading completed", {
      visibleTiles,
      activeTiles,
    });

    onLoadEnd?.(visibleTiles, activeTiles);
    if (!disposed) options.onSurfaceChange?.("loading");
  };

  const handleLoadModel = (event: { scene: TransformNode; tile: Tile }): void => {
    if (disposed) return;
    progress("model");
    if (event.tile && event.scene) {
      loadedModels.set(event.tile, event.scene);
      budget?.loaded(event.tile, event.scene);
    }
    const mode = event.tile ? classifyTile(event.tile, false).mode : "land";
    const prepared = preparedModes.get(event.scene);
    // Adapters may also publish an already constructed model directly.
    if (prepared === undefined) prepareModel(event.tile, event.scene, mode);
    else if (prepared !== mode) syncModelOcean(event.scene, mode);
    preparedModes.delete(event.scene);
    options.onSurfaceChange?.("loading");
    if (!inTilesUpdate) requestWork();
  };
  const handleDisposeModel = (event: { tile?: Tile }): void => {
    if (event?.tile) {
      loadedModels.delete(event.tile);
      budget?.removed(event.tile);
    }
    handleSurfaceChange();
  };
  const handleAsyncLoadChange = (): void => {
    resumeHeldDownloads();
    if (!disposed) {
      options.onSurfaceChange?.("loading");
      if (!inTilesUpdate) requestWork();
    }
  };

  const handleLoadError = (event: { error: Error; url: string | URL }): void => {
    if (disposed) return;
    resumeHeldDownloads();
    const url = String(event.url);
    const report = describeGoogleTileFailure({
      error: event.error,
      url,
      resource: options.resourceTiming(url),
      online: options.online(),
      origin: options.origin(),
    });
    options.log.error("[tiles] Failed to load Google 3D tile resource", report);
    onLoadError?.(new Error(report), isTilesRoot(url, rootUrl) ? "root" : "content");
    if (!disposed) options.onSurfaceChange?.("loading");
  };

  tiles.addEventListener("needs-update", handleNeedsUpdate);
  tiles.addEventListener("tiles-load-start", handleLoadStart);
  tiles.addEventListener("tiles-load-end", handleLoadEnd);
  tiles.addEventListener("load-error", handleLoadError);
  tiles.addEventListener("load-model", handleLoadModel);
  tiles.addEventListener("load-content", handleAsyncLoadChange);
  tiles.addEventListener("load-tileset", handleAsyncLoadChange);
  tiles.addEventListener("tile-download-start", handleAsyncLoadChange);
  tiles.addEventListener("tile-visibility-change", handleSurfaceChange);
  tiles.addEventListener("dispose-model", handleDisposeModel);

  return {
    tiles, async whenSettled() {
      try { await work.whenSettled(); }
      finally { await hostedSession?.settled(); }
    },
    getRegionCoverage(demand, tier, outline) {
      const result: TerrainRegionCoverage = { readyTiles: 0, totalTiles: 0, pendingTiles: 0, unavailable: false };
      const target = demand[tier].googleErrorMeters;
      const visit = (tile: Tile): void => {
        const bound = (tile as TileWithBabylonBounds).engineData?.boundingVolume;
        if (!bound) { result.totalTiles++; result.pendingTiles++; return; }
        if (terrainRegionPriority(demand, point => bound.distanceToPoint(point)) === null) return;
        const node = (tile as Tile & { engineData?: { scene?: TransformNode } }).engineData?.scene;
        const loaded = tiles.visibleTiles.has(tile) && tileDrawable(tile) && (!node || node.isEnabled());
        if (loaded && effectiveGeometricError(tile, false) <= target) { result.totalTiles++; result.readyTiles++; return; }
        if (tile.children?.length) { for (const child of tile.children) visit(child); return; }
        result.totalTiles++;
        // A drawn terminal tile is the finest this map has here, however far it
        // is from the target. Missing content/metadata is pending, never proof
        // that the region is empty or sufficiently fine.
        if (loaded) { result.readyTiles++; return; }
        result.pendingTiles++;
        if (outline && bound.obb?.points?.length === 8) outline(bound.obb.points);
      };
      if (tiles.root) visit(tiles.root);
      else { result.totalTiles = 1; result.pendingTiles = 1; }
      return result;
    },
    getSupportCoverage(demand) {
      const result: TerrainRegionCoverage = { readyTiles: 0, totalTiles: 0, pendingTiles: 0, unavailable: false };
      const target = (demand.region.ground ?? demand.minimum).googleErrorMeters;
      const visit = (tile: Tile): void => {
        const bound = (tile as TileWithBabylonBounds).engineData?.boundingVolume;
        if (!bound) { result.totalTiles++; result.pendingTiles++; return; }
        if (!terrainRegionSupportIntersects(demand, point => bound.distanceToPoint(point))) return;
        const node = (tile as Tile & { engineData?: { scene?: TransformNode } }).engineData?.scene;
        const loaded = tiles.visibleTiles.has(tile) && tileDrawable(tile) && (!node || node.isEnabled());
        if (loaded && effectiveGeometricError(tile, false) <= target) { result.totalTiles++; result.readyTiles++; return; }
        if (tile.children?.length) { for (const child of tile.children) visit(child); return; }
        result.totalTiles++;
        if (loaded) { result.readyTiles++; return; }
        result.pendingTiles++;
      };
      if (tiles.root) visit(tiles.root);
      else { result.totalTiles = 1; result.pendingTiles = 1; }
      return result;
    },
    getRevision: () => surfaceRevision,
    getLoadingState() {
      // Present at run time in 0.4.24, though its declarations leave them out.
      const cache = tiles.lruCache as unknown as { itemSet?: Set<unknown>; cachedBytes?: number };
      type Queue = { currJobs?: number; items?: unknown[] };
      const running = (value: unknown): number => (value as Queue).currJobs ?? 0;
      const waiting = (value: unknown): number => (value as Queue).items?.length ?? 0;
      const renderer = tiles as unknown as { stats?: { queued?: number }; processNodeQueue?: Queue };
      const children = renderer.processNodeQueue;
      return {
        cachedTiles: cache.itemSet?.size ?? 0,
        cachedBytes: cache.cachedBytes ?? 0,
        queued: renderer.stats?.queued ?? 0,
        downloading: running(tiles.downloadQueue),
        parsing: running(tiles.parseQueue),
        waitingToParse: waiting(tiles.parseQueue),
        preparingChildren: children ? running(children) + waiting(children) : 0,
      };
    },
    getOceanStats() {
      const enabled = oceanEnabled();
      let visibleSeaTiles = 0;
      if (enabled) {
        for (const tile of tiles.visibleTiles) {
          if (isOceanTile(tile, false)) visibleSeaTiles += 1;
        }
      }
      if (options.coastline) {
        const stats = options.coastline.getStats();
        return {
          enabled,
          visibleSeaTiles,
          loadedMaskTiles: stats.cachedTiles,
          pendingMaskTiles: stats.pendingTiles,
          failedMaskTiles: stats.failedTiles,
        };
      }
      const maskStats = oceanMask?.getStats() ?? { loadedTiles: 0, pendingTiles: 0, failedTiles: 0 };
      return {
        enabled,
        visibleSeaTiles,
        loadedMaskTiles: maskStats.loadedTiles,
        pendingMaskTiles: maskStats.pendingTiles,
        failedMaskTiles: maskStats.failedTiles,
      };
    },
    getTerrainDetailState() {
      return { defaultErrorTarget, errorTarget: tiles.errorTarget, overrideErrorTarget, loadedErrorTarget, loadedDistribution };
    },
    setTerrainDetailTarget(nextErrorTarget) {
      overrideErrorTarget = normaliseTerrainDetailTarget(nextErrorTarget);
      tiles.errorTarget = overrideErrorTarget ?? defaultErrorTarget;
    },
    update() {
      if (suspended || disposed) return;
      inTilesUpdate = true;
      try {
        tiles.update();
      } finally {
        inTilesUpdate = false;
      }
      resumeHeldDownloads();
      if (hostedSession) trimUnusedModels();
      if (filterStandIns(settings.get("map.terrain.hideCoarseStandIns") !== false)) handleSurfaceChange();
      const next = readLoadedError();
      if (next.worst !== loadedErrorTarget || next.distribution.revision !== loadedDistribution.revision) {
        loadedErrorTarget = next.worst;
        loadedDistribution = next.distribution;
        options.onDetailFeedback?.();
      }
      options.onSurfaceChange?.("status");
    },
    setSuspended(next) {
      if (suspended === next || disposed) return;
      suspended = next;
      if (suspended) hostedSession?.cancelPredictions();
      applyLoadingParameters(tiles, settings, suspended);
      oceanLoader?.setPaused?.(suspended || !oceanEnabled());
      if (!suspended) {
        if (oceanSyncPending || oceanEnabled()) {
          oceanSyncPending = false;
          syncLoadedModelsOcean();
          refreshViewSettings();
          options.requestRender?.();
        }
        // Queued jobs wait for an addition or a completion to run; start them now.
        for (const queue of [tiles.downloadQueue, tiles.parseQueue]) (queue as unknown as { scheduleJobRun?: () => void }).scheduleJobRun?.();
        requestWork();
      }
      options.onSurfaceChange?.("status");
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      surfaceRevision += 1;
      work.close();
      try { finishOwnedCleanup([
        () => drawableLifetime.abort(), () => hostedSession?.dispose(), unsubscribeSettings, unsubscribeCoastline,
        () => oceanMask?.dispose(),
        () => oceanLoader?.dispose(),
        () => { budget = budgetGrant = undefined; loadedModels.clear(); },
        ...[tiles.downloadQueue, tiles.parseQueue, ...(childQueue ? [childQueue] : [])].map(queue => () => queue.removeByFilter?.(() => true)),
        () => tiles.removeEventListener("needs-update", handleNeedsUpdate),
        () => tiles.removeEventListener("tiles-load-start", handleLoadStart),
        () => tiles.removeEventListener("tiles-load-end", handleLoadEnd),
        () => tiles.removeEventListener("load-error", handleLoadError),
        () => tiles.removeEventListener("load-model", handleLoadModel),
        () => tiles.removeEventListener("load-content", handleAsyncLoadChange),
        () => tiles.removeEventListener("load-tileset", handleAsyncLoadChange),
        () => tiles.removeEventListener("tile-download-start", handleAsyncLoadChange),
        () => tiles.removeEventListener("tile-visibility-change", handleSurfaceChange),
        () => tiles.removeEventListener("dispose-model", handleDisposeModel),
        () => tiles.dispose(), () => options.onSurfaceChange?.("disposed"),
      ], "Google map cleanup failed."); } catch (error) { work.recordCleanupFailure(error); throw error; }
    },
  };
  } catch (error) {
    const failures: unknown[] = [error]; work.close();
    for (const action of [() => drawableLifetime.abort(), ...[...setupCleanup].reverse()]) {
      try { action(); } catch (cleanup) { failures.push(cleanup); work.recordCleanupFailure(cleanup); }
    }
    throw new NativeMapStartupError(failures, "Google startup and cleanup failed.", () => work.whenSettled());
  }
}
