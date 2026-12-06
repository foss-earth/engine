import {
  MaterialDefines,
  MaterialPluginBase,
  ShaderLanguage,
  type Material,
  type Scene,
  type UniformBuffer,
} from "@babylonjs/core";
import { WGS84_E2 } from "../../camera/cameraMath.js";
import { WEB_MERCATOR_MAX_LAT_DEG } from "../../terrain/imagery/imageryGeometry.js";
import {
  COASTLINE_DETAIL_FADE_TEXELS,
  COASTLINE_SDF_TEXTURE_SIZE,
} from "../../terrain/coastline/coastlineStore.js";
import { COASTLINE_SDF_MAX_TEXELS } from "../../terrain/coastline/coastlineSdf.js";
import { DEFAULT_OCEAN_COLOR } from "../../terrain/ocean.js";
import type { OceanCoastlineShaderState } from "./coastlineTexture.js";
import { DISPLAY_GAMMA, isMaterialOfClass } from "./terrainLightPlugin.js";

/** Display-encoded open-ocean RGB matched to Google Photorealistic 3D Tiles offshore water. */
export const GOOGLE_OCEAN_COLOR: readonly [number, number, number] = Object.freeze([0.06, 0.14, 0.26]);

/** Shading mode for a terrain patch or 3D Tile material. */
export type OceanSurfaceMode = "land" | "coastal" | "ocean";

const PLUGIN_NAME = "OceanSurface";

class OceanSurfaceDefines extends MaterialDefines {
  TERRAIN_OCEAN = false;
  TERRAIN_OCEAN_MASK = false;
  TERRAIN_OCEAN_FLAT = false;
}

interface SceneOceanCoastline {
  state: OceanCoastlineShaderState | null;
  readonly plugins: Set<OceanSurfaceMaterialPlugin>;
}

const SCENE_COASTLINES = new WeakMap<Scene, SceneOceanCoastline>();

