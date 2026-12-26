// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { NullEngine, PBRMaterial, Scene, ShaderLanguage, StandardMaterial } from "@babylonjs/core";
import { createSettingsRegistry } from "@g-ai/tabs-ui/settings";
import {
  appendHostSections,
  checkChoice,
  createChoiceGroup,
  createChoiceNote,
  createHelpTooltip,
  createIconButton,
  createParameterSection,
  createSectionsElement,
  createTrack,
} from "@g-ai/tabs-ui/browser";
import { createRasterOverlayCache, HydroOverlayMaterialPlugin } from "../src/babylon/imagery/hydroOverlayPlugin.js";
import { TerrainHillshadeMaterialPlugin } from "../src/babylon/imagery/terrainHillshadePlugin.js";
import {
  attachWorldRasterOverlayPlugin,
  computeWorldOverlayWindow,
  setWorldRasterOverlayState,
} from "../src/babylon/imagery/worldRasterOverlayPlugin.js";
import { RASTER_BASE_MAP_SOURCES } from "../src/map/rasterBaseMaps.js";
import {
  isTileInRasterOverlayRange,
  RASTER_OVERLAY_BY_SETTING_ID,
  RASTER_OVERLAY_PROVIDERS,
  RASTER_OVERLAY_SOURCES,
  rasterOverlayTileUrl,
  resolveRasterOverlayTile,
} from "../src/map/rasterOverlays.js";
import { createLayersPanel } from "../src/map/layersPanel.js";
import { createMapSourcePanel } from "../src/map/mapSourcePanel.js";
import { buildSentinelSpec, descriptorForRasterBaseMap, descriptorForVectorProvider } from "../src/map/sourceRetirement.js";
import { MAP_SOURCE_PARAMETERS } from "../src/settings/catalogue/map.js";
import { LAYERS_TAB, VECTOR_OVERLAY_PARAMETERS } from "../src/settings/catalogue/vector.js";
import { imagerySourceSupport } from "../src/terrain/imagery/imagerySources.js";
import { VECTOR_PROVIDER_ID } from "../src/vector/flags.js";
import { parseTileJson, resolveVectorProvider, VECTOR_PROVIDERS } from "../src/vector/tilejson.js";
import { createMapDetailController } from "../fixtures/composition/mapPanelHost.js";

afterEach(() => document.body.replaceChildren());

