// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { NullEngine, Scene, ShaderLanguage, StandardMaterial } from "@babylonjs/core";
import { createSettingsRegistry } from "@g-ai/tabs-ui/settings";
import {
  attachHydroOverlayPlugin,
  isTileInUsgsHydroBounds,
  resolveUsgsHydroTile,
  usgsHydroTileUrl,
} from "../src/babylon/imagery/hydroOverlayPlugin.js";
import {
  attachTerrainHillshade,
  isTerrainHillshadeEnabled,
  setTerrainHillshadeEnabled,
} from "../src/babylon/imagery/terrainHillshadePlugin.js";
import { createLayersPanel } from "../src/map/layersPanel.js";
import {
  currentRasterBaseMapId,
  DEFAULT_RASTER_BASE_MAP_ID,
  RASTER_BASE_MAP_SOURCES,
  RETIRED_RASTER_BASE_MAP_IDS,
  resolveRasterBaseMapSource,
} from "../src/map/rasterBaseMaps.js";
import { BASEMAP_TAB, MAP_SOURCE_PARAMETERS, OCEAN_PARAMETERS, OCEAN_TAB } from "../src/settings/catalogue/map.js";
import { LAYERS_TAB, VECTOR_OVERLAY_PARAMETERS } from "../src/settings/catalogue/vector.js";
import { contourIntervalForZoom, extractContoursFromHeightGrid } from "../src/vector/contours.js";
import {
  anyLabelEnabled,
  readVectorFlags,
  resolvedLabelPlaces,
  resolvedLabelRoads,
  VECTOR_CONTOURS_ID,
  VECTOR_CONTOUR_UNITS_ID,
  VECTOR_LABEL_PLACES_ID,
  VECTOR_LABEL_ROADS_ID,
  VECTOR_LANDFORMS_ID,
  VECTOR_PLSS_ID,
  VECTOR_PROVIDER_ID,
  VECTOR_RAILWAYS_ID,
  VECTOR_ROADS_ID,
  VECTOR_STYLE_ID,
  VECTOR_TRAILS_ID,
  vectorMvtEnabled,
  type VectorFlags,
  type VectorSettingsReader,
} from "../src/vector/flags.js";
import {
  buildContourMeshes,
  buildParkMeshes,
  buildPlssMeshes,
  buildRoadMeshes,
  buildWaterOutlineMeshes,
  buildWaterwayMeshes,
} from "../src/vector/geometry.js";
import {
  createStaticGnisClient,
  createStaticPlssClient,
  decodeGnisTile,
  decodePlssTile,
} from "../src/vector/staticTopoClient.js";
import { labelColorCss, labelItalic, roadDashed, roadKind } from "../src/vector/style.js";

function makeFlags(): VectorFlags {
  return {
    roads: false,
    railways: false,
    trails: false,
    aeroways: false,
    borders: false,
    buildings: false,
    labels: false,
    pois: false,
    contours: false,
    contourUnits: "metric",
    hydrography: false,
    parks: false,
    landforms: false,
    plss: false,
    style: "default",
    buildingsOverPhotorealistic: false,
    photorealistic: false,
    density: "balanced",
    roadLift: 2,
  };
}

function makeRegistry(values: Record<string, unknown>): VectorSettingsReader {
  return {
    has: id => Object.hasOwn(values, id),
    get: id => values[id],
  };
}

