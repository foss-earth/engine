import { isBelowHorizon } from "../terrain/imagery/imageryGeometry.js";

export const WEB_MERCATOR_CIRCUMFERENCE = 2 * Math.PI * 6_378_137;
export const MAX_MERCATOR_LAT = 85.05112878;

export interface Ecef {
  x: number;
  y: number;
  z: number;
}

export interface TileCoord {
  z: number;
  x: number;
  y: number;
  /** Cached `z/x/y`. Filled once so a steady frame does not build the string again. */
  key?: string;
}

/** Camera view used to choose vector tiles and to size screen-space marks. */
export interface VectorView {
  latDeg: number;
  lonDeg: number;
  headingDeg: number;
  /** Degrees above the horizon. 90 looks straight down. */
  pitchDeg: number;
  /** Metres from the camera to the ground it is orbiting. */
  distanceMeters: number;
  fovRad: number;
  /** Active world viewport width in CSS pixels. */
  viewportWidthPx: number;
  /** Active world viewport height in CSS pixels. */
  viewportHeightPx: number;
  /** Optional Panini horizontal widening factor (>= 1) when Panini projection is active. */
  paniniHorizontalScale?: number;
}

export interface TileSelectLimits {
  minZoom: number;
  maxZoom: number;
  maxTiles: number;
}

export function tileKey(tile: TileCoord): string {
  if (tile.key) return tile.key;
  tile.key = `${tile.z}/${tile.x}/${tile.y}`;
  return tile.key;
}

export function wrapTileX(x: number, zoom: number): number {
  const span = 2 ** zoom;
  return ((x % span) + span) % span;
}

export function lonLatToTile(lonDeg: number, latDeg: number, zoom: number): { x: number; y: number } {
  const span = 2 ** zoom;
  const lat = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, latDeg)) * Math.PI / 180;
  let x = Math.floor(((lonDeg + 180) / 360) * span);
  const y = Math.floor((1 - Math.log(Math.tan(lat) + 1 / Math.cos(lat)) / Math.PI) / 2 * span);
  if (x < 0) x = 0;
  if (x >= span) x = span - 1;
  return { x, y: Math.max(0, Math.min(span - 1, y)) };
}

/** `x` and `y` are in tile units (`extent`), so 0,0 is the northwest corner. */
export function tilePointToLonLat(tile: TileCoord, x: number, y: number, extent: number): { lonDeg: number; latDeg: number } {
  const span = 2 ** tile.z;
  const gx = (tile.x + x / extent) / span;
  const gy = (tile.y + y / extent) / span;
  const lonDeg = gx * 360 - 180;
  const latDeg = Math.atan(Math.sinh(Math.PI * (1 - 2 * gy))) * (180 / Math.PI);
  return { lonDeg, latDeg };
}

export function tileBounds(tile: TileCoord): { west: number; south: number; east: number; north: number } {
  const northwest = tilePointToLonLat(tile, 0, 0, 1);
  const southeast = tilePointToLonLat(tile, 1, 1, 1);
  return { west: northwest.lonDeg, north: northwest.latDeg, east: southeast.lonDeg, south: southeast.latDeg };
}

export function metersPerPixel(view: VectorView): number {
  const half = Math.tan(Math.max(0.05, view.fovRad) * 0.5);
  return (2 * Math.max(1, view.distanceMeters) * half) / Math.max(1, view.viewportHeightPx);
}

/** Web-mercator zoom at which one screen pixel matches one 256 px tile pixel over the view center. */
export function idealZoom(view: VectorView): number {
  const cos = Math.cos(Math.min(Math.abs(view.latDeg), 85) * Math.PI / 180);
  const zoom = Math.log2((WEB_MERCATOR_CIRCUMFERENCE * Math.max(0.02, cos)) / (metersPerPixel(view) * 256));
  return Number.isFinite(zoom) ? zoom : 0;
}

/** Hold the fetched zoom until the ideal zoom has moved most of a level. */
export function latchedZoom(ideal: number, previous: number, minZoom: number, maxZoom: number): number {
  let zoom = Math.round(Number.isFinite(ideal) ? ideal : minZoom);
  if (previous >= 0 && Math.abs(ideal - previous) < 0.65) zoom = previous;
  if (zoom < minZoom) zoom = minZoom;
  if (zoom > maxZoom) zoom = maxZoom;
  return zoom;
}

