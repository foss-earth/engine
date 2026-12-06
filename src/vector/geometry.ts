import { geodeticToEcef } from "../camera/cameraMath.js";
import type { ContourLine } from "./contours.js";
import type {
  AerowayLine, BoundaryLine, BuildingFootprint, ParkArea, RoadLine, WaterPolygon, WaterwayLine,
} from "./openMapTiles.js";
import {
  aerowayColor, aerowayWidthMeters,
  boundaryColor, boundaryVisible, boundaryWidthMeters,
  contourColor, contourWidthMeters,
  parkBoundaryColor, parkBoundaryVisible, parkBoundaryWidthMeters,
  plssColor, plssWidthMeters,
  ROAD_KINDS, roadColor, roadDashed, roadVisible, strokeMeters,
  waterOutlineColor, waterwayColor, waterwayVisible, waterwayWidthMeters,
  type RoadKind, type VectorStyleTheme,
} from "./style.js";
import { tilePointToLonLat, type Ecef, type TileCoord } from "./tileMath.js";
import { triangulateFootprint } from "./triangulate.js";

export interface MeshData {
  origin: Ecef;
  positions: Float32Array;
  indices: Uint32Array;
  color: [number, number, number, number];
  vertexCount: number;
  triangleCount: number;
}

const VERTEX_BUDGET = 16_000;
const scratch = { x: 0, y: 0, z: 0 };

interface Group {
  color: [number, number, number, number];
  positions: number[];
  indices: number[];
}

function colorKey(color: readonly [number, number, number, number]): string {
  return `${Math.round(color[0] * 255)},${Math.round(color[1] * 255)},${Math.round(color[2] * 255)},${Math.round(color[3] * 255)}`;
}

function finish(origin: Ecef, groups: ReadonlyMap<string, Group>): MeshData[] {
  const meshes: MeshData[] = [];
  for (const group of groups.values()) {
    if (group.indices.length < 3) continue;
    meshes.push({
      origin,
      positions: Float32Array.from(group.positions),
      indices: Uint32Array.from(group.indices),
      color: group.color,
      vertexCount: group.positions.length / 3,
      triangleCount: group.indices.length / 3,
    });
  }
  return meshes;
}

export function meshBytes(meshes: readonly MeshData[]): number {
  let bytes = 0;
  for (const mesh of meshes) bytes += mesh.positions.byteLength + mesh.indices.byteLength;
  return bytes;
}

export function vertexCount(meshes: readonly MeshData[]): number {
  let count = 0;
  for (const mesh of meshes) count += mesh.vertexCount;
  return count;
}

function tileOrigin(tile: TileCoord): Ecef {
  const center = tilePointToLonLat(tile, 0.5, 0.5, 1);
  return geodeticToEcef(center.latDeg * Math.PI / 180, center.lonDeg * Math.PI / 180, 0);
}

function at(tile: TileCoord, extent: number, x: number, y: number, height: number, out: Ecef): Ecef {
  const point = tilePointToLonLat(tile, x, y, extent);
  return geodeticToEcef(point.latDeg * Math.PI / 180, point.lonDeg * Math.PI / 180, height, out);
}

function decimate(line: Int16Array, maxPoints: number): Int16Array {
  const points = line.length / 2;
  if (points <= maxPoints) return line;
  const out = new Int16Array(maxPoints * 2);
  for (let i = 0; i < maxPoints; i++) {
    const source = i === maxPoints - 1 ? points - 1 : Math.round((i * (points - 1)) / (maxPoints - 1));
    out[i * 2] = line[source * 2];
    out[i * 2 + 1] = line[source * 2 + 1];
  }
  return out;
}

function liftMeters(brunnel: "" | "bridge" | "tunnel", layer: number, roadLift: number): number {
  const lift = Math.max(0, roadLift);
  const stack = Math.max(0, layer) * 3;
  if (brunnel === "tunnel") return 0.4 + stack;
  if (brunnel === "bridge") return lift + 8 + stack;
  return lift + stack;
}

