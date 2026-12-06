// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildSentinelSpec,
  classifySentinelResponse,
  createSourceRetirementMonitor,
  descriptorForRasterBaseMap,
  descriptorForTerrainSource,
  descriptorForVectorProvider,
  extractHttpStatus,
  isTileInSourceRange,
  parseTileCoordFromUrl,
  resolveRetiredReplacement,
  type RetiredMapSource,
  type SentinelFetch,
} from "../src/map/sourceRetirement.js";
import {
  createRetiredSourceDialog,
  RETIRED_SOURCE_DISMISSAL_STORAGE_KEY,
  type RetiredSourceStorage,
} from "../src/map/retiredSourceDialog.js";
import type { RasterBaseMapSource } from "../src/map/rasterBaseMaps.js";
import { MAPTERHORN } from "../src/terrain/terrainGrid.js";
import { VECTOR_PROVIDERS } from "../src/vector/tilejson.js";

afterEach(() => document.body.replaceChildren());

const DEAD_USGS_IMAGERY_TOPO: RasterBaseMapSource = {
  id: "usgs-imagery-topo",
  label: "USGS Imagery Topo",
  provider: "USGS The National Map",
  protocol: "arcgis-tile",
  urlTemplate: "https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryTopo/MapServer/tile/{z}/{y}/{x}",
  version: "1",
  attribution: "USGS The National Map",
  minZoom: 0,
  maxZoom: 16,
  bounds: { west: -180, south: -14, east: 180, north: 72 },
};

const XYZ_BASEMAP: RasterBaseMapSource = {
  id: "example-xyz",
  label: "Example XYZ",
  provider: "Example",
  protocol: "xyz",
  urlTemplate: "https://tiles.example.org/base/{z}/{x}/{y}.png",
  version: "2",
  attribution: "Example",
  minZoom: 2,
  maxZoom: 14,
  bounds: { west: -100, south: 20, east: -80, north: 50 },
};

function makeMemoryStorage(): RetiredSourceStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
  };
}

