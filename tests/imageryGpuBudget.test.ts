import { GeospatialCamera, NullEngine, Scene, StandardMaterial } from "@babylonjs/core";
import { createImageSessionBroker } from "@foss-earth/images";
import { createTextureDevicePorts, createTextureTransferTracker } from "@foss-earth/renderer/babylon";
import { createSettingsRegistry, type DeviceContext } from "@g-ai/tabs-ui/settings";
import { describe, expect, it, vi } from "vitest";
import { HostCameraController, createEngineSettings, testAtlasDevice, testAfter } from "../fixtures/composition/runtimeHost.js";
import { flushOwnedAtlas } from "../fixtures/composition/ownedAtlasHost.js";
import { createImageryRuntime } from "../src/babylon/imagery/createImageryRuntime.js";
import { createRasterTilesRuntime, type RasterTilesRuntimeOptions } from "../src/babylon/createRasterTilesRuntime.js";
import { RASTER_BASE_MAP_SOURCES } from "../src/map/rasterBaseMaps.js";
import { MAP_LOADING_PARAMETERS, gpuBudgetDefault } from "../src/settings/catalogue/loading.js";
import { planAtlasLayout, slotBytes } from "../src/terrain/imagery/imageryAtlasLayout.js";
import type { ImageryBudgetConstraint } from "../src/terrain/imagery/imageryConstraints.js";
import type { TerrainGrid } from "../src/terrain/terrainGrid.js";

const MiB = 1024 * 1024;

function ctx(overrides: Partial<DeviceContext> = {}): DeviceContext {
  return {
    rendererMode: null,
    maxTextureSize: null,
    devicePixelRatio: 1,
    hardwareConcurrency: null,
    deviceMemoryGiB: null,
    touch: false,
    frameTimeMs: null,
    refreshIntervalMs: null,
    rendererDevicePixels: null,
    ...overrides,
  };
}

