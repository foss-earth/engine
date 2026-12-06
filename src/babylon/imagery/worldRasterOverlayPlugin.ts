/**
 * World-space Web Mercator raster overlay projection for Google Photorealistic
 * 3D Tiles (and any ECEF globe mesh without per-tile Web Mercator UVs).
 *
 * Mirrors `OceanSurfaceMaterialPlugin`'s sliding-window ECEF -> Web Mercator
 * projection: composites the active opt-in `RASTER_OVERLAY_SOURCES` layers
 * covering the camera's visible tile window into a single GPU `DynamicTexture`
 * (`invertY = false`) and samples it per-pixel from `vPositionW` in both GLSL
 * and WGSL (priority 260: after `OceanSurface` at 250, before `TerrainHillshade`
 * at 275 and `TerrainLight` at 300).
 *
 * Zero shader cost, zero GPU allocations, and zero network requests while no
 * raster overlay is active.
 */
import {
  DynamicTexture,
  MaterialDefines,
  MaterialPluginBase,
  Matrix,
  ShaderLanguage,
  Texture,
  Vector3,
  type BaseTexture,
  type Material,
  type Scene,
  type UniformBuffer,
} from "@babylonjs/core";
import { WGS84_E2 } from "../../camera/cameraMath.js";
import {
  isTileInRasterOverlayRange,
  rasterOverlayTileUrl,
  resolveRasterOverlayTile,
  type RasterOverlaySource,
  type RasterOverlayTileCoord,
} from "../../map/rasterOverlays.js";
import { EARTH_CIRCUMFERENCE_METERS } from "../../terrain/coastline/coastlineStore.js";
import { WEB_MERCATOR_MAX_LAT_DEG } from "../../terrain/imagery/imageryGeometry.js";
import { DISPLAY_GAMMA, isMaterialOfClass } from "./terrainLightPlugin.js";

const PLUGIN_NAME = "WorldRasterOverlay";
const TILE_PX = 256;
const MAX_WINDOW_TILES = 6;
const DEFAULT_MAX_IMAGES = 256;
const DEFAULT_MAX_CONCURRENT_FETCHES = 12;
const STREAMING_REDRAW_THROTTLE_MS = 60;

const DEG_TO_RAD = Math.PI / 180;
const PROJ = {
  oneMinusE2: (1 - WGS84_E2).toFixed(8),
  maxLat: (WEB_MERCATOR_MAX_LAT_DEG * DEG_TO_RAD).toFixed(7),
  twoPi: (2 * Math.PI).toFixed(7),
  quarterPi: (Math.PI / 4).toFixed(8),
  gamma: DISPLAY_GAMMA.toFixed(1),
} as const;

const UNIFORM_NAMES = [
  "worldOverlayEarthCenter",
  "worldOverlayAxisX",
  "worldOverlayAxisY",
  "worldOverlayAxisZ",
  "worldOverlayWindow",
] as const;

/** Scene-level projected raster overlay state consumed by `WorldRasterOverlayMaterialPlugin`. */
export interface WorldRasterOverlayShaderState {
  readonly earthCenter: readonly [number, number, number];
  readonly axisX: readonly [number, number, number];
  readonly axisY: readonly [number, number, number];
  readonly axisZ: readonly [number, number, number];
  /** `[x0, y0, tilesAtZoom, spanTiles]` in Web Mercator tile coordinates. */
  readonly window: readonly [number, number, number, number];
  readonly texture: BaseTexture;
  /** Monotonic revision of the composited texture contents (used for dirty checks). */
  readonly revision: number;
}

class WorldRasterOverlayDefines extends MaterialDefines {
  WORLD_RASTER_OVERLAY = false;
}

interface SceneWorldOverlay {
  state: WorldRasterOverlayShaderState | null;
  readonly plugins: Set<WorldRasterOverlayMaterialPlugin>;
}

const SCENE_WORLD_OVERLAYS = new WeakMap<Scene, SceneWorldOverlay>();

function sceneWorldOverlay(scene: Scene | null | undefined): SceneWorldOverlay | null {
  if (!scene || typeof scene !== "object") return null;
  let entry = SCENE_WORLD_OVERLAYS.get(scene);
  if (!entry) {
    entry = { state: null, plugins: new Set() };
    SCENE_WORLD_OVERLAYS.set(scene, entry);
  }
  return entry;
}

function sameVec3(a: readonly [number, number, number], b: readonly [number, number, number]): boolean {
  return Object.is(a[0], b[0]) && Object.is(a[1], b[1]) && Object.is(a[2], b[2]);
}

