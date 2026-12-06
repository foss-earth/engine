# Procedural ocean surface — 5 December 2026

Baseline: engine `2d34b99` (`map.ocean = "off"` vs `map.ocean = "surface"` / `"flat"`).
Source and tests are local changes.

Open-ocean tiles across **all map providers** — both **2D raster basemaps**
(`createRasterTilesRuntime`, atlas and legacy per-tile imagery paths) and
**Google Photorealistic 3D Tiles** (`createTilesRuntime`) — are replaced by a
uniform sea-level (`0 m`) surface shaded under the existing terrain light plugin
without night-light sampling, with a smooth per-pixel vector coastline and
**Beer–Lambert RGB underwater haze** transition driven by a **Streaming Vector
Coastline SDF & Bathymetry** pipeline (`foss-earth/ocean-data` static supertiles
with automatic OpenFreeMap MVT fallback) and live controls in
**Basemap → Source**:
- `map.ocean` (**Ocean surface**): `surface` (`Sea-level surface`, default) / `flat` (`Flat (low power)`) / `off` (`Map tiles`)
- `map.ocean.coastBufferMeters` (**Coastline buffer**): `10,000 m` default (`0–100,000 m`, step `1,000 m`)
- `map.ocean.minFetchDepthMeters` (**Ocean fetch depth**): `100 m` default (`0–500 m`, step `10 m`)
- `map.ocean.waterClarityMeters` (**Water clarity**): `40 m` default (`0–200 m`, step `5 m`)

Land, coasts, shallow underwater shelves above `-minFetchDepthMeters` ASL, tiny
oceanic islands/atolls, and non-sea flat areas (elevated lakes and polders) keep
their full geometry, 3D tiles, and basemap imagery.

## Architecture highlights

### Streaming vector coastline SDF & bathymetry (`src/terrain/coastline/`, `coastlineTexture.ts`, `foss-earth/ocean-data`)

- **Static `foss-earth/ocean-data` supertile streaming (`oceanDataFormat.ts`, `coastlineStore.ts`)**:
  - `FODI` global `z = 8` 2-bit quadtree index (`index.bin`, `16,396 B` raw / `~5 KB` gz global, `110 B` gz sample) classifies every cell as `DEEP_OCEAN`, `INLAND`, `COASTAL`, or `SHALLOW_OPEN_OCEAN` (`< 500 m` deep), and embeds dataset `maxCoastZoom` / `maxBathyZoom` tier ceilings. Pure deep-ocean and inland supertiles synthesize locally with **0 HTTP requests**.
  - `FODC` `4 × 4` delta-varint coastline supertiles (`z ∈ {4, 6, 8, 10, 12}`) and `FODB` `4 × 4` quantized `Uint8` bathymetry supertiles (`z ∈ {4, 6, 8}`, `64 × 64` samples/tile) reduce HTTP requests by 4–16× and payload bytes by 30–50× vs OpenFreeMap MVT.
  - Automatic fallback to bundled `z = 2` global coastline (`globalCoastline.ts`) + free CORS-enabled OpenFreeMap MVT (`https://tiles.openfreemap.org/planet`, tiers `z ∈ {4, 6, 8, 10, 12}`) whenever `oceanDataBaseUrl` is unset or unreachable. `mvtOcean.ts` pre-scans MVT layer headers (`findMvtLayerName`) to skip non-ocean layers (`building`, `transportation`, `poi`, etc.) in O(1) without decoding features or strings.
