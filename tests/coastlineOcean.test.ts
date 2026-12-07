import { describe, expect, it, vi } from "vitest";
import {
  GeospatialCamera,
  GeospatialClippingBehavior,
  Matrix,
  Mesh,
  NullEngine,
  PBRMaterial,
  Scene,
  ShaderLanguage,
  StandardMaterial,
  Texture,
  TransformNode,
  Vector3,
} from "@babylonjs/core";
import {
  HostCameraController as CameraController,
  createEngineSettings,
  testAfter,
  testAtlasDevice,
} from "../fixtures/composition/runtimeHost.js";
import {
  classifyOceanRings,
  decodeMvtOceanTile,
  pointInOceanRings,
} from "../src/terrain/coastline/mvtOcean.js";
import {
  COASTLINE_SDF_MAX_TEXELS,
  computeCoastlineSdf,
  computeCoastlineSdfCropped,
  sampleSdfPoint,
  rasterizeOceanTileInto,
  sampleSdfRange,
} from "../src/terrain/coastline/coastlineSdf.js";
import {
  COASTLINE_SDF_TEXTURE_SIZE,
  createCoastlineStore,
  type CoastlineFetch,
} from "../src/terrain/coastline/coastlineStore.js";
import { getGlobalCoastlineTiles } from "../src/terrain/coastline/globalCoastline.js";
import {
  createCoastlineSdfWorkerRunner,
  installCoastlineSdfWorkerKernel,
  type CoastlineSdfReply,
  type CoastlineSdfRequest,
  type CoastlineSdfWorkerPort,
  type CoastlineSdfWorkerScope,
} from "../src/browser/coastlineSdfWorker.js";
import { createCoastlineRuntime } from "../src/babylon/imagery/coastlineTexture.js";
import {
  getOceanCoastlineState,
  getOceanSurfacePlugin,
  OceanSurfaceMaterialPlugin,
  setOceanCoastlineState,
} from "../src/babylon/imagery/oceanSurfacePlugin.js";
import { GROUND_LIGHT_LEAST_SINE, GROUND_LIGHT_SAMPLES, GROUND_LIGHT_TABLE, MERCATOR_MAX_LAT_DEG, NIGHT_RADIANCE_UNITS, groundLightAt } from "@foss-earth/sky";
import { createTerrainLightingFixture } from "../fixtures/composition/terrainLightHost.js";
import { googleBoundsMercatorRect } from "../src/terrain/googleOcean.js";
import { lonLatToMercator } from "../src/terrain/imagery/imageryGeometry.js";
import { geodeticToEcef, DEG_TO_RAD } from "../src/camera/cameraMath.js";
import { createGoogleTilesRuntime, type GoogleTilesRenderer } from "../src/babylon/createTilesRuntime.js";
import { createRasterTilesRuntime } from "../src/babylon/createRasterTilesRuntime.js";
import { RASTER_BASE_MAP_SOURCES } from "../src/map/rasterBaseMaps.js";
import type { TerrainGrid, TerrainTile } from "../src/terrain/terrainGrid.js";

// ─── Minimal MVT v2 Protobuf Encoder (Test Helper) ──────────────────

function encodeVarint(value: number, out: number[]): void {
  let v = value >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
}

function encodeZigZag(n: number): number {
  return ((n << 1) ^ (n >> 31)) >>> 0;
}

function encodeTag(field: number, wire: number, out: number[]): void {
  encodeVarint((field << 3) | wire, out);
}

function encodeBytes(field: number, bytes: number[], out: number[]): void {
  encodeTag(field, 2, out);
  encodeVarint(bytes.length, out);
  for (let i = 0; i < bytes.length; i++) out.push(bytes[i]);
}

function encodeString(field: number, text: string, out: number[]): void {
  const bytes = Array.from(new TextEncoder().encode(text));
  encodeBytes(field, bytes, out);
}

function encodePackedUints(field: number, values: number[], out: number[]): void {
  const packed: number[] = [];
  for (const v of values) encodeVarint(v, packed);
  encodeBytes(field, packed, out);
}

function encodePolygonGeometry(rings: Array<Array<[number, number]>>): number[] {
  const cmds: number[] = [];
  let cx = 0;
  let cy = 0;
  for (const ring of rings) {
    if (ring.length < 3) continue;
    // MoveTo(1)
    cmds.push((1 << 3) | 1);
    const [x0, y0] = ring[0];
    cmds.push(encodeZigZag(x0 - cx), encodeZigZag(y0 - cy));
    cx = x0;
    cy = y0;
    // LineTo(ring.length - 1)
    cmds.push(((ring.length - 1) << 3) | 2);
    for (let i = 1; i < ring.length; i++) {
      const [xi, yi] = ring[i];
      cmds.push(encodeZigZag(xi - cx), encodeZigZag(yi - cy));
      cx = xi;
      cy = yi;
    }
    // ClosePath(1)
    cmds.push((1 << 3) | 7);
  }
  return cmds;
}

function buildMvtBuffer(layers: Array<{
  name: string;
  extent?: number;
  features: Array<{
    classValue?: string;
    rings: Array<Array<[number, number]>>;
  }>;
}>): ArrayBuffer {
  const tileBytes: number[] = [];
  for (const layer of layers) {
    const layerBytes: number[] = [];
    encodeString(1, layer.name, layerBytes);
    encodeTag(5, 0, layerBytes);
    encodeVarint(layer.extent ?? 4096, layerBytes);
    encodeTag(15, 0, layerBytes);
    encodeVarint(2, layerBytes);

    const keys: string[] = [];
    const values: string[] = [];
    const internKey = (k: string): number => {
      let idx = keys.indexOf(k);
      if (idx === -1) { idx = keys.length; keys.push(k); }
      return idx;
    };
    const internVal = (v: string): number => {
      let idx = values.indexOf(v);
      if (idx === -1) { idx = values.length; values.push(v); }
      return idx;
    };

    for (const feat of layer.features) {
      const featBytes: number[] = [];
      if (feat.classValue !== undefined) {
        encodePackedUints(2, [internKey("class"), internVal(feat.classValue)], featBytes);
      }
      encodeTag(3, 0, featBytes);
      encodeVarint(3, featBytes); // GeomType = POLYGON
      encodePackedUints(4, encodePolygonGeometry(feat.rings), featBytes);
      encodeBytes(2, featBytes, layerBytes);
    }

    for (const k of keys) encodeString(3, k, layerBytes);
    for (const v of values) {
      const valBytes: number[] = [];
      encodeString(1, v, valBytes);
      encodeBytes(4, valBytes, layerBytes);
    }

    encodeBytes(3, layerBytes, tileBytes);
  }
  return new Uint8Array(tileBytes).buffer;
}

function makeRegistry() {
  return createEngineSettings();
}

function makeRasterView(latDeg: number, lonDeg: number, zoomMeters: number, headingDeg = 0, pitchDeg = 0) {
  const engine = new NullEngine({
    renderWidth: 1280,
    renderHeight: 720,
    textureSize: 8192,
    deterministicLockstep: false,
    lockstepMaxSteps: 1,
  });
  Object.assign(engine, { updateTextureData: vi.fn() });
  engine.getCaps().maxTextureSize = 8192;
  const scene = new Scene(engine);
  scene.useRightHandedSystem = true;
  const camera = new GeospatialCamera("coastline-camera", scene, { planetRadius: 6378137 });
  camera.addBehavior(new GeospatialClippingBehavior());
  const controller = new CameraController(camera);
  controller.applyViewState({ latDeg, lonDeg, zoomMeters, headingDeg, pitchDeg });
  scene.render();
  return { engine, scene, controller };
}

// ─── 1. MVT Protobuf Decoder Tests ──────────────────────────────────

describe("mvtOcean protobuf decoder", () => {
  it("extracts only water[class=ocean] polygons, ignores lakes/rivers, and preserves island holes", () => {
    const pbf = buildMvtBuffer([
      {
        name: "water",
        extent: 4096,
        features: [
          {
            classValue: "lake",
            rings: [[[100, 100], [500, 100], [500, 500], [100, 500]]],
          },
          {
            classValue: "river",
            rings: [[[600, 100], [900, 100], [900, 500], [600, 500]]],
          },
          {
            classValue: "ocean",
            rings: [
              // Full-tile ocean outer ring (CW)
              [[0, 0], [4096, 0], [4096, 4096], [0, 4096]],
              // Interior island hole (CCW) around [1800..2200]
              [[1800, 1800], [1800, 2200], [2200, 2200], [2200, 1800]],
            ],
          },
        ],
      },
    ]);

    const decoded = decodeMvtOceanTile(new Uint8Array(pbf));
    expect(decoded.kind).toBe("coastal");
    expect(decoded.rings.length).toBe(2);
    // Open water corner -> ocean
    expect(pointInOceanRings(200, 200, decoded.rings)).toBe(true);
    // Island hole center -> land (not ocean)
    expect(pointInOceanRings(2000, 2000, decoded.rings)).toBe(false);
    // Lake-only tile -> pure land
    const lakeOnly = decodeMvtOceanTile(new Uint8Array(buildMvtBuffer([{
      name: "water",
      features: [{ classValue: "lake", rings: [[[0, 0], [4096, 0], [4096, 4096], [0, 4096]]] }],
    }])));
    expect(lakeOnly.kind).toBe("land");
    expect(lakeOnly.rings.length).toBe(0);
  });

  it("decodes Shortbread ocean layer and handles empty/corrupt buffers safely", () => {
    const shortbread = buildMvtBuffer([{
      name: "ocean",
      features: [{ rings: [[[-64, -64], [4160, -64], [4160, 4160], [-64, 4160]]] }],
    }]);
    const decoded = decodeMvtOceanTile(new Uint8Array(shortbread));
    expect(decoded.kind).toBe("ocean");
    expect(classifyOceanRings(decoded.rings, 4096)).toBe("ocean");

    expect(decodeMvtOceanTile(new Uint8Array(0)).kind).toBe("land");
    expect(decodeMvtOceanTile(new Uint8Array([0xff, 0xff, 0xff, 0x01])).kind).toBe("land");
  });
});

