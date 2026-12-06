/**
 * Fast, exact 2D Signed Distance Field (SDF) rasterizer for vector coastline polygons.
 *
 * Positive values are ocean (distance to nearest land in texels); negative values are
 * land (distance to nearest ocean in texels). Uses an O(W * H) Felzenszwalb-Huttenlocher
 * squared Euclidean Distance Transform with optional horizontal antimeridian wrap,
 * padded-border cropping, reusable scratch buffers, cache-friendly tiled transposition,
 * and a 16x16 block min/max acceleration hierarchy for O(blocks) range queries.
 */

import type { DecodedOceanTile } from "./mvtOcean.js";

/** Maximum signed distance (in SDF texels) represented in the R8 texture (0.5-texel step). */
export const COASTLINE_SDF_MAX_TEXELS = 64;

/** Block side length (in texels) for the min/max range-query acceleration grid. */
const SDF_BLOCK_SIZE = 16;

export interface CoastlineSdfGrid {
  readonly width: number;
  readonly height: number;
  /** Exact signed distance in texels (+ = ocean, - = land). */
  readonly distTexels: Float32Array;
  /** Linear R8-encoded SDF (`127.5` = shoreline, `255` = +MAX_TEXELS ocean, `0` = -MAX_TEXELS land). */
  readonly r8: Uint8Array;
  /** Optional 16x16 block min/max acceleration pyramid for fast `sampleSdfRange` queries. */
  readonly blockSize?: number;
  readonly blockCols?: number;
  readonly blockRows?: number;
  readonly blockMin?: Float32Array;
  readonly blockMax?: Float32Array;
}

/** Insertion-sorts a small numeric array in place (scanline crossings are typically 2-8 items). */
function sortNumbersInPlace(arr: number[], len: number): void {
  for (let i = 1; i < len; i++) {
    const key = arr[i];
    let j = i - 1;
    while (j >= 0 && arr[j] > key) {
      arr[j + 1] = arr[j];
      j -= 1;
    }
    arr[j + 1] = key;
  }
}

/**
 * Scanline-fills decoded ocean polygon rings over an arbitrary sub-rectangle
 * `[originX, originX + tileSize * scale] x [originY, originY + tileSize * scale]`
 * into a `tileSize x tileSize` destination region of `occupancy` (`1 = ocean, 0 = land`).
 */
export function rasterizeOceanRingsRegion(
  rings: readonly Int16Array[],
  originX: number,
  originY: number,
  scale: number,
  occupancy: Uint8Array,
  gridWidth: number,
  dstX: number,
  dstY: number,
  tileSize: number,
): void {
  const ringCount = rings.length;
  if (ringCount === 0) {
    for (let row = 0; row < tileSize; row++) {
      const start = (dstY + row) * gridWidth + dstX;
      occupancy.fill(0, start, start + tileSize);
    }
    return;
  }

  // Precompute per-ring Y extents so scanlines outside a ring skip all its vertices in O(1).
  const minY = new Float32Array(ringCount);
  const maxY = new Float32Array(ringCount);
  let activeCount = 0;
  const activeIndices = new Int32Array(ringCount);
  const regionMinY = originY;
  const regionMaxY = originY + tileSize * scale;

  for (let r = 0; r < ringCount; r++) {
    const ring = rings[r];
    const n = ring.length;
    if (n < 6) continue;
    let lo = ring[1];
    let hi = lo;
    for (let i = 3; i < n; i += 2) {
      const y = ring[i];
      if (y < lo) lo = y;
      if (y > hi) hi = y;
    }
    if (hi < regionMinY || lo > regionMaxY) continue;
    minY[r] = lo;
    maxY[r] = hi;
    activeIndices[activeCount++] = r;
  }

  if (activeCount === 0) {
    for (let row = 0; row < tileSize; row++) {
      const start = (dstY + row) * gridWidth + dstX;
      occupancy.fill(0, start, start + tileSize);
    }
    return;
  }

  const invScale = 1 / scale;
  const intersections: number[] = [];

  for (let row = 0; row < tileSize; row++) {
    const py = originY + (row + 0.5) * scale;
    let count = 0;
    for (let a = 0; a < activeCount; a++) {
      const r = activeIndices[a];
      if (py < minY[r] || py > maxY[r]) continue;
      const ring = rings[r];
      const n = ring.length;
      let xj = ring[n - 2];
      let yj = ring[n - 1];
      for (let i = 0; i < n; i += 2) {
        const xi = ring[i];
        const yi = ring[i + 1];
        if ((yi > py) !== (yj > py)) {
          intersections[count++] = xi + ((py - yi) * (xj - xi)) / (yj - yi);
        }
        xj = xi;
        yj = yi;
      }
    }
    const rowStart = (dstY + row) * gridWidth + dstX;
    occupancy.fill(0, rowStart, rowStart + tileSize);
    if (count < 2) continue;
    if (count === 2) {
      if (intersections[0] > intersections[1]) {
        const tmp = intersections[0];
        intersections[0] = intersections[1];
        intersections[1] = tmp;
      }
    } else if (count <= 32) {
      sortNumbersInPlace(intersections, count);
    } else {
      intersections.length = count;
      intersections.sort((a, b) => a - b);
    }
    for (let k = 0; k + 1 < count; k += 2) {
      const x0 = (intersections[k] - originX) * invScale;
      const x1 = (intersections[k + 1] - originX) * invScale;
      const c0 = Math.max(0, Math.ceil(x0 - 0.5));
      const c1 = Math.min(tileSize - 1, Math.floor(x1 - 0.5));
      if (c0 <= c1) {
        occupancy.fill(1, rowStart + c0, rowStart + c1 + 1);
      }
    }
  }
}

