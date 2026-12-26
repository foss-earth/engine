import type { SettingsRegistry } from "@g-ai/tabs-ui/settings";
import type { ImageryTuning } from "../babylon/imagery/createImageryRuntime.js";
import type { ImageryResourceLimits } from "../terrain/imagery/imageryResidency.js";
import { FORECAST_DEFAULTS } from "../terrain/imagery/forecastLimits.js";

const MiB = 1024 * 1024;

/** The parameters that bound imagery work: a change applies at the next update. */
export const IMAGERY_LIMIT_IDS = [
  "map.imagery.gpuBudget",
  "map.imagery.stagingBudget",
  "map.imagery.concurrentRequests",
  "map.imagery.queuedRequests",
  "map.imagery.uploadPerFrame",
  "map.imagery.selectionTimePerFrame",
  "map.imagery.missingRetryAfter",
  "map.retryDelay",
] as const;

/** The parameters that tune how imagery is chosen and drawn. */
export const IMAGERY_TUNING_IDS = [
  "map.imagery.focusLookaheadMs",
  "map.imagery.eyeLookaheadMs",
  "map.imagery.orbitShare",
  "map.imagery.turnDegrees",
  "map.imagery.turnShare",
  "map.imagery.eyeShare",
  "map.imagery.predictionSlots",
  "map.imagery.predictionMaxAgeMs",
  "map.imagery.reselectWhileMoving",
  "map.imagery.anisotropy",
  "map.imagery.fallbackGap",
  "map.imagery.fallbackStep",
  "map.imagery.pageTablePatches",
  "map.imagery.maxNodes",
  "map.imagery.refineAbove",
  "map.imagery.refineAtRest",
  "map.imagery.coarsenBelow",
  "map.imagery.coarsenAfter",
  "map.imagery.pinFor",
  "map.imagery.loadedDetailEveryPublish",
] as const;

function number(settings: SettingsRegistry, id: string): number {
  const value = settings.get(id);
  if (typeof value !== "number") throw new Error(`${id} is not a number.`);
  return value;
}

/** A range in seconds, in ms. */
function seconds(settings: SettingsRegistry, id: string): { min: number; max: number } {
  const value = settings.get(id);
  if (typeof value !== "object" || value === null || !("min" in value)) throw new Error(`${id} is not a range.`);
  return { min: value.min * 1000, max: value.max * 1000 };
}

export function imageryLimitsFrom(settings: SettingsRegistry): ImageryResourceLimits {
  return {
    gpuBytes: number(settings, "map.imagery.gpuBudget") * MiB,
    stagingBytes: number(settings, "map.imagery.stagingBudget") * MiB,
    concurrentRequests: Math.round(number(settings, "map.imagery.concurrentRequests")),
    queuedRequests: Math.round(number(settings, "map.imagery.queuedRequests")),
    uploadBytesPerUpdate: number(settings, "map.imagery.uploadPerFrame") * MiB,
    cpuMsPerUpdate: number(settings, "map.imagery.selectionTimePerFrame"),
    missingRetryMs: number(settings, "map.imagery.missingRetryAfter") * 1000,
    retryDelayMs: seconds(settings, "map.retryDelay"),
  };
}

export function imageryTuningFrom(settings: SettingsRegistry): ImageryTuning {
  return {
    focusLookaheadMs: settings.has("map.imagery.focusLookaheadMs") ? number(settings, "map.imagery.focusLookaheadMs") : 0,
    eyeLookaheadMs: settings.has("map.imagery.eyeLookaheadMs") ? number(settings, "map.imagery.eyeLookaheadMs") : 0,
    orbitShare: settings.has("map.imagery.orbitShare") ? number(settings, "map.imagery.orbitShare") : FORECAST_DEFAULTS.orbitShare,
    turnDegrees: settings.has("map.imagery.turnDegrees") ? number(settings, "map.imagery.turnDegrees") : FORECAST_DEFAULTS.turnDegrees,
    turnShare: settings.has("map.imagery.turnShare") ? number(settings, "map.imagery.turnShare") : FORECAST_DEFAULTS.turnShare,
    eyeShare: settings.has("map.imagery.eyeShare") ? number(settings, "map.imagery.eyeShare") : FORECAST_DEFAULTS.eyeShare,
    predictionSlots: settings.has("map.imagery.predictionSlots") ? number(settings, "map.imagery.predictionSlots") : FORECAST_DEFAULTS.predictionSlots,
    predictionMaxAgeMs: settings.has("map.imagery.predictionMaxAgeMs") ? number(settings, "map.imagery.predictionMaxAgeMs") : FORECAST_DEFAULTS.predictionMaxAgeMs,
    reselectWhileMovingMs: number(settings, "map.imagery.reselectWhileMoving"),
    anisotropy: Math.round(number(settings, "map.imagery.anisotropy")),
    fallbackGap: Math.round(number(settings, "map.imagery.fallbackGap")),
    fallbackStep: Math.round(number(settings, "map.imagery.fallbackStep")),
    tablePatches: Math.round(number(settings, "map.imagery.pageTablePatches")),
    maxNodes: Math.round(number(settings, "map.imagery.maxNodes")),
    hysteresis: {
      refineAbove: number(settings, "map.imagery.refineAbove"),
      coarsenBelow: number(settings, "map.imagery.coarsenBelow"),
      coarsenAfterMs: number(settings, "map.imagery.coarsenAfter"),
      pinMs: number(settings, "map.imagery.pinFor"),
    },
    refineAtRestAbove: number(settings, "map.imagery.refineAtRest"),
    // A host that does not register it gets the cadence.
    loadedDetailEveryPublish: settings.has("map.imagery.loadedDetailEveryPublish") && settings.get("map.imagery.loadedDetailEveryPublish") === true,
  };
}
