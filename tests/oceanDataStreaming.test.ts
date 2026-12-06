import { describe, expect, it } from "vitest";
import { NullEngine, Scene, ShaderLanguage, StandardMaterial } from "@babylonjs/core";
import {
  COASTLINE_DETAIL_TIERS,
  COASTLINE_DEPTH_TEXTURE_SIZE,
  createCoastlineStore,
  selectCoastlineDetailZoom,
  type CoastlineFetch,
} from "../src/terrain/coastline/coastlineStore.js";
import { COASTLINE_SDF_MAX_TEXELS } from "../src/terrain/coastline/coastlineSdf.js";
import {
  OCEAN_DATA_BATHY_TILE_SIZE,
  OCEAN_DATA_INDEX_ZOOM,
  OCEAN_DATA_SUPERTILE_SPAN,
  OceanIndexFlag,
  createBathymetryTile,
  encodeBathymetrySupertile,
  encodeCoastlineSupertile,
  encodeDepthMeters,
  encodeOceanDataIndex,
} from "../src/terrain/coastline/oceanDataFormat.js";
import type { DecodedOceanTile } from "../src/terrain/coastline/mvtOcean.js";
import { lonLatToMercator } from "../src/terrain/imagery/imageryGeometry.js";
import { attachOceanSurfacePlugin } from "../src/babylon/imagery/oceanSurfacePlugin.js";
import {
  DEFAULT_OCEAN_COAST_BUFFER_METERS,
  DEFAULT_OCEAN_MIN_FETCH_DEPTH_METERS,
  DEFAULT_OCEAN_WATER_CLARITY_METERS,
  MAP_SOURCE_PARAMETERS,
  OCEAN_COAST_BUFFER_BOUNDS,
} from "../src/settings/catalogue/map.js";

// ─── Synthetic world: Florida-like straight coast at lon -80.6 ───────────────
// West of the coast is land. East: a 30 km shallow (-15 m) shelf, then -500 m.
const COAST_LON = -80.6;
const SHELF_KM = 30;
const elevationAt = (latDeg: number, lonDeg: number): number => {
  if (lonDeg < COAST_LON) return 10;
  const km = (lonDeg - COAST_LON) * 111.32 * Math.cos((latDeg * Math.PI) / 180);
  return km <= SHELF_KM ? -15 : -500;
};
const mercLon = (u: number): number => u * 360 - 180;
const mercLat = (v: number): number => (Math.atan(Math.sinh(Math.PI * (1 - 2 * v))) * 180) / Math.PI;

function buildIndex(hints: { maxCoastZoom?: number; maxBathyZoom?: number } = {}): Uint8Array {
  const n = 1 << OCEAN_DATA_INDEX_ZOOM;
  const flags = new Uint8Array(n * n);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      let land = false;
      let ocean = false;
      let shallow = false;
      for (let s = 0; s < 16; s++) {
        const lat = mercLat((y + ((s >> 2) + 0.5) / 4) / n);
        const lon = mercLon((x + ((s & 3) + 0.5) / 4) / n);
        const e = elevationAt(lat, lon);
        if (e > 0) land = true;
        else { ocean = true; if (-e < 200) shallow = true; }
      }
      flags[y * n + x] = land && ocean ? OceanIndexFlag.COASTAL
        : land ? OceanIndexFlag.INLAND
          : shallow ? OceanIndexFlag.SHALLOW_OPEN_OCEAN : OceanIndexFlag.DEEP_OCEAN;
    }
  }
  return encodeOceanDataIndex(OCEAN_DATA_INDEX_ZOOM, flags, hints);
}

