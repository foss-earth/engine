/**
 * Compact static global coarse & polar place bootstrap catalogue (`FEGB` v1).
 *
 * Public-domain / Natural Earth–compatible coarse anchors provide:
 *  1. Instant full-globe labels at z0–z4 without MVT tile fan-out.
 *  2. Native polar coverage (`|lat| > 85.0511°`, e.g. South Pole NZSP, Arctic
 *     Ocean) where Web Mercator vector tiles end.
 *
 * Zero ODbL data may be packed into `bootstrap.bin`; runtime vector overlays
 * take over seamlessly for regional/city/neighborhood detail.
 */

export interface BootstrapPlace {
  readonly id: string;
  readonly name: string;
  readonly kind: "continent" | "ocean" | "country" | "city" | "polar_station";
  readonly rank: number;
  readonly latDeg: number;
  readonly lonDeg: number;
}

const MAGIC = [0x46, 0x45, 0x47, 0x42] as const; // "FEGB"
const VERSION = 1;

const KIND_TO_CODE: Record<BootstrapPlace["kind"], number> = {
  continent: 0,
  ocean: 1,
  country: 2,
  city: 3,
  polar_station: 4,
};

const CODE_TO_KIND: readonly BootstrapPlace["kind"][] = [
  "continent",
  "ocean",
  "country",
  "city",
  "polar_station",
];

/**
 * Built-in minimal public-domain global + polar fallback catalogue (<3 KB in memory).
 * Can be superseded at runtime by fetching a richer `gazetteer-data/v1/bootstrap.bin`.
 */
