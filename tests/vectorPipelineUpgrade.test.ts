import { describe, expect, it, vi } from "vitest";
import { geodeticToEcef } from "../src/camera/cameraMath.js";
import { installVectorDecodeWorkerKernel } from "../src/browser/vectorDecodeWorkerKernel.js";
import { createVectorDecodeWorkers } from "../src/browser/vectorDecodeWorkers.js";
import type { VectorDecodeWorkerPort, VectorDecodeWorkerReply, VectorDecodeWorkerRequest } from "../src/browser/vectorDecodeWorkerProtocol.js";
import { decodeBootstrapPlaces, DEFAULT_BOOTSTRAP_PLACES, encodeBootstrapPlaces } from "../src/vector/bootstrap.js";
import { declutter } from "../src/vector/declutter.js";
import { readVectorFlags, VECTOR_BORDERS_ID, vectorContentEnabled, type VectorFlags } from "../src/vector/flags.js";
import { buildBoundaryMeshes, vertexCount } from "../src/vector/geometry.js";
import { decodeOpenMapTile } from "../src/vector/openMapTiles.js";
import { tierQuotas } from "../src/vector/style.js";
import { resolveVectorProvider, VECTOR_PROVIDERS } from "../src/vector/tilejson.js";
import { facesCamera, MAX_MERCATOR_LAT, selectVectorTiles, type VectorView } from "../src/vector/tileMath.js";
import { encodeFeature, encodeLayer, encodeTile, lineGeometry, sampleOverlayTile, valueInt, valueString } from "./mvtFixture.js";

const DEG = Math.PI / 180;

function sampleBoundaryTile(): Uint8Array {
  const boundary = encodeLayer(
    "boundary",
    ["admin_level", "maritime", "disputed"],
    [valueInt(2), valueInt(4), valueInt(6), valueInt(0), valueInt(1)],
    [
      // Country border (admin_level = 2, land, undisputed)
      encodeFeature(2, [0, 0, 1, 3, 2, 3], lineGeometry([[100, 100], [1200, 100], [2400, 400]])),
      // State border (admin_level = 4, disputed)
      encodeFeature(2, [0, 1, 1, 3, 2, 4], lineGeometry([[200, 500], [1800, 500], [3200, 500]])),
      // County border (admin_level = 6)
      encodeFeature(2, [0, 2, 1, 3, 2, 3], lineGeometry([[300, 900], [1400, 900]])),
      // Maritime boundary (skipped by mesh builder)
      encodeFeature(2, [0, 0, 1, 4, 2, 3], lineGeometry([[0, 2000], [4000, 2000]])),
    ],
  );
  const aerodrome = encodeLayer(
    "aerodrome_label",
    ["class", "name", "iata"],
    [valueString("international"), valueString("Minneapolis–Saint Paul"), valueString("MSP")],
    [encodeFeature(1, [0, 0, 1, 1, 2, 2], lineGeometry([[2048, 2048]]))],
  );
  return encodeTile([boundary, aerodrome]);
}

function makeInMemoryWorkerPair(): { port: VectorDecodeWorkerPort; dispose(): void } {
  const scope = {
    onmessage: null as ((event: MessageEvent<VectorDecodeWorkerRequest>) => void) | null,
    postMessage(message: VectorDecodeWorkerReply): void {
      queueMicrotask(() => {
        port.onmessage?.({ data: message } as MessageEvent<VectorDecodeWorkerReply>);
      });
    },
  };
  const kernel = installVectorDecodeWorkerKernel({ scope, onError: () => undefined });
  const port: VectorDecodeWorkerPort = {
    onmessage: null,
    onerror: null,
    postMessage(message: VectorDecodeWorkerRequest): void {
      queueMicrotask(() => {
        scope.onmessage?.({ data: message } as MessageEvent<VectorDecodeWorkerRequest>);
      });
    },
    terminate(): void {
      kernel.dispose();
    },
  };
  return { port, dispose: () => kernel.dispose() };
}