// ─── 2. Coastline SDF & Antimeridian Wrap Tests ─────────────────────

describe("coastlineSdf exact 2D EDT and antimeridian wrap", () => {
  it("computes accurate signed distances and wraps seamlessly across the antimeridian", () => {
    const size = 64;
    const occ = new Uint8Array(size * size);
    // Vertical land strip along the antimeridian columns x=0..1 and x=62..63; rest is ocean
    occ.fill(1);
    for (let y = 0; y < size; y++) {
      occ[y * size + 0] = 0;
      occ[y * size + 1] = 0;
      occ[y * size + (size - 2)] = 0;
      occ[y * size + (size - 1)] = 0;
    }

    const wrapped = computeCoastlineSdf(occ, size, size, true);
    const clamped = computeCoastlineSdf(occ, size, size, false);

    // At x=0 (land edge adjacent to x=63 land across wrap): with wrapX=true, distance to ocean is 2 texels (-1.5..-2)
    // Both sides of the seam (x=0 and x=63) must have identical SDF values under wrapX=true.
    const row = 32;
    expect(wrapped.r8[row * size + 0]).toBe(wrapped.r8[row * size + (size - 1)]);
    expect(wrapped.r8[row * size + 2]).toBe(wrapped.r8[row * size + (size - 3)]);
    // Deep ocean center (x=32) should be positive (ocean) near +30 texels
    const midTexels = ((wrapped.r8[row * size + 32] / 255) - 0.5) * (COASTLINE_SDF_MAX_TEXELS * 2);
    expect(midTexels).toBeGreaterThan(25);
    // Land center (x=0) should be negative
    const landTexels = ((wrapped.r8[row * size + 0] / 255) - 0.5) * (COASTLINE_SDF_MAX_TEXELS * 2);
    expect(landTexels).toBeLessThan(-1);
    expect(clamped.width).toBe(size);

    // sampleSdfRange across wrapped interval [0.98, 1.02] (straddling x=62..63 and x=0..1) sees pure land
    const seamRange = sampleSdfRange(wrapped, 0.98, 1.02, 0.4, 0.6, true);
    expect(seamRange.maxTexels).toBeLessThan(0);
    // sampleSdfRange across open ocean [0.3, 0.7] sees pure positive ocean
    const oceanRange = sampleSdfRange(wrapped, 0.3, 0.7, 0.3, 0.7, true);
    expect(oceanRange.minTexels).toBeGreaterThan(10);
  });

  it("rasterizes an ocean tile with an island hole into an occupancy grid", () => {
    const occ = new Uint8Array(64 * 64);
    rasterizeOceanTileInto(
      {
        extent: 4096,
        kind: "coastal",
        rings: [
          new Int16Array([0, 0, 4096, 0, 4096, 4096, 0, 4096]),
          new Int16Array([1024, 1024, 1024, 3072, 3072, 3072, 3072, 1024]),
        ],
      },
      occ,
      64,
      0,
      0,
      64,
    );
    expect(occ[2 * 64 + 2]).toBe(1); // ocean corner
    expect(occ[32 * 64 + 32]).toBe(0); // island center
  });
});

// ─── 3. Bundled Global Coastline & Streaming CoastlineStore Tests ───

describe("globalCoastline and CoastlineStore", () => {
  it("bundled z=2 global coastline accurately classifies open Pacific, Cape Canaveral, Minneapolis, and Lake Michigan offline", () => {
    const tiles = getGlobalCoastlineTiles();
    expect(tiles.length).toBe(16);

    const store = createCoastlineStore({ offline: true });

    const classifyPoint = (latDeg: number, lonDeg: number, span = 0.002, bufferMeters = 0) => {
      const m = lonLatToMercator(lonDeg, latDeg);
      return store.classifyMercatorBounds(
        Math.max(0, m.x - span),
        Math.min(1, m.x + span),
        Math.max(0, m.y - span),
        Math.min(1, m.y + span),
        bufferMeters,
      );
    };

    // Open Pacific Ocean -> ocean immediately with 0 fetches
    expect(classifyPoint(0, -150)).toBe("ocean");
    // Open Atlantic east of Florida -> ocean
    expect(classifyPoint(28.4, -70.0)).toBe("ocean");
    // Cape Canaveral shoreline -> coastal
    expect(classifyPoint(28.4, -80.6, 0.008)).toBe("coastal");
    // Minneapolis (deep inland) -> land
    expect(classifyPoint(45.0, -93.3)).toBe("land");
    // Lake Michigan (freshwater inland lake) -> land (NOT ocean!)
    expect(classifyPoint(43.5, -87.0)).toBe("land");

    // Zoomed-out coarse tile z=3 over open South Pacific -> ocean immediately!
    expect(store.classifyTile(3, 1, 5, 0)).toBe("ocean");
    store.dispose();
  });

  it("streams OpenFreeMap MVT detail only near coast, skips inland/orbital, detects tiny islands, and respects coastBufferMeters", async () => {
    const requestedUrls: string[] = [];
    // Synthetic MVT response: ocean everywhere except a small island in the middle of tile 8/71/108
    const islandPbf = buildMvtBuffer([{
      name: "water",
      features: [{
        classValue: "ocean",
        rings: [
          [[0, 0], [4096, 0], [4096, 4096], [0, 4096]],
          [[1500, 1500], [1500, 2500], [2500, 2500], [2500, 1500]],
        ],
      }],
    }]);
    const pureOceanPbf = buildMvtBuffer([{
      name: "water",
      features: [{
        classValue: "ocean",
        rings: [[[-64, -64], [4160, -64], [4160, 4160], [-64, 4160]]],
      }],
    }]);

    const now = 1000;
    const changes: number[] = [];
    const fetchMock: CoastlineFetch = async (url) => {
      requestedUrls.push(url);
      if (url.includes("/8/71/108.pbf")) {
        return { ok: true, status: 200, arrayBuffer: async () => islandPbf, json: async () => ({}) };
      }
      return { ok: true, status: 200, arrayBuffer: async () => pureOceanPbf, json: async () => ({}) };
    };

    const store = createCoastlineStore({
      fetch: fetchMock,
      tileUrlTemplate: "https://mock.tiles/{z}/{x}/{y}.pbf",
      nowMs: () => now,
      onChange: () => changes.push(store.getRevision()),
    });

    // 1. Beyond high orbit (> 25,000 km) -> 0 fetches, no detail window
    store.updateView(28.4175, -79.869, 30_000_000, 0);
    await new Promise(r => setTimeout(r, 10));
    expect(requestedUrls.length).toBe(0);
    expect(store.getDetailSdf()).toBeNull();

    // 2. Deep inland view (Minneapolis at 20 km) -> 0 fetches, no detail window
    store.updateView(44.977, -93.265, 20_000, 0);
    await new Promise(r => setTimeout(r, 10));
    expect(requestedUrls.length).toBe(0);
    expect(store.getDetailSdf()).toBeNull();

    // 3. Cape Canaveral zoomed-out coastal view (135 km ASL) -> activates z=8 detail window
    store.updateView(28.4175, -79.869, 135_000, 0);
    await new Promise(r => setTimeout(r, 30));
    expect(store.getDetailSdf()?.window.zoom).toBe(8);
    expect(requestedUrls.length).toBeGreaterThan(0);
    expect(changes.length).toBeGreaterThan(0);

    // 4. Tiny island in tile 8/71/108 (east of Florida) must now classify as coastal!
    expect(store.classifyTile(8, 71, 108, 0)).toBe("coastal");

    // 5. Large coastBufferMeters (5,000 m) at low altitude (1,000 m) caps zoom so 32-texel SDF range covers buffer!
    store.updateView(28.4175, -80.6, 1_000, 5_000);
    const detailWithLargeBuf = store.getDetailSdf();
    expect(detailWithLargeBuf).not.toBeNull();
    const cosLat = Math.cos(28.4175 * DEG_TO_RAD);
    const maxSdfMeters = COASTLINE_SDF_MAX_TEXELS * detailWithLargeBuf!.window.metersPerTexelAtEquator * cosLat;
    expect(maxSdfMeters).toBeGreaterThanOrEqual(5_000 * 1.25);

    // 6. Pause prevents new fetches
    const countBeforePause = requestedUrls.length;
    store.setPaused(true);
    store.updateView(37.77, -122.42, 50_000, 0);
    await new Promise(r => setTimeout(r, 10));
    expect(requestedUrls.length).toBe(countBeforePause);

    store.dispose();
  });
});

// ─── 4. GPU Texture & Shader Plugin Tests ───────────────────────────

