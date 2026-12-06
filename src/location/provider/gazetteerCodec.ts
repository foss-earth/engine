import type { Airport, AirportRunway } from "./airportTypes.js";

const textDecoder = new TextDecoder();
const MISSING_ELEVATION = -32768;
const MICRO = 1e7;

export const GAZETTEER_TILE_MAGIC = "GZTL";
export const GAZETTEER_INDEX_MAGIC = "GZIX";

export interface GazetteerIndexEntry {
  code: string;
  z: number;
  x: number;
  y: number;
  latDeg: number;
  lonDeg: number;
  elevationMeters?: number;
}

class Reader {
  private offset = 0;
  private readonly bytes: Uint8Array;
  private readonly view: DataView;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  private need(count: number): void {
    if (this.offset + count > this.bytes.length) throw new Error("Invalid gazetteer payload.");
  }

  u8(): number {
    this.need(1);
    return this.bytes[this.offset++];
  }

  u16(): number {
    this.need(2);
    const v = this.view.getUint16(this.offset, true);
    this.offset += 2;
    return v;
  }

  i16(): number {
    this.need(2);
    const v = this.view.getInt16(this.offset, true);
    this.offset += 2;
    return v;
  }

  i32(): number {
    this.need(4);
    const v = this.view.getInt32(this.offset, true);
    this.offset += 4;
    return v;
  }

  u32(): number {
    this.need(4);
    const v = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return v;
  }

  ascii(count: number): string {
    this.need(count);
    const v = textDecoder.decode(this.bytes.subarray(this.offset, this.offset + count));
    this.offset += count;
    return v;
  }

  text(lengthBytes: 1 | 2): string {
    const length = lengthBytes === 1 ? this.u8() : this.u16();
    this.need(length);
    const v = textDecoder.decode(this.bytes.subarray(this.offset, this.offset + length));
    this.offset += length;
    return v;
  }

  done(): void {
    if (this.offset !== this.bytes.length) throw new Error("Invalid gazetteer payload.");
  }
}

function readElevation(reader: Reader): number | undefined {
  const value = reader.i16();
  return value === MISSING_ELEVATION ? undefined : value;
}

/** Decode a sorted `GZIX` v1 binary airport index (`airports.idx`). */
export function decodeGazetteerIndex(bytes: Uint8Array): GazetteerIndexEntry[] {
  const reader = new Reader(bytes);
  if (reader.ascii(4) !== GAZETTEER_INDEX_MAGIC || reader.u8() !== 1) {
    throw new Error("Invalid gazetteer index.");
  }
  const count = reader.u32();
  const entries: GazetteerIndexEntry[] = [];
  for (let i = 0; i < count; i++) {
    entries.push({
      code: reader.text(1),
      z: reader.u8(),
      x: reader.u16(),
      y: reader.u16(),
      latDeg: reader.i32() / MICRO,
      lonDeg: reader.i32() / MICRO,
      elevationMeters: readElevation(reader),
    });
  }
  reader.done();
  return entries;
}

/** Binary search for an ICAO/IATA/local code in a decoded `GZIX` index. */
export function lookupGazetteerCode(entries: readonly GazetteerIndexEntry[], code: string): GazetteerIndexEntry | undefined {
  const key = code.trim().toUpperCase();
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    const found = entries[mid].code;
    if (found === key) return entries[mid];
    if (found < key) low = mid + 1;
    else high = mid;
  }
  return undefined;
}

/** Decode a `GZTL` v1 binary airport + runway threshold tile (`tiles/z/x/y.bin`). */
export function decodeGazetteerTile(bytes: Uint8Array): { z: number; x: number; y: number; airports: Airport[] } {
  const reader = new Reader(bytes);
  if (reader.ascii(4) !== GAZETTEER_TILE_MAGIC || reader.u8() !== 1) {
    throw new Error("Invalid gazetteer tile.");
  }
  const z = reader.u8();
  const x = reader.u16();
  const y = reader.u16();
  const count = reader.u16();
  const airports: Airport[] = [];
  for (let i = 0; i < count; i++) {
    const code = reader.text(1);
    const name = reader.text(2);
    const latDeg = reader.i32() / MICRO;
    const lonDeg = reader.i32() / MICRO;
    const elevationMeters = readElevation(reader);
    const runwayCount = reader.u8();
    const runways: AirportRunway[] = [];
    for (let r = 0; r < runwayCount; r++) {
      const label = reader.text(1);
      const start = { latDeg: reader.i32() / MICRO, lonDeg: reader.i32() / MICRO };
      const end = { latDeg: reader.i32() / MICRO, lonDeg: reader.i32() / MICRO };
      const headingDeg = reader.u16() / 100;
      const lengthMeters = reader.u16();
      runways.push({
        id: `${code}:${label}`,
        label,
        start,
        end,
        headingDeg,
        lengthMeters,
        elevationMeters: readElevation(reader),
      });
    }
    airports.push({ code, name, latDeg, lonDeg, elevationMeters, runways });
  }
  reader.done();
  return { z, x, y, airports };
}