describe("borders, multi-zoom oblique frustum, bootstrap, declutter & worker decode", () => {
  it("decodes country/state/county boundaries, skips maritime in geometry, and respects zoom visibility", () => {
    const decoded = decodeOpenMapTile(sampleBoundaryTile());
    expect(decoded.boundaries).toHaveLength(3);
    expect(decoded.boundaries.map(b => b.adminLevel)).toEqual([2, 4, 6]);
    expect(decoded.boundaries[1].disputed).toBe(true);
    expect(decoded.boundaries.every(b => !b.maritime)).toBe(true);
    expect(decoded.places.some(p => p.kind === "aerodrome" && p.name.includes("Minneapolis"))).toBe(true);

    // At z=3 only country (admin_level=2) is shown (maritime skipped).
    const z3 = buildBoundaryMeshes({ z: 3, x: 2, y: 3 }, decoded.boundaries, 4096, 3, 2500, () => 0);
    expect(z3).toHaveLength(1);
    expect(vertexCount(z3)).toBeGreaterThanOrEqual(4);

    // At z=8 country + state + county are all built (disputed state border dashed into multiple segments).
    const z8 = buildBoundaryMeshes({ z: 8, x: 60, y: 90 }, decoded.boundaries, 4096, 8, 200, () => 0);
    expect(z8.length).toBeGreaterThanOrEqual(3);

    const flags: VectorFlags = {
      roads: false, borders: false, buildings: false, labels: false, pois: false,
      buildingsOverPhotorealistic: false, photorealistic: false, density: "balanced", roadLift: 2,
    };
    readVectorFlags({ has: id => id === VECTOR_BORDERS_ID, get: id => id === VECTOR_BORDERS_ID }, false, flags);
    expect(flags.borders).toBe(true);
    expect(vectorContentEnabled(flags)).toBe(true);
  });

  it("selects multi-zoom oblique frustum tiles and widens for Panini horizontal scale", () => {
    const oblique: VectorView = {
      latDeg: 44.98, lonDeg: -93.26, headingDeg: 0, pitchDeg: 18, distanceMeters: 4_000,
      fovRad: 1.0, viewportWidthPx: 1280, viewportHeightPx: 720,
    };
    const tiles = selectVectorTiles(oblique, 12, { minZoom: 0, maxZoom: 14, maxTiles: 36 });
    const zooms = new Set(tiles.map(t => t.z));
    expect(tiles.length).toBeGreaterThan(4);
    expect(tiles.length).toBeLessThanOrEqual(36);
    expect(zooms.size).toBeGreaterThanOrEqual(2);
    expect(Math.max(...zooms)).toBe(12);
    expect(Math.min(...zooms)).toBeLessThan(12);

    const normal = selectVectorTiles({ ...oblique, pitchDeg: 55, paniniHorizontalScale: 1 }, 11, { minZoom: 0, maxZoom: 14, maxTiles: 36 });
    const panini = selectVectorTiles({ ...oblique, pitchDeg: 55, paniniHorizontalScale: 1.4 }, 11, { minZoom: 0, maxZoom: 14, maxTiles: 36 });
    expect(panini.length).toBeGreaterThanOrEqual(normal.length);
  });

  it("culls below-horizon and antipodal points on the WGS84 ellipsoid", () => {
    const eye = geodeticToEcef(45 * DEG, -93 * DEG, 50_000);
    const nadir = geodeticToEcef(45 * DEG, -93 * DEG, 0);
    const nearby = geodeticToEcef(46 * DEG, -93 * DEG, 0);
    const overHorizon = geodeticToEcef(60 * DEG, -93 * DEG, 0);
    const antipode = geodeticToEcef(-45 * DEG, 87 * DEG, 0);
    expect(facesCamera(nadir, eye)).toBe(true);
    expect(facesCamera(nearby, eye)).toBe(true);
    expect(facesCamera(overHorizon, eye)).toBe(false);
    expect(facesCamera(antipode, eye)).toBe(false);
  });

  it("round-trips FEGB v1 bootstrap catalogue and covers polar latitudes beyond Web Mercator", () => {
    const encoded = encodeBootstrapPlaces(DEFAULT_BOOTSTRAP_PLACES);
    const decoded = decodeBootstrapPlaces(encoded);
    expect(decoded).toHaveLength(DEFAULT_BOOTSTRAP_PLACES.length);
    const polar = decoded.filter(p => Math.abs(p.latDeg) > MAX_MERCATOR_LAT);
    expect(polar.length).toBeGreaterThanOrEqual(2);
    const southPole = polar.find(p => p.name.includes("NZSP"));
    expect(southPole).toBeDefined();
    expect(southPole!.latDeg).toBeLessThan(-89);
  });

  it("protects structural hierarchy tiers, respects quotas, and excludes UI boxes in flat-grid declutter", () => {
    const quotas = tierQuotas(7, 20);
    const kept = declutter(
      [
        { id: "country", x: 100, y: 100, width: 80, height: 22, priority: 90, tier: "macro" },
        { id: "poi-under", x: 105, y: 102, width: 50, height: 14, priority: 95, tier: "detail" },
        { id: "under-toolbar", x: 500, y: 690, width: 70, height: 18, priority: 98, tier: "macro" },
        { id: "clear-city", x: 300, y: 200, width: 64, height: 18, priority: 60, tier: "regional" },
      ],
      20,
      4,
      new Set(),
      [{ id: "toolbar", x: 500, y: 695, width: 400, height: 48, priority: 1_000_000 }],
      { quotas },
    );
    expect(kept).toContain("country");
    expect(kept).not.toContain("poi-under");
    expect(kept).not.toContain("under-toolbar");
    expect(kept).toContain("clear-city");
  });

  it("resolves provider-agnostic vector specs with OpenFreeMap default", () => {
    expect(resolveVectorProvider().id).toBe("openfreemap");
    expect(resolveVectorProvider("versatiles").id).toBe("versatiles");
    expect(resolveVectorProvider("unknown-provider").id).toBe("openfreemap");
    expect(VECTOR_PROVIDERS.openfreemap.schema).toBe("openmaptiles");
  });

  it("decodes MVT tiles off-main-thread via worker kernel/pool and falls back cleanly when workers=0", async () => {
    const sample = sampleOverlayTile();
    const timers = {
      setTimeout: (cb: () => void, ms: number) => setTimeout(cb, ms),
      clearTimeout: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>),
    };
    const pairs: Array<{ dispose(): void }> = [];
    const workers = createVectorDecodeWorkers({
      createWorker: () => {
        const pair = makeInMemoryWorkerPair();
        pairs.push(pair);
        return pair.port;
      },
      workers: () => 2,
      timers,
      nowMs: () => Date.now(),
      idleMs: 10_000,
      onError: vi.fn(),
    });
    const decoded = await workers.decode(sample, { priority: 1, signal: new AbortController().signal });
    expect(decoded.roads).toHaveLength(1);
    expect(decoded.buildings).toHaveLength(1);
    expect(workers.stats().completed).toBe(1);
    expect(workers.stats().pageDecodes).toBe(0);
    workers.dispose();
    for (const pair of pairs) pair.dispose();

    const fallback = createVectorDecodeWorkers({
      createWorker: () => null,
      workers: () => 0,
      timers,
      nowMs: () => Date.now(),
      idleMs: 10_000,
      onError: vi.fn(),
    });
    const decodedOnPage = await fallback.decode(sample, { priority: 1, signal: new AbortController().signal });
    expect(decodedOnPage.roads).toHaveLength(1);
    expect(fallback.stats().pageDecodes).toBe(1);
    fallback.dispose();
  });
});
