import { describe, expect, it } from "vitest";
import {
  GLOBAL_RELIEF_DATUM_MARGIN_M,
  GLOBAL_RELIEF_GRID_SIZE,
  GLOBAL_RELIEF_INTERPOLATION_MARGIN_M,
  GLOBAL_RELIEF_MAX_LAT_DEG,
  GLOBAL_RELIEF_OCEAN_MARGIN_M,
  GLOBAL_RELIEF_UNRESOLVED_PEAK_MARGIN_M,
  evaluateGlobalReliefCandidate,
  globalReliefCellBounds,
  globalReliefHypsometricRgb,
  globalReliefMeshSagittaM,
  isGlobalReliefCovered,
  packGlobalReliefRgba8,
  sampleGlobalReliefHeightM,
} from "../src/terrain/globalReliefSurface.js";

describe("globalReliefSurface", () => {
  it("withholds latitudes beyond Web Mercator z=0 coverage and rejects non-finite poses", () => {
    expect(isGlobalReliefCovered(0)).toBe(true);
    expect(isGlobalReliefCovered(85)).toBe(true);
    expect(isGlobalReliefCovered(-85)).toBe(true);
    expect(isGlobalReliefCovered(GLOBAL_RELIEF_MAX_LAT_DEG + 0.1)).toBe(false);
    expect(isGlobalReliefCovered(-89)).toBe(false);
    expect(isGlobalReliefCovered(Number.NaN)).toBe(false);

    expect(sampleGlobalReliefHeightM(89, 0)).toBeNull();
    expect(evaluateGlobalReliefCandidate({ eyeAltM: 500_000, eyeLatDeg: 89, eyeLonDeg: 0 })).toEqual({ available: false });
    expect(evaluateGlobalReliefCandidate({ eyeAltM: Number.NaN, eyeLatDeg: 45, eyeLonDeg: -93 })).toEqual({ available: false });
  });

  it("wraps longitudes seamlessly across the antimeridian", () => {
    const west = sampleGlobalReliefHeightM(20, -179.999);
    const east = sampleGlobalReliefHeightM(20, 179.999);
    expect(west).not.toBeNull();
    expect(east).not.toBeNull();
    expect(Math.abs(west! - east!)).toBeLessThan(1);
    expect(sampleGlobalReliefHeightM(20, -180)).toEqual(sampleGlobalReliefHeightM(20, 180));
  });

  it("reports conservative peak margins over land/mountains and smaller bounds over open ocean", () => {
    const everest = evaluateGlobalReliefCandidate({ eyeAltM: 20_000, eyeLatDeg: 27.9881, eyeLonDeg: 86.925 });
    expect(everest.available).toBe(true);
    expect(everest.errorBoundM).toBeGreaterThanOrEqual(GLOBAL_RELIEF_UNRESOLVED_PEAK_MARGIN_M + GLOBAL_RELIEF_DATUM_MARGIN_M);
    expect(everest.groundBoundUnderEyeM).toBeGreaterThan(3_000 + GLOBAL_RELIEF_INTERPOLATION_MARGIN_M);

    // Nearby island cell (max = 1 m) conservatively disqualifies openOcean.
    const nearIslandBounds = globalReliefCellBounds(0, -140)!;
    expect(nearIslandBounds.openOcean).toBe(false);
    // Deep South Pacific has all 3x3 cells == 0 m.
    const oceanBounds = globalReliefCellBounds(-30, -140)!;
    expect(oceanBounds.openOcean).toBe(true);
    const ocean = evaluateGlobalReliefCandidate({ eyeAltM: 5_000, eyeLatDeg: -30, eyeLonDeg: -140 });
    expect(ocean.available).toBe(true);
    expect(ocean.errorBoundM).toBe(GLOBAL_RELIEF_OCEAN_MARGIN_M + GLOBAL_RELIEF_DATUM_MARGIN_M);

    // Underground / intersecting eye is flagged explicitly.
    const lowMpls = evaluateGlobalReliefCandidate({ eyeAltM: 10, eyeLatDeg: 44.9778, eyeLonDeg: -93.265 });
    expect(lowMpls.intersectsNearPlane).toBe(true);
    expect(lowMpls.nearestDepthM!).toBeLessThan(0);

    // Mesh sagitta adds conservatively to errorBoundM.
    const sagitta = globalReliefMeshSagittaM(128);
    const withMesh = evaluateGlobalReliefCandidate({ eyeAltM: 20_000, eyeLatDeg: 44.9778, eyeLonDeg: -93.265, meshSagittaM: sagitta });
    const raymarched = evaluateGlobalReliefCandidate({ eyeAltM: 20_000, eyeLatDeg: 44.9778, eyeLonDeg: -93.265, meshSagittaM: 0 });
    expect(withMesh.errorBoundM! - raymarched.errorBoundM!).toBeCloseTo(sagitta, 6);
  });

  it("packs exact 64x64 RGBA8 heights and maps hypsometric RGB cleanly", () => {
    const packed = packGlobalReliefRgba8();
    expect(packed.length).toBe(GLOBAL_RELIEF_GRID_SIZE * GLOBAL_RELIEF_GRID_SIZE * 4);
    // Decode every pixel and verify it falls within physical Earth elevation bounds.
    let min = Infinity, max = -Infinity;
    for (let i = 0; i < GLOBAL_RELIEF_GRID_SIZE * GLOBAL_RELIEF_GRID_SIZE; i += 1) {
      const val = ((packed[i * 4]! << 8) | packed[i * 4 + 1]!) - 32768;
      if (val < min) min = val;
      if (val > max) max = val;
    }
    expect(min).toBe(-11);
    expect(max).toBe(5027);

    const sea = globalReliefHypsometricRgb(0);
    const peak = globalReliefHypsometricRgb(4500);
    expect(sea[2]).toBeGreaterThan(sea[0]);
    expect(peak[0]).toBeGreaterThan(0.7);
  });
});
