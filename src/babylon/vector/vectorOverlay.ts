import {
  Color3, Mesh, PointerEventTypes, StandardMaterial, TransformNode, Vector3, VertexData,
  type Camera, type Matrix, type Scene,
} from "@babylonjs/core";
import { geodeticToEcef } from "../../camera/cameraMath.js";
import { worldViewportClientRect } from "../../browser/worldViewport.js";
import { projectEcefToClient } from "../anchorPan.js";
import { coveredWorldClips } from "../uiOcclusion.js";
import { DEFAULT_BOOTSTRAP_PLACES, type BootstrapPlace } from "../../vector/bootstrap.js";
import { createVectorClient, type VectorClient, type VectorFetch, type VectorLoadError, type VectorTileDecoder } from "../../vector/client.js";
import { extractContoursFromHeightGrid, type ContourLabel } from "../../vector/contours.js";
import { declutter, type ScreenLabel } from "../../vector/declutter.js";
import {
  anyLabelEnabled,
  buildingsShown,
  resolvedLabelAirports,
  resolvedLabelContours,
  resolvedLabelNatural,
  resolvedLabelPlaces,
  resolvedLabelRoads,
  resolvedLabelWater,
  vectorContentEnabled,
  vectorMvtEnabled,
  type VectorFlags,
} from "../../vector/flags.js";
import {
  buildAerowayMeshes, buildBoundaryMeshes, buildBuildingMeshes, buildContourMeshes,
  buildParkMeshes, buildPlssMeshes, buildRoadMeshes, buildWaterOutlineMeshes,
  buildWaterwayMeshes, vertexCount,
} from "../../vector/geometry.js";
import { createHeightField } from "../../vector/heightField.js";
import type { MapPoint } from "../../vector/openMapTiles.js";
import {
  createStaticGnisClient, createStaticPlssClient,
  type GnisFeature, type PlssTileData, type StaticTopoTileClient,
} from "../../vector/staticTopoClient.js";
import {
  densityBudget, labelColorCss, labelFontPx, labelItalic, placePriority, placeTier, placeVisible,
  poiColor, poiPriority, poiVisible, roadNamePriority, roadNameVisible, tierQuotas,
  type ContourUnits, type LabelTier, type RoadKind, type VectorStyleTheme,
} from "../../vector/style.js";
import {
  facesCamera, idealZoom, MAX_MERCATOR_LAT, metersPerPixel, selectVectorTiles, tileBounds,
  tilePointToLonLat, viewEye,
  type Ecef, type TileCoord, type VectorView,
} from "../../vector/tileMath.js";
import {
  createScreenSymbolRenderer,
  type ScreenLabelDrawItem,
  type ScreenPoiDrawItem,
} from "./screenSymbolRenderer.js";

const DEG = Math.PI / 180;
const LAYOUT_THROTTLE_MS = 60;
const FADE_IN_MS = 200;
const FADE_OUT_MS = 160;
const ICON_PX = 18;
const CONTOUR_GRID_COARSE = 17;
const CONTOUR_GRID_FINE = 21;
const CONTOUR_GRID_MAX = CONTOUR_GRID_FINE;

export interface VectorOverlayStats {
  revision: number;
  fetchesStarted: number;
  inflight: number;
  residentTiles: number;
  bytes: number;
  roadVertices: number;
  railwayVertices: number;
  trailVertices: number;
  aerowayVertices: number;
  borderVertices: number;
  buildingVertices: number;
  contourVertices: number;
  hydroVertices: number;
  parkVertices: number;
  plssVertices: number;
  labels: number;
  pois: number;
}

export interface VectorPoiInfo {
  id: string;
  name: string;
  class: string;
  subclass: string;
  rank: number;
  latDeg: number;
  lonDeg: number;
}

export interface VectorOverlay {
  update(nowMs: number): void;
  setSuspended(suspended: boolean): void;
  setProvider?(providerId: string): void;
  invalidate(): void;
  revision(): number;
  stats(): VectorOverlayStats;
  /** Returns POI metadata under `(clientX, clientY)` if a rendered POI badge is hit. */
  hitPoiAt?(clientX: number, clientY: number): VectorPoiInfo | null;
  dispose(): void;
}

export interface VectorOverlayOptions {
  scene: Scene;
  parent: TransformNode | null;
  canvas: HTMLCanvasElement | null;
  requestRender: () => void;
  sampleHeight: (latDeg: number, lonDeg: number) => number | null;
  preciseHeight: () => boolean;
  surfaceRevision: () => number;
  batchSamples?: (run: () => void) => void;
  onDownloadBytes?: (bytes: number) => void;
  onLoadError?: (info: VectorLoadError) => void;
  getView: (out: VectorView) => boolean;
  getFlags: (out: VectorFlags) => void;
  isSuspended: () => boolean;
  getCamera: () => Camera | null;
  getWorldMatrix: () => Matrix | null;
  nowMs: () => number;
  after: (callback: () => void, delayMs: number) => () => void;
  fetch?: VectorFetch;
  /** Optional off-main-thread MVT decoder (e.g. Worker pool). */
  decodeTile?: VectorTileDecoder;
  /** Optional provider ID from `VECTOR_PROVIDERS` (defaults to `openfreemap`). */
  providerId?: string;
  /** Optional override for global coarse + polar bootstrap places. */
  bootstrapPlaces?: readonly BootstrapPlace[];
  /** Optional override for viewport-local UI exclusion rects (defaults to `coveredWorldClips`). */
  getUiExclusions?: (viewportWidthCss: number, viewportHeightCss: number) => readonly ScreenLabel[];
  /** Optional override for the manifest-gated GNIS landform static tile client. */
  gnisClient?: StaticTopoTileClient<GnisFeature[]>;
  /** Optional override for the manifest-gated BLM PLSS static tile client. */
  plssClient?: StaticTopoTileClient<PlssTileData>;
}

interface LayerBucket {
  meshes: Mesh[];
  sig: string;
  vertices: number;
}

interface TileVisual {
  key: string;
  tile: TileCoord;
  node: TransformNode;
  roads: LayerBucket;
  railways: LayerBucket;
  trails: LayerBucket;
  aeroways: LayerBucket;
  borders: LayerBucket;
  hydrography: LayerBucket;
  parks: LayerBucket;
  contours: LayerBucket;
  plss: LayerBucket;
  buildings: LayerBucket;
  contourLabels: ContourLabel[];
  contourExtent: number;
  /** Cached terrain height field for this tile, invalidated when `surface` shifts. */
  field: ((lat: number, lon: number) => number) | null;
  fieldSurface: number;
  fieldPrecise: boolean;
  surface: number;
  contourSurface: number;
  /** lat, lon, height at the corners and the centre, from the mesh that is on screen. */
  probe: Float64Array;
  contourProbe: Float64Array;
}

interface PlacedLabel {
  id: string;
  name: string;
  fontPx: number;
  colorCss: string;
  italic: boolean;
  widthCss: number;
  heightCss: number;
  anchor: Ecef;
  offsetYCss: number;
  opacity: number;
  targetOpacity: number;
  lastUpdatedMs: number;
}

interface PoiEntry {
  id: string;
  info: VectorPoiInfo;
  color: readonly [number, number, number, number];
  anchor: Ecef;
  screenX: number;
  screenY: number;
  opacity: number;
  targetOpacity: number;
  lastUpdatedMs: number;
}

