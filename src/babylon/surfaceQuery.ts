import { Matrix, Ray, Vector3, type AbstractMesh, type BoundingBox, type Scene, type TransformNode } from "@babylonjs/core";
import { DEG_TO_RAD, ecefToGeodetic, geodeticToEcef, type EcefCoord } from "../camera/cameraMath.js";

import type { SurfaceHit, SurfaceQuery } from "../surface/contracts.js";
import type { GroundAcceleration } from "./groundAcceleration.js";

/** The segment's parameter range still inside every slab tested so far. */
const segment = { near: 0, far: 0 };
const MISS = 0, REACH = 1, NEXT = 2;

/** One axis's slab: the segment misses it, may reach the bounds whatever the other axes say, or goes on to the next axis. */
function slab(minimum: number, maximum: number, origin: number, direction: number, epsilon: number): number {
  // Triangle picking tolerates slightly negative barycentric coordinates.
  // Include that same fringe, plus 1 mm for transform roundoff at contacts.
  const padding = 0.001 + 2 * epsilon * (maximum - minimum);
  const low = minimum - padding, high = maximum + padding;
  if (!Number.isFinite(low) || !Number.isFinite(high)) return REACH;
  if (direction === 0) return origin < low || origin > high ? MISS : NEXT;
  const a = (low - origin) / direction, b = (high - origin) / direction;
  segment.near = Math.max(segment.near, Math.min(a, b));
  segment.far = Math.min(segment.far, Math.max(a, b));
  return segment.near > segment.far ? MISS : NEXT;
}

/** Babylon's mesh broadphase intentionally treats rays as infinite. Reject a
 * mesh before its matrix inversion / triangle scan when the finite segment
 * cannot reach its world bounds. Keep Babylon's exact nearest-triangle pick.
 * The axes go x, y, z, each component read by name: a computed key reaches
 * Vector3's accessors only through the slow generic path.
 */
export function intersectsSegmentBounds(ray: Ray, minimum: Vector3, maximum: Vector3): boolean {
  segment.near = 0; segment.far = ray.length;
  const origin = ray.origin, direction = ray.direction;
  let step = slab(minimum.x, maximum.x, origin.x, direction.x, ray.epsilon);
  if (step !== NEXT) return step === REACH;
  step = slab(minimum.y, maximum.y, origin.y, direction.y, ray.epsilon);
  if (step !== NEXT) return step === REACH;
  step = slab(minimum.z, maximum.z, origin.z, direction.z, ray.epsilon);
  return step !== MISS;
}

/** A surface mesh as the frame's first query found it: its world bounds, or null for a camera-dependent mesh. */
interface FrameCandidate { mesh: AbstractMesh; box: BoundingBox | null; googleErrorMeters: number | undefined; order: number }
interface BoundsNode { minimum: Vector3; maximum: Vector3; left: BoundsNode | null; right: BoundsNode | null; candidates: FrameCandidate[] | null }

/** Build a small median-split hierarchy over the visible surface tile bounds. */
function buildBoundsTree(candidates: FrameCandidate[]): BoundsNode | null {
  if (candidates.length === 0) return null;
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const candidate of candidates) {
    const box = candidate.box!;
    minX = Math.min(minX, box.minimumWorld.x); minY = Math.min(minY, box.minimumWorld.y); minZ = Math.min(minZ, box.minimumWorld.z);
    maxX = Math.max(maxX, box.maximumWorld.x); maxY = Math.max(maxY, box.maximumWorld.y); maxZ = Math.max(maxZ, box.maximumWorld.z);
  }
  const node: BoundsNode = { minimum: new Vector3(minX, minY, minZ), maximum: new Vector3(maxX, maxY, maxZ), left: null, right: null, candidates: null };
  if (candidates.length <= 8) { node.candidates = candidates; return node; }
  const spanX = maxX - minX, spanY = maxY - minY, spanZ = maxZ - minZ;
  const axis: "x" | "y" | "z" = spanX >= spanY && spanX >= spanZ ? "x" : spanY >= spanZ ? "y" : "z";
  candidates.sort((a, b) => {
    const ab = a.box!, bb = b.box!;
    return (ab.minimumWorld[axis] + ab.maximumWorld[axis]) - (bb.minimumWorld[axis] + bb.maximumWorld[axis]);
  });
  const middle = candidates.length >>> 1;
  node.left = buildBoundsTree(candidates.slice(0, middle));
  node.right = buildBoundsTree(candidates.slice(middle));
  return node;
}

