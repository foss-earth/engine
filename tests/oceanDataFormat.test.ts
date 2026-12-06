import { describe, expect, it } from "vitest";
import {
  OCEAN_DATA_BATHY_TILE_SIZE,
  OCEAN_DATA_SUPERTILE_SPAN,
  OceanIndexFlag,
  createBathymetryTile,
  createUniformBathymetryTile,
  decodeBathymetrySupertile,
  decodeCoastlineSupertile,
  decodeDepthMeters,
  decodeOceanDataIndex,
  encodeBathymetrySupertile,
  encodeCoastlineSupertile,
  encodeDepthMeters,
  encodeOceanDataIndex,
  queryOceanIndexCell,
  queryOceanIndexRange,
} from "../src/terrain/coastline/oceanDataFormat.js";
import type { DecodedOceanTile } from "../src/terrain/coastline/mvtOcean.js";

describe("oceanDataFormat depth curve", () => {
  it("maps land and non-finite input to 0 and saturates abyssal depths at 255", () => {
    expect(encodeDepthMeters(0)).toBe(0);
    expect(encodeDepthMeters(-5)).toBe(0);
    expect(encodeDepthMeters(Number.NaN)).toBe(0);
    expect(encodeDepthMeters(Number.POSITIVE_INFINITY)).toBe(0);
    expect(encodeDepthMeters(3_200)).toBe(255);
    expect(encodeDepthMeters(11_000)).toBe(255);
    expect(decodeDepthMeters(0)).toBe(0);
    expect(decodeDepthMeters(255)).toBe(4_000);
    expect(decodeDepthMeters(Number.NaN)).toBe(0);
  });

  it("keeps 0.5 m precision to 90 m and 5 m precision to 390 m", () => {
    for (let d = 0.5; d <= 90; d += 0.25) {
      expect(Math.abs(decodeDepthMeters(encodeDepthMeters(d)) - d)).toBeLessThanOrEqual(0.25 + 1e-9);
    }
    for (let d = 91; d <= 390; d += 1) {
      expect(Math.abs(decodeDepthMeters(encodeDepthMeters(d)) - d)).toBeLessThanOrEqual(2.5 + 1e-9);
    }
    // The -100 m fetch cutoff is exactly representable.
    expect(decodeDepthMeters(encodeDepthMeters(100))).toBe(100);
  });

  it("is monotonic in both directions (bilinear filtering of codes stays ordered)", () => {
    let prev = -1;
    for (let c = 0; c <= 255; c++) {
      const d = decodeDepthMeters(c);
      expect(d).toBeGreaterThan(prev);
      prev = d;
    }
    let prevCode = 0;
    for (let d = 0; d <= 5_000; d += 3.7) {
      const c = encodeDepthMeters(d);
      expect(c).toBeGreaterThanOrEqual(prevCode);
      prevCode = c;
    }
  });
});

