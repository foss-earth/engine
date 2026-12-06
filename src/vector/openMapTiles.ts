import { decodeMvtLayers, type MvtFeature, type MvtPath } from "./mvt.js";
import {
  placePriority, roadKind, roadNamePriority, waterwayKind,
  type AdminLevel, type AerowayKind, type ParkKind, type RoadKind, type WaterwayKind,
} from "./style.js";

export interface RoadLine {
  kind: RoadKind;
  brunnel: "" | "bridge" | "tunnel";
  layer: number;
  narrow: boolean;
  lines: Int16Array[];
}

export interface BoundaryLine {
  adminLevel: AdminLevel;
  maritime: boolean;
  disputed: boolean;
  lines: Int16Array[];
}

export interface WaterwayLine {
  kind: WaterwayKind;
  intermittent: boolean;
  lines: Int16Array[];
}

export interface WaterPolygon {
  intermittent: boolean;
  rings: Int16Array[];
}

export interface ParkArea {
  kind: ParkKind;
  rings: Int16Array[];
}

export interface AerowayLine {
  kind: AerowayKind;
  lines: Int16Array[];
}

export interface BuildingFootprint {
  height: number;
  minHeight: number;
  outer: Int16Array;
  holes: Int16Array[];
}

export interface MapPoint {
  group: "place" | "poi" | "road";
  kind: string;
  subclass: string;
  name: string;
  rank: number;
  x: number;
  y: number;
  /** Optional stable feature/entity identifier when present in the MVT tile. */
  featureId?: string;
}

export interface OpenMapTile {
  extent: number;
  roads: RoadLine[];
  boundaries: BoundaryLine[];
  waterways: WaterwayLine[];
  waterPolygons: WaterPolygon[];
  parks: ParkArea[];
  aeroways: AerowayLine[];
  buildings: BuildingFootprint[];
  places: MapPoint[];
  pois: MapPoint[];
  roadNames: MapPoint[];
}

const WANTED = new Set([
  // OpenMapTiles schema
  "transportation",
  "transportation_name",
  "boundary",
  "waterway",
  "water",
  "park",
  "aeroway",
  "building",
  "place",
  "poi",
  "aerodrome_label",
  "mountain_peak",
  "water_name",
  // Shortbread 1.1 schema (e.g. VersaTiles)
  "streets",
  "street_labels",
  "street_labels_points",
  "boundaries",
  "water_lines",
  "water_lines_labels",
  "water_polygons",
  "water_polygons_labels",
  "buildings",
  "place_labels",
  "pois",
  "mountain_peaks",
  "public_transport",
]);

const MAX_FOOTPRINTS = 1800;
const MAX_BOUNDARIES = 600;
const MAX_WATERWAYS = 500;
const MAX_WATER_POLYGONS = 250;
const MAX_PARKS = 120;
const MAX_AEROWAYS = 160;
const MAX_PLACES = 80;
const MAX_POIS = 96;
const MAX_ROAD_NAMES = 48;
const MIN_RING_AREA = 6;

const DROP_POI = new Set([
  "waste_basket", "bollard", "bicycle_parking", "parking", "gate", "garden", "bench", "post_box",
  "telephone", "toilets", "drinking_water", "recycling", "information", "fountain", "artwork",
  "camera", "surveillance", "hunting_stand", "picnic_site", "playground", "dog_park",
]);

const UNNAMED_POI = new Set(["bus", "railway", "station", "subway", "halt", "hospital", "school", "fuel", "police", "fire_station", "entrance"]);

export function emptyOpenMapTile(): OpenMapTile {
  return {
    extent: 4096,
    roads: [],
    boundaries: [],
    waterways: [],
    waterPolygons: [],
    parks: [],
    aeroways: [],
    buildings: [],
    places: [],
    pois: [],
    roadNames: [],
  };
}

export function openMapTileBytes(tile: OpenMapTile): number {
  let bytes = 64;
  for (const road of tile.roads) for (const line of road.lines) bytes += line.byteLength + 24;
  for (const border of tile.boundaries) for (const line of border.lines) bytes += line.byteLength + 24;
  for (const waterway of tile.waterways) for (const line of waterway.lines) bytes += line.byteLength + 24;
  for (const water of tile.waterPolygons) for (const ring of water.rings) bytes += ring.byteLength + 24;
  for (const park of tile.parks) for (const ring of park.rings) bytes += ring.byteLength + 24;
  for (const aero of tile.aeroways) for (const line of aero.lines) bytes += line.byteLength + 24;
  for (const building of tile.buildings) {
    bytes += building.outer.byteLength + 24;
    for (const hole of building.holes) bytes += hole.byteLength;
  }
  for (const point of [...tile.places, ...tile.pois, ...tile.roadNames]) bytes += 56 + point.name.length * 2;
  return bytes;
}

