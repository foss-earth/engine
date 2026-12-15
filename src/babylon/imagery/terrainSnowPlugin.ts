/**
 * Opt-in snow on the ground for 2D basemaps (`StandardMaterial`) and Google
 * Photorealistic 3D Tiles (`PBRBaseMaterial`), from a host's 5 × 5 grid of
 * snow depths and ground elevations around the aircraft.
 *
 * Each grid point gets a snow line of its own: below the point and the grid's
 * snow line where it has snow, further below the deeper the snow; above both
 * where it has none. A fragment whitens where the ground under it rises above
 * the line interpolated there and is no steeper than about 50°. So a peak
 * beside a bare valley point still carries snow, and on flat ground the edge
 * follows the depths. Where cover thins, a tileable noise breaks it into
 * patches.
 *
 * Heights are compared as given: Google's tiles are at ellipsoid height and
 * the grid's elevations above sea level, a difference of at most about 100 m
 * that the 150 m fade at the line covers.
 *
 * Off costs nothing. The plugin joins a scene's terrain materials only when
 * snow is first turned on, as Babylon cannot remove a plugin; off, it has no
 * define, no texture and no per-frame work. On, it adds no member to the
 * materials' uniform buffers: its values are the same for every tile, so each
 * shader holds them once and they are written once per shader when they
 * change, not once per tile.
 */
import {
  Constants,
  MaterialDefines,
  MaterialPluginBase,
  RawTexture,
  ShaderLanguage,
  Texture,
  type AbstractEngine,
  type Material,
  type Scene,
  type SubMesh,
  type UniformBuffer,
} from "@babylonjs/core";
import { DEG_TO_RAD, WGS84_A, WGS84_E2, geodeticToEcef } from "../../camera/cameraMath.js";
import { isMaterialOfClass } from "./terrainLightPlugin.js";

const PLUGIN_NAME = "TerrainSnow";
/** After the ocean (250), whose water mask it reads; before raster overlays (260), hillshade (275) and terrain light (300). */
const PRIORITY = 255;

/** Points along each side of the grid. */
export const TERRAIN_SNOW_GRID_SIZE = 5;
const POINTS = TERRAIN_SNOW_GRID_SIZE * TERRAIN_SNOW_GRID_SIZE;
/** Depth at which a point's snow reaches its full distance below it. */
const FULL_DEPTH_CM = 10;
/** How far below a snowy point, or the snow line, its snow reaches at full depth. With 1 cm it reaches nowhere, and half the ground at the point's height is covered. */
const SNOW_REACH_METERS = 300;
/** How far above a bare point, or the snow line, its own line stands. */
const BARE_MARGIN_METERS = 150;
/** For points without a known elevation when no point has one: the edge then follows the depths alone. */
const DEPTH_ONLY_METERS = 10_000;
/** Cover fades in over this height either side of the line. */
const FADE_METERS = 150;
/** The cosine of the slope below which ground is bare (about 53°), and above which cover is full (about 46°). */
const FLAT_MIN = 0.6;
const FLAT_FULL = 0.7;
/**
 * The noise's coarser tile size, rounded so that each grid cell holds a whole
 * number of tiles: the pattern moves little as the grid does. A second read,
 * across the other axis and 2n + 1 tiles to the first's n, shares no repeat
 * with it short of a whole cell, so neither reads as a grid from the air.
 */
const NOISE_TILE_METERS = 7000;
const NOISE_SIZE = 256;
const NOISE_SEED = 20_261_207;
/** Effects whose uniforms are remembered; past this the memory is cleared, for effects come and go as shaders change. */
const MAX_WRITTEN_EFFECTS = 16;

const UNIFORMS = ["terrainSnowAnchor", "terrainSnowEast", "terrainSnowNorth", "terrainSnowUp", "terrainSnowLine"] as const;

/** A host's grid, as `@foss-earth/weather` gives it. */
export interface TerrainSnowGrid {
  readonly centreLatDeg: number;
  readonly centreLonDeg: number;
  readonly spacingLatDeg: number;
  readonly spacingLonDeg: number;
  /** 25 depths in centimetres, row-major from the south-west. 1 cm or more counts as snow. */
  readonly depthCm: ArrayLike<number>;
  /** 25 ground elevations in metres, in the same order. */
  readonly elevationsMeters: ArrayLike<number>;
  /** Halfway between the highest bare point and the lowest snowy one; null when all or none have snow. */
  readonly snowLineMeters: number | null;
}

/** Each grid point's snow line, encoded for the shader's 5 × 5 texture. */
export interface TerrainSnowLines {
  /** Row-major from the south-west, 0–255 over `rangeMeters` above `baseMeters`. */
  readonly encoded: Uint8Array;
  readonly baseMeters: number;
  readonly rangeMeters: number;
  /** False when no point has snow: the shader then draws none. */
  readonly anySnow: boolean;
}

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

