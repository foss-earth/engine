// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { VertexBuffer } from "@babylonjs/core";
import type { CurrentSurfaceReadiness } from "../src/index.js";
import { Texture } from "@babylonjs/core";
import { createGlobeHostFixture } from "../fixtures/composition/globeHost.js";
import { createLocalSurfaceHost } from "../fixtures/surface-readiness/mapHost.js";
import { getTerrainRegionHighlight } from "../src/babylon/terrainRegionHighlight.js";
import { RASTER_BASE_MAP_SOURCES } from "../src/map/rasterBaseMaps.js";

const center = { samples: [{ latDeg: 0, lonDeg: 0 }] };

describe("public GlobeRuntime current displayed surface wiring", () => {
  it("does not make a distant hole ready when Google has visible geometry and streaming is idle", () => {
    const host = createLocalSurfaceHost(document);
    try {
      host.tiles().addGround(100); host.frame();
      const observation = host.runtime.displayedSurface.observe({ samples: [center.samples[0], { latDeg: 1, lonDeg: 0 }] });
      expect(host.runtime.isStreamingTiles()).toBe(false); expect(observation.read()).toMatchObject({ state: "unavailable", readySamples: 1, totalSamples: 2 });
      expect(host.runtime.surface.revision?.()).toBe(observation.read().revision);
      const first = observation.read().samples[0]; expect(first.status).toBe("hit");
      if (first.status === "hit") expect(first.hit.revision).toBe(observation.read().revision);
    } finally { host.disposeHost(); }
  });
  it("publishes actual geometry removal/replacement while external simulation is paused", () => {
    const host = createLocalSurfaceHost(document);
    try {
      const outgoing = host.tiles().addGround(100); host.frame();
      const observation = host.runtime.displayedSurface.observe(center), events: CurrentSurfaceReadiness[] = [];
      observation.subscribe(snapshot => events.push(snapshot)); const before = observation.read();
      host.tiles().removeGround(outgoing); expect(events.at(-1)).toMatchObject({ state: "unavailable", readySamples: 0 });
      expect(observation.isCurrent(before)).toBe(false);
      host.tiles().addGround(250); expect(events.at(-1)?.state).toBe("ready");
      const after = observation.read(); expect(after.revision).toBeGreaterThan(before.revision);
      expect(after.samples[0]).toMatchObject({ height: { meters: expect.closeTo(250, 3), physicalDatum: "unknown" } });
      expect(host.runtime.shouldKeepRendering()).toBe(false);
    } finally { host.disposeHost(); }
  });
  it("retains outgoing Google hits during raster startup and versions source and adopted owner separately", async () => {
    const host = createLocalSurfaceHost(document);
    try {
      host.tiles().addGround(100); host.frame();
      const observation = host.runtime.displayedSurface.observe(center), before = observation.read();
      // Fixed legal level isolates source generation from ordinary terrain LOD settlement.
      const raster = { ...RASTER_BASE_MAP_SOURCES[0], minZoom: 2, maxZoom: 2 };
      host.runtime.setMapSource(raster);
      const pending = observation.read(); expect(pending.state).toBe("ready"); expect(pending.displayedSources).toContain("google");
      expect(pending.sourceGeneration).toBeGreaterThan(before.sourceGeneration); expect(observation.isCurrent(before)).toBe(false);
      host.images.splice(0).forEach(done => done()); await Promise.resolve(); await Promise.resolve(); host.frame(2);
      const adopted = observation.read(); expect(adopted.displayedSources).toEqual(["raster"]);
      expect(adopted.samples[0]).toMatchObject({ status: "hit", hit: { revision: adopted.revision } });
      const revision = adopted.revision, mesh = host.scene.meshes.find(candidate => candidate.isEnabled() && candidate.metadata?.mapSurface)!;
      const positions = [...mesh.getVerticesData(VertexBuffer.PositionKind)!];
      expect(mesh.isVerticesDataPresent(VertexBuffer.NormalKind)).toBe(false);
      const terrainZoom = mesh.metadata.terrainZoom;
      // Same stable ID, new provider version: public source forwarding must
      // invalidate observation currentness without rebuilding terrain.
      host.runtime.setMapSource({ ...raster, version: "2" });
      host.images.splice(0).forEach(done => done()); host.frame(3);
      const imageryOnly = observation.read(); expect(imageryOnly.revision).toBe(revision); expect(imageryOnly.sourceGeneration).toBeGreaterThan(adopted.sourceGeneration);
      expect([...mesh.getVerticesData(VertexBuffer.PositionKind)!]).toEqual(positions);
      expect(mesh.isVerticesDataPresent(VertexBuffer.NormalKind)).toBe(false);
      expect(mesh.metadata.terrainZoom).toBe(terrainZoom); expect(host.elevation).toHaveLength(0);
      host.runtime.setMapSource("google"); const incoming = host.tiles();
      expect(observation.read().displayedSources).toContain("raster"); incoming.addGround(300); host.frame(4);
      expect(observation.read().displayedSources).toEqual(["google"]); expect(observation.read().state).toBe("ready");
    } finally { host.disposeHost(); }
  });
  it("publishes public render-pause and supplied simulation-running changes without hiding usable geometry", () => {
    const host = createLocalSurfaceHost(document);
    try {
      host.tiles().addGround(100); host.frame();
      const observation = host.runtime.displayedSurface.observe(center), listener = vi.fn(); observation.subscribe(listener); listener.mockClear();
      host.runtime.setPaused(true); expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ state: "ready", paused: true, simulationRunning: false }));
      host.runtime.setExternalRunning(true); expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ state: "ready", paused: true, simulationRunning: true }));
      host.runtime.setPaused(false); expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ state: "ready", paused: false }));
      host.runtime.setExternalRunning(false);
    } finally { host.disposeHost(); }
  });
  it("publishes post-promise queue retirement while paused using one cancellable host-clock read", () => {
    const host = createLocalSurfaceHost(document);
    try {
      host.tiles().addGround(100); host.frame();
      const observation = host.runtime.displayedSurface.observe(center), listener = vi.fn(); observation.subscribe(listener); listener.mockClear();
      // load-content can precede PriorityQueue.finally retirement. No frame
      // runs between this synthetic actual queue transition and the clock read.
      host.tiles().parseQueue.currJobs = 1; host.tiles().emit("load-content");
      expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ state: "ready", loading: true }));
      host.tiles().parseQueue.currJobs = 0;
      const newTimers = [...host.timers.entries()]; expect(newTimers).toHaveLength(1);
      host.flushTimers(); expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ state: "ready", loading: false }));
      expect(host.timers.size).toBe(0); expect(host.runtime.shouldKeepRendering()).toBe(false);
      host.tiles().emit("load-content"); host.tiles().emit("load-model", { scene: host.tiles().group, tile: { geometricError: 10 } });
      expect(host.timers.size).toBe(1); host.runtime.destroy(); expect(host.timers.size).toBe(0);
    } finally { host.disposeHost(); }
  });
  it("delivers asynchronous failure and terminal disposal, then detaches every owner listener", () => {
    const host = createLocalSurfaceHost(document);
    try {
      host.tiles().addGround(100); host.frame();
      const observation = host.runtime.displayedSurface.observe({ samples: [{ latDeg: 1, lonDeg: 0 }] }), listener = vi.fn(); observation.subscribe(listener); listener.mockClear();
      host.tiles().emit("load-error", { error: new Error("Synthetic failure"), url: "https://fixture.invalid/failed.glb" });
      expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ state: "failed", readySamples: 0 }));
      const retained = observation.read(), tiles = host.tiles(); host.runtime.destroy();
      expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ state: "unavailable", disposed: true }));
      expect(observation.isCurrent(retained)).toBe(false); expect(tiles.listenerCount()).toBe(0);
      listener.mockClear(); tiles.emit("tiles-load-end"); expect(listener).not.toHaveBeenCalled();
    } finally { host.disposeHost(); }
  });
  it("redacts request credentials, query keys and fragments from exported failed-source errors", () => {
    const host = createLocalSurfaceHost(document);
    try {
      host.settings.set("map.ocean", "off");
      const observation = host.runtime.displayedSurface.observe(center), listener = vi.fn(); observation.subscribe(listener);
      host.runtime.setMapSource({ ...RASTER_BASE_MAP_SOURCES[0],
        urlTemplate: "https://fixture-user:fixture-password@fixture.invalid/signed-private/{z}/{x}/{y}?key=fixture-key#fixture-fragment" });
      host.imageFailures.splice(0).forEach(fail => fail(new Error("Synthetic failure at https://another-user:another-password@fixture.invalid/error?token=error-token#error-fragment")));
      const failure = observation.read(); expect(failure.state).toBe("failed");
      expect(failure.error).toBe("Synthetic failure at [provider URL] ([provider URL])");
      expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ error: failure.error }));
      for (const privateText of ["fixture-user", "fixture-password", "signed-private", "fixture-key", "fixture-fragment", "another-user", "another-password", "error-token", "error-fragment"]) {
        expect(JSON.stringify(failure)).not.toContain(privateText);
      }
    } finally { host.disposeHost(); }
  });
  it("reports a 2D tile failure while a tile the view needs waits to retry, and drops it once the retry loads", async () => {
    const host = createLocalSurfaceHost(document);
    // Tiles settle in promise callbacks; the fixture clock runs only when told.
    const settle = async (now: number) => {
      for (let turn = 0; turn < 20; turn++) await Promise.resolve();
      host.flushTimers(); host.frame(now);
      for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    };
    try {
      // The fewest tiles the selection allows keeps each round small.
      host.settings.set("map.terrain.maxTiles", 64);
      const observation = host.runtime.displayedSurface.observe(center);
      host.runtime.setMapSource(RASTER_BASE_MAP_SOURCES[0]);
      await settle(1);
      let now = 1;
      for (let round = 0; round < 6 && host.imageFailures.length > 0; round++) {
        host.imageFailures.splice(0).forEach(fail => fail(new Error("Synthetic failure")));
        host.images.splice(0);
        await settle(now += 1);
      }
      // Nothing loads now, but the failed tiles are still needed: the failure holds.
      expect(host.runtime.isStreamingTiles()).toBe(false);
      expect(host.runtime.status.lastError).toContain("Synthetic failure");
      expect(observation.read().state).toBe("failed");
      // Past the retry delay the tiles are asked again, and this time they load.
      for (let round = 0; round < 12; round++) {
        host.setTime(now += 120_000);
        await settle(now);
        host.images.splice(0).forEach(load => load());
        host.imageFailures.splice(0);
        await settle(now += 1);
        if (!host.runtime.isStreamingTiles() && host.images.length === 0) break;
      }
      expect(host.runtime.isStreamingTiles()).toBe(false);
      expect(host.runtime.status.lastError).toBeNull();
      expect(observation.read().state).not.toBe("failed");
    } finally { host.disposeHost(); }
  });
  it("retires synchronous supplied settlement handles and permits the next loading notification", () => {
    const host = createLocalSurfaceHost(document, true);
    try {
      host.tiles().addGround(100); host.frame();
      const observation = host.runtime.displayedSurface.observe(center), listener = vi.fn(); observation.subscribe(listener); listener.mockClear();
      const cancels = host.settlementCancels();
      host.tiles().parseQueue.currJobs = 1; host.tiles().emit("load-content");
      expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ loading: true }));
      host.tiles().parseQueue.currJobs = 0; host.tiles().emit("load-content");
      expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ loading: false }));
      expect(host.settlementCancels()).toBe(cancels + 2); expect(host.timers.size).toBe(0);
    } finally { host.disposeHost(); }
  });
  it("does not arm settlement when a current-evidence listener destroys the owner during refresh", () => {
    const host = createLocalSurfaceHost(document);
    try {
      host.tiles().addGround(100); host.frame(); const tiles = host.tiles();
      const observation = host.runtime.displayedSurface.observe(center);
      observation.subscribe(snapshot => { if (snapshot.loading && !snapshot.disposed) host.runtime.destroy(); });
      tiles.parseQueue.currJobs = 1; tiles.emit("load-content");
      expect(observation.read().disposed).toBe(true); expect(host.timers.size).toBe(0); expect(tiles.listenerCount()).toBe(0);
    } finally { host.disposeHost(); }
  });
});

