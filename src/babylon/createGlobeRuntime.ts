import { Camera, Color3, Color4, HemisphericLight, CreateSphere, Matrix, Mesh, StandardMaterial, UniversalCamera, Vector3, VertexData, type AbstractMesh, type Engine, type GeospatialCamera, type Scene, type TransformNode, type WebGPUEngine } from "@babylonjs/core";
import { clampPaniniShape, isPaniniIdentity, paniniOutputToSourceNdc, type PaniniProjection, type PaniniShape, type RendererMode } from "@foss-earth/renderer";
import { createPaniniGeometry, createPaniniPass, paniniProjectionForCamera, type MotionVectorHostPort, type RendererSelection, type FrameProfileSession } from "@foss-earth/renderer/babylon";
import type { SkyRuntime } from "@foss-earth/sky/babylon";
import type { ParameterReading } from "@g-ai/tabs-ui/settings";
import { createMapDownloadMeter } from "../browser/mapDownloadMeter.js";
import { redactProviderUrls } from "../browser/describeGoogleTileFailure.js";
import { mapCacheLimits } from "../browser/mapCache.js";
import { MAP_CACHE_PARAMETERS } from "../settings/mapCacheParameters.js";
import { createSurfaceQuery } from "./surfaceQuery.js";
import type { SurfaceQuery } from "../surface/contracts.js";
import { createCurrentDisplayedSurface, type CurrentDisplayedSurface, type CurrentSurfaceOwnerState, type SurfaceOwnerChange } from "../surface/currentReadiness.js";
import { resolveTerrainSource, type TerrainSource } from "../terrain/terrainGrid.js";
import { createTerrainRegions } from "../surface/terrainRegionController.js";
import type { TerrainRegionOptions, TerrainRegionLease } from "../surface/terrainRegion.js";
import { terrainReadinessSamples } from "../surface/coverageSamples.js";
import { validateTerrainPreparation, type TerrainPreparationOptions, type TerrainPreparationResult } from "../surface/terrainPreparation.js";
import { createGoogleTilesRuntime, type GoogleTerrainDetailState } from "./createTilesRuntime.js";
import { NativeMapStartupError } from "./nativeMapSettlement.js";
import { createRasterTilesRuntime, type RasterDetailFeedback } from "./createRasterTilesRuntime.js";
import { createCoastlineRuntime, type CoastlineRuntime } from "./imagery/coastlineTexture.js";
import { createVectorOverlay, type VectorOverlay } from "./vector/vectorOverlay.js";
import { readVectorFlags, VECTOR_PROVIDER_ID, VECTOR_SETTING_IDS } from "../vector/flags.js";
import { setOceanCoastlineState } from "./imagery/oceanSurfacePlugin.js";
import { setTerrainHillshadeEnabled, TERRAIN_HILLSHADE_ID } from "./imagery/terrainHillshadePlugin.js";
import { isTerrainSnowEnabled, setTerrainSnow as setSceneTerrainSnow, updateTerrainSnowView, type TerrainSnowGrid } from "./imagery/terrainSnowPlugin.js";
import {
  createWorldRasterOverlayRuntime,
  setWorldRasterOverlayState,
  type WorldRasterOverlayRuntime,
} from "./imagery/worldRasterOverlayPlugin.js";
import {
  RASTER_OVERLAY_SETTING_IDS,
  RASTER_OVERLAY_SOURCES,
  type RasterOverlaySource,
} from "../map/rasterOverlays.js";
import { finishOwnedCleanup } from "./ownedCleanup.js";
import type { ImageryConstraint, ImageryConstraintCause } from "../terrain/imagery/imageryConstraints.js";
import { DEFAULT_RASTER_IMAGERY, getSphereMinClearanceM, type GoogleTilesAccess } from "../settings/mapRuntimeConfig.js";
import {
  SPHERE_MIN_CLEARANCE_SETTING_ID,
  conservativeSphereErrorBoundM,
  decideSurfaceRepresentation,
  ellipsoidVsSphereRadiusDeltaM,
  verticalFocalLengthPx,
  type SurfacePolicyDecision,
  type SurfaceRepresentation,
} from "../terrain/surfaceRepresentationPolicy.js";
import {
  GLOBAL_RELIEF_MAX_LAT_DEG,
  evaluateGlobalReliefCandidate,
  globalReliefHypsometricRgb,
  globalReliefMeshSagittaM,
  sampleGlobalReliefHeightM,
} from "../terrain/globalReliefSurface.js";
import { isKnownRasterBaseMapId, resolveRasterBaseMapSource, withSourceKey, type RasterBaseMapSource } from "../map/rasterBaseMaps.js";
import {
  createSourceRetirementMonitor,
  descriptorForRasterBaseMap,
  descriptorForTerrainSource,
  descriptorForVectorProvider,
  type RetiredMapSource,
} from "../map/sourceRetirement.js";
import { resolveVectorProvider } from "../vector/tilejson.js";
import type { AutoDetailDecision } from "../terrain/autoDetail.js";
import { ecefToGeodetic, geodeticToEcef, normalizeHeadingDeg, DEG_TO_RAD, RAD_TO_DEG } from "../camera/cameraMath.js";
import type { MapClickPicker } from "../input/mapClick.js";
import type { EarthAreaDrawing } from "../area/earthArea.js";
import { CameraController, type OrbitTargetHeightOptions } from "./cameraState.js";
import { createInputController, type InputController } from "../browser/createInputController.js";
import { passUnusedInputToWorld } from "../browser/passToWorld.js";
import { DEFAULT_GRAB_FOLLOW_MS, DEFAULT_INERTIA_DECAY_PER_FRAME, GRAB_FOLLOW_ID, type InertialCameraController } from "../input/inertialCameraController.js";
import type { CameraHandling } from "../camera/cameraLimits.js";
import type { GlobeNavigationIntentFrame } from "../input/globeNavigationTypes.js";
import {
  DEFAULT_TOUCH_TWIST, TOUCH_TWIST_ID, TOUCH_TWIST_THRESHOLD_ID,
  type InputModePreference, type InputSensitivitySettings, type TouchTwistSettings,
} from "../input/inputSettings.js";
import { INPUT_RATE_IDS } from "../settings/catalogue/controls.js";
import { createCameraSettings } from "../settings/cameraSettings.js";
import type { GlobeViewState } from "../view.js";
import { createNavigationOwner, NAVIGATION_PRESENTATION_LAYER, OVERLAY_LAYER_MASK, WORLD_LAYER_MASK, type EcefVector, type NavigationAcquisition, type NavigationGlide, type NavigationLease, type NavigationPresentation, type NavigationRequest, type NavigationSnapshot, type NavigationState } from "../navigation/navigationLease.js";
import type { ActionIntentFrame } from "@felipegalind0/gamepad-tools/core";
import { createGeospatialGlobeCamera } from "./globeCamera.js";
import { createGlobeInertia } from "./globeInertia.js";
import { createCameraClipping } from "./cameraClipping.js";
import { createNavigationCameraAdapter } from "./navigationCamera.js";
import { createGlobeIntentMotion } from "../input/globeIntentMotion.js";
import { createNavigationAnchorService, type GlobeNavigationAnchors, type NavigationAnchorService, type NavigationAnchorStatus } from "./navigationAnchorService.js";
import type { CompassCenterSphere } from "../visualization/compassCenterSphere.js";
import type { TerrainRegionOverlay } from "./terrainRegionOverlay.js";
import { ANCHOR_FALLBACK_MESSAGES, ANCHOR_FAMILIES, NAVIGATION_ANCHOR_SETTING_IDS, SHOW_COMPASS_CENTER_ID, SHOW_NAVIGATION_ANCHORS_ID, ZOOM_CENTER_ID, navigationAnchorSettingId, navigationAnchorsFromSettings, type AnchorFamily, type NavigationAnchorPreferences } from "../input/navigationAnchors.js";
import { pointInViewProblem } from "../camera/anchoredMotion.js";
import { ecefToVector3, projectEcefToClient } from "./anchorPan.js";
import type { NavigationAnchorMarkers, NavigationAnchorMarkerView } from "../browser/navigationAnchorMarkers.js";
import { createBorrowedRuntimeAuthority } from "./borrowedRuntimeAuthority.js";
import type { GlobeRuntimeOptions, GlobeMapDebugSnapshot } from "./globeRuntimePorts.js";
import { gateWorldInput, worldViewportHeight, worldViewportRect } from "../browser/worldViewport.js";
import { attachWorldViewport } from "./worldViewport.js";
import { attachCameraSafeAreaFraming } from "./cameraSafeAreaFraming.js";
export type * from "./globeRuntimePorts.js";
export { NAVIGATION_PRESENTATION_LAYER, OVERLAY_LAYER_MASK, WORLD_LAYER_MASK };
const PLANET_RADIUS_METERS = 6_378_137;
const DEFAULT_FALLBACK_BACKGROUND = new Color4(0.01, 0.02, 0.05, 1);
const DEFAULT_GOOGLE_BACKGROUND = new Color4(0.04, 0.05, 0.07, 1);
const DEFAULT_CAMERA_LAT_DEG = 44.977753;
const DEFAULT_CAMERA_LON_DEG = -93.265011;
const DEFAULT_CAMERA_ALTITUDE_METERS = 600;
/** Frames after rendering starts before the engine's frame rate stops counting the idle gap before them. */
const FPS_SETTLE_FRAMES = 60;

export type { RendererMode };
export type { GroundLightSource, SkyCost, SkyEnvironment, SkyGroundLight } from "@foss-earth/sky/babylon";

export type RuntimeMode = "google-tiles" | "raster-basemap" | "fallback";

export interface BabylonRuntimeStatus {
  mode: RuntimeMode;
  message: string;
  googleApiKeyProvided: boolean;
  rasterBaseMap: RasterBaseMapSource | null;
  /**
   * The basemap whose imagery is on screen. During a switch it stays the old
   * one until the new source can cover the globe, so its credit stays shown.
   */
  displayedRasterBaseMap?: RasterBaseMapSource | null;
  terrainSource: TerrainSource | null;
  lastError: string | null;
  /** Set when the active basemap, elevation, or vector source is confirmed retired/removed via its sentinel. */
  retiredSource?: RetiredMapSource | null;
}

export interface BabylonTileMetrics {
  visibleTiles: number;
  activeTiles: number;
}

export type { GoogleTerrainDetailState };

/**
 * Where Google 3D Tiles measure distance when choosing mesh detail: the
 * camera or the selected focus point, which in a simulation is its floating
 * origin unless the host registers another. `map.focus.refineFrom` chooses.
 */
export type GoogleTerrainDetailAnchor = "camera" | "focus-point";

/**
 * A point the map can be loaded around (`map.focus.point`), such as an
 * aircraft. Its position is read at most once per rendered frame.
 */
export interface FocusPoint {
  /** Stable: saved as the parameter's value. */
  id: string;
  label: string;
  /** ECEF metres, or null while it is not known. */
  getPosition(): { x: number; y: number; z: number } | null;
}

/** Levels as the adjustment reports them: "0.5 levels", "1 level". */
/** A force slider that is missing or not a number pushes at the usual strength. */
function finiteForce(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 1;
}

function formatLevels(levels: number): string {
  const rounded = Math.round(levels * 100) / 100;
  return `${rounded} level${rounded === 1 ? "" : "s"}`;
}

/** The parameters that decide the focus region, and what 2D basemaps measure from, read by the maps each frame. */
const FOCUS_PARAMETER_IDS = [
  "map.focus.mode",
  "map.focus.point",
  "map.focus.radius",
  "map.focus.horizonCull",
  "map.focus.detailBelow.imagery",
  "map.focus.detailBelow.google",
  "map.focus.refineBasemapFrom",
] as const;

interface MapImagerySnapshot {
  path: string;
  requestedSource: string | null;
  displayedSource: string | null;
  atlas: { capacity: number; freeSlots: number; estimatedGpuBytes: number } | null;
}

interface MapDebugEvent {
  at: number;
  event: string;
  detail?: Record<string, unknown>;
}

export type { TerrainSnowGrid };

export interface GlobeRuntime {
  prepareFrame(nowMs: number, options?: { readonly skipWorld?: boolean; readonly pumpMaps?: boolean }): void;
  /**
   * The host's work pass, on every frame its scheduler runs, before any
   * drawing (`workPasses`). While maps load, their updates run here and a
   * frame is asked for only when what is drawn changed. `presenting` says the
   * same frame draws, whose preparation updates the maps instead.
   */
  prepareWork(nowMs: number, frame?: { readonly presenting: boolean }): void;
  afterFrame(nowMs: number, rendered?: boolean, options?: { readonly pumpMaps?: boolean }): void;
  shouldKeepRendering(): boolean;
  isPreparingFrame(): boolean;
  minFrameIntervalMs(): number;
  setExternalViewState(partial: Partial<GlobeViewState>): void;
  setExternalRunning(running: boolean): void;
  setExternalFrameCallback(callback: ((deltaSeconds: number) => void) | null): void;
  /** Keeps the globe rectilinear while something else owns the picture, such as a 360° image drawn by this camera. */
  setProjectionSuppressed?(suppressed: boolean): void;
  /** The Panini view the globe is drawn with now, or null while it is drawn rectilinear. */
  paniniProjection?(): PaniniProjection | null;
  /** The globe camera's vertical field of view the settings give for the picture's shape now, in radians. */
  configuredVerticalFovRad?(): number;
  /** Stream and refine a destination before creating or relocating an aircraft. */
  prepareTerrain(options: TerrainPreparationOptions): Promise<TerrainPreparationResult>;
  /** Camera-independent aircraft sphere/cone loading; releasing the lease retires its demand. */
  prepareTerrainRegion(options: TerrainRegionOptions): TerrainRegionLease;
  /** Collision and placement queries against the currently displayed map mesh. */
  surface: SurfaceQuery;
  /** Engine-owned current local displayed query evidence and paused-safe subscriptions. */
  displayedSurface: CurrentDisplayedSurface;
  engine: Engine | WebGPUEngine;
  scene: Scene;
  renderer: RendererSelection;
  status: BabylonRuntimeStatus;
  /**
    * The active GeospatialCamera. Fallback mode uses the same geospatial scale
    * as Google mode so layers can render ECEF-positioned primitives in both modes.
   * Use this to wire POI tracking or other camera-direct integrations.
   */
  geospatialCamera: GeospatialCamera | null;
    /** Return the current camera state. */
    getViewState(): GlobeViewState | null;
    /** Merge partial overrides into the current camera state. */
  setViewState(partial: Partial<GlobeViewState>): void;
  /** Configure the surface height and starting offset used by the camera orbit target. */
  configureOrbitTargetHeight(options: OrbitTargetHeightOptions | null): void;
  /** Latest surface representation decision guarding the fallback sphere, or null when fallback is inactive. */
  /** Last fallback surface representation policy decision, or null when fallback is inactive. */
  getFallbackSurfaceDecision?(): SurfacePolicyDecision | null;
  /** Whether the user has enabled the temporary view-scoped "Show anyway" coarse relief override. */
  getFallbackShowAnyway?(): boolean;
  /** Toggle the view-scoped coarse relief override (never bypasses sphere or eye-safety rules). */
  setFallbackShowAnyway?(enabled: boolean): void;
  /** Subscribe to meaningful changes in the fallback surface representation decision. */
  onFallbackSurfacePolicyChange?(listener: (decision: SurfacePolicyDecision | null) => void): () => void;
  /** Return current base-map tile counts, or null when no tile runtime is active. */
  getTileMetrics(): BabylonTileMetrics | null;
  /** Visible raster sea and land tiles. Null outside raster-basemap mode. Structural doubles may omit it. */
  getOceanTiles?(): { sea: number; land: number } | null;
  /** Imagery path and atlas occupancy, without tile URLs or the region list. */
  getMapImagery?(): MapImagerySnapshot | null;
  /** Google requested and camera-visible loaded geometric detail, in pixels. */
  getGoogleTerrainDetailState(): GoogleTerrainDetailState | null;
  /** Called when loaded Google detail changes after selection or a camera move. */
  onGoogleDetailFeedback(listener: () => void): () => void;
  /**
   * Override the Google renderer's screen-space-error target for this session.
   * A larger number displays a coarser mesh. `null` restores the renderer's
   * normal adaptive target.
   */
  setGoogleTerrainDetailTarget(errorTarget: number | null): void;
  /**
   * Adds a point the map can be loaded around, listed in Map → Detail's Focus
   * point. Returns a function that removes it.
   */
  registerFocusPoint(point: FocusPoint): () => void;
  /** The selected focus point in ECEF metres, or null while it is not known. */
  getFocusPosition(): { x: number; y: number; z: number } | null;
  /** Return the point used to choose Google mesh detail. */
  getGoogleTerrainDetailAnchor(): GoogleTerrainDetailAnchor;
  /**
   * Choose the point used to refine Google mesh detail. Visibility remains
   * based on the active view camera in either mode.
   */
  setGoogleTerrainDetailAnchor(anchor: GoogleTerrainDetailAnchor): void;
  /**
   * Request raster imagery detail as a signed offset in binary resolution
   * steps, positive for finer imagery. Only imagery changes; elevation and
   * terrain geometry do not.
   */
  setRasterDetailTarget(offset: number): void;
  /** Whether raster detail is supported and what limits its delivery; null without a raster basemap. */
  getRasterDetailFeedback(): RasterDetailFeedback | null;
  /** Called when raster detail delivery changes. Returns an unsubscribe fn. */
  onRasterDetailFeedback(listener: () => void): () => void;
  /** Called after every status change, while paused too. Returns an unsubscribe fn. */
  subscribeStatus(listener: (status: BabylonRuntimeStatus) => void): () => void;
  /** Switch imagery without reloading the application or resetting consumers. */
  setRasterBaseMap(source: RasterBaseMapSource): void;
  /** Switch between Google 3D Tiles and a raster basemap without a page reload. */
  setMapSource(source: "google" | RasterBaseMapSource): void;
  /** Switch the elevation stream used by raster basemaps. */
  setTerrainSource(source: TerrainSource): void;
  /** Switch the vector overlay provider (e.g. openfreemap -> versatiles). */
  setVectorProvider?(providerId: string): void;
  /**
   * Snow on the ground from a host's grid of depths, off until a host turns it
   * on; `grid` is null while it has none. Asks for no frame: the next one drawn
   * shows it.
   */
  setTerrainSnow?(enabled: boolean, grid: TerrainSnowGrid | null): void;
  /**
   * Called when automatic adjustment moves 2D basemap detail (`map.auto.*`),
   * with the frame time that caused it, for a host's log. Returns a function
   * that stops it.
   */
  onDetailAdjusted(listener: (decision: AutoDetailDecision) => void): () => void;
  /**
   * Tell the input system whether the camera is currently locked to a POI.
   * When true, two-finger trackpad swipe orbits instead of panning.
   */
  setOrbitMode(active: boolean): void;
  /** Force or auto-detect the active input mode used by wheel/pointer controllers. */
  setInputMode(mode: InputModePreference): void;
  /** The input mode wheel and gesture events are read with; a navigation lease's input reads them the same way. */
  getInputMode(): InputModePreference;
  /** Set movement sensitivity multipliers for mouse, trackpad, and touch. */
  setInputSensitivity(sensitivity: Partial<InputSensitivitySettings>): void;
  /**
   * Apply host-owned, normalized navigation rates through the same inertial
   * camera path used by pointer input. This avoids repeated setViewState calls
   * that would cancel existing inertia.
   */
  applyGlobeNavigationIntents(frame: GlobeNavigationIntentFrame): void;
  /** Toggle anchor-based globe drag pan (grabbed surface point follows cursor). */
  setGlobeAnchorRotation(enabled: boolean): void;
  getGlobeAnchorRotation(): boolean;
  /**
   * Render-on-demand controls: a frame is drawn only when one is asked for.
   * Meshes and lights entering or leaving the scene ask for theirs, and so does
   * a frame that skipped a mesh still compiling or loading, once it is ready
   * (sceneUpdates.ts). Any other change to what the scene shows - moving,
   * showing, hiding or recolouring something already in it - must call
   * requestRender() to be seen.
   */
  requestRender(): void;
  beginContinuous(): void;
  endContinuous(): void;
  /** Pause the scheduler (e.g. when the tab is hidden). */
  setPaused(paused: boolean): void;
  /** True while the scheduler is pumping frames (rAF in flight or continuous). */
  isRendering(): boolean;
  /** Subscribe to render-active transitions. Returns an unsubscribe fn. */
  onActiveRenderChange(listener: (active: boolean) => void): () => void;
  /** True while at least one Google tile load is in flight. */
  isStreamingTiles(): boolean;
  /** Rolling one-second map payload rate; cached responses may contribute. */
  getMapDownloadBytesPerSecond(): number;
  onMapDownloadRateChange(listener: (bytesPerSecond: number) => void): () => void;
  /** Subscribe to tile-streaming transitions. Returns an unsubscribe fn. */
  onTilesStreamingChange(listener: (streaming: boolean) => void): () => void;
  /** Root for world content that must follow a simulation's floating origin. */
  getWorldRoot(): TransformNode | null;
  /** Optional host port for temporal upscaling and frame-generation motion vectors. */
  motion?: MotionVectorHostPort;
  /** Update the geospatial position used to select raster tiles in simulation mode. */
  setSimViewState(partial: Partial<GlobeViewState>): void;
  /** Set the simulation callback invoked before each rendered frame. */
  /** Hold continuous rendering only while the simulation is running. Defaults to true in simMode. */
  setSimRunning(running: boolean): void;
  setSimTick(callback: ((deltaSeconds: number) => void) | null): void;
  /**
   * Takes navigation for one owner, such as a sphere scene: the globe's
   * input, point tracking and map selection pause until the lease ends.
   * Busy while another owner or a simulation holds the camera.
   */
  acquireNavigation(request: NavigationRequest): NavigationAcquisition;
  getNavigationState(): NavigationState | null;
  onNavigationChange(listener: (state: NavigationState | null) => void): () => void;
  /** The globe camera's whole state now, or null before it exists or in a simulation. */
  captureNavigationSnapshot(): NavigationSnapshot | null;
  /**
   * Puts the globe camera back exactly as captured: the orbit target's ECEF
   * position is used as saved, not re-derived from the surface. Refused
   * (false) while a lease other than `lease` holds navigation.
   */
  restoreNavigationSnapshot(snapshot: NavigationSnapshot, lease?: NavigationLease): boolean;
  /**
   * While `lease` holds navigation, puts the globe camera's eye at the view's
   * position, looking along its forward with its up and field of view: nearer
   * than the zoom limit, at any pitch and through the ground, as a flight into
   * a sphere's orb needs. The camera's limits and collisions return when a
   * snapshot is restored or the lease ends. Refused (false) otherwise.
   */
  placeNavigationCamera(lease: NavigationLease, view: NavigationPresentation, options?: { render?: boolean }): boolean;
  /**
   * What the globe camera holds to on its own: its tilt and distance limits
   * (`camera.pitchLimits`, `camera.zoomLimits`) and how much speed a glide
   * keeps each 60 Hz frame (`camera.inertiaDecay`). An owner that placed the
   * camera and hands it back moving brakes and settles it by these.
   */
  getCameraHandling(): CameraHandling;
  /**
   * Hands a placed camera back to the globe moving, before `lease` ends: at
   * `view`'s eye and look, orbiting the point where its line of sight comes
   * down to the orbit target's height near `pivot`, and gliding on at
   * `motion`'s velocity and turn as after a flick, slowing by
   * `camera.inertiaDecay`. Nearer that point than `camera.zoomLimits`
   * allows, it may come as near as its glide takes it, until it is out past
   * the limit. A tilt beyond `camera.pitchLimits` comes inside at once and
   * the roll levels; the field of view eases to `motion.fovRad` at the
   * glide's rate. When the lease ends, input begun since `motion.inputSince`
   * goes on moving the camera. Refused (false) unless `lease` holds navigation.
   */
  glideNavigationCamera(lease: NavigationLease, view: NavigationPresentation, pivot: EcefVector, motion: NavigationGlide): boolean;
  /** The current lease's presented view, or null while the globe camera's view is drawn. */
  getPresentationView(): NavigationPresentation | null;
  /**
   * While a sphere presents its own view, also draw the globe behind it.
   * The presented photograph can then be made translucent and lined up with the map.
   */
  setPresentedWorldVisible(visible: boolean): void;
  /**
   * Puts the globe camera on the current presented eye and look without asking
   * for another frame. No-op unless a lease is presenting.
   */
  syncPresentedCamera(): boolean;
  /**
   * The points zoom acts about (`input.*.zoomAnchor`, and `input.zoomCenter`):
   * what each kind of input last used and why, and the session's pinned point,
   * with Pick point, Pin compass target and Clear pin. Rotation is the compass.
   */
  readonly navigationAnchors: GlobeNavigationAnchors;
  /**
   * While this picker is armed, a click or tap on the map is given to it
   * instead of Pick point. A drag still moves the camera. Escape cancels it.
   */
  setMapClickPicker(picker: MapClickPicker | null): void;
  /** The ground under a client position: latitude and longitude, or null for empty sky. */
  groundAtClient(client: { readonly x: number; readonly y: number }): { latDeg: number; lonDeg: number } | null;
  /**
   * Draws these areas of the earth. An area with a height extends that far
   * above the ground under its corners. An empty list clears the drawing.
   */
  showEarthAreas(drawings: readonly EarthAreaDrawing[]): void;
  /**
   * Where controller intents go in a context other than "globe": the lease
   * holder's handler. Returns a function that removes it.
   */
  setNavigationIntentHandler(lease: NavigationLease, handler: (frame: ActionIntentFrame) => void): () => void;
  applyNavigationIntents(frame: ActionIntentFrame): void;
  /**
   * Increases on every WebGPU device loss. Resources made for an earlier
   * generation are gone; after `onDeviceRestored` they can be made again.
   */
  getDeviceGeneration(): number;
  onDeviceLost(listener: () => void): () => void;
  onDeviceRestored(listener: () => void): () => void;
  /**
   * The runtime's frame profiling, off until switched on. The runtime closes
   * each frame and times its own map work; a host adds its sections to
   * `frameProfile.profiler`. See foss-earth/perf.
   */
  frameProfile: FrameProfileSession;
  /**
   * The sky model (`sky.model`): the Sun's and the sky's light at the
   * viewpoint in lux and cd/m², and the exposure in use. An application
   * divides an emitter's luminance by `whiteLuminance` to write it to the
   * scene. Null while the model is off, when the application's own references
   * apply as before.
   */
  sky: Pick<SkyRuntime, "getEnvironment" | "subscribe" | "setGroundLights" | "setGroundLightReceiver">
    /** Weather visual layers (`SkyRuntime.setFog`, `setClouds`, `setPrecipitation`), off by default. Optional for older structural runtimes. */
    & Partial<Pick<SkyRuntime, "setFog" | "setClouds" | "setPrecipitation">>;
  /** Background terrain mesh target geometry preparation pool statistics, if workers are active. */
  getTerrainMeshStats?(): import("../browser/terrainMeshWorkers.js").TerrainMeshWorkerPoolStats | null;
  getTerrainHeightStats?(): import("../browser/terrainHeightBatches.js").TerrainHeightBatchStats | null;
  destroy(): void;
}
/** Factory guarantee; legacy structural GlobeRuntime ports remain compatible. */
export interface SettledGlobeRuntime extends GlobeRuntime { whenSettled(): Promise<void> }