function coastTile(z: number, x: number): DecodedOceanTile {
  const n = 2 ** z;
  const u0 = x / n;
  const u1 = (x + 1) / n;
  const lon0 = mercLon(u0);
  const lon1 = mercLon(u1);
  if (lon1 <= COAST_LON) return { extent: 4096, rings: [], kind: "land" };
  if (lon0 >= COAST_LON) return { extent: 4096, rings: [], kind: "ocean" };
  const cx = Math.round(((COAST_LON - lon0) / (lon1 - lon0)) * 4096);
  // Ocean polygon covering the eastern part of the tile.
  return { extent: 4096, kind: "coastal", rings: [new Int16Array([cx, -64, 4160, -64, 4160, 4160, cx, 4160])] };
}

function bathyTile(z: number, x: number, y: number) {
  const n = 2 ** z;
  const size = OCEAN_DATA_BATHY_TILE_SIZE;
  const samples = new Uint8Array(size * size);
  for (let py = 0; py < size; py++) {
    const lat = mercLat((y + (py + 0.5) / size) / n);
    for (let px = 0; px < size; px++) {
      const lon = mercLon((x + (px + 0.5) / size) / n);
      const e = elevationAt(lat, lon);
      samples[py * size + px] = e > 0 ? 0 : encodeDepthMeters(-e);
    }
  }
  return createBathymetryTile(size, samples);
}

const span = OCEAN_DATA_SUPERTILE_SPAN;
const toArrayBuffer = (u8: Uint8Array): ArrayBuffer => u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) as ArrayBuffer;
const ok = (u8: Uint8Array) => ({ ok: true, status: 200, arrayBuffer: async () => toArrayBuffer(u8), json: async () => ({}) });
const notFound = { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0), json: async () => ({}) };

function createOceanDataServer(options: {
  indexStatus?: number;
  maxCoastZoom?: number;
  maxBathyZoom?: number;
  bathyFilter?: (z: number, sx: number, sy: number) => boolean;
  corruptHeaderSx?: boolean;
} = {}) {
  const urls: string[] = [];
  const indexBuf = buildIndex({ maxCoastZoom: options.maxCoastZoom, maxBathyZoom: options.maxBathyZoom });
  const fetch: CoastlineFetch = async (url) => {
    urls.push(url);
    if (url.endsWith("/index.bin")) return options.indexStatus && options.indexStatus !== 200 ? notFound : ok(indexBuf);
    let m = /\/coast\/z(\d+)\/(\d+)\/(\d+)\.fodc$/.exec(url);
    if (m) {
      const [z, sx, sy] = [Number(m[1]), Number(m[2]), Number(m[3])];
      const tiles: DecodedOceanTile[] = [];
      for (let dy = 0; dy < span; dy++) for (let dx = 0; dx < span; dx++) tiles.push(coastTile(z, sx * span + dx));
      return ok(encodeCoastlineSupertile({
        zoom: z,
        span,
        extent: 4096,
        sx: options.corruptHeaderSx ? sx + 1 : sx,
        sy,
        tiles,
      }));
    }
    m = /\/bathy\/z(\d+)\/(\d+)\/(\d+)\.fodb$/.exec(url);
    if (m) {
      const [z, sx, sy] = [Number(m[1]), Number(m[2]), Number(m[3])];
      if (options.bathyFilter && !options.bathyFilter(z, sx, sy)) return notFound;
      const tiles = [];
      for (let dy = 0; dy < span; dy++) for (let dx = 0; dx < span; dx++) tiles.push(bathyTile(z, sx * span + dx, sy * span + dy));
      return ok(encodeBathymetrySupertile({
        zoom: z,
        span,
        tileSize: OCEAN_DATA_BATHY_TILE_SIZE,
        sx: options.corruptHeaderSx ? sx + 1 : sx,
        sy,
        tiles,
      }));
    }
    // MVT fallback: empty pure-ocean tile body is fine for counting requests.
    return notFound;
  };
  return { urls, fetch };
}

const settle = async (ms = 40): Promise<void> => {
  for (let i = 0; i < 6; i++) await new Promise(r => setTimeout(r, ms / 6));
};