function sameVec4(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
): boolean {
  return Object.is(a[0], b[0]) && Object.is(a[1], b[1]) && Object.is(a[2], b[2]) && Object.is(a[3], b[3]);
}

function sameOverlayState(
  a: WorldRasterOverlayShaderState | null,
  b: WorldRasterOverlayShaderState | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.texture === b.texture
    && a.revision === b.revision
    && sameVec3(a.earthCenter, b.earthCenter)
    && sameVec3(a.axisX, b.axisX)
    && sameVec3(a.axisY, b.axisY)
    && sameVec3(a.axisZ, b.axisZ)
    && sameVec4(a.window, b.window)
  );
}

/**
 * Publishes the active projected raster overlay texture & tile window for all
 * `WorldRasterOverlayMaterialPlugin` instances in `scene`. Passing `null`
 * disables world-space raster overlay sampling with zero shader cost.
 */
export function setWorldRasterOverlayState(
  scene: Scene,
  state: WorldRasterOverlayShaderState | null,
): boolean {
  const entry = sceneWorldOverlay(scene);
  if (!entry) return false;
  const previous = entry.state;
  const definesChanged = (previous !== null) !== (state !== null);
  const changed = definesChanged || !sameOverlayState(previous, state);
  entry.state = state;
  if (!changed) return false;

  if (definesChanged) {
    for (const plugin of entry.plugins) plugin.markDefinesDirty();
  } else {
    for (const plugin of entry.plugins) plugin.markUniformsDirty();
  }
  scene.resetCachedMaterial?.();
  return true;
}

const GLSL_DEFINITIONS = `#ifdef WORLD_RASTER_OVERLAY
uniform sampler2D worldOverlayTexture;
vec4 worldRasterOverlaySample(vec3 positionW) {
  vec4 win = worldOverlayWindow;
  if (win.w <= 0.5) return vec4(0.0);
  vec3 p = positionW - worldOverlayEarthCenter.xyz;
  float ex = dot(p, worldOverlayAxisX.xyz);
  float ey = dot(p, worldOverlayAxisY.xyz);
  float ez = dot(p, worldOverlayAxisZ.xyz);
  float rxy = length(vec2(ex, ey));
  float lat = clamp(atan(ez, ${PROJ.oneMinusE2} * max(rxy, 1e-6)), -${PROJ.maxLat}, ${PROJ.maxLat});
  float lon = rxy > 1e-6 ? atan(ey, ex) : 0.0;
  float u = lon / ${PROJ.twoPi} + 0.5;
  float v = 0.5 - log(tan(${PROJ.quarterPi} + 0.5 * lat)) / ${PROJ.twoPi};
  vec2 tileCoord = vec2(u, v) * win.z;
  vec2 offset = tileCoord - win.xy;
  offset.x -= win.z * floor(offset.x / max(win.z, 1.0));
  vec2 oUv = offset / win.w;
  if (oUv.x < 0.0 || oUv.x > 1.0 || oUv.y < 0.0 || oUv.y > 1.0) return vec4(0.0);
  return texture2D(worldOverlayTexture, oUv);
}
#endif`;

const WGSL_DEFINITIONS = `#ifdef WORLD_RASTER_OVERLAY
var worldOverlayTextureSampler: sampler;
var worldOverlayTexture: texture_2d<f32>;
fn worldRasterOverlaySample(positionW: vec3f) -> vec4f {
  let win = uniforms.worldOverlayWindow;
  if (win.w <= 0.5) { return vec4f(0.0); }
  let p = positionW - uniforms.worldOverlayEarthCenter.xyz;
  let ex = dot(p, uniforms.worldOverlayAxisX.xyz);
  let ey = dot(p, uniforms.worldOverlayAxisY.xyz);
  let ez = dot(p, uniforms.worldOverlayAxisZ.xyz);
  let rxy = length(vec2f(ex, ey));
  let lat = clamp(atan2(ez, ${PROJ.oneMinusE2} * max(rxy, 1e-6)), -${PROJ.maxLat}, ${PROJ.maxLat});
  let lon = select(0.0, atan2(ey, ex), rxy > 1e-6);
  let u = lon / ${PROJ.twoPi} + 0.5;
  let v = 0.5 - log(tan(${PROJ.quarterPi} + 0.5 * lat)) / ${PROJ.twoPi};
  let tileCoord = vec2f(u, v) * win.z;
  var offset = tileCoord - win.xy;
  offset.x = offset.x - win.z * floor(offset.x / max(win.z, 1.0));
  let oUv = offset / win.w;
  if (oUv.x < 0.0 || oUv.x > 1.0 || oUv.y < 0.0 || oUv.y > 1.0) { return vec4f(0.0); }
  return textureSampleLevel(worldOverlayTexture, worldOverlayTextureSampler, oUv, 0.0);
}
#endif`;