it("prepares an aircraft region without taking the camera or adjusting its requested altitude", () => {
  const host = createLocalSurfaceHost(document);
  try {
    const ground = host.tiles().addGround(100), camera = host.scene.activeCamera;
    Object.assign(ground.tile, { internal: { hasRenderableContent: true, loadingState: 4 } });
    Object.assign(ground.tile.engineData, { boundingVolume: { distanceToPoint: () => 0 } });
    Object.assign(host.tiles(), { root: ground.tile });
    const progress = vi.fn();
    const lease = host.runtime.prepareTerrainRegion({ region: { center: { latDeg: 0, lonDeg: 0, altitudeMeters: 100.5 }, radiusMeters: 15 },
      minimum: { googleErrorMeters: 32, rasterZoom: 12 }, final: { googleErrorMeters: 16, rasterZoom: 14 }, onProgress: progress });
    expect(host.scene.activeCamera).toBe(camera);
    host.runtime.prepareFrame(200); host.runtime.afterFrame(200, true);
    expect(lease.read()).toMatchObject({ state: "ready", finalReady: true, groundHeightMeters: expect.closeTo(100, 3) });
    expect(host.scene.activeCamera).toBe(camera); expect(progress).toHaveBeenCalledOnce();
    lease.release(); lease.release();
  } finally { host.disposeHost(); }
});

