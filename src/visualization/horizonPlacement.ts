import { ecefToGeodetic, WGS84_A, WGS84_B } from "../camera/cameraMath.js";

/** Letter height as seen from the camera. Large enough to read against the sky at any altitude. */
export const HORIZON_COMPASS_ANGULAR_SIZE = (2.6 * Math.PI) / 180;
/** How far above the geometric horizon the baseline of each letter sits. */
export const HORIZON_COMPASS_LIFT = (1.4 * Math.PI) / 180;
/** Viewing elevation above a pole's tangent plane at which N or S finishes settling onto the pole. */
const POLE_LOCK_ELEVATION_RAD = (12 * Math.PI) / 180;
const POLE_LOCK_SIN = Math.sin(POLE_LOCK_ELEVATION_RAD);
/** Slight pull toward the camera once locked on a pole, keeping the billboard clear of the surface. */
const POLE_DEPTH_BIAS = 0.05;

export interface HorizonVec3 { x: number; y: number; z: number }

export interface HorizonLetterPlacement {
  id: "N" | "E" | "S" | "W";
  position: HorizonVec3;
  /** Edge length in metres. At `angularSize` it covers the same angle from the camera. */
  sizeMeters: number;
}

const CARDINALS = [
  { id: "N", east: 0, north: 1 },
  { id: "E", east: 1, north: 0 },
  { id: "S", east: 0, north: -1 },
  { id: "W", east: -1, north: 0 },
] as const;

