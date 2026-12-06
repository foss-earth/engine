import {
  Color3, DynamicTexture, Mesh, PointerEventTypes, Sprite, StandardMaterial, TransformNode, Vector3, VertexBuffer, VertexData,
  type Camera, type Matrix, type Scene, type SpriteManager,
} from "@babylonjs/core";
import { geodeticToEcef } from "../../camera/cameraMath.js";
import type { PoiDescriptor } from "../../layers/types.js";
import { createPointSprite, createPointSpriteManager, disposeSpriteManagers } from "../../sprites/spriteManager.js";
import { projectEcefToClient } from "../anchorPan.js";
import { createVectorClient, type VectorClient, type VectorFetch } from "../../vector/client.js";
import { declutter, type ScreenLabel } from "../../vector/declutter.js";
import { buildingsShown, vectorContentEnabled, type VectorFlags } from "../../vector/flags.js";
import { buildBuildingMeshes, buildRoadMeshes, vertexCount, writeBillboardQuad } from "../../vector/geometry.js";
import { createHeightField } from "../../vector/heightField.js";
import type { MapPoint } from "../../vector/openMapTiles.js";
import {
  densityBudget, labelFontPx, placePriority, placeVisible, poiColor, poiPriority, poiVisible, roadNamePriority, roadNameVisible,
  type RoadKind,
} from "../../vector/style.js";
import { idealZoom, metersPerPixel, tileBounds, tilePointToLonLat, viewEye, type Ecef, type VectorView } from "../../vector/tileMath.js";

const DEG = Math.PI / 180;
const LABEL_CELL = 128;
const LABEL_COLUMNS = 8;
const LABEL_CAPACITY = LABEL_COLUMNS * LABEL_COLUMNS;

export interface VectorOverlayStats {
  revision: number;
  fetchesStarted: number;
  inflight: number;
  residentTiles: number;
  bytes: number;
  roadVertices: number;
  buildingVertices: number;
  labels: number;
  pois: number;
}

export interface VectorOverlay {
  update(nowMs: number): void;
  setSuspended(suspended: boolean): void;
  invalidate(): void;
  revision(): number;
  stats(): VectorOverlayStats;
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
}

interface TileVisual {
  key: string;
  node: TransformNode;
  meshes: Mesh[];
  roads: boolean;
  buildings: boolean;
  surface: number;
  zoomBucket: number;
  mppBucket: number;
  roadVertices: number;
  buildingVertices: number;
  lift: number;
  /** lat, lon, height at the corners and the centre, from the mesh that is on screen. */
  probe: Float64Array;
}

/** Above the globe. The depth buffer cannot separate a label a few metres up from the ground under it. */
const SYMBOL_GROUP = 3;

interface PlacedLabel {
  id: string;
  name: string;
  fontPx: number;
  widthPx: number;
  heightPx: number;
  anchor: Ecef;
  halfW: number;
  halfH: number;
  shiftUp: number;
  u0: number;
  v0: number;
  u1: number;
  v1: number;
}

interface PoiSlot {
  id: string;
  mesh: Mesh;
  descriptor: PoiDescriptor;
  info: { name: string; class: string; subclass: string; rank: number };
  screen: { x: number; y: number; width: number; height: number };
  positions: Float32Array;
  half: number;
}

