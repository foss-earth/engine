/** A bounded cache of already requested tile bodies. The caller owns provider
 * permission, request identity and HTTP freshness. No URL, headers or token
 * are written to temporary storage. */
export interface TilePayloadLimits {
  memoryBytes: number;
  storageBytes: number;
  maxTileBytes: number;
  maxEntries: number;
  maxPending: number;
  minCompressBytes: number;
  minSavingsPercent: number;
}

export interface TilePayloadHost {
  Response: typeof Response;
  CompressionStream?: typeof CompressionStream;
  DecompressionStream?: typeof DecompressionStream;
  now(): number;
  openSwap?(): Promise<Cache | undefined>;
}

/** Unlink the empty bucket before putting anything in it. Browser storage can
 * reclaim it as soon as the handle dies, even after an unclean shutdown.
 * https://w3c.github.io/ServiceWorker/#cache-storage-delete */
export async function openTileSwap(storage: CacheStorage | undefined, uniqueName: () => string): Promise<Cache | undefined> {
  if (!storage) return;
  const name = "foss-earth-tile-swap-" + uniqueName();
  const cache = await storage.open(name);
  return await storage.delete(name) ? cache : undefined;
}

interface Payload {
  expiresAt: number;
  contentType: string;
  length: number;
  bytes: number;
  gzip: boolean;
  data?: Uint8Array<ArrayBuffer>;
  slot?: string;
}

/** Read at most the advertised budget, including on chunked responses and
 * inflation. Cancelling one side of a tee must never wait for the other. */
export async function measureTileBody(stream: ReadableStream<Uint8Array> | null, limit: number,
  readers: Set<() => void>, signal?: AbortSignal | null, chunks?: Uint8Array[]): Promise<number | undefined> {
  if (!stream) return;
  const reader = stream.getReader();
  let cancelled = false, size = 0;
  const cancel = () => {
    cancelled = true;
    void reader.cancel().catch(() => {});
  };
  readers.add(cancel);
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    if (signal?.aborted) { cancel(); return; }
    for (;;) {
      const { done, value } = await reader.read();
      if (cancelled) return;
      if (done) return size;
      size += value.byteLength;
      if (size > limit) { cancel(); return; }
      if (value.byteLength) chunks?.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    readers.delete(cancel);
    reader.releaseLock();
  }
}

async function readBounded(stream: ReadableStream<Uint8Array> | null, limit: number,
  readers: Set<() => void>, signal?: AbortSignal | null): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const chunks: Uint8Array[] = [];
  const size = await measureTileBody(stream, limit, readers, signal, chunks);
  if (!size) return;
  const first = chunks[0];
  if (chunks.length === 1 && first.buffer instanceof ArrayBuffer && first.buffer.byteLength === size) {
    return first as Uint8Array<ArrayBuffer>;
  }
  const data = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.length; }
  return data;
}

export interface TilePayloadStats {
  memoryBytes: number;
  storageBytes: number;
  entries: number;
  pending: number;
  memoryHits: number;
  storageHits: number;
  bytesSaved: number;
  spills: number;
  skipped: number;
}

