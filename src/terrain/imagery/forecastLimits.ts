/** One projected eye and three alternate quadrants, one track and two turns. */
export const MAX_PREDICTION_SLOTS = 4 + 3;
/** Matches the maximum duration of the terrain motion estimate. */
export const MAX_LOOKAHEAD_MS = 5000;

export const FORECAST_DEFAULTS = {
  orbitShare: 0,
  turnDegrees: 0,
  turnShare: 0.5,
  eyeShare: 0.6,
  predictionSlots: 2,
  predictionMaxAgeMs: 1000,
} as const;

export type ImageryForecastTuning = { [K in keyof typeof FORECAST_DEFAULTS]?: number };
