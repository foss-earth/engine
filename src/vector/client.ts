import { createLru } from "./cache.js";
import { decodeOpenMapTile, emptyOpenMapTile, openMapTileBytes, type OpenMapTile } from "./openMapTiles.js";
import { FALLBACK_SOURCE, OPENFREEMAP_TILEJSON_URL, parseTileJson, resolveVectorProvider, tileUrl, type TileSource } from "./tilejson.js";
import { idealZoom, latchedZoom, selectVectorTiles, tileKey, type TileCoord, type VectorView } from "./tileMath.js";

const MAX_TILE_BYTES = 4_000_000;

export interface VectorLimits {
  maxResidentTiles: number;
  maxInflight: number;
  maxAttempts: number;
  retryBaseMs: number;
  maxTiles: number;
}

export const VECTOR_LIMITS: VectorLimits = {
  maxResidentTiles: 48,
  maxInflight: 4,
  maxAttempts: 4,
  retryBaseMs: 200,
  maxTiles: 36,
};

export interface VectorResponse {
  ok: boolean;
  status?: number;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type VectorFetch = (url: string, init: { signal: AbortSignal; credentials: RequestCredentials }) => Promise<VectorResponse>;

/** Optional off-main-thread MVT decoder (e.g. Worker pool). */
export type VectorTileDecoder = (bytes: Uint8Array, request: { priority: number; signal: AbortSignal }) => Promise<OpenMapTile>;

export interface VectorLoadError {
  readonly kind: "tilejson" | "tile";
  readonly url: string;
  readonly status: number | null;
  readonly error: unknown;
  readonly tile?: TileCoord;
}

export interface VectorClientOptions {
  fetch?: VectorFetch;
  /** Off-thread decoder; falls back to synchronous `decodeOpenMapTile` when omitted. */
  decodeTile?: VectorTileDecoder;
  nowMs: () => number;
  after: (callback: () => void, delayMs: number) => () => void;
  onDownloadBytes?: (bytes: number) => void;
  onLoadError?: (info: VectorLoadError) => void;
  onChange?: () => void;
  /** Provider ID from `VECTOR_PROVIDERS` (defaults to `openfreemap`). */
  providerId?: string;
  tileJsonUrl?: string;
  limits?: Partial<VectorLimits>;
}

export interface VectorClientStats {
  fetchesStarted: number;
  inflight: number;
  resident: number;
  cacheEntries: number;
  bytes: number;
  revision: number;
}

export interface VectorClient {
  setEnabled(enabled: boolean): void;
  setSuspended(suspended: boolean): void;
  setProvider?(providerId: string): void;
  setView(view: VectorView): void;
  update(): void;
  tiles(): readonly TileCoord[];
  wants(key: string): boolean;
  peek(tile: TileCoord): OpenMapTile | undefined;
  revision(): number;
  stats(): VectorClientStats;
  dispose(): void;
}

interface Cached {
  tile: OpenMapTile;
  failed: boolean;
}

export function createVectorClient(options: VectorClientOptions): VectorClient {
  const limits: VectorLimits = { ...VECTOR_LIMITS, ...options.limits };
  const fetchImpl: VectorFetch = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
  let provider = resolveVectorProvider(options.providerId);
  let customTileJsonUrl = options.tileJsonUrl;
  const cache = createLru<Cached>(limits.maxResidentTiles);
  const inflight = new Map<string, AbortController>();
  const attempts = new Map<string, number>();
  const retryAt = new Map<string, number>();
  const timers = new Map<string, () => void>();
  const view: VectorView = {
    latDeg: 0, lonDeg: 0, headingDeg: 0, pitchDeg: 90, distanceMeters: 1, fovRad: 1, viewportWidthPx: 1, viewportHeightPx: 1,
  };
  let hasView = false;
  let enabled = false;
  let suspended = false;
  let active = false;
  let disposed = false;
  let pumping = false;
  let queued = false;
  let fetchesStarted = 0;
  let revision = 0;
  let latched = -1;
  let source: TileSource = provider.template
    ? { template: provider.template, minZoom: provider.minZoom, maxZoom: provider.maxZoom, attribution: provider.attribution }
    : FALLBACK_SOURCE;
  let sourceState: "idle" | "loading" | "ready" = "idle";
  let sourceAbort: AbortController | null = null;
  let selected: TileCoord[] = [];
  let wanted = new Set<string>();
  const selectAnchor = { lat: Number.NaN, lon: Number.NaN, distance: Number.NaN, pitch: Number.NaN, fov: Number.NaN, width: 0, height: 0, zoom: -1 };

  function changed(): void {
    revision += 1;
    options.onChange?.();
  }

  function residentCount(): number {
    let count = 0;
    for (const key of wanted) if (cache.has(key)) count += 1;
    return count;
  }

  function selectionStale(): boolean {
    return Math.abs(view.latDeg - selectAnchor.lat) > 1e-5
      || Math.abs(view.lonDeg - selectAnchor.lon) > 1e-5
      || Math.abs(view.distanceMeters - selectAnchor.distance) / Math.max(view.distanceMeters, 1) > 0.02
      || Math.abs(view.pitchDeg - selectAnchor.pitch) > 1
      || Math.abs(view.fovRad - selectAnchor.fov) > 0.01
      || view.viewportWidthPx !== selectAnchor.width
      || view.viewportHeightPx !== selectAnchor.height
      || latched !== selectAnchor.zoom;
  }

  function rememberSelection(): void {
    selectAnchor.lat = view.latDeg;
    selectAnchor.lon = view.lonDeg;
    selectAnchor.distance = view.distanceMeters;
    selectAnchor.pitch = view.pitchDeg;
    selectAnchor.fov = view.fovRad;
    selectAnchor.width = view.viewportWidthPx;
    selectAnchor.height = view.viewportHeightPx;
    selectAnchor.zoom = latched;
  }

  function publish(next: TileCoord[]): void {
    selected = next;
    wanted = new Set();
    for (let i = 0; i < next.length; i++) {
      const key = tileKey(next[i]);
      wanted.add(key);
      cache.touch(key);
    }
  }

  function abortUnwanted(): void {
    for (const [key, controller] of inflight) if (!wanted.has(key)) controller.abort();
    for (const key of retryAt.keys()) if (!wanted.has(key)) retryAt.delete(key);
    for (const [key, stop] of timers) {
      if (wanted.has(key)) continue;
      stop();
      timers.delete(key);
    }
  }

  function schedule(key: string, delay: number): void {
    timers.get(key)?.();
    const stop = options.after(() => {
      timers.delete(key);
      if (!disposed && active && wanted.has(key)) pump();
    }, delay);
    timers.set(key, stop);
  }

  function fail(key: string): void {
    const attempt = attempts.get(key) ?? 0;
    if (attempt + 1 >= limits.maxAttempts) {
      attempts.delete(key);
      retryAt.delete(key);
      cache.set(key, { tile: emptyOpenMapTile(), failed: true }, 0);
      cache.evict(wanted);
      changed();
      return;
    }
    attempts.set(key, attempt + 1);
    const delay = limits.retryBaseMs * 2 ** attempt;
    retryAt.set(key, options.nowMs() + delay);
    schedule(key, delay);
  }

  function start(tile: TileCoord, orderIndex: number): void {
    const key = tileKey(tile);
    if (cache.has(key) || inflight.has(key) || inflight.size >= limits.maxInflight) return;
    if ((retryAt.get(key) ?? 0) > options.nowMs()) return;
    const controller = new AbortController();
    inflight.set(key, controller);
    fetchesStarted += 1;
    const url = tileUrl(source, tile);
    const priority = Math.max(0, 64 - orderIndex);
    let reportedHttp = false;
    void Promise.resolve()
      .then(() => fetchImpl(url, { signal: controller.signal, credentials: "omit" }))
      .then(async response => {
        if (controller.signal.aborted || disposed) return;
        if (!response.ok) {
          reportedHttp = true;
          const status = typeof response.status === "number" && response.status > 0 ? response.status : null;
          const err = new Error(status ? `HTTP ${status}` : "HTTP 0");
          options.onLoadError?.({ kind: "tile", url, status, error: err, tile });
          throw err;
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (controller.signal.aborted || disposed) return;
        if (bytes.byteLength > MAX_TILE_BYTES) throw new Error("tile too large");
        options.onDownloadBytes?.(bytes.byteLength);
        const decoded = options.decodeTile
          ? await options.decodeTile(bytes, { priority, signal: controller.signal })
          : decodeOpenMapTile(bytes);
        if (controller.signal.aborted || disposed) return;
        attempts.delete(key);
        retryAt.delete(key);
        cache.set(key, { tile: decoded, failed: false }, openMapTileBytes(decoded));
        cache.evict(wanted);
        changed();
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted && !disposed) {
          if (!reportedHttp) options.onLoadError?.({ kind: "tile", url, status: null, error, tile });
          fail(key);
        }
      })
      .finally(() => {
        inflight.delete(key);
        if (!disposed) pump();
      });
  }

  function ensureSource(): void {
    if (sourceState !== "idle") return;
    sourceState = "loading";
    const controller = new AbortController();
    sourceAbort = controller;
    fetchesStarted += 1;
    const url = customTileJsonUrl ?? provider.tileJsonUrl ?? OPENFREEMAP_TILEJSON_URL;
    let reportedHttp = false;
    void Promise.resolve()
      .then(() => fetchImpl(url, { signal: controller.signal, credentials: "omit" }))
      .then(async response => {
        if (!response.ok) {
          reportedHttp = true;
          const status = typeof response.status === "number" && response.status > 0 ? response.status : null;
          const err = new Error(status ? `HTTP ${status}` : "HTTP 0");
          options.onLoadError?.({ kind: "tilejson", url, status, error: err });
          throw err;
        }
        const text = await response.text();
        if (controller.signal.aborted || disposed) return;
        options.onDownloadBytes?.(text.length);
        const parsed = parseTileJson(JSON.parse(text), url);
        if (!parsed) throw new Error("tilejson");
        source = parsed;
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          if (!reportedHttp) options.onLoadError?.({ kind: "tilejson", url, status: null, error });
          source = provider.template
            ? { template: provider.template, minZoom: provider.minZoom, maxZoom: provider.maxZoom, attribution: provider.attribution }
            : FALLBACK_SOURCE;
        }
      })
      .finally(() => {
        if (disposed) return;
        if (controller.signal.aborted) {
          if (sourceState === "loading") sourceState = "idle";
          return;
        }
        sourceState = "ready";
        pump();
      });
  }

