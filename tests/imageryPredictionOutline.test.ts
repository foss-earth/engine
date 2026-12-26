import { NullEngine, Scene, type LinesMesh } from "@babylonjs/core";
import { afterEach, describe, expect, it } from "vitest";
import { createPredictionOutline, type ImageryPredictionDecision } from "../src/babylon/imagery/imageryPredictionOutline.js";

describe("imagery prediction outline candidates", () => {
  let scene: Scene | undefined;
  afterEach(() => { scene?.getEngine().dispose(); scene = undefined; });

  it("reuses ordinal meshes, dims lower weights, and disposes surplus slots", () => {
    scene = new Scene(new NullEngine());
    const outline = createPredictionOutline(scene, null, { heightAt: () => 0, boundsFor: () => ({ min: 0, max: 0 }) });
    const decisions: ImageryPredictionDecision[] = [
      { anchor: "eye", horizonMs: 200, tile: { z: 5, x: 10, y: 12 }, reason: "requested", weight: 0.9 },
      { anchor: "eye", horizonMs: 200, tile: { z: 5, x: 11, y: 12 }, reason: "busy", weight: 0.2 },
    ];

    expect(outline.update(decisions)).toBe(true);
    const first = scene.getMeshByName("imagery-prediction-eye") as LinesMesh;
    const second = scene.getMeshByName("imagery-prediction-eye-1") as LinesMesh;
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(first.color.r).toBeGreaterThan(second.color.r);

    expect(outline.update(decisions.map((item, index) => ({ ...item, weight: index ? 0.1 : 0.8 })))).toBe(true);
    expect(scene.getMeshByName("imagery-prediction-eye")).toBe(first);
    expect(scene.getMeshByName("imagery-prediction-eye-1")).toBe(second);

    expect(outline.update([decisions[0]!])).toBe(true);
    expect(first.isDisposed()).toBe(false);
    expect(second.isDisposed()).toBe(true);
    outline.update([]);
    expect(first.isDisposed()).toBe(true);
  });
});