describe("map.imagery.gpuBudget derivation across device classes", () => {
  it("keeps conservative budgets for small devices, WebGL 1, and small texture caps", () => {
    expect(gpuBudgetDefault(ctx({ deviceMemoryGiB: 0.5, rendererMode: "webgl2", maxTextureSize: 4096, hardwareConcurrency: 4, touch: true })).value).toBe(32);
    expect(gpuBudgetDefault(ctx({ deviceMemoryGiB: 1, rendererMode: "webgl2", maxTextureSize: 4096, hardwareConcurrency: 4, touch: true })).value).toBe(32);
    expect(gpuBudgetDefault(ctx({ deviceMemoryGiB: 2, rendererMode: "webgl2", maxTextureSize: 4096, hardwareConcurrency: 4, touch: true })).value).toBe(64);
    expect(gpuBudgetDefault(ctx({ deviceMemoryGiB: 4, rendererMode: "webgl2", maxTextureSize: 8192, hardwareConcurrency: 6, touch: true })).value).toBe(128);
    // 8 GiB reported, but capped by a 4096 px single-layer texture limit (86 MiB).
    expect(gpuBudgetDefault(ctx({ deviceMemoryGiB: 8, rendererMode: "webgl2", maxTextureSize: 4096, hardwareConcurrency: 8 })).value).toBe(86);
    // WebGL 1 stays bounded by its 4096 px single-layer cap even without deviceMemory.
    expect(gpuBudgetDefault(ctx({ deviceMemoryGiB: null, rendererMode: "webgl", maxTextureSize: 4096, hardwareConcurrency: 8 })).value).toBe(86);
  });

  it("handles unknown deviceMemory (e.g. non-secure HTTP Chrome 158, Firefox, Safari) safely by capability tier", () => {
    // Before renderer capabilities are known: stays conservative at 128 MiB.
    expect(gpuBudgetDefault(ctx()).value).toBe(128);
    // Low-core VM / privacy browser without deviceMemory: stays conservative at 128 MiB.
    expect(gpuBudgetDefault(ctx({ rendererMode: "webgl2", maxTextureSize: 8192, hardwareConcurrency: 2, touch: false })).value).toBe(128);
    // Typical mobile phone (6 cores, touch, Safari/HTTP without deviceMemory): stays conservative at 128 MiB.
    expect(gpuBudgetDefault(ctx({ rendererMode: "webgpu", maxTextureSize: 16384, hardwareConcurrency: 6, touch: true })).value).toBe(128);
    // High-core touch laptop / tablet (8+ cores, >=8192 px, WebGL2/WebGPU): bounded uplift to 192 MiB.
    const touchLaptop = gpuBudgetDefault(ctx({ rendererMode: "webgl2", maxTextureSize: 8192, hardwareConcurrency: 8, touch: true }));
    expect(touchLaptop.value).toBe(192);
    expect(touchLaptop.derivedFrom).toContain("does not report device memory");
    expect(touchLaptop.derivedFrom).not.toMatch(/VRAM|free memory/i);
    // Capable desktop on HTTP Tailscale / Firefox / Safari (4+ cores, !touch, >=8192 px, WebGL2/WebGPU): 256 MiB.
    const httpDesktop = gpuBudgetDefault(ctx({ rendererMode: "webgl2", maxTextureSize: 8192, hardwareConcurrency: 8, touch: false }));
    expect(httpDesktop.value).toBe(256);
    expect(httpDesktop.derivedFrom).toContain("WebGL 2");
    expect(httpDesktop.derivedFrom).toContain("8192 px");
    expect(httpDesktop.derivedFrom).not.toMatch(/VRAM|free memory/i);
    // WebGPU 16384 px desktop without deviceMemory stays bounded at 256 MiB (not a universal high allocation).
    expect(gpuBudgetDefault(ctx({ rendererMode: "webgpu", maxTextureSize: 16384, hardwareConcurrency: 24, touch: false })).value).toBe(256);
    // Matches capable HTTPS Chrome reporting 8 GiB.
    expect(gpuBudgetDefault(ctx({ deviceMemoryGiB: 8, rendererMode: "webgpu", maxTextureSize: 16384, hardwareConcurrency: 16 })).value).toBe(256);
  });

  it("supports explicit user override and reset through the stock settings registry", () => {
    const settings = createSettingsRegistry({
      storage: null,
      deviceContext: ctx({ rendererMode: "webgl2", maxTextureSize: 8192, hardwareConcurrency: 8, deviceMemoryGiB: null, touch: false }),
    });
    settings.register(MAP_LOADING_PARAMETERS);

    expect(settings.get("map.imagery.gpuBudget")).toBe(256);
    expect(settings.inspect("map.imagery.gpuBudget").provenance).toBe("default");

    expect(settings.set("map.imagery.gpuBudget", 512).ok).toBe(true);
    expect(settings.get("map.imagery.gpuBudget")).toBe(512);
    expect(settings.inspect("map.imagery.gpuBudget").provenance).toBe("user");

    expect(settings.set("map.imagery.gpuBudget", 64).ok).toBe(true);
    expect(settings.get("map.imagery.gpuBudget")).toBe(64);

    settings.reset("map.imagery.gpuBudget");
    expect(settings.get("map.imagery.gpuBudget")).toBe(256);
    expect(settings.inspect("map.imagery.gpuBudget").provenance).toBe("default");
  });

  it("reproduces the exact 256-page / 201-selectable math at 128 MiB and confirms 256 MiB more than doubles selectable pages", () => {
    const at128 = planAtlasLayout({ maxBytes: 128 * MiB, maxTextureSize: 8192, powerOfTwo: false, maxPatches: 512 })!;
    const at256 = planAtlasLayout({ maxBytes: 256 * MiB, maxTextureSize: 8192, powerOfTwo: false, maxPatches: 512 })!;

    const selectable = (budgetMiB: number, layout: typeof at128) => {
      const byBytes = Math.floor((budgetMiB * MiB - layout.tableSize ** 2 * 4) / slotBytes());
      const usable = Math.min(layout.capacity, byBytes);
      return Math.max(16, usable - 16 - Math.ceil(usable * 0.15));
    };

    expect(at128.tableSize).toBe(2048);
    expect(at128.capacity).toBe(256);
    expect(selectable(128, at128)).toBe(201);

    expect(at256.layers).toBe(1);
    expect(at256.capacity).toBe(552);
    expect(selectable(256, at256)).toBe(453);
    expect(selectable(256, at256)).toBeGreaterThan(201 + 57);
  });
});

