import { describe, expect, it, vi } from "vitest";
import { createHostedTileSession, type HostedTileLimits } from "../src/browser/hostedTileSession.js";

const root = "https://tiles.example.test/v1/3dtiles/root.json";
const tile = "https://tiles.example.test/v1/3dtiles/0/0/0.glb";

function grant(expiresAt: number, patch: Partial<HostedTileLimits> = {}): HostedTileLimits {
  return { expiresAt, memoryBytes: 1024, storageBytes: 0, maxTileBytes: 1024, maxEntries: 8, maxPending: 2,
    minCompressBytes: 10000, minSavingsPercent: 0, predictionSeconds: 0, maxPredictionMeters: 0,
    predictionRadiusMeters: 0, maxPredictionBacklog: 0, predictionErrorMeters: 0,
    maxGpuBytes: 0, targetGpuBytes: 0, maxEvictions: 0, ...patch };
}

function harness(now = 10) {
  let time = now;
  const timers: Array<{ callback: () => void; ms: number; cancelled: boolean }> = [];
  const host = { Response, now: () => time };
  const session = createHostedTileSession(root, host, (callback, ms) => {
    const timer = { callback, ms, cancelled: false };
    timers.push(timer);
    return () => { timer.cancelled = true; };
  });
  return { session, timers, setNow: (value: number) => { time = value; } };
}

const rootResponse = (value: unknown, extras: HeadersInit = {}) => new Response("synthetic root", { headers: {
  "cache-control": "no-store", "x-earth-tile-evaluation": JSON.stringify(value), ...Object.fromEntries(new Headers(extras)),
} });
const tileResponse = (body = "synthetic glb", headers: HeadersInit = {}) => new Response(body, { headers: {
  "cache-control": "public, max-age=3600", date: new Date(10_000).toUTCString(), age: "0",
  "content-type": "model/gltf-binary", ...Object.fromEntries(new Headers(headers)),
} });
const init = (extra: RequestInit = {}): RequestInit => ({ method: "GET", ...extra });
const fetcher = (response: Response) => vi.fn(async () => response.clone());

async function enable(session: ReturnType<typeof harness>["session"], expiresAt = 1000, auth = "Bearer synthetic-a", response?: Response) {
  const network = fetcher(response ?? rootResponse(grant(expiresAt)));
  await session.request(new URL(root), init(), auth, network);
  return network;
}

