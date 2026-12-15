/** Snow on the ground: off costs nothing; on, a material already drawn gets the shader, and the uniforms place the grid. */
import { FreeCamera, Matrix, MeshBuilder, NullEngine, Scene, StandardMaterial, Vector3, type Effect, type Material, type SubMesh, type UniformBuffer } from "@babylonjs/core";
import { describe, expect, it, vi } from "vitest";
import { geodeticToEcef } from "../src/camera/cameraMath.js";
import {
  isTerrainSnowEnabled, noteTerrainSnowMaterial, setTerrainSnow, terrainSnowLines, terrainSnowNoise, updateTerrainSnowView,
  type TerrainSnowGrid,
} from "../src/babylon/imagery/terrainSnowPlugin.js";

const DEG = Math.PI / 180;

function grid(depthCm: number[] | number = 20, elevations: number[] | number = 300, extra: Partial<TerrainSnowGrid> = {}): TerrainSnowGrid {
  return {
    centreLatDeg: 45, centreLonDeg: -93.25, spacingLatDeg: 0.25, spacingLonDeg: 0.5,
    depthCm: typeof depthCm === "number" ? Array<number>(25).fill(depthCm) : depthCm,
    elevationsMeters: typeof elevations === "number" ? Array<number>(25).fill(elevations) : elevations,
    snowLineMeters: null,
    ...extra,
  };
}

function setup() {
  const scene = new Scene(new NullEngine());
  const camera = new FreeCamera("camera", new Vector3(0, 0, -10), scene);
  camera.setTarget(Vector3.Zero());
  const mesh = MeshBuilder.CreatePlane("tile", { size: 2 }, scene);
  const material = new StandardMaterial("tile", scene);
  mesh.material = material;
  noteTerrainSnowMaterial(material);
  return { scene, mesh, material, subMesh: () => mesh.subMeshes[0]! };
}

/** Frames until the shader in use is the one the settings ask for: the old one draws while the new one compiles. */
async function settle(scene: Scene): Promise<void> {
  for (let frame = 0; frame < 3; frame++) {
    scene.render();
    await new Promise(resolve => setTimeout(resolve, 0));
  }
}

const definesText = (subMesh: SubMesh): string => String(subMesh.materialDefines?.toString() ?? "");
const textureNames = (scene: Scene): string[] => scene.textures.map(texture => texture.name).filter(name => name.startsWith("terrain-snow"));

/** The values the plugin writes to a shader for an eye at the origin. */
function uniforms(material: Material, scene: Scene): Map<string, number[]> {
  const written = new Map<string, number[]>();
  const effect = {
    getPipelineContext: () => ({}),
    setFloat4: (name: string, ...values: number[]) => { written.set(name, values); },
    setTexture: () => {},
  } as unknown as Effect;
  material.pluginManager!.getPlugin("TerrainSnow")!.bindForSubMesh({} as UniformBuffer, scene, scene.getEngine(), { effect } as SubMesh);
  return written;
}

describe("snow off", () => {
  it("adds no plugin, define or texture, however often it is told to stay off", async () => {
    const { scene, material, subMesh } = setup();
    await settle(scene);
    expect(setTerrainSnow(scene, false, grid())).toBe(false);
    updateTerrainSnowView(scene, Matrix.Identity());
    await settle(scene);
    expect(material.pluginManager?.getPlugin("TerrainSnow") ?? null).toBeNull();
    expect(definesText(subMesh())).not.toContain("TERRAIN_SNOW");
    expect(textureNames(scene)).toEqual([]);
    expect(isTerrainSnowEnabled(scene)).toBe(false);
    scene.dispose();
  });
});

