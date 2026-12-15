/**
 * Opt-in terrain slope/hillshade shading (`map.terrain.hillshade`, default off)
 * for 2D basemaps (`StandardMaterial`) and Google Photorealistic 3D Tiles
 * (`PBRBaseMaterial`). Computes geometric surface normals in screen space from
 * `vPositionW` derivatives (zero extra vertex buffers) and evaluates classic
 * NW-315° / 45°-elevation cartographic relief shading before terrain light.
 */
import {
  MaterialDefines,
  MaterialPluginBase,
  ShaderLanguage,
  type Material,
  type Scene,
  type UniformBuffer,
} from "@babylonjs/core";
import { isMaterialOfClass } from "./terrainLightPlugin.js";

export { TERRAIN_HILLSHADE_ID } from "../../settings/catalogue/terrainHillshade.js";
const PLUGIN_NAME = "TerrainHillshade";
const DEFAULT_STRENGTH = 0.34;

class TerrainHillshadeDefines extends MaterialDefines {
  TERRAIN_HILLSHADE = false;
}

interface SceneHillshade {
  enabled: boolean;
  strength: number;
  plugins: Set<TerrainHillshadeMaterialPlugin>;
}

const SCENE_HILLSHADES = new WeakMap<Scene, SceneHillshade>();

function sceneHillshade(scene: Scene | null | undefined): SceneHillshade | null {
  if (!scene || typeof scene !== "object") return null;
  let state = SCENE_HILLSHADES.get(scene);
  if (!state) {
    state = { enabled: false, strength: DEFAULT_STRENGTH, plugins: new Set() };
    SCENE_HILLSHADES.set(scene, state);
  }
  return state;
}

const GLSL_DEFINITIONS = `#ifdef TERRAIN_HILLSHADE
float terrainHillshadeFactor(vec3 posW, vec3 centreW) {
  vec3 dx = dFdx(posW);
  vec3 dy = dFdy(posW);
  vec3 n = cross(dx, dy);
  float nLen = length(n);
  if (nLen < 1e-6) return 1.0;
  n /= nLen;
  vec3 radial = posW - centreW;
  float rLen = length(radial);
  vec3 up = rLen > 1.0 ? radial / rLen : vec3(0.0, 1.0, 0.0);
  if (dot(n, up) < 0.0) n = -n;
  vec3 northPole = vec3(0.0, 0.0, 1.0);
  vec3 east = cross(northPole, up);
  float eLen = length(east);
  east = eLen > 1e-4 ? east / eLen : vec3(1.0, 0.0, 0.0);
  vec3 north = normalize(cross(up, east));
  // Cartographic NW (315 deg) azimuth, 45 deg elevation illumination.
  vec3 sun = normalize(-0.5 * east + 0.5 * north + 0.70710678 * up);
  float shade = clamp(dot(n, sun), 0.0, 1.0);
  return 1.0 + (shade - 0.70710678) * terrainHillshadeParams.w * 2.2;
}
#endif`;

const WGSL_DEFINITIONS = `#ifdef TERRAIN_HILLSHADE
fn terrainHillshadeFactor(posW: vec3f, centreW: vec3f) -> f32 {
  let dx = dpdx(posW);
  let dy = dpdy(posW);
  var n = cross(dx, dy);
  let nLen = length(n);
  if (nLen < 1e-6) { return 1.0; }
  n = n / nLen;
  let radial = posW - centreW;
  let rLen = length(radial);
  let up = select(vec3f(0.0, 1.0, 0.0), radial / rLen, rLen > 1.0);
  if (dot(n, up) < 0.0) { n = -n; }
  let eastRaw = cross(vec3f(0.0, 0.0, 1.0), up);
  let eLen = length(eastRaw);
  let east = select(vec3f(1.0, 0.0, 0.0), eastRaw / eLen, eLen > 1e-4);
  let north = normalize(cross(up, east));
  let sun = normalize(-0.5 * east + 0.5 * north + 0.70710678 * up);
  let shade = clamp(dot(n, sun), 0.0, 1.0);
  return 1.0 + (shade - 0.70710678) * uniforms.terrainHillshadeParams.w * 2.2;
}
#endif`;

/**
 * Dual GLSL + WGSL terrain relief shading plugin (priority 275: after imagery
 * and raster overlays, before terrain lighting). Zero shader cost when disabled.
 */
export class TerrainHillshadeMaterialPlugin extends MaterialPluginBase {
  private readonly state: SceneHillshade | null;

  constructor(material: Material) {
    super(material, PLUGIN_NAME, 275, new TerrainHillshadeDefines(), true, true);
    this.state = sceneHillshade(material.getScene?.());
    this.state?.plugins.add(this);
  }

  private get linearColour(): boolean {
    return isMaterialOfClass(this._material, "PBRBaseMaterial");
  }

  override isCompatible(shaderLanguage: ShaderLanguage): boolean {
    return shaderLanguage === ShaderLanguage.GLSL || shaderLanguage === ShaderLanguage.WGSL;
  }

  override prepareDefines(defines: TerrainHillshadeDefines): void {
    defines.TERRAIN_HILLSHADE = Boolean(this.state?.enabled);
  }