interface Candidate {
  id: string;
  normName: string;
  name: string;
  priority: number;
  tier: LabelTier;
  fontPx: number;
  colorCss: string;
  italic: boolean;
  group: "place" | "road" | "poi";
  kind: string;
  subclass: string;
  rank: number;
  lat: number;
  lon: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface ViewportBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

function emptyBucket(): LayerBucket {
  return { meshes: [], sig: "", vertices: 0 };
}

function isRoadKind(kind: RoadKind): boolean {
  return kind !== "rail" && kind !== "track" && kind !== "path";
}

function isRailwayKind(kind: RoadKind): boolean {
  return kind === "rail";
}

function isTrailKind(kind: RoadKind): boolean {
  return kind === "track" || kind === "path";
}

function placeKindEnabled(kind: string, flags: VectorFlags): boolean {
  if (kind === "ocean" || kind === "sea" || kind === "water" || kind === "waterway") {
    return resolvedLabelWater(flags);
  }
  if (kind === "peak" || kind === "park" || kind === "landform") {
    return resolvedLabelNatural(flags);
  }
  if (kind === "aerodrome") {
    return resolvedLabelAirports(flags);
  }
  return resolvedLabelPlaces(flags);
}

function labelFlagsMask(flags: VectorFlags): number {
  return (
    (resolvedLabelPlaces(flags) ? 1 : 0)
    | (resolvedLabelRoads(flags) ? 2 : 0)
    | (resolvedLabelWater(flags) ? 4 : 0)
    | (resolvedLabelNatural(flags) ? 8 : 0)
    | (resolvedLabelAirports(flags) ? 16 : 0)
    | (resolvedLabelContours(flags) ? 32 : 0)
    | (flags.pois ? 64 : 0)
    | (flags.contours ? 128 : 0)
    | (flags.landforms ? 256 : 0)
    | (flags.plss ? 512 : 0)
  );
}

function normalizeName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

function semanticPointId(group: "place" | "road" | "poi", point: MapPoint, lat: number, lon: number, normName: string): string {
  if (point.featureId) return `${group}:${point.featureId}`;
  const scale = group === "place" ? 10 : 50;
  return `${group}:${point.kind}:${Math.round(lat * scale)},${Math.round(lon * scale)}:${normName}`;
}

function gnisLabelKind(category: GnisFeature["category"]): string {
  if (category === "summit") return "peak";
  if (category === "water" || category === "glacier") return "water";
  if (category === "stream" || category === "spring" || category === "waterfall") return "waterway";
  if (category === "island") return "island";
  return "landform";
}

export function createVectorOverlay(options: VectorOverlayOptions): VectorOverlay {
  const { scene } = options;
  const bootstrapPlaces = options.bootstrapPlaces ?? DEFAULT_BOOTSTRAP_PLACES;
  const root = new TransformNode("vector-overlay", scene);
  root.parent = options.parent;
  root.setEnabled(false);

  const client: VectorClient = createVectorClient({
    fetch: options.fetch,
    decodeTile: options.decodeTile,
    providerId: options.providerId,
    nowMs: options.nowMs,
    after: options.after,
    onDownloadBytes: options.onDownloadBytes,
    onLoadError: options.onLoadError,
    onChange: () => { if (!disposed) options.requestRender(); },
  });

  const ownGnisClient = !options.gnisClient;
  const ownPlssClient = !options.plssClient;
  const gnisClient: StaticTopoTileClient<GnisFeature[]> = options.gnisClient ?? createStaticGnisClient({
    onUpdate: () => {
      staticTopoRevision += 1;
      if (!disposed) options.requestRender();
    },
  });
  const plssClient: StaticTopoTileClient<PlssTileData> = options.plssClient ?? createStaticPlssClient({
    onUpdate: () => {
      staticTopoRevision += 1;
      if (!disposed) options.requestRender();
    },
  });

  const symbolRenderer = createScreenSymbolRenderer(scene, options.getCamera);

  const flags: VectorFlags = {
    provider: options.providerId ?? "openfreemap",
    roads: false, railways: false, trails: false, aeroways: false,
    borders: false, buildings: false, labels: false,
    labelPlaces: false, labelRoads: false, labelWater: false, labelNatural: false, labelAirports: false, labelContours: true,
    pois: false, contours: false, contourUnits: "metric", hydrography: false, parks: false,
    landforms: false, plss: false, style: "default",
    buildingsOverPhotorealistic: false, photorealistic: false, density: "balanced", roadLift: 2,
  };
  const view: VectorView = {
    latDeg: 0, lonDeg: 0, headingDeg: 0, pitchDeg: 90, distanceMeters: 1, fovRad: 1, viewportWidthPx: 1, viewportHeightPx: 1,
  };

  const visuals = new Map<string, TileVisual>();
  const placedMap = new Map<string, PlacedLabel>();
  const poiMap = new Map<string, PoiEntry>();
  const materials = new Map<string, StandardMaterial>();
  const dropKeys: string[] = [];
  const projectTmp = new Vector3();
  const eye = { x: 0, y: 0, z: 0 };
  const up = { x: 0, y: 0, z: 0 };
  const lastLayout = {
    lat: Number.NaN, lon: Number.NaN, heading: Number.NaN, pitch: Number.NaN, zoom: Number.NaN,
    revision: -1, surface: Number.NaN, labelMask: -1,
    contourUnits: "", style: "", density: "", width: 0, height: 0,
    atMs: Number.NEGATIVE_INFINITY,
  };
  const sticky = new Set<string>();
  const drawLabelsScratch: ScreenLabelDrawItem[] = [];
  const drawPoisScratch: ScreenPoiDrawItem[] = [];
  const probeScratch = new Float64Array(5);
  const contourGridScratch = new Float32Array(CONTOUR_GRID_MAX * CONTOUR_GRID_MAX);

  let hovered: string | null = null;
  let disposed = false;
  let visualRevision = 0;
  let staticTopoRevision = 0;
  let builtAt = Number.NEGATIVE_INFINITY;
  let roadVertices = 0;
  let railwayVertices = 0;
  let trailVertices = 0;
  let aerowayVertices = 0;
  let borderVertices = 0;
  let buildingVertices = 0;
  let contourVertices = 0;
  let hydroVertices = 0;
  let parkVertices = 0;
  let plssVertices = 0;
  let lastViewport: ViewportBox = { left: 0, top: 0, width: 1, height: 1 };

  const pointer = scene.onPointerObservable.add(info => {
    if (disposed || info.type !== PointerEventTypes.POINTERMOVE || poiMap.size === 0) return;
    const event = info.event as { clientX?: number; clientY?: number };
    if (typeof event.clientX !== "number" || typeof event.clientY !== "number") return;
    const hit = hitPoiId(event.clientX, event.clientY);
    if (hit === hovered) return;
    hovered = hit;
    options.requestRender();
  });

  function note(): void {
    visualRevision += 1;
    if (!disposed) options.requestRender();
  }

  function solid(name: string, color: readonly [number, number, number, number], zOffset: number): StandardMaterial {
    const key = `${name}:${color[0].toFixed(3)}:${color[1].toFixed(3)}:${color[2].toFixed(3)}:${color[3].toFixed(2)}:${zOffset}`;
    const existing = materials.get(key);
    if (existing) return existing;
    const material = new StandardMaterial(key, scene);
    material.disableLighting = true;
    material.emissiveColor = new Color3(color[0], color[1], color[2]);
    material.diffuseColor = Color3.Black();
    material.specularColor = Color3.Black();
    material.alpha = color[3];
    material.backFaceCulling = false;
    material.zOffset = zOffset;
    material.fogEnabled = false;
    materials.set(key, material);
    return material;
  }

  function readEye(): boolean {
    viewEye(view, eye, up);
    return Number.isFinite(eye.x + eye.y + eye.z + up.x + up.y + up.z);
  }

  function readViewport(): ViewportBox {
    const canvas = options.canvas;
    if (canvas) {
      const box = worldViewportClientRect(canvas);
      if (box.width > 0 && box.height > 0) {
        lastViewport = { left: box.left, top: box.top, width: box.width, height: box.height };
        return lastViewport;
      }
    }
    lastViewport = {
      left: 0,
      top: 0,
      width: Math.max(1, view.viewportWidthPx),
      height: Math.max(1, view.viewportHeightPx),
    };
    return lastViewport;
  }

  function projectToLocal(point: Ecef, viewport: ViewportBox): { x: number; y: number } | null {
    const camera = options.getCamera();
    const canvas = options.canvas;
    if (!camera || !canvas) return null;
    projectTmp.set(point.x, point.y, point.z);
    const parent = options.getWorldMatrix();
    if (parent) Vector3.TransformCoordinatesToRef(projectTmp, parent, projectTmp);
    const clientPt = projectEcefToClient(projectTmp, scene, camera, canvas);
    if (!clientPt) return null;
    return { x: clientPt.x - viewport.left, y: clientPt.y - viewport.top };
  }

  function readUiBlocked(viewport: ViewportBox): ScreenLabel[] {
    if (options.getUiExclusions) {
      return [...options.getUiExclusions(viewport.width, viewport.height)];
    }
    const canvas = options.canvas;
    if (!canvas) return [];
    const clips = coveredWorldClips(canvas);
    const out: ScreenLabel[] = [];
    for (let i = 0; i < clips.length; i++) {
      const c = clips[i];
      const x0 = ((c.x + 1) * 0.5) * viewport.width;
      const x1 = ((c.x + c.w + 1) * 0.5) * viewport.width;
      const yTop = (1 - (c.y + c.h + 1) * 0.5) * viewport.height;
      const yBot = (1 - (c.y + 1) * 0.5) * viewport.height;
      const width = Math.abs(x1 - x0);
      const height = Math.abs(yBot - yTop);
      if (width < 2 || height < 2) continue;
      out.push({
        id: `ui:${i}`,
        x: (x0 + x1) * 0.5,
        y: (yTop + yBot) * 0.5,
        width,
        height,
        priority: 1_000_000,
      });
    }
    return out;
  }

  function inFrame(samples: () => void): void {
    if (options.batchSamples) options.batchSamples(samples);
    else samples();
  }

  function disposeBucket(bucket: LayerBucket): boolean {
    const had = bucket.meshes.length > 0 || bucket.sig !== "" || bucket.vertices !== 0;
    for (const mesh of bucket.meshes) mesh.dispose(false, false);
    bucket.meshes.length = 0;
    bucket.sig = "";
    bucket.vertices = 0;
    return had;
  }

  function disposeVisual(visual: TileVisual): void {
    disposeBucket(visual.roads);
    disposeBucket(visual.railways);
    disposeBucket(visual.trails);
    disposeBucket(visual.aeroways);
    disposeBucket(visual.borders);
    disposeBucket(visual.hydrography);
    disposeBucket(visual.parks);
    disposeBucket(visual.contours);
    disposeBucket(visual.plss);
    disposeBucket(visual.buildings);
    visual.contourLabels = [];
    visual.field = null;
    visual.node.dispose(false, false);
  }

  function clearTiles(): void {
    if (visuals.size === 0) return;
    for (const visual of visuals.values()) disposeVisual(visual);
    visuals.clear();
    roadVertices = 0;
    railwayVertices = 0;
    trailVertices = 0;
    aerowayVertices = 0;
    borderVertices = 0;
    buildingVertices = 0;
    contourVertices = 0;
    hydroVertices = 0;
    parkVertices = 0;
    plssVertices = 0;
    note();
  }

  function clearSymbols(): void {
    const had = placedMap.size > 0 || poiMap.size > 0;
    placedMap.clear();
    poiMap.clear();
    sticky.clear();
    hovered = null;
    symbolRenderer.clear();
    if (had) note();
  }

  function recount(): void {
    roadVertices = 0;
    railwayVertices = 0;
    trailVertices = 0;
    aerowayVertices = 0;
    borderVertices = 0;
    buildingVertices = 0;
    contourVertices = 0;
    hydroVertices = 0;
    parkVertices = 0;
    plssVertices = 0;
    for (const visual of visuals.values()) {
      roadVertices += visual.roads.vertices;
      railwayVertices += visual.railways.vertices;
      trailVertices += visual.trails.vertices;
      aerowayVertices += visual.aeroways.vertices;
      borderVertices += visual.borders.vertices;
      buildingVertices += visual.buildings.vertices;
      contourVertices += visual.contours.vertices;
      hydroVertices += visual.hydrography.vertices;
      parkVertices += visual.parks.vertices;
      plssVertices += visual.plss.vertices;
    }
  }

  function syncRoot(): void {
    const show = visuals.size > 0;
    if (root.isEnabled() === show) return;
    root.setEnabled(show);
    if (show) options.requestRender();
  }

  function activeTiles(zoom: number): readonly TileCoord[] {
    const clientTiles = client.tiles();
    if (clientTiles.length > 0) return clientTiles;
    if (flags.contours || flags.landforms || flags.plss) {
      return selectVectorTiles(view, zoom, { minZoom: 8, maxZoom: 14, maxTiles: 16 });
    }
    return [];
  }

  function addBucketMesh(
    visual: TileVisual,
    bucket: LayerBucket,
    name: string,
    data: { origin: Ecef; positions: Float32Array; indices: Uint32Array; color: [number, number, number, number] },
    zOffset: number,
  ): void {
    const mesh = new Mesh(name, scene);
    mesh.parent = visual.node;
    mesh.material = solid(name, data.color, zOffset);
    mesh.isPickable = false;
    mesh.position.set(data.origin.x, data.origin.y, data.origin.z);
    const vertex = new VertexData();
    vertex.positions = data.positions;
    vertex.indices = data.indices;
    vertex.applyToMesh(mesh, true);
    bucket.meshes.push(mesh);
  }

  function ensureHeightField(visual: TileVisual, surface: number): (lat: number, lon: number) => number {
    const precise = options.preciseHeight();
    if (visual.field && visual.fieldSurface === surface && visual.fieldPrecise === precise) {
      return visual.field;
    }
    const columns = precise ? 16 : 12;
    const bounds = tileBounds(visual.tile);
    let field: (lat: number, lon: number) => number = () => 0;
    inFrame(() => {
      field = createHeightField(bounds, columns, columns, (lat, lon) => options.sampleHeight(lat, lon), precise ? "bilinear" : "lowest");
    });
    const midLat = (bounds.north + bounds.south) * 0.5;
    const midLon = (bounds.west + bounds.east) * 0.5;
    const probes: Array<[number, number]> = [
      [bounds.north, bounds.west], [bounds.north, bounds.east],
      [bounds.south, bounds.west], [bounds.south, bounds.east], [midLat, midLon],
    ];
    for (let i = 0; i < probes.length; i++) {
      visual.probe[i * 3] = probes[i][0];
      visual.probe[i * 3 + 1] = probes[i][1];
      visual.probe[i * 3 + 2] = field(probes[i][0], probes[i][1]);
    }
    visual.field = field;
    visual.fieldSurface = surface;
    visual.fieldPrecise = precise;
    visual.surface = surface;
    return field;
  }

  function createVisual(key: string, tile: TileCoord): TileVisual {
    const node = new TransformNode(`vector-tile-${key}`, scene);
    node.parent = root;
    const bounds = tileBounds(tile);
    const midLat = (bounds.north + bounds.south) * 0.5;
    const midLon = (bounds.west + bounds.east) * 0.5;
    const probes: Array<[number, number]> = [
      [bounds.north, bounds.west], [bounds.north, bounds.east],
      [bounds.south, bounds.west], [bounds.south, bounds.east], [midLat, midLon],
    ];
    const probe = new Float64Array(15);
    const contourProbe = new Float64Array(15);
    for (let i = 0; i < probes.length; i++) {
      probe[i * 3] = probes[i][0];
      probe[i * 3 + 1] = probes[i][1];
      probe[i * 3 + 2] = Number.NaN;
      contourProbe[i * 3] = probes[i][0];
      contourProbe[i * 3 + 1] = probes[i][1];
      contourProbe[i * 3 + 2] = Number.NaN;
    }
    return {
      key,
      tile,
      node,
      roads: emptyBucket(),
      railways: emptyBucket(),
      trails: emptyBucket(),
      aeroways: emptyBucket(),
      borders: emptyBucket(),
      hydrography: emptyBucket(),
      parks: emptyBucket(),
      contours: emptyBucket(),
      plss: emptyBucket(),
      buildings: emptyBucket(),
      contourLabels: [],
      contourExtent: 4096,
      field: null,
      fieldSurface: Number.NaN,
      fieldPrecise: false,
      surface: Number.NaN,
      contourSurface: Number.NaN,
      probe,
      contourProbe,
    };
  }

  function syncTiles(now: number, zoom: number, mpp: number): void {
    const showRoads = flags.roads;
    const showRailways = Boolean(flags.railways);
    const showTrails = Boolean(flags.trails);
    const showAeroways = Boolean(flags.aeroways);
    const showBorders = Boolean(flags.borders);
    const showBuildings = buildingsShown(flags);
    const showHydro = Boolean(flags.hydrography);
    const showParks = Boolean(flags.parks);
    const showContours = Boolean(flags.contours) && zoom >= 10;
    const showPlss = Boolean(flags.plss) && zoom >= 9.5 && !plssClient.isUnavailable();
    const contourUnits: ContourUnits = flags.contourUnits ?? "metric";
    const theme: VectorStyleTheme = flags.style ?? "default";

    if (
      !showRoads && !showRailways && !showTrails && !showAeroways
      && !showBorders && !showBuildings && !showHydro && !showParks
      && !showContours && !showPlss
    ) {
      clearTiles();
      return;
    }

    const surface = options.surfaceRevision();
    const zoomBucket = Math.floor(zoom * 2);
    const mppBucket = Math.round(Math.log2(Math.max(mpp, 1e-3)));
    const contourGridSize = zoom < 13 ? CONTOUR_GRID_COARSE : CONTOUR_GRID_FINE;
    const tiles = activeTiles(zoom);
    const seen = new Set<string>();

    // Re-probe existing tiles whose terrain surface revision advanced so minor LOD
    // changes do not trigger redundant geometry or marching-squares rebuilds.
    const recheckMvt: TileVisual[] = [];
    const recheckContours: TileVisual[] = [];
    for (let i = 0; i < tiles.length; i++) {
      const tile = tiles[i];
      const key = tile.key ?? `${tile.z}/${tile.x}/${tile.y}`;
      const visual = visuals.get(key);
      if (!visual) continue;
      if (Number.isFinite(visual.surface) && visual.surface !== surface) recheckMvt.push(visual);
      if (showContours && Number.isFinite(visual.contourSurface) && visual.contourSurface !== surface) {
        recheckContours.push(visual);
      }
    }
    if (recheckMvt.length > 0 || recheckContours.length > 0) {
      inFrame(() => {
        for (const visual of recheckMvt) {
          const probe = visual.probe;
          let shift = 0;
          for (let i = 0; i < 5; i++) {
            const sampled = options.sampleHeight(probe[i * 3], probe[i * 3 + 1]);
            probeScratch[i] = typeof sampled === "number" && Number.isFinite(sampled) ? sampled : 0;
            shift = Math.max(shift, Math.abs(probeScratch[i] - probe[i * 3 + 2]));
          }
          if (shift < 2.5) {
            for (let i = 0; i < 5; i++) probe[i * 3 + 2] = probeScratch[i];
            visual.surface = surface;
            visual.fieldSurface = surface;
          }
        }
        for (const visual of recheckContours) {
          const probe = visual.contourProbe;
          let shift = 0;
          for (let i = 0; i < 5; i++) {
            const sampled = options.sampleHeight(probe[i * 3], probe[i * 3 + 1]);
            probeScratch[i] = typeof sampled === "number" && Number.isFinite(sampled) ? sampled : 0;
            shift = Math.max(shift, Math.abs(probeScratch[i] - probe[i * 3 + 2]));
          }
          if (shift < 5.0) {
            for (let i = 0; i < 5; i++) probe[i * 3 + 2] = probeScratch[i];
            visual.contourSurface = surface;
          }
        }
      });
    }

    let mvtBuiltNow = 0;
    let contoursBuiltNow = 0;
    const already = builtAt === now;
    let dirty = false;
    let hasPendingWork = false;

    for (let i = 0; i < tiles.length; i++) {
      const tile = tiles[i];
      const key = tile.key ?? `${tile.z}/${tile.x}/${tile.y}`;
      seen.add(key);

      const decoded = client.peek(tile);
      const plssMatch = showPlss ? plssClient.getForTile(tile) : null;
      const plssTileKey = plssMatch ? `${plssMatch.tile.z}/${plssMatch.tile.x}/${plssMatch.tile.y}` : "";

      let visual = visuals.get(key) ?? null;
      const effSurface = visual && visual.surface === surface ? visual.surface : surface;
      const effContourSurface = visual && visual.contourSurface === surface ? visual.contourSurface : surface;

      // Target per-layer signatures ("" means layer disabled or data unavailable).
      const roadSig = decoded && showRoads ? `${effSurface}:${zoomBucket}:${mppBucket}:${theme}:${flags.roadLift}` : "";
      const railSig = decoded && showRailways ? `${effSurface}:${zoomBucket}:${mppBucket}:${theme}:${flags.roadLift}` : "";
      const trailSig = decoded && showTrails ? `${effSurface}:${zoomBucket}:${mppBucket}:${theme}:${flags.roadLift}` : "";
      const aeroSig = decoded && showAeroways ? `${effSurface}:${zoomBucket}:${mppBucket}:${flags.roadLift}` : "";
      const borderSig = decoded && showBorders ? `${effSurface}:${zoomBucket}:${mppBucket}:${theme}:${flags.roadLift}` : "";
      const hydroSig = decoded && showHydro ? `${effSurface}:${zoomBucket}:${mppBucket}:${theme}:${flags.roadLift}` : "";
      const parkSig = decoded && showParks ? `${effSurface}:${zoomBucket}:${mppBucket}:${theme}:${flags.roadLift}` : "";
      const buildingSig = decoded && showBuildings ? `${effSurface}` : "";
      const plssSig = plssMatch ? `${effSurface}:${mppBucket}:${theme}:${flags.roadLift}:${plssTileKey}` : "";
      const contourSig = showContours ? `${effContourSurface}:${zoomBucket}:${mppBucket}:${contourUnits}:${theme}:${flags.roadLift}:${contourGridSize}` : "";

      // Instant O(1) disposal of any disabled layer — never costs build budget or rebuilds peers!
      if (visual) {
        if (!roadSig && visual.roads.sig !== "") dirty = disposeBucket(visual.roads) || dirty;
        if (!railSig && visual.railways.sig !== "") dirty = disposeBucket(visual.railways) || dirty;
        if (!trailSig && visual.trails.sig !== "") dirty = disposeBucket(visual.trails) || dirty;
        if (!aeroSig && visual.aeroways.sig !== "") dirty = disposeBucket(visual.aeroways) || dirty;
        if (!borderSig && visual.borders.sig !== "") dirty = disposeBucket(visual.borders) || dirty;
        if (!hydroSig && visual.hydrography.sig !== "") dirty = disposeBucket(visual.hydrography) || dirty;
        if (!parkSig && visual.parks.sig !== "") dirty = disposeBucket(visual.parks) || dirty;
        if (!buildingSig && visual.buildings.sig !== "") dirty = disposeBucket(visual.buildings) || dirty;
        if (!plssSig && visual.plss.sig !== "") dirty = disposeBucket(visual.plss) || dirty;
        if (!contourSig && visual.contours.sig !== "") {
          dirty = disposeBucket(visual.contours) || dirty;
          visual.contourLabels = [];
        }
      }

      const needRoads = roadSig !== "" && visual?.roads.sig !== roadSig;
      const needRails = railSig !== "" && visual?.railways.sig !== railSig;
      const needTrails = trailSig !== "" && visual?.trails.sig !== trailSig;
      const needAero = aeroSig !== "" && visual?.aeroways.sig !== aeroSig;
      const needBorders = borderSig !== "" && visual?.borders.sig !== borderSig;
      const needHydro = hydroSig !== "" && visual?.hydrography.sig !== hydroSig;
      const needParks = parkSig !== "" && visual?.parks.sig !== parkSig;
      const needBuildings = buildingSig !== "" && visual?.buildings.sig !== buildingSig;
      const needPlss = plssSig !== "" && visual?.plss.sig !== plssSig;
      const needContours = contourSig !== "" && visual?.contours.sig !== contourSig;

      const needsMvtWork = needRoads || needRails || needTrails || needAero || needBorders || needHydro || needParks || needBuildings || needPlss;
      if (!needsMvtWork && !needContours) continue;

      if (already) {
        hasPendingWork = true;
        continue;
      }

      const canBuildMvt = needsMvtWork && mvtBuiltNow < 2;
      const canBuildContours = needContours && contoursBuiltNow < 1;
      if (!canBuildMvt && !canBuildContours) {
        hasPendingWork = true;
        continue;
      }

      if (!visual) {
        visual = createVisual(key, tile);
        visuals.set(key, visual);
      }

      const field = ensureHeightField(visual, surface);

      if (canBuildMvt) {
        if (decoded && needRoads) {
          disposeBucket(visual.roads);
          const meshes = buildRoadMeshes(tile, decoded.roads, decoded.extent, zoom, mpp, field, flags.roadLift, theme, isRoadKind);
          visual.roads.vertices = vertexCount(meshes);
          for (const data of meshes) addBucketMesh(visual, visual.roads, `vector-roads-${key}`, data, -8);
          visual.roads.sig = roadSig;
        }
        if (decoded && needRails) {
          disposeBucket(visual.railways);
          const meshes = buildRoadMeshes(tile, decoded.roads, decoded.extent, zoom, mpp, field, flags.roadLift, theme, isRailwayKind);
          visual.railways.vertices = vertexCount(meshes);
          for (const data of meshes) addBucketMesh(visual, visual.railways, `vector-rail-${key}`, data, -7.5);
          visual.railways.sig = railSig;
        }
        if (decoded && needTrails) {
          disposeBucket(visual.trails);
          const meshes = buildRoadMeshes(tile, decoded.roads, decoded.extent, zoom, mpp, field, flags.roadLift, theme, isTrailKind);
          visual.trails.vertices = vertexCount(meshes);
          for (const data of meshes) addBucketMesh(visual, visual.trails, `vector-trails-${key}`, data, -7.2);
          visual.trails.sig = trailSig;
        }
        if (decoded && needAero) {
          disposeBucket(visual.aeroways);
          const meshes = buildAerowayMeshes(tile, decoded.aeroways, decoded.extent, zoom, mpp, field, flags.roadLift);
          visual.aeroways.vertices = vertexCount(meshes);
          for (const data of meshes) addBucketMesh(visual, visual.aeroways, `vector-aero-${key}`, data, -7);
          visual.aeroways.sig = aeroSig;
        }
        if (decoded && needBorders) {
          disposeBucket(visual.borders);
          const meshes = buildBoundaryMeshes(tile, decoded.boundaries, decoded.extent, zoom, mpp, field, flags.roadLift, theme);
          visual.borders.vertices = vertexCount(meshes);
          for (const data of meshes) addBucketMesh(visual, visual.borders, `vector-borders-${key}`, data, -6);
          visual.borders.sig = borderSig;
        }
        if (decoded && needHydro) {
          disposeBucket(visual.hydrography);
          const riverMeshes = buildWaterwayMeshes(tile, decoded.waterways, decoded.extent, zoom, mpp, field, Math.max(1.2, flags.roadLift * 0.7), theme);
          const shoreMeshes = buildWaterOutlineMeshes(tile, decoded.waterPolygons, decoded.extent, zoom, mpp, field, Math.max(1.0, flags.roadLift * 0.6), theme);
          visual.hydrography.vertices = vertexCount(riverMeshes) + vertexCount(shoreMeshes);
          for (const data of riverMeshes) addBucketMesh(visual, visual.hydrography, `vector-waterway-${key}`, data, -5);
          for (const data of shoreMeshes) addBucketMesh(visual, visual.hydrography, `vector-water-${key}`, data, -4);
          visual.hydrography.sig = hydroSig;
        }
        if (decoded && needParks) {
          disposeBucket(visual.parks);
          const meshes = buildParkMeshes(tile, decoded.parks, decoded.extent, zoom, mpp, field, Math.max(1.6, flags.roadLift), theme);
          visual.parks.vertices = vertexCount(meshes);
          for (const data of meshes) addBucketMesh(visual, visual.parks, `vector-park-${key}`, data, -5);
          visual.parks.sig = parkSig;
        }
        if (decoded && needBuildings) {
          disposeBucket(visual.buildings);
          const meshes = buildBuildingMeshes(tile, decoded.buildings, decoded.extent, field);
          visual.buildings.vertices = vertexCount(meshes);
          for (const data of meshes) addBucketMesh(visual, visual.buildings, `vector-buildings-${key}`, data, -1);
          visual.buildings.sig = buildingSig;
        }
        if (plssMatch && needPlss) {
          disposeBucket(visual.plss);
          const meshes = buildPlssMeshes(
            plssMatch.tile,
            plssMatch.data.lines,
            plssMatch.data.extent,
            mpp,
            field,
            Math.max(2.2, flags.roadLift + 0.6),
            theme,
          );
          visual.plss.vertices = vertexCount(meshes);
          for (const data of meshes) addBucketMesh(visual, visual.plss, `vector-plss-${key}`, data, -6);
          visual.plss.sig = plssSig;
        }
        mvtBuiltNow += 1;
        dirty = true;
      } else if (needsMvtWork) {
        hasPendingWork = true;
      }

      if (canBuildContours) {
        disposeBucket(visual.contours);
        inFrame(() => {
          for (let r = 0; r < contourGridSize; r++) {
            const yFrac = r / (contourGridSize - 1);
            const rowOff = r * contourGridSize;
            for (let c = 0; c < contourGridSize; c++) {
              const xFrac = c / (contourGridSize - 1);
              const ll = tilePointToLonLat(tile, xFrac, yFrac, 1);
              const h = options.sampleHeight(ll.latDeg, ll.lonDeg);
              contourGridScratch[rowOff + c] = typeof h === "number" && Number.isFinite(h) ? h : 0;
            }
          }
        });
        for (let p = 0; p < 5; p++) {
          visual.contourProbe[p * 3 + 2] = visual.probe[p * 3 + 2];
        }
        visual.contourSurface = surface;
        const contourData = extractContoursFromHeightGrid(contourGridScratch, contourGridSize, contourGridSize, {
          zoom,
          units: contourUnits,
          extent: 4096,
        });
        const meshes = buildContourMeshes(tile, contourData.lines, contourData.extent, mpp, field, Math.max(1.4, flags.roadLift * 0.75), theme);
        visual.contours.vertices = vertexCount(meshes);
        visual.contourLabels = contourData.labels;
        visual.contourExtent = contourData.extent;
        for (const data of meshes) addBucketMesh(visual, visual.contours, `vector-contours-${key}`, data, -3);
        visual.contours.sig = `${surface}:${zoomBucket}:${mppBucket}:${contourUnits}:${theme}:${flags.roadLift}:${contourGridSize}`;
        contoursBuiltNow += 1;
        dirty = true;
      } else if (needContours) {
        hasPendingWork = true;
      }
    }

    if (mvtBuiltNow > 0 || contoursBuiltNow > 0) builtAt = now;

    dropKeys.length = 0;
    for (const key of visuals.keys()) if (!seen.has(key)) dropKeys.push(key);
    for (const key of dropKeys) {
      const visual = visuals.get(key);
      if (!visual) continue;
      disposeVisual(visual);
      visuals.delete(key);
      dirty = true;
    }
    if (dirty) {
      recount();
      note();
    }
    if (hasPendingWork) {
      options.requestRender();
    }
  }

  function rememberLayout(now: number, zoom: number, surface: number, viewport: ViewportBox): void {
    lastLayout.lat = view.latDeg;
    lastLayout.lon = view.lonDeg;
    lastLayout.heading = view.headingDeg;
    lastLayout.pitch = view.pitchDeg;
    lastLayout.zoom = zoom;
    lastLayout.revision = client.revision() + staticTopoRevision + visualRevision;
    lastLayout.surface = surface;
    lastLayout.labelMask = labelFlagsMask(flags);
    lastLayout.contourUnits = flags.contourUnits ?? "metric";
    lastLayout.style = flags.style ?? "default";
    lastLayout.density = flags.density;
    lastLayout.width = viewport.width;
    lastLayout.height = viewport.height;
    lastLayout.atMs = now;
  }

  function needsLayout(now: number, zoom: number, surface: number, viewport: ViewportBox): boolean {
    const rev = client.revision() + staticTopoRevision + visualRevision;
    const immediate = rev !== lastLayout.revision
      || surface !== lastLayout.surface
      || labelFlagsMask(flags) !== lastLayout.labelMask
      || (flags.contourUnits ?? "metric") !== lastLayout.contourUnits
      || (flags.style ?? "default") !== lastLayout.style
      || flags.density !== lastLayout.density
      || Math.abs(viewport.width - lastLayout.width) > 1
      || Math.abs(viewport.height - lastLayout.height) > 1;
    if (immediate) return true;
    if (now - lastLayout.atMs < LAYOUT_THROTTLE_MS) return false;
    const moved = groundDistance(lastLayout.lat, lastLayout.lon, view.latDeg, view.lonDeg) > Math.max(40, view.distanceMeters * 0.08);
    return moved
      || Math.abs(view.headingDeg - lastLayout.heading) > 3
      || Math.abs(view.pitchDeg - lastLayout.pitch) > 3
      || Math.abs(zoom - lastLayout.zoom) > 0.3;
  }

  function layout(now: number, zoom: number, viewport: ViewportBox): void {
    if (!readEye()) return;
    const surface = options.surfaceRevision();
    const theme: VectorStyleTheme = flags.style ?? "default";
    rememberLayout(now, zoom, surface, viewport);

    const candidates: Candidate[] = [];
    const seenIds = new Set<string>();
    const seenPlaceNames = new Set<string>();

    const showAnyPlacePoint = resolvedLabelPlaces(flags)
      || resolvedLabelWater(flags)
      || resolvedLabelNatural(flags)
      || resolvedLabelAirports(flags);
    const showRoadLabels = resolvedLabelRoads(flags);

    const tiles = activeTiles(zoom);
    for (let t = 0; t < tiles.length; t++) {
      const tile = tiles[t];
      const decoded = client.peek(tile);
      if (!decoded) continue;
      if (showAnyPlacePoint) {
        pushMvtPoints(candidates, seenIds, seenPlaceNames, tile, decoded.extent, decoded.places, "place", zoom, theme);
      }
      if (showRoadLabels) {
        pushMvtPoints(candidates, seenIds, seenPlaceNames, tile, decoded.extent, decoded.roadNames, "road", zoom, theme);
      }
      if (flags.pois && poiVisible(zoom)) {
        pushMvtPoints(candidates, seenIds, seenPlaceNames, tile, decoded.extent, decoded.pois, "poi", zoom, theme);
      }
    }

    // Index contour elevation labels generated directly from the streamed terrain grid.
    if (flags.contours && resolvedLabelContours(flags) && zoom >= 11.5) {
      for (const visual of visuals.values()) {
        for (let i = 0; i < visual.contourLabels.length; i++) {
          const cl = visual.contourLabels[i];
          const ll = tilePointToLonLat(visual.tile, cl.x, cl.y, visual.contourExtent);
          const id = `contour:${visual.key}:${Math.round(cl.elevationMeters)}:${i}`;
          if (seenIds.has(id)) continue;
          seenIds.add(id);
          const fontPx = labelFontPx("place", "contour");
          const italic = labelItalic("place", "contour");
          const metrics = symbolRenderer.measureLabel(cl.text, fontPx, italic);
          candidates.push({
            id,
            normName: cl.text,
            name: cl.text,
            priority: placePriority("contour", 0),
            tier: placeTier("place", "contour"),
            fontPx,
            colorCss: labelColorCss("place", "contour", theme),
            italic,
            group: "place",
            kind: "contour",
            subclass: "",
            rank: 0,
            lat: ll.latDeg,
            lon: ll.lonDeg,
            x: 0,
            y: 0,
            width: metrics.widthCss,
            height: metrics.heightCss,
          });
        }
      }
    }

    // Phase 3: USGS GNIS physical landforms and hydro names (manifest-gated, zero 404s, deduplicated vs OSM).
    if (flags.landforms && zoom >= 9 && !gnisClient.isUnavailable()) {
      const seenGnisTiles = new Set<string>();
      for (let t = 0; t < tiles.length; t++) {
        const match = gnisClient.getForTile(tiles[t]);
        if (!match) continue;
        const gKey = `${match.tile.z}/${match.tile.x}/${match.tile.y}`;
        if (seenGnisTiles.has(gKey)) continue;
        seenGnisTiles.add(gKey);
        const features = match.data;
        for (let i = 0; i < features.length; i++) {
          const feature = features[i];
          const kind = gnisLabelKind(feature.category);
          if (!placeVisible(kind, feature.rank, zoom)) continue;
          const normName = normalizeName(feature.name);
          if (!normName || seenPlaceNames.has(normName)) continue;
          const id = `gnis:${kind}:${Math.round(feature.latDeg * 20)},${Math.round(feature.lonDeg * 20)}:${normName}`;
          if (seenIds.has(id)) continue;
          seenIds.add(id);
          seenPlaceNames.add(normName);
          const fontPx = labelFontPx("place", kind);
          const italic = labelItalic("place", kind);
          const metrics = symbolRenderer.measureLabel(feature.name, fontPx, italic);
          candidates.push({
            id,
            normName,
            name: feature.name,
            priority: placePriority(kind, feature.rank),
            tier: placeTier("place", kind),
            fontPx,
            colorCss: labelColorCss("place", kind, theme),
            italic,
            group: "place",
            kind,
            subclass: feature.category,
            rank: feature.rank,
            lat: feature.latDeg,
            lon: feature.lonDeg,
            x: 0,
            y: 0,
            width: metrics.widthCss,
            height: metrics.heightCss,
          });
        }
      }
    }

    // Phase 4: BLM PLSS Township/Range labels (manifest-gated, opt-in).
    if (flags.plss && zoom >= 10 && !plssClient.isUnavailable()) {
      const seenPlssTiles = new Set<string>();
      for (let t = 0; t < tiles.length; t++) {
        const match = plssClient.getForTile(tiles[t]);
        if (!match) continue;
        const pKey = `${match.tile.z}/${match.tile.x}/${match.tile.y}`;
        if (seenPlssTiles.has(pKey)) continue;
        seenPlssTiles.add(pKey);
        for (let i = 0; i < match.data.labels.length; i++) {
          const pl = match.data.labels[i];
          const ll = tilePointToLonLat(match.tile, pl.x, pl.y, match.data.extent);
          const normName = normalizeName(pl.text);
          if (!normName) continue;
          const id = `plss:${pKey}:${normName}:${i}`;
          if (seenIds.has(id)) continue;
          seenIds.add(id);
          const fontPx = labelFontPx("place", "plss");
          const italic = labelItalic("place", "plss");
          const metrics = symbolRenderer.measureLabel(pl.text, fontPx, italic);
          candidates.push({
            id,
            normName,
            name: pl.text,
            priority: placePriority("plss", 0),
            tier: placeTier("place", "plss"),
            fontPx,
            colorCss: labelColorCss("place", "plss", theme),
            italic,
            group: "place",
            kind: "plss",
            subclass: "",
            rank: 0,
            lat: ll.latDeg,
            lon: ll.lonDeg,
            x: 0,
            y: 0,
            width: metrics.widthCss,
            height: metrics.heightCss,
          });
        }
      }
    }

    // Static public-domain coarse + polar bootstrap (instant z0–z6.5 & permanent |lat| > 85.05° coverage).
    if (showAnyPlacePoint) {
      for (let i = 0; i < bootstrapPlaces.length; i++) {
        const place = bootstrapPlaces[i];
        if (!placeKindEnabled(place.kind, flags)) continue;
        const isPolar = Math.abs(place.latDeg) > MAX_MERCATOR_LAT;
        if (!isPolar && zoom >= 6.5) continue;
        if (!placeVisible(place.kind, place.rank, zoom)) continue;
        const normName = normalizeName(place.name);
        if (!normName || seenPlaceNames.has(normName)) continue;
        const id = `boot:${place.kind}:${normName}`;
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        const fontPx = labelFontPx("place", place.kind);
        const italic = labelItalic("place", place.kind);
        const metrics = symbolRenderer.measureLabel(place.name, fontPx, italic);
        candidates.push({
          id,
          normName,
          name: place.name,
          priority: placePriority(place.kind, place.rank),
          tier: placeTier("place", place.kind),
          fontPx,
          colorCss: labelColorCss("place", place.kind, theme),
          italic,
          group: "place",
          kind: place.kind,
          subclass: "",
          rank: place.rank,
          lat: place.latDeg,
          lon: place.lonDeg,
          x: 0,
          y: 0,
          width: metrics.widthCss,
          height: metrics.heightCss,
        });
      }
    }

    // Horizon-cull on WGS84 ellipsoid BEFORE projection, then clip strictly to the world viewport.
    const margin = 8;
    const visible: Candidate[] = [];
    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i];
      const rough = geodeticToEcef(candidate.lat * DEG, candidate.lon * DEG, 0);
      if (!facesCamera(rough, eye)) continue;
      const screen = projectToLocal(rough, viewport);
      if (!screen) continue;
      if (
        screen.x < margin || screen.x > viewport.width - margin
        || screen.y < margin || screen.y > viewport.height - margin
      ) continue;
      candidate.x = screen.x;
      candidate.y = screen.y;
      visible.push(candidate);
    }

