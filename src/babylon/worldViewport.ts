import { Viewport, type Camera, type Scene } from "@babylonjs/core";
import { commitWorldViewport, requestedWorldViewport, type WorldViewportRect } from "../browser/worldViewport.js";

/** A camera's viewport in a `width` × `height` box, from the top-left corner. Babylon measures its viewport from the bottom. */
export function cameraViewportFromTop(camera: Pick<Camera, "viewport">, width: number, height: number): WorldViewportRect {
  const viewport = camera.viewport;
  return {
    x: viewport.x * width,
    y: (1 - viewport.y - viewport.height) * height,
    width: viewport.width * width,
    height: viewport.height * height,
  };
}

/**
 * The render pixels a CSS rectangle covers, from the top-left corner. Each
 * edge rounds on its own, as surface rectangles do, so the world meets a
 * neighboring surface without a gap; the world keeps at least one pixel.
 */
export function worldRenderRect(css: WorldViewportRect, cssWidth: number, cssHeight: number, renderWidth: number, renderHeight: number): WorldViewportRect {
  const scaleX = renderWidth / cssWidth, scaleY = renderHeight / cssHeight;
  const clamp = (value: number, limit: number): number => Math.min(Math.max(value, 0), limit);
  const x0 = clamp(Math.round(css.x * scaleX), renderWidth - 1), y0 = clamp(Math.round(css.y * scaleY), renderHeight - 1);
  const x1 = clamp(Math.round((css.x + css.width) * scaleX), renderWidth), y1 = clamp(Math.round((css.y + css.height) * scaleY), renderHeight);
  return { x: x0, y: y0, width: Math.max(1, x1 - x0), height: Math.max(1, y1 - y0) };
}

// Babylon floors (WebGPU) or truncates (WebGL) the pixel viewport it makes
// from these fractions; a thousandth of a pixel keeps whole edges whole.
const NUDGE_PX = 1e-3;

function applyWorldViewportWithSize(scene: Scene, canvas: HTMLCanvasElement, cssWidth: number, cssHeight: number): void {
  const camera = scene.activeCamera;
  if (!camera) return;
  const engine = scene.getEngine();
  const renderWidth = engine.getRenderWidth(), renderHeight = engine.getRenderHeight();
  let nextX = 0, nextY = 0, nextW = 1, nextH = 1;
  if (renderWidth > 0 && renderHeight > 0 && cssWidth > 0 && cssHeight > 0) {
    const pixels = worldRenderRect(requestedWorldViewport(canvas, cssWidth, cssHeight), cssWidth, cssHeight, renderWidth, renderHeight);
    if (pixels.x !== 0 || pixels.y !== 0 || pixels.width !== renderWidth || pixels.height !== renderHeight) {
      nextX = (pixels.x + NUDGE_PX) / renderWidth;
      nextY = (renderHeight - pixels.y - pixels.height + NUDGE_PX) / renderHeight;
      nextW = (pixels.width + NUDGE_PX) / renderWidth;
      nextH = (pixels.height + NUDGE_PX) / renderHeight;
    }
    commitWorldViewport(canvas, {
      x: pixels.x * cssWidth / renderWidth,
      y: pixels.y * cssHeight / renderHeight,
      width: pixels.width * cssWidth / renderWidth,
      height: pixels.height * cssHeight / renderHeight,
    }, cssWidth, cssHeight);
  } else {
    commitWorldViewport(canvas, null);
  }
  const current = camera.viewport;
  if (current.x !== nextX || current.y !== nextY || current.width !== nextW || current.height !== nextH) {
    camera.viewport = new Viewport(nextX, nextY, nextW, nextH);
  }
}

/** Points the active camera's viewport at the world's part of the canvas, and records what it draws. */
export function applyWorldViewport(scene: Scene, canvas: HTMLCanvasElement): void {
  applyWorldViewportWithSize(scene, canvas, canvas.clientWidth, canvas.clientHeight);
}

/**
 * Applies the world viewport before each render, to whichever camera is
 * active then. The host frame also applies it before preparing the frame,
 * so everything prepared from the camera sees this frame's viewport.
 */
export function attachWorldViewport(scene: Scene, canvas: HTMLCanvasElement): { apply(): void; dispose(): void } {
  const canObserveResize = typeof ResizeObserver === "function";
  let cachedWidth = -1;
  let cachedHeight = -1;
  let resizeDirty = true;
  let resizeObserver: ResizeObserver | null = null;
  const win = canvas.ownerDocument?.defaultView ?? null;
  const markDirty = (): void => { resizeDirty = true; };
  if (canObserveResize) {
    resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry && entry.contentRect.width > 0 && entry.contentRect.height > 0) {
        cachedWidth = Math.round(entry.contentRect.width);
        cachedHeight = Math.round(entry.contentRect.height);
        resizeDirty = false;
      } else {
        resizeDirty = true;
      }
    });
    resizeObserver.observe(canvas);
    win?.addEventListener("resize", markDirty, { passive: true });
  }
  const apply = (): void => {
    if (!canObserveResize) {
      applyWorldViewport(scene, canvas);
      return;
    }
    if (resizeDirty || cachedWidth <= 0 || cachedHeight <= 0) {
      cachedWidth = canvas.clientWidth;
      cachedHeight = canvas.clientHeight;
      resizeDirty = false;
    }
    applyWorldViewportWithSize(scene, canvas, cachedWidth, cachedHeight);
  };
  const observer = scene.onBeforeRenderObservable.add(apply, undefined, true);
  return {
    apply,
    dispose() {
      resizeObserver?.disconnect();
      win?.removeEventListener("resize", markDirty);
      scene.onBeforeRenderObservable.remove(observer);
      commitWorldViewport(canvas, null);
    },
  };
}