/** Collect all ArrayBuffers inside an OpenMapTile for zero-copy Worker transfer. */
export function collectOpenMapTileTransferables(tile: OpenMapTile): ArrayBuffer[] {
  const seen = new Set<ArrayBuffer>();
  const add = (view: Int16Array): void => {
    const buf = view.buffer;
    if (buf instanceof ArrayBuffer && !seen.has(buf)) seen.add(buf);
  };
  for (const road of tile.roads) for (const line of road.lines) add(line);
  for (const border of tile.boundaries) for (const line of border.lines) add(line);
  for (const waterway of tile.waterways) for (const line of waterway.lines) add(line);
  for (const water of tile.waterPolygons) for (const ring of water.rings) add(ring);
  for (const park of tile.parks) for (const ring of park.rings) add(ring);
  for (const aero of tile.aeroways) for (const line of aero.lines) add(line);
  for (const building of tile.buildings) {
    add(building.outer);
    for (const hole of building.holes) add(hole);
  }
  return [...seen];
}

function text(value: string | number | boolean | undefined): string {
  return typeof value === "string" ? value : "";
}

function featureName(feature: MvtFeature, fallback = ""): string {
  const name = text(feature.properties["name:latin"]) || text(feature.properties["name:en"]) || text(feature.properties.name_en) || text(feature.properties.name) || fallback;
  return name.length > 80 ? name.slice(0, 80) : name;
}

function stableFeatureId(feature: MvtFeature): string | undefined {
  const wikidata = text(feature.properties.wikidata);
  if (wikidata) return `wd:${wikidata}`;
  const iso = text(feature.properties.iso_a2);
  if (iso) return `iso:${iso}`;
  const icao = text(feature.properties.icao) || text(feature.properties.iata);
  if (icao) return `aero:${icao}`;
  if (feature.id !== undefined) return `f:${feature.id}`;
  return undefined;
}

function rankOf(feature: MvtFeature): number {
  const value = feature.properties.rank;
  return typeof value === "number" && Number.isFinite(value) ? value : 12;
}

