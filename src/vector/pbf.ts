/** Cursor over a protobuf buffer. Positions stay inside the caller. */
export interface PbfCursor {
  pos: number;
}

/** Unsigned varint, exact for integers up to 2^53. */
export function readVarint(buf: Uint8Array, cursor: PbfCursor): number {
  let result = 0;
  let shift = 0;
  const end = buf.length;
  while (cursor.pos < end && shift <= 49) {
    const byte = buf[cursor.pos++];
    result += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return result;
    shift += 7;
  }
  while (cursor.pos < end && (buf[cursor.pos++] & 0x80) !== 0) { /* drain a hostile varint */ }
  return result;
}

export function skipField(buf: Uint8Array, cursor: PbfCursor, wire: number): void {
  if (wire === 0) {
    readVarint(buf, cursor);
  } else if (wire === 1) {
    cursor.pos += 8;
  } else if (wire === 2) {
    const length = readVarint(buf, cursor);
    cursor.pos += length;
  } else if (wire === 5) {
    cursor.pos += 4;
  } else {
    cursor.pos = buf.length;
  }
}

const utf8 = new TextDecoder();

export function readUtf8(buf: Uint8Array, start: number, end: number): string {
  return utf8.decode(buf.subarray(start, end));
}

/** Zigzag-decode a non-negative integer. Geometry deltas fit well below 2^53. */
export function zigzag(value: number): number {
  return (value & 1) === 1 ? -((value + 1) / 2) : value / 2;
}
