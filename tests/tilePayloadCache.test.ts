import { describe, expect, it, vi } from "vitest";
import { createTilePayloadCache, openTileSwap, type TilePayloadLimits } from "../src/browser/tilePayloadCache.js";

function harness(options: Partial<TilePayloadLimits> = {}) {
  let now = 1;
  const slots = new Map<string, Response>();
  let detached = false;
  const put = vi.fn(async (key: string, body: Response) => {
    if (!detached) throw new Error("Named swap");
    slots.set(key, body);
  });
  const cache = {
    put, match: async (key: string) => slots.get(key)?.clone(), delete: async (key: string) => slots.delete(key),
  };
  const storage = {
    open: async () => cache,
    delete: async () => detached = true,
  } as unknown as CacheStorage;
  const openSwap = vi.fn(() => openTileSwap(storage, () => "test"));
  const limits = { memoryBytes: 4096, storageBytes: 4096, maxTileBytes: 65536, maxEntries: 8, maxPending: 2,
    minCompressBytes: 64, minSavingsPercent: 20, ...options };
  const pool = createTilePayloadCache(limits, { now: () => now, Response, CompressionStream, DecompressionStream, openSwap });
  const add = async (key: string, body: string, headers: Record<string, string> = {}) => {
    const original = new Response(body, { headers });
    pool.offer(key, original, 99);
    expect(await original.text()).toBe(body);
    await pool.settled();
  };
  return { pool, add, slots, put, openSwap, advance: () => { now = 100; } };
}

