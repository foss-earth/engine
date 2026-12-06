import type { VectorDensity } from "./style.js";

export const VECTOR_ROADS_ID = "map.vector.roads";
export const VECTOR_BORDERS_ID = "map.vector.borders";
export const VECTOR_BUILDINGS_ID = "map.vector.buildings";
export const VECTOR_LABELS_ID = "map.vector.labels";
export const VECTOR_POIS_ID = "map.vector.pois";
export const VECTOR_DENSITY_ID = "map.vector.density";
export const VECTOR_BUILDINGS_OVER_PHOTO_ID = "map.vector.buildingsOnPhotorealistic";
export const VECTOR_ROAD_LIFT_ID = "map.vector.roadLift";

export const VECTOR_SETTING_IDS = [
  VECTOR_ROADS_ID,
  VECTOR_BORDERS_ID,
  VECTOR_BUILDINGS_ID,
  VECTOR_LABELS_ID,
  VECTOR_POIS_ID,
  VECTOR_DENSITY_ID,
  VECTOR_BUILDINGS_OVER_PHOTO_ID,
  VECTOR_ROAD_LIFT_ID,
] as const;

export interface VectorFlags {
  roads: boolean;
  /** Country (admin_level 2), state/province (4), and county (6) borders. */
  borders?: boolean;
  buildings: boolean;
  labels: boolean;
  pois: boolean;
  buildingsOverPhotorealistic: boolean;
  photorealistic: boolean;
  density: VectorDensity;
  /** Metres to raise road ribbons off the ground. */
  roadLift: number;
}

export interface VectorSettingsReader {
  has(id: string): boolean;
  get(id: string): unknown;
}

export function readVectorFlags(settings: VectorSettingsReader, photorealistic: boolean, out: VectorFlags): VectorFlags {
  const on = (id: string): boolean => settings.has(id) && settings.get(id) === true;
  out.roads = on(VECTOR_ROADS_ID);
  out.borders = on(VECTOR_BORDERS_ID);
  out.buildings = on(VECTOR_BUILDINGS_ID);
  out.labels = on(VECTOR_LABELS_ID);
  out.pois = on(VECTOR_POIS_ID);
  out.buildingsOverPhotorealistic = on(VECTOR_BUILDINGS_OVER_PHOTO_ID);
  out.photorealistic = photorealistic;
  const density = settings.has(VECTOR_DENSITY_ID) ? settings.get(VECTOR_DENSITY_ID) : "balanced";
  out.density = density === "sparse" || density === "dense" ? density : "balanced";
  const lift = settings.has(VECTOR_ROAD_LIFT_ID) ? Number(settings.get(VECTOR_ROAD_LIFT_ID)) : 2;
  out.roadLift = Number.isFinite(lift) ? Math.min(10, Math.max(0, lift)) : 2;
  return out;
}

export function buildingsShown(flags: VectorFlags): boolean {
  if (!flags.buildings) return false;
  return !flags.photorealistic || flags.buildingsOverPhotorealistic;
}

/** Roads, borders, labels, points, or buildings that are allowed to draw. Nothing here means no tile requests. */
export function vectorContentEnabled(flags: VectorFlags): boolean {
  return flags.roads || Boolean(flags.borders) || flags.labels || flags.pois || buildingsShown(flags);
}
