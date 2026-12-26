import {
  Matrix,
  NullEngine,
  PBRMaterial,
  Scene,
  ShaderLanguage,
  Texture,
  Vector3,
  type TransformNode,
  type UniformBuffer,
} from "@babylonjs/core";
import type { Tile } from "3d-tiles-renderer/core";
import type { GoogleCloudAuthPlugin } from "3d-tiles-renderer/core/plugins";
import { whenMeshesReady } from "@foss-earth/renderer/babylon";
import {
  GROUND_LIGHT_LEAST_SINE,
  GROUND_LIGHT_SAMPLES,
  GROUND_LIGHT_TABLE,
  MERCATOR_MAX_LAT_DEG,
  NIGHT_RADIANCE_UNITS,
  groundLightAt,
} from "@foss-earth/sky";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEG_TO_RAD,
  RAD_TO_DEG,
  ecefToGeodetic,
  geodeticToEcef,
  type EcefCoord,
} from "../src/camera/cameraMath.js";
import {
  createGoogleOceanMask,
  googleBoundsMaskSlices,
  googleOceanTileErrorMeters,
  GOOGLE_OCEAN_MASK_ZOOM,
  GOOGLE_OCEAN_MAX_RADIUS_METERS,
  isGridSliceSea,
} from "../src/terrain/googleOcean.js";
import { MAPTERHORN, type TerrainGrid, type TerrainTile } from "../src/terrain/terrainGrid.js";
import {
  attachOceanSurfacePlugin,
  getOceanSurfacePlugin,
  GOOGLE_OCEAN_COLOR,
  OceanSurfaceMaterialPlugin,
} from "../src/babylon/imagery/oceanSurfacePlugin.js";
import { DISPLAY_GAMMA } from "../src/babylon/imagery/terrainLightPlugin.js";
import {
  createGoogleTilesRuntime,
  type GoogleOceanTerrainLoaderPort,
  type GoogleTilesRenderer,
  type GoogleTilesRuntimeOptions,
} from "../src/babylon/createTilesRuntime.js";
import type { TerrainRegionDemand } from "../src/babylon/terrainRegionBounds.js";
import { createTerrainLightingFixture } from "../fixtures/composition/terrainLightHost.js";
import { createEngineSettings } from "../fixtures/composition/runtimeHost.js";

const engines: NullEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) {
    for (const s of engine.scenes) s.activeCamera = null;
    engine.dispose();
  }
  vi.restoreAllMocks();
});

function makeLighting() {
  return createTerrainLightingFixture({
    GROUND_LIGHT_TABLE,
    GROUND_LIGHT_SAMPLES,
    GROUND_LIGHT_LEAST_SINE,
    MERCATOR_MAX_LAT_DEG,
    NIGHT_RADIANCE_UNITS,
    groundLightAt,
  });
}

function makeScene(): Scene {
  const engine = new NullEngine({ renderWidth: 1280, renderHeight: 720, textureSize: 2048, deterministicLockstep: false, lockstepMaxSteps: 1 });
  engines.push(engine);
  return new Scene(engine);
}

function makeSeaGrid(tile: TerrainTile, size = 16, fill = 0): TerrainGrid {
  return { ...tile, size, heights: new Float32Array(size * size).fill(fill) };
}

function ecefBoxAround(latDeg: number, lonDeg: number, halfSpanDeg: number, altMeters = 0): {
  center: EcefCoord;
  radius: number;
  points: Vector3[];
} {
  const center = geodeticToEcef(latDeg * DEG_TO_RAD, lonDeg * DEG_TO_RAD, altMeters);
  const points: Vector3[] = [];
  for (const dLat of [-halfSpanDeg, halfSpanDeg]) {
    for (const dLon of [-halfSpanDeg, halfSpanDeg]) {
      for (const dAlt of [-100, 100]) {
        const p = geodeticToEcef((latDeg + dLat) * DEG_TO_RAD, (lonDeg + dLon) * DEG_TO_RAD, altMeters + dAlt);
        points.push(new Vector3(p.x, p.y, p.z));
      }
    }
  }
  let radius = 0;
  for (const p of points) radius = Math.max(radius, Math.hypot(p.x - center.x, p.y - center.y, p.z - center.z));
  return { center, radius, points };
}

function makeTile(options: {
  latDeg: number;
  lonDeg: number;
  halfSpanDeg: number;
  geometricError: number;
  children?: Tile[];
  sceneNode?: TransformNode | null;
  distanceOverride?: number;
  traversal?: { isLeaf?: boolean; error?: number };
}): Tile {
  const box = ecefBoxAround(options.latDeg, options.lonDeg, options.halfSpanDeg);
  const centerVec = new Vector3(box.center.x, box.center.y, box.center.z);
  return {
    geometricError: options.geometricError,
    children: options.children ?? [],
    internal: { hasRenderableContent: true, loadingState: 4 },
    traversal: options.traversal,
    engineData: {
      scene: options.sceneNode ?? null,
      boundingVolume: {
        distanceToPoint(point: Vector3) {
          if (options.distanceOverride !== undefined) return options.distanceOverride;
          return Math.max(0, Vector3.Distance(point, centerVec) - box.radius);
        },
        sphere: { centerWorld: centerVec, radiusWorld: box.radius },
        obb: { points: box.points },
      },
    },
  } as unknown as Tile;
}

function makeMockTilesRenderer() {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const tileViewTargets = new Map<Tile, { inView: boolean; error: number; distanceFromCamera: number }>();
  let traverseTiles: Tile[] = [];

  const renderer = {
    root: null as Tile | null,
    group: { getWorldMatrix: () => Matrix.Identity() } as unknown as TransformNode,
    checkCollisions: false,
    errorTarget: 20,
    optimizedLoadStrategy: false,
    fetchOptions: {} as RequestInit,
    visibleTiles: new Set<Tile>(),
    activeTiles: new Set<Tile>(),
    lruCache: { minSize: 0, maxSize: 0, minBytesSize: 0, maxBytesSize: 0 },
    downloadQueue: { maxJobs: 0, currJobs: 0, items: [] },
    parseQueue: { maxJobs: 0, currJobs: 0, items: [] },
    registerPlugin() {},
    parseTile: async () => {},
    dispose: vi.fn(),
    addEventListener(type: string, listener: (event: unknown) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
    },
    removeEventListener(type: string, listener: (event: unknown) => void) {
      listeners.get(type)?.delete(listener);
    },
    dispatchEvent(event: { type: string; [key: string]: unknown }) {
      listeners.get(event.type)?.forEach(listener => listener(event));
    },
    calculateTileViewError(tile: Tile, target: { inView: boolean; error: number; distanceFromCamera: number }) {
      const preset = tileViewTargets.get(tile);
      if (preset) {
        target.inView = preset.inView;
        target.error = preset.error;
        target.distanceFromCamera = preset.distanceFromCamera;
        return;
      }
      target.inView = true;
      target.error = tile.geometricError / 10;
      target.distanceFromCamera = 10_000;
    },
    update() {
      for (const tile of traverseTiles) {
        const out = { inView: false, error: 0, distanceFromCamera: Infinity };
        (renderer as unknown as { calculateTileViewError(t: Tile, target: typeof out): void }).calculateTileViewError(tile, out);
        lastMeasurements.set(tile, out);
      }
    },
  };

  const lastMeasurements = new Map<Tile, { inView: boolean; error: number; distanceFromCamera: number }>();
  return {
    renderer: renderer as unknown as GoogleTilesRenderer,
    tileViewTargets,
    lastMeasurements,
    setRoot(root: Tile | null) { renderer.root = root; },
    setTraverseTiles(tiles: Tile[]) { traverseTiles = tiles; },
    dispatch(event: { type: string; [key: string]: unknown }) { renderer.dispatchEvent(event); },
  };
}