  override getUniforms(shaderLanguage: ShaderLanguage = ShaderLanguage.GLSL) {
    const wgsl = shaderLanguage === ShaderLanguage.WGSL;
    return {
      ubo: [{ name: "terrainHillshadeParams", size: 4, type: "vec4" }],
      fragment: `#ifdef TERRAIN_HILLSHADE\n${wgsl ? "uniform terrainHillshadeParams: vec4f;" : "uniform vec4 terrainHillshadeParams;"}\n#endif`,
    };
  }

  override bindForSubMesh(uniformBuffer: UniformBuffer): void {
    if (!this.state?.enabled) return;
    const eye = this._material.getScene?.()?.floatingOriginOffset;
    uniformBuffer.updateFloat4(
      "terrainHillshadeParams",
      -(eye?.x ?? 0),
      -(eye?.y ?? 0),
      -(eye?.z ?? 0),
      this.state.strength,
    );
  }

  override getCustomCode(shaderType: string, shaderLanguage: ShaderLanguage = ShaderLanguage.GLSL): { [pointName: string]: string } | null {
    if (shaderType !== "fragment") return null;
    const wgsl = shaderLanguage === ShaderLanguage.WGSL;
    if (this.linearColour) {
      return {
        CUSTOM_FRAGMENT_DEFINITIONS: wgsl ? WGSL_DEFINITIONS : GLSL_DEFINITIONS,
        CUSTOM_FRAGMENT_BEFORE_LIGHTS: wgsl
          ? `#if defined(TERRAIN_HILLSHADE) && !defined(TERRAIN_OCEAN)
let terrainHillshadeMul = clamp(terrainHillshadeFactor(fragmentInputs.vPositionW, uniforms.terrainHillshadeParams.xyz), 0.45, 1.45);
surfaceAlbedo = clamp(surfaceAlbedo * terrainHillshadeMul, vec3f(0.0), vec3f(1.0));
#endif`
          : `#if defined(TERRAIN_HILLSHADE) && !defined(TERRAIN_OCEAN)
float terrainHillshadeMul = clamp(terrainHillshadeFactor(vPositionW, terrainHillshadeParams.xyz), 0.45, 1.45);
surfaceAlbedo = clamp(surfaceAlbedo * terrainHillshadeMul, 0.0, 1.0);
#endif`,
      };
    }
    return {
      CUSTOM_FRAGMENT_DEFINITIONS: wgsl ? WGSL_DEFINITIONS : GLSL_DEFINITIONS,
      CUSTOM_FRAGMENT_UPDATE_DIFFUSE: wgsl
        ? `#if defined(TERRAIN_HILLSHADE) && !defined(TERRAIN_OCEAN)
let terrainHillshadeMul = clamp(terrainHillshadeFactor(fragmentInputs.vPositionW, uniforms.terrainHillshadeParams.xyz), 0.55, 1.32);
baseColor = vec4f(clamp(baseColor.rgb * terrainHillshadeMul, vec3f(0.0), vec3f(1.0)), baseColor.a);
#endif`
        : `#if defined(TERRAIN_HILLSHADE) && !defined(TERRAIN_OCEAN)
float terrainHillshadeMul = clamp(terrainHillshadeFactor(vPositionW, terrainHillshadeParams.xyz), 0.55, 1.32);
baseColor.rgb = clamp(baseColor.rgb * terrainHillshadeMul, 0.0, 1.0);
#endif`,
    };
  }

  markDefinesDirty(): void {
    this.markAllDefinesAsDirty();
    const mat = this._material as Material & { isFrozen?: boolean; markDirty?: () => void };
    if (mat.isFrozen) mat.markDirty?.();
  }

  override dispose(forceDisposeTextures?: boolean): void {
    this.state?.plugins.delete(this);
    super.dispose(forceDisposeTextures);
  }

  override getClassName(): string {
    return "TerrainHillshadeMaterialPlugin";
  }
}

export function attachTerrainHillshade(material: Material): boolean {
  if (typeof (material as Material & { getScene?: unknown }).getScene !== "function") return false;
  if (material.pluginManager?.getPlugin(PLUGIN_NAME)) return false;
  new TerrainHillshadeMaterialPlugin(material);
  return true;
}

export function setTerrainHillshadeEnabled(scene: Scene, enabled: boolean, strength = DEFAULT_STRENGTH): boolean {
  const state = sceneHillshade(scene);
  if (!state) return false;
  const clampedStrength = Number.isFinite(strength) ? Math.max(0, Math.min(1, strength)) : DEFAULT_STRENGTH;
  const changed = state.enabled !== enabled || !Object.is(state.strength, clampedStrength);
  if (!changed) return false;
  const definesChanged = state.enabled !== enabled;
  state.enabled = enabled;
  state.strength = clampedStrength;
  if (definesChanged) {
    for (const plugin of state.plugins) plugin.markDefinesDirty();
  }
  scene.resetCachedMaterial?.();
  return true;
}

export function isTerrainHillshadeEnabled(scene: Scene): boolean {
  return Boolean(SCENE_HILLSHADES.get(scene)?.enabled);
}
