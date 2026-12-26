// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSettingsRegistry } from "@g-ai/tabs-ui/settings";
import { appendHostSections, checkChoice, createChoiceGroup, createChoiceNote, createHelpTooltip, createIconButton, createParameterSection, createSectionsElement, createTrack } from "@g-ai/tabs-ui/browser";
import { createMapSourcePanel } from "../src/map/mapSourcePanel.js";
import { MAP_SOURCE_PARAMETERS } from "../src/settings/catalogue/map.js";
import { createMapDetailController } from "../fixtures/composition/mapPanelHost.js";

afterEach(() => document.body.replaceChildren());

function mount() {
  const settings = createSettingsRegistry();
  settings.register(MAP_SOURCE_PARAMETERS);
  const detail = createMapDetailController({ storage: null });
  detail.setActiveSource({ key: "raster:usgs-imagery", availability: "ready" });
  const onMapSourceChange = vi.fn((source: string) => { settings.set("map.source.basemap", source); });
  const panel = createMapSourcePanel({
    document, InputElement: HTMLInputElement, settings, refresh: { subscribe: () => () => {} }, panelStorage: null,
    ui: { appendHostSections, checkChoice, createChoiceGroup, createChoiceNote, createHelpTooltip, createIconButton, createParameterSection, createSectionsElement },
    cache: { inspect: async () => ({ available: true, entries: [], bytes: 0, maxBytes: 100, hits: 0, browserRequests: [] }), clear: async () => {}, nowMs: () => 0, refreshIntervalMs: () => 2000, rowLimit: () => 40 },
    detail, detailPanel: { createTrack, idSuffix: () => "1" },
    rasterSources: [{ id: "osm-standard", label: "OpenStreetMap", attributionUrl: "https://example.test/osm" }, { id: "usgs-imagery", label: "USGS imagery" }],
    terrainSources: [{ id: "mapterhorn", label: "Mapterhorn", attribution: "https://example.test/mapterhorn" }],
    onMapSourceChange, onTerrainSourceChange: vi.fn(),
  });
  document.body.append(panel.element);
  return { panel, onMapSourceChange, settings };
}

