/**
 * Opt-in raster overlay compositing for 2D terrain tiles (`map.overlay.*`,
 * default off). Supports any combination of free transparent or chart overlays
 * from `RASTER_OVERLAY_SOURCES` (USGS NHD Hydrography, Waymarked Trails,
 * OpenRailwayMap, OpenSeaMap, OpenSnowMap, FAA Aeronautical Charts, NOAA
 * NEXRAD Radar, EOX Borders & Labels).
 *
 * Uses a single dual GLSL + WGSL MaterialPluginBase (priority 260: after
 * imagery atlas at 200 and ocean surface at 250, before hillshade at 275 and
 * terrain light at 300). Single-layer tiles bind the cached overlay texture
 * directly; multi-layer tiles composite ready layers onto a visibility-pinned
 * LRU DynamicTexture cache with bounded concurrent network fetches and
 * per-frame GPU upload budgets so enabling many overlays stays at 60 fps.
 */
import {
  DynamicTexture,
  MaterialDefines,
  MaterialPluginBase,
  ShaderLanguage,
  Texture,
  type AbstractMesh,
  type BaseTexture,
  type Material,
  type Scene,
  type UniformBuffer,
} from "@babylonjs/core";
import {
  isTileInRasterOverlayRange,
  rasterOverlayTileUrl,
  resolveRasterOverlayTile,
  USGS_HYDRO_CACHED_BOUNDS,
  USGS_HYDRO_CACHED_MAX_ZOOM,
  USGS_HYDRO_CACHED_URL_TEMPLATE,
  USGS_HYDRO_OVERLAY_ID,
  type RasterOverlaySource,
  type RasterOverlayTileCoord,
} from "../../map/rasterOverlays.js";

export {
  USGS_HYDRO_CACHED_BOUNDS,
  USGS_HYDRO_CACHED_MAX_ZOOM,
  USGS_HYDRO_CACHED_URL_TEMPLATE,
  USGS_HYDRO_OVERLAY_ID,
};

const PLUGIN_NAME = "UsgsHydroOverlay";
const USGS_HYDRO_SOURCE: RasterOverlaySource = {
  id: "usgs-hydro",
  settingId: USGS_HYDRO_OVERLAY_ID,
  label: "USGS Hydrography",
  providerId: "usgs",
  provider: "USGS The National Map",
  description: "USGS National Hydrography Dataset (USGSHydroCached) tiles.",
  urlTemplate: USGS_HYDRO_CACHED_URL_TEMPLATE,
  minZoom: 0,
  maxZoom: USGS_HYDRO_CACHED_MAX_ZOOM,
  opacity: 0.92,
  overOcean: false,
  bounds: USGS_HYDRO_CACHED_BOUNDS,
  attribution: "USGS The National Map (NHD)",
  attributionUrl: "https://www.usgs.gov/programs/national-geospatial-program/national-map",
};

export type HydroTileCoord = RasterOverlayTileCoord;

export function usgsHydroTileUrl(tile: HydroTileCoord): string {
  return rasterOverlayTileUrl(USGS_HYDRO_SOURCE, tile);
}

export function isTileInUsgsHydroBounds(tile: HydroTileCoord): boolean {
  return isTileInRasterOverlayRange(USGS_HYDRO_SOURCE, tile);
}

/**
 * Clamp a terrain tile coordinate to the finest zoom served by `USGSHydroCached`
 * (`z <= 16`) and compute the `(uOffset, vOffset, uvScale)` sub-rect within that tile.
 */
export function resolveUsgsHydroTile(tile: HydroTileCoord): {
  tile: HydroTileCoord;
  uOffset: number;
  vOffset: number;
  uvScale: number;
} {
  return resolveRasterOverlayTile(USGS_HYDRO_SOURCE, tile);
}

class HydroOverlayDefines extends MaterialDefines {
  USGS_HYDRO_OVERLAY = false;
}

/**
 * Dual GLSL + WGSL alpha-compositing plugin (priority 260: after imagery atlas
 * at 200 and ocean surface at 250, before hillshade at 275 and terrain light
 * at 300). Leaves shaders untouched until a tile binds an overlay texture.
 *
 * Sea-tile filtering is controlled per overlay in JS (`overlay.overOcean`), so
 * nautical seamarks, weather radar, and aviation charts render over the ocean
 * while land-only overlays skip sea tiles with zero network requests.
 */
