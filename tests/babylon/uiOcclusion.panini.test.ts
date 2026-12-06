import { ArcRotateCamera, NullEngine, Scene, Vector3 } from "@babylonjs/core";
import { describe, expect, it } from "vitest";
import { attachWorldOcclusion } from "../../src/babylon/uiOcclusion.js";

describe("world occlusion under a Panini view", () => {
  it("leaves the world unmasked while the warp is on the camera", () => {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    const camera = new ArcRotateCamera("camera", 0, 0, 1, Vector3.Zero(), scene);
    scene.activeCamera = camera;
    let reads = 0;
    const canvas = { get ownerDocument() { reads++; return null; } } as unknown as HTMLCanvasElement;
    const occlusion = attachWorldOcclusion(scene, canvas);
    const passes = (camera as unknown as { _postProcesses: Array<{ name: string } | null> })._postProcesses;

    passes.push({ name: "Panini" });
    scene.onBeforeDrawPhaseObservable.notifyObservers(scene);
    expect(reads).toBe(0);

    passes.length = 0;
    scene.onBeforeDrawPhaseObservable.notifyObservers(scene);
    expect(reads).toBe(1);

    occlusion.dispose();
    scene.dispose();
    engine.dispose();
  });
});