/**
 * Scanline-fills decoded ocean polygon rings into a rectangular sub-region of an
 * occupancy buffer (`1 = ocean, 0 = land`), sampling exact texel centres.
 */
export function rasterizeOceanTileInto(
  tile: DecodedOceanTile,
  occupancy: Uint8Array,
  gridWidth: number,
  dstX: number,
  dstY: number,
  tileSize: number,
): void {
  if (tile.kind === "land") {
    for (let row = 0; row < tileSize; row++) {
      const start = (dstY + row) * gridWidth + dstX;
      occupancy.fill(0, start, start + tileSize);
    }
    return;
  }
  if (tile.kind === "ocean") {
    for (let row = 0; row < tileSize; row++) {
      const start = (dstY + row) * gridWidth + dstX;
      occupancy.fill(1, start, start + tileSize);
    }
    return;
  }

  rasterizeOceanRingsRegion(
    tile.rings,
    0,
    0,
    tile.extent / tileSize,
    occupancy,
    gridWidth,
    dstX,
    dstY,
    tileSize,
  );
}

const INF_INT = 0x1fffffff;

// Module-level reusable Int32 scratch buffers for zero-GC exact 2D Meijster EDT.
interface EdtScratch {
  rowLand: Int32Array;
  rowOcean: Int32Array;
  sArr: Int32Array;
  sVal: Int32Array;
  tArr: Int32Array;
  gLand: Int32Array;
  gOcean: Int32Array;
  trans: Int32Array;
  colOutLand: Int32Array;
  colOutOcean: Int32Array;
}

let sharedScratch: EdtScratch | null = null;

function getEdtScratch(fullWidth: number, fullHeight: number, outWidth: number, outHeight: number): EdtScratch {
  const maxDim = Math.max(fullWidth, fullHeight);
  const gLen = outWidth * fullHeight;
  const outTotal = outWidth * outHeight;

  if (!sharedScratch) {
    sharedScratch = {
      rowLand: new Int32Array(maxDim),
      rowOcean: new Int32Array(maxDim),
      sArr: new Int32Array(maxDim),
      sVal: new Int32Array(maxDim),
      tArr: new Int32Array(maxDim),
      gLand: new Int32Array(gLen),
      gOcean: new Int32Array(gLen),
      trans: new Int32Array(gLen),
      colOutLand: new Int32Array(outTotal),
      colOutOcean: new Int32Array(outTotal),
    };
    return sharedScratch;
  }

  if (sharedScratch.rowLand.length < maxDim) {
    sharedScratch.rowLand = new Int32Array(maxDim);
    sharedScratch.rowOcean = new Int32Array(maxDim);
    sharedScratch.sArr = new Int32Array(maxDim);
    sharedScratch.sVal = new Int32Array(maxDim);
    sharedScratch.tArr = new Int32Array(maxDim);
  }
  if (sharedScratch.gLand.length < gLen) {
    sharedScratch.gLand = new Int32Array(gLen);
    sharedScratch.gOcean = new Int32Array(gLen);
    sharedScratch.trans = new Int32Array(gLen);
  }
  if (sharedScratch.colOutLand.length < outTotal) {
    sharedScratch.colOutLand = new Int32Array(outTotal);
    sharedScratch.colOutOcean = new Int32Array(outTotal);
  }
  return sharedScratch;
}