function makeFakeCamera(latDeg: number, lonDeg: number, altMeters: number, orthographic = false) {
  const pos = geodeticToEcef(latDeg * DEG_TO_RAD, lonDeg * DEG_TO_RAD, altMeters);
  const projection = orthographic
    ? Matrix.FromArray([2 / 100_000, 0, 0, 0, 0, 2 / 50_000, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])
    : Matrix.FromArray([1, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0]);
  return {
    globalPosition: new Vector3(pos.x, pos.y, pos.z),
    viewport: { width: 1, height: 1 },
    getProjectionMatrix: () => projection,
    getViewMatrix: () => Matrix.Identity(),
    dispose() {},
  };
}

function flush(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0));
}

describe("googleOcean pure classification and mask", () => {
  it("computes conservative cell sagitta error for open-ocean 3D Tiles", () => {
    expect(googleOceanTileErrorMeters(0)).toBe(0);
    expect(googleOceanTileErrorMeters(-50)).toBe(0);
    expect(googleOceanTileErrorMeters(Number.NaN)).toBe(0);

    const err50km = googleOceanTileErrorMeters(50_000);
    const err100km = googleOceanTileErrorMeters(100_000);
    const err200km = googleOceanTileErrorMeters(200_000);
    expect(err50km).toBeGreaterThan(0.5);
    expect(err50km).toBeLessThan(1.5);
    expect(err100km).toBeGreaterThan(2.5);
    expect(err100km).toBeLessThan(4.0);
    expect(err200km).toBeGreaterThan(10);
    expect(err200km).toBeLessThan(15);
    expect(err200km / err100km).toBeCloseTo(4, 1);
  });

  it("projects OBB and sphere bounds onto z = 5 slices, wraps the antimeridian, and covers high-latitude poleward bulge", () => {
    // Mid-Pacific tile near 30°N, 150°W (~100 km across).
    const pacific = ecefBoxAround(30, -150, 0.5);
    const obbSlices = googleBoundsMaskSlices({
      sphereCenter: pacific.center,
      sphereRadius: pacific.radius,
      obbPoints: pacific.points,
    });
    expect(obbSlices).not.toBeNull();
    expect(obbSlices!.length).toBeGreaterThanOrEqual(1);
    expect(obbSlices!.length).toBeLessThanOrEqual(4);
    expect(obbSlices!.every(s => s.z === GOOGLE_OCEAN_MASK_ZOOM)).toBe(true);

    // Sphere-only fallback works too.
    const sphereSlices = googleBoundsMaskSlices({
      sphereCenter: pacific.center,
      sphereRadius: pacific.radius,
    });
    expect(sphereSlices).not.toBeNull();
    expect(sphereSlices!.length).toBeGreaterThanOrEqual(1);

    // High-latitude tangent-plane OBB at 72°N, 5°E with half-width 150 km:
    // North edge midpoint bows poleward relative to corners; projected slices must enclose it.
    const makeTangentObb = (latDeg: number, lonDeg: number, halfWidth: number) => {
      const c = geodeticToEcef(latDeg * DEG_TO_RAD, lonDeg * DEG_TO_RAD, 0);
      const latR = latDeg * DEG_TO_RAD, lonR = lonDeg * DEG_TO_RAD;
      const north = { x: -Math.sin(latR) * Math.cos(lonR), y: -Math.sin(latR) * Math.sin(lonR), z: Math.cos(latR) };
      const east = { x: -Math.sin(lonR), y: Math.cos(lonR), z: 0 };
      const corners: EcefCoord[] = [];
      for (const sn of [-1, 1]) for (const se of [-1, 1]) {
        corners.push({
          x: c.x + sn * halfWidth * north.x + se * halfWidth * east.x,
          y: c.y + sn * halfWidth * north.y + se * halfWidth * east.y,
          z: c.z + sn * halfWidth * north.z + se * halfWidth * east.z,
        });
      }
      const northMid = { x: c.x + halfWidth * north.x, y: c.y + halfWidth * north.y, z: c.z + halfWidth * north.z };
      return { center: c, radius: Math.SQRT2 * halfWidth, corners, northMid };
    };
    const obb72 = makeTangentObb(72, 5, 150_000);
    const midLatDeg = ecefToGeodetic(obb72.northMid.x, obb72.northMid.y, obb72.northMid.z).latRad * RAD_TO_DEG;
    const highLatSlices = googleBoundsMaskSlices({
      sphereCenter: obb72.center,
      sphereRadius: obb72.radius,
      obbPoints: obb72.corners,
    });
    expect(highLatSlices).not.toBeNull();
    const n = 2 ** GOOGLE_OCEAN_MASK_ZOOM;
    const midSin = Math.sin(midLatDeg * DEG_TO_RAD);
    const midMercY = (0.5 - Math.log((1 + midSin) / (1 - midSin)) / (4 * Math.PI)) * n;
    const minSliceMercY = Math.min(...highLatSlices!.map(s => s.y + s.v0));
    expect(minSliceMercY).toBeLessThanOrEqual(midMercY);

    // Wide high-latitude OBB at 80°N (L=280 km) spans > 4 mask tiles and is conservatively rejected (null).
    const obb80 = makeTangentObb(80, 0, 280_000);
    expect(googleBoundsMaskSlices({ sphereCenter: obb80.center, sphereRadius: obb80.radius, obbPoints: obb80.corners })).toBeNull();

    // Antimeridian crossing near 0°N, 179.9°E wraps cleanly to x = 31 and x = 0 at z = 5.
    const dateline = ecefBoxAround(0, 179.9, 0.5);
    const wrapped = googleBoundsMaskSlices({
      sphereCenter: dateline.center,
      sphereRadius: dateline.radius,
      obbPoints: dateline.points,
    });
    expect(wrapped).not.toBeNull();
    const xs = new Set(wrapped!.map(s => s.x));
    expect(xs.has(31)).toBe(true);
    expect(xs.has(0)).toBe(true);
    expect(wrapped!.length).toBeLessThanOrEqual(4);

    // Rejects oversized root tiles, Earth-centred volumes, polar tiles, invalid zoom, and NaN coordinates.
    expect(googleBoundsMaskSlices({ sphereCenter: pacific.center, sphereRadius: GOOGLE_OCEAN_MAX_RADIUS_METERS + 1 })).toBeNull();
    expect(googleBoundsMaskSlices({ sphereCenter: { x: 0, y: 0, z: 0 }, sphereRadius: 50_000 })).toBeNull();
    const pole = ecefBoxAround(86, 0, 0.5);
    expect(googleBoundsMaskSlices({ sphereCenter: pole.center, sphereRadius: pole.radius, obbPoints: pole.points })).toBeNull();
    expect(googleBoundsMaskSlices({ sphereCenter: pacific.center, sphereRadius: pacific.radius }, Number.NaN)).toBeNull();
    expect(googleBoundsMaskSlices({ sphereCenter: pacific.center, sphereRadius: pacific.radius }, -1)).toBeNull();
    expect(googleBoundsMaskSlices({
      sphereCenter: pacific.center,
      sphereRadius: pacific.radius,
      obbPoints: [{ x: Number.NaN, y: 0, z: 0 }],
    })).toBeNull();
  });

  it("checks grid slices with O(1) all-sea fast path, 1-px safety margin, and rejects NaN slices", () => {
    const allSea = makeSeaGrid({ z: 5, x: 2, y: 13 }, 16, 0);
    expect(isGridSliceSea(allSea, { z: 5, x: 2, y: 13, u0: 0, u1: 1, v0: 0, v1: 1 })).toBe(true);
    expect(isGridSliceSea(allSea, { z: 5, x: 2, y: 13, u0: Number.NaN, u1: 1, v0: 0, v1: 1 })).toBe(false);

    // Mixed coastal grid: cols 0..7 are 0 m sea, cols 8..15 are +50 m land.
    const mixed = makeSeaGrid({ z: 5, x: 2, y: 13 }, 16, 0);
    for (let r = 0; r < 16; r++) for (let c = 8; c < 16; c++) mixed.heights[r * 16 + c] = 50;

    expect(isGridSliceSea(mixed, { z: 5, x: 2, y: 13, u0: 2 / 16, u1: 5 / 16, v0: 0.2, v1: 0.6 })).toBe(true);
    expect(isGridSliceSea(mixed, { z: 5, x: 2, y: 13, u0: 5 / 16, u1: 7.5 / 16, v0: 0.2, v1: 0.6 })).toBe(false);
    expect(isGridSliceSea(mixed, { z: 5, x: 2, y: 13, u0: 0.6, u1: 0.9, v0: 0.2, v1: 0.6 })).toBe(false);
    expect(isGridSliceSea(mixed, { z: 5, x: 2, y: 13, u0: 0.2, u1: Number.NaN, v0: 0.2, v1: 0.6 })).toBe(false);
  });

  it("deduplicates fetches, survives sync throws, wakes saturated callers on failure, backs off retries, and avoids wasted coastal fetches", async () => {
    let clock = 1_000;
    const resolvers = new Map<string, { resolve: (g: TerrainGrid | null) => void; reject: (e: Error) => void }>();
    const requested: string[] = [];
    const onMaskLoaded = vi.fn();
    const onSaturationCleared = vi.fn();
    let throwSyncForKey: string | null = null;

    const mask = createGoogleOceanMask({
      maxInFlight: 1,
      nowMs: () => clock,
      loadGrid: tile => {
        const key = `${tile.z}/${tile.x}/${tile.y}`;
        requested.push(key);
        if (throwSyncForKey === key) throw new Error("sync boom");
        return new Promise<TerrainGrid | null>((resolve, reject) => { resolvers.set(key, { resolve, reject }); });
      },
      onMaskLoaded,
      onSaturationCleared,
    });

    const pacific = ecefBoxAround(30, -150, 0.2);
    const pacBounds = { sphereCenter: pacific.center, sphereRadius: pacific.radius, obbPoints: pacific.points };
    const atlantic = ecefBoxAround(25, -40, 0.2);
    const atlBounds = { sphereCenter: atlantic.center, sphereRadius: atlantic.radius, obbPoints: atlantic.points };

    // requestLoad=false never fetches.
    expect(mask.classify(pacBounds, false)).toBe(false);
    expect(requested).toEqual([]);

    // Request Pacific (fills maxInFlight=1), then request Atlantic (hits saturation).
    expect(mask.classify(pacBounds, true)).toBe(false);
    expect(mask.classify(atlBounds, true)).toBe(false);
    expect(requested.length).toBe(1);
    const pacKey = requested[0];
    expect(mask.getStats().pendingTiles).toBe(1);

    // Reject Pacific -> clears pending, records backoff failure, AND fires onSaturationCleared to wake Atlantic!
    resolvers.get(pacKey)!.reject(new Error("transient 503"));
    await flush();
    expect(onSaturationCleared).toHaveBeenCalledTimes(1);
    expect(mask.getStats()).toEqual({ loadedTiles: 0, pendingTiles: 0, failedTiles: 1 });

    // During backoff (< 2000 ms), Pacific is NOT retried.
    expect(mask.classify(pacBounds, true)).toBe(false);
    expect(requested.length).toBe(1);

    // After backoff expires (+2500 ms), Pacific retries and succeeds!
    clock += 2_500;
    expect(mask.classify(pacBounds, true)).toBe(false);
    expect(requested.length).toBe(2);
    const [z, x, y] = pacKey.split("/").map(Number);
    resolvers.get(pacKey)!.resolve(makeSeaGrid({ z, x, y }, 8, 0));
    await flush();
    expect(onMaskLoaded).toHaveBeenCalledTimes(1);
    expect(mask.classify(pacBounds, false)).toBe(true);
    expect(mask.getStats()).toEqual({ loadedTiles: 1, pendingTiles: 0, failedTiles: 0 });

    // Synchronous throw in loadGrid does not crash classify or leak pending slots.
    const indian = ecefBoxAround(-20, 80, 0.2);
    const indBounds = { sphereCenter: indian.center, sphereRadius: indian.radius, obbPoints: indian.points };
    const indSlices = googleBoundsMaskSlices(indBounds)!;
    throwSyncForKey = `${indSlices[0].z}/${indSlices[0].x}/${indSlices[0].y}`;
    expect(() => mask.classify(indBounds, true)).not.toThrow();
    await flush();
    expect(mask.getStats().pendingTiles).toBe(0);
    throwSyncForKey = null;

    // Two-pass classify: a multi-slice tile touching a known-land tile must NOT fetch unloaded sibling slices.
    const boundary = ecefBoxAround(0, 179.9, 0.5);
    const boundaryBounds = { sphereCenter: boundary.center, sphereRadius: boundary.radius, obbPoints: boundary.points };
    const bSlices = googleBoundsMaskSlices(boundaryBounds)!;
    expect(bSlices.length).toBeGreaterThanOrEqual(2);
    // Load the SECOND slice directly as land via a tile strictly inside slice[1].
    const mask2 = createGoogleOceanMask({
      maxInFlight: 8,
      nowMs: () => clock,
      loadGrid: tile => {
        const key = `${tile.z}/${tile.x}/${tile.y}`;
        requested.push(`m2:${key}`);
        return Promise.resolve(makeSeaGrid(tile, 8, 100)); // Land (+100 m)
      },
    });
    const eastOnly = ecefBoxAround(0, -179.5, 0.1);
    mask2.classify({ sphereCenter: eastOnly.center, sphereRadius: eastOnly.radius, obbPoints: eastOnly.points }, true);
    await flush();
    const callsBeforeBoundary = requested.length;
    // Now classify the antimeridian-straddling tile: its east slice is already known land, so it must NOT fetch the west slice!
    expect(mask2.classify(boundaryBounds, true)).toBe(false);
    expect(requested.length).toBe(callsBeforeBoundary);

    mask.dispose();
    mask2.dispose();
    expect(mask.classify(pacBounds, false)).toBe(false);
  });
});

