import type { AbstractEngine } from "@babylonjs/core/Engines/abstractEngine.js";
import type { BaseTexture } from "@babylonjs/core/Materials/Textures/baseTexture.js";
import type { Material } from "@babylonjs/core/Materials/material.js";
import { MaterialDefines } from "@babylonjs/core/Materials/materialDefines.js";
import { MaterialPluginBase } from "@babylonjs/core/Materials/materialPluginBase.js";
import { ShaderLanguage } from "@babylonjs/core/Materials/shaderLanguage.js";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial.js";
import type { UniformBuffer } from "@babylonjs/core/Materials/uniformBuffer.js";
import type { SubMesh } from "@babylonjs/core/Meshes/subMesh.js";
import type { Scene } from "@babylonjs/core/scene.js";
import { WGS84_E2 } from "../../camera/cameraMath.js";


type Rgb = [number, number, number];
type Vec3 = readonly [number, number, number];
export interface TerrainLightTablePorts {
  GROUND_LIGHT_TABLE: { fromDeg: number; fineToDeg: number; fineStepDeg: number; coarseStepDeg: number; fadeDeg: number };
  GROUND_LIGHT_SAMPLES: number;
  GROUND_LIGHT_LEAST_SINE: number;
  MERCATOR_MAX_LAT_DEG: number;
  NIGHT_RADIANCE_UNITS: number;
  groundLightAt(table: Float32Array, mu: number, out?: Rgb): Rgb;
}
export interface TerrainLightingMaterialPlugin extends MaterialPluginBase {
  getUniforms(shaderLanguage?: ShaderLanguage): {
    ubo: Array<{ name: string; size: number; type: string; arraySize?: number }>;
    fragment: string;
    externalUniforms?: string[];
  };
}
export interface TerrainLightingAdapter {
  readonly MaterialPlugin: new (material: Material) => TerrainLightingMaterialPlugin;
  setTerrainLighting(scene: Scene, lighting: TerrainLighting | null): boolean;
  setTerrainNightLightMap(scene: Scene, map: TerrainNightLightMap | null): boolean;
  getTerrainNightLightMap(scene: Scene): TerrainNightLightMap | null;
  setTerrainLocalLights(scene: Scene, lights: readonly TerrainLocalLight[]): boolean;
  getTerrainLighting(scene: Scene): TerrainLighting | null;
  getTerrainLocalLights(scene: Scene): readonly TerrainLocalLight[];
  terrainLightFactor(lighting: TerrainLighting, local: readonly TerrainLocalLight[], position: Vec3, nightRadiance?: number): Rgb;
  isUnlitMaterial(material: Material): boolean;
  followTerrainLight(material: Material): boolean;
  createMaterialPlugin(material: Material): TerrainLightingMaterialPlugin;
}

export interface TerrainAerialPerspective {
  /** Phase-factored RGBA16F atlas, with distance or local solar elevation along each row. */
  lutTexture: BaseTexture;
  /** Observer position in scene coordinates before floating-origin subtraction, m. */
  eyePosition: Vec3;
  /** Live radius in the atmospheric model, separate from the radius baked into the LUT. */
  eyeRadiusMeters?: number;
  /** Unit vector radially outward from Earth centre at the observer, in scene coordinates. */
  eyeUp: Vec3;
  /** Unit vector toward the Sun in scene coordinates. */
  sunDirection: Vec3;
  /** [builtEyeRadiusMeters, builtHorizonMu, solarIlluminanceOverWhiteDivFp16, layout].
   * Layout 0 is finite, 1 is finite with denser descending samples, 2 is orbital terrain. */
  params: readonly [number, number, number, number];
}
/**
 * Haze and fog beyond the clear air the aerial perspective draws: an
 * extinction that falls off exponentially with height above the ground. A
 * pixel keeps exp(−τ) of its colour, and the rest becomes `colour`. τ is the
 * extinction integrated in closed form along the straight path from the eye,
 * with the Earth's curvature in the path's height. Where less than 1% is
 * left, the aerial perspective's march is skipped.
 */
export interface TerrainFog {
  /** The fog's colour in linear light, over white: the sky's horizon. */
  colour: Readonly<Rgb>;
  /** Observer position in scene coordinates before floating-origin subtraction, m. */
  eyePosition: Vec3;
  /** Unit vector radially outward from Earth centre at the observer, in scene coordinates. */
  eyeUp: Vec3;
  /**
   * [extinction at the ground, 1/m; 1 / scale height, 1/m; the eye's height
   * over the ground in scale heights, at least −2; 1 / (2 × the Earth's radius), 1/m].
   */
  params: readonly [number, number, number, number];
}
export interface TerrainSurfaceLighting {
  /** Unit vector in the scene towards the dominant surface light (Sun, or Moon at night). */
  directDirection: Vec3;
  /** Direct illuminance on a surface facing the light at sea level, over white, in each band. */
  directColor: Readonly<Rgb>;
  /** Diffuse sky radiance on a level surface at sea level (E_sky / π), over white, in each band. */
  skyColor: Readonly<Rgb>;
  /** Ground bounce luminance from below at sea level, over white, in each band. */
  groundColor: Readonly<Rgb>;
  /** Reciprocal of `sky.surface.albedoScale`, to convert local light factors to irradiance / π for PBR albedo. */
  localLightScale: number;
}
export interface TerrainLighting {
  perPoint: boolean;
  /** The Earth's centre in the scene's coordinates, m: a pixel's up is its direction from here. */
  centre: Vec3;
  /** Unit vectors in the scene towards the Sun and the Moon. */
  sunDirection: Vec3;
  moonDirection: Vec3;
  /** Multiplies the table for the Sun: its illuminance above the air in each band, over white, × reflectance / π. */
  sunScale: Readonly<Rgb>;
  /** The same for the Moon; zero where it is not modelled. */
  moonScale: Readonly<Rgb>;
  /** Added everywhere: the night sky's light on the ground, or, when not per point, the whole factor. */
  ambient: Readonly<Rgb>;
  /**
   * The natural logarithm of the light on level ground at sea level, the
   * body's own and the sky's, per unit of its illuminance above the air and
   * over `groundLightWeight` of its height: four floats a sample (red,
   * green, blue and one unused), at `groundLightTableElevationDeg` of each
   * index (src/sky/skyState.ts).
   */
  table: Float32Array;
  /** The night lights, read from the map `setTerrainNightLightMap` sets; none when null or absent. */
  night?: TerrainNightLighting | null;
  /** Surface-anchored lighting for lit PBR terrain materials; absent leaves lit PBR on scene lights. */
  surfaceLit?: TerrainSurfaceLighting | null;
  /** Finite-segment aerial perspective for terrain; absent or null disables distance haze. */
  aerial?: TerrainAerialPerspective | null;
  /** Haze and fog from the weather; absent or null leaves the shader without it. Its values change as uniforms. */
  fog?: TerrainFog | null;
  /** When true, applies invertible Naka-Rushton LDR encoding for the 8-bit `ldr-gpu` exposure pipeline. */
  ldrEncode?: boolean;
  /** When true (`hdr-gpu` Path 1A), preserve unclipped display-encoded HDR RGB (> 1.0) on PBR terrain materials past Babylon's `applyImageProcessing` saturate clamp. */
  hdrUnclamped?: boolean;
  /** When true (GPU exposure pipelines with boosted night lights), encode lamp luminance share in output alpha [0.6, 1.0] so the histogram recovers unboosted physical radiance. */
  encodeLampShareAlpha?: boolean;
}
export interface TerrainNightLighting {
  /** Unit vectors in the scene along the Earth's x, y and z axes, which place a pixel on the map. */
  axes: readonly [Vec3, Vec3, Vec3];
  /** Added to the factor on linear colour per nW/(cm² sr): the lamps' illuminance per unit, over white, × reflectance / π, in each band. */
  light: Readonly<Rgb>;
  /** Added to the linear colour per nW/(cm² sr): the luminance the satellite saw per unit, over white, in each band. */
  picture: Readonly<Rgb>;
  /** Radiance taken as no lamp's, nW/(cm² sr). */
  floor: number;
  /**
   * The sine of the Sun's height at or below which lamps are on, as a
   * photocell switches them where daylight has fallen to its level: each
   * place's lamps are on or off, never between. Absent, they are on everywhere.
   */
  switchSine?: number;
}
export interface TerrainNightLightMap {
  texture: BaseTexture;
  zoom: number;
  x: number;
  y: number;
  tiles: number;
}
export interface TerrainLocalLight {
  /** In the scene's coordinates, m. */
  position: Vec3;
  /** Unit vector along the beam's axis, in the scene. */
  direction: Vec3;
  /** Full intensity within the inner half-angle, none beyond the outer: their cosines. */
  cosInner: number;
  cosOuter: number;
  /** Intensity on the axis in each band, cd, over white, × reflectance / π: a factor on linear colour at one metre. */
  factor: Readonly<Rgb>;
}
export const DISPLAY_GAMMA = 2.2;
export const TERRAIN_LOCAL_LIGHTS_MAX = 4;
/**
 * Whether a material is of Babylon's class with this name, or of a class derived from it, by each class's own
 * `getClassName()`. It stands for `instanceof` with the PBR classes, which imported here would bring all of
 * Babylon's PBR material code into the page's startup, though only glTF models (3D Tiles, loaded later) use it.
 */
const materialClassCache = new WeakMap<object, Set<string>>();
export function isMaterialOfClass(material: Material, className: string): boolean {
  const proto = Object.getPrototypeOf(material) as object | null;
  if (!proto) return false;
  let names = materialClassCache.get(proto);
  if (!names) {
    names = new Set<string>();
    for (let p: unknown = proto; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
      const own = Object.getOwnPropertyDescriptor(p, "getClassName")?.value as ((this: Material) => string) | undefined;
      if (own) names.add(own.call(material));
    }
    materialClassCache.set(proto, names);
  }
  return names.has(className);
}

