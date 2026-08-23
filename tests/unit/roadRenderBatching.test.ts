import { describe, expect, it } from "vitest";
import { splitRoadRenderTiles } from "../../src/cesium/SemanticCivilizationSystem";
import type { RoadGraphTile, RoadSegment } from "../../src/world/roads";

function segment(index: number): RoadSegment {
  const connectorId = `connector-${index}`;
  return {
    id: `road-${index}`,
    geometry: Array.from({ length: 5 }, (_, point) => ({
      longitude: -74 + index * 0.00001 + point * 0.000001,
      latitude: 40.7
    })),
    roadClass: "primary",
    sourceIds: [{ dataset: "Overture", recordId: `source-${index}` }],
    connectorRefs: [{ connectorId, at: 0 }],
    widthConfidence: "source"
  };
}

describe("road render batching", () => {
  it("bounds materialization batches without dropping graph identities or connectors", () => {
    const segments = Array.from({ length: 1_800 }, (_, index) => segment(index));
    const tile: RoadGraphTile = {
      segments,
      connectors: segments.map((road, index) => ({
        id: road.connectorRefs[0].connectorId,
        longitude: -74 + index * 0.00001,
        latitude: 40.7
      }))
    };

    const batches = splitRoadRenderTiles(tile, "wr1");
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.every((batch) => batch.segments.length <= 1_024)).toBe(true);
    expect(
      batches.every(
        (batch) => batch.segments.reduce((sum, road) => sum + road.geometry.length, 0) <= 8_000
      )
    ).toBe(true);
    expect(batches.flatMap((batch) => batch.segments.map((road) => road.id))).toEqual(
      segments.map((road) => road.id)
    );
    expect(
      batches.every((batch) =>
        batch.segments.every((road) =>
          road.connectorRefs.every((reference) =>
            batch.connectors.some((connector) => connector.id === reference.connectorId)
          )
        )
      )
    ).toBe(true);
  });

  it("consolidates the measured common semantic-tile payload under the V2 arm", () => {
    const segments = Array.from({ length: 2_981 }, (_, index) => segment(index));
    const tile: RoadGraphTile = {
      segments,
      connectors: segments.map((road, index) => ({
        id: road.connectorRefs[0].connectorId,
        longitude: -74 + index * 0.00001,
        latitude: 40.7
      }))
    };

    const wr1 = splitRoadRenderTiles(tile, "wr1");
    const batched = splitRoadRenderTiles(tile, "batched");
    const persistent = splitRoadRenderTiles(tile, "persistent");
    const incremental = splitRoadRenderTiles(tile, "incremental");
    expect(wr1).toHaveLength(3);
    expect(batched).toHaveLength(2);
    expect(persistent).toEqual(batched);
    expect(incremental).toEqual(batched);
    expect(batched.flatMap((batch) => batch.segments.map((road) => road.id))).toEqual(
      segments.map((road) => road.id)
    );
  });

  it("keeps V2 chunks bounded and deterministic for above-average payloads", () => {
    const segments = Array.from({ length: 6_000 }, (_, index) => segment(index));
    const tile: RoadGraphTile = { segments, connectors: [] };
    const first = splitRoadRenderTiles(tile, "batched");
    const second = splitRoadRenderTiles(tile, "batched");

    expect(first.map((batch) => batch.segments.map((road) => road.id))).toEqual(
      second.map((batch) => batch.segments.map((road) => road.id))
    );
    expect(first.every((batch) => batch.segments.length <= 2_048)).toBe(true);
    expect(
      first.every(
        (batch) => batch.segments.reduce((sum, road) => sum + road.geometry.length, 0) <= 16_000
      )
    ).toBe(true);
  });
});
