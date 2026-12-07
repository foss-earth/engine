/**
 * The coastline distance-field worker: the protocol, the kernel a host installs
 * in its worker, and the runner the coastline store uses on the page. The engine
 * never constructs a Worker; the host supplies one.
 */
import { coastlineSdfBuffers, computeCoastlineSdfJob, type CoastlineSdfJob, type CoastlineSdfRunner } from "../terrain/coastline/coastlineSdfJob.js";
import type { CoastlineSdfGrid } from "../terrain/coastline/coastlineSdf.js";

export interface CoastlineSdfRequest extends CoastlineSdfJob { readonly kind: "coastline-sdf"; readonly version: 1; readonly id: number }
export interface CoastlineSdfReply {
  readonly kind: "coastline-sdf"; readonly version: 1; readonly id: number;
  /** The request's occupancy buffer, transferred back for reuse. */
  readonly occupancy: Uint8Array;
  readonly grid: CoastlineSdfGrid | null;
  readonly error: string | null;
  readonly workMs: number;
}
/** The page side; a dedicated `Worker` satisfies it. */
export interface CoastlineSdfWorkerPort {
  onmessage: ((event: MessageEvent<CoastlineSdfReply>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage(request: CoastlineSdfRequest, transfer: Transferable[]): void;
  terminate(): void;
}
/** The worker side: `self` in a dedicated worker. */
export interface CoastlineSdfWorkerScope {
  onmessage: ((event: MessageEvent<CoastlineSdfRequest>) => void) | null;
  postMessage(reply: CoastlineSdfReply, transfer: Transferable[]): void;
}

export function installCoastlineSdfWorkerKernel(options: { scope: CoastlineSdfWorkerScope; now?: () => number }): { dispose(): void } {
  const { scope } = options;
  const now = options.now ?? (() => performance.now());
  scope.onmessage = event => {
    const request = event.data;
    if (!request || request.kind !== "coastline-sdf" || request.version !== 1) return;
    const started = now();
    let grid: CoastlineSdfGrid | null = null;
    let error: string | null = null;
    try {
      grid = computeCoastlineSdfJob(request);
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    }
    scope.postMessage({ kind: "coastline-sdf", version: 1, id: request.id, occupancy: request.occupancy, grid, error, workMs: now() - started },
      coastlineSdfBuffers(grid, request.occupancy));
  };
  return { dispose: () => { scope.onmessage = null; } };
}

/** A runner over one worker, or null when the host has none to give. */
export function createCoastlineSdfWorkerRunner(createWorker: () => CoastlineSdfWorkerPort | null): CoastlineSdfRunner | null {
  let port: CoastlineSdfWorkerPort | null = null;
  try {
    port = createWorker();
  } catch {
    port = null;
  }
  if (!port) return null;
  const pending = new Map<number, { resolve(result: { grid: CoastlineSdfGrid; occupancy: Uint8Array }): void; reject(error: Error): void }>();
  let failure: Error | null = null;
  let nextId = 0;
  const failAll = (error: Error): void => {
    failure ??= error;
    const waiting = [...pending.values()];
    pending.clear();
    for (const entry of waiting) entry.reject(error);
  };
  port.onmessage = event => {
    const reply = event.data;
    const entry = reply ? pending.get(reply.id) : undefined;
    if (!entry) return;
    pending.delete(reply.id);
    if (reply.error !== null || !reply.grid) entry.reject(new Error(reply.error ?? "The coastline worker returned no field."));
    else entry.resolve({ grid: reply.grid, occupancy: reply.occupancy });
  };
  port.onerror = event => failAll(new Error(event.message || "The coastline worker failed."));
  return {
    run(job) {
      const worker = port;
      if (failure || !worker) return Promise.reject(failure ?? new Error("The coastline worker was disposed."));
      nextId += 1;
      const id = nextId;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        try {
          worker.postMessage({ kind: "coastline-sdf", version: 1, id, ...job }, coastlineSdfBuffers(null, job.occupancy));
        } catch (error) {
          pending.delete(id);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    },
    dispose() {
      const worker = port;
      port = null;
      failAll(new Error("The coastline worker was disposed."));
      if (!worker) return;
      worker.onmessage = null;
      worker.onerror = null;
      try {
        worker.terminate();
      } catch {
        // Ignore host worker teardown errors.
      }
    },
  };
}
