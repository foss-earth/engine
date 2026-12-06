import { collectOpenMapTileTransferables, decodeOpenMapTile } from "../vector/openMapTiles.js";
import {
  vectorDecodeFailure,
  type VectorDecodeWorkerRequest,
  type VectorDecodeWorkerScope,
} from "./vectorDecodeWorkerProtocol.js";

export interface VectorDecodeWorkerKernelPorts {
  scope: VectorDecodeWorkerScope;
  onError(error: unknown): void;
}

/**
 * Decodes OpenMapTiles MVT PBF bytes off the main thread and transfers all
 * geometry typed-array buffers back to the page with zero copy.
 */
export function installVectorDecodeWorkerKernel(ports: VectorDecodeWorkerKernelPorts): { dispose(): void } {
  const { scope } = ports;
  let disposed = false;
  const report = (error: unknown): void => {
    try { ports.onError(error); } catch { /* Host error port attempted. */ }
  };

  function run(request: VectorDecodeWorkerRequest): void {
    const { id, bytes } = request;
    try {
      if (disposed) throw new Error("Vector decode worker kernel disposed.");
      const tile = decodeOpenMapTile(new Uint8Array(bytes));
      const transfer = collectOpenMapTileTransferables(tile);
      scope.postMessage({ kind: "decoded-vector", id, tile }, transfer);
    } catch (error) {
      scope.postMessage({ kind: "failed", id, error: vectorDecodeFailure(error) });
    }
  }

  const receive = (event: MessageEvent<VectorDecodeWorkerRequest>): void => {
    try { run(event.data); } catch (error) { report(error); }
  };
  scope.onmessage = receive;

  return {
    dispose() {
      disposed = true;
      if (scope.onmessage === receive) scope.onmessage = null;
    },
  };
}
