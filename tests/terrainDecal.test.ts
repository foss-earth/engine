import {
  FreeCamera, NullEngine, PBRMaterial, Scene, ShaderLanguage, StandardMaterial, Texture, TransformNode, Vector3,
  type Material, type UniformBuffer,
} from "@babylonjs/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachTerrainDecal, hasTerrainDecalSurface, setTerrainDecal, type TerrainDecal } from "../src/babylon/terrainDecal.js";

const engines: NullEngine[] = [];
afterEach(() => { for (const engine of engines.splice(0)) engine.dispose(); });

function setup() {
  const engine = new NullEngine();
  engines.push(engine);
  const scene = new Scene(engine, { useFloatingOrigin: true });
  const texture = new Texture(null, scene);
  const decal: TerrainDecal = { texture, root: null, center: new Vector3(10, 20, 30),
    right: new Vector3(1, 0, 0), down: new Vector3(0, 1, 0), spanMeters: 100 };
  return { scene, decal };
}

type Plugin = {
  markAllDefinesAsDirty(): void;
  prepareDefines(defines: { TERRAIN_DECAL: boolean }): void;
  getCustomCode(shader: string, language: ShaderLanguage): Record<string, string> | null;
  bindForSubMesh(buffer: UniformBuffer): void;
  getSamplers(samplers: string[]): void;
};
const pluginOf = (material: Material) => material.pluginManager!.getPlugin("TerrainDecal") as unknown as Plugin;

describe("terrain decal", () => {
  it("uses one optional texture per scene and shares it with new or refined tiles", () => {
    const { scene, decal } = setup();
    const material = new StandardMaterial("tile", scene);
    expect(hasTerrainDecalSurface(scene)).toBe(false);
    attachTerrainDecal(material);
    const plugin = pluginOf(material);
    attachTerrainDecal(material);
    expect(pluginOf(material)).toBe(plugin);
    expect(hasTerrainDecalSurface(scene)).toBe(true);
    const dirty = vi.spyOn(plugin, "markAllDefinesAsDirty");
    const defines = { TERRAIN_DECAL: true };
    plugin.prepareDefines(defines);
    expect(defines.TERRAIN_DECAL).toBe(false);
    setTerrainDecal(scene, decal);
    setTerrainDecal(scene, { ...decal, spanMeters: 500 });
    expect(dirty).toHaveBeenCalledOnce();
    const finer = new PBRMaterial("refinement", scene);
    attachTerrainDecal(finer);
    pluginOf(finer).prepareDefines(defines);
    expect(defines.TERRAIN_DECAL).toBe(true);
    const other = new StandardMaterial("other", setup().scene);
    attachTerrainDecal(other);
    pluginOf(other).prepareDefines(defines);
    expect(defines.TERRAIN_DECAL).toBe(false);
    setTerrainDecal(scene, null);
    setTerrainDecal(scene, null);
    plugin.prepareDefines(defines);
    expect(defines.TERRAIN_DECAL).toBe(false);
    expect(dirty).toHaveBeenCalledTimes(2);
    finer.dispose();
    material.dispose();
    expect(hasTerrainDecalSurface(scene)).toBe(false);
    expect(() => setTerrainDecal(scene, { ...decal, spanMeters: NaN })).toThrow();
  });

  it("projects eye-relative coordinates under a moving world root without painting sky probes", () => {
    const { scene, decal } = setup();
    scene.activeCamera = new FreeCamera("eye", new Vector3(1, 2, 3), scene);
    scene.activeCamera.getViewMatrix(true);
    const root = new TransformNode("world", scene);
    root.position.set(4, 5, 6);
    root.computeWorldMatrix(true);
    const tile = new StandardMaterial("tile", scene);
    attachTerrainDecal(tile);
    const buffer = { updateFloat4: vi.fn(), setTexture: vi.fn() };
    const bind = () => pluginOf(tile).bindForSubMesh(buffer as unknown as UniformBuffer);
    bind();
    expect(buffer.setTexture).not.toHaveBeenCalled();
    setTerrainDecal(scene, { ...decal, root });
    bind();
    expect(buffer.setTexture).toHaveBeenCalledWith("terrainDecalMap", decal.texture);
    expect(buffer.updateFloat4).toHaveBeenCalledWith("terrainDecalCenter", 13, 23, 33, 144000000);
    expect(buffer.updateFloat4).toHaveBeenCalledWith("terrainDecalU", 0.01, 0, 0, 0);
    expect(buffer.updateFloat4).toHaveBeenCalledWith("terrainDecalV", 0, 0.01, 0, 0);
    scene.onBeforeRenderTargetsRenderObservable.notifyObservers(scene);
    bind();
    expect(buffer.updateFloat4).toHaveBeenCalledWith("terrainDecalCenter", 13, 23, 33, -1);
    scene.onAfterRenderTargetsRenderObservable.notifyObservers(scene);
    root.rotation.z = Math.PI / 2;
    root.computeWorldMatrix(true);
    bind();
    expect(buffer.updateFloat4.mock.calls.at(-3)![4]).toBeGreaterThan(0);
    expect(buffer.updateFloat4.mock.calls.at(-2)![2]).toBeCloseTo(0.01);
    expect(buffer.updateFloat4.mock.calls.at(-1)![1]).toBeCloseTo(-0.01);
  });

  it("shades the correct output variable on both raster and 3D tile materials in GLSL and WGSL", () => {
    const { scene } = setup();
    for (const [material, output] of [[new StandardMaterial("raster", scene), "color"], [new PBRMaterial("mesh", scene), "finalColor"]] as const) {
      attachTerrainDecal(material);
      const plugin = pluginOf(material);
      const samplers: string[] = [];
      plugin.getSamplers(samplers);
      expect(samplers).toEqual(["terrainDecalMap"]);
      for (const language of [ShaderLanguage.GLSL, ShaderLanguage.WGSL]) {
        const code = plugin.getCustomCode("fragment", language)!;
        expect(code.CUSTOM_FRAGMENT_DEFINITIONS).toContain("terrainDecalMap");
        expect(code.CUSTOM_FRAGMENT_BEFORE_FRAGCOLOR).toContain("mix(" + output + ".rgb");
        expect(code.CUSTOM_FRAGMENT_BEFORE_FRAGCOLOR).toContain("#ifdef TERRAIN_DECAL");
        expect(code.CUSTOM_FRAGMENT_BEFORE_FRAGCOLOR).toContain("vPositionW");
      }
    }
  });
});