describe("Basemap, Ocean, and Layers tab separation & granular flags", () => {
  it("keeps usgs-imagery as the default basemap and remaps retired imagery-topo ids to it", () => {
    expect(DEFAULT_RASTER_BASE_MAP_ID).toBe("usgs-imagery");
    expect(RETIRED_RASTER_BASE_MAP_IDS["usgs-imagery-topo"]).toBe("usgs-imagery");
    expect(RETIRED_RASTER_BASE_MAP_IDS["imagery-topo"]).toBe("usgs-imagery");
    expect(currentRasterBaseMapId("usgs-imagery-topo")).toBe("usgs-imagery");
    expect(RASTER_BASE_MAP_SOURCES.some(s => s.id === "imagery-topo")).toBe(false);

    const source = resolveRasterBaseMapSource("usgs-imagery-topo");
    expect(source.id).toBe("usgs-imagery");
    expect(source.label).toBe("USGS Imagery");
    expect(source.urlTemplate).toContain("USGSImageryOnly");
  });

  it("separates Ocean and Layers settings out of the Basemap tab and omits unpublished GNIS/PLSS toggles", () => {
    expect(OCEAN_PARAMETERS.every(p => p.home.tab === OCEAN_TAB)).toBe(true);
    expect(VECTOR_OVERLAY_PARAMETERS.every(p => p.home.tab === LAYERS_TAB)).toBe(true);
    expect(MAP_SOURCE_PARAMETERS.filter(p => p.home.tab === BASEMAP_TAB).some(p => p.id.startsWith("map.ocean"))).toBe(false);

    const layerIds = new Set(VECTOR_OVERLAY_PARAMETERS.map(p => p.id));
    expect(layerIds.has(VECTOR_LABEL_PLACES_ID)).toBe(true);
    expect(layerIds.has(VECTOR_LABEL_ROADS_ID)).toBe(true);
    expect(layerIds.has(VECTOR_RAILWAYS_ID)).toBe(true);
    expect(layerIds.has(VECTOR_TRAILS_ID)).toBe(true);
    expect(layerIds.has(VECTOR_LANDFORMS_ID)).toBe(false);
    expect(layerIds.has(VECTOR_PLSS_ID)).toBe(false);
  });

  it("reads granular label and transportation flags independently without hidden overrides", () => {
    const reader = makeRegistry({
      [VECTOR_LABEL_PLACES_ID]: true,
      [VECTOR_LABEL_ROADS_ID]: false,
      [VECTOR_ROADS_ID]: false,
      [VECTOR_RAILWAYS_ID]: true,
      [VECTOR_TRAILS_ID]: false,
      [VECTOR_CONTOURS_ID]: false,
      [VECTOR_CONTOUR_UNITS_ID]: "imperial",
      [VECTOR_STYLE_ID]: "topo-imagery",
    });

    const flags = readVectorFlags(reader, false, makeFlags());
    expect(resolvedLabelPlaces(flags)).toBe(true);
    expect(resolvedLabelRoads(flags)).toBe(false);
    expect(anyLabelEnabled(flags)).toBe(true);
    expect(flags.roads).toBe(false);
    expect(flags.railways).toBe(true);
    expect(flags.trails).toBe(false);
    expect(vectorMvtEnabled(flags)).toBe(true);
    expect(flags.contourUnits).toBe("imperial");
    expect(flags.style).toBe("topo-imagery");

    // A bare host with no registered vector settings gets everything off.
    const bare = readVectorFlags(makeRegistry({}), false, makeFlags());
    expect(bare.roads || bare.railways || bare.labels || bare.contours).toBe(false);
    expect(vectorMvtEnabled(bare)).toBe(false);
  });

  it("renders a collapsible provider tree with tri-state parent checkboxes and presets", () => {
    const settings = createSettingsRegistry({ storage: null });
    settings.register([...MAP_SOURCE_PARAMETERS, ...VECTOR_OVERLAY_PARAMETERS]);

    const panel = createLayersPanel({ document, settings });
    document.body.append(panel.element);

    // Cities & places and Road names & shields are independent checkboxes under OpenFreeMap → Labels.
    const placesBox = panel.element.querySelector<HTMLInputElement>(`input[data-setting-id="${VECTOR_LABEL_PLACES_ID}"]`)!;
    const roadLabelsBox = panel.element.querySelector<HTMLInputElement>(`input[data-setting-id="${VECTOR_LABEL_ROADS_ID}"]`)!;
    expect(placesBox).not.toBeNull();
    expect(roadLabelsBox).not.toBeNull();
    expect(placesBox.checked).toBe(false);
    expect(roadLabelsBox.checked).toBe(false);

    // Dead GNIS / PLSS controls are not rendered.
    expect(panel.element.querySelector(`input[data-setting-id="${VECTOR_LANDFORMS_ID}"]`)).toBeNull();
    expect(panel.element.querySelector(`input[data-setting-id="${VECTOR_PLSS_ID}"]`)).toBeNull();

    // Toggling only Cities & places marks the Labels group and OpenFreeMap provider checkboxes indeterminate.
    placesBox.click();
    expect(settings.get(VECTOR_LABEL_PLACES_ID)).toBe(true);
    expect(settings.get(VECTOR_LABEL_ROADS_ID)).toBe(false);

    const labelsGroupCheckbox = panel.element.querySelector<HTMLInputElement>(`[data-category-id="labels"] > .foss-earth-layer-group__header input[type="checkbox"]`)!;
    const providerCheckbox = panel.element.querySelector<HTMLInputElement>(`[data-provider-id="openmaptiles"] > .foss-earth-layer-provider__header input[type="checkbox"]`)!;
    expect(labelsGroupCheckbox.indeterminate).toBe(true);
    expect(providerCheckbox.indeterminate).toBe(true);

    // Clicking the Imagery Topo preset updates real SettingsRegistry values and checks the checkboxes visibly.
    const topoPreset = panel.element.querySelector<HTMLButtonElement>(`button[data-preset-id="imagery-topo"]`)!;
    topoPreset.click();
    expect(settings.get(VECTOR_LABEL_PLACES_ID)).toBe(true);
    expect(settings.get(VECTOR_LABEL_ROADS_ID)).toBe(true);
    expect(settings.get(VECTOR_CONTOURS_ID)).toBe(true);
    expect(settings.get(VECTOR_STYLE_ID)).toBe("topo-imagery");
    expect(roadLabelsBox.checked).toBe(true);

    // Switching vector provider updates the provider heading label.
    settings.set(VECTOR_PROVIDER_ID, "versatiles");
    const providerTitle = panel.element.querySelector<HTMLElement>(`[data-provider-id="openmaptiles"] .foss-earth-layer-provider__title`)!;
    expect(providerTitle.textContent).toBe("VersaTiles");

    // Clicking Off turns everything off cleanly.
    const offPreset = panel.element.querySelector<HTMLButtonElement>(`button[data-preset-id="off"]`)!;
    offPreset.click();
    expect(settings.get(VECTOR_LABEL_PLACES_ID)).toBe(false);
    expect(settings.get(VECTOR_CONTOURS_ID)).toBe(false);
    expect(placesBox.checked).toBe(false);

    panel.destroy();
    panel.element.remove();
  });
});