describe("snow on", () => {
  it("gives a material already drawn the shader, with its samplers and uniforms, and keeps its uniform buffer", async () => {
    const { scene, material, subMesh } = setup();
    await settle(scene);
    const buffer = (material as unknown as { _uniformBuffer: object })._uniformBuffer;
    expect(setTerrainSnow(scene, true, grid())).toBe(true);
    await settle(scene);
    expect(definesText(subMesh())).toContain("#define TERRAIN_SNOW");
    const effect = subMesh().effect!;
    // A shader's samplers are among its uniform names.
    expect(effect.getUniformNames()).toEqual(expect.arrayContaining([
      "terrainSnowAnchor", "terrainSnowLine", "terrainSnowLines", "terrainSnowNoise",
    ]));
    expect(effect.fragmentSourceCode).toContain("uniform vec4 terrainSnowAnchor;");
    expect(effect.fragmentSourceCode).toContain("terrainSnowCover(vPositionW");
    expect((material as unknown as { _uniformBuffer: object })._uniformBuffer).toBe(buffer);
    expect(textureNames(scene).sort()).toEqual(["terrain-snow-lines", "terrain-snow-noise"]);
    scene.dispose();
  });

  it("gives a tile made after it was turned on the same shader as one made before", async () => {
    const { scene, subMesh } = setup();
    await settle(scene);
    setTerrainSnow(scene, true, grid());
    await settle(scene);
    const later = MeshBuilder.CreatePlane("later", { size: 2 }, scene);
    const material = new StandardMaterial("later", scene);
    noteTerrainSnowMaterial(material);
    later.material = material;
    expect(material.pluginManager?.getPlugin("TerrainSnow")).toBeTruthy();
    await settle(scene);
    expect(definesText(later.subMeshes[0]!)).toBe(definesText(subMesh()));
    expect(later.subMeshes[0]!.effect).toBe(subMesh().effect);
    scene.dispose();
  });

  it("turned off again, drops the define and both textures", async () => {
    const { scene, subMesh } = setup();
    await settle(scene);
    setTerrainSnow(scene, true, grid());
    await settle(scene);
    expect(setTerrainSnow(scene, false, null)).toBe(true);
    await settle(scene);
    expect(definesText(subMesh())).not.toContain("TERRAIN_SNOW");
    expect(textureNames(scene)).toEqual([]);
    scene.dispose();
  });

  it("is told the same grid again without writing anything", () => {
    const { scene } = setup();
    const first = grid();
    setTerrainSnow(scene, true, first);
    expect(setTerrainSnow(scene, true, first)).toBe(false);
    scene.dispose();
  });

  it("writes a shader's uniforms once until something in them changes", () => {
    const { scene, material } = setup();
    setTerrainSnow(scene, true, grid());
    const setFloat4 = vi.fn();
    const effect = { getPipelineContext: () => program, setFloat4, setTexture: () => {} } as unknown as Effect;
    const program = {};
    const plugin = material.pluginManager!.getPlugin("TerrainSnow")!;
    const bind = () => plugin.bindForSubMesh({} as UniformBuffer, scene, scene.getEngine(), { effect } as SubMesh);
    bind();
    bind();
    expect(setFloat4).toHaveBeenCalledTimes(5);
    updateTerrainSnowView(scene, Matrix.Identity());
    bind();
    expect(setFloat4).toHaveBeenCalledTimes(5);
    updateTerrainSnowView(scene, Matrix.Translation(1, 2, 3));
    bind();
    expect(setFloat4).toHaveBeenCalledTimes(10);
    scene.dispose();
  });

  it("draws nothing without snow anywhere, or without a grid", () => {
    const { scene, material } = setup();
    setTerrainSnow(scene, true, null);
    expect(uniforms(material, scene).get("terrainSnowLine")![1]).toBeLessThan(0);
    setTerrainSnow(scene, true, grid(0));
    expect(uniforms(material, scene).get("terrainSnowLine")![1]).toBeLessThan(0);
    setTerrainSnow(scene, true, grid(20));
    expect(uniforms(material, scene).get("terrainSnowLine")![1]).toBeGreaterThan(0);
    scene.dispose();
  });

  it("places the grid and measures heights through a moved and turned world", () => {
    const { scene, material } = setup();
    setTerrainSnow(scene, true, grid());
    // A simulation's world: ECEF rotated and shifted into the scene.
    const world = Matrix.RotationYawPitchRoll(0.7, -1.1, 0.3).multiply(Matrix.Translation(-4_400_000, 120_000, 4_500_000));
    updateTerrainSnowView(scene, world);
    const values = uniforms(material, scene);
    const [ax, ay, az, curvature] = values.get("terrainSnowAnchor")! as [number, number, number, number];
    const east = values.get("terrainSnowEast")!;
    const north = values.get("terrainSnowNorth")!;
    const up = values.get("terrainSnowUp")!;
    /** The shader's grid coordinates and height for a place on the earth. */
    const read = (latDeg: number, lonDeg: number, height: number) => {
      const ecef = geodeticToEcef(latDeg * DEG, lonDeg * DEG, height);
      const p = Vector3.TransformCoordinates(new Vector3(ecef.x, ecef.y, ecef.z), world);
      const d = [p.x - ax, p.y - ay, p.z - az] as const;
      const dot = (v: number[]) => d[0] * v[0]! + d[1] * v[1]! + d[2] * v[2]!;
      return { u: dot(east) + 0.5, v: dot(north) + 0.5, height: up[3]! * dot(up) + curvature * (d[0] ** 2 + d[1] ** 2 + d[2] ** 2) };
    };
    expect(Math.hypot(up[0]!, up[1]!, up[2]!)).toBeCloseTo(1, 5);
    const centre = read(45, -93.25, 1000);
    expect(centre.u).toBeCloseTo(0.5, 3);
    expect(centre.v).toBeCloseTo(0.5, 3);
    expect(centre.height).toBeCloseTo(1000, 0);
    // The north-east grid point: two cells each way, the texel centre at 0.9. Height right within a few metres 90 km out.
    const corner = read(45.5, -92.25, 500);
    expect(corner.u).toBeCloseTo(0.9, 2);
    expect(corner.v).toBeCloseTo(0.9, 2);
    expect(Math.abs(corner.height - 500)).toBeLessThan(10);
    // A whole number of noise tiles per grid cell.
    expect(east[3]! % 5).toBe(0);
    expect(north[3]! % 5).toBe(0);
    scene.dispose();
  });
});