/**
 * Fused horizontal binary 1D squared distance pass computing BOTH distance-to-land
 * (`gLand`) and distance-to-ocean (`gOcean`) in a single scan of `occupancy`,
 * cropping horizontally to `[padX .. padX + outWidth)` with optional exact wrap-around.
 */
function edtHorizontalBoth(
  occupancy: Uint8Array,
  fullWidth: number,
  fullHeight: number,
  padX: number,
  outWidth: number,
  wrapX: boolean,
  scratch: EdtScratch,
): void {
  const { rowLand, rowOcean, gLand, gOcean } = scratch;
  const maxD = fullWidth + fullHeight;

  for (let y = 0; y < fullHeight; y++) {
    const rOff = y * fullWidth;
    const dstOff = y * outWidth;
    let dL = maxD;
    let dO = maxD;
    let oceanCount = 0;

    for (let x = 0; x < fullWidth; x++) {
      if (occupancy[rOff + x] !== 0) {
        dO = 0;
        dL += 1;
        oceanCount += 1;
      } else {
        dL = 0;
        dO += 1;
      }
      rowLand[x] = dL;
      rowOcean[x] = dO;
    }

    if (oceanCount === 0) {
      gLand.fill(0, dstOff, dstOff + outWidth);
      gOcean.fill(INF_INT, dstOff, dstOff + outWidth);
      continue;
    }
    if (oceanCount === fullWidth) {
      gLand.fill(INF_INT, dstOff, dstOff + outWidth);
      gOcean.fill(0, dstOff, dstOff + outWidth);
      continue;
    }

    if (wrapX) {
      let d = rowLand[fullWidth - 1];
      for (let x = 0; x < fullWidth; x++) {
        d += 1;
        if (d < rowLand[x]) rowLand[x] = d;
        else break;
      }
      d = rowOcean[fullWidth - 1];
      for (let x = 0; x < fullWidth; x++) {
        d += 1;
        if (d < rowOcean[x]) rowOcean[x] = d;
        else break;
      }
    }

    dL = maxD;
    dO = maxD;
    for (let x = fullWidth - 1; x >= 0; x--) {
      const cL = rowLand[x];
      if (cL === 0) {
        dL = 0;
        dO += 1;
        const cO = rowOcean[x];
        if (dO < cO) rowOcean[x] = dO;
      } else {
        dO = 0;
        dL += 1;
        if (dL < cL) rowLand[x] = dL;
      }
    }

    if (wrapX) {
      let d = rowLand[0];
      for (let x = fullWidth - 1; x >= 0; x--) {
        d += 1;
        if (d < rowLand[x]) rowLand[x] = d;
        else break;
      }
      d = rowOcean[0];
      for (let x = fullWidth - 1; x >= 0; x--) {
        d += 1;
        if (d < rowOcean[x]) rowOcean[x] = d;
        else break;
      }
    }

    for (let x = 0; x < outWidth; x++) {
      const vl = rowLand[padX + x];
      const vo = rowOcean[padX + x];
      gLand[dstOff + x] = vl * vl;
      gOcean[dstOff + x] = vo * vo;
    }
  }
}

/**
 * Exact integer vertical Meijster 1D EDT over a `16 x 16` cache-tiled transpose of `g`,
 * writing cropped `[padY .. padY + outHeight)` squared distances column-major into `colOut`.
 */
