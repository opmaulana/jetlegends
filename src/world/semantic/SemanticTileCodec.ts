import {
  JET_LEGENDS_SEMANTIC_SCHEMA_VERSION,
  SEMANTIC_TILE_FORMAT_VERSION,
  type SemanticTileEnvelope,
  type SemanticTileKind
} from "./SemanticWorld";

const MAGIC = [0x4a, 0x4c, 0x53, 0x54] as const; // JLST
const HEADER_BYTES = 16;
const KIND_CODES: Readonly<Record<SemanticTileKind, number>> = {
  roads: 1,
  buildings: 2,
  water: 3,
  bathymetry: 4,
  infrastructure: 5,
  landUse: 6,
  landCover: 7,
  places: 8,
  hydroRivers: 9,
  surfaceWater: 10,
  hydroLakes: 11
};
const CODE_KINDS = Object.fromEntries(
  Object.entries(KIND_CODES).map(([kind, code]) => [code, kind])
) as Readonly<Record<number, SemanticTileKind>>;

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, nested]) => [key, stable(nested)])
    );
  }
  return value;
}

/**
 * A small, deterministic binary envelope. Version one keeps its payload as
 * canonical compact JSON so fixtures remain inspectable; the header lets a
 * worker reject incompatible data without parsing the payload and leaves room
 * for packed-array codecs under a later tile-format version.
 */
export class SemanticTileCodec {
  static encode<T>(tile: SemanticTileEnvelope<T>): Uint8Array {
    if (tile.schemaVersion !== JET_LEGENDS_SEMANTIC_SCHEMA_VERSION) {
      throw new Error(`Cannot encode semantic schema ${tile.schemaVersion}.`);
    }
    if (tile.tileFormatVersion !== SEMANTIC_TILE_FORMAT_VERSION) {
      throw new Error(`Cannot encode semantic tile format ${tile.tileFormatVersion}.`);
    }
    const payload = new TextEncoder().encode(JSON.stringify(stable(tile)));
    const output = new Uint8Array(HEADER_BYTES + payload.byteLength);
    output.set(MAGIC, 0);
    const view = new DataView(output.buffer);
    view.setUint16(4, tile.schemaVersion, true);
    view.setUint16(6, tile.tileFormatVersion, true);
    view.setUint8(8, KIND_CODES[tile.kind]);
    view.setUint32(12, payload.byteLength, true);
    output.set(payload, HEADER_BYTES);
    return output;
  }

  static decode<T>(
    input: ArrayBuffer | Uint8Array,
    expectedKind?: SemanticTileKind
  ): SemanticTileEnvelope<T> {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (bytes.byteLength < HEADER_BYTES || MAGIC.some((value, index) => bytes[index] !== value)) {
      throw new Error("Not a Jet Legends semantic tile.");
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const schemaVersion = view.getUint16(4, true);
    const tileFormatVersion = view.getUint16(6, true);
    const kind = CODE_KINDS[view.getUint8(8)];
    if (!kind) throw new Error(`Unsupported semantic tile kind code ${view.getUint8(8)}.`);
    const payloadLength = view.getUint32(12, true);
    if (schemaVersion !== JET_LEGENDS_SEMANTIC_SCHEMA_VERSION) {
      throw new Error(`Unsupported semantic schema ${schemaVersion}.`);
    }
    if (tileFormatVersion !== SEMANTIC_TILE_FORMAT_VERSION) {
      throw new Error(`Unsupported semantic tile format ${tileFormatVersion}.`);
    }
    if (expectedKind && kind !== expectedKind) {
      throw new Error(`Expected ${expectedKind} tile, received ${kind}.`);
    }
    if (HEADER_BYTES + payloadLength !== bytes.byteLength) {
      throw new Error("Semantic tile payload length is invalid.");
    }
    const parsed = JSON.parse(
      new TextDecoder().decode(bytes.subarray(HEADER_BYTES))
    ) as SemanticTileEnvelope<T>;
    if (parsed.kind !== kind || parsed.schemaVersion !== schemaVersion) {
      throw new Error("Semantic tile header and payload disagree.");
    }
    return parsed;
  }
}