function raise(points: Ecef[], meters: number): void {
  if (!(meters > 0)) return;
  for (const point of points) {
    const radius = Math.hypot(point.x, point.y, point.z) || 1;
    point.x += point.x / radius * meters;
    point.y += point.y / radius * meters;
    point.z += point.z / radius * meters;
  }
}

/** A road can follow a hill. It cannot ramp up the side of a building between two lower samples. */
function hugGround(points: Ecef[]): void {
  if (points.length < 3) return;
  const radii = new Float64Array(points.length);
  for (let i = 0; i < points.length; i++) radii[i] = Math.hypot(points[i].x, points[i].y, points[i].z);
  const pull = (from: number, to: number): void => {
    const previous = points[from];
    const next = points[to];
    const run = Math.hypot(next.x - previous.x, next.y - previous.y, next.z - previous.z);
    const allowed = radii[from] + Math.max(2, run * 0.22);
    if (radii[to] <= allowed) return;
    const scale = allowed / radii[to];
    next.x *= scale;
    next.y *= scale;
    next.z *= scale;
    radii[to] = allowed;
  };
  for (let i = 1; i < points.length; i++) pull(i - 1, i);
  for (let i = points.length - 2; i >= 0; i--) pull(i + 1, i);
}

function addRibbon(group: Group, origin: Ecef, points: readonly Ecef[], halfWidth: number, dashed = false): void {
  const count = points.length;
  if (count < 2) return;
  const base = group.positions.length / 3;
  let prevX = 0;
  let prevY = 0;
  let prevZ = 0;
  let haveSide = false;
  for (let i = 0; i < count; i++) {
    const prev = points[Math.max(0, i - 1)];
    const next = points[Math.min(count - 1, i + 1)];
    let tx = next.x - prev.x;
    let ty = next.y - prev.y;
    let tz = next.z - prev.z;
    const tlen = Math.hypot(tx, ty, tz) || 1;
    tx /= tlen;
    ty /= tlen;
    tz /= tlen;
    const px = points[i].x;
    const py = points[i].y;
    const pz = points[i].z;
    const ulen = Math.hypot(px, py, pz) || 1;
    const ux = px / ulen;
    const uy = py / ulen;
    const uz = pz / ulen;
    let sx = uy * tz - uz * ty;
    let sy = uz * tx - ux * tz;
    let sz = ux * ty - uy * tx;
    let sl = Math.hypot(sx, sy, sz);
    if (sl < 1e-6) {
      sx = -uy;
      sy = ux;
      sz = 0;
      sl = Math.hypot(sx, sy, sz) || 1;
    }
    sx /= sl;
    sy /= sl;
    sz /= sl;
    if (haveSide && sx * prevX + sy * prevY + sz * prevZ < 0) {
      sx = -sx;
      sy = -sy;
      sz = -sz;
    }
    prevX = sx;
    prevY = sy;
    prevZ = sz;
    haveSide = true;
    group.positions.push(
      px + sx * halfWidth - origin.x, py + sy * halfWidth - origin.y, pz + sz * halfWidth - origin.z,
      px - sx * halfWidth - origin.x, py - sy * halfWidth - origin.y, pz - sz * halfWidth - origin.z,
    );
  }
  for (let i = 0; i < count - 1; i++) {
    if (dashed && (i & 1) === 1) continue;
    const a = base + i * 2;
    group.indices.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
  }
}

/**
 * Split a clipped MVT polygon ring into open polyline runs, discarding artificial
 * edges lying along the tile clip box (`<= 0` or `>= extent`) so outlines never
 * draw tile grid artifacts across lakes or parks.
 */