interface Candidate {
  id: string;
  name: string;
  priority: number;
  fontPx: number;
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

export function createVectorOverlay(options: VectorOverlayOptions): VectorOverlay {
  const { scene } = options;
  const root = new TransformNode("vector-overlay", scene);
  root.parent = options.parent;
  root.setEnabled(false);
  const client: VectorClient = createVectorClient({
    fetch: options.fetch,
    nowMs: options.nowMs,
    after: options.after,
    onDownloadBytes: options.onDownloadBytes,
    onChange: () => { if (!disposed) options.requestRender(); },
  });
  const flags: VectorFlags = {
    roads: false, buildings: false, labels: false, pois: false, buildingsOverPhotorealistic: false, photorealistic: false, density: "balanced", roadLift: 2,
  };
  const view: VectorView = {
    latDeg: 0, lonDeg: 0, headingDeg: 0, pitchDeg: 90, distanceMeters: 1, fovRad: 1, viewportWidthPx: 1, viewportHeightPx: 1,
  };
  const visuals = new Map<string, TileVisual>();
  const poiSlots = new Map<string, PoiSlot>();
  const materials = new Map<string, StandardMaterial>();
  const dropKeys: string[] = [];
  const tmp = new Vector3();
  const projectTmp = new Vector3();
  const eye = { x: 0, y: 0, z: 0 };
  const up = { x: 0, y: 0, z: 0 };
  const lastEye = { x: Number.NaN, y: Number.NaN, z: Number.NaN };
  const lastLayout = {
    lat: Number.NaN, lon: Number.NaN, heading: Number.NaN, pitch: Number.NaN, zoom: Number.NaN,
    revision: -1, surface: Number.NaN, labels: false, pois: false, density: "", width: 0, height: 0,
  };
  const sticky = new Set<string>();
  let placed: PlacedLabel[] = [];
  let labelMesh: Mesh | null = null;
  let labelPositions = new Float32Array(0);
  let labelTexture: DynamicTexture | null = null;
  let labelSprites: SpriteManager | null = null;
  const labelPool: Sprite[] = [];
  let canDraw: boolean | null = null;
  let hovered: string | null = null;
  let disposed = false;
  let visualRevision = 0;
  let builtAt = Number.NEGATIVE_INFINITY;
  let roadVertices = 0;
  let buildingVertices = 0;
  let symbolsGrouped = false;
  const probeScratch = new Float64Array(5);

  const pointer = scene.onPointerObservable.add(info => {
    if (disposed || info.type !== PointerEventTypes.POINTERMOVE || poiSlots.size === 0) return;
    const event = info.event as { clientX?: number; clientY?: number };
    if (typeof event.clientX !== "number" || typeof event.clientY !== "number") return;
    const hit = hitPoi(event.clientX, event.clientY);
    if (hit === hovered) return;
    setHover(hit);
  });

  function note(): void {
    visualRevision += 1;
    if (!disposed) options.requestRender();
  }

  function solid(name: string, color: readonly [number, number, number, number], zOffset: number): StandardMaterial {
    const key = `${name}:${color[0].toFixed(3)}:${color[1].toFixed(3)}:${color[2].toFixed(3)}:${zOffset}`;
    const existing = materials.get(key);
    if (existing) return existing;
    const material = new StandardMaterial(key, scene);
    material.disableLighting = true;
    material.emissiveColor = new Color3(color[0], color[1], color[2]);
    material.diffuseColor = Color3.Black();
    material.specularColor = Color3.Black();
    material.backFaceCulling = false;
    material.zOffset = zOffset;
    material.fogEnabled = false;
    materials.set(key, material);
    return material;
  }

  function textAvailable(): boolean {
    if (canDraw !== null) return canDraw;
    try {
      canDraw = typeof document !== "undefined" && typeof document.createElement("canvas").getContext("2d")?.fillText === "function";
    } catch {
      canDraw = false;
    }
    return canDraw;
  }

  function readEye(): boolean {
    viewEye(view, eye, up);
    return Number.isFinite(eye.x + eye.y + eye.z + up.x + up.y + up.z);
  }

  function project(point: Ecef): { x: number; y: number } | null {
    const camera = options.getCamera();
    const canvas = options.canvas;
    if (!camera || !canvas) return null;
    projectTmp.set(point.x, point.y, point.z);
    const parent = options.getWorldMatrix();
    if (parent) Vector3.TransformCoordinatesToRef(projectTmp, parent, projectTmp);
    return projectEcefToClient(projectTmp, scene, camera, canvas);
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
    buildingVertices = 0;
    note();
  }

  function clearSymbols(): void {
    const had = placed.length > 0 || poiSlots.size > 0;
    placed = [];
    sticky.clear();
    labelMesh?.dispose(false, false);
    labelMesh = null;
    for (const sprite of labelPool) sprite.isVisible = false;
    setHover(null);
    for (const slot of poiSlots.values()) slot.mesh.dispose(false, false);
    poiSlots.clear();
    if (had) note();
  }

  function recount(): void {
    roadVertices = 0;
    buildingVertices = 0;
    for (const visual of visuals.values()) {
      roadVertices += visual.roadVertices;
      buildingVertices += visual.buildingVertices;
    }
  }

  function syncRoot(): void {
    const show = visuals.size > 0 || placed.length > 0 || poiSlots.size > 0;
    if (root.isEnabled() === show) return;
    root.setEnabled(show);
    if (show) options.requestRender();
  }

  function buildTile(visual: TileVisual | null, key: string, tile: { z: number; x: number; y: number; key?: string }, zoom: number, mpp: number, surface: number): TileVisual | null {
    const decoded = client.peek(tile);
    if (!decoded) return visual;
    const showBuildings = buildingsShown(flags);
    const node = visual?.node ?? new TransformNode(`vector-tile-${key}`, scene);
    node.parent = root;
    const next: TileVisual = visual ?? {
      key, node, meshes: [], roads: false, buildings: false, surface: Number.NaN, zoomBucket: Number.NaN, mppBucket: Number.NaN, roadVertices: 0, buildingVertices: 0,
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
      [bounds.north, bounds.west], [bounds.north, bounds.east], [bounds.south, bounds.west], [bounds.south, bounds.east], [midLat, midLon],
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
    if (showBuildings) {
      const meshes = buildBuildingMeshes(tile, decoded.buildings, decoded.extent, field);
      next.buildingVertices = vertexCount(meshes);
      for (const data of meshes) addMesh(next, `vector-buildings-${key}`, data, -1);
    } else next.buildingVertices = 0;
    next.roads = flags.roads;
    next.buildings = showBuildings;
    next.surface = surface;
    next.zoomBucket = Math.floor(zoom * 2);
    next.mppBucket = Math.round(Math.log2(Math.max(mpp, 1e-3)));
    next.lift = flags.roadLift;
    return next;
  }

  function addMesh(visual: TileVisual, name: string, data: { origin: Ecef; positions: Float32Array; indices: Uint32Array; color: [number, number, number, number] }, zOffset: number): void {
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
    const showBuildings = buildingsShown(flags);
    if (!flags.roads && !showBuildings) {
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
      if (!visual || visual.roads !== flags.roads || visual.buildings !== showBuildings || visual.zoomBucket !== zoomBucket || visual.mppBucket !== mppBucket || visual.lift !== flags.roadLift) continue;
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
    const seenBuild = seen;
    let builtNow = 0;
    const already = builtAt === now;
    let dirty = false;
    for (let i = 0; i < tiles.length; i++) {
      const tile = tiles[i];
      const key = tile.key ?? `${tile.z}/${tile.x}/${tile.y}`;
      seenBuild.add(key);
      const visual = visuals.get(key);
      const fresh = visual
        && visual.roads === flags.roads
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

  function rememberLayout(zoom: number, surface: number): void {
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
    lastLayout.width = view.viewportWidthPx;
    lastLayout.height = view.viewportHeightPx;
  }

  function needsLayout(zoom: number, surface: number): boolean {
    const moved = groundDistance(lastLayout.lat, lastLayout.lon, view.latDeg, view.lonDeg) > Math.max(40, view.distanceMeters * 0.08);
    return moved
      || Math.abs(view.headingDeg - lastLayout.heading) > 3
      || Math.abs(view.pitchDeg - lastLayout.pitch) > 3
      || Math.abs(zoom - lastLayout.zoom) > 0.35
      || client.revision() !== lastLayout.revision
      || surface !== lastLayout.surface
      || flags.labels !== lastLayout.labels
      || flags.pois !== lastLayout.pois
      || flags.density !== lastLayout.density
      || view.viewportWidthPx !== lastLayout.width
      || view.viewportHeightPx !== lastLayout.height;
  }

  function useSymbolGroup(mesh: Mesh): void {
    mesh.renderingGroupId = SYMBOL_GROUP;
    if (symbolsGrouped) return;
    symbolsGrouped = true;
    try { scene.setRenderingAutoClearDepthStencil(SYMBOL_GROUP, true, true, false); }
    catch { /* The scene can already be gone. */ }
  }

  function layout(zoom: number, mpp: number): void {
    if (!readEye()) return;
    const surface = options.surfaceRevision();
    rememberLayout(zoom, surface);
    const rect = options.canvas?.getBoundingClientRect() ?? { left: 0, top: 0, right: 0, bottom: 0 };
    const candidates: Candidate[] = [];
    const tiles = client.tiles();
    for (let t = 0; t < tiles.length; t++) {
      const tile = tiles[t];
      const decoded = client.peek(tile);
      if (!decoded) continue;
      if (flags.labels) {
        pushPoints(candidates, tile, decoded.extent, decoded.places, "place", zoom);
        pushPoints(candidates, tile, decoded.extent, decoded.roadNames, "road", zoom);
      }
      if (flags.pois && poiVisible(zoom)) pushPoints(candidates, tile, decoded.extent, decoded.pois, "poi", zoom);
    }
    candidates.sort((a, b) => b.priority - a.priority);
    if (candidates.length > 360) candidates.length = 360;
    const visible: Candidate[] = [];
    for (const candidate of candidates) {
      const rough = geodeticToEcef(candidate.lat * DEG, candidate.lon * DEG, 0);
      const screen = project(rough);
      if (!screen) continue;
      if (screen.x < rect.left - 80 || screen.x > rect.right + 80 || screen.y < rect.top - 80 || screen.y > rect.bottom + 80) continue;
      candidate.x = screen.x;
      candidate.y = screen.y;
      visible.push(candidate);
    }
    // A broken projection used to throw every name away. Keep the strongest ones in the loaded tiles.
    if (visible.length === 0) {
      const allowance = densityBudget(flags.density);
      let labelsLeft = flags.labels ? allowance.labels : 0;
      let poisLeft = flags.pois ? allowance.pois : 0;
      for (let i = 0; i < candidates.length && (labelsLeft > 0 || poisLeft > 0); i++) {
        const poi = candidates[i].group === "poi";
        if (poi ? poisLeft <= 0 : labelsLeft <= 0) continue;
        if (poi) poisLeft -= 1;
        else labelsLeft -= 1;
        candidates[i].x = 0;
        candidates[i].y = visible.length * 48;
        visible.push(candidates[i]);
      }
    }
    const budget = densityBudget(flags.density);
    const iconPx = 18;
    const pois = visible.filter(candidate => candidate.group === "poi");
    const poiLabels: ScreenLabel[] = pois.map(candidate => ({
      id: candidate.id, x: candidate.x, y: candidate.y, width: iconPx, height: iconPx, priority: candidate.priority,
    }));
    const keptPois = new Set(declutter(poiLabels, flags.pois ? budget.pois : 0, 4, sticky));
    const blocked: ScreenLabel[] = [];
    const texts: ScreenLabel[] = [];
    for (const candidate of visible) {
      if (candidate.group === "poi") {
        if (!keptPois.has(candidate.id)) continue;
        blocked.push({ id: candidate.id, x: candidate.x, y: candidate.y, width: iconPx, height: iconPx, priority: candidate.priority });
        texts.push({
          id: `${candidate.id}:name`,
          x: candidate.x,
          y: candidate.y - iconPx,
          width: candidate.width,
          height: candidate.height,
          priority: candidate.priority - 1,
        });
      } else {
        texts.push({ id: candidate.id, x: candidate.x, y: candidate.y, width: candidate.width, height: candidate.height, priority: candidate.priority });
      }
    }
    const textLimit = (flags.labels ? budget.labels : 0) + (flags.pois ? budget.pois : 0);
    const keptText = new Set(declutter(texts, textLimit, 4, sticky, blocked));
    const nextSticky = new Set<string>();
    for (const id of keptPois) nextSticky.add(id);
    for (const id of keptText) nextSticky.add(id);
    sticky.clear();
    for (const id of nextSticky) sticky.add(id);
    const iconHalf = Math.min(40, Math.max(3.5, iconPx * 0.5 * mpp));
    const lift = Math.max(3, mpp * 1.5);
    const nextPlaced: PlacedLabel[] = [];
    const nextPois: Candidate[] = [];
    const heights = new Map<string, number>();
    inFrame(() => {
      for (const candidate of visible) {
        const named = candidate.group === "poi" ? keptText.has(`${candidate.id}:name`) : keptText.has(candidate.id);
        const icon = candidate.group === "poi" && keptPois.has(candidate.id);
        if (!named && !icon) continue;
        const sampled = options.sampleHeight(candidate.lat, candidate.lon);
        heights.set(candidate.id, sampled ?? 0);
        if (icon) nextPois.push(candidate);
      }
    });
    for (const candidate of visible) {
      const height = heights.get(candidate.id);
      if (height === undefined) continue;
      const named = candidate.group === "poi" ? keptText.has(`${candidate.id}:name`) : keptText.has(candidate.id);
      if (!named) continue;
      const anchor = geodeticToEcef(candidate.lat * DEG, candidate.lon * DEG, height + 2);
      const halfW = candidate.width * mpp * 0.5;
      const halfH = candidate.height * mpp * 0.5;
      nextPlaced.push({
        id: candidate.id,
        name: candidate.name,
        fontPx: candidate.fontPx,
        widthPx: candidate.width,
        heightPx: candidate.height,
        anchor,
        halfW,
        halfH,
        shiftUp: candidate.group === "poi" ? halfH + iconHalf : 0,
        u0: 0, v0: 0, u1: 0, v1: 0,
      });
    }
    rebuildLabels(nextPlaced, lift);
    rebuildPois(nextPois, heights, iconHalf, lift);
    billboard(true);
  }

  function rebuildLabels(next: PlacedLabel[], lift: number): void {
    placed = next.slice(0, LABEL_CAPACITY);
    if (labelMesh) {
      labelMesh.dispose(false, false);
      labelMesh = null;
    }
    if (placed.length === 0) {
      for (const sprite of labelPool) sprite.isVisible = false;
      note();
      return;
    }
    if (showLabelSprites(placed, lift)) {
      note();
      return;
    }
    const origin = geodeticToEcef(view.latDeg * DEG, view.lonDeg * DEG, 0);
    const count = placed.length;
    labelPositions = new Float32Array(count * 12);
    const indices = new Uint32Array(count * 6);
    for (let i = 0; i < count; i++) {
      const label = placed[i];
      writeBillboardQuad(label.anchor, origin, eye, up, label.halfW, label.halfH, lift, label.shiftUp, labelPositions, i * 12);
      const base = i * 4;
      const index = i * 6;
      indices[index] = base;
      indices[index + 1] = base + 1;
      indices[index + 2] = base + 2;
      indices[index + 3] = base;
      indices[index + 4] = base + 2;
      indices[index + 5] = base + 3;
    }
    labelMesh = new Mesh("vector-labels", scene);
    labelMesh.parent = root;
    labelMesh.isPickable = false;
    labelMesh.alwaysSelectAsActiveMesh = true;
    labelMesh.material = solid("vector-label-plain", [0.96, 0.97, 0.98, 1], -8);
    useSymbolGroup(labelMesh);
    labelMesh.position.set(origin.x, origin.y, origin.z);
    const vertex = new VertexData();
    vertex.positions = labelPositions;
    vertex.indices = indices;
    vertex.applyToMesh(labelMesh, true);
    note();
  }

  function showLabelSprites(labels: PlacedLabel[], lift: number): boolean {
    const manager = ensureLabelSprites();
    if (!manager || !labelTexture) return false;
    const context = labelTexture.getContext();
    const size = LABEL_CELL * LABEL_COLUMNS;
    context.clearRect(0, 0, size, size);
    for (let i = 0; i < labels.length; i++) {
      const label = labels[i];
      const col = i % LABEL_COLUMNS;
      const row = Math.floor(i / LABEL_COLUMNS);
      const x = col * LABEL_CELL;
      const y = row * LABEL_CELL;
      const paint = context as typeof context & { textAlign: string; textBaseline: string };
      const cx = x + LABEL_CELL / 2;
      const cy = y + LABEL_CELL / 2;
      paint.textAlign = "center";
      paint.textBaseline = "middle";
      paint.font = "bold 64px sans-serif";
      paint.lineJoin = "round";
      paint.miterLimit = 2;
      paint.lineWidth = 14;
      paint.strokeStyle = "#0c1218";
      paint.strokeText(label.name, cx, cy, LABEL_CELL - 28);
      paint.fillStyle = "#f7f4ea";
      paint.fillText(label.name, cx, cy, LABEL_CELL - 28);
      let sprite = labelPool[i];
      if (!sprite) {
        sprite = createPointSprite({
          manager, name: "vector-label", position: Vector3.Zero(), size: 1, cellIndex: i, isPickable: false,
        });
        labelPool[i] = sprite;
      }
      sprite.cellIndex = i;
      sprite.isVisible = true;
      // A right-handed scene mirrors sprite U. Cancel that so the word reads left to right.
      sprite.invertU = scene.useRightHandedSystem;
      // The glyph fills about half the cell. The rest of the cell stays clear.
      sprite.height = Math.max(8, label.halfH * 4);
      sprite.width = Math.max(sprite.height * 0.8, label.halfW * 2.2);
      placeSymbol(label.anchor, lift + label.shiftUp, sprite.position);
    }
    for (let i = labels.length; i < labelPool.length; i++) labelPool[i].isVisible = false;
    // Sprite cell 0 starts at V = 0, and the top of the quad samples that edge.
    // Uploading with the Y flip puts the first row at the far end of the atlas:
    // every word turns over, and a name lands on another place's sprite.
    labelTexture.update(false);
    return true;
  }

  function ensureLabelSprites(): SpriteManager | null {
    if (labelSprites) return labelSprites;
    if (!textAvailable()) return null;
    try {
      const size = LABEL_CELL * LABEL_COLUMNS;
      labelTexture = new DynamicTexture("vector-label-atlas", { width: size, height: size }, scene, false);
      labelTexture.hasAlpha = true;
      labelSprites = createPointSpriteManager({
        scene, name: "vector-labels", capacity: LABEL_CAPACITY, minCapacity: LABEL_CAPACITY,
        texture: labelTexture, cellSize: LABEL_CELL, renderingGroupId: SYMBOL_GROUP, isPickable: false,
      });
      labelSprites.disableDepthWrite = true;
      labelSprites.fogEnabled = false;
      try { scene.setRenderingAutoClearDepthStencil(SYMBOL_GROUP, true, true, false); }
      catch { /* The scene can already be gone. */ }
      symbolsGrouped = true;
      return labelSprites;
    } catch {
      canDraw = false;
      labelTexture?.dispose();
      labelTexture = null;
      return null;
    }
  }

  function disposeLabelSprites(): void {
    if (labelSprites) disposeSpriteManagers([labelSprites]);
    labelSprites = null;
    labelTexture = null;
    labelPool.length = 0;
  }

  function placeSymbol(anchor: Ecef, lift: number, out: Vector3): void {
    const dx = eye.x - anchor.x;
    const dy = eye.y - anchor.y;
    const dz = eye.z - anchor.z;
    const length = Math.hypot(dx, dy, dz) || 1;
    tmp.set(anchor.x + dx / length * lift, anchor.y + dy / length * lift, anchor.z + dz / length * lift);
    const parent = options.getWorldMatrix();
    if (parent) Vector3.TransformCoordinatesToRef(tmp, parent, tmp);
    out.copyFrom(tmp);
  }

  function rebuildPois(next: Candidate[], heights: ReadonlyMap<string, number>, half: number, lift: number): void {
    const keep = new Set(next.map(candidate => candidate.id));
    for (const [id, slot] of poiSlots) {
      if (keep.has(id)) continue;
      if (hovered === id) setHover(null);
      slot.mesh.dispose(false, false);
      poiSlots.delete(id);
    }
    for (const candidate of next) {
      const height = heights.get(candidate.id) ?? 0;
      const anchor = geodeticToEcef(candidate.lat * DEG, candidate.lon * DEG, height + 2);
      let slot = poiSlots.get(candidate.id);
      if (!slot) {
        const mesh = new Mesh(`vector-poi-${poiSlots.size}`, scene);
        mesh.parent = root;
        mesh.isPickable = true;
        mesh.alwaysSelectAsActiveMesh = true;
        useSymbolGroup(mesh);
        const positions = new Float32Array(12);
        const descriptor: PoiDescriptor = { mesh, getPosition: () => mesh.position };
        const info = { name: candidate.name, class: candidate.kind, subclass: candidate.subclass, rank: candidate.rank };
        mesh.metadata = { poi: descriptor, vectorPoi: info };
        slot = {
          id: candidate.id, mesh, descriptor, info, positions, half,
          screen: { x: candidate.x, y: candidate.y, width: 18, height: 18 },
        };
        poiSlots.set(candidate.id, slot);
        writeBillboardQuad(anchor, anchor, eye, up, half, half, lift, 0, positions, 0);
        const vertex = new VertexData();
        vertex.positions = positions;
        vertex.indices = [0, 1, 2, 0, 2, 3];
        vertex.applyToMesh(mesh, true);
      }
      slot.half = half;
      slot.info.name = candidate.name;
      slot.info.class = candidate.kind;
      slot.info.subclass = candidate.subclass;
      slot.info.rank = candidate.rank;
      slot.screen.x = candidate.x;
      slot.screen.y = candidate.y;
      slot.mesh.position.set(anchor.x, anchor.y, anchor.z);
      slot.mesh.material = solid("vector-poi", poiColor(candidate.kind), -5);
    }
    note();
  }

  function billboard(force: boolean): void {
    if (placed.length === 0 && poiSlots.size === 0) return;
    if (!readEye()) return;
    const moved = Math.hypot(eye.x - lastEye.x, eye.y - lastEye.y, eye.z - lastEye.z);
    if (!force && moved < Math.max(0.25, view.distanceMeters * 0.002)) return;
    lastEye.x = eye.x;
    lastEye.y = eye.y;
    lastEye.z = eye.z;
    const lift = Math.max(3, metersPerPixel(view) * 1.5);
    if (labelSprites) {
      for (let i = 0; i < placed.length; i++) {
        const label = placed[i];
        const sprite = labelPool[i];
        if (!sprite) continue;
        placeSymbol(label.anchor, lift + label.shiftUp, sprite.position);
      }
    } else if (labelMesh && placed.length > 0 && labelPositions.length === placed.length * 12) {
      const origin = { x: labelMesh.position.x, y: labelMesh.position.y, z: labelMesh.position.z };
      for (let i = 0; i < placed.length; i++) {
        const label = placed[i];
        writeBillboardQuad(label.anchor, origin, eye, up, label.halfW, label.halfH, lift, label.shiftUp, labelPositions, i * 12);
      }
      labelMesh.updateVerticesData(VertexBuffer.PositionKind, labelPositions, false);
    }
    for (const slot of poiSlots.values()) {
      const anchor = { x: slot.mesh.position.x, y: slot.mesh.position.y, z: slot.mesh.position.z };
      writeBillboardQuad(anchor, anchor, eye, up, slot.half, slot.half, lift, 0, slot.positions, 0);
      slot.mesh.updateVerticesData(VertexBuffer.PositionKind, slot.positions, false);
    }
  }

  function hitPoi(x: number, y: number): string | null {
    for (const slot of poiSlots.values()) {
      if (Math.abs(x - slot.screen.x) <= slot.screen.width / 2 && Math.abs(y - slot.screen.y) <= slot.screen.height / 2) return slot.id;
    }
    return null;
  }

  function setHover(id: string | null): void {
    if (id === hovered) return;
    const previous = hovered ? poiSlots.get(hovered) : undefined;
    previous?.mesh.scaling.setAll(1);
    hovered = id;
    poiSlots.get(id ?? "")?.mesh.scaling.setAll(1.25);
    options.requestRender();
  }

  function syncSymbols(zoom: number, mpp: number): void {
    if (!flags.labels && !flags.pois) {
      clearSymbols();
      return;
    }
    if (needsLayout(zoom, options.surfaceRevision())) layout(zoom, mpp);
    else billboard(false);
  }

  function update(now: number): void {
    if (disposed) return;
    options.getFlags(flags);
    const suspended = options.isSuspended();
    client.setEnabled(vectorContentEnabled(flags) && !suspended);
    client.setSuspended(suspended);
    if (!vectorContentEnabled(flags)) {
      if (visuals.size > 0) clearTiles();
      if (placed.length > 0 || poiSlots.size > 0) clearSymbols();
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
    syncSymbols(zoom, mpp);
    syncRoot();
  }

  return {
    update,
    setSuspended(suspended) {
      client.setSuspended(suspended);
    },
    invalidate() {
      canDraw = null;
      disposeLabelSprites();
      lastLayout.surface = Number.NaN;
      lastLayout.revision = -1;
      for (const visual of visuals.values()) visual.surface = Number.NaN;
    },
    revision: () => visualRevision + client.revision(),
    stats: () => {
      const clientStats = client.stats();
      return {
        revision: visualRevision + clientStats.revision,
        fetchesStarted: clientStats.fetchesStarted,
        inflight: clientStats.inflight,
        residentTiles: clientStats.resident,
        bytes: clientStats.bytes,
        roadVertices,
        buildingVertices,
        labels: placed.length,
        pois: poiSlots.size,
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      scene.onPointerObservable.remove(pointer);
      client.dispose();
      clearTiles();
      clearSymbols();
      disposeLabelSprites();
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

function pushPoints(
  out: Candidate[],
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
    const fontPx = labelFontPx(group, point.kind);
    const priority = group === "place" ? placePriority(point.kind, point.rank) : group === "road" ? roadNamePriority(point.kind as RoadKind) : poiPriority(point.rank);
    out.push({
      id: `${group}:${tile.key ?? `${tile.z}/${tile.x}/${tile.y}`}:${i}:${point.name}`,
      name: point.name,
      priority,
      fontPx,
      group,
      kind: point.kind,
      subclass: point.subclass,
      rank: point.rank,
      lat: ll.latDeg,
      lon: ll.lonDeg,
      x: 0,
      y: 0,
      width: Math.max(12, point.name.length * fontPx * 0.56 + 8),
      height: fontPx + 8,
    });
  }
}