function edtVerticalColumnMajor(
  g: Int32Array,
  outWidth: number,
  fullHeight: number,
  padY: number,
  outHeight: number,
  scratch: EdtScratch,
  colOut: Int32Array,
): void {
  const { trans, sArr, sVal, tArr } = scratch;
  const TILE = 16;

  // Cache-tiled transpose g [fullHeight x outWidth] -> trans [outWidth x fullHeight].
  for (let y0 = 0; y0 < fullHeight; y0 += TILE) {
    const yEnd = y0 + TILE < fullHeight ? y0 + TILE : fullHeight;
    for (let x0 = 0; x0 < outWidth; x0 += TILE) {
      const xEnd = x0 + TILE < outWidth ? x0 + TILE : outWidth;
      for (let y = y0; y < yEnd; y++) {
        const srcRow = y * outWidth;
        for (let x = x0; x < xEnd; x++) {
          trans[x * fullHeight + y] = g[srcRow + x];
        }
      }
    }
  }

  const yLast = padY + outHeight - 1;
  for (let x = 0; x < outWidth; x++) {
    const cOff = x * fullHeight;
    const oOff = x * outHeight;

    // Fast skip when every output texel in this column is already a seed (distance 0).
    let anyNonZero = false;
    for (let y = padY; y <= yLast; y++) {
      if (trans[cOff + y] !== 0) {
        anyNonZero = true;
        break;
      }
    }
    if (!anyNonZero) {
      colOut.fill(0, oOff, oOff + outHeight);
      continue;
    }

    let q = -1;
    for (let u = 0; u < fullHeight; u++) {
      const gu = trans[cOff + u];
      if (gu >= INF_INT) continue;
      // Interior zeros of a 0-run never dominate non-zero pixels over their adjacent 0s.
      if (gu === 0 && u > 0 && u + 1 < fullHeight && trans[cOff + u - 1] === 0 && trans[cOff + u + 1] === 0) {
        continue;
      }
      const u2g = u * u + gu;
      if (q < 0) {
        q = 0;
        sArr[0] = u;
        sVal[0] = u2g;
        tArr[0] = 0;
        continue;
      }
      while (q >= 0) {
        const tq = tArr[q];
        const sq = sArr[q];
        if (sVal[q] - 2 * tq * sq > u2g - 2 * tq * u) {
          q -= 1;
        } else {
          break;
        }
      }
      if (q < 0) {
        q = 0;
        sArr[0] = u;
        sVal[0] = u2g;
        tArr[0] = 0;
      } else {
        const sq = sArr[q];
        const num = u2g - sVal[q];
        const den = (u - sq) << 1;
        const w = 1 + (num >= 0 ? (num / den) | 0 : Math.floor(num / den));
        if (w < fullHeight) {
          q += 1;
          sArr[q] = u;
          sVal[q] = u2g;
          tArr[q] = w;
        }
      }
    }

    if (q < 0) {
      colOut.fill(INF_INT, oOff, oOff + outHeight);
      continue;
    }

    while (q > 0 && tArr[q] > yLast) q -= 1;
    for (let u = yLast, oy = outHeight - 1; oy >= 0; u--, oy--) {
      if (trans[cOff + u] === 0) {
        colOut[oOff + oy] = 0;
        while (q > 0 && u < tArr[q]) q -= 1;
        continue;
      }
      while (q > 0 && u < tArr[q]) q -= 1;
      const sq = sArr[q];
      const du = u - sq;
      colOut[oOff + oy] = du * du + trans[cOff + sq];
    }
  }
}

function buildUniformGrid(
  outWidth: number,
  outHeight: number,
  fillTexels: number,
  fillByte: number,
): CoastlineSdfGrid {
  const outTotal = outWidth * outHeight;
  const distTexels = new Float32Array(outTotal);
  const r8 = new Uint8Array(outTotal);
  distTexels.fill(fillTexels);
  r8.fill(fillByte);
  const blockCols = Math.ceil(outWidth / SDF_BLOCK_SIZE);
  const blockRows = Math.ceil(outHeight / SDF_BLOCK_SIZE);
  const blockMin = new Float32Array(blockCols * blockRows);
  const blockMax = new Float32Array(blockCols * blockRows);
  blockMin.fill(fillTexels);
  blockMax.fill(fillTexels);
  return {
    width: outWidth,
    height: outHeight,
    distTexels,
    r8,
    blockSize: SDF_BLOCK_SIZE,
    blockCols,
    blockRows,
    blockMin,
    blockMax,
  };
}