function add(a: HorizonVec3, b: HorizonVec3): HorizonVec3 {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

function sub(a: HorizonVec3, b: HorizonVec3): HorizonVec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

function scale(a: HorizonVec3, factor: number): HorizonVec3 {
  return { x: a.x * factor, y: a.y * factor, z: a.z * factor };
}

function dot(a: HorizonVec3, b: HorizonVec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

function length(a: HorizonVec3): number {
  return Math.hypot(a.x, a.y, a.z);
}

function normalize(a: HorizonVec3): HorizonVec3 | null {
  const span = length(a);
  if (!(span > 0) || !Number.isFinite(span)) return null;
  return scale(a, 1 / span);
}

function cross(a: HorizonVec3, b: HorizonVec3): HorizonVec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

function projectOntoPlane(vector: HorizonVec3, normal: HorizonVec3): HorizonVec3 | null {
  const projected = sub(vector, scale(normal, dot(vector, normal)));
  if (length(projected) < 1e-4) return null;
  return normalize(projected);
}

/**
 * N, E, S and W just above the earth's horizon, as seen from the camera.
 * When the north or south pole is above the geometric horizon, N or S locks
 * onto that pole instead of continuing past it onto the far limb.
 * Letters grow with distance so each one keeps the same size on screen.
 * Returns null when the camera position cannot define a horizon.
 */
export function horizonCompassPlacements(
  camera: HorizonVec3,
  options?: { radiusMeters?: number; liftRadians?: number; angularSizeRadians?: number; maxDistanceMeters?: number },
): HorizonLetterPlacement[] | null {
  const equatorialRadius = options?.radiusMeters ?? WGS84_A;
  const polarRadius = options?.radiusMeters ?? WGS84_B;
  const lift = options?.liftRadians ?? HORIZON_COMPASS_LIFT;
  const angular = options?.angularSizeRadians ?? HORIZON_COMPASS_ANGULAR_SIZE;
  const distance = length(camera);
  if (
    !(distance > 1)
    || !(equatorialRadius > 1)
    || !(polarRadius > 1)
    || !Number.isFinite(distance)
    || !Number.isFinite(equatorialRadius)
    || !Number.isFinite(polarRadius)
  ) return null;
  const up = normalize(camera);
  if (!up) return null;

  const geo = ecefToGeodetic(camera.x, camera.y, camera.z);
  const sinLat = Math.sin(geo.latRad);
  const cosLat = Math.cos(geo.latRad);
  const sinLon = Math.sin(geo.lonRad);
  const cosLon = Math.cos(geo.lonRad);
  let north = projectOntoPlane({ x: -sinLat * cosLon, y: -sinLat * sinLon, z: cosLat }, up);
  let east = projectOntoPlane({ x: -sinLon, y: cosLon, z: 0 }, up);
  if (!north || !east) {
    const axis = Math.abs(up.z) > 0.9 ? { x: 0, y: 1, z: 0 } : { x: 0, y: 0, z: 1 };
    east = normalize(cross(axis, up));
    north = east ? normalize(cross(up, east)) : null;
  }
  if (!north || !east) return null;

  // Map the oblate spheroid onto an equatorial sphere so tangents stay exact.
  const zScale = equatorialRadius / polarRadius;
  const scaledCamera = { x: camera.x, y: camera.y, z: camera.z * zScale };
  const scaledDistance = length(scaledCamera);
  const scaledUp = normalize(scaledCamera);
  if (!scaledUp) return null;

  const outside = scaledDistance > equatorialRadius + 1;
  const cosAlpha = outside ? Math.min(1, equatorialRadius / scaledDistance) : 0;
  const sinAlpha = Math.sqrt(Math.max(0, 1 - cosAlpha * cosAlpha));
  const fallbackSlant = Math.max(5_000, equatorialRadius * 0.01);
  // The bearing still meets the geometric horizon (or visible pole); only the drawing
  // distance changes, keeping the letters inside a host camera's far clip at altitude.
  const maxDistance = Math.max(1, options?.maxDistanceMeters ?? Infinity);

  return CARDINALS.map(({ id, east: eastShare, north: northShare }) => {
    // A pole at (0, 0, ±polarRadius) has tangent plane z = ±polarRadius, so it is
    // visible above the geometric horizon iff the camera lies beyond that plane.
    if (outside && northShare !== 0 && camera.z * northShare > polarRadius) {
      const pole = { x: 0, y: 0, z: northShare * polarRadius };
      const poleNormal = { x: 0, y: 0, z: northShare };
      const toPole = sub(pole, camera);
      const poleDistance = length(toPole);
      const poleDir = normalize(toPole);
      if (poleDir && poleDistance > 0) {
        const sinGamma = Math.min(1, Math.max(0, (camera.z * northShare - polarRadius) / poleDistance));
        const cosGamma = Math.sqrt(Math.max(0, 1 - sinGamma * sinGamma));
        const t = Math.min(1, sinGamma / POLE_LOCK_SIN);
        const limbWeight = 1 - t * t * (3 - 2 * t);
        const liftAngle = limbWeight * lift;
        const sky = limbWeight > 0
          ? normalize(add(poleNormal, scale(poleDir, sinGamma))) ?? poleNormal
          : poleNormal;
        const direction = limbWeight > 0
          ? normalize(add(scale(poleDir, Math.cos(liftAngle)), scale(sky, Math.sin(liftAngle)))) ?? poleDir
          : poleDir;
        const liftSky = limbWeight > 0
          ? add(scale(sky, Math.cos(liftAngle)), scale(poleDir, -Math.sin(liftAngle)))
          : poleNormal;
        const requiredHalfAngular = (0.5 + (Math.SQRT1_2 - 0.5) * (1 - limbWeight)) * angular;
        const liftClearanceAngular = limbWeight * Math.max(0, lift + angular * 0.5);
        const deficit = Math.max(0, requiredHalfAngular - liftClearanceAngular);
        const planeClearFactor = deficit > 0 ? sinGamma / (sinGamma + deficit * cosGamma) : 1;
        const depthBiasFactor = 1 - POLE_DEPTH_BIAS * (1 - limbWeight);
        const poleSlant = Math.max(1, poleDistance * Math.min(planeClearFactor, depthBiasFactor));
        const slant = Math.min(poleSlant, maxDistance);
        const sizeMeters = Math.max(1, slant * angular);
        const position = limbWeight > 0
          ? add(add(camera, scale(direction, slant)), scale(liftSky, limbWeight * sizeMeters * 0.5))
          : add(camera, scale(direction, slant));
        return { id, position, sizeMeters };
      }
    }

    const horizontal = normalize(add(scale(east, eastShare), scale(north, northShare))) ?? north;
    let direction = horizontal;
    let horizonSlant = fallbackSlant;
    if (outside) {
      const scaledHorizontal = { x: horizontal.x, y: horizontal.y, z: horizontal.z * zScale };
      const scaledDir = projectOntoPlane(scaledHorizontal, scaledUp) ?? horizontal;
      const scaledTangent = add(
        scale(scaledUp, equatorialRadius * cosAlpha),
        scale(scaledDir, equatorialRadius * sinAlpha),
      );
      const tangent = { x: scaledTangent.x, y: scaledTangent.y, z: scaledTangent.z / zScale };
      const toTangent = sub(tangent, camera);
      const tangentDistance = length(toTangent);
      const horizonDir = normalize(toTangent);
      if (horizonDir && tangentDistance > 0) {
        horizonSlant = Math.max(1, tangentDistance);
        const sky = normalize(sub(up, scale(horizonDir, dot(up, horizonDir)))) ?? up;
        direction = normalize(add(scale(horizonDir, Math.cos(lift)), scale(sky, Math.sin(lift)))) ?? horizonDir;
      }
    } else {
      direction = normalize(add(scale(horizontal, Math.cos(lift)), scale(up, Math.sin(lift)))) ?? horizontal;
    }
    const slant = Math.min(horizonSlant, maxDistance);
    const sizeMeters = Math.max(1, slant * angular);
    const sky = normalize(sub(up, scale(direction, dot(up, direction)))) ?? up;
    const position = add(add(camera, scale(direction, slant)), scale(sky, sizeMeters * 0.5));
    return { id, position, sizeMeters };
  });
}
