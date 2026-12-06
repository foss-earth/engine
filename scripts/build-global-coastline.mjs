#!/usr/bin/env node
/**
 * Fetches the 16 z = 2 ocean polygon geometries from OpenFreeMap (Natural Earth
 * public-domain coastlines in the OpenMapTiles `water` layer, `class === "ocean"`)
 * and emits `src/terrain/coastline/globalCoastline.ts`.
 *
 * Run from `engine/`: `node scripts/build-global-coastline.mjs`
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function readVarint(buf, s) {
  let r = 0, sh = 0;
  while (s.pos < buf.length) {
    const b = buf[s.pos++];
    if (sh < 32) r |= (b & 0x7f) << sh;
    if ((b & 0x80) === 0) return r >>> 0;
    sh += 7;
  }
  return r >>> 0;
}
function skip(buf, s, w) {
  if (w === 0) readVarint(buf, s);
  else if (w === 1) s.pos += 8;
  else if (w === 2) s.pos += readVarint(buf, s);
  else if (w === 5) s.pos += 4;
}
function parseVal(buf) {
  const s = { pos: 0 };
  while (s.pos < buf.length) {
    const t = readVarint(buf, s), f = t >>> 3, w = t & 7;
    if (f === 1 && w === 2) {
      const n = readVarint(buf, s);
      return buf.subarray(s.pos, s.pos + n).toString("utf8");
    }
    skip(buf, s, w);
  }
  return null;
}
function extractOceanGeom(buf) {
  const s = { pos: 0 };
  const chunks = [];
  while (s.pos < buf.length) {
    const t = readVarint(buf, s), f = t >>> 3, w = t & 7;
    if (f === 3 && w === 2) {
      const len = readVarint(buf, s);
      const lb = buf.subarray(s.pos, s.pos + len);
      s.pos += len;
      const ls = { pos: 0 };
      let name = "";
      const keys = [], vals = [], feats = [];
      while (ls.pos < lb.length) {
        const lt = readVarint(lb, ls), lf = lt >>> 3, lw = lt & 7;
        if (lf === 1 && lw === 2) { const n = readVarint(lb, ls); name = lb.subarray(ls.pos, ls.pos + n).toString("utf8"); ls.pos += n; }
        else if (lf === 2 && lw === 2) { const n = readVarint(lb, ls); feats.push(lb.subarray(ls.pos, ls.pos + n)); ls.pos += n; }
        else if (lf === 3 && lw === 2) { const n = readVarint(lb, ls); keys.push(lb.subarray(ls.pos, ls.pos + n).toString("utf8")); ls.pos += n; }
        else if (lf === 4 && lw === 2) { const n = readVarint(lb, ls); vals.push(parseVal(lb.subarray(ls.pos, ls.pos + n))); ls.pos += n; }
        else skip(lb, ls, lw);
      }
      if (name === "water") {
        for (const fb of feats) {
          const fsCur = { pos: 0 };
          const tags = [];
          let geom = null;
          let type = 0;
          while (fsCur.pos < fb.length) {
            const ft = readVarint(fb, fsCur), ff = ft >>> 3, fw = ft & 7;
            if (ff === 2 && fw === 2) { const n = readVarint(fb, fsCur), end = fsCur.pos + n; while (fsCur.pos < end) tags.push(readVarint(fb, fsCur)); }
            else if (ff === 3 && fw === 0) type = readVarint(fb, fsCur);
            else if (ff === 4 && fw === 2) { const n = readVarint(fb, fsCur); geom = fb.subarray(fsCur.pos, fsCur.pos + n); fsCur.pos += n; }
            else skip(fb, fsCur, fw);
          }
          const props = {};
          for (let i = 0; i + 1 < tags.length; i += 2) props[keys[tags[i]]] = vals[tags[i + 1]];
          if (type === 3 && props.class === "ocean" && geom) chunks.push(geom);
        }
      }
    } else skip(buf, s, w);
  }
  return chunks.length > 0 ? Buffer.concat(chunks) : Buffer.alloc(0);
}

const tjRes = await fetch("https://tiles.openfreemap.org/planet");
if (!tjRes.ok) throw new Error(`TileJSON HTTP ${tjRes.status}`);
const tj = await tjRes.json();
const tpl = tj.tiles[0];
const entries = [];
let totalBytes = 0;
for (let y = 0; y < 4; y++) {
  for (let x = 0; x < 4; x++) {
    const url = tpl.replace("{z}", "2").replace("{x}", String(x)).replace("{y}", String(y));
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Tile z2/${x}/${y} HTTP ${res.status}`);
    const geom = extractOceanGeom(Buffer.from(await res.arrayBuffer()));
    totalBytes += geom.length;
    entries.push(`  "${geom.toString("base64")}", // z2/${x}/${y} (${geom.length} B)`);
  }
}

const here = path.dirname(fileURLToPath(import.meta.url));
const outPath = path.resolve(here, "../src/terrain/coastline/globalCoastline.ts");
const date = new Date().toISOString().slice(0, 10);
const source = `import { decodeRawOceanGeometry, MVT_DEFAULT_EXTENT, type DecodedOceanTile } from "./mvtOcean.js";

// Bundled z = 2 global ocean polygon geometries (${totalBytes} bytes across 16 tiles,
// 4x4 Web Mercator grid, row-major y * 4 + x), extracted ${date} from OpenFreeMap
// Natural Earth ocean polygons (${tpl}).
// Attribution: OpenFreeMap (https://openfreemap.org), Natural Earth (Public Domain),
// OpenMapTiles, and OpenStreetMap contributors (ODbL).
// Provides instant zero-latency global coastlines at orbital and zoomed-out altitudes;
// higher-detail coastlines stream on demand from OpenFreeMap vector tiles.

export const GLOBAL_COASTLINE_ZOOM = 2;
export const GLOBAL_COASTLINE_TILES_PER_AXIS = 4;

const PACKED_Z2_OCEAN_GEOMS: readonly string[] = [
${entries.join("\n")}
];

function decodeBase64(base64: string): Uint8Array {
  if (base64.length === 0) return new Uint8Array(0);
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

let cachedTiles: readonly DecodedOceanTile[] | null = null;

/** Returns the 16 decoded z = 2 ocean tiles in row-major order (\`y * 4 + x\`). */
export function getGlobalCoastlineTiles(): readonly DecodedOceanTile[] {
  if (cachedTiles) return cachedTiles;
  cachedTiles = PACKED_Z2_OCEAN_GEOMS.map(b64 => decodeRawOceanGeometry(decodeBase64(b64), MVT_DEFAULT_EXTENT));
  return cachedTiles;
}
`;

fs.writeFileSync(outPath, source);
console.log(`Wrote ${outPath} (${totalBytes} raw geometry bytes, ${source.length} source bytes).`);
