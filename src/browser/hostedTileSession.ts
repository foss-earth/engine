import { mapResponseExpiresAt } from "./mapCache.js";
import { createTilePayloadCache, type TilePayloadHost, type TilePayloadLimits } from "./tilePayloadCache.js";

/** Private to this instance of the authenticated transport. Never read from
 * settings, URL parameters, device keys, local storage or upstream models. */
export interface HostedTileLimits extends TilePayloadLimits {
  expiresAt: number;
  predictionSeconds: number;
  maxPredictionMeters: number;
  predictionRadiusMeters: number;
  maxPredictionBacklog: number;
  predictionErrorMeters: number;
  maxGpuBytes: number;
  targetGpuBytes: number;
  maxEvictions: number;
  maxEvictionChecks?: number;
  maxBufferedModels?: number;
}

function readGrant(response: Response, now: number): HostedTileLimits | undefined {
  const header = response.headers.get("x-earth-tile-evaluation");
  if (!header || response.status !== 200 || response.redirected || !/\bno-store\b/i.test(response.headers.get("cache-control") ?? "")) return;
  const limits: HostedTileLimits = {
    expiresAt: 0, memoryBytes: 0, storageBytes: 0, maxTileBytes: 0, maxEntries: 0, maxPending: 0,
    minCompressBytes: 0, minSavingsPercent: 0, predictionSeconds: 0, maxPredictionMeters: 0, predictionRadiusMeters: 0,
    maxPredictionBacklog: 0, predictionErrorMeters: 0, maxGpuBytes: 0, targetGpuBytes: 0, maxEvictions: 0, maxEvictionChecks: 0,
    maxBufferedModels: 0,
  };
  try {
    const grant: unknown = JSON.parse(header);
    if (!grant || typeof grant !== "object" || Array.isArray(grant)) return;
    for (const [field, value] of Object.entries(grant)) {
      if (!Object.hasOwn(limits, field) || typeof value !== "number" || !Number.isFinite(value) || value < 0
        || value > Number.MAX_SAFE_INTEGER || (field !== "predictionSeconds" && field !== "minSavingsPercent" && !Number.isInteger(value))) return;
      limits[field as keyof HostedTileLimits] = value;
    }
    if (!Object.hasOwn(grant, "targetGpuBytes")) limits.targetGpuBytes = limits.maxGpuBytes;
    if (!Object.hasOwn(grant, "maxEvictionChecks")) limits.maxEvictionChecks = limits.maxEvictions;
  } catch { return; }
  if (limits.expiresAt > now && limits.minSavingsPercent <= 100 && limits.targetGpuBytes <= limits.maxGpuBytes) return limits;
}

