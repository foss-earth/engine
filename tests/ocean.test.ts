import {
  GeospatialCamera,
  GeospatialClippingBehavior,
  NullEngine,
  Scene,
  ShaderLanguage,
  StandardMaterial,
  Texture,
  type BaseTexture,
  type UniformBuffer,
} from "@babylonjs/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GROUND_LIGHT_LEAST_SINE,
  GROUND_LIGHT_SAMPLES,
  GROUND_LIGHT_TABLE,
  MERCATOR_MAX_LAT_DEG,
  NIGHT_RADIANCE_UNITS,
  groundLightAt,
} from "@foss-earth/sky";
import {
  DEFAULT_OCEAN_COLOR,
  SEA_FLOOR_METERS,
  flatTileErrorMeters,
  isAllSeaGrid,
  isSeaSample,
  oceanPatch,
  regionLevel,
  seaLevelGrid,
} from "../src/terrain/ocean.js";
import { neighborBand, neighborBandSource } from "../src/terrain/terrainLoader.js";
import { sampleTerrainGrid, type TerrainGrid, type TerrainTile } from "../src/terrain/terrainGrid.js";
import { selectTerrain, terrainTileErrorMeters } from "../src/terrain/terrainSelector.js";
import { createImagerySelector, type ImagerySelectionInput } from "../src/terrain/imagery/imagerySelector.js";
import { measureLoadedImagery, measureLoadedImageryDistribution, type LoadedImageryBinding, type LoadedImageryRegion } from "../src/terrain/imagery/imageryBinding.js";
import * as meshWorkerRuntime from "../src/browser/terrainMeshWorkers.js";
import { terrainMeshTarget } from "../src/babylon/terrainMesh.js";
import { AWS_TERRARIUM } from "../src/terrain/terrainGrid.js";
import { WASM_PARAMETERS } from "../src/settings/catalogue/wasm.js";
import { readImageryView } from "../src/babylon/imagery/imageryView.js";
import { OceanSurfaceMaterialPlugin } from "../src/babylon/imagery/oceanSurfacePlugin.js";
import { ImageryAtlasMaterialPlugin } from "../src/babylon/imagery/imageryMaterialPlugin.js";
import { createRasterTilesRuntime } from "../src/babylon/createRasterTilesRuntime.js";
import { RASTER_BASE_MAP_SOURCES } from "../src/map/rasterBaseMaps.js";
import { createTerrainLightingFixture } from "../fixtures/composition/terrainLightHost.js";
import { HostCameraController as CameraController, createEngineSettings, testAfter, testAtlasDevice } from "../fixtures/composition/runtimeHost.js";

const engines: NullEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.dispose();
  vi.restoreAllMocks();
});

function makeScene(): Scene {
  const engine = new NullEngine({ renderWidth: 1280, renderHeight: 720, textureSize: 8192, deterministicLockstep: false, lockstepMaxSteps: 1 });
  Object.assign(engine, { updateTextureData: vi.fn() });
  engine.getCaps().maxTextureSize = 8192;
  engines.push(engine);
  return new Scene(engine);
}

function makeView(latDeg: number, lonDeg: number, zoomMeters: number, pitchDeg = 0) {
  const scene = makeScene();
  scene.useRightHandedSystem = true;
  const camera = new GeospatialCamera("ocean-camera", scene, { planetRadius: 6378137 });
  camera.addBehavior(new GeospatialClippingBehavior());
  const controller = new CameraController(camera);
  controller.applyViewState({ latDeg, lonDeg, zoomMeters, headingDeg: 0, pitchDeg });
  scene.render();
  return { scene, controller, view: readImageryView(scene, null)! };
}

function makeGrid(z: number, x: number, y: number, size: number, fill: number | ((col: number, row: number) => number)): TerrainGrid {
  const heights = new Float32Array(size * size);
  if (typeof fill === "number") heights.fill(fill);
  else {
    for (let row = 0; row < size; row++) {
      for (let col = 0; col < size; col++) heights[row * size + col] = fill(col, row);
    }
  }
  return { z, x, y, size, heights };
}

