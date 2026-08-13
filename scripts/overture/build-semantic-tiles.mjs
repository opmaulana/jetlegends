#!/usr/bin/env node
import { readFile, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import process from "node:process";
import { createManifest } from "./manifest.mjs";
import {
  normalizeBuilding,
  normalizePart,
  normalizeRoad,
  normalizeSemanticEvidence,
  writeEvidenceTiles,
  writeSemanticTiles
} from "./semantic-lib.mjs";

function option(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0) return process.argv[index + 1];
  return (
    process.argv.find((argument) => argument.startsWith(`--${name}=`))?.slice(name.length + 3) ??
    fallback
  );
}

const inputPath = option("input");
const outputDir = resolve(option("output", "public/data/semantic"));
const release = option("release", process.env.OVERTURE_RELEASE);
const schemaVersion = option("overture-schema", process.env.OVERTURE_SCHEMA_VERSION ?? "v1.17.0");
const level = Number(option("level", "10"));
const maximumLevel = Number(option("maximum-level", String(level + 4)));
const maximumFeaturesPerTile = Number(option("maximum-features", "20000"));
const maximumCoordinatesPerTile = Number(option("maximum-coordinates", "120000"));
const maximumTrianglesPerTile = Number(option("maximum-triangles", "180000"));
const format = option("format", "jlst");
if (!inputPath) throw new Error("--input normalized-extract.json is required.");
if (!release || release === "latest")
  throw new Error("--release or OVERTURE_RELEASE must name a concrete release.");
if (!Number.isInteger(level) || level < 0 || level > 16)
  throw new Error("--level must be an integer from 0 to 16.");
if (!Number.isInteger(maximumLevel) || maximumLevel < level || maximumLevel > 18)
  throw new Error("--maximum-level must be an integer from the base level through 18.");
if (!Number.isInteger(maximumFeaturesPerTile) || maximumFeaturesPerTile < 1)
  throw new Error("--maximum-features must be a positive integer.");
if (format !== "json" && format !== "jlst") throw new Error("--format must be json or jlst.");

const inputPaths = inputPath.split(",").map((path) => resolve(path));
const inputDocuments = await Promise.all(
  inputPaths.map(async (path) => JSON.parse(await readFile(path, "utf8")))
);
const input = Object.fromEntries(
  [
    "roads",
    "connectors",
    "buildings",
    "parts",
    "water",
    "infrastructure",
    "places",
    "landUse",
    "landCover"
  ].map((kind) => [kind, inputDocuments.flatMap((document) => document[kind] ?? [])])
);
const extractionMetadataDocuments = (
  await Promise.all(
    inputPaths.map((path) =>
      readFile(`${path}.metadata.json`, "utf8")
        .then(JSON.parse)
        .catch(() => undefined)
    )
  )
).filter(Boolean);
const extractionMetadata = extractionMetadataDocuments.length
  ? {
      ...extractionMetadataDocuments[0],
      extractionSeconds: extractionMetadataDocuments.reduce(
        (seconds, metadata) => seconds + (metadata.extractionSeconds ?? 0),
        0
      ),
      sources: extractionMetadataDocuments
    }
  : undefined;
function pointAlongLine(coordinates, fraction) {
  if (!Array.isArray(coordinates) || coordinates.length < 2 || !Number.isFinite(fraction)) return;
  if (fraction <= 0) return coordinates[0];
  if (fraction >= 1) return coordinates.at(-1);
  const lengths = coordinates.slice(1).map((point, index) => {
    const previous = coordinates[index];
    return Math.hypot(point[0] - previous[0], point[1] - previous[1]);
  });
  const total = lengths.reduce((sum, length) => sum + length, 0);
  let distance = total * fraction;
  for (let index = 0; index < lengths.length; index += 1) {
    if (distance <= lengths[index]) {
      const start = coordinates[index];
      const end = coordinates[index + 1];
      const mix = distance / Math.max(Number.EPSILON, lengths[index]);
      return [start[0] + (end[0] - start[0]) * mix, start[1] + (end[1] - start[1]) * mix];
    }
    distance -= lengths[index];
  }
  return coordinates.at(-1);
}
const completedConnectors = [...(input.connectors ?? [])];
const connectorIds = new Set(completedConnectors.map((connector) => String(connector.id)));
let derivedConnectors = 0;
for (const road of input.roads ?? []) {
  for (const reference of road.connectors ?? []) {
    const id = String(reference.connector_id ?? "");
    if (!id || connectorIds.has(id)) continue;
    const position = pointAlongLine(road.geometry, reference.at);
    if (!position) continue;
    completedConnectors.push({ id, longitude: position[0], latitude: position[1] });
    connectorIds.add(id);
    derivedConnectors += 1;
  }
}
const report = { skippedRoads: 0, skippedBuildings: 0, skippedParts: 0, skippedEvidence: 0 };
const optionalKinds = ["water", "infrastructure", "places", "landUse", "landCover"];
const normalized = {
  roads: (input.roads ?? []).map((record) => normalizeRoad(record, report)).filter(Boolean),
  connectors: completedConnectors
    .filter(
      (record) => record.id && Number.isFinite(record.longitude) && Number.isFinite(record.latitude)
    )
    .map((record) => ({
      id: String(record.id),
      longitude: record.longitude,
      latitude: record.latitude
    })),
  buildings: (input.buildings ?? [])
    .map((record) => normalizeBuilding(record, report))
    .filter(Boolean),
  parts: (input.parts ?? []).map((record) => normalizePart(record, report)).filter(Boolean)
};
const evidence = Object.fromEntries(
  optionalKinds.map((kind) => [
    kind,
    (input[kind] ?? [])
      .map((record) => normalizeSemanticEvidence(record, kind, report))
      .filter(Boolean)
  ])
);
const generatedAt = new Date().toISOString();
await mkdir(outputDir, { recursive: true });
// A regional rebuild is authoritative. Leaving children from an older split
// beside a new parent manifest makes the directory lie about its available
// levels and can render duplicate geometry when operators switch manifests.
await Promise.all(
  ["roads", "buildings", ...optionalKinds].map((kind) =>
    rm(resolve(outputDir, kind), { recursive: true, force: true })
  )
);
const tiles = await writeSemanticTiles({
  normalized,
  outputDir,
  release,
  generatedAt,
  level,
  maximumLevel,
  maximumFeaturesPerTile,
  maximumCoordinatesPerTile,
  maximumTrianglesPerTile,
  format
});
const evidenceTiles = await writeEvidenceTiles({
  evidence,
  outputDir,
  release,
  generatedAt,
  level,
  maximumLevel,
  maximumFeaturesPerTile,
  format,
  coverageBbox: extractionMetadata?.bbox
});
async function directoryBytes(path) {
  let bytes = 0;
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const child = resolve(path, entry.name);
    bytes += entry.isDirectory() ? await directoryBytes(child) : (await stat(child)).size;
  }
  return bytes;
}
const semanticBytes =
  (await directoryBytes(resolve(outputDir, "roads"))) +
  (await directoryBytes(resolve(outputDir, "buildings")));
