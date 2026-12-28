import {
  MaterialDefines, MaterialPluginBase, ShaderLanguage, Vector3,
  type BaseTexture, type Material, type Scene, type TransformNode, type UniformBuffer,
} from "@babylonjs/core";
import { isMaterialOfClass } from "./imagery/terrainLightPlugin.js";
import { terrainStrokeShader, type TerrainStrokeStyle } from "./terrainStrokes.js";

/** A local, north-up texture projected directly onto whichever map geometry is visible.
 * All coordinates use metres in the optional rigid world root's local frame.
 * The caller owns the texture and clears the layer before disposing it.
 */
export interface TerrainDecal {
  readonly texture: BaseTexture;
  readonly root: TransformNode | null;
  readonly center: Vector3;
  /** Unit vectors along the texture's increasing U and V axes. */
  readonly right: Vector3;
  readonly down: Vector3;
  readonly spanMeters: number;
  /** When supplied, texture is the nearest-filtered output of packTerrainStrokes. */
  readonly strokes?: TerrainStrokeStyle;
}

interface Layer {
  decal: TerrainDecal | null;
  plugins: Set<TerrainDecalPlugin>;
  drawingTargets: boolean;
}

const layers = new WeakMap<Scene, Layer>();
function layerFor(scene: Scene): Layer {
  const existing = layers.get(scene);
  if (existing) return existing;
  const layer: Layer = { decal: null, plugins: new Set(), drawingTargets: false };
  layers.set(scene, layer);
  // Keep the annotation out of environment probes and offscreen lighting passes.
  scene.onBeforeRenderTargetsRenderObservable?.add(() => { layer.drawingTargets = true; });
  scene.onAfterRenderTargetsRenderObservable?.add(() => { layer.drawingTargets = false; });
  return layer;
}

/** True once a compatible map material has registered with this scene. */
export function hasTerrainDecalSurface(scene: Scene): boolean {
  return !!layers.get(scene)?.plugins.size;
}

/** One texture and one projection per scene. Moving or repainting it never recompiles a shader. */
export function setTerrainDecal(scene: Scene, decal: TerrainDecal | null): void {
  if (decal && !(Number.isFinite(decal.spanMeters) && decal.spanMeters > 0)) throw new Error("Invalid terrain decal extent");
  const layer = layerFor(scene);
  if (layer.decal === decal) return;
  const toggle = !!layer.decal !== !!decal || !!layer.decal?.strokes !== !!decal?.strokes;
  layer.decal = decal;
  for (const plugin of layer.plugins) plugin.changed(toggle);
  scene.resetCachedMaterial();
}

const NAME = "TerrainDecal";
const NAMES = ["terrainDecalCenter", "terrainDecalU", "terrainDecalV",
  "terrainStrokeParams", "terrainStrokeNormal", "terrainStrokeHover", "terrainStrokeSelected"];
class DecalDefines extends MaterialDefines {
  TERRAIN_DECAL = false;
  TERRAIN_STROKES = false;
}

class TerrainDecalPlugin extends MaterialPluginBase {
  private readonly layer: Layer;
  private readonly scratch = new Vector3();

  constructor(material: Material) {
    // Above the base map's lighting. The region inspector still draws above it.
    super(material, NAME, 350, new DecalDefines(), true, true);
    this.layer = layerFor(material.getScene());
    this.layer.plugins.add(this);
  }

  changed(toggle: boolean) {
    if (toggle) this.markAllDefinesAsDirty();
    if (this._material.isFrozen) this._material.markDirty();
  }

  override isCompatible(language: ShaderLanguage) {
    return language === ShaderLanguage.GLSL || language === ShaderLanguage.WGSL;
  }

  override prepareDefines(defines: DecalDefines) {
    defines.TERRAIN_DECAL = !!this.layer.decal;
    defines.TERRAIN_STROKES = !!this.layer.decal?.strokes;
  }

  override getSamplers(samplers: string[]) {
    samplers.push("terrainDecalMap");
  }

  override getUniforms(language: ShaderLanguage = ShaderLanguage.GLSL) {
    const declare = (name: string) => language === ShaderLanguage.WGSL
      ? "uniform " + name + ": vec4f;" : "uniform vec4 " + name + ";";
    return {
      ubo: NAMES.map(name => ({ name, size: 4, type: "vec4" })),
      fragment: "#ifdef TERRAIN_DECAL\n" + NAMES.map(declare).join("\n") + "\n#endif",
    };
  }

