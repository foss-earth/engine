/**
 * Projected linework. Each segment is measured in metres along the decal's
 * right/down axes from its centre. Shared edges may belong to either feature.
 * Nonzero feature ids let the host restyle a boundary without a texture upload.
 */
export interface TerrainStroke {
  ax: number; ay: number; bx: number; by: number;
  first: number; second: number;
}

export type StrokeInk = readonly [red: number, green: number, blue: number, halfWidthPixels: number];

export interface TerrainStrokeStyle {
  normal: StrokeInk;
  hover: StrokeInk;
  selected: StrokeInk;
  hoveredId: number;
  selectedId: number;
}

// Include the widest stroke and its antialiasing fringe in neighbouring cells.
// The fragment shader uses the same limit, even on ground near the horizon.
export const STROKE_RADIUS_M = 7;
export const STROKE_GRID_SIZE = 128;
const TEXTURE_WIDTH = 512;
const MAX_REFERENCES = 262_144;
const MAX_PER_CELL = 64;

/**
 * RGBA32F, nearest-filtered. First a square directory of (offset, count),
 * then pairs of texels containing (start, delta) and (owners, 1/length²).
 * The texture is sampled by the terrain itself, including newly refined tiles.
 * Return null for exceptionally dense data so hosts can rasterise it instead.
 */
export function packTerrainStrokes(lines: readonly TerrainStroke[], spanMeters: number) {
  const size = STROKE_GRID_SIZE;
  const cells: (number[] | undefined)[] = new Array(size * size);
  const scale = size / spanMeters;
  const cell = (meters: number) => Math.min(size - 1, Math.max(0, Math.floor(size * 0.5 + meters * scale)));
  let references = 0;
  for (let i = 0; i < lines.length; i++) {
    const { ax, ay, bx, by } = lines[i]!;
    const dx = bx - ax, dy = by - ay;
    if (!(dx * dx + dy * dy > 1e-10)) continue;
    // Walk the segment's strip row by row instead of filling the bounding
    // rectangle of a long diagonal with hundreds of irrelevant entries.
    const y0 = cell(Math.min(ay, by) - STROKE_RADIUS_M);
    const y1 = cell(Math.max(ay, by) + STROKE_RADIUS_M);
    for (let y = y0; y <= y1; y++) {
      const rowStart = (y - size * 0.5) / scale;
      const clamp = (t: number) => Math.min(1, Math.max(0, t));
      const a = dy ? ax + dx * clamp((rowStart - STROKE_RADIUS_M - ay) / dy) : ax;
      const b = dy ? ax + dx * clamp((rowStart + 1 / scale + STROKE_RADIUS_M - ay) / dy) : bx;
      const x0 = cell(Math.min(a, b) - STROKE_RADIUS_M);
      const x1 = cell(Math.max(a, b) + STROKE_RADIUS_M);
      for (let x = x0; x <= x1; x++) {
        const list = cells[y * size + x] ??= [];
        if (list.length === MAX_PER_CELL || ++references > MAX_REFERENCES) return null;
        list.push(i);
      }
    }
  }
  const height = Math.ceil((cells.length + 2 * references) / TEXTURE_WIDTH);
  const data = new Float32Array(TEXTURE_WIDTH * height * 4);
  let offset = cells.length;
  for (let i = 0; i < cells.length; i++) {
    const list = cells[i];
    if (!list) continue;
    data[i * 4] = offset;
    data[i * 4 + 1] = list.length;
    for (const index of list) {
      const { ax, ay, bx, by, first, second } = lines[index]!;
      const dx = bx - ax, dy = by - ay;
      const k = offset * 4;
      data[k] = ax; data[k + 1] = ay; data[k + 2] = dx; data[k + 3] = dy;
      data[k + 4] = first; data[k + 5] = second; data[k + 6] = 1 / (dx * dx + dy * dy);
      offset += 2;
    }
  }
  return { data, width: TEXTURE_WIDTH, height };
}

/** Stroke width is evaluated across the segment, so a foreshortened edge
 * remains legible at oblique angles. Derivatives come from the caller,
 * outside the cell-dependent branch. Take the union before adding the
 * casing so shared corners never acquire black seams. */
export function terrainStrokeShader(wgsl: boolean): string {
  const v2 = wgsl ? "vec2f" : "vec2";
  const v4 = wgsl ? "vec4f" : "vec4";
  const vec = wgsl ? "let" : "vec2";
  const rgba = wgsl ? "let" : "vec4";
  const scalar = wgsl ? "let" : "float";
  const uniform = wgsl ? "uniforms." : "";
  const index = wgsl ? "i32" : "int";
  return `
#ifdef TERRAIN_STROKES
${wgsl ? `fn strokeRecord(k: i32) -> vec4f {
  return textureLoad(terrainDecalMap, vec2i(k % ${TEXTURE_WIDTH}, k / ${TEXTURE_WIDTH}), 0);
}
fn strokePaint(uv: vec2f, dx: vec2f, dy: vec2f) -> vec4f {`
: `vec4 strokeRecord(int k) {
  return texelFetch(terrainDecalMap, ivec2(k % ${TEXTURE_WIDTH}, k / ${TEXTURE_WIDTH}), 0);
}
vec4 strokePaint(vec2 uv, vec2 dx, vec2 dy) {`}
  ${vec} cell = min(floor(uv * ${STROKE_GRID_SIZE}.0), ${v2}(${STROKE_GRID_SIZE - 1}.0));
  ${rgba} directory = strokeRecord(${index}(cell.x + cell.y * ${STROKE_GRID_SIZE}.0));
  ${rgba} params = ${uniform}terrainStrokeParams;
  ${vec} point = (uv - ${v2}(0.5)) * params.x;
  ${wgsl ? "var" : "float"} best = 2.0;
  ${wgsl ? "var" : "vec3"} ink = ${wgsl ? "vec3f" : "vec3"}(0.0);
  ${wgsl ? "var" : "float"} coverage = 0.0;
  for (${wgsl ? "var" : "int"} j = 0; j < ${index}(directory.y); j++) {
    ${wgsl ? "let" : "int"} k = ${index}(directory.x) + 2 * j;
    ${rgba} line = strokeRecord(k);
    ${rgba} feature = strokeRecord(k + 1);
    ${vec} v = point - line.xy;
    ${vec} delta = v - line.zw * clamp(dot(v, line.zw) * feature.z, 0.0, 1.0);
    ${scalar} dist = length(delta);
    if (dist >= ${STROKE_RADIUS_M}.0) { continue; }
    ${wgsl ? "var" : "vec4"} style = ${uniform}terrainStrokeNormal;
    if (feature.x == params.z || feature.y == params.z) {
      style = ${uniform}terrainStrokeSelected;
    } else if (feature.x == params.y || feature.y == params.y) {
      style = ${uniform}terrainStrokeHover;
    }
    ${scalar} pixel = max(0.001, length(${v2}(dot(delta, dx), dot(delta, dy))) / max(dist, 0.00001));
    ${scalar} stepM = min(pixel, ${STROKE_RADIUS_M}.0 / (style.w + 1.6));
    ${scalar} edge = dist / stepM - style.w;
    if (edge < best) {
      best = edge;
      ink = style.rgb;
      coverage = stepM / pixel;
    }
  }
  return ${v4}(ink * (1.0 - smoothstep(-0.55, 0.55, best)),
               coverage * (1.0 - smoothstep(0.45, 1.55, best)));
}
#endif`;
}