/** Host scope owns one scene-light registry; sky table math is injected, never imported. */
export function createTerrainLightingAdapter(ports: TerrainLightTablePorts): TerrainLightingAdapter {
  const { GROUND_LIGHT_TABLE, GROUND_LIGHT_SAMPLES, GROUND_LIGHT_LEAST_SINE, MERCATOR_MAX_LAT_DEG, NIGHT_RADIANCE_UNITS, groundLightAt } = ports;
class TerrainLightDefines extends MaterialDefines {
  TERRAIN_LIGHT = false;
  /** The Sun's and the Moon's height found at each pixel's place, rather than one factor for all. */
  TERRAIN_LIGHT_PER_POINT = false;
  /** Night lights read from a map of the radiance a satellite saw, at each pixel's place. */
  TERRAIN_NIGHT_LIGHTS = false;
  /** Lit PBR terrain material shaded by surface-anchored direct, sky and ground light instead of camera-altitude scene lights. */
  TERRAIN_LIGHT_LIT = false;
  /** Finite-segment atmospheric haze (transmittance + in-scatter) in linear light. */
  TERRAIN_AERIAL_PERSPECTIVE = false;
  /** Weather haze and fog in linear light, after the aerial perspective. */
  TERRAIN_FOG = false;
  /** Invertible Naka-Rushton LDR encoding for the 8-bit `ldr-gpu` exposure pipeline. */
  TERRAIN_LDR_ENCODE = false;
  /** Preserves unclipped display-encoded HDR output on PBR terrain materials in `hdr-gpu` past `applyImageProcessing`. */
  TERRAIN_HDR_UNCLAMPED = false;
  /** Encodes boosted night-light luminance share in alpha [0.6, 1.0] for physical GPU metering. */
  TERRAIN_LAMP_ALPHA = false;
}


/** Babylon's materials encode colour for the display with this exponent (`toGammaSpace`), and the standard material holds its colours so encoded. */


/** Local lights a terrain shader evaluates at most. */

/** The least width of a beam's soft edge, as a difference of cosines: a hundredth of a degree at the beam's edge. */
const BEAM_EDGE_COSINE = 1e-4;

/** A switch's sine no height of the Sun reaches: lamps on everywhere, for night lights without a switch. */
const LAMPS_ALWAYS_ON = 2;

const FINE_INTERVALS = (GROUND_LIGHT_TABLE.fineToDeg - GROUND_LIGHT_TABLE.fromDeg) / GROUND_LIGHT_TABLE.fineStepDeg;

/**
 * The light map imagery is shown under, for one scene. Every quantity is
 * already over the luminance the exposure shows as white, and times the
 * reflectance one unit of linear imagery colour stands for, over π: a factor
 * on linear colour.
 *
 * Per point, the shader finds the Sun's and the Moon's height at each
 * pixel's place and reads their light on level ground there from the table,
 * so the planet seen from afar has its day, twilight and night where they
 * are. Otherwise the whole map is shown under `ambient` alone: the light
 * below the viewpoint, right near it and cheaper, for a low flight on a slow
 * device.
 */


/**
 * How the radiance a satellite saw at a pixel's place, above a floor, shows
 * there (src/sky/nightLights.ts): as lamps' light on the imagery, added to
 * the factor, or as the satellite's own picture, added to the colour.
 */


/**
 * The night lights' map: radiance in a texture that wraps, holding a square
 * of `tiles` × `tiles` Web Mercator tiles of one zoom from column `x` and row
 * `y`, tile (x, y) in slot (x mod tiles, y mod tiles); red and green hold the
 * high and low bytes of radiance in `NIGHT_RADIANCE_UNITS`.
 */


/** A light that reaches the ground, such as a landing light: a beam with a soft edge, or every way when both cosines are -1. */


/**
 * The terrain light of one scene. Every terrain material of the scene reads
 * the same one; a standard material scales its display-encoded colour by the
 * factor's encoding, a PBR material its linear albedo by the factor.
 */
const SNAP_SCALAR_COUNT = 62;

interface SceneTerrainLight {
  lighting: TerrainLighting | null;
  local: TerrainLocalLight[];
  nightMap: TerrainNightLightMap | null;
  plugins: Set<TerrainLightMaterialPlugin>;
  version: number;
  checkedRenderId: number;
  snapLighting: TerrainLighting | null;
  snapScalars: Float64Array;
  snapTable: Float32Array;
  /**
   * The fog's uniforms as last written, four vec4s with the eye relative to
   * the floating origin, and a stamp bumped when one changes. They are the
   * shader's own uniforms, not the material buffer's, so each compiled
   * program is written once per stamp, whatever number of tiles it draws.
   */
  fogValues: Float64Array;
  fogNext: Float64Array;
  fogStamp: number;
  fogCheckedRenderId: number;
  fogWritten: Map<object, number>;
}

const SCENE_LIGHTS = new WeakMap<Scene, SceneTerrainLight>();
const FOG_VALUES = 16;
/** Programs remembered as written: a scene has a few terrain shaders, and a context loss replaces them all. */
const FOG_WRITTEN_MAX = 16;
const FOG_UNIFORMS = ["terrainFogEye", "terrainFogUp", "terrainFogParams", "terrainFogColour"] as const;

function sceneLight(scene: Scene): SceneTerrainLight {
  let light = SCENE_LIGHTS.get(scene);
  if (!light) {
    light = {
      lighting: null, local: [], nightMap: null, plugins: new Set(), version: 0,
      checkedRenderId: -1, snapLighting: null,
      snapScalars: new Float64Array(SNAP_SCALAR_COUNT).fill(NaN),
      snapTable: new Float32Array(0),
      fogValues: new Float64Array(FOG_VALUES).fill(NaN), fogNext: new Float64Array(FOG_VALUES),
      fogStamp: 0, fogCheckedRenderId: -1, fogWritten: new Map(),
    };
    SCENE_LIGHTS.set(scene, light);
  }
  return light;
}

/**
 * Compares the fog with its last values once per render (every bind when
 * `renderId` is 0, as in unit tests), the eye relative to the floating
 * origin, and bumps the stamp when any differs. Allocates nothing.
 */
function syncFog(light: SceneTerrainLight, fog: TerrainFog, ex: number, ey: number, ez: number, renderId: number): void {
  if (renderId > 0 && light.fogCheckedRenderId === renderId) return;
  light.fogCheckedRenderId = renderId;
  const next = light.fogNext;
  const { eyePosition: p, eyeUp: u, params: q, colour: c } = fog;
  next[0] = p[0] - ex; next[1] = p[1] - ey; next[2] = p[2] - ez; next[3] = 0;
  next[4] = u[0]; next[5] = u[1]; next[6] = u[2]; next[7] = 0;
  next[8] = q[0]; next[9] = q[1]; next[10] = q[2]; next[11] = q[3];
  next[12] = c[0]; next[13] = c[1]; next[14] = c[2]; next[15] = 0;
  const values = light.fogValues;
  for (let index = 0; index < FOG_VALUES; index++) {
    if (!Object.is(values[index], next[index])) {
      values.set(next);
      light.fogStamp += 1;
      return;
    }
  }
}

/**
 * Verifies once per Babylon render frame (or on every bind when `renderId === 0`,
 * as in unit tests) whether any field or table entry on the active `TerrainLighting`
 * object was mutated in place without calling `setTerrainLighting`.
 */
function syncLightingSnapshot(light: SceneTerrainLight, lighting: TerrainLighting, renderId: number): void {
  if (renderId > 0 && light.checkedRenderId === renderId && light.snapLighting === lighting) return;
  const s = light.snapScalars;
  let dirty = light.snapLighting !== lighting;
  let k = 0;
  const check = (v: number): void => {
    if (!Object.is(s[k], v)) {
      s[k] = v;
      dirty = true;
    }
    k++;
  };
  check(lighting.centre[0]); check(lighting.centre[1]); check(lighting.centre[2]);
  check(lighting.sunDirection[0]); check(lighting.sunDirection[1]); check(lighting.sunDirection[2]);
  check(lighting.moonDirection[0]); check(lighting.moonDirection[1]); check(lighting.moonDirection[2]);
  check(lighting.sunScale[0]); check(lighting.sunScale[1]); check(lighting.sunScale[2]);
  check(lighting.moonScale[0]); check(lighting.moonScale[1]); check(lighting.moonScale[2]);
  check(lighting.ambient[0]); check(lighting.ambient[1]); check(lighting.ambient[2]);
  const sl = lighting.surfaceLit;
  if (sl) {
    check(sl.directDirection[0]); check(sl.directDirection[1]); check(sl.directDirection[2]); check(sl.localLightScale);
    check(sl.directColor[0]); check(sl.directColor[1]); check(sl.directColor[2]);
    check(sl.skyColor[0]); check(sl.skyColor[1]); check(sl.skyColor[2]);
    check(sl.groundColor[0]); check(sl.groundColor[1]); check(sl.groundColor[2]);
  } else {
    for (let i = 0; i < 13; i++) check(NaN);
  }
  const ae = lighting.aerial;
  if (ae) {
    check(ae.eyePosition[0]); check(ae.eyePosition[1]); check(ae.eyePosition[2]); check(ae.eyeRadiusMeters ?? ae.params[0]);
    check(ae.eyeUp[0]); check(ae.eyeUp[1]); check(ae.eyeUp[2]);
    check(ae.sunDirection[0]); check(ae.sunDirection[1]); check(ae.sunDirection[2]);
    check(ae.params[0]); check(ae.params[1]); check(ae.params[2]); check(ae.params[3]);
  } else {
    for (let i = 0; i < 14; i++) check(NaN);
  }
  const ni = lighting.night;
  if (ni) {
    check(ni.axes[0][0]); check(ni.axes[0][1]); check(ni.axes[0][2]);
    check(ni.axes[1][0]); check(ni.axes[1][1]); check(ni.axes[1][2]);
    check(ni.axes[2][0]); check(ni.axes[2][1]); check(ni.axes[2][2]);
    check(ni.light[0]); check(ni.light[1]); check(ni.light[2]); check(ni.floor);
    check(ni.picture[0]); check(ni.picture[1]); check(ni.picture[2]); check(ni.switchSine ?? LAMPS_ALWAYS_ON);
  } else {
    for (let i = 0; i < 17; i++) check(NaN);
  }
  const tbl = lighting.table;
  if (light.snapTable.length !== tbl.length) {
    light.snapTable = new Float32Array(tbl);
    dirty = true;
  } else {
    const snapT = light.snapTable;
    for (let i = 0; i < tbl.length; i++) {
      if (!Object.is(snapT[i], tbl[i])) {
        snapT.set(tbl);
        dirty = true;
        break;
      }
    }
  }
  if (dirty) {
    light.snapLighting = lighting;
    light.version += 1;
  }
  light.checkedRenderId = renderId;
}

const PLUGIN_NAME = "TerrainLight";

/** Whether the shader reads the night lights: a light that has them, and a map to read. */
const hasNightLights = (light: SceneTerrainLight): boolean => Boolean(light.lighting?.night) && light.nightMap !== null;

/**
 * Sets the light every map tile of the scene is shown under, or null to show
 * imagery as it is, with a shader that has no trace of this. Switching
 * between none, per point and one factor, or night lights on and off,
 * recompiles; the light changing is uniforms. Returns whether anything
 * changed, so the caller draws a frame only then.
 */
function setTerrainLighting(scene: Scene, lighting: TerrainLighting | null): boolean {
  const light = sceneLight(scene);
  const previous = light.lighting;
  if (previous === lighting) return false;
  const hadNight = hasNightLights(light);
  const hadSurfaceLit = Boolean(previous?.surfaceLit);
  const hadAerial = Boolean(previous?.aerial);
  const hadFog = Boolean(previous?.fog);
  const hadLdrEncode = Boolean(previous?.ldrEncode);
  const hadHdrUnclamped = Boolean(previous?.hdrUnclamped);
  const hadLampAlpha = Boolean(previous?.encodeLampShareAlpha);
  light.lighting = lighting;
  light.version += 1;
  if ((previous === null) !== (lighting === null)
    || (previous && lighting && previous.perPoint !== lighting.perPoint)
    || hadNight !== hasNightLights(light)
    || hadSurfaceLit !== Boolean(lighting?.surfaceLit)
    || hadAerial !== Boolean(lighting?.aerial)
    || hadFog !== Boolean(lighting?.fog)
    || hadLdrEncode !== Boolean(lighting?.ldrEncode)
    || hadHdrUnclamped !== Boolean(lighting?.hdrUnclamped)
    || hadLampAlpha !== Boolean(lighting?.encodeLampShareAlpha)) {
    for (const plugin of light.plugins) plugin.markAllDefinesAsDirty();
  }
  return true;
}

/**
 * Sets the night lights' map the scene's terrain reads, or null for none.
 * Its arriving or leaving recompiles while the light has night lights; a new
 * window or texture is uniforms. Returns whether anything changed.
 */
function setTerrainNightLightMap(scene: Scene, map: TerrainNightLightMap | null): boolean {
  const light = sceneLight(scene);
  const previous = light.nightMap;
  if (previous === map || (previous && map && previous.texture === map.texture && previous.zoom === map.zoom
    && previous.x === map.x && previous.y === map.y && previous.tiles === map.tiles)) return false;
  const hadNight = hasNightLights(light);
  light.nightMap = map;
  light.version += 1;
  if (hadNight !== hasNightLights(light)) for (const plugin of light.plugins) plugin.markAllDefinesAsDirty();
  return true;
}

function getTerrainNightLightMap(scene: Scene): TerrainNightLightMap | null {
  return SCENE_LIGHTS.get(scene)?.nightMap ?? null;
}

/**
 * Sets the local lights terrain is lit by, at most `TERRAIN_LOCAL_LIGHTS_MAX`.
 * Their number, places and brightness are uniforms: the shader evaluates as
 * many as are set, none without any, and never recompiles for them. They
 * show only while a terrain light is set. Returns whether anything changed.
 */
function setTerrainLocalLights(scene: Scene, lights: readonly TerrainLocalLight[]): boolean {
  const light = sceneLight(scene);
  // A shader's smoothstep is undefined when its edges meet: a light every way gets an edge of its own.
  const next = lights.slice(0, TERRAIN_LOCAL_LIGHTS_MAX).map(local => ({ ...local, cosInner: Math.max(local.cosInner, local.cosOuter + BEAM_EDGE_COSINE) }));
  if (next.length === 0 && light.local.length === 0) return false;
  light.local = next;
  light.version += 1;
  return true;
}

/** The light now set, or null: for tests and diagnostics. */
function getTerrainLighting(scene: Scene): TerrainLighting | null {
  return SCENE_LIGHTS.get(scene)?.lighting ?? null;
}

function getTerrainLocalLights(scene: Scene): readonly TerrainLocalLight[] {
  return SCENE_LIGHTS.get(scene)?.local ?? [];
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

const dot = (a: Vec3 | number[], b: Vec3 | number[]): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/**
 * The factor on linear imagery colour at a point of the scene, as the shader
 * computes it, for readings and tests: per point, the Sun's and the Moon's
 * light by their height there, plus the night sky's; then the local lights',
 * on level ground facing up from the Earth's centre; then the night lights',
 * for the radiance the map holds there, nW/(cm² sr), where the Sun is low
 * enough there for them to be switched on.
 */
function terrainLightFactor(lighting: TerrainLighting, local: readonly TerrainLocalLight[], position: Vec3, nightRadiance = 0): Rgb {
  const up = [position[0] - lighting.centre[0], position[1] - lighting.centre[1], position[2] - lighting.centre[2]];
  const length = Math.hypot(up[0], up[1], up[2]) || 1;
  up[0] /= length; up[1] /= length; up[2] /= length;
  const out: Rgb = [lighting.ambient[0], lighting.ambient[1], lighting.ambient[2]];
  if (lighting.night && dot(up, lighting.sunDirection) <= (lighting.night.switchSine ?? LAMPS_ALWAYS_ON)) {
    const above = Math.max(0, nightRadiance - lighting.night.floor);
    for (let band = 0; band < 3; band++) out[band] += above * lighting.night.light[band];
  }
  if (lighting.perPoint) {
    const sun = groundLightAt(lighting.table, dot(up, lighting.sunDirection));
    const moon = groundLightAt(lighting.table, dot(up, lighting.moonDirection));
    for (let band = 0; band < 3; band++) out[band] += sun[band] * lighting.sunScale[band] + moon[band] * lighting.moonScale[band];
  }
  for (const light of local) {
    const toLight = [light.position[0] - position[0], light.position[1] - position[1], light.position[2] - position[2]];
    const squared = Math.max(1, dot(toLight, toLight));
    const distance = Math.sqrt(squared);
    const l = [toLight[0] / distance, toLight[1] / distance, toLight[2] / distance];
    const spot = smoothstep(light.cosOuter, light.cosInner, -dot(l, light.direction));
    const facing = Math.max(0, dot(up, l));
    for (let band = 0; band < 3; band++) out[band] += (light.factor[band] * spot * facing) / squared;
  }
  return out;
}

/** Whether a material ignores the scene's lights: a standard material with its lighting off, or an unlit PBR one, as glTF's `KHR_materials_unlit` makes. */
function isUnlitMaterial(material: Material): boolean {
  return (material instanceof StandardMaterial && material.disableLighting)
    || (isMaterialOfClass(material, "PBRMaterial") && (material as Material & { unlit?: boolean }).unlit === true);
}

/**
 * The material policy for terrain whose materials its source decides, such
 * as Google 3D Tiles: unlit materials are shown under the terrain light factor
 * as 2D map imagery is, and lit PBR terrain materials receive surface-anchored
 * direct, sky and ground lighting so terrain brightness stays invariant to
 * camera altitude while aircraft stay on the scene's altitude-specific lights.
 * Returns whether it attached the plugin; at most once a material.
 */
function followTerrainLight(material: Material): boolean {
  const supported = isUnlitMaterial(material) || isMaterialOfClass(material, "PBRBaseMaterial");
  if (!supported || material.pluginManager?.getPlugin(PLUGIN_NAME)) return false;
  new TerrainLightMaterialPlugin(material);
  return true;
}

/** A number as a GLSL or WGSL float literal. */
const float = (value: number): string => (Number.isInteger(value) ? `${value}.0` : `${value}`);

const T = GROUND_LIGHT_TABLE;
/** The table position of an elevation `e`, in both languages' syntax for this expression. */
const TABLE_X = `(e <= ${float(T.fineToDeg)} ? (e - ${float(T.fromDeg)}) / ${float(T.fineStepDeg)} : ${float(FINE_INTERVALS)} + (e - ${float(T.fineToDeg)}) / ${float(T.coarseStepDeg)})`;
/** The fade below the table's first sample, times what the table's light is held over (`groundLightWeight`). */
const SCALE = `(smoothstep(${float(T.fromDeg - T.fadeDeg)}, ${float(T.fromDeg)}, e) * max(mu, ${float(GROUND_LIGHT_LEAST_SINE)}))`;

/** The night lights' constants: latitude on the ellipsoid from a point on it, where Mercator ends, and radiance from the texture's two bytes. */
const NIGHT = {
  oneMinusE2: float(1 - WGS84_E2),
  maxLat: float((MERCATOR_MAX_LAT_DEG * Math.PI) / 180),
  twoPi: float(2 * Math.PI),
  quarterPi: float(Math.PI / 4),
  highByte: float((255 * 256) / NIGHT_RADIANCE_UNITS),
  lowByte: float(255 / NIGHT_RADIANCE_UNITS),
};

/**
 * GLSL: the radiance above the floor at a point of the ground, nW/(cm² sr).
 * Its latitude on the ellipsoid, exact on the surface, and longitude place it
 * on the Web Mercator map, in tiles of the window's zoom; the texture wraps,
 * and outside the window there is none. Where the Sun's height there has a
 * sine above the switch's, the lamps are off and there is none either.
 */
const GLSL_NIGHT = `#ifdef TERRAIN_NIGHT_LIGHTS
uniform sampler2D terrainNightMap;
float terrainNightRadiance(vec3 positionW) {
  vec3 p = positionW - terrainLightCentre.xyz;
  float x = dot(p, terrainNightAxisX.xyz);
  float y = dot(p, terrainNightAxisY.xyz);
  float lat = clamp(atan(dot(p, terrainNightAxisZ.xyz), ${NIGHT.oneMinusE2} * length(vec2(x, y))), -${NIGHT.maxLat}, ${NIGHT.maxLat});
  vec2 tile = vec2(atan(y, x) / ${NIGHT.twoPi} + 0.5, 0.5 - log(tan(${NIGHT.quarterPi} + 0.5 * lat)) / ${NIGHT.twoPi}) * terrainNightWindow.z;
  vec2 offset = tile - terrainNightWindow.xy;
  offset.x -= terrainNightWindow.z * floor(offset.x / terrainNightWindow.z);
  float inside = step(0.0, offset.y) * step(offset.x, terrainNightWindow.w) * step(offset.y, terrainNightWindow.w);
  vec4 texel =
#ifdef WEBGL2
    textureLod(terrainNightMap, tile / terrainNightWindow.w, 0.0);
#else
    texture2D(terrainNightMap, tile / terrainNightWindow.w);
#endif
  float on = step(dot(p, terrainLightSun.xyz), terrainNightPicture.w * length(p));
  return max(texel.r * ${NIGHT.highByte} + texel.g * ${NIGHT.lowByte} - terrainNightLight.w, 0.0) * inside * on;
}
#endif`;

const WGSL_NIGHT = `#ifdef TERRAIN_NIGHT_LIGHTS
var terrainNightMapSampler: sampler;
var terrainNightMap: texture_2d<f32>;
fn terrainNightRadiance(positionW: vec3f) -> f32 {
  let p = positionW - uniforms.terrainLightCentre.xyz;
  let x = dot(p, uniforms.terrainNightAxisX.xyz);
  let y = dot(p, uniforms.terrainNightAxisY.xyz);
  let lat = clamp(atan2(dot(p, uniforms.terrainNightAxisZ.xyz), ${NIGHT.oneMinusE2} * length(vec2f(x, y))), -${NIGHT.maxLat}, ${NIGHT.maxLat});
  let area = uniforms.terrainNightWindow;
  let tile = vec2f(atan2(y, x) / ${NIGHT.twoPi} + 0.5, 0.5 - log(tan(${NIGHT.quarterPi} + 0.5 * lat)) / ${NIGHT.twoPi}) * area.z;
  var offset = tile - area.xy;
  offset.x = offset.x - area.z * floor(offset.x / area.z);
  let inside = step(0.0, offset.y) * step(offset.x, area.w) * step(offset.y, area.w);
  let texel = textureSampleLevel(terrainNightMap, terrainNightMapSampler, tile / area.w, 0.0);
  let on = step(dot(p, uniforms.terrainLightSun.xyz), uniforms.terrainNightPicture.w * length(p));
  return max(texel.r * ${NIGHT.highByte} + texel.g * ${NIGHT.lowByte} - uniforms.terrainNightLight.w, 0.0) * inside * on;
}
#endif`;

// Matches Sky's AERIAL_CAMERA_LUT_LAYOUT. Finite paths use distance and
// zenith. In orbit sample by solar elevation at the ground hit or tangent,
// keeping the shadow aligned as the camera moves. Both use seven taps.
const GLSL_AERIAL = `#ifdef TERRAIN_AERIAL_PERSPECTIVE
uniform sampler2D terrainAerialLut;
vec3 terrainSampleAerialLut(vec2 uv) {
#ifdef WEBGL2
  return textureLod(terrainAerialLut, uv, 0.0).rgb;
#else
  return texture2D(terrainAerialLut, uv).rgb;
#endif
}
vec3 terrainAerialTransfer(vec3 linearColor, float nu, float scale, float u, float rowF, float rows,
    float azimuths, float azimuthFraction) {
  float totalRows = rows * (1.0 + 3.0 * azimuths);
  float bandStep = rows / totalRows;
  float v0 = (rowF + 0.5) / totalRows;
  float az = azimuthFraction * (azimuths - 1.0);
  float lo = min(azimuths - 2.0, floor(az));
  float hi = lo + 1.0;
  float w = az - lo;
  vec3 trans = terrainSampleAerialLut(vec2(u, v0));
  vec3 rVal = mix(
    terrainSampleAerialLut(vec2(u, v0 + (1.0 + lo) * bandStep)),
    terrainSampleAerialLut(vec2(u, v0 + (1.0 + hi) * bandStep)),
    w
  );
  vec3 mVal = mix(
    terrainSampleAerialLut(vec2(u, v0 + (1.0 + azimuths + lo) * bandStep)),
    terrainSampleAerialLut(vec2(u, v0 + (1.0 + azimuths + hi) * bandStep)),
    w
  );
  vec3 msVal = mix(
    terrainSampleAerialLut(vec2(u, v0 + (1.0 + 2.0 * azimuths + lo) * bandStep)),
    terrainSampleAerialLut(vec2(u, v0 + (1.0 + 2.0 * azimuths + hi) * bandStep)),
    w
  );
  float phaseR = 0.059683103659 * (1.0 + nu * nu);
  float denomM = max(1.64 - 1.6 * nu, 1e-4);
  float phaseM = 0.016277210089 * (1.0 + nu * nu) / (denomM * sqrt(denomM));
  return linearColor * trans + max((rVal * phaseR + mVal * phaseM + msVal) * scale, vec3(0.0));
}
vec3 terrainApplyAerial(vec3 linearColor, vec3 positionW) {
  vec3 toFrag = positionW - terrainAerialEye.xyz;
  float dist = length(toFrag);
  if (dist <= 1e-3) { return linearColor; }
  vec3 viewDir = toFrag / dist;
  float liveRadius = terrainAerialEye.w;
  float lutR0 = max(6371000.0, terrainAerialParams.x);
  float lutMuH = terrainAerialParams.y;
  float scale = terrainAerialParams.z;
  bool clusterEnd = terrainAerialParams.w > 0.5;
  vec3 up = terrainAerialUp.xyz;
  vec3 sunDir = terrainAerialSunDir.xyz;
  float mu = clamp(dot(viewDir, up), -1.0, 1.0);
  float nu = clamp(dot(viewDir, sunDir), -1.0, 1.0);
  if (terrainAerialParams.w > 1.5) {
    vec3 closest = liveRadius * (up - mu * viewDir);
    float impact = length(closest);
    if (mu >= 0.0 || impact >= 6471000.0) { return linearColor; }
    float along = sqrt(max(0.0, (6371000.0 - impact) * (6371000.0 + impact)));
    float surfaceSun = clamp(dot(closest - along * viewDir, sunDir) / max(6371000.0, impact), -1.0, 1.0);
    float solarU = 0.5 + 0.6 * surfaceSun / (0.2 + abs(surfaceSun));
    float surfaceRow = 31.0 * (1.0 - sqrt(along / 6371000.0))
      + 16.0 * sqrt(max(0.0, impact - 6371000.0) / 100000.0);
    return terrainAerialTransfer(linearColor, nu, scale, (0.5 + 63.0 * solarU) / 64.0,
      surfaceRow, 48.0, 5.0, 0.5 + 0.5 * nu);
  }
  float muSun = clamp(dot(up, sunDir), -1.0, 1.0);
  float width = sqrt(max(0.0, (1.0 - mu * mu) * (1.0 - muSun * muSun)));
  float azimuthFraction = clamp(0.5 + 0.5 * (nu - mu * muSun) / max(width, 1e-6), 0.0, 1.0);
  float orbitBlend = smoothstep(6471000.0, 6671000.0, liveRadius);
  float sinTheta = length(viewDir - mu * up);
  float rayDist = dist;
  if (lutR0 >= 6471000.0 && liveRadius >= 6471000.0 && abs(liveRadius - lutR0) > 1.0) {
    float impact = liveRadius * sinTheta;
    if (mu >= 0.0 || impact >= 6471000.0) { return linearColor; }
    float liveAlong = liveRadius * mu;
    sinTheta = min(1.0, impact / lutR0);
    mu = -sqrt(max(0.0, 1.0 - sinTheta * sinTheta));
    rayDist = rayDist + liveAlong - lutR0 * mu;
  }
  float b = lutR0 * sinTheta;
  float topDisc = (6471000.0 - b) * (6471000.0 + b);
  if (topDisc <= 0.0) { return linearColor; }
  float sqrtTop = sqrt(topDisc);
  float tClosest = -lutR0 * mu;
  float topDiff = (6471000.0 - lutR0) * (6471000.0 + lutR0);
  float tEnter = (lutR0 > 6471000.0 && mu < 0.0)
    ? ((lutR0 - 6471000.0) * (lutR0 + 6471000.0) / max(-lutR0 * mu + sqrtTop, 1.0))
    : max(0.0, tClosest - sqrtTop);
  float tExitTop = (lutR0 <= 6471000.0 && mu >= 0.0)
    ? (topDiff / max(sqrtTop + lutR0 * mu, 1.0))
    : (tClosest + sqrtTop);
  if (tExitTop <= 0.0) { return linearColor; }
  float segLen = max(0.0, min(rayDist, tExitTop) - tEnter);
  if (segLen <= 0.0 && orbitBlend <= 0.0) { return linearColor; }
  bool isBelow = mu <= lutMuH;
  float maxLen = max(0.0, tExitTop - tEnter);
  if (isBelow) {
    float gSqrt = sqrt(max(0.0, (6371000.0 - b) * (6371000.0 + b)));
    float tGround = max(0.0, lutR0 - 6371000.0) * (lutR0 + 6371000.0) / max(-lutR0 * mu + gSqrt, 1.0);
    maxLen = min(maxLen, max(0.0, tGround - tEnter));
  }
  if (maxLen <= 1e-3) { return linearColor; }
  float tMu = isBelow
    ? (1.0 - sqrt(clamp((lutMuH - mu) / max(1e-6, lutMuH + 1.0), 0.0, 1.0)))
    : sqrt(clamp((mu - lutMuH) / max(1e-6, 1.0 - lutMuH), 0.0, 1.0));
  float rowF = isBelow ? (tMu * 31.0) : (32.0 + tMu * 31.0);
  bool isDesc = clusterEnd && isBelow;
  float frac = clamp((segLen / maxLen) * (1.0 - orbitBlend) + (isBelow ? 1.0 : 0.5) * orbitBlend, 0.0, 1.0);
  float uDist = isDesc ? (1.0 - sqrt(max(0.0, 1.0 - frac))) : frac;
  float u = (0.5 + uDist * 31.0) / 32.0;
  float azimuths = clusterEnd ? 9.0 : 2.0;
  return terrainAerialTransfer(linearColor, nu, scale, u, rowF, 64.0, azimuths, azimuthFraction);
}
#endif`;

const WGSL_AERIAL = `#ifdef TERRAIN_AERIAL_PERSPECTIVE
var terrainAerialLutSampler: sampler;
var terrainAerialLut: texture_2d<f32>;
fn terrainAerialTransfer(linearColor: vec3f, nu: f32, scale: f32, u: f32, rowF: f32, rows: f32,
    azimuths: f32, azimuthFraction: f32) -> vec3f {
  let totalRows = rows * (1.0 + 3.0 * azimuths);
  let bandStep = rows / totalRows;
  let v0 = (rowF + 0.5) / totalRows;
  let az = azimuthFraction * (azimuths - 1.0);
  let lo = min(azimuths - 2.0, floor(az));
  let hi = lo + 1.0;
  let w = az - lo;
  let trans = textureSampleLevel(terrainAerialLut, terrainAerialLutSampler, vec2f(u, v0), 0.0).rgb;
  let rVal = mix(
    textureSampleLevel(terrainAerialLut, terrainAerialLutSampler, vec2f(u, v0 + (1.0 + lo) * bandStep), 0.0).rgb,
    textureSampleLevel(terrainAerialLut, terrainAerialLutSampler, vec2f(u, v0 + (1.0 + hi) * bandStep), 0.0).rgb,
    w
  );
  let mVal = mix(
    textureSampleLevel(terrainAerialLut, terrainAerialLutSampler, vec2f(u, v0 + (1.0 + azimuths + lo) * bandStep), 0.0).rgb,
    textureSampleLevel(terrainAerialLut, terrainAerialLutSampler, vec2f(u, v0 + (1.0 + azimuths + hi) * bandStep), 0.0).rgb,
    w
  );
  let msVal = mix(
    textureSampleLevel(terrainAerialLut, terrainAerialLutSampler, vec2f(u, v0 + (1.0 + 2.0 * azimuths + lo) * bandStep), 0.0).rgb,
    textureSampleLevel(terrainAerialLut, terrainAerialLutSampler, vec2f(u, v0 + (1.0 + 2.0 * azimuths + hi) * bandStep), 0.0).rgb,
    w
  );
  let phaseR = 0.059683103659 * (1.0 + nu * nu);
  let denomM = max(1.64 - 1.6 * nu, 1e-4);
  let phaseM = 0.016277210089 * (1.0 + nu * nu) / (denomM * sqrt(denomM));
  return linearColor * trans + max((rVal * phaseR + mVal * phaseM + msVal) * scale, vec3f(0.0));
}
fn terrainApplyAerial(linearColor: vec3f, positionW: vec3f) -> vec3f {
  let toFrag = positionW - uniforms.terrainAerialEye.xyz;
  let dist = length(toFrag);
  if (dist <= 1e-3) { return linearColor; }
  let viewDir = toFrag / dist;
  let liveRadius = uniforms.terrainAerialEye.w;
  let lutR0 = max(6371000.0, uniforms.terrainAerialParams.x);
  let lutMuH = uniforms.terrainAerialParams.y;
  let scale = uniforms.terrainAerialParams.z;
  let clusterEnd = uniforms.terrainAerialParams.w > 0.5;
  let up = uniforms.terrainAerialUp.xyz;
  let sunDir = uniforms.terrainAerialSunDir.xyz;
  var mu = clamp(dot(viewDir, up), -1.0, 1.0);
  let nu = clamp(dot(viewDir, sunDir), -1.0, 1.0);
  if (uniforms.terrainAerialParams.w > 1.5) {
    let closest = liveRadius * (up - mu * viewDir);
    let impact = length(closest);
    if (mu >= 0.0 || impact >= 6471000.0) { return linearColor; }
    let along = sqrt(max(0.0, (6371000.0 - impact) * (6371000.0 + impact)));
    let surfaceSun = clamp(dot(closest - along * viewDir, sunDir) / max(6371000.0, impact), -1.0, 1.0);
    let solarU = 0.5 + 0.6 * surfaceSun / (0.2 + abs(surfaceSun));
    let surfaceRow = 31.0 * (1.0 - sqrt(along / 6371000.0))
      + 16.0 * sqrt(max(0.0, impact - 6371000.0) / 100000.0);
    return terrainAerialTransfer(linearColor, nu, scale, (0.5 + 63.0 * solarU) / 64.0,
      surfaceRow, 48.0, 5.0, 0.5 + 0.5 * nu);
  }
  let muSun = clamp(dot(up, sunDir), -1.0, 1.0);
  let width = sqrt(max(0.0, (1.0 - mu * mu) * (1.0 - muSun * muSun)));
  let azimuthFraction = clamp(0.5 + 0.5 * (nu - mu * muSun) / max(width, 1e-6), 0.0, 1.0);
  let orbitBlend = smoothstep(6471000.0, 6671000.0, liveRadius);
  var sinTheta = length(viewDir - mu * up);
  var rayDist = dist;
  if (lutR0 >= 6471000.0 && liveRadius >= 6471000.0 && abs(liveRadius - lutR0) > 1.0) {
    let impact = liveRadius * sinTheta;
    if (mu >= 0.0 || impact >= 6471000.0) { return linearColor; }
    let liveAlong = liveRadius * mu;
    sinTheta = min(1.0, impact / lutR0);
    mu = -sqrt(max(0.0, 1.0 - sinTheta * sinTheta));
    rayDist = rayDist + liveAlong - lutR0 * mu;
  }
  let b = lutR0 * sinTheta;
  let topDisc = (6471000.0 - b) * (6471000.0 + b);
  if (topDisc <= 0.0) { return linearColor; }
  let sqrtTop = sqrt(topDisc);
  let tClosest = -lutR0 * mu;
  let topDiff = (6471000.0 - lutR0) * (6471000.0 + lutR0);
  let tEnter = select(
    max(0.0, tClosest - sqrtTop),
    (lutR0 - 6471000.0) * (lutR0 + 6471000.0) / max(-lutR0 * mu + sqrtTop, 1.0),
    lutR0 > 6471000.0 && mu < 0.0
  );
  let tExitTop = select(
    tClosest + sqrtTop,
    topDiff / max(sqrtTop + lutR0 * mu, 1.0),
    lutR0 <= 6471000.0 && mu >= 0.0
  );
  if (tExitTop <= 0.0) { return linearColor; }
  let segLen = max(0.0, min(rayDist, tExitTop) - tEnter);
  if (segLen <= 0.0 && orbitBlend <= 0.0) { return linearColor; }
  let isBelow = mu <= lutMuH;
  var maxLen = max(0.0, tExitTop - tEnter);
  if (isBelow) {
    let gSqrt = sqrt(max(0.0, (6371000.0 - b) * (6371000.0 + b)));
    let tGround = max(0.0, lutR0 - 6371000.0) * (lutR0 + 6371000.0) / max(-lutR0 * mu + gSqrt, 1.0);
    maxLen = min(maxLen, max(0.0, tGround - tEnter));
  }
  if (maxLen <= 1e-3) { return linearColor; }
  let tMu = select(
    sqrt(clamp((mu - lutMuH) / max(1e-6, 1.0 - lutMuH), 0.0, 1.0)),
    1.0 - sqrt(clamp((lutMuH - mu) / max(1e-6, lutMuH + 1.0), 0.0, 1.0)),
    isBelow
  );
  let rowF = select(32.0 + tMu * 31.0, tMu * 31.0, isBelow);
  let isDesc = clusterEnd && isBelow;
  let frac = clamp((segLen / maxLen) * (1.0 - orbitBlend) + select(0.5, 1.0, isBelow) * orbitBlend, 0.0, 1.0);
  let uDist = select(frac, 1.0 - sqrt(max(0.0, 1.0 - frac)), isDesc);
  let u = (0.5 + uDist * 31.0) / 32.0;
  let azimuths = select(2.0, 9.0, clusterEnd);
  return terrainAerialTransfer(linearColor, nu, scale, u, rowF, 64.0, azimuths, azimuthFraction);
}
#endif`;

/**
 * The air between the eye and a pixel: the aerial perspective, then the
 * weather's fog. The fog's extinction is β·exp(−h/H) above the ground, so
 * along the straight path from the eye's height a to the pixel's b, both in
 * scale heights, its optical depth is β·d·(e^−a − e^−b)/(b − a). The pixel's
 * height comes from its offset along the eye's up and, for the Earth's
 * curvature, d²/2R. It is held at 2 scale heights below the ground, and
 * neither exponential can overflow there. Where less than 1% of the colour
 * is left, the aerial perspective's march is skipped.
 * The uniforms are declared here: Babylon adds a plugin's own declarations
 * only to its shaders without uniform buffers.
 */
const GLSL_AIR = `#ifdef TERRAIN_FOG
${FOG_UNIFORMS.map(name => `uniform vec4 ${name};`).join("\n")}
#endif
#if defined(TERRAIN_AERIAL_PERSPECTIVE) || defined(TERRAIN_FOG)
vec3 terrainApplyAir(vec3 linearColor, vec3 positionW) {
#ifdef TERRAIN_FOG
  vec3 fogOffset = positionW - terrainFogEye.xyz;
  float fogDistanceSq = dot(fogOffset, fogOffset);
  float fogA = terrainFogParams.z;
  float fogB = max(fogA + (dot(fogOffset, terrainFogUp.xyz) + fogDistanceSq * terrainFogParams.w) * terrainFogParams.y, -2.0);
  float fogRise = fogB - fogA;
  float fogMean = abs(fogRise) < 1e-3 ? exp(-0.5 * (fogA + fogB)) : (exp(-fogA) - exp(-fogB)) / fogRise;
  float fogT = exp(-terrainFogParams.x * sqrt(fogDistanceSq) * fogMean);
  if (fogT < 0.01) { return mix(terrainFogColour.rgb, linearColor, fogT); }
#ifdef TERRAIN_AERIAL_PERSPECTIVE
  linearColor = terrainApplyAerial(linearColor, positionW);
#endif
  return mix(terrainFogColour.rgb, linearColor, fogT);
#else
  return terrainApplyAerial(linearColor, positionW);
#endif
}
#endif`;

const WGSL_AIR = `#ifdef TERRAIN_FOG
${FOG_UNIFORMS.map(name => `uniform ${name}: vec4f;`).join("\n")}
#endif
#if defined(TERRAIN_AERIAL_PERSPECTIVE) || defined(TERRAIN_FOG)
fn terrainApplyAir(linearColor: vec3f, positionW: vec3f) -> vec3f {
#ifdef TERRAIN_FOG
  let fogOffset = positionW - uniforms.terrainFogEye.xyz;
  let fogDistanceSq = dot(fogOffset, fogOffset);
  let fogA = uniforms.terrainFogParams.z;
  let fogB = max(fogA + (dot(fogOffset, uniforms.terrainFogUp.xyz) + fogDistanceSq * uniforms.terrainFogParams.w) * uniforms.terrainFogParams.y, -2.0);
  let fogRise = fogB - fogA;
  let fogDenom = select(fogRise, 1.0, abs(fogRise) < 1e-3);
  let fogMean = select((exp(-fogA) - exp(-fogB)) / fogDenom, exp(-0.5 * (fogA + fogB)), abs(fogRise) < 1e-3);
  let fogT = exp(-uniforms.terrainFogParams.x * sqrt(fogDistanceSq) * fogMean);
  if (fogT < 0.01) { return mix(uniforms.terrainFogColour.rgb, linearColor, fogT); }
#ifdef TERRAIN_AERIAL_PERSPECTIVE
  return mix(uniforms.terrainFogColour.rgb, terrainApplyAerial(linearColor, positionW), fogT);
#else
  return mix(uniforms.terrainFogColour.rgb, linearColor, fogT);
#endif
#else
  return terrainApplyAerial(linearColor, positionW);
#endif
}
#endif`;

/**
 * GLSL. WebGL 1 may index a uniform array only by a loop's index, so there
 * the table is walked; WebGL 2 indexes it directly.
 */
function glslDefinitions(walkTable: boolean): string {
  const read = walkTable
    ? `  float base = 0.0;
  vec3 lower = terrainLightTable[0].rgb;
  vec3 upper = terrainLightTable[1].rgb;
  for (int i = 0; i < ${GROUND_LIGHT_SAMPLES - 1}; i++) {
    if (float(i) <= x) { base = float(i); lower = terrainLightTable[i].rgb; upper = terrainLightTable[i + 1].rgb; }
  }`
    : `  int index = int(min(floor(x), ${float(GROUND_LIGHT_SAMPLES - 2)}));
  float base = float(index);
  vec3 lower = terrainLightTable[index].rgb;
  vec3 upper = terrainLightTable[index + 1].rgb;`;
  return `#ifdef TERRAIN_LIGHT
#ifdef TERRAIN_LIGHT_PER_POINT
vec3 terrainGroundLight(float mu) {
  float e = degrees(asin(clamp(mu, -1.0, 1.0)));
  float x = clamp(${TABLE_X}, 0.0, ${float(GROUND_LIGHT_SAMPLES - 1)});
${read}
  return exp(mix(lower, upper, clamp(x - base, 0.0, 1.0))) * ${SCALE};
}
#endif
vec3 terrainLightAt(vec3 positionW) {
  vec3 up = normalize(positionW - terrainLightCentre.xyz);
  vec3 light = terrainLightAmbient.rgb;
#ifdef TERRAIN_LIGHT_PER_POINT
  light += terrainGroundLight(dot(up, terrainLightSun.xyz)) * terrainLightSunScale.rgb
    + terrainGroundLight(dot(up, terrainLightMoon.xyz)) * terrainLightMoonScale.rgb;
#endif
  for (int i = 0; i < ${TERRAIN_LOCAL_LIGHTS_MAX}; i++) {
    if (float(i) >= terrainLightAmbient.w) break;
    vec3 toLight = terrainLocalPosition[i].xyz - positionW;
    float squared = max(dot(toLight, toLight), 1.0);
    vec3 l = toLight * inversesqrt(squared);
    float spot = smoothstep(terrainLocalDirection[i].w, terrainLocalFactor[i].w, -dot(l, terrainLocalDirection[i].xyz));
    light += terrainLocalFactor[i].rgb * (spot * max(dot(up, l), 0.0) / squared);
  }
  return light;
}
#ifdef TERRAIN_LIGHT_LIT
vec3 terrainSurfaceLocalLight(vec3 positionW, vec3 surfNormal) {
  vec3 acc = vec3(0.0);
  for (int i = 0; i < ${TERRAIN_LOCAL_LIGHTS_MAX}; i++) {
    if (float(i) >= terrainLightAmbient.w) break;
    vec3 toLight = terrainLocalPosition[i].xyz - positionW;
    float squared = max(dot(toLight, toLight), 1.0);
    vec3 l = toLight * inversesqrt(squared);
    float spot = smoothstep(terrainLocalDirection[i].w, terrainLocalFactor[i].w, -dot(l, terrainLocalDirection[i].xyz));
    acc += terrainLocalFactor[i].rgb * (spot * max(dot(surfNormal, l), 0.0) / squared);
  }
  return acc * terrainSurfaceDirectDir.w;
}
#endif
${GLSL_NIGHT}
${GLSL_AERIAL}
${GLSL_AIR}
#endif`;
}

const WGSL_DEFINITIONS = `#ifdef TERRAIN_LIGHT
#ifdef TERRAIN_LIGHT_PER_POINT
fn terrainGroundLight(mu: f32) -> vec3f {
  let e = degrees(asin(clamp(mu, -1.0, 1.0)));
  var x: f32 = ${float(FINE_INTERVALS)} + (e - ${float(T.fineToDeg)}) / ${float(T.coarseStepDeg)};
  if (e <= ${float(T.fineToDeg)}) { x = (e - ${float(T.fromDeg)}) / ${float(T.fineStepDeg)}; }
  x = clamp(x, 0.0, ${float(GROUND_LIGHT_SAMPLES - 1)});
  let index = min(i32(floor(x)), ${GROUND_LIGHT_SAMPLES - 2});
  let lower = uniforms.terrainLightTable[index].rgb;
  let upper = uniforms.terrainLightTable[index + 1].rgb;
  return exp(mix(lower, upper, vec3f(clamp(x - f32(index), 0.0, 1.0)))) * ${SCALE};
}
#endif
fn terrainLightAt(positionW: vec3f) -> vec3f {
  let up = normalize(positionW - uniforms.terrainLightCentre.xyz);
  var light = uniforms.terrainLightAmbient.rgb;
#ifdef TERRAIN_LIGHT_PER_POINT
  light = light + terrainGroundLight(dot(up, uniforms.terrainLightSun.xyz)) * uniforms.terrainLightSunScale.rgb
    + terrainGroundLight(dot(up, uniforms.terrainLightMoon.xyz)) * uniforms.terrainLightMoonScale.rgb;
#endif
  for (var i = 0; i < ${TERRAIN_LOCAL_LIGHTS_MAX}; i++) {
    if (f32(i) >= uniforms.terrainLightAmbient.w) { break; }
    let toLight = uniforms.terrainLocalPosition[i].xyz - positionW;
    let squared = max(dot(toLight, toLight), 1.0);
    let l = toLight * inverseSqrt(squared);
    let spot = smoothstep(uniforms.terrainLocalDirection[i].w, uniforms.terrainLocalFactor[i].w, -dot(l, uniforms.terrainLocalDirection[i].xyz));
    light = light + uniforms.terrainLocalFactor[i].rgb * (spot * max(dot(up, l), 0.0) / squared);
  }
  return light;
}
#ifdef TERRAIN_LIGHT_LIT
fn terrainSurfaceLocalLight(positionW: vec3f, normalW: vec3f) -> vec3f {
  var acc = vec3f(0.0);
  for (var i = 0; i < ${TERRAIN_LOCAL_LIGHTS_MAX}; i++) {
    if (f32(i) >= uniforms.terrainLightAmbient.w) { break; }
    let toLight = uniforms.terrainLocalPosition[i].xyz - positionW;
    let squared = max(dot(toLight, toLight), 1.0);
    let l = toLight * inverseSqrt(squared);
    let spot = smoothstep(uniforms.terrainLocalDirection[i].w, uniforms.terrainLocalFactor[i].w, -dot(l, uniforms.terrainLocalDirection[i].xyz));
    acc = acc + uniforms.terrainLocalFactor[i].rgb * (spot * max(dot(normalW, l), 0.0) / squared);
  }
  return acc * uniforms.terrainSurfaceDirectDir.w;
}
#endif
${WGSL_NIGHT}
${WGSL_AERIAL}
${WGSL_AIR}
#endif`;

/** The plugin's uniforms, all vec4: names, and array lengths for the arrays. */
const UNIFORMS: ReadonlyArray<readonly [string, number]> = [
  ["terrainLightCentre", 0],
  ["terrainLightSun", 0],
  ["terrainLightMoon", 0],
  ["terrainLightSunScale", 0],
  ["terrainLightMoonScale", 0],
  // The light every point has in rgb, and in w the number of local lights: the shader stops at it, so their number is no define.
  ["terrainLightAmbient", 0],
  ["terrainLightTable", GROUND_LIGHT_SAMPLES],
  ["terrainLocalPosition", TERRAIN_LOCAL_LIGHTS_MAX],
  ["terrainLocalDirection", TERRAIN_LOCAL_LIGHTS_MAX],
  ["terrainLocalFactor", TERRAIN_LOCAL_LIGHTS_MAX],
  ["terrainNightAxisX", 0],
  ["terrainNightAxisY", 0],
  ["terrainNightAxisZ", 0],
  // The window: its first column and row, the tiles across the world at its zoom, and its tiles across.
  ["terrainNightWindow", 0],
  // The lamps' light per unit of radiance in rgb, and the floor in w.
  ["terrainNightLight", 0],
  // The satellite's picture per unit of radiance in rgb, and in w the sine of the Sun's height lamps are on at or below.
  ["terrainNightPicture", 0],
  // Surface-anchored direct, sky and ground light for lit PBR terrain materials.
  ["terrainSurfaceDirectDir", 0],
  ["terrainSurfaceDirect", 0],
  ["terrainSurfaceSky", 0],
  ["terrainSurfaceGround", 0],
  // Finite-segment aerial perspective uniforms.
  ["terrainAerialEye", 0],
  ["terrainAerialUp", 0],
  ["terrainAerialSunDir", 0],
  ["terrainAerialParams", 0],
];

/**
 * The last components written into one uniform buffer. Every terrain submesh
 * binds the same light, so a later bind skips `updateFloat4` and
 * `updateFloatArray` when every component is `Object.is` to that write. The
 * first bind on a buffer writes them all. Arrays are copied: the local-light
 * arrays are filled in place, and the ground-light table can be updated in
 * place. A new buffer is a different key and cannot see this entry.
 *
 * Without storage of its own, Babylon forwards those writes to the effect
 * currently bound (`_currentEffect`). A new effect is empty, so the entry is
 * dropped and the next bind writes every uniform again.
 */
interface TerrainUniformWrite {
  effect: object | null;
  float4: Map<string, [number, number, number, number]>;
  arrays: Map<string, Float32Array>;
  lastVersion: number;
  lastEyeX: number;
  lastEyeY: number;
  lastEyeZ: number;
}

const TERRAIN_UNIFORM_WRITES = new WeakMap<UniformBuffer, TerrainUniformWrite>();

function boundEffect(buffer: UniformBuffer): object | null {
  // `_currentEffect` is private in Babylon's types, so read it through `unknown`.
  return (buffer as unknown as { _currentEffect?: object | null })._currentEffect ?? null;
}

function uniformWrite(buffer: UniformBuffer): TerrainUniformWrite {
  const effect = boundEffect(buffer);
  const existing = TERRAIN_UNIFORM_WRITES.get(buffer);
  if (existing && existing.effect === effect) return existing;
  const write: TerrainUniformWrite = { effect, float4: new Map(), arrays: new Map(), lastVersion: -1, lastEyeX: NaN, lastEyeY: NaN, lastEyeZ: NaN };
  TERRAIN_UNIFORM_WRITES.set(buffer, write);
  return write;
}

function sameFloat4(cached: readonly [number, number, number, number], x: number, y: number, z: number, w: number): boolean {
  return Object.is(cached[0], x) && Object.is(cached[1], y) && Object.is(cached[2], z) && Object.is(cached[3], w);
}

function sameFloats(cached: Float32Array, value: ArrayLike<number>): boolean {
  if (cached.length !== value.length) return false;
  for (let index = 0; index < cached.length; index++) if (!Object.is(cached[index], value[index])) return false;
  return true;
}

function writeFloat4(buffer: UniformBuffer, write: TerrainUniformWrite, name: string, x: number, y: number, z: number, w: number): void {
  const previous = write.float4.get(name);
  if (previous && sameFloat4(previous, x, y, z, w)) return;
  buffer.updateFloat4(name, x, y, z, w);
  if (previous) {
    previous[0] = x;
    previous[1] = y;
    previous[2] = z;
    previous[3] = w;
  } else write.float4.set(name, [x, y, z, w]);
}

function writeFloatArray(buffer: UniformBuffer, write: TerrainUniformWrite, name: string, value: Float32Array): void {
  const previous = write.arrays.get(name);
  if (previous && sameFloats(previous, value)) return;
  buffer.updateFloatArray(name, value);
  if (previous && previous.length === value.length) previous.set(value);
  else write.arrays.set(name, new Float32Array(value));
}

/**
 * Shows a terrain tile's imagery under the scene's terrain light, whichever
 * way the imagery reaches the tile: its own texture, the paged atlas, whose
 * plugin runs before this one, or a glTF material's albedo. Without a light
 * the shader is unchanged.
 */
class TerrainLightMaterialPlugin extends MaterialPluginBase {
  private readonly light: SceneTerrainLight;
  private readonly localArrays = {
    position: new Float32Array(TERRAIN_LOCAL_LIGHTS_MAX * 4),
    direction: new Float32Array(TERRAIN_LOCAL_LIGHTS_MAX * 4),
    factor: new Float32Array(TERRAIN_LOCAL_LIGHTS_MAX * 4),
  };

  constructor(material: Material) {
    // After the imagery atlas plugin (200), so it scales the colour that plugin samples.
    super(material, PLUGIN_NAME, 300, new TerrainLightDefines(), true, true);
    this.light = sceneLight(material.getScene());
    this.light.plugins.add(this);
  }

  /**
   * A PBR material's colour is linear where this scales it; a standard
   * material's is display-encoded. Read from the material, which the base
   * class holds before it registers the plugin's shader code: this class's
   * own fields are not yet set then, and a field read there chose the
   * standard material's injection point for every material, PBR included.
   */
  private get linearColour(): boolean {
    return isMaterialOfClass(this._material, "PBRBaseMaterial");
  }

  override isCompatible(shaderLanguage: ShaderLanguage): boolean {
    return shaderLanguage === ShaderLanguage.GLSL || shaderLanguage === ShaderLanguage.WGSL;
  }

  override prepareDefines(defines: TerrainLightDefines): void {
    const lighting = this.light.lighting;
    const litPbr = this.linearColour && !isUnlitMaterial(this._material);
    defines.TERRAIN_LIGHT = lighting !== null && (!litPbr || Boolean(lighting.surfaceLit) || Boolean(lighting.aerial) || Boolean(lighting.fog) || Boolean(lighting.ldrEncode) || Boolean(lighting.hdrUnclamped));
    defines.TERRAIN_LIGHT_PER_POINT = !litPbr && (lighting?.perPoint ?? false);
    defines.TERRAIN_NIGHT_LIGHTS = !litPbr && !(defines as { TERRAIN_OCEAN?: boolean }).TERRAIN_OCEAN && hasNightLights(this.light);
    defines.TERRAIN_LIGHT_LIT = litPbr && Boolean(lighting?.surfaceLit);
    defines.TERRAIN_AERIAL_PERSPECTIVE = defines.TERRAIN_LIGHT && Boolean(lighting?.aerial);
    defines.TERRAIN_FOG = defines.TERRAIN_LIGHT && Boolean(lighting?.fog);
    defines.TERRAIN_LDR_ENCODE = defines.TERRAIN_LIGHT && Boolean(lighting?.ldrEncode);
    defines.TERRAIN_HDR_UNCLAMPED = defines.TERRAIN_LIGHT && !defines.TERRAIN_LDR_ENCODE && this.linearColour && Boolean(lighting?.hdrUnclamped);
    defines.TERRAIN_LAMP_ALPHA = defines.TERRAIN_NIGHT_LIGHTS && Boolean(lighting?.encodeLampShareAlpha);
  }

  override getSamplers(samplers: string[]): void {
    samplers.push("terrainNightMap", "terrainAerialLut");
  }

  override getUniforms(shaderLanguage: ShaderLanguage = ShaderLanguage.GLSL) {
    const wgsl = shaderLanguage === ShaderLanguage.WGSL;
    const declare = ([name, length]: readonly [string, number]): string => wgsl
      ? `uniform ${name}: ${length > 0 ? `array<vec4f, ${length}>` : "vec4f"};`
      : `uniform vec4 ${name}${length > 0 ? `[${length}]` : ""};`;
    return {
      ubo: UNIFORMS.map(([name, length]) => ({ name, size: 4, type: "vec4", ...(length > 0 ? { arraySize: length } : {}) })),
      fragment: `#ifdef TERRAIN_LIGHT\n${UNIFORMS.map(declare).join("\n")}\n#endif`,
      // The fog's: the shader's own, declared with it, so a shader without fog has none. Named here for their locations.
      externalUniforms: [...FOG_UNIFORMS],
    };
  }

  override bindForSubMesh(uniformBuffer: UniformBuffer, _scene?: Scene, _engine?: AbstractEngine, subMesh?: SubMesh): void {
    const light = this.light;
    const lighting = light.lighting;
    if (!lighting) return;
    const scene = this._material.getScene();
    const renderId = scene.getRenderId();
    syncLightingSnapshot(light, lighting, renderId);
    const cached = uniformWrite(uniformBuffer);
    // With large-world rendering a shader's positions are relative to the eye: places are given the same way, as Babylon's own lights are.
    const eye = scene.floatingOriginOffset;
    const ex = eye.x, ey = eye.y, ez = eye.z;
    const fog = lighting.fog;
    const effect = fog ? subMesh?.effect : null;
    if (fog && effect) {
      syncFog(light, fog, ex, ey, ez, renderId);
      // Per compiled program, which a restored graphics context replaces.
      const program = effect.getPipelineContext() ?? effect;
      if (light.fogWritten.get(program) !== light.fogStamp) {
        const v = light.fogValues;
        effect.setFloat4("terrainFogEye", v[0]!, v[1]!, v[2]!, v[3]!);
        effect.setFloat4("terrainFogUp", v[4]!, v[5]!, v[6]!, v[7]!);
        effect.setFloat4("terrainFogParams", v[8]!, v[9]!, v[10]!, v[11]!);
        effect.setFloat4("terrainFogColour", v[12]!, v[13]!, v[14]!, v[15]!);
        if (light.fogWritten.size >= FOG_WRITTEN_MAX) light.fogWritten.clear();
        light.fogWritten.set(program, light.fogStamp);
      }
    }
    const aerial = lighting.aerial;
    const night = lighting.night;
    const map = light.nightMap;
    // Fast O(1) steady-state path: when neither the scene lighting version nor the floating origin changed
    // since this uniform buffer/effect was last written, only rebind sampler textures.
    if (cached.lastVersion === light.version) {
      if (!Object.is(cached.lastEyeX, ex) || !Object.is(cached.lastEyeY, ey) || !Object.is(cached.lastEyeZ, ez)) {
        writeFloat4(uniformBuffer, cached, "terrainLightCentre", lighting.centre[0] - ex, lighting.centre[1] - ey, lighting.centre[2] - ez, 0);
        if (aerial) {
          writeFloat4(uniformBuffer, cached, "terrainAerialEye", aerial.eyePosition[0] - ex, aerial.eyePosition[1] - ey, aerial.eyePosition[2] - ez, aerial.eyeRadiusMeters ?? aerial.params[0]);
        }
        const local = light.local;
        if (local.length > 0) {
          const { position } = this.localArrays;
          for (let index = 0; index < local.length; index++) {
            const lamp = local[index];
            const at = index * 4;
            position[at] = lamp.position[0] - ex; position[at + 1] = lamp.position[1] - ey; position[at + 2] = lamp.position[2] - ez;
          }
          writeFloatArray(uniformBuffer, cached, "terrainLocalPosition", position);
        }
        cached.lastEyeX = ex;
        cached.lastEyeY = ey;
        cached.lastEyeZ = ez;
      }
      if (aerial) uniformBuffer.setTexture("terrainAerialLut", aerial.lutTexture);
      if (night && map) uniformBuffer.setTexture("terrainNightMap", map.texture);
      return;
    }
    writeFloat4(uniformBuffer, cached, "terrainLightCentre", lighting.centre[0] - ex, lighting.centre[1] - ey, lighting.centre[2] - ez, 0);
    writeFloat4(uniformBuffer, cached, "terrainLightSun", lighting.sunDirection[0], lighting.sunDirection[1], lighting.sunDirection[2], 0);
    writeFloat4(uniformBuffer, cached, "terrainLightMoon", lighting.moonDirection[0], lighting.moonDirection[1], lighting.moonDirection[2], 0);
    writeFloat4(uniformBuffer, cached, "terrainLightSunScale", lighting.sunScale[0], lighting.sunScale[1], lighting.sunScale[2], 0);
    writeFloat4(uniformBuffer, cached, "terrainLightMoonScale", lighting.moonScale[0], lighting.moonScale[1], lighting.moonScale[2], 0);
    const local = light.local;
    writeFloat4(uniformBuffer, cached, "terrainLightAmbient", lighting.ambient[0], lighting.ambient[1], lighting.ambient[2], local.length);
    writeFloatArray(uniformBuffer, cached, "terrainLightTable", lighting.table);
    // The shader reads only the local lights the ambient's w counts: entries past them are left as they were, and none are written without any.
    if (local.length > 0) {
      const { position, direction, factor } = this.localArrays;
      for (let index = 0; index < local.length; index++) {
        const lamp = local[index];
        const at = index * 4;
        position[at] = lamp.position[0] - ex; position[at + 1] = lamp.position[1] - ey; position[at + 2] = lamp.position[2] - ez;
        direction[at] = lamp.direction[0]; direction[at + 1] = lamp.direction[1]; direction[at + 2] = lamp.direction[2]; direction[at + 3] = lamp.cosOuter;
        factor[at] = lamp.factor[0]; factor[at + 1] = lamp.factor[1]; factor[at + 2] = lamp.factor[2]; factor[at + 3] = lamp.cosInner;
      }
      writeFloatArray(uniformBuffer, cached, "terrainLocalPosition", position);
      writeFloatArray(uniformBuffer, cached, "terrainLocalDirection", direction);
      writeFloatArray(uniformBuffer, cached, "terrainLocalFactor", factor);
    }
    const surfaceLit = lighting.surfaceLit;
    if (surfaceLit) {
      writeFloat4(uniformBuffer, cached, "terrainSurfaceDirectDir", surfaceLit.directDirection[0], surfaceLit.directDirection[1], surfaceLit.directDirection[2], surfaceLit.localLightScale);
      writeFloat4(uniformBuffer, cached, "terrainSurfaceDirect", surfaceLit.directColor[0], surfaceLit.directColor[1], surfaceLit.directColor[2], 0);
      writeFloat4(uniformBuffer, cached, "terrainSurfaceSky", surfaceLit.skyColor[0], surfaceLit.skyColor[1], surfaceLit.skyColor[2], 0);
      writeFloat4(uniformBuffer, cached, "terrainSurfaceGround", surfaceLit.groundColor[0], surfaceLit.groundColor[1], surfaceLit.groundColor[2], 0);
    }
    if (aerial) {
      writeFloat4(uniformBuffer, cached, "terrainAerialEye", aerial.eyePosition[0] - ex, aerial.eyePosition[1] - ey, aerial.eyePosition[2] - ez, aerial.eyeRadiusMeters ?? aerial.params[0]);
      writeFloat4(uniformBuffer, cached, "terrainAerialUp", aerial.eyeUp[0], aerial.eyeUp[1], aerial.eyeUp[2], 0);
      writeFloat4(uniformBuffer, cached, "terrainAerialSunDir", aerial.sunDirection[0], aerial.sunDirection[1], aerial.sunDirection[2], 0);
      writeFloat4(uniformBuffer, cached, "terrainAerialParams", aerial.params[0], aerial.params[1], aerial.params[2], aerial.params[3]);
      uniformBuffer.setTexture("terrainAerialLut", aerial.lutTexture);
    }
    if (night && map) {
      writeFloat4(uniformBuffer, cached, "terrainNightAxisX", night.axes[0][0], night.axes[0][1], night.axes[0][2], 0);
      writeFloat4(uniformBuffer, cached, "terrainNightAxisY", night.axes[1][0], night.axes[1][1], night.axes[1][2], 0);
      writeFloat4(uniformBuffer, cached, "terrainNightAxisZ", night.axes[2][0], night.axes[2][1], night.axes[2][2], 0);
      writeFloat4(uniformBuffer, cached, "terrainNightWindow", map.x, map.y, 2 ** map.zoom, map.tiles);
      writeFloat4(uniformBuffer, cached, "terrainNightLight", night.light[0], night.light[1], night.light[2], night.floor);
      writeFloat4(uniformBuffer, cached, "terrainNightPicture", night.picture[0], night.picture[1], night.picture[2], night.switchSine ?? LAMPS_ALWAYS_ON);
      uniformBuffer.setTexture("terrainNightMap", map.texture);
    }
    cached.lastVersion = light.version;
    cached.lastEyeX = ex;
    cached.lastEyeY = ey;
    cached.lastEyeZ = ez;
  }

  override getCustomCode(shaderType: string, shaderLanguage: ShaderLanguage = ShaderLanguage.GLSL): { [pointName: string]: string } | null {
    if (shaderType !== "fragment") return null;
    const wgsl = shaderLanguage === ShaderLanguage.WGSL;
    const engine = this._material.getScene().getEngine() as { isWebGPU?: boolean; webGLVersion?: number };
    const walkTable = !engine.isWebGPU && engine.webGLVersion === 1;
    const definitions = { CUSTOM_FRAGMENT_DEFINITIONS: wgsl ? WGSL_DEFINITIONS : glslDefinitions(walkTable) };
    const position = wgsl ? "fragmentInputs.vPositionW" : "vPositionW";
    const at = `terrainLightAt(${position})`;
    const u = wgsl ? "uniforms." : "";
    // With night lights, the lamps' light joins the factor and the satellite's picture is added after it.
    const night = wgsl
      ? `var terrainNight = terrainNightRadiance(${position});\n#ifdef TERRAIN_OCEAN_MASK\nterrainNight = terrainNight * (1.0 - terrainOceanMaskFactor);\n#endif`
      : `float terrainNight = terrainNightRadiance(${position});\n#ifdef TERRAIN_OCEAN_MASK\nterrainNight *= (1.0 - terrainOceanMaskFactor);\n#endif`;
    const lit = `(${at} + terrainNight * ${u}terrainNightLight.rgb)`;
    const shown = `terrainNight * ${u}terrainNightPicture.rgb`;
    const gamma = float(DISPLAY_GAMMA);
    const inverse = float(1 / DISPLAY_GAMMA);
    // The PBR shader: unlit terrain scales albedo before lights; lit PBR terrain replaces camera-altitude lights with surface-anchored lighting.
    if (this.linearColour) {
      const litPbrCode = wgsl
        ? `#if defined(TERRAIN_LIGHT_LIT) && !defined(UNLIT)
{
  let terrainUp = normalize(${position} - uniforms.terrainLightCentre.xyz);
  let terrainL = uniforms.terrainSurfaceDirectDir.xyz;
  let terrainNdotL = max(dot(normalW, terrainL), 0.0);
  let terrainHemi = dot(normalW, terrainUp) * 0.5 + 0.5;
  let terrainHemiLight = mix(uniforms.terrainSurfaceGround.rgb, uniforms.terrainSurfaceSky.rgb, terrainHemi);
  let terrainDiffLight = uniforms.terrainSurfaceDirect.rgb * (terrainNdotL * 0.31830988618) + terrainHemiLight + terrainSurfaceLocalLight(${position}, normalW);
  finalDiffuse = max(terrainDiffLight * surfaceAlbedo, vec3f(0.0)) * uniforms.vLightingIntensity.x * ambientOcclusionForDirectDiffuse;
#ifdef SPECULARTERM
  var terrainSpec = vec3f(0.0);
  if (terrainNdotL > 0.0) {
    let terrainNdotV = max(dot(normalW, viewDirectionW), 1e-4);
    let terrainHalf = normalize(terrainL + viewDirectionW);
    let terrainNdotH = max(dot(normalW, terrainHalf), 0.0);
    let terrainVdotH = max(dot(viewDirectionW, terrainHalf), 0.0);
    let terrainA = max(alphaG, 0.001);
    let terrainA2 = terrainA * terrainA;
    let terrainDenom = terrainNdotH * terrainNdotH * (terrainA2 - 1.0) + 1.0;
    let terrainD = terrainA2 / max(3.14159265 * terrainDenom * terrainDenom, 1e-7);
    let terrainGV = terrainNdotL * sqrt(terrainNdotV * terrainNdotV * (1.0 - terrainA2) + terrainA2);
    let terrainGL = terrainNdotV * sqrt(terrainNdotL * terrainNdotL * (1.0 - terrainA2) + terrainA2);
    let terrainV = 0.5 / max(terrainGV + terrainGL, 1e-5);
    let terrainPow = pow(max(1.0 - terrainVdotH, 0.0), 5.0);
    let terrainF = reflectivityOut.colorReflectanceF0 + (vec3f(1.0) - reflectivityOut.colorReflectanceF0) * terrainPow;
    terrainSpec = max(uniforms.terrainSurfaceDirect.rgb * (terrainNdotL * terrainD * terrainV) * terrainF, vec3f(0.0));
  }
  finalSpecularScaled = terrainSpec * uniforms.vLightingIntensity.x * uniforms.vLightingIntensity.w;
#if defined(ENVIRONMENTBRDF) && defined(MS_BRDF_ENERGY_CONSERVATION)
  finalSpecularScaled *= coloredEnergyConservationFactor;
#endif
#endif
}
#endif`
        : `#if defined(TERRAIN_LIGHT_LIT) && !defined(UNLIT)
{
  vec3 terrainUp = normalize(${position} - terrainLightCentre.xyz);
  vec3 terrainL = terrainSurfaceDirectDir.xyz;
  float terrainNdotL = max(dot(normalW, terrainL), 0.0);
  float terrainHemi = dot(normalW, terrainUp) * 0.5 + 0.5;
  vec3 terrainHemiLight = mix(terrainSurfaceGround.rgb, terrainSurfaceSky.rgb, terrainHemi);
  vec3 terrainDiffLight = terrainSurfaceDirect.rgb * (terrainNdotL * 0.31830988618) + terrainHemiLight + terrainSurfaceLocalLight(${position}, normalW);
  finalDiffuse = max(terrainDiffLight * surfaceAlbedo, vec3(0.0)) * vLightingIntensity.x * ambientOcclusionForDirectDiffuse;
#ifdef SPECULARTERM
  vec3 terrainSpec = vec3(0.0);
  if (terrainNdotL > 0.0) {
    float terrainNdotV = max(dot(normalW, viewDirectionW), 1e-4);
    vec3 terrainHalf = normalize(terrainL + viewDirectionW);
    float terrainNdotH = max(dot(normalW, terrainHalf), 0.0);
    float terrainVdotH = max(dot(viewDirectionW, terrainHalf), 0.0);
    float terrainA = max(alphaG, 0.001);
    float terrainA2 = terrainA * terrainA;
    float terrainDenom = terrainNdotH * terrainNdotH * (terrainA2 - 1.0) + 1.0;
    float terrainD = terrainA2 / max(3.14159265 * terrainDenom * terrainDenom, 1e-7);
    float terrainGV = terrainNdotL * sqrt(terrainNdotV * terrainNdotV * (1.0 - terrainA2) + terrainA2);
    float terrainGL = terrainNdotV * sqrt(terrainNdotL * terrainNdotL * (1.0 - terrainA2) + terrainA2);
    float terrainV = 0.5 / max(terrainGV + terrainGL, 1e-5);
    float terrainPow = pow(max(1.0 - terrainVdotH, 0.0), 5.0);
    vec3 terrainF = reflectivityOut.colorReflectanceF0 + (vec3(1.0) - reflectivityOut.colorReflectanceF0) * terrainPow;
    terrainSpec = max(terrainSurfaceDirect.rgb * (terrainNdotL * terrainD * terrainV) * terrainF, vec3(0.0));
  }
  finalSpecularScaled = terrainSpec * vLightingIntensity.x * vLightingIntensity.w;
#if defined(ENVIRONMENTBRDF) && defined(MS_BRDF_ENERGY_CONSERVATION)
  finalSpecularScaled *= coloredEnergyConservationFactor;
#endif
#endif
}
#endif`;
      return {
        ...definitions,
        CUSTOM_FRAGMENT_MAIN_BEGIN: `#ifdef TERRAIN_LIGHT
#ifdef TERRAIN_LAMP_ALPHA
${wgsl ? `var terrainLampShare: f32 = 0.0;` : `float terrainLampShare = 0.0;`}
#endif
#ifdef TERRAIN_HDR_UNCLAMPED
${wgsl ? `var terrainHdrLinear: vec3f = vec3f(0.0);` : `vec3 terrainHdrLinear = vec3(0.0);`}
#endif
#endif`,
        CUSTOM_FRAGMENT_BEFORE_LIGHTS: `#if defined(TERRAIN_LIGHT) && !defined(TERRAIN_LIGHT_LIT)
#ifdef TERRAIN_NIGHT_LIGHTS
${night}
#ifdef TERRAIN_LAMP_ALPHA
${wgsl
    ? `{ let tPhys = surfaceAlbedo * ${at}; let tLamp = surfaceAlbedo * (terrainNight * ${u}terrainNightLight.rgb) + ${shown}; let tTot = tPhys + tLamp; let tTotL = dot(tTot, vec3f(0.2126, 0.7152, 0.0722)); terrainLampShare = select(0.0, clamp(dot(tLamp, vec3f(0.2126, 0.7152, 0.0722)) / tTotL, 0.0, 1.0), tTotL > 1e-7); surfaceAlbedo = tTot; }`
    : `{ vec3 tPhys = surfaceAlbedo * ${at}; vec3 tLamp = surfaceAlbedo * (terrainNight * ${u}terrainNightLight.rgb) + ${shown}; vec3 tTot = tPhys + tLamp; float tTotL = dot(tTot, vec3(0.2126, 0.7152, 0.0722)); terrainLampShare = tTotL > 1e-7 ? clamp(dot(tLamp, vec3(0.2126, 0.7152, 0.0722)) / tTotL, 0.0, 1.0) : 0.0; surfaceAlbedo = tTot; }`}
#else
surfaceAlbedo = surfaceAlbedo * ${lit} + ${shown};
#endif
#else
${wgsl ? `surfaceAlbedo = surfaceAlbedo * ${at};` : `surfaceAlbedo *= ${at};`}
#endif
#endif`,
        CUSTOM_FRAGMENT_BEFORE_FINALCOLORCOMPOSITION: litPbrCode,
        CUSTOM_FRAGMENT_BEFORE_FOG: `#ifdef TERRAIN_LIGHT
#if defined(TERRAIN_AERIAL_PERSPECTIVE) || defined(TERRAIN_FOG)
#ifdef TERRAIN_LAMP_ALPHA
${wgsl
    ? `{ let tPreL = dot(max(finalColor.rgb, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722)); let tPost = terrainApplyAir(finalColor.rgb, ${position}); let tPostL = dot(max(tPost, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722)); terrainLampShare = terrainLampShare * select(1.0, clamp(tPreL / tPostL, 0.0, 1.0), tPostL > 1e-7); finalColor = vec4f(tPost, finalColor.a); }`
    : `{ float tPreL = dot(max(finalColor.rgb, vec3(0.0)), vec3(0.2126, 0.7152, 0.0722)); vec3 tPost = terrainApplyAir(finalColor.rgb, ${position}); float tPostL = dot(max(tPost, vec3(0.0)), vec3(0.2126, 0.7152, 0.0722)); terrainLampShare *= tPostL > 1e-7 ? clamp(tPreL / tPostL, 0.0, 1.0) : 1.0; finalColor.rgb = tPost; }`}
#else
${wgsl
    ? `finalColor = vec4f(terrainApplyAir(finalColor.rgb, ${position}), finalColor.a);`
    : `finalColor.rgb = terrainApplyAir(finalColor.rgb, ${position});`}
#endif
#endif
#ifdef TERRAIN_LDR_ENCODE
${wgsl
    ? `{ let ldrLin = max(finalColor.rgb, vec3f(0.0)); let ldrPow = pow(ldrLin, vec3f(0.85)); finalColor = vec4f(ldrPow / (ldrPow + vec3f(0.554784736)), finalColor.a); }`
    : `{ vec3 ldrLin = max(finalColor.rgb, vec3(0.0)); vec3 ldrPow = pow(ldrLin, vec3(0.85)); finalColor.rgb = ldrPow / (ldrPow + vec3(0.554784736)); }`}
#endif
#ifdef TERRAIN_HDR_UNCLAMPED
${wgsl
    ? `terrainHdrLinear = max(finalColor.rgb, vec3f(0.0));`
    : `terrainHdrLinear = max(finalColor.rgb, vec3(0.0));`}
#endif
#ifdef TERRAIN_LAMP_ALPHA
${wgsl
    ? `if (finalColor.a >= 0.99 && terrainLampShare > 0.0) { finalColor = vec4f(finalColor.rgb, 1.0 - 0.4 * terrainLampShare); }`
    : `if (finalColor.a >= 0.99 && terrainLampShare > 0.0) { finalColor.a = 1.0 - 0.4 * terrainLampShare; }`}
#endif
#endif`,
        CUSTOM_FRAGMENT_BEFORE_FRAGCOLOR: `#ifdef TERRAIN_LIGHT
#if defined(TERRAIN_HDR_UNCLAMPED) && !defined(IMAGEPROCESSINGPOSTPROCESS)
${wgsl
    ? `{ let tHdrEnc = select(vec3f(0.0), pow(max(terrainHdrLinear, vec3f(1e-30)), vec3f(${inverse})), terrainHdrLinear > vec3f(0.0));
#ifdef PREMULTIPLYALPHA
finalColor = vec4f(tHdrEnc * finalColor.a, finalColor.a);
#else
finalColor = vec4f(tHdrEnc, finalColor.a);
#endif
}`
    : `{ vec3 tHdrEnc = mix(vec3(0.0), pow(max(terrainHdrLinear, vec3(1e-30)), vec3(${inverse})), step(vec3(1e-30), terrainHdrLinear));
#ifdef PREMULTIPLYALPHA
finalColor.rgb = tHdrEnc * finalColor.a;
#else
finalColor.rgb = tHdrEnc;
#endif
}`}
#endif
#endif`,
      };
    }
    // The standard material holds colour display-encoded, and decodes it before exposure: a sum is made of decoded colour.
    return {
      ...definitions,
      CUSTOM_FRAGMENT_MAIN_BEGIN: `#ifdef TERRAIN_LIGHT
#ifdef TERRAIN_LAMP_ALPHA
${wgsl ? `var terrainLampShare: f32 = 0.0;` : `float terrainLampShare = 0.0;`}
#endif
#endif`,
      CUSTOM_FRAGMENT_UPDATE_DIFFUSE: `#ifdef TERRAIN_LIGHT
#ifdef TERRAIN_NIGHT_LIGHTS
${night}
#ifdef TERRAIN_LAMP_ALPHA
${wgsl
    ? `{ let tAlbedo = pow(max(baseColor.rgb, vec3f(0.0)), vec3f(${gamma})); let tPhys = tAlbedo * ${at}; let tLamp = tAlbedo * (terrainNight * ${u}terrainNightLight.rgb) + ${shown}; let tTot = tPhys + tLamp; let tTotL = dot(tTot, vec3f(0.2126, 0.7152, 0.0722)); terrainLampShare = select(0.0, clamp(dot(tLamp, vec3f(0.2126, 0.7152, 0.0722)) / tTotL, 0.0, 1.0), tTotL > 1e-7); baseColor = vec4f(pow(max(tTot, vec3f(0.0)), vec3f(${inverse})), baseColor.a); }`
    : `{ vec3 tAlbedo = pow(max(baseColor.rgb, vec3(0.0)), vec3(${gamma})); vec3 tPhys = tAlbedo * ${at}; vec3 tLamp = tAlbedo * (terrainNight * ${u}terrainNightLight.rgb) + ${shown}; vec3 tTot = tPhys + tLamp; float tTotL = dot(tTot, vec3(0.2126, 0.7152, 0.0722)); terrainLampShare = tTotL > 1e-7 ? clamp(dot(tLamp, vec3(0.2126, 0.7152, 0.0722)) / tTotL, 0.0, 1.0) : 0.0; baseColor.rgb = pow(max(tTot, vec3(0.0)), vec3(${inverse})); }`}
#else
${wgsl
    ? `baseColor = vec4f(pow(pow(baseColor.rgb, vec3f(${gamma})) * ${lit} + ${shown}, vec3f(${inverse})), baseColor.a);`
    : `baseColor.rgb = pow(pow(baseColor.rgb, vec3(${gamma})) * ${lit} + ${shown}, vec3(${inverse}));`}
#endif
#else
${wgsl
    ? `baseColor = vec4f(baseColor.rgb * pow(${at}, vec3f(${inverse})), baseColor.a);`
    : `baseColor.rgb *= pow(${at}, vec3(${inverse}));`}
#endif
#endif`,
      CUSTOM_FRAGMENT_BEFORE_FOG: `#ifdef TERRAIN_LIGHT
#if defined(TERRAIN_AERIAL_PERSPECTIVE) || defined(TERRAIN_FOG)
#ifdef TERRAIN_LAMP_ALPHA
${wgsl
    ? `{ let tPre = pow(max(color.rgb, vec3f(0.0)), vec3f(${gamma})); let tPreL = dot(tPre, vec3f(0.2126, 0.7152, 0.0722)); let tPost = max(terrainApplyAir(tPre, ${position}), vec3f(0.0)); let tPostL = dot(tPost, vec3f(0.2126, 0.7152, 0.0722)); terrainLampShare = terrainLampShare * select(1.0, clamp(tPreL / tPostL, 0.0, 1.0), tPostL > 1e-7); color = vec4f(pow(tPost, vec3f(${inverse})), color.a); }`
    : `{ vec3 tPre = pow(max(color.rgb, vec3(0.0)), vec3(${gamma})); float tPreL = dot(tPre, vec3(0.2126, 0.7152, 0.0722)); vec3 tPost = max(terrainApplyAir(tPre, ${position}), vec3(0.0)); float tPostL = dot(tPost, vec3(0.2126, 0.7152, 0.0722)); terrainLampShare *= tPostL > 1e-7 ? clamp(tPreL / tPostL, 0.0, 1.0) : 1.0; color.rgb = pow(tPost, vec3(${inverse})); }`}
#else
${wgsl
    ? `color = vec4f(pow(max(terrainApplyAir(pow(max(color.rgb, vec3f(0.0)), vec3f(${gamma})), ${position}), vec3f(0.0)), vec3f(${inverse})), color.a);`
    : `color.rgb = pow(max(terrainApplyAir(pow(max(color.rgb, vec3(0.0)), vec3(${gamma})), ${position}), vec3(0.0)), vec3(${inverse}));`}
#endif
#endif
#ifdef TERRAIN_LDR_ENCODE
${wgsl
    ? `{ let ldrLin = pow(max(color.rgb, vec3f(0.0)), vec3f(${gamma})); let ldrPow = pow(ldrLin, vec3f(0.85)); color = vec4f(pow(ldrPow / (ldrPow + vec3f(0.554784736)), vec3f(${inverse})), color.a); }`
    : `{ vec3 ldrLin = pow(max(color.rgb, vec3(0.0)), vec3(${gamma})); vec3 ldrPow = pow(ldrLin, vec3(0.85)); color.rgb = pow(ldrPow / (ldrPow + vec3(0.554784736)), vec3(${inverse})); }`}
#endif
#ifdef TERRAIN_LAMP_ALPHA
${wgsl
    ? `if (color.a >= 0.99 && terrainLampShare > 0.0) { color = vec4f(color.rgb, 1.0 - 0.4 * terrainLampShare); }`
    : `if (color.a >= 0.99 && terrainLampShare > 0.0) { color.a = 1.0 - 0.4 * terrainLampShare; }`}
#endif
#endif`,
    };
  }

  override dispose(forceDisposeTextures?: boolean): void {
    this.light.plugins.delete(this);
    super.dispose(forceDisposeTextures);
  }

  override getClassName(): string {
    return "TerrainLightMaterialPlugin";
  }
}

  return { MaterialPlugin: TerrainLightMaterialPlugin, setTerrainLighting, setTerrainNightLightMap, getTerrainNightLightMap, setTerrainLocalLights,
    getTerrainLighting, getTerrainLocalLights, terrainLightFactor, isUnlitMaterial, followTerrainLight,
    createMaterialPlugin: material => new TerrainLightMaterialPlugin(material),
  };
}