describe("temporary tile bodies", () => {
  it("compresses only worthwhile bodies and restores the exact content on each hit", async () => {
    const { pool, add, openSwap } = harness();
    const input = "abc".repeat(4000);
    await add("one", input, { "content-type": "model/gltf-binary" });
    expect(pool.inspect().bytesSaved).toBeGreaterThan(11000);
    expect(pool.inspect().memoryBytes).toBeLessThan(1000);
    expect((await pool.match("one"))?.headers.get("content-type")).toBe("model/gltf-binary");
    expect(await (await pool.match("one"))?.text()).toBe(input);
    expect(pool.inspect().memoryHits).toBe(2);
    expect(openSwap).not.toHaveBeenCalled();
    for (const headers of [{ "content-type": "image/webp" }, { "cache-control": "no-transform" }] as Record<string, string>[]) {
      const before = pool.inspect();
      await add(JSON.stringify(headers), "z".repeat(512), headers);
      expect(pool.inspect().memoryBytes - before.memoryBytes).toBe(512);
      expect(pool.inspect().bytesSaved).toBe(before.bytesSaved);
    }
    const { pool: strict, add: strictAdd } = harness({ minSavingsPercent: 100 });
    await strictAdd("one", "z".repeat(512));
    expect(strict.inspect().memoryBytes).toBe(512);
  });

  it("spills the least recently used body once, bounds both tiers, and never writes a request URL", async () => {
    const { pool, add, slots, advance } = harness({ memoryBytes: 6, storageBytes: 3 });
    await add("a", "aaa");
    await add("b?session=secret", "bbb", { authorization: "secret" });
    await pool.match("a");
    await add("c", "ccc");
    expect(pool.inspect()).toMatchObject({ memoryBytes: 6, storageBytes: 3, spills: 1, entries: 3 });
    expect([...slots.keys()]).toEqual(["https://foss-earth.invalid/swap/1"]);
    expect([...slots.values()][0].headers.get("authorization")).toBeNull();
    expect(await (await pool.match("b?session=secret"))?.text()).toBe("bbb");
    expect(pool.inspect().storageHits).toBe(1);
    await add("d", "ddd");
    expect(slots.size).toBe(1);
    expect(await pool.match("b?session=secret")).toBeUndefined();
    advance();
    expect(await pool.match("d")).toBeUndefined();
    expect(await pool.match("a")).toBeUndefined();
    expect(slots.size).toBe(0);
  });

  it("can use storage alone and treats corrupt or evicted entries as misses", async () => {
    const { pool, add, slots } = harness({ memoryBytes: 0 });
    const input = "abcdefg".repeat(1024);
    await add("tile", input);
    expect(pool.inspect().memoryBytes).toBe(0);
    expect(await (await pool.match("tile"))?.text()).toBe(input);
    const [key, response] = [...slots][0];
    slots.set(key, new Response(new Uint8Array((await response.clone().arrayBuffer()).byteLength)));
    expect(await pool.match("tile")).toBeUndefined();
    expect(pool.inspect()).toMatchObject({ storageBytes: 0, entries: 0 });
    await add("tile2", "raw");
    slots.clear();
    expect(await pool.match("tile2")).toBeUndefined();
  });

  it("rejects oversized, expired and excess work, tolerates quota failures and honors abort", async () => {
    const { pool, add, put } = harness({ memoryBytes: 0, maxPending: 1, maxTileBytes: 3, maxEntries: 1 });
    expect(pool.offer("large", new Response("test", { headers: { "content-length": "4" } }), 20)).toBe(false);
    expect(pool.offer("expired", new Response("abc"), 1)).toBe(false);
    expect(pool.offer("stream", new Response("test"), 20)).toBe(true);
    expect(pool.offer("busy", new Response("yes"), 20)).toBe(false);
    await pool.settled();
    expect(pool.inspect().entries).toBe(0);
    put.mockRejectedValueOnce(new Error("quota"));
    await add("first", "one");
    expect(await pool.match("first")).toBeUndefined();
    await add("second", "two");
    await add("third", "tri");
    expect(pool.inspect()).toMatchObject({ entries: 1, storageBytes: 3 });
    await expect(pool.match("third", AbortSignal.abort())).rejects.toHaveProperty("name", "AbortError");
    expect(await (await pool.match("third"))?.text()).toBe("tri");
  });

  it("takes exclusive ownership without cloning and keeps pending work bounded", async () => {
    const { pool, advance } = harness({ maxTileBytes: 3, maxPending: 1 });
    const source = new Response("abc");
    const clone = vi.spyOn(source, "clone");
    const saved = pool.consume("a", source, 20);
    expect(pool.has("a")).toBe(true);
    const rejected = new Response("abc");
    expect(await pool.consume("busy", rejected, 20)).toBe(false);
    expect(rejected.bodyUsed).toBe(true);
    expect(await saved).toBe(true);
    expect(clone).not.toHaveBeenCalled();
    expect(await (await pool.match("a"))?.text()).toBe("abc");
    expect(await pool.consume("large", new Response("test"), 20)).toBe(false);
    expect(pool.has("large")).toBe(false);
    advance();
    expect(pool.has("a")).toBe(false);
    expect(await pool.consume("a", new Response("new"), 200)).toBe(true);
    expect(await (await pool.match("a"))?.text()).toBe("new");
  });

  it("cancels stalled reads on abort and disposal without blocking later jobs", async () => {
    const { pool } = harness();
    const cancel = vi.fn();
    const signal = new AbortController();
    const stalled = pool.consume("stalled", new Response(new ReadableStream({ cancel })), 20, signal.signal);
    expect(await pool.consume("next", new Response("ok"), 20)).toBe(true);
    signal.abort();
    expect(await stalled).toBe(false);
    expect(cancel).toHaveBeenCalledOnce();
    expect(pool.has("stalled")).toBe(false);
    const owned = pool.consume("owned", new Response(new ReadableStream({ cancel })), 20);
    const original = new Response(new ReadableStream());
    expect(pool.offer("shared", original, 20)).toBe(true);
    pool.dispose();
    await pool.settled();
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(await owned).toBe(false);
    expect(original.bodyUsed).toBe(false);
    await original.body?.cancel();
    expect(pool.inspect()).toMatchObject({ pending: 0, entries: 0 });
  });

  it("does not expose a storage-only admission in memory or retain an aborted put", async () => {
    const { pool, put, slots } = harness({ memoryBytes: 0, storageBytes: 3 });
    const signal = new AbortController();
    let release!: () => void;
    put.mockImplementationOnce(async (key, value) => {
      await new Promise<void>(resolve => { release = resolve; });
      slots.set(key, value);
    });
    const job = pool.consume("test", new Response("abc"), 20, signal.signal);
    await vi.waitFor(() => expect(put).toHaveBeenCalledOnce());
    expect(pool.inspect()).toMatchObject({ pending: 1, entries: 0, memoryBytes: 0 });
    expect(await pool.match("test")).toBeUndefined();
    signal.abort();
    release();
    expect(await job).toBe(false);
    expect(pool.inspect()).toMatchObject({ storageBytes: 0, entries: 0 });
    expect(slots.size).toBe(0);
  });

  it("keeps a failed storage eviction charged instead of overfilling the cold tier", async () => {
    const { pool, slots, put } = harness({ memoryBytes: 0, storageBytes: 3 });
    expect(await pool.consume("one", new Response("abc"), 20)).toBe(true);
    vi.spyOn(slots, "delete").mockImplementationOnce(() => { throw new Error("delete failed"); });
    expect(await pool.consume("two", new Response("def"), 20)).toBe(false);
    expect(await pool.consume("three", new Response("ghi"), 20)).toBe(false);
    expect(put).toHaveBeenCalledOnce();
    expect(pool.inspect().storageBytes).toBe(3);
    expect(slots.size).toBe(1);
  });

  it("retires in-flight storage writes and never revives a disposed cache", async () => {
    const { pool, put, slots } = harness({ memoryBytes: 0 });
    let release!: () => void;
    put.mockImplementationOnce(async (key, value) => {
      await new Promise<void>(resolve => { release = resolve; });
      slots.set(key, value);
    });
    pool.offer("test", new Response("abc"), 20);
    await vi.waitFor(() => expect(put).toHaveBeenCalledOnce());
    pool.dispose();
    release();
    await pool.settled();
    expect(slots.size).toBe(0);
    expect(pool.inspect()).toMatchObject({ entries: 0, pending: 0, memoryBytes: 0, storageBytes: 0 });
    expect(pool.offer("test", new Response("abc"), 20)).toBe(false);
  });
});
