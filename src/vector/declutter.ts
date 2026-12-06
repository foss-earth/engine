export interface ScreenLabel {
  id: string;
  /** Screen position of the anchor, CSS pixels. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Higher priority is kept. */
  priority: number;
}

const CELL_PX = 64;

/**
 * Greedy screen collision. A label that was already shown gets a small priority
 * bonus so a tiny camera move does not swap it for a neighbour.
 */
export function declutter(
  candidates: readonly ScreenLabel[],
  limit: number,
  padding: number,
  sticky: ReadonlySet<string>,
  blocked: readonly ScreenLabel[] = [],
): string[] {
  if ((limit <= 0 || candidates.length === 0) && blocked.length === 0) return [];
  const ordered = candidates.slice().sort((a, b) => (b.priority + (sticky.has(b.id) ? 8 : 0)) - (a.priority + (sticky.has(a.id) ? 8 : 0)));
  const chosen: ScreenLabel[] = [];
  const ids: string[] = [];
  const buckets = new Map<number, number[]>();
  const bucketKey = (cellX: number, cellY: number): number => (cellX * 73856093) ^ cellY;
  const occupy = (label: ScreenLabel, index: number): void => {
    const x0 = Math.floor((label.x - label.width / 2) / CELL_PX);
    const x1 = Math.floor((label.x + label.width / 2) / CELL_PX);
    const y0 = Math.floor((label.y - label.height / 2) / CELL_PX);
    const y1 = Math.floor((label.y + label.height / 2) / CELL_PX);
    for (let cellY = y0; cellY <= y1; cellY++) {
      for (let cellX = x0; cellX <= x1; cellX++) {
        const key = bucketKey(cellX, cellY);
        const list = buckets.get(key);
        if (list) list.push(index);
        else buckets.set(key, [index]);
      }
    }
  };
  for (const label of blocked) {
    const index = chosen.length;
    chosen.push(label);
    occupy(label, index);
  }
  const overlaps = (label: ScreenLabel): boolean => {
    const x0 = Math.floor((label.x - label.width / 2 - padding) / CELL_PX);
    const x1 = Math.floor((label.x + label.width / 2 + padding) / CELL_PX);
    const y0 = Math.floor((label.y - label.height / 2 - padding) / CELL_PX);
    const y1 = Math.floor((label.y + label.height / 2 + padding) / CELL_PX);
    for (let cellY = y0; cellY <= y1; cellY++) {
      for (let cellX = x0; cellX <= x1; cellX++) {
        const list = buckets.get(bucketKey(cellX, cellY));
        if (!list) continue;
        for (const index of list) {
          const other = chosen[index];
          if (Math.abs(other.x - label.x) < (other.width + label.width) / 2 + padding
            && Math.abs(other.y - label.y) < (other.height + label.height) / 2 + padding) return true;
        }
      }
    }
    return false;
  };
  for (const label of ordered) {
    if (ids.length >= limit) break;
    if (!Number.isFinite(label.x) || !Number.isFinite(label.y) || overlaps(label)) continue;
    const index = chosen.length;
    chosen.push(label);
    ids.push(label.id);
    occupy(label, index);
  }
  return ids;
}