/** Each point's own snow line: see the file's comment. */
export function terrainSnowLines(grid: TerrainSnowGrid): TerrainSnowLines {
  let anySnow = false;
  let elevationSum = 0;
  let elevationCount = 0;
  for (let i = 0; i < POINTS; i++) {
    if (Number(grid.depthCm[i]) >= 1) anySnow = true;
    const elevation = Number(grid.elevationsMeters[i]);
    if (Number.isFinite(elevation)) {
      elevationSum += elevation;
      elevationCount += 1;
    }
  }
  const snowLine = grid.snowLineMeters !== null && Number.isFinite(grid.snowLineMeters) ? grid.snowLineMeters : null;
  const fallbackElevation = snowLine ?? (elevationCount > 0 ? elevationSum / elevationCount : Number.NaN);
  const lines = new Float64Array(POINTS);
  let low = Number.POSITIVE_INFINITY;
  let high = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < POINTS; i++) {
    const depth = Number(grid.depthCm[i]);
    const snowy = depth >= 1;
    const raw = Number(grid.elevationsMeters[i]);
    const elevation = Number.isFinite(raw) ? raw : fallbackElevation;
    let line: number;
    if (!Number.isFinite(elevation)) {
      line = snowy ? -DEPTH_ONLY_METERS : DEPTH_ONLY_METERS;
    } else if (snowy) {
      const reach = SNOW_REACH_METERS * clamp01((depth - 1) / (FULL_DEPTH_CM - 1));
      line = (snowLine === null ? elevation : Math.min(elevation, snowLine)) - reach;
    } else {
      line = (snowLine === null ? elevation : Math.max(elevation, snowLine)) + BARE_MARGIN_METERS;
    }
    lines[i] = line;
    if (line < low) low = line;
    if (line > high) high = line;
  }
  const range = Math.max(1, high - low);
  const encoded = new Uint8Array(POINTS);
  for (let i = 0; i < POINTS; i++) encoded[i] = Math.round(((lines[i]! - low) / range) * 255);
  return { encoded, baseMeters: low, rangeMeters: range, anySnow };
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * Tileable fractal noise, its values spread evenly over 0–255: each level
 * doubles the last, interpolated with wrap-around, and adds half as much new
 * detail. `size` is a power of two of at least 4.
 */
export function terrainSnowNoise(size = NOISE_SIZE, seed = NOISE_SEED): Uint8Array {
  const random = mulberry32(seed);
  let n = 4;
  let field = new Float32Array(n * n);
  for (let i = 0; i < field.length; i++) field[i] = random() - 0.5;
  let amplitude = 1;
  while (n < size) {
    const m = n * 2;
    const next = new Float32Array(m * m);
    amplitude *= 0.5;
    for (let y = 0; y < m; y++) {
      // Each fine texel's centre in the coarse grid: a quarter texel either side of a coarse centre.
      const sy = y * 0.5 - 0.25;
      const y0 = Math.floor(sy);
      const fy = sy - y0;
      const row0 = ((y0 + n) % n) * n;
      const row1 = ((y0 + 1 + n) % n) * n;
      for (let x = 0; x < m; x++) {
        const sx = x * 0.5 - 0.25;
        const x0 = Math.floor(sx);
        const fx = sx - x0;
        const c0 = (x0 + n) % n;
        const c1 = (x0 + 1 + n) % n;
        const top = field[row0 + c0]! + (field[row0 + c1]! - field[row0 + c0]!) * fx;
        const bottom = field[row1 + c0]! + (field[row1 + c1]! - field[row1 + c0]!) * fx;
        next[y * m + x] = top + (bottom - top) * fy + amplitude * (random() - 0.5);
      }
    }
    field = next;
    n = m;
  }
  // Even spread: each value's rank, by a fine histogram rather than a sort.
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < field.length; i++) {
    const value = field[i]!;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  const bins = 4096;
  const scale = (bins - 1) / Math.max(max - min, 1e-9);
  const counts = new Uint32Array(bins);
  for (let i = 0; i < field.length; i++) counts[Math.round((field[i]! - min) * scale)]! += 1;
  const byBin = new Uint8Array(bins);
  let below = 0;
  for (let bin = 0; bin < bins; bin++) {
    const count = counts[bin]!;
    byBin[bin] = Math.min(255, Math.floor(((below + count / 2) / field.length) * 256));
    below += count;
  }
  const out = new Uint8Array(field.length);
  for (let i = 0; i < field.length; i++) out[i] = byBin[Math.round((field[i]! - min) * scale)]!;
  return out;
}

