import {
  DEFAULT_RASTER_BASE_MAP_ID,
  RASTER_BASE_MAP_SOURCES,
  RETIRED_RASTER_BASE_MAP_IDS,
  type RasterBaseMapProtocol,
  type RasterBaseMapSource,
} from "./rasterBaseMaps.js";
import { MAPTERHORN, TERRAIN_SOURCES, type TerrainSource } from "../terrain/terrainGrid.js";
import { VECTOR_PROVIDERS, type VectorProviderSpec } from "../vector/tilejson.js";
import type { NavigationAbortSignal } from "../navigation/navigationLease.js";

export type RetiredSourceKind = "basemap" | "elevation" | "vector";

export type SentinelProtocol = "arcgis-tile" | "xyz" | "tilejson";

export interface SourceBounds {
  readonly west: number;
  readonly south: number;
  readonly east: number;
  readonly north: number;
}

export interface TileCoordLike {
  readonly z: number;
  readonly x: number;
  readonly y: number;
}

export interface SourceRetirementDescriptor {
  readonly kind: RetiredSourceKind;
  readonly id: string;
  readonly label: string;
  readonly version: string;
  readonly protocol: SentinelProtocol;
  readonly urlTemplate: string;
  readonly variantUrlTemplates?: readonly string[];
  readonly tileJsonUrl?: string;
  readonly minZoom?: number;
  readonly maxZoom?: number;
  readonly bounds?: SourceBounds;
}

export interface SentinelSpec {
  readonly protocol: SentinelProtocol;
  readonly url: string;
  readonly host: string;
}

export interface SentinelResponseLike {
  readonly ok: boolean;
  readonly status: number;
  readonly type?: string;
  text?(): Promise<string>;
}

/** The request options a sentinel probe sends; a subset of `RequestInit` with no DOM types. */
export interface SentinelRequestInit {
  readonly mode?: "cors";
  readonly credentials?: "omit";
  readonly cache?: "no-store";
  readonly signal?: NavigationAbortSignal;
}

export type SentinelFetch = (url: string, init?: SentinelRequestInit) => Promise<SentinelResponseLike>;

export type SentinelVerdict =
  | { readonly retired: true; readonly status: number; readonly reason: string }
  | { readonly retired: false; readonly reason: string };

export interface RetiredMapSource {
  readonly kind: RetiredSourceKind;
  readonly sourceId: string;
  readonly sourceLabel: string;
  readonly sourceVersion: string;
  readonly host: string;
  readonly sentinelUrl: string;
  readonly observedStatus: number;
  readonly observedReason: string;
  /** Wall-clock ISO-8601 timestamp of confirmation. */
  readonly detectedAt: string;
  readonly replacementId: string | null;
  readonly replacementLabel: string | null;
}

export interface TileErrorReport {
  readonly error?: unknown;
  readonly status?: number | null;
  readonly url?: string;
  readonly tile?: TileCoordLike;
}

export interface SourceRetirementMonitorOptions {
  /** Number of in-range 404/410 tile errors before probing the sentinel. Default: 3. */
  readonly threshold?: number;
  /** Cooldown (ms) after a non-retired sentinel verdict before probing again. Default: 60_000. */
  readonly probeCooldownMs?: number;
  /** Timeout (ms) for a single sentinel probe. Default: 10_000. */
  readonly probeTimeoutMs?: number;
  readonly fetch?: SentinelFetch;
  /** Monotonic clock for cooldowns (e.g. performance.now). */
  readonly nowMs?: () => number;
  /** Wall-clock epoch milliseconds for `detectedAt` timestamps. */
  readonly wallNowMs?: () => number;
  readonly onChange?: (retired: RetiredMapSource | null) => void;
}

export interface SourceRetirementMonitor {
  setActiveSource(kind: RetiredSourceKind, descriptor: SourceRetirementDescriptor | null): void;
  recordTileError(kind: RetiredSourceKind, report: TileErrorReport): Promise<boolean>;
  recordTileJsonError(kind: RetiredSourceKind, report: TileErrorReport): Promise<boolean>;
  recordTileSuccess(kind: RetiredSourceKind): void;
  getActiveRetired(): RetiredMapSource | null;
  getRetired(kind: RetiredSourceKind): RetiredMapSource | null;
  dispose(): void;
}