/**
 * Dual GLSL + WGSL world-space Web Mercator raster overlay plugin (priority 260:
 * after `OceanSurface` at 250, before `TerrainHillshade` at 275 and `TerrainLight`
 * at 300). Supports both `PBRBaseMaterial` (Google 3D Tiles, linear `surfaceAlbedo`)
 * and `StandardMaterial` (display-encoded `baseColor`).
 */
export class WorldRasterOverlayMaterialPlugin extends MaterialPluginBase {
  private readonly sceneState: SceneWorldOverlay | null;

  constructor(material: Material) {
    super(material, PLUGIN_NAME, 260, new WorldRasterOverlayDefines(), true, true);
    this.sceneState = sceneWorldOverlay(material.getScene?.());
    this.sceneState?.plugins.add(this);
  }

  private get linearColour(): boolean {
    return isMaterialOfClass(this._material, "PBRBaseMaterial");
  }

  override isCompatible(shaderLanguage: ShaderLanguage): boolean {
    return shaderLanguage === ShaderLanguage.GLSL || shaderLanguage === ShaderLanguage.WGSL;
  }

  markDefinesDirty(): void {
    this.markAllDefinesAsDirty();
    const mat = this._material as Material & { isFrozen?: boolean; markDirty?: () => void };
    if (mat.isFrozen) mat.markDirty?.();
  }

  markUniformsDirty(): void {
    const mat = this._material as Material & { isFrozen?: boolean; markDirty?: () => void };
    if (mat.isFrozen) mat.markDirty?.();
  }

  override prepareDefines(defines: WorldRasterOverlayDefines): void {
    defines.WORLD_RASTER_OVERLAY = Boolean(this.sceneState?.state);
  }

  override getSamplers(samplers: string[]): void {
    samplers.push("worldOverlayTexture");
  }

  override getUniforms(shaderLanguage: ShaderLanguage = ShaderLanguage.GLSL) {
    const wgsl = shaderLanguage === ShaderLanguage.WGSL;
    const declare = (name: string): string =>
      wgsl ? `uniform ${name}: vec4f;` : `uniform vec4 ${name};`;
    return {
      ubo: UNIFORM_NAMES.map(name => ({ name, size: 4, type: "vec4" })),
      fragment: `#ifdef WORLD_RASTER_OVERLAY\n${UNIFORM_NAMES.map(declare).join("\n")}\n#endif`,
    };
  }

  override bindForSubMesh(uniformBuffer: UniformBuffer): void {
    const state = this.sceneState?.state;
    if (!state) return;
    const eye = this._material.getScene?.()?.floatingOriginOffset;
    const ex = eye?.x ?? 0;
    const ey = eye?.y ?? 0;
    const ez = eye?.z ?? 0;
    uniformBuffer.updateFloat4(
      "worldOverlayEarthCenter",
      state.earthCenter[0] - ex,
      state.earthCenter[1] - ey,
      state.earthCenter[2] - ez,
      0,
    );
    uniformBuffer.updateFloat4("worldOverlayAxisX", state.axisX[0], state.axisX[1], state.axisX[2], 0);
    uniformBuffer.updateFloat4("worldOverlayAxisY", state.axisY[0], state.axisY[1], state.axisY[2], 0);
    uniformBuffer.updateFloat4("worldOverlayAxisZ", state.axisZ[0], state.axisZ[1], state.axisZ[2], 0);
    uniformBuffer.updateFloat4(
      "worldOverlayWindow",
      state.window[0],
      state.window[1],
      state.window[2],
      state.window[3],
    );
    uniformBuffer.setTexture("worldOverlayTexture", state.texture);
  }

