/**
 * The field of view setting is one angle measured along a chosen axis of the
 * picture; the camera itself takes a vertical angle. These convert between
 * the two for a picture of a given aspect (width / height), for a
 * rectilinear frame.
 */

export type FieldOfViewAxis = "vertical" | "horizontal" | "smaller" | "larger" | "average";

export const FIELD_OF_VIEW_AXES: readonly FieldOfViewAxis[] = ["vertical", "horizontal", "smaller", "larger", "average"];

/** Widest either side of a rectilinear frame may be: it reaches 180° only at infinite stretch. */
export const MAX_FRAME_FOV_RAD = (178 * Math.PI) / 180;

export function isFieldOfViewAxis(value: unknown): value is FieldOfViewAxis {
  return typeof value === "string" && (FIELD_OF_VIEW_AXES as readonly string[]).includes(value);
}

const usableAspect = (aspect: number): number => (Number.isFinite(aspect) && aspect > 0 ? aspect : 1);

/** Horizontal angle of a rectilinear frame with this vertical angle and aspect. */
export function horizontalFromVerticalFov(verticalRad: number, aspect: number): number {
  return 2 * Math.atan(usableAspect(aspect) * Math.tan(verticalRad / 2));
}

/** Vertical angle of a rectilinear frame with this horizontal angle and aspect. */
export function verticalFromHorizontalFov(horizontalRad: number, aspect: number): number {
  return 2 * Math.atan(Math.tan(horizontalRad / 2) / usableAspect(aspect));
}

/**
 * The camera's vertical angle for `angleRad` measured along `axis`, with
 * neither side of the frame past `MAX_FRAME_FOV_RAD`.
 */
export function verticalFovForAxis(angleRad: number, axis: FieldOfViewAxis, aspect: number): number {
  const a = usableAspect(aspect);
  let vertical: number;
  switch (axis) {
    case "horizontal": vertical = verticalFromHorizontalFov(angleRad, a); break;
    case "smaller": vertical = a >= 1 ? angleRad : verticalFromHorizontalFov(angleRad, a); break;
    case "larger": vertical = a >= 1 ? verticalFromHorizontalFov(angleRad, a) : angleRad; break;
    case "average": {
      // (v + h(v)) / 2 rises with v: bisect for the vertical angle giving this mean.
      let low = 0, high = Math.PI;
      for (let i = 0; i < 60; i++) {
        const mid = (low + high) / 2;
        if ((mid + horizontalFromVerticalFov(mid, a)) / 2 < angleRad) low = mid; else high = mid;
      }
      vertical = (low + high) / 2;
      break;
    }
    default: vertical = angleRad;
  }
  return Math.min(vertical, MAX_FRAME_FOV_RAD, verticalFromHorizontalFov(MAX_FRAME_FOV_RAD, a));
}

/** The angle along `axis` of a frame with this vertical angle and aspect: the inverse of `verticalFovForAxis`. */
export function axisFovFromVertical(verticalRad: number, axis: FieldOfViewAxis, aspect: number): number {
  const horizontal = horizontalFromVerticalFov(verticalRad, aspect);
  switch (axis) {
    case "horizontal": return horizontal;
    case "smaller": return Math.min(verticalRad, horizontal);
    case "larger": return Math.max(verticalRad, horizontal);
    case "average": return (verticalRad + horizontal) / 2;
    default: return verticalRad;
  }
}