describe("ocean classification and grid flattening", () => {
  it("classifies sea samples without catching dry below-sea-level land or non-finite values", () => {
    expect(isSeaSample(0)).toBe(true);
    expect(isSeaSample(-0)).toBe(true);
    expect(isSeaSample(SEA_FLOOR_METERS)).toBe(false);
    expect(isSeaSample(SEA_FLOOR_METERS - 0.01)).toBe(true);
    expect(isSeaSample(-4000)).toBe(true);
    // Dry land below sea level (Dead Sea -430 m, Schiphol -4 m) stays land.
    expect(isSeaSample(-430)).toBe(false);
    expect(isSeaSample(-4)).toBe(false);
    expect(isSeaSample(1)).toBe(false);
    expect(isSeaSample(Number.NaN)).toBe(false);
    expect(isSeaSample(Number.POSITIVE_INFINITY)).toBe(false);
    expect(isSeaSample(Number.NEGATIVE_INFINITY)).toBe(false);
  });

  it("classifies whole grids accurately", () => {
    expect(isAllSeaGrid({ z: 4, x: 0, y: 0, size: 0, heights: new Float32Array(0) })).toBe(false);
    expect(isAllSeaGrid(makeGrid(4, 1, 2, 8, 0))).toBe(true);
    expect(isAllSeaGrid(makeGrid(4, 1, 2, 8, -4200))).toBe(true);
    expect(isAllSeaGrid(makeGrid(4, 1, 2, 8, (c, r) => (c + r) % 2 === 0 ? 0 : -1200))).toBe(true);
    expect(isAllSeaGrid(makeGrid(4, 1, 2, 8, (c, r) => c === 3 && r === 3 ? 2 : 0))).toBe(false);
    expect(isAllSeaGrid(makeGrid(4, 1, 2, 8, (c, r) => c === 0 && r === 0 ? -4 : 0))).toBe(false);
    expect(isAllSeaGrid(makeGrid(4, 1, 2, 8, (c, r) => c === 2 && r === 2 ? Number.NaN : 0))).toBe(false);
  });

  it("returns Mapterhorn zero grids unchanged and caches zeroed copies for AWS deep-sea grids", () => {
    const mapterhorn = makeGrid(5, 2, 10, 8, 0);
    expect(seaLevelGrid(mapterhorn)).toBe(mapterhorn);

    const aws = makeGrid(5, 2, 10, 8, -3800);
    const flat1 = seaLevelGrid(aws);
    const flat2 = seaLevelGrid(aws);
    expect(flat1).not.toBe(aws);
    expect(flat1.heights).toBe(flat2.heights);
    expect([...flat1.heights].every(h => h === 0)).toBe(true);
    // Input buffer stays untouched for live toggle rollback.
    expect([...aws.heights].every(h => h === -3800)).toBe(true);

    const land = makeGrid(5, 2, 10, 8, (c) => (c === 7 ? 15 : -3800));
    expect(seaLevelGrid(land)).toBe(land);
  });

  it("preserves SharedArrayBuffer when zeroing AWS deep-sea grids", () => {
    if (typeof SharedArrayBuffer !== "function") return;
    const heights = new Float32Array(new SharedArrayBuffer(16 * 4));
    heights.fill(-2500);
    const grid: TerrainGrid = { z: 4, x: 1, y: 1, size: 4, heights };
    const flat = seaLevelGrid(grid);
    expect(flat.heights.buffer).toBeInstanceOf(SharedArrayBuffer);
    expect([...flat.heights].every(h => h === 0)).toBe(true);
  });

  it("uses the full neighbour grid as authority for neighbour bands so coastal seams stay consistent", () => {
    // Coastal tile: west half deep sea (-3000 m), east half land (+100 m).
    const coastal = makeGrid(5, 3, 10, 8, (col) => (col < 4 ? -3000 : 100));
    // All-sea tile west of coastal tile.
    const deepSea = makeGrid(5, 2, 10, 8, -3000);
    // East band extracted from coastal (its west edge is all -3000 m, though coastal has land).
    const coastalEdgeBands = neighborBand(coastal, 1, 0, 1)!;
    expect(coastalEdgeBands.every(band => neighborBandSource(band) === coastal)).toBe(true);
    // West band extracted from deepSea (full source is all deep sea).
    const seaEdgeBands = neighborBand(deepSea, -1, 0, 1)!;
    expect(seaEdgeBands.every(band => neighborBandSource(band) === deepSea)).toBe(true);

    const patchedSea = oceanPatch({ ...deepSea, neighbors: [...coastalEdgeBands] });
    expect([...patchedSea.heights].every(h => h === 0)).toBe(true);
    // Coastal neighbour bands must NOT be zeroed because their source tile contains land.
    expect(patchedSea.neighbors![0]).toBe(coastalEdgeBands[0]);
    expect(patchedSea.neighbors![0].heights[0]).toBe(-3000);

    // Conversely, coastal patch keeps its own bathymetry while its all-sea neighbour bands zero to 0.
    const patchedCoastal = oceanPatch({ ...coastal, neighbors: [...seaEdgeBands] });
    expect(patchedCoastal.heights).toBe(coastal.heights);
    expect(patchedCoastal.neighbors!.every(band => [...band.heights].every(h => h === 0))).toBe(true);

    // Sampling the shared boundary from the sea tile matches the exact neighbour value.
    expect(sampleTerrainGrid(patchedSea, 2.5, 10.5)).toBe(0);
    expect(sampleTerrainGrid(patchedCoastal, 3.8, 10.5)).toBe(100);
  });

  it("preserves the coast classification when the full grid is gone", () => {
    const coastal = makeGrid(5, 3, 10, 8, (col) => (col < 4 ? -3000 : 100));
    const sea = makeGrid(5, 2, 10, 8, -3000);
    // Simulate collection deterministically, without relying on when the test VM runs GC.
    vi.stubGlobal("WeakRef", class { deref() { return undefined; } });
    try {
      const coastBand = neighborBand(coastal, 1, 0, 1)![0];
      const seaBand = neighborBand(sea, -1, 0, 1)![0];
      expect(neighborBandSource(coastBand)).toBeUndefined();
      expect(oceanPatch({ ...sea, neighbors: [coastBand] }).neighbors![0].heights[0]).toBe(-3000);
      expect(oceanPatch({ ...coastal, neighbors: [seaBand] }).neighbors![0].heights[0]).toBe(0);
    } finally { vi.unstubAllGlobals(); }
  });

  it("computes regionLevel with 1-px bilinear margin and rejects sub-pixel coarse mixed grids", () => {
    const sea = makeGrid(4, 2, 6, 16, 0);
    expect(regionLevel(sea, { z: 4, x: 2, y: 6 })).toBe(0);
    expect(regionLevel(sea, { z: 12, x: 2 << 8, y: 6 << 8 })).toBe(0);

    // Constant elevated lake (e.g. Lake Michigan at 177 m): flat, not sea.
    const lake = makeGrid(6, 16, 23, 16, 177);
    expect(regionLevel(lake, { z: 6, x: 16, y: 23 })).toBe(177);
    expect(regionLevel(lake, { z: 8, x: 16 * 4 + 1, y: 23 * 4 + 2 })).toBe(177);

    // Mixed grid: land pixel at (col=7, row=7), right on the boundary of child (0,0) and (1,1).
    const mixed = makeGrid(4, 2, 6, 16, (col, row) => (col === 7 && row === 7 ? 5 : 0));
    expect(regionLevel(mixed, { z: 4, x: 2, y: 6 })).toBeNull();
    // Child (0,0) covers pixels 0..7 -> touches (7,7) -> land.
    expect(regionLevel(mixed, { z: 5, x: 4, y: 12 })).toBeNull();
    // Child (1,1) covers pixels 8..15, whose 1-px bilinear margin includes pixel 7 -> land!
    expect(regionLevel(mixed, { z: 5, x: 5, y: 13 })).toBeNull();
    // Grandchild far from (7,7): covers pixels 12..15 -> strictly all-zero -> sea!
    expect(regionLevel(mixed, { z: 6, x: 11, y: 27 })).toBe(0);

    // Non-covering or coarser queried tile returns null.
    expect(regionLevel(sea, { z: 3, x: 1, y: 3 })).toBeNull();
    expect(regionLevel(sea, { z: 4, x: 3, y: 6 })).toBeNull();

    // Sub-pixel coarse mixed grid (size / scale < 2) returns null instead of mistaking 1 pixel for flat.
    const tiny = makeGrid(4, 2, 6, 2, (col, row) => 100 + col * 20 + row * 40);
    expect(regionLevel(tiny, { z: 6, x: 8, y: 24 })).toBeNull();

    // Non-finite pixel returns null.
    const bad = makeGrid(4, 2, 6, 8, Number.NaN);
    expect(regionLevel(bad, { z: 4, x: 2, y: 6 })).toBeNull();
  });

  it("computes flat-tile sagitta error far below heightmap spacing error", () => {
    const tile = { z: 6, x: 5, y: 26 };
    const flat = flatTileErrorMeters(tile, 16);
    const relief = terrainTileErrorMeters(tile, 16, 0.25);
    expect(flat).toBeGreaterThan(0);
    expect(flat).toBeLessThan(relief / 20);
    // Sagitta scales by ~1/4 per zoom level (at matching latitude).
    const eq = flatTileErrorMeters({ z: 6, x: 0, y: 32 }, 16);
    const eqChild = flatTileErrorMeters({ z: 7, x: 0, y: 64 }, 16);
    expect(eq / eqChild).toBeCloseTo(4, 1);
  });

  it("checks attached neighbour halos in regionLevel and isolates cache entries per grid", () => {
    const sharedZeros = new Float32Array(16 * 16);
    const allZeroNeighbor = makeGrid(5, 3, 10, 16, 0);
    // Coastal east neighbour whose west border (col 0) is +12 m land.
    const cliffNeighbor = makeGrid(5, 3, 10, 16, (col) => (col === 0 ? 12 : 0));
    // Coastal east neighbour whose land is inland (col 15), leaving the shared west border at 0 m.
    const inlandNeighbor = makeGrid(5, 3, 10, 16, (col) => (col === 15 ? 80 : 0));
    // Deep-sea bathymetry neighbour on AWS (-3000 m right on shared border).
    const bathyNeighbor = makeGrid(5, 3, 10, 16, -3000);

    const seaSurrounded: TerrainGrid = { z: 5, x: 2, y: 10, size: 16, heights: sharedZeros, neighbors: [allZeroNeighbor] };
    const seaAtCliff: TerrainGrid = { z: 5, x: 2, y: 10, size: 16, heights: sharedZeros, neighbors: [cliffNeighbor] };
    const seaInlandNeighbor: TerrainGrid = { z: 5, x: 2, y: 10, size: 16, heights: sharedZeros, neighbors: [inlandNeighbor] };
    const seaAtBathy: TerrainGrid = { z: 5, x: 2, y: 10, size: 16, heights: sharedZeros, neighbors: [bathyNeighbor] };

    // Two grids sharing the same heights Float32Array must not collide in the cache.
    expect(regionLevel(seaSurrounded, { z: 5, x: 2, y: 10 })).toBe(0);
    expect(regionLevel(seaAtCliff, { z: 5, x: 2, y: 10 })).toBeNull();
    expect(regionLevel(seaAtBathy, { z: 5, x: 2, y: 10 })).toBeNull();
    expect(regionLevel(seaInlandNeighbor, { z: 5, x: 2, y: 10 })).toBe(0);

    // West child of seaAtCliff does not touch the east border, so it is still 0 m sea,
    // while the east child touches the cliff border and returns null.
    expect(regionLevel(seaAtCliff, { z: 6, x: 4, y: 20 })).toBe(0);
    expect(regionLevel(seaAtCliff, { z: 6, x: 5, y: 20 })).toBeNull();

    // Memoization: oceanPatch returns the exact same wrapper reference for the same grid.
    const deepGrid = makeGrid(5, 2, 10, 8, -3200);
    expect(oceanPatch(deepGrid)).toBe(oceanPatch(deepGrid));

    // Polar row (y = 0) with a coarser 404-fallback ancestor containing inland land:
    // clamped north halo stays inside grid itself, matching samplePixel.
    const coarseAncestorWithLand = makeGrid(3, 0, 0, 8, (col, row) => (col === 7 && row === 7 ? 200 : 0));
    const polarSea: TerrainGrid = { z: 4, x: 0, y: 0, size: 8, heights: new Float32Array(64), neighbors: [coarseAncestorWithLand] };
    expect(regionLevel(polarSea, { z: 4, x: 0, y: 0 })).toBe(0);

    // Mixed z = 0 grid wrapping across the antimeridian: cols 0..2 are 0 m sea, col 3 is +1000 m land.
    // Sampling the west edge of 1/0/0 blends col 0 (0 m) with wrapped col 3 (1000 m), so regionLevel must be null.
    const z0Base = makeGrid(0, 0, 0, 4, (col) => (col === 3 ? 1000 : 0));
    const z0Wrapped: TerrainGrid = { ...z0Base, neighbors: [z0Base, z0Base] };
    expect(sampleTerrainGrid(z0Wrapped, 0, 0.25)).toBe(500);
    expect(regionLevel(z0Wrapped, { z: 1, x: 0, y: 0 })).toBeNull();

    // Antimeridian tile at z = 1 with empty neighbors array still enters samplePixel and wraps onto grid opposite edge.
    const antimeridianPartial: TerrainGrid = { ...makeGrid(1, 0, 0, 4, (col) => (col === 3 ? 1000 : 0)), neighbors: [] };
    expect(sampleTerrainGrid(antimeridianPartial, 0, 0.25)).toBe(500);
    expect(regionLevel(antimeridianPartial, { z: 2, x: 0, y: 0 })).toBeNull();
  });
});

