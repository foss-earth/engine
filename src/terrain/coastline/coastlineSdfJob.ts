/**
 * Coastline distance transforms as self-contained jobs, so a host can run them
 * away from the page. A 512² detail field takes about 9 ms and the 512² global
 * field about 17 ms; on the page each one blocks a frame when the detail window
 * shifts or a coastline tile arrives. This module has no DOM or Worker types:
 * the browser layer supplies a runner backed by a worker.
 */
import { computeCoastlineSdfCropped, type CoastlineSdfGrid } from "./coastlineSdf.js";

/** One distance transform: `occupancy` is `fullWidth × fullHeight`, cropped to `outWidth × outHeight` at `(padX, padY)`. */
export interface CoastlineSdfJob {
  readonly occupancy: Uint8Array;
  readonly fullWidth: number;
  readonly fullHeight: number;
  readonly padX: number;
  readonly padY: number;
  readonly outWidth: number;
  readonly outHeight: number;
  readonly wrapX: boolean;
}

export interface CoastlineSdfJobResult {
  readonly grid: CoastlineSdfGrid;
  /** The job's occupancy buffer, handed back for reuse. */
  readonly occupancy: Uint8Array;
}

/** Runs jobs away from the caller. The job's occupancy buffer may be transferred. */
export interface CoastlineSdfRunner {
  /** Rejects when the runner can no longer compute; the store then computes on its own thread. */
  run(job: CoastlineSdfJob): Promise<CoastlineSdfJobResult>;
  dispose(): void;
}

/** Runs one job on the calling thread; worker and page compute the same field. */
export function computeCoastlineSdfJob(job: CoastlineSdfJob): CoastlineSdfGrid {
  return computeCoastlineSdfCropped(
    job.occupancy, job.fullWidth, job.fullHeight, job.padX, job.padY, job.outWidth, job.outHeight, job.wrapX,
  );
}

/** The distinct buffers behind a job's occupancy and its field, for a transfer list. */
export function coastlineSdfBuffers(grid: CoastlineSdfGrid | null, occupancy: Uint8Array): ArrayBuffer[] {
  const buffers = new Set<ArrayBuffer>();
  const add = (view: { readonly buffer: ArrayBufferLike } | undefined): void => {
    if (view && view.buffer instanceof ArrayBuffer && view.buffer.byteLength > 0) buffers.add(view.buffer);
  };
  add(occupancy);
  if (grid) {
    add(grid.distTexels);
    add(grid.r8);
    add(grid.blockMin);
    add(grid.blockMax);
  }
  return [...buffers];
}