/** The grid's frame in ECEF, at height 0 under its centre. */
interface SnowFrame {
  readonly anchor: readonly [number, number, number];
  readonly east: readonly [number, number, number];
  readonly north: readonly [number, number, number];
  readonly up: readonly [number, number, number];
  /** One over the grid's width and height in metres: texture coordinates per metre. */
  readonly eastScale: number;
  readonly northScale: number;
  /** Noise tiles across the grid. */
  readonly noiseU: number;
  readonly noiseV: number;
  /** 1 / (2R): the drop of the ground below the tangent plane per square metre of distance. */
  readonly halfInverseRadius: number;
}

function snowFrame(grid: TerrainSnowGrid): SnowFrame | null {
  const { centreLatDeg, centreLonDeg, spacingLatDeg, spacingLonDeg } = grid;
  if (![centreLatDeg, centreLonDeg, spacingLatDeg, spacingLonDeg].every(Number.isFinite)
    || spacingLatDeg <= 0 || spacingLonDeg <= 0 || Math.abs(centreLatDeg) > 90
    || grid.depthCm.length < POINTS || grid.elevationsMeters.length < POINTS) return null;
  const lat = centreLatDeg * DEG_TO_RAD;
  const lon = centreLonDeg * DEG_TO_RAD;
  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  const sinLon = Math.sin(lon);
  const cosLon = Math.cos(lon);
  const w = Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
  const primeVertical = WGS84_A / w;
  const meridian = (WGS84_A * (1 - WGS84_E2)) / (w * w * w);
  // A cell's sides in metres; near the poles a cell's width would vanish.
  const cellWidth = Math.max(1000, spacingLonDeg * DEG_TO_RAD * primeVertical * cosLat);
  const cellHeight = spacingLatDeg * DEG_TO_RAD * meridian;
  const anchor = geodeticToEcef(lat, lon, 0);
  return {
    anchor: [anchor.x, anchor.y, anchor.z],
    east: [-sinLon, cosLon, 0],
    north: [-sinLat * cosLon, -sinLat * sinLon, cosLat],
    up: [cosLat * cosLon, cosLat * sinLon, sinLat],
    eastScale: 1 / (TERRAIN_SNOW_GRID_SIZE * cellWidth),
    northScale: 1 / (TERRAIN_SNOW_GRID_SIZE * cellHeight),
    noiseU: TERRAIN_SNOW_GRID_SIZE * Math.max(1, Math.round(cellWidth / NOISE_TILE_METERS)),
    noiseV: TERRAIN_SNOW_GRID_SIZE * Math.max(1, Math.round(cellHeight / NOISE_TILE_METERS)),
    halfInverseRadius: 1 / (2 * Math.sqrt(meridian * primeVertical)),
  };
}

interface SceneSnow {
  enabled: boolean;
  /** Set at the first enable: from then on every noted material carries the plugin. */
  joined: boolean;
  readonly materials: Set<Material>;
  /** Whether the engine takes one-channel textures. */
  compact: boolean;
  lines: RawTexture | null;
  noise: RawTexture | null;
  grid: TerrainSnowGrid | null;
  frame: SnowFrame | null;
  encoded: Uint8Array;
  /** East, north, up and line, four each, in the scene's coordinates; the line's range is −1 without snow. */
  readonly values: Float64Array;
  /** The anchor in the scene's coordinates, and the drop below the tangent plane per square scene unit. */
  readonly anchor: Float64Array;
  curvature: number;
  /** The world matrix the values were placed with. */
  readonly world: Float64Array;
  /** Bumped when a uniform's value changes; each shader is written once per stamp. */
  stamp: number;
  eyeX: number;
  eyeY: number;
  eyeZ: number;
  readonly written: Map<object, number>;
}

