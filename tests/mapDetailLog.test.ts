import { describe, expect, it, vi } from "vitest";
import type { GameLogEntry } from "@g-ai/tabs-ui/browser";
import { describeImageryConstraint } from "../src/map/mapDetailExplanations.js";
import { connectMapDetailLog } from "../src/map/mapDetailLog.js";
import type { RasterDetailFeedback } from "../src/map/runtimeContracts.js";
import type { ImageryConstraint } from "../src/terrain/imagery/imageryConstraints.js";
import { createSettingsRegistry, type SettingsRegistry } from "@g-ai/tabs-ui/settings";
import { MAP_LOADING_PARAMETERS } from "../src/settings/catalogue/loading.js";

function connect(settings?: SettingsRegistry) {
  let feedback: RasterDetailFeedback | null = null;
  let notify = (): void => {};
  /** Each printed line: what it says now, and whether it was removed. */
  const lines: Array<{ entry: GameLogEntry; removed: boolean }> = [];
  const onDetailAdjusted = vi.fn(() => () => {});
  const stop = connectMapDetailLog({
    onDetailAdjusted,
    onRasterDetailFeedback: listener => { notify = listener; return () => {}; },
    getRasterDetailFeedback: () => feedback,
  }, {
    print: entry => {
      const line = { entry, removed: false };
      lines.push(line);
      return { update(next) { line.entry = next; }, focusAction() {}, remove() { line.removed = true; } };
    },
  }, settings);
  const report = (constraints: ImageryConstraint[], pending = false, id = "opentopomap"): void => {
    feedback = { support: "ready", pending, limits: [], effectiveTarget: null, source: { id, version: "1", label: id }, constraints };
    notify();
  };
  return { lines, report, stop, onDetailAdjusted };
}

const source = (overrides: Partial<Extract<ImageryConstraint, { cause: "source" }>>): ImageryConstraint => ({
  cause: "source", missingRegions: 0, finestLevelRegions: 0, finestLevel: 17, outsideRegions: 0, scaleRegions: 0, ...overrides,
});
const tables = (configured: number): ImageryConstraint => ({ cause: "page-tables", parameter: "map.imagery.pageTablePatches", configured, effective: configured, needed: 20, patches: 4 });
const budget = (configuredMiB = 128): ImageryConstraint => ({
  cause: "gpu-budget", parameter: "map.imagery.gpuBudget", configuredMiB,
  atlasMiB: configuredMiB, atlasPages: 256, rendererCapped: false,
  selectablePages: 201, selectedPages: 201, morePagesAtLeast: 166, regions: 63, reducedRegions: 54,
});
function budgetSettings(options: Parameters<typeof createSettingsRegistry>[0] = {}) {
  const settings = createSettingsRegistry(options);
  settings.register(MAP_LOADING_PARAMETERS);
  return settings;
}