function unclippedRingRuns(ring: Int16Array, extent: number): Int16Array[] {
  const n = ring.length / 2;
  if (n < 3) return [];
  const margin = Math.max(2, Math.round(extent * 0.002));
  const onClipEdge = (x0: number, y0: number, x1: number, y1: number): boolean => (
    (x0 <= margin && x1 <= margin)
    || (x0 >= extent - margin && x1 >= extent - margin)
    || (y0 <= margin && y1 <= margin)
    || (y0 >= extent - margin && y1 >= extent - margin)
  );

  const runs: Int16Array[] = [];
  let current: number[] = [];
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const x0 = ring[i * 2];
    const y0 = ring[i * 2 + 1];
    const x1 = ring[j * 2];
    const y1 = ring[j * 2 + 1];
    if (x0 === x1 && y0 === y1) continue;
    if (onClipEdge(x0, y0, x1, y1)) {
      if (current.length >= 4) runs.push(Int16Array.from(current));
      current = [];
      continue;
    }
    if (current.length === 0) {
      current.push(x0, y0, x1, y1);
    } else {
      current.push(x1, y1);
    }
  }
  if (current.length >= 4) runs.push(Int16Array.from(current));
  return runs;
}

/** Classed road, rail, track, and trail ribbons in local ECEF. */
export function buildRoadMeshes(
  tile: TileCoord,
  roads: readonly RoadLine[],
  extent: number,
  zoom: number,
  metersPerPixelValue: number,
  heightAt: (latDeg: number, lonDeg: number) => number,
  roadLiftMeters = 0,
  theme: VectorStyleTheme = "default",
  kindFilter?: (kind: RoadKind) => boolean,
): MeshData[] {
  const origin = tileOrigin(tile);
  const groups = new Map<string, Group>();
  let estimate = 0;
  for (const road of roads) {
    if (kindFilter && !kindFilter(road.kind)) continue;
    for (const line of road.lines) estimate += line.length / 2;
  }
  const ordered = estimate > 4000
    ? roads.slice().sort((a, b) => ROAD_KINDS.indexOf(a.kind) - ROAD_KINDS.indexOf(b.kind))
    : roads;
  let vertices = 0;
  const center: Ecef[] = [];
  for (const road of ordered) {
    if (kindFilter && !kindFilter(road.kind)) continue;
    if (!roadVisible(road.kind, zoom) || vertices >= VERTEX_BUDGET) continue;
    const color = roadColor(road.kind, road.brunnel, theme);
    const dashed = roadDashed(road.kind, theme);
    const key = `${dashed ? 1 : 0}:${colorKey(color)}`;
    let group = groups.get(key);
    if (!group) {
      group = { color, positions: [], indices: [] };
      groups.set(key, group);
    }
    const width = strokeMeters(road.kind, metersPerPixelValue) * (road.narrow ? 0.7 : 1);
    const lift = liftMeters(road.brunnel, road.layer, roadLiftMeters);
    for (const source of road.lines) {
      const line = decimate(source, 64);
      center.length = 0;
      for (let i = 0; i < line.length; i += 2) {
        const ll = tilePointToLonLat(tile, line[i], line[i + 1], extent);
        const point = at(tile, extent, line[i], line[i + 1], heightAt(ll.latDeg, ll.lonDeg), { x: 0, y: 0, z: 0 });
        const previous = center[center.length - 1];
        if (previous && Math.hypot(point.x - previous.x, point.y - previous.y, point.z - previous.z) < 0.4) continue;
        center.push(point);
      }
      if (road.brunnel !== "bridge") hugGround(center);
      raise(center, lift);
      if (center.length < 2 || vertices + center.length * 2 > VERTEX_BUDGET) continue;
      addRibbon(group, origin, center, width * 0.5, dashed);
      vertices += center.length * 2;
    }
  }
  return finish(origin, groups);
}

/**
 * Administrative border ribbons (country = admin_level 2, state/province = 4, county = 6)
 * in local ECEF, ordered country-first so coarse geopolitical boundaries survive budget caps.
 */
