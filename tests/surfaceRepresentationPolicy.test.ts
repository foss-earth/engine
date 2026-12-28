import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_SURFACE_ERROR_PX,
  DEFAULT_SAFE_SPACE_CLEARANCE_M,
  DEFAULT_SPHERE_MIN_CLEARANCE_M,
  FALLBACK_SPHERE_RADIUS_M,
  MAX_SPHERE_MIN_CLEARANCE_M,
  MIN_SPHERE_MIN_CLEARANCE_M,
  OCEAN_SPHERE_RADIUS_M,
  SPHERE_MIN_CLEARANCE_SETTING_ID,
  conservativeSphereErrorBoundM,
  decideSurfaceRepresentation,
  ellipsoidVsSphereRadiusDeltaM,
  estimateGeodeticEyeFromOrbit,
  minimumRequiredEyeClearanceM,
  projectedErrorPx,
  sphereMeshSagittaM,
  validateSphereMinClearanceM,
  verticalFocalLengthPx,
} from "../src/terrain/surfaceRepresentationPolicy.js";
import { MAP_LOADING_PARAMETERS } from "../src/settings/catalogue/loading.js";
import { BASEMAP_TAB } from "../src/settings/catalogue/map.js";
import { formatSphereMinClearanceKm, getSphereMinClearanceM } from "../src/settings/mapRuntimeConfig.js";

