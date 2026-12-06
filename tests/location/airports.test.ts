import { afterEach, describe, expect, it, vi } from "vitest";
import { parseAirports } from "../../src/location-provider.js";
import { createLocationProviderFixture } from "../../fixtures/composition/locationProviderHost.js";
let current: ReturnType<typeof createLocationProviderFixture> | undefined;
const searchAirports = (code: string, signal: AbortSignal) => (current ??= createLocationProviderFixture({ storage: null })).searchAirports(code, signal);

const elements: Parameters<typeof parseAirports>[0] = [
  { type: "way", id: 1, center: { lat: 45, lon: -93 }, tags: { aeroway: "aerodrome", icao: "KTST", iata: "TST", name: "Test Airport", ele: "300" } },
  // Geometry goes west; ref order starts eastbound.
  { type: "way", id: 2, tags: { aeroway: "runway", ref: "09/27" }, geometry: [{ lat: 45, lon: -92.99 }, { lat: 45, lon: -93.01 }] },
  { type: "way", id: 3, tags: { aeroway: "runway", runway: "displaced_threshold" }, geometry: [{ lat: 45, lon: -93.01 }, { lat: 45, lon: -93.009 }] },
  { type: "way", id: 4, tags: { aeroway: "runway", disused: "yes", ref: "18/36" }, geometry: [{ lat: 45, lon: -93 }, { lat: 45.02, lon: -93 }] },
];

/** Minimal binary GZIX v1 index + GZTL v1 tile matching `@foss-earth/gazetteer`. */
function buildStaticGazetteerFixture(): { index: Uint8Array; tile: Uint8Array; tilePath: string } {
  const enc = new TextEncoder();
  const pushU16 = (arr: number[], v: number) => { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, v, true); arr.push(...b); };
  const pushI16 = (arr: number[], v: number) => { const b = new Uint8Array(2); new DataView(b.buffer).setInt16(0, v, true); arr.push(...b); };
  const pushI32 = (arr: number[], v: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, v, true); arr.push(...b); };
  const pushU32 = (arr: number[], v: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v, true); arr.push(...b); };
  const pushStr = (arr: number[], s: string, lenBytes: 1 | 2) => {
    const b = enc.encode(s);
    if (lenBytes === 1) arr.push(b.length);
    else pushU16(arr, b.length);
    arr.push(...b);
  };

  const z = 5, x = 7, y = 11;
  const lat = Math.round(44.881972 * 1e7);
  const lon = Math.round(-93.221741 * 1e7);

  // Sorted GZIX entries: KMSP, MSP
  const idx: number[] = [...enc.encode("GZIX"), 1];
  pushU32(idx, 2);
  for (const code of ["KMSP", "MSP"]) {
    pushStr(idx, code, 1);
    idx.push(z);
    pushU16(idx, x);
    pushU16(idx, y);
    pushI32(idx, lat);
    pushI32(idx, lon);
    pushI16(idx, 256);
  }

  // GZTL tile with KMSP and 1 runway threshold
  const tile: number[] = [...enc.encode("GZTL"), 1, z];
  pushU16(tile, x);
  pushU16(tile, y);
  pushU16(tile, 1);
  pushStr(tile, "KMSP", 1);
  pushStr(tile, "Minneapolis–Saint Paul", 2);
  pushI32(tile, lat);
  pushI32(tile, lon);
  pushI16(tile, 256);
  tile.push(1);
  pushStr(tile, "12R", 1);
  pushI32(tile, Math.round(44.885 * 1e7));
  pushI32(tile, Math.round(-93.23 * 1e7));
  pushI32(tile, Math.round(44.875 * 1e7));
  pushI32(tile, Math.round(-93.21 * 1e7));
  pushU16(tile, 12100); // 121.00 deg
  pushU16(tile, 3048);  // 3048 m
  pushI16(tile, 256);

  return { index: Uint8Array.from(idx), tile: Uint8Array.from(tile), tilePath: `tiles/${z}/${x}/${y}.bin` };
}

afterEach(() => { current?.dispose(); current = undefined; vi.unstubAllGlobals(); });

describe("airport positions", () => {
  it("maps runway directions correctly and excludes closed/displaced surfaces", () => {
    const [airport] = parseAirports(elements, "KTST");
    expect(airport.runways).toHaveLength(2);
    const east = airport.runways.find(r => r.label === "09")!;
    expect(east.headingDeg).toBeCloseTo(90, 1);
    expect(east.start.lonDeg).toBe(-93.009);
    expect(east.elevationMeters).toBe(300);
  });
  it("fetches only the requested airport and reuses its cached result", async () => {
    const fetcher = vi.fn(async (url: string) => { void url; return { ok: true, json: async () => ({ elements }) }; });
    vi.stubGlobal("fetch", fetcher);
    const signal = new AbortController().signal;
    const airports = await searchAirports("ktst", signal);
    expect(airports[0].code).toBe("KTST");
    expect(decodeURIComponent(fetcher.mock.calls[0][0] as string)).toContain('["icao"="KTST"]');
    await searchAirports("KTST", signal);
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it("rejects invalid queries without network requests and propagates cancellation", async () => {
    const fetcher = vi.fn(); vi.stubGlobal("fetch", fetcher);
    await expect(searchAirports('KMSP";out;', new AbortController().signal)).rejects.toThrow("airport code");
    const controller = new AbortController(); controller.abort();
    await expect(searchAirports("KTST", controller.signal)).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("rejects Overpass partial responses instead of caching incomplete runway data", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ remark: "timeout", elements: [] }) })));
    await expect(searchAirports("KERR", new AbortController().signal)).rejects.toThrow("temporarily unavailable");
  });

  it("resolves airports and runway thresholds statically from gazetteer-data without Overpass or FreeAirportDB", async () => {
    const gz = buildStaticGazetteerFixture();
    const baseUrl = "https://foss-earth.github.io/gazetteer-data/v1";
    const urls: string[] = [];
    const fixture = createLocationProviderFixture({
      storage: null,
      gazetteerBaseUrl: baseUrl,
      fetch: async (url) => {
        urls.push(url);
        if (url === `${baseUrl}/airports.idx`) {
          return { ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => gz.index.slice().buffer };
        }
        if (url === `${baseUrl}/${gz.tilePath}`) {
          return { ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => gz.tile.slice().buffer };
        }
        return { ok: false, status: 404, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
      },
    });
    current = fixture;
    const signal = new AbortController().signal;
    const byAlias = await fixture.searchAirports("msp", signal);
    expect(byAlias).toHaveLength(1);
    expect(byAlias[0].code).toBe("KMSP");
    expect(byAlias[0].elevationMeters).toBe(256);
    expect(byAlias[0].runways).toHaveLength(1);
    expect(byAlias[0].runways[0].label).toBe("12R");
    expect(byAlias[0].runways[0].lengthMeters).toBe(3048);

    // Canonical ICAO code hits alias cache with zero extra network requests.
    const byIcao = await fixture.searchAirports("KMSP", signal);
    expect(byIcao[0].code).toBe("KMSP");
    expect(urls).toEqual([`${baseUrl}/airports.idx`, `${baseUrl}/${gz.tilePath}`]);
    expect(urls.some(u => u.includes("overpass") || u.includes("freeairportdb"))).toBe(false);

    // Unknown code returns empty without hitting any tile URL.
    const missing = await fixture.searchAirports("ZZZZ", signal);
    expect(missing).toEqual([]);
    expect(urls).toHaveLength(2);
  });
});
