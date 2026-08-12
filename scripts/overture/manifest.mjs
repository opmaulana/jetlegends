export const SEMANTIC_SCHEMA_VERSION = 1;
export const TILE_FORMAT_VERSION = 1;

export function createManifest({
  release,
  schemaVersion,
  generatedAt,
  levels,
  format,
  tileIndex,
  optionalEndpoints = {}
}) {
  if (!release || release === "latest") throw new Error("A concrete OVERTURE_RELEASE is required.");
  const extension = format === "json" ? "json" : "jlst";
  return {
    schemaVersion: SEMANTIC_SCHEMA_VERSION,
    tileFormatVersion: TILE_FORMAT_VERSION,
    overtureRelease: release,
    overtureSchemaVersion: schemaVersion,
    generatedAt,
    tileAddressing: "web-mercator-zxy",
    availableLevels: [...levels].sort((a, b) => a - b),
    themes: ["transportation", "buildings"],
    roads: { template: `roads/{z}/{x}/{y}.${extension}`, format },
    buildings: { template: `buildings/{z}/{x}/{y}.${extension}`, format },
    ...optionalEndpoints,
    tileIndex,
    attribution: ["© Overture Maps Foundation"],
    sourceAttribution: {
      OpenStreetMap: ["© OpenStreetMap contributors"],
      Overture: ["© Overture Maps Foundation"]
    },
    featureFlags: {
      roadGraph: true,
      buildingGraph: true,
      buildingParts: true,
      packedBinary: format === "jlst"
    }
  };
}
