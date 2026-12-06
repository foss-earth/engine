import { NullEngine, Scene } from "@babylonjs/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createVectorOverlay } from "../src/babylon/vector/vectorOverlay.js";
import type { VectorFlags } from "../src/vector/flags.js";
import type { VectorFetch } from "../src/vector/client.js";
import { decodeOpenMapTile } from "../src/vector/openMapTiles.js";
import type { VectorView } from "../src/vector/tileMath.js";
import { encodeFeature, encodeLayer, encodeTile, lineGeometry, sampleOverlayTile, valueInt, valueString } from "./mvtFixture.js";

const engines: NullEngine[] = [];
afterEach(() => { for (const engine of engines.splice(0)) engine.dispose(); });

function scene(): Scene {
  const engine = new NullEngine();
  engines.push(engine);
  return new Scene(engine);
}

function makeFlags(partial: Partial<VectorFlags> = {}): VectorFlags {
  return {
    roads: false, borders: false, buildings: false, labels: false, pois: false,
    buildingsOverPhotorealistic: false, photorealistic: false, density: "balanced", roadLift: 2,
    ...partial,
  };
}

function view(partial: Partial<VectorView> = {}): VectorView {
  return {
    latDeg: 44.98, lonDeg: -93.26, headingDeg: 0, pitchDeg: 70, distanceMeters: 700,
    fovRad: 1, viewportWidthPx: 800, viewportHeightPx: 800,
    ...partial,
  };
}

function sampleTileWithBorders(): Uint8Array {
  const roads = encodeLayer("transportation", ["class"], [valueString("motorway")], [
    encodeFeature(2, [0, 0], lineGeometry([[100, 100], [400, 100]])),
  ]);
  const borders = encodeLayer("boundary", ["admin_level", "maritime", "disputed"], [valueInt(2), valueInt(0)], [
    encodeFeature(2, [0, 0, 1, 1, 2, 1], lineGeometry([[100, 200], [2000, 200], [3800, 400]])),
  ]);
  const buildings = encodeLayer("building", ["render_height"], [valueInt(20)], [
    encodeFeature(3, [0, 0], lineGeometry([[10, 10], [40, 10], [40, 40], [10, 40]], true)),
  ]);
  return encodeTile([roads, borders, buildings]);
}

async function flush(): Promise<void> {
  for (let i = 0; i < 16; i++) await Promise.resolve();
}

describe("vector overlay", () => {
  it("draws roads only after they are turned on, hides buildings on photorealistic tiles, and disposes", async () => {
    const target = scene();
    const flags = makeFlags();
    const calls = { n: 0 };
    const tile = sampleOverlayTile();
    const fetch: VectorFetch = async (url) => {
      calls.n += 1;
      if (!String(url).includes(".pbf")) {
        return {
          ok: true, status: 200,
          text: async () => JSON.stringify({ tiles: ["https://tiles.openfreemap.org/planet/{z}/{x}/{y}.pbf"], minzoom: 0, maxzoom: 14 }),
          arrayBuffer: async () => new ArrayBuffer(0),
        };
      }
      return { ok: true, status: 200, text: async () => "", arrayBuffer: async () => tile.slice().buffer };
    };
    const requestRender = vi.fn();
    const overlay = createVectorOverlay({
      scene: target,
      parent: null,
      canvas: null,
      requestRender,
      sampleHeight: () => 25,
      preciseHeight: () => true,
      surfaceRevision: () => 1,
      onDownloadBytes: () => undefined,
      getView: (out) => { Object.assign(out, view()); return true; },
      getFlags: (out) => Object.assign(out, flags),
      isSuspended: () => false,
      getCamera: () => null,
      getWorldMatrix: () => null,
      nowMs: () => 0,
      after: () => () => undefined,
      fetch,
    });
    overlay.update(1);
    await flush();
    expect(calls.n).toBe(0);

    flags.buildings = true;
    flags.photorealistic = true;
    overlay.update(2);
    await flush();
    expect(calls.n).toBe(0);
    expect(overlay.stats().buildingVertices).toBe(0);

    flags.buildings = false;
    flags.photorealistic = false;
    flags.roads = true;
    overlay.update(3);
    await flush();
    overlay.update(4);
    expect(overlay.stats().roadVertices).toBeGreaterThanOrEqual(4);
    const road = target.meshes.find(mesh => mesh.name.startsWith("vector-roads-"));
    expect(road?.isPickable).toBe(false);
    expect(road?.metadata?.mapSurface).toBeUndefined();
    expect(road?.metadata?.poi).toBeUndefined();

    flags.buildings = true;
    overlay.update(5);
    expect(overlay.stats().buildingVertices).toBeGreaterThanOrEqual(8);
    expect(target.meshes.some(mesh => mesh.name.startsWith("vector-buildings-"))).toBe(true);

    flags.photorealistic = true;
    overlay.update(6);
    expect(overlay.stats().buildingVertices).toBe(0);
    expect(overlay.stats().roadVertices).toBeGreaterThanOrEqual(4);

    overlay.dispose();
    expect(target.getTransformNodeByName("vector-overlay")).toBeNull();
    expect(target.meshes.some(mesh => mesh.name.startsWith("vector-"))).toBe(false);
  });

  it("renders borders via async decodeTile, avoids renderingGroupId 3, and recovers after invalidate()", async () => {
    const target = scene();
    const flags = makeFlags({ borders: true });
    const tile = sampleTileWithBorders();
    const decodeTile = vi.fn(async (bytes: Uint8Array) => decodeOpenMapTile(bytes));
    const fetch: VectorFetch = async (url) => {
      if (!String(url).includes(".pbf")) {
        return {
          ok: true, status: 200,
          text: async () => JSON.stringify({ tiles: ["https://tiles.openfreemap.org/planet/{z}/{x}/{y}.pbf"], minzoom: 0, maxzoom: 14 }),
          arrayBuffer: async () => new ArrayBuffer(0),
        };
      }
      return { ok: true, status: 200, text: async () => "", arrayBuffer: async () => tile.slice().buffer };
    };
    const overlay = createVectorOverlay({
      scene: target,
      parent: null,
      canvas: null,
      requestRender: vi.fn(),
      sampleHeight: () => 0,
      preciseHeight: () => true,
      surfaceRevision: () => 1,
      getView: (out) => { Object.assign(out, view({ distanceMeters: 50_000 })); return true; },
      getFlags: (out) => Object.assign(out, flags),
      isSuspended: () => false,
      getCamera: () => null,
      getWorldMatrix: () => null,
      nowMs: () => 10,
      after: () => () => undefined,
      fetch,
      decodeTile,
    });

    overlay.update(10);
    await flush();
    overlay.update(20);
    expect(decodeTile).toHaveBeenCalled();
    expect(overlay.stats().borderVertices).toBeGreaterThanOrEqual(4);
    expect(target.meshes.some(mesh => mesh.name.startsWith("vector-borders-"))).toBe(true);
    expect(target.meshes.some(mesh => mesh.renderingGroupId === 3)).toBe(false);

    // Simulate GPU device loss -> restore via invalidate() + next update().
    overlay.invalidate();
    expect(overlay.stats().borderVertices).toBe(0);
    overlay.update(30);
    expect(overlay.stats().borderVertices).toBeGreaterThanOrEqual(4);

    flags.borders = false;
    overlay.update(40);
    expect(overlay.stats().borderVertices).toBe(0);

    overlay.dispose();
  });
});