  override getCustomCode(
    shaderType: string,
    shaderLanguage: ShaderLanguage = ShaderLanguage.GLSL,
  ): { [pointName: string]: string } | null {
    if (shaderType !== "fragment") return null;
    const wgsl = shaderLanguage === ShaderLanguage.WGSL;
    const definitions = wgsl ? WGSL_DEFINITIONS : GLSL_DEFINITIONS;

    if (this.linearColour) {
      return {
        CUSTOM_FRAGMENT_DEFINITIONS: definitions,
        CUSTOM_FRAGMENT_BEFORE_LIGHTS: wgsl
          ? `#ifdef WORLD_RASTER_OVERLAY
let worldOverlayCol = worldRasterOverlaySample(fragmentInputs.vPositionW);
if (worldOverlayCol.a > 0.004) {
  let worldOverlayLin = pow(max(worldOverlayCol.rgb, vec3f(0.0)), vec3f(${PROJ.gamma}));
  surfaceAlbedo = mix(surfaceAlbedo, worldOverlayLin, clamp(worldOverlayCol.a, 0.0, 1.0));
}
#endif`
          : `#ifdef WORLD_RASTER_OVERLAY
vec4 worldOverlayCol = worldRasterOverlaySample(vPositionW);
if (worldOverlayCol.a > 0.004) {
  vec3 worldOverlayLin = pow(max(worldOverlayCol.rgb, vec3(0.0)), vec3(${PROJ.gamma}));
  surfaceAlbedo = mix(surfaceAlbedo, worldOverlayLin, clamp(worldOverlayCol.a, 0.0, 1.0));
}
#endif`,
      };
    }

    return {
      CUSTOM_FRAGMENT_DEFINITIONS: definitions,
      CUSTOM_FRAGMENT_UPDATE_DIFFUSE: wgsl
        ? `#ifdef WORLD_RASTER_OVERLAY
let worldOverlayCol = worldRasterOverlaySample(fragmentInputs.vPositionW);
if (worldOverlayCol.a > 0.004) {
  baseColor = vec4f(mix(baseColor.rgb, worldOverlayCol.rgb, clamp(worldOverlayCol.a, 0.0, 1.0)), baseColor.a);
}
#endif`
        : `#ifdef WORLD_RASTER_OVERLAY
vec4 worldOverlayCol = worldRasterOverlaySample(vPositionW);
if (worldOverlayCol.a > 0.004) {
  baseColor.rgb = mix(baseColor.rgb, worldOverlayCol.rgb, clamp(worldOverlayCol.a, 0.0, 1.0));
}
#endif`,
    };
  }

  override dispose(forceDisposeTextures?: boolean): void {
    this.sceneState?.plugins.delete(this);
    super.dispose(forceDisposeTextures);
  }

  override getClassName(): string {
    return "WorldRasterOverlayMaterialPlugin";
  }
}

export function getWorldRasterOverlayPlugin(material: Material): WorldRasterOverlayMaterialPlugin | null {
  const existing = material.pluginManager?.getPlugin(PLUGIN_NAME);
  return existing instanceof WorldRasterOverlayMaterialPlugin ? existing : null;
}

export function attachWorldRasterOverlayPlugin(material: Material): WorldRasterOverlayMaterialPlugin | null {
  if (typeof (material as Material & { getScene?: unknown }).getScene !== "function") return null;
  return getWorldRasterOverlayPlugin(material) ?? new WorldRasterOverlayMaterialPlugin(material);
}

// ---------------------------------------------------------------------------
// Sliding-window compositor & tile fetcher for Google 3D Tiles
// ---------------------------------------------------------------------------

export interface WorldRasterOverlayRuntimeOptions {
  onChange?: () => void;
  nowMs?: () => number;
  maxImages?: number;
  maxConcurrentFetches?: number;
}

export interface WorldRasterOverlayRuntime {
  updateView(
    latDeg: number,
    lonDeg: number,
    altMeters: number,
    activeOverlays: readonly RasterOverlaySource[],
  ): void;
  getShaderState(worldMatrix: Matrix | null): WorldRasterOverlayShaderState | null;
  getRevision(): number;
  setPaused(paused: boolean): void;
  resetGpuResources(): void;
  dispose(): void;
}

type ImageStatus = "queued" | "loading" | "ready" | "failed";

interface CachedImage {
  readonly key: string;
  readonly url: string;
  image: HTMLImageElement | null;
  status: ImageStatus;
}

interface OverlayWindowSpec {
  readonly zoom: number;
  readonly x0: number;
  readonly y0: number;
  readonly tilesAtZoom: number;
  readonly span: number;
}

const IDENTITY_CENTER: readonly [number, number, number] = Object.freeze([0, 0, 0]);
const IDENTITY_X: readonly [number, number, number] = Object.freeze([1, 0, 0]);
const IDENTITY_Y: readonly [number, number, number] = Object.freeze([0, 1, 0]);
const IDENTITY_Z: readonly [number, number, number] = Object.freeze([0, 0, 1]);

function latLonToMercatorUv(latDeg: number, lonDeg: number): { u: number; v: number } {
  const clampedLat = Math.max(-WEB_MERCATOR_MAX_LAT_DEG, Math.min(WEB_MERCATOR_MAX_LAT_DEG, latDeg));
  const latRad = clampedLat * DEG_TO_RAD;
  const u = (lonDeg + 180) / 360;
  const v = 0.5 - Math.log(Math.tan(Math.PI / 4 + 0.5 * latRad)) / (2 * Math.PI);
  return {
    u: ((u % 1) + 1) % 1,
    v: Math.max(0, Math.min(1 - 1e-9, v)),
  };
}