- **Zero orbital coastline pop & 100 km buffer reach (`coastlineSdf.ts`, `coastlineStore.ts`)**:
  - `COASTLINE_DETAIL_TIERS = [4, 6, 8, 10, 12]`, `DETAIL_STREAM_MAX_ALT_METERS = 25,000 km`: keeps streamed `z = 6` active up to `1,500 km` ASL (eliminating the `600 km` Hawaii orbital pop completely) and `z = 4` through full orbital space.
  - `COASTLINE_SDF_MAX_TEXELS = 64` (`640 × 640` padded occupancy grid with 64-texel halo, `512 × 512` R8 output): covers the maximum `100 km` buffer at all latitudes without clamping.
  - Exact fused `Int32` Meijster 2D EDT with `16 × 16` cache-tiled transpose/combine, zero per-call scratch allocations, and a `16 × 16` min/max block acceleration pyramid (`blockMin` / `blockMax`) for O(blocks) `sampleSdfRange`.
  - Arriving `z = 4` and `z = 6` tiles stamp into the global `512 × 512` SDF (guarded by `globalZ6Stamped` and `globalFodiStamped` so coarser arrivals never overwrite finer detail). Parallel tile arrivals coalesce via microtask scheduling (`scheduleDetailFlush`) with synchronous flush on read so a burst of 6–16 arrivals triggers 1–2 EDT rebuilds instead of 16.
- **Per-pixel Beer–Lambert water haze, Flat Ocean mode & compact GPU textures (`oceanSurfacePlugin.ts`, `coastlineTexture.ts`, `terrainLightPlugin.ts`)**:
  - Three tile modes (`"land"`, `"coastal"`, `"ocean"`) share one fixed UBO and sampler layout (`oceanGlobalSdf`, `oceanDetailSdf`, `oceanDetailDepth`) across both `StandardMaterial` (2D raster, linearised via `DISPLAY_GAMMA`) and unlit `PBRBaseMaterial` (Google 3D Tiles) in WebGPU (WGSL) and WebGL2 (GLSL).
  - Compact single/dual-channel textures on WebGPU and WebGL2 (`TEXTUREFORMAT_RED` zero-copy `256 KB` R8 for global/detail SDF — **4× smaller** than `RGBA8`; `TEXTUREFORMAT_RG` `128 KB` RG8 for `256 × 256` premultiplied `oceanDetailDepth` — **2× smaller** than `RGBA8`), with automatic `TEXTUREFORMAT_RGBA` fallback on WebGL1.
  - `oceanDetailDepth` packs premultiplied `R = valid ? depth : 0`, `G = validMask` so bilinear filtering across loaded/unloaded slot borders recovers exact depths without `0 m` artifacts.
  - In `surface` mode, evaluates RGB Beer–Lambert optical transmittance (`sigma = (3.6, 1.15, 0.55) / clarity`) with multiplication-only Schlick Fresnel (`F0 = 0.02`), uniform-control-flow `fwidth` + dry-land / deep-ocean early-outs (0 `exp()` / `pow()` / depth fetches on dry land and deep sea), and smooth outer `keepEnv = max(1 - bufCut, depthKeep)` cutoff.
  - In `flat` (`Flat (low power)`) mode (`TERRAIN_OCEAN_FLAT` define), keeps the exact same tile culling, `coastBufferMeters`, `minFetchDepthMeters`, and smooth depth/distance color blending at `0 m` ASL while eliminating all Beer–Lambert `exp()`, Fresnel, camera-position uniforms, and `StandardMaterial` gamma `pow()` round-trips, and allowing frozen coastal materials to stay frozen across camera movement.
  - `"ocean"` tiles set `TERRAIN_OCEAN` (bypassing atlas/page-table sampling and night-light sampling completely); `"land"` tiles pay zero ocean shader cost.

### 2D raster basemaps (`createRasterTilesRuntime.ts`)

