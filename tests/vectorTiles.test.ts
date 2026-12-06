import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { decodeOpenMapTile } from "../src/vector/openMapTiles.js";
import { createHeightField } from "../src/vector/heightField.js";
import { declutter } from "../src/vector/declutter.js";
import { buildBuildingMeshes, buildRoadMeshes, vertexCount, writeBillboardQuad } from "../src/vector/geometry.js";
import { triangleArea, triangulateFootprint } from "../src/vector/triangulate.js";
import { idealZoom, lonLatToTile, selectVectorTiles, tileKey, type VectorView } from "../src/vector/tileMath.js";
import { createVectorClient, type VectorFetch } from "../src/vector/client.js";
import { buildingsShown, readVectorFlags, vectorContentEnabled, type VectorFlags } from "../src/vector/flags.js";
import { parseTileJson } from "../src/vector/tilejson.js";
import { encodeFeature, encodeLayer, encodeTile, lineGeometry, sampleOverlayTile, valueBool, valueInt, valueString } from "./mvtFixture.js";

const rural = new Uint8Array(readFileSync(new URL("./fixtures/openfreemap-rural-z14.pbf", import.meta.url)));
const minneapolis = new Uint8Array(readFileSync(new URL("./fixtures/openfreemap-minneapolis-z14.pbf", import.meta.url)));

function view(partial: Partial<VectorView> = {}): VectorView {
  return {
    latDeg: 44.98, lonDeg: -93.26, headingDeg: 0, pitchDeg: 70, distanceMeters: 800,
    fovRad: 1, viewportWidthPx: 800, viewportHeightPx: 800, ...partial,
  };
}

