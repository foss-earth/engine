import type { RasterBaseMapCategory, RasterBaseMapSource } from "./rasterBaseMaps.js";
import type { TerrainSource } from "../terrain/terrainGrid.js";
import type { SettingsRegistry } from "@g-ai/tabs-ui/settings";
import type { checkChoice, createChoiceGroup, createChoiceNote, createHelpTooltip, createIconButton, Choice, appendHostSections, createParameterSection, createSectionsElement, ParameterSectionOptions } from "@g-ai/tabs-ui/browser";
import { BASEMAP_TAB } from "../settings/catalogue/map.js";
import { createMapCacheSection, type MapCacheSectionPorts } from "./mapCacheSection.js";
import { MAP_DETAIL_PARAMETER_IDS, type MapDetailController } from "./mapDetailController.js";
import { createMapDetailPanel, type MapDetailPanelHandle } from "./mapDetailPanel.js";
const GOOGLE_3D_TILES = { name: "Google 3D Tiles", attributionUrl: "https://www.google.com/help/legalnotices_maps/" };
export interface MapSourceUiPorts {
  checkChoice: typeof checkChoice; createChoiceGroup: typeof createChoiceGroup; createChoiceNote: typeof createChoiceNote;
  appendHostSections: typeof appendHostSections; createParameterSection: typeof createParameterSection; createSectionsElement: typeof createSectionsElement;
  createHelpTooltip: typeof createHelpTooltip; createIconButton: typeof createIconButton;
}

const MAP_SOURCE_CHOICE_NAME = "foss-earth-map-source";
const ELEVATION_CHOICE_NAME = "foss-earth-elevation-source";

export interface MapSourcePanelOptions {
  document: Document;
  InputElement: typeof HTMLInputElement;
  ui: MapSourceUiPorts;
  /** One host presentation pulse, also shared by parameter and cache sections. */
  refresh: NonNullable<ParameterSectionOptions["refresh"]>;
  panelStorage: ParameterSectionOptions["panelStorage"];
  cache: Omit<MapCacheSectionPorts, "document" | "refresh" | "createHelpTooltip" | "createIconButton">;
  detailPanel: Omit<Parameters<typeof createMapDetailPanel>[1], "document" | "heading" | "createChoiceGroup" | "createHelpTooltip" | "createIconButton">;
  /** The 2D basemaps, each with its attribution page. */
  rasterSources: readonly (Choice & { attributionUrl?: string; category?: RasterBaseMapCategory })[];
  /** Elevation providers for the 2D basemaps, each with its attribution page. Leave out to offer none. */
  terrainSources?: readonly (Choice & { attribution?: string })[];
  /** "google" for Google 3D Tiles, or a raster source id. */
  onMapSourceChange(sourceId: string): void;
  onTerrainSourceChange?(sourceId: string): void;
  /** The app's detail controller, edited in the tab's Detail section. Left out, there is none. */
  detail?: MapDetailController;
  /** The registry of the tab's parameters: the detail controller's, or the app's. */
  settings: SettingsRegistry;
}

export interface MapSourceStatus {
  mode: "google-tiles" | "raster-basemap" | "fallback";
  rasterBaseMap: RasterBaseMapSource | null;
  terrainSource: TerrainSource | null;
  lastError?: string | null;
}

export interface MapSourcePanelHandle {
  element: HTMLElement;
  /** Marks what the runtime is using. Cheap enough to call every frame. */
  update(status: MapSourceStatus): void;
  destroy(): void;
}

/** The Basemap tab's own sections; hosts' sections for the tab follow them. */
const BASEMAP_SECTIONS = ["source", "detail", "auto", "loading", "selection", "terrain-selection"] as const;

function formatBasemapWarning(status: MapSourceStatus): string | null {
  const raw = status.lastError?.trim();
  if (!raw) return null;
  const normalized = /[.!?]$/.test(raw) ? raw : `${raw}.`;
  const isGoogleFailure = /google|tile\.googleapis\.com/i.test(normalized);
  const vpnHint = isGoogleFailure && !/vpn|firewall|blocker/i.test(normalized)
    ? " A VPN, firewall, or content blocker blocking tile.googleapis.com can also cause this."
    : "";
  const basemapName = status.rasterBaseMap?.label ?? (status.rasterBaseMap as { name?: string } | null)?.name;
  const fallbackNote = status.mode === "raster-basemap" && basemapName && isGoogleFailure
    ? ` Showing ${basemapName} instead.`
    : "";
  return `${normalized}${vpnHint}${fallbackNote}`;
}

