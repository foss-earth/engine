import type { ParameterValue, SettingsRegistry } from "@g-ai/3d-ui/settings";
import { TERRAIN_HILLSHADE_ID } from "../babylon/imagery/terrainHillshadePlugin.js";
import { RASTER_OVERLAY_PROVIDERS, RASTER_OVERLAY_SETTING_IDS } from "./rasterOverlays.js";
import { resolveVectorProvider, VECTOR_PROVIDERS } from "../vector/tilejson.js";
import {
  VECTOR_AEROWAYS_ID,
  VECTOR_BORDERS_ID,
  VECTOR_BUILDINGS_ID,
  VECTOR_BUILDINGS_OVER_PHOTO_ID,
  VECTOR_CONTOURS_ID,
  VECTOR_CONTOUR_UNITS_ID,
  VECTOR_DENSITY_ID,
  VECTOR_HYDROGRAPHY_ID,
  VECTOR_LABEL_AIRPORTS_ID,
  VECTOR_LABEL_CONTOURS_ID,
  VECTOR_LABEL_NATURAL_ID,
  VECTOR_LABEL_PLACES_ID,
  VECTOR_LABEL_ROADS_ID,
  VECTOR_LABEL_WATER_ID,
  VECTOR_PARKS_ID,
  VECTOR_POIS_ID,
  VECTOR_PROVIDER_ID,
  VECTOR_RAILWAYS_ID,
  VECTOR_ROAD_LIFT_ID,
  VECTOR_ROADS_ID,
  VECTOR_STYLE_ID,
  VECTOR_TRAILS_ID,
} from "../vector/flags.js";

export interface LayersPanelOptions {
  document: Document;
  settings: SettingsRegistry;
}

export interface LayersPanelHandle {
  element: HTMLElement;
  destroy(): void;
}

interface LeafLayerSpec {
  id: string;
  label: string;
  badge?: string;
  indent?: boolean;
  visibleWhen?: { id: string; value: boolean };
  inlineChoice?: {
    id: string;
    ariaLabel: string;
    choices: ReadonlyArray<{ id: string; label: string }>;
  };
}

interface CategorySpec {
  id: string;
  label: string;
  defaultOpen: boolean;
  leaves: readonly LeafLayerSpec[];
}

interface ProviderSpec {
  id: string;
  label: string | ((settings: SettingsRegistry) => string);
  attributionUrl?: string | ((settings: SettingsRegistry) => string);
  attributionLabel?: string;
  defaultOpen: boolean;
  categories?: readonly CategorySpec[];
  leaves?: readonly LeafLayerSpec[];
}

const OPENFREEMAP_CATEGORIES: readonly CategorySpec[] = [
  {
    id: "labels",
    label: "Labels",
    defaultOpen: true,
    leaves: [
      { id: VECTOR_LABEL_PLACES_ID, label: "Cities & places" },
      { id: VECTOR_LABEL_ROADS_ID, label: "Road names & shields" },
      { id: VECTOR_LABEL_WATER_ID, label: "Water names" },
      { id: VECTOR_LABEL_NATURAL_ID, label: "Peaks & parks" },
      { id: VECTOR_LABEL_AIRPORTS_ID, label: "Airports" },
    ],
  },
  {
    id: "transportation",
    label: "Transportation",
    defaultOpen: true,
    leaves: [
      { id: VECTOR_ROADS_ID, label: "Roads & highways" },
      { id: VECTOR_RAILWAYS_ID, label: "Railroads" },
      { id: VECTOR_TRAILS_ID, label: "Trails & paths" },
      { id: VECTOR_AEROWAYS_ID, label: "Runways & taxiways" },
    ],
  },
  {
    id: "features",
    label: "Features",
    defaultOpen: true,
    leaves: [
      { id: VECTOR_HYDROGRAPHY_ID, label: "Waterways & shorelines" },
      { id: VECTOR_BORDERS_ID, label: "Administrative borders" },
      { id: VECTOR_PARKS_ID, label: "Parks & protected lands" },
      { id: VECTOR_BUILDINGS_ID, label: "3D Buildings" },
      {
        id: VECTOR_BUILDINGS_OVER_PHOTO_ID,
        label: "Show on Google 3D Tiles",
        indent: true,
        visibleWhen: { id: VECTOR_BUILDINGS_ID, value: true },
      },
      { id: VECTOR_POIS_ID, label: "Points of interest" },
    ],
  },
];