describe("ocean budget, distribution, and coastal invariants", () => {
  it("gives sea leaves pages=0 and does not let sea leaves consume maxPages budget", () => {
    const { view } = makeView(30, -150, 2000, 45);
    const selector = createImagerySelector(() => 0);
    const source = {
      id: "osm-standard",
      version: "1",
      kind: "cartographic" as const,
      minLevel: 0,
      maxLevel: 19,
      tileWidth: 256,
      tileHeight: 256,
      variants: [],
    };
    // Mark half the world (even x at z >= 3) as sea and use a tight maxPages cap.
    const plan = selector.step({
      view,
      source,
      offset: 0,
      surface: {
        heightAt: () => 0,
        boundsFor: () => ({ min: 0, max: 0 }),
        isSea: tile => tile.z >= 3 && (tile.x & 1) === 0,
      },
      availability: { isResident: () => false, isMissing: () => false },
      maxPages: 12,
      maxNodes: 2048,
      hysteresis: { refineAbove: 1.2, coarsenBelow: 0.8, coarsenAfterMs: 5000, pinMs: 5000 },
      now: 0,
    }, Infinity, () => 0).plan!;

    const seaLeaves = plan.leaves.filter(l => l.sea);
    const landLeaves = plan.leaves.filter(l => !l.sea);
    expect(seaLeaves.length).toBeGreaterThan(0);
    expect(landLeaves.length).toBeGreaterThan(0);
    expect(seaLeaves.every(l => l.pages === 0)).toBe(true);
    expect(landLeaves.reduce((sum, l) => sum + l.pages, 0)).toBeLessThanOrEqual(12);
    expect(plan.leaves.reduce((sum, l) => sum + l.pages, 0)).toBeLessThanOrEqual(12);
  });

  it("ignores excluded sea patches in measureLoadedImagery and measureLoadedImageryDistribution without marking incomplete", () => {
    // Coarse z=4 region covered by 2 land patches (z=5) and 2 excluded sea patches (z=5).
    const region: LoadedImageryRegion = {
      tile: { z: 4, x: 2, y: 6 },
      footprintPx: 1,
      screenArea: 1000,
      referenceLevel: 4,
    };
    const landBindings: LoadedImageryBinding[] = [
      { tile: { z: 5, x: 4, y: 12 }, table: null, directLevel: 4, directImage: "img-4-2-6", imagesBySlot: new Map() },
      { tile: { z: 5, x: 4, y: 13 }, table: null, directLevel: 4, directImage: "img-4-2-6", imagesBySlot: new Map() },
    ];
    const isSea = (tile: TerrainTile) => tile.z >= 5 && tile.x >= 5 << (tile.z - 5);

    // Without exclusion, missing sea quadrants mark both incomplete / null.
    expect(measureLoadedImagery([region], landBindings, 1)).toBeNull();
    expect(measureLoadedImageryDistribution([region], landBindings, 1).incomplete).toBe(true);

    // With exclusion, both succeed cleanly and report complete coverage.
    expect(measureLoadedImagery([region], landBindings, 1, isSea)).toBeCloseTo(0, 6);
    const dist = measureLoadedImageryDistribution([region], landBindings, 1, isSea);
    expect(dist.incomplete).toBe(false);
    expect(dist.status).toBe("measured");
    expect(dist.tileCount).toBe(1);

    // An excluded region with footprintPx=0 or covered by a coarser binding must still be skipped cleanly.
    const seaBadFootprint: LoadedImageryRegion = {
      tile: { z: 5, x: 5, y: 12 },
      footprintPx: 0,
      screenArea: 500,
      referenceLevel: 5,
    };
    const coarseParentBinding: LoadedImageryBinding = {
      tile: { z: 4, x: 2, y: 6 },
      table: null,
      directLevel: 2,
      directImage: "coarse-2",
      imagesBySlot: new Map(),
    };
    expect(measureLoadedImagery([region, seaBadFootprint], landBindings, 1, isSea)).toBeCloseTo(0, 6);
    expect(measureLoadedImagery([seaBadFootprint], [coarseParentBinding], 1, isSea)).toBeNull();
    const distExcluded = measureLoadedImageryDistribution([seaBadFootprint], [coarseParentBinding], 1, isSea);
    expect(distExcluded.status).toBe("empty");
    expect(distExcluded.incomplete).toBe(false);
    expect(distExcluded.tileCount).toBe(0);
  });
});