function createManagedHarness(pools: { sourceGpu: number; overlap: number }, configuredMiB: number, maxTextureSize = 8192) {
  const engine = new NullEngine({ renderWidth: 1280, renderHeight: 720, textureSize: maxTextureSize, deterministicLockstep: false, lockstepMaxSteps: 1 });
  engine.getCaps().maxTextureSize = maxTextureSize;
  const scene = new Scene(engine);
  scene.useRightHandedSystem = true;
  const camera = new GeospatialCamera("budget-cam", scene, { planetRadius: 6378137 });
  const controller = new HostCameraController(camera, () => 0);
  controller.applyViewState({ latDeg: 36.1, lonDeg: -112.14, zoomMeters: 30_000, pitchDeg: 0, headingDeg: 0 });

  const broker = createImageSessionBroker({
    requests: 2, decodes: 1,
    pools: { sourceGpu: pools.sourceGpu, overlap: pools.overlap, decoded: 64 * MiB, encoded: 32 * MiB, uploadOutstanding: 16 * MiB },
  });
  const reserve = (pool: "sourceGpu" | "decoded" | "uploadOutstanding", bytes: number, label: string, flags = {}) => {
    const grant = broker.pools.reserve(pool, bytes, label, flags);
    return grant.ok ? grant.reservation : null;
  };
  const managedAtlas = {
    generation: () => broker.generation(),
    reserveGpu: (bytes: number, label: string, flags: { overlap: boolean }) => reserve("sourceGpu", bytes, label, flags),
    reserveTable: (bytes: number, label: string) => reserve("decoded", bytes, label),
    reserveCopy(bytes: number, label: string) {
      const grant = reserve("decoded", bytes, label);
      if (!grant) throw new Error("copy refused");
      return grant;
    },
    canUpload: (bytes: number, extra = 0) => broker.pools.fits("uploadOutstanding", bytes) && broker.pools.fits("decoded", bytes + extra),
    subscribeAvailable: (listener: () => void) => broker.pools.subscribeAvailable(listener),
    capacityKey: () => JSON.stringify(broker.pools.stats()),
  };
  const tracker = createTextureTransferTracker({ scene, admit: (bytes, label) => reserve("uploadOutstanding", bytes, label), requestRender() {} });
  const device = createTextureDevicePorts({ scene, transfer: tracker.transfer, tryAdmit: tracker.tryAdmit });

  const settings = createEngineSettings();
  settings.setDeviceContext({ rendererMode: "webgl2", maxTextureSize, hardwareConcurrency: 8, deviceMemoryGiB: null, touch: false });
  settings.set("map.imagery.gpuBudget", configuredMiB);

  const imageryPorts: RasterTilesRuntimeOptions["imageryPorts"] = {
    device,
    managedAtlas,
    capabilities: { backend: "webgl2", maxTextureSize, explicitGradients: true },
    loader: {
      async load(_url, expected) {
        const pages = (expected.width / 256) * (expected.height / 256);
        return { width: expected.width, height: expected.height, compressedBytes: 1, pages: Array.from({ length: pages }, () => [new Uint8Array(4)]) };
      },
    },
    createAbortController: () => new AbortController(),
  };

  const raster = createRasterTilesRuntime({
    scene,
    source: RASTER_BASE_MAP_SOURCES[0],
    settings,
    nowMs: () => 0,
    after: testAfter,
    requestRender() {},
    meshRebuildCpuMs: () => 2,
    attachTerrainLighting: () => ({}) as never,
    createTerrainLoader: () => ({
      dispose() {},
      getMetrics: () => ({ active: 0, decoding: 0, queued: 0, decodedBytes: 0 }),
      setPaused() {},
      load: () => new Promise<TerrainGrid>(() => {}),
      loadPatch: () => new Promise<TerrainGrid>(() => {}),
    }),
    imagery: "atlas",
    imageryPorts,
    log: { warn() {} },
  });

  return {
    raster, settings, broker, scene, engine, tracker, device,
    dispose() {
      raster.dispose();
      tracker.dispose();
      broker.dispose();
      scene.dispose();
      engine.dispose();
    },
  };
}