describe("OceanSurfaceMaterialPlugin on PBRMaterial (Google 3D Tiles)", () => {
  it("injects linearised surfaceAlbedo at CUSTOM_FRAGMENT_BEFORE_LIGHTS, suppresses night lights, and resets cache on color updates", () => {
    const scene = makeScene();
    const lighting = makeLighting();
    const mat = new PBRMaterial("google-tile", scene);
    mat.unlit = true;

    expect(getOceanSurfacePlugin(mat)).toBeNull();
    const plugin = attachOceanSurfacePlugin(mat);
    expect(plugin).toBeInstanceOf(OceanSurfaceMaterialPlugin);
    expect(attachOceanSurfacePlugin(mat)).toBe(plugin);
    expect(getOceanSurfacePlugin(mat)).toBe(plugin);
    expect(attachOceanSurfacePlugin({} as never)).toBeNull();

    // PBR uses CUSTOM_FRAGMENT_BEFORE_LIGHTS for both GLSL and WGSL.
    const glsl = plugin!.getCustomCode("fragment", ShaderLanguage.GLSL);
    const wgsl = plugin!.getCustomCode("fragment", ShaderLanguage.WGSL);
    expect(glsl?.CUSTOM_FRAGMENT_BEFORE_LIGHTS).toContain("surfaceAlbedo = oceanColor.rgb;");
    expect(glsl?.CUSTOM_FRAGMENT_UPDATE_DIFFUSE).toBeUndefined();
    expect(wgsl?.CUSTOM_FRAGMENT_BEFORE_LIGHTS).toContain("surfaceAlbedo = uniforms.oceanColor.rgb;");
    expect(wgsl?.CUSTOM_FRAGMENT_UPDATE_DIFFUSE).toBeUndefined();

    // Linearises GOOGLE_OCEAN_COLOR via DISPLAY_GAMMA on bindForSubMesh.
    const updateFloat4 = vi.fn();
    plugin!.setSea(true, GOOGLE_OCEAN_COLOR);
    plugin!.bindForSubMesh({ updateFloat4 } as unknown as UniformBuffer);
    expect(updateFloat4).toHaveBeenCalledTimes(1);
    const [, r, g, b, a] = updateFloat4.mock.calls[0];
    expect(r).toBeCloseTo(GOOGLE_OCEAN_COLOR[0] ** DISPLAY_GAMMA, 6);
    expect(g).toBeCloseTo(GOOGLE_OCEAN_COLOR[1] ** DISPLAY_GAMMA, 6);
    expect(b).toBeCloseTo(GOOGLE_OCEAN_COLOR[2] ** DISPLAY_GAMMA, 6);
    expect(a).toBe(1);

    // Color-only change resets cached material and marks frozen material dirty.
    const resetSpy = vi.spyOn(scene, "resetCachedMaterial");
    mat.freeze();
    const dirtySpy = vi.spyOn(mat, "markDirty");
    expect(plugin!.setSea(true, [0.1, 0.2, 0.3])).toBe(true);
    expect(resetSpy).toHaveBeenCalledTimes(1);
    expect(dirtySpy).toHaveBeenCalledTimes(1);
    mat.unfreeze();

    // Works with TerrainLightMaterialPlugin (priority 250 < 300) and suppresses night lights on sea.
    expect(lighting.followTerrainLight(mat)).toBe(true);
    const lightPlugin = mat.pluginManager!.getPlugin("TerrainLight")!;
    expect(plugin!.priority).toBeLessThan(lightPlugin.priority);

    const nightTexture = new Texture("data:image/png;base64,", scene);
    lighting.setTerrainLighting(scene, {
      perPoint: true,
      centre: [0, 0, 0],
      sunDirection: [0, 1, 0],
      moonDirection: [0, -1, 0],
      sunScale: [1, 1, 1],
      moonScale: [0, 0, 0],
      ambient: [0.05, 0.05, 0.05],
      table: new Float32Array(256),
      night: {
        axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
        light: [1, 1, 1],
        picture: [1, 1, 1],
        floor: 0,
      },
    });
    lighting.setTerrainNightLightMap(scene, { texture: nightTexture, zoom: 5, x: 0, y: 0, tiles: 1 });

    const defines = { TERRAIN_OCEAN: false, TERRAIN_LIGHT: false, TERRAIN_LIGHT_PER_POINT: false, TERRAIN_NIGHT_LIGHTS: false, TERRAIN_LIGHT_LIT: false, TERRAIN_AERIAL_PERSPECTIVE: false };
    plugin!.prepareDefines(defines as never);
    lightPlugin.prepareDefines(defines as never, null as never, null as never);
    expect(defines.TERRAIN_OCEAN).toBe(true);
    expect(defines.TERRAIN_NIGHT_LIGHTS).toBe(false);

    plugin!.setSea(false);
    plugin!.prepareDefines(defines as never);
    lightPlugin.prepareDefines(defines as never, null as never, null as never);
    expect(defines.TERRAIN_OCEAN).toBe(false);
    expect(defines.TERRAIN_NIGHT_LIGHTS).toBe(true);
  });
});

