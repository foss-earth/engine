export interface LonLatBounds {
  west: number;
  south: number;
  east: number;
  north: number;
}

/**
 * Heights from a fixed sample grid. The grid is built once per tile, not per vertex.
 * `lowest` uses the lowest of the four surrounding samples, so a road beside a
 * photogrammetry roof stays on the ground instead of ramping up the wall.
 */
export function createHeightField(
  bounds: LonLatBounds,
  columns: number,
  rows: number,
  sample: (latDeg: number, lonDeg: number) => number | null,
  mode: "bilinear" | "lowest" = "bilinear",
): (latDeg: number, lonDeg: number) => number {
  const cols = Math.max(2, columns);
  const rowCount = Math.max(2, rows);
  const values = new Float64Array(cols * rowCount);
  const width = bounds.east - bounds.west || 1e-6;
  const height = bounds.south - bounds.north || 1e-6;
  for (let row = 0; row < rowCount; row++) {
    const lat = bounds.north + (height * (row + 0.5)) / rowCount;
    for (let col = 0; col < cols; col++) {
      const lon = bounds.west + (width * (col + 0.5)) / cols;
      const sampled = sample(lat, lon);
      values[row * cols + col] = typeof sampled === "number" && Number.isFinite(sampled) ? sampled : 0;
    }
  }
  return (latDeg, lonDeg) => {
    const x = Math.max(0, Math.min(cols - 1.0001, ((lonDeg - bounds.west) / width) * cols - 0.5));
    const y = Math.max(0, Math.min(rowCount - 1.0001, ((latDeg - bounds.north) / height) * rowCount - 0.5));
    const col = Math.floor(x);
    const row = Math.floor(y);
    const tx = x - col;
    const ty = y - row;
    const i00 = values[row * cols + col];
    const i10 = values[row * cols + Math.min(cols - 1, col + 1)];
    const i01 = values[Math.min(rowCount - 1, row + 1) * cols + col];
    const i11 = values[Math.min(rowCount - 1, row + 1) * cols + Math.min(cols - 1, col + 1)];
    if (mode === "lowest") return Math.min(i00, i10, i01, i11);
    return i00 * (1 - tx) * (1 - ty) + i10 * tx * (1 - ty) + i01 * (1 - tx) * ty + i11 * tx * ty;
  };
}
