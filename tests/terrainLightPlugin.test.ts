import { FreeCamera } from "@babylonjs/core/Cameras/freeCamera.js";
import { NullEngine } from "@babylonjs/core/Engines/nullEngine.js";
import { OpenPBRMaterial } from "@babylonjs/core/Materials/PBR/openpbrMaterial.js";
import { PBRMaterial } from "@babylonjs/core/Materials/PBR/pbrMaterial.js";
import { PBRMetallicRoughnessMaterial } from "@babylonjs/core/Materials/PBR/pbrMetallicRoughnessMaterial.js";
import type { BaseTexture } from "@babylonjs/core/Materials/Textures/baseTexture.js";
import type { Material } from "@babylonjs/core/Materials/material.js";
import { ShaderLanguage } from "@babylonjs/core/Materials/shaderLanguage.js";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial.js";
import type { UniformBuffer } from "@babylonjs/core/Materials/uniformBuffer.js";
import { Vector3 } from "@babylonjs/core/Maths/math.vector.js";
import { Scene } from "@babylonjs/core/scene.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEG_TO_RAD, geodeticToEcef, WGS84_E2 } from "../src/camera/cameraMath.js";
import { mercatorXY, nightPixelAt } from "@foss-earth/sky";
import { GROUND_LIGHT_LEAST_SINE, GROUND_LIGHT_SAMPLES, groundLightTableElevationDeg, groundLightWeight } from "@foss-earth/sky";
import { isMaterialOfClass, TERRAIN_LOCAL_LIGHTS_MAX, type TerrainLighting, type TerrainLocalLight, type TerrainNightLighting, type TerrainNightLightMap } from "../src/babylon/imagery/terrainLightPlugin.js";
import { GROUND_LIGHT_TABLE, MERCATOR_MAX_LAT_DEG, NIGHT_RADIANCE_UNITS, groundLightAt } from "@foss-earth/sky";
import { createTerrainLightingFixture } from "../fixtures/composition/terrainLightHost.js";
const { MaterialPlugin: TerrainLightMaterialPlugin, followTerrainLight, getTerrainLighting, getTerrainLocalLights,
  getTerrainNightLightMap, isUnlitMaterial, setTerrainLighting, setTerrainLocalLights, setTerrainNightLightMap, terrainLightFactor } =
  createTerrainLightingFixture({ GROUND_LIGHT_TABLE, GROUND_LIGHT_SAMPLES, GROUND_LIGHT_LEAST_SINE, MERCATOR_MAX_LAT_DEG, NIGHT_RADIANCE_UNITS, groundLightAt });

const engines: NullEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.dispose();
});

function scene(): Scene {
  const engine = new NullEngine();
  engines.push(engine);
  return new Scene(engine);
}

const DEG = Math.PI / 180;

/** A table that holds e^(elevation / 10°): easy to read back, times what the table's light is held over. */
function table(): Float32Array {
  const values = new Float32Array(GROUND_LIGHT_SAMPLES * 4);
  for (let index = 0; index < GROUND_LIGHT_SAMPLES; index++) {
    const value = groundLightTableElevationDeg(index) / 10;
    values.set([value, value, value, 0], index * 4);
  }
  return values;
}

/** Lighting with the Earth's centre at the origin and the Sun along +Z. */
function lighting(overrides: Partial<TerrainLighting> = {}): TerrainLighting {
  return {
    perPoint: true,
    centre: [0, 0, 0],
    sunDirection: [0, 0, 1],
    moonDirection: [0, 0, -1],
    sunScale: [1, 1, 1],
    moonScale: [0, 0, 0],
    ambient: [0.001, 0.001, 0.001],
    table: table(),
    ...overrides,
  };
}

/** A point on a sphere of radius 6.4e6 where the Sun along +Z stands at an elevation, degrees. */
const pointUnderSun = (elevationDeg: number): [number, number, number] =>
  [6.4e6 * Math.cos(elevationDeg * DEG), 0, 6.4e6 * Math.sin(elevationDeg * DEG)];

/** Night lights in the Earth's own axes, the lamps' light and picture distinct in each band, above a floor of 0.5. */
const NIGHT: TerrainNightLighting = {
  axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
  light: [0.1, 0.2, 0.3],
  picture: [0.01, 0.02, 0.03],
  floor: 0.5,
};

/** A night lights' map: the texture is only passed on, so any object stands for it. */
function nightMap(overrides: Partial<TerrainNightLightMap> = {}): TerrainNightLightMap {
  return { texture: { name: "night-lights" } as BaseTexture, zoom: 6, x: 11, y: 19, tiles: 8, ...overrides };
}

/** The shader code Babylon builds from a material's plugins, given a template with every injection point. */
function injected(material: Material): string {
  const manager = material.pluginManager as unknown as { _injectCustomCode(eventData: unknown, existing: unknown): (shaderType: string, code: string) => string };
  return manager._injectCustomCode({}, undefined)("fragment", [
    "#define CUSTOM_FRAGMENT_DEFINITIONS",
    "void main() {",
    "#define CUSTOM_FRAGMENT_UPDATE_DIFFUSE",
    "#define CUSTOM_FRAGMENT_BEFORE_LIGHTS",
    "}",
  ].join("\n"));
}

