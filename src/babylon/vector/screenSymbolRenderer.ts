import {
  Constants,
  DynamicTexture,
  Mesh,
  ShaderLanguage,
  ShaderMaterial,
  VertexBuffer,
  VertexData,
  type Camera,
  type Scene,
} from "@babylonjs/core";

const ATLAS_SIZE = 1024;
const MAX_LABELS = 160;
const MAX_POIS = 96;
const PAD_PX = 4;

const LABEL_VERTEX_GLSL = `
attribute vec3 position;
attribute vec2 uv;
varying vec2 vUV;
varying float vAlpha;
void main(void) {
  vUV = uv;
  vAlpha = position.z;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const LABEL_FRAGMENT_GLSL = `
precision highp float;
varying vec2 vUV;
varying float vAlpha;
uniform sampler2D atlas;
void main(void) {
  vec4 tex = texture2D(atlas, vUV);
  float alpha = tex.a * vAlpha;
  if (alpha < 0.01) discard;
  gl_FragColor = vec4(tex.rgb, alpha);
}
`;

const LABEL_VERTEX_WGSL = /* wgsl */ `
attribute position : vec3<f32>;
attribute uv : vec2<f32>;
varying vUV : vec2<f32>;
varying vAlpha : f32;

@vertex
fn main(input : VertexInputs) -> FragmentInputs {
  vertexOutputs.vUV = vertexInputs.uv;
  vertexOutputs.vAlpha = vertexInputs.position.z;
  vertexOutputs.position = vec4<f32>(vertexInputs.position.xy, 0.0, 1.0);
}
`;

const LABEL_FRAGMENT_WGSL = /* wgsl */ `
varying vUV : vec2<f32>;
varying vAlpha : f32;
var atlasSampler : sampler;
var atlas : texture_2d<f32>;

