// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { TransformNode, type Scene } from "@babylonjs/core";
import { SKY_PARAMETERS } from "@foss-earth/sky/settings";
import { createSettingsRegistry, SETTINGS_STORAGE_KEY } from "@g-ai/tabs-ui/settings";
import { createGlobeHostFixture } from "../fixtures/composition/globeHost.js";
import { createEngineSettings, testAtlasDevice } from "../fixtures/composition/runtimeHost.js";
import {
  CONTROLS_PARAMETERS,
  GLOBE_RUNTIME_PARAMETERS,
  MAP_AUTO_PARAMETERS,
  MAP_DETAIL_PARAMETERS,
  MAP_LOADING_PARAMETERS,
  MAP_SELECTION_PARAMETERS,
  MAP_SOURCE_PARAMETERS,
  MAP_TERRAIN_SELECTION_PARAMETERS,
} from "../src/settings/index.js";
import { RENDERER_PARAMETERS } from "@foss-earth/renderer/settings";
import { RASTER_BASE_MAP_SOURCES } from "../src/map/rasterBaseMaps.js";
import { resolveMapRuntimeConfig, type GoogleTilesAccess, type GoogleTilesKeyProvider } from "../src/settings/mapRuntimeConfig.js";
import { createGoogleTilesRuntime } from "../src/babylon/createTilesRuntime.js";
import type { GlobeRuntimeOptions } from "../src/babylon/globeRuntimePorts.js";
import type { TerrainGrid, TerrainTile } from "../src/terrain/terrainGrid.js";

class MockGoogleTilesRenderer {
  fetchOptions: Record<string, unknown> = {};
  errorTarget = 20;
  readonly group: TransformNode;
  visibleTiles = new Set<unknown>();
  activeTiles = new Set<unknown>();
  lruCache = { minSize: 0, maxSize: 0, minBytesSize: 0, maxBytesSize: 0, itemSet: new Set(), cachedBytes: 0, has: () => false };
  downloadQueue = { maxJobs: 0, currJobs: 0, items: [] as unknown[] };
  parseQueue = { maxJobs: 0, currJobs: 0, items: [] as unknown[] };
  processNodeQueue = { maxJobs: 25, currJobs: 0, items: [] as unknown[] };
  stats = { queued: 0 };
  plugins: Array<{
    fetchData?: (uri: string, init: RequestInit) => Promise<Response>;
    preprocessNode?: (tile: unknown, dir: string, parent: unknown) => void;
    preprocessURL?: (url: string, tile: unknown) => string;
  }> = [];
  private listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(scene: Scene) {
    this.group = new TransformNode("provider-google-group", scene);
  }
  registerPlugin(plugin: typeof this.plugins[number]) { this.plugins.push(plugin); }
  calculateTileViewError(_tile: unknown, target: { inView: boolean; error: number; distanceFromCamera: number }) {
    target.inView = false; target.error = 1; target.distanceFromCamera = 1;
  }
  update() {}
  async parseTile() {}
  addEventListener(type: string, listener: (event: unknown) => void) {
    let set = this.listeners.get(type);
    if (!set) this.listeners.set(type, set = new Set());
    set.add(listener);
  }
  removeEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.get(type)?.delete(listener);
  }
  emit(type: string, payload: Record<string, unknown> = {}) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener({ type, ...payload });
  }
  dispose() {
    this.listeners.clear();
    this.group.dispose();
  }
}

function createProviderStub(initial?: GoogleTilesAccess) {
  let current = initial;
  const listeners = new Set<(access: GoogleTilesAccess) => void>();
  let subscribes = 0;
  let unsubscribes = 0;
  const provider: GoogleTilesKeyProvider = {
    kind: "provider",
    subscribe(listener) {
      subscribes += 1;
      listeners.add(listener);
      if (current) listener(current);
      return () => {
        if (listeners.delete(listener)) unsubscribes += 1;
      };
    },
  };
  return {
    provider,
    emit(access: GoogleTilesAccess) {
      current = access;
      for (const listener of [...listeners]) listener(access);
    },
    counts: () => ({ subscribes, unsubscribes, active: listeners.size }),
  };
}

