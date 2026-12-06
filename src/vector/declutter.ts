import type { LabelTier } from "./style.js";

export interface ScreenLabel {
  id: string;
  /** Screen position of the anchor, CSS pixels. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Higher priority is kept. */
  priority: number;
  /** Optional structural hierarchy tier used for quota enforcement & tier-local hysteresis. */
  tier?: LabelTier;
}

export interface DeclutterOptions {
  /** Maximum placed labels per hierarchy tier. Omitted tiers are bounded only by `limit`. */
  quotas?: Partial<Record<LabelTier, number>>;
  /** Sticky bonus applied inside the same priority band (default 8). */
  stickyBonus?: number;
}

/**
 * Pre-allocated flat 2D spatial hash grid for output-sensitive screen-space
 * label collision with zero per-call Map/array churn.
 */
const GRID_CELL_PX = 24;
const GRID_BUCKETS = 2048; // power of 2
const GRID_MASK = GRID_BUCKETS - 1;
const MAX_NODES = 8192;
const MAX_BOXES = 1024;

// Reusable module-level flat typed-array workspace (single-threaded JS main thread).
const head = new Int32Array(GRID_BUCKETS);
const stamp = new Uint32Array(GRID_BUCKETS);
const nodeBox = new Int32Array(MAX_NODES);
const nodeNext = new Int32Array(MAX_NODES);
const boxX = new Float32Array(MAX_BOXES);
const boxY = new Float32Array(MAX_BOXES);
const boxHalfW = new Float32Array(MAX_BOXES);
const boxHalfH = new Float32Array(MAX_BOXES);
let currentStamp = 1;

function resetGrid(): void {
  currentStamp = (currentStamp + 1) >>> 0;
  if (currentStamp === 0) {
    stamp.fill(0);
    currentStamp = 1;
  }
}

function hashCell(cellX: number, cellY: number): number {
  return ((Math.imul(cellX, 73856093) ^ Math.imul(cellY, 19349663)) >>> 0) & GRID_MASK;
}

function tierRank(tier?: LabelTier): number {
  if (tier === "macro") return 3;
  if (tier === "regional") return 2;
  if (tier === "local") return 1;
  return 0;
}

/**
 * Deterministic greedy screen-space collision over a pre-allocated flat grid.
 *
 * - Complexity: O(K log K + K * b) where b is cells spanned per box (typically 4–8).
 * - `blocked` boxes (e.g. POI icons, HUD toolbar chips from `coveredWorldClips()`)
 *   pre-seed the grid before any candidate is tested.
 * - Sticky hysteresis adds a tier-local bonus so minor camera motion never swaps
 *   equal-tier neighbors while higher tiers (e.g., countries/cities) always win.
 */
export function declutter(
  candidates: readonly ScreenLabel[],
  limit: number,
  padding: number,
  sticky: ReadonlySet<string>,
  blocked: readonly ScreenLabel[] = [],
  options?: DeclutterOptions,
): string[] {
  if (limit <= 0 || candidates.length === 0) return [];
  const stickyBonus = options?.stickyBonus ?? 8;
  const quotas = options?.quotas;

  const ordered = candidates.slice().sort((a, b) => {
    const tierDiff = tierRank(b.tier) - tierRank(a.tier);
    if (tierDiff !== 0) return tierDiff;
    const scoreA = a.priority + (sticky.has(a.id) ? stickyBonus : 0);
    const scoreB = b.priority + (sticky.has(b.id) ? stickyBonus : 0);
    if (scoreB !== scoreA) return scoreB - scoreA;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  resetGrid();
  let boxCount = 0;
  let nodeCount = 0;

  const insertBox = (x: number, y: number, width: number, height: number): void => {
    if (boxCount >= MAX_BOXES) return;
    const idx = boxCount++;
    const hw = width * 0.5;
    const hh = height * 0.5;
    boxX[idx] = x;
    boxY[idx] = y;
    boxHalfW[idx] = hw;
    boxHalfH[idx] = hh;
    const x0 = Math.floor((x - hw) / GRID_CELL_PX);
    const x1 = Math.floor((x + hw) / GRID_CELL_PX);
    const y0 = Math.floor((y - hh) / GRID_CELL_PX);
    const y1 = Math.floor((y + hh) / GRID_CELL_PX);
    for (let cy = y0; cy <= y1; cy++) {
      for (let cx = x0; cx <= x1; cx++) {
        if (nodeCount >= MAX_NODES) return;
        const bucket = hashCell(cx, cy);
        const prev = stamp[bucket] === currentStamp ? head[bucket] : -1;
        const node = nodeCount++;
        nodeBox[node] = idx;
        nodeNext[node] = prev;
        head[bucket] = node;
        stamp[bucket] = currentStamp;
      }
    }
  };

  for (let i = 0; i < blocked.length; i++) {
    const b = blocked[i];
    if (!Number.isFinite(b.x) || !Number.isFinite(b.y) || !(b.width > 0) || !(b.height > 0)) continue;
    insertBox(b.x, b.y, b.width, b.height);
  }

  const overlaps = (x: number, y: number, width: number, height: number): boolean => {
    const hw = width * 0.5;
    const hh = height * 0.5;
    const x0 = Math.floor((x - hw - padding) / GRID_CELL_PX);
    const x1 = Math.floor((x + hw + padding) / GRID_CELL_PX);
    const y0 = Math.floor((y - hh - padding) / GRID_CELL_PX);
    const y1 = Math.floor((y + hh + padding) / GRID_CELL_PX);
    for (let cy = y0; cy <= y1; cy++) {
      for (let cx = x0; cx <= x1; cx++) {
        const bucket = hashCell(cx, cy);
        if (stamp[bucket] !== currentStamp) continue;
        let node = head[bucket];
        while (node !== -1) {
          const other = nodeBox[node];
          if (Math.abs(boxX[other] - x) < boxHalfW[other] + hw + padding
            && Math.abs(boxY[other] - y) < boxHalfH[other] + hh + padding) {
            return true;
          }
          node = nodeNext[node];
        }
      }
    }
    return false;
  };

  const tierCounts: Record<LabelTier, number> = { macro: 0, regional: 0, local: 0, detail: 0 };
  const ids: string[] = [];

  for (let i = 0; i < ordered.length; i++) {
    if (ids.length >= limit) break;
    const label = ordered[i];
    if (!Number.isFinite(label.x) || !Number.isFinite(label.y)) continue;
    if (quotas && label.tier) {
      const cap = quotas[label.tier];
      if (cap !== undefined && tierCounts[label.tier] >= cap) continue;
    }
    if (overlaps(label.x, label.y, label.width, label.height)) continue;
    insertBox(label.x, label.y, label.width, label.height);
    if (label.tier) tierCounts[label.tier] += 1;
    ids.push(label.id);
  }

  return ids;
}