export function buildBoundaryMeshes(
  tile: TileCoord,
  boundaries: readonly BoundaryLine[],
  extent: number,
  zoom: number,
  metersPerPixelValue: number,
  heightAt: (latDeg: number, lonDeg: number) => number,
  liftBaseMeters = 4,
  theme: VectorStyleTheme = "default",
): MeshData[] {
  if (boundaries.length === 0) return [];
  const origin = tileOrigin(tile);
  const groups = new Map<string, Group>();
  const ordered = boundaries.length > 64
    ? boundaries.slice().sort((a, b) => a.adminLevel - b.adminLevel)
    : boundaries;
  let vertices = 0;
  const center: Ecef[] = [];
  const altitudeLift = Math.max(liftBaseMeters, Math.min(2500, metersPerPixelValue * 1.4));
  for (const border of ordered) {
    if (border.maritime || !boundaryVisible(border.adminLevel, zoom) || vertices >= VERTEX_BUDGET) continue;
    const color = boundaryColor(border.adminLevel, border.disputed, theme);
    const key = `${border.adminLevel}:${border.disputed ? 1 : 0}:${colorKey(color)}`;
    let group = groups.get(key);
    if (!group) {
      group = { color, positions: [], indices: [] };
      groups.set(key, group);
    }
    const width = boundaryWidthMeters(border.adminLevel, metersPerPixelValue);
    const tierLift = altitudeLift + (border.adminLevel === 2 ? 3 : border.adminLevel === 4 ? 1.5 : 0.5);
    for (const source of border.lines) {
      const line = decimate(source, 96);
      center.length = 0;
      for (let i = 0; i < line.length; i += 2) {
        const ll = tilePointToLonLat(tile, line[i], line[i + 1], extent);
        const point = at(tile, extent, line[i], line[i + 1], heightAt(ll.latDeg, ll.lonDeg), { x: 0, y: 0, z: 0 });
        const previous = center[center.length - 1];
        if (previous && Math.hypot(point.x - previous.x, point.y - previous.y, point.z - previous.z) < 0.8) continue;
        center.push(point);
      }
      raise(center, tierLift);
      if (center.length < 2 || vertices + center.length * 2 > VERTEX_BUDGET) continue;
      addRibbon(group, origin, center, width * 0.5, border.disputed);
      vertices += center.length * 2;
    }
  }
  return finish(origin, groups);
}

/** Hydrographic waterway ribbons (rivers, streams, canals, drains) in local ECEF. */
export function buildWaterwayMeshes(
  tile: TileCoord,
  waterways: readonly WaterwayLine[],
  extent: number,
  zoom: number,
  metersPerPixelValue: number,
  heightAt: (latDeg: number, lonDeg: number) => number,
  liftBaseMeters = 1.5,
  theme: VectorStyleTheme = "default",
): MeshData[] {
  if (waterways.length === 0) return [];
  const origin = tileOrigin(tile);
  const groups = new Map<string, Group>();
  let vertices = 0;
  const center: Ecef[] = [];
  const lift = Math.max(liftBaseMeters, Math.min(120, metersPerPixelValue * 0.45));
  for (const waterway of waterways) {
    if (!waterwayVisible(waterway.kind, zoom) || vertices >= VERTEX_BUDGET) continue;
    const color = waterwayColor(waterway.kind, waterway.intermittent, theme);
    const key = `${waterway.intermittent ? 1 : 0}:${colorKey(color)}`;
    let group = groups.get(key);
    if (!group) {
      group = { color, positions: [], indices: [] };
      groups.set(key, group);
    }
    const width = waterwayWidthMeters(waterway.kind, metersPerPixelValue);
    for (const source of waterway.lines) {
      const line = decimate(source, 64);
      center.length = 0;
      for (let i = 0; i < line.length; i += 2) {
        const ll = tilePointToLonLat(tile, line[i], line[i + 1], extent);
        const point = at(tile, extent, line[i], line[i + 1], heightAt(ll.latDeg, ll.lonDeg), { x: 0, y: 0, z: 0 });
        const previous = center[center.length - 1];
        if (previous && Math.hypot(point.x - previous.x, point.y - previous.y, point.z - previous.z) < 0.5) continue;
        center.push(point);
      }
      raise(center, lift);
      if (center.length < 2 || vertices + center.length * 2 > VERTEX_BUDGET) continue;
      addRibbon(group, origin, center, width * 0.5, waterway.intermittent);
      vertices += center.length * 2;
    }
  }
  return finish(origin, groups);
}