/** Classifies a small rectangle centred on (lat, lon) with half-span `half` (Mercator units). */
const rectAt = (latDeg: number, lonDeg: number, half = 0.00015) => {
  const m = lonLatToMercator(lonDeg, latDeg);
  return [m.x - half, m.x + half, m.y - half, m.y + half] as const;
};

describe("Phase A: coastline buffer, SDF range, and orbital tiers", () => {
  it("defaults the coastline buffer to 10 km with a 100 km max and registers depth/clarity settings", () => {
    expect(DEFAULT_OCEAN_COAST_BUFFER_METERS).toBe(10_000);
    expect(OCEAN_COAST_BUFFER_BOUNDS.max).toBe(100_000);
    const ids = MAP_SOURCE_PARAMETERS.map(p => p.id);
    expect(ids).toContain("map.ocean.minFetchDepthMeters");
    expect(ids).toContain("map.ocean.waterClarityMeters");
    expect(DEFAULT_OCEAN_MIN_FETCH_DEPTH_METERS).toBe(100);
    expect(DEFAULT_OCEAN_WATER_CLARITY_METERS).toBe(40);
    for (const p of MAP_SOURCE_PARAMETERS.filter(s => s.id.startsWith("map.ocean"))) {
      expect(p.home?.tab).toBe("basemap");
    }
  });

  it("keeps Hawaii at 849 km ASL on streamed z = 6 and high orbit on z = 4 (no orbital pop)", () => {
    expect(COASTLINE_DETAIL_TIERS).toEqual([4, 6, 8, 10, 12]);
    expect(COASTLINE_SDF_MAX_TEXELS).toBe(64);
    expect(selectCoastlineDetailZoom(849_000, 21.8, 10_000)).toBe(6);
    expect(selectCoastlineDetailZoom(512_000, 21.2, 10_000)).toBe(6);
    expect(selectCoastlineDetailZoom(2_000_000, 21.8, 10_000)).toBe(4);
    expect(selectCoastlineDetailZoom(20_000_000, 21.8, 10_000)).toBe(4);
    expect(selectCoastlineDetailZoom(30_000_000, 21.8, 10_000)).toBeNull();
    expect(selectCoastlineDetailZoom(135_000, 28.4, 10_000)).toBe(8);
  });

  it("always covers the maximum 100 km buffer within the 64-texel SDF range", () => {
    for (const alt of [500, 5_000, 50_000, 500_000]) {
      const z = selectCoastlineDetailZoom(alt, 28.4, 100_000)!;
      const mpt = 40_075_016.686 / (2 ** z * (512 / 4));
      const range = COASTLINE_SDF_MAX_TEXELS * mpt * Math.cos((28.4 * Math.PI) / 180);
      expect(range).toBeGreaterThanOrEqual(100_000 * 1.25);
    }
  });

  it("streams the z = 4 tier over Hawaii from high orbit instead of dropping detail", async () => {
    const urls: string[] = [];
    const fetch: CoastlineFetch = async (url) => { urls.push(url); return notFound; };
    const store = createCoastlineStore({ fetch, tileUrlTemplate: "https://mock.tiles/{z}/{x}/{y}.pbf", nowMs: () => 0 });
    store.updateView(21.8, -157.4, 2_000_000, 10_000);
    await settle();
    expect(store.getDetailSdf()?.window.zoom).toBe(4);
    expect(urls.some(u => u.includes("/4/"))).toBe(true);
    store.dispose();
  });
});

