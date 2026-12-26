import { describe, expect, it } from "vitest";
import { createTerrainPerformanceCapture } from "../src/terrain/terrainPerformanceCapture.js";

describe("opt-in terrain capture", () => {
  it("keeps a bounded window and includes preparation between frames", () => {
    const capture = createTerrainPerformanceCapture(2);
    for (let i = 0; i < 3; i++) {
      capture.counters.preparationCpuMs += i + 1;
      capture.beginFrame(i * 16);
      capture.counters.samples = 4 + i;
      capture.endFrame();
    }
    const snapshot = capture.snapshot();
    expect(snapshot.frames).toBe(2);
    expect(snapshot.metrics.preparationCpuMs.mean).toBe(2.5);
    expect(snapshot.metrics.samples.p95).toBe(6);
    expect(snapshot.metrics.frameIntervalMs.mean).toBe(16);
    expect(capture.counters.samples).toBe(0);
    expect(capture.counters.preparationCpuMs).toBe(0);
    expect(snapshot.gpuTimeMs).toBeNull();
    expect(() => createTerrainPerformanceCapture(Infinity)).toThrow();
  });

  it("copies optional resource counters and leaves unknown fields absent", () => {
    const capture = createTerrainPerformanceCapture(1);
    const value = { adoptedTiles: 1, cachedTiles: 2, adoptedTriangles: 3, cachedTriangles: 4,
      meshBytes: 5, textureBytes: 6, decodedDemBytes: null, retainedDemBytes: 7,
      pendingTiles: 8, activeDemRequests: null, queuedDemRequests: null,
      encodedDemBytes: 9, reusedDemGrids: 10, decodedDemTiles: 11, redecodedDemTiles: 12 };
    capture.recordResources(value, 1000);
    value.encodedDemBytes = 99;
    const resources = capture.snapshot().resources;
    expect(resources).toMatchObject({ encodedDemBytes: 9, reusedDemGrids: 10, decodedDemTiles: 11, redecodedDemTiles: 12 });
    capture.recordResources({ adoptedTiles: 0, cachedTiles: 0, adoptedTriangles: 0, cachedTriangles: 0,
      meshBytes: 0, textureBytes: 0, decodedDemBytes: null, retainedDemBytes: 0,
      pendingTiles: 0, activeDemRequests: null, queuedDemRequests: null }, 2000);
    expect(capture.snapshot().resources).not.toHaveProperty("encodedDemBytes");
    expect(capture.snapshot().resources).not.toHaveProperty("reusedDemGrids");
    expect(capture.snapshot().modelQueues).toBeNull();
  });

  it("copies only model queue counts and maintains lifetime peak and sample count", () => {
    const capture = createTerrainPerformanceCapture(1);
    expect(capture.snapshot().modelQueues).toBeNull();
    const first = { queued: 1, downloading: 2, parsing: 3, waitingToParse: 8,
      preparingChildren: 4, cachedTiles: 5, visibleTiles: 6, extra: 123 };
    const second = { queued: 7, downloading: 8, parsing: 9, waitingToParse: 3,
      preparingChildren: 10, cachedTiles: 11, visibleTiles: 12, extra: 456 };
    capture.recordModelQueues(first);
    capture.recordModelQueues(second);
    const snapshot = capture.snapshot();
    expect(snapshot.modelQueues).toEqual({ queued: 7, downloading: 8, parsing: 9, waitingToParse: 3,
      preparingChildren: 10, cachedTiles: 11, visibleTiles: 12, peakWaitingToParse: 8, samples: 2 });
  });
});