export function createTilePayloadCache(limits: TilePayloadLimits, host: TilePayloadHost) {
  const items = new Map<string, Payload>();
  const pending = new Map<string, Promise<boolean>>();
  const readers = new Set<() => void>();
  let memoryBytes = 0, storageBytes = 0, bytesSaved = 0, memoryHits = 0, storageHits = 0, spills = 0, skipped = 0;
  let closed = false, nextSlot = 0;
  let swap: Promise<Cache | undefined> | undefined;
  let writes = Promise.resolve();
  const current = (key: string, item: Payload) => !closed && items.get(key) === item && item.expiresAt > host.now();
  const inspect = (): TilePayloadStats => ({ memoryBytes, storageBytes, entries: items.size, pending: pending.size,
    memoryHits, storageHits, bytesSaved, spills, skipped });

  async function remove(key: string, item: Payload) {
    if (items.get(key) !== item) return;
    items.delete(key);
    if (item.data) memoryBytes -= item.bytes;
    if (item.slot) {
      // A failing deletion must not make room for more writes.
      await (await swap)?.delete(item.slot);
      if (!closed) storageBytes -= item.bytes;
    }
  }

  async function spill(key: string, item: Payload, signal?: AbortSignal | null) {
    // A storage-only admission remains pending until put succeeds. Never
    // expose it as a memory hit or charge it to a zero-sized memory tier.
    const direct = !items.has(key);
    const valid = () => !closed && !signal?.aborted && item.expiresAt > host.now() && (direct || items.get(key) === item);
    if (item.bytes > limits.storageBytes || !host.openSwap || !valid()) return remove(key, item);
    try {
      const cache = await (swap ??= host.openSwap());
      if (!cache || !valid()) return remove(key, item);
      for (const [oldKey, old] of items) {
        if (storageBytes + item.bytes <= limits.storageBytes) break;
        if (old.slot) await remove(oldKey, old);
      }
      if (!valid() || storageBytes + item.bytes > limits.storageBytes) return remove(key, item);
      const slot = "https://foss-earth.invalid/swap/" + ++nextSlot;
      await cache.put(slot, new host.Response(item.data));
      if (closed) { await cache.delete(slot); return; }
      storageBytes += item.bytes;
      if (!valid()) {
        await cache.delete(slot);
        if (!closed) storageBytes -= item.bytes;
        return remove(key, item);
      }
      if (direct) items.set(key, item);
      else memoryBytes -= item.bytes;
      item.slot = slot;
      item.data = undefined;
      spills++;
    } catch {
      skipped++;
      await remove(key, item);
    }
  }

  async function save(key: string, item: Payload, signal?: AbortSignal | null) {
    const valid = () => !closed && !signal?.aborted && item.expiresAt > host.now();
    if (!valid() || item.bytes > Math.max(limits.memoryBytes, limits.storageBytes)) return;
    const previous = items.get(key);
    if (previous) await remove(key, previous);
    for (const [oldKey, old] of items) {
      if (!valid() || items.size < limits.maxEntries) break;
      await remove(oldKey, old);
    }
    if (item.bytes <= limits.memoryBytes) {
      for (const [oldKey, old] of items) {
        if (!valid() || memoryBytes + item.bytes <= limits.memoryBytes) break;
        if (old.data) await spill(oldKey, old);
      }
      if (!valid()) return;
      items.set(key, item);
      memoryBytes += item.bytes;
    } else if (valid()) await spill(key, item, signal);
    if (current(key, item)) bytesSaved += item.length - item.bytes;
  }

  async function pack(response: Response, expiresAt: number, signal?: AbortSignal | null): Promise<Payload | undefined> {
    const raw = await readBounded(response.body, limits.maxTileBytes, readers, signal);
    if (!raw || closed || signal?.aborted || expiresAt <= host.now()) return;
    const contentType = response.headers.get("content-type") ?? "";
    let data = raw;
    // Terrarium, satellite imagery and compressed textures already have a codec.
    if (host.CompressionStream && host.DecompressionStream && raw.length >= limits.minCompressBytes
      && !/^image\//i.test(contentType) && !/\bno-transform\b/i.test(response.headers.get("cache-control") ?? "")) {
      const bound = Math.min(raw.length - 1, Math.floor(raw.length * (1 - limits.minSavingsPercent / 100)));
      if (bound > 0) {
        try {
          const stream = new host.Response(raw).body!.pipeThrough(new host.CompressionStream("gzip"));
          data = await readBounded(stream, bound, readers, signal) ?? raw;
        } catch { /* Unsupported codec. Retain the original bytes. */ }
      }
    }
    return { data, bytes: data.length, length: raw.length, contentType, gzip: data !== raw, expiresAt };
  }

  function has(key: string): boolean {
    const item = items.get(key);
    return !closed && (pending.has(key) || Boolean(item && current(key, item)));
  }

  /** Read immediately. Only serialize completed bodies, so one stalled
   * network stream cannot delay other completed downloads or their aborts. */
  function admit(key: string, response: Response, expiresAt: number, owned: boolean, signal?: AbortSignal | null) {
    if (closed || signal?.aborted || has(key) || !(expiresAt > host.now()) || !Number.isFinite(expiresAt)
      || !(limits.maxEntries > 0) || !(limits.maxTileBytes > 0) || !(limits.memoryBytes > 0 || limits.storageBytes > 0)
      || pending.size >= limits.maxPending || Number(response.headers.get("content-length")) > limits.maxTileBytes) {
      skipped++; return;
    }
    let copy: Response;
    try { copy = owned ? response : response.clone(); } catch { skipped++; return; }
    const job = pack(copy, expiresAt, signal).then(async item => {
      if (!item || closed || signal?.aborted) { skipped++; return false; }
      const saved = writes.then(async () => {
        await save(key, item, signal);
        if (signal?.aborted) await remove(key, item);
        return current(key, item);
      });
      writes = saved.then(() => {}, () => {});
      return saved;
    }).catch(() => { skipped++; return false; }).finally(() => { pending.delete(key); });
    pending.set(key, job);
    return job;
  }

  function offer(key: string, response: Response, expiresAt: number): boolean {
    return Boolean(admit(key, response, expiresAt, false));
  }

  /** Take exclusive ownership, even when the job is rejected. */
  async function consume(key: string, response: Response, expiresAt: number, signal?: AbortSignal | null): Promise<boolean> {
    const job = admit(key, response, expiresAt, true, signal);
    if (job) return job;
    void response.body?.cancel().catch(() => {});
    return false;
  }

  async function match(key: string, signal?: AbortSignal | null): Promise<Response | undefined> {
    signal?.throwIfAborted();
    const item = items.get(key);
    if (!item) return;
    if (!current(key, item)) { await remove(key, item).catch(() => {}); return; }
    try {
      const disk = item.slot;
      let data = item.data;
      if (!data && disk) {
        const response = await (await swap)?.match(disk);
        if (!current(key, item)) {
          void response?.body?.cancel().catch(() => {});
          signal?.throwIfAborted();
          return;
        }
        if (response) data = await readBounded(response.body, item.bytes, readers, signal);
      }
      if (data?.length !== item.bytes) throw new Error("Incomplete tile");
      if (!current(key, item)) return;
      if (item.gzip) {
        const inflate = new host.DecompressionStream!("gzip");
        data = await readBounded(new host.Response(data).body!.pipeThrough(inflate), item.length, readers, signal);
      }
      signal?.throwIfAborted();
      if (data?.length !== item.length) throw new Error("Incomplete tile");
      if (!current(key, item)) return;
      items.delete(key); items.set(key, item);
      if (disk) storageHits++; else memoryHits++;
      return new host.Response(data, { headers: { "content-type": item.contentType, "content-length": String(item.length) } });
    } catch {
      signal?.throwIfAborted();
      await remove(key, item).catch(() => {});
      return;
    }
  }

  function dispose() {
    closed = true;
    for (const cancel of readers) cancel();
    items.clear();
    swap = undefined;
    memoryBytes = storageBytes = 0;
  }
  return { offer, consume, has, match, inspect, dispose, settled: async () => { await Promise.all(pending.values()); } };
}