/** Inland lake/pond/riverbank shoreline outlines (clipped tile edges excluded). */
export function buildWaterOutlineMeshes(
  tile: TileCoord,
  waterPolygons: readonly WaterPolygon[],
  extent: number,
  zoom: number,
  metersPerPixelValue: number,
  heightAt: (latDeg: number, lonDeg: number) => number,
  liftBaseMeters = 1.2,
  theme: VectorStyleTheme = "default",
): MeshData[] {
  if (waterPolygons.length === 0 || zoom < 8) return [];
  const origin = tileOrigin(tile);
  const groups = new Map<string, Group>();
  let vertices = 0;
  const center: Ecef[] = [];
  const width = Math.max(3, 1.2 * Math.max(metersPerPixelValue, 0));
  const lift = Math.max(liftBaseMeters, Math.min(90, metersPerPixelValue * 0.35));
  for (const water of waterPolygons) {
    if (vertices >= VERTEX_BUDGET) break;
    const color = waterOutlineColor(water.intermittent, theme);
    const key = `${water.intermittent ? 1 : 0}:${colorKey(color)}`;
    let group = groups.get(key);
    if (!group) {
      group = { color, positions: [], indices: [] };
      groups.set(key, group);
    }
    for (const ring of water.rings) {
      for (const run of unclippedRingRuns(ring, extent)) {
        const line = decimate(run, 64);
        center.length = 0;
        for (let i = 0; i < line.length; i += 2) {
          const ll = tilePointToLonLat(tile, line[i], line[i + 1], extent);
          const point = at(tile, extent, line[i], line[i + 1], heightAt(ll.latDeg, ll.lonDeg), { x: 0, y: 0, z: 0 });
          const previous = center[center.length - 1];
          if (previous && Math.hypot(point.x - previous.x, point.y - previous.y, point.z - previous.z) < 0.8) continue;
          center.push(point);
        }
        raise(center, lift);
        if (center.length < 2 || vertices + center.length * 2 > VERTEX_BUDGET) continue;
        addRibbon(group, origin, center, width * 0.5, water.intermittent);
        vertices += center.length * 2;
      }
    }
  }
  return finish(origin, groups);
}

/** National park, protected area, and public-land perimeter outlines. */
export function buildParkMeshes(
  tile: TileCoord,
  parks: readonly ParkArea[],
  extent: number,
  zoom: number,
  metersPerPixelValue: number,
  heightAt: (latDeg: number, lonDeg: number) => number,
  liftBaseMeters = 2.4,
  theme: VectorStyleTheme = "default",
): MeshData[] {
  if (parks.length === 0) return [];
  const origin = tileOrigin(tile);
  const groups = new Map<string, Group>();
  let vertices = 0;
  const center: Ecef[] = [];
  const lift = Math.max(liftBaseMeters, Math.min(260, metersPerPixelValue * 0.7));
  for (const park of parks) {
    if (!parkBoundaryVisible(park.kind, zoom) || vertices >= VERTEX_BUDGET) continue;
    const color = parkBoundaryColor(park.kind, theme);
    const dashed = park.kind !== "national_park";
    const key = `${park.kind}:${colorKey(color)}`;
    let group = groups.get(key);
    if (!group) {
      group = { color, positions: [], indices: [] };
      groups.set(key, group);
    }
    const width = parkBoundaryWidthMeters(park.kind, metersPerPixelValue);
    for (const ring of park.rings) {
      for (const run of unclippedRingRuns(ring, extent)) {
        const line = decimate(run, 72);
        center.length = 0;
        for (let i = 0; i < line.length; i += 2) {
          const ll = tilePointToLonLat(tile, line[i], line[i + 1], extent);
          const point = at(tile, extent, line[i], line[i + 1], heightAt(ll.latDeg, ll.lonDeg), { x: 0, y: 0, z: 0 });
          const previous = center[center.length - 1];
          if (previous && Math.hypot(point.x - previous.x, point.y - previous.y, point.z - previous.z) < 1.2) continue;
          center.push(point);
        }
        raise(center, lift);
        if (center.length < 2 || vertices + center.length * 2 > VERTEX_BUDGET) continue;
        addRibbon(group, origin, center, width * 0.5, dashed);
        vertices += center.length * 2;
      }
    }
  }
  return finish(origin, groups);
}

