/**
 * Pure, browser-independent surface representation policy for Earth views.
 *
 * ZERO Babylon, React, or DOM imports: safe to load before the map engine so
 * early previews and the live Babylon globe share the exact same rules.
 */

import {
  DEG_TO_RAD,
  RAD_TO_DEG,
  WGS84_A,
  ecefToGeodetic,
  geodeticToEcef,
  normalizeHeadingDeg,
  type EcefCoord,
} from "../camera/cameraMath.js";

// ─── Policy Defaults & Setting Contract ──────────────────────────────

/** Registry setting ID for minimum sphere preview eye clearance (metres). */
export const SPHERE_MIN_CLEARANCE_SETTING_ID = "map.preview.sphereMinClearanceM";
/** Default minimum eye clearance above conservative ground for sphere stand-ins (100 km). */
export const DEFAULT_SPHERE_MIN_CLEARANCE_M = 100_000;
/** Minimum allowed setting value (0 m disables only the distance cutoff). */
export const MIN_SPHERE_MIN_CLEARANCE_M = 0;
/** Maximum allowed setting value (2,000 km). */
export const MAX_SPHERE_MIN_CLEARANCE_M = 2_000_000;
/** Default maximum projected error budget for stand-ins (CSS pixels). */
export const DEFAULT_MAX_SURFACE_ERROR_PX = 4;
/** Default Safe space eye clearance above terrain (metres). */
export const DEFAULT_SAFE_SPACE_CLEARANCE_M = 15;
/** Default numerical clearance safety margin (metres). */
export const DEFAULT_NUMERICAL_CLEARANCE_TOLERANCE_M = 0.5;
/** Clearance hysteresis multiplier for re-entry from a closer view (+10%). */
export const HYSTERESIS_CLEARANCE_FACTOR = 1.1;
/** Error budget hysteresis multiplier for re-entry from a closer view (< 90%). */
export const HYSTERESIS_ERROR_FACTOR = 0.9;
/** Radius of the Babylon fallback sphere (metres). */
export const FALLBACK_SPHERE_RADIUS_M = WGS84_A;
/** Radius of the MPC early ocean preview sphere (metres). */
export const OCEAN_SPHERE_RADIUS_M = 6_371_000;
/** Conservative global land/bathymetry deviation envelope above/below WGS84 ellipsoid (metres). */
export const MAX_GLOBAL_TERRAIN_DEVIATION_M = 9_000;

// ─── Public Types ────────────────────────────────────────────────────

export type SurfaceRepresentation = "local" | "global-relief" | "sphere" | "sky";

export type SurfaceRejectionReason =
  | "not-ready"
  | "missing-bounds"
  | "invalid-pose"
  | "setting-pending"
  | "setting-invalid"
  | "below-min-clearance"
  | "error-exceeds-budget"
  | "intersects-eye-or-near-plane"
  | "physical-check-failed"
  | "hysteresis-hold";

export interface SurfaceRejection {
  candidate: Exclude<SurfaceRepresentation, "sky">;
  reason: SurfaceRejectionReason;
  detail: string;
}

export interface OrbitViewPose {
  latDeg: number;
  lonDeg: number;
  headingDeg: number;
  pitchDeg: number;
  /** Slant distance from eye to orbit target (metres). */
  zoomMeters: number;
  /** Target height above WGS84 ellipsoid (metres). Defaults to 0 when omitted/null. */
  targetHeightM?: number | null;
}

export interface GeodeticEyeEstimate {
  latDeg: number;
  lonDeg: number;
  altMeters: number;
  ecef: EcefCoord;
  targetEcef: EcefCoord;
  /** Vertical offset of the eye above the target tangent plane (metres). */
  verticalOffsetM: number;
}

export interface LocalSurfaceCandidate {
  /** True when local Google or raster surface is ready & sufficiently detailed at eye and target. */
  ready: boolean;
  /** Conservative ground height bound under the eye (metres, same datum as eyeAltM). */
  groundBoundUnderEyeM?: number | null;
  /** Optional surface height under the orbit target (metres). */
  groundUnderTargetM?: number | null;
  /** Whether geometry is current/valid (not stale revision or hidden coarse stand-in). Default true when ready. */
  current?: boolean;
  /** Optional explicit projected geometric error (CSS px). */
  projectedErrorPx?: number | null;
  /** Optional human-readable label (e.g. "Google 3D Tiles"). */
  label?: string;
}