function createProviderHost(options: {
  initialAccess?: GoogleTilesAccess;
  savedBasemap?: string;
  searchParams?: URLSearchParams;
  googleReady?: GlobeRuntimeOptions["mapPorts"]["google"]["ready"];
} = {}) {
  const savedPayload = options.savedBasemap
    ? JSON.stringify({ version: 1, values: { "map.source.basemap": options.savedBasemap } })
    : null;
  const settings = (savedPayload || options.searchParams)
    ? (() => {
        const reg = createSettingsRegistry({
          storage: savedPayload
            ? { getItem: key => (key === SETTINGS_STORAGE_KEY ? savedPayload : null), setItem() {} }
            : null,
          searchParams: options.searchParams ?? null,
        });
        reg.register([
          ...CONTROLS_PARAMETERS, ...MAP_SOURCE_PARAMETERS, ...MAP_DETAIL_PARAMETERS, ...MAP_LOADING_PARAMETERS,
          ...MAP_SELECTION_PARAMETERS, ...MAP_TERRAIN_SELECTION_PARAMETERS, ...MAP_AUTO_PARAMETERS,
          ...RENDERER_PARAMETERS, ...GLOBE_RUNTIME_PARAMETERS, ...SKY_PARAMETERS,
        ]);
        return reg;
      })()
    : (() => {
        const reg = createEngineSettings();
        reg.register(SKY_PARAMETERS.filter(parameter => !reg.has(parameter.id)));
        return reg;
      })();
  const stub = createProviderStub(options.initialAccess);
  const usgs = RASTER_BASE_MAP_SOURCES.find(s => s.id === "usgs-imagery")!;

  const mapConfig = resolveMapRuntimeConfig({
    googleCredential: stub.provider,
    baseMap: usgs,
    preferGoogleTiles: true,
    searchParams: options.searchParams,
    settings,
  });

  const tokens: string[] = [];
  const renderers: MockGoogleTilesRenderer[] = [];
  const rasterImageRequests: string[] = [];
  const rasterCreated = vi.fn(() => ({
    dispose() {},
    getMetrics: () => ({ active: 0, decoding: 0, queued: 0, decodedBytes: 0 }),
    setPaused() {},
    load: () => new Promise<TerrainGrid>(() => {}),
    loadPatch: (_tile: TerrainTile) => new Promise<TerrainGrid>(() => {}),
  }));
  const logErrors: unknown[][] = [];
  const logWarns: unknown[][] = [];

  const host = createGlobeHostFixture(document, defaults => ({
    settings,
    external: undefined,
    googleApiKey: mapConfig.googleApiKey,
    googleCredential: stub.provider,
    preferGoogleTiles: mapConfig.preferGoogleTiles,
    rasterBaseMap: mapConfig.rasterBaseMap,
    observations: { mapDebug: true },
    log: {
      info() {},
      warn(...args: unknown[]) { logWarns.push(args); },
      error(...args: unknown[]) { logErrors.push(args); },
    },
    mapPorts: {
      ...defaults.mapPorts,
      raster: {
        ...defaults.mapPorts.raster,
        attachTerrainLighting: () => ({} as never),
        createTerrainLoader: rasterCreated,
        imageryPorts: {
          device: testAtlasDevice(defaults.scene),
          capabilities: { backend: "webgl2", maxTextureSize: 8192, explicitGradients: true },
          createAbortController: () => new AbortController(),
          loader: {
            load: async (url, expected) => {
              rasterImageRequests.push(url);
              const pages = (expected.width / 256) * (expected.height / 256);
              return { width: expected.width, height: expected.height, compressedBytes: 1, pages: Array.from({ length: pages }, () => [new Uint8Array(4)]) };
            },
          },
        },
      },
      google: {
        ...defaults.mapPorts.google,
        ready: options.googleReady,
        origin: () => "http://100.93.204.5:8080",
        log: {
          info() {},
          error(...args: unknown[]) { logErrors.push(args); },
        },
        createTilesRenderer(_rootUrl, scene) {
          const renderer = new MockGoogleTilesRenderer(scene);
          renderers.push(renderer);
          return renderer as unknown as ReturnType<GlobeRuntimeOptions["mapPorts"]["google"]["createTilesRenderer"]>;
        },
        createAuthPlugin({ apiToken }) {
          tokens.push(apiToken);
          return {
            fetchData: async () => new Response(JSON.stringify({ root: {} }), { status: 200 }),
          } as unknown as ReturnType<GlobeRuntimeOptions["mapPorts"]["google"]["createAuthPlugin"]>;
        },
      },
    },
  }));

  const flushTimers = () => {
    for (const [id, fn] of [...host.timers.entries()]) {
      host.timers.delete(id);
      fn();
    }
  };

  return { ...host, settings, stub, mapConfig, tokens, renderers, rasterImageRequests, rasterCreated, logErrors, logWarns, flushTimers };
}

