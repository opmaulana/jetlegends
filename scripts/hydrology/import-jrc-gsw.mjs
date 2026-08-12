#!/usr/bin/env node
/* eslint-env node */
/* global console, process */
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";

const sourceRoot = resolve(process.env.JRC_GSW_ROOT ?? process.argv[2] ?? "");
const outputRoot = resolve(process.env.HYDRO_OUTPUT_ROOT ?? process.argv[3] ?? "public/data/hydrology");
const zoom = Number(process.env.JRC_TILE_ZOOM ?? 10);
if (!process.env.JRC_GSW_ROOT && !process.argv[2]) {
  throw new Error("Set JRC_GSW_ROOT or pass a source file/directory.");
}

async function filesBelow(path) {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  if (!entries.length) return [path];
  return (await Promise.all(entries.map((entry) => {
    const child = join(path, entry.name);
    return entry.isDirectory() ? filesBelow(child) : [child];
  }))).flat();
}

const allFiles = await filesBelow(sourceRoot);
const rasterFiles = allFiles.filter((path) => [".tif", ".tiff"].includes(extname(path).toLowerCase()));
const sampleFiles = allFiles.filter((path) => [".json", ".geojson", ".ndjson"].includes(extname(path).toLowerCase()));
if (rasterFiles.length && !sampleFiles.length) {
  throw new Error(
    `Discovered ${rasterFiles.length} JRC GeoTIFF file(s). This repository intentionally does not ` +
    `bundle a browser/runtime GeoTIFF decoder. Export occurrence/seasonality samples to JSON with ` +
    `GDAL in the data pipeline, then rerun this importer. No water data was fabricated.`
  );
}
if (!sampleFiles.length) throw new Error(`No JSON sample export found below ${sourceRoot}.`);

const records = [];
for (const path of sampleFiles) {
  const text = await readFile(path, "utf8");
  const parsed = extname(path).toLowerCase() === ".ndjson"
    ? text.split(/\r?\n/).filter(Boolean).map(JSON.parse)
    : JSON.parse(text);
  const values = parsed?.type === "FeatureCollection" ? parsed.features : Array.isArray(parsed) ? parsed : parsed.samples ?? [];
  for (const value of values) {
    const coordinates = value.geometry?.type === "Point" ? value.geometry.coordinates : undefined;
    const properties = value.properties ?? value;
    const longitude = Number(coordinates?.[0] ?? properties.longitude);
    const latitude = Number(coordinates?.[1] ?? properties.latitude);
    const occurrence = Number(properties.occurrence);
    const seasonality = Number(properties.seasonality ?? 0);
    if (![longitude, latitude, occurrence, seasonality].every(Number.isFinite)) continue;
    records.push({ longitude, latitude, occurrence, seasonality });
  }
}
if (!records.length) throw new Error("JRC export has no valid longitude/latitude/occurrence/seasonality samples.");

function tileAt(latitude, longitude) {
  const scale = 2 ** zoom;
  const lat = Math.max(-85.05112878, Math.min(85.05112878, latitude));
  return {
    z: zoom,
    x: Math.max(0, Math.min(scale - 1, Math.floor(((longitude + 180) / 360) * scale))),
    y: Math.max(0, Math.min(scale - 1, Math.floor((1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) * 0.5 * scale)))
  };
}
const tiles = new Map();
for (const record of records) {
  const address = tileAt(record.latitude, record.longitude);
  const key = `${address.z}/${address.x}/${address.y}`;
  const tile = tiles.get(key) ?? { address, samples: [] };
  tile.samples.push(record);
  tiles.set(key, tile);
}
const generatedAt = new Date().toISOString();
for (const tile of tiles.values()) {
  const path = join(outputRoot, "surfaceWater", String(tile.address.z), String(tile.address.x));
  await mkdir(path, { recursive: true });
  await writeFile(join(path, `${tile.address.y}.json`), `${JSON.stringify({
    schemaVersion: 1,
    tileFormatVersion: 1,
    kind: "surfaceWater",
    address: tile.address,
    overtureRelease: "external-jrc-gsw-1.4",
    generatedAt,
    features: tile.samples
  })}\n`);
}
await mkdir(outputRoot, { recursive: true });
await writeFile(join(outputRoot, "jrc-gsw-import-report.json"), `${JSON.stringify({
  sourceRoot,
  sourceFiles: sampleFiles,
  discoveredGeoTiffs: rasterFiles,
  generatedAt,
  sampleCount: records.length,
  tileCount: tiles.size,
  tileZoom: zoom,
  expectedBands: ["occurrence", "seasonality"],
  attribution: "Source: EC JRC/Google"
}, null, 2)}\n`);
console.log(JSON.stringify({ outputRoot, sampleCount: records.length, tileCount: tiles.size }));