const DEFAULT_THRESHOLD = 3;
const DEFAULT_PROBE_COOLDOWN_MS = 60_000;
const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
const KIND_PRIORITY: readonly RetiredSourceKind[] = ["basemap", "elevation", "vector"];

function isMissingStatus(status: number | null): status is 404 | 410 {
  return status === 404 || status === 410;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function mercatorYToLatDeg(yNorm: number): number {
  const n = Math.PI - 2 * Math.PI * yNorm;
  return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}

function lonLatToTile(lonDeg: number, latDeg: number, z: number): TileCoordLike {
  const n = 2 ** z;
  const clampedLat = Math.max(-85.05112878, Math.min(85.05112878, latDeg));
  const latRad = (clampedLat * Math.PI) / 180;
  const x = Math.max(0, Math.min(n - 1, Math.floor(((lonDeg + 180) / 360) * n)));
  const y = Math.max(
    0,
    Math.min(n - 1, Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n)),
  );
  return { z, x, y };
}

function safeHost(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

/**
 * Extracts an explicit HTTP status code from a tile/fetch error, or null for
 * CORS/opaque/network/TypeError/timeout failures where no HTTP status is visible.
 */
export function extractHttpStatus(error: unknown): number | null {
  if (error == null) return null;
  if (typeof error === "number") {
    return Number.isInteger(error) && error >= 100 && error <= 599 ? error : null;
  }
  if (typeof error === "object" && "status" in error) {
    const candidate = (error as { status?: unknown }).status;
    if (typeof candidate === "number" && Number.isInteger(candidate) && candidate >= 100 && candidate <= 599) {
      return candidate;
    }
  }
  if (typeof TypeError !== "undefined" && error instanceof TypeError) {
    return null;
  }
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (!message) return null;
  const trimmed = message.trim();
  const patterns = [
    /\bHTTP\s+(\d{3})\b/i,
    /\banswered\s+(\d{3})\b/i,
    /\bfailed\s*\((\d{3})\)/i,
    /\bstatus\s*(?:code)?[:=\s]+(\d{3})\b/i,
    /^(\d{3})$/,
  ];
  for (const pattern of patterns) {
    const match = trimmed.match(pattern);
    if (match) {
      const code = Number(match[1]);
      if (Number.isInteger(code) && code >= 100 && code <= 599) return code;
    }
  }
  return null;
}

/** Parses `{z}`, `{x}`, `{y}` tile coordinates from a requested URL given candidate templates. */
export function parseTileCoordFromUrl(url: string, templates: readonly string[]): TileCoordLike | null {
  if (!url) return null;
  const cleanUrl = url.split("?")[0] ?? url;
  for (const rawTemplate of templates) {
    const template = rawTemplate.split("?")[0] ?? rawTemplate;
    if (!template.includes("{z}") || !template.includes("{x}") || !template.includes("{y}")) continue;
    const order: ("z" | "x" | "y")[] = [];
    const regexSource = escapeRegExp(template).replace(/\\\{(z|x|y)\\\}/g, (_match, axis: "z" | "x" | "y") => {
      order.push(axis);
      return "(\\d+)";
    });
    const match = cleanUrl.match(new RegExp(`^${regexSource}$`));
    if (!match) continue;
    const coords: Partial<Record<"z" | "x" | "y", number>> = {};
    for (let i = 0; i < order.length; i++) {
      coords[order[i]!] = Number(match[i + 1]);
    }
    if (
      typeof coords.z === "number"
      && typeof coords.x === "number"
      && typeof coords.y === "number"
      && Number.isInteger(coords.z)
      && Number.isInteger(coords.x)
      && Number.isInteger(coords.y)
    ) {
      return { z: coords.z, x: coords.x, y: coords.y };
    }
  }
  // Fallback for synthetic terrain keys like `terrain:z/x/y`.
  const terrainKey = cleanUrl.match(/^terrain:(\d+)\/(\d+)\/(\d+)$/);
  if (terrainKey) {
    return { z: Number(terrainKey[1]), x: Number(terrainKey[2]), y: Number(terrainKey[3]) };
  }
  return null;
}

/** True only when `tile` lies inside the source's configured minZoom, maxZoom, and bounds. */
export function isTileInSourceRange(
  tile: TileCoordLike,
  range: { readonly minZoom?: number; readonly maxZoom?: number; readonly bounds?: SourceBounds },
): boolean {
  const minZoom = range.minZoom ?? 0;
  const maxZoom = range.maxZoom ?? 22;
  if (!Number.isInteger(tile.z) || tile.z < minZoom || tile.z > maxZoom) return false;
  const n = 2 ** tile.z;
  if (!Number.isInteger(tile.x) || !Number.isInteger(tile.y) || tile.x < 0 || tile.x >= n || tile.y < 0 || tile.y >= n) {
    return false;
  }
  if (!range.bounds) return true;
  const { west, south, east, north } = range.bounds;
  const tileWest = (tile.x / n) * 360 - 180;
  const tileEast = ((tile.x + 1) / n) * 360 - 180;
  const tileNorth = mercatorYToLatDeg(tile.y / n);
  const tileSouth = mercatorYToLatDeg((tile.y + 1) / n);
  return tileEast > west && tileWest < east && tileNorth > south && tileSouth < north;
}

/** Builds the sentinel probe URL for a map, elevation, or vector source. */
export function buildSentinelSpec(descriptor: SourceRetirementDescriptor): SentinelSpec {
  if (descriptor.protocol === "tilejson" && descriptor.tileJsonUrl) {
    return {
      protocol: "tilejson",
      url: descriptor.tileJsonUrl,
      host: safeHost(descriptor.tileJsonUrl),
    };
  }
  if (descriptor.protocol === "arcgis-tile") {
    const [basePath, rawQuery] = descriptor.urlTemplate.split("?");
    const mapServerBase = (basePath ?? descriptor.urlTemplate).replace(/\/tile\/.*$/i, "");
    const params = new URLSearchParams(rawQuery ?? "");
    params.set("f", "json");
    const url = `${mapServerBase}?${params.toString()}`;
    return { protocol: "arcgis-tile", url, host: safeHost(url) };
  }
  const minZoom = Math.max(0, Math.floor(descriptor.minZoom ?? 0));
  const centerLon = descriptor.bounds ? (descriptor.bounds.west + descriptor.bounds.east) / 2 : 0;
  const centerLat = descriptor.bounds ? (descriptor.bounds.south + descriptor.bounds.north) / 2 : 0;
  const tile = lonLatToTile(centerLon, centerLat, minZoom);
  const url = descriptor.urlTemplate
    .replaceAll("{z}", String(tile.z))
    .replaceAll("{x}", String(tile.x))
    .replaceAll("{y}", String(tile.y));
  return { protocol: "xyz", url, host: safeHost(url) };
}

/**
 * Classifies a sentinel probe response.
 * Only HTTP 404 or 410 — or ArcGIS REST HTTP 200 JSON `{ error: { code: 404 | 410 } }` —
 * confirms retirement. 5xx, 401/403, 200 OK, and opaque responses never do.
 */
export async function classifySentinelResponse(
  protocol: SentinelProtocol,
  response: SentinelResponseLike,
): Promise<SentinelVerdict> {
  if (response.type === "opaque" || response.status === 0) {
    return { retired: false, reason: "opaque or CORS-blocked response" };
  }
  if (isMissingStatus(response.status)) {
    return { retired: true, status: response.status, reason: `HTTP ${response.status}` };
  }
  if (response.status === 401 || response.status === 403) {
    return { retired: false, reason: `HTTP ${response.status} (authentication/key)` };
  }
  if (response.status >= 500) {
    return { retired: false, reason: `HTTP ${response.status} (server error)` };
  }
  if (protocol === "arcgis-tile" && response.status >= 200 && response.status < 300 && typeof response.text === "function") {
    try {
      const bodyText = await response.text();
      const parsed = JSON.parse(bodyText) as { error?: { code?: unknown; message?: unknown } };
      const code = parsed?.error?.code;
      if (typeof code === "number" && isMissingStatus(code)) {
        const detail = typeof parsed.error?.message === "string" ? parsed.error.message.trim() : "";
        return {
          retired: true,
          status: code,
          reason: detail ? `ArcGIS error ${code}: ${detail}` : `ArcGIS error ${code}`,
        };
      }
    } catch {
      return { retired: false, reason: "non-JSON ArcGIS response" };
    }
  }
  return { retired: false, reason: `HTTP ${response.status}` };
}

/** Probes a source's sentinel URL and classifies whether the source is retired. */
export async function probeSourceSentinel(
  descriptor: SourceRetirementDescriptor,
  options: {
    readonly fetch?: SentinelFetch;
    readonly signal?: NavigationAbortSignal;
    readonly timeoutMs?: number;
  } = {},
): Promise<{ readonly sentinel: SentinelSpec; readonly verdict: SentinelVerdict }> {
  const sentinel = buildSentinelSpec(descriptor);
  const fetchFn: SentinelFetch | undefined = options.fetch
    ?? (typeof globalThis.fetch === "function" ? (url, init) => globalThis.fetch(url, init as RequestInit) : undefined);
  if (!fetchFn) {
    return { sentinel, verdict: { retired: false, reason: "fetch unavailable" } };
  }
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const onParentAbort = (): void => { controller?.abort(); };
  options.signal?.addEventListener("abort", onParentAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (controller && timeoutMs > 0 && Number.isFinite(timeoutMs)) {
    timer = setTimeout(() => controller.abort(), timeoutMs);
  }
  try {
    const response = await fetchFn(sentinel.url, {
      mode: "cors",
      credentials: "omit",
      cache: "no-store",
      signal: controller?.signal ?? options.signal,
    });
    const verdict = await classifySentinelResponse(sentinel.protocol, response);
    return { sentinel, verdict };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      return { sentinel, verdict: { retired: false, reason: "timeout or aborted" } };
    }
    return { sentinel, verdict: { retired: false, reason: "network, offline, or CORS failure" } };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    options.signal?.removeEventListener("abort", onParentAbort);
  }
}

/** Finds the recommended working replacement for a retired source. */
export function resolveRetiredReplacement(
  kind: RetiredSourceKind,
  sourceId: string,
): { readonly id: string; readonly label: string } | null {
  if (kind === "basemap") {
    const mappedId = Object.hasOwn(RETIRED_RASTER_BASE_MAP_IDS, sourceId)
      ? RETIRED_RASTER_BASE_MAP_IDS[sourceId]
      : undefined;
    const preferredId = mappedId ?? DEFAULT_RASTER_BASE_MAP_ID;
    const candidate = RASTER_BASE_MAP_SOURCES.find(source => source.id === preferredId && source.id !== sourceId)
      ?? RASTER_BASE_MAP_SOURCES.find(source => source.id !== sourceId);
    return candidate ? { id: candidate.id, label: candidate.label } : null;
  }
  if (kind === "elevation") {
    const candidate = (MAPTERHORN.id !== sourceId ? MAPTERHORN : null)
      ?? TERRAIN_SOURCES.find(source => source.id !== sourceId);
    return candidate ? { id: candidate.id, label: candidate.label } : null;
  }
  const providers = Object.values(VECTOR_PROVIDERS);
  const defaultVector = providers.find(provider => provider.id === "openfreemap" && provider.id !== sourceId)
    ?? providers.find(provider => provider.id !== sourceId);
  return defaultVector ? { id: defaultVector.id, label: defaultVector.label } : null;
}

export function descriptorForRasterBaseMap(source: RasterBaseMapSource): SourceRetirementDescriptor {
  const protocol: RasterBaseMapProtocol = source.protocol;
  return {
    kind: "basemap",
    id: source.id,
    label: source.label,
    version: source.version ?? "1",
    protocol,
    urlTemplate: source.urlTemplate,
    variantUrlTemplates: source.variants?.map(variant => variant.urlTemplate),
    minZoom: source.minZoom,
    maxZoom: source.maxZoom,
    bounds: source.bounds,
  };
}

export function descriptorForTerrainSource(source: TerrainSource): SourceRetirementDescriptor {
  return {
    kind: "elevation",
    id: source.id,
    label: source.label,
    version: source.version ?? "1",
    protocol: source.tileJsonUrl ? "tilejson" : "xyz",
    urlTemplate: source.urlTemplate,
    tileJsonUrl: source.tileJsonUrl,
    minZoom: source.minZoom ?? 0,
    maxZoom: source.maxZoom,
    bounds: source.bounds,
  };
}

export function descriptorForVectorProvider(provider: VectorProviderSpec): SourceRetirementDescriptor {
  return {
    kind: "vector",
    id: provider.id,
    label: provider.label,
    version: "1",
    protocol: provider.tileJsonUrl ? "tilejson" : "xyz",
    urlTemplate: provider.template ?? "",
    tileJsonUrl: provider.tileJsonUrl,
    minZoom: provider.minZoom,
    maxZoom: provider.maxZoom,
  };
}

interface TrackedKindState {
  descriptor: SourceRetirementDescriptor | null;
  generation: number;
  missingCount: number;
  probing: Promise<boolean> | null;
  probeAbort: AbortController | null;
  lastNonRetiredProbeAtMs: number;
  retired: RetiredMapSource | null;
}

function emptyTrackedState(): TrackedKindState {
  return {
    descriptor: null,
    generation: 0,
    missingCount: 0,
    probing: null,
    probeAbort: null,
    lastNonRetiredProbeAtMs: Number.NEGATIVE_INFINITY,
    retired: null,
  };
}

function sameDescriptor(a: SourceRetirementDescriptor | null, b: SourceRetirementDescriptor | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.kind === b.kind && a.id === b.id && a.version === b.version && a.urlTemplate === b.urlTemplate && a.tileJsonUrl === b.tileJsonUrl;
}

/**
 * Coordinates tile-error counting and sentinel confirmation for active basemap,
 * elevation, and vector sources without false alarms or redundant probes.
 */
export function createSourceRetirementMonitor(options: SourceRetirementMonitorOptions = {}): SourceRetirementMonitor {
  const threshold = Math.max(1, Math.floor(options.threshold ?? DEFAULT_THRESHOLD));
  const probeCooldownMs = options.probeCooldownMs ?? DEFAULT_PROBE_COOLDOWN_MS;
  const probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const nowMs = options.nowMs ?? (() => Date.now());
  const wallNowMs = options.wallNowMs ?? (() => Date.now());
  let disposed = false;

  const states: Record<RetiredSourceKind, TrackedKindState> = {
    basemap: emptyTrackedState(),
    elevation: emptyTrackedState(),
    vector: emptyTrackedState(),
  };

  let lastNotifiedKey = "";

  function activeRetired(): RetiredMapSource | null {
    for (const kind of KIND_PRIORITY) {
      const candidate = states[kind].retired;
      if (candidate) return candidate;
    }
    return null;
  }

  function notifyIfChanged(): void {
    const current = activeRetired();
    const key = current ? `${current.kind}:${current.sourceId}@${current.sourceVersion}:${current.detectedAt}` : "";
    if (key === lastNotifiedKey) return;
    lastNotifiedKey = key;
    options.onChange?.(current);
  }

  function resetState(kind: RetiredSourceKind, next: SourceRetirementDescriptor | null): void {
    const state = states[kind];
    state.probeAbort?.abort();
    state.probeAbort = null;
    state.probing = null;
    state.generation += 1;
    state.descriptor = next;
    state.missingCount = 0;
    state.lastNonRetiredProbeAtMs = Number.NEGATIVE_INFINITY;
    state.retired = null;
    notifyIfChanged();
  }

  function triggerProbe(kind: RetiredSourceKind): Promise<boolean> {
    const state = states[kind];
    const descriptor = state.descriptor;
    if (disposed || !descriptor) return Promise.resolve(false);
    if (state.retired) return Promise.resolve(true);
    if (state.probing) return state.probing;
    if (nowMs() - state.lastNonRetiredProbeAtMs < probeCooldownMs) return Promise.resolve(false);

    const generation = state.generation;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    state.probeAbort = controller;
    const probe = probeSourceSentinel(descriptor, {
      fetch: options.fetch,
      signal: controller?.signal,
      timeoutMs: probeTimeoutMs,
    }).then(({ sentinel, verdict }) => {
      if (disposed || state.generation !== generation) return false;
      state.probing = null;
      state.probeAbort = null;
      if (!verdict.retired) {
        state.lastNonRetiredProbeAtMs = nowMs();
        state.missingCount = 0;
        return false;
      }
      const replacement = resolveRetiredReplacement(descriptor.kind, descriptor.id);
      state.retired = {
        kind: descriptor.kind,
        sourceId: descriptor.id,
        sourceLabel: descriptor.label,
        sourceVersion: descriptor.version,
        host: sentinel.host,
        sentinelUrl: sentinel.url,
        observedStatus: verdict.status,
        observedReason: verdict.reason,
        detectedAt: new Date(wallNowMs()).toISOString(),
        replacementId: replacement?.id ?? null,
        replacementLabel: replacement?.label ?? null,
      };
      notifyIfChanged();
      return true;
    }).catch(() => {
      if (!disposed && state.generation === generation) {
        state.probing = null;
        state.probeAbort = null;
        state.lastNonRetiredProbeAtMs = nowMs();
      }
      return false;
    });

    state.probing = probe;
    return probe;
  }

  function resolveTile(descriptor: SourceRetirementDescriptor, report: TileErrorReport): TileCoordLike | null {
    if (report.tile) return report.tile;
    if (!report.url) return null;
    const templates = [descriptor.urlTemplate, ...(descriptor.variantUrlTemplates ?? [])];
    return parseTileCoordFromUrl(report.url, templates);
  }

  return {
    setActiveSource(kind, descriptor) {
      if (disposed) return;
      if (sameDescriptor(states[kind].descriptor, descriptor)) return;
      resetState(kind, descriptor);
    },

    recordTileError(kind, report) {
      if (disposed) return Promise.resolve(false);
      const state = states[kind];
      const descriptor = state.descriptor;
      if (!descriptor) return Promise.resolve(false);
      if (state.retired) return Promise.resolve(true);

      const status = report.status !== undefined ? report.status : extractHttpStatus(report.error);
      if (!isMissingStatus(status)) return Promise.resolve(false);

      const tile = resolveTile(descriptor, report);
      // Only count tiles proven to lie inside the source's minZoom/maxZoom/bounds.
      if (!tile || !isTileInSourceRange(tile, descriptor)) {
        return Promise.resolve(false);
      }

      state.missingCount += 1;
      if (state.missingCount < threshold) return Promise.resolve(false);
      return triggerProbe(kind);
    },

    recordTileJsonError(kind, report) {
      if (disposed) return Promise.resolve(false);
      const state = states[kind];
      const descriptor = state.descriptor;
      if (!descriptor || !descriptor.tileJsonUrl) return Promise.resolve(false);
      if (state.retired) return Promise.resolve(true);

      const status = report.status !== undefined ? report.status : extractHttpStatus(report.error);
      if (!isMissingStatus(status)) return Promise.resolve(false);
      return triggerProbe(kind);
    },

    recordTileSuccess(kind) {
      if (disposed) return;
      const state = states[kind];
      if (!state.retired) state.missingCount = 0;
    },

    getActiveRetired: activeRetired,

    getRetired(kind) {
      return states[kind].retired;
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      for (const kind of KIND_PRIORITY) {
        states[kind].probeAbort?.abort();
        states[kind].probeAbort = null;
        states[kind].probing = null;
      }
    },
  };
}
