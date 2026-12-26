import type { SettingsRegistry } from "@g-ai/tabs-ui/settings";
import type {
  appendHostSections,
  createParameterSection,
  createSectionsElement,
  ParameterSectionOptions,
} from "@g-ai/tabs-ui/browser";
import { OCEAN_TAB } from "../settings/catalogue/map.js";

export interface OceanPanelUiPorts {
  appendHostSections: typeof appendHostSections;
  createParameterSection: typeof createParameterSection;
  createSectionsElement: typeof createSectionsElement;
}

export interface OceanPanelOptions {
  document: Document;
  ui: OceanPanelUiPorts;
  refresh: NonNullable<ParameterSectionOptions["refresh"]>;
  panelStorage: ParameterSectionOptions["panelStorage"];
  settings: SettingsRegistry;
}

export interface OceanPanelHandle {
  element: HTMLElement;
  destroy(): void;
}

const OCEAN_SECTIONS = ["surface"] as const;

/**
 * The Ocean tab: sea-level ocean surface rendering, coastline buffer,
 * shallow-shelf fetch depth, and Beer–Lambert water clarity.
 */
export function createOceanPanel(options: OceanPanelOptions): OceanPanelHandle {
  const { settings, document } = options;
  const { appendHostSections, createParameterSection, createSectionsElement } = options.ui;
  const surface = createParameterSection(settings, {
    document,
    refresh: options.refresh,
    panelStorage: options.panelStorage,
    tab: OCEAN_TAB,
    section: "surface",
  });
  const sections = createSectionsElement([
    {
      id: "ocean.surface",
      title: settings.getSectionTitle(OCEAN_TAB, "surface"),
      element: surface.element,
      defaultOpen: true,
    },
  ], { document, storage: options.panelStorage });
  const hostSections = appendHostSections(settings, OCEAN_TAB, sections, OCEAN_SECTIONS, {
    document,
    panelStorage: options.panelStorage,
    refresh: options.refresh,
  });

  return {
    element: sections.element,
    destroy(): void {
      surface.destroy();
      hostSections.destroy();
      sections.destroy();
    },
  };
}
