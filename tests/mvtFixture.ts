function writeVarint(value: number, out: number[]): void {
  let rest = Math.max(0, Math.floor(value));
  while (rest > 127) {
    out.push((rest & 0x7f) | 0x80);
    rest = Math.floor(rest / 128);
  }
  out.push(rest);
}

function zigzag(value: number): number {
  return value >= 0 ? value * 2 : -value * 2 - 1;
}

function bytes(text: string): number[] {
  return [...new TextEncoder().encode(text)];
}

function lengthDelimited(field: number, payload: number[]): number[] {
  const out: number[] = [];
  writeVarint((field << 3) | 2, out);
  writeVarint(payload.length, out);
  out.push(...payload);
  return out;
}

export function valueString(text: string): number[] {
  return lengthDelimited(1, bytes(text));
}

export function valueInt(value: number): number[] {
  const out: number[] = [];
  writeVarint((4 << 3) | 0, out);
  writeVarint(value, out);
  return out;
}

export function valueBool(value: boolean): number[] {
  const out: number[] = [];
  writeVarint((7 << 3) | 0, out);
  writeVarint(value ? 1 : 0, out);
  return out;
}

export function lineGeometry(points: readonly (readonly [number, number])[], closed = false): number[] {
  const out: number[] = [];
  let x = 0;
  let y = 0;
  writeVarint(9, out);
  writeVarint(zigzag(points[0][0] - x), out);
  writeVarint(zigzag(points[0][1] - y), out);
  x = points[0][0];
  y = points[0][1];
  if (points.length > 1) {
    writeVarint(2 | ((points.length - 1) << 3), out);
    for (let i = 1; i < points.length; i++) {
      writeVarint(zigzag(points[i][0] - x), out);
      writeVarint(zigzag(points[i][1] - y), out);
      x = points[i][0];
      y = points[i][1];
    }
  }
  if (closed) writeVarint(15, out);
  return out;
}

export function encodeFeature(type: 1 | 2 | 3, tags: readonly number[], geometry: number[]): number[] {
  const packed: number[] = [];
  for (const tag of tags) writeVarint(tag, packed);
  const body = [...lengthDelimited(2, packed)];
  writeVarint((3 << 3) | 0, body);
  writeVarint(type, body);
  body.push(...lengthDelimited(4, geometry));
  return body;
}

export function encodeLayer(name: string, keys: readonly string[], values: readonly number[][], features: readonly number[][], extent = 4096): number[] {
  const body = [...lengthDelimited(1, bytes(name))];
  for (const feature of features) body.push(...lengthDelimited(2, feature));
  for (const key of keys) body.push(...lengthDelimited(3, bytes(key)));
  for (const value of values) body.push(...lengthDelimited(4, value));
  writeVarint((5 << 3) | 0, body);
  writeVarint(extent, body);
  writeVarint((15 << 3) | 0, body);
  writeVarint(2, body);
  return body;
}

export function encodeTile(layers: readonly number[][]): Uint8Array {
  const body: number[] = [];
  for (const layer of layers) body.push(...lengthDelimited(3, layer));
  return Uint8Array.from(body);
}

/** One motorway and one 20 m building, used by the overlay test. */
export function sampleOverlayTile(): Uint8Array {
  const roads = encodeLayer("transportation", ["class"], [valueString("motorway")], [
    encodeFeature(2, [0, 0], lineGeometry([[100, 100], [400, 100]])),
  ]);
  const buildings = encodeLayer("building", ["render_height"], [valueInt(20)], [
    encodeFeature(3, [0, 0], lineGeometry([[10, 10], [40, 10], [40, 40], [10, 40]], true)),
  ]);
  return encodeTile([roads, buildings]);
}