describe("createGoogleTilesRuntime procedural ocean integration", () => {
  function setupGoogleRuntime(options: {
    oceanSetting?: "surface" | "off";
    camera?: ReturnType<typeof makeFakeCamera>;
    getTerrainDetailAnchor?: GoogleTilesRuntimeOptions["getTerrainDetailAnchor"];
    getTerrainRegions?: GoogleTilesRuntimeOptions["getTerrainRegions"];
    getFocus?: GoogleTilesRuntimeOptions["getFocus"];
    nowMs?: () => number;
    loadGrid?: (tile: TerrainTile) => Promise<TerrainGrid>;
  } = {}) {
    const settings = createEngineSettings();
    if (options.oceanSetting) settings.set("map.ocean", options.oceanSetting);
    const mock = makeMockTilesRenderer();
    const requestRender = vi.fn();
    const onSurfaceChange = vi.fn();
    const loaderDispose = vi.fn();
    const loaderSetPaused = vi.fn();
    const requestedMaskTiles: TerrainTile[] = [];
    const pendingMask = new Map<string, (grid: TerrainGrid) => void>();

    const createTerrainLoader = vi.fn((source): GoogleOceanTerrainLoaderPort => {
      expect(source).toBe(MAPTERHORN);
      return {
        load(tile) {
          requestedMaskTiles.push(tile);
          if (options.loadGrid) return options.loadGrid(tile);
          return new Promise<TerrainGrid>(resolve => {
            pendingMask.set(`${tile.z}/${tile.x}/${tile.y}`, resolve);
          });
        },
        setPaused: loaderSetPaused,
        dispose: loaderDispose,
      };
    });

    const scene = makeScene();
    scene.activeCamera = (options.camera ?? makeFakeCamera(30, -150, 5_000)) as never;

    const lighting = makeLighting();
    const runtime = createGoogleTilesRuntime({
      scene,
      apiKey: "test-key",
      settings,
      createTerrainLoader,
      requestRender,
      onSurfaceChange,
      getTerrainDetailAnchor: options.getTerrainDetailAnchor,
      getTerrainRegions: options.getTerrainRegions,
      getFocus: options.getFocus,
      nowMs: options.nowMs,
      createTilesRenderer: () => mock.renderer,
      createAuthPlugin: () => ({ fetchData: vi.fn() }) as unknown as GoogleCloudAuthPlugin,
      createAbortController: () => new AbortController(),
      combineSignals: signals => AbortSignal.any([...signals]),
      whenMeshesReady: (meshes, opts) => whenMeshesReady(meshes, {
        ...opts,
        timers: { setTimeout, clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>) },
      }),
      lighting,
      responseRealm: { Response, TransformStream },
      recordMapRequest: () => {},
      resourceTiming: () => null,
      online: () => true,
      origin: () => "http://localhost",
      log: { info: () => {}, error: () => {} },
    });

    const resolveAllMask = (fill = 0) => {
      for (const [key, resolve] of [...pendingMask.entries()]) {
        pendingMask.delete(key);
        const [z, x, y] = key.split("/").map(Number);
        resolve(makeSeaGrid({ z, x, y }, 16, fill));
      }
    };

    return {
      scene,
      settings,
      mock,
      runtime,
      requestRender,
      onSurfaceChange,
      createTerrainLoader,
      loaderDispose,
      loaderSetPaused,
      requestedMaskTiles,
      pendingMask,
      resolveAllMask,
    };
  }

  it("clamps open-ocean error (including distance=0 & small geometricError), shares UBO plugin order across land/sea, and distinguishes ocean leaves vs coarse stand-ins", async () => {
    const camera = makeFakeCamera(30, -150, 1_000);
    const env = setupGoogleRuntime({ camera });
    try {
      const seaNode = { isEnabled: vi.fn(() => true), setEnabled: vi.fn() } as unknown as TransformNode;
      const seaMat = new PBRMaterial("sea-tile", env.scene);
      seaMat.unlit = true;
      const seaChild = makeTile({ latDeg: 30, lonDeg: -150, halfSpanDeg: 0.25, geometricError: 400 });
      const seaTile = makeTile({
        latDeg: 30,
        lonDeg: -150,
        halfSpanDeg: 0.5,
        geometricError: 25_000,
        children: [seaChild],
        sceneNode: seaNode,
        distanceOverride: 0,
        traversal: { isLeaf: true, error: 1 },
      });

      // Second ocean tile whose raw geometricError (1 m) is ALREADY <= cell sagitta (~1.7 m),
      // yet camera is inside its OBB (distance=0 -> native error=Infinity): MUST still clamp to finite!
      const smallErrSeaTile = makeTile({
        latDeg: 30,
        lonDeg: -150,
        halfSpanDeg: 0.5,
        geometricError: 1,
        distanceOverride: 0,
      });

      // Third ocean tile that is a coarse actively-refining stand-in (traversal.isLeaf=false, error=180 > 20):
      // stand-in filter MUST still hide it while finer children load!
      const coarseStandInNode = { isEnabled: vi.fn(() => true), setEnabled: vi.fn() } as unknown as TransformNode;
      const coarseStandInTile = makeTile({
        latDeg: 30,
        lonDeg: -150,
        halfSpanDeg: 2.0,
        geometricError: 40_000,
        children: [seaTile],
        sceneNode: coarseStandInNode,
        distanceOverride: 0,
        traversal: { isLeaf: false, error: 180 },
      });

      const landNode = { isEnabled: vi.fn(() => true), setEnabled: vi.fn() } as unknown as TransformNode;
      const landMat = new PBRMaterial("land-tile", env.scene);
      landMat.unlit = true;
      const landTile = makeTile({
        latDeg: 44.98,
        lonDeg: -93.26,
        halfSpanDeg: 0.5,
        geometricError: 5_000,
        sceneNode: landNode,
      });

      env.mock.setTraverseTiles([seaTile, smallErrSeaTile, coarseStandInTile, landTile]);
      env.mock.tileViewTargets.set(seaTile, { inView: true, error: Infinity, distanceFromCamera: 0 });
      env.mock.tileViewTargets.set(smallErrSeaTile, { inView: true, error: Infinity, distanceFromCamera: 0 });
      env.mock.tileViewTargets.set(coarseStandInTile, { inView: true, error: Infinity, distanceFromCamera: 0 });
      env.mock.tileViewTargets.set(landTile, { inView: true, error: 250, distanceFromCamera: 20_000 });
      env.mock.renderer.visibleTiles.add(seaTile);
      env.mock.renderer.visibleTiles.add(smallErrSeaTile);
      env.mock.renderer.visibleTiles.add(coarseStandInTile);
      env.mock.renderer.visibleTiles.add(landTile);

      // Load models BEFORE mask arrives: BOTH land and sea attach OceanSurface unconditionally in the exact same plugin order (no UBO collision!).
      env.mock.dispatch({ type: "load-model", tile: seaTile, scene: { getChildMeshes: () => [{ metadata: {}, material: seaMat }] } });
      env.mock.dispatch({ type: "load-model", tile: landTile, scene: { getChildMeshes: () => [{ metadata: {}, material: landMat }] } });
      const pluginNames = (m: PBRMaterial) => (m.pluginManager as unknown as { _plugins: Array<{ name: string }> })._plugins.map(p => p.name);
      expect(pluginNames(seaMat).slice(-5)).toEqual([
        "OceanSurface", "WorldRasterOverlay", "TerrainHillshade", "TerrainLight", "TerrainRegionHighlight",
      ]);
      expect(pluginNames(landMat)).toEqual(pluginNames(seaMat));
      expect(getOceanSurfacePlugin(seaMat)?.isSea()).toBe(false);
      expect(getOceanSurfacePlugin(landMat)?.isSea()).toBe(false);

      // First update: mask not loaded yet -> seaTile gets raw Infinity error and stand-in filter hides it.
      env.runtime.update();
      expect(env.mock.lastMeasurements.get(seaTile)!.error).toBe(Infinity);
      expect(seaNode.setEnabled).toHaveBeenCalledWith(false);
      expect(env.requestedMaskTiles.length).toBeGreaterThan(0);

      // Resolve Pacific mask tiles as sea (0 m) and Minneapolis mask tiles as land (+250 m).
      for (const [key, resolve] of [...env.pendingMask.entries()]) {
        env.pendingMask.delete(key);
        const [z, x, y] = key.split("/").map(Number);
        resolve(makeSeaGrid({ z, x, y }, 16, x <= 4 ? 0 : 250));
      }
      await flush();

      // Mask arrival flips seaMat to isSea()=true while landMat stays isSea()=false, with identical plugin lists (no late attach!).
      expect(getOceanSurfacePlugin(seaMat)?.isSea()).toBe(true);
      expect(getOceanSurfacePlugin(seaMat)?.getColor()).toEqual(GOOGLE_OCEAN_COLOR);
      expect(getOceanSurfacePlugin(landMat)?.isSea()).toBe(false);
      expect(pluginNames(seaMat)).toEqual(pluginNames(landMat));
      expect(env.requestRender).toHaveBeenCalled();

      // Next update: both seaTile AND smallErrSeaTile have finite clamped errors < errorTarget.
      env.runtime.update();
      const clampedSeaError = env.mock.lastMeasurements.get(seaTile)!.error;
      const clampedSmallError = env.mock.lastMeasurements.get(smallErrSeaTile)!.error;
      expect(Number.isFinite(clampedSeaError)).toBe(true);
      expect(clampedSeaError).toBeLessThan(env.mock.renderer.errorTarget);
      expect(Number.isFinite(clampedSmallError)).toBe(true);
      expect(clampedSmallError).toBeLessThan(env.mock.renderer.errorTarget);
      expect(env.mock.lastMeasurements.get(landTile)!.error).toBe(250);

      // Intentional ocean leaf is un-hidden, while actively-refining coarse ocean stand-in stays hidden!
      expect(seaNode.setEnabled).toHaveBeenLastCalledWith(true);
      expect(coarseStandInNode.setEnabled).toHaveBeenLastCalledWith(false);
      // observeLoadedError sees finite clamped error (worst = 250 from landTile, not Infinity).
      expect(env.runtime.getTerrainDetailState().loadedErrorTarget).toBe(250);
    } finally {
      env.runtime.dispose();
    }
  });

  it("settles getRegionCoverage and clamps applyRegions / detailAnchor / robustOrbitLOD over open ocean", async () => {
    const regionCenter = geodeticToEcef(30 * DEG_TO_RAD, -150 * DEG_TO_RAD, 500);
    const demand: TerrainRegionDemand = {
      region: { center: { latDeg: 30, lonDeg: -150, altitudeMeters: 500 }, radiusMeters: 20_000 },
      minimum: { googleErrorMeters: 50, rasterZoom: 8 },
      final: { googleErrorMeters: 10, rasterZoom: 12 },
      bounds: [{ center: new Vector3(regionCenter.x, regionCenter.y, regionCenter.z), altitudeMeters: 500, radiusMeters: 20_000, priority: 0 }],
      supportBounds: [],
      supportRequired: false,
    };
    const anchor = new Vector3(regionCenter.x, regionCenter.y, regionCenter.z);

    const env = setupGoogleRuntime({
      camera: makeFakeCamera(30, -150, 2_000),
      getTerrainDetailAnchor: () => anchor,
      getTerrainRegions: () => [demand],
    });
    try {
      const seaChild = makeTile({ latDeg: 30, lonDeg: -150, halfSpanDeg: 0.25, geometricError: 20 });
      const seaTile = makeTile({
        latDeg: 30,
        lonDeg: -150,
        halfSpanDeg: 0.5,
        geometricError: 1_500,
        children: [seaChild],
        distanceOverride: 0,
      });
      env.mock.setRoot(seaTile);
      env.mock.renderer.visibleTiles.add(seaTile);
      env.mock.setTraverseTiles([seaTile]);

      expect(env.runtime.getRegionCoverage(demand, "final").pendingTiles).toBe(1);

      env.settings.set("map.terrain.robustOrbitLOD", true);
      env.runtime.update();
      env.resolveAllMask(0);
      await flush();

      env.runtime.update();
      expect(env.mock.lastMeasurements.get(seaTile)!.error).toBeLessThan(env.mock.renderer.errorTarget);
      const coverage = env.runtime.getRegionCoverage(demand, "final");
      expect(coverage).toEqual({ readyTiles: 1, totalTiles: 1, pendingTiles: 0, unavailable: false });
    } finally {
      env.runtime.dispose();
    }
  });

  it("issues zero Mapterhorn requests when map.ocean starts off, suppresses wakeups while suspended, supports live toggle, and disposes cleanly", async () => {
    const env = setupGoogleRuntime({ oceanSetting: "off" });
    try {
      const seaMat = new PBRMaterial("toggle-sea", env.scene);
      seaMat.unlit = true;
      const seaTile = makeTile({ latDeg: 30, lonDeg: -150, halfSpanDeg: 0.5, geometricError: 2_000 });
      env.mock.setTraverseTiles([seaTile]);
      env.mock.tileViewTargets.set(seaTile, { inView: true, error: 200, distanceFromCamera: 10_000 });
      env.mock.renderer.visibleTiles.add(seaTile);
      env.mock.dispatch({ type: "load-model", tile: seaTile, scene: { getChildMeshes: () => [{ metadata: {}, material: seaMat }] } });

      env.runtime.update();
      expect(env.createTerrainLoader).not.toHaveBeenCalled();
      expect(env.requestedMaskTiles).toEqual([]);
      expect(env.mock.lastMeasurements.get(seaTile)!.error).toBe(200);
      expect(env.runtime.getOceanStats()).toEqual({
        enabled: false,
        visibleSeaTiles: 0,
        loadedMaskTiles: 0,
        pendingMaskTiles: 0,
        failedMaskTiles: 0,
      });

      // Toggle live to "surface" -> lazily creates loader and fetches z=5 mask.
      env.settings.set("map.ocean", "surface");
      env.runtime.update();
      expect(env.createTerrainLoader).toHaveBeenCalledTimes(1);
      expect(env.requestedMaskTiles.length).toBeGreaterThan(0);

      // Suspend BEFORE mask resolves -> mask arrival must NOT call requestRender while suspended!
      env.runtime.setSuspended(true);
      expect(env.loaderSetPaused).toHaveBeenLastCalledWith(true);
      env.requestRender.mockClear();
      env.resolveAllMask(0);
      await flush();
      expect(env.requestRender).not.toHaveBeenCalled();
      expect(getOceanSurfacePlugin(seaMat)?.isSea()).toBe(false);

      // Resume -> immediately syncs models with the arrived mask and requests a render!
      env.runtime.setSuspended(false);
      expect(env.loaderSetPaused).toHaveBeenLastCalledWith(false);
      expect(getOceanSurfacePlugin(seaMat)?.isSea()).toBe(true);
      expect(env.requestRender).toHaveBeenCalled();
      env.runtime.update();
      expect(env.mock.lastMeasurements.get(seaTile)!.error).toBeLessThan(1);

      // Toggle back to "off" -> disables ocean plugin immediately, pauses loader, restores unclamped error.
      env.settings.set("map.ocean", "off");
      expect(getOceanSurfacePlugin(seaMat)?.isSea()).toBe(false);
      expect(env.loaderSetPaused).toHaveBeenLastCalledWith(true);
      env.runtime.update();
      expect(env.mock.lastMeasurements.get(seaTile)!.error).toBe(200);

      // Dispose cleans up loader and settles cleanly.
      env.runtime.dispose();
      expect(env.loaderDispose).toHaveBeenCalledTimes(1);
      await env.runtime.whenSettled();
    } finally {
      env.runtime.dispose();
    }
  });

  it("retries non-saturated mask fetch failures after backoff expiry through tileOceanCache", async () => {
    let clock = 1_000;
    let attempt = 0;
    const resolvers: Array<{ resolve: (g: TerrainGrid) => void; reject: (e: Error) => void; tile: TerrainTile }> = [];
    const env = setupGoogleRuntime({
      camera: makeFakeCamera(30, -150, 1_000),
      nowMs: () => clock,
      loadGrid: tile => {
        attempt += 1;
        return new Promise<TerrainGrid>((resolve, reject) => {
          resolvers.push({ resolve, reject, tile });
        });
      },
    });
    try {
      const seaTile = makeTile({ latDeg: 30, lonDeg: -150, halfSpanDeg: 0.2, geometricError: 25_000 });
      env.mock.setTraverseTiles([seaTile]);
      env.mock.tileViewTargets.set(seaTile, { inView: true, error: Infinity, distanceFromCamera: 0 });
      env.mock.renderer.visibleTiles.add(seaTile);

      // First update starts the mask fetch (non-saturated: 1 of 8 slots).
      env.runtime.update();
      expect(attempt).toBe(1);
      expect(env.mock.lastMeasurements.get(seaTile)!.error).toBe(Infinity);

      // Fail with transient 503 -> enters 2000 ms backoff.
      resolvers.shift()!.reject(new Error("503"));
      await flush();
      expect(env.runtime.getOceanStats().failedMaskTiles).toBe(1);

      // Update during backoff must NOT retry.
      clock += 500;
      env.runtime.update();
      expect(attempt).toBe(1);
      expect(env.mock.lastMeasurements.get(seaTile)!.error).toBe(Infinity);

      // Advance past 2000 ms backoff -> tileOceanCache MUST expire and retry!
      clock += 2_000;
      env.runtime.update();
      expect(attempt).toBe(2);

      // Retry succeeds -> seaTile error clamps cleanly below errorTarget.
      const retry = resolvers.shift()!;
      retry.resolve(makeSeaGrid(retry.tile, 16, 0));
      await flush();
      env.runtime.update();
      expect(env.runtime.getOceanStats().loadedMaskTiles).toBe(1);
      expect(env.runtime.getOceanStats().failedMaskTiles).toBe(0);
      expect(env.mock.lastMeasurements.get(seaTile)!.error).toBeLessThan(env.mock.renderer.errorTarget);
    } finally {
      env.runtime.dispose();
    }
  });

  it("clamps orthographic distance=0 sea errors, hides preprocessing ocean stand-ins, and suppresses map.ocean wakeups while suspended", async () => {
    const orthoCam = makeFakeCamera(30, -150, 1_000, true);
    const env = setupGoogleRuntime({ oceanSetting: "off", camera: orthoCam });
    try {
      const preprocessingNode = { isEnabled: vi.fn(() => true), setEnabled: vi.fn() } as unknown as TransformNode;
      const leafNode = { isEnabled: vi.fn(() => true), setEnabled: vi.fn() } as unknown as TransformNode;
      const seaChild = makeTile({ latDeg: 30, lonDeg: -150, halfSpanDeg: 0.25, geometricError: 200 });
      // Preprocessing coarse ocean stand-in: 3d-tiles-renderer sets isLeaf=true while children preprocess,
      // yet traversal.error (180) > errorTarget (20) -> stand-in filter MUST still hide it!
      const preprocessingOceanTile = makeTile({
        latDeg: 30,
        lonDeg: -150,
        halfSpanDeg: 0.5,
        geometricError: 25_000,
        children: [seaChild],
        sceneNode: preprocessingNode,
        distanceOverride: 0,
        traversal: { isLeaf: true, error: 180 },
      });
      const leafOceanTile = makeTile({
        latDeg: 30,
        lonDeg: -150,
        halfSpanDeg: 0.5,
        geometricError: 25_000,
        children: [seaChild],
        sceneNode: leafNode,
        distanceOverride: 0,
        traversal: { isLeaf: true, error: 1 },
      });
      env.mock.setTraverseTiles([preprocessingOceanTile, leafOceanTile]);
      // Orthographic camera with distanceFromCamera = 0 produces a finite unclamped native error.
      env.mock.tileViewTargets.set(preprocessingOceanTile, { inView: true, error: 360, distanceFromCamera: 0 });
      env.mock.tileViewTargets.set(leafOceanTile, { inView: true, error: 360, distanceFromCamera: 0 });
      env.mock.renderer.visibleTiles.add(preprocessingOceanTile);
      env.mock.renderer.visibleTiles.add(leafOceanTile);

      // Suspend while map.ocean is "off", then toggle to "surface": MUST NOT create loader or request render while suspended!
      env.runtime.setSuspended(true);
      env.requestRender.mockClear();
      env.settings.set("map.ocean", "surface");
      expect(env.createTerrainLoader).not.toHaveBeenCalled();
      expect(env.requestRender).not.toHaveBeenCalled();

      // Resume -> requests render, and update() fetches mask and clamps orthographic distance=0 error.
      env.runtime.setSuspended(false);
      expect(env.requestRender).toHaveBeenCalledTimes(1);
      env.runtime.update();
      expect(env.createTerrainLoader).toHaveBeenCalledTimes(1);
      env.resolveAllMask(0);
      await flush();

      env.runtime.update();
      // Orthographic pixelSize = max(50_000 / 720, 100_000 / 1280) = 78.125 m/px; sagitta ~1.7 m -> error ~0.02 px (<< 360).
      expect(env.mock.lastMeasurements.get(leafOceanTile)!.error).toBeLessThan(1);
      expect(env.mock.lastMeasurements.get(preprocessingOceanTile)!.error).toBeLessThan(1);
      // Stand-in filter hides preprocessing ocean stand-in (error=180 > 20) while keeping intentional leaf (error=1 <= 20).
      expect(preprocessingNode.setEnabled).toHaveBeenLastCalledWith(false);
      expect(leafNode.setEnabled).toHaveBeenLastCalledWith(true);
    } finally {
      env.runtime.dispose();
    }
  });

  it("defers surface->off toggle sync until resume and retries out-of-frustum robustOrbitLOD mask failures after backoff", async () => {
    let clock = 1_000;
    let attempt = 0;
    const resolvers: Array<{ resolve: (g: TerrainGrid) => void; reject: (e: Error) => void; tile: TerrainTile }> = [];
    const env = setupGoogleRuntime({
      camera: makeFakeCamera(30, -150, 1_500),
      nowMs: () => clock,
      loadGrid: tile => {
        attempt += 1;
        return new Promise<TerrainGrid>((resolve, reject) => {
          resolvers.push({ resolve, reject, tile });
        });
      },
    });
    try {
      env.settings.set("map.terrain.robustOrbitLOD", true);
      const seaMat = new PBRMaterial("prox-sea", env.scene);
      seaMat.unlit = true;
      // Tile is outside the camera frustum (inView=false) so ONLY applyViewMeasure proximityError classifies it.
      const behindSeaTile = makeTile({
        latDeg: 30,
        lonDeg: -150,
        halfSpanDeg: 0.2,
        geometricError: 15_000,
        distanceOverride: 0,
      });
      env.mock.setTraverseTiles([behindSeaTile]);
      env.mock.tileViewTargets.set(behindSeaTile, { inView: false, error: 0, distanceFromCamera: Infinity });
      env.mock.renderer.visibleTiles.add(behindSeaTile);
      env.mock.dispatch({ type: "load-model", tile: behindSeaTile, scene: { getChildMeshes: () => [{ metadata: {}, material: seaMat }] } });

      // Frame 1: stationary camera; proximityError starts non-saturated mask fetch (1/8) and caches unclamped error.
      env.runtime.update();
      expect(attempt).toBe(1);
      expect(env.mock.lastMeasurements.get(behindSeaTile)!.inView).toBe(true);
      const unclampedProxError = env.mock.lastMeasurements.get(behindSeaTile)!.error;
      expect(unclampedProxError).toBeGreaterThan(env.mock.renderer.errorTarget);

      // Mask fetch rejects (503) -> backoff until t = 3000.
      resolvers.shift()!.reject(new Error("503"));
      await flush();

      // Frame 2 (during backoff, stationary camera): must NOT retry.
      clock = 1_500;
      env.runtime.update();
      expect(attempt).toBe(1);

      // Frame 3 (past backoff, camera STILL stationary): proximityMeasures MUST invalidate and retry!
      clock = 3_500;
      env.runtime.update();
      expect(attempt).toBe(2);

      // Retry succeeds -> material flips to sea and proximity error clamps below errorTarget.
      const retry = resolvers.shift()!;
      retry.resolve(makeSeaGrid(retry.tile, 16, 0));
      await flush();
      expect(getOceanSurfacePlugin(seaMat)?.isSea()).toBe(true);
      env.runtime.update();
      expect(env.mock.lastMeasurements.get(behindSeaTile)!.error).toBeLessThan(env.mock.renderer.errorTarget);

      // Suspend, then toggle map.ocean from "surface" -> "off": MUST defer material sync & requestRender until resume!
      env.runtime.setSuspended(true);
      env.requestRender.mockClear();
      env.settings.set("map.ocean", "off");
      expect(getOceanSurfacePlugin(seaMat)?.isSea()).toBe(true);
      expect(env.requestRender).not.toHaveBeenCalled();

      // Resume -> flushes deferred sync (isSea -> false) and calls requestRender even though oceanEnabled() is now false!
      env.runtime.setSuspended(false);
      expect(getOceanSurfacePlugin(seaMat)?.isSea()).toBe(false);
      expect(env.requestRender).toHaveBeenCalledTimes(1);
    } finally {
      env.runtime.dispose();
    }
  });
});
