/**
 * Babylon GPU coastline SDF & bathymetry texture manager wrapping `createCoastlineStore`.
 *
 * Maintains bilinear `RawTexture`s using compact native `R8` / `RG8` formats on WebGPU
 * and WebGL2 (4× / 2× lower VRAM and zero-copy SDF upload), falling back to `RGBA8`
 * only on WebGL1:
 *  - `globalTexture` (512x512, U-wrap, V-clamp): global coastline SDF.
 *  - `detailTexture` (512x512, UV-clamp): sliding 4x4 detail coastline SDF.
 *  - `detailDepthTexture` (256x256, UV-clamp): aligned sliding 4x4 bathymetry depth.
 * Plus a 1x1 fallback texture so every WebGPU, WebGL2, WebGL1, and NullEngine
 * draw always has valid bound samplers. GPU uploads happen lazily and only when
 * the underlying CPU revision advances.
 */

import {
  Constants,
  Matrix,
  RawTexture,
  Texture,
  Vector3,
  type BaseTexture,
  type Scene,
} from "@babylonjs/core";
import {
  COASTLINE_DEPTH_TEXTURE_SIZE,
  COASTLINE_SDF_TEXTURE_SIZE,
  createCoastlineStore,
  EARTH_CIRCUMFERENCE_METERS,
  type CoastlineStore,
  type CoastlineStoreOptions,
  type CoastlineStoreStats,
} from "../../terrain/coastline/coastlineStore.js";
import type { CoastlineTileKind } from "../../terrain/coastline/mvtOcean.js";

/**
 * Scene-level coastline SDF & bathymetry state consumed by `OceanSurfaceMaterialPlugin`
 * when shading coastal patches (`TERRAIN_OCEAN_MASK` / `TERRAIN_OCEAN_FLAT`).
 */
export interface OceanCoastlineShaderState {
  /** Earth ECEF centre in scene coordinates (before `scene.floatingOriginOffset`). */
  readonly earthCenter: readonly [number, number, number];
  /** Unit ECEF +X axis in scene coordinates. */
  readonly axisX: readonly [number, number, number];
  /** Unit ECEF +Y axis in scene coordinates. */
  readonly axisY: readonly [number, number, number];
  /** Unit ECEF +Z axis in scene coordinates. */
  readonly axisZ: readonly [number, number, number];
  /** Global 512x512 bilinear SDF texture (U-wrap, V-clamp; R channel = SDF). */
  readonly globalTexture: BaseTexture;
  /** Sliding 4x4 detail 512x512 bilinear SDF texture (or 1x1 fallback when inactive). */
  readonly detailTexture: BaseTexture;
  /** Sliding 4x4 detail 256x256 bilinear bathymetry texture (or 1x1 fallback when unavailable). */
  readonly detailDepthTexture: BaseTexture;
  /** Whether `detailDepthTexture` contains real streamed bathymetry aligned with `detailWindow`. */
  readonly hasBathymetry: boolean;
  /** `[x0, y0, tilesAtZoom, windowTiles]` (or `[0, 0, 1, 0]` when detail window is inactive). */
  readonly detailWindow: readonly [number, number, number, number];
  /** Equator metres per single texel of `detailTexture` (`0` when inactive). */
  readonly detailMetersPerTexel: number;
  /** Equator metres per single texel of `globalTexture`. */
  readonly globalMetersPerTexel: number;
  /** Active coastal buffer in metres (`map.ocean.coastBufferMeters`). */
  readonly bufferMeters: number;
  /** Beer–Lambert optical water clarity in metres (`map.ocean.waterClarityMeters`, `0` = crisp). */
  readonly waterClarityMeters: number;
  /** Seabed depth fetch cutoff in metres (`map.ocean.minFetchDepthMeters`). */
  readonly minFetchDepthMeters: number;
  /** When true (`map.ocean = "flat"`), uses lightweight depth/distance blend without 3D water haze or Fresnel. */
  readonly flatMode?: boolean;
}

