import type { EcefCoord } from "../camera/cameraMath.js";

export type AnchorMotion = { position: EcefCoord; at: number };

/** Shared raster camera motion estimate. Positions are ECEF metres, time is in ms. */
export function projectAnchor(position: EcefCoord, previous: AnchorMotion | null, now: number, lookahead: number) {
  let vx = 0, vy = 0, vz = 0;
  const seconds = previous ? (now - previous.at) / 1000 : 0;
  if (previous && seconds > 0) {
    const dx = position.x - previous.position.x, dy = position.y - previous.position.y, dz = position.z - previous.position.z;
    const distance = Math.hypot(dx, dy, dz);
    // A location jump must not sweep a safety capsule across the planet.
    if (distance <= 2000) {
      const speedScale = Math.min(1 / seconds, 1000 / Math.max(1e-9, distance));
      vx = dx * speedScale; vy = dy * speedScale; vz = dz * speedScale;
    }
  }
  const start = { ...position };
  return { start, end: { x: start.x + vx * lookahead, y: start.y + vy * lookahead, z: start.z + vz * lookahead } };
}
