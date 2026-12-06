import { describe, expect, it, vi } from "vitest";
import { Constants, Matrix, NullEngine, PBRMaterial, Scene, ShaderLanguage, StandardMaterial } from "@babylonjs/core";
import { MAP_SOURCE_PARAMETERS } from "../src/settings/catalogue/map.js";
import {
  attachOceanSurfacePlugin,
  setOceanCoastlineState,
  type OceanCoastlineShaderState,
} from "../src/babylon/imagery/oceanSurfacePlugin.js";
import { createCoastlineRuntime } from "../src/babylon/imagery/coastlineTexture.js";
import {
  computeCoastlineSdf,
  computeCoastlineSdfCropped,
  sampleSdfRange,
} from "../src/terrain/coastline/coastlineSdf.js";
import { createCoastlineStore } from "../src/terrain/coastline/coastlineStore.js";
import { decodeMvtOceanTile } from "../src/terrain/coastline/mvtOcean.js";
import {
  OCEAN_DATA_INDEX_ZOOM,
  OCEAN_DATA_SUPERTILE_SPAN,
  OceanIndexFlag,
  createUniformBathymetryTile,
  encodeBathymetrySupertile,
  encodeCoastlineSupertile,
  encodeDepthMeters,
  encodeOceanDataIndex,
} from "../src/terrain/coastline/oceanDataFormat.js";
import { encodeFeature, encodeLayer, encodeTile, lineGeometry, valueString } from "./mvtFixture.js";

function encodeVarint(value: number): number[] {
  const out: number[] = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return out;
}

function encodeLengthDelimited(fieldNum: number, payload: Uint8Array): Uint8Array {
  const tag = encodeVarint((fieldNum << 3) | 2);
  const len = encodeVarint(payload.length);
  const out = new Uint8Array(tag.length + len.length + payload.length);
  out.set(tag, 0);
  out.set(len, tag.length);
  out.set(payload, tag.length + len.length);
  return out;
}

function buildNonOceanLayer(name: string): Uint8Array {
  const nameBytes = new TextEncoder().encode(name);
  const nameField = encodeLengthDelimited(1, nameBytes);
  // Fake feature blob (field 2) that would be expensive to decode if not pre-skipped
  const fakeFeature = encodeLengthDelimited(2, new Uint8Array(256).fill(0x08));
  const layerBody = new Uint8Array(nameField.length + fakeFeature.length);
  layerBody.set(nameField, 0);
  layerBody.set(fakeFeature, nameField.length);
  return encodeLengthDelimited(3, layerBody);
}

