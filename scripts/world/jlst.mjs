/**
 * Server-side JLST encode/decode.
 *
 * Mirrors `src/world/semantic/SemanticTileCodec.ts` exactly.
 * `tests/unit/worldServerClientParity.test.ts` round-trips bytes in both directions, so
 * a compiler that emitted something the runtime could not read would fail a test
 * rather than publish unreadable tiles.
 */
import { TextDecoder, TextEncoder } from "node:util";

export const JLST_MAGIC = [0x4a, 0x4c, 0x53, 0x54];
export const JLST_HEADER_BYTES = 16;
export const SEMANTIC_SCHEMA_VERSION = 1;
export const TILE_FORMAT_VERSION = 1;

export const TILE_KIND_CODES = {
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
  Object.entries(TILE_KIND_CODES).map(([kind, code]) => [code, kind])
);

/**
 * Canonical key ordering. Determinism depends on this: two builds from identical
 * inputs must produce byte-identical payloads, which requires a stable key order
 * rather than JavaScript's insertion order.
 */
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, nested]) => [key, stable(nested)])
    );
  }
  return value;
}

export function encodeSemanticTile(envelope) {
  if (envelope.schemaVersion !== SEMANTIC_SCHEMA_VERSION) {
    throw new Error(`Cannot encode semantic schema ${envelope.schemaVersion}.`);
  }
  if (envelope.tileFormatVersion !== TILE_FORMAT_VERSION) {
    throw new Error(`Cannot encode semantic tile format ${envelope.tileFormatVersion}.`);
  }
  const kindCode = TILE_KIND_CODES[envelope.kind];
  if (!kindCode) throw new Error(`Unsupported semantic tile kind ${envelope.kind}.`);
  const payload = new TextEncoder().encode(JSON.stringify(stable(envelope)));
  const output = new Uint8Array(JLST_HEADER_BYTES + payload.byteLength);
  output.set(JLST_MAGIC, 0);
  const view = new DataView(output.buffer);
  view.setUint16(4, envelope.schemaVersion, true);
  view.setUint16(6, envelope.tileFormatVersion, true);
  view.setUint8(8, kindCode);
  view.setUint32(12, payload.byteLength, true);
  output.set(payload, JLST_HEADER_BYTES);
  return output;
}

export function decodeSemanticTile(input, expectedKind) {
  const bytes =
    input instanceof Uint8Array
      ? input
      : new Uint8Array(input.buffer ?? input, input.byteOffset ?? 0, input.byteLength ?? undefined);
  if (
    bytes.byteLength < JLST_HEADER_BYTES ||
    JLST_MAGIC.some((value, index) => bytes[index] !== value)
  ) {
    throw new Error("Not a Jet Legends semantic tile.");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const schemaVersion = view.getUint16(4, true);
  const tileFormatVersion = view.getUint16(6, true);
  const kindCode = view.getUint8(8);
  const kind = CODE_KINDS[kindCode];
  if (!kind) throw new Error(`Unsupported semantic tile kind code ${kindCode}.`);
  const payloadLength = view.getUint32(12, true);
  if (schemaVersion !== SEMANTIC_SCHEMA_VERSION) {
    throw new Error(`Unsupported semantic schema ${schemaVersion}.`);
  }
  if (tileFormatVersion !== TILE_FORMAT_VERSION) {
    throw new Error(`Unsupported semantic tile format ${tileFormatVersion}.`);
  }
  if (expectedKind && kind !== expectedKind) {
    throw new Error(`Expected ${expectedKind} tile, received ${kind}.`);
  }
  if (JLST_HEADER_BYTES + payloadLength !== bytes.byteLength) {
    throw new Error("Semantic tile payload length is invalid.");
  }
  const parsed = JSON.parse(new TextDecoder().decode(bytes.subarray(JLST_HEADER_BYTES)));
  if (parsed.kind !== kind || parsed.schemaVersion !== schemaVersion) {
    throw new Error("Semantic tile header and payload disagree.");
  }
  return parsed;
}

/**
 * Structural validation used before publication. Deliberately strict: a tile that
 * does not describe the address it was compiled for must never be published,
 * because the runtime rejects mismatched addresses and would treat it as a fetch
 * failure forever.
 */
export function validateSemanticTileBytes(bytes, descriptor) {
  const envelope = decodeSemanticTile(bytes, descriptor.kind);
  if (
    envelope.address?.z !== descriptor.z ||
    envelope.address?.x !== descriptor.x ||
    envelope.address?.y !== descriptor.y
  ) {
    throw new Error(
      `Tile declares address ${envelope.address?.z}/${envelope.address?.x}/${envelope.address?.y}, ` +
        `expected ${descriptor.z}/${descriptor.x}/${descriptor.y}.`
    );
  }
  if (!Array.isArray(envelope.features)) {
    throw new Error("Tile envelope has no features array.");
  }
  if (!envelope.overtureRelease || envelope.overtureRelease === "latest") {
    throw new Error("Tile envelope must name a concrete Overture release.");
  }
  return envelope;
}