describe("the map detail log", () => {
  it("keeps automatic frame-time decisions and repeated capacity limits out of the log", () => {
    const settings = budgetSettings();
    const { lines, report, stop, onDetailAdjusted } = connect(settings);
    for (let index = 0; index < 100; index++) {
      const size = index % 2 ? 96 : 128;
      settings.set("map.imagery.gpuBudget", size);
      report([
        budget(size), tables(16),
        { cause: "atlas-full", parameter: "map.imagery.gpuBudget", configuredMiB: size, atlasPages: 256, pinnedPages: 250, waitingImages: index },
        { cause: "node-cap", parameter: "map.imagery.maxNodes", examined: 100, configured: 100, regions: 4, reducedRegions: 3 },
        { cause: "binding-depth", tableDepth: 4, levels: null, regions: 6, cappedPatches: 5 },
        { cause: "reload", parameter: "map.imagery.gpuBudget", reason: "gpu-budget", value: size },
      ], index % 3 === 0);
      report([]);
    }
    expect(onDetailAdjusted).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
    stop();
  });

  it("keeps the live cost, shortfall and budget provenance in the Basemap detail explanation", () => {
    const settings = budgetSettings();
    const current = settings.get<number>("map.imagery.gpuBudget");
    const describe = () => describeImageryConstraint(budget(current), false, settings);
    expect(describe()).toContain("54 regions shown finer before are coarser now.");
    expect(describe()).toContain("The default budget is");
    expect(describe()).toContain("201 of the 201 pages");
    expect(describe()).toContain("at least 166 more");
    expect(describe()).toContain("Basemap → Loading and memory → 2D imagery GPU memory");
    settings.set("map.imagery.gpuBudget", 96);
    expect(describeImageryConstraint(budget(96), false, settings)).toContain("The budget is your saved setting.");
    expect(describeImageryConstraint(budget(128), false, settings)).not.toContain("your saved setting");
    settings.applyPreset({ id: "save", name: "Save battery", description: "Use less memory", values: { "map.imagery.gpuBudget": 64 } });
    expect(describeImageryConstraint(budget(64), false, settings)).toContain("The “Save battery” preset");
    settings.reset("map.imagery.gpuBudget");
    settings.setHostDefault("map.imagery.gpuBudget", 128, "keep room for other textures");
    expect(describeImageryConstraint(budget(128), false, settings)).toContain("keep room for other textures");
    const release = settings.force("map.imagery.gpuBudget", 128, "reserve memory");
    expect(describeImageryConstraint(budget(128), false, settings)).toContain("The app sets this budget");
    expect(describeImageryConstraint(budget(128), false, settings)).not.toContain("Change it in");
    release();
  });

  it("keeps URL and device-specific explanations available on demand", () => {
    const linked = budgetSettings({ searchParams: new URLSearchParams("set.map.imagery.gpuBudget=128") });
    expect(describeImageryConstraint(budget(), false, linked)).toContain("The URL sets this budget");
    for (const deviceContext of [{ deviceMemoryGiB: 8 }, { rendererMode: "webgl2" as const, maxTextureSize: 4096 }]) {
      const settings = budgetSettings({ deviceContext });
      const state = settings.inspect("map.imagery.gpuBudget");
      expect(describeImageryConstraint(budget(Number(state.value)), false, settings)).toContain(state.defaultDerivedFrom);
    }
  });

  it("does not report a map source at its finest level or its readable scale, which is how it is meant to be drawn", () => {
    const { lines, report, stop } = connect();
    report([source({ scaleRegions: 9 })]);
    report([source({ finestLevelRegions: 2 })]);
    report([]);
    report([source({ scaleRegions: 4, finestLevelRegions: 3 })]);
    expect(lines).toEqual([]);
    stop();
  });

  it("updates a real coverage warning silently and removes it when resolved", () => {
    const { lines, report, stop } = connect();
    report([source({ missingRegions: 3, finestLevelRegions: 2 })], true);
    expect(lines).toHaveLength(0);
    report([source({ missingRegions: 3, finestLevelRegions: 2 })]);
    expect(lines[0].entry.tone).toBe("warning");
    expect(lines[0].entry.text).toContain("no imagery for 3 visible regions");
    report([tables(16), source({ missingRegions: 5 })]);
    expect(lines).toHaveLength(1);
    expect(lines[0].entry.text).toContain("5 visible regions");
    expect(lines[0].entry.silent).toBe(true);
    report([], true);
    expect(lines[0].removed).toBe(false);
    report([]);
    expect(lines[0].removed).toBe(true);
    stop();
  });

  it("reports graphics failures once and drops warnings for the outgoing source", () => {
    const { lines, report, stop } = connect();
    const failures: ImageryConstraint[] = [
      { cause: "reload", reason: "context-restored", parameter: null, value: null },
      { cause: "renderer", reason: "no-explicit-gradients" },
    ];
    report(failures, true);
    expect(lines[0].entry.text).toContain("graphics context");
    report(failures);
    report(failures);
    expect(lines).toHaveLength(2);
    expect(lines[1].entry.text).toContain("WebGL");
    report([], false, "usgs-imagery");
    expect(lines.every(line => line.removed)).toBe(true);
    stop();
  });
});