    const budget = densityBudget(flags.density, viewport.width * viewport.height);
    const uiBlocked = readUiBlocked(viewport);

    const poiCandidates = visible.filter(candidate => candidate.group === "poi");
    const poiLabels: ScreenLabel[] = poiCandidates.map(candidate => ({
      id: candidate.id,
      x: candidate.x,
      y: candidate.y,
      width: ICON_PX,
      height: ICON_PX,
      priority: candidate.priority,
      tier: "detail",
    }));
    const keptPois = new Set(declutter(poiLabels, flags.pois ? budget.pois : 0, 4, sticky, uiBlocked));

    const blocked: ScreenLabel[] = [...uiBlocked];
    const texts: ScreenLabel[] = [];
    for (let i = 0; i < visible.length; i++) {
      const candidate = visible[i];
      if (candidate.group === "poi") {
        if (!keptPois.has(candidate.id)) continue;
        blocked.push({
          id: candidate.id,
          x: candidate.x,
          y: candidate.y,
          width: ICON_PX,
          height: ICON_PX,
          priority: candidate.priority,
        });
        texts.push({
          id: `${candidate.id}:name`,
          x: candidate.x,
          y: candidate.y - ICON_PX * 0.5 - candidate.height * 0.5 - 2,
          width: candidate.width,
          height: candidate.height,
          priority: candidate.priority - 1,
          tier: "detail",
        });
      } else {
        texts.push({
          id: candidate.id,
          x: candidate.x,
          y: candidate.y,
          width: candidate.width,
          height: candidate.height,
          priority: candidate.priority,
          tier: candidate.tier,
        });
      }
    }