export interface CoastlineRuntimeOptions extends CoastlineStoreOptions {
  /** Optional listener called whenever streamed coastline or bathymetry updates change classification or textures. */
  onChange?: () => void;
}

export interface CoastlineRuntime {
  /** Updates the sliding detail window for the current camera view and coastal buffer. */
  updateView(latDeg: number, lonDeg: number, altMeters: number, bufferMeters: number): void;
  /** Classifies a Web Mercator rectangle `[u0, u1] x [v0, v1]` against `land + bufferMeters` and optional `minFetchDepthMeters`. */
  classifyMercatorBounds(
    u0: number,
    u1: number,
    v0: number,
    v1: number,
    bufferMeters: number,
    minFetchDepthMeters?: number,
  ): CoastlineTileKind;
  /** Classifies a Web Mercator `(z, x, y)` tile against `land + bufferMeters` and optional `minFetchDepthMeters`. */
  classifyTile(
    z: number,
    x: number,
    y: number,
    bufferMeters: number,
    minFetchDepthMeters?: number,
  ): CoastlineTileKind;
  /** Returns whether normalized Web Mercator point `(u, v)` lies on the ocean side of the active SDF (`dist > 0`). */
  isOceanPoint(u: number, v: number): boolean;
  /**
   * Batch-flattens negative ocean heights in a terrain tile grid using the active SDF.
   * Returns a cloned `Float32Array` only if at least one sample was clamped, otherwise `null`.
   */
  flattenNegativeHeights?(
    heights: Float32Array,
    z: number,
    x: number,
    y: number,
    size: number,
    allocCopy: (src: Float32Array) => Float32Array,
  ): Float32Array | null;
  /**
   * Synchronises any changed CPU SDF / bathymetry buffers to GPU `RawTexture`s and returns
   * the current shader state for `setOceanCoastlineState`.
   */
  getShaderState(
    worldMatrix: Matrix | null,
    bufferMeters: number,
    waterClarityMeters?: number,
    minFetchDepthMeters?: number,
    flatMode?: boolean,
  ): OceanCoastlineShaderState | null;
  /** Releases GPU textures (e.g. on WebGPU device loss) so they are lazily rebuilt on next draw. */
  resetGpuResources(): void;
  /** Monotonic revision incremented whenever SDF or bathymetry buffers change. */
  getRevision(): number;
  /** Subscribe to async coastline / bathymetry updates. */
  subscribe(listener: () => void): () => void;
  setPaused(paused: boolean): void;
  getStats(): CoastlineStoreStats;
  dispose(): void;
}

const GLOBAL_METERS_PER_TEXEL = EARTH_CIRCUMFERENCE_METERS / COASTLINE_SDF_TEXTURE_SIZE;
const IDENTITY_CENTER: readonly [number, number, number] = Object.freeze([0, 0, 0]);
const IDENTITY_X: readonly [number, number, number] = Object.freeze([1, 0, 0]);
const IDENTITY_Y: readonly [number, number, number] = Object.freeze([0, 1, 0]);
const IDENTITY_Z: readonly [number, number, number] = Object.freeze([0, 0, 1]);
const EMPTY_DETAIL_WINDOW: readonly [number, number, number, number] = Object.freeze([0, 0, 1, 0]);

function expandR8ToRgba(r8: Uint8Array, rgba: Uint8Array): void {
  const count = r8.length;
  for (let i = 0; i < count; i++) {
    const v = r8[i];
    const o = i * 4;
    rgba[o] = v;
    rgba[o + 1] = v;
    rgba[o + 2] = v;
    rgba[o + 3] = 255;
  }
}

function packDepthToRg(depthR8: Uint8Array, validR8: Uint8Array, rg: Uint8Array): void {
  const count = depthR8.length;
  for (let i = 0; i < count; i++) {
    const valid = validR8[i];
    const o = i * 2;
    // Premultiply depth by validity (0 when unloaded) so bilinear filtering across a
    // loaded/unloaded slot border recovers the exact loaded depth via R / max(G, 1e-4).
    rg[o] = valid > 0 ? depthR8[i] : 0;
    rg[o + 1] = valid;
  }
}