describe("hosted tile session", () => {
  it("does not grant without a valid no-store root response", async () => {
    const { session } = harness();
    const network = fetcher(rootResponse(grant(1000)));
    const malformed = [
      new Response("root", { headers: { "cache-control": "no-store", "x-earth-tile-evaluation": "{bad" } }),
      new Response("root", { headers: { "cache-control": "public, max-age=20", "x-earth-tile-evaluation": JSON.stringify(grant(1000)) } }),
      new Response("root", { headers: { "cache-control": "no-store", "x-earth-tile-evaluation": JSON.stringify({ expiresAt: 1000, unknown: 1 }) } }),
      new Response("root", { headers: { "cache-control": "no-store", "x-earth-tile-evaluation": JSON.stringify(grant(1000, { minSavingsPercent: 101 })) } }),
      new Response("root", { status: 302, headers: { "cache-control": "no-store", "x-earth-tile-evaluation": JSON.stringify(grant(1000)) } }),
    ];
    for (const response of malformed) {
      await session.request(new URL(root), init(), "Bearer synthetic-a", fetcher(response));
      expect(session.current()).toBeUndefined();
    }
    await session.request(new URL(tile), init(), "Bearer synthetic-a", network);
    expect(network).toHaveBeenCalledOnce();
  });

  it("serves a fresh synthetic GLB from the session and marks only the reconstructed response as a hit", async () => {
    const { session } = harness();
    const rootFetch = await enable(session);
    const childFetch = fetcher(tileResponse());
    const first = await session.request(new URL(tile), init(), "Bearer synthetic-a", childFetch);
    expect(session.isHit(first)).toBe(false);
    await session.settled();
    const hit = await session.request(new URL(tile), init(), "Bearer synthetic-a", childFetch);
    expect(await hit.text()).toBe("synthetic glb");
    expect(session.isHit(hit)).toBe(true);
    expect(childFetch).toHaveBeenCalledOnce();
    expect(rootFetch).toHaveBeenCalledOnce();
  });

  it("expires grants and rejects roots, non-GLBs, aborted calls, and no-store bodies from reuse", async () => {
    const h = harness();
    await enable(h.session, 20);
    expect(h.timers[0]?.ms).toBe(10);
    h.setNow(20);
    expect(h.session.current()).toBeUndefined();

    const h2 = harness();
    await enable(h2.session);
    const network = fetcher(tileResponse());
    const other = "https://tiles.example.test/v1/3dtiles/metadata.json";
    await h2.session.request(new URL(other), init(), "Bearer synthetic-a", network);
    await h2.session.request(new URL("https://other.example.test/v1/3dtiles/0.glb"), init(), "Bearer synthetic-a", network);
    await h2.session.request(new URL("https://tiles.example.test/v1/3dtiles/0/0/1.glb"), init({ method: "POST" }), "Bearer synthetic-a", network);
    await h2.session.request(new URL(tile), init({ headers: { range: "bytes=0-3" } }), "Bearer synthetic-a", network);
    await h2.session.request(new URL(tile), init({ cache: "no-store" }), "Bearer synthetic-a", network);
    const noStoreNetwork = fetcher(new Response("private synthetic body", { headers: { "cache-control": "no-store" } }));
    await h2.session.request(new URL(tile), init(), "Bearer synthetic-a", noStoreNetwork);
    await h2.session.settled();
    await h2.session.request(new URL(tile), init(), "Bearer synthetic-a", noStoreNetwork);
    const controller = new AbortController();
    controller.abort();
    await expect(h2.session.request(new URL(tile), init({ signal: controller.signal }), "Bearer synthetic-a", network)).rejects.toThrow();
    expect(network).toHaveBeenCalledTimes(5);
    expect(noStoreNetwork).toHaveBeenCalledTimes(2);
  });

  it.each([401, 402, 403])("revokes the grant after HTTP %i", async status => {
    const { session } = harness();
    await enable(session);
    const revoked = fetcher(new Response("revoked", { status }));
    await session.request(new URL(tile), init(), "Bearer synthetic-a", revoked);
    expect(session.current()).toBeUndefined();
    const next = fetcher(tileResponse());
    await session.request(new URL(tile), init(), "Bearer synthetic-a", next);
    expect(next).toHaveBeenCalledOnce();
  });

  it("clears cached bodies when authorization changes and ignores a root that finishes after disposal", async () => {
    const { session } = harness();
    await enable(session);
    const network = fetcher(tileResponse());
    await session.request(new URL(tile), init(), "Bearer synthetic-a", network);
    await session.settled();
    const changedToken = fetcher(tileResponse("new session"));
    const result = await session.request(new URL(tile), init(), "Bearer synthetic-b", changedToken);
    expect(await result.text()).toBe("new session");
    expect(session.current()).toBeUndefined();

    await enable(session);
    await session.request(new URL(root), init(), "Bearer synthetic-b", fetcher(tileResponse("new root")));
    expect(session.current()).toBeUndefined();

    const pending = harness().session;
    let release!: (response: Response) => void;
    const delayed = new Promise<Response>(resolve => { release = resolve; });
    const opening = pending.request(new URL(root), init(), "Bearer synthetic-a", async () => delayed);
    pending.dispose();
    release(rootResponse(grant(1000)));
    await opening;
    expect(pending.current()).toBeUndefined();
  });

  it("activates temporary storage only when a synthetic tile exceeds the RAM budget", async () => {
    const slots = new Map<string, Response>();
    const swap = {
      put: async (key: RequestInfo, response: Response) => { slots.set(typeof key === "string" ? key : key.url, response.clone()); },
      match: async (key: RequestInfo) => slots.get(typeof key === "string" ? key : key.url)?.clone(),
      delete: async (key: RequestInfo) => slots.delete(typeof key === "string" ? key : key.url),
      keys: async () => [...slots.keys()].map(url => new Request(url)),
    } as unknown as Cache;
    const openSwap = vi.fn(async () => swap);
    const session = createHostedTileSession(root, { Response, now: () => 10, openSwap }, () => () => {});
    await enable(session, 1000, "Bearer synthetic-a", rootResponse(grant(1000, { memoryBytes: 2, storageBytes: 64 })));
    expect(openSwap).not.toHaveBeenCalled();
    const network = fetcher(tileResponse("synthetic hosted body"));
    await session.request(new URL(tile), init(), "Bearer synthetic-a", network);
    await session.settled();
    expect(openSwap).toHaveBeenCalledOnce();
    expect([...slots.values()].every(response => response.headers.get("authorization") === null)).toBe(true);
  });

  it("makes grant settings unavailable when the expiry callback runs", async () => {
    const { session, timers } = harness();
    await enable(session, 25);
    expect(session.current()?.expiresAt).toBe(25);
    timers[0]!.callback();
    expect(session.current()).toBeUndefined();
    expect(timers[0]!.cancelled).toBe(true);
  });

  it("prefetches a fresh authorized GLB and leaves no-store or stale responses uncached", async () => {
    const { session } = harness();
    const prediction = { predictionSeconds: 1, maxPredictionMeters: 100, predictionRadiusMeters: 100,
      maxPredictionBacklog: 4, predictionErrorMeters: 1, maxPending: 2 };
    await enable(session, 1000, "Bearer synthetic-a", rootResponse(grant(1000, prediction)));
    const goodUrl = new URL(tile);
    const goodFetch = fetcher(tileResponse());
    await session.prefetch(goodUrl, 0, new AbortController(), async () => "Bearer synthetic-a", goodFetch);
    await session.settled();
    const hit = await session.request(goodUrl, init(), "Bearer synthetic-a", goodFetch);
    expect(session.isHit(hit)).toBe(true);
    expect(goodFetch).toHaveBeenCalledOnce();
    expect(goodFetch).toHaveBeenCalledWith(goodUrl, expect.objectContaining({
      cache: "no-cache", headers: { Authorization: "Bearer synthetic-a", "x-earth-tile-prediction": "1" },
    }));

    const noStoreUrl = new URL("https://tiles.example.test/v1/3dtiles/no-store.glb");
    const noStoreFetch = fetcher(new Response("private synthetic GLB", { headers: { "cache-control": "no-store" } }));
    await session.prefetch(noStoreUrl, 0, new AbortController(), async () => "Bearer synthetic-a", noStoreFetch);
    await session.settled();
    await session.request(noStoreUrl, init(), "Bearer synthetic-a", noStoreFetch);
    expect(noStoreFetch).toHaveBeenCalledTimes(2);

    const staleUrl = new URL("https://tiles.example.test/v1/3dtiles/stale.glb");
    const staleFetch = fetcher(tileResponse("stale", { "cache-control": "max-age=1", age: "2" }));
    await session.prefetch(staleUrl, 0, new AbortController(), async () => "Bearer synthetic-a", staleFetch);
    await session.settled();
    await session.request(staleUrl, init(), "Bearer synthetic-a", staleFetch);
    expect(staleFetch).toHaveBeenCalledTimes(2);
  });

  it("discards stale grant responses from an earlier account, even while the root is pending", async () => {
    const { session } = harness();
    let finish!: (value: Response) => void;
    const rootFetch = session.request(new URL(root), init(), "Bearer synthetic-a",
      () => new Promise(resolve => { finish = resolve; }));
    await session.request(new URL(tile), init(), "Bearer synthetic-b", fetcher(tileResponse()));
    finish(rootResponse(grant(1000)));
    await rootFetch;
    expect(session.current()).toBeUndefined();
  });

  it("retires a grant on rejected authorization or revoked prediction access", async () => {
    const { session } = harness();
    const value = grant(1000, { predictionSeconds: 1, maxPredictionMeters: 100, predictionRadiusMeters: 100,
      maxPredictionBacklog: 4, predictionErrorMeters: 1 });
    const denied = fetcher(new Response(null, { status: 403, headers: { "cache-control": "no-store" } }));
    await enable(session, 1000, "Bearer synthetic-a", rootResponse(value));
    await session.prefetch(new URL(tile), 0, new AbortController(), async () => { throw new Error("signed out"); }, denied);
    expect(denied).not.toHaveBeenCalled();
    expect(session.current()).toBeUndefined();
    await enable(session, 1000, "Bearer synthetic-a", rootResponse(value));
    await session.prefetch(new URL(tile), 0, new AbortController(), async () => "Bearer synthetic-a", denied);
    expect(denied).toHaveBeenCalledOnce();
    expect(session.current()).toBeUndefined();
  });

  it("reclaims speculative slots for visible work and stops waiting after the prediction horizon", async () => {
    const { session, timers } = harness();
    const value = grant(5000, { predictionSeconds: 0.25, maxPredictionMeters: 100, predictionRadiusMeters: 100,
      maxPredictionBacklog: 8, predictionErrorMeters: 1, maxBufferedModels: 2 });
    await enable(session, 5000, "Bearer synthetic-a", rootResponse(value));
    let release!: (token: string) => void;
    const auth = new Promise<string>(resolve => { release = resolve; });
    const first = new AbortController(), second = new AbortController(), network = fetcher(tileResponse());
    const pending = session.prefetch(new URL(tile), 0, first, () => auth, network);
    const next = new URL("second.glb", tile);
    const other = session.prefetch(next, 0, second, () => auth, network);
    session.reserveDemand(1);
    expect(first.signal.aborted).toBe(true);
    expect(second.signal.aborted).toBe(false);
    const visible = session.request(next, init(), "Bearer synthetic-a", network);
    expect(timers.at(-1)?.ms).toBe(250);
    timers.at(-1)?.callback();
    expect(second.signal.aborted).toBe(true);
    expect(await (await visible).text()).toBe("synthetic glb");
    release("Bearer synthetic-a");
    await Promise.all([pending, other]);
    expect(network).toHaveBeenCalledOnce();
    expect(session.current()).toBeDefined();
  });

  it("waits for a retired storage write and its late deletion before reporting settlement", async () => {
    let writing!: () => void, resume!: () => void;
    const started = new Promise<void>(resolve => { writing = resolve; });
    const write = new Promise<void>(resolve => { resume = resolve; });
    const remove = vi.fn(async () => true);
    const swap = { put: async () => { writing(); await write; }, delete: remove } as unknown as Cache;
    const session = createHostedTileSession(root, { Response, now: () => 10, openSwap: async () => swap }, () => () => {});
    await enable(session, 1000, "Bearer synthetic-a", rootResponse(grant(1000, { memoryBytes: 0, storageBytes: 512 })));
    await session.request(new URL(tile), init(), "Bearer synthetic-a", fetcher(tileResponse()));
    await started;
    session.dispose();
    const done = vi.fn();
    const settled = session.settled().then(done);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(done).not.toHaveBeenCalled();
    resume();
    await settled;
    expect(remove).toHaveBeenCalledOnce();
  });

  it("drops speculative work when authorization changes or reset/suspension aborts it", async () => {
    const { session } = harness();
    const prediction = { predictionSeconds: 1, maxPredictionMeters: 100, predictionRadiusMeters: 100,
      maxPredictionBacklog: 4, predictionErrorMeters: 1, maxPending: 2 };
    await enable(session, 1000, "Bearer synthetic-a", rootResponse(grant(1000, prediction)));
    const changedFetch = fetcher(tileResponse());
    await session.prefetch(new URL(tile), 0, new AbortController(), async () => "Bearer synthetic-b", changedFetch);
    expect(session.current()).toBeUndefined();
    expect(changedFetch).not.toHaveBeenCalled();

    await enable(session, 1000, "Bearer synthetic-a", rootResponse(grant(1000, prediction)));
    let releaseAuth!: (value: string) => void;
    const authGate = new Promise<string>(resolve => { releaseAuth = resolve; });
    const resetController = new AbortController();
    const resetFetch = fetcher(tileResponse());
    const resetWork = session.prefetch(new URL(tile), 0, resetController, () => authGate, resetFetch)!;
    session.reset();
    expect(resetController.signal.aborted).toBe(true);
    releaseAuth("Bearer synthetic-a");
    await resetWork;
    expect(resetFetch).not.toHaveBeenCalled();

    await enable(session, 1000, "Bearer synthetic-a", rootResponse(grant(1000, prediction)));
    let releaseFetch!: (response: Response) => void;
    let fetchStarted!: () => void;
    const fetchGate = new Promise<Response>(resolve => { releaseFetch = resolve; });
    const started = new Promise<void>(resolve => { fetchStarted = resolve; });
    const suspendController = new AbortController();
    const suspendedFetch = vi.fn(async () => { fetchStarted(); return fetchGate; });
    const suspendedWork = session.prefetch(new URL(tile), 0, suspendController, async () => "Bearer synthetic-a", suspendedFetch)!;
    await started;
    session.cancelPredictions();
    expect(suspendController.signal.aborted).toBe(true);
    releaseFetch(tileResponse("completed after suspend"));
    await suspendedWork;
    await session.settled();
    expect(session.current()).toBeDefined();
    const visibleFetch = fetcher(tileResponse("visible request"));
    await session.request(new URL(tile), init(), "Bearer synthetic-a", visibleFetch);
    expect(visibleFetch).toHaveBeenCalledOnce();
  });

  it("enforces prediction backlog and pending limits and lets visible demand join one pending fetch", async () => {
    const { session } = harness();
    const prediction = { predictionSeconds: 1, maxPredictionMeters: 100, predictionRadiusMeters: 100,
      maxPredictionBacklog: 2, predictionErrorMeters: 1, maxPending: 1 };
    await enable(session, 1000, "Bearer synthetic-a", rootResponse(grant(1000, prediction)));
    expect(session.spare(2)).toBe(false);

    let releaseFetch!: (response: Response) => void;
    let fetchStarted!: () => void;
    const fetchGate = new Promise<Response>(resolve => { releaseFetch = resolve; });
    const started = new Promise<void>(resolve => { fetchStarted = resolve; });
    const network = vi.fn(async () => { fetchStarted(); return fetchGate; });
    const url = new URL(tile);
    const work = session.prefetch(url, 0, new AbortController(), async () => "Bearer synthetic-a", network)!;
    await started;
    expect(session.spare(0)).toBe(false);
    expect(session.prefetch(new URL("https://tiles.example.test/v1/3dtiles/other.glb"), 0,
      new AbortController(), async () => "Bearer synthetic-a", network)).toBeUndefined();

    const visible = session.request(url, init(), "Bearer synthetic-a", network);
    releaseFetch(tileResponse("joined synthetic body"));
    await work;
    await session.settled();
    const result = await visible;
    expect(await result.text()).toBe("joined synthetic body");
    expect(session.isHit(result)).toBe(true);
    expect(network).toHaveBeenCalledOnce();
  });
});