/**
 * Analytical globe visibility test: rejects points on the far hemisphere and
 * below the conservative WGS84 ellipsoid horizon.
 */
export function facesCamera(point: Ecef, eye: Ecef): boolean {
  const facing = point.x * (eye.x - point.x) + point.y * (eye.y - point.y) + point.z * (eye.z - point.z) > 0;
  if (!facing) return false;
  return !isBelowHorizon(eye, point);
}

const EDGE_PAD = 0.28;

interface Frame {
  eyeX: number;
  eyeY: number;
  eyeZ: number;
  lookX: number;
  lookY: number;
  lookZ: number;
  rightX: number;
  rightY: number;
  rightZ: number;
  upX: number;
  upY: number;
  upZ: number;
  tanHalf: number;
  aspect: number;
}

function cameraFrame(view: VectorView): Frame {
  const lat = Math.max(-89.9, Math.min(89.9, view.latDeg)) * Math.PI / 180;
  const lon = view.lonDeg * Math.PI / 180;
  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  const sinLon = Math.sin(lon);
  const cosLon = Math.cos(lon);
  const eastX = -sinLon;
  const eastY = cosLon;
  const northX = -sinLat * cosLon;
  const northY = -sinLat * sinLon;
  const northZ = cosLat;
  const upX = cosLat * cosLon;
  const upY = cosLat * sinLon;
  const upZ = sinLat;
  const heading = (Number.isFinite(view.headingDeg) ? view.headingDeg : 0) * Math.PI / 180;
  const pitch = (Number.isFinite(view.pitchDeg) ? Math.max(0, Math.min(90, view.pitchDeg)) : 90) * Math.PI / 180;
  const cosH = Math.cos(heading);
  const sinH = Math.sin(heading);
  const cosP = Math.cos(pitch);
  const sinP = Math.sin(pitch);
  const lookX = (northX * cosH + eastX * sinH) * cosP - upX * sinP;
  const lookY = (northY * cosH + eastY * sinH) * cosP - upY * sinP;
  const lookZ = (northZ * cosH) * cosP - upZ * sinP;
  const rightX = eastX * cosH - northX * sinH;
  const rightY = eastY * cosH - northY * sinH;
  const rightZ = -northZ * sinH;
  const screenX = rightY * lookZ - rightZ * lookY;
  const screenY = rightZ * lookX - rightX * lookZ;
  const screenZ = rightX * lookY - rightY * lookX;
  const screenL = Math.hypot(screenX, screenY, screenZ) || 1;
  const target = groundPoint(view.latDeg, view.lonDeg);
  const distance = Math.max(1, view.distanceMeters);
  const paniniScale = view.paniniHorizontalScale && Number.isFinite(view.paniniHorizontalScale)
    ? Math.max(1, Math.min(2.2, view.paniniHorizontalScale))
    : 1;
  return {
    eyeX: target.x - lookX * distance,
    eyeY: target.y - lookY * distance,
    eyeZ: target.z - lookZ * distance,
    lookX, lookY, lookZ,
    rightX, rightY, rightZ,
    upX: screenX / screenL,
    upY: screenY / screenL,
    upZ: screenZ / screenL,
    tanHalf: Math.tan(Math.max(0.05, view.fovRad) * 0.5),
    aspect: Math.max(0.2, (view.viewportWidthPx / Math.max(1, view.viewportHeightPx)) * paniniScale),
  };
}

function groundPoint(latDeg: number, lonDeg: number): Ecef {
  const lat = Math.max(-89.9, Math.min(89.9, latDeg)) * Math.PI / 180;
  const lon = lonDeg * Math.PI / 180;
  const cosLat = Math.cos(lat);
  const radius = 6_378_137;
  return { x: radius * cosLat * Math.cos(lon), y: radius * cosLat * Math.sin(lon), z: radius * Math.sin(lat) };
}

/** Eye and screen-up for `view`, in ECEF. */
export function viewEye(view: VectorView, eye: Ecef, up: Ecef): void {
  const frame = cameraFrame(view);
  eye.x = frame.eyeX;
  eye.y = frame.eyeY;
  eye.z = frame.eyeZ;
  up.x = frame.upX;
  up.y = frame.upY;
  up.z = frame.upZ;
}

