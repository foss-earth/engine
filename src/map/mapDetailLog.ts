import type { AutoDetailDecision } from "../terrain/autoDetail.js";
import type { RasterDetailFeedback } from "./runtimeContracts.js";
export interface MapDetailLogRuntime {
  onDetailAdjusted(listener: (decision: AutoDetailDecision) => void): () => void;
  onRasterDetailFeedback(listener: () => void): () => void;
  getRasterDetailFeedback(): RasterDetailFeedback | null;
}
import type { GameLog, GameLogLine } from "@g-ai/tabs-ui/browser";
import type { SettingsRegistry } from "@g-ai/tabs-ui/settings";
import type { ImageryConstraint, ImageryConstraintCause } from "../terrain/imagery/imageryConstraints.js";
import { describeImageryConstraint } from "./mapDetailExplanations.js";

/**
 * Capacity, selection and normal adjustment are live Basemap readings.
 * Keep loss of coverage, graphics capability and context failures diagnosable.
 */
function forLog(constraint: ImageryConstraint): ImageryConstraint | null {
  if (constraint.cause === "renderer" || (constraint.cause === "reload" && constraint.reason === "context-restored")) return constraint;
  if (constraint.cause !== "source") return null;
  const rest = { ...constraint, scaleRegions: 0, finestLevelRegions: 0 };
  return rest.missingRegions + rest.outsideRegions > 0 ? rest : null;
}

/**
 * One warning per active problem. Loading can momentarily hide a problem,
 * so wait for a settled view before reporting a change in coverage.
 */
export function connectMapDetailLog(
  runtime: MapDetailLogRuntime,
  log: Pick<GameLog, "print">,
  settings?: SettingsRegistry,
): () => void {
  const reported = new Map<ImageryConstraintCause, { constraint: ImageryConstraint; line: GameLogLine }>();
  let source: string | null = null;
  const follow = (): void => {
    const feedback = runtime.getRasterDetailFeedback();
    const current = feedback?.support === "ready" && feedback.source ? feedback : null;
    const key = current?.source ? `${current.source.id}@${current.source.version}` : null;
    if (key !== source) {
      // What limited another source says nothing about this one.
      for (const { line } of reported.values()) line.remove();
      reported.clear();
      source = key;
    }
    if (!current) return;
    const settled = !current.pending;
    const constraints = (current.constraints ?? []).map(forLog).filter(constraint => constraint !== null);
    for (const constraint of constraints) {
      if (!settled && constraint.cause !== "reload") continue;
      const previous = reported.get(constraint.cause);
      if (previous) {
        if (constraint.cause === "source" && previous.constraint.cause === "source" &&
            (constraint.missingRegions !== previous.constraint.missingRegions || constraint.outsideRegions !== previous.constraint.outsideRegions)) {
          previous.line.update({ text: describeImageryConstraint(constraint, true, settings), tone: "warning", silent: true });
        }
        previous.constraint = constraint;
        continue;
      }
      const line = log.print({ text: describeImageryConstraint(constraint, false, settings), tone: "warning" });
      reported.set(constraint.cause, { constraint, line });
    }
    for (const [cause, { line }] of reported) {
      if (constraints.some(candidate => candidate.cause === cause)) continue;
      if (!settled && cause !== "reload") continue;
      reported.delete(cause);
      line.remove();
    }
  };
  const stopFeedback = runtime.onRasterDetailFeedback(follow);
  follow();
  return stopFeedback;
}