describe("FODI global index", () => {
  const zoom = 4;
  const n = 1 << zoom;
  const flags = new Uint8Array(n * n);
  for (let i = 0; i < flags.length; i++) flags[i] = i % 4;

  it("round-trips 2-bit flags, max zoom hints, and wraps x / clamps y", () => {
    const buf = encodeOceanDataIndex(zoom, flags);
    expect(buf.byteLength).toBe(12 + (n * n) / 4);
    const idx = decodeOceanDataIndex(buf)!;
    expect(idx.zoom).toBe(zoom);
    expect(idx.tilesPerAxis).toBe(n);
    expect(idx.maxCoastZoom).toBe(0);
    expect(idx.maxBathyZoom).toBe(0);
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        expect(queryOceanIndexCell(idx, x, y)).toBe(flags[y * n + x]);
      }
    }
    expect(queryOceanIndexCell(idx, -1, 0)).toBe(flags[n - 1]);
    expect(queryOceanIndexCell(idx, n, 0)).toBe(flags[0]);
    expect(queryOceanIndexCell(idx, 0, 99)).toBe(flags[(n - 1) * n]);

    const hintedBuf = encodeOceanDataIndex(zoom, flags, { maxCoastZoom: 8, maxBathyZoom: 6 });
    expect(hintedBuf.byteLength).toBe(buf.byteLength);
    const hinted = decodeOceanDataIndex(hintedBuf)!;
    expect(hinted.maxCoastZoom).toBe(8);
    expect(hinted.maxBathyZoom).toBe(6);
  });

  it("summarizes ranges across the antimeridian", () => {
    const f = new Uint8Array(n * n).fill(OceanIndexFlag.DEEP_OCEAN);
    f[3 * n + (n - 1)] = OceanIndexFlag.COASTAL; // easternmost column
    f[3 * n + 0] = OceanIndexFlag.INLAND; // westernmost column
    const idx = decodeOceanDataIndex(encodeOceanDataIndex(zoom, f))!;
    const v0 = 3 / n;
    const v1 = 4 / n;
    const wrap = queryOceanIndexRange(idx, (n - 1) / n, (n + 1) / n, v0, v1);
    expect(wrap.hasCoastal).toBe(true);
    expect(wrap.hasInland).toBe(true);
    const east = queryOceanIndexRange(idx, (n - 1) / n, 1, v0, v1);
    expect(east.hasCoastal).toBe(true);
    expect(east.hasInland).toBe(false);
    const open = queryOceanIndexRange(idx, 5 / n, 8 / n, 8 / n, 10 / n);
    expect(open).toEqual({ hasDeepOcean: true, hasInland: false, hasCoastal: false, hasShallowOcean: false });
  });

  it("rejects bad magic, version, zoom, and truncated payloads", () => {
    const buf = encodeOceanDataIndex(zoom, flags);
    expect(decodeOceanDataIndex(buf.slice(0, 11))).toBeNull();
    expect(decodeOceanDataIndex(buf.slice(0, buf.length - 1))).toBeNull();
    const badMagic = buf.slice(); badMagic[0] = 0;
    expect(decodeOceanDataIndex(badMagic)).toBeNull();
    const badVersion = buf.slice(); badVersion[4] = 9;
    expect(decodeOceanDataIndex(badVersion)).toBeNull();
    const badZoom = buf.slice(); badZoom[5] = 11;
    expect(decodeOceanDataIndex(badZoom)).toBeNull();
    expect(() => encodeOceanDataIndex(0, new Uint8Array(1))).toThrow(RangeError);
    expect(() => encodeOceanDataIndex(zoom, new Uint8Array(3))).toThrow(RangeError);
  });
});

describe("FODC coastline supertile", () => {
  const span = OCEAN_DATA_SUPERTILE_SPAN;
  const coastal: DecodedOceanTile = {
    extent: 4096,
    kind: "coastal",
    rings: [
      new Int16Array([-64, -64, 4160, -64, 4160, 4160, -64, 4160]),
      new Int16Array([1000, 1000, 1000, 3000, 3000, 3000, 3000, 1000]),
    ],
  };
  const tiles: DecodedOceanTile[] = [];
  for (let i = 0; i < span * span; i++) {
    tiles.push(i === 5 ? coastal : i % 2 === 0 ? { extent: 4096, rings: [], kind: "ocean" } : { extent: 4096, rings: [], kind: "land" });
  }

  it("round-trips land/ocean/coastal tiles including negative padded coordinates", () => {
    const buf = encodeCoastlineSupertile({ zoom: 8, span, extent: 4096, sx: 17, sy: 26, tiles });
    const st = decodeCoastlineSupertile(buf)!;
    expect(st).not.toBeNull();
    expect(st.zoom).toBe(8);
    expect(st.sx).toBe(17);
    expect(st.sy).toBe(26);
    expect(st.tiles.length).toBe(span * span);
    for (let i = 0; i < tiles.length; i++) {
      expect(st.tiles[i].kind).toBe(tiles[i].kind);
    }
    expect(Array.from(st.tiles[5].rings[0])).toEqual(Array.from(coastal.rings[0]));
    expect(Array.from(st.tiles[5].rings[1])).toEqual(Array.from(coastal.rings[1]));
    // Delta-varint keeps a 2-ring coastal tile + 15 flag-only tiles tiny.
    expect(buf.byteLength).toBeLessThan(64);
  });

  it("returns null for every truncation, corrupt kinds, and non-canonical 5th varint bytes without throwing", () => {
    const buf = encodeCoastlineSupertile({ zoom: 8, span, extent: 4096, sx: 0, sy: 0, tiles });
    for (let len = 0; len < buf.length; len++) {
      expect(decodeCoastlineSupertile(buf.slice(0, len))).toBeNull();
    }
    const badKind = buf.slice(); badKind[16] = 7;
    expect(decodeCoastlineSupertile(badKind)).toBeNull();
    const badSpan = buf.slice(); badSpan[6] = 0;
    expect(decodeCoastlineSupertile(badSpan)).toBeNull();

    // Inject a 5-byte varint with high bits set in the 5th byte (0x10 > 0x0f) for ringCount on tile 0.
    const badVarint = new Uint8Array(16 + 1 + 5 + 15);
    badVarint.set(buf.subarray(0, 16), 0);
    badVarint[16] = 2; // coastal
    badVarint[17] = 0x80;
    badVarint[18] = 0x80;
    badVarint[19] = 0x80;
    badVarint[20] = 0x80;
    badVarint[21] = 0x10;
    expect(decodeCoastlineSupertile(badVarint)).toBeNull();
  });

  it("survives random fuzz input", () => {
    let seed = 12345;
    const rand = (): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    for (let iter = 0; iter < 500; iter++) {
      const len = 16 + Math.floor(rand() * 200);
      const buf = new Uint8Array(len);
      for (let i = 0; i < len; i++) buf[i] = Math.floor(rand() * 256);
      buf[0] = 0x46; buf[1] = 0x4f; buf[2] = 0x44; buf[3] = 0x43; buf[4] = 1;
      expect(() => decodeCoastlineSupertile(buf)).not.toThrow();
    }
  });
});