export function createHostedTileSession(rootUrl: string, host: TilePayloadHost, after: (callback: () => void, ms: number) => () => void) {
  const root = new URL(rootUrl);
  const hits = new WeakSet<Response>();
  let grant: HostedTileLimits | undefined;
  let pool: ReturnType<typeof createTilePayloadCache> | undefined;
  let cancelExpiry: (() => void) | undefined;
  let token: string | undefined;
  let generation = 0;
  let disposed = false;
  const predictions = new Map<string, { controller: AbortController; done: Promise<void> }>();
  const retiring = new Set<Promise<void>>();

  function cancelPredictions() {
    for (const pending of predictions.values()) pending.controller.abort();
    predictions.clear();
  }

  function reset() {
    generation++;
    cancelPredictions();
    grant = token = undefined;
    cancelExpiry?.();
    cancelExpiry = undefined;
    if (pool) {
      pool.dispose();
      // A put already submitted to CacheStorage can still finish. Include
      // deletion of its late result in the runtime's retirement barrier.
      const cleanup = pool.settled();
      retiring.add(cleanup);
      void cleanup.then(() => retiring.delete(cleanup));
      pool = undefined;
    }
  }
  function current() {
    if (grant && grant.expiresAt <= host.now()) reset();
    return grant;
  }

  function spare(backlog: number): boolean {
    const limits = current();
    return Boolean(limits && pool && limits.predictionSeconds && limits.predictionErrorMeters &&
      (!limits.maxBufferedModels || backlog + predictions.size < limits.maxBufferedModels) &&
      limits.maxPredictionMeters && limits.predictionRadiusMeters && backlog + predictions.size < limits.maxPredictionBacklog
      && pool.inspect().pending + predictions.size < limits.maxPending);
  }

  /** Visible jobs can take back any slot previously donated to prediction. */
  function reserveDemand(backlog: number) {
    if (!predictions.size) return;
    const limits = current();
    if (!limits) return;
    const spareSlots = Math.max(0, Math.min(limits.maxBufferedModels || Infinity, limits.maxPredictionBacklog) - backlog);
    for (const [key, pending] of predictions) {
      if (predictions.size <= spareSlots) break;
      predictions.delete(key);
      pending.controller.abort();
    }
  }

  /** One already-discovered model, never a root or a nested tileset. No renderer
   * requests, loads of siblings, surface publication or visibility events. */
  function prefetch(url: URL, backlog: number, controller: AbortController, authorize: () => Promise<string>,
    fetchImpl: typeof fetch): Promise<void> | undefined {
    const active = current();
    const destination = pool;
    if (!active || !destination || !spare(backlog) || url.origin !== root.origin || !url.pathname.startsWith("/v1/3dtiles/")
      || !url.pathname.endsWith(".glb") || url.username || url.password || url.hash || url.searchParams.has("key")
      || predictions.has(url.href) || destination.has(url.href)) return;
    const { signal } = controller;
    const stopTimeout = after(() => controller.abort(), Math.min(active.expiresAt - host.now(), active.predictionSeconds * 1000));
    const run = async () => {
      let authorization: string;
      try { authorization = await authorize(); }
      catch { if (!signal.aborted && active === current()) reset(); return; }
      if (signal.aborted || active !== current()) return;
      if (authorization !== token) { reset(); return; }
      const response = await fetchImpl(url, { signal, credentials: "omit", redirect: "error", mode: "cors",
        cache: "no-cache", headers: { Authorization: authorization, "x-earth-tile-prediction": "1" } });
      if (!signal.aborted && active === current() && [401, 402, 403].includes(response.status)) reset();
      const expiresAt = mapResponseExpiresAt(response, host.now());
      if (expiresAt === null || signal.aborted || active !== current() || response.redirected || (response.url && response.url !== url.href)) {
        void response.body?.cancel().catch(() => {});
        return;
      }
      await destination.consume(url.href, response, Math.min(expiresAt, active.expiresAt), signal);
    };
    const done = run().catch(() => { /* Optional work must never fail a flight. */ }).finally(() => {
      stopTimeout();
      if (predictions.get(url.href)?.controller === controller) predictions.delete(url.href);
    });
    predictions.set(url.href, { controller, done });
    return done;
  }

  async function request(url: URL, init: RequestInit, authorization: string, fetchImpl: typeof fetch): Promise<Response> {
    const isRoot = url.origin === root.origin && url.pathname === root.pathname;
    if (isRoot || (token && token !== authorization)) reset();
    const started = generation;
    const eligible = !disposed && root.protocol === "https:" && root.pathname === "/v1/3dtiles/root.json"
      && url.origin === root.origin && (!init.method || init.method === "GET");
    // A token change while the root is still in flight must also invalidate it.
    if (isRoot && eligible) token = authorization;
    const active = eligible && current();
    const child = active && pool && url.pathname.startsWith("/v1/3dtiles/") && url.pathname.endsWith(".glb")
      && !new Headers(init.headers).has("range") && (!init.cache || init.cache === "default" || init.cache === "force-cache");
    if (child) {
      // The visible request can join one already on the wire. Cancellation of
      // real demand also releases this speculative slot.
      const pending = predictions.get(url.href);
      if (pending) {
        init.signal?.throwIfAborted();
        const signal = init.signal;
        const speculative = pending.controller.signal;
        if (!speculative.aborted) await new Promise<void>(resolve => {
          const finish = () => {
            signal?.removeEventListener("abort", cancel);
            speculative.removeEventListener("abort", finish);
            resolve();
          };
          const cancel = () => pending.controller.abort();
          signal?.addEventListener("abort", cancel, { once: true });
          speculative.addEventListener("abort", finish, { once: true });
          void pending.done.then(finish);
        });
        init.signal?.throwIfAborted();
      }
      const cached = await pool?.match(url.href, init.signal);
      init.signal?.throwIfAborted();
      if (cached && started === generation && current() === active) { hits.add(cached); return cached; }
    }
    let response: Response;
    try { response = await fetchImpl(url, init); }
    finally { if (isRoot && started === generation) token = undefined; }
    if (disposed || started !== generation || init.signal?.aborted) return response;
    if (response.status === 401 || response.status === 402 || response.status === 403) { reset(); return response; }
    if (!eligible || response.redirected || (response.url && response.url !== url.href)) return response;
    if (isRoot) {
      const limits = readGrant(response, host.now());
      if (limits) {
        grant = limits;
        token = authorization;
        cancelExpiry = after(reset, Math.max(0, limits.expiresAt - host.now()));
        if ((limits.memoryBytes || limits.storageBytes) && limits.maxEntries && limits.maxTileBytes && limits.maxPending) {
          pool = createTilePayloadCache(limits, host);
        }
      }
    } else if (child && active === current()) {
      const expiresAt = mapResponseExpiresAt(response, host.now());
      if (expiresAt !== null) pool?.offer(url.href, response, Math.min(expiresAt, active.expiresAt));
    }
    return response;
  }
  return { request, current, reset, spare, reserveDemand, prefetch, cancelPredictions, isHit: (response: Response) => hits.has(response),
    async settled() { await Promise.all([...retiring, pool?.settled()]); },
    dispose() { disposed = true; reset(); } };
}