  function pump(): void {
    if (pumping) {
      queued = true;
      return;
    }
    pumping = true;
    try {
      if (disposed || !active || !hasView) {
        wanted = new Set();
        selected = [];
        abortUnwanted();
        return;
      }
      if (sourceState !== "ready") {
        ensureSource();
        return;
      }
      const ideal = idealZoom(view);
      const nextZoom = latchedZoom(ideal, latched, source.minZoom, source.maxZoom);
      if (nextZoom !== latched || selectionStale()) {
        latched = nextZoom;
        rememberSelection();
        publish(selectVectorTiles(view, latched, { minZoom: source.minZoom, maxZoom: source.maxZoom, maxTiles: limits.maxTiles }, selected));
        abortUnwanted();
      }
      for (let i = 0; i < selected.length; i++) start(selected[i], i);
    } finally {
      pumping = false;
      if (queued) {
        queued = false;
        pump();
      }
    }
  }

  function setActive(): void {
    const next = enabled && !suspended;
    if (next === active) return;
    active = next;
    if (!active) {
      for (const controller of inflight.values()) controller.abort();
      sourceAbort?.abort();
      for (const stop of timers.values()) stop();
      timers.clear();
    }
  }

  return {
    setEnabled(next) {
      enabled = next;
      setActive();
    },
    setSuspended(next) {
      suspended = next;
      setActive();
    },
    setProvider(providerId) {
      if (disposed) return;
      const next = resolveVectorProvider(providerId);
      if (next.id === provider.id && customTileJsonUrl === undefined) return;
      provider = next;
      customTileJsonUrl = undefined;
      sourceAbort?.abort();
      sourceAbort = null;
      sourceState = "idle";
      source = provider.template
        ? { template: provider.template, minZoom: provider.minZoom, maxZoom: provider.maxZoom, attribution: provider.attribution }
        : FALLBACK_SOURCE;
      for (const controller of inflight.values()) controller.abort();
      inflight.clear();
      for (const stop of timers.values()) stop();
      timers.clear();
      attempts.clear();
      retryAt.clear();
      cache.clear();
      latched = -1;
      changed();
      pump();
    },
    setView(next) {
      hasView = true;
      view.latDeg = next.latDeg;
      view.lonDeg = next.lonDeg;
      view.headingDeg = next.headingDeg;
      view.pitchDeg = next.pitchDeg;
      view.distanceMeters = next.distanceMeters;
      view.fovRad = next.fovRad;
      view.viewportWidthPx = next.viewportWidthPx;
      view.viewportHeightPx = next.viewportHeightPx;
      view.paniniHorizontalScale = next.paniniHorizontalScale;
    },
    update: pump,
    tiles: () => selected,
    wants: key => wanted.has(key),
    peek(tile) {
      const hit = cache.peek(tileKey(tile));
      return hit && !hit.failed ? hit.tile : undefined;
    },
    revision: () => revision,
    stats: () => ({
      fetchesStarted,
      inflight: inflight.size,
      resident: residentCount(),
      cacheEntries: cache.size,
      bytes: cache.bytes,
      revision,
    }),
    dispose() {
      if (disposed) return;
      disposed = true;
      active = false;
      sourceAbort?.abort();
      for (const controller of inflight.values()) controller.abort();
      inflight.clear();
      for (const stop of timers.values()) stop();
      timers.clear();
      attempts.clear();
      retryAt.clear();
      cache.clear();
      selected = [];
      wanted = new Set();
    },
  };
}
