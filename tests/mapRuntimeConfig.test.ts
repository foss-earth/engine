import { createSettingsRegistry, SETTINGS_STORAGE_KEY } from "@g-ai/tabs-ui/settings";
import { describe, expect, it } from "vitest";
import { createEngineSettings } from "../fixtures/composition/runtimeHost.js";
import { DEFAULT_RASTER_BASE_MAP_ID, RASTER_BASE_MAP_SOURCES, resolveRasterBaseMapSource } from "../src/map/rasterBaseMaps.js";
import { MAP_SOURCE_PARAMETERS } from "../src/settings/catalogue/map.js";
import { getGoogleApiKeyFromSearchParams, getMapSourcePreferenceFromSearchParams, resolveMapRuntimeConfig } from "../src/settings/mapRuntimeConfig.js";

describe("Google tiles URL credentials", () => {
  it.each(["gkey", "key", "googleKey"])("reads and trims %s", name => {
    expect(getGoogleApiKeyFromSearchParams(new URLSearchParams({ [name]: " fixture " }))).toBe("fixture");
  });

  it("prefers gkey even when older aliases appear first", () => {
    expect(getGoogleApiKeyFromSearchParams(new URLSearchParams("key=old&googleKey=older&gkey=current"))).toBe("current");
  });

  it.each(["", "gkey=", "gkey=+", "gkey=&key=old"])("has no credential for %s", query => {
    expect(getGoogleApiKeyFromSearchParams(new URLSearchParams(query))).toBeNull();
  });
});

describe("signed-in Google tiles", () => {
  it("keeps a key from this visit and skips a key only saved on the device", () => {
    const settings = createEngineSettings();
    settings.set("map.source.googleKey", "saved-on-device");
    expect(resolveMapRuntimeConfig({ settings, ignoreSavedGoogleKey: true }).googleApiKey).toBeNull();
    expect(resolveMapRuntimeConfig({ settings, googleApiKey: "this-visit", ignoreSavedGoogleKey: true }).googleApiKey).toBe("this-visit");
    expect(resolveMapRuntimeConfig({ settings }).googleApiKey).toBe("saved-on-device");
  });
});

describe("a basemap its provider retired", () => {
  it("is no longer offered, and saved settings and links that name it open USGS Imagery", () => {
    expect(RASTER_BASE_MAP_SOURCES.some(source => source.urlTemplate.includes("USGSImageryTopo"))).toBe(false);
    expect(DEFAULT_RASTER_BASE_MAP_ID).toBe("usgs-imagery");
    expect(resolveRasterBaseMapSource("usgs-imagery-topo").id).toBe("usgs-imagery");
    expect(getMapSourcePreferenceFromSearchParams(new URLSearchParams("mapSource=usgs-imagery-topo"))).toBe("usgs-imagery");

    const saved = JSON.stringify({ values: { "map.source.basemap": "usgs-imagery-topo" } });
    const stored = createSettingsRegistry({ storage: { getItem: key => key === SETTINGS_STORAGE_KEY ? saved : null, setItem() {} } });
    stored.register(MAP_SOURCE_PARAMETERS);
    expect(stored.get("map.source.basemap")).toBe("usgs-imagery");

    const linked = createSettingsRegistry({ storage: null, searchParams: new URLSearchParams("set.map.source.basemap=usgs-imagery-topo") });
    linked.register(MAP_SOURCE_PARAMETERS);
    expect(linked.get("map.source.basemap")).toBe("usgs-imagery");
  });
});
