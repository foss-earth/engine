import { Camera, type Scene } from "@babylonjs/core";
import { largestSafeArea, projectionCenterForPoint, type SafeArea, type ScreenRect } from "../camera/safeArea.js";
import {
  DEFAULT_SAFE_AREA_INDICATOR_FADE_IN_MS, DEFAULT_SAFE_AREA_INDICATOR_FADE_OUT_MS,
  DEFAULT_SAFE_AREA_INDICATOR_HOLD_MS, MAX_SAFE_AREA_INDICATOR_DURATION_MS,
} from "../camera/safeAreaIndicatorSettings.js";

/** A small inset keeps a large aircraft or marker clear of nearby controls. */
const SAFE_AREA_CLEARANCE_PX = 12;
const CAMERA_OBSTRUCTIONS = "[data-occlude-world], [data-camera-occluder], #app-log, .hud-bar :is(.hud-chip, .hud-circle-button)";
const NON_LAYOUT_TRANSITION_PROPS = new Set([
  "color", "background-color", "border-color",
  "border-top-color", "border-right-color", "border-bottom-color", "border-left-color",
  "outline-color", "box-shadow", "text-shadow", "text-decoration-color",
  "fill", "stroke", "caret-color", "accent-color", "filter", "backdrop-filter",
]);
const GLIDE_FRAME_MS = 1000 / 60;
const SETTLED_NDC = 0.0005;

interface ProjectionState { baseX: number; baseY: number; appliedX: number; appliedY: number }

export interface CameraSafeAreaFramingOptions {
  /** `safe-area` moves the projection centre to the largest open screen rectangle. */
  mode(): "safe-area" | "screen";
  /** Optional inverse lens mapping, from screen NDC to the camera's rectilinear projection NDC. */
  mapOutputCenter?(point: { x: number; y: number }, camera: Camera): { x: number; y: number };
  /** Retention per 60 Hz frame, shared with ordinary camera glides. */
  glideKeepPerFrame(): number;
  /** Time in milliseconds for the outline fade in. Defaults to 250 ms. */
  outlineFadeInMs?(): number;
  /** Time in milliseconds for the outline fade out. Defaults to 500 ms. */
  outlineFadeOutMs?(): number;
  /** Time in milliseconds to hold at full opacity. Defaults to 0 ms. */
  outlineHoldMs?(): number;
  requestRender(): void;
  beginContinuous(): void;
  endContinuous(): void;
}

function rectOf(element: Element): ScreenRect | null {
  const rect = element.getBoundingClientRect();
  if (![rect.left, rect.top, rect.width, rect.height].every(Number.isFinite) || rect.width < 1 || rect.height < 1) return null;
  return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
}

function isVisible(element: Element, view: Window | null): boolean {
  const checkVisibility = (element as Element & { checkVisibility?: (options?: { visibilityProperty?: boolean; opacityProperty?: boolean }) => boolean }).checkVisibility;
  if (typeof checkVisibility === "function") {
    try { if (!checkVisibility.call(element, { visibilityProperty: true, opacityProperty: true })) return false; }
    catch { /* Older browser implementations accept no options. */ }
  }
  if (element.closest("[hidden], [data-hud-overflow-hidden]")) return false;
  if (!view) return true;
  const style = view.getComputedStyle(element);
  return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity || 1) > 0;
}

/**
 * Keeps a host scene's active perspective camera centred on the best open
 * screen rectangle. Hosts mark additional visual obstructions with
 * `data-camera-occluder`; shared panels use `data-occlude-world`.
 */