describe("terrain and imagery selection with procedural ocean", () => {
  it("reduces terrain leaves when flatFor marks tiles flat, and leaves default selection identical", () => {
    const { view } = makeView(30, -150, 2000, 60);
    const baseInput = {
      view,
      focus: null,
      targetPx: 4,
      errorPerSpacing: 0.25,
      segments: 16,
      minLevel: 0,
      maxLevel: 15,
      maxTiles: 160,
      hysteresis: { refineAbove: 1.2, coarsenBelow: 0.8 },
      previous: null,
      boundsFor: () => ({ min: 0, max: 0 }),
    };
    const baseline = selectTerrain(baseInput);
    const baselineAgain = selectTerrain({ ...baseInput, flatFor: undefined });
    expect(baselineAgain.leaves.map(l => l.key)).toEqual(baseline.leaves.map(l => l.key));

    const flat = selectTerrain({ ...baseInput, flatFor: () => true });
    expect(flat.leaves.length).toBeLessThan(baseline.leaves.length / 2);
    expect(Math.max(...flat.leaves.map(l => l.tile.z))).toBeLessThan(Math.max(...baseline.leaves.map(l => l.tile.z)));
  });

  it("stops imagery refinement immediately on sea tiles without shortfalls or hysteresis delay", () => {
    const { view } = makeView(30, -150, 2000, 45);
    const selector = createImagerySelector(() => 0);
    const source = {
      id: "osm-standard",
      version: "1",
      kind: "cartographic" as const,
      minLevel: 0,
      maxLevel: 19,
      tileWidth: 256,
      tileHeight: 256,
      variants: [],
    };
    const makeInput = (isSea: (tile: TerrainTile) => boolean, now: number): ImagerySelectionInput => ({
      view,
      source,
      offset: 0,
      surface: {
        heightAt: () => 0,
        boundsFor: () => ({ min: 0, max: 0 }),
        isSea,
      },
      availability: { isResident: () => false, isMissing: () => false },
      maxPages: 512,
      maxNodes: 2048,
      hysteresis: { refineAbove: 1.2, coarsenBelow: 0.8, coarsenAfterMs: 5000, pinMs: 5000 },
      now,
    });

    // First select with land everywhere so nodes become split in hysteresis memory.
    const landPlan = selector.step(makeInput(() => false, 0), Infinity, () => 0).plan!;
    expect(landPlan.leaves.length).toBeGreaterThan(10);
    expect(Math.max(...landPlan.leaves.map(l => l.tile.z))).toBeGreaterThan(10);

    // Next frame (now = 10 ms, well below 5000 ms pinMs/coarsenAfterMs): z >= 4 is sea.
    const seaPlan = selector.step(makeInput(tile => tile.z >= 4, 10), Infinity, () => 0).plan!;
    expect(seaPlan.leaves.length).toBeLessThan(landPlan.leaves.length);
    expect(Math.max(...seaPlan.leaves.map(l => l.tile.z))).toBe(4);
    expect(seaPlan.mergeCandidates).toEqual([]);
    const z4Leaves = seaPlan.leaves.filter(l => l.tile.z === 4);
    expect(z4Leaves.length).toBeGreaterThan(0);
    for (const leaf of z4Leaves) {
      expect(leaf.sea).toBe(true);
      expect(leaf.presumedMissing).toBe(true);
      expect(leaf.limit).toBeNull();
      expect(leaf.shortfall).toBeNull();
    }

    // All-sea surface reports zero limits and zero shortfalls.
    const allSeaPlan = selector.step(makeInput(() => true, 20), Infinity, () => 0).plan!;
    expect(allSeaPlan.limits).toEqual([]);
    expect(Object.values(allSeaPlan.shortfall.regions).every(n => n === 0)).toBe(true);
    expect(allSeaPlan.leaves.every(l => l.sea && l.presumedMissing && l.limit === null && l.shortfall === null)).toBe(true);
  });
});