describe("FODB bathymetry supertile", () => {
  const span = OCEAN_DATA_SUPERTILE_SPAN;
  const size = OCEAN_DATA_BATHY_TILE_SIZE;

  it("collapses uniform tiles to 2 bytes and round-trips gradients", () => {
    const gradient = new Uint8Array(size * size);
    for (let i = 0; i < gradient.length; i++) gradient[i] = (i % size) * 4;
    const tiles = [];
    for (let i = 0; i < span * span; i++) {
      tiles.push(i === 0 ? createBathymetryTile(size, gradient) : createUniformBathymetryTile(size, i === 1 ? 0 : 255));
    }
    const buf = encodeBathymetrySupertile({ zoom: 6, span, tileSize: size, sx: 3, sy: 7, tiles });
    expect(buf.byteLength).toBe(16 + (1 + size * size) + (span * span - 1) * 2);
    const st = decodeBathymetrySupertile(buf)!;
    expect(st.tileSize).toBe(size);
    expect(st.tiles[0].uniformCode).toBeNull();
    expect(Array.from(st.tiles[0].samples!)).toEqual(Array.from(gradient));
    expect(st.tiles[0].minCode).toBe(0);
    expect(st.tiles[0].maxCode).toBe((size - 1) * 4);
    expect(st.tiles[1].uniformCode).toBe(0);
    expect(st.tiles[2].uniformCode).toBe(255);
    // createBathymetryTile collapses a constant grid.
    expect(createBathymetryTile(size, new Uint8Array(size * size).fill(42)).uniformCode).toBe(42);
  });

  it("rejects truncated / corrupt input and invalid encoder input", () => {
    const tiles = Array.from({ length: span * span }, () => createUniformBathymetryTile(size, 10));
    const buf = encodeBathymetrySupertile({ zoom: 8, span, tileSize: size, sx: 0, sy: 0, tiles });
    for (let len = 0; len < buf.length; len++) {
      expect(decodeBathymetrySupertile(buf.slice(0, len))).toBeNull();
    }
    const badMode = buf.slice(); badMode[16] = 2;
    expect(decodeBathymetrySupertile(badMode)).toBeNull();
    const badSize = buf.slice(); badSize[7] = 200;
    expect(decodeBathymetrySupertile(badSize)).toBeNull();
    expect(() => encodeBathymetrySupertile({ zoom: 8, span, tileSize: size, sx: 0, sy: 0, tiles: tiles.slice(1) })).toThrow(RangeError);
    expect(() => createBathymetryTile(size, new Uint8Array(3))).toThrow(RangeError);
  });
});