function layerOf(feature: MvtFeature): number {
  const value = feature.properties.layer;
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function brunnelOf(feature: MvtFeature): "" | "bridge" | "tunnel" {
  const value = feature.properties.brunnel;
  if (value === "bridge" || value === "tunnel") return value;
  if (flagProp(feature.properties.bridge)) return "bridge";
  if (flagProp(feature.properties.tunnel)) return "tunnel";
  return "";
}

function numberProp(value: string | number | boolean | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function flagProp(value: string | number | boolean | undefined): boolean {
  return value === true || value === 1 || value === "true" || value === "1";
}

function adminLevelOf(feature: MvtFeature): AdminLevel | null {
  const level = numberProp(feature.properties.admin_level, -1);
  if (level === 2) return 2;
  if (level === 4) return 4;
  if (level === 6) return 6;
  return null;
}

function parkKindOf(feature: MvtFeature, hasName: boolean): ParkKind | null {
  const cls = text(feature.properties.class);
  if (cls === "national_park") return "national_park";
  if (cls === "protected_area" || cls === "nature_reserve" || cls === "state_park" || cls === "park") {
    return "protected_area";
  }
  if (cls === "forest" || cls === "wood" || cls === "aboriginal_lands") return "forest";
  return hasName ? "protected_area" : null;
}

function aerowayKindOf(feature: MvtFeature): AerowayKind | null {
  const cls = text(feature.properties.class);
  if (cls === "runway") return "runway";
  if (cls === "taxiway") return "taxiway";
  return null;
}

function ringArea(ring: Int16Array): number {
  let area = 0;
  for (let i = 0; i < ring.length; i += 2) {
    const j = (i + 2) % ring.length;
    area += ring[i] * ring[j + 1] - ring[j] * ring[i + 1];
  }
  return Math.abs(area) / 2;
}

function centroid(ring: Int16Array): { x: number; y: number } {
  const closed = ring.length >= 4 && ring[0] === ring[ring.length - 2] && ring[1] === ring[ring.length - 1];
  const end = closed ? ring.length - 2 : ring.length;
  let x = 0;
  let y = 0;
  let count = 0;
  for (let i = 0; i < end; i += 2) {
    x += ring[i];
    y += ring[i + 1];
    count += 1;
  }
  return count > 0 ? { x: x / count, y: y / count } : { x: ring[0] ?? 0, y: ring[1] ?? 0 };
}

function ringContains(ring: Int16Array, x: number, y: number): boolean {
  let inside = false;
  const n = ring.length;
  let xj = ring[n - 2];
  let yj = ring[n - 1];
  for (let i = 0; i < n; i += 2) {
    const xi = ring[i];
    const yi = ring[i + 1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    xj = xi;
    yj = yi;
  }
  return inside;
}

function asRing(path: MvtPath): Int16Array | null {
  return path.xy.length >= 6 ? path.xy : null;
}

function footprintsOf(feature: MvtFeature, footprints: BuildingFootprint[]): void {
  if (flagProp(feature.properties.hide_3d)) return;
  const minHeight = Math.max(0, numberProp(feature.properties.render_min_height ?? feature.properties.min_height, 0));
  let height = numberProp(feature.properties.render_height ?? feature.properties.height, minHeight + 8);
  if (height < minHeight + 2) height = minHeight + 2;
  if (height > 700) height = 700;
  for (const path of feature.paths) {
    const ring = asRing(path);
    if (!ring) continue;
    const area = ringArea(ring);
    if (area < MIN_RING_AREA) continue;
    const center = centroid(ring);
    let host: BuildingFootprint | null = null;
    for (let i = footprints.length - 1; i >= 0 && i >= footprints.length - 8; i--) {
      const outerArea = ringArea(footprints[i].outer);
      if (area < outerArea * 0.98 && ringContains(footprints[i].outer, center.x, center.y)) {
        host = footprints[i];
        break;
      }
    }
    if (host && host.holes.length < 8) host.holes.push(ring);
    else footprints.push({ height, minHeight, outer: ring, holes: [] });
  }
}

function pointOf(feature: MvtFeature): { x: number; y: number } | null {
  const path = feature.paths[0];
  if (!path || path.xy.length < 2) return null;
  return { x: path.xy[0], y: path.xy[1] };
}

function midpoint(feature: MvtFeature): { x: number; y: number } | null {
  let best: Int16Array | null = null;
  for (const path of feature.paths) if (!best || path.xy.length > best.length) best = path.xy;
  if (!best || best.length < 2) return null;
  const index = Math.floor(best.length / 4) * 2;
  return { x: best[index], y: best[index + 1] };
}

function poiKindOf(feature: MvtFeature): string {
  const p = feature.properties;
  return text(p.class) || text(p.amenity) || text(p.tourism) || text(p.shop) || text(p.leisure) || text(p.highway) || "";
}

function keepPoi(feature: MvtFeature): boolean {
  if (flagProp(feature.properties.indoor)) return false;
  const kind = poiKindOf(feature);
  if (DROP_POI.has(kind)) return false;
  const name = featureName(feature);
  return name.length > 0 || UNNAMED_POI.has(kind);
}

/**
 * Decode OpenMapTiles overlay layers: roads/rail/tracks, country/state/county
 * boundaries, hydrography (waterways + inland water shorelines), protected parks,
 * aeroways, buildings, places, landmarks (aerodromes, peaks, water), POIs, and road names.
 * Per-tile candidate lists are deterministically ranked and capped here so
 * runtime placement stays strictly output-sensitive.
 */
export function decodeOpenMapTile(buf: Uint8Array): OpenMapTile {
  const tile = emptyOpenMapTile();
  if (buf.byteLength === 0) return tile;
  const layers = decodeMvtLayers(buf, WANTED);
  const footprints: BuildingFootprint[] = [];
  for (const layer of layers) {
    if (layer.extent > tile.extent) tile.extent = layer.extent;
    if (layer.name === "transportation" || layer.name === "streets") {
      for (const feature of layer.features) {
        if (feature.type === 3) continue;
        const cls = text(feature.properties.class) || text(feature.properties.kind);
        const sub = text(feature.properties.subclass) || text(feature.properties.kind);
        const kind = roadKind(cls, sub);
        if (!kind) continue;
        const lines = feature.paths.filter(path => path.xy.length >= 4).map(path => path.xy);
        if (lines.length === 0) continue;
        tile.roads.push({
          kind,
          brunnel: brunnelOf(feature),
          layer: layerOf(feature),
          narrow: flagProp(feature.properties.ramp) || flagProp(feature.properties.link),
          lines,
        });
      }
    } else if (layer.name === "boundary" || layer.name === "boundaries") {
      for (const feature of layer.features) {
        if (feature.type === 1) continue;
        const adminLevel = adminLevelOf(feature);
        if (adminLevel === null) continue;
        const maritime = flagProp(feature.properties.maritime);
        if (maritime) continue;
        const lines = feature.paths.filter(path => path.xy.length >= 4).map(path => path.xy);
        if (lines.length === 0) continue;
        tile.boundaries.push({
          adminLevel,
          maritime,
          disputed: flagProp(feature.properties.disputed),
          lines,
        });
      }
    } else if (layer.name === "waterway" || layer.name === "water_lines") {
      for (const feature of layer.features) {
        if (feature.type === 1) continue;
        const kind = waterwayKind(text(feature.properties.class) || text(feature.properties.kind));
        if (!kind) continue;
        const lines = feature.paths.filter(path => path.xy.length >= 4).map(path => path.xy);
        if (lines.length === 0) continue;
        tile.waterways.push({
          kind,
          intermittent: flagProp(feature.properties.intermittent),
          lines,
        });
        const name = featureName(feature);
        const at = name ? midpoint(feature) : null;
        if (name && at) {
          tile.places.push({
            group: "place",
            kind: "waterway",
            subclass: kind,
            name,
            rank: kind === "river" ? 3 : kind === "canal" ? 6 : 9,
            x: at.x,
            y: at.y,
            featureId: stableFeatureId(feature),
          });
        }
      }
    } else if (layer.name === "water" || layer.name === "water_polygons") {
      for (const feature of layer.features) {
        if (feature.type !== 3) continue;
        const cls = text(feature.properties.class) || text(feature.properties.kind);
        if (cls === "ocean" || cls === "sea") continue;
        const rings: Int16Array[] = [];
        for (const path of feature.paths) {
          const ring = asRing(path);
          if (!ring || ringArea(ring) < MIN_RING_AREA * 4) continue;
          rings.push(ring);
        }
        if (rings.length === 0) continue;
        tile.waterPolygons.push({
          intermittent: flagProp(feature.properties.intermittent),
          rings,
        });
      }
    } else if (layer.name === "park") {
      for (const feature of layer.features) {
        const name = featureName(feature);
        const kind = parkKindOf(feature, name.length > 0);
        if (!kind) continue;
        const rings: Int16Array[] = [];
        let largestRing: Int16Array | null = null;
        let largestArea = 0;
        for (const path of feature.paths) {
          const ring = asRing(path);
          if (!ring) continue;
          const area = ringArea(ring);
          if (area < MIN_RING_AREA * 6) continue;
          rings.push(ring);
          if (area > largestArea) {
            largestArea = area;
            largestRing = ring;
          }
        }
        if (rings.length > 0) {
          tile.parks.push({ kind, rings });
        }
        if (name && largestRing) {
          const center = centroid(largestRing);
          tile.places.push({
            group: "place",
            kind: "park",
            subclass: kind,
            name,
            rank: kind === "national_park" ? 2 : kind === "protected_area" ? 5 : 8,
            x: center.x,
            y: center.y,
            featureId: stableFeatureId(feature),
          });
        }
      }
    } else if (layer.name === "aeroway") {
      for (const feature of layer.features) {
        if (feature.type === 1) continue;
        const kind = aerowayKindOf(feature);
        if (!kind) continue;
        const lines = feature.paths.filter(path => path.xy.length >= 4).map(path => path.xy);
        if (lines.length === 0) continue;
        tile.aeroways.push({ kind, lines });
      }
    } else if (layer.name === "building" || layer.name === "buildings") {
      for (const feature of layer.features) footprintsOf(feature, footprints);
    } else if (layer.name === "place" || layer.name === "place_labels") {
      for (const feature of layer.features) {
        const at = pointOf(feature);
        const name = featureName(feature);
        const kind = text(feature.properties.class) || text(feature.properties.kind);
        if (!at || !name || !kind) continue;
        const capital = numberProp(feature.properties.capital, 0);
        const baseRank = rankOf(feature);
        const rank = capital === 2 ? Math.min(baseRank, 1) : baseRank;
        tile.places.push({
          group: "place",
          kind,
          subclass: text(feature.properties.subclass),
          name,
          rank,
          x: at.x,
          y: at.y,
          featureId: stableFeatureId(feature),
        });
      }
    } else if (layer.name === "aerodrome_label" || layer.name === "public_transport") {
      for (const feature of layer.features) {
        if (layer.name === "public_transport" && !feature.properties.iata && feature.properties.kind !== "aerodrome") continue;
        const at = pointOf(feature);
        const code = text(feature.properties.iata) || text(feature.properties.icao);
        const baseName = featureName(feature, code);
        if (!at || !baseName) continue;
        const name = code && !baseName.includes(code) ? `${baseName} (${code})` : baseName;
        const kind = text(feature.properties.class) || text(feature.properties.kind);
        const rank = kind === "international" ? 1 : kind === "public" ? 4 : 8;
        tile.places.push({
          group: "place",
          kind: "aerodrome",
          subclass: kind,
          name,
          rank,
          x: at.x,
          y: at.y,
          featureId: stableFeatureId(feature),
        });
      }
    } else if (layer.name === "mountain_peak" || layer.name === "mountain_peaks") {
      for (const feature of layer.features) {
        const at = pointOf(feature);
        const name = featureName(feature);
        if (!at || !name) continue;
        tile.places.push({
          group: "place",
          kind: "peak",
          subclass: text(feature.properties.class),
          name,
          rank: rankOf(feature),
          x: at.x,
          y: at.y,
          featureId: stableFeatureId(feature),
        });
      }
    } else if (layer.name === "water_name" || layer.name === "water_polygons_labels" || layer.name === "water_lines_labels") {
      for (const feature of layer.features) {
        const at = pointOf(feature) ?? midpoint(feature);
        const name = featureName(feature);
        if (!at || !name) continue;
        const cls = text(feature.properties.class) || text(feature.properties.kind);
        const kind = cls === "ocean" ? "ocean" : cls === "sea" ? "sea" : "water";
        tile.places.push({
          group: "place",
          kind,
          subclass: cls,
          name,
          rank: rankOf(feature),
          x: at.x,
          y: at.y,
          featureId: stableFeatureId(feature),
        });
      }
    } else if (layer.name === "poi" || layer.name === "pois") {
      for (const feature of layer.features) {
        if (!keepPoi(feature)) continue;
        const at = pointOf(feature);
        if (!at) continue;
        const kind = poiKindOf(feature) || "default";
        tile.pois.push({
          group: "poi",
          kind,
          subclass: text(feature.properties.subclass),
          name: featureName(feature, kind.replaceAll("_", " ")),
          rank: rankOf(feature),
          x: at.x,
          y: at.y,
          featureId: stableFeatureId(feature),
        });
      }
    } else if (layer.name === "transportation_name" || layer.name === "street_labels" || layer.name === "street_labels_points") {
      for (const feature of layer.features) {
        const cls = text(feature.properties.class) || text(feature.properties.kind);
        const sub = text(feature.properties.subclass) || text(feature.properties.kind);
        const kind = roadKind(cls, sub);
        const name = featureName(feature, text(feature.properties.ref));
        const at = pointOf(feature) ?? midpoint(feature);
        if (!kind || !name || !at) continue;
        tile.roadNames.push({
          group: "road",
          kind,
          subclass: text(feature.properties.subclass),
          name,
          rank: roadNamePriority(kind),
          x: at.x,
          y: at.y,
          featureId: stableFeatureId(feature),
        });
      }
    }
  }
  if (footprints.length > MAX_FOOTPRINTS) {
    footprints.sort((a, b) => ringArea(b.outer) - ringArea(a.outer));
    footprints.length = MAX_FOOTPRINTS;
  }
  tile.buildings = footprints;
  if (tile.boundaries.length > MAX_BOUNDARIES) {
    tile.boundaries.sort((a, b) => a.adminLevel - b.adminLevel);
    tile.boundaries.length = MAX_BOUNDARIES;
  }
  if (tile.waterways.length > MAX_WATERWAYS) {
    tile.waterways.length = MAX_WATERWAYS;
  }
  if (tile.waterPolygons.length > MAX_WATER_POLYGONS) {
    tile.waterPolygons.length = MAX_WATER_POLYGONS;
  }
  if (tile.parks.length > MAX_PARKS) {
    tile.parks.length = MAX_PARKS;
  }
  if (tile.aeroways.length > MAX_AEROWAYS) {
    tile.aeroways.length = MAX_AEROWAYS;
  }
  if (tile.places.length > MAX_PLACES) {
    tile.places.sort((a, b) => placePriority(b.kind, b.rank) - placePriority(a.kind, a.rank) || a.name.localeCompare(b.name));
    tile.places.length = MAX_PLACES;
  }
  if (tile.pois.length > MAX_POIS) {
    tile.pois.sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name));
    tile.pois.length = MAX_POIS;
  }
  if (tile.roadNames.length > MAX_ROAD_NAMES) {
    tile.roadNames.sort((a, b) => b.rank - a.rank || a.name.localeCompare(b.name));
    tile.roadNames.length = MAX_ROAD_NAMES;
  }
  return tile;
}