describe("terrain light", () => {
  it("is one light for the scene: switching it on, off or between per point and one factor recompiles, and nothing else does", () => {
    const target = scene();
    const plugin = new TerrainLightMaterialPlugin(new StandardMaterial("terrain", target));
    const dirty = vi.spyOn(plugin, "markAllDefinesAsDirty");
    expect(getTerrainLighting(target)).toBeNull();
    expect(setTerrainLighting(target, null)).toBe(false);
    const day = lighting();
    expect(setTerrainLighting(target, day)).toBe(true);
    expect(dirty).toHaveBeenCalledTimes(1);
    expect(setTerrainLighting(target, day)).toBe(false);
    // Dusk deepening is a new light of the same kind: uniforms, not a shader.
    expect(setTerrainLighting(target, lighting({ sunScale: [0.5, 0.5, 0.5] }))).toBe(true);
    expect(dirty).toHaveBeenCalledTimes(1);
    expect(setTerrainLighting(target, lighting({ perPoint: false }))).toBe(true);
    expect(dirty).toHaveBeenCalledTimes(2);
    expect(setTerrainLighting(target, null)).toBe(true);
    expect(dirty).toHaveBeenCalledTimes(3);
    // Each scene has its own.
    const other = scene();
    setTerrainLighting(other, day);
    expect(getTerrainLighting(target)).toBeNull();
  });

  it("registers its shader code for the material it is on, PBR or standard, before its own fields exist", () => {
    // Babylon collects a plugin's injection points while the base class is being constructed. A PBR
    // material's must be the albedo's, which the unlit path of Google 3D Tiles reads; reading a field
    // there once gave every material the standard one's, and unlit tiles stayed lit at night.
    const target = scene();
    const pbr = new PBRMaterial("tile", target);
    pbr.unlit = true;
    expect(followTerrainLight(pbr)).toBe(true);
    const pbrCode = injected(pbr);
    expect(pbrCode).toContain("surfaceAlbedo *= terrainLightAt(vPositionW);");
    expect(pbrCode).toContain("vec3 terrainGroundLight(float mu)");
    expect(pbrCode).not.toContain("baseColor.rgb *=");
    const standard = new StandardMaterial("raster", target);
    new TerrainLightMaterialPlugin(standard);
    const standardCode = injected(standard);
    expect(standardCode).toContain(`baseColor.rgb *= pow(terrainLightAt(vPositionW), vec3(${1 / 2.2}));`);
    expect(standardCode).not.toContain("surfaceAlbedo");
  });

  it("leaves the shader untouched without a light, and declares its uniforms in both shader languages", () => {
    const target = scene();
    const plugin = new TerrainLightMaterialPlugin(new StandardMaterial("terrain", target));
    const defines = { TERRAIN_LIGHT: true, TERRAIN_LIGHT_PER_POINT: true, TERRAIN_NIGHT_LIGHTS: true, TERRAIN_LIGHT_LIT: true, TERRAIN_AERIAL_PERSPECTIVE: true, TERRAIN_FOG: true, TERRAIN_LDR_ENCODE: true, TERRAIN_HDR_UNCLAMPED: true, TERRAIN_LAMP_ALPHA: true };
    plugin.prepareDefines(defines as never);
    expect(defines).toEqual({ TERRAIN_LIGHT: false, TERRAIN_LIGHT_PER_POINT: false, TERRAIN_NIGHT_LIGHTS: false, TERRAIN_LIGHT_LIT: false, TERRAIN_AERIAL_PERSPECTIVE: false, TERRAIN_FOG: false, TERRAIN_LDR_ENCODE: false, TERRAIN_HDR_UNCLAMPED: false, TERRAIN_LAMP_ALPHA: false });
    setTerrainLighting(target, lighting());
    setTerrainLocalLights(target, [{ position: [0, 0, 0], direction: [0, -1, 0], cosInner: 0.9, cosOuter: 0.8, factor: [1, 1, 1] }]);
    plugin.prepareDefines(defines as never);
    expect(defines).toEqual({ TERRAIN_LIGHT: true, TERRAIN_LIGHT_PER_POINT: true, TERRAIN_NIGHT_LIGHTS: false, TERRAIN_LIGHT_LIT: false, TERRAIN_AERIAL_PERSPECTIVE: false, TERRAIN_FOG: false, TERRAIN_LDR_ENCODE: false, TERRAIN_HDR_UNCLAMPED: false, TERRAIN_LAMP_ALPHA: false });

    expect(plugin.getCustomCode("vertex")).toBeNull();
    for (const language of [ShaderLanguage.GLSL, ShaderLanguage.WGSL]) {
      const code = plugin.getCustomCode("fragment", language)!;
      expect(Object.keys(code).sort()).toEqual(["CUSTOM_FRAGMENT_BEFORE_FOG", "CUSTOM_FRAGMENT_DEFINITIONS", "CUSTOM_FRAGMENT_MAIN_BEGIN", "CUSTOM_FRAGMENT_UPDATE_DIFFUSE"]);
      // All of it inside the define: without a light the shader is as it was.
      for (const text of Object.values(code)) {
        expect(text.startsWith("#ifdef TERRAIN_LIGHT\n")).toBe(true);
        expect(text.endsWith("\n#endif")).toBe(true);
      }
    }
    expect(plugin.getCustomCode("fragment", ShaderLanguage.WGSL)!.CUSTOM_FRAGMENT_UPDATE_DIFFUSE)
      .toContain("baseColor = vec4f(baseColor.rgb * pow(terrainLightAt(fragmentInputs.vPositionW)");
    const uniforms = plugin.getUniforms(ShaderLanguage.GLSL);
    expect(uniforms.ubo.find(uniform => uniform.name === "terrainLightTable")).toEqual({ name: "terrainLightTable", size: 4, type: "vec4", arraySize: GROUND_LIGHT_SAMPLES });
    expect(uniforms.fragment).toContain(`uniform vec4 terrainLightTable[${GROUND_LIGHT_SAMPLES}];`);
    expect(plugin.getUniforms(ShaderLanguage.WGSL).fragment).toContain(`uniform terrainLightTable: array<vec4f, ${GROUND_LIGHT_SAMPLES}>;`);
    expect(plugin.isCompatible(ShaderLanguage.GLSL)).toBe(true);
    expect(plugin.isCompatible(ShaderLanguage.WGSL)).toBe(true);
    // It runs after the imagery atlas plugin, whose colour it scales.
    expect(plugin.priority).toBeGreaterThan(200);
  });

  it("walks the table on WebGL 1, which may index a uniform array only by a loop's index, and reads it directly elsewhere", () => {
    const target = scene();
    const plugin = new TerrainLightMaterialPlugin(new StandardMaterial("terrain", target));
    const engine = target.getEngine() as unknown as { webGLVersion: number };
    Object.defineProperty(engine, "webGLVersion", { value: 1, configurable: true });
    const walked = plugin.getCustomCode("fragment", ShaderLanguage.GLSL)!.CUSTOM_FRAGMENT_DEFINITIONS;
    expect(walked).toContain(`for (int i = 0; i < ${GROUND_LIGHT_SAMPLES - 1}; i++)`);
    Object.defineProperty(engine, "webGLVersion", { value: 2, configurable: true });
    const indexed = plugin.getCustomCode("fragment", ShaderLanguage.GLSL)!.CUSTOM_FRAGMENT_DEFINITIONS;
    expect(indexed).toContain("terrainLightTable[index].rgb");
    expect(indexed).not.toContain(`for (int i = 0; i < ${GROUND_LIGHT_SAMPLES - 1}; i++)`);
    // Each of them, and the WGSL, gives the table's light back what it is held over: the sine of the body's height.
    const held = `* max(mu, ${GROUND_LIGHT_LEAST_SINE}));`;
    for (const code of [walked, indexed, plugin.getCustomCode("fragment", ShaderLanguage.WGSL)!.CUSTOM_FRAGMENT_DEFINITIONS]) expect(code).toContain(held);
  });

  it("lights each point by the Sun's height there, from the table, faded out below its first sample", () => {
    const light = lighting();
    const at = (elevation: number) => terrainLightFactor(light, [], pointUnderSun(elevation))[0];
    // The table's e^(elevation / 10), times the sine of the height above its fine steps and of their end below, plus the
    // night sky; between samples, the logarithm is interpolated.
    const weight = (elevation: number) => groundLightWeight(Math.sin(elevation * DEG));
    expect(weight(30)).toBeCloseTo(0.5, 12);
    expect(weight(4.5)).toBe(GROUND_LIGHT_LEAST_SINE);
    expect(weight(-40)).toBe(GROUND_LIGHT_LEAST_SINE);
    expect(GROUND_LIGHT_LEAST_SINE).toBeCloseTo(Math.sin(12 * DEG), 12);
    expect(at(30)).toBeCloseTo(Math.exp(3) * 0.5 + 0.001, 6);
    expect(at(4.5)).toBeCloseTo(Math.exp(0.45) * GROUND_LIGHT_LEAST_SINE + 0.001, 6);
    expect(at(5.25)).toBeCloseTo(Math.exp(0.525) * GROUND_LIGHT_LEAST_SINE + 0.001, 6);
    expect(at(-17.9)).toBeCloseTo(Math.exp(-1.8) * GROUND_LIGHT_LEAST_SINE + 0.001, 2);
    expect(at(-25)).toBeCloseTo(0.001, 9);
    // The Moon is the same table at its own height, at its own scale; one factor everywhere is the ambient alone.
    const withMoon = lighting({ moonDirection: [0, 0, 1], moonScale: [2, 2, 2] });
    expect(terrainLightFactor(withMoon, [], pointUnderSun(30))[0] / (3 * Math.exp(3) * 0.5 + 0.001)).toBeCloseTo(1, 6);
    const single = lighting({ perPoint: false, ambient: [0.25, 0.5, 1] });
    expect(terrainLightFactor(single, [], pointUnderSun(30))).toEqual([0.25, 0.5, 1]);
    expect(terrainLightFactor(single, [], pointUnderSun(-60))).toEqual([0.25, 0.5, 1]);
  });

  it("adds local lights by the inverse square, their beam's edge and the ground's slope towards them", () => {
    const ground = pointUnderSun(-60);
    const up: [number, number, number] = [ground[0] / 6.4e6, ground[1] / 6.4e6, ground[2] / 6.4e6];
    const above = (meters: number): [number, number, number] => [ground[0] + up[0] * meters, ground[1] + up[1] * meters, ground[2] + up[2] * meters];
    const night = lighting({ ambient: [0, 0, 0] });
    const beam = (position: [number, number, number], cosInner: number, cosOuter: number): TerrainLocalLight => ({
      position, direction: [-up[0], -up[1], -up[2]], cosInner, cosOuter, factor: [100, 100, 100],
    });
    // Straight down from 10 m: 100 / 10².
    expect(terrainLightFactor(night, [beam(above(10), 0.99, 0.95)], ground)[0]).toBeCloseTo(1, 6);
    expect(terrainLightFactor(night, [beam(above(20), 0.99, 0.95)], ground)[0]).toBeCloseTo(0.25, 6);
    // 50 m along level ground: outside the beam, nothing; from a lamp lighting every way, the inverse square times the slope's cosine.
    const off = [ground[0], ground[1] + 50, ground[2]] as [number, number, number];
    expect(terrainLightFactor(night, [beam(above(10), 0.99, 0.95)], off)[0]).toBe(0);
    const target = scene();
    setTerrainLocalLights(target, [beam(above(10), -1, -1)]);
    const [lamp] = getTerrainLocalLights(target);
    expect(lamp.cosInner).toBeGreaterThan(lamp.cosOuter);
    const squared = 10 * 10 + 50 * 50;
    expect(terrainLightFactor(night, [lamp], off)[0]).toBeCloseTo((100 / squared) * (10 / Math.sqrt(squared)), 6);
    expect(getTerrainLocalLights(scene())).toHaveLength(0);
  });

  it("binds the light's uniforms to every terrain material, and its local lights after them", () => {
    const target = scene();
    const plugin = new TerrainLightMaterialPlugin(new StandardMaterial("a", target));
    const buffer = { updateFloat4: vi.fn(), updateFloatArray: vi.fn() };
    plugin.bindForSubMesh(buffer as unknown as UniformBuffer);
    expect(buffer.updateFloat4).not.toHaveBeenCalled();
    const light = lighting({ sunScale: [3, 2, 1] });
    setTerrainLighting(target, light);
    setTerrainLocalLights(target, [{ position: [1, 2, 3], direction: [0, -1, 0], cosInner: 0.9, cosOuter: 0.8, factor: [4, 5, 6] }]);
    plugin.bindForSubMesh(buffer as unknown as UniformBuffer);
    expect(buffer.updateFloat4).toHaveBeenCalledWith("terrainLightSunScale", 3, 2, 1, 0);
    expect(buffer.updateFloat4).toHaveBeenCalledWith("terrainLightCentre", 0, 0, 0, 0);
    expect(buffer.updateFloatArray).toHaveBeenCalledWith("terrainLightTable", light.table);
    const factors = buffer.updateFloatArray.mock.calls.find(([name]) => name === "terrainLocalFactor")![1] as Float32Array;
    expect([...factors.slice(0, 4)].map(value => Math.round(value * 10) / 10)).toEqual([4, 5, 6, 0.9]);
    // With large-world rendering the shader's positions are relative to the eye, and so are the places given to it.
    const large = new Scene(target.getEngine(), { useFloatingOrigin: true });
    const largePlugin = new TerrainLightMaterialPlugin(new StandardMaterial("b", large));
    setTerrainLighting(large, lighting({ centre: [10, 20, 30] }));
    setTerrainLocalLights(large, [{ position: [1, 2, 3], direction: [0, -1, 0], cosInner: 0.9, cosOuter: 0.8, factor: [4, 5, 6] }]);
    large.activeCamera = new FreeCamera("eye", new Vector3(1, 1, 1), large);
    large.activeCamera.getViewMatrix(true);
    const offset = { updateFloat4: vi.fn(), updateFloatArray: vi.fn() };
    largePlugin.bindForSubMesh(offset as unknown as UniformBuffer);
    expect(offset.updateFloat4).toHaveBeenCalledWith("terrainLightCentre", 9, 19, 29, 0);
    expect([...(offset.updateFloatArray.mock.calls.find(([name]) => name === "terrainLocalPosition")![1] as Float32Array).slice(0, 3)]).toEqual([0, 1, 2]);
    // A tile taken away is forgotten.
    const dirty = vi.spyOn(plugin, "markAllDefinesAsDirty");
    plugin.dispose();
    setTerrainLighting(target, null);
    expect(dirty).not.toHaveBeenCalled();
  });

  it("counts its local lights in a uniform: their number changing recompiles nothing, and the shader stops at it", () => {
    const target = scene();
    const plugin = new TerrainLightMaterialPlugin(new StandardMaterial("terrain", target));
    setTerrainLighting(target, lighting({ ambient: [0.1, 0.2, 0.3] }));
    const dirty = vi.spyOn(plugin, "markAllDefinesAsDirty");
    const lamp = (x: number): TerrainLocalLight => ({ position: [x, 2, 3], direction: [0, -1, 0], cosInner: 0.9, cosOuter: 0.8, factor: [4, 5, 6] });
    const buffer = { updateFloat4: vi.fn(), updateFloatArray: vi.fn() };
    const bind = () => {
      buffer.updateFloat4.mockClear(); buffer.updateFloatArray.mockClear();
      plugin.bindForSubMesh(buffer as unknown as UniformBuffer);
      const ambient = buffer.updateFloat4.mock.calls.find(([name]) => name === "terrainLightAmbient");
      return { count: ambient?.[4] as number | undefined, arrays: buffer.updateFloatArray.mock.calls.map(([name]) => name as string).filter(name => name.startsWith("terrainLocal")) };
    };
    // None: a count of none, and no arrays.
    expect(bind()).toEqual({ count: 0, arrays: [] });
    expect(setTerrainLocalLights(target, [lamp(1), lamp(2)])).toBe(true);
    expect(bind()).toEqual({ count: 2, arrays: ["terrainLocalPosition", "terrainLocalDirection", "terrainLocalFactor"] });
    // Going back to none is the count alone: the shader reads no entry past it.
    expect(setTerrainLocalLights(target, [])).toBe(true);
    expect(bind()).toEqual({ count: 0, arrays: [] });
    expect(setTerrainLocalLights(target, [])).toBe(false);
    expect(setTerrainLocalLights(target, [lamp(1), lamp(2), lamp(3), lamp(4), lamp(5)])).toBe(true);
    expect(bind().count).toBe(4);
    expect(dirty).not.toHaveBeenCalled();
    // Every shader loops to the most there can be, and stops at the count.
    const engine = target.getEngine() as unknown as { webGLVersion: number };
    Object.defineProperty(engine, "webGLVersion", { value: 1, configurable: true });
    const walked = plugin.getCustomCode("fragment", ShaderLanguage.GLSL)!.CUSTOM_FRAGMENT_DEFINITIONS;
    Object.defineProperty(engine, "webGLVersion", { value: 2, configurable: true });
    const indexed = plugin.getCustomCode("fragment", ShaderLanguage.GLSL)!.CUSTOM_FRAGMENT_DEFINITIONS;
    for (const code of [walked, indexed]) {
      expect(code).toContain(`for (int i = 0; i < ${TERRAIN_LOCAL_LIGHTS_MAX}; i++) {\n    if (float(i) >= terrainLightAmbient.w) break;`);
    }
    const wgsl = plugin.getCustomCode("fragment", ShaderLanguage.WGSL)!.CUSTOM_FRAGMENT_DEFINITIONS;
    expect(wgsl).toContain(`for (var i = 0; i < ${TERRAIN_LOCAL_LIGHTS_MAX}; i++) {\n    if (f32(i) >= uniforms.terrainLightAmbient.w) { break; }`);
    for (const code of [walked, indexed, wgsl]) expect(code).not.toContain("TERRAIN_LOCAL_LIGHTS");
  });

  it("attaches terrain lighting once to unlit materials and lit PBR terrain materials, and grounds lit PBR when surfaceLit is set", () => {
    const target = scene();
    const unlit = new PBRMaterial("unlit tile", target);
    unlit.unlit = true;
    const unlitStandard = new StandardMaterial("unlit standard", target);
    unlitStandard.disableLighting = true;
    const lit = new PBRMaterial("lit tile", target);
    const litStandard = new StandardMaterial("lit standard", target);
    expect(isUnlitMaterial(unlit)).toBe(true);
    expect(isUnlitMaterial(unlitStandard)).toBe(true);
    expect(isUnlitMaterial(lit)).toBe(false);
    expect(isUnlitMaterial(litStandard)).toBe(false);

    expect(followTerrainLight(unlit)).toBe(true);
    expect(followTerrainLight(unlit)).toBe(false);
    expect(followTerrainLight(unlitStandard)).toBe(true);
    expect(followTerrainLight(lit)).toBe(true);
    expect(followTerrainLight(lit)).toBe(false);
    expect(followTerrainLight(litStandard)).toBe(false);
    expect(unlit.pluginManager?.getPlugin("TerrainLight")).toBeInstanceOf(TerrainLightMaterialPlugin);
    const litPlugin = lit.pluginManager?.getPlugin("TerrainLight") as InstanceType<typeof TerrainLightMaterialPlugin>;
    expect(litPlugin).toBeInstanceOf(TerrainLightMaterialPlugin);

    // Without surfaceLit, lit PBR stays untouched (TERRAIN_LIGHT and TERRAIN_LIGHT_LIT both false).
    const defines = { TERRAIN_LIGHT: false, TERRAIN_LIGHT_PER_POINT: false, TERRAIN_NIGHT_LIGHTS: false, TERRAIN_LIGHT_LIT: false, TERRAIN_AERIAL_PERSPECTIVE: false, TERRAIN_FOG: false, TERRAIN_LDR_ENCODE: false, TERRAIN_HDR_UNCLAMPED: false, TERRAIN_LAMP_ALPHA: false };
    setTerrainLighting(target, lighting());
    litPlugin.prepareDefines(defines as never);
    expect(defines).toEqual({ TERRAIN_LIGHT: false, TERRAIN_LIGHT_PER_POINT: false, TERRAIN_NIGHT_LIGHTS: false, TERRAIN_LIGHT_LIT: false, TERRAIN_AERIAL_PERSPECTIVE: false, TERRAIN_FOG: false, TERRAIN_LDR_ENCODE: false, TERRAIN_HDR_UNCLAMPED: false, TERRAIN_LAMP_ALPHA: false });

    // With surfaceLit, lit PBR enables TERRAIN_LIGHT_LIT and emits surface-anchored GLSL + WGSL lighting.
    setTerrainLighting(target, lighting({
      surfaceLit: { directDirection: [0, 0, 1], directColor: [2, 2, 2], skyColor: [0.3, 0.4, 0.5], groundColor: [0.1, 0.1, 0.1], localLightScale: 1 },
    }));
    litPlugin.prepareDefines(defines as never);
    expect(defines).toEqual({ TERRAIN_LIGHT: true, TERRAIN_LIGHT_PER_POINT: false, TERRAIN_NIGHT_LIGHTS: false, TERRAIN_LIGHT_LIT: true, TERRAIN_AERIAL_PERSPECTIVE: false, TERRAIN_FOG: false, TERRAIN_LDR_ENCODE: false, TERRAIN_HDR_UNCLAMPED: false, TERRAIN_LAMP_ALPHA: false });
    expect(litPlugin.getCustomCode("fragment", ShaderLanguage.GLSL)!.CUSTOM_FRAGMENT_BEFORE_FINALCOLORCOMPOSITION)
      .toContain("terrainSurfaceDirect.rgb");
    expect(litPlugin.getCustomCode("fragment", ShaderLanguage.WGSL)!.CUSTOM_FRAGMENT_BEFORE_FINALCOLORCOMPOSITION)
      .toContain("uniforms.terrainSurfaceDirect.rgb");
  });

  it("knows Babylon's PBR materials, and classes derived from them, by name without importing them", () => {
    const target = scene();
    class TileMaterial extends PBRMaterial { override getClassName(): string { return "TileMaterial"; } }
    const derived = new TileMaterial("derived", target);
    derived.unlit = true;
    const cases: [Material, string, boolean][] = [
      [new PBRMaterial("pbr", target), "PBRMaterial", true],
      [new PBRMaterial("pbr", target), "PBRBaseMaterial", true],
      [new PBRMetallicRoughnessMaterial("metallic", target), "PBRBaseMaterial", true],
      [new PBRMetallicRoughnessMaterial("metallic", target), "PBRMaterial", false],
      [new OpenPBRMaterial("open", target), "PBRBaseMaterial", false],
      [new StandardMaterial("standard", target), "PBRBaseMaterial", false],
      [derived, "PBRMaterial", true],
      [derived, "PBRBaseMaterial", true],
    ];
    expect(cases.map(([material, name]) => isMaterialOfClass(material, name))).toEqual(cases.map(([, , expected]) => expected));
    expect(isUnlitMaterial(derived)).toBe(true);
    expect(isUnlitMaterial(new PBRMetallicRoughnessMaterial("metallic", target))).toBe(false);
  });

  it("reads night lights only with a light that has them and a map, and recompiles only when that changes", () => {
    const target = scene();
    const plugin = new TerrainLightMaterialPlugin(new StandardMaterial("terrain", target));
    const dirty = vi.spyOn(plugin, "markAllDefinesAsDirty");
    const defines = { TERRAIN_LIGHT: false, TERRAIN_LIGHT_PER_POINT: false, TERRAIN_NIGHT_LIGHTS: false };
    setTerrainLighting(target, lighting());
    expect(dirty).toHaveBeenCalledTimes(1);
    const map = nightMap();
    // A map without night lights in the light, or the light's without a map, is no shader's business.
    expect(setTerrainNightLightMap(target, map)).toBe(true);
    expect(getTerrainNightLightMap(target)).toBe(map);
    expect(dirty).toHaveBeenCalledTimes(1);
    plugin.prepareDefines(defines as never);
    expect(defines.TERRAIN_NIGHT_LIGHTS).toBe(false);
    expect(setTerrainLighting(target, lighting({ night: NIGHT }))).toBe(true);
    expect(dirty).toHaveBeenCalledTimes(2);
    plugin.prepareDefines(defines as never);
    expect(defines.TERRAIN_NIGHT_LIGHTS).toBe(true);
    // The same map again is nothing; a window moved or a new texture is uniforms.
    expect(setTerrainNightLightMap(target, nightMap({ texture: map.texture }))).toBe(false);
    expect(setTerrainNightLightMap(target, nightMap({ texture: map.texture, x: 12 }))).toBe(true);
    expect(setTerrainLighting(target, lighting({ night: { ...NIGHT, floor: 1 } }))).toBe(true);
    expect(dirty).toHaveBeenCalledTimes(2);
    expect(setTerrainNightLightMap(target, null)).toBe(true);
    expect(dirty).toHaveBeenCalledTimes(3);
    plugin.prepareDefines(defines as never);
    expect(defines.TERRAIN_NIGHT_LIGHTS).toBe(false);
    const samplers: string[] = [];
    plugin.getSamplers(samplers);
    expect(samplers).toEqual(["terrainNightMap", "terrainAerialLut"]);
  });

  it("adds the lamps' light to the factor and the satellite's picture after it, in both shader languages", () => {
    const target = scene();
    const standard = new TerrainLightMaterialPlugin(new StandardMaterial("raster", target));
    const pbr = new TerrainLightMaterialPlugin(new PBRMaterial("tile", target));
    const glsl = standard.getCustomCode("fragment", ShaderLanguage.GLSL)!;
    expect(glsl.CUSTOM_FRAGMENT_UPDATE_DIFFUSE).toContain(`#ifdef TERRAIN_NIGHT_LIGHTS
float terrainNight = terrainNightRadiance(vPositionW);
#ifdef TERRAIN_OCEAN_MASK
terrainNight *= (1.0 - terrainOceanMaskFactor);
#endif
#ifdef TERRAIN_LAMP_ALPHA`);
    expect(glsl.CUSTOM_FRAGMENT_UPDATE_DIFFUSE).toContain(`baseColor.rgb = pow(pow(baseColor.rgb, vec3(2.2)) * (terrainLightAt(vPositionW) + terrainNight * terrainNightLight.rgb) + terrainNight * terrainNightPicture.rgb, vec3(${1 / 2.2}));`);
    // Without night lights, the shader is as it was.
    expect(glsl.CUSTOM_FRAGMENT_UPDATE_DIFFUSE).toContain(`#else\nbaseColor.rgb *= pow(terrainLightAt(vPositionW), vec3(${1 / 2.2}));\n#endif`);
    expect(pbr.getCustomCode("fragment", ShaderLanguage.GLSL)!.CUSTOM_FRAGMENT_BEFORE_LIGHTS)
      .toContain("surfaceAlbedo = surfaceAlbedo * (terrainLightAt(vPositionW) + terrainNight * terrainNightLight.rgb) + terrainNight * terrainNightPicture.rgb;");
    const wgsl = standard.getCustomCode("fragment", ShaderLanguage.WGSL)!;
    expect(wgsl.CUSTOM_FRAGMENT_UPDATE_DIFFUSE).toContain("var terrainNight = terrainNightRadiance(fragmentInputs.vPositionW);");
    expect(wgsl.CUSTOM_FRAGMENT_UPDATE_DIFFUSE).toContain("+ terrainNight * uniforms.terrainNightPicture.rgb, vec3f(");
    expect(pbr.getCustomCode("fragment", ShaderLanguage.WGSL)!.CUSTOM_FRAGMENT_BEFORE_LIGHTS)
      .toContain("surfaceAlbedo = surfaceAlbedo * (terrainLightAt(fragmentInputs.vPositionW) + terrainNight * uniforms.terrainNightLight.rgb) + terrainNight * uniforms.terrainNightPicture.rgb;");
    // The map and its reading are declared only with night lights; red and green are radiance's high and low bytes in thousandths.
    expect(glsl.CUSTOM_FRAGMENT_DEFINITIONS).toContain("#ifdef TERRAIN_NIGHT_LIGHTS\nuniform sampler2D terrainNightMap;");
    expect(wgsl.CUSTOM_FRAGMENT_DEFINITIONS).toContain("#ifdef TERRAIN_NIGHT_LIGHTS\nvar terrainNightMapSampler: sampler;\nvar terrainNightMap: texture_2d<f32>;");
    for (const code of [glsl.CUSTOM_FRAGMENT_DEFINITIONS, wgsl.CUSTOM_FRAGMENT_DEFINITIONS]) {
      expect(code).toContain("texel.r * 65.28 + texel.g * 0.255");
      expect(code).toContain(`${1 - WGS84_E2} * length(`);
    }
    // Lamps are on, wholly, only where the Sun's height has a sine at most the switch's, in the picture's w.
    expect(glsl.CUSTOM_FRAGMENT_DEFINITIONS).toContain("float on = step(dot(p, terrainLightSun.xyz), terrainNightPicture.w * length(p));");
    expect(glsl.CUSTOM_FRAGMENT_DEFINITIONS).toContain("- terrainNightLight.w, 0.0) * inside * on;");
    expect(wgsl.CUSTOM_FRAGMENT_DEFINITIONS).toContain("let on = step(dot(p, uniforms.terrainLightSun.xyz), uniforms.terrainNightPicture.w * length(p));");
    expect(wgsl.CUSTOM_FRAGMENT_DEFINITIONS).toContain("- uniforms.terrainNightLight.w, 0.0) * inside * on;");
    for (const name of ["terrainNightAxisX", "terrainNightWindow", "terrainNightLight", "terrainNightPicture"]) {
      expect(standard.getUniforms(ShaderLanguage.GLSL).fragment).toContain(`uniform vec4 ${name};`);
    }
  });

  it("places a point of the ground on the night lights' map as the tiles do, and wraps it into its slot", () => {
    // The shader's mapping, step by step: a point in the Earth's axes, its latitude on the ellipsoid and longitude, in tiles of the zoom.
    const zoom = 6;
    const insides: boolean[] = [];
    // One window over Minneapolis, one across the antimeridian at the top of the map.
    for (const window of [{ x: 12, y: 19, tiles: 8 }, { x: 60, y: 0, tiles: 8 }]) for (const [latDeg, lonDeg] of [[44.98, -93.27], [-34.6, -58.4], [0, 0], [60, 179.9], [84, -179.9]]) {
      const { x, y, z } = geodeticToEcef(latDeg * DEG_TO_RAD, lonDeg * DEG_TO_RAD, 0);
      const lat = Math.atan2(z, (1 - WGS84_E2) * Math.hypot(x, y));
      const tile = [(Math.atan2(y, x) / (2 * Math.PI) + 0.5) * 2 ** zoom, (0.5 - Math.log(Math.tan(Math.PI / 4 + lat / 2)) / (2 * Math.PI)) * 2 ** zoom];
      const [mx, my] = mercatorXY(latDeg, lonDeg);
      expect(tile[0] % 2 ** zoom).toBeCloseTo(mx * 2 ** zoom, 9);
      expect(tile[1]).toBeCloseTo(my * 2 ** zoom, 9);
      const pixel = nightPixelAt(latDeg, lonDeg, zoom);
      expect([Math.floor(tile[0]) % 2 ** zoom, Math.floor(tile[1])]).toEqual([pixel.tile.x, pixel.tile.y]);
      // The texture repeats: the coordinate over the tiles across lands in the tile's slot, x mod tiles and y mod tiles.
      const u = tile[0] / window.tiles;
      expect(Math.floor((u - Math.floor(u)) * window.tiles)).toBe(pixel.tile.x % window.tiles);
      // Within the window or not: columns wrap at the antimeridian, rows do not.
      const offset = [((tile[0] - window.x) % 2 ** zoom + 2 ** zoom) % 2 ** zoom, tile[1] - window.y];
      const inside = offset[1] >= 0 && offset[0] <= window.tiles && offset[1] <= window.tiles;
      expect(inside).toBe(((pixel.tile.x - window.x + 64) % 64) < window.tiles && pixel.tile.y >= window.y && pixel.tile.y < window.y + window.tiles);
      insides.push(inside);
    }
    // Minneapolis in the first, 84° N 179.9° W in the second.
    expect(insides.filter(Boolean)).toHaveLength(2);
  });

  it("binds the night lights' uniforms and map with the light, and only when it has both", () => {
    const target = scene();
    const plugin = new TerrainLightMaterialPlugin(new StandardMaterial("a", target));
    const buffer = { updateFloat4: vi.fn(), updateFloatArray: vi.fn(), setTexture: vi.fn() };
    setTerrainLighting(target, lighting({ night: NIGHT }));
    plugin.bindForSubMesh(buffer as unknown as UniformBuffer);
    expect(buffer.setTexture).not.toHaveBeenCalled();
    expect(buffer.updateFloat4.mock.calls.some(([name]) => String(name).startsWith("terrainNight"))).toBe(false);
    const map = nightMap();
    setTerrainNightLightMap(target, map);
    plugin.bindForSubMesh(buffer as unknown as UniformBuffer);
    expect(buffer.updateFloat4).toHaveBeenCalledWith("terrainNightAxisY", 0, 1, 0, 0);
    expect(buffer.updateFloat4).toHaveBeenCalledWith("terrainNightWindow", 11, 19, 64, 8);
    expect(buffer.updateFloat4).toHaveBeenCalledWith("terrainNightLight", 0.1, 0.2, 0.3, 0.5);
    // Without a switch the lamps are on everywhere: no height of the Sun has a sine of 2.
    expect(buffer.updateFloat4).toHaveBeenCalledWith("terrainNightPicture", 0.01, 0.02, 0.03, 2);
    expect(buffer.setTexture).toHaveBeenCalledExactlyOnceWith("terrainNightMap", map.texture);
    setTerrainLighting(target, lighting({ night: { ...NIGHT, switchSine: -0.08 } }));
    plugin.bindForSubMesh(buffer as unknown as UniformBuffer);
    expect(buffer.updateFloat4).toHaveBeenLastCalledWith("terrainNightPicture", 0.01, 0.02, 0.03, -0.08);
  });

  it("writes each terrain-light uniform once per buffer, and again when a component, the effect, or the buffer changes", () => {
    const target = scene();
    const plugin = new TerrainLightMaterialPlugin(new StandardMaterial("a", target));
    const light = lighting({ sunScale: [3, 2, 1], night: NIGHT });
    setTerrainLighting(target, light);
    setTerrainLocalLights(target, [{ position: [1, 2, 3], direction: [0, -1, 0], cosInner: 0.9, cosOuter: 0.8, factor: [4, 5, 6] }]);
    const map = nightMap();
    setTerrainNightLightMap(target, map);
    const buffer = { updateFloat4: vi.fn(), updateFloatArray: vi.fn(), setTexture: vi.fn() };
    plugin.bindForSubMesh(buffer as unknown as UniformBuffer);
    const float4Writes = buffer.updateFloat4.mock.calls.length;
    const arrayWrites = buffer.updateFloatArray.mock.calls.length;
    expect(float4Writes).toBeGreaterThan(0);
    expect(arrayWrites).toBeGreaterThan(0);

    plugin.bindForSubMesh(buffer as unknown as UniformBuffer);
    expect(buffer.updateFloat4).toHaveBeenCalledTimes(float4Writes);
    expect(buffer.updateFloatArray).toHaveBeenCalledTimes(arrayWrites);
    // The map is bound on every submesh. Only the unchanged numbers are skipped.
    expect(buffer.setTexture).toHaveBeenCalledTimes(2);
    expect(buffer.setTexture).toHaveBeenLastCalledWith("terrainNightMap", map.texture);

    const other = { updateFloat4: vi.fn(), updateFloatArray: vi.fn(), setTexture: vi.fn() };
    plugin.bindForSubMesh(other as unknown as UniformBuffer);
    expect(other.updateFloat4).toHaveBeenCalledTimes(float4Writes);
    expect(other.updateFloatArray).toHaveBeenCalledTimes(arrayWrites);
    expect(other.updateFloat4).toHaveBeenCalledWith("terrainLightSunScale", 3, 2, 1, 0);
    expect(other.updateFloatArray).toHaveBeenCalledWith("terrainLightTable", light.table);
    expect(other.setTexture).toHaveBeenCalledExactlyOnceWith("terrainNightMap", map.texture);

    light.sunDirection = [0, 1, 0];
    plugin.bindForSubMesh(buffer as unknown as UniformBuffer);
    expect(buffer.updateFloat4).toHaveBeenCalledTimes(float4Writes + 1);
    expect(buffer.updateFloat4).toHaveBeenLastCalledWith("terrainLightSun", 0, 1, 0, 0);
    expect(buffer.updateFloatArray).toHaveBeenCalledTimes(arrayWrites);

    const table0 = light.table[0];
    light.table[0] = table0 + 1;
    plugin.bindForSubMesh(buffer as unknown as UniformBuffer);
    expect(buffer.updateFloatArray).toHaveBeenCalledTimes(arrayWrites + 1);
    expect(buffer.updateFloatArray).toHaveBeenLastCalledWith("terrainLightTable", light.table);
    expect(buffer.updateFloat4).toHaveBeenCalledTimes(float4Writes + 1);

    setTerrainLocalLights(target, [{ position: [1, 2, 3], direction: [0, -1, 0], cosInner: 0.9, cosOuter: 0.8, factor: [9, 5, 6] }]);
    plugin.bindForSubMesh(buffer as unknown as UniformBuffer);
    expect(buffer.updateFloatArray).toHaveBeenCalledTimes(arrayWrites + 2);
    const packed = buffer.updateFloatArray.mock.calls.at(-1)![1] as Float32Array;
    expect(buffer.updateFloatArray.mock.calls.at(-1)![0]).toBe("terrainLocalFactor");
    expect([...packed.slice(0, 4)].map(value => Math.round(value * 10) / 10)).toEqual([9, 5, 6, 0.9]);

    const shown = { ...light, night: { ...NIGHT, floor: 1.25 } };
    setTerrainLighting(target, shown);
    plugin.bindForSubMesh(buffer as unknown as UniformBuffer);
    expect(buffer.updateFloat4).toHaveBeenCalledTimes(float4Writes + 2);
    expect(buffer.updateFloat4).toHaveBeenLastCalledWith("terrainNightLight", 0.1, 0.2, 0.3, 1.25);

    setTerrainLighting(target, { ...shown, ambient: [0, 0, 0] });
    plugin.bindForSubMesh(buffer as unknown as UniformBuffer);
    expect(buffer.updateFloat4).toHaveBeenLastCalledWith("terrainLightAmbient", 0, 0, 0, 1);
    setTerrainLighting(target, { ...shown, ambient: [-0, 0, 0] });
    plugin.bindForSubMesh(buffer as unknown as UniformBuffer);
    const ambient = buffer.updateFloat4.mock.calls.at(-1)!;
    expect(ambient[0]).toBe("terrainLightAmbient");
    expect(Object.is(ambient[1], -0)).toBe(true);

    const large = new Scene(target.getEngine(), { useFloatingOrigin: true });
    const largePlugin = new TerrainLightMaterialPlugin(new StandardMaterial("b", large));
    setTerrainLighting(large, lighting({ centre: [10, 20, 30] }));
    large.activeCamera = new FreeCamera("eye", new Vector3(1, 1, 1), large);
    large.activeCamera.getViewMatrix(true);
    const offset = { updateFloat4: vi.fn(), updateFloatArray: vi.fn() };
    largePlugin.bindForSubMesh(offset as unknown as UniformBuffer);
    const centreWrites = offset.updateFloat4.mock.calls.length;
    largePlugin.bindForSubMesh(offset as unknown as UniformBuffer);
    expect(offset.updateFloat4).toHaveBeenCalledTimes(centreWrites);
    large.activeCamera.position.set(2, 1, 1);
    large.activeCamera.getViewMatrix(true);
    largePlugin.bindForSubMesh(offset as unknown as UniformBuffer);
    expect(offset.updateFloat4).toHaveBeenCalledTimes(centreWrites + 1);
    expect(offset.updateFloat4).toHaveBeenLastCalledWith("terrainLightCentre", 8, 19, 29, 0);

    const rebound = { _currentEffect: {} as object, updateFloat4: vi.fn(), updateFloatArray: vi.fn(), setTexture: vi.fn() };
    plugin.bindForSubMesh(rebound as unknown as UniformBuffer);
    const reboundFloat4 = rebound.updateFloat4.mock.calls.length;
    const reboundArrays = rebound.updateFloatArray.mock.calls.length;
    expect(reboundFloat4).toBe(float4Writes);
    expect(reboundArrays).toBe(arrayWrites);
    plugin.bindForSubMesh(rebound as unknown as UniformBuffer);
    expect(rebound.updateFloat4).toHaveBeenCalledTimes(reboundFloat4);
    rebound._currentEffect = {};
    plugin.bindForSubMesh(rebound as unknown as UniformBuffer);
    expect(rebound.updateFloat4).toHaveBeenCalledTimes(reboundFloat4 * 2);
    expect(rebound.updateFloatArray).toHaveBeenCalledTimes(reboundArrays * 2);
    expect(rebound.setTexture).toHaveBeenCalledTimes(3);
  });

  it("adds the lamps' light above the floor to the factor it computes for readings", () => {
    const night = lighting({ ambient: [0, 0, 0], night: NIGHT });
    const ground = pointUnderSun(-60);
    expect(terrainLightFactor(night, [], ground)).toEqual([0, 0, 0]);
    expect(terrainLightFactor(night, [], ground, 0.4)).toEqual([0, 0, 0]);
    const lit = terrainLightFactor(night, [], ground, 10.5);
    expect(lit[0]).toBeCloseTo(1, 12);
    expect(lit[1]).toBeCloseTo(2, 12);
    expect(lit[2]).toBeCloseTo(3, 12);
    // Without night lights a radiance changes nothing.
    expect(terrainLightFactor(lighting({ ambient: [0, 0, 0] }), [], ground, 10.5)).toEqual([0, 0, 0]);
  });

  it("switches each place's lamps on where the Sun is at or below the switch's height, and off above it, with nothing between", () => {
    // The Sun's light is left out, with a table whose light is none even in double precision, to see the lamps' alone.
    const dark = new Float32Array(GROUND_LIGHT_SAMPLES * 4).fill(-1000);
    const switched = lighting({ ambient: [0, 0, 0], table: dark, night: { ...NIGHT, switchSine: Math.sin(-4.5 * DEG) } });
    const lamps = (elevation: number): number => terrainLightFactor(switched, [], pointUnderSun(elevation), 10.5)[0];
    expect(lamps(-60)).toBeCloseTo(1, 9);
    expect(lamps(-4.51)).toBeCloseTo(1, 9);
    expect(lamps(-4.49)).toBe(0);
    expect(lamps(-1)).toBe(0);
    expect(lamps(30)).toBe(0);
    // Without a switch, as from a sky that has none, they are on even by day.
    const always = lighting({ ambient: [0, 0, 0], table: dark, night: NIGHT });
    expect(terrainLightFactor(always, [], pointUnderSun(30), 10.5)[0]).toBeCloseTo(1, 9);
  });

  it("enables TERRAIN_AERIAL_PERSPECTIVE only when aerial is set, injects GLSL and WGSL at CUSTOM_FRAGMENT_BEFORE_FOG, and updates uniforms without recompile", () => {
    const target = scene();
    const standard = new StandardMaterial("terrain-ap", target);
    const stdPlugin = new TerrainLightMaterialPlugin(standard);
    const pbr = new PBRMaterial("pbr-ap", target);
    pbr.unlit = true;
    const pbrPlugin = new TerrainLightMaterialPlugin(pbr);
    const dirty = vi.spyOn(stdPlugin, "markAllDefinesAsDirty");
    const fakeTex = {} as never;
    const aerial = {
      lutTexture: fakeTex,
      eyePosition: [0, 0, 15_000_000] as const,
      eyeRadiusMeters: 15_000_000,
      eyeUp: [0, 0, 1] as const,
      sunDirection: [0, 1, 0] as const,
      params: [14_800_000, -0.9, 10, 1] as const,
    };

    setTerrainLighting(target, lighting());
    dirty.mockClear();
    // Turning aerial on recompiles once.
    setTerrainLighting(target, lighting({ aerial }));
    expect(dirty).toHaveBeenCalledTimes(1);
    const defines = { TERRAIN_LIGHT: false, TERRAIN_LIGHT_PER_POINT: false, TERRAIN_NIGHT_LIGHTS: false, TERRAIN_LIGHT_LIT: false, TERRAIN_AERIAL_PERSPECTIVE: false };
    stdPlugin.prepareDefines(defines as never);
    expect(defines.TERRAIN_AERIAL_PERSPECTIVE).toBe(true);
    pbrPlugin.prepareDefines(defines as never);
    expect(defines.TERRAIN_AERIAL_PERSPECTIVE).toBe(true);

    // The view's physical eye and the LUT's sample radius are separate uniforms.
    const buffer = { updateFloat4: vi.fn(), updateFloatArray: vi.fn(), setTexture: vi.fn() };
    stdPlugin.bindForSubMesh(buffer as unknown as UniformBuffer);
    expect(buffer.updateFloat4).toHaveBeenCalledWith("terrainAerialEye", 0, 0, 15_000_000, 15_000_000);
    expect(buffer.updateFloat4).toHaveBeenCalledWith("terrainAerialParams", 14_800_000, -0.9, 10, 1);

    // Moving away from the baked radius neither replaces the texture nor recompiles the effect.
    setTerrainLighting(target, lighting({ aerial: { ...aerial, eyeRadiusMeters: 15_050_000 } }));
    stdPlugin.bindForSubMesh(buffer as unknown as UniformBuffer);
    expect(buffer.updateFloat4).toHaveBeenCalledWith("terrainAerialEye", 0, 0, 15_000_000, 15_050_000);
    expect(dirty).toHaveBeenCalledTimes(1);

    // GLSL & WGSL inject terrainApplyAir in CUSTOM_FRAGMENT_BEFORE_FOG for both StandardMaterial and PBRMaterial.
    expect(stdPlugin.getCustomCode("fragment", ShaderLanguage.GLSL)!.CUSTOM_FRAGMENT_BEFORE_FOG).toContain("terrainApplyAir");
    expect(stdPlugin.getCustomCode("fragment", ShaderLanguage.WGSL)!.CUSTOM_FRAGMENT_BEFORE_FOG).toContain("terrainApplyAir");
    expect(pbrPlugin.getCustomCode("fragment", ShaderLanguage.GLSL)!.CUSTOM_FRAGMENT_BEFORE_FOG).toContain("finalColor.rgb = terrainApplyAir");
    expect(pbrPlugin.getCustomCode("fragment", ShaderLanguage.WGSL)!.CUSTOM_FRAGMENT_BEFORE_FOG).toContain("terrainApplyAir(finalColor.rgb");

    const samplers: string[] = [];
    stdPlugin.getSamplers(samplers);
    expect(samplers).toContain("terrainAerialLut");

    // Both GLSL and WGSL sample the zero-loop phase-factored camera LUT
    // and blend toward the smooth orbital reference surface above 100-300 km.
    const glslDefs = stdPlugin.getCustomCode("fragment", ShaderLanguage.GLSL)!.CUSTOM_FRAGMENT_DEFINITIONS!;
    const wgslDefs = stdPlugin.getCustomCode("fragment", ShaderLanguage.WGSL)!.CUSTOM_FRAGMENT_DEFINITIONS!;
    for (const defs of [glslDefs, wgslDefs]) {
      expect(defs).not.toContain("aerialExpSlabMean");
      expect(defs).toContain("sinTheta");
      expect(defs).toContain("azimuthFraction");
      expect(defs).toContain("orbitBlend");
      expect(defs).toContain("smoothstep(6471000.0, 6671000.0, liveRadius)");
      expect(defs).toContain("terrainAerialParams.w > 1.5");
      expect(defs).toContain("dot(closest - along * viewDir, sunDir)");
      expect(defs).toContain("0.6 * surfaceSun / (0.2 + abs(surfaceSun))");
      expect(defs).toContain("surfaceRow, 48.0, 5.0, 0.5 + 0.5 * nu");
    }
    // Packed aerial LUT bands jump discontinuously across azimuth boundaries;
    // WebGL2 must sample explicit LOD 0 so implicit derivatives/anisotropy never
    // bleed across bands and paint radial spokes around nadir.
    expect(glslDefs).toContain("textureLod(terrainAerialLut, uv, 0.0)");
    expect(glslDefs).toContain("textureLod(terrainNightMap,");
    expect(wgslDefs).toContain("textureSampleLevel(terrainAerialLut,");
  });

  it("adds fog only when it is set: off, no define and no uniform written; on, each program written once per change", () => {
    const target = scene();
    const standard = new StandardMaterial("terrain-fog", target);
    const stdPlugin = new TerrainLightMaterialPlugin(standard);
    const litPbr = new PBRMaterial("lit-fog", target);
    const litPlugin = new TerrainLightMaterialPlugin(litPbr);
    const dirty = vi.spyOn(stdPlugin, "markAllDefinesAsDirty");
    const program = {};
    const effect = { setFloat4: vi.fn(), getPipelineContext: () => program };
    const subMesh = { effect };
    const buffer = { updateFloat4: vi.fn(), updateFloatArray: vi.fn(), setTexture: vi.fn() };
    const bind = (plugin: InstanceType<typeof TerrainLightMaterialPlugin>, mesh: unknown = subMesh): void =>
      plugin.bindForSubMesh(buffer as unknown as UniformBuffer, target as never, target.getEngine() as never, mesh as never);
    const fresh = () => ({ TERRAIN_LIGHT: false, TERRAIN_LIGHT_LIT: false, TERRAIN_AERIAL_PERSPECTIVE: false, TERRAIN_FOG: false });

    // Off: no define, no write, and the code that is there stays behind its define.
    setTerrainLighting(target, lighting());
    dirty.mockClear();
    const off = fresh();
    stdPlugin.prepareDefines(off as never);
    expect(off.TERRAIN_FOG).toBe(false);
    const litOff = fresh();
    litPlugin.prepareDefines(litOff as never);
    expect(litOff.TERRAIN_LIGHT).toBe(false);
    bind(stdPlugin);
    expect(effect.setFloat4).not.toHaveBeenCalled();
    for (const language of [ShaderLanguage.GLSL, ShaderLanguage.WGSL]) {
      const definitions = stdPlugin.getCustomCode("fragment", language)!.CUSTOM_FRAGMENT_DEFINITIONS!;
      const fogStart = definitions.indexOf("#ifdef TERRAIN_FOG");
      expect(fogStart).toBeGreaterThan(-1);
      expect(definitions.indexOf("terrainFogEye")).toBeGreaterThan(fogStart);
    }
    expect(stdPlugin.getCustomCode("fragment", ShaderLanguage.GLSL)!.CUSTOM_FRAGMENT_DEFINITIONS).toContain("uniform vec4 terrainFogEye;");
    expect(stdPlugin.getCustomCode("fragment", ShaderLanguage.WGSL)!.CUSTOM_FRAGMENT_DEFINITIONS).toContain("uniform terrainFogEye: vec4f;");
    expect(stdPlugin.getUniforms().externalUniforms).toEqual(["terrainFogEye", "terrainFogUp", "terrainFogParams", "terrainFogColour"]);

    // On: one recompile; a lit PBR material that had no terrain light takes it for the fog.
    const fog = {
      colour: [0.2, 0.25, 0.3] as [number, number, number],
      eyePosition: [0, 0, 6_372_000] as [number, number, number],
      eyeUp: [0, 0, 1] as const,
      params: [3e-4, 1 / 800, 1.25, 1 / (2 * 6_371_000)] as [number, number, number, number],
    };
    setTerrainLighting(target, lighting({ fog }));
    expect(dirty).toHaveBeenCalledTimes(1);
    const on = fresh();
    stdPlugin.prepareDefines(on as never);
    expect(on.TERRAIN_FOG).toBe(true);
    expect(on.TERRAIN_AERIAL_PERSPECTIVE).toBe(false);
    const litOn = fresh();
    litPlugin.prepareDefines(litOn as never);
    expect(litOn).toMatchObject({ TERRAIN_LIGHT: true, TERRAIN_FOG: true, TERRAIN_LIGHT_LIT: false });

    bind(stdPlugin);
    expect(effect.setFloat4).toHaveBeenCalledTimes(4);
    expect(effect.setFloat4).toHaveBeenCalledWith("terrainFogEye", 0, 0, 6_372_000, 0);
    expect(effect.setFloat4).toHaveBeenCalledWith("terrainFogUp", 0, 0, 1, 0);
    expect(effect.setFloat4).toHaveBeenCalledWith("terrainFogParams", 3e-4, 1 / 800, 1.25, 1 / (2 * 6_371_000));
    expect(effect.setFloat4).toHaveBeenCalledWith("terrainFogColour", 0.2, 0.25, 0.3, 0);
    // The same values again, from this or another material on the same program: no write.
    bind(stdPlugin);
    bind(litPlugin);
    expect(effect.setFloat4).toHaveBeenCalledTimes(4);
    // A second program is written once.
    const otherProgram = {};
    const other = { setFloat4: vi.fn(), getPipelineContext: () => otherProgram };
    bind(litPlugin, { effect: other });
    bind(litPlugin, { effect: other });
    expect(other.setFloat4).toHaveBeenCalledTimes(4);
    // The sky changes the fog in place: written again, no recompile, and the ground-light uniforms are left alone.
    buffer.updateFloat4.mockClear();
    fog.params[0] = 6e-4;
    fog.colour[1] = 0.3;
    bind(stdPlugin);
    expect(effect.setFloat4).toHaveBeenCalledTimes(8);
    expect(effect.setFloat4).toHaveBeenLastCalledWith("terrainFogColour", 0.2, 0.3, 0.3, 0);
    expect(buffer.updateFloat4).not.toHaveBeenCalled();
    expect(dirty).toHaveBeenCalledTimes(1);
    // Without a submesh's effect, as Babylon never binds, nothing is written and nothing throws.
    bind(stdPlugin, undefined);

    // The aerial perspective and the fog share one call site; with both, the fog's march skip guards the aerial march.
    for (const language of [ShaderLanguage.GLSL, ShaderLanguage.WGSL]) {
      const code = stdPlugin.getCustomCode("fragment", language)!;
      expect(code.CUSTOM_FRAGMENT_BEFORE_FOG).toContain("#if defined(TERRAIN_AERIAL_PERSPECTIVE) || defined(TERRAIN_FOG)");
      expect(code.CUSTOM_FRAGMENT_BEFORE_FOG).toContain("terrainApplyAir(");
      const air = code.CUSTOM_FRAGMENT_DEFINITIONS!;
      expect(air.indexOf("if (fogT < 0.01)")).toBeLessThan(air.indexOf("terrainApplyAerial(linearColor, positionW)"));
    }

    // Off again: one recompile, and no further write.
    setTerrainLighting(target, lighting());
    expect(dirty).toHaveBeenCalledTimes(2);
    fog.params[0] = 1e-3;
    bind(stdPlugin);
    expect(effect.setFloat4).toHaveBeenCalledTimes(8);
  });

  it("preserves unclipped HDR display-encoded RGB past Babylon applyImageProcessing on PBR terrain in hdr-gpu", () => {
    // Regression: Babylon PBRMaterial always runs applyImageProcessing() -> saturateVec3() when
    // IMAGEPROCESSINGPOSTPROCESS is undefined, clamping sunlit Google 3D Tiles to [0, 1] in rgba16float.
    // During dark-to-bright adaptation that pegged meteredEv100 at evBase + 3.31 EV and caused a
    // 12-14 Hz brightness strobe across every +1.5 EV rebase.
    const target = scene();
    const standard = new StandardMaterial("raster-hdr", target);
    const stdPlugin = new TerrainLightMaterialPlugin(standard);
    const unlitPbr = new PBRMaterial("google-tile-hdr", target);
    unlitPbr.unlit = true;
    const unlitPbrPlugin = new TerrainLightMaterialPlugin(unlitPbr);
    const litPbr = new PBRMaterial("lit-tile-hdr", target);
    const litPbrPlugin = new TerrainLightMaterialPlugin(litPbr);
    const dirty = vi.spyOn(unlitPbrPlugin, "markAllDefinesAsDirty");

    setTerrainLighting(target, lighting());
    dirty.mockClear();
    setTerrainLighting(target, lighting({ hdrUnclamped: true }));
    expect(dirty).toHaveBeenCalledTimes(1);

    const fresh = () => ({
      TERRAIN_LIGHT: false,
      TERRAIN_LIGHT_PER_POINT: false,
      TERRAIN_NIGHT_LIGHTS: false,
      TERRAIN_LIGHT_LIT: false,
      TERRAIN_AERIAL_PERSPECTIVE: false,
      TERRAIN_LDR_ENCODE: false,
      TERRAIN_HDR_UNCLAMPED: false,
      TERRAIN_LAMP_ALPHA: false,
    });
    const stdDefs = fresh();
    stdPlugin.prepareDefines(stdDefs as never);
    expect(stdDefs.TERRAIN_HDR_UNCLAMPED).toBe(false);

    const unlitDefs = fresh();
    unlitPbrPlugin.prepareDefines(unlitDefs as never);
    expect(unlitDefs.TERRAIN_LIGHT).toBe(true);
    expect(unlitDefs.TERRAIN_HDR_UNCLAMPED).toBe(true);

    const litDefs = fresh();
    litPbrPlugin.prepareDefines(litDefs as never);
    expect(litDefs.TERRAIN_LIGHT).toBe(true);
    expect(litDefs.TERRAIN_HDR_UNCLAMPED).toBe(true);

    // ldrEncode takes precedence and suppresses TERRAIN_HDR_UNCLAMPED.
    setTerrainLighting(target, lighting({ ldrEncode: true, hdrUnclamped: true }));
    expect(dirty).toHaveBeenCalledTimes(2);
    const ldrDefs = fresh();
    unlitPbrPlugin.prepareDefines(ldrDefs as never);
    expect(ldrDefs.TERRAIN_LDR_ENCODE).toBe(true);
    expect(ldrDefs.TERRAIN_HDR_UNCLAMPED).toBe(false);

    // Both WGSL and GLSL capture unclipped linear radiance before pbrBlockImageProcessing
    // and restore unclipped pow(1/2.2) display-encoded HDR at CUSTOM_FRAGMENT_BEFORE_FRAGCOLOR.
    for (const language of [ShaderLanguage.GLSL, ShaderLanguage.WGSL]) {
      const code = unlitPbrPlugin.getCustomCode("fragment", language)!;
      expect(code.CUSTOM_FRAGMENT_MAIN_BEGIN).toContain("#ifdef TERRAIN_HDR_UNCLAMPED");
      expect(code.CUSTOM_FRAGMENT_MAIN_BEGIN).toContain("terrainHdrLinear");
      expect(code.CUSTOM_FRAGMENT_BEFORE_FOG).toContain("terrainHdrLinear = max(finalColor.rgb");
      expect(code.CUSTOM_FRAGMENT_BEFORE_FRAGCOLOR).toContain("defined(TERRAIN_HDR_UNCLAMPED)");
      expect(code.CUSTOM_FRAGMENT_BEFORE_FRAGCOLOR).toContain("pow(max(terrainHdrLinear");
      expect(code.CUSTOM_FRAGMENT_BEFORE_FRAGCOLOR).toContain(`${1 / 2.2}`);
      expect(code.CUSTOM_FRAGMENT_BEFORE_FRAGCOLOR.startsWith("#ifdef TERRAIN_LIGHT\n")).toBe(true);
      expect(code.CUSTOM_FRAGMENT_BEFORE_FRAGCOLOR.endsWith("\n#endif")).toBe(true);
    }
  });
});