const RASTER_OVERLAY_PROVIDER_SPECS: readonly ProviderSpec[] = RASTER_OVERLAY_PROVIDERS.map(group => ({
  id: group.id,
  label: group.label,
  attributionUrl: group.attributionUrl,
  attributionLabel: group.attributionLabel,
  defaultOpen: group.defaultOpen,
  leaves: group.overlays.map(overlay => ({
    id: overlay.settingId,
    label: overlay.label,
    badge: overlay.badge,
  })),
}));

const PROVIDERS: readonly ProviderSpec[] = [
  {
    id: "openmaptiles",
    label: settings => resolveVectorProvider(readString(settings, VECTOR_PROVIDER_ID, "openfreemap")).label,
    attributionUrl: settings => resolveVectorProvider(readString(settings, VECTOR_PROVIDER_ID, "openfreemap")).attributionUrl ?? "https://openfreemap.org/",
    attributionLabel: "OSM",
    defaultOpen: true,
    categories: OPENFREEMAP_CATEGORIES,
  },
  {
    id: "terrain",
    label: "Terrain (from elevation)",
    defaultOpen: true,
    leaves: [
      {
        id: VECTOR_CONTOURS_ID,
        label: "Elevation contours",
        inlineChoice: {
          id: VECTOR_CONTOUR_UNITS_ID,
          ariaLabel: "Contour elevation units",
          choices: [
            { id: "metric", label: "m" },
            { id: "imperial", label: "ft" },
          ],
        },
      },
      {
        id: VECTOR_LABEL_CONTOURS_ID,
        label: "Contour elevation labels",
        indent: true,
        visibleWhen: { id: VECTOR_CONTOURS_ID, value: true },
      },
      { id: TERRAIN_HILLSHADE_ID, label: "Hillshade" },
    ],
  },
  ...RASTER_OVERLAY_PROVIDER_SPECS,
];

const ALL_PRIMARY_LAYER_IDS: readonly string[] = [
  VECTOR_LABEL_PLACES_ID,
  VECTOR_LABEL_ROADS_ID,
  VECTOR_LABEL_WATER_ID,
  VECTOR_LABEL_NATURAL_ID,
  VECTOR_LABEL_AIRPORTS_ID,
  VECTOR_ROADS_ID,
  VECTOR_RAILWAYS_ID,
  VECTOR_TRAILS_ID,
  VECTOR_AEROWAYS_ID,
  VECTOR_HYDROGRAPHY_ID,
  VECTOR_BORDERS_ID,
  VECTOR_PARKS_ID,
  VECTOR_BUILDINGS_ID,
  VECTOR_POIS_ID,
  VECTOR_CONTOURS_ID,
  TERRAIN_HILLSHADE_ID,
  ...RASTER_OVERLAY_SETTING_IDS,
];

interface LayerPreset {
  id: string;
  label: string;
  description: string;
  enabled: readonly string[];
  values?: Readonly<Record<string, ParameterValue>>;
}

const LAYER_PRESETS: readonly LayerPreset[] = [
  {
    id: "off",
    label: "Off",
    description: "Turn off all vector, terrain, and raster overlay layers.",
    enabled: [],
    values: { [VECTOR_STYLE_ID]: "default" },
  },
  {
    id: "imagery-topo",
    label: "Imagery Topo",
    description: "Recreation of USGS Imagery Topo: contours, waterways, roads, trails, parks, borders, and topographic labels.",
    enabled: [
      VECTOR_LABEL_PLACES_ID,
      VECTOR_LABEL_ROADS_ID,
      VECTOR_LABEL_WATER_ID,
      VECTOR_LABEL_NATURAL_ID,
      VECTOR_LABEL_AIRPORTS_ID,
      VECTOR_ROADS_ID,
      VECTOR_RAILWAYS_ID,
      VECTOR_TRAILS_ID,
      VECTOR_AEROWAYS_ID,
      VECTOR_HYDROGRAPHY_ID,
      VECTOR_BORDERS_ID,
      VECTOR_PARKS_ID,
      VECTOR_CONTOURS_ID,
    ],
    values: {
      [VECTOR_LABEL_CONTOURS_ID]: true,
      [VECTOR_STYLE_ID]: "topo-imagery",
    },
  },
  {
    id: "places-roads",
    label: "Places & Roads",
    description: "Clean navigation overlay: cities, road names, highways, and borders.",
    enabled: [
      VECTOR_LABEL_PLACES_ID,
      VECTOR_LABEL_ROADS_ID,
      VECTOR_ROADS_ID,
      VECTOR_BORDERS_ID,
    ],
    values: { [VECTOR_STYLE_ID]: "default" },
  },
];