export function attachCameraSafeAreaFraming(
  scene: Scene,
  canvas: HTMLCanvasElement,
  options: CameraSafeAreaFramingOptions,
): { update(): void; dispose(): void } {
  const document = canvas.ownerDocument;
  const view = document.defaultView;
  const outline = document.createElement("div");
  outline.setAttribute("aria-hidden", "true");
  outline.dataset.cameraSafeArea = "";
  outline.style.cssText = "position:fixed;display:none;box-sizing:border-box;pointer-events:none;z-index:2147483000;border:2px solid rgba(160,160,160,.6);border-radius:12px;opacity:0";
  document.body.appendChild(outline);
  const observed = new Set<Element>();
  const transitionCounts = new Map<EventTarget, number>();
  const cameraStates = new Map<Camera, ProjectionState>();
  let resizeObserver: ResizeObserver | null = null;
  let mutationObserver: MutationObserver | null = null;
  let dirty = true;
  let disposed = false;
  let continuous = false;
  let obstacles: ScreenRect[] = [];
  let cachedViewport: ScreenRect | null = null;
  let cachedArea: SafeArea | null = null;
  let lastMutationSignature: string | null = null;
  let currentOffset = { x: 0, y: 0 };
  let targetOffset = { x: 0, y: 0 };
  let framedCamera: Camera | null = null;
  let projectionObserver: { camera: Camera; observer: ReturnType<Camera["onProjectionMatrixChangedObservable"]["add"]> } | null = null;
  let applyingProjection = false;
  let previousOutlineArea: SafeArea | null | undefined;
  let outlineFadeTimer: number | null = null;
  let outlineHideTimer: number | null = null;

  const clearOutlineTimers = (): void => {
    if (!view) return;
    if (outlineFadeTimer !== null) view.clearTimeout(outlineFadeTimer);
    if (outlineHideTimer !== null) view.clearTimeout(outlineHideTimer);
    outlineFadeTimer = null;
    outlineHideTimer = null;
  };

  const pulseOutline = (): void => {
    if (!view) return;
    clearOutlineTimers();
    const requestedFadeInMs = options.outlineFadeInMs?.() ?? DEFAULT_SAFE_AREA_INDICATOR_FADE_IN_MS;
    const requestedFadeOutMs = options.outlineFadeOutMs?.() ?? DEFAULT_SAFE_AREA_INDICATOR_FADE_OUT_MS;
    const requestedHoldMs = options.outlineHoldMs?.() ?? DEFAULT_SAFE_AREA_INDICATOR_HOLD_MS;
    const fadeInMs = Number.isFinite(requestedFadeInMs) ? Math.min(MAX_SAFE_AREA_INDICATOR_DURATION_MS, Math.max(0, requestedFadeInMs)) : DEFAULT_SAFE_AREA_INDICATOR_FADE_IN_MS;
    const fadeOutMs = Number.isFinite(requestedFadeOutMs) ? Math.min(MAX_SAFE_AREA_INDICATOR_DURATION_MS, Math.max(0, requestedFadeOutMs)) : DEFAULT_SAFE_AREA_INDICATOR_FADE_OUT_MS;
    const holdMs = Number.isFinite(requestedHoldMs) ? Math.min(MAX_SAFE_AREA_INDICATOR_DURATION_MS, Math.max(0, requestedHoldMs)) : DEFAULT_SAFE_AREA_INDICATOR_HOLD_MS;
    outline.style.transition = `opacity ${fadeInMs}ms linear`;
    if (outline.style.display !== "block") {
      outline.style.display = "block";
      outline.style.opacity = "0";
      // Commit the hidden starting opacity so a newly shown outline fades in.
      void outline.offsetWidth;
    }
    // Keeping the current transition value lets a new resize smoothly reverse
    // an outline that was already fading out.
    outline.style.opacity = "1";
    outlineFadeTimer = view.setTimeout(() => {
      outlineFadeTimer = null;
      outline.style.transition = `opacity ${fadeOutMs}ms linear`;
      outline.style.opacity = "0";
      outlineHideTimer = view.setTimeout(() => {
        outlineHideTimer = null;
        outline.style.display = "none";
      }, fadeOutMs);
    }, fadeInMs + holdMs);
  };

  const computeObstructionSignature = (): string => {
    const elements = Array.from(document.querySelectorAll(CAMERA_OBSTRUCTIONS));
    const parts: string[] = [];
    const box = canvas.getBoundingClientRect();
    parts.push(`${box.left},${box.top},${box.width},${box.height}`);
    for (const element of elements) {
      if (!isVisible(element, view)) continue;
      const rect = rectOf(element);
      if (rect) parts.push(`${rect.x},${rect.y},${rect.width},${rect.height}`);
    }
    return parts.join("|");
  };
  const requestUpdate = (): void => {
    if (disposed) return;
    dirty = true;
    options.requestRender();
  };
  const requestUpdateIfLayoutChanged = (): void => {
    if (disposed) return;
    // Ignore class/style toggles (e.g. active-state tint on #perfMetricsPill)
    // that do not alter the canvas box or any visible obstruction rectangle.
    if (cachedViewport !== null && lastMutationSignature !== null && computeObstructionSignature() === lastMutationSignature) {
      return;
    }
    requestUpdate();
  };
  const relevantNode = (node: Node): boolean => {
    if (node.nodeType !== 1) return false;
    const element = node as Element;
    return element === document.documentElement || element === document.body
      || element.matches(CAMERA_OBSTRUCTIONS) || element.querySelector(CAMERA_OBSTRUCTIONS) !== null;
  };
  const relevantTarget = (target: EventTarget | null): target is Element => {
    if (!target || typeof (target as Element).nodeType !== "number" || (target as Element).nodeType !== 1) return false;
    return relevantNode(target as Element);
  };
  const isNonLayoutTransition = (event: Event): boolean => {
    const propertyName = (event as TransitionEvent).propertyName;
    return typeof propertyName === "string" && NON_LAYOUT_TRANSITION_PROPS.has(propertyName);
  };
  const onTransitionStart = (event: Event): void => {
    if (isNonLayoutTransition(event) || !relevantTarget(event.target)) return;
    transitionCounts.set(event.target, (transitionCounts.get(event.target) ?? 0) + 1);
    requestUpdate();
  };
  const onTransitionEnd = (event: Event): void => {
    if (isNonLayoutTransition(event)) return;
    const target = event.target;
    if (!target) return;
    const count = transitionCounts.get(target);
    if (count === undefined) return;
    if (count <= 1) transitionCounts.delete(target);
    else transitionCounts.set(target, count - 1);
    requestUpdate();
  };

  if (typeof ResizeObserver === "function") {
    resizeObserver = new ResizeObserver(requestUpdate);
    resizeObserver.observe(canvas);
  }
  if (typeof MutationObserver === "function") {
    mutationObserver = new MutationObserver(records => {
      for (const record of records) {
        if (record.type === "attributes" && relevantNode(record.target)) { requestUpdateIfLayoutChanged(); return; }
        if (record.type === "childList") {
          for (const node of [...record.addedNodes, ...record.removedNodes]) {
            if (relevantNode(node)) { requestUpdateIfLayoutChanged(); return; }
          }
        }
      }
    });
    mutationObserver.observe(document.documentElement, {
      subtree: true, childList: true, attributes: true,
      attributeFilter: ["style", "class", "hidden", "data-occlude-world", "data-camera-occluder", "data-hud-overflow-hidden", "data-attitude-side", "data-layout", "data-world-presentation", "data-world-edges", "open"],
    });
  }
  view?.addEventListener("resize", requestUpdate, { passive: true });
  view?.addEventListener("scroll", requestUpdate, { passive: true, capture: true });
  for (const type of ["transitionstart", "animationstart"]) document.addEventListener(type, onTransitionStart, true);
  for (const type of ["transitionend", "transitioncancel", "animationend", "animationcancel"]) document.addEventListener(type, onTransitionEnd, true);

  const syncObserved = (elements: Element[]): void => {
    if (!resizeObserver) return;
    for (const element of observed) {
      if (!elements.includes(element)) { resizeObserver.unobserve(element); observed.delete(element); }
    }
    for (const element of elements) {
      if (!observed.has(element)) { resizeObserver.observe(element); observed.add(element); }
    }
  };

  const safeAreaFor = (viewport: ScreenRect): SafeArea | null => {
    const viewportChanged = !cachedViewport || viewport.x !== cachedViewport.x || viewport.y !== cachedViewport.y
      || viewport.width !== cachedViewport.width || viewport.height !== cachedViewport.height;
    if (dirty || viewportChanged || transitionCounts.size > 0 || !resizeObserver || !mutationObserver) {
      const elements = Array.from(document.querySelectorAll(CAMERA_OBSTRUCTIONS));
      syncObserved(elements);
      obstacles = [];
      const box = canvas.getBoundingClientRect();
      const sigParts: string[] = [`${box.left},${box.top},${box.width},${box.height}`];
      for (const element of elements) {
        if (!isVisible(element, view)) continue;
        const rect = rectOf(element);
        if (rect) {
          obstacles.push(rect);
          sigParts.push(`${rect.x},${rect.y},${rect.width},${rect.height}`);
        }
      }
      lastMutationSignature = sigParts.join("|");
      cachedArea = largestSafeArea(viewport, obstacles, SAFE_AREA_CLEARANCE_PX);
      cachedViewport = { ...viewport };
      dirty = false;
    }
    return cachedArea;
  };

  const showOutline = (area: SafeArea | null): void => {
    if (!area) {
      previousOutlineArea = null;
      clearOutlineTimers();
      outline.style.display = "none";
      outline.style.opacity = "0";
      return;
    }
    outline.style.left = `${area.x}px`;
    outline.style.top = `${area.y}px`;
    outline.style.width = `${area.width}px`;
    outline.style.height = `${area.height}px`;
    const changed = previousOutlineArea === undefined || previousOutlineArea === null
      || area.x !== previousOutlineArea.x || area.y !== previousOutlineArea.y
      || area.width !== previousOutlineArea.width || area.height !== previousOutlineArea.height;
    if (!changed) return;
    previousOutlineArea = { ...area };
    pulseOutline();
  };

  const updateMotionHold = (moving: boolean): void => {
    if (moving === continuous) return;
    continuous = moving;
    if (moving) options.beginContinuous();
    else options.endContinuous();
  };

  const detachProjectionObserver = (): void => {
    if (!projectionObserver) return;
    try { projectionObserver.camera.onProjectionMatrixChangedObservable.remove(projectionObserver.observer); }
    catch { /* A borrowed camera may have been disposed with its owner. */ }
    projectionObserver = null;
  };

  const reapplyOffset = (camera: Camera): void => {
    if (applyingProjection || disposed || camera !== framedCamera) return;
    if (currentOffset.x === 0 && currentOffset.y === 0) return;
    if (camera.mode !== Camera.PERSPECTIVE_CAMERA) return;
    applyingProjection = true;
    try {
      const projection = camera.getProjectionMatrix();
      const matrix = projection.m as unknown as Float32Array;
      const baseX = matrix[8]!, baseY = matrix[9]!;
      matrix[8] = baseX + currentOffset.x;
      matrix[9] = baseY + currentOffset.y;
      projection.markAsUpdated();
      cameraStates.set(camera, { baseX, baseY, appliedX: currentOffset.x, appliedY: currentOffset.y });
    } finally {
      applyingProjection = false;
    }
  };

  const attachProjectionObserver = (camera: Camera): void => {
    if (projectionObserver?.camera === camera) return;
    detachProjectionObserver();
    if (!camera.onProjectionMatrixChangedObservable?.add) return;
    projectionObserver = {
      camera,
      observer: camera.onProjectionMatrixChangedObservable.add(() => reapplyOffset(camera)),
    };
  };

  const restoreCamera = (camera: Camera): void => {
    if (projectionObserver?.camera === camera) detachProjectionObserver();
    const state = cameraStates.get(camera);
    if (!state) return;
    applyingProjection = true;
    try {
      const projection = camera.getProjectionMatrix();
      const matrix = projection.m as unknown as Float32Array;
      if (Math.abs(matrix[8]! - state.baseX - state.appliedX) < 1e-6) matrix[8] = state.baseX;
      if (Math.abs(matrix[9]! - state.baseY - state.appliedY) < 1e-6) matrix[9] = state.baseY;
      projection.markAsUpdated();
    } catch { /* A borrowed camera may have been disposed with its owner. */ }
    finally { applyingProjection = false; }
    cameraStates.delete(camera);
  };

  const updateCamera = (camera: Camera | null, advance: boolean): void => {
    if (framedCamera && framedCamera !== camera) restoreCamera(framedCamera);
    framedCamera = camera;
    if (disposed || !camera || camera.cameraRigMode !== Camera.RIG_MODE_NONE
      || camera.isRigCamera || camera.mode !== Camera.PERSPECTIVE_CAMERA || camera.outputRenderTarget) {
      if (camera) restoreCamera(camera);
      framedCamera = null;
      showOutline(null);
      updateMotionHold(false);
      return;
    }
    const box = canvas.getBoundingClientRect();
    const viewport: ScreenRect = {
      x: box.left + camera.viewport.x * box.width,
      y: box.top + (1 - camera.viewport.y - camera.viewport.height) * box.height,
      width: camera.viewport.width * box.width,
      height: camera.viewport.height * box.height,
    };
    const safeAreaMode = options.mode() === "safe-area";
    const area = safeAreaFor(viewport);
    showOutline(area);
    const outputCenter = safeAreaMode && area
      ? projectionCenterForPoint(viewport, area)
      : { x: 0, y: 0 };
    applyingProjection = true;
    try {
      const projection = camera.getProjectionMatrix();
      const matrix = projection.m as unknown as Float32Array;
      const previous = cameraStates.get(camera);
      let baseX = matrix[8]!, baseY = matrix[9]!;
      if (previous && Math.abs(baseX - previous.baseX - previous.appliedX) < 1e-6
        && Math.abs(baseY - previous.baseY - previous.appliedY) < 1e-6) {
        baseX -= previous.appliedX;
        baseY -= previous.appliedY;
      }
      const outputProjection = safeAreaMode ? options.mapOutputCenter?.(outputCenter, camera) ?? outputCenter : null;
      const projectionCenter = outputProjection ? { x: outputProjection.x * matrix[11]!, y: outputProjection.y * matrix[11]! } : { x: baseX, y: baseY };
      targetOffset = { x: projectionCenter.x - baseX, y: projectionCenter.y - baseY };
      if (advance) {
        const deltaMs = Math.min(100, Math.max(1, scene.getEngine().getDeltaTime()));
        const keep = options.glideKeepPerFrame();
        const retention = Math.pow(Math.min(0.9999, Math.max(0, Number.isFinite(keep) ? keep : 0.9)), deltaMs / GLIDE_FRAME_MS);
        currentOffset = {
          x: targetOffset.x + (currentOffset.x - targetOffset.x) * retention,
          y: targetOffset.y + (currentOffset.y - targetOffset.y) * retention,
        };
      }
      const moving = Math.abs(currentOffset.x - targetOffset.x) > SETTLED_NDC || Math.abs(currentOffset.y - targetOffset.y) > SETTLED_NDC;
      if (!moving && advance) currentOffset = { ...targetOffset };
      updateMotionHold(moving || transitionCounts.size > 0);

      matrix[8] = baseX + currentOffset.x;
      matrix[9] = baseY + currentOffset.y;
      projection.markAsUpdated();
      cameraStates.set(camera, { baseX, baseY, appliedX: currentOffset.x, appliedY: currentOffset.y });
      attachProjectionObserver(camera);
      // The camera's projection cache is current. Rebuilding it with `force`
      // here would discard the off-axis terms just written above.
      scene.updateTransformMatrix();
    } finally {
      applyingProjection = false;
    }
  };
  const activeCamera = (): Camera | null => scene.activeCameras?.[0] ?? scene.activeCamera;
  // Run before renderer motion-vector sampling so a rebuilt camera projection
  // cannot leak unframed matrices into temporal reprojection or jittered draws.
  const observer = scene.onBeforeCameraRenderObservable.add(camera => {
    if (camera !== activeCamera()) return;
    updateCamera(camera, false);
  }, undefined, true);

  return {
    /** Apply the current safe-area shift before presentation poses are sampled. */
    update() { updateCamera(activeCamera(), true); },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearOutlineTimers();
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      observed.clear();
      transitionCounts.clear();
      outline.remove();
      view?.removeEventListener("resize", requestUpdate);
      view?.removeEventListener("scroll", requestUpdate, true);
      for (const type of ["transitionstart", "animationstart"]) document.removeEventListener(type, onTransitionStart, true);
      for (const type of ["transitionend", "transitioncancel", "animationend", "animationcancel"]) document.removeEventListener(type, onTransitionEnd, true);
      scene.onBeforeCameraRenderObservable.remove(observer);
      detachProjectionObserver();
      updateMotionHold(false);
      for (const camera of cameraStates.keys()) restoreCamera(camera);
      if (scene.activeCamera) scene.updateTransformMatrix();
    },
  };
}