/** Source method/status compatibility types; construction now requires explicit borrowed owner ports. */
export type BabylonRuntime = GlobeRuntime;
export type GlobeRuntimeStatus = BabylonRuntimeStatus;
function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}

const FALLBACK_RELIEF_LON_SEGMENTS = 128;
const FALLBACK_RELIEF_LAT_SEGMENTS = 64;
const FALLBACK_RELIEF_SAGITTA_M = globalReliefMeshSagittaM(FALLBACK_RELIEF_LON_SEGMENTS);

interface FallbackExperience {
  globeMesh: AbstractMesh;
  reliefMesh: Mesh;
  light: HemisphericLight;
}

function createFallbackReliefMesh(scene: Scene, worldRoot: TransformNode | null): Mesh {
  const mesh = new Mesh("fallback-global-relief", scene);
  let material: StandardMaterial | null = null;
  try {
    const cols = FALLBACK_RELIEF_LON_SEGMENTS;
    const rows = FALLBACK_RELIEF_LAT_SEGMENTS;
    const stride = cols + 1;
    const vertexCount = (rows + 1) * stride;
    const positions = new Float32Array(vertexCount * 3);
    const colors = new Float32Array(vertexCount * 4);
    const indices = new Uint32Array(rows * cols * 6);

    const maxLat = GLOBAL_RELIEF_MAX_LAT_DEG;
    let vp = 0;
    let cp = 0;
    for (let r = 0; r <= rows; r += 1) {
      const latDeg = maxLat - (2 * maxLat * r) / rows;
      const latRad = latDeg * DEG_TO_RAD;
      for (let c = 0; c <= cols; c += 1) {
        const lonDeg = -180 + (360 * c) / cols;
        const heightM = sampleGlobalReliefHeightM(latDeg, lonDeg) ?? 0;
        const p = geodeticToEcef(latRad, lonDeg * DEG_TO_RAD, heightM);
        positions[vp++] = p.x;
        positions[vp++] = p.y;
        positions[vp++] = p.z;
        const [cr, cg, cb] = globalReliefHypsometricRgb(heightM);
        const shade = 0.85 + 0.15 * Math.cos(latRad * 0.5);
        colors[cp++] = Math.min(1, cr * shade);
        colors[cp++] = Math.min(1, cg * shade);
        colors[cp++] = Math.min(1, cb * shade);
        colors[cp++] = 1;
      }
    }
    let ip = 0;
    for (let r = 0; r < rows; r += 1) {
      for (let c = 0; c < cols; c += 1) {
        const a = r * stride + c;
        const b = a + 1;
        const d = a + stride;
        const e = d + 1;
        indices[ip++] = a; indices[ip++] = d; indices[ip++] = b;
        indices[ip++] = b; indices[ip++] = d; indices[ip++] = e;
      }
    }
    const vd = new VertexData();
    vd.positions = positions;
    vd.colors = colors;
    vd.indices = indices;
    vd.applyToMesh(mesh, false);

    material = new StandardMaterial("fallback-global-relief-material", scene);
    material.disableLighting = true;
    material.emissiveColor = Color3.White();
    material.specularColor = Color3.Black();
    material.backFaceCulling = false;
    mesh.material = material;
    mesh.useVertexColors = true;
    mesh.isPickable = false;
    mesh.metadata = { isFallbackSurface: true };
    mesh.setEnabled(false);
    if (worldRoot) mesh.parent = worldRoot;
    else mesh.freezeWorldMatrix();
    return mesh;
  } catch (error) {
    finishOwnedCleanup([() => mesh.dispose(false, false), () => material?.dispose()], "Fallback relief mesh cleanup failed.", [error]);
    throw error;
  }
}

function createFallbackExperience(scene: Scene, worldRoot: TransformNode | null, ambientFillMultiplier: number, fillLightsOn: boolean, segments: number): FallbackExperience {
  scene.clearColor = DEFAULT_FALLBACK_BACKGROUND;

  const light = new HemisphericLight("fallback-light", new Vector3(0, 1, 0), scene);
  let ownedMesh: AbstractMesh | null = null;
  let ownedRelief: Mesh | null = null;
  let ownedMaterial: StandardMaterial | null = null;
  try {
    light.intensity = 0.95 * ambientFillMultiplier;
    light.setEnabled(fillLightsOn);

    const globeMesh = CreateSphere(
      "fallback-globe",
      { diameter: PLANET_RADIUS_METERS * 2, segments },
      scene,
    );
    ownedMesh = globeMesh;
    globeMesh.isPickable = false;
    globeMesh.metadata = { isFallbackSurface: true };
    // Incoming tiles compile while the fallback is still visible. Its light
    // must not enter their material variants, then disappear at the handoff.
    light.includedOnlyMeshes = [globeMesh];
    if (worldRoot) {
      globeMesh.parent = worldRoot;
    }

    const globeMaterial = new StandardMaterial("fallback-globe-material", scene);
    ownedMaterial = globeMaterial;
    globeMaterial.diffuseColor = Color3.FromHexString("#355f8f");
    globeMaterial.specularColor = Color3.FromHexString("#1f2937");
    globeMesh.material = globeMaterial;

    ownedRelief = createFallbackReliefMesh(scene, worldRoot);

    return { globeMesh, reliefMesh: ownedRelief, light };
  } catch (error) {
    finishOwnedCleanup([
      () => ownedRelief?.dispose(false, true),
      () => ownedMesh?.dispose(),
      () => ownedMaterial?.dispose(),
      () => light.dispose(),
    ], "Fallback allocation and resource cleanup failed.", [error]);
    throw error;
  }
}

/** How far toward a marked point the map surface is looked for: short of the point, which is on the surface it was picked from. */
const ANCHOR_OCCLUSION_REACH = 0.995;

/** A load's hold on the scheduler: frames drawn, or work passes that draw only what changed. */
type MapHold = "frames" | "work";
const DRAW_ONLY_CHANGES_ID = "map.loading.drawOnlyChanges";
/** Brief startup grace while an authenticated host checks Google 3D Tiles access before falling back to 2D. */
const PROVIDER_PENDING_GRACE_MS = 1_500;

function providerAccessFailureMessage(status: Exclude<GoogleTilesAccess["status"], "ready" | "pending">): string {
  switch (status) {
    case "auth":
      return "Sign in to use Google 3D Tiles.";
    case "denied":
      return "This account does not have access to Google 3D Tiles.";
    case "missing":
      return "Google 3D Tiles are not configured for this environment.";
    case "timeout":
      return "Timed out checking Google 3D Tiles access.";
    case "network":
      return "Could not reach the server to check Google 3D Tiles access.";
    case "service":
      return "Map credential service failed while checking Google 3D Tiles access.";
  }
}

function googleWatchdogMessage(stage: "none" | "root" | "content" | "model"): string {
  if (stage === "content") {
    return "Google 3D Tiles timed out while loading tile content. Check network access or tile renderer errors.";
  }
  if (stage === "model") {
    return "Google 3D Tiles timed out after decoding models before any tile became visible. Check the camera view or renderer readiness.";
  }
  return "No Google tiles became visible after startup. Confirm your API key is valid, Map Tiles API is enabled, and this page's origin is allowed in key restrictions.";
}