describe("Client-generated marching-squares elevation contours", () => {
  it("selects metric intervals by default, imperial intervals on request, and skips below z10", () => {
    expect(contourIntervalForZoom(9.5, "metric")).toBeNull();
    expect(contourIntervalForZoom(12, "metric")?.minorMeters).toBe(100);
    expect(contourIntervalForZoom(15.2, "metric")?.minorMeters).toBe(10);
    expect(contourIntervalForZoom(15.2, "metric")?.indexMeters).toBe(50);

    const imp = contourIntervalForZoom(15.2, "imperial");
    expect(imp?.minorDisplayStep).toBe(20);
    expect(imp?.minorMeters).toBeCloseTo(20 * 0.3048, 4);
  });

  it("extracts stitched contour lines and index labels from a terrain height grid", () => {
    const size = 21;
    const heights = new Float32Array(size * size);
    const cx = (size - 1) / 2;
    const cy = (size - 1) / 2;
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        const d2 = ((c - cx) / 6) ** 2 + ((r - cy) / 6) ** 2;
        heights[r * size + c] = 320 * Math.exp(-d2);
      }
    }

    const metric = extractContoursFromHeightGrid(heights, size, size, { zoom: 14.5, units: "metric" });
    expect(metric.lines.length).toBeGreaterThan(5);
    expect(metric.lines.some(l => l.index)).toBe(true);
    expect(metric.lines.every(l => l.elevationMeters > 0)).toBe(true);
    expect(metric.labels.some(l => l.text.endsWith(" m"))).toBe(true);

    const imperial = extractContoursFromHeightGrid(heights, size, size, { zoom: 14.5, units: "imperial" });
    expect(imperial.labels.some(l => l.text.endsWith(" ft"))).toBe(true);

    // Sea-level flat grid produces zero contours.
    const flatOcean = new Float32Array(size * size).fill(0);
    const oceanContours = extractContoursFromHeightGrid(flatOcean, size, size, { zoom: 14.5, units: "metric" });
    expect(oceanContours.lines).toHaveLength(0);

    // Contour mesh builder produces valid ECEF ribbons.
    const meshes = buildContourMeshes({ z: 14, x: 3948, y: 5895 }, metric.lines, metric.extent, 5, () => 250, 1.5, "topo-imagery");
    expect(meshes.length).toBeGreaterThan(0);
  });
});