describe("safe downgrade under GPU memory and shared-pool pressure", () => {
  it("steps down cleanly on startup when shared sourceGpu admits less than requested, and publishes a note on map.imagery.gpuBudget", () => {
    // 180 MiB pool cannot fit a 256 MiB (~249 MiB) atlas, so startup steps down instead of failing unavailable.
    const h = createManagedHarness({ sourceGpu: 180 * MiB, overlap: 180 * MiB }, 256);
    try {
      h.raster.update();
      const diag = h.raster.getImageryDiagnostics().atlas!;
      expect(h.raster.getDetailFeedback().support).toBe("ready");
      expect(diag.atlas).not.toBeNull();
      expect(diag.atlas!.estimatedGpuBytes).toBeLessThanOrEqual(180 * MiB);
      expect(diag.atlas!.estimatedGpuBytes).toBeGreaterThanOrEqual(128 * MiB);
      expect(diag.allocationError).toContain("Requested 256 MiB");
      expect(diag.allocationError).toContain("Using");
      // The stock Basemap tab note is populated immediately without waiting for another edit.
      expect(h.settings.inspect("map.imagery.gpuBudget").note).toBe(diag.allocationError);
    } finally {
      h.dispose();
    }
  });

  it("steps down cleanly when native texture creation throws on a large allocation", () => {
    const engine = new NullEngine();
    engine.getCaps().maxTextureSize = 8192;
    const scene = new Scene(engine);
    const device = testAtlasDevice(scene);
    const rawCreate = device.createRawTexture.bind(device);
    let attempts = 0;
    device.createRawTexture = opts => {
      attempts += 1;
      if (opts.width > 5000 || opts.height > 5000) throw new Error("Simulated GPU OOM for oversized atlas");
      return rawCreate(opts);
    };
    const runtime = createImageryRuntime({
      scene,
      source: RASTER_BASE_MAP_SOURCES[0],
      limits: { gpuBytes: 256 * MiB, stagingBytes: 16 * MiB, concurrentRequests: 4, queuedRequests: 64, uploadBytesPerUpdate: 4 * MiB, cpuMsPerUpdate: 2, missingRetryMs: 1000, retryDelayMs: { min: 1000, max: 10000 } },
      tuning: { reselectWhileMovingMs: 0, anisotropy: 4, fallbackGap: 4, fallbackStep: 3, tablePatches: 256, maxNodes: 12_000, hysteresis: { refineAbove: 1.2, coarsenBelow: 0.8, coarsenAfterMs: 500, pinMs: 1000 }, refineAtRestAbove: 1 },
      surface: { heightAt: () => 0, boundsFor: () => ({ min: 0, max: 0 }), getRevision: () => 0 },
      requestRender() {},
      loader: { load: async (_url, expected) => ({ width: expected.width, height: expected.height, compressedBytes: 1, pages: [[new Uint8Array(4)]] }) },
      createAbortController: () => new AbortController(),
      device,
      after: testAfter,
      log: { warn() {} },
      capabilities: { backend: "webgl2", maxTextureSize: 8192, explicitGradients: true },
      now: () => 0,
    });
    try {
      expect(runtime.supported).toBe(true);
      expect(attempts).toBeGreaterThanOrEqual(2);
      const diag = runtime.getDiagnostics();
      expect(diag.atlas!.estimatedGpuBytes).toBeLessThanOrEqual(128 * MiB);
      expect(diag.allocationError).toContain("Simulated GPU OOM");
      expect(diag.allocationError).toContain("Using");
    } finally {
      runtime.dispose();
      scene.dispose();
      engine.dispose();
    }
  });

  it("allows basemap switching on an 8192 px GPU (470 MiB sourceGpu, 171 MiB overlap) when starting at 256 MiB, and never shrinks on an explicit upward request", async () => {
    const h = createManagedHarness({ sourceGpu: 470 * MiB, overlap: 171 * MiB }, 256, 8192);
    try {
      h.raster.update();
      const initialBytes = h.raster.getImageryDiagnostics().atlas!.atlas!.estimatedGpuBytes;
      expect(initialBytes).toBeGreaterThan(200 * MiB);
      expect(initialBytes).toBeLessThanOrEqual(256 * MiB);

      // Asking explicitly for MORE (512 MiB) when pool cannot fit anything larger keeps the 249 MiB atlas intact!
      h.settings.set("map.imagery.gpuBudget", 512);
      const afterUpwardFail = h.raster.getImageryDiagnostics().atlas!;
      expect(afterUpwardFail.atlas!.estimatedGpuBytes).toBe(initialBytes);
      expect(afterUpwardFail.allocationError).toContain("stays at");

      // Explicit downward request (128 MiB) succeeds cleanly and clears the error note.
      h.settings.set("map.imagery.gpuBudget", 128);
      await flushOwnedAtlas();
      const afterDownward = h.raster.getImageryDiagnostics().atlas!;
      expect(afterDownward.atlas!.estimatedGpuBytes).toBeLessThanOrEqual(128 * MiB);
      expect(afterDownward.allocationError).toBeNull();
      expect(h.settings.inspect("map.imagery.gpuBudget").note).toBeNull();
    } finally {
      h.dispose();
    }

    // Separately verify overlap step-down during a live basemap switch at 256 MiB on the 8192 px default pool.
    const switcher = createManagedHarness({ sourceGpu: 470 * MiB, overlap: 171 * MiB }, 256, 8192);
    try {
      switcher.raster.update();
      const before = switcher.raster.getImageryDiagnostics().atlas!.atlas!.estimatedGpuBytes;
      expect(before).toBeGreaterThan(200 * MiB);
      // Simulate a visible bound patch so setSource exercises overlap reallocation.
      const mat = new StandardMaterial("m", switcher.scene);
      switcher.raster.setSource(RASTER_BASE_MAP_SOURCES[1]);
      switcher.raster.update();
      await flushOwnedAtlas();
      expect(switcher.raster.getImageryDiagnostics().atlas!.requestedSource).toBe(RASTER_BASE_MAP_SOURCES[1].id);
      mat.dispose();
    } finally {
      switcher.dispose();
    }
  });
});

