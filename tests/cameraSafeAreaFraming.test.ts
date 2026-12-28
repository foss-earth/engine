// @vitest-environment jsdom
import { Camera, FreeCamera, NullEngine, Scene, Vector3 } from "@babylonjs/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachCameraSafeAreaFraming } from "../src/babylon/cameraSafeAreaFraming.js";
import { largestSafeArea } from "../src/camera/safeArea.js";
import { createCameraSettings } from "../src/settings/cameraSettings.js";
import {
  SAFE_AREA_INDICATOR_FADE_IN_ID, SAFE_AREA_INDICATOR_FADE_OUT_ID, SAFE_AREA_INDICATOR_HOLD_ID,
} from "../src/camera/safeAreaIndicatorSettings.js";
import { CAMERA_PARAMETERS } from "../src/settings/catalogue/controls.js";

function box(left: number, top: number, width: number, height: number): DOMRect {
  return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() {} } as DOMRect;
}

afterEach(() => { document.body.replaceChildren(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("camera safe area", () => {
  it("reports no clear area when the viewport is fully covered", () => {
    expect(largestSafeArea({ x: 0, y: 0, width: 100, height: 100 }, [{ x: 0, y: 0, width: 100, height: 100 }])).toBeNull();
  });

  it("reads the safe-area indicator's customizable fade-in, fade-out, and hold settings", () => {
    const values = new Map<string, unknown>([
      [SAFE_AREA_INDICATOR_FADE_IN_ID, 0.25],
      [SAFE_AREA_INDICATOR_FADE_OUT_ID, 0.75],
      [SAFE_AREA_INDICATOR_HOLD_ID, 0.25],
    ]);
    const settings = {
      has: (id: string) => values.has(id),
      get: <T>(id: string) => values.get(id) as T,
    };
    const cameraSettings = createCameraSettings(settings);
    expect(cameraSettings.safeAreaIndicatorFadeInMs()).toBe(250);
    expect(cameraSettings.safeAreaIndicatorFadeOutMs()).toBe(750);
    expect(cameraSettings.safeAreaIndicatorHoldMs()).toBe(250);
    const noSettings = createCameraSettings({ has: () => false, get: <T>() => undefined as T });
    expect(noSettings.safeAreaIndicatorFadeInMs()).toBe(250);
    expect(noSettings.safeAreaIndicatorFadeOutMs()).toBe(500);
    expect(noSettings.safeAreaIndicatorHoldMs()).toBe(0);
    for (const id of [SAFE_AREA_INDICATOR_FADE_IN_ID, SAFE_AREA_INDICATOR_FADE_OUT_ID, SAFE_AREA_INDICATOR_HOLD_ID]) {
      expect(CAMERA_PARAMETERS.find(parameter => parameter.id === id)?.home).toEqual({ tab: "interface", section: "safe-area", level: "main" });
    }
  });

  it("outlines the clear area and puts a right-handed camera's forward ray at its centre", () => {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    scene.useRightHandedSystem = true;
    const camera = new FreeCamera("camera", Vector3.Zero(), scene);
    scene.activeCamera = camera;
    const canvas = document.createElement("canvas");
    const panel = document.createElement("div");
    panel.dataset.cameraOccluder = "";
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(box(10, 20, 1000, 600));
    vi.spyOn(panel, "getBoundingClientRect").mockReturnValue(box(710, 20, 300, 600));
    document.body.append(canvas, panel);
    let mode: "safe-area" | "screen" = "safe-area";
    const framing = attachCameraSafeAreaFraming(scene, canvas, {
      mode: () => mode, glideKeepPerFrame: () => 0,
      requestRender() {}, beginContinuous() {}, endContinuous() {},
    });
    framing.update();
    const outline = document.querySelector<HTMLElement>("[data-camera-safe-area]")!;
    expect([outline.style.left, outline.style.top, outline.style.width, outline.style.height]).toEqual(["10px", "20px", "688px", "600px"]);
    expect(outline.style.pointerEvents).toBe("none");
    const projection = camera.getProjectionMatrix().m;
    expect(projection[8]! / projection[11]!).toBeCloseTo(-0.312, 5);
    mode = "screen";
    framing.update();
    expect(camera.getProjectionMatrix().m[8]).toBeCloseTo(0, 5);
    expect(outline.style.display).toBe("block");
    framing.dispose();
    expect(document.querySelector("[data-camera-safe-area]")).toBeNull();
    scene.dispose(); engine.dispose();
  });

  it("fades the outline in, holds it, fades it out, and smoothly restarts on another change", () => {
    vi.useFakeTimers();
    vi.stubGlobal("ResizeObserver", undefined);
    const engine = new NullEngine();
    const scene = new Scene(engine);
    scene.activeCamera = new FreeCamera("camera", Vector3.Zero(), scene);
    const canvas = document.createElement("canvas");
    const panel = document.createElement("div");
    panel.dataset.cameraOccluder = "";
    let left = 700;
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(box(0, 0, 1000, 600));
    vi.spyOn(panel, "getBoundingClientRect").mockImplementation(() => box(left, 0, 300, 600));
    document.body.append(canvas, panel);
    const framing = attachCameraSafeAreaFraming(scene, canvas, {
      mode: () => "screen", glideKeepPerFrame: () => 0,
      requestRender() {}, beginContinuous() {}, endContinuous() {},
    });
    framing.update();
    const outline = document.querySelector<HTMLElement>("[data-camera-safe-area]")!;
    expect(outline.style.opacity).toBe("1");
    expect(outline.style.transition).toBe("opacity 250ms linear");

    left = 600;
    framing.update();
    expect(outline.style.width).toBe("588px");
    vi.advanceTimersByTime(249);
    expect(outline.style.opacity).toBe("1");
    vi.advanceTimersByTime(1);
    expect(outline.style.transition).toBe("opacity 500ms linear");
    expect(outline.style.opacity).toBe("0");
    vi.advanceTimersByTime(125);

    left = 580;
    framing.update();
    expect(outline.style.opacity).toBe("1");
    expect(outline.style.transition).toBe("opacity 250ms linear");
    expect(outline.style.display).toBe("block");
    vi.advanceTimersByTime(250);
    expect(outline.style.opacity).toBe("0");
    vi.advanceTimersByTime(500);
    expect(outline.style.display).toBe("none");

    framing.dispose(); scene.dispose(); engine.dispose();
  });

  it("advances only once per presentation and restores a camera when switching", () => {
    const engine = new NullEngine();
    vi.spyOn(engine, "getDeltaTime").mockReturnValue(1000 / 60);
    const scene = new Scene(engine);
    scene.useRightHandedSystem = true;
    const camera = new FreeCamera("first", Vector3.Zero(), scene);
    const next = new FreeCamera("second", Vector3.Zero(), scene);
    scene.activeCamera = camera;
    const canvas = document.createElement("canvas");
    const panel = document.createElement("div");
    panel.dataset.cameraOccluder = "";
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(box(0, 0, 1000, 600));
    vi.spyOn(panel, "getBoundingClientRect").mockReturnValue(box(700, 0, 300, 600));
    document.body.append(canvas, panel);
    const framing = attachCameraSafeAreaFraming(scene, canvas, {
      mode: () => "safe-area", glideKeepPerFrame: () => 0.5,
      requestRender() {}, beginContinuous() {}, endContinuous() {},
    });
    framing.update();
    const sampled = camera.getProjectionMatrix().m[8];
    scene.onBeforeCameraRenderObservable.notifyObservers(camera);
    expect(camera.getProjectionMatrix().m[8]).toBe(sampled);
    scene.activeCamera = next;
    framing.update();
    expect(camera.getProjectionMatrix().m[8]).toBeCloseTo(0, 5);
    expect(next.mode).toBe(Camera.PERSPECTIVE_CAMERA);
    framing.dispose(); scene.dispose(); engine.dispose();
  });

  it("follows position-only layout changes and keeps drawing during a panel transition", async () => {
    class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);
    const engine = new NullEngine();
    const scene = new Scene(engine);
    scene.activeCamera = new FreeCamera("camera", Vector3.Zero(), scene);
    const canvas = document.createElement("canvas");
    const container = document.createElement("div");
    const panel = document.createElement("div");
    panel.dataset.cameraOccluder = "";
    let left = 700;
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(box(0, 0, 1000, 600));
    vi.spyOn(panel, "getBoundingClientRect").mockImplementation(() => box(left, 0, 300, 600));
    container.append(panel);
    document.body.append(canvas, container);
    const beginContinuous = vi.fn();
    const endContinuous = vi.fn();
    const framing = attachCameraSafeAreaFraming(scene, canvas, {
      mode: () => "screen", glideKeepPerFrame: () => 0,
      requestRender() {}, beginContinuous, endContinuous,
    });
    framing.update();
    const outline = document.querySelector<HTMLElement>("[data-camera-safe-area]")!;
    expect(outline.style.left).toBe("0px");
    left = 0;
    container.dataset.attitudeSide = "left";
    await Promise.resolve();
    framing.update();
    expect(outline.style.left).toBe("312px");
    container.dispatchEvent(new Event("transitionstart", { bubbles: true }));
    framing.update();
    expect(beginContinuous).toHaveBeenCalledOnce();
    container.dispatchEvent(new Event("transitionend", { bubbles: true }));
    framing.update();
    expect(endContinuous).toHaveBeenCalledOnce();
    framing.dispose(); scene.dispose(); engine.dispose();
  });

  it("preserves safe-area framing across forced projection rebuilds and runs before existing camera render observers", () => {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    const camera = new FreeCamera("camera", Vector3.Zero(), scene);
    scene.activeCamera = camera;
    const canvas = document.createElement("canvas");
    const panel = document.createElement("div");
    panel.dataset.cameraOccluder = "";
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(box(0, 0, 1000, 600));
    vi.spyOn(panel, "getBoundingClientRect").mockReturnValue(box(700, 0, 300, 600));
    document.body.append(canvas, panel);

    // Register a consumer observer BEFORE safe-area framing (matching rendererLifecycle -> createGlobeRuntime order).
    let seenBeforeCamera: number | null = null;
    scene.onBeforeCameraRenderObservable.add(cam => {
      if (cam === camera) seenBeforeCamera = cam.getProjectionMatrix().m[8]!;
    });

    const framing = attachCameraSafeAreaFraming(scene, canvas, {
      mode: () => "safe-area", glideKeepPerFrame: () => 0,
      requestRender() {}, beginContinuous() {}, endContinuous() {},
    });
    framing.update();
    const expected = camera.getProjectionMatrix().m[8]!;
    expect(Math.abs(expected)).toBeGreaterThan(0.1);

    // Simulate ObjectRenderer.finishRender() calling getProjectionMatrix(true).
    const rebuilt = camera.getProjectionMatrix(true);
    expect(rebuilt.m[8]).toBeCloseTo(expected, 6);

    // Simulate an observer-only wipe followed by onBeforeCameraRenderObservable.
    (rebuilt.m as unknown as Float32Array)[8] = 0;
    rebuilt.markAsUpdated();
    scene.onBeforeCameraRenderObservable.notifyObservers(camera);
    expect(seenBeforeCamera).toBeCloseTo(expected, 6);

    framing.dispose(); scene.dispose(); engine.dispose();
  });

  it("ignores non-layout class toggles on obstruction ancestors while still reacting to moved panels", async () => {
    class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);
    const engine = new NullEngine();
    const scene = new Scene(engine);
    scene.activeCamera = new FreeCamera("camera", Vector3.Zero(), scene);
    const canvas = document.createElement("canvas");
    const hudBar = document.createElement("div");
    hudBar.className = "hud-bar";
    const pill = document.createElement("span");
    pill.id = "perfMetricsPill";
    pill.className = "hud-chip-group";
    const chip = document.createElement("span");
    chip.className = "hud-chip";
    pill.append(chip);
    hudBar.append(pill);
    let chipLeft = 10;
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(box(0, 0, 1000, 600));
    vi.spyOn(chip, "getBoundingClientRect").mockImplementation(() => box(chipLeft, 10, 80, 24));
    document.body.append(canvas, hudBar);
    const requestRender = vi.fn();
    const framing = attachCameraSafeAreaFraming(scene, canvas, {
      mode: () => "screen", glideKeepPerFrame: () => 0,
      requestRender, beginContinuous() {}, endContinuous() {},
    });
    framing.update();
    expect(requestRender).not.toHaveBeenCalled();

    // Toggling active tint class without changing obstruction rects must not wake the renderer.
    pill.classList.toggle("is-active", true);
    await Promise.resolve();
    pill.classList.toggle("is-active", false);
    await Promise.resolve();
    expect(requestRender).not.toHaveBeenCalled();

    // Non-layout color transitions (e.g. .perf-chip active green tint) must not hold continuous rendering or request frames.
    const colorStart = new Event("transitionstart", { bubbles: true });
    Object.defineProperty(colorStart, "propertyName", { value: "background-color" });
    chip.dispatchEvent(colorStart);
    const colorEnd = new Event("transitionend", { bubbles: true });
    Object.defineProperty(colorEnd, "propertyName", { value: "background-color" });
    chip.dispatchEvent(colorEnd);
    expect(requestRender).not.toHaveBeenCalled();

    // Actually moving the chip must still trigger a framing update render.
    chipLeft = 240;
    pill.classList.toggle("is-active", true);
    await Promise.resolve();
    expect(requestRender).toHaveBeenCalledTimes(1);

    framing.dispose(); scene.dispose(); engine.dispose();
  });
});