describe("ocean shader plugins", () => {
  it("compiles once when sea toggles, writes oceanColor UBO only on sea, and provides GLSL and WGSL", () => {
    const scene = makeScene();
    const material = new StandardMaterial("ocean-mat", scene);
    const plugin = new OceanSurfaceMaterialPlugin(material);
    const markSpy = vi.spyOn(plugin, "markAllDefinesAsDirty");

    expect(plugin.priority).toBe(250);
    expect(plugin.isCompatible(ShaderLanguage.GLSL)).toBe(true);
    expect(plugin.isCompatible(ShaderLanguage.WGSL)).toBe(true);

    const defines = { TERRAIN_OCEAN: true };
    plugin.prepareDefines(defines as never);
    expect(defines.TERRAIN_OCEAN).toBe(false);

    // Flipping to sea marks defines dirty once.
    expect(plugin.setSea(true, [0.1, 0.2, 0.3])).toBe(true);
    expect(markSpy).toHaveBeenCalledTimes(1);
    plugin.prepareDefines(defines as never);
    expect(defines.TERRAIN_OCEAN).toBe(true);

    // Changing only colour updates uniforms without recompiling.
    expect(plugin.setSea(true, [0.4, 0.5, 0.6])).toBe(true);
    expect(markSpy).toHaveBeenCalledTimes(1);
    expect(plugin.setSea(true, [0.4, 0.5, 0.6])).toBe(false);

    const updateFloat4 = vi.fn();
    plugin.bindForSubMesh({ updateFloat4 } as unknown as UniformBuffer);
    expect(updateFloat4).toHaveBeenCalledWith("oceanColor", 0.4, 0.5, 0.6, 1);

    // Flipping back to land marks defines dirty and stops writing oceanColor.
    expect(plugin.setSea(false)).toBe(true);
    expect(markSpy).toHaveBeenCalledTimes(2);
    updateFloat4.mockClear();
    plugin.bindForSubMesh({ updateFloat4 } as unknown as UniformBuffer);
    expect(updateFloat4).not.toHaveBeenCalled();

    const glsl = plugin.getCustomCode("fragment", ShaderLanguage.GLSL);
    const wgsl = plugin.getCustomCode("fragment", ShaderLanguage.WGSL);
    expect(glsl?.CUSTOM_FRAGMENT_UPDATE_DIFFUSE).toContain("#ifdef TERRAIN_OCEAN");
    expect(glsl?.CUSTOM_FRAGMENT_UPDATE_DIFFUSE).toContain("oceanColor.rgb");
    expect(wgsl?.CUSTOM_FRAGMENT_UPDATE_DIFFUSE).toContain("#ifdef TERRAIN_OCEAN");
    expect(wgsl?.CUSTOM_FRAGMENT_UPDATE_DIFFUSE).toContain("uniforms.oceanColor.rgb");
    expect(plugin.getCustomCode("vertex", ShaderLanguage.GLSL)).toBeNull();
  });

  it("guards imagery atlas sampling and suppresses night lights on sea patches", () => {
    const scene = makeScene();
    const material = new StandardMaterial("ocean-combo", scene);
    const atlasPlugin = new ImageryAtlasMaterialPlugin(material);
    for (const lang of [ShaderLanguage.GLSL, ShaderLanguage.WGSL]) {
      const code = atlasPlugin.getCustomCode("fragment", lang)!;
      expect(code.CUSTOM_FRAGMENT_MAIN_BEGIN).toContain("#if defined(IMAGERY_ATLAS) && !defined(TERRAIN_OCEAN)");
      expect(code.CUSTOM_FRAGMENT_UPDATE_DIFFUSE).toContain("#if defined(IMAGERY_ATLAS) && !defined(TERRAIN_OCEAN)");
    }

    const { MaterialPlugin: TerrainLightMaterialPlugin, setTerrainLighting, setTerrainNightLightMap } =
      createTerrainLightingFixture({
        GROUND_LIGHT_TABLE,
        GROUND_LIGHT_SAMPLES,
        GROUND_LIGHT_LEAST_SINE,
        MERCATOR_MAX_LAT_DEG,
        NIGHT_RADIANCE_UNITS,
        groundLightAt,
      });
    setTerrainLighting(scene, {
      perPoint: true,
      centre: [0, 0, 0],
      sunDirection: [0, 0, 1],
      moonDirection: [0, 0, -1],
      sunScale: [1, 1, 1],
      moonScale: [0, 0, 0],
      ambient: [0.001, 0.001, 0.001],
      table: new Float32Array(GROUND_LIGHT_SAMPLES * 4),
      night: { axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], light: [0.1, 0.2, 0.3], picture: [0.01, 0.02, 0.03], floor: 0.5 },
    });
    setTerrainNightLightMap(scene, { texture: {} as BaseTexture, zoom: 0, x: 0, y: 0, tiles: 1 });
    const lightPlugin = new TerrainLightMaterialPlugin(material);

    const landDefines = { TERRAIN_OCEAN: false, TERRAIN_LIGHT: false, TERRAIN_LIGHT_PER_POINT: false, TERRAIN_NIGHT_LIGHTS: false, TERRAIN_LIGHT_LIT: false, TERRAIN_AERIAL_PERSPECTIVE: false };
    lightPlugin.prepareDefines(landDefines as never);
    expect(landDefines.TERRAIN_NIGHT_LIGHTS).toBe(true);

    const seaDefines = { TERRAIN_OCEAN: true, TERRAIN_LIGHT: false, TERRAIN_LIGHT_PER_POINT: false, TERRAIN_NIGHT_LIGHTS: false, TERRAIN_LIGHT_LIT: false, TERRAIN_AERIAL_PERSPECTIVE: false };
    lightPlugin.prepareDefines(seaDefines as never);
    expect(seaDefines.TERRAIN_NIGHT_LIGHTS).toBe(false);
  });
});