export interface GlobalReliefCandidate {
  /** True when ellipsoid-aligned GLOBAL_TERRAIN is available. */
  available: boolean;
  /** Conservative ground height bound under the eye (metres). */
  groundBoundUnderEyeM?: number | null;
  /** Worst-case error bound (metres) over relevant cells. */
  errorBoundM?: number | null;
  /** Nearest relevant depth from eye (metres). */
  nearestDepthM?: number | null;
  /** Pre-computed projected pixel error (CSS px). Overrides errorBoundM / nearestDepthM when supplied. */
  projectedErrorPx?: number | null;
  /** Whether physical checks pass (ellipsoid alignment, eye outside volume). Default true. */
  physicalCheckPassed?: boolean;
  /** Whether bounds intersect the eye or near plane. Default false. */
  intersectsNearPlane?: boolean;
}

export interface SphereCandidate {
  /** True when a sphere preview/fallback mesh is available. */
  available: boolean;
  /** Sphere radius in metres (e.g. 6,378,137 fallback or 6,371,000 ocean preview). */
  radiusM?: number | null;
  /** Conservative ground/shell height bound under the eye (metres, same datum as eyeAltM). */
  groundBoundUnderEyeM?: number | null;
  /** Worst-case error bound (metres): terrain deviation + ellipsoid-vs-sphere + mesh approximation. */
  errorBoundM?: number | null;
  /** Nearest relevant depth from eye (metres). */
  nearestDepthM?: number | null;
  /** Pre-computed projected pixel error (CSS px). Overrides errorBoundM / nearestDepthM when supplied. */
  projectedErrorPx?: number | null;
  /** Whether the sphere shell intersects the eye or near plane. Default false. */
  intersectsNearPlane?: boolean;
}

export interface SurfacePolicyInput {
  /** Direct live eye altitude (metres). Takes precedence over orbit reconstruction when provided. */
  eyeAltM?: number | null;
  /** Live eye geodetic latitude (degrees). Used for ellipsoid-vs-sphere checks. */
  eyeLatDeg?: number | null;
  /** Intended orbit view used to reconstruct provisional eye altitude when eyeAltM is omitted. */
  orbit?: OrbitViewPose | null;
  /** Configured `map.preview.sphereMinClearanceM` (metres). Null/undefined withholds the sphere. */
  sphereMinClearanceM: number | null | undefined;
  /** Maximum projected error budget for stand-ins (CSS px). Default 4. */
  maxErrorPx?: number;
  /** Vertical focal length (CSS px). Alternative to viewportHeightPx + verticalFovRad. */
  focalLengthPx?: number | null;
  /** Viewport height (CSS px). Used with verticalFovRad when focalLengthPx is omitted. */
  viewportHeightPx?: number | null;
  /** Vertical field of view (radians). Used with viewportHeightPx when focalLengthPx is omitted. */
  verticalFovRad?: number | null;
  /** Near clipping plane distance (metres). Default 0. */
  nearPlaneM?: number;
  /** Numerical clearance tolerance (metres). Default 0.5. */
  numericalToleranceM?: number;
  /** Whether Safe space clearance is enabled. Default true. */
  safeSpaceEnabled?: boolean;
  /** Configured Safe space clearance (metres). Default 15. */
  safeSpaceClearanceM?: number;
  /** Previous decision for flicker-free hysteresis (10% clearance margin / < 90% error on re-entry). */
  previousRepresentation?: SurfaceRepresentation | null;
  /** User "Show anyway" override for this view only. Never bypasses sphere restrictions. */
  showAnyway?: boolean;
  /** Local Google or raster surface candidate. */
  local?: LocalSurfaceCandidate | null;
  /** Global ellipsoid-aligned relief candidate (GLOBAL_TERRAIN). */
  globalRelief?: GlobalReliefCandidate | null;
  /** Temporary ocean preview or fallback sphere candidate. */
  sphere?: SphereCandidate | null;
  /** True while the map engine bundle itself is still loading (for status copy). */
  engineLoading?: boolean;
}

export interface SurfacePolicyDecision {
  representation: SurfaceRepresentation;
  approximate: boolean;
  rejected: SurfaceRejection[];
  requestedData: "none" | "local-terrain" | "global-relief";
  canShowAnyway: boolean;
  showAnywayHint?: "zoom-out" | "retry";
  requiredLiftM: number;
  eyeClearanceM: number | null;
  message: string;
}

// ─── Pure Validation & Geometry Helpers ──────────────────────────────

/**
 * Validate a candidate `map.preview.sphereMinClearanceM` value in metres.
 * Returns the finite number within [0, 2,000,000], or null if invalid.
 */
export function validateSphereMinClearanceM(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value < MIN_SPHERE_MIN_CLEARANCE_M || value > MAX_SPHERE_MIN_CLEARANCE_M) return null;
  return value;
}

