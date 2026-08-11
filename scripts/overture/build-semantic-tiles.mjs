#!/usr/bin/env node
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import process from "node:process";
import { createManifest } from "./manifest.mjs";
import {
  normalizeBuilding,
  normalizePart,
  normalizeRoad,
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
const schemaVersion = option("overture-schema", process.env.OVERTURE_SCHEMA_VERSION ?? "2026-06");
const level = Number(option("level", "10"));
const maximumLevel = Number(option("maximum-level", String(level + 4)));
const maximumFeaturesPerTile = Number(option("maximum-features", "20000"));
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

const input = JSON.parse(await readFile(resolve(inputPath), "utf8"));
const report = { skippedRoads: 0, skippedBuildings: 0, skippedParts: 0 };
const normalized = {
  roads: (input.roads ?? []).map((record) => normalizeRoad(record, report)).filter(Boolean),
  connectors: (input.connectors ?? [])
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
const generatedAt = new Date().toISOString();
await mkdir(outputDir, { recursive: true });
const tiles = await writeSemanticTiles({
  normalized,
  outputDir,
  release,
  generatedAt,
  level,
  maximumLevel,
  maximumFeaturesPerTile,
  format
});
const manifest = createManifest({
  release,
  schemaVersion,
  generatedAt,
  levels: tiles.availableLevels,
  format
});
await writeFile(resolve(outputDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
await writeFile(
  resolve(outputDir, "validation-report.json"),
  `${JSON.stringify(
    {
      release,
      generatedAt,
      input: {
        roads: input.roads?.length ?? 0,
        connectors: input.connectors?.length ?? 0,
        buildings: input.buildings?.length ?? 0,
        parts: input.parts?.length ?? 0
      },
      normalized: {
        roads: normalized.roads.length,
        connectors: normalized.connectors.length,
        buildings: normalized.buildings.length,
        parts: normalized.parts.length
      },
      skipped: report,
      tiles
    },
    null,
    2
  )}\n`
);
globalThis.console.log(JSON.stringify({ outputDir, release, format, ...tiles, ...report }));