describe("authenticated GoogleTilesKeyProvider runtime lifecycle", () => {
  it("uses only the plain globe while the Google module loads, without initializing raster imagery or terrain", async () => {
    let arrive!: () => void;
    const code = new Promise<void>(resolve => { arrive = resolve; });
    const h = createProviderHost({ initialAccess: { status: "pending" }, googleReady: vi.fn().mockReturnValueOnce(code).mockReturnValue(null) });
    try {
      h.stub.emit({ status: "ready", apiKey: "fixture" });
      expect(h.runtime.status).toMatchObject({ mode: "fallback", message: "Loading Google 3D Tiles." });
      expect(h.rasterCreated).not.toHaveBeenCalled();
      expect(h.renderers).toHaveLength(0);
      arrive();
      await code;
      expect(h.runtime.status.mode).toBe("google-tiles");
      expect(h.renderers).toHaveLength(1);
      expect(h.rasterCreated).not.toHaveBeenCalled();
      expect(h.rasterImageRequests).toEqual([]);
    } finally { h.disposeHost(); }
  });

  it("recovers once from a late module after starting raster coverage for a stalled download", async () => {
    let arrive!: () => void;
    const code = new Promise<void>(resolve => { arrive = resolve; });
    const h = createProviderHost({
      initialAccess: { status: "ready", apiKey: "fixture" },
      googleReady: vi.fn().mockReturnValueOnce(code).mockReturnValue(null),
    });
    try {
      expect(h.rasterCreated).not.toHaveBeenCalled();
      h.flushTimers();
      expect(h.rasterCreated).toHaveBeenCalledOnce();
      expect(h.runtime.status.mode).toBe("raster-basemap");
      arrive();
      await code;
      h.stub.emit({ status: "ready", apiKey: "fixture" });
      expect(h.runtime.status).toMatchObject({ mode: "google-tiles", lastError: null });
      expect(h.renderers).toHaveLength(1);
    } finally { h.disposeHost(); }
  });

  it("keeps manual raster selection when a stalled Google module finishes", async () => {
    let arrive!: () => void;
    const code = new Promise<void>(resolve => { arrive = resolve; });
    const h = createProviderHost({
      initialAccess: { status: "ready", apiKey: "fixture" },
      googleReady: vi.fn().mockReturnValueOnce(code).mockReturnValue(null),
    });
    try {
      expect(h.runtime.status.mode).toBe("fallback");
      h.flushTimers();
      expect(h.runtime.status.mode).toBe("raster-basemap");
      expect(h.runtime.status.lastError).toContain("renderer");
      h.settings.set("map.source.basemap", "usgs-imagery");
      arrive();
      await code;
      expect(h.runtime.status.mode).toBe("raster-basemap");
      expect(h.renderers).toHaveLength(0);
    } finally { h.disposeHost(); }
  });

  it("shows one raster fallback on a rejected module and waits for an explicit retry", async () => {
    const code = Promise.reject(new Error("Import failed at https://example.invalid/chunk?session=secret"));
    const ready = vi.fn().mockReturnValueOnce(code).mockReturnValue(null);
    const h = createProviderHost({
      initialAccess: { status: "ready", apiKey: "fixture" },
      googleReady: ready,
    });
    try {
      await code.catch(() => {});
      expect(h.runtime.status.mode).toBe("raster-basemap");
      expect(h.runtime.status.lastError).toContain("could not be loaded");
      expect(h.runtime.status.lastError).not.toContain("secret");
      h.stub.emit({ status: "ready", apiKey: "fixture" });
      h.flushTimers();
      expect(ready).toHaveBeenCalledOnce();
      expect(h.rasterCreated).toHaveBeenCalledOnce();
      expect(h.renderers).toHaveLength(0);
      h.stub.emit({ status: "pending" });
      h.stub.emit({ status: "ready", apiKey: "fixture" });
      expect(h.renderers).toHaveLength(1);
    } finally { h.disposeHost(); }
  });

  it("defaults to Google when authenticated immediately with zero raster downloads", () => {
    const h = createProviderHost({ initialAccess: { status: "ready", apiKey: "AIzaImmediateKey" } });
    try {
      expect(h.mapConfig.preferGoogleTiles).toBe(true);
      expect(h.mapConfig.googleApiKey).toBeNull();
      expect(h.runtime.status).toMatchObject({
        mode: "google-tiles",
        googleApiKeyProvided: true,
        lastError: null,
      });
      expect(h.tokens).toEqual(["AIzaImmediateKey"]);
      expect(h.rasterImageRequests).toEqual([]);
      expect(h.stub.counts()).toEqual({ subscribes: 1, unsubscribes: 0, active: 1 });
    } finally {
      h.disposeHost();
    }
    expect(h.stub.counts().active).toBe(0);
  });

  it("waits briefly for delayed auth within grace without starting USGS, then opens Google", () => {
    const h = createProviderHost({ initialAccess: { status: "pending" } });
    try {
      expect(h.runtime.status).toMatchObject({
        mode: "fallback",
        googleApiKeyProvided: false,
        lastError: null,
      });
      expect(h.tokens).toEqual([]);
      expect(h.rasterImageRequests).toEqual([]);

      // Auth finishes before the grace timer fires -> Google starts directly with zero raster work.
      h.stub.emit({ status: "ready", apiKey: "AIzaFastDelayedKey" });
      expect(h.runtime.status).toMatchObject({
        mode: "google-tiles",
        googleApiKeyProvided: true,
        lastError: null,
      });
      expect(h.tokens).toEqual(["AIzaFastDelayedKey"]);
      expect(h.rasterImageRequests).toEqual([]);

      // Duplicate ready with the same key does not restart or double downloads.
      h.stub.emit({ status: "ready", apiKey: "AIzaFastDelayedKey" });
      expect(h.tokens).toEqual(["AIzaFastDelayedKey"]);
      expect(h.renderers).toHaveLength(1);
    } finally {
      h.disposeHost();
    }
  });

  it("shows USGS calmly when auth takes longer than grace, then recovers to Google while preserving camera", () => {
    const h = createProviderHost({ initialAccess: { status: "pending" } });
    try {
      h.runtime.setViewState({ latDeg: 44.98, lonDeg: -93.26, zoomMeters: 4500, headingDeg: 25, pitchDeg: 35 });
      const beforeView = h.runtime.getViewState();

      // Grace timer expires while still pending -> USGS Imagery activates with no error warning.
      h.flushTimers();
      expect(h.runtime.status).toMatchObject({
        mode: "raster-basemap",
        lastError: null,
      });
      expect(h.runtime.status.rasterBaseMap?.id).toBe("usgs-imagery");

      // Auth finally finishes -> upgrades seamlessly to Google without page reload and keeps camera.
      h.stub.emit({ status: "ready", apiKey: "AIzaSlowDelayedKey" });
      expect(h.runtime.status).toMatchObject({
        mode: "google-tiles",
        googleApiKeyProvided: true,
        lastError: null,
      });
      expect(h.tokens).toEqual(["AIzaSlowDelayedKey"]);
      const afterView = h.runtime.getViewState();
      expect(afterView?.latDeg).toBeCloseTo(beforeView!.latDeg, 4);
      expect(afterView?.lonDeg).toBeCloseTo(beforeView!.lonDeg, 4);
      expect(afterView?.zoomMeters).toBeCloseTo(beforeView!.zoomMeters, 1);
    } finally {
      h.disposeHost();
    }
  });

  it.each([
    ["auth", "Sign in to use Google 3D Tiles."],
    ["denied", "This account does not have access to Google 3D Tiles."],
    ["missing", "Google 3D Tiles are not configured for this environment."],
    ["timeout", "Timed out checking Google 3D Tiles access."],
    ["network", "Could not reach the server to check Google 3D Tiles access."],
    ["service", "Map credential service failed while checking Google 3D Tiles access."],
  ] as const)("falls back reliably to USGS with a distinct message for provider %s failure and recovers on auth", (failure, expectedMessage) => {
    const h = createProviderHost({ initialAccess: { status: failure } });
    try {
      expect(h.runtime.status).toMatchObject({
        mode: "raster-basemap",
        googleApiKeyProvided: false,
        lastError: expectedMessage,
      });
      expect(h.runtime.status.rasterBaseMap?.id).toBe("usgs-imagery");
      expect(h.tokens).toEqual([]);

      // Later recovery after auth / retry transitions directly to Google.
      h.stub.emit({ status: "pending" });
      h.stub.emit({ status: "ready", apiKey: "AIzaRecoveredKey" });
      expect(h.runtime.status).toMatchObject({
        mode: "google-tiles",
        googleApiKeyProvided: true,
        lastError: null,
      });
      expect(h.tokens).toEqual(["AIzaRecoveredKey"]);
    } finally {
      h.disposeHost();
    }
  });

  it("skips Google lookup entirely for a saved or URL raster preference and never overrides explicit USGS choice", () => {
    const saved = createProviderHost({ savedBasemap: "usgs-imagery", initialAccess: { status: "ready", apiKey: "AIzaUnused" } });
    try {
      expect(saved.mapConfig.preferGoogleTiles).toBe(false);
      expect(saved.runtime.status).toMatchObject({ mode: "raster-basemap", lastError: null });
      expect(saved.stub.counts().subscribes).toBe(0);
      expect(saved.tokens).toEqual([]);
      // Auth events arriving later do nothing while user chose USGS.
      saved.stub.emit({ status: "ready", apiKey: "AIzaStillUnused" });
      expect(saved.runtime.status.mode).toBe("raster-basemap");
      expect(saved.tokens).toEqual([]);
    } finally {
      saved.disposeHost();
    }

    // URL preference (?set.map.source.basemap=usgs-imagery) also skips Google lookup.
    const urlChosen = createProviderHost({
      searchParams: new URLSearchParams("set.map.source.basemap=usgs-imagery"),
      initialAccess: { status: "ready", apiKey: "AIzaUrlUnused" },
    });
    try {
      expect(urlChosen.mapConfig.preferGoogleTiles).toBe(false);
      expect(urlChosen.runtime.status).toMatchObject({ mode: "raster-basemap", lastError: null });
      expect(urlChosen.stub.counts().subscribes).toBe(0);
      expect(urlChosen.tokens).toEqual([]);
    } finally {
      urlChosen.disposeHost();
    }

    // If Google failed back to USGS and the user explicitly chooses USGS, unsubscribe and clear warning.
    const chosen = createProviderHost({ initialAccess: { status: "auth" } });
    try {
      expect(chosen.runtime.status).toMatchObject({ mode: "raster-basemap", lastError: "Sign in to use Google 3D Tiles." });
      chosen.settings.set("map.source.basemap", "usgs-imagery");
      expect(chosen.stub.counts().active).toBe(0);
      expect(chosen.runtime.status).toMatchObject({ mode: "raster-basemap", lastError: null });

      // Subsequent auth ready MUST NOT override the user's explicit USGS choice.
      chosen.stub.emit({ status: "ready", apiKey: "AIzaMustNotHijack" });
      expect(chosen.runtime.status.mode).toBe("raster-basemap");
      expect(chosen.tokens).toEqual([]);
    } finally {
      chosen.disposeHost();
    }
  });

  it("ignores any leftover saved map.source.googleKey when host owns provider credentials", () => {
    const h = createProviderHost({ initialAccess: { status: "auth" } });
    try {
      h.settings.set("map.source.googleKey", "AIzaStaleLocalStorageKey");
      expect(h.runtime.status.mode).toBe("raster-basemap");
      expect(h.tokens).toEqual([]);
    } finally {
      h.disposeHost();
    }
  });

  it("retires Google tiles cleanly on sign-out and prevents endless retry loops on a failing Google key", () => {
    const h = createProviderHost({ initialAccess: { status: "ready", apiKey: "AIzaBadOriginsKey" } });
    try {
      expect(h.runtime.status.mode).toBe("google-tiles");
      expect(h.tokens).toEqual(["AIzaBadOriginsKey"]);

      // Simulate a Google 403 load-error before any tile becomes visible -> falls back to USGS with redacted error.
      h.renderers[0].emit("load-error", {
        error: new Error("HTTP 403. Access denied."),
        url: "https://tile.googleapis.com/v1/3dtiles/root.json?key=AIzaBadOriginsKey&session=secret-session",
      });
      expect(h.runtime.status.mode).toBe("raster-basemap");
      expect(h.runtime.status.lastError).toContain("Google 3D Tiles root.");
      expect(h.runtime.status.lastError).toContain("HTTP shared address");
      expect(h.runtime.status.lastError).not.toContain("AIzaBadOriginsKey");
      expect(h.runtime.status.lastError).not.toContain("secret-session");
      expect(h.runtime.status.lastError).not.toContain("tile.googleapis.com");
      expect(JSON.stringify(h.logErrors)).not.toContain("AIzaBadOriginsKey");
      expect(JSON.stringify(h.logErrors)).not.toContain("tile.googleapis.com");

      // Re-emitting the SAME failed key does NOT cause a retry loop.
      h.stub.emit({ status: "ready", apiKey: "AIzaBadOriginsKey" });
      expect(h.tokens).toEqual(["AIzaBadOriginsKey"]);
      expect(h.runtime.status.mode).toBe("raster-basemap");

      // Explicit retry (provider emits pending -> ready) OR user selecting Google retries once.
      h.stub.emit({ status: "pending" });
      h.stub.emit({ status: "ready", apiKey: "AIzaGoodKey" });
      expect(h.runtime.status.mode).toBe("google-tiles");
      expect(h.tokens).toEqual(["AIzaBadOriginsKey", "AIzaGoodKey"]);

      // Sign-out retires Google cleanly and switches to USGS.
      h.stub.emit({ status: "auth" });
      expect(h.runtime.status).toMatchObject({ mode: "raster-basemap", googleApiKeyProvided: false });
      expect(h.renderers[1].group.isDisposed()).toBe(true);
    } finally {
      h.disposeHost();
    }
  });

  it("triggers stage-aware watchdog fallback without hardcoding localhost", () => {
    const h = createProviderHost({ initialAccess: { status: "ready", apiKey: "AIzaWatchdogKey" } });
    try {
      expect(h.runtime.status.mode).toBe("google-tiles");
      // Fire watchdog before any tile becomes visible.
      h.flushTimers();
      expect(h.runtime.status.mode).toBe("raster-basemap");
      expect(h.runtime.status.lastError).toContain("this page's origin");
      expect(h.runtime.status.lastError).not.toContain("localhost");
    } finally {
      h.disposeHost();
    }
  });

  it("hides session-bearing tile URIs from tile.content.uri before renderer console logging while restoring them for transport", () => {
    const engine = createProviderHost({ initialAccess: { status: "auth" } });
    try {
      const mockTiles = new MockGoogleTilesRenderer(engine.scene);
      const plugin: {
        fetchData: (uri: string, init: RequestInit) => Promise<Response>;
        preprocessNode?: (tile: { content?: { uri: string } }, dir: string, parent: unknown) => void;
        preprocessURL?: (url: string, tile: unknown) => string;
      } = {
        fetchData: vi.fn(async () => new Response("{}", { status: 200 })),
      };
      const rt = createGoogleTilesRuntime({
        settings: engine.settings,
        scene: engine.scene,
        apiKey: "AIzaSecretKey",
        createTilesRenderer: () => mockTiles as never,
        createAuthPlugin: () => plugin as never,
        createAbortController: () => new AbortController(),
        combineSignals: signals => AbortSignal.any([...signals]),
        whenMeshesReady: async () => {},
        lighting: { followTerrainLight: () => false },
        responseRealm: { Response, TransformStream },
        recordMapRequest() {},
        resourceTiming: () => null,
        online: () => true,
        origin: () => "http://mlt-1.taildb66ab.ts.net:8080",
        log: { info() {}, error() {} },
      });
      try {
        const tile = {
          content: { uri: "/v1/3dtiles/datasets/CgA/files/tile42.glb?session=super-secret-session" },
        };
        plugin.preprocessNode?.(tile, "https://tile.googleapis.com/v1/3dtiles", null);
        // Public tile.content.uri (which TilesRendererBase logs on failure) is redacted.
        expect(tile.content.uri).toBe("model.glb");
        expect(tile.content.uri).not.toContain("super-secret-session");
        // preprocessURL restores the exact full URL for actual transport.
        const restored = plugin.preprocessURL?.("https://tile.googleapis.com/v1/3dtiles/model.glb", tile);
        expect(restored).toBe("https://tile.googleapis.com/v1/3dtiles/datasets/CgA/files/tile42.glb?session=super-secret-session");
      } finally {
        rt.dispose();
      }
    } finally {
      engine.disposeHost();
    }
  });

  it("wires 3d-tiles-renderer needs-update into requestWork without self-waking inside update() and cleans up on dispose", () => {
    const engine = createGlobeHostFixture(document);
    try {
      const mockTiles = new MockGoogleTilesRenderer(engine.scene);
      const plugin = {
        name: "TEST_AUTH",
        fetchData: vi.fn(async () => new Response("{}", { status: 200 })),
      };
      const requestWork = vi.fn();
      const requestRender = vi.fn();
      const rt = createGoogleTilesRuntime({
        settings: engine.settings,
        scene: engine.scene,
        apiKey: "AIzaSecretKey",
        createTilesRenderer: () => mockTiles as never,
        createAuthPlugin: () => plugin as never,
        createAbortController: () => new AbortController(),
        combineSignals: signals => AbortSignal.any([...signals]),
        whenMeshesReady: async () => {},
        lighting: { followTerrainLight: () => false },
        responseRealm: { Response, TransformStream },
        recordMapRequest() {},
        resourceTiming: () => null,
        online: () => true,
        origin: () => "http://mlt-1.taildb66ab.ts.net:8080",
        requestWork,
        requestRender,
        log: { info() {}, error() {} },
      });
      // Asynchronous needs-update outside tiles.update() wakes the work lane (not requestRender).
      mockTiles.emit("needs-update");
      expect(requestWork).toHaveBeenCalledTimes(1);
      expect(requestRender).not.toHaveBeenCalled();

      // Synchronous needs-update emitted inside tiles.update() must not self-wake unconditionally.
      mockTiles.update = () => { mockTiles.emit("needs-update"); };
      rt.update();
      expect(requestWork).toHaveBeenCalledTimes(1);

      // Suspended runtime ignores async needs-update, then wakes once on resume.
      rt.setSuspended(true);
      mockTiles.emit("needs-update");
      expect(requestWork).toHaveBeenCalledTimes(1);
      rt.setSuspended(false);
      expect(requestWork).toHaveBeenCalledTimes(2);

      // Disposed runtime ignores events and removes listeners.
      rt.dispose();
      mockTiles.emit("needs-update");
      expect(requestWork).toHaveBeenCalledTimes(2);
    } finally {
      engine.disposeHost();
    }
  });
});