  override bindForSubMesh(buffer: UniformBuffer) {
    const decal = this.layer.decal;
    if (!decal) return;
    buffer.setTexture("terrainDecalMap", decal.texture);
    const world = decal.root?.getWorldMatrix();
    const eye = this._material.getScene().floatingOriginOffset;
    const v = this.scratch;
    if (world) Vector3.TransformCoordinatesToRef(decal.center, world, v);
    else v.copyFrom(decal.center);
    // Use eye-relative positions to retain sub-metre precision. Reject the matching
    // projection on the far side of the planet and skip offscreen probe draws.
    const radius = Math.max(12_000, decal.spanMeters);
    buffer.updateFloat4("terrainDecalCenter", v.x - eye.x, v.y - eye.y, v.z - eye.z,
      this.layer.drawingTargets ? -1 : radius * radius);
    const scale = 1 / decal.spanMeters;
    if (world) Vector3.TransformNormalToRef(decal.right, world, v);
    else v.copyFrom(decal.right);
    buffer.updateFloat4("terrainDecalU", v.x * scale, v.y * scale, v.z * scale, 0);
    if (world) Vector3.TransformNormalToRef(decal.down, world, v);
    else v.copyFrom(decal.down);
    buffer.updateFloat4("terrainDecalV", v.x * scale, v.y * scale, v.z * scale, 0);
    const style = decal.strokes;
    if (style) {
      buffer.updateFloat4("terrainStrokeParams", decal.spanMeters, style.hoveredId, style.selectedId, 0);
      buffer.updateFloat4("terrainStrokeNormal", ...style.normal);
      buffer.updateFloat4("terrainStrokeHover", ...style.hover);
      buffer.updateFloat4("terrainStrokeSelected", ...style.selected);
    }
  }

  override getCustomCode(shader: string, language: ShaderLanguage = ShaderLanguage.GLSL) {
    if (shader !== "fragment") return null;
    const wgsl = language === ShaderLanguage.WGSL;
    const colour = isMaterialOfClass(this._material, "PBRBaseMaterial") ? "finalColor" : "color";
    const definitions = wgsl
      ? "var terrainDecalMapSampler: sampler;\nvar terrainDecalMap: texture_2d<f32>;"
      : "uniform sampler2D terrainDecalMap;";
    const body = wgsl
      ? `let decalOffset = fragmentInputs.vPositionW - uniforms.terrainDecalCenter.xyz;
let decalUV = vec2f(0.5) + vec2f(dot(decalOffset, uniforms.terrainDecalU.xyz), dot(decalOffset, uniforms.terrainDecalV.xyz));
#ifdef TERRAIN_STROKES
let decalDx = dpdx(decalUV) * uniforms.terrainStrokeParams.x;
let decalDy = dpdy(decalUV) * uniforms.terrainStrokeParams.x;
#endif
if (dot(decalOffset, decalOffset) < uniforms.terrainDecalCenter.w) {
  if (all(decalUV >= vec2f(0.0)) && all(decalUV <= vec2f(1.0))) {
#ifdef TERRAIN_STROKES
    let paint = strokePaint(decalUV, decalDx, decalDy);
#else
    let paint = textureSampleLevel(terrainDecalMap, terrainDecalMapSampler, decalUV, 0.0);
#endif
#ifdef IMAGEPROCESSINGPOSTPROCESS
    let ink = pow(paint.rgb, vec3f(2.2));
#else
    let ink = paint.rgb;
#endif
    ${colour} = vec4f(mix(${colour}.rgb, ink, paint.a), ${colour}.a);
  }
}`
      : `vec3 decalOffset = vPositionW - terrainDecalCenter.xyz;
vec2 decalUV = vec2(0.5) + vec2(dot(decalOffset, terrainDecalU.xyz), dot(decalOffset, terrainDecalV.xyz));
#ifdef TERRAIN_STROKES
vec2 decalDx = dFdx(decalUV) * terrainStrokeParams.x;
vec2 decalDy = dFdy(decalUV) * terrainStrokeParams.x;
#endif
if (dot(decalOffset, decalOffset) < terrainDecalCenter.w) {
  if (all(greaterThanEqual(decalUV, vec2(0.0))) && all(lessThanEqual(decalUV, vec2(1.0)))) {
#ifdef TERRAIN_STROKES
    vec4 paint = strokePaint(decalUV, decalDx, decalDy);
#else
    vec4 paint = texture2D(terrainDecalMap, decalUV);
#endif
#ifdef IMAGEPROCESSINGPOSTPROCESS
    vec3 ink = pow(paint.rgb, vec3(2.2));
#else
    vec3 ink = paint.rgb;
#endif
    ${colour}.rgb = mix(${colour}.rgb, ink, paint.a);
  }
}`;
    return {
      CUSTOM_FRAGMENT_DEFINITIONS: "#ifdef TERRAIN_DECAL\n" + definitions + terrainStrokeShader(wgsl) + "\n#endif",
      CUSTOM_FRAGMENT_BEFORE_FRAGCOLOR: "#ifdef TERRAIN_DECAL\n" + body + "\n#endif",
    };
  }

  override getClassName() { return "TerrainDecalPlugin"; }

  override dispose(forceDisposeTextures?: boolean) {
    this.layer.plugins.delete(this);
    super.dispose(forceDisposeTextures);
  }
}

/** Attach before a terrain material's first compilation. No shader sampling when inactive. */
export function attachTerrainDecal(material: Material) {
  if (material.pluginManager?.getPlugin(NAME)) return;
  new TerrainDecalPlugin(material);
}