/**
 * The contents of the Basemap tab, one collapsible section per group: Source (a
 * 3D basemap, which brings its own terrain, or a 2D basemap draped over the
 * chosen elevation provider, and their keys), Detail, Loading and memory, and
 * any section a host's parameters are homed in.
 */
export function createMapSourcePanel(options: MapSourcePanelOptions): MapSourcePanelHandle {
  const settings = options.settings;
  const document = options.document;
  const { checkChoice, createChoiceGroup, createChoiceNote, appendHostSections, createParameterSection, createSectionsElement, createHelpTooltip, createIconButton } = options.ui;
  const sourceChoices = document.createElement("div");
  sourceChoices.className = "foss-earth-choice-panel";

  // Global basemaps stay immediately visible; national & regional government
  // portals live in a collapsible disclosure below using the same radio group
  // name so keyboard navigation, selection, and checkChoice stay unified.
  const primarySources = options.rasterSources.filter(source => source.category !== "regional");
  const regionalSources = options.rasterSources.filter(source => source.category === "regional");
  const regionalIds = new Set(regionalSources.map(source => source.id));

  const terrainIncluded = document.createElement("span");
  terrainIncluded.textContent = "Terrain included";
  const basemap = createChoiceGroup(MAP_SOURCE_CHOICE_NAME, "Basemap", [
    { id: "google", label: GOOGLE_3D_TILES.name, creditUrl: GOOGLE_3D_TILES.attributionUrl },
    ...primarySources.map(({ id, label, attributionUrl }) => ({ id, label, creditUrl: attributionUrl })),
  ], document, {
    status: terrainIncluded,
    help: `${GOOGLE_3D_TILES.name} is a 3D basemap: it brings its own terrain, so no elevation provider is used. The others are 2D basemaps, draped over the elevation provider. The link at the end of the chosen basemap opens its attribution page.`,
  });
  sourceChoices.append(basemap);

  let regionalDisclosure: HTMLDetailsElement | null = null;
  if (regionalSources.length > 0) {
    regionalDisclosure = document.createElement("details");
    regionalDisclosure.className = "foss-earth-regional-basemaps";
    const summary = document.createElement("summary");
    summary.className = "foss-earth-regional-basemaps__summary";
    summary.textContent = `National & regional basemaps (${regionalSources.length})`;
    const regionalGroup = createChoiceGroup(
      MAP_SOURCE_CHOICE_NAME,
      "Regional",
      regionalSources.map(({ id, label, attributionUrl }) => ({ id, label, creditUrl: attributionUrl })),
      document,
    );
    regionalDisclosure.append(summary, regionalGroup);
    sourceChoices.append(regionalDisclosure);
  }

  const terrainSources = options.onTerrainSourceChange ? options.terrainSources ?? [] : [];
  const elevation = terrainSources.length > 0
    ? createChoiceGroup(ELEVATION_CHOICE_NAME, "Elevation", terrainSources.map(({ id, label, attribution }) => ({ id, label, creditUrl: attribution })), document, {
      help: "The heights a 2D basemap is draped over. The link at the end of the chosen provider opens its attribution page.",
      helpLabel: "Explain the elevation provider",
    })
    : null;
  if (elevation) sourceChoices.append(elevation);
  const warning = createChoiceNote("", document);
  warning.classList.add("foss-earth-map-source__warning");
  warning.setAttribute("role", "alert");
  warning.hidden = true;
  sourceChoices.append(warning);
  const element = sourceChoices;
  const sourceSection = createParameterSection(settings, { document, refresh: options.refresh, panelStorage: options.panelStorage, tab: BASEMAP_TAB, section: "source", main: sourceChoices, covers: ["map.source.basemap", "map.source.elevation"] });
  const detail: MapDetailPanelHandle | null = options.detail ? createMapDetailPanel(options.detail, { ...options.detailPanel, document, heading: false, createChoiceGroup, createHelpTooltip, createIconButton }) : null;
  const detailSection = createParameterSection(settings, { document, refresh: options.refresh, panelStorage: options.panelStorage,
    tab: BASEMAP_TAB,
    section: "detail",
    main: detail?.element,
    covers: detail ? Object.values(MAP_DETAIL_PARAMETER_IDS).flatMap(ids => [ids.range, ids.default]) : [],
  });
  // The budgets first, each beside what it bounds; then what the tile cache holds.
  const cache = createMapCacheSection({ ...options.cache, document, refresh: options.refresh, createHelpTooltip, createIconButton });
  const loading = createParameterSection(settings, { document, refresh: options.refresh, panelStorage: options.panelStorage, tab: BASEMAP_TAB, section: "loading", footer: cache.element });
  // What each section is for is behind the ? at the end of its title.
  const selection = createParameterSection(settings, { document, refresh: options.refresh, panelStorage: options.panelStorage, tab: BASEMAP_TAB, section: "selection" });
  const auto = createParameterSection(settings, { document, refresh: options.refresh, panelStorage: options.panelStorage, tab: BASEMAP_TAB, section: "auto" });
  const terrainSelection = createParameterSection(settings, { document, refresh: options.refresh, panelStorage: options.panelStorage, tab: BASEMAP_TAB, section: "terrain-selection" });
  const sections = createSectionsElement([
    { id: "map.source", title: settings.getSectionTitle(BASEMAP_TAB, "source"), element: sourceSection.element, defaultOpen: true },
    { id: "map.detail", title: settings.getSectionTitle(BASEMAP_TAB, "detail"), element: detailSection.element, defaultOpen: true },
    { id: "map.auto", title: settings.getSectionTitle(BASEMAP_TAB, "auto"), element: auto.element, defaultOpen: false,
      help: "When frames take longer than the goal, 2D basemap detail may coarsen, a step at a time, toward the coarse end of the ranges in Detail, and return once frames are fast again. It never goes finer than you asked for." },
    { id: "map.loading", title: settings.getSectionTitle(BASEMAP_TAB, "loading"), element: loading.element, defaultOpen: false },
    { id: "map.selection", title: settings.getSectionTitle(BASEMAP_TAB, "selection"), element: selection.element, defaultOpen: false,
      help: "How 2D imagery is chosen as the view moves: when a region refines or coarsens, and what stands in while finer imagery loads. The values are the selector's starting calibration." },
    { id: "map.terrain-selection", title: settings.getSectionTitle(BASEMAP_TAB, "terrain-selection"), element: terrainSelection.element, defaultOpen: false,
      help: "Terrain refines while its projected error exceeds the detail target. Robust orbit LOD adds independent nearby-ground detail for raster basemaps and Google 3D Tiles, with anchor, motion lookahead, view weighting and safety-core controls." },
  ], { document, storage: options.panelStorage });
  const hostSections = appendHostSections(settings, BASEMAP_TAB, sections, BASEMAP_SECTIONS, { document, panelStorage: options.panelStorage, refresh: options.refresh });

  let shown: string | null = null;
  const update = (status: MapSourceStatus): void => {
    const activeSource = status.mode === "google-tiles" ? "google" : status.mode === "raster-basemap" ? status.rasterBaseMap?.id ?? null : null;
    // Keep the saved choice selected while its runtime is preparing or using
    // a fallback. The status chip and warning still describe what is on screen.
    const preferredSource = settings.has("map.source.basemap") ? settings.get("map.source.basemap") : null;
    const source = typeof preferredSource === "string" ? preferredSource : activeSource;
    const terrain = status.terrainSource?.id ?? null;
    const error = status.lastError ?? "";
    const key = `${status.mode}|${source}|${terrain}|${error}`;
    if (key === shown) return;
    shown = key;
    checkChoice(element, MAP_SOURCE_CHOICE_NAME, source);
    checkChoice(element, ELEVATION_CHOICE_NAME, terrain);
    if (regionalDisclosure && source && regionalIds.has(source)) {
      regionalDisclosure.open = true;
    }
    terrainIncluded.hidden = status.mode !== "google-tiles";
    if (elevation) elevation.hidden = status.mode !== "raster-basemap";
    const warningMessage = formatBasemapWarning(status);
    warning.hidden = warningMessage === null;
    warning.textContent = warningMessage ?? "";
  };

  const onChange = (event: Event): void => {
    const input = event.target;
    if (!(input instanceof options.InputElement)) return;
    // Show the runtime's answer on the next update, even if it refuses the switch.
    shown = null;
    if (input.name === MAP_SOURCE_CHOICE_NAME) options.onMapSourceChange(input.value);
    else if (input.name === ELEVATION_CHOICE_NAME) options.onTerrainSourceChange?.(input.value);
  };
  element.addEventListener("change", onChange);

  return {
    element: sections.element,
    update,
    destroy(): void {
      element.removeEventListener("change", onChange);
      detail?.destroy();
      sourceSection.destroy();
      detailSection.destroy();
      cache.destroy();
      loading.destroy();
      selection.destroy();
      auto.destroy();
      terrainSelection.destroy();
      hostSections.destroy();
      sections.destroy();
    },
  };
}