@fragment
fn main(input : FragmentInputs) -> FragmentOutputs {
  let tex = textureSample(atlas, atlasSampler, input.vUV);
  let alpha = tex.a * input.vAlpha;
  if (alpha < 0.01) { discard; }
  fragmentOutputs.color = vec4<f32>(tex.rgb, alpha);
}
`;

const POI_VERTEX_GLSL = `
attribute vec3 position;
attribute vec2 uv;
attribute vec4 color;
varying vec2 vUV;
varying vec4 vColor;
void main(void) {
  vUV = uv;
  vColor = color;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const POI_FRAGMENT_GLSL = `
precision highp float;
varying vec2 vUV;
varying vec4 vColor;
void main(void) {
  float d = length(vUV);
  if (d > 1.0) discard;
  float outer = 1.0 - smoothstep(0.84, 1.0, d);
  float ring = smoothstep(0.58, 0.72, d);
  float shadow = smoothstep(0.80, 0.94, d);
  vec3 fill = mix(vColor.rgb, vec3(0.98, 0.98, 0.98), ring);
  fill = mix(fill, vec3(0.05, 0.08, 0.12), shadow * 0.75);
  float alpha = outer * vColor.a;
  if (alpha < 0.01) discard;
  gl_FragColor = vec4(fill, alpha);
}
`;

const POI_VERTEX_WGSL = /* wgsl */ `
attribute position : vec3<f32>;
attribute uv : vec2<f32>;
attribute color : vec4<f32>;
varying vUV : vec2<f32>;
varying vColor : vec4<f32>;

@vertex
fn main(input : VertexInputs) -> FragmentInputs {
  vertexOutputs.vUV = vertexInputs.uv;
  vertexOutputs.vColor = vertexInputs.color;
  vertexOutputs.position = vec4<f32>(vertexInputs.position.xy, 0.0, 1.0);
}
`;

const POI_FRAGMENT_WGSL = /* wgsl */ `
varying vUV : vec2<f32>;
varying vColor : vec4<f32>;

@fragment
fn main(input : FragmentInputs) -> FragmentOutputs {
  let d = length(input.vUV);
  if (d > 1.0) { discard; }
  let outer = 1.0 - smoothstep(0.84, 1.0, d);
  let ring = smoothstep(0.58, 0.72, d);
  let shadow = smoothstep(0.80, 0.94, d);
  var fill = mix(input.vColor.rgb, vec3<f32>(0.98, 0.98, 0.98), ring);
  fill = mix(fill, vec3<f32>(0.05, 0.08, 0.12), shadow * 0.75);
  let alpha = outer * input.vColor.a;
  if (alpha < 0.01) { discard; }
  fragmentOutputs.color = vec4<f32>(fill, alpha);
}
`;

export interface ScreenLabelDrawItem {
  text: string;
  fontPx: number;
  colorCss: string;
  /** Render italic glyphs (USGS cartographic convention for hydrography, landforms, contours). */
  italic?: boolean;
  /** Center X in viewport-local CSS pixels (`0..viewportWidthCss`). */
  xCss: number;
  /** Center Y in viewport-local CSS pixels (`0..viewportHeightCss`). */
  yCss: number;
  /** Measured CSS width (optional; computed from atlas metrics if omitted). */
  widthCss?: number;
  /** Measured CSS height (optional; computed from atlas metrics if omitted). */
  heightCss?: number;
  /** Opacity in `0..1`. */
  opacity: number;
}

export interface ScreenPoiDrawItem {
  /** Center X in viewport-local CSS pixels. */
  xCss: number;
  /** Center Y in viewport-local CSS pixels. */
  yCss: number;
  /** Diameter in CSS pixels. */
  sizeCss: number;
  color: readonly [number, number, number, number];
  opacity: number;
}

export interface LabelMetrics {
  widthCss: number;
  heightCss: number;
}

export interface ScreenSymbolRenderer {
  measureLabel(text: string, fontPx: number, italic?: boolean): LabelMetrics;
  updateFrame(
    viewportWidthCss: number,
    viewportHeightCss: number,
    labels: readonly ScreenLabelDrawItem[],
    pois: readonly ScreenPoiDrawItem[],
  ): void;
  clear(): void;
  invalidate(): void;
  stats(): { labelQuads: number; poiQuads: number; atlasEntries: number; atlasUploads: number };
  dispose(): void;
}

interface AtlasEntry {
  u0: number;
  v0: number;
  u1: number;
  v1: number;
  widthCss: number;
  heightCss: number;
}

interface Shelf {
  y: number;
  height: number;
  cursorX: number;
}

function buildQuadIndices(maxQuads: number): Uint32Array {
  const out = new Uint32Array(maxQuads * 6);
  for (let i = 0; i < maxQuads; i++) {
    const v = i * 4;
    const idx = i * 6;
    out[idx] = v;
    out[idx + 1] = v + 1;
    out[idx + 2] = v + 2;
    out[idx + 3] = v;
    out[idx + 4] = v + 2;
    out[idx + 5] = v + 3;
  }
  return out;
}

function labelFontString(fontPx: number, italic = false): string {
  const rounded = Math.max(9, Math.round(fontPx));
  const weight = rounded >= 15 ? 700 : 600;
  const style = italic ? "italic " : "";
  return `${style}${weight} ${rounded}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans", sans-serif`;
}

/**
 * Final-screen-space batched dual GLSL+WGSL glyph and POI icon renderer.
 *
 * Draws inside `scene.onAfterCameraRenderObservable` (after camera rendering and
 * Panini post-process warp), keeping labels crisp, exact CSS-pixel sized, upright
 * under both Panini modes, and decoupled from Babylon `renderingGroupId = 3`.
 */
export function createScreenSymbolRenderer(scene: Scene, getCamera: () => Camera | null): ScreenSymbolRenderer {
  let disposed = false;
  let gpuFailed = false;
  let canvasAvailable: boolean | null = null;
  let measureCtx: CanvasRenderingContext2D | null = null;
  const measureCache = new Map<string, LabelMetrics>();

  let labelMaterial: ShaderMaterial | null = null;
  let labelMesh: Mesh | null = null;
  let atlasTexture: DynamicTexture | null = null;
  let poiMaterial: ShaderMaterial | null = null;
  let poiMesh: Mesh | null = null;

  const labelPositions = new Float32Array(MAX_LABELS * 12);
  const labelUvs = new Float32Array(MAX_LABELS * 8);
  const poiPositions = new Float32Array(MAX_POIS * 12);
  const poiUvs = new Float32Array(MAX_POIS * 8);
  const poiColors = new Float32Array(MAX_POIS * 16);

  // Static local [-1, 1] UVs for POI circle SDF quads.
  for (let i = 0; i < MAX_POIS; i++) {
    const o = i * 8;
    poiUvs[o] = -1; poiUvs[o + 1] = -1;
    poiUvs[o + 2] = 1; poiUvs[o + 3] = -1;
    poiUvs[o + 4] = 1; poiUvs[o + 5] = 1;
    poiUvs[o + 6] = -1; poiUvs[o + 7] = 1;
  }

  const atlasEntries = new Map<string, AtlasEntry>();
  const shelves: Shelf[] = [];
  let nextShelfY = 0;
  let atlasUploads = 0;
  let labelQuads = 0;
  let poiQuads = 0;
  let currentDpr = 1;

  function readDpr(): number {
    const raw = typeof window !== "undefined" && typeof window.devicePixelRatio === "number" ? window.devicePixelRatio : 1;
    return Math.min(2, Math.max(1, Math.round(raw * 2) / 2));
  }

  function hasCanvas2d(): boolean {
    if (canvasAvailable !== null) return canvasAvailable;
    try {
      if (typeof document === "undefined") {
        canvasAvailable = false;
        return false;
      }
      const probe = document.createElement("canvas");
      const ctx = probe.getContext("2d");
      canvasAvailable = Boolean(ctx && typeof ctx.fillText === "function");
      if (canvasAvailable) measureCtx = ctx;
    } catch {
      canvasAvailable = false;
    }
    return canvasAvailable;
  }

  function measureLabel(text: string, fontPx: number, italic = false): LabelMetrics {
    const rounded = Math.max(9, Math.round(fontPx));
    const key = `${rounded}\0${italic ? "i" : "n"}\0${text}`;
    const cached = measureCache.get(key);
    if (cached) return cached;
    let widthCss = Math.max(16, text.length * rounded * 0.58 + 10);
    if (hasCanvas2d() && measureCtx) {
      measureCtx.font = labelFontString(rounded, italic);
      const measured = measureCtx.measureText(text).width;
      if (Number.isFinite(measured) && measured > 0) widthCss = Math.ceil(measured) + (italic ? 12 : 10);
    }
    const heightCss = Math.ceil(rounded * 1.35) + 6;
    const metrics = { widthCss: Math.min(340, widthCss), heightCss };
    if (measureCache.size > 2048) measureCache.clear();
    measureCache.set(key, metrics);
    return metrics;
  }

  function resetAtlas(): void {
    atlasEntries.clear();
    shelves.length = 0;
    nextShelfY = 0;
    if (atlasTexture) {
      const ctx = atlasTexture.getContext();
      ctx.clearRect(0, 0, ATLAS_SIZE, ATLAS_SIZE);
    }
  }

  function ensureGpu(): boolean {
    if (disposed || gpuFailed || !hasCanvas2d()) return false;
    if (labelMesh && poiMesh) return true;
    try {
      const engine = scene.getEngine();
      const webGpu = engine.isWebGPU;
      const shaderLanguage = webGpu ? ShaderLanguage.WGSL : ShaderLanguage.GLSL;
      currentDpr = readDpr();

      atlasTexture = new DynamicTexture("vector-screen-label-atlas", { width: ATLAS_SIZE, height: ATLAS_SIZE }, scene, false);
      atlasTexture.hasAlpha = true;
      atlasTexture.wrapU = Constants.TEXTURE_CLAMP_ADDRESSMODE;
      atlasTexture.wrapV = Constants.TEXTURE_CLAMP_ADDRESSMODE;
      atlasTexture.getContext().clearRect(0, 0, ATLAS_SIZE, ATLAS_SIZE);

      labelMaterial = new ShaderMaterial(
        "vector-screen-labels-mat",
        scene,
        webGpu ? { vertexSource: LABEL_VERTEX_WGSL, fragmentSource: LABEL_FRAGMENT_WGSL } : { vertexSource: LABEL_VERTEX_GLSL, fragmentSource: LABEL_FRAGMENT_GLSL },
        {
          attributes: ["position", "uv"],
          samplers: ["atlas"],
          needAlphaBlending: true,
          shaderLanguage,
        },
      );
      labelMaterial.setTexture("atlas", atlasTexture);
      labelMaterial.backFaceCulling = false;
      labelMaterial.disableDepthWrite = true;
      labelMaterial.depthFunction = Constants.ALWAYS;
      labelMaterial.alphaMode = Constants.ALPHA_COMBINE;

      labelMesh = new Mesh("vector-screen-labels", scene);
      labelMesh.material = labelMaterial;
      labelMesh.isPickable = false;
      labelMesh.layerMask = 0;
      const labelData = new VertexData();
      labelData.positions = labelPositions;
      labelData.uvs = labelUvs;
      labelData.indices = buildQuadIndices(MAX_LABELS);
      labelData.applyToMesh(labelMesh, true);

      poiMaterial = new ShaderMaterial(
        "vector-screen-pois-mat",
        scene,
        webGpu ? { vertexSource: POI_VERTEX_WGSL, fragmentSource: POI_FRAGMENT_WGSL } : { vertexSource: POI_VERTEX_GLSL, fragmentSource: POI_FRAGMENT_GLSL },
        {
          attributes: ["position", "uv", "color"],
          needAlphaBlending: true,
          shaderLanguage,
        },
      );
      poiMaterial.backFaceCulling = false;
      poiMaterial.disableDepthWrite = true;
      poiMaterial.depthFunction = Constants.ALWAYS;
      poiMaterial.alphaMode = Constants.ALPHA_COMBINE;

      poiMesh = new Mesh("vector-screen-pois", scene);
      poiMesh.material = poiMaterial;
      poiMesh.isPickable = false;
      poiMesh.layerMask = 0;
      const poiData = new VertexData();
      poiData.positions = poiPositions;
      poiData.uvs = poiUvs;
      poiData.colors = poiColors;
      poiData.indices = buildQuadIndices(MAX_POIS);
      poiData.applyToMesh(poiMesh, true);
      return true;
    } catch {
      gpuFailed = true;
      disposeGpu();
      return false;
    }
  }

  function allocateShelf(widthPx: number, heightPx: number): { x: number; y: number } | null {
    for (let i = 0; i < shelves.length; i++) {
      const shelf = shelves[i];
      if (heightPx <= shelf.height && shelf.height <= heightPx + 14 && shelf.cursorX + widthPx <= ATLAS_SIZE) {
        const x = shelf.cursorX;
        shelf.cursorX += widthPx + PAD_PX;
        return { x, y: shelf.y };
      }
    }
    if (nextShelfY + heightPx > ATLAS_SIZE) return null;
    const shelf: Shelf = { y: nextShelfY, height: heightPx, cursorX: widthPx + PAD_PX };
    shelves.push(shelf);
    nextShelfY += heightPx + PAD_PX;
    return { x: 0, y: shelf.y };
  }

  function rasterizeLabel(
    text: string,
    fontPx: number,
    colorCss: string,
    italic = false,
  ): { entry: AtlasEntry | null; uploaded: boolean } {
    const rounded = Math.max(9, Math.round(fontPx));
    const key = `${rounded}\0${italic ? "i" : "n"}\0${colorCss}\0${text}`;
    const existing = atlasEntries.get(key);
    if (existing) return { entry: existing, uploaded: false };
    if (!atlasTexture) return { entry: null, uploaded: false };

    const metrics = measureLabel(text, rounded, italic);
    const widthPx = Math.min(ATLAS_SIZE - PAD_PX * 2, Math.max(16, Math.ceil(metrics.widthCss * currentDpr)));
    const heightPx = Math.min(128, Math.max(16, Math.ceil(metrics.heightCss * currentDpr)));
    const slot = allocateShelf(widthPx, heightPx);
    if (!slot) return { entry: null, uploaded: false };

    const ctx = atlasTexture.getContext() as CanvasRenderingContext2D;
    ctx.save();
    ctx.clearRect(slot.x, slot.y, widthPx, heightPx);
    const scaledPx = rounded * currentDpr;
    const weight = rounded >= 15 ? 700 : 600;
    const style = italic ? "italic " : "";
    ctx.font = `${style}${weight} ${scaledPx}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans", sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineJoin = "round";
    ctx.miterLimit = 2;
    ctx.lineWidth = Math.max(2.5, scaledPx * 0.24);
    ctx.strokeStyle = "rgba(8, 12, 18, 0.88)";
    const cx = slot.x + widthPx * 0.5;
    const cy = slot.y + heightPx * 0.5;
    const maxDrawWidth = Math.max(8, widthPx - 6 * currentDpr);
    ctx.strokeText(text, cx, cy, maxDrawWidth);
    ctx.fillStyle = colorCss;
    ctx.fillText(text, cx, cy, maxDrawWidth);
    ctx.restore();

    const entry: AtlasEntry = {
      u0: slot.x / ATLAS_SIZE,
      v0: slot.y / ATLAS_SIZE,
      u1: (slot.x + widthPx) / ATLAS_SIZE,
      v1: (slot.y + heightPx) / ATLAS_SIZE,
      widthCss: widthPx / currentDpr,
      heightCss: heightPx / currentDpr,
    };
    atlasEntries.set(key, entry);
    return { entry, uploaded: true };
  }

  function updateFrame(
    viewportWidthCss: number,
    viewportHeightCss: number,
    labels: readonly ScreenLabelDrawItem[],
    pois: readonly ScreenPoiDrawItem[],
  ): void {
    if (disposed) return;
    const w = Math.max(1, viewportWidthCss);
    const h = Math.max(1, viewportHeightCss);

    if (labels.length === 0 && pois.length === 0) {
      labelQuads = 0;
      poiQuads = 0;
      return;
    }

    if (!ensureGpu()) {
      // Headless / NullEngine fallback: keep logical counts accurate for tests & stats.
      labelQuads = Math.min(MAX_LABELS, labels.length);
      poiQuads = Math.min(MAX_POIS, pois.length);
      return;
    }

    const nextDpr = readDpr();
    if (nextDpr !== currentDpr) {
      currentDpr = nextDpr;
      resetAtlas();
    }

    // Ensure every active label is packed; compact once if the shelf atlas fills up.
    let atlasDirty = false;
    const entries: Array<AtlasEntry | null> = new Array(Math.min(MAX_LABELS, labels.length));
    let overflowed = false;
    for (let i = 0; i < entries.length; i++) {
      const item = labels[i];
      const res = rasterizeLabel(item.text, item.fontPx, item.colorCss, Boolean(item.italic));
      if (!res.entry) {
        overflowed = true;
        break;
      }
      entries[i] = res.entry;
      if (res.uploaded) atlasDirty = true;
    }
    if (overflowed) {
      resetAtlas();
      atlasDirty = true;
      for (let i = 0; i < entries.length; i++) {
        const item = labels[i];
        entries[i] = rasterizeLabel(item.text, item.fontPx, item.colorCss, Boolean(item.italic)).entry;
      }
    }
    if (atlasDirty && atlasTexture) {
      atlasTexture.update(false);
      atlasUploads += 1;
    }

    let lCount = 0;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const item = labels[i];
      if (!entry || item.opacity <= 0.01) continue;
      const halfW = (item.widthCss ?? entry.widthCss) * 0.5;
      const halfH = (item.heightCss ?? entry.heightCss) * 0.5;
      const x0 = ((item.xCss - halfW) / w) * 2 - 1;
      const x1 = ((item.xCss + halfW) / w) * 2 - 1;
      const yTop = 1 - ((item.yCss - halfH) / h) * 2;
      const yBot = 1 - ((item.yCss + halfH) / h) * 2;
      const alpha = Math.min(1, Math.max(0, item.opacity));

      const p = lCount * 12;
      labelPositions[p] = x0; labelPositions[p + 1] = yTop; labelPositions[p + 2] = alpha;
      labelPositions[p + 3] = x1; labelPositions[p + 4] = yTop; labelPositions[p + 5] = alpha;
      labelPositions[p + 6] = x1; labelPositions[p + 7] = yBot; labelPositions[p + 8] = alpha;
      labelPositions[p + 9] = x0; labelPositions[p + 10] = yBot; labelPositions[p + 11] = alpha;

      const u = lCount * 8;
      labelUvs[u] = entry.u0; labelUvs[u + 1] = entry.v0;
      labelUvs[u + 2] = entry.u1; labelUvs[u + 3] = entry.v0;
      labelUvs[u + 4] = entry.u1; labelUvs[u + 5] = entry.v1;
      labelUvs[u + 6] = entry.u0; labelUvs[u + 7] = entry.v1;
      lCount += 1;
    }
    labelQuads = lCount;
    if (labelMesh && labelQuads > 0) {
      labelMesh.updateVerticesData(VertexBuffer.PositionKind, labelPositions, false);
      labelMesh.updateVerticesData(VertexBuffer.UVKind, labelUvs, false);
      if (labelMesh.subMeshes?.[0]) labelMesh.subMeshes[0].indexCount = labelQuads * 6;
    }

    let pCount = 0;
    const maxPois = Math.min(MAX_POIS, pois.length);
    for (let i = 0; i < maxPois; i++) {
      const item = pois[i];
      if (item.opacity <= 0.01) continue;
      const half = item.sizeCss * 0.5;
      const x0 = ((item.xCss - half) / w) * 2 - 1;
      const x1 = ((item.xCss + half) / w) * 2 - 1;
      const yTop = 1 - ((item.yCss - half) / h) * 2;
      const yBot = 1 - ((item.yCss + half) / h) * 2;
      const p = pCount * 12;
      poiPositions[p] = x0; poiPositions[p + 1] = yTop; poiPositions[p + 2] = 0;
      poiPositions[p + 3] = x1; poiPositions[p + 4] = yTop; poiPositions[p + 5] = 0;
      poiPositions[p + 6] = x1; poiPositions[p + 7] = yBot; poiPositions[p + 8] = 0;
      poiPositions[p + 9] = x0; poiPositions[p + 10] = yBot; poiPositions[p + 11] = 0;

      const r = item.color[0];
      const g = item.color[1];
      const b = item.color[2];
      const a = Math.min(1, Math.max(0, item.opacity * item.color[3]));
      const c = pCount * 16;
      for (let k = 0; k < 16; k += 4) {
        poiColors[c + k] = r;
        poiColors[c + k + 1] = g;
        poiColors[c + k + 2] = b;
        poiColors[c + k + 3] = a;
      }
      pCount += 1;
    }
    poiQuads = pCount;
    if (poiMesh && poiQuads > 0) {
      poiMesh.updateVerticesData(VertexBuffer.PositionKind, poiPositions, false);
      poiMesh.updateVerticesData(VertexBuffer.ColorKind, poiColors, false);
      if (poiMesh.subMeshes?.[0]) poiMesh.subMeshes[0].indexCount = poiQuads * 6;
    }
  }

  const afterCameraObserver = scene.onAfterCameraRenderObservable?.add(camera => {
    if (disposed || gpuFailed || (labelQuads === 0 && poiQuads === 0)) return;
    const targetCamera = getCamera() ?? scene.activeCamera;
    if (targetCamera && camera !== targetCamera) return;
    if (camera.isRigCamera || camera.rigCameras.length > 0) return;
    try {
      const engine = scene.getEngine();
      engine.setViewport(camera.viewport);
      if (poiQuads > 0 && poiMesh && poiMaterial?.isReady(poiMesh)) {
        poiMesh.directRender();
      }
      if (labelQuads > 0 && labelMesh && labelMaterial?.isReady(labelMesh)) {
        labelMesh.directRender();
      }
    } catch {
      gpuFailed = true;
    }
  }) ?? null;

  function disposeGpu(): void {
    labelMesh?.dispose(false, false);
    labelMesh = null;
    labelMaterial?.dispose();
    labelMaterial = null;
    atlasTexture?.dispose();
    atlasTexture = null;
    poiMesh?.dispose(false, false);
    poiMesh = null;
    poiMaterial?.dispose();
    poiMaterial = null;
    atlasEntries.clear();
    shelves.length = 0;
    nextShelfY = 0;
  }

  return {
    measureLabel,
    updateFrame,
    clear() {
      labelQuads = 0;
      poiQuads = 0;
    },
    invalidate() {
      gpuFailed = false;
      canvasAvailable = null;
      measureCtx = null;
      disposeGpu();
    },
    stats: () => ({ labelQuads, poiQuads, atlasEntries: atlasEntries.size, atlasUploads }),
    dispose() {
      if (disposed) return;
      disposed = true;
      if (afterCameraObserver) scene.onAfterCameraRenderObservable?.remove(afterCameraObserver);
      labelQuads = 0;
      poiQuads = 0;
      disposeGpu();
      measureCache.clear();
    },
  };
}