/**
 * Computes an exact 2D Signed Distance Field over a padded `fullWidth x fullHeight`
 * binary ocean occupancy grid (`1 = ocean, 0 = land`) and crops the interior
 * `[padX .. padX + outWidth) x [padY .. padY + outHeight)` into the returned SDF grid.
 * Padding by `COASTLINE_SDF_MAX_TEXELS` guarantees coastlines sitting just outside a
 * sliding detail window propagate accurate distances right up to the window border.
 */
export function computeCoastlineSdfCropped(
  occupancy: Uint8Array,
  fullWidth: number,
  fullHeight: number,
  padX: number,
  padY: number,
  outWidth: number,
  outHeight: number,
  wrapX = false,
): CoastlineSdfGrid {
  const fullTotal = fullWidth * fullHeight;
  let oceanCount = 0;
  for (let i = 0; i < fullTotal; i++) {
    if (occupancy[i] !== 0) oceanCount += 1;
  }

  if (oceanCount === 0) {
    return buildUniformGrid(outWidth, outHeight, -COASTLINE_SDF_MAX_TEXELS, 0);
  }
  if (oceanCount === fullTotal) {
    return buildUniformGrid(outWidth, outHeight, COASTLINE_SDF_MAX_TEXELS, 255);
  }

  const outTotal = outWidth * outHeight;
  const distTexels = new Float32Array(outTotal);
  const r8 = new Uint8Array(outTotal);
  const blockCols = Math.ceil(outWidth / SDF_BLOCK_SIZE);
  const blockRows = Math.ceil(outHeight / SDF_BLOCK_SIZE);
  const blockMin = new Float32Array(blockCols * blockRows);
  const blockMax = new Float32Array(blockCols * blockRows);

  const scratch = getEdtScratch(fullWidth, fullHeight, outWidth, outHeight);
  edtHorizontalBoth(occupancy, fullWidth, fullHeight, padX, outWidth, wrapX, scratch);
  edtVerticalColumnMajor(scratch.gLand, outWidth, fullHeight, padY, outHeight, scratch, scratch.colOutLand);
  edtVerticalColumnMajor(scratch.gOcean, outWidth, fullHeight, padY, outHeight, scratch, scratch.colOutOcean);

  const { colOutLand, colOutOcean } = scratch;
  const invMax = 0.5 / COASTLINE_SDF_MAX_TEXELS;

  // Fused 16x16 tiled combine: reads column-major EDT outputs with L1 locality,
  // writes row-major distTexels + r8, and computes each 16x16 block min/max in registers.
  for (let by = 0, y0 = 0; y0 < outHeight; by++, y0 += SDF_BLOCK_SIZE) {
    const yEnd = y0 + SDF_BLOCK_SIZE < outHeight ? y0 + SDF_BLOCK_SIZE : outHeight;
    for (let bx = 0, x0 = 0; x0 < outWidth; bx++, x0 += SDF_BLOCK_SIZE) {
      const xEnd = x0 + SDF_BLOCK_SIZE < outWidth ? x0 + SDF_BLOCK_SIZE : outWidth;
      let bMin = Infinity;
      let bMax = -Infinity;
      for (let y = y0; y < yEnd; y++) {
        const srcRow = (y + padY) * fullWidth + padX;
        const dstRow = y * outWidth;
        for (let x = x0; x < xEnd; x++) {
          const ci = x * outHeight + y;
          const isOcean = occupancy[srcRow + x] !== 0;
          // Subtract 0.5 texel so adjacent land (d = -0.5) and ocean (d = +0.5) texels
          // place the exact zero-crossing halfway between their centres.
          const raw = Math.sqrt(isOcean ? colOutLand[ci] : colOutOcean[ci]) - 0.5;
          const clamped = raw > 0 ? raw : 0;
          const signed = isOcean ? clamped : -clamped;
          const di = dstRow + x;
          distTexels[di] = signed;
          if (signed < bMin) bMin = signed;
          if (signed > bMax) bMax = signed;
          const norm = signed * invMax + 0.5;
          r8[di] = norm <= 0 ? 0 : norm >= 1 ? 255 : (norm * 255 + 0.5) | 0;
        }
      }
      const bi = by * blockCols + bx;
      blockMin[bi] = bMin;
      blockMax[bi] = bMax;
    }
  }

  return {
    width: outWidth,
    height: outHeight,
    distTexels,
    r8,
    blockSize: SDF_BLOCK_SIZE,
    blockCols,
    blockRows,
    blockMin,
    blockMax,
  };
}
/**
 * Computes an exact 2D Signed Distance Field from a binary ocean occupancy grid
 * (`1 = ocean, 0 = land`). Shifts by 0.5 texel so the zero-crossing sits cleanly
 * on the boundary between ocean and land texels.
 */
