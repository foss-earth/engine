import type { TransformNode } from "@babylonjs/core";
import { textureBytes } from "@foss-earth/renderer/babylon";
import type { Tile } from "3d-tiles-renderer/core";
import type { HostedTileLimits } from "../browser/hostedTileSession.js";
import type { GoogleTilesRenderer } from "./createTilesRuntime.js";

type Limits = Pick<HostedTileLimits, "maxGpuBytes" | "targetGpuBytes" | "maxEvictions" | "maxEvictionChecks">;
const LOADED = 4; // 3d-tiles-renderer 0.4.24 does not declare this JS constant in its types.

/**
 * Estimate resident model allocations only. The renderer's own byte limit
 * gates admission, so leave it untouched even when the visible set alone is
 * over budget. Only the renderer may dispose its containers.
 */
export function createTileTextureBudget(tiles: GoogleTilesRenderer, limits: Limits) {
  const models = new Map<Tile, Set<object>>();
  const allocations = new Map<object, { bytes: number; references: number }>();
  const descendants = new Map<Tile, number>();
  let bytes = 0;
  let pressure = false;
  let cursor: Iterator<Tile> | undefined;

  // Retain the fallback chain while descendants are resident, including
  // across external tileset nodes with no model of their own.
  function adjustAncestors(tile: Tile, delta: number) {
    for (let parent = tile.parent; parent; parent = parent.parent) {
      const count = (descendants.get(parent) ?? 0) + delta;
      if (count) descendants.set(parent, count);
      else descendants.delete(parent);
    }
  }

  function removed(tile: Tile) {
    const resources = models.get(tile);
    if (!resources) return;
    models.delete(tile);
    adjustAncestors(tile, -1);
    for (const resource of resources) {
      const allocation = allocations.get(resource)!;
      if (--allocation.references === 0) {
        allocations.delete(resource);
        bytes -= allocation.bytes;
      }
    }
    if (bytes <= limits.targetGpuBytes) pressure = false;
  }

  function loaded(tile: Tile, scene: TransformNode) {
    removed(tile);
    const resources = new Set<object>();
    function retain(resource: object, size: number) {
      if (resources.has(resource) || !(size > 0) || !Number.isFinite(size)) return;
      resources.add(resource);
      const allocation = allocations.get(resource);
      if (allocation) allocation.references++;
      else {
        allocations.set(resource, { bytes: size, references: 1 });
        bytes += size;
      }
    }
    for (const mesh of scene.getChildMeshes()) {
      for (const texture of mesh.material?.getActiveTextures() ?? []) {
        const internal = texture.getInternalTexture();
        if (internal) retain(internal, textureBytes(internal));
      }
      const buffers = mesh.geometry?.getVertexBuffers();
      for (const kind in buffers) {
        const buffer = buffers[kind]!.getBuffer();
        if (buffer) retain(buffer, buffer.capacity);
      }
      const indices = mesh.geometry?.getIndexBuffer();
      if (indices) retain(indices, indices.capacity);
    }
    models.set(tile, resources);
    adjustAncestors(tile, 1);
  }

  function trim(): number {
    if (!limits.maxGpuBytes || !limits.maxEvictions) return 0;
    if (bytes > limits.maxGpuBytes) pressure = true;
    if (!pressure) return 0;
    const cache = tiles.lruCache;
    const checks = Math.min(limits.maxEvictionChecks ?? limits.maxEvictions, models.size);
    let evictions = 0;
    for (let i = 0; i < checks && pressure && evictions < limits.maxEvictions; i++) {
      cursor ??= models.keys();
      let next = cursor.next();
      if (next.done) {
        cursor = models.keys();
        next = cursor.next();
        if (next.done) break;
      }
      const tile = next.value;
      if (tile.internal?.loadingState !== LOADED || !tile.internal.hasRenderableContent
        || descendants.has(tile) || tiles.visibleTiles.has(tile) || tiles.activeTiles.has(tile)
        || tile.traversal?.used || tile.traversal?.visible || !cache.has(tile) || cache.isUsed(tile)) continue;
      // remove synchronously dispatches dispose-model, which calls removed().
      if (cache.remove(tile)) evictions++;
    }
    return evictions;
  }

  return { loaded, removed, trim, get bytes() { return bytes; } };
}