- **Coastline + bathymetry classification & DEM fallback (`src/terrain/ocean.ts`)**: when `CoastlineRuntime` is wired (default in `createGlobeRuntime`), tiles classify directly into `"ocean"`, `"coastal"`, or `"land"` using exact conservative latitude bounds (`minCosLat` / `maxCosLat` + 1.5-texel safety margin), `coastBufferMeters`, `minFetchDepthMeters`, `16 × 16` SDF and bathymetry block acceleration, and a revision-keyed `classifyTileCache` (max 4096 entries). Without a coastline runtime, falls back to DEM `isSeaSample(h)` (`h === 0 || h < -450`, `z >= 5` Mapterhorn / `z >= 6` AWS Terrarium).
- **Coastal shallow-shelf flattening (`flattenCoastlinePatch`)**: skips all-non-negative grids via cached `WeakMap<Float32Array, boolean>` and flattens negative bathymetry pixels via batch `flattenNegativeHeights` (row-hoisted Mercator mapping + direct SDF texel lookup) while preserving dry below-sea-level land (such as Schiphol `-4 m`).
- **Sea-only flat terrain error**: `knownFlat(tile)` coarsens sea tiles to ellipsoid cell sagitta while keeping non-sea flat areas (Lake Michigan at `177 m`, Schiphol at `-4 m`) at full terrain zoom so `imagerySurface.maxLevelFor(tile)` (`patch.z + 6`) never caps imagery sharpness.
- **Imagery & shader bypass (atlas + legacy per-tile)**: `imagerySelector` terminates sea leaves with `pages: 0`; `createImageryRuntime` skips sea leaves in demand, display build, fallback accounting, and loaded-detail distribution (`isExcluded` in `imageryBinding.ts`); `ImageryAtlasMaterialPlugin` skips page-table and atlas sampling under `!defined(TERRAIN_OCEAN)`.

### Google Photorealistic 3D Tiles (`createTilesRuntime.ts`, `googleOcean.ts`)

- **Coastline SDF + bathymetry + Mapterhorn mask classification**: caches projected Mercator bounds per `Tile` (`WeakMap<Tile, ...>`) so `googleBoundsMercatorRect` runs at most once per Google 3D Tile across coastline revisions, and classifies into `"ocean"`, `"coastal"`, or `"land"` using `coastBufferMeters` and `minFetchDepthMeters` (hemisphere roots with `radius > 600 km` stay `"coastal"` for smooth global ocean masking while continuing normal refinement).
- **Geometric error & sea-level distance clamping (`applyOceanViewError`, `applyViewMeasure`)**: replaces verified open-ocean tiles' `geometricError` with conservative cell sagitta (`googleOceanTileErrorMeters`, 16-segment estimate) and floors camera/focus/anchor/trajectory distance at ellipsoid altitude (`Math.max(1, distance, altMeters)`).
- **Uniform & masked lit sea shader (`oceanSurfacePlugin.ts`)**: attaches `OceanSurfaceMaterialPlugin` unconditionally in fixed plugin order `[OceanSurface (250), TerrainLight (300), TerrainRegionHighlight (400)]` in `handleLoadModel` so all Google `PBRMaterial` instances share one UBO layout.

## Performance audit & optimization benchmarks (CPU & GPU)

Measured on Apple Silicon (Node.js V8) comparing pre-audit baseline against the optimized pipeline (`coastlineSdf.ts`, `coastlineStore.ts`, `mvtOcean.ts`, `coastlineTexture.ts`, `oceanSurfacePlugin.ts`, `createRasterTilesRuntime.ts`, `createTilesRuntime.ts`):