describe("source retirement classifier and sentinel probes", () => {
  it("derives sentinel URLs for arcgis-tile, xyz (minZoom inside bounds), and tilejson", () => {
    const arcgis = buildSentinelSpec(descriptorForRasterBaseMap(DEAD_USGS_IMAGERY_TOPO));
    expect(arcgis.protocol).toBe("arcgis-tile");
    expect(arcgis.url).toBe("https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryTopo/MapServer?f=json");
    expect(arcgis.host).toBe("basemap.nationalmap.gov");

    const xyz = buildSentinelSpec(descriptorForRasterBaseMap(XYZ_BASEMAP));
    expect(xyz.protocol).toBe("xyz");
    expect(xyz.url).toBe("https://tiles.example.org/base/2/1/1.png");
    expect(xyz.host).toBe("tiles.example.org");

    const terrainXyz = buildSentinelSpec(descriptorForTerrainSource(MAPTERHORN));
    expect(terrainXyz.protocol).toBe("xyz");
    expect(terrainXyz.url).toBe("https://tiles.mapterhorn.com/0/0/0.webp");

    const vectorTileJson = buildSentinelSpec(descriptorForVectorProvider(VECTOR_PROVIDERS.openfreemap));
    expect(vectorTileJson.protocol).toBe("tilejson");
    expect(vectorTileJson.url).toBe("https://tiles.openfreemap.org/planet");

    const terrainTileJson = buildSentinelSpec(descriptorForTerrainSource({
      ...MAPTERHORN,
      id: "custom-tilejson-dem",
      tileJsonUrl: "https://dem.example.org/tiles.json",
    }));
    expect(terrainTileJson.protocol).toBe("tilejson");
    expect(terrainTileJson.url).toBe("https://dem.example.org/tiles.json");
  });

  it("extracts explicit HTTP statuses and ignores CORS TypeError", () => {
    expect(extractHttpStatus(new Error("HTTP 404"))).toBe(404);
    expect(extractHttpStatus(new Error("https://a.example/0/0/0.png answered 410"))).toBe(410);
    expect(extractHttpStatus(new Error("Terrain request failed (503): https://a.example/0/0/0.webp"))).toBe(503);
    expect(extractHttpStatus({ status: 404 })).toBe(404);
    expect(extractHttpStatus(new TypeError("Failed to fetch"))).toBeNull();
    expect(extractHttpStatus(new Error("network offline"))).toBeNull();
  });

  it("parses arcgis-tile {z}/{y}/{x} and xyz {z}/{x}/{y} coordinates and checks minZoom/maxZoom/bounds", () => {
    const arcgisCoord = parseTileCoordFromUrl(
      "https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryTopo/MapServer/tile/4/6/3",
      [DEAD_USGS_IMAGERY_TOPO.urlTemplate],
    );
    expect(arcgisCoord).toEqual({ z: 4, y: 6, x: 3 });
    expect(isTileInSourceRange(arcgisCoord!, DEAD_USGS_IMAGERY_TOPO)).toBe(true);

    // Beyond USGS maxZoom (16)
    expect(isTileInSourceRange({ z: 18, x: 1, y: 1 }, DEAD_USGS_IMAGERY_TOPO)).toBe(false);
    // Deep Antarctica (south of -14)
    expect(isTileInSourceRange({ z: 4, x: 8, y: 15 }, DEAD_USGS_IMAGERY_TOPO)).toBe(false);
  });

  it("tile 404s plus a sentinel 404 -> retired", async () => {
    const fetchMock = vi.fn<SentinelFetch>(async () => ({ ok: false, status: 404 }));
    const updates: (RetiredMapSource | null)[] = [];
    const monitor = createSourceRetirementMonitor({
      threshold: 3,
      fetch: fetchMock,
      wallNowMs: () => Date.UTC(2026, 11, 6, 7, 30, 0),
      onChange: retired => updates.push(retired),
    });
    monitor.setActiveSource("basemap", descriptorForRasterBaseMap(XYZ_BASEMAP));

    expect(await monitor.recordTileError("basemap", { error: new Error("HTTP 404"), url: "https://tiles.example.org/base/4/4/6.png" })).toBe(false);
    expect(await monitor.recordTileError("basemap", { error: new Error("HTTP 404"), url: "https://tiles.example.org/base/4/4/7.png" })).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    expect(await monitor.recordTileError("basemap", { error: new Error("HTTP 404"), url: "https://tiles.example.org/base/4/3/6.png" })).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://tiles.example.org/base/2/1/1.png");

    const retired = monitor.getActiveRetired();
    expect(retired).toMatchObject({
      kind: "basemap",
      sourceId: "example-xyz",
      sourceLabel: "Example XYZ",
      sourceVersion: "2",
      host: "tiles.example.org",
      observedStatus: 404,
      observedReason: "HTTP 404",
      detectedAt: "2026-12-06T07:30:00.000Z",
      replacementId: "usgs-imagery",
      replacementLabel: "USGS Imagery",
    });
    expect(updates.at(-1)).toEqual(retired);
    monitor.dispose();
  });

  it("an out-of-range tile 404 plus a sentinel 200 -> not retired", async () => {
    const fetchMock = vi.fn<SentinelFetch>(async () => ({ ok: true, status: 200 }));
    const monitor = createSourceRetirementMonitor({ threshold: 1, fetch: fetchMock });
    monitor.setActiveSource("basemap", descriptorForRasterBaseMap(DEAD_USGS_IMAGERY_TOPO));

    // Out-of-range zoom (z=18 > maxZoom 16) does not even trigger sentinel probe.
    const outOfRange = await monitor.recordTileError("basemap", {
      error: new Error("HTTP 404"),
      url: "https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryTopo/MapServer/tile/18/1/1",
    });
    expect(outOfRange).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(monitor.getActiveRetired()).toBeNull();

    // Even if in-range tiles return 404, a 200 sentinel response means not retired.
    const healthySentinel = await monitor.recordTileError("basemap", {
      error: new Error("HTTP 404"),
      url: "https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryTopo/MapServer/tile/4/6/3",
    });
    expect(healthySentinel).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(monitor.getActiveRetired()).toBeNull();
    monitor.dispose();
  });

  it("503 -> not retired (both on tiles and on sentinel)", async () => {
    const fetchMock = vi.fn<SentinelFetch>(async () => ({ ok: false, status: 503 }));
    const monitor = createSourceRetirementMonitor({ threshold: 1, fetch: fetchMock });
    monitor.setActiveSource("basemap", descriptorForRasterBaseMap(XYZ_BASEMAP));

    expect(await monitor.recordTileError("basemap", {
      error: new Error("HTTP 503"),
      url: "https://tiles.example.org/base/4/4/6.png",
    })).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    // Even if a sentinel probe is triggered by 404s, a 503 sentinel is not retired.
    expect(await monitor.recordTileError("basemap", {
      error: new Error("HTTP 404"),
      url: "https://tiles.example.org/base/4/4/6.png",
    })).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(monitor.getActiveRetired()).toBeNull();
    monitor.dispose();
  });

  it("401/403 key errors -> not retired", async () => {
    expect(await classifySentinelResponse("xyz", { ok: false, status: 401 })).toEqual({
      retired: false,
      reason: "HTTP 401 (authentication/key)",
    });
    expect(await classifySentinelResponse("xyz", { ok: false, status: 403 })).toEqual({
      retired: false,
      reason: "HTTP 403 (authentication/key)",
    });
  });

  it("a CORS TypeError -> not retired (both on tiles and on sentinel)", async () => {
    const fetchMock = vi.fn<SentinelFetch>(async () => {
      throw new TypeError("Failed to fetch");
    });
    const monitor = createSourceRetirementMonitor({ threshold: 1, fetch: fetchMock });
    monitor.setActiveSource("basemap", descriptorForRasterBaseMap(XYZ_BASEMAP));

    expect(await monitor.recordTileError("basemap", {
      error: new TypeError("Failed to fetch"),
      url: "https://tiles.example.org/base/4/4/6.png",
    })).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    expect(await monitor.recordTileError("basemap", {
      error: new Error("HTTP 404"),
      url: "https://tiles.example.org/base/4/4/6.png",
    })).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(monitor.getActiveRetired()).toBeNull();

    // Opaque no-cors response also never counts as retired.
    expect(await classifySentinelResponse("xyz", { ok: false, status: 0, type: "opaque" })).toMatchObject({ retired: false });
    monitor.dispose();
  });

  it("ArcGIS HTTP 200 with error JSON 404 -> retired with RETIRED_RASTER_BASE_MAP_IDS replacement", async () => {
    const fetchMock = vi.fn<SentinelFetch>(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        error: { code: 404, message: "Service USGSImageryTopo/MapServer not found " },
      }),
    }));
    const monitor = createSourceRetirementMonitor({
      threshold: 2,
      fetch: fetchMock,
      wallNowMs: () => Date.UTC(2026, 11, 6, 8, 0, 0),
    });
    monitor.setActiveSource("basemap", descriptorForRasterBaseMap(DEAD_USGS_IMAGERY_TOPO));

    expect(await monitor.recordTileError("basemap", {
      error: { status: 404 },
      url: "https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryTopo/MapServer/tile/4/6/3",
    })).toBe(false);
    expect(await monitor.recordTileError("basemap", {
      error: { status: 404 },
      url: "https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryTopo/MapServer/tile/4/6/4",
    })).toBe(true);

    expect(fetchMock).toHaveBeenCalledWith(
      "https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryTopo/MapServer?f=json",
      expect.objectContaining({ mode: "cors", credentials: "omit" }),
    );
    expect(monitor.getActiveRetired()).toMatchObject({
      kind: "basemap",
      sourceId: "usgs-imagery-topo",
      sourceLabel: "USGS Imagery Topo",
      host: "basemap.nationalmap.gov",
      observedStatus: 404,
      observedReason: "ArcGIS error 404: Service USGSImageryTopo/MapServer not found",
      replacementId: "usgs-imagery",
      replacementLabel: "USGS Imagery",
    });
    monitor.dispose();
  });

  it("confirms TileJSON vector provider retirement via TileJSON 410 sentinel", async () => {
    const fetchMock = vi.fn<SentinelFetch>(async () => ({ ok: false, status: 410 }));
    const monitor = createSourceRetirementMonitor({ fetch: fetchMock });
    monitor.setActiveSource("vector", descriptorForVectorProvider(VECTOR_PROVIDERS.openfreemap));

    const confirmed = await monitor.recordTileJsonError("vector", {
      status: 410,
      url: "https://tiles.openfreemap.org/planet",
    });
    expect(confirmed).toBe(true);
    expect(monitor.getActiveRetired()).toMatchObject({
      kind: "vector",
      sourceId: "openfreemap",
      observedStatus: 410,
      replacementId: "versatiles",
      replacementLabel: "VersaTiles",
    });
    monitor.dispose();
  });

  it("picks working defaults for elevation and vector replacements", () => {
    expect(resolveRetiredReplacement("basemap", "usgs-imagery-topo")).toEqual({ id: "usgs-imagery", label: "USGS Imagery" });
    expect(resolveRetiredReplacement("elevation", "mapterhorn")).toEqual({ id: "aws-terrarium", label: "AWS Terrarium" });
    expect(resolveRetiredReplacement("vector", "openfreemap")).toEqual({ id: "versatiles", label: "VersaTiles" });
  });
});

