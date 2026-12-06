import { describe, it, expect } from "vitest";
import {
  FIELD_OF_VIEW_AXES,
  MAX_FRAME_FOV_RAD,
  axisFovFromVertical,
  horizontalFromVerticalFov,
  verticalFovForAxis,
} from "../src/camera/fieldOfView.js";

const deg = (value: number): number => (value * Math.PI) / 180;
const toDeg = (value: number): number => (value * 180) / Math.PI;

describe("field of view axes", () => {
  it("measures 90° along each axis of a 16:9 picture", () => {
    const wide = 16 / 9;
    expect(toDeg(verticalFovForAxis(deg(90), "vertical", wide))).toBeCloseTo(90, 9);
    expect(toDeg(verticalFovForAxis(deg(90), "horizontal", wide))).toBeCloseTo(58.716, 3);
    expect(toDeg(verticalFovForAxis(deg(90), "smaller", wide))).toBeCloseTo(90, 9);
    expect(toDeg(verticalFovForAxis(deg(90), "larger", wide))).toBeCloseTo(58.716, 3);
    const average = verticalFovForAxis(deg(90), "average", wide);
    expect(toDeg((average + horizontalFromVerticalFov(average, wide)) / 2)).toBeCloseTo(90, 6);
  });

  it("swaps smaller and larger when the picture is tall", () => {
    const tall = 9 / 16;
    expect(toDeg(verticalFovForAxis(deg(90), "larger", tall))).toBeCloseTo(90, 9);
    expect(toDeg(horizontalFromVerticalFov(verticalFovForAxis(deg(90), "smaller", tall), tall))).toBeCloseTo(90, 9);
  });

  it("round-trips every axis through the vertical angle", () => {
    for (const aspect of [0.5, 1, 16 / 9, 3])
      for (const axis of FIELD_OF_VIEW_AXES)
        for (const angle of [10, 45.8, 90, 120]) {
          expect(toDeg(axisFovFromVertical(verticalFovForAxis(deg(angle), axis, aspect), axis, aspect))).toBeCloseTo(angle, 6);
        }
  });

  it("keeps both sides of the frame under 178°", () => {
    for (const aspect of [0.25, 16 / 9, 4]) {
      const vertical = verticalFovForAxis(deg(170), "vertical", aspect);
      expect(vertical).toBeLessThanOrEqual(MAX_FRAME_FOV_RAD + 1e-12);
      expect(horizontalFromVerticalFov(vertical, aspect)).toBeLessThanOrEqual(MAX_FRAME_FOV_RAD + 1e-12);
    }
  });

  it("treats an unknown aspect as square", () => {
    expect(verticalFovForAxis(deg(80), "horizontal", Number.NaN)).toBeCloseTo(deg(80), 12);
    expect(verticalFovForAxis(deg(80), "average", 0)).toBeCloseTo(deg(80), 9);
  });
});