export class HydroOverlayMaterialPlugin extends MaterialPluginBase {
  private texture: BaseTexture | null = null;
  private opacity = 0.92;
  private uOffset = 0;
  private vOffset = 0;
  private uvScale = 1;

  constructor(material: Material) {
    super(material, PLUGIN_NAME, 260, new HydroOverlayDefines(), true, true);
  }

  override isCompatible(shaderLanguage: ShaderLanguage): boolean {
    return shaderLanguage === ShaderLanguage.GLSL || shaderLanguage === ShaderLanguage.WGSL;
  }

  setHydroTexture(
    texture: BaseTexture | null,
    subRect?: { uOffset: number; vOffset: number; uvScale: number },
    opacity = 0.92,
  ): boolean {
    const had = this.texture !== null;
    const has = texture !== null;
    const nextU = subRect?.uOffset ?? 0;
    const nextV = subRect?.vOffset ?? 0;
    const nextS = subRect?.uvScale ?? 1;
    const changed = this.texture !== texture
      || !Object.is(this.uOffset, nextU)
      || !Object.is(this.vOffset, nextV)
      || !Object.is(this.uvScale, nextS)
      || !Object.is(this.opacity, opacity);
    this.texture = texture;
    this.uOffset = nextU;
    this.vOffset = nextV;
    this.uvScale = nextS;
    this.opacity = opacity;
    if (had !== has) {
      this.markAllDefinesAsDirty();
      const mat = this._material as Material & { isFrozen?: boolean; markDirty?: () => void };
      mat.getScene?.()?.resetCachedMaterial?.();
      if (mat.isFrozen) mat.markDirty?.();
    } else if (changed && has) {
      const mat = this._material as Material & { isFrozen?: boolean; markDirty?: () => void };
      mat.getScene?.()?.resetCachedMaterial?.();
      if (mat.isFrozen) mat.markDirty?.();
    }
    return changed;
  }

  getHydroTexture(): BaseTexture | null {
    return this.texture;
  }

  override prepareDefines(defines: HydroOverlayDefines): void {
    defines.USGS_HYDRO_OVERLAY = this.texture !== null;
  }

  override getAttributes(attributes: string[], _scene: Scene, mesh: AbstractMesh): void {
    if (this.texture && mesh.isVerticesDataPresent("uv") && !attributes.includes("uv")) {
      attributes.push("uv");
    }
  }

  override getSamplers(samplers: string[]): void {
    samplers.push("usgsHydroTexture");
  }

  override getUniforms(shaderLanguage: ShaderLanguage = ShaderLanguage.GLSL) {
    const wgsl = shaderLanguage === ShaderLanguage.WGSL;
    return {
      ubo: [{ name: "usgsHydroParams", size: 4, type: "vec4" }],
      fragment: `#ifdef USGS_HYDRO_OVERLAY\n${wgsl ? "uniform usgsHydroParams: vec4f;" : "uniform vec4 usgsHydroParams;"}\n#endif`,
    };
  }

  override bindForSubMesh(uniformBuffer: UniformBuffer): void {
    if (!this.texture) return;
    uniformBuffer.updateFloat4("usgsHydroParams", this.opacity, this.uOffset, this.vOffset, this.uvScale);
    uniformBuffer.setTexture("usgsHydroTexture", this.texture);
  }