describe("CoastlineRuntime and OceanSurfaceMaterialPlugin TERRAIN_OCEAN_MASK", () => {
  it("lazily uploads GPU textures, preserves UBO/sampler invariance across land/coastal/ocean, and attenuates coastal night lights", () => {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    try {
      const coastline = createCoastlineRuntime(scene, { offline: true });
      const stdMat = new StandardMaterial("std-coastal", scene);
      const pbrMat = new PBRMaterial("pbr-coastal", scene);

      const lighting = createTerrainLightingFixture({
        GROUND_LIGHT_TABLE,
        GROUND_LIGHT_SAMPLES,
        GROUND_LIGHT_LEAST_SINE,
        MERCATOR_MAX_LAT_DEG,
        NIGHT_RADIANCE_UNITS,
        groundLightAt,
      });
      const stdOcean = new OceanSurfaceMaterialPlugin(stdMat);
      const stdLight = new lighting.MaterialPlugin(stdMat);
      const pbrOcean = new OceanSurfaceMaterialPlugin(pbrMat);
      const pbrLight = new lighting.MaterialPlugin(pbrMat);

      // UBO layout and samplers are identical across land, coastal, ocean
      const uboLand = stdOcean.getUniforms(ShaderLanguage.WGSL).ubo.map(u => u.name);
      const samplersLand: string[] = [];
      stdOcean.getSamplers(samplersLand);
      expect(uboLand).toEqual([
        "oceanColor",
        "oceanEarthCenter",
        "oceanAxisX",
        "oceanAxisY",
        "oceanAxisZ",
        "oceanDetailWindow",
        "oceanCameraPos",
        "oceanWaterParams",
      ]);
      expect(samplersLand).toEqual(["oceanGlobalSdf", "oceanDetailSdf", "oceanDetailDepth"]);

      // Shader codegen (GLSL + WGSL) for both Standard and PBR
      const stdWgsl = stdOcean.getCustomCode("fragment", ShaderLanguage.WGSL)!;
      const stdGlsl = stdOcean.getCustomCode("fragment", ShaderLanguage.GLSL)!;
      const pbrWgsl = pbrOcean.getCustomCode("fragment", ShaderLanguage.WGSL)!;
      const pbrGlsl = pbrOcean.getCustomCode("fragment", ShaderLanguage.GLSL)!;

      expect(stdWgsl.CUSTOM_FRAGMENT_DEFINITIONS).toContain("textureSampleLevel(oceanGlobalSdf");
      expect(stdWgsl.CUSTOM_FRAGMENT_DEFINITIONS).toContain("if (win.w > 0.5)");
      expect(stdWgsl.CUSTOM_FRAGMENT_DEFINITIONS).toContain("minAa");
      // Beer–Lambert water haze: per-channel RGB transmittance blends imagery into ocean colour.
      expect(stdWgsl.CUSTOM_FRAGMENT_DEFINITIONS).toContain("fn oceanWaterBlend(");
      expect(stdGlsl.CUSTOM_FRAGMENT_DEFINITIONS).toContain("vec4 oceanWaterBlend(");
      expect(stdWgsl.CUSTOM_FRAGMENT_DEFINITIONS).toContain("textureSampleLevel(oceanDetailDepth");
      expect(stdWgsl.CUSTOM_FRAGMENT_UPDATE_DIFFUSE).toContain("oceanWaterBlend(fragmentInputs.vPositionW)");
      expect(stdWgsl.CUSTOM_FRAGMENT_UPDATE_DIFFUSE).toContain("terrainOceanBlend.rgb");
      expect(pbrWgsl.CUSTOM_FRAGMENT_BEFORE_LIGHTS).toContain("terrainOceanBlend.rgb");
      expect(stdGlsl.CUSTOM_FRAGMENT_UPDATE_DIFFUSE).toContain("terrainOceanMaskFactor");
      expect(pbrGlsl.CUSTOM_FRAGMENT_BEFORE_LIGHTS).toContain("terrainOceanMaskFactor");

      // Night light attenuation on coastal tiles in TerrainLightMaterialPlugin
      const lightStdWgsl = stdLight.getCustomCode("fragment", ShaderLanguage.WGSL)!;
      const lightPbrGlsl = pbrLight.getCustomCode("fragment", ShaderLanguage.GLSL)!;
      expect(lightStdWgsl.CUSTOM_FRAGMENT_UPDATE_DIFFUSE).toContain("TERRAIN_OCEAN_MASK");
      expect(lightStdWgsl.CUSTOM_FRAGMENT_UPDATE_DIFFUSE).toContain("(1.0 - terrainOceanMaskFactor)");
      expect(lightPbrGlsl.CUSTOM_FRAGMENT_BEFORE_LIGHTS).toContain("TERRAIN_OCEAN_MASK");
      expect(lightPbrGlsl.CUSTOM_FRAGMENT_BEFORE_LIGHTS).toContain("(1.0 - terrainOceanMaskFactor)");

      // Coastal mode requires scene coastline state to enable TERRAIN_OCEAN_MASK
      stdOcean.setOceanMode("coastal", [0.1, 0.2, 0.3]);
      const defines = { TERRAIN_OCEAN: false, TERRAIN_OCEAN_MASK: false } as Parameters<OceanSurfaceMaterialPlugin["prepareDefines"]>[0];
      stdOcean.prepareDefines(defines);
      expect(defines.TERRAIN_OCEAN).toBe(false);
      expect(defines.TERRAIN_OCEAN_MASK).toBe(false);

      // Publish coastline shader state -> TERRAIN_OCEAN_MASK turns on!
      const state = coastline.getShaderState(Matrix.Identity(), 500);
      expect(state).not.toBeNull();
      expect(state!.bufferMeters).toBe(500);
      expect(state!.globalTexture.getSize().width).toBe(COASTLINE_SDF_TEXTURE_SIZE);
      expect(setOceanCoastlineState(scene, state)).toBe(true);
      expect(getOceanCoastlineState(scene)).toBe(state);
      stdOcean.prepareDefines(defines);
      expect(defines.TERRAIN_OCEAN).toBe(false);
      expect(defines.TERRAIN_OCEAN_MASK).toBe(true);

      // bindForSubMesh writes all 6 vec4 uniforms + both SDF textures
      const floats = new Map<string, number[]>();
      const textures = new Map<string, unknown>();
      const fakeUbo = {
        updateFloat4: (name: string, x: number, y: number, z: number, w: number) => floats.set(name, [x, y, z, w]),
        setTexture: (name: string, tex: unknown) => textures.set(name, tex),
      } as unknown as Parameters<OceanSurfaceMaterialPlugin["bindForSubMesh"]>[0];
      stdOcean.bindForSubMesh(fakeUbo);
      expect(floats.get("oceanAxisY")?.[3]).toBe(500);
      expect(textures.get("oceanGlobalSdf")).toBe(state!.globalTexture);
      expect(textures.get("oceanDetailSdf")).toBe(state!.detailTexture);

      // Device loss recovery: resetGpuResources + re-getShaderState builds fresh textures
      coastline.resetGpuResources();
      const restored = coastline.getShaderState(null, 0);
      expect(restored).not.toBeNull();
      expect(restored!.globalTexture).not.toBe(state!.globalTexture);

      // Clearing scene state turns off TERRAIN_OCEAN_MASK
      expect(setOceanCoastlineState(scene, null)).toBe(true);
      stdOcean.prepareDefines(defines);
      expect(defines.TERRAIN_OCEAN_MASK).toBe(false);

      stdMat.dispose();
      pbrMat.dispose();
      coastline.dispose();
    } finally {
      scene.dispose();
      engine.dispose();
    }
  });
});

// ─── 5. End-to-End 2D Raster + Google 3D Tiles Zoomed-Out Tests ─────