function chooseOverlayZoom(
  latDeg: number,
  altMeters: number,
  activeOverlays: readonly RasterOverlaySource[],
): number {
  let minZoom = 18;
  let maxZoom = 0;
  for (const ov of activeOverlays) {
    if (ov.minZoom < minZoom) minZoom = ov.minZoom;
    if (ov.maxZoom > maxZoom) maxZoom = ov.maxZoom;
  }
  const cosLat = Math.max(0.1, Math.cos(Math.max(-85, Math.min(85, latDeg)) * DEG_TO_RAD));
  // Aim for ~2.4 tiles across the camera distance so a 6x6 window covers >= 2.5x
  // the viewport width (even when pitched) at crisp screen resolution.
  const desired = Math.floor(Math.log2((EARTH_CIRCUMFERENCE_METERS * cosLat * 2.4) / Math.max(altMeters, 100)));
  return Math.max(0, Math.min(Math.min(18, Math.max(maxZoom, minZoom)), Math.max(0, desired)));
}

function wrapTileX(x: number, tilesAtZoom: number): number {
  return ((x % tilesAtZoom) + tilesAtZoom) % tilesAtZoom;
}

/**
 * Computes the sliding Web Mercator tile window for a camera focus point and
 * altitude, preserving the previous window when the focus moves by less than
 * one tile at the same zoom level.
 */
export function computeWorldOverlayWindow(
  latDeg: number,
  lonDeg: number,
  altMeters: number,
  activeOverlays: readonly RasterOverlaySource[],
  previous: OverlayWindowSpec | null = null,
): OverlayWindowSpec {
  const zoom = chooseOverlayZoom(latDeg, altMeters, activeOverlays);
  const tilesAtZoom = 2 ** zoom;
  const span = Math.min(MAX_WINDOW_TILES, tilesAtZoom);
  const { u, v } = latLonToMercatorUv(latDeg, lonDeg);
  const tx = u * tilesAtZoom;
  const ty = v * tilesAtZoom;

  if (previous && previous.zoom === zoom && previous.span === span) {
    const prevCenterX = previous.x0 + span * 0.5;
    const prevCenterY = previous.y0 + span * 0.5;
    let dx = tx - prevCenterX;
    if (dx > tilesAtZoom * 0.5) dx -= tilesAtZoom;
    if (dx < -tilesAtZoom * 0.5) dx += tilesAtZoom;
    const dy = ty - prevCenterY;
    if (Math.abs(dx) < 0.9 && Math.abs(dy) < 0.9) {
      return previous;
    }
  }

  const rawX0 = Math.floor(tx - span * 0.5);
  const x0 = wrapTileX(rawX0, tilesAtZoom);
  const y0 = Math.max(0, Math.min(tilesAtZoom - span, Math.floor(ty - span * 0.5)));
  return { zoom, x0, y0, tilesAtZoom, span };
}

