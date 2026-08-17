import { describe, expect, it } from "vitest";

// @ts-expect-error server-side world module intentionally has no declaration bundle
import { ALLOWED_TRANSITIONS as SERVER_TRANSITIONS, WORLD_TILE_STATES as SERVER_STATES, canTransition as serverCanTransition, effectiveState as serverEffectiveState } from "../../scripts/world/tile-state.mjs";
// @ts-expect-error server-side world module intentionally has no declaration bundle
import { semanticTileBoundsFor, webMercatorTileFor as serverTileFor } from "../../scripts/world/tile-address.mjs";
// @ts-expect-error server-side world module intentionally has no declaration bundle
import { decodeSemanticTile, encodeSemanticTile, validateSemanticTileBytes } from "../../scripts/world/jlst.mjs";

import {
  WORLD_TILE_STATES as CLIENT_STATES,
  canTransition as clientCanTransition,
  effectiveState as clientEffectiveState
} from "../../src/world/semantic/WorldTileState";
import {
  semanticTileBounds,
  webMercatorTileFor as clientTileFor
} from "../../src/world/semantic/SemanticWorld";
import { SemanticTileCodec } from "../../src/world/semantic/SemanticTileCodec";

/**
 * The compiler and the runtime are separate codebases that must agree exactly.
 * These tests exist so a change to one that forgets the other fails here rather
 * than producing tiles the client addresses differently or states it interprets
 * differently.
 */
describe("server/client parity", () => {
  it("declares the same tile states in the same order", () => {
    expect(SERVER_STATES).toEqual([...CLIENT_STATES]);
  });

  it("agrees on every legal and illegal transition", () => {
    for (const from of CLIENT_STATES) {
      for (const to of CLIENT_STATES) {
        expect(serverCanTransition(from, to), `${from} -> ${to}`).toBe(
          clientCanTransition(from, to)
        );
      }
    }
    // Spot-check the invariant both tables encode.
    expect(SERVER_TRANSITIONS.QUEUED).not.toContain("READY");
    expect(SERVER_TRANSITIONS.FAILED_PERMANENT).toEqual([]);
  });

  it("agrees on lease expiry", () => {
    const record = { state: "BUILDING" as const, leaseUntil: 5_000 };
    for (const now of [0, 4_999, 5_000, 9_999]) {
      expect(serverEffectiveState(record, now)).toBe(clientEffectiveState(record, now));
    }
  });

  it("addresses identical tiles for the same coordinates, including the date line", () => {
    const samples: readonly [number, number, number][] = [
      [40.6413, -73.7781, 13], // JFK
      [51.47, -0.4543, 13], // Heathrow
      [-33.9399, 151.1753, 13], // Sydney
      [-23.5505, -46.6333, 12], // Sao Paulo
      [1.3644, 103.9915, 14], // Singapore
      [35.5494, 139.7798, 14], // Haneda
      [0, 179.999, 12],
      [0, -179.999, 12],
      [0, 180, 12],
      [0, -180, 12],
      [85.05112878, 10, 12],
      [-85.05112878, 10, 12],
      [89.9, 10, 12], // beyond the Mercator limit, must clamp identically
      [-89.9, 10, 12]
    ];
    for (const [latitude, longitude, zoom] of samples) {
      expect(serverTileFor(latitude, longitude, zoom), `${latitude},${longitude}@${zoom}`).toEqual(
        clientTileFor(latitude, longitude, zoom)
      );
    }
  });

  it("computes identical tile bounds", () => {
    for (const address of [
      { z: 12, x: 0, y: 0 },
      { z: 13, x: 4093, y: 2724 },
      { z: 14, x: 16383, y: 8000 },
      { z: 12, x: 4095, y: 2047 }
    ]) {
      expect(semanticTileBoundsFor(address)).toEqual(semanticTileBounds(address));
    }
  });

  it("round-trips JLST bytes in both directions", () => {
    const envelope = {
      schemaVersion: 1,
      tileFormatVersion: 1,
      kind: "buildings" as const,
      address: { z: 13, x: 4093, y: 2724 },
      overtureRelease: "2026-06-17.0",
      generatedAt: "2026-08-17T00:00:00Z",
      features: [{ id: "b1", height: 12.5 }, { id: "b2", height: 40 }]
    };

    // Server-encoded bytes must be byte-identical to client-encoded bytes, or
    // determinism claims across the two implementations are meaningless.
    const serverBytes = encodeSemanticTile(envelope);
    const clientBytes = SemanticTileCodec.encode(envelope);
    expect(Buffer.from(serverBytes).equals(Buffer.from(clientBytes))).toBe(true);

    // Each side decodes the other's output.
    expect(SemanticTileCodec.decode(serverBytes, "buildings")).toEqual(envelope);
    expect(decodeSemanticTile(clientBytes, "buildings")).toEqual(envelope);
  });

  it("rejects a tile whose declared address disagrees with its key", () => {
    const bytes = encodeSemanticTile({
      schemaVersion: 1,
      tileFormatVersion: 1,
      kind: "roads",
      address: { z: 13, x: 1, y: 1 },
      overtureRelease: "2026-06-17.0",
      generatedAt: "2026-08-17T00:00:00Z",
      features: []
    });
    expect(() => validateSemanticTileBytes(bytes, { kind: "roads", z: 13, x: 2, y: 1 })).toThrow(
      /declares address/
    );
    expect(() => validateSemanticTileBytes(bytes, { kind: "roads", z: 13, x: 1, y: 1 })).not.toThrow();
  });

  it("rejects a tile that names no concrete release", () => {
    const bytes = encodeSemanticTile({
      schemaVersion: 1,
      tileFormatVersion: 1,
      kind: "roads",
      address: { z: 13, x: 1, y: 1 },
      overtureRelease: "latest",
      generatedAt: "2026-08-17T00:00:00Z",
      features: []
    });
    expect(() => validateSemanticTileBytes(bytes, { kind: "roads", z: 13, x: 1, y: 1 })).toThrow(
      /concrete Overture release/
    );
  });
});