function collectBounds(node: BoundsNode | null, ray: Ray, into: Set<AbstractMesh>): void {
  if (!node || !intersectsSegmentBounds(ray, node.minimum, node.maximum)) return;
  if (node.candidates) {
    for (const candidate of node.candidates) {
      const box = candidate.box!;
      if (intersectsSegmentBounds(ray, box.minimumWorld, box.maximumWorld)) into.add(candidate.mesh);
    }
    return;
  }
  collectBounds(node.left, ray, into);
  collectBounds(node.right, ray, into);
}

/** What one query frame reuses; see SurfaceQuery.beginFrame. */
interface QueryFrame {
  renderId: number; meshCount: number; ready: boolean;
  root: TransformNode | null; rootFlag: number;
  transform: Matrix; inverse: Matrix; revision: number;
  candidates: Map<AbstractMesh, FrameCandidate>;
  candidateMeshes: Set<AbstractMesh>;
  candidateOrder: Map<AbstractMesh, number>;
  queryCandidates: Set<AbstractMesh>;
  cameraDependent: AbstractMesh[];
  boundsTree: BoundsNode | null;
}

/** Query only currently visible map triangles. Input/output are always ECEF,
 * even when a consumer moves the map under a floating origin. No cached heights.
 * Both explicit batch frames and ordinary collision rays cache the world
 * transform and visible surface bounds. The cache is invalidated by a render,
 * mesh-set/revision change or floating-origin transform change. */