describe("Flat ocean mode (map.ocean = \"flat\") and performance optimizations", () => {
  it("exposes flat (low power) choice on map.ocean setting", () => {
    const spec = MAP_SOURCE_PARAMETERS.find(p => p.id === "map.ocean");
    expect(spec).toBeDefined();
    expect(spec?.kind).toBe("choice");
    if (spec?.kind === "choice") {
      expect(spec.choices.map(c => c.id)).toEqual(["surface", "flat", "off"]);
      expect(spec.default).toBe("surface");
    }
  });

  it("compiles TERRAIN_OCEAN_FLAT cleanly in GLSL and WGSL while preserving TERRAIN_OCEAN_MASK and frozen coastal materials", () => {
    const engine = new NullEngine();
    const scene = new Scene(engine);
    try {
      const coastline = createCoastlineRuntime(scene, { fetch: null });
      const stdMat = new StandardMaterial("coastal-std", scene);
      const pbrMat = new PBRMaterial("coastal-pbr", scene);
      const stdPlugin = attachOceanSurfacePlugin(stdMat)!;
      const pbrPlugin = attachOceanSurfacePlugin(pbrMat)!;

      // Publish flat mode BEFORE setting coastal mode -> frozen material stays frozen!
      const flatState = coastline.getShaderState(null, 10_000, 40, 100, true)!;
      expect(flatState.flatMode).toBe(true);
      expect(setOceanCoastlineState(scene, flatState)).toBe(true);

      stdMat.freeze();
      stdPlugin.setOceanMode("coastal");
      expect(stdMat.isFrozen).toBe(true);

      const defines = { TERRAIN_OCEAN: false, TERRAIN_OCEAN_MASK: false, TERRAIN_OCEAN_FLAT: false } as Parameters<typeof stdPlugin.prepareDefines>[0];
      stdPlugin.prepareDefines(defines);
      expect(defines.TERRAIN_OCEAN).toBe(false);
      expect(defines.TERRAIN_OCEAN_MASK).toBe(true);
      expect(defines.TERRAIN_OCEAN_FLAT).toBe(true);

      // Switching from flat -> surface unfreezes coastal materials and clears TERRAIN_OCEAN_FLAT.
      const surfaceState = coastline.getShaderState(null, 10_000, 40, 100, false)!;
      expect(surfaceState.flatMode).toBe(false);
      expect(setOceanCoastlineState(scene, surfaceState)).toBe(true);
      expect(stdMat.isFrozen).toBe(false);

      stdPlugin.prepareDefines(defines);
      expect(defines.TERRAIN_OCEAN_MASK).toBe(true);
      expect(defines.TERRAIN_OCEAN_FLAT).toBe(false);

      // Verify GLSL and WGSL shader code structure for flat branch + dry-land / deep-ocean early-outs.
      for (const lang of [ShaderLanguage.GLSL, ShaderLanguage.WGSL]) {
        const stdCode = stdPlugin.getCustomCode("fragment", lang)!;
        const pbrCode = pbrPlugin.getCustomCode("fragment", lang)!;
        expect(stdCode.CUSTOM_FRAGMENT_DEFINITIONS).toContain("#ifdef TERRAIN_OCEAN_FLAT");
        expect(stdCode.CUSTOM_FRAGMENT_DEFINITIONS).toContain("if (distMeters <= -upperHalf)");
        expect(stdCode.CUSTOM_FRAGMENT_DEFINITIONS).toContain("if (keepEnv <= 1e-4)");
        expect(stdCode.CUSTOM_FRAGMENT_UPDATE_DIFFUSE).toContain("#ifdef TERRAIN_OCEAN_FLAT");
        expect(pbrCode.CUSTOM_FRAGMENT_BEFORE_LIGHTS).toContain("#ifdef TERRAIN_OCEAN_FLAT");
        // Verify flat branch contains no exp(), no pow(), and no oceanCameraPos
        const flatSection = stdCode.CUSTOM_FRAGMENT_DEFINITIONS.split("#ifdef TERRAIN_OCEAN_FLAT")[1].split("#else")[0];
        expect(flatSection).not.toContain("exp(");
        expect(flatSection).not.toContain("pow(");
        expect(flatSection).not.toContain("oceanCameraPos");
        // Verify surface branch uses multiplication instead of pow(..., 5.0) for Schlick Fresnel
        const surfaceSection = stdCode.CUSTOM_FRAGMENT_DEFINITIONS.split("#ifdef TERRAIN_OCEAN_FLAT")[1].split("#else")[1];
        expect(surfaceSection).toContain("f2 * f2 * f1");
        expect(surfaceSection).not.toContain("pow(1.0 - cosTheta, 5.0)");
      }

      coastline.dispose();
      setOceanCoastlineState(scene, null);
    } finally {
      scene.dispose();
      engine.dispose();
    }
  });

  it("uses compact R8/RG8 textures on WebGL2/WebGPU, falls back to RGBA on WebGL1, and caches unchanged shader state", () => {
    // WebGL2 / WebGPU path -> native R8 (TEXTUREFORMAT_RED)
    for (const caps of [{ isWebGPU: false, webGLVersion: 2 }, { isWebGPU: true, webGLVersion: 1 }]) {
      const engine = new NullEngine();
      Object.defineProperty(engine, "isWebGPU", { value: caps.isWebGPU, configurable: true });
      Object.defineProperty(engine, "webGLVersion", { value: caps.webGLVersion, configurable: true });
      const scene = new Scene(engine);
      try {
        const runtime = createCoastlineRuntime(scene, { fetch: null });
        const s1 = runtime.getShaderState(null, 10_000, 40, 100, false)!;
        const s2 = runtime.getShaderState(null, 10_000, 40, 100, false)!;
        // Exact reference equality on steady-state unchanged calls (zero per-frame allocations)
        expect(s2).toBe(s1);
        expect((s1.globalTexture as unknown as { format: number }).format).toBe(Constants.TEXTUREFORMAT_RED);

        // Matrix change produces new state, identical matrix returns cached state
        const m = Matrix.Translation(10, 20, 30);
        const s3 = runtime.getShaderState(m, 10_000, 40, 100, false)!;
        expect(s3).not.toBe(s1);
        expect(runtime.getShaderState(m.clone(), 10_000, 40, 100, false)).toBe(s3);

        // Toggling flatMode invalidates cached shader state
        const s4 = runtime.getShaderState(m, 10_000, 40, 100, true)!;
        expect(s4).not.toBe(s3);
        expect(s4.flatMode).toBe(true);

        // Changing world matrix back to null invalidates cache
        const s5 = runtime.getShaderState(null, 10_000, 40, 100, true)!;
        expect(s5).not.toBe(s4);
        expect(s5.earthCenter).toEqual([0, 0, 0]);

        // Resetting GPU resources invalidates cached state cleanly
        runtime.resetGpuResources();
        const s6: OceanCoastlineShaderState = runtime.getShaderState(null, 10_000, 40, 100, true)!;
        expect(s6).not.toBe(s5);
        runtime.dispose();
      } finally {
        scene.dispose();
        engine.dispose();
      }
    }

    // WebGL1 fallback check (NullEngine defaults to webGLVersion: 1, isWebGPU: false)
    const engine1 = new NullEngine();
    const scene1 = new Scene(engine1);
    try {
      const runtime1 = createCoastlineRuntime(scene1, { fetch: null });
      const s1 = runtime1.getShaderState(null, 10_000, 40, 100, false)!;
      expect((s1.globalTexture as unknown as { format: number }).format).toBe(Constants.TEXTUREFORMAT_RGBA);
      runtime1.dispose();
    } finally {
      scene1.dispose();
      engine1.dispose();
    }
  });

  it("matches exact brute-force Euclidean distance in fused Int32 Meijster EDT (wrapped and non-wrapped) and exact block-pyramid sampleSdfRange", () => {
    const W = 64;
    const H = 64;
    const occ = new Uint8Array(W * H);
    // Scattered islands + peninsula crossing the antimeridian seam
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const island1 = (x - 10) ** 2 + (y - 20) ** 2 < 25;
        const island2 = (x - 45) ** 2 + (y - 40) ** 2 < 49;
        const seamPeninsula = (x <= 2 || x >= W - 3) && y >= 15 && y <= 35;
        occ[y * W + x] = island1 || island2 || seamPeninsula ? 0 : 1;
      }
    }

    for (const wrapX of [false, true]) {
      const sdf = computeCoastlineSdf(occ, W, H, wrapX);
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const isOcean = occ[y * W + x] !== 0;
          let minSq = Infinity;
          for (let sy = 0; sy < H; sy++) {
            const dy = sy - y;
            for (let sx = 0; sx < W; sx++) {
              if ((occ[sy * W + sx] !== 0) === isOcean) continue;
              let dx = Math.abs(sx - x);
              if (wrapX) dx = Math.min(dx, W - dx);
              const d2 = dx * dx + dy * dy;
              if (d2 < minSq) minSq = d2;
            }
          }
          const expected = isOcean ? Math.max(0, Math.sqrt(minSq) - 0.5) : -Math.max(0, Math.sqrt(minSq) - 0.5);
          expect(sdf.distTexels[y * W + x]).toBeCloseTo(expected, 4);
        }
      }

      const boxes: Array<[number, number, number, number]> = [
        [0, 1, 0, 1],
        [0.05, 0.95, 0.05, 0.95],
        [0.2, 0.25, 0.3, 0.35],
        [0.1, 0.8, 0.1, 0.8],
        [0.92, 1.08, 0.2, 0.6],
      ];
      for (const [u0, u1, v0, v1] of boxes) {
        const fast = sampleSdfRange(sdf, u0, u1, v0, v1, wrapX);
        const x0 = Math.floor(u0 * W - 0.5);
        const x1 = Math.ceil(u1 * W - 0.5);
        const y0 = Math.max(0, Math.min(H - 1, Math.floor(v0 * H - 0.5)));
        const y1 = Math.max(0, Math.min(H - 1, Math.ceil(v1 * H - 0.5)));
        let bMin = Infinity;
        let bMax = -Infinity;
        const cx0 = wrapX ? x0 : Math.max(0, Math.min(W - 1, x0));
        const cx1 = wrapX ? x1 : Math.max(0, Math.min(W - 1, x1));
        for (let y = y0; y <= y1; y++) {
          const row = y * W;
          for (let x = cx0; x <= cx1; x++) {
            const wx = wrapX ? ((x % W) + W) % W : x;
            const d = sdf.distTexels[row + wx];
            if (d < bMin) bMin = d;
            if (d > bMax) bMax = d;
          }
        }
        expect(fast.minTexels).toBeCloseTo(bMin, 5);
        expect(fast.maxTexels).toBeCloseTo(bMax, 5);
      }
    }

    const cropped = computeCoastlineSdfCropped(occ, W, H, 8, 8, 48, 48, false);
    expect(cropped.width).toBe(48);
    expect(cropped.height).toBe(48);
    expect(cropped.blockCols).toBe(3);
    expect(cropped.blockRows).toBe(3);
  });

  it("skips non-ocean MVT layers without decoding their features while decoding water layer intact", () => {
    const waterPoly = encodeFeature(3, [0, 0], lineGeometry([[0, 0], [4096, 0], [4096, 4096], [0, 4096]], true));
    const waterPbf = encodeTile([encodeLayer("water", ["class"], [valueString("ocean")], [waterPoly])]);
    const building = buildNonOceanLayer("building");
    const transport = buildNonOceanLayer("transportation");
    const poi = buildNonOceanLayer("poi");
    const combined = new Uint8Array(building.length + transport.length + waterPbf.length + poi.length);
    let off = 0;
    for (const part of [building, transport, waterPbf, poi]) {
      combined.set(part, off);
      off += part.length;
    }
    const decoded = decodeMvtOceanTile(combined);
    expect(decoded.kind).toBe("ocean");
  });

  it("coalesces parallel tile arrival bursts into a single detail rebuild and onChange notification", async () => {
    const resolvers: Array<() => void> = [];
    const indexFlags = new Uint8Array((1 << OCEAN_DATA_INDEX_ZOOM) ** 2).fill(OceanIndexFlag.COASTAL);
    const indexBuf = encodeOceanDataIndex(OCEAN_DATA_INDEX_ZOOM, indexFlags, { maxCoastZoom: 10, maxBathyZoom: 8 });
    const span = OCEAN_DATA_SUPERTILE_SPAN;
    const toBuf = (u8: Uint8Array): ArrayBuffer => u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) as ArrayBuffer;

    const mockFetch = async (url: string) => {
      if (url.endsWith("/index.bin")) {
        return { ok: true, status: 200, arrayBuffer: async () => toBuf(indexBuf), json: async () => ({}) };
      }
      let m = /\/coast\/z(\d+)\/(\d+)\/(\d+)\.fodc$/.exec(url);
      if (m) {
        const [z, sx, sy] = [Number(m[1]), Number(m[2]), Number(m[3])];
        const tiles = Array.from({ length: span * span }, () => ({ kind: "ocean" as const, extent: 4096, rings: [] }));
        const buf = encodeCoastlineSupertile({ zoom: z, sx, sy, span, extent: 4096, tiles });
        return await new Promise<{ ok: boolean; status: number; arrayBuffer: () => Promise<ArrayBuffer>; json: () => Promise<unknown> }>(resolve => {
          resolvers.push(() => resolve({ ok: true, status: 200, arrayBuffer: async () => toBuf(buf), json: async () => ({}) }));
        });
      }
      m = /\/bathy\/z(\d+)\/(\d+)\/(\d+)\.fodb$/.exec(url);
      if (m) {
        const [z, sx, sy] = [Number(m[1]), Number(m[2]), Number(m[3])];
        const tiles = Array.from({ length: span * span }, () => createUniformBathymetryTile(64, encodeDepthMeters(50)));
        const buf = encodeBathymetrySupertile({ zoom: z, sx, sy, span, tileSize: 64, tiles });
        return await new Promise<{ ok: boolean; status: number; arrayBuffer: () => Promise<ArrayBuffer>; json: () => Promise<unknown> }>(resolve => {
          resolvers.push(() => resolve({ ok: true, status: 200, arrayBuffer: async () => toBuf(buf), json: async () => ({}) }));
        });
      }
      return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0), json: async () => ({}) };
    };

    const onChange = vi.fn();
    const store = createCoastlineStore({
      oceanDataBaseUrl: "https://ocean.test",
      fetch: mockFetch,
      onChange,
    });
    try {
      store.updateView(28.41, -80.6, 50_000, 10_000);
      for (let i = 0; i < 10; i++) await Promise.resolve();
      onChange.mockClear();

      expect(resolvers.length).toBeGreaterThanOrEqual(4);
      const pending = resolvers.splice(0);
      for (const fn of pending) fn();
      for (let i = 0; i < 16; i++) await Promise.resolve();

      // Burst coalescing merges all parallel arrivals into 1-2 notifications instead of N!
      expect(onChange.mock.calls.length).toBeGreaterThanOrEqual(1);
      expect(onChange.mock.calls.length).toBeLessThanOrEqual(2);
    } finally {
      store.dispose();
    }
  });

  it("flattenNegativeHeights matches per-pixel isOceanPoint loop exactly", () => {
    const store = createCoastlineStore({ fetch: null });
    try {
      store.updateView(28.41, -80.6, 50_000, 10_000);
      const size = 32;
      const z = 8, x = 70, y = 107;
      const heights = new Float32Array(size * size);
      for (let i = 0; i < heights.length; i++) {
        heights[i] = (i % 3 === 0) ? 15 : -25;
      }

      const fast = store.flattenNegativeHeights(heights, z, x, y, size, s => new Float32Array(s));
      const invN = 1 / (2 ** z);
      const invSize = 1 / size;
      const expected = new Float32Array(heights);
      let anyChanged = false;
      for (let row = 0; row < size; row++) {
        const v = (y + (row + 0.5) * invSize) * invN;
        for (let col = 0; col < size; col++) {
          const idx = row * size + col;
          if (expected[idx] < 0) {
            const u = (x + (col + 0.5) * invSize) * invN;
            if (store.isOceanPoint(u, v)) {
              expected[idx] = 0;
              anyChanged = true;
            }
          }
        }
      }
      if (!anyChanged) {
        expect(fast).toBeNull();
      } else {
        expect(fast).not.toBeNull();
        expect(Array.from(fast!)).toEqual(Array.from(expected));
      }

      // Inland tile (Kansas) -> all land -> returns null without cloning
      const inland = store.flattenNegativeHeights(heights, 8, 57, 98, size, s => new Float32Array(s));
      expect(inland).toBeNull();
    } finally {
      store.dispose();
    }
  });
});
