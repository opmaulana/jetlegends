#!/usr/bin/env node
import { createHash } from "node:crypto";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import process from "node:process";

import { decodeSemanticTile } from "./jlst.mjs";
import { urbanPolygons } from "../../src/world/urban/UrbanMorphology.mjs";

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, nested]) => [key, canonical(nested)])
    );
  }
  return value;
}

function quantile(sorted, percentile) {
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * percentile) - 1));
  return sorted[index];
}

function increment(map, key) {
  const normalized = String(key || "unknown");
  map.set(normalized, (map.get(normalized) ?? 0) + 1);
}

function topEntries(map, limit = 20) {
  return [...map.entries()]
    .sort(
      ([leftName, leftCount], [rightName, rightCount]) =>
        rightCount - leftCount || leftName.localeCompare(rightName)
    )
    .slice(0, limit)
    .map(([name, count]) => ({ name, count }));
}

async function filesBelow(root) {
  const output = [];
  const visit = async (directory) => {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile() && entry.name.endsWith(".jlst")) output.push(path);
    }
  };
  await visit(root);
  return output;
}

function buildingDirectory(manifestPath, manifest, override) {
  if (override) return resolve(override);
  const template = manifest?.buildings?.template;
  if (typeof template !== "string" || /^https?:/i.test(template)) return undefined;
  const prefix = template.split("{")[0].replace(/^\//, "").replace(/\/$/, "");
  return resolve(dirname(manifestPath), prefix || "buildings");
}

function flattenBuildingEnvelope(envelope) {
  const buildings = [];
  const looseParts = [];
  for (const feature of envelope.features ?? []) {
    if (Array.isArray(feature?.buildings)) {
      buildings.push(...feature.buildings);
      if (Array.isArray(feature.parts)) looseParts.push(...feature.parts);
    } else buildings.push(feature);
  }
  return { buildings, looseParts };
}

function buildingParts(building) {
  return Array.isArray(building?.parts) ? building.parts : [];
}

function height(building) {
  return building?.heightMeters ?? building?.height;
}

function floors(building) {
  return building?.numFloors ?? building?.num_floors;
}

function buildingClass(building) {
  return building?.buildingClass ?? building?.class ?? building?.rawClass;
}

function roofShape(building) {
  return building?.roof?.shape ?? building?.roofShape ?? building?.roof_shape;
}

function facadeMaterial(building) {
  return building?.facadeMaterial ?? building?.facade_material;
}

function sources(building) {
  return building?.sources ?? building?.source ?? [];
}

function percent(count, total) {
  return total === 0 ? null : Number(((count * 100) / total).toFixed(4));
}

export async function auditUrbanManifest(manifestInput, options = {}) {
  const manifestPath = resolve(manifestInput);
  let manifest;
  try {
    manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch (error) {
    return {
      status: "UNAVAILABLE",
      manifest: manifestPath,
      reason: error instanceof Error ? error.message : String(error)
    };
  }
  const directory = buildingDirectory(manifestPath, manifest, options.buildingsDir);
  if (
    !directory ||
    !(await stat(directory)
      .then((entry) => entry.isDirectory())
      .catch(() => false))
  ) {
    return {
      status: "UNAVAILABLE",
      manifest: manifestPath,
      overtureRelease: manifest.overtureRelease ?? null,
      reason: "Local building tile directory is unavailable."
    };
  }
  const files = await filesBelow(directory);
  const uniqueIds = new Set();
  const authoritativeIds = new Set();
  const duplicateAuthoritativeIds = new Set();
  const vertexCounts = [];
  const classCounts = new Map();
  const sourceCounts = new Map();
  const morphologyCounts = new Map();
  const archetypeCounts = new Map();
  let bytes = 0;
  let featureCopies = 0;
  let authoritative = 0;
  let coverage = 0;
  let names = 0;
  let heights = 0;
  let floorCounts = 0;
  let classes = 0;
  let roofs = 0;
  let facades = 0;
  let parentsWithParts = 0;
  let parts = 0;
  let orphanParts = 0;
  let polygons = 0;
  let multipolygons = 0;
  let holes = 0;
  let urbanDescriptors = 0;
  let landmarks = 0;

  for (const file of files) {
    const data = await readFile(file);
    bytes += data.byteLength;
    const envelope = decodeSemanticTile(data, "buildings");
    const payload = flattenBuildingEnvelope(envelope);
    const buildingIdsInEnvelope = new Set(
      payload.buildings.map((building) => String(building?.id ?? "")).filter(Boolean)
    );
    const nestedPartIds = new Set();
    for (const building of payload.buildings) {
      if (!building?.id) continue;
      featureCopies += 1;
      uniqueIds.add(String(building.id));
      if (building.authoritative === false) coverage += 1;
      else {
        authoritative += 1;
        if (authoritativeIds.has(String(building.id)))
          duplicateAuthoritativeIds.add(String(building.id));
        authoritativeIds.add(String(building.id));
      }
      if (building.name ?? building.names?.primary) names += 1;
      if (Number.isFinite(height(building))) heights += 1;
      if (Number.isFinite(floors(building))) floorCounts += 1;
      if (buildingClass(building)) classes += 1;
      if (roofShape(building)) roofs += 1;
      if (facadeMaterial(building)) facades += 1;
      increment(classCounts, buildingClass(building));
      for (const source of sources(building)) increment(sourceCounts, source?.dataset);
      const nestedParts = buildingParts(building);
      if (nestedParts.length > 0) parentsWithParts += 1;
      parts += nestedParts.length;
      for (const part of nestedParts) nestedPartIds.add(String(part?.id ?? ""));
      const footprintPolygons = urbanPolygons(building);
      if (footprintPolygons.length > 1) multipolygons += 1;
      else if (footprintPolygons.length === 1) polygons += 1;
      holes += footprintPolygons.reduce((sum, polygon) => sum + polygon.holes.length, 0);
      vertexCounts.push(
        footprintPolygons.reduce(
          (sum, polygon) =>
            sum +
            polygon.outer.length +
            polygon.holes.reduce((holeSum, ring) => holeSum + ring.length, 0),
          0
        )
      );
      if (building.urban?.descriptorVersion === 1) {
        urbanDescriptors += 1;
        increment(morphologyCounts, building.urban.morphology);
        increment(archetypeCounts, building.urban.archetype);
        if (building.urban.landmark) landmarks += 1;
      }
    }
    const looseParents = new Set();
    for (const part of payload.looseParts) {
      if (nestedPartIds.has(String(part?.id ?? ""))) continue;
      parts += 1;
      const parentId = String(part?.buildingId ?? part?.building_id ?? "");
      if (parentId && buildingIdsInEnvelope.has(parentId)) looseParents.add(parentId);
      else orphanParts += 1;
    }
    parentsWithParts += looseParents.size;
  }
  vertexCounts.sort((left, right) => left - right);
  const report = {
    status: "OK",
    manifest: manifestPath,
    overtureRelease: manifest.overtureRelease ?? null,
    coverageMode: manifest.coverageMode ?? "indexed-static",
    tileFormatVersion: manifest.tileFormatVersion ?? null,
    buildingTiles: files.length,
    bytes,
    featureCopies,
    uniqueIds: uniqueIds.size,
    authoritative,
    coverage,
    duplicateAuthoritativeIds: duplicateAuthoritativeIds.size,
    metadata: {
      names: { count: names, percent: percent(names, featureCopies) },
      heights: { count: heights, percent: percent(heights, featureCopies) },
      floors: { count: floorCounts, percent: percent(floorCounts, featureCopies) },
      classes: { count: classes, percent: percent(classes, featureCopies) },
      roofs: { count: roofs, percent: percent(roofs, featureCopies) },
      facadeMaterials: { count: facades, percent: percent(facades, featureCopies) }
    },
    parts: { parents: parentsWithParts, count: parts, orphan: orphanParts },
    geometry: {
      polygons,
      multipolygons,
      holes,
      vertices: {
        p50: quantile(vertexCounts, 0.5),
        p95: quantile(vertexCounts, 0.95),
        p99: quantile(vertexCounts, 0.99),
        max: vertexCounts.at(-1) ?? null
      }
    },
    compiledUrban: {
      descriptors: urbanDescriptors,
      landmarks,
      morphologies: topEntries(morphologyCounts),
      archetypes: topEntries(archetypeCounts)
    },
    topClasses: topEntries(classCounts),
    topSources: topEntries(sourceCounts)
  };
  // The filesystem location is operational context, not world data. Omitting it
  // makes the report digest stable across worktrees and CI hosts.
  const digestPayload = { ...report };
  delete digestPayload.manifest;
  const digest = createHash("sha256")
    .update(JSON.stringify(canonical(digestPayload)))
    .digest("hex");
  return { ...report, digest };
}

function valuesFor(name) {
  const values = [];
  for (let index = 2; index < process.argv.length; index += 1) {
    const argument = process.argv[index];
    if (argument === `--${name}` && process.argv[index + 1]) values.push(process.argv[++index]);
    else if (argument.startsWith(`--${name}=`)) values.push(argument.slice(name.length + 3));
  }
  return values;
}

async function main() {
  const manifests = valuesFor("manifest");
  if (manifests.length === 0) {
    throw new Error("At least one --manifest=<path> is required.");
  }
  const buildingsDir = valuesFor("buildings-dir")[0];
  const reports = [];
  for (const manifest of manifests)
    reports.push(await auditUrbanManifest(manifest, { buildingsDir }));
  const output = JSON.stringify(
    canonical({ reports }),
    null,
    process.argv.includes("--pretty") ? 2 : 0
  );
  const outputPath = valuesFor("output")[0];
  if (outputPath) await writeFile(resolve(outputPath), `${output}\n`, "utf8");
  else process.stdout.write(`${output}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    process.stderr.write(
      `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`
    );
    process.exitCode = 1;
  });
}