describe("accessible retired source dialog", () => {
  const retiredSample: RetiredMapSource = {
    kind: "basemap",
    sourceId: "usgs-imagery-topo",
    sourceLabel: "USGS Imagery Topo",
    sourceVersion: "1",
    host: "basemap.nationalmap.gov",
    sentinelUrl: "https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryTopo/MapServer?f=json",
    observedStatus: 404,
    observedReason: "ArcGIS error 404: Service USGSImageryTopo/MapServer not found",
    detectedAt: "2026-12-06T07:30:00.000Z",
    replacementId: "usgs-imagery",
    replacementLabel: "USGS Imagery",
  };

  it("shows accessible dialog, moves and restores focus, handles Escape, persists dismissal per id+version, and reopens when re-picked", () => {
    const storage = makeMemoryStorage();
    const trigger = document.createElement("button");
    trigger.textContent = "Before";
    document.body.append(trigger);
    trigger.focus();

    const host = document.createElement("div");
    document.body.append(host);
    const onSwitch = vi.fn();
    const onDismiss = vi.fn();
    const dialog = createRetiredSourceDialog(host, { document, storage, onSwitch, onDismiss });

    dialog.update(retiredSample);
    expect(dialog.isOpen()).toBe(true);
    expect(dialog.element.getAttribute("role")).toBe("dialog");
    expect(dialog.element.getAttribute("aria-modal")).toBe("true");
    expect(dialog.element.textContent).toContain("USGS Imagery Topo");
    expect(dialog.element.textContent).toContain("basemap.nationalmap.gov");
    expect(dialog.element.textContent).toContain("ArcGIS error 404");

    const switchBtn = dialog.element.querySelector<HTMLButtonElement>(".retired-source-modal__switch")!;
    expect(switchBtn.textContent).toBe("Switch to USGS Imagery");
    expect(document.activeElement).toBe(switchBtn);

    // Escape dismisses and restores focus.
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(dialog.isOpen()).toBe(false);
    expect(onDismiss).toHaveBeenCalledWith(retiredSample);
    expect(document.activeElement).toBe(trigger);
    expect(storage.getItem(RETIRED_SOURCE_DISMISSAL_STORAGE_KEY)).toContain("basemap:usgs-imagery-topo@1");

    // Simulating reload: new dialog with same storage stays hidden for the same id + version.
    dialog.destroy();
    const reloaded = createRetiredSourceDialog(host, { document, storage, onSwitch });
    reloaded.update(retiredSample);
    expect(reloaded.isOpen()).toBe(false);

    // A new version of the same source id is not suppressed by the old dismissal.
    reloaded.update({ ...retiredSample, sourceVersion: "2" });
    expect(reloaded.isOpen()).toBe(true);
    reloaded.update(null);

    // Re-selecting the dismissed source clears dismissal and shows the dialog again.
    reloaded.update(retiredSample);
    expect(reloaded.isOpen()).toBe(false);
    reloaded.clearDismissal("basemap", "usgs-imagery-topo");
    expect(reloaded.isOpen()).toBe(true);

    // Clicking Switch invokes onSwitch and closes the dialog.
    reloaded.element.querySelector<HTMLButtonElement>(".retired-source-modal__switch")!.click();
    expect(onSwitch).toHaveBeenCalledWith(retiredSample);
    expect(reloaded.isOpen()).toBe(false);

    reloaded.destroy();
  });
});
