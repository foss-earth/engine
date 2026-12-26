import type { NumberRange, SettingsRegistry } from "@g-ai/tabs-ui/settings";
import { DEFAULT_CAMERA_LIMITS, DEFAULT_EYE_CONTACT, type CameraLimits, type EyeContact, type GroundFollow } from "../camera/cameraLimits.js";
import { DEG_TO_RAD } from "../camera/cameraMath.js";
import { isFieldOfViewAxis, verticalFovForAxis, type FieldOfViewAxis } from "../camera/fieldOfView.js";
import type { GlobeIntentRates } from "../input/globeIntentMotion.js";
import { DEFAULT_INPUT_RATES, type InputRates } from "../input/inputRates.js";
import { INPUT_RATE_IDS } from "./catalogue/controls.js";
import {
  DEFAULT_SAFE_AREA_INDICATOR_FADE_IN_MS, DEFAULT_SAFE_AREA_INDICATOR_FADE_OUT_MS,
  DEFAULT_SAFE_AREA_INDICATOR_HOLD_MS, MAX_SAFE_AREA_INDICATOR_DURATION_MS,
  SAFE_AREA_INDICATOR_FADE_IN_ID, SAFE_AREA_INDICATOR_FADE_OUT_ID, SAFE_AREA_INDICATOR_HOLD_ID,
} from "../camera/safeAreaIndicatorSettings.js";
const numberRange = (value: unknown): value is NumberRange => !!value && typeof value === "object"
  && typeof (value as NumberRange).min === "number" && typeof (value as NumberRange).max === "number";
function durationMs(settings: Pick<SettingsRegistry, "get" | "has">, id: string, fallbackMs: number): number {
  const seconds = settings.has(id) ? settings.get<number>(id) : fallbackMs / 1000;
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) return fallbackMs;
  return Math.min(MAX_SAFE_AREA_INDICATOR_DURATION_MS, Math.max(0, seconds * 1000));
}
/** Pure reads from the one host registry; no default registry or device observation. */
export function createCameraSettings(settings: Pick<SettingsRegistry, "get" | "has">) {
  const fieldOfViewAxis = (): FieldOfViewAxis => {
    const axis = settings.has("camera.fieldOfView.axis") ? settings.get("camera.fieldOfView.axis") : "vertical";
    return isFieldOfViewAxis(axis) ? axis : "vertical";
  };
  return {
    centering: (): "safe-area" | "screen" => settings.has("camera.centering") && settings.get("camera.centering") === "safe-area" ? "safe-area" : "screen",
    safeAreaIndicatorFadeInMs: (): number => durationMs(settings, SAFE_AREA_INDICATOR_FADE_IN_ID, DEFAULT_SAFE_AREA_INDICATOR_FADE_IN_MS),
    safeAreaIndicatorFadeOutMs: (): number => durationMs(settings, SAFE_AREA_INDICATOR_FADE_OUT_ID, DEFAULT_SAFE_AREA_INDICATOR_FADE_OUT_MS),
    safeAreaIndicatorHoldMs: (): number => durationMs(settings, SAFE_AREA_INDICATOR_HOLD_ID, DEFAULT_SAFE_AREA_INDICATOR_HOLD_MS),
    fieldOfViewAxis,
    /** The camera's vertical field of view for a picture of this aspect (width / height). */
    fieldOfViewRad: (aspect: number) => verticalFovForAxis(settings.get<number>("camera.fieldOfView") * DEG_TO_RAD, fieldOfViewAxis(), aspect),
    limits(): CameraLimits {
      const pitch = settings.get("camera.pitchLimits"), zoom = settings.get("camera.zoomLimits");
      return { pitchDeg: numberRange(pitch) ? pitch : DEFAULT_CAMERA_LIMITS.pitchDeg,
        zoomMeters: numberRange(zoom) ? zoom : DEFAULT_CAMERA_LIMITS.zoomMeters };
    },
    groundFollow(): GroundFollow { return { speedMetersPerSecond: settings.get<number>("camera.surfaceFollowSpeed"),
      zoomStepMeters: settings.get<number>("camera.orbitTargetZoomStep"), retryMs: settings.get<number>("camera.surfaceRetry") }; },
    eyeContact(): EyeContact {
      const keep = settings.get("camera.inertiaDecay");
      const acceleration = settings.get("camera.safeSpace.acceleration");
      const clearance = settings.get("camera.safeSpace.clearance");
      return {
        enabled: settings.get("camera.safeSpace") === true,
        maxAccelerationMetersPerSecondSquared: typeof acceleration === "number" && Number.isFinite(acceleration)
          ? acceleration : DEFAULT_EYE_CONTACT.maxAccelerationMetersPerSecondSquared,
        clearanceMeters: typeof clearance === "number" && Number.isFinite(clearance) ? clearance : DEFAULT_EYE_CONTACT.clearanceMeters,
        glideKeepPerFrame: typeof keep === "number" && Number.isFinite(keep) ? keep : DEFAULT_EYE_CONTACT.glideKeepPerFrame,
      };
    },
    intentRates(): GlobeIntentRates { return { panPxPerSecond: settings.get<number>("input.gamepad.panRate"),
      headingDegPerSecond: settings.get<number>("input.gamepad.headingRate"), pitchDegPerSecond: settings.get<number>("input.gamepad.pitchRate"),
      zoomLogPerSecond: settings.get<number>("input.gamepad.zoomRate") }; },
    inputRates(): InputRates {
      const rates = { ...DEFAULT_INPUT_RATES };
      for (const [field, id] of Object.entries(INPUT_RATE_IDS) as Array<[keyof InputRates, string]>) {
        const value = settings.get(id);
        if (field === "commandSwipePitchSign" && typeof value === "boolean") rates[field] = value ? -1 : 1;
        else if (field === "keyboardTGZoomEnabled" && typeof value === "boolean") rates[field] = value ? 1 : 0;
        else if (typeof value === "number") rates[field] = value;
      }
      return rates;
    },
  };
}