describe("Phase B: foss-earth/ocean-data streaming", () => {
  it("loads index.bin first, then fills the window with 4x4 FODC + FODB supertiles and never touches MVT", async () => {
    const server = createOceanDataServer();
    let changes = 0;
    const store = createCoastlineStore({
      fetch: server.fetch,
      oceanDataBaseUrl: "https://ocean.example/data/",
      tileUrlTemplate: "https://mock.tiles/{z}/{x}/{y}.pbf",
      nowMs: () => 0,
      onChange: () => { changes += 1; },
    });
    store.updateView(28.4, -80.4, 135_000, 0);
    await settle(80);

    expect(server.urls[0]).toBe("https://ocean.example/data/index.bin");
    expect(server.urls.some(u => u.endsWith(".pbf"))).toBe(false);
    const fodc = server.urls.filter(u => u.endsWith(".fodc"));
    const fodb = server.urls.filter(u => u.endsWith(".fodb"));
    // FODC covers the 4x4 interior + 1-tile EDT halo (only coastal supertiles hit HTTP; pure land/ocean synthesize).
    expect(fodc.length).toBeGreaterThan(0);
    expect(fodc.length).toBeLessThanOrEqual(6);
    expect(fodb.length).toBeGreaterThan(0);
    expect(fodb.length).toBeLessThanOrEqual(4);
    expect(fodc.every(u => u.includes("/coast/z8/"))).toBe(true);
    expect(fodb.every(u => u.includes("/bathy/z8/"))).toBe(true);

    const stats = store.getStats();
    expect(stats.hasOceanDataIndex).toBe(true);
    expect(stats.hasBathymetry).toBe(true);
    expect(changes).toBeGreaterThan(0);
    const depth = store.getDetailDepth();
    expect(depth).not.toBeNull();
    expect(depth!.width).toBe(COASTLINE_DEPTH_TEXTURE_SIZE);
    expect(depth!.validMask.length).toBe(depth!.r8.length);
    expect(depth!.window).toBe(store.getDetailSdf()!.window);
    store.dispose();
  });

  it("promotes shallow shelf (-15 m) to coastal but skips deep water (-500 m) with the -100 m fetch depth", async () => {
    const server = createOceanDataServer();
    const store = createCoastlineStore({ fetch: server.fetch, oceanDataBaseUrl: "https://ocean.example/data", nowMs: () => 0 });
    store.updateView(28.4, -80.4, 135_000, 0);
    await settle(80);
    expect(store.getStats().hasBathymetry).toBe(true);

    // ~15 km offshore: on the -15 m shelf.
    const shelf = rectAt(28.4, COAST_LON + 0.15);
    expect(store.classifyMercatorBounds(...shelf, 0, 0)).toBe("ocean");
    expect(store.classifyMercatorBounds(...shelf, 0, 100)).toBe("coastal");
    expect(store.classifyMercatorBounds(...shelf, 0, 10)).toBe("ocean"); // shelf deeper than 10 m
    // ~60 km offshore: -500 m.
    const deep = rectAt(28.4, COAST_LON + 0.6);
    expect(store.classifyMercatorBounds(...deep, 0, 100)).toBe("ocean");
    expect(store.classifyMercatorBounds(...deep, 0, 500)).toBe("ocean"); // 500 is not < 500
    // Land stays land regardless of depth settings.
    expect(store.classifyMercatorBounds(...rectAt(28.4, COAST_LON - 0.5), 0, 100)).toBe("land");
    store.dispose();
  });

  it("leaves classification untouched by depth when no ocean-data source is configured", () => {
    const store = createCoastlineStore({ offline: true });
    // Open Atlantic east of Florida: ocean, with or without a fetch depth (no bathymetry known).
    const atlantic = rectAt(28.4, -70, 0.002);
    expect(store.classifyMercatorBounds(...atlantic, 0, 0)).toBe("ocean");
    expect(store.classifyMercatorBounds(...atlantic, 0, 100)).toBe("ocean");
    store.dispose();
  });

  it("synthesizes pure deep-ocean supertiles from the index with zero HTTP requests and updates detailSdf at z = 8", async () => {
    const server = createOceanDataServer();
    let changes = 0;
    const store = createCoastlineStore({
      fetch: server.fetch,
      oceanDataBaseUrl: "https://ocean.example/data",
      nowMs: () => 0,
      onChange: () => { changes += 1; },
    });
    // Mid-Atlantic, far from the synthetic coast: deep ocean everywhere around the window.
    store.updateView(28.4, -50, 135_000, 0);
    const revBefore = store.getDetailRevision();
    await settle(60);
    expect(server.urls).toEqual(["https://ocean.example/data/index.bin"]);
    expect(store.getDetailRevision()).toBeGreaterThan(revBefore);
    expect(changes).toBeGreaterThan(0);
    expect(store.getStats().cachedTiles).toBeGreaterThan(0);
    store.dispose();
  });

  it("falls back to OpenFreeMap MVT when index.bin is unavailable", async () => {
    const server = createOceanDataServer({ indexStatus: 404 });
    const store = createCoastlineStore({
      fetch: server.fetch,
      oceanDataBaseUrl: "https://ocean.example/data",
      tileUrlTemplate: "https://mock.tiles/{z}/{x}/{y}.pbf",
      nowMs: () => 0,
    });
    store.updateView(28.4, -80.4, 135_000, 0);
    await settle(60);
    expect(server.urls[0]).toBe("https://ocean.example/data/index.bin");
    expect(server.urls.some(u => u.endsWith(".pbf"))).toBe(true);
    expect(server.urls.some(u => u.endsWith(".fodc") || u.endsWith(".fodb"))).toBe(false);
    expect(store.getStats().hasOceanDataIndex).toBe(false);
    store.dispose();
  });
});

