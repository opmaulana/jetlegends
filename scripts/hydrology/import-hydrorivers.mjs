#!/usr/bin/env node
/* eslint-env node */
/* global console, process */
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const sourceRoot = resolve(process.env.HYDRORIVERS_SOURCE ?? process.argv[2] ?? "");
const outputRoot = resolve(process.env.HYDRO_OUTPUT_ROOT ?? process.argv[3] ?? "public/data/hydrology");
const zoom = Number(process.env.HYDRO_TILE_ZOOM ?? 8);
if (!process.env.HYDRORIVERS_SOURCE && !process.argv[2]) {
  throw new Error("Set HYDRORIVERS_SOURCE or pass a source file/directory.");
}

async function filesBelow(path) {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  if (!entries.length) return [path];
  return (await Promise.all(entries.map((entry) => {
    const child = join(path, entry.name);
    return entry.isDirectory() ? filesBelow(child) : [child];
  }))).flat();
}

function featureArray(value) {
  if (value?.type === "FeatureCollection") return value.features ?? [];
  if (value?.type === "Feature") return [value];
  if (Array.isArray(value)) return value;
  if (Array.isArray(value?.features)) return value.features;
  return [];
}

async function readFeatures(path) {
  const extension = extname(path).toLowerCase();
  if (extension === ".ndjson" || extension === ".geojsonl") {
    return (await readFile(path, "utf8")).split(/\r?\n/).filter(Boolean).map(JSON.parse);
  }
  if (extension === ".json" || extension === ".geojson") {
    return featureArray(JSON.parse(await readFile(path, "utf8")));
  }
  if (extension === ".shp") {
    const temporary = await mkdtemp(join(tmpdir(), "jl-hydrorivers-"));
    const converted = join(temporary, `${basename(path, extension)}.geojson`);
    try {
      await execFileAsync("ogr2ogr", ["-f", "GeoJSON", converted, path]);
    } catch (error) {
      throw new Error(
        `Discovered HydroRIVERS shapefile ${path}, but ogr2ogr is unavailable or failed. ` +
        `Install GDAL or export that source to GeoJSON. ${String(error)}`
      );
    }
    return featureArray(JSON.parse(await readFile(converted, "utf8")));
  }
  return [];
}

const candidates = (await filesBelow(sourceRoot)).filter((path) =>
  [".shp", ".json", ".geojson", ".ndjson", ".geojsonl"].includes(extname(path).toLowerCase())
);
if (!candidates.length) throw new Error(`No supported vector source found below ${sourceRoot}.`);
const features = (await Promise.all(candidates.map(readFeatures))).flat().filter((feature) =>
  feature?.geometry?.type === "LineString" || feature?.geometry?.type === "MultiLineString"
);
if (!features.length) throw new Error("The discovered source contains no line features.");

const observedFields = [...new Set(features.flatMap((feature) => Object.keys(feature.properties ?? {})))].sort();
const pickField = (aliases) => aliases.find((field) => observedFields.includes(field));
const fields = {
  id: pickField(["HYRIV_ID", "hyriv_id", "id", "ID"]),
  downstream: pickField(["NEXT_DOWN", "next_down"]),
  streamOrder: pickField(["ORD_STRA", "ord_stra"]),
  discharge: pickField(["DIS_AV_CMS", "dis_av_cms"]),
  upstreamArea: pickField(["UPLAND_SKM", "upland_skm"]),
  width: pickField(["WIDTH_M", "width_m"])
};
if (!fields.id) {
  throw new Error(`Could not identify a stable reach id. Observed fields: ${observedFields.join(", ")}`);
}