function readBool(settings: SettingsRegistry, id: string): boolean {
  return settings.has(id) && settings.get(id) === true;
}

function readString(settings: SettingsRegistry, id: string, fallback: string): string {
  if (!settings.has(id)) return fallback;
  const val = settings.get(id);
  return typeof val === "string" && val.length > 0 ? val : fallback;
}

function readNumber(settings: SettingsRegistry, id: string, fallback: number): number {
  if (!settings.has(id)) return fallback;
  const n = Number(settings.get(id));
  return Number.isFinite(n) ? n : fallback;
}

function setIfRegistered(settings: SettingsRegistry, id: string, value: ParameterValue): void {
  if (settings.has(id)) settings.set(id, value);
}

function primaryIdsOfLeaves(leaves: readonly LeafLayerSpec[]): string[] {
  return leaves.filter(leaf => !leaf.visibleWhen).map(leaf => leaf.id);
}

function primaryIdsOfProvider(provider: ProviderSpec): string[] {
  const ids: string[] = [];
  if (provider.categories) {
    for (const cat of provider.categories) ids.push(...primaryIdsOfLeaves(cat.leaves));
  }
  if (provider.leaves) {
    ids.push(...primaryIdsOfLeaves(provider.leaves));
  }
  return ids;
}

function presetMatches(settings: SettingsRegistry, preset: LayerPreset): boolean {
  const enabledSet = new Set(preset.enabled);
  for (const id of ALL_PRIMARY_LAYER_IDS) {
    if (!settings.has(id)) continue;
    const isOn = readBool(settings, id);
    if (isOn !== enabledSet.has(id)) return false;
  }
  if (preset.values) {
    for (const [id, expected] of Object.entries(preset.values)) {
      if (!settings.has(id)) continue;
      if (settings.get(id) !== expected) return false;
    }
  }
  return true;
}

/**
 * The Layers tab: a collapsible provider-and-layer tree with tri-state parent
 * checkboxes, independent sublayers (cities vs road labels, roads vs rails vs
 * trails, contours, hillshade, and free raster overlay providers such as USGS
 * hydrography, Waymarked Trails, OpenRailwayMap, OpenSeaMap, OpenSnowMap, FAA
 * charts, and NOAA weather radar), plus quick presets that write directly to
 * the SettingsRegistry with zero hidden overrides.
 */
