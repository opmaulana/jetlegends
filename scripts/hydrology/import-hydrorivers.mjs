#!/usr/bin/env node
/* eslint-env node */
/* global console, process */
import { execFile } from "node:child_process";
import { appendFile, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { promisify } from "node:util";
import * as shapefile from "shapefile";

const execFileAsync = promisify(execFile);
const sourceRoot = resolve(process.env.HYDRORIVERS_SOURCE ?? process.argv[2] ?? "");
const outputRoot = resolve(
  process.env.HYDRO_OUTPUT_ROOT ?? process.argv[3] ?? "public/data/hydrology"
);
const zoom = Number(process.env.HYDRO_TILE_ZOOM ?? 8);
if (!process.env.HYDRORIVERS_SOURCE && !process.argv[2]) {
  throw new Error("Set HYDRORIVERS_SOURCE or pass a source file/directory.");
}

async function filesBelow(path) {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  if (!entries.length) return [path];
  return (
    await Promise.all(
      entries.map((entry) => {
        const child = join(path, entry.name);
        return entry.isDirectory() ? filesBelow(child) : [child];
      })
    )
  ).flat();
}

async function expandedSource(path) {
  if (extname(path).toLowerCase() !== ".zip") return path;
  const temporary = await mkdtemp(join(tmpdir(), "jl-hydrorivers-archive-"));
  await execFileAsync("unzip", ["-q", path, "-d", temporary]);
  return temporary;
}

function featureArray(value) {
  if (value?.type === "FeatureCollection") return value.features ?? [];
  if (value?.type === "Feature") return [value];
  if (Array.isArray(value)) return value;
  if (Array.isArray(value?.features)) return value.features;
  return [];
}

async function* readFeatures(path) {
  const extension = extname(path).toLowerCase();
  if (extension === ".ndjson" || extension === ".geojsonl") {
    for (const line of (await readFile(path, "utf8")).split(/\r?\n/))
      if (line) yield JSON.parse(line);
    return;
  }
  if (extension === ".json" || extension === ".geojson") {
    for (const feature of featureArray(JSON.parse(await readFile(path, "utf8")))) yield feature;
    return;
  }
  if (extension === ".shp") {
    const dbf = join(resolve(path, ".."), `${basename(path, extension)}.dbf`);
    const source = await shapefile.open(path, dbf);
    while (true) {
      const record = await source.read();
      if (record.done) break;
      yield record.value;
    }
  }
}

const discoveredRoot = await expandedSource(sourceRoot);
const extractedArchiveRoot = discoveredRoot === sourceRoot ? undefined : discoveredRoot;
const candidates = (await filesBelow(discoveredRoot)).filter((path) =>
  [".shp", ".json", ".geojson", ".ndjson", ".geojsonl"].includes(extname(path).toLowerCase())
);
if (!candidates.length) throw new Error(`No supported vector source found below ${sourceRoot}.`);
const observedFieldSet = new Set();
for (const candidate of candidates) {
  for await (const feature of readFeatures(candidate)) {
    Object.keys(feature.properties ?? {}).forEach((field) => observedFieldSet.add(field));
    break;
  }
}
const observedFields = [...observedFieldSet].sort();
const pickField = (aliases) => aliases.find((field) => observedFields.includes(field));
const fields = {
  id: pickField(["HYRIV_ID", "hyriv_id", "id", "ID"]),
  downstream: pickField(["NEXT_DOWN", "next_down"]),
  streamOrder: pickField(["ORD_STRA", "ord_stra"]),
  discharge: pickField(["DIS_AV_CMS", "dis_av_cms"]),
  upstreamArea: pickField(["UPLAND_SKM", "upland_skm"]),
  catchmentArea: pickField(["CATCH_SKM", "catch_skm"]),
  basin: pickField(["HYBAS_L12", "hybas_l12", "BASIN_ID", "basin_id"]),
  distanceToOutlet: pickField(["DIST_DN_KM", "dist_dn_km"]),
  distanceToHeadwater: pickField(["DIST_UP_KM", "dist_up_km"]),
  mainRiver: pickField(["MAIN_RIV", "main_riv"]),
  width: pickField(["WIDTH_M", "width_m"])
};
if (!fields.id) {
  throw new Error(
    `Could not identify a stable reach id. Observed fields: ${observedFields.join(", ")}`
  );
}

function tileAt(latitude, longitude) {
  const scale = 2 ** zoom;
  const lat = Math.max(-85.05112878, Math.min(85.05112878, latitude));
  return {
    z: zoom,
    x: Math.max(0, Math.min(scale - 1, Math.floor(((longitude + 180) / 360) * scale))),
    y: Math.max(
      0,
      Math.min(
        scale - 1,
        Math.floor((1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) * 0.5 * scale)
      )
    )
  };
}

function tileKeysForLine(line) {
  const keys = new Set();
  for (let index = 1; index < line.length; index += 1) {
    const [fromLongitude, fromLatitude] = line[index - 1];
    const [toLongitude, toLatitude] = line[index];
    const from = tileAt(fromLatitude, fromLongitude);
    const to = tileAt(toLatitude, toLongitude);
    const steps = Math.max(1, Math.max(Math.abs(to.x - from.x), Math.abs(to.y - from.y)) * 2);
    for (let step = 0; step <= steps; step += 1) {
      const fraction = step / steps;
      const address = tileAt(
        fromLatitude + (toLatitude - fromLatitude) * fraction,
        fromLongitude + (toLongitude - fromLongitude) * fraction
      );
      keys.add(`${address.z}/${address.x}/${address.y}`);
    }
  }
  return keys;
}
const finite = (value) => (Number.isFinite(Number(value)) ? Number(value) : undefined);
const spoolRoot = await mkdtemp(join(tmpdir(), "jl-hydrorivers-spool-"));
const tileKeys = new Set();
const buffers = new Map();
let bufferedRecords = 0;
async function flushBuffers() {
  for (const [key, records] of buffers) {
    const [z, x, y] = key.split("/");
    const directory = join(spoolRoot, z, x);
    await mkdir(directory, { recursive: true });
    await appendFile(join(directory, `${y}.ndjson`), `${records.join("\n")}\n`);
  }
  buffers.clear();
  bufferedRecords = 0;
}
function spool(key, record) {
  const records = buffers.get(key) ?? [];
  records.push(JSON.stringify(record));
  buffers.set(key, records);
  tileKeys.add(key);
  bufferedRecords += 1;
}
let reachCount = 0;
let featureCount = 0;
for (const candidate of candidates)
  for await (const feature of readFeatures(candidate)) {
    if (feature?.geometry?.type !== "LineString" && feature?.geometry?.type !== "MultiLineString")
      continue;
    featureCount += 1;
    const lines =
      feature.geometry.type === "LineString"
        ? [feature.geometry.coordinates]
        : feature.geometry.coordinates;
    for (let part = 0; part < lines.length; part += 1) {
      const line = lines[part].filter(
        (point) => Number.isFinite(point?.[0]) && Number.isFinite(point?.[1])
      );
      if (line.length < 2) continue;
      const rawId = String(feature.properties[fields.id]);
      const rawDownstreamId =
        fields.downstream && feature.properties[fields.downstream] != null
          ? String(feature.properties[fields.downstream])
          : "";
      const hasDownstream =
        rawDownstreamId !== "" && rawDownstreamId !== "0" && rawDownstreamId !== "-1";
      const id = lines.length > 1 ? `${rawId}:${part}` : rawId;
      const first = line[0];
      const last = line.at(-1);
      const fromNodeId = `hydrorivers:${rawId}:from`;
      // HydroRIVERS NEXT_DOWN is also the identity of the next reach's source
      // node. Publishing that same node id in both tiles is what reconnects the
      // graph across tile boundaries without coordinate snapping at runtime.
      const toNodeId = hasDownstream
        ? `hydrorivers:${rawDownstreamId}:from`
        : `hydrorivers:${rawId}:to`;
      const reach = {
        id: `hydrorivers:${id}`,
        fromNodeId,
        toNodeId,
        ...(hasDownstream ? { downstreamReachId: `hydrorivers:${rawDownstreamId}` } : {}),
        coordinates: line.map(([longitude, latitude]) => ({ latitude, longitude })),
        ...(finite(feature.properties[fields.streamOrder]) != null
          ? { streamOrder: finite(feature.properties[fields.streamOrder]) }
          : {}),
        ...(finite(feature.properties[fields.discharge]) != null
          ? { dischargeCubicMetersPerSecond: finite(feature.properties[fields.discharge]) }
          : {}),
        ...(finite(feature.properties[fields.upstreamArea]) != null
          ? { upstreamAreaSquareKilometers: finite(feature.properties[fields.upstreamArea]) }
          : {}),
        ...(finite(feature.properties[fields.catchmentArea]) != null
          ? { catchmentAreaSquareKilometers: finite(feature.properties[fields.catchmentArea]) }
          : {}),
        ...(finite(feature.properties[fields.basin]) != null
          ? { basinId: finite(feature.properties[fields.basin]) }
          : {}),
        ...(finite(feature.properties[fields.distanceToOutlet]) != null
          ? { distanceToOutletKilometers: finite(feature.properties[fields.distanceToOutlet]) }
          : {}),
        ...(finite(feature.properties[fields.distanceToHeadwater]) != null
          ? {
              distanceToHeadwaterKilometers: finite(feature.properties[fields.distanceToHeadwater])
            }
          : {}),
        ...(feature.properties[fields.mainRiver] != null
          ? { mainRiverId: String(feature.properties[fields.mainRiver]) }
          : {}),
        ...(finite(feature.properties[fields.width]) != null
          ? { widthMeters: finite(feature.properties[fields.width]) }
          : {}),
        sourceRecordId: rawId
      };
      const keys = tileKeysForLine(line);
      for (const key of keys)
        spool(key, {
          nodes: [
            { id: fromNodeId, latitude: first[1], longitude: first[0] },
            { id: toNodeId, latitude: last[1], longitude: last[0] }
          ],
          reach
        });
      reachCount += 1;
      if (bufferedRecords >= 20_000) await flushBuffers();
    }
  }
await flushBuffers();
if (!reachCount) throw new Error("The discovered source contains no line features.");

const generatedAt = new Date().toISOString();
for (const key of tileKeys) {
  const [z, x, y] = key.split("/").map(Number);
  const records = (await readFile(join(spoolRoot, String(z), String(x), `${y}.ndjson`), "utf8"))
    .split(/\r?\n/)
    .filter(Boolean)
    .map(JSON.parse);
  const nodes = new Map(records.flatMap((record) => record.nodes).map((node) => [node.id, node]));
  const address = { z, x, y };
  const path = join(outputRoot, "hydroRivers", String(z), String(x));
  await mkdir(path, { recursive: true });
  await writeFile(
    join(path, `${y}.json`),
    `${JSON.stringify({
      schemaVersion: 1,
      tileFormatVersion: 1,
      kind: "hydroRivers",
      address,
      overtureRelease: "external-hydrorivers",
      generatedAt,
      features: [
        {
          address,
          nodes: [...nodes.values()],
          reaches: records.map((record) => record.reach),
          source: "HydroRIVERS",
          generatedAt
        }
      ]
    })}\n`
  );
}
await mkdir(outputRoot, { recursive: true });
await writeFile(
  join(outputRoot, "hydrorivers-import-report.json"),
  `${JSON.stringify(
    {
      sourceRoot,
      sourceFiles: candidates,
      generatedAt,
      observedFields,
      resolvedFields: fields,
      featureCount,
      reachCount,
      tileCount: tileKeys.size,
      tileZoom: zoom,
      attribution: "HydroRIVERS / HydroSHEDS"
    },
    null,
    2
  )}\n`
);
console.log(
  JSON.stringify({
    outputRoot,
    reachCount,
    tileCount: tileKeys.size,
    observedFields,
    resolvedFields: fields
  })
);
await rm(spoolRoot, { recursive: true, force: true });
if (extractedArchiveRoot) await rm(extractedArchiveRoot, { recursive: true, force: true });