describe("Map tab", () => {
  it("draws the basemap as one track, 3D then 2D, with Terrain included and ? after it", () => {
    const { panel, onMapSourceChange, settings } = mount();
    const basemap = panel.element.querySelector<HTMLElement>('[role="radiogroup"][aria-label="Basemap"]')!;
    const tracks = basemap.querySelectorAll(".foss-earth-parameter__pills");
    expect(tracks).toHaveLength(1);
    expect([...tracks[0]!.querySelectorAll("input")].map(input => input.value)).toEqual(["google", "osm-standard", "usgs-imagery"]);
    expect(panel.element.querySelectorAll('input[name="foss-earth-map-source"]')).toHaveLength(3);
    const status = basemap.querySelector<HTMLElement>(".foss-earth-choice-group__status")!;
    expect(basemap.lastElementChild!.querySelector("button")!.getAttribute("aria-label")).toBe("Explain Basemap");
    settings.set("map.source.basemap", "google");
    panel.update({ mode: "google-tiles", rasterBaseMap: null, terrainSource: null });
    expect(status.hidden).toBe(false);
    expect(status.textContent).toBe("Terrain included");
    expect(panel.element.querySelector<HTMLElement>('[aria-label="Elevation"]')!.hidden).toBe(true);
    settings.set("map.source.basemap", "osm-standard");
    panel.update({ mode: "raster-basemap", rasterBaseMap: { id: "osm-standard" } as never, terrainSource: { id: "mapterhorn" } as never });
    expect(status.hidden).toBe(true);
    expect(panel.element.querySelector<HTMLInputElement>('input[value="osm-standard"]')!.checked).toBe(true);
    // The chosen basemap keeps its attribution link.
    expect(panel.element.querySelector<HTMLAnchorElement>('input[value="osm-standard"] ~ a')!.hidden).toBe(false);
    panel.element.querySelector<HTMLInputElement>('input[value="google"]')!.click();
    expect(onMapSourceChange).toHaveBeenCalledWith("google");
    panel.destroy();
  });

  it("keeps the saved provider selected while the runtime is preparing, falling back, or switching back", () => {
    const { panel, settings } = mount();
    const google = panel.element.querySelector<HTMLInputElement>('input[value="google"]')!;
    const usgs = panel.element.querySelector<HTMLInputElement>('input[value="usgs-imagery"]')!;
    const warning = panel.element.querySelector<HTMLElement>(".foss-earth-map-source__warning")!;

    // Google can take time to load, or may fall back when this visit has no key.
    settings.set("map.source.basemap", "google");
    panel.update({ mode: "raster-basemap", rasterBaseMap: { id: "usgs-imagery", name: "USGS Imagery" } as never,
      terrainSource: { id: "mapterhorn" } as never, lastError: "Google 3D Tiles need an API key." });
    expect(google.checked).toBe(true);
    expect(usgs.checked).toBe(false);
    expect(warning.textContent).toContain("Google 3D Tiles need an API key.");
    expect(warning.textContent).toContain("Showing USGS Imagery instead.");

    // A request to return to the raster provider is visible before Google has
    // retired its coverage, then remains selected after the raster handoff.
    settings.set("map.source.basemap", "usgs-imagery");
    panel.update({ mode: "google-tiles", rasterBaseMap: null, terrainSource: null });
    expect(usgs.checked).toBe(true);
    expect(google.checked).toBe(false);
    panel.update({ mode: "raster-basemap", rasterBaseMap: { id: "usgs-imagery" } as never,
      terrainSource: { id: "mapterhorn" } as never });
    expect(usgs.checked).toBe(true);
    panel.destroy();
  });

  it("puts what a section is for behind the ? ending its title, not in a paragraph", () => {
    const { panel } = mount();
    for (const id of ["map.auto", "map.selection", "map.terrain-selection"]) {
      const section = panel.element.querySelector(`[data-section="${id}"]`)!;
      // The ? follows the title in the section's frame, outside the summary that opens it.
      const frame = section.parentElement!;
      expect(frame.classList.contains("foss-earth-panel-section__frame")).toBe(true);
      expect(frame.querySelector(":scope > .foss-earth-panel-section__help .foss-earth-parameter__help-button")).not.toBeNull();
      expect(section.querySelector("summary button")).toBeNull();
      expect([...section.querySelectorAll<HTMLElement>(".foss-earth-panel-section__body .foss-earth-choices__note")].filter(note => !note.hidden)).toHaveLength(0);
    }
    panel.destroy();
  });

  it("draws Saved default as one compact choice with icon actions and ? last", () => {
    const { panel } = mount();
    const group = panel.element.querySelector<HTMLElement>('[role="radiogroup"][aria-label="Saved default"]')!;
    expect(group.querySelectorAll(".foss-earth-parameter__pills")).toHaveLength(1);
    expect([...group.querySelectorAll(".foss-earth-parameter__pills label")].map(label => label.textContent)).toEqual(["Normal", "Custom"]);
    expect([...group.querySelectorAll("button[data-icon]")].map(button => button.getAttribute("aria-label"))).toEqual(["Restore saved detail", "Reset detail settings"]);
    expect(group.lastElementChild!.querySelector("button")!.getAttribute("aria-label")).toBe("Explain detail");
    expect(panel.element.querySelector<HTMLElement>(".map-detail-panel__note")!.hidden).toBe(true);
    panel.destroy();
  });

  it("shows a warning alert in the Basemap section when Google 3D Tiles fails or is blocked", () => {
    const { panel } = mount();
    const warning = panel.element.querySelector<HTMLElement>(".foss-earth-map-source__warning")!;
    expect(warning.hidden).toBe(true);
    panel.update({
      mode: "raster-basemap",
      rasterBaseMap: { id: "usgs-imagery", name: "USGS Imagery" } as never,
      terrainSource: { id: "mapterhorn" } as never,
      lastError: "Google 3D tiles could not be loaded (Failed to fetch). Check key permissions and API access for tile.googleapis.com.",
    });
    expect(warning.hidden).toBe(false);
    expect(warning.getAttribute("role")).toBe("alert");
    expect(warning.textContent).toContain("Google 3D tiles could not be loaded");
    expect(warning.textContent).toContain("VPN, firewall, or content blocker");
    expect(warning.textContent).toContain("Showing USGS Imagery instead.");
    panel.update({ mode: "google-tiles", rasterBaseMap: null, terrainSource: null, lastError: null });
    expect(warning.hidden).toBe(true);
    expect(warning.textContent).toBe("");
    panel.destroy();
  });
});
