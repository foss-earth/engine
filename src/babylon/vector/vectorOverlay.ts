import {
  Color3, Mesh, PointerEventTypes, StandardMaterial, TransformNode, Vector3, VertexData,
  type Camera, type Matrix, type Scene,
} from "@babylonjs/core";
import { geodeticToEcef } from "../../camera/cameraMath.js";
import { worldViewportClientRect } from "../../browser/worldViewport.js";
import { projectEcefToClient } from "../anchorPan.js";
import { coveredWorldClips } from "../uiOcclusion.js";
import { DEFAULT_BOOTSTRAP_PLACES, type BootstrapPlace } from "../../vector/bootstrap.js";
import { createVectorClient, type VectorClient, type VectorFetch, type VectorTileDecoder } from "../../vector/client.js";
import { declutter, type ScreenLabel } from "../../vector/declutter.js";
import { buildingsShown, vectorContentEnabled, type VectorFlags } from "../../vector/flags.js";
import { buildBoundaryMeshes, buildBuildingMeshes, buildRoadMeshes, vertexCount } from "../../vector/geometry.js";
import { createHeightField } from "../../vector/heightField.js";
import type { MapPoint } from "../../vector/openMapTiles.js";
import {
  densityBudget, labelColorCss, labelFontPx, placePriority, placeTier, placeVisible,
  poiColor, poiPriority, poiVisible, roadNamePriority, roadNameVisible, tierQuotas,
  type LabelTier, type RoadKind,
} from "../../vector/style.js";
import {
  facesCamera, idealZoom, MAX_MERCATOR_LAT, metersPerPixel, tileBounds, tilePointToLonLat, viewEye,
  type Ecef, type VectorView,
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

export interface VectorOverlayStats {
  revision: number;
  fetchesStarted: number;
  inflight: number;
  residentTiles: number;
  bytes: number;
  roadVertices: number;
  borderVertices: number;
  buildingVertices: number;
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
}

interface TileVisual {
  key: string;
  node: TransformNode;
  meshes: Mesh[];
  roads: boolean;
  borders: boolean;
  buildings: boolean;
  surface: number;
  zoomBucket: number;
  mppBucket: number;
  roadVertices: number;
  borderVertices: number;
  buildingVertices: number;
  lift: number;
  /** lat, lon, height at the corners and the centre, from the mesh that is on screen. */
  probe: Float64Array;
}

interface PlacedLabel {
  id: string;
  name: string;
  fontPx: number;
  colorCss: string;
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

function normalizeName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

function semanticPointId(group: "place" | "road" | "poi", point: MapPoint, lat: number, lon: number, normName: string): string {
  if (point.featureId) return `${group}:${point.featureId}`;
  const scale = group === "place" ? 10 : 50;
  return `${group}:${point.kind}:${Math.round(lat * scale)},${Math.round(lon * scale)}:${normName}`;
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
    onChange: () => { if (!disposed) options.requestRender(); },
  });

  const symbolRenderer = createScreenSymbolRenderer(scene, options.getCamera);

  const flags: VectorFlags = {
    roads: false, borders: false, buildings: false, labels: false, pois: false,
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
    revision: -1, surface: Number.NaN, labels: false, pois: false, density: "", width: 0, height: 0,
    atMs: Number.NEGATIVE_INFINITY,
  };
  const sticky = new Set<string>();
  const drawLabelsScratch: ScreenLabelDrawItem[] = [];
  const drawPoisScratch: ScreenPoiDrawItem[] = [];
  const probeScratch = new Float64Array(5);

  let hovered: string | null = null;
  let disposed = false;
  let visualRevision = 0;
  let builtAt = Number.NEGATIVE_INFINITY;
  let roadVertices = 0;
  let borderVertices = 0;
  let buildingVertices = 0;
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
      // Clip space x in [-1, 1] left..right, y in [-1, 1] bottom..top; CSS y is top..bottom.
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

  function disposeMeshes(meshes: Mesh[]): void {
    for (const mesh of meshes) mesh.dispose(false, false);
    meshes.length = 0;
  }

  function clearTiles(): void {
    if (visuals.size === 0) return;
    for (const visual of visuals.values()) {
      disposeMeshes(visual.meshes);
      visual.node.dispose(false, false);
    }
    visuals.clear();
    roadVertices = 0;
    borderVertices = 0;
    buildingVertices = 0;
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
    borderVertices = 0;
    buildingVertices = 0;
    for (const visual of visuals.values()) {
      roadVertices += visual.roadVertices;
      borderVertices += visual.borderVertices;
      buildingVertices += visual.buildingVertices;
    }
  }

  function syncRoot(): void {
    const show = visuals.size > 0;
    if (root.isEnabled() === show) return;
    root.setEnabled(show);
    if (show) options.requestRender();
  }

  function buildTile(
    visual: TileVisual | null,
    key: string,
    tile: { z: number; x: number; y: number; key?: string },
    zoom: number,
    mpp: number,
    surface: number,
  ): TileVisual | null {
    const decoded = client.peek(tile);
    if (!decoded) return visual;
    const showBorders = Boolean(flags.borders);
    const showBuildings = buildingsShown(flags);
    const node = visual?.node ?? new TransformNode(`vector-tile-${key}`, scene);
    node.parent = root;
    const next: TileVisual = visual ?? {
      key, node, meshes: [], roads: false, borders: false, buildings: false,
      surface: Number.NaN, zoomBucket: Number.NaN, mppBucket: Number.NaN,
      roadVertices: 0, borderVertices: 0, buildingVertices: 0,
      lift: flags.roadLift, probe: new Float64Array(15),
    };
    disposeMeshes(next.meshes);
    const precise = options.preciseHeight();
    const columns = precise ? 16 : 12;
    const bounds = tileBounds(tile);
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
      next.probe[i * 3] = probes[i][0];
      next.probe[i * 3 + 1] = probes[i][1];
      next.probe[i * 3 + 2] = field(probes[i][0], probes[i][1]);
    }
    if (flags.roads) {
      const meshes = buildRoadMeshes(tile, decoded.roads, decoded.extent, zoom, mpp, field, flags.roadLift);
      next.roadVertices = vertexCount(meshes);
      for (const data of meshes) addMesh(next, `vector-roads-${key}`, data, -8);
    } else next.roadVertices = 0;

    if (showBorders) {
      const meshes = buildBoundaryMeshes(tile, decoded.boundaries, decoded.extent, zoom, mpp, field, flags.roadLift);
      next.borderVertices = vertexCount(meshes);
      for (const data of meshes) addMesh(next, `vector-borders-${key}`, data, -6);
    } else next.borderVertices = 0;

    if (showBuildings) {
      const meshes = buildBuildingMeshes(tile, decoded.buildings, decoded.extent, field);
      next.buildingVertices = vertexCount(meshes);
      for (const data of meshes) addMesh(next, `vector-buildings-${key}`, data, -1);
    } else next.buildingVertices = 0;

    next.roads = flags.roads;
    next.borders = showBorders;
    next.buildings = showBuildings;
    next.surface = surface;
    next.zoomBucket = Math.floor(zoom * 2);
    next.mppBucket = Math.round(Math.log2(Math.max(mpp, 1e-3)));
    next.lift = flags.roadLift;
    return next;
  }

  function addMesh(
    visual: TileVisual,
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
    visual.meshes.push(mesh);
  }

  function syncTiles(now: number, zoom: number, mpp: number): void {
    const showBorders = Boolean(flags.borders);
    const showBuildings = buildingsShown(flags);
    if (!flags.roads && !showBorders && !showBuildings) {
      clearTiles();
      return;
    }
    const surface = options.surfaceRevision();
    const zoomBucket = Math.floor(zoom * 2);
    const mppBucket = Math.round(Math.log2(Math.max(mpp, 1e-3)));
    const tiles = client.tiles();
    const seen = new Set<string>();
    const recheck: TileVisual[] = [];
    for (let i = 0; i < tiles.length; i++) {
      const tile = tiles[i];
      const key = tile.key ?? `${tile.z}/${tile.x}/${tile.y}`;
      const visual = visuals.get(key);
      if (
        !visual
        || visual.roads !== flags.roads
        || visual.borders !== showBorders
        || visual.buildings !== showBuildings
        || visual.zoomBucket !== zoomBucket
        || visual.mppBucket !== mppBucket
        || visual.lift !== flags.roadLift
      ) continue;
      if (visual.surface !== surface) recheck.push(visual);
    }
    if (recheck.length > 0) {
      inFrame(() => {
        for (const visual of recheck) {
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
          }
        }
      });
    }
    let builtNow = 0;
    const already = builtAt === now;
    let dirty = false;
    for (let i = 0; i < tiles.length; i++) {
      const tile = tiles[i];
      const key = tile.key ?? `${tile.z}/${tile.x}/${tile.y}`;
      seen.add(key);
      const visual = visuals.get(key);
      const fresh = visual
        && visual.roads === flags.roads
        && visual.borders === showBorders
        && visual.buildings === showBuildings
        && visual.surface === surface
        && visual.zoomBucket === zoomBucket
        && visual.mppBucket === mppBucket
        && visual.lift === flags.roadLift;
      if (fresh || already || builtNow >= 2 || !client.peek(tile)) continue;
      const next = buildTile(visual ?? null, key, tile, zoom, mpp, surface);
      builtNow += 1;
      builtAt = now;
      dirty = true;
      if (visual && !next) visuals.delete(key);
      if (next) visuals.set(key, next);
    }
    dropKeys.length = 0;
    for (const key of visuals.keys()) if (!seen.has(key)) dropKeys.push(key);
    for (const key of dropKeys) {
      const visual = visuals.get(key);
      if (!visual) continue;
      disposeMeshes(visual.meshes);
      visual.node.dispose(false, false);
      visuals.delete(key);
      dirty = true;
    }
    if (dirty) {
      recount();
      note();
    }
    for (let i = 0; i < tiles.length; i++) {
      const tile = tiles[i];
      const key = tile.key ?? `${tile.z}/${tile.x}/${tile.y}`;
      const visual = visuals.get(key);
      const fresh = visual
        && visual.roads === flags.roads
        && visual.borders === showBorders
        && visual.buildings === showBuildings
        && visual.surface === surface
        && visual.zoomBucket === zoomBucket
        && visual.mppBucket === mppBucket
        && visual.lift === flags.roadLift;
      if (!fresh && client.peek(tile)) {
        options.requestRender();
        break;
      }
    }
  }

  function rememberLayout(now: number, zoom: number, surface: number, viewport: ViewportBox): void {
    lastLayout.lat = view.latDeg;
    lastLayout.lon = view.lonDeg;
    lastLayout.heading = view.headingDeg;
    lastLayout.pitch = view.pitchDeg;
    lastLayout.zoom = zoom;
    lastLayout.revision = client.revision();
    lastLayout.surface = surface;
    lastLayout.labels = flags.labels;
    lastLayout.pois = flags.pois;
    lastLayout.density = flags.density;
    lastLayout.width = viewport.width;
    lastLayout.height = viewport.height;
    lastLayout.atMs = now;
  }

  function needsLayout(now: number, zoom: number, surface: number, viewport: ViewportBox): boolean {
    const immediate = client.revision() !== lastLayout.revision
      || surface !== lastLayout.surface
      || flags.labels !== lastLayout.labels
      || flags.pois !== lastLayout.pois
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
    rememberLayout(now, zoom, surface, viewport);

    const candidates: Candidate[] = [];
    const seenIds = new Set<string>();
    const seenPlaceNames = new Set<string>();

    const tiles = client.tiles();
    for (let t = 0; t < tiles.length; t++) {
      const tile = tiles[t];
      const decoded = client.peek(tile);
      if (!decoded) continue;
      if (flags.labels) {
        pushMvtPoints(candidates, seenIds, seenPlaceNames, tile, decoded.extent, decoded.places, "place", zoom);
        pushMvtPoints(candidates, seenIds, seenPlaceNames, tile, decoded.extent, decoded.roadNames, "road", zoom);
      }
      if (flags.pois && poiVisible(zoom)) {
        pushMvtPoints(candidates, seenIds, seenPlaceNames, tile, decoded.extent, decoded.pois, "poi", zoom);
      }
    }

    // Static public-domain coarse + polar bootstrap (instant z0–z6.5 & permanent |lat| > 85.05° coverage).
    if (flags.labels) {
      for (let i = 0; i < bootstrapPlaces.length; i++) {
        const place = bootstrapPlaces[i];
        const isPolar = Math.abs(place.latDeg) > MAX_MERCATOR_LAT;
        if (!isPolar && zoom >= 6.5) continue;
        if (!placeVisible(place.kind, place.rank, zoom)) continue;
        const normName = normalizeName(place.name);
        if (!normName || seenPlaceNames.has(normName)) continue;
        const id = `boot:${place.kind}:${normName}`;
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        const fontPx = labelFontPx("place", place.kind);
        const metrics = symbolRenderer.measureLabel(place.name, fontPx);
        candidates.push({
          id,
          normName,
          name: place.name,
          priority: placePriority(place.kind, place.rank),
          tier: placeTier("place", place.kind),
          fontPx,
          colorCss: labelColorCss("place", place.kind),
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

    const textLimit = (flags.labels ? budget.labels : 0) + (flags.pois ? budget.pois : 0);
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
    tile: { z: number; x: number; y: number; key?: string },
    extent: number,
    points: readonly MapPoint[],
    group: "place" | "road" | "poi",
    zoom: number,
  ): void {
    for (let i = 0; i < points.length; i++) {
      const point = points[i];
      if (group === "place" && !placeVisible(point.kind, point.rank, zoom)) continue;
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
      const metrics = symbolRenderer.measureLabel(point.name, fontPx);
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
        colorCss: labelColorCss(group, point.kind),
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
    if (!flags.labels && !flags.pois) {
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
    client.setEnabled(vectorContentEnabled(flags) && !suspended);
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
    client.setView(view);
    client.update();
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
    invalidate() {
      symbolRenderer.invalidate();
      clearTiles();
      for (const material of materials.values()) material.dispose();
      materials.clear();
      lastLayout.surface = Number.NaN;
      lastLayout.revision = -1;
      lastLayout.atMs = Number.NEGATIVE_INFINITY;
    },
    revision: () => visualRevision + client.revision(),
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
        revision: visualRevision + clientStats.revision,
        fetchesStarted: clientStats.fetchesStarted,
        inflight: clientStats.inflight,
        residentTiles: clientStats.resident,
        bytes: clientStats.bytes,
        roadVertices,
        borderVertices,
        buildingVertices,
        labels: activeLabels,
        pois: activePois,
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      scene.onPointerObservable.remove(pointer);
      client.dispose();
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