describe("each point's snow line", () => {
  const lineAt = (lines: ReturnType<typeof terrainSnowLines>, index: number): number =>
    lines.baseMeters + (lines.rangeMeters * lines.encoded[index]!) / 255;

  it("reaches below ground with deep snow and only to it with a dusting", () => {
    const deep = terrainSnowLines(grid(30, 300));
    expect(deep.anySnow).toBe(true);
    expect(lineAt(deep, 12)).toBeCloseTo(0, 0);
    expect(lineAt(terrainSnowLines(grid(1, 300)), 12)).toBeCloseTo(300, 0);
  });

  it("stands above a bare point, and above the grid's snow line there", () => {
    const depths = Array<number>(25).fill(0);
    depths[12] = 40;
    const elevations = Array<number>(25).fill(500);
    elevations[12] = 2500;
    const lines = terrainSnowLines(grid(depths, elevations, { snowLineMeters: 1500 }));
    // The snowy summit: snow from 300 m below the lower of it and the line.
    expect(lineAt(lines, 12)).toBeCloseTo(1200, -1);
    // A bare valley: no snow below the snow line plus the margin, so a peak beside it still whitens.
    expect(lineAt(lines, 0)).toBeCloseTo(1650, -1);
  });

  it("says when no point has snow", () => {
    expect(terrainSnowLines(grid(0)).anySnow).toBe(false);
  });

  it("uses the depths alone where no elevation is known", () => {
    const depths = Array<number>(25).fill(0);
    depths[0] = 20;
    const lines = terrainSnowLines(grid(depths, Number.NaN));
    expect(lineAt(lines, 0)).toBeLessThan(-5000);
    expect(lineAt(lines, 24)).toBeGreaterThan(5000);
  });
});

describe("the snow's noise", () => {
  it("is the same every time, spread evenly and without a seam", () => {
    const noise = terrainSnowNoise();
    expect(noise).toEqual(terrainSnowNoise());
    const quarters = [0, 0, 0, 0];
    for (const value of noise) quarters[value >> 6]! += 1;
    for (const count of quarters) expect(count / noise.length).toBeCloseTo(0.25, 1);
    // Wrapping neighbours differ about as much as inner ones.
    const mean = (pairs: [number, number][]) => pairs.reduce((sum, [a, b]) => sum + Math.abs(noise[a]! - noise[b]!), 0) / pairs.length;
    // Column 127 to 128 crosses every level's cell boundary, as the seam does.
    const inner = mean(Array.from({ length: 256 }, (_, y) => [y * 256 + 127, y * 256 + 128]));
    const seam = mean(Array.from({ length: 256 }, (_, y) => [y * 256 + 255, y * 256]));
    expect(seam).toBeLessThan(inner * 1.3);
  });
});