export function createGlobeRuntime(canvas: HTMLCanvasElement, options: GlobeRuntimeOptions): SettledGlobeRuntime {
  const { renderer, scene, settings, clock, platform } = options;
  if (scene.getEngine() !== renderer.engine) throw new Error("Globe scene and renderer must borrow the same host device.");
  const authority = createBorrowedRuntimeAuthority(options.scheduler);
  const scheduler = authority.scheduler;
  let disposed = false;
  const mapDrains = new Set<Promise<void>>(), retirementErrors: unknown[] = [];
  const previousActiveCamera = scene.activeCamera;
  try {
  const savedGoogleKey = settings.get("map.source.googleKey");
  const hostedCredential = options.googleCredential?.kind === "hosted" ? options.googleCredential : null;
  const keyProvider = options.googleCredential?.kind === "provider" ? options.googleCredential : null;
  const visitSuppliedKey = Boolean(options.googleApiKey?.trim());
  const useHosted = Boolean(hostedCredential) && !visitSuppliedKey;
  const useProvider = Boolean(keyProvider) && !visitSuppliedKey;
  let normalizedApiKey = visitSuppliedKey
    ? options.googleApiKey!.trim()
    : useHosted || useProvider ? "" : (typeof savedGoogleKey === "string" ? savedGoogleKey.trim() : "");
  const mapDebugEnabled = options.observations?.mapDebug === true;
  const mapDebugEvents: MapDebugEvent[] = [];
  const recordMapDebugEvent = (event: string, detail?: Record<string, unknown>): void => {
    if (!mapDebugEnabled || disposed) return;
    mapDebugEvents.push({ at: clock.nowMs(), event, detail });
    while (mapDebugEvents.length > Math.max(0, Math.floor(options.budgets.debugEventCapacity()))) mapDebugEvents.shift();
  };
  const hasGoogleApiKey = normalizedApiKey.length > 0 || useHosted;
  const shouldStartGoogle = (hasGoogleApiKey || useProvider) && options.preferGoogleTiles !== false;
  const simMode = options.external !== undefined;
  // Relative display controls preserve the existing material-processing path.
  // They neither change physical source emission nor introduce a postprocess.
  let skyOwnsExposureCompensation = false;
  function applySceneExposureCompensation(): boolean {
    const exposure = skyOwnsExposureCompensation ? 1 : 2 ** settings.get<number>("renderer.exposureEV");
    if (scene.imageProcessingConfiguration.exposure === exposure) return false;
    scene.imageProcessingConfiguration.exposure = exposure;
    return true;
  }
  applySceneExposureCompensation();
  let ambientFillMultiplier = settings.get<number>("renderer.ambientFillMultiplier");
  const frameProfile = options.frameProfile;
  const { profiler } = frameProfile;
  const terrainCapture = options.terrainPerformanceCapture;
  const cameraSettings = createCameraSettings(settings);
  /** The globe camera's vertical angle the field of view settings give for the picture's shape now. */
  const cameraFieldOfViewRad = (): number => cameraSettings.fieldOfViewRad(geospatialCamera ? renderer.engine.getAspectRatio(geospatialCamera) : 1);
  // The vertical angle last set from the settings, and the picture shape it was set for.
  let settingsFovRad: number | null = null, settingsFovAspect = 0;
  function applySettingsFov(): void {
    if (!geospatialCamera) return;
    settingsFovAspect = renderer.engine.getAspectRatio(geospatialCamera);
    settingsFovRad = cameraFieldOfViewRad();
    geospatialCamera.fov = settingsFovRad;
  }
  /**
   * After this frame's viewport is applied: a new picture shape gives every
   * axis but Vertical a new vertical angle, unless something else (a glide
   * back, an overview, a placed view) holds the camera's angle now.
   */
  function followFovAspect(): void {
    if (!geospatialCamera || settingsFovRad === null || geospatialCamera.fov !== settingsFovRad) return;
    const aspect = renderer.engine.getAspectRatio(geospatialCamera);
    if (aspect === settingsFovAspect) return;
    applySettingsFov();
  }
  const cameraLimits = cameraSettings.limits;
  const groundFollow = cameraSettings.groundFollow;
  const inputRates = cameraSettings.inputRates;
  // A pair twisted in place holds the ground, where the host has the parameter; off where it has not.
  const touchTwist = (): TouchTwistSettings => {
    const threshold = settings.has(TOUCH_TWIST_THRESHOLD_ID) ? settings.get(TOUCH_TWIST_THRESHOLD_ID) : null;
    return {
      enabled: settings.has(TOUCH_TWIST_ID) && settings.get(TOUCH_TWIST_ID) === true,
      thresholdDeg: typeof threshold === "number" && Number.isFinite(threshold) ? threshold : DEFAULT_TOUCH_TWIST.thresholdDeg,
    };
  };
  // A swipe or pinch over a panel or the HUD that none of them uses moves
  // whichever camera has the canvas, the globe's or the application's, and
  // never reaches the browser as Back or a page zoom.
  authority.own(passUnusedInputToWorld(canvas, platform.passToWorld));
  // The canvas can fill a shell that other surfaces share. The world draws,
  // and takes presses, only where the host's world viewport puts it.
  const worldViewport = attachWorldViewport(scene, canvas);
  authority.own(() => worldViewport.dispose());
  authority.own(gateWorldInput(canvas));

  let simLight: HemisphericLight | null = null;
  authority.own(() => { simLight?.dispose(); simLight = null; });
  if (simMode) {
    scene.clearColor = new Color4(0.45, 0.65, 0.92, 1);
    simLight = new HemisphericLight("sim-light", new Vector3(0, 1, 0), scene);
    simLight.intensity = 1.1 * ambientFillMultiplier;
  }

  const downloadMeter = createMapDownloadMeter({ nowMs: clock.nowMs, after: (ms, callback) => clock.after(callback, ms) });
  authority.own(() => downloadMeter.destroy());
  const oceanEnabled = (): boolean => (settings.has("map.ocean") ? settings.get("map.ocean") !== "off" : true);
  const oceanFlat = (): boolean => (settings.has("map.ocean") ? settings.get("map.ocean") === "flat" : false);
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
  const waterClarityMeters = (): number => {
    if (!settings.has("map.ocean.waterClarityMeters")) return 0;
    const value = settings.get("map.ocean.waterClarityMeters");
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
  };
  const coastlineRuntime: CoastlineRuntime = createCoastlineRuntime(scene, {
    oceanDataBaseUrl: options.oceanDataBaseUrl,
    createSdfRunner: options.mapPorts.createCoastlineSdfRunner ? () => options.mapPorts.createCoastlineSdfRunner?.() ?? null : undefined,
    onDownloadBytes: downloadMeter.addBytes,
    nowMs: clock.nowMs,
    onChange: () => {
      if (disposed) return;
      if (oceanEnabled()) {
        setOceanCoastlineState(scene, coastlineRuntime.getShaderState(worldMatrix(), coastBufferMeters(), waterClarityMeters(), minFetchDepthMeters(), oceanFlat()));
      }
      scheduler.requestRender();
    },
  });
  authority.own(() => {
    setOceanCoastlineState(scene, null);
    coastlineRuntime.dispose();
  });
  const activeRasterOverlays = (): RasterOverlaySource[] => RASTER_OVERLAY_SOURCES.filter(
    source => settings.has(source.settingId) && settings.get(source.settingId) === true,
  );
  const hillshadeEnabled = (): boolean => settings.has(TERRAIN_HILLSHADE_ID) && settings.get(TERRAIN_HILLSHADE_ID) === true;
  setTerrainHillshadeEnabled(scene, hillshadeEnabled());
  const worldRasterOverlayRuntime: WorldRasterOverlayRuntime = createWorldRasterOverlayRuntime(scene, {
    nowMs: clock.nowMs,
    onChange: () => {
      if (disposed) return;
      if (status.mode === "google-tiles" && activeRasterOverlays().length > 0) {
        setWorldRasterOverlayState(scene, worldRasterOverlayRuntime.getShaderState(worldMatrix()));
      } else {
        setWorldRasterOverlayState(scene, null);
      }
      scheduler.requestRender();
    },
  });
  authority.own(() => {
    setWorldRasterOverlayState(scene, null);
    worldRasterOverlayRuntime.dispose();
  });
  let tilesRuntime: ReturnType<typeof createGoogleTilesRuntime> | null = null;
  // Counts map selections, so that Google mode waiting for the host's 3D Tiles code yields to a later one.
  let mapSelection = 0;
  let googleWanted = shouldStartGoogle;
  let providerUnsubscribe: (() => void) | null = null;
  let providerPendingTimer: (() => void) | null = null;
  let activeProviderKey: string | null = null;
  let failedProviderKey: string | null = null;
  let googleStartupStage: "none" | "root" | "content" | "model" = "none";
  let googleTerrainDetailTarget: number | null = null;
  const anchorForRefinement = (value: unknown): GoogleTerrainDetailAnchor => (value === "focus" ? "focus-point" : "camera");
  let googleTerrainDetailAnchor: GoogleTerrainDetailAnchor = anchorForRefinement(settings.get("map.focus.refineFrom"));
  let rasterTilesRuntime: ReturnType<typeof createRasterTilesRuntime> | null = null;
  let googleTilesStartupWatchdog: (() => void) | null = null;
  let fallbackExperienceCreated = false;
  let fallbackExperience: FallbackExperience | null = null;
  let fallbackWanted = false;
  let fallbackGuardDecision: SurfacePolicyDecision | null = null;
  let fallbackGuardRepresentation: SurfaceRepresentation | null = null;
  let fallbackShowAnyway = false;
  const fallbackCompilingMeshes = new WeakSet<AbstractMesh>();
  const fallbackCompiledMeshes = new WeakSet<AbstractMesh>();
  const ensureFallbackMeshCompiled = (mesh: AbstractMesh): void => {
    if (fallbackCompiledMeshes.has(mesh) || fallbackCompilingMeshes.has(mesh)) return;
    const mat = mesh.material as {
      forceCompilation?: (
        mesh: AbstractMesh,
        onCompiled?: () => void,
        options?: { clipPlane?: boolean },
        onError?: () => void,
      ) => void;
    } | null;
    if (typeof mat?.forceCompilation !== "function") return;
    fallbackCompilingMeshes.add(mesh);
    const onCompiled = (): void => {
      fallbackCompilingMeshes.delete(mesh);
      fallbackCompiledMeshes.add(mesh);
      if (!disposed && fallbackWanted && mesh.isEnabled()) {
        scheduler.requestRender();
      }
    };
    const onError = (): void => {
      fallbackCompilingMeshes.delete(mesh);
    };
    try {
      mat.forceCompilation(mesh, onCompiled, undefined, onError);
    } catch {
      fallbackCompilingMeshes.delete(mesh);
    }
  };
  let fallbackPolicyKey = "null";
  const fallbackPolicyListeners = new Set<(decision: SurfacePolicyDecision | null) => void>();
  const decisionKey = (d: SurfacePolicyDecision | null): string => d
    ? `${d.representation}|${d.approximate}|${d.canShowAnyway}|${d.showAnywayHint ?? ""}|${d.message}`
    : "null";
  const publishFallbackDecision = (next: SurfacePolicyDecision | null): void => {
    fallbackGuardDecision = next;
    const key = decisionKey(next);
    if (key === fallbackPolicyKey) return;
    fallbackPolicyKey = key;
    for (const listener of [...fallbackPolicyListeners]) listener(next);
  };
  let googleLight: HemisphericLight | null = null;
  let clipping: ReturnType<typeof createCameraClipping> | null = null;
  let geospatialCamera: GeospatialCamera | null = null;
  let cameraController: CameraController | null = null;
  // Panini (camera.projection, shaped by camera.panini.*), only on the globe
  // camera, drawn one of two ways (camera.panini.method): geometry moves each
  // vertex in the materials' own vertex stage, the warp bends the finished
  // picture in a pass of its own. Either exists only while it changes the
  // picture; rectilinear compiles both out.
  const paniniNumber = (id: string, fallback: number): number => {
    if (!settings.has(id)) return fallback;
    const value = settings.get(id);
    return typeof value === "number" && Number.isFinite(value) ? value : fallback;
  };
  const paniniShape = (): PaniniShape => clampPaniniShape({
    distance: paniniNumber("camera.panini.distance", 1),
    verticalCompensation: paniniNumber("camera.panini.verticalCompensation", 0),
  });
  const paniniAccepts = (camera: Camera): boolean => camera === geospatialCamera;
  const paniniPass = createPaniniPass(scene, renderer.engine, { accepts: paniniAccepts, shape: paniniShape });
  const paniniGeometry = createPaniniGeometry(scene, { accepts: paniniAccepts });
  let paniniSuppressed = false;
  const paniniMethod = (): "geometry" | "warp" => settings.has("camera.panini.method") && settings.get("camera.panini.method") === "warp" ? "warp" : "geometry";
  const syncPanini = (): void => {
    const shape = paniniShape();
    const on = !paniniSuppressed && settings.has("camera.projection") && settings.get("camera.projection") === "panini" && !isPaniniIdentity(shape);
    const method = paniniMethod();
    paniniPass.sync(on && method === "warp");
    paniniGeometry.sync(on && method === "geometry" ? shape : null);
  };
  const cameraSafeAreaFraming = attachCameraSafeAreaFraming(scene, canvas, {
    mode: () => cameraSettings.centering(),
    outlineFadeInMs: () => cameraSettings.safeAreaIndicatorFadeInMs(),
    outlineFadeOutMs: () => cameraSettings.safeAreaIndicatorFadeOutMs(),
    outlineHoldMs: () => cameraSettings.safeAreaIndicatorHoldMs(),
    mapOutputCenter: (point, camera) => {
      if (paniniSuppressed || camera !== geospatialCamera || !settings.has("camera.projection") || settings.get("camera.projection") !== "panini") return point;
      const projection = paniniProjectionForCamera(camera, paniniShape());
      if (!projection) return point;
      const [x, y] = paniniOutputToSourceNdc(point.x, point.y, projection);
      return { x, y };
    },
    glideKeepPerFrame: () => {
      const value = settings.has("camera.inertiaDecay") ? settings.get("camera.inertiaDecay") : DEFAULT_INERTIA_DECAY_PER_FRAME;
      return typeof value === "number" && Number.isFinite(value) ? value : DEFAULT_INERTIA_DECAY_PER_FRAME;
    },
    requestRender: () => scheduler.requestRender(),
    beginContinuous: () => scheduler.beginContinuous(),
    endContinuous: () => scheduler.endContinuous(),
  });
  authority.own(() => cameraSafeAreaFraming.dispose());
  if (settings.has("camera.centering")) authority.own(settings.watch("camera.centering", () => scheduler.requestRender()));
  let inertialCameraController: InertialCameraController<HTMLCanvasElement> | null = null;
  let inputController: InputController | null = null;
  let orbitModeActive = false;
  // Where zoom acts, the pin and Pick point (navigationAnchorService.ts), made with the camera, and their markers.
  let navigationAnchors: NavigationAnchorService | null = null;
  let anchorMarkers: NavigationAnchorMarkers | null = null;
  // The compass center's ball (input.showCompassCenter, a developer tool), made only while it is switched on.
  let compassSphere: CompassCenterSphere | null = null;
  let compassSphereLoading = false;
  // Shown aircraft regions (`TerrainRegionLease.setVisible`), drawn once one is shown.
  let regionOverlay: TerrainRegionOverlay | null = null;
  let regionOverlayLoading = false, regionOverlayFailed = false;
  // Areas of the earth (Select area). A click picker, while armed, takes the click Pick point would.
  let mapClickPicker: MapClickPicker | null = null;
  let areaOverlay: { show(drawings: readonly EarthAreaDrawing[]): void; dispose(): void } | null = null;
  let areaOverlayLoading = false, areaOverlayFailed = false;
  let pendingAreas: readonly EarthAreaDrawing[] = [];
  const anchorListeners = new Set<() => void>();
  let simRunning = simMode && options.external?.running !== false;
  let simTick: ((deltaSeconds: number) => void) | null = options.external?.onFrame ?? null;
  let simViewState: GlobeViewState | null = null;
  let preparationViewState: GlobeViewState | null = null;
  let preparationRadiusMeters = 0;
  let preparationCamera: UniversalCamera | null = null;
  let activePreparationCamera: Camera | null = null;
  let preparationPreviousCamera: Camera | null = null;
  let preparationTick: ((now: number) => void) | null = null;
  let cancelPreparation: ((error: Error) => void) | null = null;
  const terrainRegions = createTerrainRegions({
    nowMs: clock.nowMs, sourceGeneration: () => { advanceCurrentSurface(); return sourceGeneration; },
    coverage: (demand, tier, outline) => status.mode === "google-tiles" ? tilesRuntime?.getRegionCoverage(demand, tier, outline) ?? null
      : status.mode === "raster-basemap" ? rasterTilesRuntime?.getRegionCoverage(demand, tier, outline) ?? null : null,
    groundHeight: (lat, lon) => { const hit = surface.sample(lat, lon); return hit && Number.isFinite(hit.heightMeters) ? hit.heightMeters : null; },
    groundCoverage: (demand) => status.mode === "google-tiles" ? tilesRuntime?.getSupportCoverage(demand) ?? null
      : status.mode === "raster-basemap" ? rasterTilesRuntime?.getSupportCoverage(demand) ?? null : null,
    unavailableReason: () => status.mode === "fallback" ? status.lastError ?? "Map geometry is not available. You can spawn now and let the map continue loading." : null,
    beginContinuous: () => scheduler.beginContinuous(), endContinuous: () => scheduler.endContinuous(), requestRender: () => scheduler.requestRender(),
  });
  authority.own(() => terrainRegions.dispose());

  let activeRasterBaseMap = options.rasterBaseMap ?? null;
  let requestedRenderPause = false;
  // The maps can call this during initialization, before the query is created.
  let refreshCurrentSurface = (): void => {};
  /** The displayed surface's revision, once the query exists. */
  let surfaceRevision = (): number | undefined => undefined;
  let afterSurfaceSettlement: (() => void) | null = null;
  const currentSurfaceChanged = (change: SurfaceOwnerChange): void => {
    if (disposed) return;
    refreshCurrentSurface();
    if (disposed || change !== "loading" || afterSurfaceSettlement) return;
    // A single coalesced read after async owner queue/reservation cleanup;
    // this is the host clock, no loading/readiness polling or rendering loop.
    let finished = false, cancelled = false;
    let stop: (() => void) | null = null;
    const cancel = (): void => { cancelled = true; const owned = stop; stop = null; owned?.(); };
    afterSurfaceSettlement = cancel;
    try {
      stop = clock.after(() => {
        finished = true;
        if (afterSurfaceSettlement === cancel) afterSurfaceSettlement = null;
        if (!cancelled && !disposed) refreshCurrentSurface();
      }, 0);
    } catch (error) {
      if (afterSurfaceSettlement === cancel) afterSurfaceSettlement = null;
      finishOwnedCleanup([cancel], "Surface settlement scheduling and cleanup failed.", [error]);
    }
    if (finished || cancelled || disposed) {
      if (afterSurfaceSettlement === cancel) afterSurfaceSettlement = null;
      cancel();
    }
  };
  authority.own(() => { const stop = afterSurfaceSettlement; afterSurfaceSettlement = null; stop?.(); });
  const rememberMapDrain = (drain: Promise<void>): void => {
    mapDrains.add(drain);
    void drain.then(() => mapDrains.delete(drain), error => { mapDrains.delete(drain); retirementErrors.push(error); });
  };
  /** Changes when a map runtime starts or retires: what is drawn changes with it. */
  let mapGeneration = 0;
  const startMap = <T>(create: () => T): T => {
    mapGeneration += 1;
    try { return create(); }
    catch (error) {
      // A hot source/key switch can recover into another map before this
      // partially created parser finishes. Its error still owns the real drain.
      if (error instanceof NativeMapStartupError) rememberMapDrain(error.whenSettled());
      throw error;
    }
  };
  const retireMap = (owner: { dispose(): void; whenSettled(): Promise<void> } | null): void => {
    if (!owner) return;
    mapGeneration += 1;
    let cleanupError: unknown;
    try { owner.dispose(); } catch (error) { cleanupError = error; retirementErrors.push(error); }
    rememberMapDrain(owner.whenSettled());
    if (cleanupError !== undefined) throw cleanupError;
  };
  authority.own(() => { retireMap(tilesRuntime); tilesRuntime = null; });
  authority.own(() => { retireMap(rasterTilesRuntime); rasterTilesRuntime = null; });
  authority.own(() => { inputController?.destroy(); inputController = null; });
  authority.own(() => { inertialCameraController?.cancel(); inertialCameraController = null; });
  authority.own(() => { const owned = compassSphere; compassSphere = null; owned?.dispose(); });
  authority.own(() => { const owned = regionOverlay; regionOverlay = null; owned?.dispose(); });
  authority.own(() => { const owned = areaOverlay; areaOverlay = null; owned?.dispose(); });
  authority.own(() => {
    // The pin, Pick point, gestures' anchors and markers go with the runtime; Controls says nothing of them after.
    const owned = navigationAnchors, markers = anchorMarkers;
    navigationAnchors = null; anchorMarkers = null;
    finishOwnedCleanup([() => owned?.dispose(), () => markers?.destroy(), () => setAnchorNotes(() => null), () => anchorListeners.clear()],
      "Navigation anchor cleanup failed.");
  });
  authority.own(() => paniniPass.dispose());
  authority.own(() => paniniGeometry.dispose());
  authority.own(options.lifecycle.onDeviceLost(() => {
    paniniPass.suspend();
  }));
  authority.own(options.lifecycle.onDeviceRestored(() => {
    paniniPass.resume();
  }));
  const overlayCamera = new Camera("globe-overlay-camera", Vector3.Zero(), scene);
  overlayCamera.layerMask = OVERLAY_LAYER_MASK;
  let overlayMainCamera: Camera | null = null;
  const overlayActiveCameras: [Camera, Camera] = [overlayCamera, overlayCamera];
  const overlayIdentityView = Matrix.Identity();
  (overlayCamera as unknown as { _getViewMatrix: () => Matrix })._getViewMatrix = () =>
    overlayMainCamera ? overlayMainCamera.getViewMatrix() : overlayIdentityView;
  const overlayBeforeRender = scene.onBeforeRenderObservable.add(() => {
    if (disposed) return;
    const mainCam = scene.activeCamera;
    if (!mainCam || mainCam === overlayCamera || mainCam.cameraRigMode !== 0 || presentationMaskBefore !== null) {
      if (scene.activeCameras && (scene.activeCameras === overlayActiveCameras || scene.activeCameras.includes(overlayCamera))) scene.activeCameras = null;
      overlayMainCamera = null;
      return;
    }
    let hasOverlayMesh = false;
    const meshes = scene.meshes;
    for (let i = 0; i < meshes.length; i++) {
      const mesh = meshes[i];
      if ((mesh.layerMask & OVERLAY_LAYER_MASK) !== 0 && mesh.isEnabled() && mesh.isVisible) {
        hasOverlayMesh = true;
        break;
      }
    }
    if (!hasOverlayMesh) {
      if (scene.activeCameras && (scene.activeCameras === overlayActiveCameras || scene.activeCameras.includes(overlayCamera))) scene.activeCameras = null;
      overlayMainCamera = null;
      return;
    }
    overlayMainCamera = mainCam;
    overlayCamera.position.copyFrom(mainCam.globalPosition);
    overlayCamera.fov = mainCam.fov;
    overlayCamera.fovMode = mainCam.fovMode;
    overlayCamera.minZ = mainCam.minZ;
    overlayCamera.maxZ = mainCam.maxZ;
    overlayCamera.viewport.x = mainCam.viewport.x;
    overlayCamera.viewport.y = mainCam.viewport.y;
    overlayCamera.viewport.width = mainCam.viewport.width;
    overlayCamera.viewport.height = mainCam.viewport.height;
    overlayCamera.freezeProjectionMatrix(mainCam.getProjectionMatrix());
    overlayActiveCameras[0] = mainCam;
    overlayActiveCameras[1] = overlayCamera;
    if (scene.activeCameras !== overlayActiveCameras) scene.activeCameras = overlayActiveCameras;
  });
  const overlayAfterRender = scene.onAfterRenderObservable.add(() => {
    if (overlayMainCamera && scene.activeCamera === overlayCamera) {
      scene.activeCamera = overlayMainCamera;
    }
  });
  authority.own(() => {
    scene.onBeforeRenderObservable.remove(overlayBeforeRender);
    scene.onAfterRenderObservable.remove(overlayAfterRender);
    if (scene.activeCameras && scene.activeCameras.includes(overlayCamera)) scene.activeCameras = null;
    if (overlayMainCamera && scene.activeCamera === overlayCamera) scene.activeCamera = overlayMainCamera;
    overlayMainCamera = null;
    overlayCamera.dispose();
  });
  authority.own(() => {
    const ownedClipping = clipping, ownedCamera = geospatialCamera, ownedPreparation = preparationCamera;
    clipping = null; geospatialCamera = null; cameraController = null; preparationCamera = null;
    finishOwnedCleanup([
      () => { if (scene.activeCamera === ownedCamera || scene.activeCamera === ownedPreparation) scene.activeCamera = previousActiveCamera; },
      () => ownedClipping?.dispose(), () => ownedCamera?.dispose(), () => ownedPreparation?.dispose(),
    ], "Owned globe camera cleanup failed.");
  });
  authority.own(() => {
    const owned = fallbackExperience; fallbackExperience = null;
    fallbackPolicyListeners.clear();
    finishOwnedCleanup([
      () => owned?.reliefMesh.dispose(false, true),
      () => owned?.globeMesh.dispose(false, true),
      () => owned?.light.dispose(),
    ], "Fallback globe cleanup failed.");
  });
  authority.own(() => { googleLight?.dispose(); googleLight = null; });
  // Focus points: the built-in orbit target and those a host registers.
  const focusPoints = new Map<string, FocusPoint>();
  const syncFocusChoices = (): void => settings.setChoices("map.focus.point", [
    { id: "orbit-target", label: simMode ? "Simulation origin" : "Orbit target" },
    ...[...focusPoints.values()].map(point => ({ id: point.id, label: point.label })),
  ]);
  syncFocusChoices();
  const worldMatrix = (): ReturnType<TransformNode["computeWorldMatrix"]> | null => (worldRoot ? worldRoot.computeWorldMatrix(true) : null);
  const ecefToScene = (ecef: { x: number; y: number; z: number }): Vector3 => {
    const world = worldMatrix();
    const point = new Vector3(ecef.x, ecef.y, ecef.z);
    return world ? Vector3.TransformCoordinates(point, world) : point;
  };
  /** The orbit target in ECEF: the globe camera's target, or a simulation's floating origin. */
  const orbitTargetInvWorld = Matrix.Identity();
  const orbitTargetOut = { x: 0, y: 0, z: 0 };
  const orbitTarget = (): { x: number; y: number; z: number } | null => {
    if (worldRoot) {
      if (!worldRoot.parent) return null;
      worldRoot.computeWorldMatrix(true).invertToRef(orbitTargetInvWorld);
      const m = orbitTargetInvWorld.m;
      const w = m[15] || 1;
      orbitTargetOut.x = m[12] / w;
      orbitTargetOut.y = m[13] / w;
      orbitTargetOut.z = m[14] / w;
      return orbitTargetOut;
    }
    const center = geospatialCamera?.center;
    if (!center) return null;
    orbitTargetOut.x = center.x;
    orbitTargetOut.y = center.y;
    orbitTargetOut.z = center.z;
    return orbitTargetOut;
  };
  const coastlineInvWorld = Matrix.Identity();
  const coastlineEyeEcef = Vector3.Zero();
  const syncCoastlinePaused = (): void => {
    coastlineRuntime.setPaused(requestedRenderPause || mapsSuspended || !oceanEnabled());
    worldRasterOverlayRuntime.setPaused(requestedRenderPause || mapsSuspended || status.mode !== "google-tiles");
  };
  const syncWorldOverlayShaderOnly = (): void => {
    if (disposed) return;
    if (status.mode !== "google-tiles" || activeRasterOverlays().length === 0) {
      setWorldRasterOverlayState(scene, null);
      return;
    }
    setWorldRasterOverlayState(scene, worldRasterOverlayRuntime.getShaderState(worldMatrix()));
  };
  const syncWorldOverlayViewAndShader = (): void => {
    if (disposed) return;
    const overlays = status.mode === "google-tiles" ? activeRasterOverlays() : [];
    if (overlays.length === 0) {
      worldRasterOverlayRuntime.setPaused(true);
      worldRasterOverlayRuntime.updateView(0, 0, 1e6, overlays);
      setWorldRasterOverlayState(scene, null);
      return;
    }
    worldRasterOverlayRuntime.setPaused(requestedRenderPause || mapsSuspended);
    const world = worldMatrix();
    const camera = scene.activeCamera;
    let focusLat = NaN;
    let focusLon = NaN;
    let spanDist = NaN;
    if (camera?.globalPosition) {
      if (world) {
        world.invertToRef(coastlineInvWorld);
        Vector3.TransformCoordinatesToRef(camera.globalPosition, coastlineInvWorld, coastlineEyeEcef);
      } else {
        coastlineEyeEcef.copyFrom(camera.globalPosition);
      }
      if (
        Number.isFinite(coastlineEyeEcef.x)
        && Number.isFinite(coastlineEyeEcef.y)
        && Number.isFinite(coastlineEyeEcef.z)
        && coastlineEyeEcef.lengthSquared() > 1e6
      ) {
        const eyeGeo = ecefToGeodetic(coastlineEyeEcef.x, coastlineEyeEcef.y, coastlineEyeEcef.z);
        const altMeters = Math.max(100, eyeGeo.altMeters);
        focusLat = eyeGeo.latRad * RAD_TO_DEG;
        focusLon = eyeGeo.lonRad * RAD_TO_DEG;
        spanDist = altMeters;
        const target = orbitTarget();
        if (target && Number.isFinite(target.x) && Number.isFinite(target.y) && Number.isFinite(target.z) && target.x * target.x + target.y * target.y + target.z * target.z > 1e6) {
          const dist = Math.hypot(target.x - coastlineEyeEcef.x, target.y - coastlineEyeEcef.y, target.z - coastlineEyeEcef.z);
          if (dist > 50 && dist <= Math.max(100_000, altMeters * 6)) {
            const targetGeo = ecefToGeodetic(target.x, target.y, target.z);
            focusLat = targetGeo.latRad * RAD_TO_DEG;
            focusLon = targetGeo.lonRad * RAD_TO_DEG;
            spanDist = Math.max(altMeters, dist * 0.75);
          }
        }
      }
    } else {
      const view = simViewState ?? cameraController?.getViewState() ?? null;
      if (view && Number.isFinite(view.latDeg) && Number.isFinite(view.lonDeg)) {
        focusLat = view.latDeg;
        focusLon = view.lonDeg;
        spanDist = Math.max(100, view.zoomMeters);
      }
    }
    if (Number.isFinite(focusLat) && Number.isFinite(focusLon) && Number.isFinite(spanDist)) {
      worldRasterOverlayRuntime.updateView(focusLat, focusLon, spanDist, overlays);
    }
    setWorldRasterOverlayState(scene, worldRasterOverlayRuntime.getShaderState(world));
  };
  const syncCoastlineShaderOnly = (): void => {
    if (disposed) return;
    if (!oceanEnabled()) {
      setOceanCoastlineState(scene, null);
      return;
    }
    setOceanCoastlineState(scene, coastlineRuntime.getShaderState(worldMatrix(), coastBufferMeters(), waterClarityMeters(), minFetchDepthMeters(), oceanFlat()));
  };
  const syncCoastlineViewAndShader = (): void => {
    if (disposed) return;
    if (!oceanEnabled()) {
      coastlineRuntime.setPaused(true);
      setOceanCoastlineState(scene, null);
      return;
    }
    coastlineRuntime.setPaused(requestedRenderPause || mapsSuspended);
    const bufferMeters = coastBufferMeters();
    const world = worldMatrix();
    const camera = scene.activeCamera;
    if (camera?.globalPosition) {
      if (world) {
        world.invertToRef(coastlineInvWorld);
        Vector3.TransformCoordinatesToRef(camera.globalPosition, coastlineInvWorld, coastlineEyeEcef);
      } else {
        coastlineEyeEcef.copyFrom(camera.globalPosition);
      }
      if (
        Number.isFinite(coastlineEyeEcef.x)
        && Number.isFinite(coastlineEyeEcef.y)
        && Number.isFinite(coastlineEyeEcef.z)
        && coastlineEyeEcef.lengthSquared() > 1e6
      ) {
        const eyeGeo = ecefToGeodetic(coastlineEyeEcef.x, coastlineEyeEcef.y, coastlineEyeEcef.z);
        const altMeters = Math.max(0, eyeGeo.altMeters);
        let focusLat = eyeGeo.latRad * RAD_TO_DEG;
        let focusLon = eyeGeo.lonRad * RAD_TO_DEG;
        const target = orbitTarget();
        if (target && Number.isFinite(target.x) && Number.isFinite(target.y) && Number.isFinite(target.z)) {
          const dist = Math.hypot(
            target.x - coastlineEyeEcef.x,
            target.y - coastlineEyeEcef.y,
            target.z - coastlineEyeEcef.z,
          );
          if (dist > 100 && dist <= Math.max(50_000, altMeters * 4)) {
            const midX = 0.5 * (coastlineEyeEcef.x + target.x);
            const midY = 0.5 * (coastlineEyeEcef.y + target.y);
            const midZ = 0.5 * (coastlineEyeEcef.z + target.z);
            if (midX * midX + midY * midY + midZ * midZ > 1e6) {
              const midGeo = ecefToGeodetic(midX, midY, midZ);
              focusLat = midGeo.latRad * RAD_TO_DEG;
              focusLon = midGeo.lonRad * RAD_TO_DEG;
            }
          }
        }
        coastlineRuntime.updateView(focusLat, focusLon, altMeters, bufferMeters);
      }
    } else {
      const view = simViewState ?? cameraController?.getViewState() ?? null;
      if (view && Number.isFinite(view.latDeg) && Number.isFinite(view.lonDeg)) {
        coastlineRuntime.updateView(view.latDeg, view.lonDeg, Math.max(0, view.zoomMeters), bufferMeters);
      }
    }
    setOceanCoastlineState(scene, coastlineRuntime.getShaderState(world, bufferMeters, waterClarityMeters(), minFetchDepthMeters(), oceanFlat()));
  };
  // Both maps' updates in one frame see the same focus position; outside a
  // frame, such as a host's own update, it is read fresh.
  let inFrame = false;
  // From the start of a tick until its render: meshes added now are drawn by
  // that render, so they ask for no frame of their own (sceneUpdates.ts).
  let preparingFrame = false;
  let captureBegan = false;
  let focusCache: { value: { x: number; y: number; z: number } | null } | null = null;
  const closeFrame = (): void => {
    const hadCapture = captureBegan;
    // Retire bookkeeping before invoking the supplied capture port. A
    // throwing or reentrant cleanup must not keep this frame/focus alive.
    inFrame = false; preparingFrame = false; captureBegan = false; focusCache = null;
    if (hadCapture) terrainCapture?.endFrame();
  };
  authority.own(closeFrame);
  /** The selected focus point, read at most once per rendered frame. */
  const focusPosition = (): { x: number; y: number; z: number } | null => {
    if (inFrame && focusCache) return focusCache.value;
    const id = String(settings.get("map.focus.point"));
    const point = focusPoints.get(id);
    let value: { x: number; y: number; z: number } | null = null;
    try { value = point ? point.getPosition() : orbitTarget(); } catch { value = null; }
    value = value && [value.x, value.y, value.z].every(Number.isFinite) ? { x: value.x, y: value.y, z: value.z } : null;
    if (inFrame) focusCache = { value };
    return value;
  };
  /** The region to load around the focus point, when the focus mode asks for one. */
  const focusRequest = (): { mode: "around" | "both"; position: { x: number; y: number; z: number }; radiusMeters: number; horizonCull: boolean } | null => {
    const mode = settings.get("map.focus.mode");
    if (mode !== "around" && mode !== "both") return null;
    const position = focusPosition();
    if (!position) return null;
    const radius = settings.get("map.focus.radius");
    return { mode, position, radiusMeters: typeof radius === "number" ? radius : 0, horizonCull: settings.get("map.focus.horizonCull") !== false };
  };

  // A provider's key goes into its requests only: the source the rest of the app sees has none.
  const keyedSource = (source: RasterBaseMapSource): RasterBaseMapSource => {
    const key = source.apiKey ? settings.get(source.apiKey.parameter) : "";
    return withSourceKey(source, typeof key === "string" ? key : "");
  };
  let activeTerrainSource = resolveTerrainSource(options.terrainSource);
  const detailAdjustedListeners = new Set<(decision: AutoDetailDecision) => void>();
  let lastRasterFrameAt = clock.nowMs();
  let framesRendering = 0;
  authority.own(scheduler.onActiveChange(active => { if (active) framesRendering = 0; }));
  const worldRoot = options.external?.worldRoot ?? null;
  if (worldRoot) options.lifecycle.motion?.setStaticWorldRoot(worldRoot);

  const minFrameIntervalMs = (): number => { const cap = settings.get("renderer.frameRateCap"); return typeof cap === "number" && cap > 0 ? 1000 / cap : 0; };
  /**
   * Maps update in the host's work passes, drawing only what changed, where
   * the host runs them and the setting is on. A terrain performance capture
   * measures drawn frames, so it keeps maps updating in them.
   */
  const mapsUpdateInWork = (): boolean => options.workPasses === true && typeof scheduler.requestWork === "function" && !terrainCapture
    && (!settings.has(DRAW_ONLY_CHANGES_ID) || settings.get(DRAW_ONLY_CHANGES_ID) !== false);
  let mapWorkHolds = 0;
  let mapWorkRequested = false;
  let workCapTimer: (() => void) | null = null;
  const clearWorkCapTimer = (): void => {
    const stop = workCapTimer;
    workCapTimer = null;
    stop?.();
  };
  authority.own(clearWorkCapTimer);
  /** The maps have work for their next update; a frame is drawn for it only if what is drawn changes. */
  const requestMapWork = (): void => {
    if (disposed || mapsSuspended || platform.isHidden()) return;
    if (!mapsUpdateInWork()) { scheduler.requestRender(); return; }
    mapWorkRequested = true;
    scheduler.requestWork!();
  };
  const holdMaps = (): MapHold => {
    if (!mapsUpdateInWork()) { scheduler.beginContinuous(); return "frames"; }
    mapWorkHolds += 1;
    requestMapWork();
    return "work";
  };
  const releaseMaps = (hold: MapHold | null): void => {
    if (hold === "frames") scheduler.endContinuous();
    else if (hold === "work") mapWorkHolds = Math.max(0, mapWorkHolds - 1);
  };

  // Held while Google tiles are initializing when work-pass event wakes are
  // unavailable (legacy frame-driven mode or terrain captures). In work-pass
  // mode, 3d-tiles-renderer's `needs-update` and completion events drive wakes.
  let startupHeld = false;
  let startupHold: MapHold | null = null;
  const releaseStartupHold = (): void => {
    if (!startupHeld) return;
    startupHeld = false;
    const hold = startupHold;
    startupHold = null;
    releaseMaps(hold);
  };
  const holdStartup = (acquireHold = !mapsUpdateInWork()): void => {
    startupHeld = true;
    startupHold = acquireHold ? holdMaps() : null;
  };

  // Streaming signal: shared between the tiles event wiring (which sets it via
  // beginStreaming/endStreaming) and the public onTilesStreamingChange API.
  const streamingListenersRef = new Set<(streaming: boolean) => void>();
  const streamingActiveRef = { value: false };

  // Render-on-demand scheduler. The tick runs inertial decay, tiles streaming,
  // and the scene render in that order; the scheduler keeps pumping while
  // inertia is still active or while a continuous-mode caller (e.g. tile load)
  // holds a reference, and idles otherwise.
  const status: BabylonRuntimeStatus = {
    mode: shouldStartGoogle && !useProvider ? "google-tiles" : "fallback",
    message: shouldStartGoogle
      ? useProvider ? "Checking Google 3D Tiles access." : "Google Photorealistic 3D Tiles are initializing."
      : "Fallback mode active.",
    googleApiKeyProvided: hasGoogleApiKey,
    rasterBaseMap: activeRasterBaseMap,
    terrainSource: activeTerrainSource,
    lastError: null,
    retiredSource: null,
  };
  /** Both maps' updates, once per host frame: in its work pass or in its drawn frame's preparation. */
  let pumpedAt = Number.NEGATIVE_INFINITY;
  const pumpMaps = (now: number): void => {
    pumpedAt = now;
    mapWorkRequested = false;
    let started = profiler.clock();
    tilesRuntime?.update();
    adoptGoogleCoverage();
    profiler.add("map/google tiles", started);
    started = profiler.clock();
    // Opaque presentations suspend map work; see-through presentations still draw map frames.
    rasterTilesRuntime?.reportFrame(now, now - lastRasterFrameAt, platform.isHidden() || mapsSuspended);
    lastRasterFrameAt = now;
    rasterTilesRuntime?.update();
    profiler.add("map/raster tiles", started);
  };
  /** What the last drawn frame showed of the maps; a work pass that changes it asks for a frame. */
  let drawnState = "";
  let vectorOverlay: VectorOverlay | null = null;
  const vectorGeo = { latRad: 0, lonRad: 0, altMeters: 0 };
  const drawState = (): string => `${mapGeneration}:${fallbackExperience?.globeMesh.isEnabled() === true}:${fallbackExperience?.reliefMesh.isEnabled() === true}:${surfaceRevision() ?? "-"}`
    + `:${rasterTilesRuntime?.getDrawRevision() ?? "-"}:${tilesRuntime?.getRevision() ?? "-"}:${coastlineRuntime.getRevision()}:${worldRasterOverlayRuntime.getRevision()}:${vectorOverlay?.revision() ?? "-"}`;
  const prepareWork = (workNow: number, frame?: { readonly presenting: boolean }): void => {
    if (disposed || inFrame || (mapWorkHolds === 0 && !mapWorkRequested)) return;
    // Avoid spinning work passes while suspended, hidden, or when no map runtime exists.
    if ((!tilesRuntime && !rasterTilesRuntime) || mapsSuspended || platform.isHidden()) {
      clearWorkCapTimer();
      mapWorkRequested = false;
      return;
    }
    // A held load keeps the host's work passes coming while nothing is drawn.
    if (mapWorkHolds > 0) scheduler.requestWork?.();
    // The frame drawn now updates the maps itself, after the camera has moved.
    if (frame?.presenting) { clearWorkCapTimer(); return; }
    const interval = minFrameIntervalMs();
    // At most as often as frames would be drawn: wait via one cancellable deadline.
    if (interval > 0 && workNow - pumpedAt < interval - 1) {
      if (!workCapTimer) {
        workCapTimer = clock.after(() => {
          workCapTimer = null;
          if (!disposed && !mapsSuspended && !platform.isHidden()) requestMapWork();
        }, Math.max(1, interval - (workNow - pumpedAt)));
      }
      return;
    }
    clearWorkCapTimer();
    // A frame boundary for the maps' focus position; meshes added now are not
    // this frame's to draw, so they still ask for a frame of their own.
    inFrame = true; focusCache = null;
    try {
      worldViewport.apply();
      followFovAspect();
      const started = profiler.clock();
      updateTerrainPreparationCamera();
      profiler.add("map/camera", started);
      const coastlineStarted = profiler.clock();
      syncCoastlineViewAndShader();
      profiler.add("map/coastline", coastlineStarted);
      syncWorldOverlayViewAndShader();
      pumpMaps(workNow);
      adoptRasterCoverage();
      refreshCurrentSurface();
      if (fallbackWanted) syncFallbackSphereGuard();
      const vectorStarted = profiler.clock();
      vectorOverlay?.update(workNow);
      profiler.add("map/vector", vectorStarted);
    } finally { inFrame = false; focusCache = null; }
    if (!disposed && drawState() !== drawnState) scheduler.requestRender();
  };
  let mapsPumpedForNextReal = false;
  let mapsPumpedAt = Number.NEGATIVE_INFINITY;
  let mapsAfterPumpedForNextReal = false;
  /** Everything a frame does before its render, the host's simulation last. */
  const prepareFrame = (frameNow: number, frameOptions?: { readonly skipWorld?: boolean; readonly pumpMaps?: boolean }): void => {
    // The frame boundary: everything below, the host's simulation included, is this frame's.
    if (disposed) return;
    if (inFrame) throw new Error("The host prepared the globe twice without closing its frame.");
    const skipWorld = frameOptions?.skipWorld === true;
    const pumpMapsOnGenerated = skipWorld && frameOptions?.pumpMaps === true;
    inFrame = true; preparingFrame = true; focusCache = null;
    framesRendering += 1;
    try {
    // Before anything reads the camera's projection this frame.
    worldViewport.apply();
    followFovAspect();
    frameProfile.frame(frameNow);
    profiler.tag("engine frame", renderer.engine.frameId);
    if (!skipWorld) {
      captureBegan = true;
      terrainCapture?.beginFrame(frameNow);
    }
    let started = profiler.clock();
    if (!simMode) {
      inertialCameraController?.update();
      navigationCamera.stepFovReturn(frameNow);
    }
    // When frame generation time-sliced map/tile updates onto the preceding generated frame,
    // consume that fresh work here so the real render frame avoids stacking map CPU on scene.render().
    const usePrePumpedMaps = !skipWorld && mapsPumpedForNextReal && frameNow - mapsPumpedAt < 120;
    if (!skipWorld) mapsPumpedForNextReal = false;
    if ((skipWorld && !pumpMapsOnGenerated) || usePrePumpedMaps) {
      // Keep the auto-detail frame-interval clock aligned with actual presented ticks
      // so frame generation never looks like a 15-30 fps stall to map detail steering.
      rasterTilesRuntime?.reportFrame(frameNow, frameNow - lastRasterFrameAt, platform.isHidden() || mapsSuspended);
      lastRasterFrameAt = frameNow;
    } else {
      updateTerrainPreparationCamera();
      profiler.add("map/camera", started);
      // Window moves, coastline rasterization and field adoption; the distance transform itself runs in the worker when the host supplies one.
      started = profiler.clock();
      syncCoastlineViewAndShader();
      profiler.add("map/coastline", started);
      syncWorldOverlayViewAndShader();
      // This host frame's work pass updated the maps already when it asked for this frame.
      if (pumpedAt !== frameNow) pumpMaps(frameNow);
      else adoptGoogleCoverage();
      adoptRasterCoverage();
      refreshCurrentSurface();
      // A view set before the ground under it was known goes onto it now it is; the next frame picks tiles for it there.
      // Eye contact, when it is on, pushes the eye up instead of copying the ground height.
      if (!skipWorld && !simMode && !navigationHeld) {
        const rev = surfaceRevision();
        const followingGround = cameraController?.settleOnGround(rev) ?? false;
        const lifted = cameraController?.guardEyeAboveGround(rev, { nearPlaneMeters: geospatialCamera?.minZ ?? 0 }).lifted ?? false;
        const eyeContact = cameraController?.stepEyeContact() ?? false;
        if (followingGround || lifted || eyeContact) scheduler.requestRender();
      }
      if (fallbackWanted) syncFallbackSphereGuard();
      const vectorStarted = profiler.clock();
      vectorOverlay?.update(frameNow);
      profiler.add("map/vector", vectorStarted);
      if (pumpMapsOnGenerated) {
        mapsPumpedForNextReal = true;
        mapsPumpedAt = frameNow;
      }
    }
    if (terrainCapture && !skipWorld && status.mode === "google-tiles" && tilesRuntime) {
      terrainCapture.recordModelQueues({ ...tilesRuntime.getLoadingState(), visibleTiles: tilesRuntime.tiles.visibleTiles.size });
    }
    // The host renderer lifecycle has begun this frame before preparing it.
    const deltaSeconds = Math.max(renderer.engine.getDeltaTime() / 1000, 1 / 240);
    simTick?.(deltaSeconds);
    options.framePreparation?.prepare({ nowMs: frameNow, deltaSeconds, scene });
    // Frame generation samples the camera pose before scene.render() raises
    // onBeforeCameraRender. Keep its source projection in sync with the frame
    // that a real render will draw, including on generated-only ticks.
    cameraSafeAreaFraming.update();
    if (disposed || skipWorld) return;
    // Refresh coastline shader ECEF transform after any simulation floating-origin update.
    if (worldRoot) {
      syncCoastlineShaderOnly();
      syncWorldOverlayShaderOnly();
      if (isTerrainSnowEnabled(scene)) updateTerrainSnowView(scene, worldMatrix());
    }
    // After the host has placed its camera and the world: the sky is seen from there.
    started = profiler.clock();
    sky.update();
    profiler.add("sky", started);
    // After the camera has moved this frame, so the ball is drawn where the view turns about now.
    showCompassSphere();
    // After the host has placed the world: the red tint is set in the scene's coordinates.
    showTerrainRegions();
    drawnState = drawState();
    } catch (error) {
      // A failed map operation can have partially changed actual triangles.
      // Publish that owner's new evidence before retiring this frame boundary.
      finishOwnedCleanup([refreshCurrentSurface, closeFrame], "Globe frame preparation and observation/capture cleanup failed.", [error]);
      throw error;
    }
    finally { preparingFrame = false; }
  };
  const afterFrame = (frameNow: number, rendered = true, afterOptions?: { readonly pumpMaps?: boolean }): void => {
    if (!inFrame) return;
    const failures: unknown[] = [];
    try {
      const runPrep = afterOptions?.pumpMaps === true || (rendered && !mapsAfterPumpedForNextReal);
      if (afterOptions?.pumpMaps === true) mapsAfterPumpedForNextReal = true;
      else if (rendered) mapsAfterPumpedForNextReal = false;
      if (runPrep) {
        const started = profiler.clock(); preparationTick?.(frameNow); terrainRegions.tick(frameNow);
        profiler.add("map/terrain preparation", started);
      }
      if (rendered) {
        showAnchorMarkers();
        if (mapDebugEnabled) recordMapDebugEvent("scene-render", { mode: status.mode, enabledMeshes: scene.meshes.filter(mesh => mesh.isEnabled()).length });
      }
    } catch (error) { failures.push(error); }
    finally {
      try { closeFrame(); }
      catch (error) { failures.push(error); }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "Globe frame completion and capture cleanup failed.");
  };
  /** The map's own surface: 2D map tiles and Google 3D Tiles. */
  const isMapSurface = (mesh: AbstractMesh): boolean => Boolean(mesh.metadata?.mapSurface)
    || Boolean(tilesRuntime && mesh.isDescendantOf(tilesRuntime.tiles.group));
  // The sky model: while it is on, the Sun's and the sky's light take the place
  // of the fill lights, which are relative and know no hour.
  const skyAttachment = options.sky.attach({
    isGround: mesh => isMapSurface(mesh) || mesh === fallbackExperience?.globeMesh || mesh === fallbackExperience?.reliefMesh,
    getWorldMatrix: worldMatrix,
    requestRender: scheduler.requestRender,
    onDownloadBytes: downloadMeter.addBytes,
    onLightingChange: active => {
      simLight?.setEnabled(!active);
      googleLight?.setEnabled(!active);
      fallbackExperience?.light.setEnabled(!active && fallbackExperience.globeMesh.isEnabled());
    },
    onExposureCompensationOwnershipChange: owned => {
      skyOwnsExposureCompensation = owned;
      applySceneExposureCompensation();
    },
  });
  authority.own(() => skyAttachment.detach());
  const sky = skyAttachment.runtime;
  // Credits are the shell's to show: the map source HUD links the basemap's,
  // and the Map tab the elevation provider's.
  const statusListeners = new Set<(status: BabylonRuntimeStatus) => void>();
  const rasterDetailListeners = new Set<() => void>();
  const googleDetailListeners = new Set<() => void>();
  let rasterDetailOffset = 0;
  const emitStatus = (): void => {
    if (disposed) return;
    refreshCurrentSurface();
    options.onStatusChange?.({ ...status });
    for (const listener of [...statusListeners]) listener({ ...status });
  };
  let activeVectorProvider = resolveVectorProvider(settings.has(VECTOR_PROVIDER_ID) ? String(settings.get(VECTOR_PROVIDER_ID) ?? "") : undefined);
  const sourceRetirement = createSourceRetirementMonitor({
    fetch: options.mapPorts.fetchSentinel,
    nowMs: () => clock.nowMs(),
    onChange: retired => {
      status.retiredSource = retired;
      if (retired) {
        recordMapDebugEvent("map-source-retired", {
          kind: retired.kind,
          sourceId: retired.sourceId,
          host: retired.host,
          status: retired.observedStatus,
          reason: retired.observedReason,
        });
        options.log.warn("[runtime] Map source appears retired", retired);
      }
      emitStatus();
    },
  });
  authority.own(() => sourceRetirement.dispose());
  sourceRetirement.setActiveSource("elevation", descriptorForTerrainSource(activeTerrainSource));
  sourceRetirement.setActiveSource("vector", descriptorForVectorProvider(activeVectorProvider));
  const knownRasterBaseMaps = new Map<string, RasterBaseMapSource>();
  /** The 2D map's latest tile failure while it is the status's error: it ends once nothing the view needs is failed or loading. */
  let rasterTileError: string | null = null;
  /**
   * Once no tile the view needs is loading or waiting to retry, and imagery
   * has nothing queued, loading or waiting to retry, every failed tile has
   * loaded since, given way to a coarser one, or is no longer needed.
   */
  const clearSettledRasterError = (): void => {
    if (rasterTileError === null || status.lastError !== rasterTileError || status.mode !== "raster-basemap" || !rasterTilesRuntime) return;
    const tiles = rasterTilesRuntime.getLoadingDiagnostics?.();
    if (!tiles || tiles.pendingTiles > 0 || tiles.failedTiles > 0 || rasterTilesRuntime.getDetailFeedback().pending) return;
    rasterTileError = null;
    status.lastError = null;
    status.message = `${activeRasterBaseMap?.label ?? "Raster"} raster basemap active.`;
    emitStatus();
  };
  const emitRasterDetailFeedback = (): void => {
    clearSettledRasterError();
    const displayedId = rasterTilesRuntime?.getDisplayedSourceId() ?? null;
    const displayed = displayedId ? knownRasterBaseMaps.get(displayedId) ?? status.rasterBaseMap : null;
    if (status.mode === "raster-basemap" && displayed && status.displayedRasterBaseMap?.id !== displayed.id) {
      status.displayedRasterBaseMap = displayed;
      emitStatus();
    }
    for (const listener of [...rasterDetailListeners]) listener();
  };

  function clearGoogleWatchdog(): void {
    if (googleTilesStartupWatchdog !== null) {
      const stop = googleTilesStartupWatchdog;
      googleTilesStartupWatchdog = null;
      stop();
    }
  }

  let streamingHeld = false;
  let streamingHold: MapHold | null = null;
  // An opaque presentation pauses map loading and its continuous-render holds.
  let mapsSuspended = false;
  let navigationHeld = false;
  const beginStreaming = (acquireHold = !mapsUpdateInWork()): void => {
    if (streamingHeld || mapsSuspended) return;
    streamingHeld = true;
    streamingActiveRef.value = true;
    streamingHold = acquireHold ? holdMaps() : null;
    for (const listener of streamingListenersRef) listener(true);
  };
  const endStreaming = (): void => {
    if (!streamingHeld) return;
    streamingHeld = false;
    streamingActiveRef.value = false;
    const hold = streamingHold;
    streamingHold = null;
    releaseMaps(hold);
    for (const listener of streamingListenersRef) listener(false);
  };

  function applyClipping(): void { clipping?.apply(); }
  const zoomAboutViewCenter = (): boolean => settings.has(ZOOM_CENTER_ID) && settings.get(ZOOM_CENTER_ID) === "view";

  function navigationPreferences(): NavigationAnchorPreferences {
    const chosen = navigationAnchorsFromSettings(id => (settings.has(id) ? settings.get(id) : undefined));
    if (!zoomAboutViewCenter()) return chosen;
    return {
      mouse: { zoom: "target" },
      trackpad: { zoom: "target" },
      touch: { zoom: "target" },
      nonPointer: { zoom: "target" },
    };
  }

  function ensureGeospatialCamera(): GeospatialCamera {
    if (geospatialCamera) {
      // A host external-camera mode owns scene.activeCamera.
      // Map transitions only need the geospatial camera to exist; activating it
      // here replaces that flight camera (which has been disabled) and renders
      // an empty scene.
      if (!simMode || !scene.activeCamera) scene.activeCamera = geospatialCamera;
      return geospatialCamera;
    }

    geospatialCamera = createGeospatialGlobeCamera(scene);
    geospatialCamera.layerMask = WORLD_LAYER_MASK;
    clipping = createCameraClipping(geospatialCamera, settings);
    applySettingsFov();
    applyClipping();
    if (!simMode || !scene.activeCamera) scene.activeCamera = geospatialCamera;
    syncPanini();
    cameraController = new CameraController(geospatialCamera, {
      nowMs: clock.nowMs, hasPickablePointAt: platform.hasPickablePointAt,
      // A grab pan holds the ground drawn under the pointer, as Pick point does; made below, before any input.
      groundAt: client => navigationAnchors?.groundAt(client)?.point ?? null,
    });
    cameraController.setLimits(cameraLimits());
    cameraController.setGroundFollow(groundFollow());
    cameraController.setEyeContact(cameraSettings.eyeContact());
    cameraController.setEyeContactSurface({
      sample: (lat, lon) => rasterTilesRuntime?.sampleHeight
        ? rasterTilesRuntime.sampleHeight(lat, lon) : rasterTilesRuntime?.sample(lat, lon) ?? null,
      minQuality: () => settings.get("map.terrain.robustOrbitLOD") === true && rasterTilesRuntime ? settings.get<number>("map.terrain.minProximityZoom") : 0,
      pending: () => rasterTilesRuntime?.hasPendingTiles?.() ?? (rasterTilesRuntime?.getLoadingDiagnostics?.().pendingTiles ?? 0) > 0,
    });
    cameraController.setZoomAboutViewCenter(zoomAboutViewCenter());
    cameraController.setOrbitInPlace(settings.get("camera.orbitInPlace") === true);
    const anchors = navigationAnchors = createNavigationAnchorService({
      scene, canvas, getCamera: () => geospatialCamera, getPose: () => cameraController?.getPose() ?? null,
      // Read when a gesture starts, once the runtime is built.
      surface: { raycast: (origin, direction, lengthMeters) => surface.raycast(origin, direction, lengthMeters), revision: () => surface.revision?.() ?? 0 },
      preferences: navigationPreferences,
      tracking: () => orbitModeActive,
      pinningBlocked: anchorPinningBlocked,
      owner: () => navigation.state()?.owner ?? "globe",
      changed: navigationAnchorsChanged,
    });
    anchorMarkers = simMode ? null : platform.navigationAnchorMarkers?.(canvas) ?? null;
    inertialCameraController = createGlobeInertia(cameraController, { nowMs: clock.nowMs, decayPerFrame: () => settings.get<number>("camera.inertiaDecay"), renderer: scheduler, anchors,
      grabFollowMs: () => (settings.has(GRAB_FOLLOW_ID) ? settings.get<number>(GRAB_FOLLOW_ID) : DEFAULT_GRAB_FOLLOW_MS),
      unified: () => settings.get("camera.unifiedInertia") === true,
      forces: () => ({
        pan: finiteForce(settings.get("camera.panForce")),
        orbit: finiteForce(settings.get("camera.orbitForce")),
        zoom: finiteForce(settings.get("camera.zoomForce")),
      }) });
    inputController = simMode
      ? null
      : createInputController(canvas, inertialCameraController, { ...platform.input, isOrbitMode: () => orbitModeActive, pointSelection: {
        armed: () => (mapClickPicker?.armed() ?? false) || anchors.selection.armed(),
        pickAt: client => {
          const picker = mapClickPicker;
          return picker?.armed() ? picker.pickAt(client) : anchors.selection.pickAt(client);
        },
        cancel: () => {
          const picker = mapClickPicker;
          if (picker?.armed()) picker.cancel();
          else anchors.selection.cancel();
        },
      } });
    inputController?.setRates(inputRates());
    inputController?.setTouchTwist(touchTwist());

    return geospatialCamera;
  }

  /** Why Pick point and Pin compass target cannot be used now, or null. */
  function anchorPinningBlocked(): string | null {
    if (disposed) return "The globe has closed.";
    if (simMode) return "A simulation owns the camera.";
    if (navigation.state()) return "Another view, such as a 360\u00B0 image, holds the camera. Pinning is available again when it gives the camera back.";
    return geospatialCamera ? null : "The globe camera is not ready.";
  }

  /** What Controls says beside a zoom choice: what the last zoom used, and why when that was not what was asked. */
  function anchorNote(status: NavigationAnchorStatus, family: AnchorFamily, requested: unknown): string | null {
    if (status.tracking) return `${ANCHOR_FALLBACK_MESSAGES.tracking}.`;
    if (requested === "pinned" && !status.pin) return `${ANCHOR_FALLBACK_MESSAGES["no-pin"]}.`;
    const last = status.last[family].zoom;
    if (!last || last.requested !== requested) return null;
    // Tracking has ended: the next gesture uses the choice again.
    if (last.fallback === "tracking") return null;
    if (last.fallback) return `${ANCHOR_FALLBACK_MESSAGES[last.fallback]}.`;
    if (requested === "target") return null;
    const where = last.source === "pinned" ? "the pinned point"
      : last.source === "target" ? "the compass target"
        : `the point under ${family === "touch" ? "the fingers" : "the pointer"}${last.source === "ellipsoid" ? ", on the ellipsoid: no map surface was there" : ""}`;
    return `Last used ${where}.`;
  }

  function setAnchorNotes(note: (family: AnchorFamily, requested: unknown) => string | null): void {
    for (const family of ANCHOR_FAMILIES) {
      const id = navigationAnchorSettingId(family);
      if (settings.has(id)) settings.setNote(id, note(family, settings.get(id)));
    }
  }

  function updateAnchorNotes(): void {
    const status = globeNavigationAnchors.status();
    setAnchorNotes((family, requested) => anchorNote(status, family, requested));
  }

  function navigationAnchorsChanged(): void {
    if (disposed) return;
    updateAnchorNotes();
    for (const listener of [...anchorListeners]) listener();
    // Markers move with the frames drawn.
    scheduler.requestRender();
  }

  /** The anchors' public face, there before the camera is: its service once it is. */
  const globeNavigationAnchors: GlobeNavigationAnchors = {
    status: () => navigationAnchors?.status() ?? {
      pin: null, selection: "off", pinningBlocked: anchorPinningBlocked(), tracking: orbitModeActive,
      last: { mouse: {}, trackpad: {}, touch: {}, nonPointer: {} },
    },
    subscribe(listener) {
      if (disposed) return () => undefined;
      anchorListeners.add(listener);
      return () => { anchorListeners.delete(listener); };
    },
    togglePick: () => navigationAnchors?.togglePick() ?? false,
    armPick: () => navigationAnchors?.armPick() ?? false,
    cancelPick: () => navigationAnchors?.cancelPick(),
    pinTarget: () => navigationAnchors?.pinTarget() ?? false,
    clearPin: () => navigationAnchors?.clearPin(),
  };

  /**
   * `input.showCompassCenter`: the ball is made when it is switched on, and goes when it is switched off.
   * It is a developer tool, so its module is fetched only then: a visitor's page never downloads it.
   */
  function syncCompassSphere(): void {
    const wanted = (): boolean => !simMode && !disposed && settings.has(SHOW_COMPASS_CENTER_ID) && settings.get(SHOW_COMPASS_CENTER_ID) === true;
    if (wanted() && !compassSphere) {
      if (compassSphereLoading) return;
      compassSphereLoading = true;
      void import("../visualization/compassCenterSphere.js").then(({ createCompassCenterSphere }) => {
        compassSphereLoading = false;
        // Switched off, or the runtime gone, while it was fetched.
        if (compassSphere || !wanted()) return;
        compassSphere = createCompassCenterSphere(scene, canvas);
      }, (error: unknown) => {
        compassSphereLoading = false;
        console.warn("The compass center's ball could not be loaded.", error);
      });
    } else if (!wanted() && compassSphere) {
      const owned = compassSphere;
      compassSphere = null;
      owned.dispose();
      scheduler.requestRender();
    }
  }

  /** Draws selected areas once one has a corner (`earthAreaOverlay.ts`). A page that selects none never downloads it. */
  function showEarthAreas(drawings: readonly EarthAreaDrawing[]): void {
    if (disposed) return;
    pendingAreas = drawings;
    if (areaOverlay) { areaOverlay.show(drawings); return; }
    if (!drawings.some(drawing => drawing.area.points.length > 0) || areaOverlayLoading || areaOverlayFailed) return;
    areaOverlayLoading = true;
    void import("./earthAreaOverlay.js").then(({ createEarthAreaOverlay }) => {
      areaOverlayLoading = false;
      if (disposed || areaOverlay) return;
      areaOverlay = createEarthAreaOverlay(scene, { parent: worldRoot, requestRender: () => scheduler.requestRender() });
      areaOverlay.show(pendingAreas);
    }, (error: unknown) => {
      areaOverlayLoading = false; areaOverlayFailed = true;
      console.warn("The selected area could not be drawn.", error);
    });
  }

  /**
   * Draws the first shown aircraft region (terrainRegionOverlay.ts). Its module
   * is fetched when a region is first shown: a page that shows none never
   * downloads it.
   */
  function showTerrainRegions(): void {
    const displays = terrainRegions.displays();
    if (regionOverlay) { regionOverlay.update(displays); return; }
    if (displays.length === 0 || regionOverlayLoading || regionOverlayFailed) return;
    regionOverlayLoading = true;
    void import("./terrainRegionOverlay.js").then(({ createTerrainRegionOverlay }) => {
      regionOverlayLoading = false;
      if (disposed || regionOverlay) return;
      regionOverlay = createTerrainRegionOverlay(scene, { parent: worldRoot, ecefToScene });
      scheduler.requestRender();
    }, (error: unknown) => {
      regionOverlayLoading = false; regionOverlayFailed = true;
      console.warn("The aircraft region's overlay could not be loaded.", error);
    });
  }

  /** Stands the compass center's ball while the view turns about the compass, as faint as the turn has slowed. */
  function showCompassSphere(): void {
    if (!compassSphere) return;
    const level = navigationHeld ? undefined : inertialCameraController?.anchors().compass;
    compassSphere.show(level ? geospatialCamera?.center ?? null : null, level ?? 0);
  }

  /**
   * Shows the grabbed ground and the point a zoom acts about where
   * the frame just drawn has them: none behind the eye or past the horizon,
   * and faint where the map surface is nearer the eye.
   */
  function showAnchorMarkers(): void {
    if (!anchorMarkers) return;
    const camera = geospatialCamera, pose = cameraController?.getPose() ?? null, anchors = navigationAnchors;
    const shown = !navigationHeld && (!settings.has(SHOW_NAVIGATION_ANCHORS_ID) || settings.get(SHOW_NAVIGATION_ANCHORS_ID) !== false);
    const markers: NavigationAnchorMarkerView[] = [];
    if (camera && pose && anchors && shown) {
      for (const marker of anchors.markerPoints(inertialCameraController?.anchors() ?? { orbit: null, zoom: null })) {
        const point: [number, number, number] = [marker.point.x, marker.point.y, marker.point.z];
        if (pointInViewProblem(pose, point)) continue;
        const at = projectEcefToClient(ecefToVector3(marker.point), scene, camera, canvas);
        if (!at) continue;
        const toPoint = [point[0] - pose.eye[0], point[1] - pose.eye[1], point[2] - pose.eye[2]];
        const distance = Math.hypot(toPoint[0], toPoint[1], toPoint[2]);
        // Short of the point itself, which is on the surface it was picked from.
        const reach = distance * ANCHOR_OCCLUSION_REACH - 1;
        const occluded = reach > 0 && surface.raycast({ x: pose.eye[0], y: pose.eye[1], z: pose.eye[2] },
          { x: toPoint[0] / distance, y: toPoint[1] / distance, z: toPoint[2] / distance }, reach) !== null;
        // Rotation is the compass, already drawn. A view-centred zoom has no separate point.
        const zoom = zoomAboutViewCenter() ? false : marker.zoom;
        if (!zoom && !marker.grab && !marker.pinned) continue;
        markers.push({ x: at.x, y: at.y, zoom, orbit: false, grab: marker.grab, held: marker.held, zoomHeld: zoom && marker.zoomHeld, pinned: marker.pinned, occluded });
      }
    }
    anchorMarkers.show(markers);
  }

  /**
   * Preparation must select the same tiles a camera would normally select.
   * The flight camera can be aimed at the horizon (or temporarily absent), so
   * use an overhead view only while the loading overlay is present. This is a
   * camera change, not a tile traversal or download-priority override.
   */
  function updateTerrainPreparationCamera(): void {
    if (!preparationViewState) return;

    let camera: Camera;
    if (simMode && worldRoot?.parent) {
      if (!preparationCamera) {
        preparationCamera = new UniversalCamera("terrain-preparation-camera", Vector3.Zero(), scene);
        preparationCamera.fov = 1.05;
        preparationCamera.minZ = 1;
        preparationCamera.maxZ = 250_000;
      }
      const altitudeMeters = Math.max(3000, preparationRadiusMeters * 3);
      preparationCamera.position.set(0, altitudeMeters, 0);
      preparationCamera.setTarget(Vector3.Zero());
      preparationCamera.setEnabled(true);
      camera = preparationCamera;
    } else {
      const geospatial = ensureGeospatialCamera();
      if (activePreparationCamera !== geospatial) {
        const center = geodeticToEcef(
          preparationViewState.latDeg * DEG_TO_RAD,
          preparationViewState.lonDeg * DEG_TO_RAD,
          0,
        );
        geospatial.center = new Vector3(center.x, center.y, center.z);
        geospatial.radius = Math.max(3000, preparationRadiusMeters * 3);
        geospatial.yaw = 0;
        geospatial.pitch = 0;
      }
      // Prepare the destination once. Later input and its inertia must remain
      // visible to the caller so it can cancel preparation without losing motion.
      geospatial.setEnabled(true);
      camera = geospatial;
    }

    if (activePreparationCamera !== camera) {
      activePreparationCamera = camera;
    }
    scene.activeCamera = camera;
  }

  function beginTerrainPreparationCamera(): void {
    preparationPreviousCamera = scene.activeCamera;
    updateTerrainPreparationCamera();
  }

  function endTerrainPreparationCamera(): void {
    const camera = activePreparationCamera;
    const previousCamera = preparationPreviousCamera;
    activePreparationCamera = null;
    preparationPreviousCamera = null;
    const failures: unknown[] = [];
    try {
      if (camera && scene.activeCamera === camera) scene.activeCamera = previousCamera;
    } catch (error) { failures.push(error); }
    try { preparationCamera?.setEnabled(false); }
    catch (error) { failures.push(error); }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "Terrain preparation camera cleanup failed.");
  }

  function syncFallbackSphereGuard(): void {
    const owned = fallbackExperience;
    if (disposed || !fallbackWanted || !owned) {
      owned?.globeMesh.setEnabled(false);
      owned?.reliefMesh.setEnabled(false);
      owned?.light.setEnabled(false);
      fallbackGuardRepresentation = null;
      if (!fallbackWanted) {
        fallbackShowAnyway = false;
        publishFallbackDecision(null);
      }
      return;
    }

    const camera = simMode ? scene.activeCamera : geospatialCamera;
    let eyeAltM: number | null = null;
    let eyeLatDeg: number | null = null;
    let eyeLonDeg: number | null = null;
    if (!simMode && cameraController) {
      const pose = cameraController.getPose();
      const geo = ecefToGeodetic(pose.eye[0], pose.eye[1], pose.eye[2]);
      eyeAltM = geo.altMeters;
      eyeLatDeg = geo.latRad * RAD_TO_DEG;
      eyeLonDeg = geo.lonRad * RAD_TO_DEG;
    } else if (camera?.globalPosition) {
      const world = worldMatrix();
      if (world) {
        world.invertToRef(coastlineInvWorld);
        Vector3.TransformCoordinatesToRef(camera.globalPosition, coastlineInvWorld, coastlineEyeEcef);
      } else {
        coastlineEyeEcef.copyFrom(camera.globalPosition);
      }
      const geo = ecefToGeodetic(coastlineEyeEcef.x, coastlineEyeEcef.y, coastlineEyeEcef.z);
      eyeAltM = geo.altMeters;
      eyeLatDeg = geo.latRad * RAD_TO_DEG;
      eyeLonDeg = geo.lonRad * RAD_TO_DEG;
    }

    const viewportHeightPx = worldViewportHeight(canvas) || canvas.height || 0;
    const verticalFovRad = camera?.fov ?? cameraFieldOfViewRad();
    const focalLengthPx = verticalFocalLengthPx(viewportHeightPx, verticalFovRad);
    const shellDeltaM = eyeLatDeg !== null ? ellipsoidVsSphereRadiusDeltaM(eyeLatDeg, PLANET_RADIUS_METERS) : null;
    const groundBoundUnderEyeM = shellDeltaM !== null ? Math.max(0, shellDeltaM) : null;
    const errorBoundM = eyeLatDeg !== null
      ? conservativeSphereErrorBoundM(eyeLatDeg, PLANET_RADIUS_METERS, options.budgets.fallbackSegments())
      : null;
    const nearPlaneM = camera?.minZ ?? 0;
    const eyeContact = cameraController?.getEyeContact();
    const globalRelief = evaluateGlobalReliefCandidate({
      eyeAltM,
      eyeLatDeg,
      eyeLonDeg,
      nearPlaneM,
      meshSagittaM: FALLBACK_RELIEF_SAGITTA_M,
    });

    const decision = decideSurfaceRepresentation({
      eyeAltM,
      eyeLatDeg,
      sphereMinClearanceM: getSphereMinClearanceM(settings),
      focalLengthPx: Number.isFinite(focalLengthPx) ? focalLengthPx : null,
      nearPlaneM,
      safeSpaceEnabled: eyeContact?.enabled ?? true,
      safeSpaceClearanceM: eyeContact?.clearanceMeters,
      previousRepresentation: fallbackGuardRepresentation,
      showAnyway: fallbackShowAnyway,
      globalRelief,
      sphere: {
        available: true,
        radiusM: PLANET_RADIUS_METERS,
        groundBoundUnderEyeM,
        errorBoundM,
        nearestDepthM: eyeAltM !== null && groundBoundUnderEyeM !== null ? eyeAltM - groundBoundUnderEyeM : null,
      },
    });

    if (fallbackShowAnyway && (decision.representation === "local" || (decision.representation === "sky" && !decision.canShowAnyway))) {
      fallbackShowAnyway = false;
    }

    const showRelief = decision.representation === "global-relief";
    const showSphere = decision.representation === "sphere";
    const wasRelief = owned.reliefMesh.isEnabled();
    const wasSphere = owned.globeMesh.isEnabled();
    owned.reliefMesh.setEnabled(showRelief);
    owned.globeMesh.setEnabled(showSphere);
    owned.light.setEnabled(!sky.isLighting() && showSphere);
    if (showRelief && !wasRelief) ensureFallbackMeshCompiled(owned.reliefMesh);
    if (showSphere && !wasSphere) ensureFallbackMeshCompiled(owned.globeMesh);
    if (fallbackGuardRepresentation !== decision.representation) {
      recordMapDebugEvent("fallback-policy", {
        representation: decision.representation,
        approximate: decision.approximate,
        eyeClearanceM: decision.eyeClearanceM,
        rejected: decision.rejected.map(r => r.reason),
      });
    }
    fallbackGuardRepresentation = decision.representation;
    publishFallbackDecision(decision);
  }

  function ensureFallbackExperience(): void {
    fallbackWanted = true;
    if (fallbackExperienceCreated) {
      scene.clearColor = DEFAULT_FALLBACK_BACKGROUND;
      syncFallbackSphereGuard();
      recordMapDebugEvent("fallback-show");
      return;
    }

    fallbackExperience = createFallbackExperience(scene, worldRoot, ambientFillMultiplier, !sky.isLighting(), options.budgets.fallbackSegments());
    fallbackExperienceCreated = true;
    syncFallbackSphereGuard();
    recordMapDebugEvent("fallback-create");
  }

  function hideFallbackExperience(): void {
    fallbackWanted = false;
    syncFallbackSphereGuard();
    recordMapDebugEvent("fallback-hide");
  }

  function adoptGoogleCoverage(): void {
    if (status.mode !== "google-tiles" || !tilesRuntime?.tiles.visibleTiles.size) return;
    if (!startupHeld && !rasterTilesRuntime && !fallbackWanted && !fallbackExperience?.globeMesh.isEnabled() && !fallbackExperience?.reliefMesh.isEnabled()) return;
    // Selection publishes drawable Google content before loading finishes.
    // Retire the previous surface in this same frame: retaining it until
    // load-end draws overlapping ground throughout ongoing streaming.
    hideFallbackExperience();
    if (rasterTilesRuntime) {
      recordMapDebugEvent("raster-runtime-dispose");
      retireMap(rasterTilesRuntime);
      rasterTilesRuntime = null;
    }
    clearGoogleWatchdog();
    releaseStartupHold();
  }

  function hasRasterCoverageForView(): boolean {
    if (!rasterTilesRuntime) return false;
    if ((rasterTilesRuntime.getMetrics().visibleTiles ?? 0) === 0) return false;
    if (simMode || !cameraController) return true;
    const hasCoverage = (rasterTilesRuntime as { hasVisibleCoverageAt?: (latDeg: number, lonDeg: number) => boolean }).hasVisibleCoverageAt;
    if (typeof hasCoverage !== "function") return true;
    const pose = cameraController.getPose();
    const eyeGeo = ecefToGeodetic(pose.eye[0], pose.eye[1], pose.eye[2]);
    const eyeLatDeg = eyeGeo.latRad * RAD_TO_DEG;
    const eyeLonDeg = eyeGeo.lonRad * RAD_TO_DEG;
    const target = cameraController.getViewState();
    return hasCoverage(eyeLatDeg, eyeLonDeg) && hasCoverage(target.latDeg, target.lonDeg);
  }

  function adoptRasterCoverage(): void {
    if (status.mode !== "raster-basemap" || !hasRasterCoverageForView()) return;
    if (!tilesRuntime && !fallbackWanted && !fallbackExperience?.globeMesh.isEnabled() && !fallbackExperience?.reliefMesh.isEnabled()) return;
    hideFallbackExperience();
    if (tilesRuntime) {
      recordMapDebugEvent("google-runtime-dispose");
      retireMap(tilesRuntime);
      tilesRuntime = null;
      googleLight?.dispose();
      googleLight = null;
    }
  }

  function enableFallbackMode(reason: string): void {
    if (disposed) return;
    recordMapDebugEvent("fallback-mode-select", { reason });
    releaseStartupHold();
    endStreaming();

    if (activeRasterBaseMap) {
      enableRasterBaseMapMode(reason);
      return;
    }

    if (status.mode === "fallback" && fallbackExperienceCreated) {
      status.lastError = reason;
      status.message = "Fallback mode active due to Google tiles load failure.";
      emitStatus();
      return;
    }

    clearGoogleWatchdog();

    if (tilesRuntime) recordMapDebugEvent("google-runtime-dispose");
    retireMap(tilesRuntime);
    tilesRuntime = null;
    if (rasterTilesRuntime) recordMapDebugEvent("raster-runtime-dispose");
    retireMap(rasterTilesRuntime);
    rasterTilesRuntime = null;

    if (googleLight) {
      googleLight.dispose();
      googleLight = null;
    }

    sourceRetirement.setActiveSource("basemap", null);
    status.mode = "fallback";
    status.lastError = reason;
    status.message = "Fallback mode active due to Google tiles load failure.";

    ensureGeospatialCamera();
    ensureFallbackExperience();

    options.log.warn("[runtime] Switching to fallback mode", { reason });
    emitStatus();
  }

  function enableRasterBaseMapMode(reason: string | null, recreate = false): void {
    if (disposed) return;
    recordMapDebugEvent("raster-mode-select", { source: activeRasterBaseMap?.id ?? null, reason, recreate });
    const retainRasterCoverage = status.mode === "raster-basemap"
      && (rasterTilesRuntime?.getMetrics().visibleTiles ?? 0) > 0;
    const retainGoogleCoverage = status.mode === "google-tiles"
      && (tilesRuntime?.tiles.visibleTiles.size ?? 0) > 0;
    releaseStartupHold();
    endStreaming();
    clearGoogleWatchdog();

    // Keep visible Google geometry until raster coverage has been adopted.
    // A pending Google runtime has no useful coverage and must not leave stale
    // callbacks that can later change the selected raster mode.
    if (!retainGoogleCoverage) {
      if (tilesRuntime) recordMapDebugEvent("google-runtime-dispose");
      retireMap(tilesRuntime);
      tilesRuntime = null;
      googleLight?.dispose();
      googleLight = null;
    }

    ensureGeospatialCamera();
    ensureFallbackExperience();
    // Switching from Google (or a failed raster load) has no raster coverage
    // yet. Keep the simple globe visible until actual raster tiles arrive;
    // otherwise the canvas is just the clear colour during the handoff.
    if (retainRasterCoverage || retainGoogleCoverage) hideFallbackExperience();

    const rasterBaseMap = activeRasterBaseMap;
    if (!rasterBaseMap) {
      enableFallbackMode(reason ?? "No raster basemap was configured.");
      return;
    }
    sourceRetirement.setActiveSource("basemap", descriptorForRasterBaseMap(keyedSource(rasterBaseMap)));

    if (recreate || !rasterTilesRuntime) {
      if (rasterTilesRuntime) recordMapDebugEvent("raster-runtime-dispose");
      retireMap(rasterTilesRuntime);
      rasterTilesRuntime = startMap(() => createRasterTilesRuntime({
        ...options.mapPorts.raster, nowMs: clock.nowMs, after: clock.after,
        coastline: coastlineRuntime,
        onDownloadBytes: downloadMeter.addBytes,
        scene,
        source: keyedSource(rasterBaseMap),
        settings,
        getFocus: () => {
          const request = focusRequest();
          if (!request) return null;
          const finest = settings.get("map.focus.detailBelow.imagery");
          return { ...request, offsetCap: typeof finest === "number" ? finest : null };
        },
        getRefinePoint: () => (settings.get("map.focus.refineBasemapFrom") === "camera" ? null : focusPosition()),
        getProximityFocusPoint: focusPosition,
        getTerrainRegions: terrainRegions.demands,
        worldRoot: worldRoot ?? undefined,
        getSurfaceHeightMeters: options.getSurfaceHeightMeters,
        terrainSource: activeTerrainSource,
        detailOffset: rasterDetailOffset,
        onDetailAdjusted: decision => {
          const why = decision.reason === "settings" ? "automatic-adjustment settings changed"
            : `frames averaged ${decision.meanFrameMs.toFixed(1)} ms against a ${decision.goalMs.toFixed(1)} ms goal`;
          const text = `${decision.to > decision.from ? "Coarsened" : "Refined"} 2D map detail to ${formatLevels(decision.to)} below the request: ${why}.`;
          options.log.info("[map auto]", text);
          recordMapDebugEvent("detail-adjusted", { ...decision });
          for (const listener of detailAdjustedListeners) listener(decision);
        },
        imagery: options.rasterImagery ?? (settings.get("map.detail.imageryPath") === "legacy" ? "legacy" : DEFAULT_RASTER_IMAGERY),
        onDetailFeedback: emitRasterDetailFeedback,
        onSurfaceChange: currentSurfaceChanged,
        performanceCapture: terrainCapture,
        requestRender: () => scheduler.requestRender(),
        requestWork: requestMapWork,
        onDebugEvent: recordMapDebugEvent,
        onLoadStart: () => {
          recordMapDebugEvent("raster-load-start");
          status.message = `${activeRasterBaseMap?.label ?? "Raster"} tiles are loading.`;
          beginStreaming(!mapsUpdateInWork());
          emitStatus();
        },
        onLoadEnd: (visibleTiles, activeTiles) => {
          recordMapDebugEvent("raster-load-end", { visibleTiles, activeTiles });
          status.message = `${activeRasterBaseMap?.label ?? "Raster"} active (visible: ${visibleTiles}, active: ${activeTiles}).`;
          if (visibleTiles > 0) {
            sourceRetirement.recordTileSuccess("basemap");
            adoptRasterCoverage();
          }
          endStreaming();
          if (!mapsUpdateInWork()) scheduler.requestRender();
          emitStatus();
        },
        onLoadError: (error, url) => {
          const safeError = redactProviderUrls(error.message);
          const safeUrl = redactProviderUrls(url);
          recordMapDebugEvent("raster-load-error", { error: safeError, url: safeUrl });
          status.lastError = rasterTileError = `${safeError} (${safeUrl})`;
          status.message = `${activeRasterBaseMap?.label ?? "Raster"} reported tile load errors.`;
          if (url.startsWith("terrain:")) {
            void sourceRetirement.recordTileError("elevation", { error, url });
          } else {
            void sourceRetirement.recordTileError("basemap", { error, url });
          }
          emitStatus();
        },
        onTerrainHttpError: ({ status: httpStatus, url, tile }) => {
          void sourceRetirement.recordTileError("elevation", { status: httpStatus, url, tile });
        },
      }));
    } else if (rasterTilesRuntime.source.id !== rasterBaseMap.id || rasterTilesRuntime.source.version !== rasterBaseMap.version
      || rasterTilesRuntime.source.urlTemplate !== keyedSource(rasterBaseMap).urlTemplate) {
      rasterTilesRuntime.setSource(keyedSource(rasterBaseMap));
    }
    rasterTilesRuntime.setSuspended(mapsSuspended);

    status.mode = "raster-basemap";
    status.rasterBaseMap = rasterBaseMap;
    knownRasterBaseMaps.set(rasterBaseMap.id, rasterBaseMap);
    const displayedId = rasterTilesRuntime.getDisplayedSourceId();
    status.displayedRasterBaseMap = knownRasterBaseMaps.get(displayedId) ?? rasterBaseMap;
    status.terrainSource = activeTerrainSource;
    status.lastError = reason;
    status.message = reason
      ? `${rasterBaseMap.label} active after Google tiles failed.`
      : `${rasterBaseMap.label} raster basemap active.`;
    rasterTilesRuntime.update();
    scheduler.requestRender();

    options.log.info("[runtime] Raster basemap runtime initialized", { source: rasterBaseMap.id, terrain: activeTerrainSource.id, reason });
    emitStatus();
  }

  function clearProviderPendingTimer(): void {
    if (providerPendingTimer !== null) {
      const stop = providerPendingTimer;
      providerPendingTimer = null;
      stop();
    }
  }

  function stopProviderSubscription(): void {
    clearProviderPendingTimer();
    if (providerUnsubscribe !== null) {
      const stop = providerUnsubscribe;
      providerUnsubscribe = null;
      stop();
    }
  }

  function armProviderPendingGrace(): void {
    clearProviderPendingTimer();
    const hasUsableSurface = status.mode === "google-tiles" && (tilesRuntime?.tiles.visibleTiles.size ?? 0) > 0
      || status.mode === "raster-basemap" && rasterTilesRuntime !== null;
    if (hasUsableSurface) return;
    status.mode = "fallback";
    status.lastError = null;
    status.message = "Checking Google 3D Tiles access.";
    ensureGeospatialCamera();
    ensureFallbackExperience();
    emitStatus();
    const graceMs = Math.max(0, Math.min(PROVIDER_PENDING_GRACE_MS, options.budgets.googleStartupTimeoutMs(simMode)));
    providerPendingTimer = clock.after(() => {
      providerPendingTimer = null;
      if (disposed || !googleWanted || status.mode === "google-tiles") return;
      if (activeRasterBaseMap) {
        enableRasterBaseMapMode(null);
        status.message = `${activeRasterBaseMap.label} active while checking Google 3D Tiles access.`;
        emitStatus();
      }
    }, graceMs);
  }

  function handleProviderAccess(access: GoogleTilesAccess): void {
    if (disposed || !useProvider || !googleWanted) return;
    recordMapDebugEvent("google-provider-access", { status: access.status });
    if (access.status === "pending") {
      // A fresh lookup (auth recovery, user switch, or explicit retry) clears
      // any previous runtime failure guard so the next resolved key can try once.
      failedProviderKey = null;
      armProviderPendingGrace();
      return;
    }
    clearProviderPendingTimer();
    if (access.status === "ready") {
      const nextKey = access.apiKey.trim();
      if (!nextKey) {
        mapSelection++;
        normalizedApiKey = "";
        activeProviderKey = null;
        status.googleApiKeyProvided = false;
        enableFallbackMode(providerAccessFailureMessage("missing"));
        return;
      }
      if (status.mode === "google-tiles" && tilesRuntime && activeProviderKey === nextKey) {
        // Same authenticated key already running: avoid restarting or doubling downloads.
        return;
      }
      if (failedProviderKey !== null && failedProviderKey === nextKey) {
        // Same key already failed Google tile startup without an explicit retry or auth reset.
        return;
      }
      failedProviderKey = null;
      activeProviderKey = nextKey;
      normalizedApiKey = nextKey;
      status.googleApiKeyProvided = true;
      enableGoogleTilesMode();
      return;
    }
    // Auth failure, access denial, missing config, timeout, network, or service error.
    mapSelection++;
    normalizedApiKey = "";
    activeProviderKey = null;
    failedProviderKey = null;
    status.googleApiKeyProvided = false;
    enableFallbackMode(providerAccessFailureMessage(access.status));
  }

  function startProviderGoogleMode(): void {
    if (disposed || !keyProvider) return;
    googleWanted = true;
    failedProviderKey = null;
    stopProviderSubscription();
    let delivered = false;
    providerUnsubscribe = keyProvider.subscribe(access => {
      delivered = true;
      handleProviderAccess(access);
    });
    if (!delivered && !disposed && googleWanted) {
      armProviderPendingGrace();
    }
  }

  function enableGoogleTilesMode(): void {
    if (disposed) return;
    const selection = ++mapSelection;
    const loading = (normalizedApiKey || useHosted) ? options.mapPorts.google.ready?.() : null;
    if (loading) {
      // Reuse a visible map. On a cold start the plain globe needs no downloads.
      // Creating a second map here would start terrain and imagery requests and
      // allocate a full atlas just to discard them when the Google code arrives.
      recordMapDebugEvent("google-code-wait");
      if (!tilesRuntime && !rasterTilesRuntime) {
        status.mode = "fallback";
        ensureGeospatialCamera();
        ensureFallbackExperience();
        clearGoogleWatchdog();
        googleTilesStartupWatchdog = clock.after(() => {
          if (disposed || selection !== mapSelection || !googleWanted || tilesRuntime || rasterTilesRuntime) return;
          enableFallbackMode("The Google 3D Tiles renderer is taking too long to download.");
        }, options.budgets.googleStartupTimeoutMs(simMode));
      }
      status.message = "Loading Google 3D Tiles.";
      emitStatus();
      void loading.then(() => {
        if (!disposed && selection === mapSelection && (!useProvider || googleWanted)) enableGoogleTilesMode();
      }, (error: unknown) => {
        if (disposed || selection !== mapSelection) return;
        if (useProvider && activeProviderKey) failedProviderKey = activeProviderKey;
        enableFallbackMode(`Google 3D Tiles could not be loaded (${redactProviderUrls(getErrorMessage(error))}).`);
      });
      return;
    }
    sourceRetirement.setActiveSource("basemap", null);
    recordMapDebugEvent("google-mode-select");
    releaseStartupHold();
    endStreaming();
    clearGoogleWatchdog();
    googleStartupStage = "none";
    const retainRasterCoverage = (rasterTilesRuntime?.getMetrics().visibleTiles ?? 0) > 0;
    // Preserve the last usable raster surface until Google has visible tiles.
    if (!retainRasterCoverage) {
      if (rasterTilesRuntime) recordMapDebugEvent("raster-runtime-dispose");
      retireMap(rasterTilesRuntime);
      rasterTilesRuntime = null;
    }
    if (!useHosted && !normalizedApiKey) {
      if (activeRasterBaseMap) enableRasterBaseMapMode("Google 3D Tiles need an API key.");
      else enableFallbackMode("Google 3D Tiles need an API key.");
      return;
    }
    retireMap(tilesRuntime);
    tilesRuntime = null;
    googleLight?.dispose();
    googleLight = null;

    try {
      scene.clearColor = DEFAULT_GOOGLE_BACKGROUND;

      ensureGeospatialCamera();
      ensureFallbackExperience();
      if (retainRasterCoverage) hideFallbackExperience();
      scene.clearColor = DEFAULT_GOOGLE_BACKGROUND;

      googleLight = new HemisphericLight("google-tiles-light", new Vector3(0, 1, 0), scene);
      googleLight.intensity = ambientFillMultiplier;
      googleLight.setEnabled(!sky.isLighting());

      // In legacy frame-driven mode, hold a continuous-render reference until
      // the first tiles appear. In work-pass mode, `needs-update` and async
      // completion events wake `prepareWork` without spinning idle frames.
      holdStartup(!mapsUpdateInWork());

      tilesRuntime = startMap(() => createGoogleTilesRuntime({
        ...options.mapPorts.google,
        coastline: coastlineRuntime,
        createTerrainLoader: options.mapPorts.raster?.createTerrainLoader,
        requestRender: () => scheduler.requestRender(),
        requestWork: requestMapWork,
        nowMs: clock.nowMs,
        onDownloadBytes: downloadMeter.addBytes,
        scene,
        apiKey: normalizedApiKey,
        credential: useHosted && hostedCredential ? hostedCredential : { kind: "device-key", apiKey: normalizedApiKey },
        onDetailFeedback: () => {
          if (status.mode === "google-tiles") for (const listener of [...googleDetailListeners]) listener();
        },
        onSurfaceChange: currentSurfaceChanged,
        onStartupProgress: stage => {
          if (status.mode !== "google-tiles") return;
          googleStartupStage = stage;
          recordMapDebugEvent("google-startup-stage", { stage });
        },
        // An external-camera host attaches its world to a floating-origin parent.
        // Before that happens, terrain preparation owns the active camera and
        // its normal camera-based detail selection remains the safe behavior.
        settings,
        getProximityFocus: focusPosition,
        getTerrainRegions: terrainRegions.demands,
        getTerrainDetailAnchor: () => {
          if (googleTerrainDetailAnchor === "focus-point") {
            const focus = focusPosition();
            return focus ? ecefToScene(focus) : null;
          }
          return null;
        },
        getFocus: () => {
          const request = focusRequest();
          if (!request) return null;
          const finest = settings.get("map.focus.detailBelow.google");
          return { ...request, finestErrorPx: typeof finest === "number" ? finest : null };
        },
        onLoadError: (error, stage) => {
          if (status.mode !== "google-tiles") return;
          const safeError = redactProviderUrls(error.message);
          recordMapDebugEvent("google-load-error", { stage, error: safeError });
          status.lastError = safeError;
          status.message = "Google tiles reported load errors.";
          emitStatus();

          if (!tilesRuntime || tilesRuntime.tiles.visibleTiles.size === 0) {
            if (useProvider && activeProviderKey) failedProviderKey = activeProviderKey;
            enableFallbackMode(safeError);
          }
        },
        onLoadStart: () => {
          if (status.mode !== "google-tiles") return;
          recordMapDebugEvent("google-load-start");
          status.message = "Google tiles are loading.";
          beginStreaming(!mapsUpdateInWork());
          emitStatus();
        },
        onLoadEnd: (visibleTiles, activeTiles) => {
          if (status.mode !== "google-tiles") return;
          recordMapDebugEvent("google-load-end", { visibleTiles, activeTiles });
          status.lastError = null;
          status.message = `Google tiles loaded (visible: ${visibleTiles}, active: ${activeTiles}).`;
          endStreaming();
          if (!mapsUpdateInWork()) scheduler.requestRender();
          emitStatus();

          if (visibleTiles > 0) {
            adoptGoogleCoverage();
          }
        },
      }));

      if (googleTerrainDetailTarget !== null) {
        tilesRuntime.setTerrainDetailTarget(googleTerrainDetailTarget);
      }
      tilesRuntime.setSuspended(mapsSuspended);

      tilesRuntime.tiles.checkCollisions = true;
      if (worldRoot) {
        tilesRuntime.tiles.group.parent = worldRoot;
      }

      status.mode = "google-tiles";
      status.message = "Google Photorealistic 3D Tiles mode active.";
      status.lastError = null;
      if (mapsUpdateInWork()) requestMapWork();
      emitStatus();

      googleTilesStartupWatchdog = clock.after(() => {
        if (status.mode !== "google-tiles") {
          return;
        }

        if (!tilesRuntime || tilesRuntime.tiles.visibleTiles.size === 0) {
          if (useProvider && activeProviderKey) failedProviderKey = activeProviderKey;
          enableFallbackMode(googleWatchdogMessage(googleStartupStage));
        }
      }, options.budgets.googleStartupTimeoutMs(simMode));

      options.log.info("[runtime] Google tiles runtime initialized");
    } catch (error) {
      const safeError = redactProviderUrls(getErrorMessage(error));
      options.log.error("[runtime] Google tiles initialization failed, entering fallback mode", safeError);
      if (useProvider && activeProviderKey) failedProviderKey = activeProviderKey;
      enableFallbackMode(safeError);
    }
  }

  authority.own(stopProviderSubscription);
  authority.own(clearGoogleWatchdog);
  authority.own(() => { cancelPreparation?.(platform.abortError("Map runtime destroyed.")); });
  authority.own(endStreaming);
  authority.own(releaseStartupHold);
  authority.own(() => { statusListeners.clear(); rasterDetailListeners.clear(); googleDetailListeners.clear(); detailAdjustedListeners.clear(); streamingListenersRef.clear(); });
  const navigationCamera = createNavigationCameraAdapter({
    getCamera: () => geospatialCamera, getController: () => cameraController,
    getInertia: () => inertialCameraController, currentLease: () => navigation.current(),
    unavailable: () => simMode || disposed, scene, canvas, renderer: scheduler, settings, cameraLimits,
  });
  const { captureNavigationSnapshot, restoreNavigationSnapshot, placeNavigationCamera, glideNavigationCamera, restoreCameraLimits } = navigationCamera;
  let presentationMaskBefore: number | null = null;
  let presentedWorldVisible = false;
  const applyPresentedMask = (view: NavigationPresentation | null): void => {
    const camera = geospatialCamera;
    if (!camera) return;
    if (view) {
      if (presentationMaskBefore === null) presentationMaskBefore = camera.layerMask;
      camera.layerMask = presentedWorldVisible ? (presentationMaskBefore | NAVIGATION_PRESENTATION_LAYER) : NAVIGATION_PRESENTATION_LAYER;
    } else if (presentationMaskBefore !== null) {
      camera.layerMask = presentationMaskBefore;
      presentationMaskBefore = null;
    }
  };
  let streamingBeforeSuspension = false;
  let startupHoldBeforeSuspension = false;
  let intentHandler: { lease: NavigationLease; handler: (frame: ActionIntentFrame) => void } | null = null;
  // A presentation still owns input/camera while see-through streams the map behind it.
  function syncMapSuspension(): void {
    const suspend = navigationHeld && !presentedWorldVisible;
    if (suspend === mapsSuspended) return;
    mapsSuspended = suspend;
    vectorOverlay?.setSuspended(suspend || requestedRenderPause);
    if (suspend) {
      clearWorkCapTimer();
      mapWorkRequested = false;
      streamingBeforeSuspension = streamingHeld;
      startupHoldBeforeSuspension = startupHeld;
      endStreaming();
      releaseStartupHold();
    }
    tilesRuntime?.setSuspended(suspend);
    rasterTilesRuntime?.setSuspended(suspend);
    syncCoastlinePaused();
    if (!suspend) {
      // Continue a load the lease interrupted, if it still has work.
      const google = tilesRuntime?.getLoadingState();
      const googlePending = google ? google.queued + google.downloading + google.parsing + google.waitingToParse > 0 : false;
      const rasterPending = rasterTilesRuntime?.hasPendingTiles?.() ?? (rasterTilesRuntime?.getLoadingDiagnostics?.().pendingTiles ?? 0) > 0;
      if (streamingBeforeSuspension && (googlePending || rasterPending)) beginStreaming(!mapsUpdateInWork());
      if (startupHoldBeforeSuspension && tilesRuntime && tilesRuntime.tiles.visibleTiles.size === 0 && !startupHeld) holdStartup(!mapsUpdateInWork());
      if (mapsUpdateInWork() && (googlePending || rasterPending || (tilesRuntime && tilesRuntime.tiles.visibleTiles.size === 0))) {
        requestMapWork();
      }
      streamingBeforeSuspension = false;
      startupHoldBeforeSuspension = false;
    }
    refreshCurrentSurface();
    scheduler.requestRender();
  }
  const navigation = createNavigationOwner({
    ...platform.navigation,
    unavailable: () => (simMode ? "A simulation owns the camera." : geospatialCamera ? null : "The globe camera is not ready."),
    snapshot: captureNavigationSnapshot,
    suspend() {
      inputController?.setSuspended(true);
      navigationCamera.suspendCamera();
      // The owner's view is not the globe's: no gesture's anchors or Pick point outlast the lease. The pin does.
      navigationAnchors?.reset();
      navigationHeld = true;
      syncMapSuspension();
    },
    resume() {
      intentHandler = null;
      restoreCameraLimits();
      navigationHeld = false;
      syncMapSuspension();
      inputController?.setSuspended(false, navigationCamera.takeInputHandback() ?? undefined);
      navigationAnchors?.refresh();
      refreshCurrentSurface();
    },
    present(view) { applyPresentedMask(view); },
    requestRender: () => scheduler.requestRender(),
    beginContinuous: () => scheduler.beginContinuous(),
    endContinuous: () => scheduler.endContinuous(),
  });

  authority.own(() => navigation.dispose());
  authority.own(options.lifecycle.onDeviceLost(() => {
    navigation.end("device-lost");
    setOceanCoastlineState(scene, null);
    coastlineRuntime.resetGpuResources();
    setWorldRasterOverlayState(scene, null);
    worldRasterOverlayRuntime.resetGpuResources();
  }));
  authority.own(options.lifecycle.onDeviceRestored(() => {
    syncCoastlineViewAndShader();
    syncWorldOverlayViewAndShader();
    scheduler.requestRender();
  }));
  emitStatus();
  // Publish coastline SDF shader state before initial tile creation so frame-0 coastal
  // tiles compile directly with TERRAIN_OCEAN_MASK enabled without a frame-1 recompile.
  syncCoastlineShaderOnly();

  if (shouldStartGoogle) {
    if (useProvider) startProviderGoogleMode();
    else enableGoogleTilesMode();
  } else {
    if (activeRasterBaseMap) {
      enableRasterBaseMapMode(null);
    } else {
      ensureGeospatialCamera();
      ensureFallbackExperience();
      status.message = "Fallback mode active: missing Google Maps API key.";
      emitStatus();
    }

    if (options.preferGoogleTiles !== false) {
      options.log.warn("[runtime] No Google Maps API key found. Starting without Google 3D tiles.");
    }
  }

  function applyMapSource(source: "google" | RasterBaseMapSource): void {
    if (disposed) return;
    fallbackShowAnyway = false;
    recordMapDebugEvent("map-source-selection", { source });
    if (source === "google") {
      googleWanted = true;
      if (useProvider) {
        if (status.mode !== "google-tiles") startProviderGoogleMode();
        return;
      }
      if (status.mode !== "google-tiles") enableGoogleTilesMode();
      return;
    }
    googleWanted = false;
    failedProviderKey = null;
    stopProviderSubscription();
    mapSelection++;
    if (activeRasterBaseMap?.id === source.id && activeRasterBaseMap.version === source.version
      && activeRasterBaseMap.urlTemplate === source.urlTemplate && status.mode === "raster-basemap") {
      // An explicit choice of the fallback basemap clears any prior Google fallback notice.
      if (status.lastError !== null && status.lastError !== rasterTileError) {
        status.lastError = null;
        status.message = `${source.label} raster basemap active.`;
        emitStatus();
      }
      return;
    }
    activeRasterBaseMap = source;
    enableRasterBaseMapMode(null);
  }

  function applyTerrainSource(source: TerrainSource): void {
    if (disposed) return;
    const nextSource = resolveTerrainSource(source);
    if (activeTerrainSource.id === nextSource.id) return;
    activeTerrainSource = nextSource;
    sourceRetirement.setActiveSource("elevation", descriptorForTerrainSource(nextSource));
    status.terrainSource = nextSource;
    if (status.mode === "raster-basemap") {
      rasterTilesRuntime?.setTerrainSource(nextSource);
      scheduler.requestRender();
    }
    emitStatus();
  }

  // The runtime follows its parameters wherever they change: the Map tab, Show
  // all parameters, an import, a preset or another tab.
  const watch: typeof settings.watch = (id, listener) => authority.own(settings.watch(id, listener));
  const subscribe: typeof settings.subscribe = listener => authority.own(settings.subscribe(listener));
  void [
    subscribe(changed => {
      let visibleChange = false;
      if (changed.has("renderer.exposureEV")) {
        applySceneExposureCompensation();
        visibleChange = true;
      }
      if (changed.has("renderer.ambientFillMultiplier")) {
        ambientFillMultiplier = settings.get<number>("renderer.ambientFillMultiplier");
        // These relative baselines retain the established lighting across map
        // modes. Application-owned lights, including emitters, are untouched.
        for (const [light, baseline] of [[simLight, 1.1], [googleLight, 1], [fallbackExperience?.light, 0.95]] as const) {
          if (!light || light.intensity === baseline * ambientFillMultiplier) continue;
          light.intensity = baseline * ambientFillMultiplier;
          visibleChange ||= light.isEnabled();
        }
      }
      // Imports/presets can change both controls together: draw that change once.
      if (visibleChange) scheduler.requestRender();
    }),
    subscribe(changed => {
      // An import may save the key and source together in either order. Read
      // both committed values once, before constructing an authenticated session.
      const sourceChanged = changed.has("map.source.basemap");
      let keyChanged = false;
      if (changed.has("map.source.googleKey") && !useProvider && !useHosted) {
        const savedKey = settings.get("map.source.googleKey");
        const nextKey = typeof savedKey === "string" ? savedKey.trim() : "";
        keyChanged = nextKey !== normalizedApiKey;
        normalizedApiKey = nextKey;
        status.googleApiKeyProvided = normalizedApiKey.length > 0 || useHosted;
      }
      if (!sourceChanged && !keyChanged) return;
      const id = String(settings.get("map.source.basemap"));
      if (sourceChanged && isKnownRasterBaseMapId(id)) {
        applyMapSource(resolveRasterBaseMapSource(id));
      } else if (id === "google" || !sourceChanged && status.mode === "google-tiles") {
        // A newly saved key also retries a previously selected, unavailable
        // Google source. Replacement/clear retires the old tile session through
        // the same map lifecycle; it never recreates the host scene or device.
        if (keyChanged) enableGoogleTilesMode();
        else applyMapSource("google");
      } else if (keyChanged) {
        // Saving a credential while using a raster map does not select Google.
        emitStatus();
      }
    }),
    watch("map.source.elevation", value => applyTerrainSource(resolveTerrainSource(String(value)))),
    ...(settings.has(DRAW_ONLY_CHANGES_ID) ? [watch(DRAW_ONLY_CHANGES_ID, () => {
      // A load under way moves to the other hold; the new one is taken first so it never lapses.
      if (startupHeld) { const old = startupHold; startupHold = mapsUpdateInWork() ? null : holdMaps(); releaseMaps(old); }
      if (streamingHeld) { const old = streamingHold; streamingHold = mapsUpdateInWork() ? null : holdMaps(); releaseMaps(old); }
      if (mapsUpdateInWork() && (startupHeld || streamingHeld)) requestMapWork();
      scheduler.requestRender();
    })] : []),
    ...(settings.has(SPHERE_MIN_CLEARANCE_SETTING_ID) ? [watch(SPHERE_MIN_CLEARANCE_SETTING_ID, () => {
      if (fallbackWanted) {
        syncFallbackSphereGuard();
        scheduler.requestRender();
      }
    })] : []),
    subscribe(changed => {
      if (
        !changed.has("map.ocean")
        && !changed.has("map.ocean.coastBufferMeters")
        && !changed.has("map.ocean.minFetchDepthMeters")
        && !changed.has("map.ocean.waterClarityMeters")
      ) return;
      syncCoastlineViewAndShader();
      scheduler.requestRender();
    }),
    watch("map.focus.refineFrom", value => {
      googleTerrainDetailAnchor = anchorForRefinement(value);
      scheduler.requestRender();
    }),
    watch("map.source.cartoKey", () => {
      const source = activeRasterBaseMap;
      if (status.mode !== "raster-basemap" || !source?.apiKey || !rasterTilesRuntime) return;
      rasterTilesRuntime.setSource(keyedSource(source));
      scheduler.requestRender();
    }),
    // Both maps read the focus region each frame; a change needs one drawn.
    ...FOCUS_PARAMETER_IDS.map(id => watch(id, () => {
      focusCache = null;
      scheduler.requestRender();
    })),
    subscribe(changed => {
      for (const id of changed) {
        if (!id.startsWith("map.terrain.")) continue;
        scheduler.requestRender();
        break;
      }
    }),
    ...["renderer.clipping", "renderer.clipping.fixed"].map(id => watch(id, () => {
      applyClipping();
      scheduler.requestRender();
    })),
    ...["camera.projection", "camera.panini.method", "camera.panini.distance", "camera.panini.verticalCompensation"].filter(id => settings.has(id)).map(id => watch(id, () => {
      syncPanini();
      scheduler.requestRender();
    })),
    ...["camera.fieldOfView", "camera.fieldOfView.axis"].filter(id => settings.has(id)).map(id => watch(id, () => {
      navigationCamera.cancelFovReturn();
      applySettingsFov();
      scheduler.requestRender();
    })),
    ...["camera.pitchLimits", "camera.zoomLimits"].map(id => watch(id, () => {
      cameraController?.setLimits(cameraLimits());
      scheduler.requestRender();
    })),
    ...["camera.surfaceFollowSpeed", "camera.orbitTargetZoomStep"].map(id => watch(id, () => cameraController?.setGroundFollow(groundFollow()))),
    ...["camera.safeSpace", "camera.safeSpace.acceleration", "camera.safeSpace.clearance", "camera.inertiaDecay"].map(id => watch(id, () => cameraController?.setEyeContact(cameraSettings.eyeContact()))),
    watch("camera.orbitInPlace", () => { cameraController?.setOrbitInPlace(settings.get("camera.orbitInPlace") === true); scheduler.requestRender(); }),
    ...Object.values(INPUT_RATE_IDS).map(id => watch(id, () => inputController?.setRates(inputRates()))),
    ...[TOUCH_TWIST_ID, TOUCH_TWIST_THRESHOLD_ID].filter(id => settings.has(id)).map(id => watch(id, () => inputController?.setTouchTwist(touchTwist()))),
    // The notes under the anchor choices say what each choice last did; the markers follow the switch.
    ...NAVIGATION_ANCHOR_SETTING_IDS.filter(id => settings.has(id)).map(id => watch(id, updateAnchorNotes)),
    ...(settings.has(ZOOM_CENTER_ID) ? [watch(ZOOM_CENTER_ID, () => {
      cameraController?.setZoomAboutViewCenter(zoomAboutViewCenter());
      scheduler.requestRender();
    })] : []),
    ...(settings.has(SHOW_NAVIGATION_ANCHORS_ID) ? [watch(SHOW_NAVIGATION_ANCHORS_ID, () => scheduler.requestRender())] : []),
    ...(settings.has(SHOW_COMPASS_CENTER_ID) ? [watch(SHOW_COMPASS_CENTER_ID, syncCompassSphere)] : []),
  ];
  updateAnchorNotes();
  syncCompassSphere();

  // The HTTP tile cache is shared by every map on the page; its limits are parameters.
  const MiB = 1024 * 1024;
  const applyMapCacheLimits = (): void => options.mapPorts.setCacheLimits(mapCacheLimits(id => settings.has(id) ? settings.get(id) : undefined));
  applyMapCacheLimits();
  for (const id of MAP_CACHE_PARAMETERS) if (settings.has(id)) watch(id, applyMapCacheLimits);


  // Each budget shows what it bounds, read while its section is on screen.
  const mebibytes = (bytes: number): string => `${bytes >= 10 * MiB ? Math.round(bytes / MiB) : (bytes / MiB).toFixed(1)} MiB`;
  const imagery = () => (status.mode === "raster-basemap" ? rasterTilesRuntime?.getImageryDiagnostics().atlas ?? null : null);
  /** The limit of this kind on visible imagery, as the imagery runtime established it. */
  const imageryLimit = <C extends ImageryConstraintCause>(cause: C): Extract<ImageryConstraint, { cause: C }> | null =>
    (imagery()?.constraints.find(constraint => constraint.cause === cause) as Extract<ImageryConstraint, { cause: C }> | undefined) ?? null;
  /** A counted subject with its verb: "1 region needs", "3 regions need". */
  const counted = (value: number, one: string, singular: string, plural: string, many = `${one}s`): string => `${value} ${value === 1 ? one : many} ${value === 1 ? singular : plural}`;
  let uploadSample: { at: number; bytes: number } | null = null;
  const google = () => (status.mode === "google-tiles" ? tilesRuntime?.getLoadingState?.() ?? null : null);
  const raster = () => (status.mode === "raster-basemap" ? rasterTilesRuntime : null);
  const formatPx = (px: number): string => `${px >= 10 ? Math.round(px) : px.toFixed(1)} px`;
  const because = (decision: AutoDetailDecision | null): string => (decision
    ? decision.reason === "settings" ? ", since automatic-adjustment settings changed"
      : `, since frames averaged ${decision.meanFrameMs.toFixed(1)} ms against a ${decision.goalMs.toFixed(1)} ms goal`
    : "");
  const readings: Array<[string, () => string | ParameterReading | null]> = [
    ["map.imagery.gpuBudget", () => {
      const atlas = imagery()?.atlas;
      if (!atlas) return null;
      const parts = [`${mebibytes(atlas.estimatedGpuBytes)} allocated, ${atlas.capacity - atlas.freeSlots} of ${atlas.capacity} pages in use`];
      const budget = imageryLimit("gpu-budget");
      if (budget) {
        parts.push(`selection uses ${budget.selectedPages} of the ${budget.selectablePages} pages it may use; ${counted(budget.regions, "visible region", "needs", "need")} at least ${budget.morePagesAtLeast} more`);
        if (budget.rendererCapped) parts.push("the renderer's texture size holds the atlas below this budget");
      }
      const full = imageryLimit("atlas-full");
      if (full) parts.push(`${counted(full.waitingImages, "downloaded image", "waits", "wait")} for a slot, ${full.pinnedPages} pages shown`);
      return parts.join("; ");
    }],
    ["map.imagery.pageTablePatches", () => {
      const diagnostics = imagery();
      if (!diagnostics?.atlas) return null;
      const configured = settings.get("map.imagery.pageTablePatches");
      const { tableBlocks } = diagnostics.atlas;
      const { tablesNeeded, fallbackPatches } = diagnostics.binding;
      const rounded = typeof configured === "number" && Math.round(configured) !== tableBlocks ? ` (the atlas layout rounds ${Math.round(configured)})` : "";
      return `${tableBlocks} available${rounded}, ${tablesNeeded} needed by visible patches${fallbackPatches > 0 ? `; ${counted(fallbackPatches, "patch", "draws", "draw", "patches")} one coarser page instead` : ""}`;
    }],
    ["map.imagery.pageTableDepth", () => {
      const depth = imageryLimit("binding-depth");
      if (!depth) return null;
      const parts: string[] = [];
      if (depth.regions > 0) {
        const levels = depth.levels;
        const at = levels === null ? "" : levels.min === levels.max ? ` at level ${levels.min}` : ` at levels ${levels.min} to ${levels.max}`;
        parts.push(`${counted(depth.regions, "visible region", "stops", "stop")} here${at}`);
      }
      if (depth.cappedPatches > 0) parts.push(counted(depth.cappedPatches, "patch", "shows coarser pages than it holds", "show coarser pages than they hold", "patches"));
      return parts.join("; ");
    }],
    ["map.imagery.stagingBudget", () => {
      const residency = imagery()?.residency;
      return residency ? `${mebibytes(residency.stagedBytes + residency.inFlightReservedBytes)} waiting` : null;
    }],
    ["map.imagery.concurrentRequests", () => {
      const residency = imagery()?.residency;
      return residency ? `${residency.inFlight} in flight` : null;
    }],
    ["map.imagery.queuedRequests", () => {
      const residency = imagery()?.residency;
      return residency ? `${residency.queued} queued${residency.overflow > 0 ? `, ${residency.overflow} left out` : ""}` : null;
    }],
    ["map.imagery.uploadPerFrame", () => {
      const counters = imagery()?.counters;
      if (!counters) return null;
      const at = clock.nowMs();
      const previous = uploadSample;
      uploadSample = { at, bytes: counters.uploadBytes };
      if (!previous || at <= previous.at) return null;
      return `${mebibytes(((counters.uploadBytes - previous.bytes) * 1000) / (at - previous.at))}/s uploaded`;
    }],
    ["map.imagery.selectionTimePerFrame", () => {
      const plan = imagery()?.plan;
      return plan ? `the last choice took ${plan.cpuMs.toFixed(1)} ms over ${plan.nodesEvaluated} regions` : null;
    }],
    ["map.imagery.maxNodes", () => {
      const plan = imagery()?.plan;
      if (!plan) return null;
      const cap = imageryLimit("node-cap");
      return `${plan.nodesEvaluated} examined${plan.truncated ? ", limit reached" : ""}${cap ? `; ${counted(cap.regions, "visible region", "keeps", "keep")} coarser imagery` : ""}`;
    }],
    ["map.focus.radius", () => {
      const diagnostics = imagery();
      const focus = diagnostics?.focus;
      if (!focus) return null;
      const limited = diagnostics.plan?.limits.includes("memory") ? "; the GPU budget limits its detail" : "";
      return `${focus.pages} imagery pages in the region, about ${focus.estimatedPages} expected from this view${limited}`;
    }],
    ["map.detail.terrain.default", () => {
      const terrain = raster()?.getTerrainState();
      return terrain
        ? { text: `${formatPx(terrain.targetPx)} in use${terrain.targetPx !== terrain.requestedTargetPx ? `, ${formatPx(terrain.requestedTargetPx)} asked for` : ""}`, inUse: terrain.targetPx }
        : null;
    }],
    ["map.terrain.maxTiles", () => {
      const terrain = raster()?.getTerrainState();
      return terrain ? `${terrain.selectedTiles} chosen, ${terrain.neededTiles} in view or around the focus point${terrain.truncated ? ", limit reached" : ""}` : null;
    }],
    ["map.auto.terrainDetail", () => {
      const runtime = raster();
      const auto = runtime?.getAutoDetailState();
      if (!runtime || !auto?.terrainEnabled) return null;
      const terrain = runtime.getTerrainState();
      return auto.adjustment > 0 && terrain.targetPx > terrain.requestedTargetPx
        ? `${formatPx(terrain.targetPx)}, coarser than the ${formatPx(terrain.requestedTargetPx)} asked for${because(auto.lastDecision)}`
        : "At the detail asked for";
    }],
    ["map.auto.imageryDetail", () => {
      const auto = raster()?.getAutoDetailState();
      if (!auto?.imageryEnabled) return null;
      return auto.offset < auto.requestedOffset
        ? `${formatLevels(auto.requestedOffset - auto.offset)} coarser than asked for${because(auto.lastDecision)}`
        : "At the detail asked for";
    }],
    ["map.auto.frameTimeGoal", () => {
      const auto = raster()?.getAutoDetailState();
      if (!auto || auto.goalMs === null) return null;
      return { text: `${auto.goalMs.toFixed(1)} ms in use${auto.lastMeanMs !== null ? `; the last window averaged ${auto.lastMeanMs.toFixed(1)} ms` : ""}`, inUse: auto.goalMs };
    }],
    // The rate reached under the cap, marked on its track; only frames that run have one.
    ["renderer.frameRateCap", () => ({
      text: null,
      inUse: scheduler.isActive() && framesRendering >= FPS_SETTLE_FRAMES ? renderer.engine.getFps() : null,
    })],
    ["map.terrain.cachedTiles", () => {
      const metrics = status.mode === "raster-basemap" ? rasterTilesRuntime?.getMetrics() : null;
      return metrics ? `${metrics.activeTiles} kept, ${metrics.visibleTiles} shown` : null;
    }],
    ["map.google.cacheTiles", () => { const state = google(); return state ? `${state.cachedTiles} kept` : null; }],
    ["map.google.cacheBytes", () => { const state = google(); return state ? `${mebibytes(state.cachedBytes)} kept` : null; }],
    ["map.google.downloads", () => { const state = google(); return state ? `${state.downloading} downloading` : null; }],
    ["map.google.parses", () => { const state = google(); return state ? `${state.parsing} parsing` : null; }],
  ];
  for (const [id, read] of readings) authority.own(settings.setReadingSource(id, read));

  if (mapDebugEnabled) {
    const debug: GlobeMapDebugSnapshot = {
      get runtimeMode() { return status.mode; },
      get sceneMeshCount() { return scene.meshes.length; },
      get enabledMeshCount() { return scene.meshes.filter(mesh => mesh.isEnabled()).length; },
      get rasterVisibleTiles() { return rasterTilesRuntime?.getMetrics().visibleTiles ?? 0; },
      get rasterActiveTiles() { return rasterTilesRuntime?.getMetrics().activeTiles ?? 0; },
      get fallbackEnabled() { return (fallbackExperience?.globeMesh.isEnabled() ?? false) || (fallbackExperience?.reliefMesh.isEnabled() ?? false); },
      get activeCamera() { return scene.activeCamera?.name ?? null; },
      get schedulerActive() { return scheduler.isActive(); },
      get pendingTextureCount() { return scene.textures.filter(texture => !texture.isReady()).length; },
      get readyTextureCount() { return scene.textures.filter(texture => texture.isReady()).length; },
      get recentEvents() { return mapDebugEvents; },
    };
    if (options.observations?.publishMapDebug) authority.own(options.observations.publishMapDebug(debug));
    recordMapDebugEvent("debug-ready");
  }

  // Kick the first frame so initial scene state paints.
  scheduler.requestRender();

  // Revisions never reset when a renderer is replaced or source mode changes.
  // Imagery-only selection changes its source generation, not terrain revision.
  let displayedRevision = 0, sourceGeneration = 0;
  let previousGoogle: ReturnType<typeof createGoogleTilesRuntime> | null = tilesRuntime, previousRaster: ReturnType<typeof createRasterTilesRuntime> | null = rasterTilesRuntime;
  const readGoogleRevision = (): number => tilesRuntime?.getRevision() ?? 0;
  const readRasterRevision = (): number => rasterTilesRuntime?.getRevision() ?? 0;
  let previousGoogleRevision = readGoogleRevision(), previousRasterRevision = readRasterRevision();
  let previousMode = status.mode, previousDisposed = disposed, previousSource = "";
  let previousRasterUrl: string | undefined;
  /**
   * Moves the displayed revision and the source generation on when the maps
   * have changed, and returns the selected source. Every read of either
   * counter goes through this; the rest of the state only reads the maps'
   * diagnostics, so a caller that wants a counter skips it.
   */
  const advanceCurrentSurface = (): string => {
    const googleRevision = readGoogleRevision(), rasterRevision = readRasterRevision();
    if (previousGoogle !== tilesRuntime || previousRaster !== rasterTilesRuntime
      || previousGoogleRevision !== googleRevision || previousRasterRevision !== rasterRevision
      || previousMode !== status.mode || previousDisposed !== disposed) {
      displayedRevision += 1;
      previousGoogle = tilesRuntime; previousRaster = rasterTilesRuntime;
      previousGoogleRevision = googleRevision; previousRasterRevision = rasterRevision;
      previousMode = status.mode; previousDisposed = disposed;
    }
    const selectedSource = status.mode === "google-tiles" ? "google"
      : status.mode === "raster-basemap" ? `raster:${activeRasterBaseMap?.id ?? "unknown"}@${activeRasterBaseMap?.version ?? "unversioned"}:terrain:${activeTerrainSource.id}` : "fallback";
    const rasterUrl = status.mode === "raster-basemap" ? activeRasterBaseMap?.urlTemplate : undefined;
    if (selectedSource !== previousSource || rasterUrl !== previousRasterUrl) {
      sourceGeneration += 1; previousSource = selectedSource;
      previousRasterUrl = rasterUrl;
      const stop = afterSurfaceSettlement; afterSurfaceSettlement = null; stop?.();
    }
    return selectedSource;
  };
  const readCurrentSurfaceState = (): CurrentSurfaceOwnerState => {
    const selectedSource = advanceCurrentSurface();
    const displayedSources = [
      ...((tilesRuntime?.tiles.visibleTiles.size ?? 0) > 0 ? ["google"] : []),
      ...((rasterTilesRuntime?.getMetrics().visibleTiles ?? 0) > 0 ? ["raster"] : []),
    ];
    const google = tilesRuntime?.getLoadingState(), raster = rasterTilesRuntime?.getLoadingDiagnostics?.();
    // These are workload diagnostics only. Local ready always requires hits.
    const loading = !disposed && (startupHeld || Boolean(google && google.queued + google.downloading + google.parsing
      + google.waitingToParse + google.preparingChildren > 0) || Boolean(raster && raster.activeElevationRequests
      + raster.queuedElevationRequests + raster.pendingTiles > 0));
    return { revision: displayedRevision, sourceGeneration, selectedSource, displayedSources,
      loading, paused: requestedRenderPause, simulationRunning: simMode ? simRunning : null,
      // Keep legacy status/debug diagnostics intact. The new loggable local
      // observation must not carry request URL credentials, signed paths,
      // query tokens or fragments from provider error text.
      suspended: mapsSuspended,
      error: status.lastError?.replace(/(?:[a-z][a-z\d+.-]*:)?\/\/[^\s)"'<>]+/gi, "[provider URL]") ?? null };
  };
  const readCurrentSurfaceRevision = (): number => { advanceCurrentSurface(); return displayedRevision; };
  const surface = createSurfaceQuery(scene, () => worldRoot, isMapSurface,
    readCurrentSurfaceRevision,
    (lat, lon) => {
      if (status.mode !== "raster-basemap" || !rasterTilesRuntime) return undefined;
      const hit = rasterTilesRuntime.sample(lat, lon);
      if (hit) return { ...hit, revision: hit.revision === rasterTilesRuntime.getRevision() ? readCurrentSurfaceRevision() : -1 };
      // A source transition can still display outgoing Google triangles. Query
      // those real triangles until the ordinary adoption path retires them.
      return (tilesRuntime?.tiles.visibleTiles.size ?? 0) > 0 ? undefined : null;
    }, options.groundAcceleration);
  const displayedSurface = createCurrentDisplayedSurface(surface, readCurrentSurfaceState);
  // A tile failure that has ended is gone from the state the surface reports.
  refreshCurrentSurface = () => { clearSettledRasterError(); advanceCurrentSurface(); displayedSurface.refresh(); };
  // Current once refreshCurrentSurface has read the state this frame.
  surfaceRevision = () => displayedRevision;
  authority.own(() => { refreshCurrentSurface = () => {}; surfaceRevision = () => undefined; displayedSurface.dispose(); });
  vectorOverlay = createVectorOverlay({
    scene,
    parent: worldRoot,
    canvas,
    requestRender: () => scheduler.requestRender(),
    sampleHeight: (lat, lon) => {
      const hit = surface.sample(lat, lon);
      return hit && Number.isFinite(hit.heightMeters) ? hit.heightMeters : null;
    },
    preciseHeight: () => status.mode !== "google-tiles",
    surfaceRevision: () => surfaceRevision() ?? 0,
    batchSamples: (run) => {
      surface.beginFrame?.();
      try { run(); } finally { surface.endFrame?.(); }
    },
    onDownloadBytes: downloadMeter.addBytes,
    getView: (out) => {
      if (simMode && simViewState) {
        out.latDeg = simViewState.latDeg;
        out.lonDeg = simViewState.lonDeg;
        out.headingDeg = simViewState.headingDeg;
        out.pitchDeg = simViewState.pitchDeg;
        out.distanceMeters = Math.max(1, simViewState.zoomMeters);
      } else if (geospatialCamera) {
        const geo = ecefToGeodetic(geospatialCamera.center.x, geospatialCamera.center.y, geospatialCamera.center.z, vectorGeo);
        out.latDeg = geo.latRad * RAD_TO_DEG;
        out.lonDeg = geo.lonRad * RAD_TO_DEG;
        out.headingDeg = normalizeHeadingDeg(geospatialCamera.yaw * RAD_TO_DEG);
        out.pitchDeg = 90 * (1 - geospatialCamera.pitch / (Math.PI / 2));
        out.distanceMeters = Math.max(1, geospatialCamera.radius);
      } else return false;
      out.fovRad = geospatialCamera?.fov ?? cameraFieldOfViewRad();
      const worldRect = worldViewportRect(canvas);
      const scale = renderer.engine.getHardwareScalingLevel() || 1;
      out.viewportWidthPx = Math.max(1, worldRect.width > 0 ? worldRect.width : renderer.engine.getRenderWidth() * scale);
      out.viewportHeightPx = Math.max(1, worldRect.height > 0 ? worldRect.height : renderer.engine.getRenderHeight() * scale);
      out.paniniHorizontalScale = paniniGeometry.isActive() || paniniPass.isAttached()
        ? 1 + 0.35 * Math.min(1, paniniShape().distance)
        : 1;
      return true;
    },
    getFlags: (out) => {
      readVectorFlags(settings, status.mode === "google-tiles", out);
    },
    isSuspended: () => mapsSuspended || requestedRenderPause,
    getCamera: () => geospatialCamera,
    getWorldMatrix: worldMatrix,
    nowMs: () => clock.nowMs(),
    after: (callback, delayMs) => clock.after(callback, delayMs),
    providerId: activeVectorProvider.id,
    decodeTile: options.mapPorts.vector?.decodeTile,
    onLoadError: info => {
      if (info.kind === "tilejson") void sourceRetirement.recordTileJsonError("vector", info);
      else void sourceRetirement.recordTileError("vector", info);
    },
  });
  authority.own(() => { vectorOverlay?.dispose(); vectorOverlay = null; });
  authority.own(options.lifecycle.onDeviceLost(() => { vectorOverlay?.invalidate(); }));
  authority.own(options.lifecycle.onDeviceRestored(() => { vectorOverlay?.invalidate(); scheduler.requestRender(); }));
  authority.own(settings.subscribe(changed => {
    if (changed.has(VECTOR_PROVIDER_ID)) {
      const next = resolveVectorProvider(String(settings.get(VECTOR_PROVIDER_ID) ?? ""));
      if (next.id !== activeVectorProvider.id) {
        activeVectorProvider = next;
        sourceRetirement.setActiveSource("vector", descriptorForVectorProvider(next));
        vectorOverlay?.setProvider?.(next.id);
      }
    }
    if (VECTOR_SETTING_IDS.some(id => changed.has(id))) scheduler.requestRender();
    if (changed.has(TERRAIN_HILLSHADE_ID)) {
      setTerrainHillshadeEnabled(scene, hillshadeEnabled());
      scheduler.requestRender();
    }
    if (RASTER_OVERLAY_SETTING_IDS.some(id => changed.has(id))) {
      syncWorldOverlayViewAndShader();
      scheduler.requestRender();
    }
  }));

  function prepareTerrain(request: TerrainPreparationOptions): Promise<TerrainPreparationResult> {
    if (disposed) return Promise.reject(platform.abortError("Globe runtime destroyed."));
    try { validateTerrainPreparation(request); } catch (error) { return Promise.reject(error); }
    cancelPreparation?.(platform.abortError("Terrain preparation was replaced by another destination."));
    if (request.signal?.aborted) return Promise.reject(platform.abortError("Terrain preparation cancelled."));
    const sourceMode = status.mode;
    if (sourceMode === "fallback") {
      if (status.lastError) return Promise.reject(new Error(status.lastError));
      try {
        const groundHeightMeters = options.getSurfaceHeightMeters?.(request.latDeg, request.lonDeg) ?? 0;
        request.onProgress?.({ phase: "ready", readySamples: 1, totalSamples: 1, progress: 1, message: "World ready." });
        return Promise.resolve(options.terrainPreparation.fallback(request, groundHeightMeters));
      } catch (error) { return Promise.reject(error); }
    }
    const radiusMeters = request.radiusMeters ?? 1000;
    const points = terrainReadinessSamples(request.latDeg, request.lonDeg, radiusMeters);
    let preparationStartedAt = 0;
    let lastTerrainProgressAt = 0;
    let lastTerrainSignature = "";
    let centerQuality: number | null = null;
    let settledChecks = 0;
    /**
     * Google tiles with work left: queued, downloading, parsing or with
     * children being prepared, which is all the renderer's own idle test
     * counts. Null when not on Google or not known.
     */
    const googlePendingTiles = (): number | null => {
      if (sourceMode !== "google-tiles") return null;
      const loading = tilesRuntime?.getLoadingState?.();
      return loading
        ? loading.queued + loading.downloading + loading.parsing + loading.waitingToParse + loading.preparingChildren
        : null;
    };
    let latestProgress: Parameters<NonNullable<TerrainPreparationOptions["onProgress"]>>[0] = {
      phase: "loading", readySamples: 0, totalSamples: points.length, progress: 0,
      message: "Waiting for terrain to cover the destination.",
    };
    const publishPreparationProgress = (progress: typeof latestProgress, failure?: Error): void => {
      const now = clock.nowMs();
      const raster = sourceMode === "raster-basemap" ? rasterTilesRuntime : null;
      const requests = raster?.getLoadingDiagnostics?.();
      const visibleTiles = raster?.getMetrics().visibleTiles ?? tilesRuntime?.tiles.visibleTiles.size ?? 0;
      // Queue churn and retries are activity, not improvement in usable ground.
      const signature = `${progress.readySamples}/${centerQuality}/${visibleTiles}`;
      if (signature !== lastTerrainSignature) {
        lastTerrainSignature = signature;
        lastTerrainProgressAt = now;
      }
      const stalledForMs = now - lastTerrainProgressAt;
      // Provider errors can contain signed URLs or API keys. Reports retain
      // the endpoint and error, never URL credentials or query strings.
      const lastError = (failure?.message ?? status.lastError)?.replace(/https?:\/\/[^\s)]+/g, value => {
        try { const url = new URL(value); return url.origin + url.pathname; }
        catch { return "[provider URL]"; }
      }) ?? null;
      latestProgress = {
        ...progress,
        diagnostics: {
          status: failure ? "failed" : progress.phase === "ready" ? "ready" : stalledForMs >= options.terrainPreparation.stalledAfterMs() ? "stalled" : "loading",
          provider: sourceMode === "google-tiles" ? "Google 3D Tiles" : activeTerrainSource.label,
          elapsedMs: now - preparationStartedAt,
          stalledForMs,
          timeoutMs: request.timeoutMs ?? options.terrainPreparation.timeoutMs(),
          activeElevationRequests: requests?.activeElevationRequests ?? null,
          queuedElevationRequests: requests?.queuedElevationRequests ?? null,
          pendingTiles: requests?.pendingTiles ?? googlePendingTiles(),
          visibleTiles,
          centerQuality,
          requiredQuality: sourceMode === "google-tiles" ? null : options.terrainPreparation.requiredRasterQuality(),
          lastError,
        },
      };
      request.onProgress?.(latestProgress);
    };
    return new Promise<TerrainPreparationResult>((resolve, reject) => {
      let settled = false;
      let preparationHeld = false;
      let timeout: (() => void) | null = null;
      let terminalFailure: { error: unknown } | null = null;
      let lastSampleAt = -Infinity;
      const abort = (): void => {
        try { finish({ error: platform.abortError("Terrain preparation cancelled.") }); }
        catch (error) { finish({ error }); }
      };
      function finish(failure: { error: unknown } | null, result?: TerrainPreparationResult, reportFailure = true): { error: unknown } | null {
        if (settled) return terminalFailure;
        settled = true;
        // Clear shared preparation state before any provided cleanup/progress
        // callback. A callback may throw, destroy, or start another request.
        preparationTick = null;
        cancelPreparation = null;
        preparationViewState = null;
        preparationRadiusMeters = 0;
        const failures: unknown[] = failure ? [failure.error] : [];
        const cleanup = (stop: () => void): void => {
          try { stop(); } catch (error) { failures.push(error); }
        };
        cleanup(endTerrainPreparationCamera);
        const stopTimeout = timeout; timeout = null;
        if (stopTimeout) cleanup(stopTimeout);
        cleanup(() => { request.signal?.removeEventListener("abort", abort); });
        if (preparationHeld) {
          preparationHeld = false;
          cleanup(() => scheduler.endContinuous());
        }
        if (failure && reportFailure) cleanup(() => {
          const error = failure.error instanceof Error ? failure.error : new Error(getErrorMessage(failure.error));
          publishPreparationProgress({ ...latestProgress, message: error.message }, error);
        });
        terminalFailure = failures.length > 1
          ? { error: new AggregateError(failures, "Terrain preparation and cleanup failed.") }
          : failures.length === 1 ? { error: failures[0] } : null;
        if (terminalFailure) reject(terminalFailure.error);
        else resolve(result!);
        return terminalFailure;
      }
      try {
        preparationRadiusMeters = radiusMeters;
        preparationViewState = { latDeg: request.latDeg, lonDeg: request.lonDeg, headingDeg: 0, pitchDeg: 90,
          zoomMeters: Math.max(2000, radiusMeters * 2) };
        beginTerrainPreparationCamera();
        preparationStartedAt = clock.nowMs();
        lastTerrainProgressAt = preparationStartedAt;
        preparationHeld = true;
        scheduler.beginContinuous();
        cancelPreparation = error => { finish({ error }); };
        // A supplied timer may call back while returning its cancellation
        // handle. Wait for that handle before closing/settling this request.
        let armingTimeout = true, timeoutDuringSetup = false;
        const timedOut = (): void => {
          if (armingTimeout) { timeoutDuringSetup = true; return; }
          finish({ error: new Error("Terrain near the destination did not become ready. Check the map connection and retry.") });
        };
        timeout = clock.after(timedOut, request.timeoutMs ?? options.terrainPreparation.timeoutMs());
        armingTimeout = false;
        if (timeoutDuringSetup) { timedOut(); return; }
        request.signal?.addEventListener("abort", abort, { once: true });
        if (settled) return;
        if (request.signal?.aborted) { abort(); return; }
        preparationTick = now => {
          if (settled || disposed) return;
          try {
            if (sourceMode !== status.mode) {
              finish({ error: new Error(status.lastError ?? "Map source changed while preparing the destination. Retry with the selected map.") });
              return;
            }
            if (now - lastSampleAt < options.terrainPreparation.sampleIntervalMs()) return;
            lastSampleAt = now;
            const samples = points.map(point => surface.sample(point.latDeg, point.lonDeg));
            centerQuality = samples[0]?.quality ?? null;
            // Google is ready once its renderer has loaded what it chose for the
            // preparation view, on two checks in a row: before that, its surface
            // can be a coarse tile far from the ground.
            const pending = googlePendingTiles();
            settledChecks = pending === 0 ? settledChecks + 1 : 0;
            const evaluation = options.terrainPreparation.evaluate(request, samples, sourceMode === "google-tiles", pending === null || settledChecks >= 2);
            if (settled || disposed) return;
            const result = evaluation.result;
            // A complete sample set is a coherent snapshot of displayed terrain.
            // Waiting for subsequent samples made normal tile eviction reset the
            // loading bar from 95% to zero before a flight could begin.
            if (result) {
              publishPreparationProgress({ ...evaluation.progress, phase: "ready", progress: 1, message: "Terrain ready for the destination." });
              finish(null, result);
              return;
            }
            publishPreparationProgress(evaluation.progress);
          } catch (error) {
            // The caller still sees the frame operation failure; preparation
            // is also rejected and fully retired, including cleanup failures.
            throw (finish({ error }, undefined, false) ?? { error }).error;
          }
        };
        publishPreparationProgress(latestProgress);
        if (!settled) scheduler.requestRender();
      } catch (error) { finish({ error }, undefined, false); }
    });
  }

  const applyGlobeNavigationIntents = createGlobeIntentMotion<HTMLCanvasElement>({
    blocked: () => disposed || simMode || navigation.current() !== null,
    target: () => inertialCameraController, canvasHeightPx: () => worldViewportHeight(canvas) || canvas.height || 1,
    rates: cameraSettings.intentRates,
  });
  const setExternalViewState = (partial: Partial<GlobeViewState>): void => {
    if (!simMode || disposed) return;
    const current = simViewState ?? { latDeg: DEFAULT_CAMERA_LAT_DEG, lonDeg: DEFAULT_CAMERA_LON_DEG, headingDeg: 0, pitchDeg: 0, zoomMeters: DEFAULT_CAMERA_ALTITUDE_METERS };
    simViewState = { ...current, ...partial };
    // Inside prepareFrame, pumpMaps() already updated raster tiles (or skipped world prep on a generated tick).
    if (!preparingFrame) rasterTilesRuntime?.update();
  };
  const setExternalRunning = (running: boolean): void => {
    if (!simMode || disposed || simRunning === running) return;
    simRunning = running; refreshCurrentSurface(); scheduler.requestRender();
  };
  const setExternalFrameCallback = (callback: ((deltaSeconds: number) => void) | null): void => { if (!disposed) simTick = callback; };
  return {
    prepareFrame, prepareWork, afterFrame, isPreparingFrame: () => preparingFrame,
    shouldKeepRendering: () => !disposed && (simRunning || (inertialCameraController?.isActive() ?? false) || navigationCamera.isFovReturning()),
    setExternalViewState, setExternalRunning, setExternalFrameCallback,
    paniniProjection(): PaniniProjection | null {
      if (disposed || !geospatialCamera) return null;
      if (!paniniGeometry.isActive() && !paniniPass.isAttached()) return null;
      return paniniProjectionForCamera(geospatialCamera, paniniShape());
    },
    configuredVerticalFovRad: cameraFieldOfViewRad,
    setProjectionSuppressed(suppressed: boolean): void {
      if (disposed || suppressed === paniniSuppressed) return;
      paniniSuppressed = suppressed;
      syncPanini();
      scheduler.requestRender();
    },
    surface,
    displayedSurface,
    prepareTerrain,
    prepareTerrainRegion: terrainRegions.prepare,
    engine: renderer.engine,
    scene,
    renderer,
    status,
    get geospatialCamera(): GeospatialCamera | null {
      return geospatialCamera;
    },
    getViewState(): GlobeViewState | null {
      if (simMode && simViewState) return simViewState;
      return cameraController?.getViewState() ?? null;
    },
    setViewState(partial: Partial<GlobeViewState>): void {
      inertialCameraController?.cancel();
      // A view set from outside ends the gestures under way: their anchors with them.
      navigationAnchors?.retire();
      cameraController?.setViewState(partial);
      scheduler.requestRender();
    },
    configureOrbitTargetHeight(options: OrbitTargetHeightOptions | null): void {
      inertialCameraController?.cancel();
      navigationAnchors?.retire();
      cameraController?.configureOrbitTargetHeight(options);
      scheduler.requestRender();
    },
    getFallbackSurfaceDecision: () => fallbackGuardDecision,
    getFallbackShowAnyway: () => fallbackShowAnyway,
    setFallbackShowAnyway(enabled: boolean): void {
      if (disposed || fallbackShowAnyway === enabled) return;
      fallbackShowAnyway = enabled;
      if (fallbackWanted) {
        syncFallbackSphereGuard();
        scheduler.requestRender();
      }
    },
    onFallbackSurfacePolicyChange(listener: (decision: SurfacePolicyDecision | null) => void): () => void {
      if (disposed) return () => undefined;
      fallbackPolicyListeners.add(listener);
      listener(fallbackGuardDecision);
      return () => { fallbackPolicyListeners.delete(listener); };
    },
    getTileMetrics(): BabylonTileMetrics | null {
      if (tilesRuntime) {
        return {
          visibleTiles: tilesRuntime.tiles.visibleTiles.size,
          activeTiles: tilesRuntime.tiles.activeTiles.size,
        };
      }
      return rasterTilesRuntime?.getMetrics() ?? null;
    },
    getOceanTiles(): { sea: number; land: number } | null {
      if (status.mode !== "raster-basemap" || !rasterTilesRuntime) return null;
      const count = (rasterTilesRuntime as { getVisibleSurfaceCounts?: () => { sea: number; land: number } }).getVisibleSurfaceCounts;
      return typeof count === "function" ? count() : null;
    },
    getMapImagery(): MapImagerySnapshot | null {
      if (status.mode !== "raster-basemap" || !rasterTilesRuntime) return null;
      const diagnostics = rasterTilesRuntime.getImageryDiagnostics();
      const report = diagnostics.atlas;
      const occupancy = report?.atlas ?? null;
      return {
        path: diagnostics.mode,
        requestedSource: report?.requestedSource ?? null,
        displayedSource: report?.displayedSource ?? null,
        atlas: occupancy ? { capacity: occupancy.capacity, freeSlots: occupancy.freeSlots, estimatedGpuBytes: occupancy.estimatedGpuBytes } : null,
      };
    },
    getGoogleTerrainDetailState(): GoogleTerrainDetailState | null {
      return tilesRuntime?.getTerrainDetailState() ?? null;
    },
    onGoogleDetailFeedback(listener): () => void {
      if (disposed) return () => undefined;
      googleDetailListeners.add(listener);
      return () => { googleDetailListeners.delete(listener); };
    },
    setGoogleTerrainDetailTarget(errorTarget: number | null): void {
      googleTerrainDetailTarget = errorTarget;
      tilesRuntime?.setTerrainDetailTarget(errorTarget);
      scheduler.requestRender();
    },
    registerFocusPoint(point: FocusPoint): () => void {
      if (point.id === "orbit-target") throw new Error("The focus point id orbit-target is built in.");
      if (disposed) return () => undefined;
      focusPoints.set(point.id, point);
      syncFocusChoices();
      focusCache = null;
      scheduler.requestRender();
      return () => {
        if (disposed || focusPoints.get(point.id) !== point) return;
        focusPoints.delete(point.id);
        syncFocusChoices();
        focusCache = null;
        scheduler.requestRender();
      };
    },
    getFocusPosition: focusPosition,
    getGoogleTerrainDetailAnchor(): GoogleTerrainDetailAnchor {
      return googleTerrainDetailAnchor;
    },
    setGoogleTerrainDetailAnchor(anchor: GoogleTerrainDetailAnchor): void {
      googleTerrainDetailAnchor = anchor;
      scheduler.requestRender();
    },
    setRasterDetailTarget(offset: number): void {
      if (!Number.isFinite(offset) || offset === rasterDetailOffset) return;
      rasterDetailOffset = offset;
      rasterTilesRuntime?.setDetailTarget(offset);
      scheduler.requestRender();
    },
    getRasterDetailFeedback(): RasterDetailFeedback | null {
      return status.mode === "raster-basemap" ? rasterTilesRuntime?.getDetailFeedback() ?? null : null;
    },
    onRasterDetailFeedback(listener: () => void): () => void {
      if (disposed) return () => undefined;
      rasterDetailListeners.add(listener);
      return () => { rasterDetailListeners.delete(listener); };
    },
    subscribeStatus(listener: (status: BabylonRuntimeStatus) => void): () => void {
      if (disposed) return () => undefined;
      statusListeners.add(listener);
      return () => { statusListeners.delete(listener); };
    },
    setRasterBaseMap(source): void {
      if (disposed) return;
      googleWanted = false;
      failedProviderKey = null;
      stopProviderSubscription();
      mapSelection++;
      if (activeRasterBaseMap?.id === source.id && activeRasterBaseMap.version === source.version
        && activeRasterBaseMap.urlTemplate === source.urlTemplate && status.mode === "raster-basemap") {
        if (status.lastError !== null && status.lastError !== rasterTileError) {
          status.lastError = null;
          status.message = `${source.label} raster basemap active.`;
          emitStatus();
        }
        return;
      }
      activeRasterBaseMap = source;
      enableRasterBaseMapMode(null);
    },
    setMapSource: applyMapSource,
    setTerrainSource: applyTerrainSource,
    setTerrainSnow(enabled, grid): void {
      if (disposed) return;
      if (setSceneTerrainSnow(scene, enabled, grid) && enabled) updateTerrainSnowView(scene, worldMatrix());
    },
    setVectorProvider(providerId: string): void {
      if (disposed) return;
      const next = resolveVectorProvider(providerId);
      activeVectorProvider = next;
      sourceRetirement.setActiveSource("vector", descriptorForVectorProvider(next));
      vectorOverlay?.setProvider?.(next.id);
      scheduler.requestRender();
    },
    onDetailAdjusted(listener): () => void {
      if (disposed) return () => undefined;
      detailAdjustedListeners.add(listener);
      return () => { detailAdjustedListeners.delete(listener); };
    },
    setOrbitMode(active: boolean): void {
      if (orbitModeActive === active) return;
      orbitModeActive = active;
      if (active) {
        // The tracked point is the centre of every zoom and rotation now: gestures under way
        // leave their own anchors, and what they set moving goes on about it.
        navigationAnchors?.retire();
        inertialCameraController?.rebaseTo({ orbit: null, zoom: null });
      }
      // The tracked point sets the target's height while it is followed; the ground does again after.
      cameraController?.setCenterFollowsGround(!active);
      navigationAnchors?.refresh();
    },
    setInputMode(mode: InputModePreference): void {
      inputController?.setMode(mode);
    },
    getInputMode(): InputModePreference {
      return inputController?.getMode() ?? "auto";
    },
    setInputSensitivity(sensitivity: Partial<InputSensitivitySettings>): void {
      inputController?.setSensitivity(sensitivity);
    },
    applyGlobeNavigationIntents,
    setGlobeAnchorRotation(enabled: boolean): void {
      inputController?.setGlobeAnchorRotation(enabled);
    },
    getGlobeAnchorRotation(): boolean {
      return inputController?.getGlobeAnchorRotation() ?? false;
    },
    requestRender(): void {
      scheduler.requestRender();
    },
    minFrameIntervalMs,
    beginContinuous(): void {
      scheduler.beginContinuous();
    },
    endContinuous(): void {
      scheduler.endContinuous();
    },
    setPaused(paused: boolean): void {
      if (disposed) return;
      requestedRenderPause = paused;
      vectorOverlay?.setSuspended(paused || mapsSuspended);
      syncCoastlinePaused();
      scheduler.setPaused(paused);
      refreshCurrentSurface();
    },
    isRendering(): boolean {
      return scheduler.isActive();
    },
    onActiveRenderChange(listener): () => void {
      return scheduler.onActiveChange(listener);
    },
    getMapDownloadBytesPerSecond: downloadMeter.getBytesPerSecond,
    onMapDownloadRateChange: downloadMeter.subscribe,
    isStreamingTiles(): boolean {
      return streamingActiveRef.value;
    },
    onTilesStreamingChange(listener): () => void {
      if (disposed) return () => undefined;
      streamingListenersRef.add(listener);
      return () => {
        streamingListenersRef.delete(listener);
      };
    },
    getWorldRoot(): TransformNode | null {
      return worldRoot;
    },
    setSimViewState: setExternalViewState,
    setSimRunning: setExternalRunning,
    setSimTick: setExternalFrameCallback,
    acquireNavigation: request => navigation.acquire(request),
    getNavigationState: () => navigation.state(),
    onNavigationChange: listener => navigation.subscribe(listener),
    captureNavigationSnapshot,
    restoreNavigationSnapshot(snapshot, lease) {
      const restored = restoreNavigationSnapshot(snapshot, lease);
      // The view was replaced: gestures under way no longer act about their points.
      if (restored) navigationAnchors?.retire();
      return restored;
    },
    placeNavigationCamera,
    glideNavigationCamera,
    getCameraHandling(): CameraHandling {
      const decay = settings.get("camera.inertiaDecay");
      return { ...(cameraController?.getLimits() ?? cameraLimits()), glideKeepPerFrame: typeof decay === "number" ? decay : DEFAULT_INERTIA_DECAY_PER_FRAME };
    },
    getPresentationView: () => navigation.current()?.getPresentationView() ?? null,
    setPresentedWorldVisible(visible: boolean): void {
      if (disposed) return;
      presentedWorldVisible = visible;
      syncMapSuspension();
      applyPresentedMask(navigation.current()?.getPresentationView() ?? null);
      scheduler.requestRender();
    },
    syncPresentedCamera(): boolean {
      if (disposed) return false;
      const lease = navigation.current();
      const view = lease?.getPresentationView() ?? null;
      if (!lease || !view) return false;
      return placeNavigationCamera(lease, view, { render: false });
    },
    navigationAnchors: globeNavigationAnchors,
    setMapClickPicker(picker) {
      if (disposed || mapClickPicker === picker) return;
      const previous = mapClickPicker;
      mapClickPicker = picker;
      if (previous?.armed()) previous.cancel();
    },
    groundAtClient(client) {
      if (disposed) return null;
      const found = navigationAnchors?.groundAt(client);
      if (!found) return null;
      const place = ecefToGeodetic(found.point.x, found.point.y, found.point.z);
      if (!Number.isFinite(place.latRad) || !Number.isFinite(place.lonRad)) return null;
      return { latDeg: place.latRad * RAD_TO_DEG, lonDeg: place.lonRad * RAD_TO_DEG };
    },
    showEarthAreas,
    setNavigationIntentHandler(lease, handler) {
      if (navigation.current() !== lease || lease.released) return () => {};
      const entry = { lease, handler };
      intentHandler = entry;
      return () => { if (intentHandler === entry) intentHandler = null; };
    },
    applyNavigationIntents(frame) {
      const entry = intentHandler;
      if (entry && navigation.current() === entry.lease) entry.handler(frame);
    },
    getDeviceGeneration: options.lifecycle.getDeviceGeneration,
    onDeviceLost(listener) { if (disposed) return () => undefined; return authority.own(options.lifecycle.onDeviceLost(listener)); },
    onDeviceRestored(listener) { if (disposed) return () => undefined; return authority.own(options.lifecycle.onDeviceRestored(listener)); },
    motion: options.lifecycle.motion,
    frameProfile,
    sky: { getEnvironment: sky.getEnvironment,
      subscribe(listener) { if (disposed) return () => undefined; return authority.own(sky.subscribe(listener)); },
      setGroundLights(lights) { if (!disposed) sky.setGroundLights(lights); },
      setGroundLightReceiver(receiver) { if (!disposed) sky.setGroundLightReceiver(receiver); },
      setFog(fog) { if (!disposed) sky.setFog(fog); },
      setClouds(clouds) { if (!disposed) sky.setClouds(clouds); },
      setPrecipitation(precip) { if (!disposed) sky.setPrecipitation(precip); } },
    getTerrainMeshStats: () => rasterTilesRuntime?.getTerrainMeshStats?.() ?? null,
    getTerrainHeightStats: () => rasterTilesRuntime?.getTerrainHeightStats?.() ?? null,
    destroy() {
      if (disposed) return; disposed = true;
      if (worldRoot) options.lifecycle.motion?.setStaticWorldRoot(null);
      try { mapClickPicker?.cancel(); } catch (error) { retirementErrors.push(error); }
      mapClickPicker = null;
      try { authority.dispose(); } catch (error) { retirementErrors.push(error); throw error; }
    },
    async whenSettled() {
      const current = [tilesRuntime?.whenSettled(), rasterTilesRuntime?.whenSettled()];
      const results = await Promise.allSettled(current);
      while (mapDrains.size) await Promise.allSettled([...mapDrains]);
      const failures = [...retirementErrors, ...results.flatMap(result => result.status === "rejected" ? [result.reason] : [])];
      if (failures.length) throw new AggregateError(failures, "Globe native retirement failed.");
    },
  };
  } catch (error) {
    disposed = true;
    const failures: unknown[] = [error];
    try { authority.dispose(); } catch (cleanup) { failures.push(cleanup); }
    throw new NativeMapStartupError(failures, "Globe setup and cleanup failed.", async () => {
      const results = await Promise.allSettled([...(error instanceof NativeMapStartupError ? [error.whenSettled()] : []), ...mapDrains]);
      while (mapDrains.size) await Promise.allSettled([...mapDrains]);
      const errors = [...retirementErrors, ...results.flatMap(result => result.status === "rejected" ? [result.reason] : [])];
      if (errors.length) throw new AggregateError(errors, "Globe startup retirement failed.");
    });
  }
}