describe("Free basemap catalog integrity", () => {
  it("validates every basemap descriptor for atlas compatibility, root zoom ceiling, and retirement sentinels", () => {
    const ids = new Set<string>();
    expect(RASTER_BASE_MAP_SOURCES.length).toBeGreaterThanOrEqual(25);

    for (const source of RASTER_BASE_MAP_SOURCES) {
      expect(ids.has(source.id)).toBe(false);
      ids.add(source.id);

      expect(source.urlTemplate).toContain("{z}");
      expect(source.urlTemplate).toContain("{x}");
      expect(source.urlTemplate).toContain("{y}");
      expect(source.attribution.length).toBeGreaterThan(0);
      expect(source.attributionUrl).toMatch(/^https:\/\//);

      // Atlas rootLevel is 2 (4x4 = 16 root pages). minZoom must stay <= 2 so root coverage never explodes.
      expect(source.minZoom ?? 0).toBeLessThanOrEqual(2);
      expect(source.maxZoom ?? 18).toBeGreaterThanOrEqual(source.minZoom ?? 0);

      // Every basemap must pass imagerySourceSupport with zero descriptor problems.
      const support = imagerySourceSupport(source);
      expect(support.problems).toEqual([]);
      expect(support.capabilities).not.toBeNull();

      // Retirement sentinel derivation must succeed cleanly for every source.
      const sentinel = buildSentinelSpec(descriptorForRasterBaseMap(source));
      expect(sentinel.url).toMatch(/^https:\/\//);
      expect(sentinel.url).not.toContain("{z}");
      expect(sentinel.url).not.toContain("{x}");
      expect(sentinel.url).not.toContain("{y}");
    }
  });

  it("includes OpenFreeMap, VersaTiles, and OpenStreetMap US as keyless vector providers", () => {
    expect(Object.keys(VECTOR_PROVIDERS)).toEqual(expect.arrayContaining(["openfreemap", "versatiles", "osmus"]));
    for (const provider of Object.values(VECTOR_PROVIDERS)) {
      expect(["openmaptiles", "shortbread"]).toContain(provider.schema);
      expect(provider.tileJsonUrl).toMatch(/^https:\/\//);
      expect(provider.attributionUrl).toMatch(/^https:\/\//);
      expect(resolveVectorProvider(provider.id)).toBe(provider);
      const sentinel = buildSentinelSpec(descriptorForVectorProvider(provider));
      expect(sentinel.protocol).toBe("tilejson");
      expect(sentinel.url).toBe(provider.tileJsonUrl);
    }
  });

  it("resolves path-relative TileJSON templates (e.g. VersaTiles) against the TileJSON URL", () => {
    const parsed = parseTileJson(
      { tiles: ["/tiles/osm-vector/{z}/{x}/{y}"], minzoom: 0, maxzoom: 14 },
      "https://tiles.versatiles.org/tiles/osm/tiles.json",
    );
    expect(parsed).not.toBeNull();
    expect(parsed!.template).toBe("https://tiles.versatiles.org/tiles/osm-vector/{z}/{x}/{y}");
  });
});

describe("Free raster overlays catalog, shader plugin & visibility-pinned cache", () => {
  it("registers every raster overlay cleanly under the Layers tab with default off", () => {
    const paramById = new Map(VECTOR_OVERLAY_PARAMETERS.map(spec => [spec.id, spec]));
    const ids = new Set<string>();

    expect(RASTER_OVERLAY_PROVIDERS.length).toBeGreaterThanOrEqual(6);
    expect(RASTER_OVERLAY_SOURCES.length).toBeGreaterThanOrEqual(16);
    // USGS NHD Hydrography is a basemap, not a Layers overlay.
    expect(RASTER_BASE_MAP_SOURCES.some(s => s.id === "usgs-hydro")).toBe(true);
    expect(RASTER_OVERLAY_SOURCES.some(s => s.id === "usgs-hydro")).toBe(false);

    for (const overlay of RASTER_OVERLAY_SOURCES) {
      expect(ids.has(overlay.id)).toBe(false);
      ids.add(overlay.id);
      expect(RASTER_OVERLAY_BY_SETTING_ID.get(overlay.settingId)).toBe(overlay);

      const param = paramById.get(overlay.settingId);
      expect(param).toBeDefined();
      expect(param!.kind).toBe("boolean");
      expect(param!.default).toBe(false);
      expect(param!.home.tab).toBe(LAYERS_TAB);
      expect(param!.home.section).toBe(overlay.providerId);

      const url = rasterOverlayTileUrl(overlay, { z: 10, x: 536, y: 360 });
      expect(url).toMatch(/^https:\/\//);
      expect(url).not.toContain("{z}");
    }
  });

  it("enforces minZoom, maxZoom sub-rects, and geographic bounds on overlays", () => {
    const faaVfr = RASTER_OVERLAY_BY_SETTING_ID.get("map.overlay.faaVfrSectional")!;
    const seaMap = RASTER_OVERLAY_BY_SETTING_ID.get("map.overlay.openSeaMap")!;
    const hiking = RASTER_OVERLAY_BY_SETTING_ID.get("map.overlay.waymarkedHiking")!;

    // FAA VFR starts at z8 and covers US bounds only.
    expect(isTileInRasterOverlayRange(faaVfr, { z: 7, x: 30, y: 46 })).toBe(false);
    expect(isTileInRasterOverlayRange(faaVfr, { z: 8, x: 61, y: 92 })).toBe(true); // Minneapolis
    expect(isTileInRasterOverlayRange(faaVfr, { z: 8, x: 134, y: 90 })).toBe(false); // Switzerland

    // Deep zoom clamps to maxZoom=12 with exact sub-rect.
    const clamped = resolveRasterOverlayTile(faaVfr, { z: 14, x: 4001, y: 6002 });
    expect(clamped.tile).toEqual({ z: 12, x: 1000, y: 1500 });
    expect(clamped.uOffset).toBeCloseTo(0.25, 6);
    expect(clamped.vOffset).toBeCloseTo(0.5, 6);
    expect(clamped.uvScale).toBeCloseTo(0.25, 6);

    // OpenSeaMap renders over ocean; Waymarked Trails skips pure open-ocean tiles.
    expect(seaMap.overOcean).toBe(true);
    expect(hiking.overOcean).toBe(false);
    expect(isTileInRasterOverlayRange(hiking, { z: 10, x: 536, y: 360 })).toBe(true);
  });

  it("guards vertex uv declarations against IMAGERY_ATLAS redefinition in both GLSL and WGSL", () => {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    const mat = new StandardMaterial("hydro-shader-test", scene);
    const plugin = new HydroOverlayMaterialPlugin(mat);

    const glslVert = plugin.getCustomCode("vertex", ShaderLanguage.GLSL);
    const wgslVert = plugin.getCustomCode("vertex", ShaderLanguage.WGSL);
    expect(glslVert?.CUSTOM_VERTEX_DEFINITIONS).toContain("!defined(UV1) && !defined(IMAGERY_ATLAS)");
    expect(wgslVert?.CUSTOM_VERTEX_DEFINITIONS).toContain("!defined(UV1) && !defined(IMAGERY_ATLAS)");

    const attrs: string[] = [];
    const fakeMesh = { isVerticesDataPresent: (kind: string) => kind === "uv" } as never;
    plugin.getAttributes(attrs, scene, fakeMesh);
    expect(attrs).toEqual([]);
    plugin.setHydroTexture({} as never);
    plugin.getAttributes(attrs, scene, fakeMesh);
    expect(attrs).toEqual(["uv"]);

    scene.dispose();
    engine.dispose();
  });

  it("caps concurrent fetches, spreads uploads across frames, and never evicts visible overlay textures", () => {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    const createdImages: Array<{ src: string; naturalWidth: number; naturalHeight: number; onload?: () => void }> = [];
    const origImage = globalThis.Image;
    const drawImageCalls: unknown[][] = [];
    const getCtxSpy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ({
      save: () => {},
      restore: () => {},
      clearRect: () => {},
      drawImage: (...args: unknown[]) => { drawImageCalls.push(args); },
      globalAlpha: 1,
    }) as unknown as CanvasRenderingContext2D);
    class FakeImage {
      crossOrigin = "";
      naturalWidth = 256;
      naturalHeight = 256;
      onload?: () => void;
      onerror?: () => void;
      private _src = "";
      get src() { return this._src; }
      set src(v: string) {
        this._src = v;
        createdImages.push(this);
      }
    }
    globalThis.Image = FakeImage as unknown as typeof Image;

    try {
      const hiking = RASTER_OVERLAY_BY_SETTING_ID.get("map.overlay.waymarkedHiking")!;
      const cycling = RASTER_OVERLAY_BY_SETTING_ID.get("map.overlay.waymarkedCycling")!;
      const onReady = vi.fn();

      // Deliberately small limits (maxImages=4, maxComposites=2) with 10 visible tiles x 2 overlays = 20 images!
      const cache = createRasterOverlayCache(scene, onReady, 4, 2, 3, 2);
      const targets = Array.from({ length: 10 }, (_, i) => {
        const mat = new StandardMaterial(`tile-${i}`, scene);
        return {
          tile: { z: 11, x: 490 + i, y: 735 },
          plugin: new HydroOverlayMaterialPlugin(mat),
          isSea: false,
        };
      });

      cache.syncVisible(targets, [hiking, cycling]);
      // Concurrent downloads must be capped at maxConcurrentFetches=3 (not 20!).
      expect(createdImages.length).toBe(3);

      // Drain all 20 image loads cleanly without thrashing.
      let idx = 0;
      while (idx < createdImages.length) {
        createdImages[idx++]!.onload?.();
      }
      expect(createdImages.length).toBe(20);

      // Each frame uploads at most maxUploadsPerFrame=2 composites; after 5 passes all 10 tiles are bound.
      let passes = 0;
      let more = true;
      while (more && passes < 10) {
        more = cache.syncVisible(targets, [hiking, cycling]);
        passes++;
      }
      expect(passes).toBe(5);
      expect(drawImageCalls.length).toBe(20); // 10 tiles x 2 overlays, uploaded once each with zero thrashing
      const boundCount = targets.filter(t => t.plugin.getHydroTexture() !== null).length;
      expect(boundCount).toBe(10);

      // Steady-state re-sync does zero re-evictions and keeps all 10 visible textures bound.
      expect(cache.syncVisible(targets, [hiking, cycling])).toBe(false);
      expect(targets.every(t => t.plugin.getHydroTexture() !== null)).toBe(true);
      expect(createdImages.length).toBe(20);

      cache.clear(targets.map(t => t.plugin));
      expect(targets.every(t => t.plugin.getHydroTexture() === null)).toBe(true);
      cache.dispose();
    } finally {
      globalThis.Image = origImage;
      getCtxSpy.mockRestore();
      scene.dispose();
      engine.dispose();
    }
  });
});

describe("Basemap & Layers UI with expanded free providers", () => {
  it("groups regional basemaps into a collapsible disclosure that auto-opens when active", () => {
    const settings = createSettingsRegistry({ storage: null });
    settings.register(MAP_SOURCE_PARAMETERS);
    const detail = createMapDetailController({ storage: null });
    const onMapSourceChange = vi.fn();

    const panel = createMapSourcePanel({
      document,
      InputElement: HTMLInputElement,
      settings,
      refresh: { subscribe: () => () => {} },
      panelStorage: null,
      ui: {
        appendHostSections,
        checkChoice,
        createChoiceGroup,
        createChoiceNote,
        createHelpTooltip,
        createIconButton,
        createParameterSection,
        createSectionsElement,
      },
      cache: {
        inspect: async () => ({ available: true, entries: [], bytes: 0, maxBytes: 100, hits: 0, browserRequests: [] }),
        clear: async () => {},
        nowMs: () => 0,
        refreshIntervalMs: () => 2000,
        rowLimit: () => 40,
      },
      detail,
      detailPanel: { createTrack, idSuffix: () => "1" },
      rasterSources: RASTER_BASE_MAP_SOURCES,
      onMapSourceChange,
    });
    document.body.append(panel.element);

    const disclosure = panel.element.querySelector<HTMLDetailsElement>(".foss-earth-regional-basemaps")!;
    expect(disclosure).not.toBeNull();
    expect(disclosure.open).toBe(false);

    // Clicking a regional basemap fires onMapSourceChange with its id.
    const swissRadio = disclosure.querySelector<HTMLInputElement>('input[value="swisstopo-swissimage"]')!;
    expect(swissRadio).not.toBeNull();
    swissRadio.click();
    expect(onMapSourceChange).toHaveBeenCalledWith("swisstopo-swissimage");

    // Updating status to an active regional basemap auto-opens the disclosure and checks its radio.
    const swiss = RASTER_BASE_MAP_SOURCES.find(s => s.id === "swisstopo-swissimage")!;
    panel.update({ mode: "raster-basemap", rasterBaseMap: swiss, terrainSource: null });
    expect(disclosure.open).toBe(true);
    expect(swissRadio.checked).toBe(true);

    panel.destroy();
  });

  it("renders all free overlay providers and OSM US host in the Layers provider tree", () => {
    const settings = createSettingsRegistry({ storage: null });
    settings.register([...MAP_SOURCE_PARAMETERS, ...VECTOR_OVERLAY_PARAMETERS]);

    const panel = createLayersPanel({ document, settings });
    document.body.append(panel.element);

    // Every raster overlay provider group appears as a tree provider card.
    for (const group of RASTER_OVERLAY_PROVIDERS) {
      expect(panel.element.querySelector(`[data-provider-id="${group.id}"]`)).not.toBeNull();
    }

    // Master provider checkbox toggles all Waymarked Trails layers at once.
    const waymarkedMaster = panel.element.querySelector<HTMLInputElement>(
      '[data-provider-id="waymarked"] > .foss-earth-layer-provider__header input[type="checkbox"]',
    )!;
    waymarkedMaster.click();
    expect(settings.get("map.overlay.waymarkedHiking")).toBe(true);
    expect(settings.get("map.overlay.waymarkedCycling")).toBe(true);
    expect(settings.get("map.overlay.waymarkedMtb")).toBe(true);

    // Switching vector host to OpenStreetMap US updates the OpenMapTiles card heading.
    settings.set(VECTOR_PROVIDER_ID, "osmus");
    const vecTitle = panel.element.querySelector<HTMLElement>(
      '[data-provider-id="openmaptiles"] .foss-earth-layer-provider__title',
    )!;
    expect(vecTitle.textContent).toBe("OpenStreetMap US");

    // Clicking Off preset turns off every raster overlay too.
    panel.element.querySelector<HTMLButtonElement>('button[data-preset-id="off"]')!.click();
    expect(settings.get("map.overlay.waymarkedHiking")).toBe(false);
    expect(settings.get("map.overlay.waymarkedCycling")).toBe(false);

    panel.destroy();
  });
});

describe("Google 3D Tiles world-space raster overlay & hillshade plugins", () => {
  it("generates valid GLSL and WGSL shader hooks for PBRBaseMaterial (Google 3D Tiles) and StandardMaterial", () => {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    try {
      const pbr = new PBRMaterial("google-tile-pbr", scene);
      const std = new StandardMaterial("raster-tile-std", scene);
      const pbrOverlay = attachWorldRasterOverlayPlugin(pbr)!;
      const stdOverlay = attachWorldRasterOverlayPlugin(std)!;
      expect(pbrOverlay).not.toBeNull();
      expect(stdOverlay).not.toBeNull();

      // PBRBaseMaterial injects linear surfaceAlbedo blend in CUSTOM_FRAGMENT_BEFORE_LIGHTS
      // and uses textureSampleLevel in WGSL so non-uniform control flow is valid on WebGPU.
      const pbrGlsl = pbrOverlay.getCustomCode("fragment", ShaderLanguage.GLSL);
      const pbrWgsl = pbrOverlay.getCustomCode("fragment", ShaderLanguage.WGSL);
      expect(pbrGlsl?.CUSTOM_FRAGMENT_BEFORE_LIGHTS).toContain("surfaceAlbedo = mix(");
      expect(pbrWgsl?.CUSTOM_FRAGMENT_BEFORE_LIGHTS).toContain("surfaceAlbedo = mix(");
      expect(pbrWgsl?.CUSTOM_FRAGMENT_DEFINITIONS).toContain("textureSampleLevel(worldOverlayTexture");
      expect(pbrWgsl?.CUSTOM_FRAGMENT_DEFINITIONS).not.toContain("textureSample(");

      // StandardMaterial injects display-encoded baseColor blend in CUSTOM_FRAGMENT_UPDATE_DIFFUSE.
      const stdGlsl = stdOverlay.getCustomCode("fragment", ShaderLanguage.GLSL);
      expect(stdGlsl?.CUSTOM_FRAGMENT_UPDATE_DIFFUSE).toContain("baseColor.rgb = mix(");

      // TerrainHillshade also supports PBRBaseMaterial (Google 3D Tiles).
      const hillshade = new TerrainHillshadeMaterialPlugin(pbr);
      expect(hillshade.getCustomCode("fragment", ShaderLanguage.GLSL)?.CUSTOM_FRAGMENT_BEFORE_LIGHTS).toContain("surfaceAlbedo");
      expect(hillshade.getCustomCode("fragment", ShaderLanguage.WGSL)?.CUSTOM_FRAGMENT_BEFORE_LIGHTS).toContain("surfaceAlbedo");

      // Defines toggle cleanly when scene state is published / cleared.
      const defines = { WORLD_RASTER_OVERLAY: false } as Parameters<typeof pbrOverlay.prepareDefines>[0];
      pbrOverlay.prepareDefines(defines);
      expect(defines.WORLD_RASTER_OVERLAY).toBe(false);

      setWorldRasterOverlayState(scene, {
        earthCenter: [0, 0, 0],
        axisX: [1, 0, 0],
        axisY: [0, 1, 0],
        axisZ: [0, 0, 1],
        window: [60, 90, 256, 6],
        texture: {} as never,
        revision: 1,
      });
      pbrOverlay.prepareDefines(defines);
      expect(defines.WORLD_RASTER_OVERLAY).toBe(true);

      setWorldRasterOverlayState(scene, null);
      pbrOverlay.prepareDefines(defines);
      expect(defines.WORLD_RASTER_OVERLAY).toBe(false);
    } finally {
      scene.dispose();
      engine.dispose();
    }
  });

  it("picks an appropriate sliding tile window with hysteresis for regional and local Google 3D views", () => {
    // 138.7 km over Minneapolis -> zoom 8, 6x6 window covering the Twin Cities metro & region.
    const win = computeWorldOverlayWindow(45.057, -93.297, 138_729, RASTER_OVERLAY_SOURCES);
    expect(win.zoom).toBe(8);
    expect(win.span).toBe(6);
    expect(win.tilesAtZoom).toBe(256);

    // Small pan (< 0.9 tile) keeps the exact same window to avoid unnecessary canvas redraws.
    const same = computeWorldOverlayWindow(45.15, -93.2, 138_729, RASTER_OVERLAY_SOURCES, win);
    expect(same).toBe(win);

    // Street-level view (2 km) picks a fine zoom level.
    const close = computeWorldOverlayWindow(44.9778, -93.265, 2_000, RASTER_OVERLAY_SOURCES);
    expect(close.zoom).toBeGreaterThanOrEqual(14);
    expect(close.span).toBe(6);
  });
});