/**
 * Reconstruct a provisional WGS84 geodetic eye from an orbit pose using the
 * engine's camera convention: `pitchDeg = 0` looks at the horizon, `90` looks
 * straight down, `headingDeg = 0` looks north (eye south of target), and
 * `zoomMeters` is the slant distance to the target.
 */
export function estimateGeodeticEyeFromOrbit(orbit: OrbitViewPose): GeodeticEyeEstimate | null {
  if (!orbit) return null;
  const { latDeg, lonDeg, headingDeg, pitchDeg, zoomMeters } = orbit;
  if (
    !Number.isFinite(latDeg)
    || !Number.isFinite(lonDeg)
    || !Number.isFinite(headingDeg)
    || !Number.isFinite(pitchDeg)
    || !Number.isFinite(zoomMeters)
  ) {
    return null;
  }
  if (Math.abs(latDeg) > 90 || zoomMeters < 0) return null;
  const targetHeightM = orbit.targetHeightM ?? 0;
  if (!Number.isFinite(targetHeightM)) return null;

  const latRad = latDeg * DEG_TO_RAD;
  const lonRad = lonDeg * DEG_TO_RAD;
  const headingRad = normalizeHeadingDeg(headingDeg) * DEG_TO_RAD;
  const pitchRad = pitchDeg * DEG_TO_RAD;

  const sinLat = Math.sin(latRad);
  const cosLat = Math.cos(latRad);
  const sinLon = Math.sin(lonRad);
  const cosLon = Math.cos(lonRad);
  const sinH = Math.sin(headingRad);
  const cosH = Math.cos(headingRad);

  // Local ENU orthonormal frame on the WGS84 ellipsoid normal.
  const eastX = -sinLon;
  const eastY = cosLon;
  const eastZ = 0;
  const northX = -sinLat * cosLon;
  const northY = -sinLat * sinLon;
  const northZ = cosLat;
  const upX = cosLat * cosLon;
  const upY = cosLat * sinLon;
  const upZ = sinLat;

  const horizDist = zoomMeters * Math.cos(pitchRad);
  const vertDist = zoomMeters * Math.sin(pitchRad);

  // Look direction is forward = cosH * north + sinH * east; eye sits opposite horizontally.
  const offsetX = -horizDist * (cosH * northX + sinH * eastX) + vertDist * upX;
  const offsetY = -horizDist * (cosH * northY + sinH * eastY) + vertDist * upY;
  const offsetZ = -horizDist * (cosH * northZ + sinH * eastZ) + vertDist * upZ;

  const targetEcef = geodeticToEcef(latRad, lonRad, targetHeightM);
  const eyeEcef: EcefCoord = {
    x: targetEcef.x + offsetX,
    y: targetEcef.y + offsetY,
    z: targetEcef.z + offsetZ,
  };
  const eyeGeo = ecefToGeodetic(eyeEcef.x, eyeEcef.y, eyeEcef.z);
  if (!Number.isFinite(eyeGeo.latRad) || !Number.isFinite(eyeGeo.lonRad) || !Number.isFinite(eyeGeo.altMeters)) {
    return null;
  }

  return {
    latDeg: eyeGeo.latRad * RAD_TO_DEG,
    lonDeg: eyeGeo.lonRad * RAD_TO_DEG,
    altMeters: eyeGeo.altMeters,
    ecef: eyeEcef,
    targetEcef,
    verticalOffsetM: vertDist,
  };
}

/**
 * Signed radial difference (metres) between a sphere of `sphereRadiusM` and the
 * WGS84 ellipsoid surface radius at geodetic latitude `latDeg`. Positive values
 * mean the sphere shell sits above the WGS84 ellipsoid (up to +21.4 km at the
 * poles for a 6,378,137 m sphere).
 */
export function ellipsoidVsSphereRadiusDeltaM(
  latDeg: number,
  sphereRadiusM: number = FALLBACK_SPHERE_RADIUS_M,
): number | null {
  if (!Number.isFinite(latDeg) || Math.abs(latDeg) > 90 || !Number.isFinite(sphereRadiusM) || sphereRadiusM <= 0) {
    return null;
  }
  const p = geodeticToEcef(latDeg * DEG_TO_RAD, 0, 0);
  const ellipsoidRadiusM = Math.hypot(p.x, p.y, p.z);
  return sphereRadiusM - ellipsoidRadiusM;
}

/** Maximum chord-to-arc sagitta error (metres) of a UV sphere mesh with `segments` subdivisions. */
export function sphereMeshSagittaM(radiusM: number, segments: number): number {
  if (!Number.isFinite(radiusM) || radiusM <= 0 || !Number.isFinite(segments) || segments < 3) {
    return Number.POSITIVE_INFINITY;
  }
  return radiusM * (1 - Math.cos(Math.PI / segments));
}