function expandDepthToRgba(depthR8: Uint8Array, validR8: Uint8Array, rgba: Uint8Array): void {
  const count = depthR8.length;
  for (let i = 0; i < count; i++) {
    const valid = validR8[i];
    const o = i * 4;
    rgba[o] = valid > 0 ? depthR8[i] : 0;
    rgba[o + 1] = valid;
    rgba[o + 2] = 0;
    rgba[o + 3] = 255;
  }
}

export function createCoastlineRuntime(
  scene: Scene,
  options: CoastlineRuntimeOptions = {},
): CoastlineRuntime {
  const listeners = new Set<() => void>();
  let disposed = false;

  const notifyChange = (): void => {
    if (disposed) return;
    options.onChange?.();
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // Isolate subscriber errors so remaining listeners still refresh.
      }
    }
  };

  const store: CoastlineStore = createCoastlineStore({
    ...options,
    onChange: notifyChange,
  });

  // Use native R8 / RG8 textures on WebGPU and WebGL2 (4× / 2× lower VRAM & bandwidth,
  // zero-copy direct upload of R8 SDF buffers); fall back to RGBA8 only on WebGL1.
  const engineCaps = (scene.getEngine?.() ?? {}) as { isWebGPU?: boolean; webGLVersion?: number };
  const useCompactFormats = Boolean(engineCaps.isWebGPU) || (engineCaps.webGLVersion ?? 2) >= 2;
  const sdfFormat = useCompactFormats ? Constants.TEXTUREFORMAT_RED : Constants.TEXTUREFORMAT_RGBA;
  const depthFormat = useCompactFormats ? Constants.TEXTUREFORMAT_RG : Constants.TEXTUREFORMAT_RGBA;

  // Lazily allocated GPU textures & staging buffers (only allocated when needed).
  let globalTexture: RawTexture | null = null;
  let detailTexture: RawTexture | null = null;
  let detailDepthTexture: RawTexture | null = null;
  let dummyTexture: RawTexture | null = null;
  let globalRgba: Uint8Array | null = null;
  let detailRgba: Uint8Array | null = null;
  let detailDepthBuf: Uint8Array | null = null;
  let uploadedGlobalRev = -1;
  let uploadedDetailRev = -1;
  let uploadedDetailDepthRev = -1;

  // Cached shader state so steady-state per-frame `getShaderState` calls allocate zero objects
  // and `setOceanCoastlineState` short-circuits via `a === b`.
  let cachedState: OceanCoastlineShaderState | null = null;
  let cachedGlobalRev = -1;
  let cachedDetailRev = -1;
  let cachedDepthRev = -1;
  let cachedHasDetail = false;
  let cachedHasDepth = false;
  let cachedWorldNull = true;
  const cachedWorldM = new Float32Array(16);
  let cachedBufferMeters = -1;
  let cachedClarityMeters = -1;
  let cachedMinFetchDepth = -1;
  let cachedFlatMode = false;

  // Unit ECEF axes and scratch vectors for worldMatrix transform (avoid per-frame allocations).
  const unitX = new Vector3(1, 0, 0);
  const unitY = new Vector3(0, 1, 0);
  const unitZ = new Vector3(0, 0, 1);
  const tmpCenter = Vector3.Zero();
  const tmpAxisX = new Vector3(1, 0, 0);
  const tmpAxisY = new Vector3(0, 1, 0);
  const tmpAxisZ = new Vector3(0, 0, 1);

  const ensureGlobalRgba = (): Uint8Array => {
    if (!globalRgba) {
      globalRgba = new Uint8Array(COASTLINE_SDF_TEXTURE_SIZE * COASTLINE_SDF_TEXTURE_SIZE * 4);
    }
    return globalRgba;
  };

  const ensureDetailRgba = (): Uint8Array => {
    if (!detailRgba) {
      detailRgba = new Uint8Array(COASTLINE_SDF_TEXTURE_SIZE * COASTLINE_SDF_TEXTURE_SIZE * 4);
    }
    return detailRgba;
  };

  const ensureDetailDepthBuf = (): Uint8Array => {
    if (!detailDepthBuf) {
      const channels = useCompactFormats ? 2 : 4;
      detailDepthBuf = new Uint8Array(COASTLINE_DEPTH_TEXTURE_SIZE * COASTLINE_DEPTH_TEXTURE_SIZE * channels);
    }
    return detailDepthBuf;
  };

  const ensureDummyTexture = (): RawTexture => {
    if (dummyTexture) return dummyTexture;
    // 1x1 neutral zero fallback when detail SDF or bathymetry is inactive.
    const data = new Uint8Array([0, 0, 0, 255]);
    const tex = new RawTexture(
      data,
      1,
      1,
      Constants.TEXTUREFORMAT_RGBA,
      scene,
      false,
      false,
      Texture.BILINEAR_SAMPLINGMODE,
      Constants.TEXTURETYPE_UNSIGNED_BYTE,
    );
    tex.name = "ocean-coastline-dummy";
    tex.wrapU = Texture.CLAMP_ADDRESSMODE;
    tex.wrapV = Texture.CLAMP_ADDRESSMODE;
    dummyTexture = tex;
    return tex;
  };

  const syncGlobalTexture = (): { texture: RawTexture; rev: number } => {
    const sdf = store.getGlobalSdf();
    const rev = store.getGlobalRevision();
    if (!globalTexture) {
      const data = useCompactFormats ? sdf.r8 : (() => { const b = ensureGlobalRgba(); expandR8ToRgba(sdf.r8, b); return b; })();
      const tex = new RawTexture(
        data,
        sdf.width,
        sdf.height,
        sdfFormat,
        scene,
        false,
        false,
        Texture.BILINEAR_SAMPLINGMODE,
        Constants.TEXTURETYPE_UNSIGNED_BYTE,
      );
      tex.name = "ocean-coastline-global-sdf";
      tex.wrapU = Texture.WRAP_ADDRESSMODE;
      tex.wrapV = Texture.CLAMP_ADDRESSMODE;
      globalTexture = tex;
      uploadedGlobalRev = rev;
      return { texture: tex, rev };
    }
    if (rev !== uploadedGlobalRev) {
      if (useCompactFormats) {
        globalTexture.update(sdf.r8);
      } else {
        const rgba = ensureGlobalRgba();
        expandR8ToRgba(sdf.r8, rgba);
        globalTexture.update(rgba);
      }
      uploadedGlobalRev = rev;
    }
    return { texture: globalTexture, rev };
  };

  const syncDetailTexture = (): {
    texture: BaseTexture;
    hasDetail: boolean;
    rev: number;
    detailWindow: readonly [number, number, number, number];
    detailMetersPerTexel: number;
  } => {
    const detail = store.getDetailSdf();
    const rev = store.getDetailRevision();
    if (!detail) {
      return {
        texture: ensureDummyTexture(),
        hasDetail: false,
        rev,
        detailWindow: EMPTY_DETAIL_WINDOW,
        detailMetersPerTexel: 0,
      };
    }
    if (!detailTexture) {
      const data = useCompactFormats
        ? detail.sdf.r8
        : (() => { const b = ensureDetailRgba(); expandR8ToRgba(detail.sdf.r8, b); return b; })();
      const tex = new RawTexture(
        data,
        detail.sdf.width,
        detail.sdf.height,
        sdfFormat,
        scene,
        false,
        false,
        Texture.BILINEAR_SAMPLINGMODE,
        Constants.TEXTURETYPE_UNSIGNED_BYTE,
      );
      tex.name = "ocean-coastline-detail-sdf";
      tex.wrapU = Texture.CLAMP_ADDRESSMODE;
      tex.wrapV = Texture.CLAMP_ADDRESSMODE;
      detailTexture = tex;
      uploadedDetailRev = rev;
    } else if (rev !== uploadedDetailRev) {
      if (useCompactFormats) {
        detailTexture.update(detail.sdf.r8);
      } else {
        const rgba = ensureDetailRgba();
        expandR8ToRgba(detail.sdf.r8, rgba);
        detailTexture.update(rgba);
      }
      uploadedDetailRev = rev;
    }
    const { window: win } = detail;
    return {
      texture: detailTexture,
      hasDetail: true,
      rev,
      detailWindow: [win.x0, win.y0, 2 ** win.zoom, win.tiles],
      detailMetersPerTexel: win.metersPerTexelAtEquator,
    };
  };

  const syncDetailDepthTexture = (): { texture: BaseTexture; hasBathymetry: boolean; rev: number } => {
    const depth = store.getDetailDepth();
    const rev = store.getDetailDepthRevision();
    if (!depth) {
      return { texture: ensureDummyTexture(), hasBathymetry: false, rev };
    }
    if (!detailDepthTexture) {
      const buf = ensureDetailDepthBuf();
      if (useCompactFormats) {
        packDepthToRg(depth.r8, depth.validMask, buf);
      } else {
        expandDepthToRgba(depth.r8, depth.validMask, buf);
      }
      const tex = new RawTexture(
        buf,
        depth.width,
        depth.height,
        depthFormat,
        scene,
        false,
        false,
        Texture.BILINEAR_SAMPLINGMODE,
        Constants.TEXTURETYPE_UNSIGNED_BYTE,
      );
      tex.name = "ocean-coastline-detail-depth";
      tex.wrapU = Texture.CLAMP_ADDRESSMODE;
      tex.wrapV = Texture.CLAMP_ADDRESSMODE;
      detailDepthTexture = tex;
      uploadedDetailDepthRev = rev;
    } else if (rev !== uploadedDetailDepthRev) {
      const buf = ensureDetailDepthBuf();
      if (useCompactFormats) {
        packDepthToRg(depth.r8, depth.validMask, buf);
      } else {
        expandDepthToRgba(depth.r8, depth.validMask, buf);
      }
      detailDepthTexture.update(buf);
      uploadedDetailDepthRev = rev;
    }
    return { texture: detailDepthTexture, hasBathymetry: true, rev };
  };

  const releaseGpuTextures = (): void => {
    globalTexture?.dispose();
    detailTexture?.dispose();
    detailDepthTexture?.dispose();
    dummyTexture?.dispose();
    globalTexture = null;
    detailTexture = null;
    detailDepthTexture = null;
    dummyTexture = null;
    uploadedGlobalRev = -1;
    uploadedDetailRev = -1;
    uploadedDetailDepthRev = -1;
    cachedState = null;
  };

  const sameWorldMatrix = (worldMatrix: Matrix | null): boolean => {
    if (!worldMatrix) return cachedWorldNull;
    if (cachedWorldNull) return false;
    const m = worldMatrix.m;
    for (let i = 0; i < 16; i++) {
      if (m[i] !== cachedWorldM[i]) return false;
    }
    return true;
  };

  return {
    updateView(latDeg, lonDeg, altMeters, bufferMeters) {
      if (disposed) return;
      store.updateView(latDeg, lonDeg, altMeters, bufferMeters);
    },

    classifyMercatorBounds(u0, u1, v0, v1, bufferMeters, minFetchDepthMeters = 0) {
      return store.classifyMercatorBounds(u0, u1, v0, v1, bufferMeters, minFetchDepthMeters);
    },

    classifyTile(z, x, y, bufferMeters, minFetchDepthMeters = 0) {
      return store.classifyTile(z, x, y, bufferMeters, minFetchDepthMeters);
    },

    isOceanPoint(u, v) {
      return store.isOceanPoint(u, v);
    },

    flattenNegativeHeights(heights, z, x, y, size, allocCopy) {
      return store.flattenNegativeHeights(heights, z, x, y, size, allocCopy);
    },

    getShaderState(worldMatrix, bufferMeters, waterClarityMeters = 0, minFetchDepthMeters = 0, flatMode = false) {
      if (disposed) return null;
      const normBuffer = Number.isFinite(bufferMeters) && bufferMeters > 0 ? bufferMeters : 0;
      const normClarity = Number.isFinite(waterClarityMeters) && waterClarityMeters > 0 ? waterClarityMeters : 0;
      const normMinDepth = Number.isFinite(minFetchDepthMeters) && minFetchDepthMeters > 0 ? minFetchDepthMeters : 0;
      const normFlat = Boolean(flatMode);

      const g = syncGlobalTexture();
      const d = syncDetailTexture();
      const depth = syncDetailDepthTexture();

      if (
        cachedState
        && g.rev === cachedGlobalRev
        && d.rev === cachedDetailRev
        && depth.rev === cachedDepthRev
        && d.hasDetail === cachedHasDetail
        && depth.hasBathymetry === cachedHasDepth
        && normBuffer === cachedBufferMeters
        && normClarity === cachedClarityMeters
        && normMinDepth === cachedMinFetchDepth
        && normFlat === cachedFlatMode
        && sameWorldMatrix(worldMatrix)
      ) {
        return cachedState;
      }

      let earthCenter: readonly [number, number, number];
      let axisX: readonly [number, number, number];
      let axisY: readonly [number, number, number];
      let axisZ: readonly [number, number, number];
      if (worldMatrix) {
        Vector3.TransformCoordinatesToRef(Vector3.ZeroReadOnly, worldMatrix, tmpCenter);
        Vector3.TransformNormalToRef(unitX, worldMatrix, tmpAxisX);
        Vector3.TransformNormalToRef(unitY, worldMatrix, tmpAxisY);
        Vector3.TransformNormalToRef(unitZ, worldMatrix, tmpAxisZ);
        tmpAxisX.normalize();
        tmpAxisY.normalize();
        tmpAxisZ.normalize();
        earthCenter = [tmpCenter.x, tmpCenter.y, tmpCenter.z];
        axisX = [tmpAxisX.x, tmpAxisX.y, tmpAxisX.z];
        axisY = [tmpAxisY.x, tmpAxisY.y, tmpAxisY.z];
        axisZ = [tmpAxisZ.x, tmpAxisZ.y, tmpAxisZ.z];
        cachedWorldNull = false;
        cachedWorldM.set(worldMatrix.m);
      } else {
        earthCenter = IDENTITY_CENTER;
        axisX = IDENTITY_X;
        axisY = IDENTITY_Y;
        axisZ = IDENTITY_Z;
        cachedWorldNull = true;
      }

      cachedGlobalRev = g.rev;
      cachedDetailRev = d.rev;
      cachedDepthRev = depth.rev;
      cachedHasDetail = d.hasDetail;
      cachedHasDepth = depth.hasBathymetry;
      cachedBufferMeters = normBuffer;
      cachedClarityMeters = normClarity;
      cachedMinFetchDepth = normMinDepth;
      cachedFlatMode = normFlat;

      cachedState = {
        earthCenter,
        axisX,
        axisY,
        axisZ,
        globalTexture: g.texture,
        detailTexture: d.texture,
        detailDepthTexture: depth.texture,
        hasBathymetry: depth.hasBathymetry,
        detailWindow: d.detailWindow,
        detailMetersPerTexel: d.detailMetersPerTexel,
        globalMetersPerTexel: GLOBAL_METERS_PER_TEXEL,
        bufferMeters: normBuffer,
        waterClarityMeters: normClarity,
        minFetchDepthMeters: normMinDepth,
        flatMode: normFlat,
      };
      return cachedState;
    },

    resetGpuResources() {
      releaseGpuTextures();
    },

    getRevision: () => store.getRevision(),

    subscribe(listener) {
      if (disposed) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    setPaused(paused) {
      store.setPaused(paused);
    },

    getStats: () => store.getStats(),

    dispose() {
      if (disposed) return;
      disposed = true;
      listeners.clear();
      store.dispose();
      releaseGpuTextures();
      globalRgba = null;
      detailRgba = null;
      detailDepthBuf = null;
    },
  };
}
