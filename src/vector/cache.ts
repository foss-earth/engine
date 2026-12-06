export interface Lru<T> {
  get(key: string): T | undefined;
  peek(key: string): T | undefined;
  has(key: string): boolean;
  set(key: string, value: T, bytes: number): void;
  touch(key: string): void;
  delete(key: string): void;
  evict(keep?: ReadonlySet<string>): void;
  clear(): void;
  readonly size: number;
  readonly bytes: number;
}

export function createLru<T>(max: number): Lru<T> {
  const map = new Map<string, { value: T; bytes: number }>();
  const order: string[] = [];
  let bytes = 0;
  const drop = (key: string): void => {
    const entry = map.get(key);
    if (!entry) return;
    bytes -= entry.bytes;
    map.delete(key);
    const index = order.indexOf(key);
    if (index >= 0) order.splice(index, 1);
  };
  return {
    get(key) {
      const entry = map.get(key);
      if (!entry) return undefined;
      const index = order.indexOf(key);
      if (index >= 0) order.splice(index, 1);
      order.push(key);
      return entry.value;
    },
    peek(key) {
      return map.get(key)?.value;
    },
    has(key) {
      return map.has(key);
    },
    set(key, value, size) {
      drop(key);
      map.set(key, { value, bytes: size });
      order.push(key);
      bytes += size;
    },
    touch(key) {
      if (!map.has(key)) return;
      const index = order.indexOf(key);
      if (index >= 0) order.splice(index, 1);
      order.push(key);
    },
    delete: drop,
    evict(keep) {
      let index = 0;
      while (map.size > max && index < order.length) {
        const key = order[index];
        if (keep?.has(key)) {
          index += 1;
          continue;
        }
        drop(key);
      }
    },
    clear() {
      map.clear();
      order.length = 0;
      bytes = 0;
    },
    get size() {
      return map.size;
    },
    get bytes() {
      return bytes;
    },
  };
}