describe("Manifest-gated static GNIS & PLSS clients (FEGN & FEPL codecs)", () => {
  function encodeFegnSample(): ArrayBuffer {
    const name = new TextEncoder().encode("Mount Rainier");
    const buf = new ArrayBuffer(16 + name.byteLength + 20);
    const u8 = new Uint8Array(buf);
    const dv = new DataView(buf);
    u8.set([0x46, 0x45, 0x47, 0x4e], 0); // FEGN
    dv.setUint16(4, 1, true);
    dv.setUint32(8, 1, true);
    dv.setUint32(12, name.byteLength, true);
    u8.set(name, 16);
    const recOff = 16 + name.byteLength;
    dv.setFloat32(recOff, -121.7603, true); // lonDeg
    dv.setFloat32(recOff + 4, 46.8523, true); // latDeg
    dv.setUint32(recOff + 8, 0, true); // nameOffset
    dv.setUint16(recOff + 12, name.byteLength, true); // nameLength
    dv.setUint8(recOff + 14, 0); // summit
    dv.setUint8(recOff + 15, 2); // rank
    dv.setInt16(recOff + 16, 4392, true); // elevationMeters
    return buf;
  }

  function encodeFeplSample(): ArrayBuffer {
    const label = new TextEncoder().encode("T29N R24W");
    const lineBytes = 2 + 2 * 4; // 1 polyline of 2 points
    const buf = new ArrayBuffer(16 + lineBytes + 4 + label.byteLength + 12);
    const u8 = new Uint8Array(buf);
    const dv = new DataView(buf);
    u8.set([0x46, 0x45, 0x50, 0x4c], 0); // FEPL
    dv.setUint16(4, 1, true);
    dv.setUint16(6, 4096, true);
    dv.setUint32(8, 1, true);
    dv.setUint32(12, 1, true);
    let off = 16;
    dv.setUint16(off, 2, true); off += 2;
    dv.setInt16(off, 100, true); off += 2;
    dv.setInt16(off, 200, true); off += 2;
    dv.setInt16(off, 3000, true); off += 2;
    dv.setInt16(off, 200, true); off += 2;
    dv.setUint32(off, label.byteLength, true); off += 4;
    u8.set(label, off); off += label.byteLength;
    dv.setInt16(off, 1500, true); off += 2;
    dv.setInt16(off, 1500, true); off += 2;
    dv.setUint32(off, 0, true); off += 4;
    dv.setUint16(off, label.byteLength, true);
    return buf;
  }

  it("decodes FEGN (GNIS) and FEPL (PLSS) binary tiles cleanly", () => {
    const gnis = decodeGnisTile(encodeFegnSample());
    expect(gnis).toHaveLength(1);
    expect(gnis[0].name).toBe("Mount Rainier");
    expect(gnis[0].category).toBe("summit");
    expect(gnis[0].elevationMeters).toBe(4392);
    expect(gnis[0].latDeg).toBeCloseTo(46.8523, 3);

    const plss = decodePlssTile(encodeFeplSample());
    expect(plss.extent).toBe(4096);
    expect(plss.lines).toHaveLength(1);
    expect(plss.lines[0]).toEqual(Int16Array.from([100, 200, 3000, 200]));
    expect(plss.labels).toEqual([{ x: 1500, y: 1500, text: "T29N R24W" }]);
  });

  it("gates tile requests on manifest.json with zero repeated 404s when unpublished", async () => {
    const missingFetch = vi.fn(async () => new Response(null, { status: 404 }));
    const offlineGnis = createStaticGnisClient({ baseUrl: "https://example.test/gnis", fetchFn: missingFetch });
    expect(offlineGnis.getForTile({ z: 12, x: 100, y: 100 })).toBeNull();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(offlineGnis.isUnavailable()).toBe(true);
    expect(offlineGnis.getForTile({ z: 12, x: 101, y: 100 })).toBeNull();
    expect(missingFetch).toHaveBeenCalledTimes(1);

    // Present manifest -> walks up quadtree and never requests tiles absent from manifest.
    const plssBuf = encodeFeplSample();
    const manifestFetch = vi.fn(async (url: string | URL | Request) => {
      const s = String(url);
      if (s.endsWith("/manifest.json")) {
        return new Response(JSON.stringify({ minZoom: 9, maxZoom: 9, tilePaths: ["9/123/183.bin"] }), { status: 200 });
      }
      if (s.endsWith("/9/123/183.bin")) {
        return new Response(plssBuf, { status: 200 });
      }
      return new Response(null, { status: 404 });
    });
    const plssClient = createStaticPlssClient({ baseUrl: "https://example.test/plss", fetchFn: manifestFetch });
    plssClient.getForTile({ z: 11, x: 123 * 4, y: 183 * 4 });
    await new Promise(resolve => setTimeout(resolve, 0));
    // Unlisted tile makes ZERO requests.
    expect(plssClient.getForTile({ z: 11, x: 999, y: 999 })).toBeNull();
    // Listed ancestor tile triggers fetch once and then returns cached data.
    expect(plssClient.getForTile({ z: 11, x: 123 * 4, y: 183 * 4 })).toBeNull();
    await new Promise(resolve => setTimeout(resolve, 0));
    const hit = plssClient.getForTile({ z: 11, x: 123 * 4 + 1, y: 183 * 4 + 1 });
    expect(hit?.tile).toEqual({ z: 9, x: 123, y: 183 });
    expect(hit?.data.labels[0]?.text).toBe("T29N R24W");
    expect(manifestFetch).toHaveBeenCalledTimes(2);
    plssClient.dispose();
  });
});