/**
 * Conservative sphere shape error bound (metres) combining global terrain
 * deviation, WGS84 ellipsoid-vs-sphere delta at `latDeg`, and optional sphere
 * mesh sagitta error.
 */
export function conservativeSphereErrorBoundM(
  latDeg: number,
  sphereRadiusM: number = FALLBACK_SPHERE_RADIUS_M,
  segments?: number,
  maxTerrainDeviationM: number = MAX_GLOBAL_TERRAIN_DEVIATION_M,
): number | null {
  const delta = ellipsoidVsSphereRadiusDeltaM(latDeg, sphereRadiusM);
  if (delta === null || !Number.isFinite(maxTerrainDeviationM) || maxTerrainDeviationM < 0) return null;
  const sagitta = segments === undefined ? 0 : sphereMeshSagittaM(sphereRadiusM, segments);
  if (!Number.isFinite(sagitta)) return null;
  return maxTerrainDeviationM + Math.abs(delta) + sagitta;
}

/**
 * Vertical focal length in CSS pixels for a centered perspective projection.
 * Returns NaN for non-finite or degenerate viewport/FOV inputs.
 */
export function verticalFocalLengthPx(viewportHeightPx: number, verticalFovRad: number): number {
  if (
    !Number.isFinite(viewportHeightPx)
    || viewportHeightPx <= 0
    || !Number.isFinite(verticalFovRad)
    || verticalFovRad <= 0
    || verticalFovRad >= Math.PI
  ) {
    return Number.NaN;
  }
  return viewportHeightPx / (2 * Math.tan(verticalFovRad * 0.5));
}

/**
 * Projected pixel error for a centered perspective view:
 * `focalLengthPx * errorM / nearestDepthM`.
 * Rejects non-finite, negative error, non-positive focal length, and eye/near-plane
 * intersections (`nearestDepthM <= 0`) by returning `Infinity`.
 */
export function projectedErrorPx(errorM: number, nearestDepthM: number, focalLengthPx: number): number {
  if (
    !Number.isFinite(errorM)
    || !Number.isFinite(nearestDepthM)
    || !Number.isFinite(focalLengthPx)
    || errorM < 0
    || focalLengthPx <= 0
    || nearestDepthM <= 0
  ) {
    return Number.POSITIVE_INFINITY;
  }
  return (focalLengthPx * errorM) / nearestDepthM;
}

/**
 * Minimum required vertical eye clearance above a candidate surface (metres).
 * Safe space clearance (default 15 m) applies when enabled; near-plane +
 * numerical tolerance apply in either mode.
 */
export function minimumRequiredEyeClearanceM(options?: {
  safeSpaceEnabled?: boolean;
  safeSpaceClearanceM?: number;
  nearPlaneM?: number;
  numericalToleranceM?: number;
}): number {
  const safeEnabled = options?.safeSpaceEnabled !== false;
  const safeClearance = typeof options?.safeSpaceClearanceM === "number" && Number.isFinite(options.safeSpaceClearanceM)
    ? Math.max(0, options.safeSpaceClearanceM)
    : DEFAULT_SAFE_SPACE_CLEARANCE_M;
  const nearPlane = typeof options?.nearPlaneM === "number" && Number.isFinite(options.nearPlaneM)
    ? Math.max(0, options.nearPlaneM)
    : 0;
  const tolerance = typeof options?.numericalToleranceM === "number" && Number.isFinite(options.numericalToleranceM)
    ? Math.max(0, options.numericalToleranceM)
    : DEFAULT_NUMERICAL_CLEARANCE_TOLERANCE_M;
  const hardFloor = nearPlane + tolerance;
  return safeEnabled ? Math.max(safeClearance, hardFloor) : hardFloor;
}

// ─── Internal Helpers ────────────────────────────────────────────────

type ResolvedError =
  | { status: "ok"; px: number }
  | { status: "missing" }
  | { status: "intersects" };