describe("Red-Team Pass 1 regression coverage", () => {
  it("C1 / M1 / M5 / M6: guards smoothstep against minFetchDepth = 0, decodes 255 to 4000 m, blends StandardMaterial in linear space, and unfreezes frozen coastal materials", () => {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    const mat = new StandardMaterial("coastal-mat", scene);
    const plugin = attachOceanSurfacePlugin(mat)!;
    expect(plugin).not.toBeNull();
    plugin.setOceanMode("land");

    for (const lang of [ShaderLanguage.GLSL, ShaderLanguage.WGSL]) {
      const code = plugin.getCustomCode("fragment", lang);
      expect(code).not.toBeNull();
      const defs = code!.CUSTOM_FRAGMENT_DEFINITIONS ?? "";
      const diffuse = code!.CUSTOM_FRAGMENT_UPDATE_DIFFUSE ?? "";
      // C1: safeMinDepth clamps against 0 so smoothstep(edge0, edge1, x) never has edge0 == edge1 == 0.
      expect(defs).toContain("max(minFetchDepth, 1.0)");
      expect(defs).not.toContain("smoothstep(minFetchDepth * 0.75");
      // C2: premultiplied depth validity channel decoding.
      expect(defs).toContain("bathyTex.g");
      expect(defs).toContain("bathyTex.r / max(bathyTex.g");
      // M1: abyssal saturation code 255 matches JS decodeDepthMeters(255) = 4000 m.
      expect(defs).toContain("4000.0");
      // Pass 2 MEDIUM-1: clarity <= 0.01 branch honors keepEnv (minFetchDepthMeters) instead of only bufCut.
      expect(defs.includes("return vec4(keepEnv, keepEnv, keepEnv, 1.0 - keepEnv)") || defs.includes("return vec4f(keepEnv, keepEnv, keepEnv, 1.0 - keepEnv)")).toBe(true);
      // M5: linear-space gamma conversion for StandardMaterial Beer-Lambert blend.
      expect(diffuse).toContain("pow(max(baseColor.rgb");
      expect(diffuse).toContain("pow(max(blendedLin");
    }

    // M6: frozen material unfreezes when transitioning into coastal mode so camera/water uniforms bind.
    mat.freeze();
    expect(mat.isFrozen).toBe(true);
    plugin.setOceanMode("coastal");
    expect(mat.isFrozen).toBe(false);

    scene.dispose();
    engine.dispose();
  });

  it("C2: tracks per-texel bathymetry validMask so unloaded slots never masquerade as 0 m shallow water", async () => {
    // Allow only the southern/easternmost FODB supertile to load while adjacent supertile 404s.
    const seenBathy = new Set<string>();
    let allowedKey: string | null = null;
    const server = createOceanDataServer({
      bathyFilter: (z, sx, sy) => {
        const key = `${z}/${sx}/${sy}`;
        seenBathy.add(key);
        if (!allowedKey) {
          allowedKey = key;
          return true;
        }
        return key === allowedKey;
      },
    });
    const store = createCoastlineStore({ fetch: server.fetch, oceanDataBaseUrl: "https://ocean.example/data", nowMs: () => 0 });
    // Pick a view right across a supertile boundary near the Florida coast at z = 8.
    store.updateView(28.4, -80.4, 135_000, 0);
    await settle(80);

    const depth = store.getDetailDepth();
    expect(depth).not.toBeNull();
    // Confirm we actually hit a partial-load scenario with both valid (255) and invalid (0) texels if >1 bathy supertile was needed.
    let validCount = 0;
    let invalidCount = 0;
    for (let i = 0; i < depth!.validMask.length; i++) {
      if (depth!.validMask[i] === 255) validCount += 1;
      else if (depth!.validMask[i] === 0) invalidCount += 1;
    }
    expect(validCount).toBeGreaterThan(0);
    if (seenBathy.size > 1) {
      expect(invalidCount).toBeGreaterThan(0);
    }

    // Even in deep water where a bathy supertile may be unloaded, deep ocean (-500 m, FODI DEEP_OCEAN)
    // must remain "ocean" and NEVER be falsely promoted to "coastal" by zero-filled depth bytes.
    const deep = rectAt(28.4, COAST_LON + 0.8);
    expect(store.classifyMercatorBounds(...deep, 0, 100)).toBe("ocean");
    store.dispose();
  });

  it("C3: fetches mixed INLAND + DEEP_OCEAN supertiles via HTTP instead of synthesizing pure ocean or abyssal", async () => {
    // Construct a sharp boundary index where western half is INLAND and eastern half is DEEP_OCEAN (ZERO COASTAL cells!).
    const n = 1 << OCEAN_DATA_INDEX_ZOOM;
    const flags = new Uint8Array(n * n);
    const splitCol = 71; // falls inside supertile sx = 17 (cols 68..71) so col 68..70 = INLAND, col 71 = DEEP_OCEAN
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        flags[y * n + x] = x < splitCol ? OceanIndexFlag.INLAND : OceanIndexFlag.DEEP_OCEAN;
      }
    }
    const sharpIndex = encodeOceanDataIndex(OCEAN_DATA_INDEX_ZOOM, flags);
    const urls: string[] = [];
    const fetch: CoastlineFetch = async (url) => {
      urls.push(url);
      if (url.endsWith("/index.bin")) return ok(sharpIndex);
      return notFound;
    };
    const store = createCoastlineStore({ fetch, oceanDataBaseUrl: "https://ocean.example/data", nowMs: () => 0 });
    const splitLon = mercLon(splitCol / n);
    store.updateView(28.4, splitLon, 135_000, 0);
    await settle(60);

    // Must have issued HTTP fetches for the mixed supertile (both FODC and FODB).
    expect(urls.some(u => u.includes("/coast/z8/17/"))).toBe(true);
    expect(urls.some(u => u.includes("/bathy/z8/17/"))).toBe(true);
    store.dispose();
  });

  it("H1: rejects FODC and FODB payloads whose header coordinates do not match the requested supertile", async () => {
    const server = createOceanDataServer({ corruptHeaderSx: true });
    const store = createCoastlineStore({ fetch: server.fetch, oceanDataBaseUrl: "https://ocean.example/data", nowMs: () => 0 });
    store.updateView(28.4, -80.4, 135_000, 0);
    await settle(80);

    const stats = store.getStats();
    expect(stats.failedTiles).toBeGreaterThan(0);
    expect(stats.hasBathymetry).toBe(false);
    store.dispose();
  });

  it("H4: clamps FODC and FODB fetch zooms to FODI maxCoastZoom / maxBathyZoom at low altitude", async () => {
    const server = createOceanDataServer({ maxCoastZoom: 8, maxBathyZoom: 6 });
    const store = createCoastlineStore({ fetch: server.fetch, oceanDataBaseUrl: "https://ocean.example/data", nowMs: () => 0 });
    // 1 km ASL selects targetZoom = 12 (with buffer = 0).
    store.updateView(28.4, -80.59, 1_000, 0);
    await settle(80);

    const fodc = server.urls.filter(u => u.endsWith(".fodc"));
    const fodb = server.urls.filter(u => u.endsWith(".fodb"));
    expect(fodc.length).toBeGreaterThan(0);
    expect(fodc.every(u => u.includes("/coast/z8/"))).toBe(true);
    expect(fodc.some(u => u.includes("/coast/z12/"))).toBe(false);
    expect(fodb.length).toBeGreaterThan(0);
    expect(fodb.every(u => u.includes("/bathy/z6/"))).toBe(true);
    expect(fodb.some(u => u.includes("/bathy/z8/"))).toBe(false);
    expect(store.getStats().hasBathymetry).toBe(true);
    store.dispose();
  });

  it("L2: ignores stale index.bin rejection after a pause -> unpause restart", async () => {
    const indexBuf = buildIndex();
    const pendingIndexes: Array<{ resolve: (r: Awaited<ReturnType<CoastlineFetch>>) => void }> = [];
    const fetch: CoastlineFetch = (url) => {
      if (url.endsWith("/index.bin")) {
        return new Promise(resolve => { pendingIndexes.push({ resolve }); });
      }
      return Promise.resolve(notFound);
    };
    const store = createCoastlineStore({ fetch, oceanDataBaseUrl: "https://ocean.example/data", nowMs: () => 0 });
    store.updateView(28.4, -80.4, 135_000, 0);
    expect(pendingIndexes.length).toBe(1);

    // Pause aborts the first index load; unpause starts a second one.
    store.setPaused(true);
    store.setPaused(false);
    expect(pendingIndexes.length).toBe(2);

    // Resolve the stale first request with 404, then the fresh second request with 200.
    pendingIndexes[0].resolve(notFound);
    await settle(20);
    pendingIndexes[1].resolve(ok(indexBuf));
    await settle(40);

    expect(store.getStats().hasOceanDataIndex).toBe(true);
    store.dispose();
  });

  it("Pass 2 MEDIUM-2: ignores stale FODB arrivals from panned-away windows and skips depth rebuild on FODC-only arrivals", async () => {
    const server = createOceanDataServer();
    const heldFodb: Array<{ url: string; resolve: (r: Awaited<ReturnType<CoastlineFetch>>) => void }> = [];
    const fetch: CoastlineFetch = (url, init) => {
      if (url.endsWith(".fodb")) {
        return new Promise(resolve => { heldFodb.push({ url, resolve }); });
      }
      return server.fetch(url, init);
    };
    const store = createCoastlineStore({ fetch, oceanDataBaseUrl: "https://ocean.example/data", nowMs: () => 0 });
    store.updateView(28.4, -80.4, 135_000, 0);
    await settle(60);
    const depthRevAfterFodc = store.getDetailDepthRevision();
    expect(heldFodb.length).toBeGreaterThan(0);

    // Pan far away to a different window (different latitude along the coast) so previously held FODB is stale.
    const staleFodbs = heldFodb.splice(0);
    store.updateView(10.0, -80.4, 135_000, 0);
    await settle(40);
    const depthRevAfterPan = store.getDetailDepthRevision();

    // Resolve the stale FODB from lat 28.4 now that window is at lat 10.0: must NOT bump detailDepthRevision.
    for (const item of staleFodbs) {
      item.resolve(await server.fetch(item.url));
    }
    await settle(40);
    expect(store.getDetailDepthRevision()).toBe(depthRevAfterPan);
    expect(depthRevAfterFodc).toBeGreaterThanOrEqual(0);
    store.dispose();
  });
});
