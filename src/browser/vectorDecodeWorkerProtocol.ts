import type { OpenMapTile } from "../vector/openMapTiles.js";
import type { PoolWorkerPort } from "./workerPool.js";

export interface VectorDecodeFailure {
  name: string;
  message: string;
}

export interface VectorDecodeWorkerRequest {
  kind: "decode-vector";
  id: number;
  bytes: ArrayBuffer;
}

export type VectorDecodeWorkerReply =
  | { kind: "decoded-vector"; id: number; tile: OpenMapTile }
  | { kind: "failed"; id: number; error: VectorDecodeFailure };

export type VectorDecodeWorkerPort = PoolWorkerPort<VectorDecodeWorkerRequest, VectorDecodeWorkerReply>;

export interface VectorDecodeWorkerScope {
  onmessage: ((event: MessageEvent<VectorDecodeWorkerRequest>) => void) | null;
  postMessage(message: VectorDecodeWorkerReply, transfer?: Transferable[]): void;
}

export function vectorDecodeFailure(error: unknown): VectorDecodeFailure {
  return {
    name: error instanceof Error ? error.name : "Error",
    message: error instanceof Error ? error.message : String(error),
  };
}

export function vectorDecodeError(failure: VectorDecodeFailure): Error {
  const error = failure.name === "RangeError"
    ? new RangeError(failure.message)
    : failure.name === "TypeError"
      ? new TypeError(failure.message)
      : new Error(failure.message);
  if (error.name !== failure.name) error.name = failure.name;
  return error;
}