export function createWorldRasterOverlayRuntime(
  scene: Scene,
  options: WorldRasterOverlayRuntimeOptions = {},
): WorldRasterOverlayRuntime {
  const maxImages = options.maxImages ?? DEFAULT_MAX_IMAGES;
  const maxConcurrentFetches = options.maxConcurrentFetches ?? DEFAULT_MAX_CONCURRENT_FETCHES;
  const nowMs = options.nowMs ?? (typeof performance !== "undefined" && typeof performance.now === "function"
    ? () => performance.now()
    : Date.now);

  const images = new Map<string, CachedImage>();
  const pendingQueue = new Set<string>();
  let pinnedKeys = new Set<string>();
  let inFlightCount = 0;

  let activeWindow: OverlayWindowSpec | null = null;
  let activeOverlaysRef: readonly RasterOverlaySource[] = [];
  let activeOverlayKey = "";

  let texture: DynamicTexture | null = null;
  let textureSpan = 0;
  let hasDrawnPixels = false;
  let textureDirty = false;
  let lastCompositeMs = -Infinity;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let revision = 0;
  let paused = false;
  let disposed = false;

  // Cached shader state for zero-allocation steady-state `getShaderState`.
  let cachedState: WorldRasterOverlayShaderState | null = null;
  let cachedRevision = -1;
  let cachedWorldNull = true;
  const cachedWorldM = new Float32Array(16);

  const unitX = new Vector3(1, 0, 0);
  const unitY = new Vector3(0, 1, 0);
  const unitZ = new Vector3(0, 0, 1);
  const tmpCenter = Vector3.Zero();
  const tmpAxisX = new Vector3(1, 0, 0);
  const tmpAxisY = new Vector3(0, 1, 0);
  const tmpAxisZ = new Vector3(0, 0, 1);

  const clearFlushTimer = (): void => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  };

  const notifyChange = (): void => {
    if (disposed) return;
    options.onChange?.();
  };

  const ensureTexture = (span: number): DynamicTexture | null => {
    const dim = span * TILE_PX;
    if (texture && textureSpan === span) return texture;
    texture?.dispose();
    texture = null;
    textureSpan = 0;
    if (typeof document === "undefined" && typeof OffscreenCanvas === "undefined") return null;
    const dt = new DynamicTexture(
      `world-raster-overlay:${span}x${span}`,
      { width: dim, height: dim },
      scene,
      false,
      Texture.BILINEAR_SAMPLINGMODE,
    );
    dt.hasAlpha = true;
    dt.wrapU = Texture.CLAMP_ADDRESSMODE;
    dt.wrapV = Texture.CLAMP_ADDRESSMODE;
    texture = dt;
    textureSpan = span;
    return dt;
  };

  const evictImages = (pinned: ReadonlySet<string>): void => {
    if (images.size <= maxImages) return;
    for (const [key, entry] of images) {
      if (images.size <= maxImages) break;
      if (pinned.has(key) || entry.status === "loading") continue;
      pendingQueue.delete(key);
      images.delete(key);
    }
  };

  const compositeNow = (): void => {
    clearFlushTimer();
    textureDirty = false;
    lastCompositeMs = nowMs();

    if (disposed || !activeWindow || activeOverlaysRef.length === 0) {
      if (hasDrawnPixels) {
        hasDrawnPixels = false;
        revision += 1;
        cachedState = null;
      }
      return;
    }

    const { zoom, x0, y0, tilesAtZoom, span } = activeWindow;
    let readyCount = 0;
    for (let dy = 0; dy < span; dy++) {
      const ty = y0 + dy;
      if (ty < 0 || ty >= tilesAtZoom) continue;
      for (let dx = 0; dx < span; dx++) {
        const tx = wrapTileX(x0 + dx, tilesAtZoom);
        const slotTile: RasterOverlayTileCoord = { z: zoom, x: tx, y: ty };
        for (const overlay of activeOverlaysRef) {
          if (!isTileInRasterOverlayRange(overlay, slotTile)) continue;
          const resolved = resolveRasterOverlayTile(overlay, slotTile);
          const key = `${overlay.id}:${resolved.tile.z}/${resolved.tile.x}/${resolved.tile.y}`;
          const entry = images.get(key);
          if (entry && entry.status === "ready" && entry.image) {
            readyCount += 1;
          }
        }
      }
    }

    if (readyCount === 0) {
      if (hasDrawnPixels) {
        hasDrawnPixels = false;
        revision += 1;
        cachedState = null;
      }
      return;
    }

    const dt = ensureTexture(span);
    if (!dt) return;
    const ctx = dt.getContext();
    const dim = span * TILE_PX;
    ctx.clearRect(0, 0, dim, dim);

    for (let dy = 0; dy < span; dy++) {
      const ty = y0 + dy;
      if (ty < 0 || ty >= tilesAtZoom) continue;
      const destY = dy * TILE_PX;
      for (let dx = 0; dx < span; dx++) {
        const tx = wrapTileX(x0 + dx, tilesAtZoom);
        const destX = dx * TILE_PX;
        const slotTile: RasterOverlayTileCoord = { z: zoom, x: tx, y: ty };
        for (const overlay of activeOverlaysRef) {
          if (!isTileInRasterOverlayRange(overlay, slotTile)) continue;
          const resolved = resolveRasterOverlayTile(overlay, slotTile);
          const key = `${overlay.id}:${resolved.tile.z}/${resolved.tile.x}/${resolved.tile.y}`;
          const entry = images.get(key);
          if (!entry || entry.status !== "ready" || !entry.image) continue;
          const nw = entry.image.naturalWidth || TILE_PX;
          const nh = entry.image.naturalHeight || TILE_PX;
          ctx.globalAlpha = overlay.opacity;
          ctx.drawImage(
            entry.image,
            resolved.uOffset * nw,
            resolved.vOffset * nh,
            resolved.uvScale * nw,
            resolved.uvScale * nh,
            destX,
            destY,
            TILE_PX,
            TILE_PX,
          );
        }
      }
    }
    ctx.globalAlpha = 1;
    dt.update(false);
    hasDrawnPixels = true;
    revision += 1;
    cachedState = null;
  };

  const scheduleComposite = (immediate = false): void => {
    if (disposed) return;
    textureDirty = true;
    const elapsed = nowMs() - lastCompositeMs;
    if (immediate || (inFlightCount === 0 && pendingQueue.size === 0) || elapsed >= STREAMING_REDRAW_THROTTLE_MS) {
      compositeNow();
      notifyChange();
      return;
    }
    if (flushTimer === null) {
      const delay = Math.max(1, Math.ceil(STREAMING_REDRAW_THROTTLE_MS - elapsed));
      flushTimer = setTimeout(() => {
        flushTimer = null;
        if (!disposed && textureDirty) {
          compositeNow();
          notifyChange();
        }
      }, delay);
    }
  };

  const pumpFetchQueue = (): void => {
    if (disposed || paused || typeof Image === "undefined") return;
    while (inFlightCount < maxConcurrentFetches && pendingQueue.size > 0) {
      let chosenKey: string | undefined;
      for (const key of pendingQueue) {
        if (pinnedKeys.has(key)) {
          chosenKey = key;
          break;
        }
        pendingQueue.delete(key);
        const stale = images.get(key);
        if (stale && stale.status === "queued") images.delete(key);
      }
      if (!chosenKey) break;
      pendingQueue.delete(chosenKey);
      const entry = images.get(chosenKey);
      if (!entry || entry.status !== "queued") continue;

      entry.status = "loading";
      inFlightCount += 1;
      const img = new Image();
      img.crossOrigin = "anonymous";
      entry.image = img;
      img.onload = () => {
        inFlightCount = Math.max(0, inFlightCount - 1);
        if (disposed || images.get(entry.key) !== entry) {
          pumpFetchQueue();
          return;
        }
        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
          entry.status = "ready";
          if (pinnedKeys.has(entry.key)) {
            scheduleComposite(false);
          }
        } else {
          entry.status = "failed";
        }
        pumpFetchQueue();
      };
      img.onerror = () => {
        inFlightCount = Math.max(0, inFlightCount - 1);
        if (images.get(entry.key) === entry) {
          entry.status = "failed";
        }
        pumpFetchQueue();
      };
      img.src = entry.url;
    }
  };

  const ensureImage = (overlay: RasterOverlaySource, resolvedTile: RasterOverlayTileCoord): CachedImage | null => {
    const key = `${overlay.id}:${resolvedTile.z}/${resolvedTile.x}/${resolvedTile.y}`;
    const existing = images.get(key);
    if (existing) {
      images.delete(key);
      images.set(key, existing);
      return existing;
    }
    if (typeof Image === "undefined") return null;
    const next: CachedImage = {
      key,
      url: rasterOverlayTileUrl(overlay, resolvedTile),
      image: null,
      status: "queued",
    };
    images.set(key, next);
    pendingQueue.add(key);
    return next;
  };

  const sameWorldMatrix = (worldMatrix: Matrix | null): boolean => {
    if (!worldMatrix) return cachedWorldNull;
    if (cachedWorldNull) return false;
    const m = worldMatrix.m;
    for (let i = 0; i < 16; i++) {
      if (m[i] !== cachedWorldM[i]) return false;
    }
    return true;
  };

  return {
    updateView(latDeg, lonDeg, altMeters, activeOverlays) {
      if (disposed) return;
      const nextOverlayKey = activeOverlays.map(o => o.id).join(",");
      if (activeOverlays.length === 0) {
        const wasActive = activeWindow !== null || hasDrawnPixels || activeOverlayKey !== "";
        activeWindow = null;
        activeOverlaysRef = [];
        activeOverlayKey = "";
        pinnedKeys = new Set();
        pendingQueue.clear();
        clearFlushTimer();
        textureDirty = false;
        if (wasActive) {
          hasDrawnPixels = false;
          revision += 1;
          cachedState = null;
        }
        return;
      }

      const overlaysChanged = nextOverlayKey !== activeOverlayKey;
      activeOverlaysRef = activeOverlays;
      activeOverlayKey = nextOverlayKey;

      const nextWindow = computeWorldOverlayWindow(
        latDeg,
        lonDeg,
        altMeters,
        activeOverlays,
        overlaysChanged ? null : activeWindow,
      );
      const windowChanged = !activeWindow
        || activeWindow.zoom !== nextWindow.zoom
        || activeWindow.x0 !== nextWindow.x0
        || activeWindow.y0 !== nextWindow.y0
        || activeWindow.span !== nextWindow.span;

      if (!windowChanged && !overlaysChanged) {
        if (!paused) pumpFetchQueue();
        return;
      }

      activeWindow = nextWindow;
      const { zoom, x0, y0, tilesAtZoom, span } = nextWindow;

      // Visit slots closest to the window center first so tiles right under the
      // camera enter the fetch queue before peripheral edge tiles.
      const slots: Array<{ dx: number; dy: number; dist2: number }> = [];
      const half = (span - 1) * 0.5;
      for (let dy = 0; dy < span; dy++) {
        for (let dx = 0; dx < span; dx++) {
          slots.push({ dx, dy, dist2: (dx - half) ** 2 + (dy - half) ** 2 });
        }
      }
      slots.sort((a, b) => a.dist2 - b.dist2);

      const nextPinned = new Set<string>();
      for (const { dx, dy } of slots) {
        const ty = y0 + dy;
        if (ty < 0 || ty >= tilesAtZoom) continue;
        const tx = wrapTileX(x0 + dx, tilesAtZoom);
        const slotTile: RasterOverlayTileCoord = { z: zoom, x: tx, y: ty };
        for (const overlay of activeOverlays) {
          if (!isTileInRasterOverlayRange(overlay, slotTile)) continue;
          const resolved = resolveRasterOverlayTile(overlay, slotTile);
          const key = `${overlay.id}:${resolved.tile.z}/${resolved.tile.x}/${resolved.tile.y}`;
          nextPinned.add(key);
          ensureImage(overlay, resolved.tile);
        }
      }
      pinnedKeys = nextPinned;
      evictImages(pinnedKeys);

      // Composite immediately using any tiles already cached so switching layers
      // or panning back feels instant, then stream missing tiles progressively.
      compositeNow();
      if (!paused) pumpFetchQueue();
    },

    getShaderState(worldMatrix) {
      if (disposed || !hasDrawnPixels || !texture || !activeWindow) return null;
      if (cachedState && cachedRevision === revision && sameWorldMatrix(worldMatrix)) {
        return cachedState;
      }

      let earthCenter: readonly [number, number, number];
      let axisX: readonly [number, number, number];
      let axisY: readonly [number, number, number];
      let axisZ: readonly [number, number, number];
      if (worldMatrix) {
        Vector3.TransformCoordinatesToRef(Vector3.ZeroReadOnly, worldMatrix, tmpCenter);
        Vector3.TransformNormalToRef(unitX, worldMatrix, tmpAxisX);
        Vector3.TransformNormalToRef(unitY, worldMatrix, tmpAxisY);
        Vector3.TransformNormalToRef(unitZ, worldMatrix, tmpAxisZ);
        tmpAxisX.normalize();
        tmpAxisY.normalize();
        tmpAxisZ.normalize();
        earthCenter = [tmpCenter.x, tmpCenter.y, tmpCenter.z];
        axisX = [tmpAxisX.x, tmpAxisX.y, tmpAxisX.z];
        axisY = [tmpAxisY.x, tmpAxisY.y, tmpAxisY.z];
        axisZ = [tmpAxisZ.x, tmpAxisZ.y, tmpAxisZ.z];
        cachedWorldNull = false;
        cachedWorldM.set(worldMatrix.m);
      } else {
        earthCenter = IDENTITY_CENTER;
        axisX = IDENTITY_X;
        axisY = IDENTITY_Y;
        axisZ = IDENTITY_Z;
        cachedWorldNull = true;
      }

      cachedState = {
        earthCenter,
        axisX,
        axisY,
        axisZ,
        window: [activeWindow.x0, activeWindow.y0, activeWindow.tilesAtZoom, activeWindow.span],
        texture,
        revision,
      };
      cachedRevision = revision;
      return cachedState;
    },

    getRevision() {
      return revision;
    },

    setPaused(nextPaused) {
      paused = nextPaused;
      if (!paused && !disposed) pumpFetchQueue();
    },

    resetGpuResources() {
      texture?.dispose();
      texture = null;
      textureSpan = 0;
      cachedState = null;
      if (hasDrawnPixels && activeWindow && activeOverlaysRef.length > 0) {
        compositeNow();
      }
    },

    dispose() {
      disposed = true;
      clearFlushTimer();
      pendingQueue.clear();
      pinnedKeys = new Set();
      images.clear();
      texture?.dispose();
      texture = null;
      textureSpan = 0;
      activeWindow = null;
      activeOverlaysRef = [];
      hasDrawnPixels = false;
      cachedState = null;
      setWorldRasterOverlayState(scene, null);
    },
  };
}