function rayGround(frame: Frame, ndcX: number, ndcY: number): { latDeg: number; lonDeg: number; distance: number } | null {
  let dx = frame.lookX + frame.rightX * ndcX * frame.tanHalf * frame.aspect + frame.upX * ndcY * frame.tanHalf;
  let dy = frame.lookY + frame.rightY * ndcX * frame.tanHalf * frame.aspect + frame.upY * ndcY * frame.tanHalf;
  let dz = frame.lookZ + frame.rightZ * ndcX * frame.tanHalf * frame.aspect + frame.upZ * ndcY * frame.tanHalf;
  const length = Math.hypot(dx, dy, dz) || 1;
  dx /= length;
  dy /= length;
  dz /= length;
  const ex = frame.eyeX;
  const ey = frame.eyeY;
  const ez = frame.eyeZ;
  const b = ex * dx + ey * dy + ez * dz;
  const c = ex * ex + ey * ey + ez * ez - 6_378_137 * 6_378_137;
  const disc = b * b - c;
  if (disc <= 0) return null;
  const root = Math.sqrt(disc);
  const near = -b - root;
  const far = -b + root;
  const t = near > 1 ? near : far > 1 ? far : 0;
  if (!(t > 1)) return null;
  return { ...ecefToLonLat(ex + dx * t, ey + dy * t, ez + dz * t), distance: t };
}

function ecefToLonLat(x: number, y: number, z: number): { latDeg: number; lonDeg: number } {
  return { lonDeg: Math.atan2(y, x) * 180 / Math.PI, latDeg: Math.atan2(z, Math.hypot(x, y)) * 180 / Math.PI };
}

function sees(frame: Frame, latDeg: number, lonDeg: number, margin: number): boolean {
  const point = groundPoint(latDeg, lonDeg);
  const eye: Ecef = { x: frame.eyeX, y: frame.eyeY, z: frame.eyeZ };
  if (!facesCamera(point, eye)) return false;
  const dx = point.x - frame.eyeX;
  const dy = point.y - frame.eyeY;
  const dz = point.z - frame.eyeZ;
  const depth = dx * frame.lookX + dy * frame.lookY + dz * frame.lookZ;
  if (depth < 1) return false;
  const across = dx * frame.rightX + dy * frame.rightY + dz * frame.rightZ;
  const rise = dx * frame.upX + dy * frame.upY + dz * frame.upZ;
  const ndcX = across / (depth * frame.tanHalf * frame.aspect);
  const ndcY = rise / (depth * frame.tanHalf);
  return Math.abs(ndcX) <= margin && Math.abs(ndcY) <= margin;
}

interface Picked { tile: TileCoord; distance: number }

function addCovered(found: Map<string, Picked>, latDeg: number, lonDeg: number, zoom: number, distance: number, pad = EDGE_PAD): void {
  if (Math.abs(latDeg) > MAX_MERCATOR_LAT + 0.5) return;
  const span = 2 ** zoom;
  const lat = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, latDeg)) * Math.PI / 180;
  const fx = ((lonDeg + 180) / 360) * span;
  const fy = (1 - Math.log(Math.tan(lat) + 1 / Math.cos(lat)) / Math.PI) / 2 * span;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const fracX = fx - x0;
  const fracY = fy - y0;
  const shifts: Array<[number, number]> = [[0, 0]];
  if (pad > 0) {
    if (fracX < pad) shifts.push([-1, 0]);
    if (fracX > 1 - pad) shifts.push([1, 0]);
    if (fracY < pad) shifts.push([0, -1]);
    if (fracY > 1 - pad) shifts.push([0, 1]);
  }
  for (const [dx, dy] of shifts) {
    const y = y0 + dy;
    if (y < 0 || y >= span) continue;
    const x = wrapTileX(x0 + dx, zoom);
    const key = `${zoom}/${x}/${y}`;
    const existing = found.get(key);
    if (existing && existing.distance <= distance) continue;
    found.set(key, { tile: { z: zoom, x, y, key }, distance });
  }
}

/** Choose a zoom level appropriate for a ray hit at `distance` metres from the camera. */
function distanceZoom(view: VectorView, hitLatDeg: number, distance: number, maxLevel: number, minLevel: number): number {
  const half = Math.tan(Math.max(0.05, view.fovRad) * 0.5);
  const mpp = (2 * Math.max(1, distance) * half) / Math.max(1, view.viewportHeightPx);
  const cos = Math.cos(Math.min(Math.abs(hitLatDeg), 85) * Math.PI / 180);
  const z = Math.round(Math.log2((WEB_MERCATOR_CIRCUMFERENCE * Math.max(0.02, cos)) / (mpp * 256)));
  if (!Number.isFinite(z)) return minLevel;
  return Math.max(minLevel, Math.min(maxLevel, z));
}