describe("OpenFreeMap vector tiles", () => {
  it("decodes a hand-built road, a building, and drops a hidden footprint and a clutter point", () => {
    const tile = decodeOpenMapTile(sampleOverlayTile());
    expect(tile.roads).toHaveLength(1);
    expect(tile.roads[0].kind).toBe("motorway");
    expect(tile.buildings).toHaveLength(1);
    expect(tile.buildings[0].height).toBe(20);
    const filtered = decodeOpenMapTile(encodeTile([
      encodeLayer("transportation", ["class"], [valueString("minor")], [
        encodeFeature(2, [0, 0], lineGeometry([[0, 0], [10, 0]])),
      ]),
      encodeLayer("building", ["hide_3d", "render_height"], [valueBool(true), valueInt(12)], [
        encodeFeature(3, [0, 0, 1, 1], lineGeometry([[0, 0], [8, 0], [8, 8], [0, 8]], true)),
      ]),
      encodeLayer("poi", ["class", "name"], [valueString("waste_basket"), valueString("Cafe"), valueString("restaurant")], [
        encodeFeature(1, [0, 0, 1, 1], lineGeometry([[1, 1]])),
        encodeFeature(1, [0, 2, 1, 1], lineGeometry([[2, 2]])),
      ]),
      encodeLayer("place", ["class", "name", "rank"], [valueString("city"), valueString("Minneapolis"), valueInt(1)], [
        encodeFeature(1, [0, 0, 1, 1, 2, 2], lineGeometry([[3, 3]])),
      ]),
    ]));
    expect(filtered.roads[0].kind).toBe("residential");
    expect(filtered.buildings).toHaveLength(0);
    expect(filtered.pois.map(poi => poi.name)).toEqual(["Cafe"]);
    expect(filtered.places[0].name).toBe("Minneapolis");
  });

  it("decodes the rural Kansas and Minneapolis fixtures", () => {
    const country = decodeOpenMapTile(rural);
    expect(country.extent).toBe(4096);
    expect(country.roads.length).toBeGreaterThan(0);
    expect(country.buildings.length).toBeGreaterThan(10);
    expect(country.places.some(place => place.name.length > 0)).toBe(true);
    expect(country.pois.length).toBeGreaterThan(5);
    const city = decodeOpenMapTile(minneapolis);
    expect(city.roads.length).toBeGreaterThan(100);
    expect(city.buildings.length).toBeGreaterThan(50);
    expect(city.pois.length).toBeGreaterThan(40);
    expect(city.places.length).toBeGreaterThan(0);
    expect(city.pois.some(poi => poi.kind === "waste_basket" || poi.kind === "bicycle_parking")).toBe(false);
  });

  it("triangulates a square, an L, and a square with a hole", () => {
    const square = triangulateFootprint(Int16Array.from([0, 0, 10, 0, 10, 10, 0, 10]), []);
    expect(square).not.toBeNull();
    expect(triangleArea(square!)).toBeCloseTo(100, 4);
    const ell = triangulateFootprint(Int16Array.from([0, 0, 3, 0, 3, 1, 1, 1, 1, 2, 0, 2]), []);
    expect(triangleArea(ell!)).toBeCloseTo(4, 4);
    const hole = triangulateFootprint(Int16Array.from([0, 0, 10, 0, 10, 10, 0, 10]), [Int16Array.from([4, 4, 6, 4, 6, 6, 4, 6])]);
    expect(triangleArea(hole!)).toBeGreaterThan(90);
    expect(triangleArea(hole!)).toBeLessThan(99);
  });

  it("selects a street tile, coarsens an orbital view, and wraps the antimeridian", () => {
    const here = lonLatToTile(-93.265, 44.9778, 14);
    expect(here.x).toBe(3947);
    expect(here.y).toBe(5895);
    const close = selectVectorTiles(view({ distanceMeters: 400 }), 16, { minZoom: 0, maxZoom: 14, maxTiles: 32 });
    expect(close[0].z).toBe(14);
    expect(idealZoom(view({ distanceMeters: 600, fovRad: Math.PI / 3, viewportHeightPx: 800 }))).toBeGreaterThan(14);
    const far = selectVectorTiles(view({ distanceMeters: 12_000_000, pitchDeg: 30 }), 2, { minZoom: 0, maxZoom: 14, maxTiles: 8 });
    expect(far.length).toBeGreaterThan(0);
    expect(far.length).toBeLessThanOrEqual(8);
    expect(Math.max(...far.map(tile => tile.z))).toBeLessThanOrEqual(6);
    const span = 2 ** 14;
    const edgeX = 3946;
    const edge = selectVectorTiles(
      view({ lonDeg: ((edgeX + 0.08) / span) * 360 - 180, latDeg: 44.982, headingDeg: 270, pitchDeg: 35, distanceMeters: 240, fovRad: 0.8 }),
      14,
      { minZoom: 0, maxZoom: 14, maxTiles: 16 },
    );
    const edgeXs = new Set(edge.map(tile => tile.x));
    expect(edge[0].z).toBe(14);
    expect(edgeXs.has(edgeX)).toBe(true);
    expect(edgeXs.has(edgeX - 1)).toBe(true);
    const seam = selectVectorTiles(view({ latDeg: 0, lonDeg: 179.9, distanceMeters: 2_000_000, pitchDeg: 40 }), 4, { minZoom: 0, maxZoom: 14, maxTiles: 16 });
    const xs = new Set(seam.map(tile => tile.x));
    expect(xs.size).toBeGreaterThan(1);
    expect(seam.map(tileKey).length).toBe(new Set(seam.map(tileKey)).size);
  });

  it("drapes a road ribbon and a sloped footprint", () => {
    const tile = decodeOpenMapTile(sampleOverlayTile());
    const roads = buildRoadMeshes({ z: 14, x: 1, y: 1 }, tile.roads, tile.extent, 15, 0.5, () => 20);
    expect(vertexCount(roads)).toBe(4);
    let samples = 0;
    const spike = buildRoadMeshes(
      { z: 14, x: 1, y: 1 },
      [{ kind: "residential", brunnel: "", layer: 0, narrow: false, lines: [Int16Array.from([0, 100, 2048, 100, 4096, 100])] }],
      4096,
      15,
      0.4,
      () => {
        samples += 1;
        return samples === 2 ? 80 : 20;
      },
    );
    const spikeRadii: number[] = [];
    for (const mesh of spike) {
      for (let i = 0; i < mesh.positions.length; i += 3) {
        spikeRadii.push(Math.hypot(mesh.positions[i] + mesh.origin.x, mesh.positions[i + 1] + mesh.origin.y, mesh.positions[i + 2] + mesh.origin.z));
      }
    }
    expect(Math.max(...spikeRadii) - Math.min(...spikeRadii)).toBeLessThan(25);
    const ribbon = [{ kind: "residential" as const, brunnel: "" as const, layer: 0, narrow: false, lines: [Int16Array.from([0, 100, 4096, 100])] }];
    const radiusOf = (lift: number): number => {
      const mesh = buildRoadMeshes({ z: 14, x: 1, y: 1 }, ribbon, 4096, 15, 0.4, () => 20, lift)[0];
      let sum = 0;
      let count = 0;
      for (let i = 0; i < mesh.positions.length; i += 3) {
        sum += Math.hypot(mesh.positions[i] + mesh.origin.x, mesh.positions[i + 1] + mesh.origin.y, mesh.positions[i + 2] + mesh.origin.z);
        count += 1;
      }
      return sum / count;
    };
    expect(radiusOf(10) - radiusOf(0)).toBeGreaterThan(9);
    expect(radiusOf(10) - radiusOf(0)).toBeLessThan(11);
    const flat = buildBuildingMeshes({ z: 14, x: 1, y: 1 }, tile.buildings, tile.extent, () => 100);
    expect(vertexCount(flat)).toBeGreaterThanOrEqual(8);
    const sloped = buildBuildingMeshes({ z: 14, x: 3947, y: 5895 }, tile.buildings, tile.extent, lat => lat * 1000);
    const radii: number[] = [];
    for (const mesh of sloped) {
      for (let i = 0; i < mesh.positions.length; i += 3) {
        radii.push(Math.hypot(mesh.positions[i] + mesh.origin.x, mesh.positions[i + 1] + mesh.origin.y, mesh.positions[i + 2] + mesh.origin.z));
      }
    }
    expect(Math.max(...radii) - Math.min(...radii)).toBeGreaterThan(5);
  });

  it("keeps the higher label, and a label that is already showing", () => {
    const first = declutter([
      { id: "a", x: 0, y: 0, width: 40, height: 16, priority: 10 },
      { id: "b", x: 10, y: 0, width: 40, height: 16, priority: 12 },
    ], 4, 2, new Set());
    expect(first).toEqual(["b"]);
    const sticky = declutter([
      { id: "a", x: 0, y: 0, width: 40, height: 16, priority: 10 },
      { id: "b", x: 10, y: 0, width: 40, height: 16, priority: 12 },
    ], 4, 2, new Set(["a"]));
    expect(sticky[0]).toBe("a");
    const blocked = declutter([
      { id: "c", x: 0, y: 0, width: 20, height: 12, priority: 50 },
    ], 4, 2, new Set(), [{ id: "icon", x: 0, y: 0, width: 18, height: 18, priority: 1 }]);
    expect(blocked).toEqual([]);
  });

  it("interpolates a height field", () => {
    const field = createHeightField({ west: 0, south: 0, east: 2, north: 2 }, 2, 2, (lat, lon) => lon + lat);
    expect(field(1, 1)).toBeGreaterThan(0);
    expect(field(1, 1)).toBeLessThan(4);
  });

  it("faces a billboard toward the eye without allocating a new buffer", () => {
    const out = new Float32Array(12);
    writeBillboardQuad({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 1000, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }, 2, 3, 5, 0, out, 0);
    for (let i = 0; i < 12; i += 3) expect(out[i]).toBeCloseTo(5, 4);
    const ys = [out[1], out[4], out[7], out[10]];
    const zs = [out[2], out[5], out[8], out[11]];
    expect(Math.max(...ys) - Math.min(...ys)).toBeCloseTo(4, 3);
    expect(Math.max(...zs) - Math.min(...zs)).toBeCloseTo(6, 3);
    writeBillboardQuad({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 1000, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }, 2, 3, 5, 0, out, 0);
    expect(out.length).toBe(12);
  });

  it("reads overlay flags only when the setting exists", () => {
    const out: VectorFlags = {
      roads: true, buildings: true, labels: true, pois: true, buildingsOverPhotorealistic: true, photorealistic: false, density: "dense", roadLift: 2,
    };
    readVectorFlags({ has: () => false, get: () => true }, true, out);
    expect(vectorContentEnabled(out)).toBe(false);
    expect(buildingsShown(out)).toBe(false);
    readVectorFlags({
      has: () => true,
      get: id => id === "map.vector.buildings" || id === "map.vector.density" ? (id.endsWith("density") ? "sparse" : true) : false,
    }, true, out);
    expect(out.buildings).toBe(true);
    expect(out.density).toBe("sparse");
    expect(buildingsShown(out)).toBe(false);
    expect(parseTileJson({ tiles: ["https://tiles.openfreemap.org/planet/{z}/{x}/{y}.pbf"], minzoom: 0, maxzoom: 14 })?.maxZoom).toBe(14);
  });
});