const osmSourced = normalized.buildings.filter((building) =>
  building.sources.some((source) => /openstreetmap|\bosm\b/i.test(source.dataset))
).length;
const buildingsWithParts = new Set(normalized.parts.map((part) => part.buildingId)).size;
const manifest = createManifest({
  release,
  schemaVersion,
  generatedAt,
  levels: [
    ...new Set([
      ...tiles.availableLevels,
      ...Object.values(evidenceTiles).flatMap((entries) => entries.map((entry) => entry.address.z))
    ])
  ].sort((left, right) => left - right),
  format,
  tileIndex: {
    roads: tiles.complexity.roads.map((tile) => tile.address),
    buildings: tiles.complexity.buildings.map((tile) => tile.address),
    ...Object.fromEntries(
      Object.entries(evidenceTiles).map(([kind, entries]) => [
        kind,
        entries.map((entry) => entry.address)
      ])
    )
  },
  // External Phase-4 importers can be published beside this pack. Endpoints
  // are opt-in so the manifest never advertises absent worldwide data.
  optionalEndpoints: {
    ...Object.fromEntries(
      Object.entries(evidenceTiles)
        .filter(([, entries]) => entries.length > 0)
        .map(([kind]) => [
          kind,
          { template: `${kind}/{z}/{x}/{y}.${format === "json" ? "json" : "jlst"}`, format }
        ])
    ),
    ...(extractionMetadata?.optionalEndpoints ?? {})
  }
});
await writeFile(resolve(outputDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
await writeFile(
  resolve(outputDir, "validation-report.json"),
  `${JSON.stringify(
    {
      release,
      overtureSchema: schemaVersion,
      generatedAt,
      bbox: extractionMetadata?.bbox,
      extractionSeconds: extractionMetadata?.extractionSeconds,
      input: {
        roads: input.roads?.length ?? 0,
        connectors: input.connectors?.length ?? 0,
        buildings: input.buildings?.length ?? 0,
        parts: input.parts?.length ?? 0,
        water: input.water?.length ?? 0,
        infrastructure: input.infrastructure?.length ?? 0,
        places: input.places?.length ?? 0,
        landUse: input.landUse?.length ?? 0,
        landCover: input.landCover?.length ?? 0
      },
      normalized: {
        roads: normalized.roads.length,
        connectors: normalized.connectors.length,
        buildings: normalized.buildings.length,
        parts: normalized.parts.length,
        ...Object.fromEntries(
          Object.entries(evidence).map(([kind, records]) => [kind, records.length])
        )
      },
      semantics: {
        roadsWithWidth: normalized.roads.filter((road) => road.widthRules?.length).length,
        roadsWithSurface: normalized.roads.filter((road) => road.surfaceRules?.length).length,
        roadsWithSpeed: normalized.roads.filter((road) => road.speedRules?.length).length,
        roadsWithAccess: normalized.roads.filter((road) => road.accessRules?.length).length,
        roadsWithFlags: normalized.roads.filter((road) => road.flagRules?.length).length,
        roadsWithLevels: normalized.roads.filter((road) => road.levelRules?.length).length,
        derivedConnectors,
        buildingsWithHeight: normalized.buildings.filter(
          (building) => building.heightMeters != null
        ).length,
        buildingsWithFloors: normalized.buildings.filter((building) => building.numFloors != null)
          .length,
        buildingsWithRoof: normalized.buildings.filter((building) => building.roof != null).length,
        buildingsWithNeitherHeightNorFloors: normalized.buildings.filter(
          (building) => building.heightMeters == null && building.numFloors == null
        ).length,
        buildingsWithParts,
        osmSourcedBuildings: osmSourced,
        nonOsmSourcedBuildings: normalized.buildings.length - osmSourced,
        buildingsWithProvenance: normalized.buildings.filter(
          (building) => building.sources.length > 0
        ).length
      },
      skipped: report,
      tiles: { ...tiles, evidence: evidenceTiles, semanticBytes }
    },
    null,
    2
  )}\n`
);
globalThis.console.log(
  JSON.stringify({ outputDir, release, format, ...tiles, evidenceTiles, ...report })
);