/**
 * Multi-zoom oblique frustum vector tile selection.
 *
 * - Keeps the camera-center tile at `level` first (near camera stays crisp).
 * - Under oblique flight-like pitch (`pitchDeg < 60`), distant rays toward the
 *   horizon automatically step down to coarser zoom levels instead of dropping
 *   everything past `tileMeters * 8`, giving regional cities and country/state
 *   borders all the way to the horizon within the same bounded tile budget.
 * - `retain` keeps recently displayed tiles until they leave the frustum to
 *   prevent boundary thrash during small pitch/heading moves.
 */
export function selectVectorTiles(view: VectorView, zoom: number, limits: TileSelectLimits, retain?: readonly TileCoord[]): TileCoord[] {
  let level = Math.round(zoom);
  if (level < limits.minZoom) level = limits.minZoom;
  if (level > limits.maxZoom) level = limits.maxZoom;
  const frame = cameraFrame(view);
  const found = new Map<string, Picked>();
  addCovered(found, view.latDeg, view.lonDeg, level, 0);
  const span = 2 ** level;
  const lat = Math.min(Math.abs(view.latDeg), 85) * Math.PI / 180;
  const tileMeters = (WEB_MERCATOR_CIRCUMFERENCE * Math.max(0.02, Math.cos(lat))) / span;
  const heading = (Number.isFinite(view.headingDeg) ? view.headingDeg : 0) * Math.PI / 180;
  const cosLat = Math.max(0.02, Math.cos(lat));
  for (const scale of [0.55, 1.1]) {
    const step = tileMeters * scale;
    const north = Math.cos(heading) * step;
    const east = Math.sin(heading) * step;
    addCovered(
      found,
      view.latDeg + north / 111_320,
      view.lonDeg + east / (111_320 * cosLat),
      level,
      step,
    );
  }
  const oblique = view.pitchDeg < 60 && level >= limits.minZoom + 2;
  const farCutoff = oblique ? Math.max(tileMeters * 64, view.distanceMeters * 40) : tileMeters * 8;
  const minFarZoom = Math.max(limits.minZoom, level - 5);
  const ndcRows = oblique ? [-0.9, -0.55, -0.2, 0.1, 0.35, 0.55, 0.72, 0.88] : [-0.9, -0.45, 0, 0.45, 0.9];
  for (let r = 0; r < ndcRows.length; r++) {
    const ndcY = ndcRows[r];
    for (let col = 0; col < 7; col++) {
      const ndcX = -0.9 + (1.8 * col) / 6;
      const hit = rayGround(frame, ndcX, ndcY);
      if (!hit || hit.distance > farCutoff) continue;
      let sampleZoom = level;
      if (oblique && hit.distance > view.distanceMeters * 1.8) {
        sampleZoom = Math.min(level - 1, distanceZoom(view, hit.latDeg, hit.distance, level, minFarZoom));
      }
      addCovered(found, hit.latDeg, hit.lonDeg, sampleZoom, hit.distance, sampleZoom === level ? EDGE_PAD : 0);
    }
  }
  if (retain) {
    for (const tile of retain) {
      if (tile.z < minFarZoom || tile.z > level || found.has(tile.key ?? tileKey(tile))) continue;
      const center = tilePointToLonLat(tile, 0.5, 0.5, 1);
      if (!sees(frame, center.latDeg, center.lonDeg, 1.35)) continue;
      const point = groundPoint(center.latDeg, center.lonDeg);
      const distance = Math.hypot(point.x - frame.eyeX, point.y - frame.eyeY, point.z - frame.eyeZ);
      const key = tileKey(tile);
      found.set(key, { tile: { z: tile.z, x: tile.x, y: tile.y, key }, distance });
    }
  }
  // Keep near high-z tiles ahead of coarse horizon tiles when trimming to maxTiles.
  const ranked = [...found.values()].sort((a, b) => a.distance - b.distance || b.tile.z - a.tile.z || a.tile.x - b.tile.x || a.tile.y - b.tile.y);
  return (ranked.length > limits.maxTiles ? ranked.slice(0, limits.maxTiles) : ranked).map(item => item.tile);
}