function resolveErrorPx(
  candidate: { projectedErrorPx?: number | null; errorBoundM?: number | null; nearestDepthM?: number | null },
  focalLengthPx: number | null,
  nearPlaneM: number,
): ResolvedError {
  if (candidate.projectedErrorPx !== undefined) {
    if (candidate.projectedErrorPx === null || !Number.isFinite(candidate.projectedErrorPx) || candidate.projectedErrorPx < 0) {
      return candidate.projectedErrorPx === Number.POSITIVE_INFINITY ? { status: "intersects" } : { status: "missing" };
    }
    return { status: "ok", px: candidate.projectedErrorPx };
  }
  if (candidate.errorBoundM === undefined || candidate.nearestDepthM === undefined) {
    return { status: "missing" };
  }
  if (
    candidate.errorBoundM === null
    || candidate.nearestDepthM === null
    || !Number.isFinite(candidate.errorBoundM)
    || !Number.isFinite(candidate.nearestDepthM)
    || candidate.errorBoundM < 0
  ) {
    return { status: "missing" };
  }
  if (candidate.nearestDepthM <= nearPlaneM) {
    return { status: "intersects" };
  }
  if (focalLengthPx === null || !Number.isFinite(focalLengthPx) || focalLengthPx <= 0) {
    return { status: "missing" };
  }
  const px = projectedErrorPx(candidate.errorBoundM, candidate.nearestDepthM, focalLengthPx);
  return Number.isFinite(px) ? { status: "ok", px } : { status: "intersects" };
}

function buildSkyMessage(
  rejected: readonly SurfaceRejection[],
  showAnywayHint: "zoom-out" | "retry" | undefined,
  engineLoading: boolean,
): string {
  const reliefRejection = rejected.find(r => r.candidate === "global-relief");
  const sphereRejection = rejected.find(r => r.candidate === "sphere");
  const localRejection = rejected.find(r => r.candidate === "local");
  const suffix = engineLoading ? "Loading the map engine." : "Preparing local terrain.";

  if (localRejection?.reason === "below-min-clearance") {
    return "Camera is too close to the terrain surface. Lifting view before revealing ground.";
  }
  if (reliefRejection?.reason === "error-exceeds-budget" || reliefRejection?.reason === "hysteresis-hold") {
    return `Too close for global relief. ${suffix}`;
  }
  if (reliefRejection?.reason === "below-min-clearance" || reliefRejection?.reason === "intersects-eye-or-near-plane") {
    return `Too close for global relief. ${suffix}`;
  }
  if (sphereRejection?.reason === "below-min-clearance" || sphereRejection?.reason === "intersects-eye-or-near-plane") {
    return showAnywayHint === "zoom-out"
      ? `Too close for the globe preview. Zoom out to see it, or wait for local terrain.`
      : `Too close for the globe preview. ${suffix}`;
  }
  if (sphereRejection?.reason === "error-exceeds-budget" || sphereRejection?.reason === "hysteresis-hold") {
    return showAnywayHint === "zoom-out"
      ? "Globe preview is too coarse at this view. Zoom out to see it, or wait for local terrain."
      : `Globe preview is too coarse at this view. ${suffix}`;
  }
  if (sphereRejection?.reason === "setting-pending") {
    return `Waiting for preview settings. ${suffix}`;
  }
  return engineLoading ? "Loading the map engine." : "Preparing local terrain.";
}

// ─── Main Pure Policy Function ───────────────────────────────────────

/**
 * Decide which surface representation may be drawn safely for this view.
 *
 * Preference order:
 *   1. `local`         — ready, current local Google or raster surface with safe eye clearance
 *   2. `global-relief` — ellipsoid-aligned GLOBAL_TERRAIN meeting clearance, physical, and error checks
 *   3. `sphere`        — temporary ocean/fallback sphere only above `sphereMinClearanceM` and within error budget
 *   4. `sky`           — suppress unsuitable ground, request missing local data, explain why
 *
 * Unknown/non-finite bounds, poses, or pending settings fail closed for close views.
 * `showAnyway` relaxes only the relief detail/error budget (labeled `approximate: true`)
 * while keeping both sphere restrictions and eye-outside-surface checks strictly enforced.
 */