  override getCustomCode(shaderType: string, shaderLanguage: ShaderLanguage = ShaderLanguage.GLSL): { [pointName: string]: string } | null {
    if (shaderLanguage === ShaderLanguage.WGSL) {
      return shaderType === "vertex"
        ? {
          CUSTOM_VERTEX_DEFINITIONS: `#ifdef USGS_HYDRO_OVERLAY
#if !defined(UV1) && !defined(IMAGERY_ATLAS)
attribute uv: vec2f;
#endif
varying vHydroUV: vec2f;
#endif`,
          CUSTOM_VERTEX_MAIN_END: `#ifdef USGS_HYDRO_OVERLAY
vertexOutputs.vHydroUV = vertexInputs.uv;
#endif`,
        }
        : {
          CUSTOM_FRAGMENT_DEFINITIONS: `#ifdef USGS_HYDRO_OVERLAY
var usgsHydroTextureSampler: sampler;
var usgsHydroTexture: texture_2d<f32>;
varying vHydroUV: vec2f;
#endif`,
          CUSTOM_FRAGMENT_UPDATE_DIFFUSE: `#ifdef USGS_HYDRO_OVERLAY
let hydroUv = vec2f(uniforms.usgsHydroParams.y + fragmentInputs.vHydroUV.x * uniforms.usgsHydroParams.w, uniforms.usgsHydroParams.z + fragmentInputs.vHydroUV.y * uniforms.usgsHydroParams.w);
let hydroSample = textureSample(usgsHydroTexture, usgsHydroTextureSampler, hydroUv);
let hydroMix = clamp(hydroSample.a * uniforms.usgsHydroParams.x, 0.0, 1.0);
baseColor = vec4f(mix(baseColor.rgb, hydroSample.rgb, hydroMix), baseColor.a);
#endif`,
        };
    }
    return shaderType === "vertex"
      ? {
        CUSTOM_VERTEX_DEFINITIONS: `#ifdef USGS_HYDRO_OVERLAY
#if !defined(UV1) && !defined(IMAGERY_ATLAS)
attribute vec2 uv;
#endif
varying vec2 vHydroUV;
#endif`,
        CUSTOM_VERTEX_MAIN_END: `#ifdef USGS_HYDRO_OVERLAY
vHydroUV = uv;
#endif`,
      }
      : {
        CUSTOM_FRAGMENT_DEFINITIONS: `#ifdef USGS_HYDRO_OVERLAY
uniform sampler2D usgsHydroTexture;
varying vec2 vHydroUV;
#endif`,
        CUSTOM_FRAGMENT_UPDATE_DIFFUSE: `#ifdef USGS_HYDRO_OVERLAY
vec2 hydroUv = vec2(usgsHydroParams.y + vHydroUV.x * usgsHydroParams.w, usgsHydroParams.z + vHydroUV.y * usgsHydroParams.w);
vec4 hydroSample = texture2D(usgsHydroTexture, hydroUv);
float hydroMix = clamp(hydroSample.a * usgsHydroParams.x, 0.0, 1.0);
baseColor.rgb = mix(baseColor.rgb, hydroSample.rgb, hydroMix);
#endif`,
      };
  }

  override getClassName(): string {
    return "HydroOverlayMaterialPlugin";
  }
}

export function getHydroOverlayPlugin(material: Material): HydroOverlayMaterialPlugin | null {
  const existing = material.pluginManager?.getPlugin(PLUGIN_NAME);
  return existing instanceof HydroOverlayMaterialPlugin ? existing : null;
}

export function attachHydroOverlayPlugin(material: Material): HydroOverlayMaterialPlugin | null {
  if (typeof (material as Material & { getScene?: unknown }).getScene !== "function") return null;
  return getHydroOverlayPlugin(material) ?? new HydroOverlayMaterialPlugin(material);
}

export interface RasterOverlayTileTarget {
  readonly tile: RasterOverlayTileCoord;
  readonly plugin: HydroOverlayMaterialPlugin | null;
  readonly isSea: boolean;
}

export interface RasterOverlayCache {
  syncTile(
    tile: RasterOverlayTileCoord,
    plugin: HydroOverlayMaterialPlugin | null,
    activeOverlays: readonly RasterOverlaySource[],
    isSea: boolean,
  ): void;
  /**
   * Synchronize all currently visible tiles in one pass:
   * - Pins every image and composite needed by visible tiles so LRU eviction
   *   never disposes a texture that is currently bound to a visible tile.
   * - Throttles concurrent network requests (`maxConcurrentFetches`) and drops
   *   queued fetches that scrolled out of view.
   * - Caps GPU texture uploads/composites per frame (`maxUploadsPerFrame`);
   *   returns `true` while additional ready tiles remain to be uploaded on
   *   subsequent frames.
   */
  syncVisible(
    targets: readonly RasterOverlayTileTarget[],
    activeOverlays: readonly RasterOverlaySource[],
  ): boolean;
  clear(plugins: Iterable<HydroOverlayMaterialPlugin | null | undefined>): void;
  dispose(): void;
}