function tileAt(latitude, longitude) {
  const scale = 2 ** zoom;
  const lat = Math.max(-85.05112878, Math.min(85.05112878, latitude));
  return {
    z: zoom,
    x: Math.max(0, Math.min(scale - 1, Math.floor(((longitude + 180) / 360) * scale))),
    y: Math.max(0, Math.min(scale - 1, Math.floor((1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) * 0.5 * scale)))
  };
}
const finite = (value) => Number.isFinite(Number(value)) ? Number(value) : undefined;
const tiles = new Map();
let reachCount = 0;
for (const feature of features) {
  const lines = feature.geometry.type === "LineString" ? [feature.geometry.coordinates] : feature.geometry.coordinates;
  for (let part = 0; part < lines.length; part += 1) {
    const line = lines[part].filter((point) => Number.isFinite(point?.[0]) && Number.isFinite(point?.[1]));
    if (line.length < 2) continue;
    const rawId = String(feature.properties[fields.id]);
    const rawDownstreamId = fields.downstream && feature.properties[fields.downstream] != null
      ? String(feature.properties[fields.downstream])
      : "";
    const hasDownstream = rawDownstreamId !== "" && rawDownstreamId !== "0" && rawDownstreamId !== "-1";
    const id = lines.length > 1 ? `${rawId}:${part}` : rawId;
    const first = line[0];
    const last = line.at(-1);
    const midpoint = line[Math.floor(line.length / 2)];
    const address = tileAt(midpoint[1], midpoint[0]);
    const key = `${address.z}/${address.x}/${address.y}`;
    const tile = tiles.get(key) ?? { address, nodes: new Map(), reaches: [] };
    const fromNodeId = `hydrorivers:${rawId}:from`;
    // HydroRIVERS NEXT_DOWN is also the identity of the next reach's source
    // node. Publishing that same node id in both tiles is what reconnects the
    // graph across tile boundaries without coordinate snapping at runtime.
    const toNodeId = hasDownstream
      ? `hydrorivers:${rawDownstreamId}:from`
      : `hydrorivers:${rawId}:to`;
    tile.nodes.set(fromNodeId, { id: fromNodeId, latitude: first[1], longitude: first[0] });
    tile.nodes.set(toNodeId, { id: toNodeId, latitude: last[1], longitude: last[0] });
    tile.reaches.push({
      id: `hydrorivers:${id}`,
      fromNodeId,
      toNodeId,
      ...(hasDownstream
        ? { downstreamReachId: `hydrorivers:${rawDownstreamId}` }
        : {}),
      coordinates: line.map(([longitude, latitude]) => ({ latitude, longitude })),
      ...(finite(feature.properties[fields.streamOrder]) != null ? { streamOrder: finite(feature.properties[fields.streamOrder]) } : {}),
      ...(finite(feature.properties[fields.discharge]) != null ? { dischargeCubicMetersPerSecond: finite(feature.properties[fields.discharge]) } : {}),
      ...(finite(feature.properties[fields.upstreamArea]) != null ? { upstreamAreaSquareKilometers: finite(feature.properties[fields.upstreamArea]) } : {}),
      ...(finite(feature.properties[fields.width]) != null ? { widthMeters: finite(feature.properties[fields.width]) } : {}),
      sourceRecordId: rawId
    });
    tiles.set(key, tile);
    reachCount += 1;
  }
}

const generatedAt = new Date().toISOString();
for (const tile of tiles.values()) {
  const path = join(outputRoot, "hydroRivers", String(tile.address.z), String(tile.address.x));
  await mkdir(path, { recursive: true });
  await writeFile(join(path, `${tile.address.y}.json`), `${JSON.stringify({
    schemaVersion: 1,
    tileFormatVersion: 1,
    kind: "hydroRivers",
    address: tile.address,
    overtureRelease: "external-hydrorivers",
    generatedAt,
    features: [{
      address: tile.address,
      nodes: [...tile.nodes.values()],
      reaches: tile.reaches,
      source: "HydroRIVERS",
      generatedAt
    }]
  })}\n`);
}
await mkdir(outputRoot, { recursive: true });
await writeFile(join(outputRoot, "hydrorivers-import-report.json"), `${JSON.stringify({
  sourceRoot,
  sourceFiles: candidates,
  generatedAt,
  observedFields,
  resolvedFields: fields,
  featureCount: features.length,
  reachCount,
  tileCount: tiles.size,
  tileZoom: zoom,
  attribution: "HydroRIVERS / HydroSHEDS"
}, null, 2)}\n`);
console.log(JSON.stringify({ outputRoot, reachCount, tileCount: tiles.size, observedFields, resolvedFields: fields }));