export function createLayersPanel(options: LayersPanelOptions): LayersPanelHandle {
  const { document, settings } = options;
  const root = document.createElement("div");
  root.className = "foss-earth-layers-panel";

  const specsById = new Map(settings.list().map(spec => [spec.id, spec]));
  const cleanups: Array<() => void> = [];
  const syncFns: Array<() => void> = [];

  // --- Quick Presets Bar ---
  const presetsBar = document.createElement("div");
  presetsBar.className = "foss-earth-layers-presets";
  presetsBar.setAttribute("role", "group");
  presetsBar.setAttribute("aria-label", "Layer presets");

  const presetLabel = document.createElement("span");
  presetLabel.className = "foss-earth-layers-presets__label";
  presetLabel.textContent = "Presets";
  presetsBar.append(presetLabel);

  const presetButtons = new Map<string, HTMLButtonElement>();
  for (const preset of LAYER_PRESETS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "foss-earth-layers-preset";
    btn.textContent = preset.label;
    btn.title = preset.description;
    btn.dataset.presetId = preset.id;
    const onClick = (): void => {
      const onSet = new Set(preset.enabled);
      for (const id of ALL_PRIMARY_LAYER_IDS) {
        setIfRegistered(settings, id, onSet.has(id));
      }
      if (preset.values) {
        for (const [id, value] of Object.entries(preset.values)) {
          setIfRegistered(settings, id, value);
        }
      }
    };
    btn.addEventListener("click", onClick);
    cleanups.push(() => btn.removeEventListener("click", onClick));
    presetButtons.set(preset.id, btn);
    presetsBar.append(btn);
  }
  syncFns.push(() => {
    for (const preset of LAYER_PRESETS) {
      const btn = presetButtons.get(preset.id);
      if (!btn) continue;
      const active = presetMatches(settings, preset);
      btn.setAttribute("aria-pressed", String(active));
      btn.classList.toggle("is-active", active);
    }
  });
  root.append(presetsBar);

  // --- Provider Tree ---
  const tree = document.createElement("div");
  tree.className = "foss-earth-layer-tree";
  tree.setAttribute("role", "tree");
  tree.setAttribute("aria-label", "Data providers and layers");
  root.append(tree);

  function buildSegmentedChoice(
    id: string,
    ariaLabel: string,
    choices: ReadonlyArray<{ id: string; label: string }>,
    compact = false,
  ): HTMLElement {
    const group = document.createElement("div");
    group.className = compact ? "foss-earth-layers-segmented is-compact" : "foss-earth-layers-segmented";
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", ariaLabel);
    const buttons: Array<{ choiceId: string; el: HTMLButtonElement }> = [];
    for (const choice of choices) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "foss-earth-layers-segmented__btn";
      btn.textContent = choice.label;
      btn.dataset.choiceValue = choice.id;
      const onClick = (e: Event): void => {
        e.stopPropagation();
        setIfRegistered(settings, id, choice.id);
      };
      btn.addEventListener("click", onClick);
      cleanups.push(() => btn.removeEventListener("click", onClick));
      buttons.push({ choiceId: choice.id, el: btn });
      group.append(btn);
    }
    syncFns.push(() => {
      const current = readString(settings, id, choices[0]?.id ?? "");
      for (const { choiceId, el } of buttons) {
        const active = current === choiceId;
        el.setAttribute("aria-pressed", String(active));
        el.classList.toggle("is-active", active);
      }
    });
    return group;
  }

  function buildLeafRow(leaf: LeafLayerSpec): HTMLElement {
    const row = document.createElement("div");
    row.className = leaf.indent ? "foss-earth-layer-row is-indented" : "foss-earth-layer-row";
    row.setAttribute("role", "treeitem");
    row.dataset.layerId = leaf.id;

    const labelEl = document.createElement("label");
    labelEl.className = "foss-earth-layer-row__label";

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "foss-earth-layer-checkbox";
    checkbox.dataset.settingId = leaf.id;

    const onChange = (): void => {
      setIfRegistered(settings, leaf.id, checkbox.checked);
    };
    checkbox.addEventListener("change", onChange);
    cleanups.push(() => checkbox.removeEventListener("change", onChange));

    const text = document.createElement("span");
    text.className = "foss-earth-layer-row__text";
    text.textContent = leaf.label;

    const spec = specsById.get(leaf.id);
    if (spec?.description) labelEl.title = spec.description;

    labelEl.append(checkbox, text);
    if (leaf.badge) {
      const badge = document.createElement("span");
      badge.className = "foss-earth-layer-badge";
      badge.textContent = leaf.badge;
      labelEl.append(badge);
    }
    row.append(labelEl);

    let inlineEl: HTMLElement | null = null;
    if (leaf.inlineChoice) {
      inlineEl = buildSegmentedChoice(leaf.inlineChoice.id, leaf.inlineChoice.ariaLabel, leaf.inlineChoice.choices, true);
      row.append(inlineEl);
    }

    syncFns.push(() => {
      const hasSetting = settings.has(leaf.id);
      const checked = readBool(settings, leaf.id);
      checkbox.checked = checked;
      checkbox.disabled = !hasSetting;
      const condHidden = !hasSetting || (leaf.visibleWhen ? readBool(settings, leaf.visibleWhen.id) !== leaf.visibleWhen.value : false);
      row.hidden = condHidden;
      if (inlineEl) inlineEl.hidden = !checked;
    });

    return row;
  }

  function createCollapsibleHeader(
    titleText: string | ((s: SettingsRegistry) => string),
    controlledIds: readonly string[],
    defaultOpen: boolean,
    isProvider: boolean,
    extra?: {
      attributionUrl?: string | ((s: SettingsRegistry) => string);
      attributionLabel?: string;
    },
  ): {
    header: HTMLElement;
    body: HTMLElement;
    setOpen: (open: boolean) => void;
  } {
    let open = defaultOpen;
    const header = document.createElement("div");
    header.className = isProvider ? "foss-earth-layer-provider__header" : "foss-earth-layer-group__header";

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "foss-earth-layer-chevron";
    toggle.setAttribute("aria-expanded", String(open));
    toggle.textContent = open ? "▾" : "▸";

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "foss-earth-layer-checkbox";

    const titleBtn = document.createElement("button");
    titleBtn.type = "button";
    titleBtn.className = isProvider ? "foss-earth-layer-provider__title" : "foss-earth-layer-group__title";

    const countEl = document.createElement("span");
    countEl.className = "foss-earth-layer-count";

    const body = document.createElement("div");
    body.className = isProvider ? "foss-earth-layer-provider__body" : "foss-earth-layer-group__body";
    body.setAttribute("role", "group");
    body.hidden = !open;

    const setOpen = (next: boolean): void => {
      open = next;
      toggle.setAttribute("aria-expanded", String(open));
      toggle.textContent = open ? "▾" : "▸";
      body.hidden = !open;
    };

    const onToggle = (): void => setOpen(!open);
    toggle.addEventListener("click", onToggle);
    titleBtn.addEventListener("click", onToggle);
    cleanups.push(() => {
      toggle.removeEventListener("click", onToggle);
      titleBtn.removeEventListener("click", onToggle);
    });

    const onMasterChange = (): void => {
      const target = checkbox.checked;
      for (const id of controlledIds) {
        setIfRegistered(settings, id, target);
      }
    };
    checkbox.addEventListener("change", onMasterChange);
    cleanups.push(() => checkbox.removeEventListener("change", onMasterChange));

    let creditLink: HTMLAnchorElement | null = null;
    if (extra?.attributionUrl) {
      creditLink = document.createElement("a");
      creditLink.className = "foss-earth-layer-credit";
      creditLink.target = "_blank";
      creditLink.rel = "noopener noreferrer";
      creditLink.textContent = extra.attributionLabel ?? "Source";
    }

    header.append(toggle, checkbox, titleBtn, countEl);
    if (creditLink) header.append(creditLink);

    syncFns.push(() => {
      const resolvedTitle = typeof titleText === "function" ? titleText(settings) : titleText;
      titleBtn.textContent = resolvedTitle;
      toggle.setAttribute("aria-label", `Toggle ${resolvedTitle}`);
      checkbox.setAttribute("aria-label", `Toggle all ${resolvedTitle} layers`);
      if (creditLink && extra?.attributionUrl) {
        creditLink.href = typeof extra.attributionUrl === "function" ? extra.attributionUrl(settings) : extra.attributionUrl;
      }

      const registered = controlledIds.filter(id => settings.has(id));
      let onCount = 0;
      for (const id of registered) {
        if (readBool(settings, id)) onCount += 1;
      }
      const total = registered.length;
      checkbox.disabled = total === 0;
      checkbox.checked = total > 0 && onCount === total;
      checkbox.indeterminate = onCount > 0 && onCount < total;
      countEl.textContent = `${onCount}/${total}`;
      countEl.classList.toggle("is-active", onCount > 0);
    });

    return { header, body, setOpen };
  }

  function buildOpenFreeMapOptionsSubgroup(): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "foss-earth-layer-options";

    let open = false;
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "foss-earth-layer-options__toggle";
    toggle.setAttribute("aria-expanded", "false");
    toggle.textContent = "▸ Style & tile host";

    const body = document.createElement("div");
    body.className = "foss-earth-layer-options__body";
    body.hidden = true;

    const onToggle = (): void => {
      open = !open;
      toggle.setAttribute("aria-expanded", String(open));
      toggle.textContent = open ? "▾ Style & tile host" : "▸ Style & tile host";
      body.hidden = !open;
    };
    toggle.addEventListener("click", onToggle);
    cleanups.push(() => toggle.removeEventListener("click", onToggle));

    const addOptionRow = (labelText: string, control: HTMLElement): void => {
      const row = document.createElement("div");
      row.className = "foss-earth-layer-option-row";
      const lbl = document.createElement("span");
      lbl.className = "foss-earth-layer-option-row__label";
      lbl.textContent = labelText;
      row.append(lbl, control);
      body.append(row);
    };

    if (settings.has(VECTOR_PROVIDER_ID)) {
      const hostChoices = Object.values(VECTOR_PROVIDERS).map(provider => ({
        id: provider.id,
        label: provider.id === "osmus" ? "OSM US" : provider.label,
      }));
      addOptionRow("Host", buildSegmentedChoice(VECTOR_PROVIDER_ID, "Vector tile host", hostChoices));
    }
    if (settings.has(VECTOR_STYLE_ID)) {
      addOptionRow("Palette", buildSegmentedChoice(VECTOR_STYLE_ID, "Overlay palette", [
        { id: "default", label: "Standard" },
        { id: "topo-imagery", label: "Imagery Topo" },
      ]));
    }
    if (settings.has(VECTOR_DENSITY_ID)) {
      addOptionRow("Labels", buildSegmentedChoice(VECTOR_DENSITY_ID, "Label density", [
        { id: "sparse", label: "Sparse" },
        { id: "balanced", label: "Balanced" },
        { id: "dense", label: "Dense" },
      ]));
    }
    if (settings.has(VECTOR_ROAD_LIFT_ID)) {
      const sliderWrap = document.createElement("div");
      sliderWrap.className = "foss-earth-layer-slider";
      const range = document.createElement("input");
      range.type = "range";
      range.min = "0";
      range.max = "10";
      range.step = "0.5";
      range.setAttribute("aria-label", "Road height in metres");
      const readout = document.createElement("span");
      readout.className = "foss-earth-layer-slider__value";
      const onInput = (): void => {
        const val = Number(range.value);
        if (Number.isFinite(val)) setIfRegistered(settings, VECTOR_ROAD_LIFT_ID, val);
      };
      range.addEventListener("input", onInput);
      cleanups.push(() => range.removeEventListener("input", onInput));
      syncFns.push(() => {
        const val = readNumber(settings, VECTOR_ROAD_LIFT_ID, 2);
        range.value = String(val);
        readout.textContent = `${val.toFixed(1)} m`;
      });
      sliderWrap.append(range, readout);
      addOptionRow("Road lift", sliderWrap);
    }

    wrap.append(toggle, body);
    return wrap;
  }

  for (const provider of PROVIDERS) {
    const card = document.createElement("div");
    card.className = "foss-earth-layer-provider";
    card.setAttribute("role", "treeitem");
    card.dataset.providerId = provider.id;

    const providerIds = primaryIdsOfProvider(provider);
    const { header, body } = createCollapsibleHeader(
      provider.label,
      providerIds,
      provider.defaultOpen,
      true,
      {
        attributionUrl: provider.attributionUrl,
        attributionLabel: provider.attributionLabel,
      },
    );
    card.append(header, body);

    if (provider.categories) {
      for (const category of provider.categories) {
        const groupEl = document.createElement("div");
        groupEl.className = "foss-earth-layer-group";
        groupEl.setAttribute("role", "treeitem");
        groupEl.dataset.categoryId = category.id;
        const catIds = primaryIdsOfLeaves(category.leaves);
        const catHeader = createCollapsibleHeader(category.label, catIds, category.defaultOpen, false);
        for (const leaf of category.leaves) {
          catHeader.body.append(buildLeafRow(leaf));
        }
        groupEl.append(catHeader.header, catHeader.body);
        body.append(groupEl);
      }
      if (provider.id === "openmaptiles") {
        body.append(buildOpenFreeMapOptionsSubgroup());
      }
    }

    if (provider.leaves) {
      for (const leaf of provider.leaves) {
        body.append(buildLeafRow(leaf));
      }
    }

    tree.append(card);
  }

  const syncAll = (): void => {
    for (const fn of syncFns) fn();
  };
  syncAll();
  const unsubscribe = settings.subscribe(() => syncAll());

  return {
    element: root,
    destroy(): void {
      unsubscribe();
      for (const cleanup of cleanups) cleanup();
      cleanups.length = 0;
    },
  };
}