/** Airport runway and taxiway ribbons. */
export function buildAerowayMeshes(
  tile: TileCoord,
  aeroways: readonly AerowayLine[],
  extent: number,
  zoom: number,
  metersPerPixelValue: number,
  heightAt: (latDeg: number, lonDeg: number) => number,
  liftBaseMeters = 1.8,
): MeshData[] {
  if (aeroways.length === 0 || zoom < 11) return [];
  const origin = tileOrigin(tile);
  const groups = new Map<string, Group>();
  let vertices = 0;
  const center: Ecef[] = [];
  for (const aero of aeroways) {
    if (vertices >= VERTEX_BUDGET) break;
    const color = aerowayColor(aero.kind);
    const key = `${aero.kind}:${colorKey(color)}`;
    let group = groups.get(key);
    if (!group) {
      group = { color, positions: [], indices: [] };
      groups.set(key, group);
    }
    const width = aerowayWidthMeters(aero.kind, metersPerPixelValue);
    for (const source of aero.lines) {
      const line = decimate(source, 48);
      center.length = 0;
      for (let i = 0; i < line.length; i += 2) {
        const ll = tilePointToLonLat(tile, line[i], line[i + 1], extent);
        const point = at(tile, extent, line[i], line[i + 1], heightAt(ll.latDeg, ll.lonDeg), { x: 0, y: 0, z: 0 });
        const previous = center[center.length - 1];
        if (previous && Math.hypot(point.x - previous.x, point.y - previous.y, point.z - previous.z) < 0.5) continue;
        center.push(point);
      }
      raise(center, liftBaseMeters);
      if (center.length < 2 || vertices + center.length * 2 > VERTEX_BUDGET) continue;
      addRibbon(group, origin, center, width * 0.5, false);
      vertices += center.length * 2;
    }
  }
  return finish(origin, groups);
}

/** Iso-elevation contour ribbons draped directly onto the tile's terrain height field. */
export function buildContourMeshes(
  tile: TileCoord,
  contours: readonly ContourLine[],
  extent: number,
  metersPerPixelValue: number,
  heightAt: (latDeg: number, lonDeg: number) => number,
  liftBaseMeters = 1.6,
  theme: VectorStyleTheme = "default",
): MeshData[] {
  if (contours.length === 0) return [];
  const origin = tileOrigin(tile);
  const groups = new Map<string, Group>();
  let vertices = 0;
  const center: Ecef[] = [];
  const lift = Math.max(liftBaseMeters, Math.min(80, metersPerPixelValue * 0.35));
  for (const contour of contours) {
    if (vertices >= VERTEX_BUDGET) break;
    const color = contourColor(contour.index, theme);
    const key = `${contour.index ? 1 : 0}:${colorKey(color)}`;
    let group = groups.get(key);
    if (!group) {
      group = { color, positions: [], indices: [] };
      groups.set(key, group);
    }
    const width = contourWidthMeters(contour.index, metersPerPixelValue);
    const line = decimate(contour.points, 96);
    center.length = 0;
    for (let i = 0; i < line.length; i += 2) {
      const ll = tilePointToLonLat(tile, line[i], line[i + 1], extent);
      const point = at(tile, extent, line[i], line[i + 1], heightAt(ll.latDeg, ll.lonDeg), { x: 0, y: 0, z: 0 });
      const previous = center[center.length - 1];
      if (previous && Math.hypot(point.x - previous.x, point.y - previous.y, point.z - previous.z) < 0.6) continue;
      center.push(point);
    }
    raise(center, lift + (contour.index ? 0.5 : 0));
    if (center.length < 2 || vertices + center.length * 2 > VERTEX_BUDGET) continue;
    addRibbon(group, origin, center, width * 0.5, false);
    vertices += center.length * 2;
  }
  return finish(origin, groups);
}