| Operation | Before | After | Speedup / Savings |
| --- | --- | --- | --- |
| Global `512 × 512` SDF build (warm) | 35.16 ms | 16.66 ms | **2.1× faster**, 0 scratch GC |
| `640 × 640 → 512 × 512` exact 2D EDT | 11.47 ms (~8 MB alloc/call) | 9.22 ms (0 alloc/call) | **1.24× faster**, bit-for-bit exact (`maxDiff = 0`) |
| Detail window rebuild (per rebuild) | 16.06 ms | 7.45–11.78 ms | **1.4–2.1× faster** + burst coalescing merges 6–16 parallel tile arrivals into 1–2 rebuilds (up to **~15×** less streaming CPU) |
| Steady-state `updateView` (1,000 calls, same window) | — | 5.76 ms (`0.0058 ms/call`) | O(1) fast-path early return |
| `1,000× classifyTile(z=1, 0, 0)` | 310.38 ms | 17.79 ms cold / 0.17 ms hot | **17.4×** cold / **1,825×** hot |
| `1,000× classifyTile(z=8, 71, 107)` | 13.93 ms | 3.23 ms cold / 0.10 ms hot | **4.3×** cold / **139×** hot |
| `flattenNegativeHeights` (`512 × 512`) | 8.11 ms | 2.91 ms coastal / 2.01 ms ocean | **2.8–4.0× faster** |
| Global + detail SDF GPU textures (WebGPU / WebGL2) | `RGBA8` (`2 × 1 MB`, JS expand loop) | `R8` (`2 × 256 KB`, zero-copy upload) | **4× smaller** VRAM & upload bandwidth |
| Bathymetry `oceanDetailDepth` GPU texture (WebGPU / WebGL2) | `RGBA8` (`256 KB`) | `RG8` (`128 KB`) | **2× smaller** VRAM & upload bandwidth |
| Per-frame `getShaderState` (steady state) | New object per frame | Cached object (`===` short-circuit) | 0 allocations / frame |
| Coastal shader (`surface` vs `flat`) | Unconditional detail+depth fetches, `exp()`, Fresnel `pow()`, gamma `pow()` | Guarded fetches + early-out + `TERRAIN_OCEAN_FLAT` (0 `exp()`, 0 `pow()`, frozen coastal materials stay frozen) | Lowest GPU/CPU cost on phones & integrated GPUs |

## Headless runtime benchmarks (`map.ocean = "off"` vs `"surface"`)

### A. Streaming vector coastline SDF & `foss-earth/ocean-data` (`build/ocean-20261205/bench-coastline.mjs`)

- `foss-earth/ocean-data` sample build (`Hawaii + Great Bahama Bank + Cape Canaveral`, `z ∈ {4, 6, 8}`): `index.bin` `16.0 KB` raw / `110 B` gz; 12 FODC supertiles (max `0.43 KB` gz); 12 FODB supertiles (max `9.75 KB` gz); total `233.5 KB` raw / `30.9 KB` gz.

Headless `NullEngine` (`1280×720`) zoomed-out coastal, orbital, Hawaii, Great Bahama Bank, and inland views with `CoastlineRuntime` active:

| View | Terrain leaves (max z) | Ocean / Coastal / Land leaves | DEM reqs | Imagery detail reqs (`z > 2`) | Coastline / ocean-data fetches |
| --- | --- | --- | --- | --- | --- |
| C1. Cape Canaveral 135 km ASL `h073° p55°` (`off`) | 76 (`z <= 9`) | 0 / 0 / 76 | 98 | 102 | 0 |
| C1. Cape Canaveral 135 km ASL `h073° p55°` (`MVT z = 8`, `buf = 0 m`) | 73 (`z <= 9`) | 13 / 57 / 3 | 94 | **12 (−88.2%)** | 18 MVT |
| C1. Cape Canaveral 135 km ASL `h073° p55°` (`MVT z = 8`, `buf = 10 km`) | 73 (`z <= 9`) | 13 / 57 / 3 | 94 | **21 (−79.4%)** | 18 MVT |
| C1. Cape Canaveral 135 km ASL `h073° p55°` (`ocean-data`, `buf = 10 km`, `depth = -100 m`) | **64 (`z <= 9`)** | 34 / 27 / 3 | **82** | **59** (shelf preserved, deep Atlantic culled) | **5 reqs (`4.94 KB gz`, −72% reqs vs MVT)** |
| C2. Orbital Pacific 800 km ASL (`off`) | 64 (`z <= 6`) | 0 / 0 / 64 | 83 | 153 | 0 |
| C2. Orbital Pacific 800 km ASL (`ocean-data`, `buf = 10 km`) | **28 (`z <= 5`, −56.3%)** | 23 / 5 / 0 | **34 (−59.0%)** | **4 (−97.4%)** | 5 reqs (`1.09 KB gz`, `detailZ = 6`) |
| C3. Minneapolis 20 km ASL inland control (`off` → `on`) | 109 → 109 (0%) | 0 / 0 / 109 → 1 / 37 / 71 | 158 → 158 (0%) | 187 → 187 (0%) | **0** (`detailZ = null`) |
| C4. Hawaii 849 km ASL `h314° p41°` (`ocean-data z = 6`, `buf = 10 km`, `depth = -100 m`) | 46 (`z <= 6`) | 42 / 4 / 0 | 58 | 16 | **7 reqs (`1.34 KB gz`, `detailZ = 6`, zero orbital pop)** |
| C5. Great Bahama Bank 135 km ASL (`ocean-data`, `buf = 0 m`, `depth = 0 m`) | 58 (`z <= 9`) | 29 / 29 / 0 | 74 | 30 | 6 reqs (`14.60 KB gz`, `bathy = true`) |
| C5. Great Bahama Bank 135 km ASL (`ocean-data`, `buf = 0 m`, `depth = -100 m`) | 58 (`z <= 9`) | 26 / 32 / 0 | 74 | **99** (+69 shallow bank tiles preserved for water haze) | 6 reqs (`14.60 KB gz`, `bathy = true`) |

### B. Google Photorealistic 3D Tiles (`build/ocean-20261205/bench-google.mjs`)

Measured against built `engine/dist` with headless Babylon `NullEngine`
(`1280×720`, `errorTarget = 20 px`, synthetic ECEF quadtree matching Google 3D
Tiles hierarchy depth and geometric error, backed by `z = 5` Mapterhorn mask
grids):

| View | Visible leaves / `.glb` tiles | Max level | Finest radius | Sea leaves | `z = 5` mask tiles (~52 B ea) | Worst loaded error (px) |
| --- | --- | --- | --- | --- | --- | --- |
| G1. Pacific Ocean 1 km alt (desktop) | 32 → 4 (−87.5%) | 12 → 2 | 0.3 → 292.6 km | 0 → 4 | 0 → 6 | 19.75 → 16.90 |
| G2. Pacific Ocean 10 km alt (cruise) | 24 → 4 (−83.3%) | 8 → 2 | 4.6 → 297.5 km | 0 → 4 | 0 → 6 | 18.15 → 6.48 |
| G3. Pacific Ocean 100 m alt (wave-skim) | 4 → 4 (0%) | 12 → 4 | 0.3 → 73.4 km | 0 → 4 | 0 → 6 | ∞ → 10.37 |
| G4. Pacific Ocean 2 km alt (`robustOrbitLOD`) | 32 → 4 (−87.5%) | 11 → 3 | 0.6 → 146.6 km | 0 → 4 | 0 → 6 | 19.53 → 2.09 |
| G5. Minneapolis 1 km alt (inland control) | 32 → 32 (0%) | 12 → 12 | 0.3 → 0.3 km | 0 → 0 | 0 → 8 | 15.74 → 15.74 |
| G6. Maldives 1 km alt (+2 m pixel atoll) | 36 → 14 (−61.1%) | 12 → 11 | 0.3 → 0.6 km | 0 → 6 | 0 → 1 | 18.34 → 18.34 |

### C. 2D raster basemaps (`build/ocean-20261205/bench.mjs`)

Measured against built `engine/dist` with headless Babylon `NullEngine`,
`1280×720` desktop (and `390×844` phone in view 2b), `reselectWhileMoving = 0`,
comparing `map.ocean = "off"` against `map.ocean = "surface"` across all six
acceptance views from the proposal (with per-provider `z = 5` Mapterhorn /
`z = 6` AWS Terrarium minimum classification zoom):