export function decideSurfaceRepresentation(input: SurfacePolicyInput): SurfacePolicyDecision {
  const rejected: SurfaceRejection[] = [];
  const nearPlaneM = typeof input.nearPlaneM === "number" && Number.isFinite(input.nearPlaneM)
    ? Math.max(0, input.nearPlaneM)
    : 0;
  const requiredClearanceM = minimumRequiredEyeClearanceM({
    safeSpaceEnabled: input.safeSpaceEnabled,
    safeSpaceClearanceM: input.safeSpaceClearanceM,
    nearPlaneM,
    numericalToleranceM: input.numericalToleranceM,
  });
  const maxErrorPx = input.maxErrorPx === undefined ? DEFAULT_MAX_SURFACE_ERROR_PX : input.maxErrorPx;
  const maxErrorValid = Number.isFinite(maxErrorPx) && maxErrorPx > 0;
  const previous = input.previousRepresentation ?? null;
  const showAnyway = input.showAnyway === true;
  const engineLoading = input.engineLoading === true;

  // 1. Resolve live or provisional eye altitude & latitude.
  let eyeAltM: number | null = null;
  let eyeLatDeg: number | null = input.eyeLatDeg ?? null;

  if (input.eyeAltM !== undefined) {
    eyeAltM = typeof input.eyeAltM === "number" && Number.isFinite(input.eyeAltM) ? input.eyeAltM : null;
  } else if (input.orbit) {
    const estimate = estimateGeodeticEyeFromOrbit(input.orbit);
    if (estimate) {
      eyeAltM = estimate.altMeters;
      if (eyeLatDeg === null) eyeLatDeg = estimate.latDeg;
    }
  }

  if (eyeLatDeg !== null && (!Number.isFinite(eyeLatDeg) || Math.abs(eyeLatDeg) > 90)) {
    eyeAltM = null;
  }

  if (eyeAltM === null) {
    if (input.local) rejected.push({ candidate: "local", reason: "invalid-pose", detail: "Eye pose is missing or non-finite." });
    if (input.globalRelief) rejected.push({ candidate: "global-relief", reason: "invalid-pose", detail: "Eye pose is missing or non-finite." });
    if (input.sphere) rejected.push({ candidate: "sphere", reason: "invalid-pose", detail: "Eye pose is missing or non-finite." });
    return {
      representation: "sky",
      approximate: false,
      rejected,
      requestedData: "local-terrain",
      canShowAnyway: false,
      showAnywayHint: "retry",
      requiredLiftM: 0,
      eyeClearanceM: null,
      message: "Waiting for a valid camera pose before showing terrain.",
    };
  }

  // Resolve focal length for error projection.
  let focalLengthPx: number | null = null;
  if (input.focalLengthPx !== undefined && input.focalLengthPx !== null) {
    focalLengthPx = Number.isFinite(input.focalLengthPx) && input.focalLengthPx > 0 ? input.focalLengthPx : null;
  } else if (input.viewportHeightPx != null && input.verticalFovRad != null) {
    const computed = verticalFocalLengthPx(input.viewportHeightPx, input.verticalFovRad);
    focalLengthPx = Number.isFinite(computed) && computed > 0 ? computed : null;
  }

  let bestClearanceM: number | null = null;
  let requiredLiftM = 0;

  // 2. Candidate 1: Local Google or raster surface (immediate upgrade when safe).
  const local = input.local;
  if (local) {
    if (!local.ready) {
      rejected.push({ candidate: "local", reason: "not-ready", detail: `${local.label ?? "Local surface"} is not ready.` });
    } else if (local.current === false) {
      rejected.push({ candidate: "local", reason: "not-ready", detail: `${local.label ?? "Local surface"} geometry is stale.` });
    } else if (typeof local.groundBoundUnderEyeM !== "number" || !Number.isFinite(local.groundBoundUnderEyeM)) {
      rejected.push({ candidate: "local", reason: "missing-bounds", detail: "Local ground height bound under the eye is unknown." });
    } else {
      const clearance = eyeAltM - local.groundBoundUnderEyeM;
      bestClearanceM = clearance;
      if (clearance < requiredClearanceM) {
        requiredLiftM = requiredClearanceM - clearance;
        rejected.push({
          candidate: "local",
          reason: "below-min-clearance",
          detail: `Eye clearance ${clearance.toFixed(1)} m is below required ${requiredClearanceM.toFixed(1)} m (lift ${requiredLiftM.toFixed(1)} m).`,
        });
      } else {
        return {
          representation: "local",
          approximate: false,
          rejected,
          requestedData: "none",
          canShowAnyway: false,
          requiredLiftM: 0,
          eyeClearanceM: clearance,
          message: `${local.label ?? "Local surface"} ready.`,
        };
      }
    }
  }

  // 3. Candidate 2: Ellipsoid-aligned GLOBAL_TERRAIN relief.
  let reliefShowAnywayCandidate: { clearance: number } | null = null;
  const relief = input.globalRelief;
  if (relief) {
    if (!relief.available) {
      rejected.push({ candidate: "global-relief", reason: "not-ready", detail: "Global relief grid is not loaded." });
    } else if (relief.physicalCheckPassed === false) {
      rejected.push({ candidate: "global-relief", reason: "physical-check-failed", detail: "Global relief failed physical checks." });
    } else if (relief.intersectsNearPlane === true) {
      rejected.push({ candidate: "global-relief", reason: "intersects-eye-or-near-plane", detail: "Global relief intersects the eye or near plane." });
    } else if (typeof relief.groundBoundUnderEyeM !== "number" || !Number.isFinite(relief.groundBoundUnderEyeM)) {
      rejected.push({ candidate: "global-relief", reason: "missing-bounds", detail: "Global relief ground bound under the eye is unknown." });
    } else {
      const clearance = eyeAltM - relief.groundBoundUnderEyeM;
      if (bestClearanceM === null) bestClearanceM = clearance;
      if (clearance <= nearPlaneM) {
        rejected.push({ candidate: "global-relief", reason: "intersects-eye-or-near-plane", detail: "Global relief intersects the eye or near plane." });
        if (requiredLiftM === 0) requiredLiftM = Math.max(0, requiredClearanceM - clearance);
      } else if (clearance < requiredClearanceM) {
        const deficit = requiredClearanceM - clearance;
        if (requiredLiftM === 0) requiredLiftM = deficit;
        rejected.push({
          candidate: "global-relief",
          reason: "below-min-clearance",
          detail: `Eye clearance ${clearance.toFixed(1)} m is below required ${requiredClearanceM.toFixed(1)} m.`,
        });
      } else {
        const err = resolveErrorPx(relief, focalLengthPx, nearPlaneM);
        if (err.status === "missing") {
          rejected.push({ candidate: "global-relief", reason: "missing-bounds", detail: "Global relief error bound is unknown or non-finite." });
        } else if (err.status === "intersects") {
          rejected.push({ candidate: "global-relief", reason: "intersects-eye-or-near-plane", detail: "Global relief error bound intersects the eye or near plane." });
        } else if (!maxErrorValid) {
          rejected.push({ candidate: "global-relief", reason: "error-exceeds-budget", detail: "Maximum surface error budget is invalid." });
        } else {
          const reentering = previous === "sky" || previous === "local";
          const baseOk = err.px <= maxErrorPx;
          const reliefHystClearance = requiredClearanceM * HYSTERESIS_CLEARANCE_FACTOR;
          const clearanceHystOk = !reentering || clearance >= reliefHystClearance - 1e-9 * Math.max(1, reliefHystClearance);
          const errorHystOk = !reentering || err.px < maxErrorPx * HYSTERESIS_ERROR_FACTOR;
          if (baseOk && clearanceHystOk && errorHystOk) {
            return {
              representation: "global-relief",
              approximate: false,
              rejected,
              requestedData: "local-terrain",
              canShowAnyway: false,
              requiredLiftM: 0,
              eyeClearanceM: clearance,
              message: "Showing global relief while local terrain loads.",
            };
          }
          reliefShowAnywayCandidate = { clearance };
          rejected.push({
            candidate: "global-relief",
            reason: baseOk ? "hysteresis-hold" : "error-exceeds-budget",
            detail: baseOk
              ? `Global relief (${err.px.toFixed(2)} px) awaits hysteresis margin (< ${(maxErrorPx * HYSTERESIS_ERROR_FACTOR).toFixed(2)} px).`
              : `Global relief projected error ${err.px.toFixed(2)} px exceeds ${maxErrorPx.toFixed(2)} px budget.`,
          });
        }
      }
    }
  }

  // If user requested "Show anyway" and a safe (non-intersecting, eye-outside) global relief exists, use it labeled approximate.
  if (showAnyway && reliefShowAnywayCandidate) {
    return {
      representation: "global-relief",
      approximate: true,
      rejected,
      requestedData: "local-terrain",
      canShowAnyway: false,
      requiredLiftM: 0,
      eyeClearanceM: reliefShowAnywayCandidate.clearance,
      message: "Showing approximate global relief while local terrain loads.",
    };
  }

  // 4. Candidate 3: Sphere preview/fallback (BOTH distance and error restrictions ALWAYS apply, even under Show anyway).
  const sphere = input.sphere;
  if (sphere) {
    const rawSetting = input.sphereMinClearanceM;
    if (!sphere.available) {
      rejected.push({ candidate: "sphere", reason: "not-ready", detail: "Sphere preview is not available." });
    } else if (rawSetting === null || rawSetting === undefined) {
      rejected.push({ candidate: "sphere", reason: "setting-pending", detail: "Sphere minimum clearance setting is still loading." });
    } else {
      const minClearanceM = validateSphereMinClearanceM(rawSetting);
      if (minClearanceM === null) {
        rejected.push({ candidate: "sphere", reason: "setting-invalid", detail: "Sphere minimum clearance setting is invalid or out of range." });
      } else if (sphere.intersectsNearPlane === true) {
        rejected.push({ candidate: "sphere", reason: "intersects-eye-or-near-plane", detail: "Sphere shell intersects the eye or near plane." });
      } else {
        let boundM: number | null = null;
        if (typeof sphere.groundBoundUnderEyeM === "number" && Number.isFinite(sphere.groundBoundUnderEyeM)) {
          boundM = sphere.groundBoundUnderEyeM;
        } else if (typeof sphere.radiusM === "number" && Number.isFinite(sphere.radiusM) && eyeLatDeg !== null) {
          boundM = ellipsoidVsSphereRadiusDeltaM(eyeLatDeg, sphere.radiusM);
        }

        if (boundM === null) {
          rejected.push({ candidate: "sphere", reason: "missing-bounds", detail: "Conservative sphere ground bound under the eye is unknown." });
        } else {
          const clearance = eyeAltM - boundM;
          if (bestClearanceM === null) bestClearanceM = clearance;
          const reentering = previous === "sky" || previous === "global-relief" || previous === "local";

          if (clearance <= nearPlaneM) {
            rejected.push({ candidate: "sphere", reason: "intersects-eye-or-near-plane", detail: "Eye is inside or intersecting the sphere shell." });
            if (requiredLiftM === 0) requiredLiftM = Math.max(0, requiredClearanceM - clearance);
          } else if (clearance < requiredClearanceM) {
            rejected.push({
              candidate: "sphere",
              reason: "below-min-clearance",
              detail: `Eye clearance ${clearance.toFixed(1)} m is below required ${requiredClearanceM.toFixed(1)} m.`,
            });
            if (requiredLiftM === 0) requiredLiftM = requiredClearanceM - clearance;
          } else if (minClearanceM > 0 && clearance <= minClearanceM) {
            rejected.push({
              candidate: "sphere",
              reason: "below-min-clearance",
              detail: `Eye clearance ${Math.round(clearance)} m does not exceed sphere threshold ${Math.round(minClearanceM)} m.`,
            });
          } else if (
            minClearanceM > 0
            && reentering
            && clearance < minClearanceM * HYSTERESIS_CLEARANCE_FACTOR - 1e-9 * Math.max(1, minClearanceM * HYSTERESIS_CLEARANCE_FACTOR)
          ) {
            rejected.push({
              candidate: "sphere",
              reason: "hysteresis-hold",
              detail: `Eye clearance ${Math.round(clearance)} m awaits hysteresis margin (>= ${Math.round(minClearanceM * HYSTERESIS_CLEARANCE_FACTOR)} m).`,
            });
          } else {
            const err = resolveErrorPx(sphere, focalLengthPx, nearPlaneM);
            if (err.status === "missing") {
              rejected.push({ candidate: "sphere", reason: "missing-bounds", detail: "Sphere projected error bound is unknown or non-finite." });
            } else if (err.status === "intersects") {
              rejected.push({ candidate: "sphere", reason: "intersects-eye-or-near-plane", detail: "Sphere error bound intersects the eye or near plane." });
            } else if (!maxErrorValid) {
              rejected.push({ candidate: "sphere", reason: "error-exceeds-budget", detail: "Maximum surface error budget is invalid." });
            } else {
              const baseErrOk = err.px <= maxErrorPx;
              const errHystOk = !reentering || err.px < maxErrorPx * HYSTERESIS_ERROR_FACTOR;
              if (baseErrOk && errHystOk) {
                return {
                  representation: "sphere",
                  approximate: false,
                  rejected,
                  requestedData: "local-terrain",
                  canShowAnyway: false,
                  requiredLiftM: 0,
                  eyeClearanceM: clearance,
                  message: "Showing globe preview while terrain loads.",
                };
              }
              rejected.push({
                candidate: "sphere",
                reason: baseErrOk ? "hysteresis-hold" : "error-exceeds-budget",
                detail: baseErrOk
                  ? `Sphere preview (${err.px.toFixed(2)} px) awaits hysteresis margin (< ${(maxErrorPx * HYSTERESIS_ERROR_FACTOR).toFixed(2)} px).`
                  : `Sphere projected error ${err.px.toFixed(2)} px exceeds ${maxErrorPx.toFixed(2)} px budget.`,
              });
            }
          }
        }
      }
    }
  }

  // 5. Fallback: Sky and progress.
  const canShowAnyway = reliefShowAnywayCandidate !== null && !showAnyway;
  const sphereOnlyIneligible = !canShowAnyway && Boolean(sphere?.available);
  const showAnywayHint: "zoom-out" | "retry" | undefined = canShowAnyway
    ? undefined
    : sphereOnlyIneligible
      ? "zoom-out"
      : "retry";

  return {
    representation: "sky",
    approximate: false,
    rejected,
    requestedData: "local-terrain",
    canShowAnyway,
    ...(showAnywayHint ? { showAnywayHint } : {}),
    requiredLiftM,
    eyeClearanceM: bestClearanceM,
    message: buildSkyMessage(rejected, showAnywayHint, engineLoading),
  };
}