/** BLM Public Land Survey System (PLSS) Township/Range cadastral lines in local ECEF. */
export function buildPlssMeshes(
  tile: TileCoord,
  lines: readonly Int16Array[],
  extent: number,
  metersPerPixelValue: number,
  heightAt: (latDeg: number, lonDeg: number) => number,
  liftBaseMeters = 2.8,
  theme: VectorStyleTheme = "default",
): MeshData[] {
  if (lines.length === 0) return [];
  const origin = tileOrigin(tile);
  const groups = new Map<string, Group>();
  const color = plssColor(theme);
  const group: Group = { color, positions: [], indices: [] };
  groups.set(colorKey(color), group);
  const width = plssWidthMeters(metersPerPixelValue);
  const lift = Math.max(liftBaseMeters, Math.min(200, metersPerPixelValue * 0.65));
  let vertices = 0;
  const center: Ecef[] = [];
  for (const source of lines) {
    if (vertices >= VERTEX_BUDGET) break;
    const line = decimate(source, 64);
    center.length = 0;
    for (let i = 0; i < line.length; i += 2) {
      const ll = tilePointToLonLat(tile, line[i], line[i + 1], extent);
      const point = at(tile, extent, line[i], line[i + 1], heightAt(ll.latDeg, ll.lonDeg), { x: 0, y: 0, z: 0 });
      const previous = center[center.length - 1];
      if (previous && Math.hypot(point.x - previous.x, point.y - previous.y, point.z - previous.z) < 1) continue;
      center.push(point);
    }
    raise(center, lift);
    if (center.length < 2 || vertices + center.length * 2 > VERTEX_BUDGET) continue;
    addRibbon(group, origin, center, width * 0.5, false);
    vertices += center.length * 2;
  }
  return finish(origin, groups);
}

function shade(height: number): [number, number, number, number] {
  const t = Math.round(Math.min(1, height / 120) * 5) / 5;
  return [0.58 + 0.24 * t, 0.6 + 0.2 * t, 0.64 + 0.16 * t, 1];
}