export const DEFAULT_BOOTSTRAP_PLACES: readonly BootstrapPlace[] = [
  // Continents
  { id: "boot:continent:africa", name: "Africa", kind: "continent", rank: 1, latDeg: 1.6, lonDeg: 17.5 },
  { id: "boot:continent:antarctica", name: "Antarctica", kind: "continent", rank: 1, latDeg: -82.5, lonDeg: 20.0 },
  { id: "boot:continent:asia", name: "Asia", kind: "continent", rank: 1, latDeg: 34.0, lonDeg: 100.6 },
  { id: "boot:continent:europe", name: "Europe", kind: "continent", rank: 1, latDeg: 51.0, lonDeg: 10.5 },
  { id: "boot:continent:north_america", name: "North America", kind: "continent", rank: 1, latDeg: 46.0, lonDeg: -101.0 },
  { id: "boot:continent:oceania", name: "Oceania", kind: "continent", rank: 1, latDeg: -25.0, lonDeg: 134.0 },
  { id: "boot:continent:south_america", name: "South America", kind: "continent", rank: 1, latDeg: -15.0, lonDeg: -60.0 },
  // Oceans (including Arctic & Southern Ocean beyond Web Mercator limits)
  { id: "boot:ocean:pacific", name: "Pacific Ocean", kind: "ocean", rank: 1, latDeg: 0.0, lonDeg: -160.0 },
  { id: "boot:ocean:atlantic", name: "Atlantic Ocean", kind: "ocean", rank: 1, latDeg: 14.0, lonDeg: -36.0 },
  { id: "boot:ocean:indian", name: "Indian Ocean", kind: "ocean", rank: 1, latDeg: -20.0, lonDeg: 80.0 },
  { id: "boot:ocean:arctic", name: "Arctic Ocean", kind: "ocean", rank: 1, latDeg: 88.5, lonDeg: 0.0 },
  { id: "boot:ocean:southern", name: "Southern Ocean", kind: "ocean", rank: 2, latDeg: -65.0, lonDeg: 100.0 },
  // Polar & high-latitude stations (strictly covering |lat| > 85.05° and polar caps)
  { id: "boot:polar:nzsp", name: "Amundsen–Scott South Pole (NZSP)", kind: "polar_station", rank: 1, latDeg: -89.99, lonDeg: 0.0 },
  { id: "boot:polar:mcmurdo", name: "McMurdo Station", kind: "polar_station", rank: 2, latDeg: -77.8419, lonDeg: 166.6863 },
  { id: "boot:polar:alert", name: "Alert (CYLT)", kind: "polar_station", rank: 2, latDeg: 82.5018, lonDeg: -62.3481 },
  { id: "boot:polar:longyearbyen", name: "Longyearbyen (ENSB)", kind: "polar_station", rank: 2, latDeg: 78.2232, lonDeg: 15.6267 },
  // Major countries (instant orbital context before any tile fetch)
  { id: "boot:country:us", name: "United States", kind: "country", rank: 1, latDeg: 39.8, lonDeg: -98.6 },
  { id: "boot:country:ca", name: "Canada", kind: "country", rank: 1, latDeg: 56.1, lonDeg: -106.3 },
  { id: "boot:country:mx", name: "Mexico", kind: "country", rank: 2, latDeg: 23.6, lonDeg: -102.5 },
  { id: "boot:country:br", name: "Brazil", kind: "country", rank: 1, latDeg: -14.2, lonDeg: -51.9 },
  { id: "boot:country:ar", name: "Argentina", kind: "country", rank: 2, latDeg: -38.4, lonDeg: -63.6 },
  { id: "boot:country:gb", name: "United Kingdom", kind: "country", rank: 1, latDeg: 54.0, lonDeg: -2.0 },
  { id: "boot:country:fr", name: "France", kind: "country", rank: 1, latDeg: 46.6, lonDeg: 2.2 },
  { id: "boot:country:de", name: "Germany", kind: "country", rank: 1, latDeg: 51.2, lonDeg: 10.4 },
  { id: "boot:country:es", name: "Spain", kind: "country", rank: 2, latDeg: 40.4, lonDeg: -3.7 },
  { id: "boot:country:it", name: "Italy", kind: "country", rank: 2, latDeg: 42.8, lonDeg: 12.6 },
  { id: "boot:country:ru", name: "Russia", kind: "country", rank: 1, latDeg: 61.5, lonDeg: 105.3 },
  { id: "boot:country:cn", name: "China", kind: "country", rank: 1, latDeg: 35.9, lonDeg: 104.2 },
  { id: "boot:country:in", name: "India", kind: "country", rank: 1, latDeg: 20.6, lonDeg: 78.9 },
  { id: "boot:country:jp", name: "Japan", kind: "country", rank: 1, latDeg: 36.2, lonDeg: 138.3 },
  { id: "boot:country:au", name: "Australia", kind: "country", rank: 1, latDeg: -25.3, lonDeg: 133.8 },
  { id: "boot:country:za", name: "South Africa", kind: "country", rank: 2, latDeg: -30.6, lonDeg: 22.9 },
  { id: "boot:country:eg", name: "Egypt", kind: "country", rank: 2, latDeg: 26.8, lonDeg: 30.8 },
  { id: "boot:country:ng", name: "Nigeria", kind: "country", rank: 2, latDeg: 9.1, lonDeg: 8.7 },
  { id: "boot:country:id", name: "Indonesia", kind: "country", rank: 2, latDeg: -2.5, lonDeg: 118.0 },
  { id: "boot:country:sa", name: "Saudi Arabia", kind: "country", rank: 2, latDeg: 23.9, lonDeg: 45.1 },
  { id: "boot:country:tr", name: "Turkey", kind: "country", rank: 2, latDeg: 39.0, lonDeg: 35.2 },
  { id: "boot:country:gl", name: "Greenland", kind: "country", rank: 2, latDeg: 72.0, lonDeg: -40.0 },
  // Major global cities
  { id: "boot:city:nyc", name: "New York", kind: "city", rank: 1, latDeg: 40.7128, lonDeg: -74.006 },
  { id: "boot:city:lon", name: "London", kind: "city", rank: 1, latDeg: 51.5074, lonDeg: -0.1278 },
  { id: "boot:city:par", name: "Paris", kind: "city", rank: 1, latDeg: 48.8566, lonDeg: 2.3522 },
  { id: "boot:city:tok", name: "Tokyo", kind: "city", rank: 1, latDeg: 35.6762, lonDeg: 139.6503 },
  { id: "boot:city:syd", name: "Sydney", kind: "city", rank: 1, latDeg: -33.8688, lonDeg: 151.2093 },
  { id: "boot:city:cai", name: "Cairo", kind: "city", rank: 1, latDeg: 30.0444, lonDeg: 31.2357 },
  { id: "boot:city:sao", name: "São Paulo", kind: "city", rank: 1, latDeg: -23.5505, lonDeg: -46.6333 },
  { id: "boot:city:del", name: "New Delhi", kind: "city", rank: 1, latDeg: 28.6139, lonDeg: 77.209 },
  { id: "boot:city:sin", name: "Singapore", kind: "city", rank: 1, latDeg: 1.3521, lonDeg: 103.8198 },
  { id: "boot:city:lax", name: "Los Angeles", kind: "city", rank: 1, latDeg: 34.0522, lonDeg: -118.2437 },
];