export interface UsgsHydroOverlayCache {
  syncTile(tile: HydroTileCoord, plugin: HydroOverlayMaterialPlugin | null, enabled: boolean, isSea: boolean): void;
  clear(plugins: Iterable<HydroOverlayMaterialPlugin | null | undefined>): void;
  dispose(): void;
}

type ImageStatus = "queued" | "loading" | "ready" | "failed";

interface CachedOverlayImage {
  readonly key: string;
  readonly url: string;
  image: HTMLImageElement | null;
  texture: DynamicTexture | null;
  status: ImageStatus;
}

interface CachedCompositeTexture {
  texture: DynamicTexture;
  signature: string;
}

const IDENTITY_SUBRECT = { uOffset: 0, vOffset: 0, uvScale: 1 } as const;
const COMPOSITE_SIZE = 256;

function makeDynamicTexture(name: string, width: number, height: number, scene: Scene): DynamicTexture {
  const dt = new DynamicTexture(name, { width, height }, scene, false, Texture.BILINEAR_SAMPLINGMODE);
  dt.hasAlpha = true;
  dt.wrapU = Texture.CLAMP_ADDRESSMODE;
  dt.wrapV = Texture.CLAMP_ADDRESSMODE;
  return dt;
}

/**
 * Visibility-pinned LRU texture cache supporting one or many simultaneous
 * opt-in raster overlays per terrain tile. Sends zero requests while
 * `activeOverlays` is empty, bounds concurrent tile downloads, and spreads GPU
 * texture uploads across frames so toggling many layers never freezes rendering.
 */