describe("the vector tile client", () => {
  const tilejson = {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ tiles: ["https://tiles.openfreemap.org/planet/{z}/{x}/{y}.pbf"], minzoom: 0, maxzoom: 14 }),
    arrayBuffer: async () => new ArrayBuffer(0),
  };

  async function flush(): Promise<void> {
    for (let i = 0; i < 40; i++) await Promise.resolve();
  }

  it("fetches nothing until a layer is on, and nothing while suspended", async () => {
    const fetch = viFetch();
    const client = createVectorClient({ fetch: fetch.fn, nowMs: () => 0, after: () => () => {} });
    client.setView(view());
    client.update();
    await flush();
    expect(fetch.calls).toBe(0);
    client.setEnabled(true);
    client.setSuspended(true);
    client.update();
    await flush();
    expect(fetch.calls).toBe(0);
    client.dispose();
  });

  it("caps concurrent downloads at 4 and keeps the street zoom", async () => {
    let pbf = 0;
    const fetch: VectorFetch = (url, init) => {
      if (!String(url).includes(".pbf")) return Promise.resolve(tilejson);
      pbf += 1;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    };
    const client = createVectorClient({
      fetch, nowMs: () => 0, after: () => () => {},
      limits: { maxInflight: 4, maxTiles: 32 },
    });
    client.setEnabled(true);
    client.setView(view({ distanceMeters: 8_000, fovRad: 1.1, pitchDeg: 45 }));
    client.update();
    await flush();
    expect(client.tiles().length).toBeGreaterThan(4);
    expect(pbf).toBe(4);
    expect(client.stats().inflight).toBeLessThanOrEqual(4);
    expect(client.tiles().some(tile => tile.z >= 10)).toBe(true);
    client.dispose();
  });

  it("retries at 200, 400 and 800 ms, then stops", async () => {
    let now = 0;
    const delays: number[] = [];
    const timers: { at: number; run: () => void; done: boolean }[] = [];
    let pbf = 0;
    const fetch: VectorFetch = async (url) => {
      if (!String(url).includes(".pbf")) return tilejson;
      pbf += 1;
      return { ok: false, status: 503, text: async () => "", arrayBuffer: async () => new ArrayBuffer(0) };
    };
    const client = createVectorClient({
      fetch,
      nowMs: () => now,
      after: (run, delay) => {
        delays.push(delay);
        timers.push({ at: now + delay, run, done: false });
        return () => undefined;
      },
      limits: { maxAttempts: 4, retryBaseMs: 200, maxTiles: 1, maxInflight: 2 },
    });
    client.setEnabled(true);
    client.setView(view({ distanceMeters: 400 }));
    client.update();
    await flush();
    expect(pbf).toBe(1);
    for (const delay of [200, 400, 800]) {
      expect(delays).toContain(delay);
      now += delay;
      for (const timer of timers) if (!timer.done && timer.at <= now) {
        timer.done = true;
        timer.run();
      }
      await flush();
    }
    const after = pbf;
    now += 10_000;
    for (const timer of timers) if (!timer.done && timer.at <= now) {
      timer.done = true;
      timer.run();
    }
    client.update();
    await flush();
    expect(pbf).toBe(after);
    expect(pbf).toBe(4);
    client.dispose();
  });

  it("holds at most the resident cap and aborts a tile that leaves the view", async () => {
    let started = false;
    let aborted = false;
    const fetch: VectorFetch = (url, init) => {
      if (!String(url).includes(".pbf")) return Promise.resolve(tilejson);
      started = true;
      init.signal.addEventListener("abort", () => { aborted = true; });
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    };
    const seen = view({ distanceMeters: 400 });
    const client = createVectorClient({ fetch, nowMs: () => 0, after: () => () => {}, limits: { maxTiles: 1, maxInflight: 2, maxResidentTiles: 2 } });
    client.setEnabled(true);
    client.setView(seen);
    client.update();
    await flush();
    expect(started).toBe(true);
    expect(aborted).toBe(false);
    client.setView(view({ lonDeg: 20, distanceMeters: 400 }));
    client.update();
    expect(aborted).toBe(true);
    client.dispose();
  });

  it("evicts tiles beyond the resident cap", async () => {
    const fetch: VectorFetch = async (url) => {
      if (!String(url).includes(".pbf")) return tilejson;
      const bytes = sampleOverlayTile();
      return { ok: true, status: 200, text: async () => "", arrayBuffer: async () => bytes.slice().buffer };
    };
    const client = createVectorClient({
      fetch, nowMs: () => 0, after: () => () => {},
      limits: { maxResidentTiles: 2, maxTiles: 1, maxInflight: 2, maxAttempts: 2 },
    });
    client.setEnabled(true);
    for (const lon of [0, 40, 80, 120]) {
      client.setView(view({ lonDeg: lon, distanceMeters: 400 }));
      client.update();
      await flush();
    }
    expect(client.stats().cacheEntries).toBeLessThanOrEqual(2);
    expect(client.stats().fetchesStarted).toBeGreaterThan(2);
    client.dispose();
  });
});

function viFetch(): { fn: VectorFetch; calls: number } {
  const state = { calls: 0 };
  const fn: VectorFetch = () => {
    state.calls += 1;
    return Promise.resolve({ ok: true, status: 200, text: async () => "{}", arrayBuffer: async () => new ArrayBuffer(0) });
  };
  return { fn, get calls() { return state.calls; } };
}