describe("createRasterTilesRuntime procedural ocean integration", () => {
  async function flush(): Promise<void> {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  }

  function setupRuntime(options: {
    latDeg: number;
    lonDeg: number;
    zoomMeters: number;
    pitchDeg?: number;
    heightFor: (tile: TerrainTile) => number[];
    ocean?: "surface" | "off";
  }) {
    const settings = createEngineSettings();
    settings.set("map.terrain.reselectWhileMoving", 0);
    if (options.ocean) settings.set("map.ocean", options.ocean);
    const { scene, controller } = makeView(options.latDeg, options.lonDeg, options.zoomMeters, options.pitchDeg ?? 45);
    const terrainPending: Array<{ tile: TerrainTile; resolve(grid: TerrainGrid): void }> = [];
    const requestedImageryUrls: string[] = [];
    let now = 0;
    const runtime = createRasterTilesRuntime({
      scene,
      source: RASTER_BASE_MAP_SOURCES[0],
      imagery: "atlas",
      settings,
      nowMs: () => now,
      after: testAfter,
      requestRender: () => {},
      meshRebuildCpuMs: () => 16,
      loadMapTexture: (_url, s) => new Texture(null, s),
      attachTerrainLighting: () => ({}) as never,
      createTerrainLoader: () => ({
        dispose: () => {},
        getMetrics: () => ({ active: 0, decoding: 0, queued: 0, decodedBytes: 0 }),
        setPaused: () => {},
        load: (tile: TerrainTile) => new Promise<TerrainGrid>(resolve => terrainPending.push({ tile, resolve })),
        loadPatch: (tile: TerrainTile) => new Promise<TerrainGrid>(resolve => terrainPending.push({ tile, resolve })),
      }),
      imageryPorts: {
        device: testAtlasDevice(scene),
        capabilities: { backend: "webgl2", maxTextureSize: 8192, explicitGradients: true },
        createAbortController: () => new AbortController(),
        loader: {
          async load(url, { width, height }) {
            requestedImageryUrls.push(url);
            return { width, height, compressedBytes: 1, pages: [[new Uint8Array(4)]] };
          },
        },
      },
      log: { warn: () => {} },
    });

    const step = async (resolveTerrain = true) => {
      if (resolveTerrain) {
        for (const item of terrainPending.splice(0)) {
          const vals = options.heightFor(item.tile);
          const size = Math.round(Math.sqrt(vals.length));
          item.resolve({ ...item.tile, size, heights: new Float32Array(vals) });
        }
      }
      await flush();
      now += 200;
      runtime.update();
      await flush();
      runtime.update();
    };

    const visibleOceanPlugins = (minZoom = 5) =>
      scene.meshes
        .filter(m => {
          if (!m.isEnabled() || !m.metadata?.mapSurface) return false;
          const z = Number(m.name.split("-").at(-1)!.split("/")[0]);
          return z >= minZoom;
        })
        .map(m => (m.material as StandardMaterial).pluginManager!.getPlugin<OceanSurfaceMaterialPlugin>("OceanSurface")!);

    return { scene, controller, settings, runtime, terrainPending, requestedImageryUrls, step, visibleOceanPlugins };
  }

  it("flattens AWS ocean bathymetry to 0 m, skips ocean imagery, updates colour on basemap switch, and toggles live", async () => {
    // 4x4 grid filled with -4000 m deep ocean (AWS Terrarium style).
    const deep = new Array<number>(16).fill(-4000);
    const { runtime, settings, requestedImageryUrls, step, visibleOceanPlugins } = setupRuntime({
      latDeg: 30,
      lonDeg: -150,
      zoomMeters: 5000,
      heightFor: () => deep,
    });
    try {
      for (let i = 0; i < 6; i++) await step(true);

      // Bathymetry flattened to 0 m (mesh height is 0 m minus coarse-tile chord sagitta, never -4000 m).
      const hit = runtime.sampleHeight!(30, -150);
      expect(hit).not.toBeNull();
      expect(hit!.heightMeters).toBeGreaterThan(-50);
      expect(hit!.heightMeters).toBeLessThanOrEqual(1);
      // With decoded-grid contact queries (robustOrbitLOD), height is exact 0 m.
      settings.set("map.terrain.robustOrbitLOD", true);
      expect(runtime.sampleHeight!(30, -150)!.heightMeters).toBe(0);
      settings.set("map.terrain.robustOrbitLOD", false);

      // Visible ocean tiles use TERRAIN_OCEAN = true with USGS ocean colour.
      const plugins = visibleOceanPlugins();
      expect(plugins.length).toBeGreaterThan(0);
      expect(plugins.every(p => p.isSea())).toBe(true);
      expect(plugins[0].getColor()).toEqual(RASTER_BASE_MAP_SOURCES[0].oceanColor ?? DEFAULT_OCEAN_COLOR);

      // Switch basemap to OpenStreetMap once z >= 5 sea is classified:
      // colour updates once displayed and ZERO ocean imagery tiles above z=5 are requested.
      requestedImageryUrls.length = 0;
      const osm = RASTER_BASE_MAP_SOURCES.find(s => s.id === "osm-standard")!;
      runtime.setSource(osm);
      for (let i = 0; i < 4; i++) await step(true);
      expect(visibleOceanPlugins()[0].getColor()).toEqual(osm.oceanColor);

      const highZoomAfter = requestedImageryUrls.filter(url => {
        const match = url.match(/\/(\d+)\/\d+\/\d+(?:\.png)?$/);
        return match && Number(match[1]) > 5;
      });
      expect(highZoomAfter).toEqual([]);

      // Live toggle to "off" restores -4000 m bathymetry and turns off TERRAIN_OCEAN.
      settings.set("map.ocean", "off");
      for (let i = 0; i < 4; i++) await step(true);
      expect(runtime.sampleHeight!(30, -150)!.heightMeters).toBeLessThan(-3950);
      const offPlugins = visibleOceanPlugins(0);
      expect(offPlugins.length).toBeGreaterThan(0);
      expect(offPlugins.every(p => !p.isSea())).toBe(true);

      // Live toggle back to "surface" flattens back to 0 m and re-enables TERRAIN_OCEAN.
      settings.set("map.ocean", "surface");
      for (let i = 0; i < 4; i++) await step(true);
      expect(runtime.sampleHeight!(30, -150)!.heightMeters).toBeGreaterThan(-50);
      const onPlugins = visibleOceanPlugins();
      expect(onPlugins.length).toBeGreaterThan(0);
      expect(onPlugins.every(p => p.isSea())).toBe(true);
    } finally {
      runtime.dispose();
    }
  });

  it("keeps below-sea-level land (Schiphol -4 m) and tiny islands (Maldives +2 m pixel) as land", async () => {
    const schiphol = new Array<number>(16).fill(-4);
    const env1 = setupRuntime({ latDeg: 52.31, lonDeg: 4.76, zoomMeters: 5000, heightFor: () => schiphol });
    try {
      for (let i = 0; i < 5; i++) await env1.step(true);
      env1.settings.set("map.terrain.robustOrbitLOD", true);
      expect(env1.runtime.sampleHeight!(52.31, 4.76)!.heightMeters).toBe(-4);
      const p1 = env1.visibleOceanPlugins();
      expect(p1.length).toBeGreaterThan(0);
      expect(p1.every(p => !p.isSea())).toBe(true);
      // Constant-height dry land must not drop terrain zoom and cap imagery via binding-depth.
      const schipholHighZ = env1.requestedImageryUrls.filter(url => {
        const m = url.match(/\/(\d+)\/\d+\/\d+(?:\.png)?$/);
        return m && Number(m[1]) >= 12;
      });
      expect(schipholHighZ.length).toBeGreaterThan(0);
    } finally {
      env1.runtime.dispose();
    }

    const islet = new Array<number>(16).fill(0);
    islet[5] = 2;
    const env2 = setupRuntime({ latDeg: 4.175, lonDeg: 73.509, zoomMeters: 5000, heightFor: () => islet });
    try {
      for (let i = 0; i < 5; i++) await env2.step(true);
      const p2 = env2.visibleOceanPlugins();
      expect(p2.length).toBeGreaterThan(0);
      expect(p2.every(p => !p.isSea())).toBe(true);
    } finally {
      env2.runtime.dispose();
    }
  });

  it("does not classify tiles as sea from coarse z < 5 stand-in grids before z >= 5 elevation arrives", async () => {
    const zeros = new Array<number>(16).fill(0);
    const { runtime, terrainPending, step, visibleOceanPlugins } = setupRuntime({
      latDeg: 30,
      lonDeg: -150,
      zoomMeters: 5000,
      heightFor: () => zeros,
    });
    try {
      // Initial update queues terrain requests; resolve ONLY z < 5 coarse grids.
      await step(false);
      for (let round = 0; round < 3; round++) {
        const coarse = terrainPending.filter(item => item.tile.z < 5);
        for (const item of coarse) {
          terrainPending.splice(terrainPending.indexOf(item), 1);
          item.resolve({ ...item.tile, size: 4, heights: new Float32Array(zeros) });
        }
        await step(false);
      }
      const visibleCoarse = visibleOceanPlugins(0);
      expect(visibleCoarse.length).toBeGreaterThan(0);
      expect(visibleCoarse.every(p => !p.isSea())).toBe(true);

      // Once z >= 5 detail arrives, ocean patches flip to sea.
      for (let i = 0; i < 4; i++) await step(true);
      expect(visibleOceanPlugins().some(p => p.isSea())).toBe(true);
    } finally {
      runtime.dispose();
    }
  });

  it("never skips imagery for ocean sub-tiles inside a visible coastal terrain patch", async () => {
    // Coastal grid: west half (cols 0..7) is 0 m ocean, east half (cols 8..15) is +120 m land.
    // Every terrain tile has mixed ocean + land, so TERRAIN_OCEAN is false on every visible patch.
    const coastal = new Array<number>(16 * 16).fill(0);
    for (let r = 0; r < 16; r++) for (let c = 8; c < 16; c++) coastal[r * 16 + c] = 120;
    const { runtime, requestedImageryUrls, step, visibleOceanPlugins } = setupRuntime({
      latDeg: 30,
      lonDeg: -150,
      zoomMeters: 5000,
      heightFor: () => coastal,
    });
    try {
      for (let i = 0; i < 6; i++) await step(true);
      const coastalPlugins = visibleOceanPlugins(0);
      expect(coastalPlugins.length).toBeGreaterThan(0);
      expect(coastalPlugins.every(p => !p.isSea())).toBe(true);
      // Even though sub-tiles inside the west half have 0 m elevation in the parent grid,
      // imagery MUST still be requested at high zoom because the covering terrain patch is coastal.
      const highZoom = requestedImageryUrls.filter(url => {
        const match = url.match(/\/(\d+)\/(\d+)\/(\d+)(?:\.png)?$/);
        return match && Number(match[1]) > 8;
      });
      expect(highZoom.length).toBeGreaterThan(0);
    } finally {
      runtime.dispose();
    }
  });

  it("unpins previously resident ocean detail slots and releases sea page-table blocks when toggling ocean on", async () => {
    const deep = new Array<number>(16).fill(-4000);
    const { runtime, settings, step } = setupRuntime({
      latDeg: 30,
      lonDeg: -150,
      zoomMeters: 3000,
      ocean: "off",
      heightFor: () => deep,
    });
    try {
      for (let i = 0; i < 8; i++) await step(true);
      const offDiag = runtime.getImageryDiagnostics!().atlas!;
      expect(offDiag.residency.pinnedPages).toBeGreaterThan(16);
      expect(offDiag.binding.blocks).toBeGreaterThan(0);

      // Enable procedural ocean: ocean leaves drop out of display, unpinning detail slots and freeing blocks.
      settings.set("map.ocean", "surface");
      for (let i = 0; i < 6; i++) await step(true);
      const onDiag = runtime.getImageryDiagnostics!().atlas!;
      expect(onDiag.residency.pinnedPages).toBeLessThan(offDiag.residency.pinnedPages);
      expect(onDiag.residency.pinnedPages).toBeLessThanOrEqual(20);
      expect(onDiag.plan!.regions.length).toBeGreaterThan(0);
      expect(onDiag.plan!.regions.every(r => Number(r.key.split("/")[0]) <= 4)).toBe(true);
      expect(onDiag.binding.blocks).toBe(0);
    } finally {
      runtime.dispose();
    }
  });

  it("keeps loadedTarget and distribution accurate on coastal views when moving or re-measuring", async () => {
    // East of lon -150 is land (+100 m), west of lon -150 is ocean (0 m).
    const { runtime, controller, step } = setupRuntime({
      latDeg: 30,
      lonDeg: -150,
      zoomMeters: 15000,
      pitchDeg: 35,
      heightFor: tile => {
        const n = 2 ** tile.z;
        const westLon = (tile.x / n) * 360 - 180;
        const eastLon = ((tile.x + 1) / n) * 360 - 180;
        if (eastLon <= -150) return new Array<number>(16).fill(0);
        if (westLon >= -150) return new Array<number>(16).fill(100);
        return Array.from({ length: 16 }, (_, i) => (i % 4 < 2 ? 0 : 100));
      },
    });
    try {
      for (let i = 0; i < 8; i++) await step(true);
      // Move camera slightly to force the non-reusable measureImageryView path in refreshLoadedDetail.
      controller.applyViewState({ latDeg: 30.01, lonDeg: -149.99, zoomMeters: 15000, headingDeg: 5, pitchDeg: 35 });
      for (let i = 0; i < 6; i++) await step(true);
      const feedback = runtime.getDetailFeedback();
      expect(feedback.loadedTarget).not.toBeNull();
      // Loaded target on the land side should stay near 0 (normal detail), not dragged down to -6 by z=2 ocean fallback.
      expect(feedback.loadedTarget!).toBeGreaterThan(-2);
      expect(feedback.distribution!.status).toBe("measured");
      expect(feedback.distribution!.incomplete).toBe(false);
    } finally {
      runtime.dispose();
    }
  });

  it("handles live map.ocean toggle races while async terrain meshWorkers are in flight", async () => {
    const settings = createEngineSettings();
    settings.register(WASM_PARAMETERS);
    settings.set("wasm.tier", "typescript-worker");
    settings.set("map.terrain.reselectWhileMoving", 0);
    settings.set("map.ocean", "surface");
    const { scene } = makeView(30, -150, 5000, 45);
    const jobs: Array<{
      input: Parameters<ReturnType<typeof meshWorkerRuntime.createTerrainMeshWorkers>["prepare"]>[0];
      signal?: AbortSignal;
      resolve: (value: Awaited<ReturnType<ReturnType<typeof meshWorkerRuntime.createTerrainMeshWorkers>["prepare"]>>) => void;
    }> = [];
    const prepare = vi.fn<ReturnType<typeof meshWorkerRuntime.createTerrainMeshWorkers>["prepare"]>((input, opts) =>
      new Promise(resolve => jobs.push({ input, signal: opts?.signal, resolve })));
    vi.spyOn(meshWorkerRuntime, "createTerrainMeshWorkers").mockReturnValue({ prepare, stats: () => ({}) as never, dispose() {} });

    const terrainPending: Array<{ tile: TerrainTile; resolve(grid: TerrainGrid): void }> = [];
    let now = 0;
    const runtime = createRasterTilesRuntime({
      scene,
      source: RASTER_BASE_MAP_SOURCES[0],
      imagery: "atlas",
      settings,
      nowMs: () => now,
      after: testAfter,
      requestRender: () => {},
      meshRebuildCpuMs: () => 16,
      loadMapTexture: (_url, s) => new Texture(null, s),
      attachTerrainLighting: () => ({}) as never,
      createTerrainMeshWorker: () => null,
      createTerrainLoader: () => ({
        dispose: () => {},
        getMetrics: () => ({ active: 0, decoding: 0, queued: 0, decodedBytes: 0 }),
        setPaused: () => {},
        load: (tile: TerrainTile) => new Promise<TerrainGrid>(resolve => terrainPending.push({ tile, resolve })),
        loadPatch: (tile: TerrainTile) => new Promise<TerrainGrid>(resolve => terrainPending.push({ tile, resolve })),
      }),
      imageryPorts: {
        device: testAtlasDevice(scene),
        capabilities: { backend: "webgl2", maxTextureSize: 8192, explicitGradients: true },
        createAbortController: () => new AbortController(),
        loader: { async load(_url, { width, height }) { return { width, height, compressedBytes: 1, pages: [[new Uint8Array(4)]] }; } },
      },
      log: { warn: () => {} },
    });
    const resolveJob = (job: (typeof jobs)[number]) => {
      const target = terrainMeshTarget({ segments: job.input.segments }, job.input.tile, job.input.grid);
      job.resolve({ geometry: { segments: job.input.segments, targetPositions: target.positions, heightBounds: target.heightBounds } } as never);
    };
    try {
      runtime.update();
      await flush();
      // Resolve terrain grids for z >= 5 with deep sea (-4000 m), leaving meshWorker jobs in flight.
      const deep = new Array<number>(16).fill(-4000);
      for (const item of terrainPending.splice(0)) {
        item.resolve({ ...item.tile, size: 4, heights: new Float32Array(deep) });
      }
      await flush();
      const firstBatch = jobs.splice(0);
      expect(firstBatch.length).toBeGreaterThan(0);
      // Initial jobs should have received flattened 0 m grids because map.ocean is "surface".
      expect(firstBatch.every(j => j.input.grid!.heights[0] === 0)).toBe(true);

      // Toggle map.ocean OFF while those initial workers are still in flight!
      settings.set("map.ocean", "off");
      await flush();
      // Every in-flight deep-sea job must be aborted and re-dispatched with raw -4000 m heights.
      expect(firstBatch.every(j => j.signal?.aborted)).toBe(true);
      const retryBatch = jobs.splice(0);
      expect(retryBatch.length).toBeGreaterThan(0);
      expect(retryBatch.every(j => j.input.grid!.heights[0] === -4000)).toBe(true);

      // Even if the stale firstBatch resolves late, only retryBatch commits (-4000 m).
      for (const j of firstBatch) resolveJob(j);
      for (const j of retryBatch) resolveJob(j);
      await flush();
      now += 200;
      runtime.update();
      await flush();
      runtime.update();
      expect(runtime.sampleHeight!(30, -150)!.heightMeters).toBeLessThan(-3950);

      // Now toggle back to "surface" while settled at -4000 m and let the 0 m jobs finish.
      jobs.length = 0;
      settings.set("map.ocean", "surface");
      await flush();
      const surfaceBatch = jobs.splice(0);
      expect(surfaceBatch.length).toBeGreaterThan(0);
      expect(surfaceBatch.every(j => j.input.grid!.heights[0] === 0)).toBe(true);
      for (const j of surfaceBatch) resolveJob(j);
      await flush();
      now += 200;
      runtime.update();
      expect(runtime.sampleHeight!(30, -150)!.heightMeters).toBeGreaterThan(-50);

      // After switching terrain source (incrementing terrainGeneration), toggling map.ocean
      // must NOT dispatch worker jobs for obsolete-generation cache-only tiles.
      jobs.length = 0;
      runtime.setTerrainSource(AWS_TERRARIUM);
      // Do not resolve new terrain yet; all tiles remain on old generation or pending.
      // Force one extra tile into cache-only by leaving terrainPending unresolved, then toggle map.ocean.
      const callsBefore = prepare.mock.calls.length;
      settings.set("map.ocean", "off");
      await flush();
      expect(prepare.mock.calls.length).toBe(callsBefore);
    } finally {
      runtime.dispose();
    }
  });

  it("clears sea state on terrain source / coarserElevation changes and updates oceanColor-only setSource calls", async () => {
    const zeros = new Array<number>(16).fill(0);
    const { runtime, settings, step, visibleOceanPlugins } = setupRuntime({
      latDeg: 30,
      lonDeg: -150,
      zoomMeters: 5000,
      heightFor: () => zeros,
    });
    try {
      for (let i = 0; i < 6; i++) await step(true);
      const initialSea = visibleOceanPlugins();
      expect(initialSea.length).toBeGreaterThan(0);
      expect(initialSea.every(p => p.isSea())).toBe(true);

      // Updating only oceanColor on the same source ID/version/urlTemplate updates ocean uniforms in place.
      const customColor: readonly [number, number, number] = [0.22, 0.33, 0.44];
      runtime.setSource({ ...RASTER_BASE_MAP_SOURCES[0], oceanColor: customColor });
      expect(visibleOceanPlugins()[0].getColor()).toEqual(customColor);

      // Switching terrain source invalidates old generation sea flags immediately (before new grids arrive).
      runtime.setTerrainSource(AWS_TERRARIUM);
      const afterSourceSwitch = visibleOceanPlugins();
      expect(afterSourceSwitch.length).toBeGreaterThan(0);
      expect(afterSourceSwitch.every(p => !p.isSea())).toBe(true);

      // Re-settle on new terrain source, then bump map.terrain.coarserElevation.
      for (let i = 0; i < 6; i++) await step(true);
      expect(visibleOceanPlugins().some(p => p.isSea())).toBe(true);
      settings.set("map.terrain.coarserElevation", 1);
      const afterCoarser = visibleOceanPlugins();
      expect(afterCoarser.length).toBeGreaterThan(0);
      expect(afterCoarser.every(p => !p.isSea())).toBe(true);
    } finally {
      runtime.dispose();
    }
  });
});