    const hasAnyLabelLayer = anyLabelEnabled(flags);
    const textLimit = (hasAnyLabelLayer ? budget.labels : 0) + (flags.pois ? budget.pois : 0);
    const quotas = tierQuotas(zoom, textLimit);
    const keptText = new Set(declutter(texts, textLimit, 5, sticky, blocked, { quotas }));

    sticky.clear();
    for (const id of keptPois) sticky.add(id);
    for (const id of keptText) sticky.add(id);

    const heights = new Map<string, number>();
    inFrame(() => {
      for (let i = 0; i < visible.length; i++) {
        const candidate = visible[i];
        const named = candidate.group === "poi" ? keptText.has(`${candidate.id}:name`) : keptText.has(candidate.id);
        const icon = candidate.group === "poi" && keptPois.has(candidate.id);
        if (!named && !icon) continue;
        const sampled = options.sampleHeight(candidate.lat, candidate.lon);
        heights.set(candidate.id, sampled ?? 0);
      }
    });

    // Reconcile placed labels with smooth enter/exit fade transitions.
    const nextLabelIds = new Set<string>();
    for (let i = 0; i < visible.length; i++) {
      const candidate = visible[i];
      const labelKey = candidate.group === "poi" ? `${candidate.id}:name` : candidate.id;
      if (!keptText.has(labelKey)) continue;
      const height = heights.get(candidate.id) ?? 0;
      const anchor = geodeticToEcef(candidate.lat * DEG, candidate.lon * DEG, height + 2);
      const offsetYCss = candidate.group === "poi" ? -(ICON_PX * 0.5 + candidate.height * 0.5 + 2) : 0;
      nextLabelIds.add(labelKey);
      const existing = placedMap.get(labelKey);
      if (existing) {
        existing.name = candidate.name;
        existing.fontPx = candidate.fontPx;
        existing.colorCss = candidate.colorCss;
        existing.italic = candidate.italic;
        existing.widthCss = candidate.width;
        existing.heightCss = candidate.height;
        existing.anchor = anchor;
        existing.offsetYCss = offsetYCss;
        existing.targetOpacity = 1;
      } else {
        placedMap.set(labelKey, {
          id: labelKey,
          name: candidate.name,
          fontPx: candidate.fontPx,
          colorCss: candidate.colorCss,
          italic: candidate.italic,
          widthCss: candidate.width,
          heightCss: candidate.height,
          anchor,
          offsetYCss,
          opacity: 0.05,
          targetOpacity: 1,
          lastUpdatedMs: now,
        });
      }
    }
    for (const [id, entry] of placedMap) {
      if (!nextLabelIds.has(id)) entry.targetOpacity = 0;
    }

