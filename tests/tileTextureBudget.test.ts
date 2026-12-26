import type { TransformNode } from "@babylonjs/core";
import { LRUCache, type Tile } from "3d-tiles-renderer/core";
import { describe, expect, it } from "vitest";
import type { GoogleTilesRenderer } from "../src/babylon/createTilesRuntime.js";
import { createTileTextureBudget } from "../src/babylon/tileTextureBudget.js";

const texture = () => ({ width: 4, height: 4, depth: 1, format: 5, type: 0, samples: 1 });
function model(internal = texture(), vertices = { capacity: 24 }, indices = { capacity: 12 }) {
  const mesh = {
    material: { getActiveTextures: () => [{ getInternalTexture: () => internal }, { getInternalTexture: () => internal }] },
    geometry: {
      getVertexBuffers: () => ({ position: { getBuffer: () => vertices }, normal: { getBuffer: () => vertices } }),
      getIndexBuffer: () => indices,
    },
  };
  return { getChildMeshes: () => [mesh, mesh] } as unknown as TransformNode;
}

function fixture(maxGpuBytes = 200, targetGpuBytes = 100, maxEvictions = 1) {
  const lruCache = new LRUCache();
  const tiles = { lruCache, visibleTiles: new Set<Tile>(), activeTiles: new Set<Tile>() } as GoogleTilesRenderer;
  const budget = createTileTextureBudget(tiles, { maxGpuBytes, targetGpuBytes, maxEvictions, maxEvictionChecks: 64 });
  const removed: Tile[] = [];
  function add(scene = model(), parent: Tile | null = null) {
    const tile = { internal: { loadingState: 4, hasRenderableContent: true }, traversal: {}, parent } as Tile;
    lruCache.add(tile, () => { removed.push(tile); budget.removed(tile); });
    lruCache.setMemoryUsage(tile, 1);
    lruCache.setLoaded(tile, true);
    lruCache.markUnused(tile);
    budget.loaded(tile, scene);
    return tile;
  }
  return { tiles, budget, removed, add, lruCache };
}

describe("tile GPU pressure", () => {
  it("counts shared textures and interleaved buffers once until their last owner's disposal", () => {
    const { budget, add, lruCache } = fixture();
    const shared = texture(), vertices = { capacity: 24 };
    const first = add(model(shared, vertices)), second = add(model(shared, vertices));
    expect(budget.bytes).toBe(64 + 24 + 12 * 2);
    budget.loaded(second, model(shared, vertices));
    expect(budget.bytes).toBe(112);
    lruCache.remove(first);
    budget.removed(first);
    expect(budget.bytes).toBe(100);
    lruCache.remove(second);
    expect(budget.bytes).toBe(0);
  });

  it("trims to the lower target over multiple traversals without changing native admission", () => {
    const { budget, add, removed, lruCache } = fixture();
    const first = add(), second = add();
    expect(budget.trim()).toBe(0);
    const last = add();
    expect(budget.trim()).toBe(1);
    expect(removed[0]).toBe(first);
    expect(budget.bytes).toBe(200);
    expect(budget.trim()).toBe(1);
    expect(removed[1]).toBe(second);
    add();
    expect(budget.trim()).toBe(0);
    expect(lruCache.getMemoryUsage(last)).toBe(1);
  });

  it("keeps used, visible, active, incomplete and fallback models even above the limit", () => {
    const { budget, tiles, add, removed, lruCache } = fixture(1, 0, 20);
    lruCache.markUsed(add());
    add().traversal.used = true;
    tiles.visibleTiles.add(add());
    const ancestor = add();
    const bridge = { parent: ancestor } as Tile;
    const child = add(model(), bridge);
    tiles.activeTiles.add(child);
    add().internal.loadingState = 3;
    add().internal.hasRenderableContent = false;
    const cold = add();
    expect(budget.trim()).toBe(1);
    expect(removed[0]).toBe(cold);
    expect(budget.trim()).toBe(0);
    tiles.activeTiles.delete(child);
    expect(budget.trim()).toBe(1);
    expect(removed[1]).toBe(child);
    expect(lruCache.has(ancestor)).toBe(true);
    expect(budget.trim()).toBe(1);
    expect(removed[2]).toBe(ancestor);
  });

  it("bounds scans and advances past protected models on later traversals", () => {
    const { budget, add, tiles, removed } = fixture(1, 0, 1);
    for (let i = 0; i < 100; i++) tiles.visibleTiles.add(add());
    const last = add();
    expect(budget.trim()).toBe(0);
    expect(budget.trim()).toBe(1);
    expect(removed[0]).toBe(last);
  });

  it("does nothing when disabled", () => {
    for (const { add, budget } of [fixture(0, 0), fixture(1, 0, 0)]) {
      add();
      expect(budget.trim()).toBe(0);
    }
  });
});