describe("surfaceRepresentationPolicy purity and setting contract", () => {
  it("contains zero Babylon, React, or DOM references in the source module", () => {
    const sourcePath = fileURLToPath(new URL("../src/terrain/surfaceRepresentationPolicy.ts", import.meta.url));
    const source = readFileSync(sourcePath, "utf8");
    expect(source).not.toMatch(/from\s+["']@babylonjs\//);
    expect(source).not.toMatch(/from\s+["']react["']/);
    expect(source).not.toMatch(/\b(window|document|HTMLElement|HTMLCanvasElement)\b/);
  });

  it("registers map.preview.sphereMinClearanceM with defaults, bounds, Reset-friendly spec, and live apply", () => {
    const spec = MAP_LOADING_PARAMETERS.find(p => p.id === SPHERE_MIN_CLEARANCE_SETTING_ID);
    expect(spec).toBeDefined();
    expect(spec!.kind).toBe("number");
    expect(spec!.unit).toBe("m");
    expect(spec!.default).toBe(DEFAULT_SPHERE_MIN_CLEARANCE_M);
    expect(spec!.default).toBe(100_000);
    expect(spec!.bounds?.({} as never)).toEqual({ min: MIN_SPHERE_MIN_CLEARANCE_M, max: MAX_SPHERE_MIN_CLEARANCE_M });
    expect(spec!.appliesLive).toBe(true);
    expect(spec!.home).toEqual({ tab: BASEMAP_TAB, section: "loading", level: "main" });
    expect(spec!.label.toLowerCase()).toContain("km");
  });

  it("validates and formats map.preview.sphereMinClearanceM values", () => {
    expect(validateSphereMinClearanceM(0)).toBe(0);
    expect(validateSphereMinClearanceM(100_000)).toBe(100_000);
    expect(validateSphereMinClearanceM(2_000_000)).toBe(2_000_000);
    expect(validateSphereMinClearanceM(-1)).toBeNull();
    expect(validateSphereMinClearanceM(2_000_001)).toBeNull();
    expect(validateSphereMinClearanceM(Number.NaN)).toBeNull();
    expect(validateSphereMinClearanceM(Number.POSITIVE_INFINITY)).toBeNull();
    expect(validateSphereMinClearanceM("100000")).toBeNull();

    expect(formatSphereMinClearanceKm(0)).toBe("0 km");
    expect(formatSphereMinClearanceKm(100_000)).toBe("100 km");
    expect(formatSphereMinClearanceKm(12_500)).toBe("12.5 km");
    expect(formatSphereMinClearanceKm(Number.NaN)).toBe("—");

    const map = new Map<string, unknown>([[SPHERE_MIN_CLEARANCE_SETTING_ID, 250_000]]);
    expect(getSphereMinClearanceM({ has: id => map.has(id), get: id => map.get(id) as never })).toBe(250_000);
    expect(getSphereMinClearanceM({ has: () => false, get: () => undefined as never })).toBeNull();
  });
});

describe("surfaceRepresentationPolicy geometry and projection helpers", () => {
  it("computes provisional geodetic eye altitude from slant orbit distance (25 m @ 1° pitch)", () => {
    const est = estimateGeodeticEyeFromOrbit({
      latDeg: 44.9778,
      lonDeg: -93.265,
      headingDeg: 0,
      pitchDeg: 1,
      zoomMeters: 25,
      targetHeightM: 0,
    });
    expect(est).not.toBeNull();
    expect(est!.verticalOffsetM).toBeCloseTo(25 * Math.sin(Math.PI / 180), 4);
    expect(est!.altMeters).toBeCloseTo(0.4363, 2);
  });

  it("handles 89° pitch, high latitude, date line, and negative elevation", () => {
    const steep = estimateGeodeticEyeFromOrbit({
      latDeg: 89,
      lonDeg: 180,
      headingDeg: 45,
      pitchDeg: 89,
      zoomMeters: 25,
      targetHeightM: -430, // Dead Sea elevation
    });
    expect(steep).not.toBeNull();
    expect(steep!.altMeters).toBeCloseTo(-430 + 25 * Math.sin((89 * Math.PI) / 180), 1);

    const poleDelta = ellipsoidVsSphereRadiusDeltaM(90, FALLBACK_SPHERE_RADIUS_M);
    expect(poleDelta).not.toBeNull();
    expect(poleDelta!).toBeGreaterThan(21_380);
    expect(poleDelta!).toBeLessThan(21_390);

    const equatorDelta = ellipsoidVsSphereRadiusDeltaM(0, FALLBACK_SPHERE_RADIUS_M);
    expect(equatorDelta).toBeCloseTo(0, 3);

    const oceanEquator = ellipsoidVsSphereRadiusDeltaM(0, OCEAN_SPHERE_RADIUS_M);
    expect(oceanEquator!).toBeCloseTo(-7_137, 0);
  });

  it("rejects non-finite or eye-intersecting projection inputs conservatively", () => {
    const focal = verticalFocalLengthPx(1080, Math.PI / 4);
    expect(focal).toBeCloseTo(1080 / (2 * Math.tan(Math.PI / 8)), 3);
    expect(projectedErrorPx(100, 10_000, focal)).toBeCloseTo((focal * 100) / 10_000, 5);
    expect(projectedErrorPx(100, 0, focal)).toBe(Number.POSITIVE_INFINITY);
    expect(projectedErrorPx(100, -50, focal)).toBe(Number.POSITIVE_INFINITY);
    expect(projectedErrorPx(Number.NaN, 1000, focal)).toBe(Number.POSITIVE_INFINITY);
    expect(projectedErrorPx(100, 1000, Number.NaN)).toBe(Number.POSITIVE_INFINITY);
    expect(projectedErrorPx(-1, 1000, focal)).toBe(Number.POSITIVE_INFINITY);
    expect(Number.isNaN(verticalFocalLengthPx(0, Math.PI / 4))).toBe(true);
    expect(Number.isNaN(verticalFocalLengthPx(1080, Math.PI))).toBe(true);
  });

  it("computes conservative sphere error bounds including mesh sagitta", () => {
    const sagitta = sphereMeshSagittaM(FALLBACK_SPHERE_RADIUS_M, 64);
    expect(sagitta).toBeGreaterThan(0);
    const poleError = conservativeSphereErrorBoundM(90, FALLBACK_SPHERE_RADIUS_M, 64);
    const eqError = conservativeSphereErrorBoundM(0, FALLBACK_SPHERE_RADIUS_M, 64);
    expect(poleError!).toBeGreaterThan(eqError!);
    expect(poleError! - eqError!).toBeCloseTo(ellipsoidVsSphereRadiusDeltaM(90, FALLBACK_SPHERE_RADIUS_M)!, 1);
  });

  it("computes minimum required eye clearance for Safe space on and off", () => {
    expect(minimumRequiredEyeClearanceM()).toBe(DEFAULT_SAFE_SPACE_CLEARANCE_M);
    expect(minimumRequiredEyeClearanceM({ safeSpaceEnabled: true, safeSpaceClearanceM: 15, nearPlaneM: 2, numericalToleranceM: 0.5 })).toBe(15);
    expect(minimumRequiredEyeClearanceM({ safeSpaceEnabled: true, safeSpaceClearanceM: 15, nearPlaneM: 20, numericalToleranceM: 0.5 })).toBe(20.5);
    expect(minimumRequiredEyeClearanceM({ safeSpaceEnabled: false, safeSpaceClearanceM: 15, nearPlaneM: 2, numericalToleranceM: 0.5 })).toBe(2.5);
  });
});

describe("decideSurfaceRepresentation spec examples", () => {
  it("Example 1: 25 m orbit at 1° pitch stays in sky until lifted to clear 15 m", () => {
    const decision = decideSurfaceRepresentation({
      orbit: { latDeg: 44.9778, lonDeg: -93.265, headingDeg: 0, pitchDeg: 1, zoomMeters: 25, targetHeightM: 0 },
      sphereMinClearanceM: DEFAULT_SPHERE_MIN_CLEARANCE_M,
      local: { ready: true, groundBoundUnderEyeM: 0, label: "Google 3D Tiles" },
      sphere: { available: true, radiusM: FALLBACK_SPHERE_RADIUS_M, groundBoundUnderEyeM: 0, projectedErrorPx: 1 },
    });
    expect(decision.representation).toBe("sky");
    expect(decision.requestedData).toBe("local-terrain");
    expect(decision.eyeClearanceM).toBeCloseTo(0.44, 1);
    expect(decision.requiredLiftM).toBeCloseTo(14.56, 1);
    expect(decision.rejected.some(r => r.candidate === "local" && r.reason === "below-min-clearance")).toBe(true);
  });

  it("Example 2: 80 km clearance rejects sphere; uses 3 px global relief, waits on 7 px", () => {
    const okRelief = decideSurfaceRepresentation({
      eyeAltM: 80_000,
      sphereMinClearanceM: DEFAULT_SPHERE_MIN_CLEARANCE_M,
      globalRelief: { available: true, groundBoundUnderEyeM: 0, projectedErrorPx: 3, physicalCheckPassed: true },
      sphere: { available: true, groundBoundUnderEyeM: 0, projectedErrorPx: 1 },
    });
    expect(okRelief.representation).toBe("global-relief");
    expect(okRelief.approximate).toBe(false);
    expect(okRelief.requestedData).toBe("local-terrain");

    const coarseRelief = decideSurfaceRepresentation({
      eyeAltM: 80_000,
      sphereMinClearanceM: DEFAULT_SPHERE_MIN_CLEARANCE_M,
      globalRelief: { available: true, groundBoundUnderEyeM: 0, projectedErrorPx: 7, physicalCheckPassed: true },
      sphere: { available: true, groundBoundUnderEyeM: 0, projectedErrorPx: 1 },
    });
    expect(coarseRelief.representation).toBe("sky");
    expect(coarseRelief.canShowAnyway).toBe(true);
    expect(coarseRelief.requestedData).toBe("local-terrain");
    expect(coarseRelief.rejected).toEqual(expect.arrayContaining([
      expect.objectContaining({ candidate: "global-relief", reason: "error-exceeds-budget" }),
      expect.objectContaining({ candidate: "sphere", reason: "below-min-clearance" }),
    ]));
  });

  it("Example 3: 150 km clearance rejects 9 px sphere, accepts 2 px sphere, immediately upgrades to eligible relief", () => {
    const tooCoarse = decideSurfaceRepresentation({
      eyeAltM: 150_000,
      sphereMinClearanceM: DEFAULT_SPHERE_MIN_CLEARANCE_M,
      sphere: { available: true, groundBoundUnderEyeM: 0, projectedErrorPx: 9 },
    });
    expect(tooCoarse.representation).toBe("sky");
    expect(tooCoarse.showAnywayHint).toBe("zoom-out");
    expect(tooCoarse.rejected).toContainEqual(expect.objectContaining({ candidate: "sphere", reason: "error-exceeds-budget" }));

    const eligibleSphere = decideSurfaceRepresentation({
      eyeAltM: 150_000,
      sphereMinClearanceM: DEFAULT_SPHERE_MIN_CLEARANCE_M,
      sphere: { available: true, groundBoundUnderEyeM: 0, projectedErrorPx: 2 },
    });
    expect(eligibleSphere.representation).toBe("sphere");
    expect(eligibleSphere.approximate).toBe(false);

    const upgraded = decideSurfaceRepresentation({
      eyeAltM: 150_000,
      sphereMinClearanceM: DEFAULT_SPHERE_MIN_CLEARANCE_M,
      previousRepresentation: "sphere",
      globalRelief: { available: true, groundBoundUnderEyeM: 0, projectedErrorPx: 3.5, physicalCheckPassed: true },
      sphere: { available: true, groundBoundUnderEyeM: 0, projectedErrorPx: 2 },
    });
    expect(upgraded.representation).toBe("global-relief");
  });

  it("Example 4: late terrain rise 6 m above eye with 15 m clearance reports 21 m deficit and reveals only after lift", () => {
    const beforeLift = decideSurfaceRepresentation({
      eyeAltM: 100,
      safeSpaceEnabled: true,
      safeSpaceClearanceM: 15,
      sphereMinClearanceM: DEFAULT_SPHERE_MIN_CLEARANCE_M,
      local: { ready: true, groundBoundUnderEyeM: 106 },
    });
    expect(beforeLift.representation).toBe("sky");
    expect(beforeLift.eyeClearanceM).toBe(-6);
    expect(beforeLift.requiredLiftM).toBe(21);

    const afterLift = decideSurfaceRepresentation({
      eyeAltM: 121,
      safeSpaceEnabled: true,
      safeSpaceClearanceM: 15,
      sphereMinClearanceM: DEFAULT_SPHERE_MIN_CLEARANCE_M,
      local: { ready: true, groundBoundUnderEyeM: 106 },
    });
    expect(afterLift.representation).toBe("local");
    expect(afterLift.eyeClearanceM).toBe(15);
    expect(afterLift.requiredLiftM).toBe(0);
  });
});

describe("decideSurfaceRepresentation edge cases and invariants", () => {
  it("enforces hysteresis on re-entry from closer views and hides immediately on failure", () => {
    // Fresh view at 105 km with 3.8 px error passes base thresholds (100 km, 4 px).
    const fresh = decideSurfaceRepresentation({
      eyeAltM: 105_000,
      sphereMinClearanceM: 100_000,
      sphere: { available: true, groundBoundUnderEyeM: 0, projectedErrorPx: 3.8 },
    });
    expect(fresh.representation).toBe("sphere");

    // Re-entering from sky holds back until >= 110 km AND < 3.6 px.
    const heldClearance = decideSurfaceRepresentation({
      eyeAltM: 105_000,
      sphereMinClearanceM: 100_000,
      previousRepresentation: "sky",
      sphere: { available: true, groundBoundUnderEyeM: 0, projectedErrorPx: 2 },
    });
    expect(heldClearance.representation).toBe("sky");
    expect(heldClearance.rejected).toContainEqual(expect.objectContaining({ candidate: "sphere", reason: "hysteresis-hold" }));

    const heldError = decideSurfaceRepresentation({
      eyeAltM: 120_000,
      sphereMinClearanceM: 100_000,
      previousRepresentation: "sky",
      sphere: { available: true, groundBoundUnderEyeM: 0, projectedErrorPx: 3.8 },
    });
    expect(heldError.representation).toBe("sky");
    expect(heldError.rejected).toContainEqual(expect.objectContaining({ candidate: "sphere", reason: "hysteresis-hold" }));

    const reentered = decideSurfaceRepresentation({
      eyeAltM: 110_000,
      sphereMinClearanceM: 100_000,
      previousRepresentation: "sky",
      sphere: { available: true, groundBoundUnderEyeM: 0, projectedErrorPx: DEFAULT_MAX_SURFACE_ERROR_PX * 0.89 },
    });
    expect(reentered.representation).toBe("sphere");

    // Already shown sphere hides immediately the instant base threshold fails.
    const immediateHide = decideSurfaceRepresentation({
      eyeAltM: 99_999,
      sphereMinClearanceM: 100_000,
      previousRepresentation: "sphere",
      sphere: { available: true, groundBoundUnderEyeM: 0, projectedErrorPx: 1 },
    });
    expect(immediateHide.representation).toBe("sky");
  });

  it("handles setting = 0 (disables only distance cutoff) and setting = null/undefined (withholds sphere)", () => {
    const disabledDistanceOkError = decideSurfaceRepresentation({
      eyeAltM: 500,
      sphereMinClearanceM: 0,
      sphere: { available: true, groundBoundUnderEyeM: 0, projectedErrorPx: 2 },
    });
    expect(disabledDistanceOkError.representation).toBe("sphere");

    const disabledDistanceBadError = decideSurfaceRepresentation({
      eyeAltM: 500,
      sphereMinClearanceM: 0,
      sphere: { available: true, groundBoundUnderEyeM: 0, projectedErrorPx: 6 },
    });
    expect(disabledDistanceBadError.representation).toBe("sky");
    expect(disabledDistanceBadError.rejected).toContainEqual(expect.objectContaining({ candidate: "sphere", reason: "error-exceeds-budget" }));

    const pendingSetting = decideSurfaceRepresentation({
      eyeAltM: 500_000,
      sphereMinClearanceM: null,
      sphere: { available: true, groundBoundUnderEyeM: 0, projectedErrorPx: 0.5 },
    });
    expect(pendingSetting.representation).toBe("sky");
    expect(pendingSetting.rejected).toContainEqual(expect.objectContaining({ candidate: "sphere", reason: "setting-pending" }));
  });

  it("showAnyway relaxes relief error budget (labeled approximate) while keeping both sphere restrictions", () => {
    const overrideRelief = decideSurfaceRepresentation({
      eyeAltM: 80_000,
      sphereMinClearanceM: 100_000,
      showAnyway: true,
      globalRelief: { available: true, groundBoundUnderEyeM: 0, projectedErrorPx: 7, physicalCheckPassed: true },
      sphere: { available: true, groundBoundUnderEyeM: 0, projectedErrorPx: 1 },
    });
    expect(overrideRelief.representation).toBe("global-relief");
    expect(overrideRelief.approximate).toBe(true);
    expect(overrideRelief.requestedData).toBe("local-terrain");

    const sphereTooClose = decideSurfaceRepresentation({
      eyeAltM: 80_000,
      sphereMinClearanceM: 100_000,
      showAnyway: true,
      sphere: { available: true, groundBoundUnderEyeM: 0, projectedErrorPx: 1 },
    });
    expect(sphereTooClose.representation).toBe("sky");
    expect(sphereTooClose.showAnywayHint).toBe("zoom-out");

    const sphereTooCoarse = decideSurfaceRepresentation({
      eyeAltM: 150_000,
      sphereMinClearanceM: 100_000,
      showAnyway: true,
      sphere: { available: true, groundBoundUnderEyeM: 0, projectedErrorPx: 9 },
    });
    expect(sphereTooCoarse.representation).toBe("sky");
    expect(sphereTooCoarse.showAnywayHint).toBe("zoom-out");
  });

  it("fails closed on pole shell enclosure, negative elevation, and non-finite inputs", () => {
    // Low camera over North Pole is INSIDE the 6,378,137 m fallback sphere (+21.4 km above WGS84).
    const insidePolarShell = decideSurfaceRepresentation({
      eyeAltM: 5_000,
      eyeLatDeg: 90,
      sphereMinClearanceM: 0,
      sphere: { available: true, radiusM: FALLBACK_SPHERE_RADIUS_M, projectedErrorPx: 0.1 },
    });
    expect(insidePolarShell.representation).toBe("sky");
    expect(insidePolarShell.rejected).toContainEqual(expect.objectContaining({ candidate: "sphere", reason: "intersects-eye-or-near-plane" }));

    // Negative elevation with valid eye clearance succeeds cleanly.
    const deadSea = decideSurfaceRepresentation({
      eyeAltM: -400,
      sphereMinClearanceM: 100_000,
      local: { ready: true, groundBoundUnderEyeM: -430 },
    });
    expect(deadSea.representation).toBe("local");
    expect(deadSea.eyeClearanceM).toBe(30);

    // Non-finite pose / bounds fail closed.
    const nanPose = decideSurfaceRepresentation({
      eyeAltM: Number.NaN,
      sphereMinClearanceM: 100_000,
      local: { ready: true, groundBoundUnderEyeM: 0 },
    });
    expect(nanPose.representation).toBe("sky");
    expect(nanPose.rejected).toContainEqual(expect.objectContaining({ candidate: "local", reason: "invalid-pose" }));

    const nanBound = decideSurfaceRepresentation({
      eyeAltM: 100,
      sphereMinClearanceM: 100_000,
      local: { ready: true, groundBoundUnderEyeM: Number.NaN },
    });
    expect(nanBound.representation).toBe("sky");
    expect(nanBound.rejected).toContainEqual(expect.objectContaining({ candidate: "local", reason: "missing-bounds" }));
  });
});