Modes:
- `warm-dem`: elevation cache warmed before switching to the target basemap
  (isolates imagery streaming & binding).
- `zoom-in`: settled at 600 km orbital overview (`z = 2..5` DEM resident), then
  zoomed to 1 km at 65° pitch (measures incremental DEM + imagery requests).
- `cold`: direct cold jump to the target view.

| View | Terrain leaves (max z) | Triangles | DEM reqs | Imagery detail reqs (`z > 2`) | Imagery leaves / nodes | Pinned atlas pages | Page-table blocks | Center height |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1. Minneapolis (land relief) | 88 (z15) → 88 (z15) | 720,896 → 720,896 | 182 → 182 | 48 → 48 | 47 / 184 → 47 / 184 | 61 → 61 | 11 → 11 | 279.4 m → 279.4 m |
| 2a. OSM Pacific 1 km 65° desktop (warm DEM) | 85 (z16) → 40 (z6) | 696,320 → 327,680 (−52.9%) | 0 → 0 | 76 → 2 (−97.4%) | 78 / 228 → 5 / 44 (−80.7% nodes) | 92 → 18 (−80.4%) | 10 → 0 (−100%) | 0 m → −1.7 m* |
| 2b. OSM Pacific 1 km 65° phone (warm DEM) | 64 (z16) → 31 (z6) | 524,288 → 253,952 (−51.6%) | 0 → 0 | 30 → 0 (−100%) | 31 / 140 → 2 / 28 (−80.0% nodes) | 46 → 16 (−65.2%) | 6 → 0 (−100%) | 0 m → −1.7 m* |
| 2c. OSM Pacific 10 km 45° (warm DEM) | 94 (z13) → 40 (z5) | 770,048 → 327,680 (−57.4%) | 0 → 0 | 112 → 4 (−96.4%) | 113 / 300 → 7 / 52 (−82.7% nodes) | 128 → 20 (−84.4%) | 13 → 0 (−100%) | 0 m → −6.0 m* |
| 2d. OSM Pacific 2 km nadir (warm DEM) | 115 (z15) → 43 (z6) | 942,080 → 352,256 (−62.6%) | 0 → 0 | 103 → 3 (−97.1%) | 105 / 316 → 7 / 48 (−84.8% nodes) | 119 → 19 (−84.0%) | 15 → 0 (−100%) | 0 m → −1.7 m* |
| 3a. AWS Terrarium Pacific 1 km 65° (zoom-in) | 67 (z13) → 40 (z6) | 548,864 → 327,680 (−40.3%) | 41 → 5 (−87.8%) | 67 → 1 (−98.5%) | 63 / 184 → 5 / 48 (−73.9% nodes) | 77 → 18 (−76.6%) | 7 → 0 (−100%) | −4000 m → −1.7 m* |
| 3b. AWS Terrarium Pacific 1 km 65° (cold) | 67 (z13) → 40 (z6) | 548,864 → 327,680 (−40.3%) | 126 → 126 | 64 → 2 (−96.9%) | 63 / 184 → 5 / 48 (−73.9% nodes) | 77 → 18 (−76.6%) | 7 → 0 (−100%) | −4000 m → −1.7 m* |
| 4a. Mapterhorn+USGS Pacific 1 km 65° (zoom-in) | 82 (z16) → 40 (z6) | 671,744 → 327,680 (−51.2%) | 61 → 5 (−91.8%) | 19 → 1 (−94.7%) | 19 / 128 → 5 / 44 (−65.6% nodes) | 33 → 18 (−45.5%) | 5 → 0 (−100%) | 0 m → −1.7 m* |
| 4b. Mapterhorn+USGS Pacific 1 km 65° (warm DEM) | 85 (z16) → 40 (z6) | 696,320 → 327,680 (−52.9%) | 0 → 0 | 18 → 2 (−88.9%) | 19 / 128 → 5 / 44 (−65.6% nodes) | 33 → 18 (−45.5%) | 4 → 0 (−100%) | 0 m → −1.7 m* |
| 5. Lake Michigan (177 m flat) | 97 (z15) → 97 (z15) | 794,624 → 794,624 | 194 → 194 | 56 → 56 | 55 / 220 → 55 / 220 | 69 → 69 | 11 → 11 | 177 m → 177 m |
| 6a. Schiphol (−4 m dry land) | 85 (z14) → 85 (z14) | 696,320 → 696,320 | 182 → 182 | 88 → 88 | 78 / 264 → 78 / 264 | 93 → 93 | 11 → 11 | −4 m → −4 m |
| 6b. Maldives (+2 m islet) | 100 (z15) → 100 (z15) | 819,200 → 819,200 | 170 → 170 | 47 → 47 | 41 / 184 → 41 / 184 | 57 → 57 | 13 → 13 | 0 m → 0 m |