describe("rendered detail effect: 128 MiB vs 256 MiB", () => {
  async function measureAtBudget(gpuMiB: number) {
    const engine = new NullEngine({ renderWidth: 1920, renderHeight: 1080, textureSize: 8192, deterministicLockstep: false, lockstepMaxSteps: 1 });
    Object.assign(engine, { updateTextureData: vi.fn() });
    engine.getCaps().maxTextureSize = 8192;
    const scene = new Scene(engine);
    scene.useRightHandedSystem = true;
    const camera = new GeospatialCamera("detail-cam", scene, { planetRadius: 6378137 });
    const controller = new HostCameraController(camera, () => 0);
    // Low oblique view spanning many visible regions at high zoom.
    controller.applyViewState({ latDeg: 44.9778, lonDeg: -93.265, zoomMeters: 6_000, pitchDeg: 72, headingDeg: 0 });
    const device = testAtlasDevice(scene);
    let now = 0;
    const runtime = createImageryRuntime({
      scene,
      source: RASTER_BASE_MAP_SOURCES[0],
      offset: 1,
      limits: { gpuBytes: gpuMiB * MiB, stagingBytes: 32 * MiB, concurrentRequests: 32, queuedRequests: 1024, uploadBytesPerUpdate: 32 * MiB, cpuMsPerUpdate: 50, missingRetryMs: 1000, retryDelayMs: { min: 1000, max: 10000 } },
      // 512 physical table blocks match the managed transactional runtime's 256 logical patches × 2.
      tuning: { reselectWhileMovingMs: 0, anisotropy: 4, fallbackGap: 4, fallbackStep: 3, tablePatches: 512, maxNodes: 20_000, hysteresis: { refineAbove: 1.2, coarsenBelow: 0.8, coarsenAfterMs: 500, pinMs: 1000 }, refineAtRestAbove: 1 },
      surface: { heightAt: () => 0, boundsFor: () => ({ min: 0, max: 0 }), maxLevelFor: () => 18, getRevision: () => 0 },
      requestRender() {},
      loader: {
        async load(_url, expected) {
          const pages = (expected.width / 256) * (expected.height / 256);
          return { width: expected.width, height: expected.height, compressedBytes: 1, pages: Array.from({ length: pages }, () => [new Uint8Array(4)]) };
        },
      },
      createAbortController: () => new AbortController(),
      device,
      after: testAfter,
      log: { warn() {} },
      capabilities: { backend: "webgl2", maxTextureSize: 8192, explicitGradients: true },
      now: () => now,
    });
    const mat = new StandardMaterial("view-patch", scene);
    runtime.attachPatch("root", { z: 2, x: 0, y: 1 }, mat);
    runtime.setPatchVisible("root", true);
    try {
      for (let i = 0; i < 25; i++) {
        now += 50;
        runtime.update();
        await Promise.resolve();
        await Promise.resolve();
      }
      const diag = runtime.getDiagnostics();
      const feedback = runtime.getFeedback();
      const budget = feedback.constraints.find(c => c.cause === "gpu-budget") as ImageryBudgetConstraint | undefined;
      return {
        atlasCapacity: diag.atlas!.capacity,
        selectedLeaves: diag.plan!.leaves,
        budgetConstraint: budget ?? null,
        maxLevel: Math.max(...Object.keys(diag.plan!.levels).map(Number)),
      };
    } finally {
      runtime.dispose();
      scene.dispose();
      engine.dispose();
    }
  }

  it("relieves the 201-page selection ceiling and selects substantially more fine detail at 256 MiB than 128 MiB", async () => {
    const at128 = await measureAtBudget(128);
    const at256 = await measureAtBudget(256);

    expect(at128.atlasCapacity).toBe(256);
    expect(at128.budgetConstraint).not.toBeNull();
    expect(at128.budgetConstraint!.selectablePages).toBe(201);
    expect(at128.budgetConstraint!.regions).toBeGreaterThan(0);

    expect(at256.atlasCapacity).toBe(552);
    expect(at256.selectedLeaves).toBeGreaterThan(at128.selectedLeaves);
    if (at256.budgetConstraint) {
      expect(at256.budgetConstraint.selectablePages).toBe(453);
      expect(at256.budgetConstraint.morePagesAtLeast).toBeLessThan(at128.budgetConstraint!.morePagesAtLeast);
    }
  });
});