it("shows a prepared region in the world on request, and nothing once hidden", async () => {
  const host = createLocalSurfaceHost(document);
  try {
    const ground = host.tiles().addGround(100);
    Object.assign(ground.tile, { internal: { hasRenderableContent: true, loadingState: 4 } });
    Object.assign(ground.tile.engineData, { boundingVolume: { distanceToPoint: () => 0 } });
    Object.assign(host.tiles(), { root: ground.tile });
    const lease = host.runtime.prepareTerrainRegion({ region: { center: { latDeg: 0, lonDeg: 0, altitudeMeters: 100.5 }, radiusMeters: 15 },
      minimum: { googleErrorMeters: 32, rasterZoom: 12 }, final: { googleErrorMeters: 16, rasterZoom: 14 } });
    let now = 200;
    const frame = () => { host.runtime.prepareFrame(now); host.runtime.afterFrame(now, true); now += 200; };
    frame();
    expect(host.scene.getMeshByName("terrain-region-zone")).toBeNull();
    lease.setVisible(true);
    // The overlay's module is fetched when a region is first shown, and draws from the next frame.
    await vi.waitFor(() => { frame(); expect(host.scene.getMeshByName("terrain-region-zone")).not.toBeNull(); });
    expect(getTerrainRegionHighlight(host.scene)).toMatchObject({ radiusMeters: 15 });
    expect(host.scene.getMeshByName("terrain-region-zone")!.isPickable).toBe(false);
    lease.setVisible(false); frame();
    expect(host.scene.getMeshByName("terrain-region-zone")).toBeNull();
    expect(getTerrainRegionHighlight(host.scene)).toBeNull();
    lease.release();
  } finally { host.disposeHost(); }
});