\* `sampleHeight` reads the rendered triangle mesh chord of a coarse `z = 6` or `z = 5` sea-level sphere patch (its ellipsoid sagitta at the cell midpoint is `−1.7 m` at `z = 6` and `−6.0 m` at `z = 5`). Decoded-grid contact queries (`robustOrbitLOD`) read exact `0.0 m`.

### Atlas memory impact (2D raster basemaps)

At `SLOT_BYTES = 442,368` bytes per 288² RGBA+mip atlas page (`src/settings/catalogue/loading.ts`):

- View 2a (OSM Pacific desktop): pinned pages drop `92 → 18` (**74 pages / ~32.7 MB** of atlas capacity freed; the remaining 16–20 pages are the pinned `z0–z2` root tiles).
- View 2c (OSM Pacific 10 km 45°): pinned pages drop `128 → 20` (**108 pages / ~47.8 MB** freed).
- View 2d (OSM Pacific 2 km nadir): pinned pages drop `119 → 19` (**100 pages / ~44.2 MB** freed).
- All open-ocean views drop page-table blocks to **0 (−100%)** and eliminate `89%–100%` of non-root imagery tile downloads.

## Real Mapterhorn tile verification (tiny islands)

Live Mapterhorn tiles decoded via `decodeTerrarium` and tested with `isAllSeaGrid`:

| Location | Zooms sampled | Non-zero sample counts | `isAllSeaGrid` |
| --- | --- | --- | --- |
| Maldives (`4.175° N, 73.509° E`) | `z4, z5, z6, z8` | `z4`: 61,737; `z5`: 14,085; `z6`: 117 (max 7 m); `z8`: 181 (max 12 m) | `false` at all levels |
| Clipperton Atoll (`10.3° N, 109.217° W`, 1.7 km²) | `z4, z5, z6, z8` | `z4`: 34,609; `z5`: 1 (min −1 m); `z6`: 3; `z8`: 85 (max 2 m) | `false` at all levels |

## Scope of measurement

These are deterministic headless `NullEngine` counter measurements and Node.js V8 CPU micro-benchmarks (requests, leaves, triangles, selection nodes, atlas pages, page-table blocks, sampled heights, coastline/ocean-data fetches & gzipped byte budgets, EDT/classification timings, and Google 3D Tiles leaf/level counts). Live GPU frame-time, bandwidth, and power measurements require a real browser GPU run (see `docs/docs/validation/README.md`).

## Reproduce

```sh
cd ../ocean-data && npm run build:sample && npm run verify
cd ../engine && npm run build && npm run test:consumer
npx vitest run tests/oceanPerfAndFlat.test.ts tests/coastlineOcean.test.ts tests/ocean.test.ts tests/googleOcean.test.ts tests/oceanDataFormat.test.ts tests/oceanDataStreaming.test.ts tests/terrainLightPlugin.test.ts tests/createGlobeSurfaceReadiness.test.ts
```
