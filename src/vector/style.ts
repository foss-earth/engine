export const ROAD_KINDS = ["motorway", "trunk", "primary", "secondary", "tertiary", "residential", "service", "path"] as const;
export type RoadKind = (typeof ROAD_KINDS)[number];
export type VectorDensity = "sparse" | "balanced" | "dense";
export type AdminLevel = 2 | 4 | 6;

/** Structural hierarchy tier protecting macro geographic context from local clutter. */
export type LabelTier = "macro" | "regional" | "local" | "detail";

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

const BOUNDARY_MIN_ZOOM: Record<AdminLevel, number> = {
  2: 0,
  4: 4,
  6: 8,
};

const PLACE_MIN_ZOOM: Record<string, number> = {
  continent: 0,
  ocean: 0,
  sea: 2,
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
  aerodrome: 8,
  peak: 7,
  water: 6,
  polar_station: 2,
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
  continent: 220,
  ocean: 210,
  country: 190,
  state: 155,
  province: 145,
  region: 145,
  sea: 140,
  island: 132,
  city: 128,
  polar_station: 124,
  town: 94,
  aerodrome: 88,
  peak: 82,
  water: 76,
  village: 72,
  suburb: 64,
  hamlet: 56,
  quarter: 52,
  neighbourhood: 46,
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

export function boundaryVisible(adminLevel: AdminLevel, zoom: number): boolean {
  return zoom >= BOUNDARY_MIN_ZOOM[adminLevel];
}

export function boundaryWidthMeters(adminLevel: AdminLevel, metersPerPixelValue: number): number {
  const px = adminLevel === 2 ? 2.4 : adminLevel === 4 ? 1.6 : 1.15;
  const minGround = adminLevel === 2 ? 28 : adminLevel === 4 ? 16 : 9;
  return Math.max(minGround, px * Math.max(metersPerPixelValue, 0));
}

export function boundaryColor(adminLevel: AdminLevel, disputed: boolean): [number, number, number, number] {
  if (disputed) return [0.92, 0.56, 0.42, 1];
  if (adminLevel === 2) return [0.95, 0.84, 0.48, 1];
  if (adminLevel === 4) return [0.76, 0.82, 0.9, 1];
  return [0.58, 0.66, 0.74, 1];
}

export function placeVisible(kind: string, rank: number, zoom: number): boolean {
  const minimum = PLACE_MIN_ZOOM[kind];
  if (minimum === undefined || zoom < minimum) return false;
  if (kind === "continent" || kind === "ocean") return zoom <= 6.5;
  if (kind === "country" && zoom > 11.5) return false;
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

export function placeTier(group: "place" | "road" | "poi", kind: string): LabelTier {
  if (group === "poi" || group === "road") return "detail";
  if (kind === "continent" || kind === "ocean" || kind === "country" || kind === "sea") return "macro";
  if (kind === "state" || kind === "province" || kind === "region" || kind === "city" || kind === "island" || kind === "polar_station") return "regional";
  if (kind === "town" || kind === "village" || kind === "suburb" || kind === "aerodrome" || kind === "peak" || kind === "water") return "local";
  return "detail";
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
  if (group === "poi") return 11.5;
  if (group === "road") return 12;
  if (kind === "continent" || kind === "ocean") return 19;
  if (kind === "country") return 17;
  if (kind === "state" || kind === "province" || kind === "region" || kind === "city" || kind === "polar_station") return 14.5;
  if (kind === "town" || kind === "aerodrome" || kind === "peak") return 13;
  return 12;
}

export function labelColorCss(group: "place" | "road" | "poi", kind: string): string {
  if (group === "poi") return "#eef4ff";
  if (group === "road") return "#f7e9c4";
  if (kind === "ocean" || kind === "sea" || kind === "water") return "#9bd2f8";
  if (kind === "continent" || kind === "country") return "#fff8e1";
  if (kind === "peak") return "#e8e3d6";
  if (kind === "aerodrome") return "#d6ecff";
  return "#f5f7fa";
}

export function densityBudget(density: VectorDensity, viewportAreaPx?: number): { labels: number; pois: number } {
  const base = density === "sparse" ? { labels: 28, pois: 14 }
    : density === "dense" ? { labels: 96, pois: 60 }
      : { labels: 60, pois: 36 };
  if (viewportAreaPx === undefined || !Number.isFinite(viewportAreaPx) || viewportAreaPx <= 0) return base;
  // Scale proportionally to active unobstructed CSS viewport area (reference: 1280x720 = 921,600 px^2).
  const scale = Math.max(0.25, Math.min(1.25, viewportAreaPx / 921_600));
  return {
    labels: Math.max(10, Math.min(120, Math.round(base.labels * scale))),
    pois: Math.max(6, Math.min(64, Math.round(base.pois * scale))),
  };
}

/**
 * Tier quotas protect macro/regional context (countries, states, cities) so
 * street POIs and neighborhoods cannot crowd out geographic orientation.
 */
export function tierQuotas(zoom: number, totalLimit: number): Partial<Record<LabelTier, number>> {
  if (totalLimit <= 0) return {};
  if (zoom < 5.5) {
    return {
      macro: Math.max(6, Math.ceil(totalLimit * 0.6)),
      regional: Math.max(4, Math.ceil(totalLimit * 0.4)),
      local: Math.ceil(totalLimit * 0.15),
      detail: 0,
    };
  }
  if (zoom < 10) {
    return {
      macro: Math.max(3, Math.ceil(totalLimit * 0.25)),
      regional: Math.max(6, Math.ceil(totalLimit * 0.55)),
      local: Math.ceil(totalLimit * 0.5),
      detail: Math.ceil(totalLimit * 0.2),
    };
  }
  if (zoom < 13) {
    return {
      macro: Math.max(2, Math.ceil(totalLimit * 0.12)),
      regional: Math.max(4, Math.ceil(totalLimit * 0.3)),
      local: Math.ceil(totalLimit * 0.55),
      detail: Math.ceil(totalLimit * 0.45),
    };
  }
  return {
    macro: Math.max(1, Math.ceil(totalLimit * 0.08)),
    regional: Math.max(2, Math.ceil(totalLimit * 0.18)),
    local: Math.max(4, Math.ceil(totalLimit * 0.35)),
    detail: Math.ceil(totalLimit * 0.7),
  };
}

export function poiColor(className: string): [number, number, number, number] {
  if (className === "hospital" || className === "pharmacy") return [0.86, 0.22, 0.28, 1];
  if (className === "school" || className === "college" || className === "university") return [0.25, 0.45, 0.86, 1];
  if (className === "park" || className === "forest") return [0.22, 0.62, 0.34, 1];
  if (className === "restaurant" || className === "fast_food" || className === "cafe" || className === "bar") return [0.9, 0.4, 0.22, 1];
  if (className === "fuel") return [0.86, 0.64, 0.16, 1];
  if (className === "bus" || className === "railway" || className === "station" || className === "subway" || className === "entrance") return [0.36, 0.4, 0.78, 1];
  if (className === "lodging") return [0.48, 0.34, 0.72, 1];
  if (className === "aerodrome") return [0.24, 0.62, 0.92, 1];
  return [0.2, 0.55, 0.82, 1];
}