export function createRasterOverlayCache(
  scene: Scene,
  onReady: () => void,
  maxImageEntries = 256,
  maxCompositeEntries = 128,
  maxConcurrentFetches = 12,
  maxUploadsPerFrame = 8,
): RasterOverlayCache {
  const images = new Map<string, CachedOverlayImage>();
  const composites = new Map<string, CachedCompositeTexture>();
  const pendingQueue = new Set<string>();
  const trackedPlugins = new Set<HydroOverlayMaterialPlugin>();
  let pinnedImages = new Set<string>();
  let inFlightCount = 0;
  let readyNotified = false;
  let disposed = false;

  const detachTexture = (tex: BaseTexture | null | undefined): void => {
    if (!tex) return;
    for (const plugin of trackedPlugins) {
      if (plugin.getHydroTexture() === tex) {
        plugin.setHydroTexture(null);
      }
    }
  };

  const scheduleReadyNotify = (): void => {
    if (disposed || readyNotified) return;
    readyNotified = true;
    queueMicrotask(() => {
      readyNotified = false;
      if (!disposed) onReady();
    });
  };

  const pumpFetchQueue = (): void => {
    if (disposed || typeof Image === "undefined") return;
    while (inFlightCount < maxConcurrentFetches && pendingQueue.size > 0) {
      // Prefer queued tiles that are currently visible; discard ones that left view.
      let chosenKey: string | undefined;
      for (const key of pendingQueue) {
        if (pinnedImages.size === 0 || pinnedImages.has(key)) {
          chosenKey = key;
          break;
        }
        pendingQueue.delete(key);
        const stale = images.get(key);
        if (stale && stale.status === "queued") {
          images.delete(key);
        }
      }
      if (!chosenKey) break;
      pendingQueue.delete(chosenKey);
      const entry = images.get(chosenKey);
      if (!entry || entry.status !== "queued") continue;

      entry.status = "loading";
      inFlightCount += 1;
      const img = new Image();
      img.crossOrigin = "anonymous";
      entry.image = img;
      img.onload = () => {
        inFlightCount = Math.max(0, inFlightCount - 1);
        if (disposed || images.get(entry.key) !== entry) {
          pumpFetchQueue();
          return;
        }
        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
          entry.status = "ready";
          scheduleReadyNotify();
        } else {
          entry.status = "failed";
        }
        pumpFetchQueue();
      };
      img.onerror = () => {
        inFlightCount = Math.max(0, inFlightCount - 1);
        if (images.get(entry.key) === entry) {
          entry.status = "failed";
        }
        pumpFetchQueue();
      };
      img.src = entry.url;
    }
  };

  const evictImages = (pinned: ReadonlySet<string>): void => {
    if (images.size <= maxImageEntries) return;
    for (const [key, entry] of images) {
      if (images.size <= maxImageEntries) break;
      if (pinned.has(key) || entry.status === "loading") continue;
      pendingQueue.delete(key);
      images.delete(key);
      if (entry.texture) {
        detachTexture(entry.texture);
        entry.texture.dispose();
        entry.texture = null;
      }
    }
  };

  const evictComposites = (pinned: ReadonlySet<string>): void => {
    if (composites.size <= maxCompositeEntries) return;
    for (const [key, comp] of composites) {
      if (composites.size <= maxCompositeEntries) break;
      if (pinned.has(key)) continue;
      composites.delete(key);
      detachTexture(comp.texture);
      comp.texture.dispose();
    }
  };

  const ensureImage = (overlay: RasterOverlaySource, resolvedTile: RasterOverlayTileCoord): CachedOverlayImage | null => {
    const key = `${overlay.id}:${resolvedTile.z}/${resolvedTile.x}/${resolvedTile.y}`;
    const existing = images.get(key);
    if (existing) {
      images.delete(key);
      images.set(key, existing);
      return existing;
    }
    if (typeof Image === "undefined") return null;
    const next: CachedOverlayImage = {
      key,
      url: rasterOverlayTileUrl(overlay, resolvedTile),
      image: null,
      texture: null,
      status: "queued",
    };
    images.set(key, next);
    pendingQueue.add(key);
    return next;
  };

  const ensureSingleTexture = (
    key: string,
    entry: CachedOverlayImage,
    uploadBudget: { remaining: number; exhausted: boolean },
  ): DynamicTexture | null => {
    if (entry.texture) return entry.texture;
    if (!entry.image || entry.status !== "ready") return null;
    if (uploadBudget.remaining <= 0) {
      uploadBudget.exhausted = true;
      return null;
    }
    const w = entry.image.naturalWidth || COMPOSITE_SIZE;
    const h = entry.image.naturalHeight || COMPOSITE_SIZE;
    const dt = makeDynamicTexture(`raster-overlay:${key}`, w, h, scene);
    const ctx = dt.getContext();
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(entry.image, 0, 0, w, h);
    dt.update(false);
    entry.texture = dt;
    uploadBudget.remaining -= 1;
    return dt;
  };

  const syncTarget = (
    target: RasterOverlayTileTarget,
    activeOverlays: readonly RasterOverlaySource[],
    pinnedImgKeys: Set<string> | null,
    pinnedCompKeys: Set<string> | null,
    uploadBudget: { remaining: number; exhausted: boolean },
  ): void => {
    const { tile, plugin, isSea } = target;
    if (!plugin) return;
    trackedPlugins.add(plugin);
    if (disposed || activeOverlays.length === 0) {
      plugin.setHydroTexture(null);
      return;
    }

    const applicable: Array<{
      overlay: RasterOverlaySource;
      resolved: ReturnType<typeof resolveRasterOverlayTile>;
      key: string;
      entry: CachedOverlayImage;
    }> = [];

    for (const overlay of activeOverlays) {
      if (isSea && !overlay.overOcean) continue;
      if (!isTileInRasterOverlayRange(overlay, tile)) continue;
      const resolved = resolveRasterOverlayTile(overlay, tile);
      const key = `${overlay.id}:${resolved.tile.z}/${resolved.tile.x}/${resolved.tile.y}`;
      pinnedImgKeys?.add(key);
      const entry = ensureImage(overlay, resolved.tile);
      if (entry && entry.status === "ready") {
        applicable.push({ overlay, resolved, key, entry });
      }
    }

    if (applicable.length === 0) {
      plugin.setHydroTexture(null);
      return;
    }

    if (applicable.length === 1) {
      const only = applicable[0]!;
      const tex = ensureSingleTexture(only.key, only.entry, uploadBudget);
      if (tex) {
        plugin.setHydroTexture(tex, only.resolved, only.overlay.opacity);
      } else if (!uploadBudget.exhausted) {
        plugin.setHydroTexture(null);
      }
      return;
    }

    // Multiple ready overlays on the same tile: composite in stack order into one cached 256×256 texture.
    const tileKey = `${tile.z}/${tile.x}/${tile.y}`;
    pinnedCompKeys?.add(tileKey);
    const signature = applicable.map(item => `${item.key}@${item.overlay.opacity}`).join("|");
    const existingComp = composites.get(tileKey);
    if (existingComp && existingComp.signature === signature) {
      composites.delete(tileKey);
      composites.set(tileKey, existingComp);
      plugin.setHydroTexture(existingComp.texture, IDENTITY_SUBRECT, 1);
      return;
    }

    if (uploadBudget.remaining <= 0) {
      uploadBudget.exhausted = true;
      return;
    }

    const dt = existingComp?.texture ?? makeDynamicTexture(`raster-overlay-comp:${tileKey}`, COMPOSITE_SIZE, COMPOSITE_SIZE, scene);
    const ctx = dt.getContext();
    ctx.save();
    ctx.clearRect(0, 0, COMPOSITE_SIZE, COMPOSITE_SIZE);
    for (const item of applicable) {
      const img = item.entry.image;
      if (!img) continue;
      const iw = img.naturalWidth || COMPOSITE_SIZE;
      const ih = img.naturalHeight || COMPOSITE_SIZE;
      const sx = item.resolved.uOffset * iw;
      const sy = item.resolved.vOffset * ih;
      const sw = item.resolved.uvScale * iw;
      const sh = item.resolved.uvScale * ih;
      ctx.globalAlpha = item.overlay.opacity;
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, COMPOSITE_SIZE, COMPOSITE_SIZE);
    }
    ctx.restore();
    dt.update(false);
    uploadBudget.remaining -= 1;

    composites.delete(tileKey);
    composites.set(tileKey, { texture: dt, signature });
    plugin.setHydroTexture(dt, IDENTITY_SUBRECT, 1);
  };

  return {
    syncTile(tile, plugin, activeOverlays, isSea) {
      const budget = { remaining: Number.POSITIVE_INFINITY, exhausted: false };
      syncTarget({ tile, plugin, isSea }, activeOverlays, null, null, budget);
      pumpFetchQueue();
      evictImages(pinnedImages);
      evictComposites(new Set());
    },

    syncVisible(targets, activeOverlays) {
      if (disposed) return false;
      const nextPinnedImages = new Set<string>();
      const nextPinnedComposites = new Set<string>();
      const budget = { remaining: Math.max(1, maxUploadsPerFrame), exhausted: false };

      // Process finest (closest-to-camera) tiles first so foreground overlays download and upload before distant horizon tiles.
      const ordered = targets.length > 1
        ? [...targets].sort((a, b) => b.tile.z - a.tile.z)
        : targets;
      for (const target of ordered) {
        syncTarget(target, activeOverlays, nextPinnedImages, nextPinnedComposites, budget);
      }

      pinnedImages = nextPinnedImages;
      pumpFetchQueue();
      evictImages(nextPinnedImages);
      evictComposites(nextPinnedComposites);
      return budget.exhausted;
    },

    clear(plugins) {
      for (const plugin of plugins) plugin?.setHydroTexture(null);
      for (const plugin of trackedPlugins) plugin.setHydroTexture(null);
      trackedPlugins.clear();
      pendingQueue.clear();
      pinnedImages.clear();
      for (const entry of images.values()) entry.texture?.dispose();
      images.clear();
      for (const comp of composites.values()) comp.texture.dispose();
      composites.clear();
    },

    dispose() {
      disposed = true;
      for (const plugin of trackedPlugins) plugin.setHydroTexture(null);
      trackedPlugins.clear();
      pendingQueue.clear();
      pinnedImages.clear();
      for (const entry of images.values()) entry.texture?.dispose();
      images.clear();
      for (const comp of composites.values()) comp.texture.dispose();
      composites.clear();
    },
  };
}

/** Backwards-compatible wrapper for single-layer USGS hydrography tests/callers. */
export function createUsgsHydroOverlayCache(
  scene: Scene,
  onReady: () => void,
  maxEntries = 64,
): UsgsHydroOverlayCache {
  const cache = createRasterOverlayCache(scene, onReady, maxEntries, 16);
  const single = [USGS_HYDRO_SOURCE] as const;
  return {
    syncTile(tile, plugin, enabled, isSea) {
      cache.syncTile(tile, plugin, enabled ? single : [], isSea);
    },
    clear(plugins) {
      cache.clear(plugins);
    },
    dispose() {
      cache.dispose();
    },
  };
}