export function computeCoastlineSdf(
  occupancy: Uint8Array,
  width: number,
  height: number,
  wrapX = false,
): CoastlineSdfGrid {
  return computeCoastlineSdfCropped(occupancy, width, height, 0, 0, width, height, wrapX);
}

/**
 * Bilinearly samples the signed distance (in texels) at normalized coordinates `(u, v)`
 * in an SDF grid (matching GPU hardware bilinear filtering).
 */
export function sampleSdfPoint(
  sdf: CoastlineSdfGrid,
  u: number,
  v: number,
  wrapX = false,
): number {
  const { width, height, distTexels } = sdf;
  const fx = u * width - 0.5;
  const fy = v * height - 0.5;
  const x0Raw = Math.floor(fx);
  const y0Raw = Math.floor(fy);
  const tx = fx - x0Raw;
  const ty = fy - y0Raw;

  const y0 = Math.max(0, Math.min(height - 1, y0Raw));
  const y1 = Math.max(0, Math.min(height - 1, y0Raw + 1));
  const x0 = wrapX ? ((x0Raw % width) + width) % width : Math.max(0, Math.min(width - 1, x0Raw));
  const x1 = wrapX ? (((x0Raw + 1) % width) + width) % width : Math.max(0, Math.min(width - 1, x0Raw + 1));

  const row0 = y0 * width;
  const row1 = y1 * width;
  const a = distTexels[row0 + x0];
  const b = distTexels[row0 + x1];
  const c = distTexels[row1 + x0];
  const d = distTexels[row1 + x1];
  const top = a + (b - a) * tx;
  const bot = c + (d - c) * tx;
  return top + (bot - top) * ty;
}