it("guards fallback surfaces with global relief, sphere policy, Show anyway, and polar withholding", () => {
  const host = createGlobeHostFixture(document, { external: undefined, preferGoogleTiles: false, googleApiKey: null });
  try {
    const sphereMesh = host.scene.getMeshByName("fallback-globe");
    const reliefMesh = host.scene.getMeshByName("fallback-global-relief");
    expect(sphereMesh).not.toBeNull();
    expect(reliefMesh).not.toBeNull();

    const decisions: Array<{ representation: string; approximate: boolean; canShowAnyway: boolean } | null> = [];
    const unsubscribe = host.runtime.onFallbackSurfacePolicyChange?.(d => {
      decisions.push(d ? { representation: d.representation, approximate: d.approximate, canShowAnyway: d.canShowAnyway } : null);
    });

    // Very close low-pitch view over Minneapolis (25 m, 1° pitch): eye is ~0.4 m ASL,
    // inside GLOBAL_TERRAIN (~362 m) and below sphere cutoff -> sky with Show anyway hidden.
    host.runtime.setViewState({ latDeg: 44.9778, lonDeg: -93.265, pitchDeg: 1, headingDeg: 0, zoomMeters: 25 });
    host.runtime.prepareFrame(10); host.runtime.afterFrame(10, false);
    expect(sphereMesh!.isEnabled()).toBe(false);
    expect(reliefMesh!.isEnabled()).toBe(false);
    expect(host.runtime.getFallbackSurfaceDecision?.()).toMatchObject({
      representation: "sky",
      canShowAnyway: false,
      showAnywayHint: "zoom-out",
    });

    // Safe close view over Minneapolis (10 km, 65° pitch): eye ~9 km ASL is well above
    // drawn relief (~400 m) but projected error exceeds 4 px -> sky offering Show anyway.
    host.runtime.setViewState({ latDeg: 44.9778, lonDeg: -93.265, pitchDeg: 65, headingDeg: 0, zoomMeters: 10_000 });
    host.runtime.prepareFrame(15); host.runtime.afterFrame(15, false);
    expect(sphereMesh!.isEnabled()).toBe(false);
    expect(reliefMesh!.isEnabled()).toBe(false);
    expect(host.runtime.getFallbackSurfaceDecision?.()).toMatchObject({
      representation: "sky",
      canShowAnyway: true,
    });

    // Clicking Show anyway enables real global relief (labeled approximate) and keeps sphere off.
    host.runtime.setFallbackShowAnyway?.(true);
    expect(reliefMesh!.isEnabled()).toBe(true);
    expect(sphereMesh!.isEnabled()).toBe(false);
    expect(host.runtime.getFallbackSurfaceDecision?.()).toMatchObject({
      representation: "global-relief",
      approximate: true,
      canShowAnyway: false,
    });

    // Moving underground clears the override automatically and hides both meshes.
    host.runtime.setViewState({ latDeg: 44.9778, lonDeg: -93.265, pitchDeg: 1, headingDeg: 0, zoomMeters: 25 });
    host.runtime.prepareFrame(18); host.runtime.afterFrame(18, false);
    expect(host.runtime.getFallbackShowAnyway?.()).toBe(false);
    expect(reliefMesh!.isEnabled()).toBe(false);
    expect(sphereMesh!.isEnabled()).toBe(false);

    // At high altitude inside Mercator coverage, real global relief beats the featureless sphere.
    host.settings.set("map.preview.sphereMinClearanceM", 0);
    host.runtime.setViewState({ latDeg: 0, lonDeg: 0, pitchDeg: 89, headingDeg: 0, zoomMeters: 20_000_000 });
    host.runtime.prepareFrame(25); host.runtime.afterFrame(25, false);
    expect(host.runtime.getFallbackSurfaceDecision?.()?.representation).toBe("global-relief");
    expect(reliefMesh!.isEnabled()).toBe(true);
    expect(sphereMesh!.isEnabled()).toBe(false);

    // Beyond Web Mercator polar coverage (|lat| > 85.051°), relief is withheld and sphere guard applies.
    host.runtime.setViewState({ latDeg: 89, lonDeg: 0, pitchDeg: 89, headingDeg: 0, zoomMeters: 20_000_000 });
    host.runtime.prepareFrame(30); host.runtime.afterFrame(30, false);
    expect(host.runtime.getFallbackSurfaceDecision?.()?.representation).toBe("sphere");
    expect(reliefMesh!.isEnabled()).toBe(false);
    expect(sphereMesh!.isEnabled()).toBe(true);

    // Raising map.preview.sphereMinClearanceM above polar altitude hides the sphere immediately (live update).
    host.settings.set("map.preview.sphereMinClearanceM", 2_000_000);
    host.runtime.setViewState({ latDeg: 89, lonDeg: 0, pitchDeg: 89, headingDeg: 0, zoomMeters: 1_500_000 });
    host.runtime.prepareFrame(40); host.runtime.afterFrame(40, false);
    expect(sphereMesh!.isEnabled()).toBe(false);
    expect(reliefMesh!.isEnabled()).toBe(false);
    expect(host.runtime.getFallbackSurfaceDecision?.()).toMatchObject({ representation: "sky" });

    expect(decisions.length).toBeGreaterThan(3);
    unsubscribe?.();
  } finally { host.disposeHost(); }
});

