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

    const batches = splitRoadRenderTiles(tile);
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
});
