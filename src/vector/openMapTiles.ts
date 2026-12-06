import { decodeMvtLayers, type MvtFeature, type MvtPath } from "./mvt.js";
import { placePriority, roadKind, roadNamePriority, type RoadKind } from "./style.js";

export interface RoadLine {
  kind: RoadKind;
  brunnel: "" | "bridge" | "tunnel";
  layer: number;
  narrow: boolean;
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
}

export interface OpenMapTile {
  extent: number;
  roads: RoadLine[];
  buildings: BuildingFootprint[];
  places: MapPoint[];
  pois: MapPoint[];
  roadNames: MapPoint[];
}

const WANTED = new Set(["transportation", "transportation_name", "building", "place", "poi"]);
const MAX_FOOTPRINTS = 1800;
const MAX_PLACES = 120;
const MAX_POIS = 180;
const MAX_ROAD_NAMES = 100;
const MIN_RING_AREA = 6;

const DROP_POI = new Set([
  "waste_basket", "bollard", "bicycle_parking", "parking", "gate", "garden", "bench", "post_box",
  "telephone", "toilets", "drinking_water", "recycling", "information", "fountain", "artwork",
  "camera", "surveillance", "hunting_stand", "picnic_site", "playground", "dog_park",
]);

const UNNAMED_POI = new Set(["bus", "railway", "station", "subway", "halt", "hospital", "school", "fuel", "police", "fire_station", "entrance"]);

export function emptyOpenMapTile(): OpenMapTile {
  return { extent: 4096, roads: [], buildings: [], places: [], pois: [], roadNames: [] };
}

export function openMapTileBytes(tile: OpenMapTile): number {
  let bytes = 64;
  for (const road of tile.roads) for (const line of road.lines) bytes += line.byteLength + 24;
  for (const building of tile.buildings) {
    bytes += building.outer.byteLength + 24;
    for (const hole of building.holes) bytes += hole.byteLength;
  }
  for (const point of [...tile.places, ...tile.pois, ...tile.roadNames]) bytes += 48 + point.name.length * 2;
  return bytes;
}

function text(value: string | number | boolean | undefined): string {
  return typeof value === "string" ? value : "";
}

function featureName(feature: MvtFeature, fallback = ""): string {
  const name = text(feature.properties["name:latin"]) || text(feature.properties["name:en"]) || text(feature.properties.name) || fallback;
  return name.length > 80 ? name.slice(0, 80) : name;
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
  return "";
}

function numberProp(value: string | number | boolean | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function hiddenBuilding(feature: MvtFeature): boolean {
  const value = feature.properties.hide_3d;
  return value === true || value === 1 || value === "true";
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
  if (hiddenBuilding(feature)) return;
  const minHeight = Math.max(0, numberProp(feature.properties.render_min_height, 0));
  let height = numberProp(feature.properties.render_height, minHeight + 8);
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
  const index = (Math.floor(best.length / 4) * 2);
  return { x: best[index], y: best[index + 1] };
}

function keepPoi(feature: MvtFeature): boolean {
  const indoor = feature.properties.indoor;
  if (indoor === true || indoor === 1) return false;
  const kind = text(feature.properties.class);
  if (DROP_POI.has(kind)) return false;
  const name = featureName(feature);
  return name.length > 0 || UNNAMED_POI.has(kind);
}

/** Decode the five overlay layers. Translated names and unused layers are dropped. */
export function decodeOpenMapTile(buf: Uint8Array): OpenMapTile {
  const tile = emptyOpenMapTile();
  if (buf.byteLength === 0) return tile;
  const layers = decodeMvtLayers(buf, WANTED);
  const footprints: BuildingFootprint[] = [];
  for (const layer of layers) {
    if (layer.extent > tile.extent) tile.extent = layer.extent;
    if (layer.name === "transportation") {
      for (const feature of layer.features) {
        if (feature.type === 3) continue;
        const kind = roadKind(text(feature.properties.class), text(feature.properties.subclass));
        if (!kind) continue;
        const lines = feature.paths.filter(path => path.xy.length >= 4).map(path => path.xy);
        if (lines.length === 0) continue;
        tile.roads.push({
          kind,
          brunnel: brunnelOf(feature),
          layer: layerOf(feature),
          narrow: feature.properties.ramp === 1 || feature.properties.ramp === true,
          lines,
        });
      }
    } else if (layer.name === "building") {
      for (const feature of layer.features) footprintsOf(feature, footprints);
    } else if (layer.name === "place") {
      for (const feature of layer.features) {
        const at = pointOf(feature);
        const name = featureName(feature);
        const kind = text(feature.properties.class);
        if (!at || !name || !kind) continue;
        tile.places.push({ group: "place", kind, subclass: text(feature.properties.subclass), name, rank: rankOf(feature), x: at.x, y: at.y });
      }
    } else if (layer.name === "poi") {
      for (const feature of layer.features) {
        if (!keepPoi(feature)) continue;
        const at = pointOf(feature);
        if (!at) continue;
        const kind = text(feature.properties.class) || "default";
        tile.pois.push({
          group: "poi",
          kind,
          subclass: text(feature.properties.subclass),
          name: featureName(feature, kind.replaceAll("_", " ")),
          rank: rankOf(feature),
          x: at.x,
          y: at.y,
        });
      }
    } else if (layer.name === "transportation_name") {
      for (const feature of layer.features) {
        const kind = roadKind(text(feature.properties.class), text(feature.properties.subclass));
        const name = featureName(feature, text(feature.properties.ref));
        const at = midpoint(feature);
        if (!kind || !name || !at) continue;
        tile.roadNames.push({ group: "road", kind, subclass: text(feature.properties.subclass), name, rank: roadNamePriority(kind), x: at.x, y: at.y });
      }
    }
  }
  if (footprints.length > MAX_FOOTPRINTS) {
    footprints.sort((a, b) => ringArea(b.outer) - ringArea(a.outer));
    footprints.length = MAX_FOOTPRINTS;
  }
  tile.buildings = footprints;
  if (tile.places.length > MAX_PLACES) {
    tile.places.sort((a, b) => placePriority(b.kind, b.rank) - placePriority(a.kind, a.rank));
    tile.places.length = MAX_PLACES;
  }
  if (tile.pois.length > MAX_POIS) {
    tile.pois.sort((a, b) => a.rank - b.rank);
    tile.pois.length = MAX_POIS;
  }
  if (tile.roadNames.length > MAX_ROAD_NAMES) {
    tile.roadNames.sort((a, b) => b.rank - a.rank);
    tile.roadNames.length = MAX_ROAD_NAMES;
  }
  return tile;
}