    // Reconcile POIs with smooth enter/exit fade transitions.
    const nextPoiIds = new Set<string>();
    for (let i = 0; i < visible.length; i++) {
      const candidate = visible[i];
      if (candidate.group !== "poi" || !keptPois.has(candidate.id)) continue;
      const height = heights.get(candidate.id) ?? 0;
      const anchor = geodeticToEcef(candidate.lat * DEG, candidate.lon * DEG, height + 2);
      nextPoiIds.add(candidate.id);
      const existing = poiMap.get(candidate.id);
      if (existing) {
        existing.anchor = anchor;
        existing.info.name = candidate.name;
        existing.info.class = candidate.kind;
        existing.info.subclass = candidate.subclass;
        existing.info.rank = candidate.rank;
        existing.info.latDeg = candidate.lat;
        existing.info.lonDeg = candidate.lon;
        existing.color = poiColor(candidate.kind);
        existing.targetOpacity = 1;
      } else {
        poiMap.set(candidate.id, {
          id: candidate.id,
          info: {
            id: candidate.id,
            name: candidate.name,
            class: candidate.kind,
            subclass: candidate.subclass,
            rank: candidate.rank,
            latDeg: candidate.lat,
            lonDeg: candidate.lon,
          },
          color: poiColor(candidate.kind),
          anchor,
          screenX: candidate.x,
          screenY: candidate.y,
          opacity: 0.05,
          targetOpacity: 1,
          lastUpdatedMs: now,
        });
      }
    }
    for (const [id, entry] of poiMap) {
      if (!nextPoiIds.has(id)) {
        entry.targetOpacity = 0;
        if (hovered === id) hovered = null;
      }
    }
    note();
  }

  function pushMvtPoints(
    out: Candidate[],
    seenIds: Set<string>,
    seenPlaceNames: Set<string>,
    tile: TileCoord,
    extent: number,
    points: readonly MapPoint[],
    group: "place" | "road" | "poi",
    zoom: number,
    theme: VectorStyleTheme,
  ): void {
    for (let i = 0; i < points.length; i++) {
      const point = points[i];
      if (group === "place") {
        if (!placeKindEnabled(point.kind, flags)) continue;
        if (!placeVisible(point.kind, point.rank, zoom)) continue;
      }
      if (group === "road" && !roadNameVisible(point.kind as RoadKind, zoom)) continue;
      if (!point.name) continue;
      const ll = tilePointToLonLat(tile, point.x, point.y, extent);
      const normName = normalizeName(point.name);
      if (!normName) continue;
      const id = semanticPointId(group, point, ll.latDeg, ll.lonDeg, normName);
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      if (group === "place") seenPlaceNames.add(normName);
      const fontPx = labelFontPx(group, point.kind);
      const italic = labelItalic(group, point.kind);
      const metrics = symbolRenderer.measureLabel(point.name, fontPx, italic);
      const priority = group === "place"
        ? placePriority(point.kind, point.rank)
        : group === "road"
          ? roadNamePriority(point.kind as RoadKind)
          : poiPriority(point.rank);
      out.push({
        id,
        normName,
        name: point.name,
        priority,
        tier: placeTier(group, point.kind),
        fontPx,
        colorCss: labelColorCss(group, point.kind, theme),
        italic,
        group,
        kind: point.kind,
        subclass: point.subclass,
        rank: point.rank,
        lat: ll.latDeg,
        lon: ll.lonDeg,
        x: 0,
        y: 0,
        width: metrics.widthCss,
        height: metrics.heightCss,
      });
    }
  }

  /** Per-frame O(L) reprojection and smooth opacity animation for active labels & POIs. */
  function renderSymbols(now: number, viewport: ViewportBox): void {
    if (placedMap.size === 0 && poiMap.size === 0) {
      symbolRenderer.clear();
      return;
    }
    if (!readEye()) return;
    drawLabelsScratch.length = 0;
    drawPoisScratch.length = 0;
    let animating = false;

    for (const [id, entry] of placedMap) {
      const dt = Math.max(0, Math.min(100, now - entry.lastUpdatedMs));
      entry.lastUpdatedMs = now;
      if (entry.opacity < entry.targetOpacity) {
        entry.opacity = Math.min(entry.targetOpacity, entry.opacity + dt / FADE_IN_MS);
        if (entry.opacity < entry.targetOpacity) animating = true;
      } else if (entry.opacity > entry.targetOpacity) {
        entry.opacity = Math.max(entry.targetOpacity, entry.opacity - dt / FADE_OUT_MS);
        if (entry.opacity > entry.targetOpacity) animating = true;
      }
      if (entry.targetOpacity === 0 && entry.opacity <= 0.01) {
        placedMap.delete(id);
        continue;
      }
      if (!facesCamera(entry.anchor, eye)) continue;
      const screen = projectToLocal(entry.anchor, viewport);
      if (!screen) continue;
      const yCss = screen.y + entry.offsetYCss;
      if (
        screen.x < -entry.widthCss || screen.x > viewport.width + entry.widthCss
        || yCss < -entry.heightCss || yCss > viewport.height + entry.heightCss
      ) continue;
      drawLabelsScratch.push({
        text: entry.name,
        fontPx: entry.fontPx,
        colorCss: entry.colorCss,
        italic: entry.italic,
        xCss: screen.x,
        yCss,
        widthCss: entry.widthCss,
        heightCss: entry.heightCss,
        opacity: entry.opacity,
      });
    }

    for (const [id, entry] of poiMap) {
      const dt = Math.max(0, Math.min(100, now - entry.lastUpdatedMs));
      entry.lastUpdatedMs = now;
      if (entry.opacity < entry.targetOpacity) {
        entry.opacity = Math.min(entry.targetOpacity, entry.opacity + dt / FADE_IN_MS);
        if (entry.opacity < entry.targetOpacity) animating = true;
      } else if (entry.opacity > entry.targetOpacity) {
        entry.opacity = Math.max(entry.targetOpacity, entry.opacity - dt / FADE_OUT_MS);
        if (entry.opacity > entry.targetOpacity) animating = true;
      }
      if (entry.targetOpacity === 0 && entry.opacity <= 0.01) {
        poiMap.delete(id);
        continue;
      }
      if (!facesCamera(entry.anchor, eye)) continue;
      const screen = projectToLocal(entry.anchor, viewport);
      if (!screen) continue;
      entry.screenX = screen.x;
      entry.screenY = screen.y;
      if (screen.x < -ICON_PX || screen.x > viewport.width + ICON_PX || screen.y < -ICON_PX || screen.y > viewport.height + ICON_PX) continue;
      drawPoisScratch.push({
        xCss: screen.x,
        yCss: screen.y,
        sizeCss: hovered === id ? ICON_PX * 1.28 : ICON_PX,
        color: entry.color,
        opacity: entry.opacity,
      });
    }

    symbolRenderer.updateFrame(viewport.width, viewport.height, drawLabelsScratch, drawPoisScratch);
    if (animating && !disposed) options.requestRender();
  }

  function hitPoiId(clientX: number, clientY: number): string | null {
    const localX = clientX - lastViewport.left;
    const localY = clientY - lastViewport.top;
    const radius = ICON_PX * 0.6;
    for (const [id, entry] of poiMap) {
      if (entry.targetOpacity === 0) continue;
      if (Math.abs(localX - entry.screenX) <= radius && Math.abs(localY - entry.screenY) <= radius) {
        return id;
      }
    }
    return null;
  }

  function syncSymbols(now: number, zoom: number): void {
    if (!anyLabelEnabled(flags) && !flags.pois) {
      clearSymbols();
      return;
    }
    const viewport = readViewport();
    if (needsLayout(now, zoom, options.surfaceRevision(), viewport)) {
      layout(now, zoom, viewport);
    }
    renderSymbols(now, viewport);
  }

  function update(now: number): void {
    if (disposed) return;
    options.getFlags(flags);
    const suspended = options.isSuspended();
    client.setEnabled(vectorMvtEnabled(flags) && !suspended);
    client.setSuspended(suspended);
    if (!vectorContentEnabled(flags)) {
      if (visuals.size > 0) clearTiles();
      if (placedMap.size > 0 || poiMap.size > 0) clearSymbols();
      syncRoot();
      return;
    }
    if (suspended || !options.getView(view)) {
      client.update();
      return;
    }
    if (vectorMvtEnabled(flags)) {
      client.setView(view);
      client.update();
    }
    const zoom = idealZoom(view);
    const mpp = metersPerPixel(view);
    syncTiles(now, zoom, mpp);
    syncSymbols(now, zoom);
    syncRoot();
  }

  return {
    update,
    setSuspended(suspended) {
      client.setSuspended(suspended);
    },
    setProvider(providerId) {
      client.setProvider?.(providerId);
      clearTiles();
      lastLayout.revision = -1;
      options.requestRender();
    },
    invalidate() {
      symbolRenderer.invalidate();
      clearTiles();
      for (const material of materials.values()) material.dispose();
      materials.clear();
      lastLayout.surface = Number.NaN;
      lastLayout.revision = -1;
      lastLayout.atMs = Number.NEGATIVE_INFINITY;
    },
    revision: () => visualRevision + client.revision() + staticTopoRevision,
    hitPoiAt(clientX, clientY) {
      const id = hitPoiId(clientX, clientY);
      return id ? (poiMap.get(id)?.info ?? null) : null;
    },
    stats: () => {
      const clientStats = client.stats();
      let activeLabels = 0;
      for (const entry of placedMap.values()) if (entry.targetOpacity > 0) activeLabels += 1;
      let activePois = 0;
      for (const entry of poiMap.values()) if (entry.targetOpacity > 0) activePois += 1;
      return {
        revision: visualRevision + clientStats.revision + staticTopoRevision,
        fetchesStarted: clientStats.fetchesStarted,
        inflight: clientStats.inflight,
        residentTiles: clientStats.resident,
        bytes: clientStats.bytes,
        roadVertices,
        railwayVertices,
        trailVertices,
        aerowayVertices,
        borderVertices,
        buildingVertices,
        contourVertices,
        hydroVertices,
        parkVertices,
        plssVertices,
        labels: activeLabels,
        pois: activePois,
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      scene.onPointerObservable.remove(pointer);
      client.dispose();
      if (ownGnisClient) gnisClient.dispose();
      if (ownPlssClient) plssClient.dispose();
      clearTiles();
      clearSymbols();
      symbolRenderer.dispose();
      for (const material of materials.values()) material.dispose();
      materials.clear();
      root.dispose(false, false);
    },
  };
}

function groundDistance(lat0: number, lon0: number, lat1: number, lon1: number): number {
  if (!Number.isFinite(lat0) || !Number.isFinite(lon0)) return Infinity;
  const dx = (lon1 - lon0) * 111_320 * Math.cos(((lat0 + lat1) * 0.5) * DEG);
  const dy = (lat1 - lat0) * 111_320;
  return Math.hypot(dx, dy);
}