it("keeps fallback policy active over land when only distant non-covering raster tiles are visible", () => {
  const imageRequests: Array<{ url: string; load(): void }> = [];
  const host = createGlobeHostFixture(document, defaults => ({
    external: undefined,
    preferGoogleTiles: false,
    googleApiKey: null,
    rasterImagery: "legacy",
    mapPorts: {
      ...defaults.mapPorts,
      raster: {
        ...defaults.mapPorts.raster,
        loadMapTexture: (url, scene, onLoad) => {
          imageRequests.push({ url, load: onLoad });
          return new Texture(null, scene);
        },
        attachTerrainLighting: () => ({}) as ReturnType<typeof defaults.mapPorts.raster.attachTerrainLighting>,
        createTerrainLoader: () => ({
          dispose() {},
          getMetrics: () => ({ active: 0, decoding: 0, queued: 0, decodedBytes: 0 }),
          setPaused() {},
          load: () => new Promise(() => {}),
          loadPatch: () => new Promise(() => {}),
        }),
      },
    },
  }));
  try {
    host.settings.set("map.ocean", "off");
    const raster = { ...RASTER_BASE_MAP_SOURCES[0], minZoom: 2, maxZoom: 2 };
    host.runtime.setMapSource(raster);
    host.runtime.setViewState({ latDeg: 44.9778, lonDeg: -93.265, pitchDeg: 65, headingDeg: 0, zoomMeters: 10_000 });
    host.runtime.prepareFrame(10); host.runtime.afterFrame(10, false);

    // Minneapolis (44.9778, -93.265) lies inside z=2 tile (x=0, y=1); ArcGIS {z}/{y}/{x} is /2/1/0.
    const isMinneapolis = (url: string) => /\/2\/1\/0(?:\D|$)/.test(url);
    const distant = imageRequests.filter(req => !isMinneapolis(req.url));
    const local = imageRequests.filter(req => isMinneapolis(req.url));
    expect(distant.length).toBeGreaterThan(0);
    expect(local.length).toBeGreaterThan(0);
    distant[0].load();
    host.runtime.prepareFrame(20); host.runtime.afterFrame(20, false);

    expect(host.runtime.getTileMetrics()?.visibleTiles ?? 0).toBeGreaterThanOrEqual(1);
    expect(host.runtime.getFallbackSurfaceDecision?.()).toMatchObject({ representation: "sky", canShowAnyway: true });

    host.runtime.setFallbackShowAnyway?.(true);
    expect(host.runtime.getFallbackSurfaceDecision?.()).toMatchObject({
      representation: "global-relief",
      approximate: true,
    });
    expect(host.scene.getMeshByName("fallback-global-relief")?.isEnabled()).toBe(true);

    // Once the tile actually covering Minneapolis loads, fallback retires cleanly.
    local.forEach(req => req.load());
    host.runtime.prepareFrame(30); host.runtime.afterFrame(30, false);
    expect(host.runtime.getFallbackSurfaceDecision?.()).toBeNull();
    expect(host.runtime.getFallbackShowAnyway?.()).toBe(false);
    expect(host.scene.getMeshByName("fallback-global-relief")?.isEnabled()).toBe(false);
  } finally { host.disposeHost(); }
});

it("does not re-queue prepareWork while no map runtime is active or while suspended", () => {
  const host = createLocalSurfaceHost(document);
  try {
    // Enter fallback without any active Google/raster tiles runtime.
    host.runtime.setMapSource("google");
    host.tiles().emit("load-error", { error: new Error("Synthetic outage"), url: "https://fixture.invalid/root.json" });
    host.runtime.prepareWork(100);
    expect(host.runtime.shouldKeepRendering()).toBe(false);
  } finally { host.disposeHost(); }
});