/** Extruded footprints. Each corner sits on the sampled ground; the roof is that height along the normal. */
export function buildBuildingMeshes(
  tile: TileCoord,
  footprints: readonly BuildingFootprint[],
  extent: number,
  heightAt: (latDeg: number, lonDeg: number) => number,
): MeshData[] {
  const origin = tileOrigin(tile);
  const groups = new Map<string, Group>();
  let vertices = 0;
  for (const footprint of footprints) {
    if (vertices >= VERTEX_BUDGET) break;
    const poly = triangulateFootprint(footprint.outer, footprint.holes);
    if (!poly) continue;
    const color = shade(footprint.height - footprint.minHeight);
    const key = colorKey(color);
    let group = groups.get(key);
    if (!group) {
      group = { color, positions: [], indices: [] };
      groups.set(key, group);
    }
    const count = poly.x.length;
    if (vertices + count * 2 > VERTEX_BUDGET) continue;
    const base = group.positions.length / 3;
    for (let i = 0; i < count; i++) {
      const ll = tilePointToLonLat(tile, poly.x[i], poly.y[i], extent);
      const ground = heightAt(ll.latDeg, ll.lonDeg);
      const low = at(tile, extent, poly.x[i], poly.y[i], ground + footprint.minHeight, scratch);
      group.positions.push(low.x - origin.x, low.y - origin.y, low.z - origin.z);
      const high = at(tile, extent, poly.x[i], poly.y[i], ground + footprint.height, scratch);
      group.positions.push(high.x - origin.x, high.y - origin.y, high.z - origin.z);
    }
    for (let i = 0; i < poly.triangles.length; i += 3) {
      group.indices.push(base + poly.triangles[i] * 2 + 1, base + poly.triangles[i + 1] * 2 + 1, base + poly.triangles[i + 2] * 2 + 1);
    }
    for (let i = 0; i < count; i++) {
      const j = (i + 1) % count;
      const a = base + i * 2;
      const b = base + j * 2;
      group.indices.push(a, b, b + 1, a, b + 1, a + 1);
    }
    vertices += count * 2;
  }
  return finish(origin, groups);
}

/**
 * Four camera-facing corners, written into `out` at `offset` as twelve floats.
 * Positions are offsets from `origin`. No allocations.
 */
export function writeBillboardQuad(
  anchor: Ecef,
  origin: Ecef,
  eye: Ecef,
  cameraUp: Ecef,
  halfW: number,
  halfH: number,
  lift: number,
  shiftUp: number,
  out: Float32Array,
  offset: number,
): void {
  let fx = eye.x - anchor.x;
  let fy = eye.y - anchor.y;
  let fz = eye.z - anchor.z;
  const fl = Math.hypot(fx, fy, fz) || 1;
  fx /= fl;
  fy /= fl;
  fz /= fl;
  let rx = cameraUp.y * fz - cameraUp.z * fy;
  let ry = cameraUp.z * fx - cameraUp.x * fz;
  let rz = cameraUp.x * fy - cameraUp.y * fx;
  let rl = Math.hypot(rx, ry, rz);
  if (rl < 1e-5) {
    rx = -anchor.y;
    ry = anchor.x;
    rz = 0;
    rl = Math.hypot(rx, ry, rz) || 1;
  }
  rx /= rl;
  ry /= rl;
  rz /= rl;
  let ux = fy * rz - fz * ry;
  let uy = fz * rx - fx * rz;
  let uz = fx * ry - fy * rx;
  const ul = Math.hypot(ux, uy, uz) || 1;
  ux /= ul;
  uy /= ul;
  uz /= ul;
  const ox = anchor.x - origin.x + fx * lift + ux * shiftUp;
  const oy = anchor.y - origin.y + fy * lift + uy * shiftUp;
  const oz = anchor.z - origin.z + fz * lift + uz * shiftUp;
  out[offset] = ox - rx * halfW - ux * halfH;
  out[offset + 1] = oy - ry * halfW - uy * halfH;
  out[offset + 2] = oz - rz * halfW - uz * halfH;
  out[offset + 3] = ox + rx * halfW - ux * halfH;
  out[offset + 4] = oy + ry * halfW - uy * halfH;
  out[offset + 5] = oz + rz * halfW - uz * halfH;
  out[offset + 6] = ox + rx * halfW + ux * halfH;
  out[offset + 7] = oy + ry * halfW + uy * halfH;
  out[offset + 8] = oz + rz * halfW + uz * halfH;
  out[offset + 9] = ox - rx * halfW + ux * halfH;
  out[offset + 10] = oy - ry * halfW + uy * halfH;
  out[offset + 11] = oz - rz * halfW + uz * halfH;
}

export function roadKindOrder(kind: RoadKind): number {
  return ROAD_KINDS.indexOf(kind);
}
