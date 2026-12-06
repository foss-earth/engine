import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildBuildingMeshes, buildRoadMeshes, meshBytes, vertexCount } from "../src/vector/geometry.js";
import { decodeOpenMapTile, openMapTileBytes } from "../src/vector/openMapTiles.js";
import { createVectorClient, type VectorFetch } from "../src/vector/client.js";
import type { VectorView } from "../src/vector/tileMath.js";

const minneapolis = new Uint8Array(readFileSync(new URL("./fixtures/openfreemap-minneapolis-z14.pbf", import.meta.url)));

describe("vector overlay budget", () => {
  it("measures decode, memory, geometry, and fetch counts", async () => {
    const started = performance.now();
    const tile = decodeOpenMapTile(minneapolis);
    const decodeMs = performance.now() - started;
    const tileBytes = openMapTileBytes(tile);
    const roads = buildRoadMeshes({ z: 14, x: 3947, y: 5895 }, tile.roads, tile.extent, 16, 0.4, () => 250);
    const buildings = buildBuildingMeshes({ z: 14, x: 3947, y: 5895 }, tile.buildings, tile.extent, () => 250);
    const geometryBytes = meshBytes(roads) + meshBytes(buildings);
    let fetches = 0;
    const fetch: VectorFetch = (url, init) => {
      fetches += 1;
      if (!String(url).includes(".pbf")) {
        return Promise.resolve({
          ok: true, status: 200,
          text: async () => JSON.stringify({ tiles: ["https://tiles.openfreemap.org/planet/{z}/{x}/{y}.pbf"], minzoom: 0, maxzoom: 14 }),
          arrayBuffer: async () => new ArrayBuffer(0),
        });
      }
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    };
    const view: VectorView = {
      latDeg: 44.98, lonDeg: -93.26, headingDeg: 0, pitchDeg: 60, distanceMeters: 5_000,
      fovRad: 1, viewportWidthPx: 800, viewportHeightPx: 800,
    };
    const client = createVectorClient({ fetch, nowMs: () => 0, after: () => () => {}, limits: { maxInflight: 4, maxTiles: 32 } });
    client.setView(view);
    client.update();
    const fetchesWhenOff = fetches;
    client.setEnabled(true);
    client.update();
    for (let i = 0; i < 8; i++) await Promise.resolve();
    const measurement = {
      decodeMs: Math.round(decodeMs * 10) / 10,
      tileBytes,
      roads: tile.roads.length,
      buildings: tile.buildings.length,
      pois: tile.pois.length,
      places: tile.places.length,
      roadVertices: vertexCount(roads),
      buildingVertices: vertexCount(buildings),
      geometryBytes,
      fetchesWhenOff,
      inflight: client.stats().inflight,
      fetchesStarted: client.stats().fetchesStarted,
    };
    console.info(`openfreemap vector benchmark ${JSON.stringify(measurement)}`);
    expect(decodeMs).toBeLessThan(500);
    expect(tileBytes).toBeLessThan(2_000_000);
    expect(geometryBytes).toBeLessThan(8_000_000);
    expect(fetchesWhenOff).toBe(0);
    expect(client.stats().inflight).toBeLessThanOrEqual(4);
    expect(measurement.roadVertices).toBeGreaterThan(0);
    expect(measurement.buildingVertices).toBeGreaterThan(0);
    client.dispose();
  });
});
