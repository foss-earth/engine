import { decodeOpenMapTile, type OpenMapTile } from "../vector/openMapTiles.js";
import type { VectorTileDecoder } from "../vector/client.js";
import {
  vectorDecodeError,
  type VectorDecodeWorkerPort,
  type VectorDecodeWorkerReply,
  type VectorDecodeWorkerRequest,
} from "./vectorDecodeWorkerProtocol.js";
import {
  createWorkerPool,
  WorkerPoolUnavailableError,
  type WorkerPoolStats,
  type WorkerPoolTimers,
} from "./workerPool.js";

export interface VectorDecodeWorkersOptions {
  /** A worker running installVectorDecodeWorkerKernel; null or a throw decodes on the page. */
  createWorker(): VectorDecodeWorkerPort | null;
  /** Maximum concurrent vector decode workers, read at each dispatch. 0 decodes on the page. */
  workers(): number;
  timers: WorkerPoolTimers;
  nowMs(): number;
  /** Idle workers stop after this duration. */
  idleMs: number;
  onError(error: unknown): void;
}

export interface VectorDecodeWorkers {
  decode: VectorTileDecoder;
  stats(): WorkerPoolStats & { pageDecodes: number };
  capacity(): number;
  dispose(): void;
}

/**
 * Pool of dedicated workers for OpenMapTiles MVT protobuf decoding.
 * Falls back transparently to synchronous page decoding when workers are
 * disabled, unavailable, or retired mid-flight.
 */
export function createVectorDecodeWorkers(options: VectorDecodeWorkersOptions): VectorDecodeWorkers {
  let pageDecodes = 0;
  const pool = createWorkerPool<VectorDecodeWorkerRequest, VectorDecodeWorkerReply>({
    createWorker: options.createWorker,
    size: options.workers,
    timers: options.timers,
    nowMs: options.nowMs,
    idleMs: options.idleMs,
    onError: options.onError,
    isSuccess: reply => reply.kind === "decoded-vector",
  });

  const decodeOnPage = (bytes: Uint8Array): OpenMapTile => {
    pageDecodes += 1;
    return decodeOpenMapTile(bytes);
  };

  return {
    async decode(bytes, request) {
      request.signal.throwIfAborted();
      if (!pool.available() || options.workers() <= 0) return decodeOnPage(bytes);
      // Slice a transferable copy (~15–60 KiB) so `bytes` stays intact for page fallback if a worker stops mid-flight.
      const copy = bytes.slice().buffer;
      let reply: VectorDecodeWorkerReply;
      try {
        reply = await pool.run({
          message: id => ({ kind: "decode-vector", id, bytes: copy }),
          transfer: [copy],
          priority: request.priority,
          signal: request.signal,
        });
      } catch (error) {
        if (error instanceof WorkerPoolUnavailableError) {
          request.signal.throwIfAborted();
          return decodeOnPage(bytes);
        }
        throw error;
      }
      if (reply.kind === "decoded-vector") return reply.tile;
      throw vectorDecodeError(reply.error);
    },
    stats: () => ({ ...pool.stats(), pageDecodes }),
    capacity: () => pool.available() ? Math.min(16, Math.max(0, Math.floor(options.workers()))) : 0,
    dispose: () => pool.dispose(),
  };
}
