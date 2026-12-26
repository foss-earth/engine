/** The previous saved-cache queue depth, also used by hosts without a registry. */
export const DEFAULT_SAVED_TILE_JOBS = 8;

export const MAP_CACHE_PARAMETERS = [
  "map.cache.httpBytes", "map.cache.httpEntries", "map.cache.maxTileBytes", "map.cache.writeJobs",
  "map.cache.temporaryMemory", "map.cache.temporaryStorage", "map.cache.temporaryEntries",
  "map.cache.temporaryJobs", "map.cache.compressionMinBytes", "map.cache.compressionSavings",
] as const;