/**
 * Encode coarse/polar places into compact binary `FEGB` v1 format:
 * Header: 4B magic ("FEGB") + 1B version + 3B reserved + 4B uint32 count.
 * Record: i32 latMicroDeg + i32 lonMicroDeg + u8 kind + u8 rank + u8 idLen + u8 nameLen + utf8(id) + utf8(name).
 */
export function encodeBootstrapPlaces(places: readonly BootstrapPlace[]): Uint8Array {
  const encoder = new TextEncoder();
  const encoded: Array<{ p: BootstrapPlace; id: Uint8Array; name: Uint8Array }> = [];
  let total = 12;
  for (const p of places) {
    const id = encoder.encode(p.id).subarray(0, 255);
    const name = encoder.encode(p.name).subarray(0, 255);
    encoded.push({ p, id, name });
    total += 12 + id.length + name.length;
  }
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  out.set(MAGIC, 0);
  out[4] = VERSION;
  view.setUint32(8, encoded.length, true);
  let pos = 12;
  for (const { p, id, name } of encoded) {
    view.setInt32(pos, Math.round(p.latDeg * 1e6), true);
    view.setInt32(pos + 4, Math.round(p.lonDeg * 1e6), true);
    out[pos + 8] = KIND_TO_CODE[p.kind] ?? 3;
    out[pos + 9] = Math.max(0, Math.min(255, Math.round(p.rank)));
    out[pos + 10] = id.length;
    out[pos + 11] = name.length;
    pos += 12;
    out.set(id, pos);
    pos += id.length;
    out.set(name, pos);
    pos += name.length;
  }
  return out;
}

export function decodeBootstrapPlaces(bytes: Uint8Array): BootstrapPlace[] {
  if (bytes.byteLength < 12) return [];
  for (let i = 0; i < 4; i++) if (bytes[i] !== MAGIC[i]) return [];
  if (bytes[4] !== VERSION) return [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  const count = view.getUint32(8, true);
  const out: BootstrapPlace[] = [];
  let pos = 12;
  for (let i = 0; i < count && pos + 12 <= bytes.byteLength; i++) {
    const latDeg = view.getInt32(pos, true) / 1e6;
    const lonDeg = view.getInt32(pos + 4, true) / 1e6;
    const kind = CODE_TO_KIND[bytes[pos + 8]] ?? "city";
    const rank = bytes[pos + 9];
    const idLen = bytes[pos + 10];
    const nameLen = bytes[pos + 11];
    pos += 12;
    if (pos + idLen + nameLen > bytes.byteLength) break;
    const id = decoder.decode(bytes.subarray(pos, pos + idLen));
    pos += idLen;
    const name = decoder.decode(bytes.subarray(pos, pos + nameLen));
    pos += nameLen;
    out.push({ id, name, kind, rank, latDeg, lonDeg });
  }
  return out;
}