describe("Topo style, isolated transport/hydrography/park/PLSS geometry & opt-in shader plugins", () => {
  it("isolates roads, railways, and trails via kindFilter and builds unclipped outlines", () => {
    expect(roadKind("rail", "")).toBe("rail");
    expect(roadKind("track", "")).toBe("track");
    expect(roadDashed("rail", "default")).toBe(true);
    expect(roadDashed("track", "topo-imagery")).toBe(true);
    expect(labelItalic("place", "waterway")).toBe(true);
    expect(labelItalic("place", "landform")).toBe(true);
    expect(labelItalic("place", "city")).toBe(false);
    expect(labelColorCss("place", "waterway", "topo-imagery")).toBe("#8ce0ff");

    const tile = { z: 13, x: 1974, y: 2946 };
    const mixedTransport = [
      { kind: "primary" as const, brunnel: "" as const, layer: 0, narrow: false, lines: [Int16Array.from([400, 400, 2000, 400])] },
      { kind: "rail" as const, brunnel: "" as const, layer: 0, narrow: false, lines: [Int16Array.from([400, 800, 2000, 800])] },
      { kind: "track" as const, brunnel: "" as const, layer: 0, narrow: false, lines: [Int16Array.from([400, 1200, 2000, 1200])] },
    ];
    const onlyRoads = buildRoadMeshes(tile, mixedTransport, 4096, 13, 8, () => 250, 2, "default", k => k !== "rail" && k !== "track" && k !== "path");
    const onlyRails = buildRoadMeshes(tile, mixedTransport, 4096, 13, 8, () => 250, 2, "default", k => k === "rail");
    const onlyTrails = buildRoadMeshes(tile, mixedTransport, 4096, 13, 8, () => 250, 2, "default", k => k === "track" || k === "path");
    expect(onlyRoads).toHaveLength(1);
    expect(onlyRails).toHaveLength(1);
    expect(onlyTrails).toHaveLength(1);

    const waterways = buildWaterwayMeshes(tile, [{ kind: "river", intermittent: false, lines: [Int16Array.from([500, 500, 2000, 2000])] }], 4096, 12, 10, () => 250, 1.5, "topo-imagery");
    expect(waterways.length).toBeGreaterThan(0);

    // A ring completely along the tile clip border yields 0 shoreline ribbons (no tile-box artifacts).
    const boxOnly = buildWaterOutlineMeshes(tile, [{ intermittent: false, rings: [Int16Array.from([0, 0, 4096, 0, 4096, 4096, 0, 4096])] }], 4096, 12, 10, () => 250);
    expect(boxOnly).toHaveLength(0);

    // An interior lake ring produces shoreline ribbons.
    const lake = buildWaterOutlineMeshes(tile, [{ intermittent: false, rings: [Int16Array.from([1000, 1000, 2000, 1000, 2000, 2000, 1000, 2000])] }], 4096, 12, 10, () => 250);
    expect(lake.length).toBeGreaterThan(0);

    const parks = buildParkMeshes(tile, [{ kind: "national_park", rings: [Int16Array.from([800, 800, 3000, 800, 3000, 3000, 800, 3000])] }], 4096, 12, 10, () => 250, 2, "topo-imagery");
    expect(parks.length).toBeGreaterThan(0);

    const plss = buildPlssMeshes(tile, [Int16Array.from([500, 500, 3500, 500])], 4096, 10, () => 250, 2.5, "topo-imagery");
    expect(plss.length).toBeGreaterThan(0);
  });

  it("attaches opt-in TerrainHillshade and UsgsHydroOverlay dual GLSL/WGSL shader plugins", () => {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    const mat = new StandardMaterial("topo-test-mat", scene);

    expect(attachTerrainHillshade(mat)).toBe(true);
    expect(isTerrainHillshadeEnabled(scene)).toBe(false);
    expect(setTerrainHillshadeEnabled(scene, true)).toBe(true);
    expect(isTerrainHillshadeEnabled(scene)).toBe(true);

    const hydroPlugin = attachHydroOverlayPlugin(mat);
    expect(hydroPlugin).not.toBeNull();
    expect(hydroPlugin!.isCompatible(ShaderLanguage.GLSL)).toBe(true);
    expect(hydroPlugin!.isCompatible(ShaderLanguage.WGSL)).toBe(true);
    expect(hydroPlugin!.getCustomCode("fragment", ShaderLanguage.GLSL)?.CUSTOM_FRAGMENT_UPDATE_DIFFUSE).toContain("USGS_HYDRO_OVERLAY");
    expect(hydroPlugin!.getCustomCode("fragment", ShaderLanguage.WGSL)?.CUSTOM_FRAGMENT_UPDATE_DIFFUSE).toContain("USGS_HYDRO_OVERLAY");

    expect(usgsHydroTileUrl({ z: 12, x: 987, y: 1473 })).toBe(
      "https://basemap.nationalmap.gov/arcgis/rest/services/USGSHydroCached/MapServer/tile/12/1473/987",
    );
    expect(isTileInUsgsHydroBounds({ z: 12, x: 987, y: 1473 })).toBe(true);
    const clamped = resolveUsgsHydroTile({ z: 18, x: 1000, y: 2001 });
    expect(clamped.tile).toEqual({ z: 16, x: 250, y: 500 });
    expect(clamped.uvScale).toBe(0.25);

    mat.dispose();
    scene.dispose();
    engine.dispose();
  });
});
