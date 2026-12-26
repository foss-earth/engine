import { Color3, CreateLineSystem, Vector3, type LinesMesh, type Scene, type TransformNode } from "@babylonjs/core";
import { tileLatDeg, tileLonDeg, tileSurfacePosition } from "../../terrain/imagery/imageryGeometry.js";
import type { ImagerySurface } from "../../terrain/imagery/imagerySelector.js";
import type { ImageryPrediction } from "./imageryPrediction.js";

/** One decision at the last selection. A request can still be waiting for a download slot. */
export interface ImageryPredictionDecision extends ImageryPrediction {
  reason: "requested" | "busy" | "resident" | "missing" | "already-demanded" | "sea" | "preview";
}

/** Same world coordinates and colours as the loading region. Only the
 * adopted surface is sampled. No picking, height requests or frame observer. */
export function createPredictionOutline(scene: Scene, parent: TransformNode | null, surface: ImagerySurface) {
  const meshes = new Map<ImageryPrediction["anchor"], LinesMesh[]>();
  let signature = "";
  return {
    update(decisions: readonly ImageryPredictionDecision[]): boolean {
      const next = decisions.length ? JSON.stringify([surface.getRevision?.(), decisions]) : "";
      if (signature === next) return false;
      signature = next;
      const grouped = new Map<ImageryPrediction["anchor"], ImageryPredictionDecision[]>();
      for (const decision of decisions) {
        let group = grouped.get(decision.anchor);
        if (!group) grouped.set(decision.anchor, group = []);
        group.push(decision);
      }
      for (const [anchor, slots] of meshes) {
        const keep = grouped.get(anchor)?.length ?? 0;
        while (slots.length > keep) slots.pop()!.dispose();
        if (!keep) meshes.delete(anchor);
      }
      for (const [anchor, group] of grouped) {
        let slots = meshes.get(anchor);
        if (!slots) meshes.set(anchor, slots = []);
        for (let ordinal = 0; ordinal < group.length; ordinal++) {
          const { tile, reason, weight } = group[ordinal]!;
          const { z, x, y } = tile;
          const origin = tileSurfacePosition(tile, 0.5, 0.5, 0);
          // Slightly inset the eye when any focus candidate picks the same image.
          const inset = anchor === "eye" && decisions.some(item => item.anchor === "focus"
            && item.tile.z === z && item.tile.x === x && item.tile.y === y) ? 0.035 : 0;
          const point = (u: number, v: number) => {
            const height = surface.heightAt(tileLatDeg(z, y + v), tileLonDeg(z, x + u)) ?? 0;
            const p = tileSurfacePosition(tile, u, v, height + 1);
            return new Vector3(p.x - origin.x, p.y - origin.y, p.z - origin.z);
          };
          // Fixed topology permits in-place updates between dashed and solid.
          const lines: Vector3[][] = [];
          for (const side of [inset, 1 - inset]) {
            for (let i = 0; i < 12; i++) {
              const step = (1 - 2 * inset) / 12;
              const a = inset + i * step, b = a + step * (reason === "requested" ? 1 : 0.55);
              lines.push([point(a, side), point(b, side)], [point(side, a), point(side, b)]);
            }
          }
          const mesh = CreateLineSystem(`imagery-prediction-${anchor}${ordinal ? `-${ordinal}` : ""}`,
            { lines, updatable: true, instance: slots[ordinal] }, scene);
          mesh.position.set(origin.x, origin.y, origin.z);
          mesh.parent = parent;
          mesh.isPickable = false;
          const base = anchor === "eye" ? new Color3(0.25, 0.85, 1) : new Color3(1, 0.68, 0.12);
          const strength = weight === undefined ? 1 : Math.max(0, Math.min(1, weight));
          // Preserve the anchor hue while lowering brightness for weaker candidates.
          mesh.color = new Color3(base.r * (0.25 + strength * 0.75), base.g * (0.25 + strength * 0.75), base.b * (0.25 + strength * 0.75));
          slots[ordinal] = mesh;
        }
      }
      return true;
    },
  };
}