function sceneCoastline(scene: Scene | null | undefined): SceneOceanCoastline | null {
  if (!scene || typeof scene !== "object") return null;
  let entry = SCENE_COASTLINES.get(scene);
  if (!entry) {
    entry = { state: null, plugins: new Set() };
    SCENE_COASTLINES.set(scene, entry);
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

function sameCoastlineState(a: OceanCoastlineShaderState | null, b: OceanCoastlineShaderState | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.globalTexture === b.globalTexture
    && a.detailTexture === b.detailTexture
    && a.detailDepthTexture === b.detailDepthTexture
    && a.hasBathymetry === b.hasBathymetry
    && Boolean(a.flatMode) === Boolean(b.flatMode)
    && Object.is(a.detailMetersPerTexel, b.detailMetersPerTexel)
    && Object.is(a.globalMetersPerTexel, b.globalMetersPerTexel)
    && Object.is(a.bufferMeters, b.bufferMeters)
    && Object.is(a.waterClarityMeters, b.waterClarityMeters)
    && Object.is(a.minFetchDepthMeters, b.minFetchDepthMeters)
    && sameVec3(a.earthCenter, b.earthCenter)
    && sameVec3(a.axisX, b.axisX)
    && sameVec3(a.axisY, b.axisY)
    && sameVec3(a.axisZ, b.axisZ)
    && sameVec4(a.detailWindow, b.detailWindow)
  );
}

/**
 * Publishes the active GPU coastline SDF & bathymetry state for all
 * `OceanSurfaceMaterialPlugin` instances in `scene`. Passing `null` disables
 * per-pixel coastal masking. Returns whether the state changed.
 */
export function setOceanCoastlineState(scene: Scene, state: OceanCoastlineShaderState | null): boolean {
  const entry = sceneCoastline(scene);
  if (!entry) return false;
  const previous = entry.state;
  const availabilityChanged = (previous !== null) !== (state !== null);
  const flatChanged = Boolean(previous?.flatMode) !== Boolean(state?.flatMode);
  const definesChanged = availabilityChanged || flatChanged;
  const changed = definesChanged || !sameCoastlineState(previous, state);
  entry.state = state;
  if (!changed) return false;

  if (definesChanged) {
    const needsDynamicCamera = Boolean(state && !state.flatMode);
    for (const plugin of entry.plugins) {
      if (plugin.getMode() === "coastal") {
        if (needsDynamicCamera) plugin.ensureUnfrozenForCamera();
        plugin.markDefinesDirty();
      }
    }
  } else {
    let hasCoastal = false;
    for (const plugin of entry.plugins) {
      if (plugin.getMode() === "coastal") {
        hasCoastal = true;
        plugin.markUniformsDirty();
      }
    }
    if (hasCoastal) scene.resetCachedMaterial?.();
  }
  return true;
}

/** Reads the active GPU coastline SDF state published on `scene`, if any. */
export function getOceanCoastlineState(scene: Scene): OceanCoastlineShaderState | null {
  return sceneCoastline(scene)?.state ?? null;
}

const float = (value: number): string => (Number.isInteger(value) ? `${value}.0` : `${value}`);

const COAST = {
  oneMinusE2: float(1 - WGS84_E2),
  maxLat: float((WEB_MERCATOR_MAX_LAT_DEG * Math.PI) / 180),
  twoPi: float(2 * Math.PI),
  quarterPi: float(Math.PI / 4),
  sdfRange: float(COASTLINE_SDF_MAX_TEXELS * 2),
  fadeTexels: float(COASTLINE_DETAIL_FADE_TEXELS),
  gamma: float(DISPLAY_GAMMA),
  invGamma: float(1 / DISPLAY_GAMMA),
};

const UNIFORM_NAMES = [
  "oceanColor",
  "oceanEarthCenter",
  "oceanAxisX",
  "oceanAxisY",
  "oceanAxisZ",
  "oceanDetailWindow",
  "oceanCameraPos",
  "oceanWaterParams",
] as const;

function glslMaskDefinitions(hasDerivatives: boolean): string {
  const aaExpr = hasDerivatives
    ? "clamp(0.75 * fwidth(distMeters), minAa, maxAa)"
    : "max(minAa, 0.45 * activeMPerTexel)";
  return `#ifdef TERRAIN_OCEAN_MASK
uniform sampler2D oceanGlobalSdf;
uniform sampler2D oceanDetailSdf;
uniform sampler2D oceanDetailDepth;
float oceanDecodeDepth(float c) {
  float d0 = c * 0.5;
  float d1 = 90.0 + (c - 180.0) * 5.0;
  float d2 = 390.0 + (c - 240.0) * 200.0;
  return c >= 254.5 ? 4000.0 : (c <= 180.0 ? d0 : (c <= 240.0 ? d1 : d2));
}
vec4 oceanWaterBlend(vec3 positionW) {
  vec3 p = positionW - oceanEarthCenter.xyz;
  float ex = dot(p, oceanAxisX.xyz);
  float ey = dot(p, oceanAxisY.xyz);
  float ez = dot(p, oceanAxisZ.xyz);
  float rxy = length(vec2(ex, ey));
  float lat = clamp(atan(ez, ${COAST.oneMinusE2} * max(rxy, 1e-6)), -${COAST.maxLat}, ${COAST.maxLat});
  float lon = rxy > 1e-6 ? atan(ey, ex) : 0.0;
  float u = lon / ${COAST.twoPi} + 0.5;
  float v = 0.5 - log(tan(${COAST.quarterPi} + 0.5 * lat)) / ${COAST.twoPi};
  float cosLat = max(0.05, cos(lat));
  float gSample = texture2D(oceanGlobalSdf, vec2(u, v)).r;
  float gDist = (gSample - 0.5) * ${COAST.sdfRange} * oceanEarthCenter.w * cosLat;
  float winTiles = oceanDetailWindow.w;
  float detailWeight = 0.0;
  float distMeters = gDist;
  vec2 clampedDUv = vec2(0.0);
  if (winTiles > 0.5) {
    vec2 tileCoord = vec2(u, v) * oceanDetailWindow.z;
    vec2 offset = tileCoord - oceanDetailWindow.xy;
    offset.x -= oceanDetailWindow.z * floor(offset.x / max(oceanDetailWindow.z, 1.0));
    vec2 dUv = offset / winTiles;
    float edgeDist = min(min(dUv.x, 1.0 - dUv.x), min(dUv.y, 1.0 - dUv.y));
    if (edgeDist > 0.0) {
      clampedDUv = clamp(dUv, 0.0, 1.0);
      float dSample = texture2D(oceanDetailSdf, clampedDUv).r;
      float dDist = (dSample - 0.5) * ${COAST.sdfRange} * oceanAxisX.w * cosLat;
      float fade = ${COAST.fadeTexels} / max(oceanAxisZ.w, 1.0);
      detailWeight = smoothstep(0.0, fade, edgeDist);
      distMeters = mix(gDist, dDist, detailWeight);
    }
  }
  float activeMPerTexel = mix(oceanEarthCenter.w, oceanAxisX.w, detailWeight) * cosLat;
  float bufferMeters = oceanAxisY.w;
  float minAa = max(0.5, min(8.0, 0.35 * activeMPerTexel));
  float maxAa = max(minAa, 0.65 * activeMPerTexel);
  float upperHalf = ${aaExpr};
  if (distMeters <= -upperHalf) {
    return vec4(1.0, 1.0, 1.0, 0.0);
  }
  float lowerHalf = max(upperHalf, min(bufferMeters * 0.35, maxAa));
  float bufCut = smoothstep(bufferMeters - lowerHalf, bufferMeters + upperHalf, distMeters);
  float bathyAvail = 0.0;
  float bathyDepth = 0.0;
  if (oceanWaterParams.x > 0.5 && detailWeight > 0.0) {
    vec2 bathyTex = texture2D(oceanDetailDepth, clampedDUv).rg;
    bathyAvail = detailWeight * bathyTex.g;
    if (bathyAvail > 1e-4) {
      float bathyCode = clamp(bathyTex.r / max(bathyTex.g, 1e-4), 0.0, 1.0) * 255.0;
      bathyDepth = oceanDecodeDepth(bathyCode);
    }
  }
  float minFetchDepth = oceanWaterParams.y;
  float safeMinDepth = max(minFetchDepth, 1.0);
  float depthKeep = bathyAvail * step(0.5, minFetchDepth) * (1.0 - smoothstep(safeMinDepth * 0.75, safeMinDepth, bathyDepth));
  float keepEnv = max(1.0 - bufCut, depthKeep);
  if (keepEnv <= 1e-4) {
    return vec4(0.0, 0.0, 0.0, 1.0);
  }
  float shoreMask = smoothstep(-upperHalf, upperHalf, distMeters);
#ifdef TERRAIN_OCEAN_FLAT
  float distBlend = bufferMeters > 1.0 ? smoothstep(0.0, bufferMeters, max(0.0, distMeters)) : bufCut;
  float depthBlend = smoothstep(0.0, safeMinDepth, bathyDepth);
  float rawBlend = mix(distBlend, depthBlend, bathyAvail * step(0.5, minFetchDepth));
  float flatMask = clamp(max(shoreMask * rawBlend, 1.0 - keepEnv), 0.0, 1.0);
  float flatKeep = 1.0 - flatMask;
  return vec4(flatKeep, flatKeep, flatKeep, flatMask);
#else
  float clarity = oceanCameraPos.w;
  if (clarity <= 0.01) {
    return vec4(keepEnv, keepEnv, keepEnv, 1.0 - keepEnv);
  }
  float shelfSlope = max(clarity * 3.0, 60.0) / max(bufferMeters, 1500.0);
  float estDepth = max(0.0, distMeters) * shelfSlope;
  float depthM = mix(estDepth, bathyDepth, bathyAvail);
  vec3 surfN = p / max(length(p), 1e-6);
  vec3 toCam = oceanCameraPos.xyz - positionW;
  vec3 viewV = toCam / max(length(toCam), 1e-6);
  float cosTheta = clamp(dot(surfN, viewV), 0.15, 1.0);
  float pathLen = depthM * (1.0 + 1.0 / cosTheta);
  vec3 sigma = vec3(3.6, 1.15, 0.55) / max(clarity, 1.0);
  vec3 trans = exp(-sigma * pathLen);
  float f1 = 1.0 - cosTheta;
  float f2 = f1 * f1;
  float fresnel = 0.02 + 0.98 * (f2 * f2 * f1);
  trans *= (1.0 - fresnel * 0.65);
  trans *= keepEnv;
  vec3 finalTrans = mix(vec3(1.0), trans, shoreMask);
  float maskFactor = clamp(shoreMask * (1.0 - finalTrans.b), 0.0, 1.0);
  return vec4(finalTrans, maskFactor);
#endif
}
#endif`;
}

const WGSL_MASK_DEFINITIONS = `#ifdef TERRAIN_OCEAN_MASK
var oceanGlobalSdfSampler: sampler;
var oceanGlobalSdf: texture_2d<f32>;
var oceanDetailSdfSampler: sampler;
var oceanDetailSdf: texture_2d<f32>;
var oceanDetailDepthSampler: sampler;
var oceanDetailDepth: texture_2d<f32>;
fn oceanDecodeDepth(c: f32) -> f32 {
  let d0 = c * 0.5;
  let d1 = 90.0 + (c - 180.0) * 5.0;
  let d2 = 390.0 + (c - 240.0) * 200.0;
  return select(select(select(d2, 4000.0, c >= 254.5), d1, c <= 240.0), d0, c <= 180.0);
}
fn oceanWaterBlend(positionW: vec3f) -> vec4f {
  let p = positionW - uniforms.oceanEarthCenter.xyz;
  let ex = dot(p, uniforms.oceanAxisX.xyz);
  let ey = dot(p, uniforms.oceanAxisY.xyz);
  let ez = dot(p, uniforms.oceanAxisZ.xyz);
  let rxy = length(vec2f(ex, ey));
  let lat = clamp(atan2(ez, ${COAST.oneMinusE2} * max(rxy, 1e-6)), -${COAST.maxLat}, ${COAST.maxLat});
  let lon = select(0.0, atan2(ey, ex), rxy > 1e-6);
  let u = lon / ${COAST.twoPi} + 0.5;
  let v = 0.5 - log(tan(${COAST.quarterPi} + 0.5 * lat)) / ${COAST.twoPi};
  let cosLat = max(0.05, cos(lat));
  let gSample = textureSampleLevel(oceanGlobalSdf, oceanGlobalSdfSampler, vec2f(u, v), 0.0).r;
  let gDist = (gSample - 0.5) * ${COAST.sdfRange} * uniforms.oceanEarthCenter.w * cosLat;
  let win = uniforms.oceanDetailWindow;
  var detailWeight = 0.0;
  var distMeters = gDist;
  var clampedDUv = vec2f(0.0);
  if (win.w > 0.5) {
    let tileCoord = vec2f(u, v) * win.z;
    var offset = tileCoord - win.xy;
    offset.x = offset.x - win.z * floor(offset.x / max(win.z, 1.0));
    let dUv = offset / win.w;
    let edgeDist = min(min(dUv.x, 1.0 - dUv.x), min(dUv.y, 1.0 - dUv.y));
    if (edgeDist > 0.0) {
      clampedDUv = clamp(dUv, vec2f(0.0), vec2f(1.0));
      let dSample = textureSampleLevel(oceanDetailSdf, oceanDetailSdfSampler, clampedDUv, 0.0).r;
      let dDist = (dSample - 0.5) * ${COAST.sdfRange} * uniforms.oceanAxisX.w * cosLat;
      let fade = ${COAST.fadeTexels} / max(uniforms.oceanAxisZ.w, 1.0);
      detailWeight = smoothstep(0.0, fade, edgeDist);
      distMeters = mix(gDist, dDist, detailWeight);
    }
  }
  let activeMPerTexel = mix(uniforms.oceanEarthCenter.w, uniforms.oceanAxisX.w, detailWeight) * cosLat;
  let bufferMeters = uniforms.oceanAxisY.w;
  let minAa = max(0.5, min(8.0, 0.35 * activeMPerTexel));
  let maxAa = max(minAa, 0.65 * activeMPerTexel);
  let upperHalf = clamp(0.75 * fwidth(distMeters), minAa, maxAa);
  if (distMeters <= -upperHalf) {
    return vec4f(1.0, 1.0, 1.0, 0.0);
  }
  let lowerHalf = max(upperHalf, min(bufferMeters * 0.35, maxAa));
  let bufCut = smoothstep(bufferMeters - lowerHalf, bufferMeters + upperHalf, distMeters);
  var bathyAvail = 0.0;
  var bathyDepth = 0.0;
  if (uniforms.oceanWaterParams.x > 0.5 && detailWeight > 0.0) {
    let bathyTex = textureSampleLevel(oceanDetailDepth, oceanDetailDepthSampler, clampedDUv, 0.0).rg;
    bathyAvail = detailWeight * bathyTex.g;
    if (bathyAvail > 1e-4) {
      let bathyCode = clamp(bathyTex.r / max(bathyTex.g, 1e-4), 0.0, 1.0) * 255.0;
      bathyDepth = oceanDecodeDepth(bathyCode);
    }
  }
  let minFetchDepth = uniforms.oceanWaterParams.y;
  let safeMinDepth = max(minFetchDepth, 1.0);
  let depthKeep = bathyAvail * step(0.5, minFetchDepth) * (1.0 - smoothstep(safeMinDepth * 0.75, safeMinDepth, bathyDepth));
  let keepEnv = max(1.0 - bufCut, depthKeep);
  if (keepEnv <= 1e-4) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let shoreMask = smoothstep(-upperHalf, upperHalf, distMeters);
#ifdef TERRAIN_OCEAN_FLAT
  let distBlend = select(bufCut, smoothstep(0.0, bufferMeters, max(0.0, distMeters)), bufferMeters > 1.0);
  let depthBlend = smoothstep(0.0, safeMinDepth, bathyDepth);
  let rawBlend = mix(distBlend, depthBlend, bathyAvail * step(0.5, minFetchDepth));
  let flatMask = clamp(max(shoreMask * rawBlend, 1.0 - keepEnv), 0.0, 1.0);
  let flatKeep = 1.0 - flatMask;
  return vec4f(flatKeep, flatKeep, flatKeep, flatMask);
#else
  let clarity = uniforms.oceanCameraPos.w;
  if (clarity <= 0.01) {
    return vec4f(keepEnv, keepEnv, keepEnv, 1.0 - keepEnv);
  }
  let shelfSlope = max(clarity * 3.0, 60.0) / max(bufferMeters, 1500.0);
  let estDepth = max(0.0, distMeters) * shelfSlope;
  let depthM = mix(estDepth, bathyDepth, bathyAvail);
  let surfN = p / max(length(p), 1e-6);
  let toCam = uniforms.oceanCameraPos.xyz - positionW;
  let viewV = toCam / max(length(toCam), 1e-6);
  let cosTheta = clamp(dot(surfN, viewV), 0.15, 1.0);
  let pathLen = depthM * (1.0 + 1.0 / cosTheta);
  let sigma = vec3f(3.6, 1.15, 0.55) / max(clarity, 1.0);
  var trans = exp(-sigma * pathLen);
  let f1 = 1.0 - cosTheta;
  let f2 = f1 * f1;
  let fresnel = 0.02 + 0.98 * (f2 * f2 * f1);
  trans = trans * (1.0 - fresnel * 0.65);
  trans = trans * keepEnv;
  let finalTrans = mix(vec3f(1.0), trans, shoreMask);
  let maskFactor = clamp(shoreMask * (1.0 - finalTrans.b), 0.0, 1.0);
  return vec4f(finalTrans, maskFactor);
#endif
}
#endif`;

/**
 * Replaces or coastline-masks a terrain patch's or 3D Tile's diffuse base colour
 * with the procedural ocean colour (and Beer–Lambert RGB underwater haze along
 * coastlines and shallow shelves, or lightweight flat depth-blended ocean when
 * `TERRAIN_OCEAN_FLAT` is active) before `TerrainLightMaterialPlugin` (priority 300)
 * runs. Supports both `StandardMaterial` (2D raster basemaps, display-encoded
 * `baseColor`) and unlit `PBRBaseMaterial` (Google 3D Tiles `KHR_materials_unlit`
 * glTF meshes, linear `surfaceAlbedo`):
 *  - `"land"`: all defines `false` (shader completely unchanged).
 *  - `"ocean"`: `TERRAIN_OCEAN = true` (zero SDF lookups, uniform ocean colour).
 *  - `"coastal"`: `TERRAIN_OCEAN_MASK = true` (smooth per-pixel SDF + bathymetry
 *    water haze or flat depth blend, exporting `terrainOceanMaskFactor` so
 *    `TerrainLightMaterialPlugin` attenuates night lights over coastal water).
 */
export class OceanSurfaceMaterialPlugin extends MaterialPluginBase {
  private mode: OceanSurfaceMode = "land";
  private color: [number, number, number] = [
    DEFAULT_OCEAN_COLOR[0],
    DEFAULT_OCEAN_COLOR[1],
    DEFAULT_OCEAN_COLOR[2],
  ];
  private readonly sceneState: SceneOceanCoastline | null;

  constructor(material: Material) {
    // After ImageryAtlas (200) and before TerrainLight (300).
    super(material, PLUGIN_NAME, 250, new OceanSurfaceDefines(), true, true);
    this.sceneState = sceneCoastline(material.getScene?.());
    this.sceneState?.plugins.add(this);
  }

  /**
   * Read from `this._material` via getter (not a field), because `super()` calls
   * `getCustomCode` before subclass field initializers execute.
   */
  private get linearColour(): boolean {
    return isMaterialOfClass(this._material, "PBRBaseMaterial");
  }

  override isCompatible(shaderLanguage: ShaderLanguage): boolean {
    return shaderLanguage === ShaderLanguage.GLSL || shaderLanguage === ShaderLanguage.WGSL;
  }

  /** @internal Unfreezes frozen coastal materials when dynamic camera-dependent water haze is active. */
  ensureUnfrozenForCamera(): void {
    const mat = this._material as Material & { isFrozen?: boolean; unfreeze?: () => void };
    if (mat.isFrozen) mat.unfreeze?.();
  }

  /** @internal Called by `setOceanCoastlineState` when coastline SDF availability or flat mode flips. */
  markDefinesDirty(): void {
    this.markAllDefinesAsDirty();
  }

  /** @internal Called by `setOceanCoastlineState` when SDF/bathymetry uniforms or textures update. */
  markUniformsDirty(): void {
    const material = this._material as Material & { isFrozen?: boolean; markDirty?: () => void };
    if (material.isFrozen) material.markDirty?.();
  }

  /**
   * Switches this patch between `"land"`, `"coastal"` (per-pixel SDF + water haze / flat blend),
   * and `"ocean"` (uniform sea-level surface), optionally updating its display-encoded
   * ocean colour. Returns whether anything affecting shading changed.
   */
  setOceanMode(mode: OceanSurfaceMode, color?: readonly [number, number, number]): boolean {
    const modeChanged = this.mode !== mode;
    let colorChanged = false;
    if (color) {
      if (
        !Object.is(this.color[0], color[0])
        || !Object.is(this.color[1], color[1])
        || !Object.is(this.color[2], color[2])
      ) {
        this.color[0] = color[0];
        this.color[1] = color[1];
        this.color[2] = color[2];
        colorChanged = true;
      }
    }
    this.mode = mode;
    // Full 3D water haze binds oceanCameraPos dynamically per draw for Fresnel
    // view-angle attenuation, so frozen coastal materials must be unfrozen.
    // Flat ocean mode (`TERRAIN_OCEAN_FLAT`) has zero camera dependence and keeps materials frozen.
    if (mode === "coastal" && !this.sceneState?.state?.flatMode) {
      this.ensureUnfrozenForCamera();
    }
    if (modeChanged) {
      this.markAllDefinesAsDirty();
    } else if (mode !== "land" && colorChanged) {
      const material = this._material as Material & { isFrozen?: boolean; markDirty?: () => void };
      material.getScene?.()?.resetCachedMaterial?.();
      if (material.isFrozen) material.markDirty?.();
    }
    return modeChanged || (mode !== "land" && colorChanged);
  }

  /**
   * Convenience wrapper switching between `"ocean"` and `"land"` shading.
   * Preserved for backward compatibility with callers and tests.
   */
  setSea(sea: boolean, color?: readonly [number, number, number]): boolean {
    return this.setOceanMode(sea ? "ocean" : "land", color);
  }

  getMode(): OceanSurfaceMode {
    return this.mode;
  }

  isSea(): boolean {
    return this.mode === "ocean";
  }

  isMasked(): boolean {
    return this.mode === "coastal";
  }

  getColor(): readonly [number, number, number] {
    return this.color;
  }

  override prepareDefines(defines: OceanSurfaceDefines): void {
    const state = this.sceneState?.state ?? null;
    const hasCoastline = Boolean(state);
    defines.TERRAIN_OCEAN = this.mode === "ocean";
    defines.TERRAIN_OCEAN_MASK = this.mode === "coastal" && hasCoastline;
    defines.TERRAIN_OCEAN_FLAT = defines.TERRAIN_OCEAN_MASK && Boolean(state?.flatMode);
  }

  override getSamplers(samplers: string[]): void {
    samplers.push("oceanGlobalSdf", "oceanDetailSdf", "oceanDetailDepth");
  }

  override getUniforms(shaderLanguage: ShaderLanguage = ShaderLanguage.GLSL) {
    const wgsl = shaderLanguage === ShaderLanguage.WGSL;
    const declare = (name: string): string =>
      wgsl ? `uniform ${name}: vec4f;` : `uniform vec4 ${name};`;
    return {
      ubo: UNIFORM_NAMES.map(name => ({ name, size: 4, type: "vec4" })),
      fragment: `#if defined(TERRAIN_OCEAN) || defined(TERRAIN_OCEAN_MASK)\n${UNIFORM_NAMES.map(declare).join("\n")}\n#endif`,
    };
  }

  override bindForSubMesh(uniformBuffer: UniformBuffer): void {
    if (this.mode === "land") return;
    if (this.linearColour) {
      uniformBuffer.updateFloat4(
        "oceanColor",
        Math.max(0, this.color[0]) ** DISPLAY_GAMMA,
        Math.max(0, this.color[1]) ** DISPLAY_GAMMA,
        Math.max(0, this.color[2]) ** DISPLAY_GAMMA,
        1,
      );
    } else {
      uniformBuffer.updateFloat4("oceanColor", this.color[0], this.color[1], this.color[2], 1);
    }
    if (this.mode !== "coastal") return;
    const state = this.sceneState?.state;
    if (!state) return;
    const scene = this._material.getScene?.();
    const eye = scene?.floatingOriginOffset;
    const ex = eye?.x ?? 0;
    const ey = eye?.y ?? 0;
    const ez = eye?.z ?? 0;

    uniformBuffer.updateFloat4(
      "oceanEarthCenter",
      state.earthCenter[0] - ex,
      state.earthCenter[1] - ey,
      state.earthCenter[2] - ez,
      state.globalMetersPerTexel,
    );
    uniformBuffer.updateFloat4(
      "oceanAxisX",
      state.axisX[0],
      state.axisX[1],
      state.axisX[2],
      state.detailMetersPerTexel,
    );
    uniformBuffer.updateFloat4(
      "oceanAxisY",
      state.axisY[0],
      state.axisY[1],
      state.axisY[2],
      state.bufferMeters,
    );
    uniformBuffer.updateFloat4(
      "oceanAxisZ",
      state.axisZ[0],
      state.axisZ[1],
      state.axisZ[2],
      COASTLINE_SDF_TEXTURE_SIZE,
    );
    uniformBuffer.updateFloat4(
      "oceanDetailWindow",
      state.detailWindow[0],
      state.detailWindow[1],
      state.detailWindow[2],
      state.detailWindow[3],
    );
    if (state.flatMode) {
      uniformBuffer.updateFloat4("oceanCameraPos", 0, 0, 0, 0);
    } else {
      const camPos = scene?.activeCamera?.globalPosition;
      const cx = (camPos?.x ?? 0) - ex;
      const cy = (camPos?.y ?? 0) - ey;
      const cz = (camPos?.z ?? 0) - ez;
      uniformBuffer.updateFloat4("oceanCameraPos", cx, cy, cz, state.waterClarityMeters);
    }
    uniformBuffer.updateFloat4(
      "oceanWaterParams",
      state.hasBathymetry ? 1 : 0,
      state.minFetchDepthMeters,
      0,
      0,
    );
    uniformBuffer.setTexture("oceanGlobalSdf", state.globalTexture);
    uniformBuffer.setTexture("oceanDetailSdf", state.detailTexture);
    uniformBuffer.setTexture("oceanDetailDepth", state.detailDepthTexture);
  }

  override getCustomCode(shaderType: string, shaderLanguage: ShaderLanguage = ShaderLanguage.GLSL): { [pointName: string]: string } | null {
    if (shaderType !== "fragment") return null;
    const wgsl = shaderLanguage === ShaderLanguage.WGSL;
    const engine = (this._material.getScene?.()?.getEngine?.() ?? {}) as { isWebGPU?: boolean; webGLVersion?: number };
    const hasDerivatives = wgsl || Boolean(engine.isWebGPU) || (engine.webGLVersion ?? 2) >= 2;
    const definitions = wgsl ? WGSL_MASK_DEFINITIONS : glslMaskDefinitions(hasDerivatives);

    if (this.linearColour) {
      return {
        CUSTOM_FRAGMENT_DEFINITIONS: definitions,
        CUSTOM_FRAGMENT_BEFORE_LIGHTS: wgsl
          ? `#ifdef TERRAIN_OCEAN
surfaceAlbedo = uniforms.oceanColor.rgb;
#elif defined(TERRAIN_OCEAN_MASK)
let terrainOceanBlend = oceanWaterBlend(fragmentInputs.vPositionW);
let terrainOceanMaskFactor = terrainOceanBlend.a;
#ifdef TERRAIN_OCEAN_FLAT
if (terrainOceanMaskFactor > 0.0) {
  surfaceAlbedo = mix(surfaceAlbedo, uniforms.oceanColor.rgb, terrainOceanMaskFactor);
}
#else
if (terrainOceanMaskFactor > 0.0) {
  surfaceAlbedo = mix(uniforms.oceanColor.rgb, surfaceAlbedo, terrainOceanBlend.rgb);
}
#endif
#endif`
          : `#ifdef TERRAIN_OCEAN
surfaceAlbedo = oceanColor.rgb;
#elif defined(TERRAIN_OCEAN_MASK)
vec4 terrainOceanBlend = oceanWaterBlend(vPositionW);
float terrainOceanMaskFactor = terrainOceanBlend.a;
#ifdef TERRAIN_OCEAN_FLAT
if (terrainOceanMaskFactor > 0.0) {
  surfaceAlbedo = mix(surfaceAlbedo, oceanColor.rgb, terrainOceanMaskFactor);
}
#else
if (terrainOceanMaskFactor > 0.0) {
  surfaceAlbedo = mix(oceanColor.rgb, surfaceAlbedo, terrainOceanBlend.rgb);
}
#endif
#endif`,
      };
    }
    return {
      CUSTOM_FRAGMENT_DEFINITIONS: definitions,
      CUSTOM_FRAGMENT_UPDATE_DIFFUSE: wgsl
        ? `#ifdef TERRAIN_OCEAN
baseColor = vec4f(uniforms.oceanColor.rgb, 1.0);
#elif defined(TERRAIN_OCEAN_MASK)
let terrainOceanBlend = oceanWaterBlend(fragmentInputs.vPositionW);
let terrainOceanMaskFactor = terrainOceanBlend.a;
#ifdef TERRAIN_OCEAN_FLAT
if (terrainOceanMaskFactor > 0.0) {
  baseColor = vec4f(mix(baseColor.rgb, uniforms.oceanColor.rgb, terrainOceanMaskFactor), baseColor.a);
}
#else
if (terrainOceanMaskFactor > 0.0) {
  if (terrainOceanBlend.b <= 0.0) {
    baseColor = vec4f(uniforms.oceanColor.rgb, baseColor.a);
  } else {
    let oceanLin = pow(max(uniforms.oceanColor.rgb, vec3f(0.0)), vec3f(${COAST.gamma}));
    let baseLin = pow(max(baseColor.rgb, vec3f(0.0)), vec3f(${COAST.gamma}));
    let blendedLin = mix(oceanLin, baseLin, terrainOceanBlend.rgb);
    baseColor = vec4f(pow(max(blendedLin, vec3f(0.0)), vec3f(${COAST.invGamma})), baseColor.a);
  }
}
#endif
#endif`
        : `#ifdef TERRAIN_OCEAN
baseColor = vec4(oceanColor.rgb, 1.0);
#elif defined(TERRAIN_OCEAN_MASK)
vec4 terrainOceanBlend = oceanWaterBlend(vPositionW);
float terrainOceanMaskFactor = terrainOceanBlend.a;
#ifdef TERRAIN_OCEAN_FLAT
if (terrainOceanMaskFactor > 0.0) {
  baseColor = vec4(mix(baseColor.rgb, oceanColor.rgb, terrainOceanMaskFactor), baseColor.a);
}
#else
if (terrainOceanMaskFactor > 0.0) {
  if (terrainOceanBlend.b <= 0.0) {
    baseColor = vec4(oceanColor.rgb, baseColor.a);
  } else {
    vec3 oceanLin = pow(max(oceanColor.rgb, vec3(0.0)), vec3(${COAST.gamma}));
    vec3 baseLin = pow(max(baseColor.rgb, vec3(0.0)), vec3(${COAST.gamma}));
    vec3 blendedLin = mix(oceanLin, baseLin, terrainOceanBlend.rgb);
    baseColor = vec4(pow(max(blendedLin, vec3(0.0)), vec3(${COAST.invGamma})), baseColor.a);
  }
}
#endif
#endif`,
    };
  }

  override dispose(forceDisposeTextures?: boolean): void {
    this.sceneState?.plugins.delete(this);
    super.dispose(forceDisposeTextures);
  }

  override getClassName(): string {
    return "OceanSurfaceMaterialPlugin";
  }
}

/** Returns the existing `OceanSurfaceMaterialPlugin` on `material`, if one has been attached. */
export function getOceanSurfacePlugin(material: Material): OceanSurfaceMaterialPlugin | null {
  const existing = material.pluginManager?.getPlugin(PLUGIN_NAME);
  return existing instanceof OceanSurfaceMaterialPlugin ? existing : null;
}

/** Attaches `OceanSurfaceMaterialPlugin` once per material, returning the existing instance if already attached. */
export function attachOceanSurfacePlugin(material: Material): OceanSurfaceMaterialPlugin | null {
  if (typeof (material as Material & { getScene?: unknown }).getScene !== "function") return null;
  return getOceanSurfacePlugin(material) ?? new OceanSurfaceMaterialPlugin(material);
}
