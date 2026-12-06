export const ROAD_KINDS = ["motorway", "trunk", "primary", "secondary", "tertiary", "residential", "service", "path"] as const;
export type RoadKind = (typeof ROAD_KINDS)[number];
export type VectorDensity = "sparse" | "balanced" | "dense";

const ROAD_MIN_ZOOM: Record<RoadKind, number> = {
  motorway: 5,
  trunk: 6,
  primary: 8,
  secondary: 10,
  tertiary: 12,
  residential: 13.5,
  service: 14.5,
  path: 14.5,
};

const ROAD_WIDTH_METERS: Record<RoadKind, number> = {
  motorway: 14,
  trunk: 12,
  primary: 10,
  secondary: 8,
  tertiary: 6.5,
  residential: 5,
  service: 3.2,
  path: 1.8,
};

const ROAD_COLOR: Record<RoadKind, [number, number, number]> = {
  motorway: [0.9, 0.42, 0.18],
  trunk: [0.86, 0.58, 0.2],
  primary: [0.9, 0.76, 0.28],
  secondary: [0.93, 0.9, 0.55],
  tertiary: [0.82, 0.82, 0.78],
  residential: [0.72, 0.72, 0.72],
  service: [0.58, 0.58, 0.58],
  path: [0.45, 0.62, 0.4],
};

const PLACE_MIN_ZOOM: Record<string, number> = {
  continent: 0,
  country: 1,
  state: 3,
  province: 4,
  region: 4,
  island: 3,
  city: 4,
  town: 7.5,
  village: 10.5,
  hamlet: 12,
  suburb: 11,
  quarter: 12,
  neighbourhood: 13,
};

const NAME_MIN_ZOOM: Record<RoadKind, number> = {
  motorway: 9,
  trunk: 10,
  primary: 11.5,
  secondary: 12.5,
  tertiary: 13.5,
  residential: 14.5,
  service: 15,
  path: 15.2,
};

const PLACE_PRIORITY: Record<string, number> = {
  continent: 200,
  country: 180,
  state: 150,
  province: 140,
  region: 140,
  island: 130,
  city: 120,
  town: 90,
  village: 70,
  hamlet: 55,
  suburb: 60,
  quarter: 50,
  neighbourhood: 45,
};

/** OpenMapTiles `minor` is the local street. Paths and service roads stay off the highway stack. */
export function roadKind(className: string, subclass: string): RoadKind | null {
  if (subclass === "footway" || subclass === "pedestrian" || subclass === "cycleway" || subclass === "steps" || className === "path") return "path";
  if (className === "motorway" || className === "trunk" || className === "primary" || className === "secondary" || className === "tertiary") return className;
  if (className === "service" || subclass === "service") return "service";
  if (className === "minor" || subclass === "residential" || subclass === "unclassified" || subclass === "living_street") return "residential";
  return null;
}

export function roadVisible(kind: RoadKind, zoom: number): boolean {
  return zoom >= ROAD_MIN_ZOOM[kind];
}

export function roadNameVisible(kind: RoadKind, zoom: number): boolean {
  return zoom >= NAME_MIN_ZOOM[kind];
}

export function placeVisible(kind: string, rank: number, zoom: number): boolean {
  const minimum = PLACE_MIN_ZOOM[kind];
  if (minimum === undefined || zoom < minimum) return false;
  return rank <= 4 + Math.max(0, zoom - minimum) * 3;
}

export function poiVisible(zoom: number): boolean {
  return zoom >= 13.2;
}

export function strokeMeters(kind: RoadKind, metersPerPixelValue: number): number {
  const ground = ROAD_WIDTH_METERS[kind];
  const minPixels = kind === "path" || kind === "service" ? 1.15 : kind === "residential" ? 1.5 : 2.3;
  return Math.max(ground, minPixels * Math.max(metersPerPixelValue, 0));
}

export function roadColor(kind: RoadKind, brunnel: "" | "bridge" | "tunnel"): [number, number, number, number] {
  const [red, green, blue] = ROAD_COLOR[kind];
  if (brunnel === "tunnel") return [red * 0.45, green * 0.45, blue * 0.45, 1];
  return [red, green, blue, 1];
}

export function placePriority(kind: string, rank: number): number {
  return (PLACE_PRIORITY[kind] ?? 40) - rank;
}

export function roadNamePriority(kind: RoadKind): number {
  return 28 - ROAD_KINDS.indexOf(kind);
}

export function poiPriority(rank: number): number {
  return 36 - rank * 0.35;
}

export function labelFontPx(group: "place" | "road" | "poi", kind: string): number {
  if (group === "poi") return 12;
  if (group === "road") return 13;
  if (kind === "continent" || kind === "country") return 22;
  if (kind === "state" || kind === "city") return 17;
  return 14;
}

export function densityBudget(density: VectorDensity): { labels: number; pois: number } {
  if (density === "sparse") return { labels: 24, pois: 12 };
  if (density === "dense") return { labels: 80, pois: 56 };
  return { labels: 48, pois: 32 };
}

export function poiColor(className: string): [number, number, number, number] {
  if (className === "hospital" || className === "pharmacy") return [0.86, 0.22, 0.28, 1];
  if (className === "school" || className === "college" || className === "university") return [0.25, 0.45, 0.86, 1];
  if (className === "park" || className === "forest") return [0.22, 0.62, 0.34, 1];
  if (className === "restaurant" || className === "fast_food" || className === "cafe" || className === "bar") return [0.9, 0.4, 0.22, 1];
  if (className === "fuel") return [0.86, 0.64, 0.16, 1];
  if (className === "bus" || className === "railway" || className === "station" || className === "subway" || className === "entrance") return [0.36, 0.4, 0.78, 1];
  if (className === "lodging") return [0.48, 0.34, 0.72, 1];
  return [0.2, 0.55, 0.82, 1];
}
