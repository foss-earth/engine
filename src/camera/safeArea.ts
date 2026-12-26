/** A rectangle in screen CSS pixels, with an origin at the top-left. */
export interface ScreenRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A rectangle and its centre, in screen CSS pixels. */
export interface SafeArea extends ScreenRect {
  centerX: number;
  centerY: number;
}

interface Obstruction extends ScreenRect { right: number; bottom: number }
interface HistogramBar { height: number; start: number }

function finiteRect(rect: ScreenRect): boolean {
  return [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) && rect.width > 0 && rect.height > 0;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

/**
 * Finds the largest axis-aligned part of `viewport` that does not intersect
 * any obstruction. Obstructions grow by `clearancePx` before they are clipped
 * to the viewport. Equal-area choices prefer the centre nearest the viewport
 * centre, so a panel opening on either side does not pick an arbitrary side.
 */
export function largestSafeArea(
  viewport: ScreenRect,
  obstructions: readonly ScreenRect[],
  clearancePx = 0,
): SafeArea | null {
  if (!finiteRect(viewport)) return null;
  const right = viewport.x + viewport.width, bottom = viewport.y + viewport.height;
  const clearance = Number.isFinite(clearancePx) ? Math.max(0, clearancePx) : 0;
  const clipped: Obstruction[] = [];
  for (const item of obstructions) {
    if (!finiteRect(item)) continue;
    const x = Math.max(viewport.x, item.x - clearance);
    const y = Math.max(viewport.y, item.y - clearance);
    const farX = Math.min(right, item.x + item.width + clearance);
    const farY = Math.min(bottom, item.y + item.height + clearance);
    if (farX - x < 1 || farY - y < 1) continue;
    clipped.push({ x, y, width: farX - x, height: farY - y, right: farX, bottom: farY });
  }
  if (clipped.length === 0) {
    return { ...viewport, centerX: viewport.x + viewport.width / 2, centerY: viewport.y + viewport.height / 2 };
  }

  const xs = [...new Set([viewport.x, right, ...clipped.flatMap(item => [item.x, item.right])])].sort((a, b) => a - b);
  const ys = [...new Set([viewport.y, bottom, ...clipped.flatMap(item => [item.y, item.bottom])])].sort((a, b) => a - b);
  const columns = xs.length - 1, rows = ys.length - 1;
  const xIndex = new Map(xs.map((value, index) => [value, index]));
  const yIndex = new Map(ys.map((value, index) => [value, index]));
  const blocked = new Uint8Array(columns * rows);
  for (const item of clipped) {
    const left = xIndex.get(item.x)!, farX = xIndex.get(item.right)!;
    const top = yIndex.get(item.y)!, farY = yIndex.get(item.bottom)!;
    for (let row = top; row < farY; row++) {
      blocked.fill(1, row * columns + left, row * columns + farX);
    }
  }

  // A weighted histogram finds the best empty rectangle in O(rows × columns).
  // Column widths and row heights remain in CSS pixels, even for irregular UI edges.
  const heights = new Float64Array(columns);
  const stack: HistogramBar[] = [];
  let best: SafeArea | null = null, bestArea = 0, bestDistance = Infinity;
  const viewportCenterX = viewport.x + viewport.width / 2;
  const viewportCenterY = viewport.y + viewport.height / 2;
  for (let row = 0; row < rows; row++) {
    const rowHeight = ys[row + 1]! - ys[row]!;
    for (let column = 0; column < columns; column++) {
      heights[column] = blocked[row * columns + column] === 0 ? heights[column]! + rowHeight : 0;
    }
    stack.length = 0;
    for (let column = 0; column <= columns; column++) {
      const height = column === columns ? 0 : heights[column]!;
      let start = column;
      while (stack.length > 0 && stack[stack.length - 1]!.height > height) {
        const bar = stack.pop()!;
        const x = xs[bar.start]!, width = xs[column]! - x;
        const y = ys[row + 1]! - bar.height;
        const centerX = x + width / 2, centerY = y + bar.height / 2;
        const area = width * bar.height;
        const distance = (centerX - viewportCenterX) ** 2 + (centerY - viewportCenterY) ** 2;
        if (area > bestArea + 0.5 || (Math.abs(area - bestArea) <= 0.5 && distance < bestDistance)) {
          best = { x, y, width, height: bar.height, centerX, centerY };
          bestArea = area;
          bestDistance = distance;
        }
        start = bar.start;
      }
      if (height > 0 && (stack.length === 0 || stack[stack.length - 1]!.height < height)) stack.push({ height, start });
    }
  }
  // A fully covered viewport has no safe rectangle.
  return best;
}

/** Convert a screen point to the off-axis perspective projection centre. */
export function projectionCenterForPoint(viewport: ScreenRect, point: Pick<SafeArea, "centerX" | "centerY">): { x: number; y: number } {
  if (!finiteRect(viewport) || !Number.isFinite(point.centerX) || !Number.isFinite(point.centerY)) return { x: 0, y: 0 };
  return {
    x: clamp(2 * (point.centerX - viewport.x) / viewport.width - 1, -1, 1),
    y: clamp(1 - 2 * (point.centerY - viewport.y) / viewport.height, -1, 1),
  };
}
