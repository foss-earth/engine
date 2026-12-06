interface Vertex { x: number; y: number }

function dedupe(points: Vertex[]): Vertex[] {
  const out: Vertex[] = [];
  for (const point of points) {
    const previous = out[out.length - 1];
    if (previous && previous.x === point.x && previous.y === point.y) continue;
    out.push(point);
  }
  if (out.length > 2 && out[0].x === out[out.length - 1].x && out[0].y === out[out.length - 1].y) out.pop();
  return out;
}

function fromRing(ring: Int16Array): Vertex[] {
  const points: Vertex[] = [];
  for (let i = 0; i < ring.length; i += 2) points.push({ x: ring[i], y: ring[i + 1] });
  return dedupe(points);
}

function signedArea(points: readonly Vertex[]): number {
  let area = 0;
  for (let i = 0; i < points.length; i++) {
    const next = points[(i + 1) % points.length];
    area += points[i].x * next.y - next.x * points[i].y;
  }
  return area / 2;
}

function orient(a: Vertex, b: Vertex, c: Vertex): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function pointInTriangle(point: Vertex, a: Vertex, b: Vertex, c: Vertex): boolean {
  const ab = orient(a, b, point);
  const bc = orient(b, c, point);
  const ca = orient(c, a, point);
  return !((ab < 0 || bc < 0 || ca < 0) && (ab > 0 || bc > 0 || ca > 0));
}

function segmentsCross(a: Vertex, b: Vertex, c: Vertex, d: Vertex): boolean {
  return orient(a, b, c) * orient(a, b, d) < 0 && orient(c, d, a) * orient(c, d, b) < 0;
}

function canSee(from: Vertex, to: Vertex, ring: readonly Vertex[]): boolean {
  for (let i = 0; i < ring.length; i++) {
    const next = ring[(i + 1) % ring.length];
    if (ring[i] === to || next === to) continue;
    if (segmentsCross(from, to, ring[i], next)) return false;
  }
  return true;
}

function wind(points: Vertex[], counterClockwise: boolean): Vertex[] {
  if ((signedArea(points) > 0) === counterClockwise) return points;
  return points.slice().reverse();
}

function bridgeHole(outer: Vertex[], hole: Vertex[]): Vertex[] {
  let holeIndex = 0;
  for (let i = 1; i < hole.length; i++) if (hole[i].x > hole[holeIndex].x) holeIndex = i;
  const start = hole[holeIndex];
  let best = -1;
  let bestDistance = Infinity;
  for (let i = 0; i < outer.length; i++) {
    if (!canSee(start, outer[i], outer)) continue;
    const distance = (outer[i].x - start.x) ** 2 + (outer[i].y - start.y) ** 2;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = i;
    }
  }
  if (best < 0) return outer;
  const merged: Vertex[] = [];
  for (let i = 0; i <= best; i++) merged.push(outer[i]);
  for (let step = 0; step <= hole.length; step++) merged.push(hole[(holeIndex + step) % hole.length]);
  merged.push(outer[best]);
  for (let i = best + 1; i < outer.length; i++) merged.push(outer[i]);
  return merged;
}

function earClip(source: readonly Vertex[]): number[] {
  const ring = source.map((point, index) => ({ x: point.x, y: point.y, index }));
  if (signedArea(ring) < 0) ring.reverse();
  const triangles: number[] = [];
  let guard = ring.length * ring.length;
  while (ring.length > 3 && guard-- > 0) {
    let clipped = false;
    for (let i = 0; i < ring.length; i++) {
      const previous = ring[(i + ring.length - 1) % ring.length];
      const current = ring[i];
      const next = ring[(i + 1) % ring.length];
      if (orient(previous, current, next) <= 0) continue;
      let ear = true;
      for (const other of ring) {
        if (other === previous || other === current || other === next) continue;
        if (pointInTriangle(other, previous, current, next)) {
          ear = false;
          break;
        }
      }
      if (!ear) continue;
      triangles.push(previous.index, current.index, next.index);
      ring.splice(i, 1);
      clipped = true;
      break;
    }
    if (!clipped) break;
  }
  if (ring.length === 3) triangles.push(ring[0].index, ring[1].index, ring[2].index);
  if (triangles.length < 3 && source.length >= 3) {
    triangles.length = 0;
    for (let i = 1; i < source.length - 1; i++) triangles.push(0, i, i + 1);
  }
  return triangles;
}

export interface FootprintTriangles {
  x: number[];
  y: number[];
  triangles: number[];
}

/** Triangulate an outer ring and its holes in tile coordinates. */
export function triangulateFootprint(outer: Int16Array, holes: readonly Int16Array[]): FootprintTriangles | null {
  let ring = wind(fromRing(outer), true);
  if (ring.length < 3) return null;
  for (const hole of holes) {
    const inner = wind(fromRing(hole), false);
    if (inner.length >= 3) ring = bridgeHole(ring, inner);
  }
  const triangles = ring.length > 96 ? fan(ring) : earClip(ring);
  if (triangles.length < 3) return null;
  return { x: ring.map(point => point.x), y: ring.map(point => point.y), triangles };
}

function fan(ring: readonly Vertex[]): number[] {
  const triangles: number[] = [];
  for (let i = 1; i < ring.length - 1; i++) triangles.push(0, i, i + 1);
  return triangles;
}

export function triangleArea(points: FootprintTriangles): number {
  let area = 0;
  for (let i = 0; i < points.triangles.length; i += 3) {
    const a = points.triangles[i];
    const b = points.triangles[i + 1];
    const c = points.triangles[i + 2];
    area += points.x[a] * (points.y[b] - points.y[c]) + points.x[b] * (points.y[c] - points.y[a]) + points.x[c] * (points.y[a] - points.y[b]);
  }
  return Math.abs(area) / 2;
}