const SCENES = new WeakMap<Scene, SceneSnow>();
/** Terrain materials snow may join once it is first turned on. */
const NOTED = new WeakSet<Material>();
const IDENTITY = Object.freeze([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function sceneSnow(scene: Scene | null | undefined): SceneSnow | null {
  if (!scene || typeof scene !== "object") return null;
  let state = SCENES.get(scene);
  if (!state) {
    const values = new Float64Array(16);
    values[13] = -1;
    state = {
      enabled: false, joined: false, materials: new Set(), compact: true, lines: null, noise: null, grid: null, frame: null,
      encoded: new Uint8Array(POINTS), values, anchor: new Float64Array(3), curvature: 0, world: Float64Array.from(IDENTITY),
      stamp: 0, eyeX: 0, eyeY: 0, eyeZ: 0, written: new Map(),
    };
    SCENES.set(scene, state);
  }
  return state;
}

const glslFloat = (value: number): string => (Number.isInteger(value) ? `${value}.0` : `${value}`);

// The uniforms are declared here: Babylon adds a plugin's own declarations only to its shaders without uniform buffers.
const GLSL_DEFINITIONS = `#ifdef TERRAIN_SNOW
${UNIFORMS.map(name => `uniform vec4 ${name};`).join("\n")}
uniform sampler2D terrainSnowLines;
uniform sampler2D terrainSnowNoise;
float terrainSnowCover(vec3 positionW, vec3 normalW) {
  if (terrainSnowLine.y < 0.0) return 0.0;
  vec3 snowOffset = positionW - terrainSnowAnchor.xyz;
  vec2 snowUv = vec2(dot(snowOffset, terrainSnowEast.xyz), dot(snowOffset, terrainSnowNorth.xyz)) + 0.5;
  vec2 snowTiles = vec2(terrainSnowEast.w, terrainSnowNorth.w);
  vec2 snowNoiseUv = snowUv * snowTiles;
  vec2 snowFineUv = snowUv.yx * (2.0 * snowTiles.yx + 5.0);
#ifdef WEBGL2
  vec2 snowNoiseDx = dFdx(snowNoiseUv);
  vec2 snowNoiseDy = dFdy(snowNoiseUv);
  vec2 snowFineDx = dFdx(snowFineUv);
  vec2 snowFineDy = dFdy(snowFineUv);
#endif
  float snowFlatness = abs(dot(normalW, terrainSnowUp.xyz));
  if (snowFlatness < ${glslFloat(FLAT_MIN)}) return 0.0;
  float snowHeight = terrainSnowUp.w * dot(snowOffset, terrainSnowUp.xyz) + terrainSnowAnchor.w * dot(snowOffset, snowOffset);
  float snowLineHere = terrainSnowLine.x + terrainSnowLine.y * texture2D(terrainSnowLines, snowUv).r;
  float snowAmount = smoothstep(-${glslFloat(FADE_METERS)}, ${glslFloat(FADE_METERS)}, snowHeight - snowLineHere)
    * smoothstep(${glslFloat(FLAT_MIN)}, ${glslFloat(FLAT_FULL)}, snowFlatness);
  if (snowAmount <= 0.0) return 0.0;
  if (snowAmount >= 1.0) return 1.0;
#ifdef WEBGL2
  float snowNoise = 0.6 * textureGrad(terrainSnowNoise, snowNoiseUv, snowNoiseDx, snowNoiseDy).r
    + 0.4 * textureGrad(terrainSnowNoise, snowFineUv, snowFineDx, snowFineDy).r;
#else
  float snowNoise = 0.6 * texture2D(terrainSnowNoise, snowNoiseUv).r + 0.4 * texture2D(terrainSnowNoise, snowFineUv).r;
#endif
  float snowThreshold = 0.05 + 0.8 * snowNoise;
  return smoothstep(snowThreshold - 0.05, snowThreshold + 0.15, snowAmount);
}
#endif`;

// Derivatives first, while every fragment of a quad is still here: the noise is sampled with them after the early returns.
const WGSL_DEFINITIONS = `#ifdef TERRAIN_SNOW
${UNIFORMS.map(name => `uniform ${name}: vec4f;`).join("\n")}
var terrainSnowLinesSampler: sampler;
var terrainSnowLines: texture_2d<f32>;
var terrainSnowNoiseSampler: sampler;
var terrainSnowNoise: texture_2d<f32>;
fn terrainSnowCover(positionW: vec3f, normalW: vec3f) -> f32 {
  if (uniforms.terrainSnowLine.y < 0.0) { return 0.0; }
  let snowOffset = positionW - uniforms.terrainSnowAnchor.xyz;
  let snowUv = vec2f(dot(snowOffset, uniforms.terrainSnowEast.xyz), dot(snowOffset, uniforms.terrainSnowNorth.xyz)) + 0.5;
  let snowTiles = vec2f(uniforms.terrainSnowEast.w, uniforms.terrainSnowNorth.w);
  let snowNoiseUv = snowUv * snowTiles;
  let snowFineUv = snowUv.yx * (2.0 * snowTiles.yx + 5.0);
  let snowNoiseDx = dpdx(snowNoiseUv);
  let snowNoiseDy = dpdy(snowNoiseUv);
  let snowFineDx = dpdx(snowFineUv);
  let snowFineDy = dpdy(snowFineUv);
  let snowFlatness = abs(dot(normalW, uniforms.terrainSnowUp.xyz));
  if (snowFlatness < ${glslFloat(FLAT_MIN)}) { return 0.0; }
  let snowHeight = uniforms.terrainSnowUp.w * dot(snowOffset, uniforms.terrainSnowUp.xyz) + uniforms.terrainSnowAnchor.w * dot(snowOffset, snowOffset);
  let snowLineHere = uniforms.terrainSnowLine.x + uniforms.terrainSnowLine.y * textureSampleLevel(terrainSnowLines, terrainSnowLinesSampler, snowUv, 0.0).r;
  let snowAmount = smoothstep(-${glslFloat(FADE_METERS)}, ${glslFloat(FADE_METERS)}, snowHeight - snowLineHere)
    * smoothstep(${glslFloat(FLAT_MIN)}, ${glslFloat(FLAT_FULL)}, snowFlatness);
  if (snowAmount <= 0.0) { return 0.0; }
  if (snowAmount >= 1.0) { return 1.0; }
  let snowNoise = 0.6 * textureSampleGrad(terrainSnowNoise, terrainSnowNoiseSampler, snowNoiseUv, snowNoiseDx, snowNoiseDy).r
    + 0.4 * textureSampleGrad(terrainSnowNoise, terrainSnowNoiseSampler, snowFineUv, snowFineDx, snowFineDy).r;
  let snowThreshold = 0.05 + 0.8 * snowNoise;
  return smoothstep(snowThreshold - 0.05, snowThreshold + 0.15, snowAmount);
}
#endif`;

// The white follows the ground's own brightness, so the shading in Google's imagery stays under the snow.
const GLSL_LINEAR = `#if defined(TERRAIN_SNOW) && !defined(TERRAIN_OCEAN)
float terrainSnowAmount = terrainSnowCover(vPositionW, normalW);
#ifdef TERRAIN_OCEAN_MASK
terrainSnowAmount *= 1.0 - terrainOceanMaskFactor;
#endif
if (terrainSnowAmount > 0.0) {
  float terrainSnowLuma = dot(surfaceAlbedo, vec3(0.2126, 0.7152, 0.0722));
  surfaceAlbedo = mix(surfaceAlbedo, vec3(0.9 * clamp(0.2 + 6.0 * terrainSnowLuma, 0.0, 1.0)), terrainSnowAmount);
}
#endif`;

const WGSL_LINEAR = `#if defined(TERRAIN_SNOW) && !defined(TERRAIN_OCEAN)
var terrainSnowAmount = terrainSnowCover(fragmentInputs.vPositionW, normalW);
#ifdef TERRAIN_OCEAN_MASK
terrainSnowAmount = terrainSnowAmount * (1.0 - terrainOceanMaskFactor);
#endif
if (terrainSnowAmount > 0.0) {
  let terrainSnowLuma = dot(surfaceAlbedo, vec3f(0.2126, 0.7152, 0.0722));
  surfaceAlbedo = mix(surfaceAlbedo, vec3f(0.9 * clamp(0.2 + 6.0 * terrainSnowLuma, 0.0, 1.0)), terrainSnowAmount);
}
#endif`;

// The basemap's colours are display-encoded: squared to compare brightness, the white's square root to mix.
const GLSL_DISPLAY = `#if defined(TERRAIN_SNOW) && !defined(TERRAIN_OCEAN)
float terrainSnowAmount = terrainSnowCover(vPositionW, normalW);
#ifdef TERRAIN_OCEAN_MASK
terrainSnowAmount *= 1.0 - terrainOceanMaskFactor;
#endif
if (terrainSnowAmount > 0.0) {
  float terrainSnowLuma = dot(baseColor.rgb * baseColor.rgb, vec3(0.2126, 0.7152, 0.0722));
  float terrainSnowWhite = sqrt(0.9 * clamp(0.2 + 6.0 * terrainSnowLuma, 0.0, 1.0));
  baseColor.rgb = mix(baseColor.rgb, vec3(terrainSnowWhite), terrainSnowAmount);
}
#endif`;

const WGSL_DISPLAY = `#if defined(TERRAIN_SNOW) && !defined(TERRAIN_OCEAN)
var terrainSnowAmount = terrainSnowCover(fragmentInputs.vPositionW, normalW);
#ifdef TERRAIN_OCEAN_MASK
terrainSnowAmount = terrainSnowAmount * (1.0 - terrainOceanMaskFactor);
#endif
if (terrainSnowAmount > 0.0) {
  let terrainSnowLuma = dot(baseColor.rgb * baseColor.rgb, vec3f(0.2126, 0.7152, 0.0722));
  let terrainSnowWhite = sqrt(0.9 * clamp(0.2 + 6.0 * terrainSnowLuma, 0.0, 1.0));
  baseColor = vec4f(mix(baseColor.rgb, vec3f(terrainSnowWhite), terrainSnowAmount), baseColor.a);
}
#endif`;

class TerrainSnowDefines extends MaterialDefines {
  TERRAIN_SNOW = false;
}

/**
 * Dual GLSL + WGSL snow cover plugin (priority 255: after the ocean, before
 * raster overlays, hillshade and terrain light). Attached only through
 * `noteTerrainSnowMaterial` once snow has been turned on in the scene.
 */
export class TerrainSnowMaterialPlugin extends MaterialPluginBase {
  private readonly state: SceneSnow | null;

  constructor(material: Material) {
    super(material, PLUGIN_NAME, PRIORITY, new TerrainSnowDefines(), true, true);
    this.state = sceneSnow(material.getScene?.());
    this.state?.materials.add(material);
  }

  private get linearColour(): boolean {
    return isMaterialOfClass(this._material, "PBRBaseMaterial");
  }

  override isCompatible(shaderLanguage: ShaderLanguage): boolean {
    return shaderLanguage === ShaderLanguage.GLSL || shaderLanguage === ShaderLanguage.WGSL;
  }

  override prepareDefines(defines: TerrainSnowDefines): void {
    // Defines made before the plugin joined do not list this name. Turning
    // snow on replaces them (`refreshDefines`); this covers a mesh that was
    // out of the scene then.
    const known = Object.prototype.hasOwnProperty.call(defines, "TERRAIN_SNOW");
    defines.TERRAIN_SNOW = Boolean(this.state?.enabled);
    if (!known) defines.rebuild();
  }

  override getSamplers(samplers: string[]): void {
    samplers.push("terrainSnowLines", "terrainSnowNoise");
  }

  override getUniforms() {
    // The shader's own uniforms, not members of the material's buffer: they are the same for every tile.
    return { externalUniforms: [...UNIFORMS] };
  }

  override bindForSubMesh(_uniformBuffer: UniformBuffer, scene: Scene, _engine: AbstractEngine, subMesh: SubMesh): void {
    const state = this.state;
    if (!state?.enabled) return;
    const { lines, noise } = state;
    const effect = subMesh.effect;
    if (!lines || !noise || !effect) return;
    const eye = scene.floatingOriginOffset;
    if (eye.x !== state.eyeX || eye.y !== state.eyeY || eye.z !== state.eyeZ) {
      state.eyeX = eye.x;
      state.eyeY = eye.y;
      state.eyeZ = eye.z;
      state.stamp += 1;
    }
    // Per compiled program, which a restored graphics context replaces.
    const program = effect.getPipelineContext() ?? effect;
    if (state.written.get(program) !== state.stamp) {
      const v = state.values;
      effect.setFloat4("terrainSnowAnchor", state.anchor[0]! - eye.x, state.anchor[1]! - eye.y, state.anchor[2]! - eye.z, state.curvature);
      effect.setFloat4("terrainSnowEast", v[0]!, v[1]!, v[2]!, v[3]!);
      effect.setFloat4("terrainSnowNorth", v[4]!, v[5]!, v[6]!, v[7]!);
      effect.setFloat4("terrainSnowUp", v[8]!, v[9]!, v[10]!, v[11]!);
      effect.setFloat4("terrainSnowLine", v[12]!, v[13]!, v[14]!, v[15]!);
      if (state.written.size >= MAX_WRITTEN_EFFECTS) state.written.clear();
      state.written.set(program, state.stamp);
    }
    effect.setTexture("terrainSnowLines", lines);
    effect.setTexture("terrainSnowNoise", noise);
  }

  override getCustomCode(shaderType: string, shaderLanguage: ShaderLanguage = ShaderLanguage.GLSL): { [pointName: string]: string } | null {
    if (shaderType !== "fragment") return null;
    const wgsl = shaderLanguage === ShaderLanguage.WGSL;
    const definitions = wgsl ? WGSL_DEFINITIONS : GLSL_DEFINITIONS;
    if (this.linearColour) {
      return { CUSTOM_FRAGMENT_DEFINITIONS: definitions, CUSTOM_FRAGMENT_BEFORE_LIGHTS: wgsl ? WGSL_LINEAR : GLSL_LINEAR };
    }
    return { CUSTOM_FRAGMENT_DEFINITIONS: definitions, CUSTOM_FRAGMENT_UPDATE_DIFFUSE: wgsl ? WGSL_DISPLAY : GLSL_DISPLAY };
  }

  override dispose(forceDisposeTextures?: boolean): void {
    this.state?.materials.delete(this._material);
    super.dispose(forceDisposeTextures);
  }

  override getClassName(): string {
    return "TerrainSnowMaterialPlugin";
  }
}

function attach(material: Material): void {
  if (material.pluginManager?.getPlugin(PLUGIN_NAME)) return;
  // For a material in use, Babylon would drop its drawn shaders (a walk of
  // every mesh in the scene per material, and the terrain blank until the new
  // shader compiles) and rebuild its uniform buffer. The plugin adds nothing
  // to that buffer, so both are kept. Left unmarked as built, the material
  // collects the plugin's sampler and uniform names at its next readiness
  // check, which keeps the existing buffer.
  material._uniformBufferLayoutBuilt = false;
  new TerrainSnowMaterialPlugin(material);
}

/**
 * Has every submesh drawn with a snow material prepare its shader again, in
 * one walk of the scene's meshes: Babylon's own mark walks them all for each
 * material. Defines made before the plugin joined are dropped, so they are
 * made again as a new tile's are and the two share one shader.
 */
function refreshDefines(scene: Scene, materials: ReadonlySet<Material>): void {
  if (materials.size === 0 || scene.blockMaterialDirtyMechanism) return;
  for (const mesh of scene.meshes) {
    const subMeshes = mesh.subMeshes;
    if (!subMeshes) continue;
    for (const subMesh of subMeshes) {
      const material = subMesh.getMaterial();
      if (!material || !materials.has(material) || material.blockDirtyMechanism) continue;
      for (const wrapper of subMesh._drawWrappers) {
        const defines = wrapper?.defines;
        if (!defines || typeof defines === "string" || wrapper.materialContext !== material._materialContext) continue;
        if (Object.prototype.hasOwnProperty.call(defines, "TERRAIN_SNOW")) defines.markAllAsDirty();
        else wrapper.defines = null;
      }
    }
  }
  // A frozen material skips its readiness check until told.
  for (const material of materials) if (material.isFrozen) material.markDirty();
  scene.resetCachedMaterial();
}

function expand(data: Uint8Array, compact: boolean): Uint8Array {
  if (compact) return data;
  const rgba = new Uint8Array(data.length * 4);
  for (let i = 0; i < data.length; i++) rgba.fill(data[i]!, i * 4, i * 4 + 4);
  return rgba;
}

function createTextures(scene: Scene, state: SceneSnow): void {
  const engine = scene.getEngine() as unknown as { isWebGPU?: boolean; webGLVersion?: number };
  state.compact = Boolean(engine.isWebGPU) || (engine.webGLVersion ?? 2) >= 2;
  const format = state.compact ? Constants.TEXTUREFORMAT_RED : Constants.TEXTUREFORMAT_RGBA;
  const lines = new RawTexture(expand(state.encoded, state.compact), TERRAIN_SNOW_GRID_SIZE, TERRAIN_SNOW_GRID_SIZE, format, scene,
    false, false, Texture.BILINEAR_SAMPLINGMODE, Constants.TEXTURETYPE_UNSIGNED_BYTE);
  lines.name = "terrain-snow-lines";
  lines.wrapU = Texture.CLAMP_ADDRESSMODE;
  lines.wrapV = Texture.CLAMP_ADDRESSMODE;
  const noise = new RawTexture(expand(terrainSnowNoise(), state.compact), NOISE_SIZE, NOISE_SIZE, format, scene,
    true, false, Texture.TRILINEAR_SAMPLINGMODE, Constants.TEXTURETYPE_UNSIGNED_BYTE);
  noise.name = "terrain-snow-noise";
  noise.wrapU = Texture.WRAP_ADDRESSMODE;
  noise.wrapV = Texture.WRAP_ADDRESSMODE;
  state.lines = lines;
  state.noise = noise;
}

/** Places the grid's frame in the scene through the world matrix (rows of three: ECEF axes in scene units, then the translation). */
function place(state: SceneSnow, m: ArrayLike<number>): void {
  const frame = state.frame;
  const v = state.values;
  if (!frame) {
    v.fill(0);
    v[13] = -1;
    state.stamp += 1;
    return;
  }
  const a = m[0]!, b = m[1]!, c = m[2]!, d = m[4]!, e = m[5]!, f = m[6]!, g = m[8]!, h = m[9]!, i = m[10]!;
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  const inv = Math.abs(det) > 1e-300 && Number.isFinite(det) ? 1 / det : 0;
  // The inverse of the world's 3×3: a direction's dot product with a scene
  // offset through it equals the direction's with the ECEF offset.
  const n00 = (e * i - f * h) * inv, n01 = (c * h - b * i) * inv, n02 = (b * f - c * e) * inv;
  const n10 = (f * g - d * i) * inv, n11 = (a * i - c * g) * inv, n12 = (c * d - a * f) * inv;
  const n20 = (d * h - e * g) * inv, n21 = (b * g - a * h) * inv, n22 = (a * e - b * d) * inv;
  const toScene = (vector: readonly [number, number, number], scale: number, offset: number): void => {
    v[offset] = (n00 * vector[0] + n01 * vector[1] + n02 * vector[2]) * scale;
    v[offset + 1] = (n10 * vector[0] + n11 * vector[1] + n12 * vector[2]) * scale;
    v[offset + 2] = (n20 * vector[0] + n21 * vector[1] + n22 * vector[2]) * scale;
  };
  toScene(frame.east, frame.eastScale, 0);
  v[3] = frame.noiseU;
  toScene(frame.north, frame.northScale, 4);
  v[7] = frame.noiseV;
  toScene(frame.up, 1, 8);
  // The up direction unit length for the slope, its length the metres per scene unit along it.
  const upLength = Math.hypot(v[8]!, v[9]!, v[10]!);
  if (upLength > 0) {
    v[8]! /= upLength;
    v[9]! /= upLength;
    v[10]! /= upLength;
  }
  v[11] = upLength;
  // Square metres per square scene unit, for a world matrix that scales evenly.
  const squared = (n00 * n00 + n01 * n01 + n02 * n02 + n10 * n10 + n11 * n11 + n12 * n12 + n20 * n20 + n21 * n21 + n22 * n22) / 3;
  state.curvature = squared * frame.halfInverseRadius;
  const [x, y, z] = frame.anchor;
  state.anchor[0] = x * a + y * d + z * g + m[12]!;
  state.anchor[1] = x * b + y * e + z * h + m[13]!;
  state.anchor[2] = x * c + y * f + z * i + m[14]!;
  state.stamp += 1;
}

/**
 * Notes a terrain material that snow may join: at once if snow has been on in
 * its scene, otherwise when it is first turned on. Until then the material
 * carries nothing of it.
 */
export function noteTerrainSnowMaterial(material: Material): void {
  const scene = typeof material.getScene === "function" ? material.getScene() : null;
  if (!scene) return;
  if (SCENES.get(scene)?.joined) attach(material);
  else NOTED.add(material);
}

/**
 * Turns snow on or off and gives it the grid to draw, or null while there is
 * none. Turning it on or off changes the terrain's shaders; a new grid changes
 * only a 5 × 5 texture and the shaders' uniforms. Returns whether anything
 * changed.
 */
export function setTerrainSnow(scene: Scene, enabled: boolean, grid: TerrainSnowGrid | null): boolean {
  const existing = SCENES.get(scene);
  if (!enabled) {
    if (!existing?.enabled) return false;
    existing.enabled = false;
    existing.lines?.dispose();
    existing.noise?.dispose();
    existing.lines = null;
    existing.noise = null;
    existing.grid = null;
    existing.frame = null;
    existing.written.clear();
    place(existing, existing.world);
    refreshDefines(scene, existing.materials);
    return true;
  }
  const state = existing ?? sceneSnow(scene);
  if (!state) return false;
  let changed = false;
  if (!state.enabled) {
    state.enabled = true;
    if (!state.joined) {
      state.joined = true;
      for (const material of scene.materials) {
        if (!NOTED.has(material)) continue;
        NOTED.delete(material);
        attach(material);
      }
    }
    createTextures(scene, state);
    refreshDefines(scene, state.materials);
    changed = true;
  }
  if (grid !== state.grid) {
    state.grid = grid;
    const frame = grid ? snowFrame(grid) : null;
    const lines = frame && grid ? terrainSnowLines(grid) : null;
    state.frame = lines?.anySnow ? frame : null;
    if (lines && state.frame) {
      if (!state.encoded.every((value, index) => value === lines.encoded[index])) {
        state.encoded = lines.encoded;
        state.lines?.update(expand(lines.encoded, state.compact));
      }
      state.values[12] = lines.baseMeters;
      state.values[13] = lines.rangeMeters;
    }
    place(state, state.world);
    changed = true;
  }
  return changed;
}

/**
 * Follows the world matrix, `null` for none, that places ECEF in the scene.
 * A host that moves the world calls this each frame after moving it, while
 * snow is on; it does nothing when the matrix has not changed.
 */
export function updateTerrainSnowView(scene: Scene, world: { readonly m: ArrayLike<number> } | null): void {
  const state = SCENES.get(scene);
  if (!state?.enabled || !state.frame) return;
  const m = world?.m ?? IDENTITY;
  const cached = state.world;
  let same = true;
  for (let i = 0; i < 16; i++) {
    if (m[i] !== cached[i]) {
      same = false;
      break;
    }
  }
  if (same) return;
  for (let i = 0; i < 16; i++) cached[i] = m[i]!;
  place(state, cached);
}

export function isTerrainSnowEnabled(scene: Scene): boolean {
  return Boolean(SCENES.get(scene)?.enabled);
}
