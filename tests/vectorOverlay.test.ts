import { NullEngine, Scene } from "@babylonjs/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createVectorOverlay } from "../src/babylon/vector/vectorOverlay.js";
import type { VectorFlags } from "../src/vector/flags.js";
import type { VectorFetch } from "../src/vector/client.js";
import type { VectorView } from "../src/vector/tileMath.js";
import { sampleOverlayTile } from "./mvtFixture.js";

const engines: NullEngine[] = [];
afterEach(() => { for (const engine of engines.splice(0)) engine.dispose(); });

function scene(): Scene {
  const engine = new NullEngine();
  engines.push(engine);
  return new Scene(engine);
}

const flags: VectorFlags = {
  roads: false, buildings: false, labels: false, pois: false, buildingsOverPhotorealistic: false, photorealistic: false, density: "balanced", roadLift: 2,
};

function view(): VectorView {
  return {
    latDeg: 44.98, lonDeg: -93.26, headingDeg: 0, pitchDeg: 70, distanceMeters: 700,
    fovRad: 1, viewportWidthPx: 800, viewportHeightPx: 800,
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

describe("vector overlay", () => {
  it("draws roads only after they are turned on, hides buildings on photorealistic tiles, and disposes", async () => {
    const target = scene();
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
});