export function createSurfaceQuery(scene: Scene, getWorldRoot: () => TransformNode | null,
  isSurface: (mesh: AbstractMesh) => boolean, getRevision: () => number = () => 0,
  sampleOverride?: (latDeg: number, lonDeg: number) => SurfaceHit | null | undefined, acceleration?: GroundAcceleration | null): Required<SurfaceQuery> {
  let frame: QueryFrame | null = null;
  let spare: QueryFrame | null = null;
  let cachedFrame: QueryFrame | null = null;
  let inFrame = false;
  const createFrame = (): QueryFrame => ({ renderId: 0, meshCount: 0, ready: false, root: null, rootFlag: -1,
    transform: new Matrix(), inverse: new Matrix(), revision: 0, candidates: new Map(), candidateMeshes: new Set(),
    candidateOrder: new Map(), queryCandidates: new Set(), cameraDependent: [], boundsTree: null });
  const clearFrame = (target: QueryFrame): void => {
    target.candidates.clear(); target.candidateMeshes.clear(); target.candidateOrder.clear(); target.queryCandidates.clear();
    target.cameraDependent.length = 0; target.boundsTree = null; target.root = null; target.ready = false;
  };
  function matches(target: QueryFrame, root: TransformNode | null, revision: number, requireRevision: boolean): boolean {
    return target.renderId === scene.getRenderId() && target.meshCount === scene.meshes.length && target.root === root
      && (!requireRevision || target.revision === revision)
      && (!root || (root.isSynchronized() && root.worldMatrixFromCache.updateFlag === target.rootFlag));
  }
  function populate(target: QueryFrame, root: TransformNode | null): QueryFrame {
    const rootMatrix = root?.computeWorldMatrix(true);
    target.root = root; target.rootFlag = rootMatrix?.updateFlag ?? -1;
    target.transform.copyFrom(rootMatrix ?? Matrix.IdentityReadOnly);
    target.transform.invertToRef(target.inverse);
    target.revision = getRevision();
    clearFrameContents(target);
    const bounded: FrameCandidate[] = [];
    let order = 0;
    for (const mesh of scene.meshes) {
      if (!mesh.isEnabled() || !mesh.isVisible || !isSurface(mesh)) continue;
      const googleErrorMeters = mesh.metadata?.googleGeometricErrorMeters;
      let box: BoundingBox | null = null;
      if (!mesh.isWorldMatrixCameraDependent()) {
        mesh.computeWorldMatrix();
        box = mesh.getBoundingInfo().boundingBox;
      }
      const candidate = { mesh, box, googleErrorMeters, order: order++ };
      target.candidates.set(mesh, candidate);
      target.candidateMeshes.add(mesh);
      target.candidateOrder.set(mesh, candidate.order);
      if (!box) target.cameraDependent.push(mesh);
      else {
        const values = [box.minimumWorld.x, box.minimumWorld.y, box.minimumWorld.z, box.maximumWorld.x, box.maximumWorld.y, box.maximumWorld.z];
        if (values.every(Number.isFinite) && box.minimumWorld.x <= box.maximumWorld.x && box.minimumWorld.y <= box.maximumWorld.y && box.minimumWorld.z <= box.maximumWorld.z) bounded.push(candidate);
        else target.cameraDependent.push(mesh);
      }
    }
    target.boundsTree = buildBoundsTree(bounded);
    target.renderId = scene.getRenderId(); target.meshCount = scene.meshes.length; target.ready = true;
    return target;
  }
  function clearFrameContents(target: QueryFrame): void {
    target.candidates.clear(); target.candidateMeshes.clear(); target.candidateOrder.clear(); target.queryCandidates.clear();
    target.cameraDependent.length = 0; target.boundsTree = null;
  }
  /** A frame snapshot, explicit for batches or opportunistic for repeated physics rays. */
  function openFrame(): QueryFrame | null {
    const root = getWorldRoot();
    if (inFrame) {
      if (!frame) return null;
      if (frame.ready) {
        if (matches(frame, root, 0, false)) return frame;
        clearFrame(frame); spare = frame; frame = null;
        return null;
      }
      return populate(frame, root);
    }
    const revision = getRevision();
    if (cachedFrame?.ready && matches(cachedFrame, root, revision, true)) return cachedFrame;
    const target = cachedFrame ?? spare ?? createFrame();
    if (target === spare) spare = null;
    clearFrame(target);
    cachedFrame = populate(target, root);
    return cachedFrame;
  }
  /** The first surface along a ray; with `finerThanMeters`, the first Google surface of a smaller geometric error. */
  function cast(origin: EcefCoord, direction: EcefCoord, lengthMeters: number, finerThanMeters = Infinity): SurfaceHit | null {
    if (![origin.x, origin.y, origin.z, direction.x, direction.y, direction.z, lengthMeters].every(Number.isFinite)
      || lengthMeters <= 0) return null;
    const dir = new Vector3(direction.x, direction.y, direction.z);
    if (dir.lengthSquared() === 0) return null;
    const current = openFrame();
    const transform = current ? current.transform : getWorldRoot()?.computeWorldMatrix(true) ?? Matrix.Identity();
    const inverse = current ? current.inverse : Matrix.Invert(transform);
    const ecefRay = new Ray(new Vector3(origin.x, origin.y, origin.z), dir.normalize(), lengthMeters);
    const ray = Ray.Transform(ecefRay, transform);
    if (current) {
      current.queryCandidates.clear();
      for (const mesh of current.cameraDependent) current.queryCandidates.add(mesh);
      collectBounds(current.boundsTree, ray, current.queryCandidates);
    }
    const predicate = current ? (mesh: AbstractMesh): boolean => {
      const candidate = current.candidates.get(mesh);
      if (!candidate) return false;
      if (!current.queryCandidates.has(mesh)) return false;
      if (finerThanMeters !== Infinity && !((candidate.googleErrorMeters as number) < finerThanMeters)) return false;
      return true;
    } : (mesh: AbstractMesh): boolean => {
      if (finerThanMeters !== Infinity && !(mesh.metadata?.googleGeometricErrorMeters < finerThanMeters)) return false;
      if (!mesh.isEnabled() || !mesh.isVisible || !isSurface(mesh)) return false;
      // Let Babylon select the picking camera for billboard/infinite-distance
      // meshes; their bounds can depend on a different camera from rendering.
      if (mesh.isWorldMatrixCameraDependent()) return true;
      // Update bounds after floating-origin / tile movement before filtering.
      mesh.computeWorldMatrix();
      const bounds = mesh.getBoundingInfo().boundingBox;
      return intersectsSegmentBounds(ray, bounds.minimumWorld, bounds.maximumWorld);
    };
    const pick = acceleration ? acceleration.pick(scene, ray, predicate, current?.queryCandidates, current?.candidateOrder) : scene.pickWithRay(ray, predicate, false);
    if (!pick?.hit || !pick.pickedPoint || !pick.pickedMesh) return null;
    const point = Vector3.TransformCoordinates(pick.pickedPoint, inverse);
    const normal = Vector3.TransformNormal(pick.getNormal(true, false) ?? Vector3.Up(), inverse).normalize();
    const heightMeters = ecefToGeodetic(point.x, point.y, point.z).altMeters;
    if (![point.x, point.y, point.z, normal.x, normal.y, normal.z, heightMeters].every(Number.isFinite)) return null;
    return { point: { x: point.x, y: point.y, z: point.z }, normal: { x: normal.x, y: normal.y, z: normal.z },
      distanceMeters: Vector3.Distance(point, ecefRay.origin),
      heightMeters, meshId: pick.pickedMesh.id, revision: current ? current.revision : getRevision(), quality: pick.pickedMesh.metadata?.terrainZoom ?? -1,
      geometricErrorMeters: pick.pickedMesh.metadata?.googleGeometricErrorMeters };
  }
  function sample(latDeg: number, lonDeg: number): SurfaceHit | null {
    if (!Number.isFinite(latDeg) || !Number.isFinite(lonDeg) || Math.abs(latDeg) > 90) return null;
    // undefined selects the general path; null is an authoritative raster miss.
    const overridden = sampleOverride?.(latDeg, lonDeg);
    if (overridden !== undefined) return overridden;
    const lat = latDeg * DEG_TO_RAD, lon = lonDeg * DEG_TO_RAD;
    const origin = geodeticToEcef(lat, lon, 20000);
    const down = { x: -Math.cos(lat) * Math.cos(lon), y: -Math.cos(lat) * Math.sin(lon), z: -Math.sin(lat) };
    let hit = cast(origin, down, 40000);
    // While finer Google tiles load, coarser ones stay drawn in their place, and
    // Google's tile bounds overlap: a tile thousands of kilometres across can be
    // drawn kilometres above the finer ground under it. A coarser surface within
    // its geometric error above a finer one gives way to it. Farther above, it is
    // a feature of its own, such as a bridge, and stays the ground.
    for (let error = hit?.geometricErrorMeters; hit && error !== undefined; error = hit.geometricErrorMeters) {
      const finer = cast(origin, down, 40000, error);
      if (!finer || hit.heightMeters - finer.heightMeters > error) break;
      hit = finer;
    }
    return hit;
  }
  function raycast(origin: EcefCoord, direction: EcefCoord, lengthMeters: number): SurfaceHit | null {
    return cast(origin, direction, lengthMeters);
  }
  /** Changes when the displayed geometry does; a caller re-samples only then. */
  const revision = (): number => getRevision();
  function beginFrame(): void {
    const next = frame ?? spare ?? cachedFrame ?? createFrame();
    if (next === spare) spare = null;
    if (next === cachedFrame) cachedFrame = null;
    clearFrame(next); inFrame = true; frame = next;
  }
  function endFrame(): void {
    if (frame) cachedFrame = frame;
    frame = null; inFrame = false;
  }
  return { raycast, sample, revision, beginFrame, endFrame };
}