function scanSdfSpan(
  sdf: CoastlineSdfGrid,
  px0: number,
  px1: number,
  py0: number,
  py1: number,
  out: { minTexels: number; maxTexels: number },
): void {
  const { width, distTexels, blockSize, blockCols, blockMin, blockMax } = sdf;
  if (
    blockSize === SDF_BLOCK_SIZE
    && blockCols !== undefined
    && blockMin !== undefined
    && blockMax !== undefined
    && (px1 - px0 + 1) >= SDF_BLOCK_SIZE
    && (py1 - py0 + 1) >= SDF_BLOCK_SIZE
  ) {
    const bx0 = (px0 + SDF_BLOCK_SIZE - 1) >>> 4;
    const bx1 = ((px1 + 1) >>> 4) - 1;
    const by0 = (py0 + SDF_BLOCK_SIZE - 1) >>> 4;
    const by1 = ((py1 + 1) >>> 4) - 1;
    if (bx0 <= bx1 && by0 <= by1) {
      let minT = out.minTexels;
      let maxT = out.maxTexels;

      // 1. Interior whole 16x16 blocks in O(blocks).
      for (let by = by0; by <= by1; by++) {
        const bRow = by * blockCols;
        for (let bx = bx0; bx <= bx1; bx++) {
          const bMin = blockMin[bRow + bx];
          const bMax = blockMax[bRow + bx];
          if (bMin < minT) minT = bMin;
          if (bMax > maxT) maxT = bMax;
        }
      }

      const midX0 = bx0 << 4;
      const midX1 = ((bx1 + 1) << 4) - 1;
      const midY0 = by0 << 4;
      const midY1 = ((by1 + 1) << 4) - 1;

      // 2. Top partial strip [py0 .. midY0 - 1] x [px0 .. px1].
      for (let y = py0; y < midY0; y++) {
        const row = y * width;
        for (let x = px0; x <= px1; x++) {
          const d = distTexels[row + x];
          if (d < minT) minT = d;
          if (d > maxT) maxT = d;
        }
      }
      // 3. Bottom partial strip [midY1 + 1 .. py1] x [px0 .. px1].
      for (let y = midY1 + 1; y <= py1; y++) {
        const row = y * width;
        for (let x = px0; x <= px1; x++) {
          const d = distTexels[row + x];
          if (d < minT) minT = d;
          if (d > maxT) maxT = d;
        }
      }
      // 4. Left & right partial strips along [midY0 .. midY1].
      for (let y = midY0; y <= midY1; y++) {
        const row = y * width;
        for (let x = px0; x < midX0; x++) {
          const d = distTexels[row + x];
          if (d < minT) minT = d;
          if (d > maxT) maxT = d;
        }
        for (let x = midX1 + 1; x <= px1; x++) {
          const d = distTexels[row + x];
          if (d < minT) minT = d;
          if (d > maxT) maxT = d;
        }
      }

      out.minTexels = minT;
      out.maxTexels = maxT;
      return;
    }
  }

  let minT = out.minTexels;
  let maxT = out.maxTexels;
  for (let y = py0; y <= py1; y++) {
    const row = y * width;
    for (let x = px0; x <= px1; x++) {
      const d = distTexels[row + x];
      if (d < minT) minT = d;
      if (d > maxT) maxT = d;
    }
  }
  out.minTexels = minT;
  out.maxTexels = maxT;
}

/**
 * Samples the minimum and maximum signed distance (in texels) across the full
 * hardware-bilinear footprint of a normalized rectangle `[u0, u1] x [v0, v1]`
 * in an SDF grid (with optional X wrap).
 */
export function sampleSdfRange(
  sdf: CoastlineSdfGrid,
  u0: number,
  u1: number,
  v0: number,
  v1: number,
  wrapX = false,
): { minTexels: number; maxTexels: number } {
  const { width, height } = sdf;
  const loV = Math.min(v0, v1);
  const hiV = Math.max(v0, v1);
  const loU = Math.min(u0, u1);
  const hiU = Math.max(u0, u1);
  // Extend by 0.5 texel on each side to cover every texel bilinearly sampled at the edges.
  const py0 = Math.max(0, Math.floor(loV * height - 0.5));
  const py1 = Math.min(height - 1, Math.floor(hiV * height + 0.5));
  const px0Raw = Math.floor(loU * width - 0.5);
  const px1Raw = Math.min(px0Raw + width - 1, Math.floor(hiU * width + 0.5));

  const out = { minTexels: Infinity, maxTexels: -Infinity };
  if (!wrapX) {
    const px0 = Math.max(0, px0Raw);
    const px1 = Math.min(width - 1, px1Raw);
    if (px0 <= px1 && py0 <= py1) scanSdfSpan(sdf, px0, px1, py0, py1, out);
  } else if (py0 <= py1 && px0Raw <= px1Raw) {
    const span = px1Raw - px0Raw + 1;
    if (span >= width) {
      scanSdfSpan(sdf, 0, width - 1, py0, py1, out);
    } else {
      const w0 = ((px0Raw % width) + width) % width;
      const w1 = w0 + span - 1;
      if (w1 < width) {
        scanSdfSpan(sdf, w0, w1, py0, py1, out);
      } else {
        scanSdfSpan(sdf, w0, width - 1, py0, py1, out);
        scanSdfSpan(sdf, 0, w1 - width, py0, py1, out);
      }
    }
  }

  if (!Number.isFinite(out.minTexels)) return { minTexels: 0, maxTexels: 0 };
  return out;
}
