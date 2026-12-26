import { Matrix, Vector3 } from "@babylonjs/core";
import { DEG_TO_RAD, ecefToGeodetic, RAD_TO_DEG, type EcefCoord } from "../../camera/cameraMath.js";
import { FORECAST_DEFAULTS, MAX_LOOKAHEAD_MS, type ImageryForecastTuning } from "../../terrain/imagery/forecastLimits.js";
import { lonLatToTileXY, type TileId } from "../../terrain/imagery/imageryGeometry.js";
import type { ImageryDescriptor } from "../../terrain/imagery/imagerySources.js";
import { projectAnchor, type AnchorMotion } from "../anchorMotion.js";

export interface ImageryPrediction {
  anchor: "focus" | "eye";
  horizonMs: number;
  tile: TileId;
  /** Relative priority from a finite set of possible motions, not a calibrated hit rate. */
  weight?: number;
}

type WeightedPrediction = ImageryPrediction & { weight: number };
const fraction = (value: number) => Math.max(0, Math.min(1, value));
const vector = (p: EcefCoord) => new Vector3(p.x, p.y, p.z);

/** Sample at completed selections, without running a second view traversal.
 * Each alternative rotates a small local offset about the radial up axis.
 * Keep the Earth-sized translation out of the rotation matrix. */
export function createImageryPrediction() {
  const samples: Record<ImageryPrediction["anchor"], AnchorMotion | null> = { focus: null, eye: null };

  return (anchor: ImageryPrediction["anchor"], position: EcefCoord | null, at: number,
    horizonMs: number, source: ImageryDescriptor, z: number, tuning: ImageryForecastTuning = {},
    orbitCenter?: EcefCoord | null): WeightedPrediction[] => {
    const previous = samples[anchor];
    if (source.requestPolicy?.prefetch !== true || !position || !(horizonMs > 0) || !Number.isFinite(at)) {
      samples[anchor] = null;
      return [];
    }
    samples[anchor] = { position: { ...position }, at };
    const maxAge = tuning.predictionMaxAgeMs ?? FORECAST_DEFAULTS.predictionMaxAgeMs;
    if (!previous || at <= previous.at || at - previous.at > maxAge || z < 0) return [];
    horizonMs = Math.min(MAX_LOOKAHEAD_MS, horizonMs);
    const { start, end } = projectAnchor(position, previous, at, horizonMs / 1000);
    const orbitShare = anchor === "eye" && orbitCenter ? fraction(tuning.orbitShare ?? FORECAST_DEFAULTS.orbitShare) : 0;
    const degrees = Math.min(90, tuning.turnDegrees ?? FORECAST_DEFAULTS.turnDegrees);
    const turnShare = anchor === "focus" && degrees > 0 ? fraction(tuning.turnShare ?? FORECAST_DEFAULTS.turnShare) : 0;
    if (end.x === start.x && end.y === start.y && end.z === start.z) {
      // A stationary eye can still orbit. A location jump rejected by the
      // common motion guard is never a valid starting point for alternatives.
      const old = previous.position;
      if (!orbitShare || old.x !== start.x || old.y !== start.y || old.z !== start.z) return [];
    }

    const choices: WeightedPrediction[] = [];
    function add(p: EcefCoord, weight: number) {
      if (!(weight > 0)) return;
      const point = ecefToGeodetic(p.x, p.y, p.z);
      const lon = point.lonRad * RAD_TO_DEG, lat = point.latRad * RAD_TO_DEG;
      const bounds = source.bounds;
      if (bounds && (lon < bounds.west || lon > bounds.east || lat < bounds.south || lat > bounds.north)) return;
      const xy = lonLatToTileXY(lon, lat, z);
      const x = Math.floor(xy.x), y = Math.floor(xy.y);
      if (!(x >= 0 && y >= 0 && x < 2 ** z && y < 2 ** z)) return;
      const same = choices.find(item => item.tile.x === x && item.tile.y === y);
      if (same) same.weight += weight;
      else choices.push({ anchor, horizonMs, tile: { z, x, y }, weight });
    }
    add(end, 1 - orbitShare - turnShare);
    if (orbitShare > 0 && orbitCenter) {
      const offset = vector(start).subtract(vector(orbitCenter));
      const pivot = vector(end).subtract(offset);
      const axis = vector(orbitCenter).normalize();
      for (const turn of [-Math.PI / 2, Math.PI / 2, Math.PI]) {
        add(pivot.add(Vector3.TransformNormal(offset, Matrix.RotationAxis(axis, turn))), orbitShare / 3);
      }
    } else if (turnShare > 0) {
      const pivot = vector(start), axis = pivot.clone().normalize(), offset = vector(end).subtract(pivot);
      for (const turn of [-degrees, degrees]) {
        add(pivot.add(Vector3.TransformNormal(offset, Matrix.RotationAxis(axis, turn * DEG_TO_RAD))), turnShare / 2);
      }
    }
    return choices;
  };
}

/** Both sets of samples cover the same decision. Give a lone anchor the full
 * share. Keep each anchor's outline, but rank a shared tile by its total. */
export function rankImageryPredictions(focus: WeightedPrediction[], eye: WeightedPrediction[], share: number = FORECAST_DEFAULTS.eyeShare) {
  const eyeShare = focus.length && eye.length ? fraction(share) : eye.length ? 1 : 0;
  for (const item of focus) item.weight *= 1 - eyeShare;
  for (const item of eye) item.weight *= eyeShare;
  const choices = [...eye, ...focus].filter(item => item.weight > 0);
  const total = (item: WeightedPrediction) => choices.reduce((sum, other) =>
    other.tile.x === item.tile.x && other.tile.y === item.tile.y && other.tile.z === item.tile.z ? sum + other.weight : sum, 0);
  return choices.sort((a, b) => total(b) - total(a) || b.weight - a.weight);
}