describe("End-to-end coastline ocean masking on 2D raster and Google 3D Tiles", () => {
  it("googleBoundsMercatorRect projects regional ocean/coastal volumes and returns null for hemisphere roots", () => {
    const openPacific = geodeticToEcef(0, -150 * DEG_TO_RAD, 0);
    const regionalRect = googleBoundsMercatorRect({
      sphereCenter: openPacific,
      sphereRadius: 200_000,
    });
    expect(regionalRect).not.toBeNull();
    expect(regionalRect!.u1).toBeGreaterThan(regionalRect!.u0);
    expect(regionalRect!.v1).toBeGreaterThan(regionalRect!.v0);

    // Whole-Earth hemisphere root (radius 6,500 km) -> null (handled as coastal + keeps refining)
    const rootRect = googleBoundsMercatorRect({
      sphereCenter: { x: 0, y: 0, z: 0 },
      sphereRadius: 6_500_000,
    });
    expect(rootRect).toBeNull();
  });

  it("Google 3D Tiles runtime uses CoastlineRuntime for zoomed-out ocean, coastal mask, hemisphere roots, and live coastBufferMeters", () => {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    try {
      const settings = makeRegistry();
      const coastline = createCoastlineRuntime(scene, { offline: true });
      const state = coastline.getShaderState(null, 0);
      setOceanCoastlineState(scene, state);

      const listeners = new Map<string, Set<(event: unknown) => void>>();
      const visibleTiles = new Set<unknown>();
      const fakeTiles = {
        group: new TransformNode("google-group", scene),
        checkCollisions: false,
        errorTarget: 20,
        fetchOptions: {},
        lruCache: { minSize: 0, maxSize: 0, minBytesSize: 0, maxBytesSize: 0 },
        downloadQueue: { maxJobs: 0 },
        parseQueue: { maxJobs: 0 },
        visibleTiles,
        activeTiles: visibleTiles,
        registerPlugin: () => {},
        parseTile: async () => {},
        update: () => {},
        dispose: () => {},
        calculateTileViewError: (_tile: unknown, target: { inView: boolean; error: number; distanceFromCamera: number }) => {
          target.inView = true;
          target.error = 500;
          target.distanceFromCamera = 135_000;
        },
        addEventListener: (type: string, fn: (event: unknown) => void) => {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type)!.add(fn);
        },
        removeEventListener: (type: string, fn: (event: unknown) => void) => {
          listeners.get(type)?.delete(fn);
        },
      } as unknown as GoogleTilesRenderer & {
        calculateTileViewError: (tile: unknown, target: { inView: boolean; error: number; distanceFromCamera: number }) => void;
      };

      const renderRequests = vi.fn();
      const runtime = createGoogleTilesRuntime({
        scene,
        apiKey: "test-key",
        settings,
        coastline,
        requestRender: renderRequests,
        createTilesRenderer: () => fakeTiles,
        createAuthPlugin: () => ({ fetchData: async () => new Response() }) as never,
        createAbortController: () => new AbortController(),
        combineSignals: (signals) => AbortSignal.any([...signals]),
        whenMeshesReady: async () => {},
        lighting: { followTerrainLight: () => true },
        responseRealm: { Response, TransformStream },
        recordMapRequest: () => {},
        resourceTiming: () => null,
        online: () => true,
        origin: () => "http://localhost",
        log: { info: () => {}, error: () => {} },
      });

      const makeGoogleTile = (name: string, center: { x: number; y: number; z: number }, radius: number, geometricError: number) => {
        const node = new TransformNode(name, scene);
        const mesh = new Mesh(`${name}-mesh`, scene);
        const mat = new PBRMaterial(`${name}-mat`, scene);
        mesh.material = mat;
        mesh.parent = node;
        const tile = {
          geometricError,
          engineData: {
            scene: node,
            boundingVolume: {
              distanceToPoint: () => 135_000,
              sphere: { centerWorld: new Vector3(center.x, center.y, center.z), radiusWorld: radius },
            },
          },
        };
        for (const fn of listeners.get("load-model") ?? []) fn({ tile, scene: node });
        return { tile, mat };
      };

      // 1. Open Atlantic tile east of Florida (coarse 200 km tile) -> immediately "ocean" & clamped SSE!
      const atlantic = makeGoogleTile("atlantic", geodeticToEcef(28.4 * DEG_TO_RAD, -70.0 * DEG_TO_RAD, 0), 200_000, 50_000);
      expect(getOceanSurfacePlugin(atlantic.mat)?.getMode()).toBe("ocean");
      const target = { inView: true, error: 500, distanceFromCamera: 135_000 };
      fakeTiles.calculateTileViewError(atlantic.tile, target);
      expect(target.error).toBeLessThan(500);

      // 2. Cape Canaveral coastal tile -> "coastal" (TERRAIN_OCEAN_MASK) and NOT clamped!
      const cape = makeGoogleTile("cape", geodeticToEcef(28.4 * DEG_TO_RAD, -80.6 * DEG_TO_RAD, 0), 50_000, 10_000);
      expect(getOceanSurfacePlugin(cape.mat)?.getMode()).toBe("coastal");
      const capeTarget = { inView: true, error: 500, distanceFromCamera: 135_000 };
      fakeTiles.calculateTileViewError(cape.tile, capeTarget);
      expect(capeTarget.error).toBe(500);

      // 3. Minneapolis inland tile -> "land" (no ocean shader cost!)
      const mpls = makeGoogleTile("mpls", geodeticToEcef(45.0 * DEG_TO_RAD, -93.3 * DEG_TO_RAD, 0), 50_000, 10_000);
      expect(getOceanSurfacePlugin(mpls.mat)?.getMode()).toBe("land");

      // 4. Global hemisphere root -> "coastal" (smooth global ocean mask) and NOT clamped (refines normally)!
      const root = makeGoogleTile("root", { x: 0, y: 0, z: 0 }, 6_500_000, 500_000);
      expect(getOceanSurfacePlugin(root.mat)?.getMode()).toBe("coastal");
      const rootTarget = { inView: true, error: 500, distanceFromCamera: 500_000 };
      fakeTiles.calculateTileViewError(root.tile, rootTarget);
      expect(rootTarget.error).toBe(500);

      // 5. Live coastBufferMeters update triggers re-sync and render
      const beforeRender = renderRequests.mock.calls.length;
      settings.set("map.ocean.coastBufferMeters", 2_000);
      expect(renderRequests.mock.calls.length).toBeGreaterThan(beforeRender);

      // 5b. Live map.ocean.minFetchDepthMeters re-classifies loaded tiles with the new depth cutoff
      const classifySpy = vi.spyOn(coastline, "classifyMercatorBounds");
      const beforeDepth = renderRequests.mock.calls.length;
      settings.set("map.ocean.minFetchDepthMeters", 200);
      expect(renderRequests.mock.calls.length).toBeGreaterThan(beforeDepth);
      expect(classifySpy.mock.calls.some(call => call[4] === 2_000 && call[5] === 200)).toBe(true);
      classifySpy.mockRestore();

      // 6. Live map.ocean off disables ocean & coastal modes everywhere
      settings.set("map.ocean", "off");
      expect(getOceanSurfacePlugin(atlantic.mat)?.getMode()).toBe("land");
      expect(getOceanSurfacePlugin(cape.mat)?.getMode()).toBe("land");
      expect(getOceanSurfacePlugin(root.mat)?.getMode()).toBe("land");

      // 7. Live map.ocean back to surface restores modes
      settings.set("map.ocean", "surface");
      expect(getOceanSurfacePlugin(atlantic.mat)?.getMode()).toBe("ocean");
      expect(getOceanSurfacePlugin(cape.mat)?.getMode()).toBe("coastal");

      runtime.dispose();
      setOceanCoastlineState(scene, null);
      coastline.dispose();
    } finally {
      scene.dispose();
      engine.dispose();
    }
  });

  it("2D raster runtime classifies zoomed-out Cape Canaveral ocean & coastal tiles via CoastlineRuntime, skips far ocean imagery, and responds live to coastBufferMeters", async () => {
    // Exact Cape Canaveral zoomed-out camera from live screenshot: 28.4175°N, 79.8690°W, 135 km ASL, h073° p55°
    const { engine, scene } = makeRasterView(28.4175, -79.869, 135_000, 73, 55);
    try {
      const settings = makeRegistry();
      settings.set("map.terrain.reselectWhileMoving", 0);
      const coastline = createCoastlineRuntime(scene, { offline: true });
      const state = coastline.getShaderState(null, 0);
      setOceanCoastlineState(scene, state);

      const terrainPending: Array<{ tile: TerrainTile; resolve(grid: TerrainGrid): void }> = [];
      const requestedImageryUrls: string[] = [];
      const renderRequests = vi.fn();
      let now = 0;

      const runtime = createRasterTilesRuntime({
        scene,
        source: RASTER_BASE_MAP_SOURCES[0],
        settings,
        coastline,
        imagery: "atlas",
        nowMs: () => now,
        after: testAfter,
        loadMapTexture: (_url, s) => new Texture(null, s),
        attachTerrainLighting: () => ({}) as never,
        createTerrainLoader: () => ({
          load: (tile: TerrainTile) => new Promise<TerrainGrid>(resolve => terrainPending.push({ tile, resolve })),
          loadPatch: (tile: TerrainTile) => new Promise<TerrainGrid>(resolve => terrainPending.push({ tile, resolve })),
          setPaused: () => {},
          getMetrics: () => ({ active: 0, decoding: 0, queued: 0, decodedBytes: 0 }),
          dispose: () => {},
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
        meshRebuildCpuMs: () => 16,
        log: { warn: () => {} },
        requestRender: renderRequests,
      });

      const flush = async () => {
        for (let i = 0; i < 6; i++) await Promise.resolve();
      };

      const step = async () => {
        for (const item of terrainPending.splice(0)) {
          // Flat 0 m heights (simulating zero-elevation ocean/coast terrain)
          item.resolve({ ...item.tile, size: 4, heights: new Float32Array(16) });
        }
        await flush();
        now += 200;
        runtime.update();
        await flush();
        runtime.update();
      };

      for (let i = 0; i < 6; i++) await step();

      const visibleEntries = scene.meshes
        .filter(m => m.isEnabled() && m.metadata?.mapSurface)
        .map(m => {
          const z = Number(m.name.split("-").at(-1)!.split("/")[0]);
          const plugin = (m.material as StandardMaterial).pluginManager!.getPlugin<OceanSurfaceMaterialPlugin>("OceanSurface")!;
          return { name: m.name, z, mode: plugin.getMode() };
        });

      expect(visibleEntries.length).toBeGreaterThan(0);
      // Both pure ocean tiles (far Atlantic) AND coastal masked tiles (Florida coast) must be active!
      expect(visibleEntries.some(e => e.mode === "ocean")).toBe(true);
      expect(visibleEntries.some(e => e.mode === "coastal")).toBe(true);

      // Verify pure-ocean high-zoom imagery tiles were NOT fetched for open Atlantic tiles
      // Check every requested imagery tile above z=2: none should be classified as pure ocean!
      const oceanImageryFetched = requestedImageryUrls.filter(url => {
        const match = url.match(/\/(\d+)\/(\d+)\/(\d+)(?:\.\w+)?$/);
        if (!match) return false;
        const z = Number(match[1]);
        const yOrX = Number(match[2]);
        const xOrY = Number(match[3]);
        if (z <= 2) return false;
        // USGS uses {z}/{y}/{x}
        return coastline.classifyTile(z, xOrY, yOrX, 0) === "ocean";
      });
      expect(oceanImageryFetched).toEqual([]);

      // Live coastBufferMeters update triggers re-sync and render
      const before = renderRequests.mock.calls.length;
      settings.set("map.ocean.coastBufferMeters", 1_000);
      expect(renderRequests.mock.calls.length).toBeGreaterThan(before);

      // Live map.ocean.minFetchDepthMeters re-classifies every cached tile with the new cutoff
      const tileSpy = vi.spyOn(coastline, "classifyTile");
      const beforeDepth = renderRequests.mock.calls.length;
      settings.set("map.ocean.minFetchDepthMeters", 250);
      expect(renderRequests.mock.calls.length).toBeGreaterThan(beforeDepth);
      expect(tileSpy.mock.calls.length).toBeGreaterThan(0);
      expect(tileSpy.mock.calls.every(call => call[3] === 1_000 && call[4] === 250)).toBe(true);
      tileSpy.mockRestore();

      // Live map.ocean off reverts all visible meshes to "land"
      settings.set("map.ocean", "off");
      await step();
      const offModes = scene.meshes
        .filter(m => m.isEnabled() && m.metadata?.mapSurface)
        .map(m => (m.material as StandardMaterial).pluginManager!.getPlugin<OceanSurfaceMaterialPlugin>("OceanSurface")!.getMode());
      expect(offModes.length).toBeGreaterThan(0);
      expect(offModes.every(m => m === "land")).toBe(true);

      runtime.dispose();
      setOceanCoastlineState(scene, null);
      coastline.dispose();
    } finally {
      scene.dispose();
      engine.dispose();
    }
  });
});

// ─── 6. Red-Team Regression Tests ───────────────────────────────────

describe("Phase 3 red-team regression coverage", () => {
  it("prevents dual-layer MVT XOR inversion and normalizes large tile extents without Int16 overflow", () => {
    const dual = buildMvtBuffer([
      {
        name: "water",
        extent: 4096,
        features: [{ classValue: "ocean", rings: [[[-64, -64], [4160, -64], [4160, 4160], [-64, 4160]]] }],
      },
      {
        name: "ocean",
        extent: 4096,
        features: [{ rings: [[[-64, -64], [4160, -64], [4160, 4160], [-64, 4160]]] }],
      },
    ]);
    expect(decodeMvtOceanTile(new Uint8Array(dual)).kind).toBe("ocean");

    const hugeExtent = buildMvtBuffer([
      {
        name: "ocean",
        extent: 65536,
        features: [{ rings: [[[0, 0], [65536, 0], [65536, 65536], [0, 65536]]] }],
      },
    ]);
    const decodedHuge = decodeMvtOceanTile(new Uint8Array(hugeExtent));
    expect(decodedHuge.extent).toBe(4096);
    expect(decodedHuge.kind).toBe("ocean");
  });

  it("padded detail EDT propagates coastlines located just outside the 4x4 window into the interior", () => {
    const pad = COASTLINE_SDF_MAX_TEXELS;
    const inner = 64;
    const full = inner + 2 * pad;
    const occ = new Uint8Array(full * full);
    occ.fill(1); // Interior 64x64 is 100% ocean!
    // Place land in the left halo 4 texels outside the interior border (columns 0..pad-5)
    for (let y = 0; y < full; y++) {
      for (let x = 0; x <= pad - 5; x++) {
        occ[y * full + x] = 0;
      }
    }
    const cropped = computeCoastlineSdfCropped(occ, full, full, pad, pad, inner, inner, false);
    // At interior x=0 (5 texels from land at x=pad-5): signed distance must be ~4.5 texels, NOT +32!
    const dEdge = cropped.distTexels[32 * inner + 0];
    expect(dEdge).toBeGreaterThan(3.5);
    expect(dEdge).toBeLessThan(6.0);
    expect(sampleSdfPoint(cropped, 0.01, 0.5, false)).toBeLessThan(7.0);
  });

  it("recovers from failed MVT fetches without stalling remaining slots, aborts on pause/dispose, ignores NaN views, and refines z=6 ocean to z=8", async () => {
    const pureOceanPbf = buildMvtBuffer([{
      name: "ocean",
      features: [{ rings: [[[-64, -64], [4160, -64], [4160, 4160], [-64, 4160]]] }],
    }]);
    const requested: string[] = [];
    let abortedCount = 0;
    let failFirst = true;

    const fetchMock: CoastlineFetch = (url, init) => {
      requested.push(url);
      const signal = init?.signal as AbortSignal | undefined;
      if (signal) {
        signal.addEventListener("abort", () => { abortedCount += 1; });
      }
      if (failFirst) {
        failFirst = false;
        return Promise.reject(new Error("transient network error"));
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        arrayBuffer: async () => pureOceanPbf,
        json: async () => ({}),
      });
    };

    const store = createCoastlineStore({
      fetch: fetchMock,
      tileUrlTemplate: "https://mock.tiles/{z}/{x}/{y}.pbf",
      maxInFlight: 2,
    });

    // NaN inputs are ignored without poisoning fetches
    store.updateView(Number.NaN, -80, 100_000, 0);
    expect(requested.length).toBe(0);

    // Coastal view at 100 km ASL (target z=8): even though z=6 returns ocean, z=8 must still be fetched!
    store.updateView(28.4, -80.0, 100_000, 0);
    await new Promise(r => setTimeout(r, 40));
    expect(requested.some(u => u.includes("/6/"))).toBe(true);
    expect(requested.some(u => u.includes("/8/"))).toBe(true);
    // Remaining slots did NOT stall after the initial failure
    expect(requested.length).toBeGreaterThan(2);

    // Pause / dispose aborts any pending controller cleanly
    const hangingStore = createCoastlineStore({
      fetch: (_url, init) => new Promise((_resolve, reject) => {
        const sig = init?.signal as AbortSignal | undefined;
        sig?.addEventListener("abort", () => { abortedCount += 1; reject(new Error("aborted")); });
      }),
      tileUrlTemplate: "https://mock.tiles/{z}/{x}/{y}.pbf",
      maxInFlight: 2,
    });
    hangingStore.updateView(28.4, -80.0, 100_000, 0);
    await new Promise(r => setTimeout(r, 5));
    hangingStore.setPaused(true);
    expect(abortedCount).toBeGreaterThan(0);
    expect(hangingStore.getStats().pendingTiles).toBe(0);
    expect(hangingStore.getStats().failedTiles).toBe(0);

    hangingStore.dispose();
    store.dispose();
  });

  it("flattens shallow-shelf AWS bathymetry (-100 m) on coastline-classified ocean tiles while preserving dry Schiphol (-4 m)", async () => {
    // Open Atlantic east of Florida (shallow shelf -100 m, above SEA_FLOOR_METERS = -450 m)
    const shelfView = makeRasterView(28.4, -70.0, 50_000, 0, 0);
    try {
      const settings = makeRegistry();
      settings.set("map.terrain.reselectWhileMoving", 0);
      settings.set("map.terrain.robustOrbitLOD", true);
      const coastline = createCoastlineRuntime(shelfView.scene, { offline: true });
      setOceanCoastlineState(shelfView.scene, coastline.getShaderState(null, 0));

      const terrainPending: Array<{ tile: TerrainTile; resolve(grid: TerrainGrid): void }> = [];
      let now = 0;
      const runtime = createRasterTilesRuntime({
        scene: shelfView.scene,
        source: RASTER_BASE_MAP_SOURCES[0],
        settings,
        coastline,
        imagery: "atlas",
        nowMs: () => now,
        after: testAfter,
        loadMapTexture: (_url, s) => new Texture(null, s),
        attachTerrainLighting: () => ({}) as never,
        createTerrainLoader: () => ({
          load: (tile: TerrainTile) => new Promise<TerrainGrid>(resolve => terrainPending.push({ tile, resolve })),
          loadPatch: (tile: TerrainTile) => new Promise<TerrainGrid>(resolve => terrainPending.push({ tile, resolve })),
          setPaused: () => {},
          getMetrics: () => ({ active: 0, decoding: 0, queued: 0, decodedBytes: 0 }),
          dispose: () => {},
        }),
        imageryPorts: {
          device: testAtlasDevice(shelfView.scene),
          capabilities: { backend: "webgl2", maxTextureSize: 8192, explicitGradients: true },
          createAbortController: () => new AbortController(),
          loader: {
            async load(_url, { width, height }) {
              return { width, height, compressedBytes: 1, pages: [[new Uint8Array(4)]] };
            },
          },
        },
        meshRebuildCpuMs: () => 16,
        log: { warn: () => {} },
        requestRender: () => {},
      });

      const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
      for (let i = 0; i < 6; i++) {
        for (const item of terrainPending.splice(0)) {
          const vals = new Float32Array(16).fill(-100);
          item.resolve({ ...item.tile, size: 4, heights: vals });
        }
        await flush();
        now += 200;
        runtime.update();
        await flush();
        runtime.update();
      }

      // Shallow -100 m ocean shelf is flattened to 0 m (mesh chord sagitta is ~-2.5 m, never -100 m!)
      const hit = runtime.sampleHeight!(28.4, -70.0);
      expect(hit).not.toBeNull();
      expect(hit!.heightMeters).toBeGreaterThan(-10);
      expect(hit!.heightMeters).toBeLessThanOrEqual(1);

      // Dry inland point (Minneapolis) is never reported as ocean
      const mpls = lonLatToMercator(-93.3, 45.0);
      expect(coastline.isOceanPoint(mpls.x, mpls.y)).toBe(false);
      // Open Atlantic is reported as ocean
      const atl = lonLatToMercator(-70.0, 28.4);
      expect(coastline.isOceanPoint(atl.x, atl.y)).toBe(true);

      runtime.dispose();
      setOceanCoastlineState(shelfView.scene, null);
      coastline.dispose();
    } finally {
      shelfView.scene.dispose();
      shelfView.engine.dispose();
    }
  });

  it("legacy per-tile mode settles pure-ocean tiles without downloading imagery and holds ocean shader until deferred texture loads", async () => {
    const view = makeRasterView(28.4, -70.0, 50_000, 0, 0);
    try {
      const settings = makeRegistry();
      settings.set("map.terrain.reselectWhileMoving", 0);
      settings.set("map.terrain.robustOrbitLOD", true);
      const baseCoastline = createCoastlineRuntime(view.scene, { offline: true });
      const listeners = new Set<() => void>();
      let forceCoastal = false;
      const coastline: typeof baseCoastline = {
        ...baseCoastline,
        classifyTile: (z, x, y, buf) => (forceCoastal ? "coastal" : baseCoastline.classifyTile(z, x, y, buf)),
        subscribe: (fn) => {
          listeners.add(fn);
          const unsub = baseCoastline.subscribe(fn);
          return () => { listeners.delete(fn); unsub(); };
        },
      };
      setOceanCoastlineState(view.scene, baseCoastline.getShaderState(null, 0));

      const imageryUrls: string[] = [];
      const deferredImagery: Array<{ url: string; onLoad: () => void }> = [];
      let holdNextImagery = false;
      let now = 0;

      const runtime = createRasterTilesRuntime({
        scene: view.scene,
        source: RASTER_BASE_MAP_SOURCES[0],
        settings,
        coastline,
        imagery: "legacy",
        nowMs: () => now,
        after: testAfter,
        loadMapTexture: (url, s, onLoad) => {
          const tex = new Texture(null, s);
          imageryUrls.push(url);
          if (holdNextImagery) {
            deferredImagery.push({ url, onLoad: () => onLoad?.() });
          } else {
            queueMicrotask(() => onLoad?.());
          }
          return tex;
        },
        attachTerrainLighting: () => ({}) as never,
        createTerrainLoader: () => ({
          load: (tile: TerrainTile) => Promise.resolve({ ...tile, size: 4, heights: new Float32Array(16) }),
          loadPatch: (tile: TerrainTile) => Promise.resolve({ ...tile, size: 4, heights: new Float32Array(16) }),
          setPaused: () => {},
          getMetrics: () => ({ active: 0, decoding: 0, queued: 0, decodedBytes: 0 }),
          dispose: () => {},
        }),
        imageryPorts: {
          device: testAtlasDevice(view.scene),
          capabilities: { backend: "webgl2", maxTextureSize: 8192, explicitGradients: true },
          createAbortController: () => new AbortController(),
          loader: { async load(_url, { width, height }) { return { width, height, compressedBytes: 1, pages: [[new Uint8Array(4)]] }; } },
        },
        meshRebuildCpuMs: () => 16,
        log: { warn: () => {} },
        requestRender: () => {},
      });

      const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
      for (let i = 0; i < 6; i++) {
        await flush();
        now += 200;
        runtime.update();
      }

      // 1. Pure-ocean tiles in legacy mode settle and become visible with 0 ocean tile imagery requests!
      await runtime.whenSettled();
      expect(runtime.getMetrics().visibleTiles).toBeGreaterThan(0);
      const oceanImageryUrls = imageryUrls.filter(url => {
        const match = url.match(/\/(\d+)\/(\d+)\/(\d+)(?:\.\w+)?$/);
        if (!match) return false;
        const z = Number(match[1]);
        const y = Number(match[2]);
        const x = Number(match[3]);
        return baseCoastline.classifyTile(z, x, y, 0) === "ocean";
      });
      expect(oceanImageryUrls).toEqual([]);
      const visibleOcean = view.scene.meshes.filter(
        m => m.isEnabled() && m.metadata?.mapSurface
          && (m.material as StandardMaterial).pluginManager!.getPlugin<OceanSurfaceMaterialPlugin>("OceanSurface")!.getMode() === "ocean",
      );
      expect(visibleOcean.length).toBeGreaterThan(0);

      // 2. When coastline detail reveals an island (ocean -> coastal), deferred imagery starts
      //    AND the shader stays held on "ocean" until texture onLoad fires (no white flash)!
      holdNextImagery = true;
      forceCoastal = true;
      for (const fn of listeners) fn();
      await flush();
      expect(deferredImagery.length).toBeGreaterThan(0);
      expect(visibleOcean.every(m => (m.material as StandardMaterial).pluginManager!.getPlugin<OceanSurfaceMaterialPlugin>("OceanSurface")!.getMode() === "ocean")).toBe(true);
      for (const item of deferredImagery.splice(0)) item.onLoad();
      await flush();
      runtime.update();
      expect(visibleOcean.every(m => (m.material as StandardMaterial).pluginManager!.getPlugin<OceanSurfaceMaterialPlugin>("OceanSurface")!.getMode() === "coastal")).toBe(true);

      // 3. Switching map.ocean off transitions all visible tiles to "land"
      settings.set("map.ocean", "off");
      await flush();
      for (const item of deferredImagery.splice(0)) item.onLoad();
      await flush();
      runtime.update();
      expect(visibleOcean.every(m => (m.material as StandardMaterial).pluginManager!.getPlugin<OceanSurfaceMaterialPlugin>("OceanSurface")!.getMode() === "land")).toBe(true);

      runtime.dispose();
      setOceanCoastlineState(view.scene, null);
      baseCoastline.dispose();
    } finally {
      view.scene.dispose();
      view.engine.dispose();
    }
  });

  it("live map.ocean off -> surface toggle flattens shallow-shelf -100 m bathymetry via reapplyOcean", async () => {
    const view = makeRasterView(28.4, -70.0, 50_000, 0, 0);
    try {
      const settings = makeRegistry();
      settings.set("map.ocean", "off");
      settings.set("map.terrain.reselectWhileMoving", 0);
      settings.set("map.terrain.robustOrbitLOD", true);
      const coastline = createCoastlineRuntime(view.scene, { offline: true });
      setOceanCoastlineState(view.scene, coastline.getShaderState(null, 0));

      const terrainPending: Array<{ tile: TerrainTile; resolve(grid: TerrainGrid): void }> = [];
      let now = 0;

      const runtime = createRasterTilesRuntime({
        scene: view.scene,
        source: RASTER_BASE_MAP_SOURCES[0],
        settings,
        coastline,
        imagery: "atlas",
        nowMs: () => now,
        after: testAfter,
        loadMapTexture: (_url, s) => new Texture(null, s),
        attachTerrainLighting: () => ({}) as never,
        createTerrainLoader: () => ({
          load: (tile: TerrainTile) => new Promise<TerrainGrid>(resolve => terrainPending.push({ tile, resolve })),
          loadPatch: (tile: TerrainTile) => new Promise<TerrainGrid>(resolve => terrainPending.push({ tile, resolve })),
          setPaused: () => {},
          getMetrics: () => ({ active: 0, decoding: 0, queued: 0, decodedBytes: 0 }),
          dispose: () => {},
        }),
        imageryPorts: {
          device: testAtlasDevice(view.scene),
          capabilities: { backend: "webgl2", maxTextureSize: 8192, explicitGradients: true },
          createAbortController: () => new AbortController(),
          loader: { async load(_url, { width, height }) { return { width, height, compressedBytes: 1, pages: [[new Uint8Array(4)]] }; } },
        },
        meshRebuildCpuMs: () => 16,
        log: { warn: () => {} },
        requestRender: () => {},
      });

      const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
      const pump = async () => {
        for (let i = 0; i < 6; i++) {
          for (const item of terrainPending.splice(0)) {
            item.resolve({ ...item.tile, size: 4, heights: new Float32Array(16).fill(-100) });
          }
          await flush();
          now += 200;
          runtime.update();
          await flush();
          runtime.update();
        }
      };

      await pump();
      // With ocean off, raw -100 m bathymetry is preserved
      const rawHit = runtime.sampleHeight!(28.4, -70.0);
      expect(rawHit).not.toBeNull();
      expect(rawHit!.heightMeters).toBeLessThan(-80);

      // Toggle ocean ON live -> reapplyOcean flattens shallow shelf to ~0 m!
      settings.set("map.ocean", "surface");
      await pump();
      const flatHit = runtime.sampleHeight!(28.4, -70.0);
      expect(flatHit).not.toBeNull();
      expect(flatHit!.heightMeters).toBeGreaterThan(-10);

      // Toggle ocean back OFF -> raw -100 m restored!
      settings.set("map.ocean", "off");
      await pump();
      const restoredHit = runtime.sampleHeight!(28.4, -70.0);
      expect(restoredHit).not.toBeNull();
      expect(restoredHit!.heightMeters).toBeLessThan(-80);

      runtime.dispose();
      setOceanCoastlineState(view.scene, null);
      coastline.dispose();
    } finally {
      view.scene.dispose();
      view.engine.dispose();
    }
  });

  it("coastlineStore pause -> unpause race preserves replacement fetch and handles window-scoped staggered retries", async () => {
    const pureOceanPbf = buildMvtBuffer([{
      name: "ocean",
      features: [{ rings: [[[-64, -64], [4160, -64], [4160, 4160], [-64, 4160]]] }],
    }]);

    // Part A: Pause -> unpause race where aborted request #1 rejects AFTER request #2 starts
    let callNum = 0;
    let rejectFirst!: (err: Error) => void;
    let resolveSecond!: () => void;
    const raceStore = createCoastlineStore({
      fetch: () => {
        callNum += 1;
        if (callNum === 1) {
          return new Promise((_resolve, reject) => { rejectFirst = reject; });
        }
        return new Promise((resolve) => {
          const finish = () => resolve({
            ok: true,
            status: 200,
            arrayBuffer: async () => pureOceanPbf,
            json: async () => ({}),
          });
          if (callNum === 2) resolveSecond = finish;
          else finish();
        });
      },
      tileUrlTemplate: "https://mock.tiles/{z}/{x}/{y}.pbf",
      maxInFlight: 1,
    });

    raceStore.updateView(28.4, -80.0, 200_000, 0);
    await Promise.resolve();
    await Promise.resolve();
    expect(callNum).toBe(1);
    // Pause and immediately unpause before request #1 rejects asynchronously
    raceStore.setPaused(true);
    raceStore.setPaused(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(callNum).toBe(2);
    expect(raceStore.getStats().pendingTiles).toBe(1);
    // Now request #1 rejects late -> must NOT delete request #2 or record a failure!
    rejectFirst(new Error("late abort rejection"));
    await new Promise(r => setTimeout(r, 10));
    expect(raceStore.getStats().failedTiles).toBe(0);
    expect(raceStore.getStats().pendingTiles).toBe(1);
    // Request #2 completes cleanly
    resolveSecond();
    await new Promise(r => setTimeout(r, 15));
    expect(raceStore.getStats().cachedTiles).toBeGreaterThan(0);
    expect(raceStore.getStats().failedTiles).toBe(0);
    raceStore.dispose();

    // Part B: Off-window expired failure does not strand an active-window failure; staggered retry recovers
    vi.useFakeTimers();
    try {
      let now = 10_000;
      const failOnce = new Set<string>();
      const requestedKeys: string[] = [];
      const retryStore = createCoastlineStore({
        nowMs: () => now,
        fetch: async (url) => {
          const m = url.match(/\/(\d+\/\d+\/\d+)\.pbf$/);
          const key = m ? m[1] : url;
          requestedKeys.push(key);
          if (!failOnce.has(key)) {
            failOnce.add(key);
            throw new Error("transient fail once");
          }
          return {
            ok: true,
            status: 200,
            arrayBuffer: async () => pureOceanPbf,
            json: async () => ({}),
          };
        },
        tileUrlTemplate: "https://mock.tiles/{z}/{x}/{y}.pbf",
        maxInFlight: 2,
      });

      // Trigger failure at San Francisco (off-window later)
      retryStore.updateView(37.77, -122.42, 200_000, 0);
      await vi.advanceTimersByTimeAsync(10);
      expect(retryStore.getStats().failedTiles).toBeGreaterThan(0);

      // Advance time past SF retryAt so SF failures are expired, then pan to Florida coast
      now += 10_000;
      retryStore.updateView(28.4, -80.0, 200_000, 0);
      await vi.advanceTimersByTimeAsync(10);
      const flKeysBefore = requestedKeys.filter(k => k.startsWith("6/")).length;

      // Advance past Florida retry backoff -> window-scoped retry timer fires and recovers Florida tiles!
      now += 3_000;
      await vi.advanceTimersByTimeAsync(3_000);
      const flKeysAfter = requestedKeys.filter(k => k.startsWith("6/")).length;
      expect(flKeysAfter).toBeGreaterThan(flKeysBefore);
      expect(retryStore.getStats().cachedTiles).toBeGreaterThan(0);

      retryStore.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("legacy per-tile mode retires in-flight imagery cleanly on coastal->ocean and retries failed deferred ocean->coastal imagery", async () => {
    const view = makeRasterView(28.4, -70.0, 50_000, 0, 0);
    try {
      const settings = makeRegistry();
      settings.set("map.terrain.reselectWhileMoving", 0);
      settings.set("map.terrain.robustOrbitLOD", true);
      const baseCoastline = createCoastlineRuntime(view.scene, { offline: true });
      const listeners = new Set<() => void>();
      let modeOverride: "ocean" | "coastal" | null = "coastal";
      const coastline: typeof baseCoastline = {
        ...baseCoastline,
        classifyTile: (z, x, y, buf) => modeOverride ?? baseCoastline.classifyTile(z, x, y, buf),
        subscribe: (fn) => {
          listeners.add(fn);
          const unsub = baseCoastline.subscribe(fn);
          return () => { listeners.delete(fn); unsub(); };
        },
      };
      setOceanCoastlineState(view.scene, baseCoastline.getShaderState(null, 0));

      const pending: Array<{ url: string; onLoad: () => void; onError: () => void }> = [];
      let now = 0;
      const runtime = createRasterTilesRuntime({
        scene: view.scene,
        source: RASTER_BASE_MAP_SOURCES[0],
        settings,
        coastline,
        imagery: "legacy",
        nowMs: () => now,
        after: testAfter,
        loadMapTexture: (url, s, onLoad, onError) => {
          const tex = new Texture(null, s);
          pending.push({ url, onLoad: () => onLoad?.(), onError: () => onError?.("transient error") });
          return tex;
        },
        attachTerrainLighting: () => ({}) as never,
        createTerrainLoader: () => ({
          load: (tile: TerrainTile) => Promise.resolve({ ...tile, size: 4, heights: new Float32Array(16) }),
          loadPatch: (tile: TerrainTile) => Promise.resolve({ ...tile, size: 4, heights: new Float32Array(16) }),
          setPaused: () => {},
          getMetrics: () => ({ active: 0, decoding: 0, queued: 0, decodedBytes: 0 }),
          dispose: () => {},
        }),
        imageryPorts: {
          device: testAtlasDevice(view.scene),
          capabilities: { backend: "webgl2", maxTextureSize: 8192, explicitGradients: true },
          createAbortController: () => new AbortController(),
          loader: { async load(_url, { width, height }) { return { width, height, compressedBytes: 1, pages: [[new Uint8Array(4)]] }; } },
        },
        meshRebuildCpuMs: () => 16,
        log: { warn: () => {} },
        requestRender: () => {},
      });

      const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
      runtime.update();
      await flush();
      // Initial coastal tiles have imagery in-flight
      expect(pending.length).toBeGreaterThan(0);

      // Case 1a: Tiles flip coastal -> ocean BEFORE initial imagery finishes, then old imagery fails!
      modeOverride = "ocean";
      for (const fn of listeners) fn();
      await flush();
      for (const req of pending.splice(0)) req.onError();
      await flush();
      for (let i = 0; i < 4; i++) { now += 200; runtime.update(); await flush(); }

      // Must NOT leave a zombie hole: ocean tiles remain visible!
      const visibleOcean = view.scene.meshes.filter(
        m => m.isEnabled() && m.metadata?.mapSurface
          && (m.material as StandardMaterial).pluginManager!.getPlugin<OceanSurfaceMaterialPlugin>("OceanSurface")!.getMode() === "ocean",
      );
      expect(visibleOcean.length).toBeGreaterThan(0);

      // Case 1b: Tiles flip ocean -> coastal, deferred imagery fails transiently, then retries & succeeds!
      modeOverride = "coastal";
      for (const fn of listeners) fn();
      await flush();
      expect(pending.length).toBeGreaterThan(0);
      // Fail all deferred requests -> must stay held on "ocean" and schedule retry
      for (const req of pending.splice(0)) req.onError();
      await flush();
      expect(visibleOcean.every(m => (m.material as StandardMaterial).pluginManager!.getPlugin<OceanSurfaceMaterialPlugin>("OceanSurface")!.getMode() === "ocean")).toBe(true);

      // Advance past retry backoff -> ensureCached triggers refreshImagery retry
      now += 10_000;
      runtime.update();
      await flush();
      expect(pending.length).toBeGreaterThan(0);
      // Succeed on retry -> shader transitions cleanly to "coastal"!
      for (const req of pending.splice(0)) req.onLoad();
      await flush();
      runtime.update();
      expect(visibleOcean.every(m => (m.material as StandardMaterial).pluginManager!.getPlugin<OceanSurfaceMaterialPlugin>("OceanSurface")!.getMode() === "coastal")).toBe(true);

      runtime.dispose();
      setOceanCoastlineState(view.scene, null);
      baseCoastline.dispose();
    } finally {
      view.scene.dispose();
      view.engine.dispose();
    }
  });

  it("re-flattens coastal AWS bathymetry when streaming MVT detail refines a tile that stays coastal", async () => {
    const view = makeRasterView(28.4, -70.0, 50_000, 0, 0);
    try {
      const settings = makeRegistry();
      settings.set("map.terrain.reselectWhileMoving", 0);
      settings.set("map.terrain.robustOrbitLOD", true);
      const baseCoastline = createCoastlineRuntime(view.scene, { offline: true });
      const listeners = new Set<() => void>();
      let oceanEverywhere = false;
      const coastline: typeof baseCoastline = {
        ...baseCoastline,
        // Tile always classifies as "coastal", simulating a coastal tile refined by streaming MVT detail
        classifyTile: () => "coastal",
        isOceanPoint: () => oceanEverywhere,
        flattenNegativeHeights: undefined,
        subscribe: (fn) => {
          listeners.add(fn);
          const unsub = baseCoastline.subscribe(fn);
          return () => { listeners.delete(fn); unsub(); };
        },
      };
      setOceanCoastlineState(view.scene, baseCoastline.getShaderState(null, 0));

      let now = 0;
      const runtime = createRasterTilesRuntime({
        scene: view.scene,
        source: RASTER_BASE_MAP_SOURCES[0],
        settings,
        coastline,
        imagery: "atlas",
        nowMs: () => now,
        after: testAfter,
        loadMapTexture: (_url, s) => new Texture(null, s),
        attachTerrainLighting: () => ({}) as never,
        createTerrainLoader: () => ({
          load: (tile: TerrainTile) => Promise.resolve({ ...tile, size: 4, heights: new Float32Array(16).fill(-100) }),
          loadPatch: (tile: TerrainTile) => Promise.resolve({ ...tile, size: 4, heights: new Float32Array(16).fill(-100) }),
          setPaused: () => {},
          getMetrics: () => ({ active: 0, decoding: 0, queued: 0, decodedBytes: 0 }),
          dispose: () => {},
        }),
        imageryPorts: {
          device: testAtlasDevice(view.scene),
          capabilities: { backend: "webgl2", maxTextureSize: 8192, explicitGradients: true },
          createAbortController: () => new AbortController(),
          loader: { async load(_url, { width, height }) { return { width, height, compressedBytes: 1, pages: [[new Uint8Array(4)]] }; } },
        },
        meshRebuildCpuMs: () => 16,
        log: { warn: () => {} },
        requestRender: () => {},
      });

      const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
      for (let i = 0; i < 6; i++) { await flush(); now += 200; runtime.update(); }

      // Initially MVT says land -> -100 m preserved
      const before = runtime.sampleHeight!(28.4, -70.0);
      expect(before).not.toBeNull();
      expect(before!.heightMeters).toBeLessThan(-80);

      // Streaming MVT detail arrives and marks the water pixel ocean while tile remains "coastal"
      oceanEverywhere = true;
      for (const fn of listeners) fn();
      for (let i = 0; i < 4; i++) { await flush(); now += 200; runtime.update(); }

      const after = runtime.sampleHeight!(28.4, -70.0);
      expect(after).not.toBeNull();
      expect(after!.heightMeters).toBeGreaterThan(-10);

      runtime.dispose();
      setOceanCoastlineState(view.scene, null);
      baseCoastline.dispose();
    } finally {
      view.scene.dispose();
      view.engine.dispose();
    }
  });
});

describe("coastline distance fields off the page", () => {
  const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
  const islandPbf = buildMvtBuffer([{
    name: "water",
    features: [{
      classValue: "ocean",
      rings: [
        [[0, 0], [4096, 0], [4096, 4096], [0, 4096]],
        [[1500, 1500], [1500, 2500], [2500, 2500], [2500, 1500]],
      ],
    }],
  }]);
  const halfLandPbf = buildMvtBuffer([{
    name: "water",
    features: [{ classValue: "ocean", rings: [[[-64, -64], [2048, -64], [2048, 4160], [-64, 4160]]] }],
  }]);
  const fetchMock: CoastlineFetch = async url => ({
    ok: true,
    status: 200,
    arrayBuffer: async () => (url.includes("/71/") ? islandPbf : halfLandPbf),
    json: async () => ({}),
  });
  /** A worker pair joined by structured clones with transfer, as a browser would. */
  const createWorkerPair = () => {
    let terminated = false;
    const port: CoastlineSdfWorkerPort = {
      onmessage: null,
      onerror: null,
      postMessage(request, transfer) {
        const copy = structuredClone(request, { transfer: transfer as ArrayBuffer[] });
        setTimeout(() => scope.onmessage?.({ data: copy } as MessageEvent<CoastlineSdfRequest>), 1);
      },
      terminate() { terminated = true; },
    };
    const scope: CoastlineSdfWorkerScope = {
      onmessage: null,
      postMessage(reply, transfer) {
        const copy = structuredClone(reply, { transfer: transfer as ArrayBuffer[] });
        setTimeout(() => { if (!terminated) port.onmessage?.({ data: copy } as MessageEvent<CoastlineSdfReply>); }, 1);
      },
    };
    installCoastlineSdfWorkerKernel({ scope });
    return { port, isTerminated: () => terminated };
  };
  const views: Array<[number, number, number]> = [
    [28.4175, -79.869, 500_000],
    [28.4175, -79.869, 135_000],
    [28.4175, -80.6, 1_000],
    [28.9, -80.4, 1_000],
  ];
  /** Byte equality; `toEqual` on 512² typed arrays takes seconds. */
  const sameBytes = (a: ArrayBufferView | undefined, b: ArrayBufferView | undefined): boolean => {
    if (!a || !b) return a === b;
    return Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength));
  };
  const fields = (store: ReturnType<typeof createCoastlineStore>) => {
    const detail = store.getDetailSdf();
    return { global: store.getGlobalSdf(), detail, depth: store.getDetailDepth() };
  };

  it("computes the same global and detail fields with a worker as on the page, at every view", async () => {
    const page = createCoastlineStore({ fetch: fetchMock, tileUrlTemplate: "https://mock.tiles/{z}/{x}/{y}.pbf", nowMs: () => 1000 });
    let runs = 0;
    let globalRuns = 0;
    let inFlight = 0;
    let created = 0;
    const pair = createWorkerPair();
    const worker = createCoastlineStore({
      fetch: fetchMock,
      tileUrlTemplate: "https://mock.tiles/{z}/{x}/{y}.pbf",
      nowMs: () => 1000,
      createSdfRunner: () => {
        created += 1;
        const inner = createCoastlineSdfWorkerRunner(() => pair.port)!;
        return {
          run(job) {
            runs += 1;
            if (job.wrapX) globalRuns += 1;
            inFlight += 1;
            const result = inner.run(job);
            result.then(() => { inFlight -= 1; }, () => { inFlight -= 1; });
            return result;
          },
          dispose: () => inner.dispose(),
        };
      },
    });
    for (const [lat, lon, alt] of views) {
      page.updateView(lat, lon, alt, 0);
      worker.updateView(lat, lon, alt, 0);
      for (let quiet = 0, i = 0; quiet < 3 && i < 400; i++) {
        await tick(5);
        fields(page);
        fields(worker);
        quiet = inFlight === 0 ? quiet + 1 : 0;
      }
      const a = fields(page);
      const b = fields(worker);
      expect(sameBytes(b.global.r8, a.global.r8)).toBe(true);
      expect(sameBytes(b.global.distTexels, a.global.distTexels)).toBe(true);
      expect(b.detail?.window).toEqual(a.detail?.window);
      expect(a.detail).not.toBeNull();
      expect(sameBytes(b.detail?.sdf.r8, a.detail?.sdf.r8)).toBe(true);
      expect(sameBytes(b.detail?.sdf.distTexels, a.detail?.sdf.distTexels)).toBe(true);
      expect(sameBytes(b.detail?.sdf.blockMin, a.detail?.sdf.blockMin)).toBe(true);
      expect(sameBytes(b.detail?.sdf.blockMax, a.detail?.sdf.blockMax)).toBe(true);
      expect(b.depth?.window).toEqual(a.depth?.window);
      expect(worker.classifyTile(8, 71, 108, 0)).toBe(page.classifyTile(8, 71, 108, 0));
    }
    expect(created).toBe(1);
    expect(globalRuns).toBeGreaterThan(0);
    expect(runs).toBeGreaterThan(globalRuns);
    page.dispose();
    worker.dispose();
    expect(pair.isTerminated()).toBe(true);
  });

  it("starts no worker inland or in orbit, and falls back to the page when the worker fails", async () => {
    let created = 0;
    const lazy = createCoastlineStore({
      fetch: fetchMock,
      tileUrlTemplate: "https://mock.tiles/{z}/{x}/{y}.pbf",
      createSdfRunner: () => { created += 1; return null; },
    });
    lazy.updateView(28.4175, -79.869, 30_000_000, 0);
    lazy.updateView(44.977, -93.265, 20_000, 0);
    await tick(20);
    lazy.getGlobalSdf();
    expect(created).toBe(0);
    lazy.dispose();

    const page = createCoastlineStore({ fetch: fetchMock, tileUrlTemplate: "https://mock.tiles/{z}/{x}/{y}.pbf" });
    let attempts = 0;
    const failing = createCoastlineStore({
      fetch: fetchMock,
      tileUrlTemplate: "https://mock.tiles/{z}/{x}/{y}.pbf",
      createSdfRunner: () => ({ run: () => { attempts += 1; return Promise.reject(new Error("worker lost")); }, dispose() {} }),
    });
    page.updateView(28.4175, -79.869, 135_000, 0);
    failing.updateView(28.4175, -79.869, 135_000, 0);
    for (let i = 0; i < 20; i++) {
      await tick(5);
      fields(page);
      fields(failing);
    }
    expect(attempts).toBe(1);
    expect(fields(page).detail).not.toBeNull();
    expect(sameBytes(fields(failing).detail?.sdf.r8, fields(page).detail?.sdf.r8)).toBe(true);
    expect(sameBytes(fields(failing).global.r8, fields(page).global.r8)).toBe(true);
    page.dispose();
    failing.dispose();
  });
});
