#!/usr/bin/env node
/* eslint-env node */
/* global console, process */
import { execFile } from "node:child_process";
import { appendFile, mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { promisify } from "node:util";
import * as shapefile from "shapefile";

const execFileAsync = promisify(execFile);
const sourceRoot = resolve(process.env.HYDROLAKES_SOURCE ?? process.argv[2] ?? "");
const outputRoot = resolve(
  process.env.HYDRO_OUTPUT_ROOT ?? process.argv[3] ?? "public/data/hydrology"
);
const zoom = Number(process.env.HYDRO_TILE_ZOOM ?? 8);
const release = process.env.HYDRO_RELEASE ?? "external-hydro-v1";
const importStartedAt = Date.now();
const bounds = parseBounds(process.env.HYDRO_BOUNDS);
if (!process.env.HYDROLAKES_SOURCE && !process.argv[2]) {
  throw new Error("Set HYDROLAKES_SOURCE or pass a source ZIP/file/directory.");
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
  const temporary = await mkdtemp(join(tmpdir(), "jl-hydrolakes-archive-"));
  await execFileAsync("unzip", ["-q", path, "*.shp", "*.dbf", "-d", temporary]);
  return temporary;
}

function parseBounds(raw) {
  if (!raw) return undefined;
  const values = raw.split(",").map(Number);
  if (values.length !== 4 || !values.every(Number.isFinite)) {
    throw new Error("HYDRO_BOUNDS must be west,south,east,north.");
  }
  const [west, south, east, north] = values;
  if (west >= east || south >= north) throw new Error("HYDRO_BOUNDS is not ordered.");
  return { west, south, east, north };
}

function featureArray(value) {
  if (value?.type === "FeatureCollection") return value.features ?? [];
  if (value?.type === "Feature") return [value];
  if (Array.isArray(value)) return value;
  return [];
}

async function* readFeatures(path) {
  const extension = extname(path).toLowerCase();
  if (extension === ".json" || extension === ".geojson") {
    for (const feature of featureArray(JSON.parse(await readFile(path, "utf8")))) yield feature;
    return;
  }
  if (extension === ".ndjson" || extension === ".geojsonl") {
    for (const line of (await readFile(path, "utf8")).split(/\r?\n/))
      if (line) yield JSON.parse(line);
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
for (const candidate of candidates)
  for await (const feature of readFeatures(candidate)) {
    Object.keys(feature.properties ?? {}).forEach((field) => observedFieldSet.add(field));
    break;
  }
const observedFields = [...observedFieldSet].sort();
const pickField = (aliases) => aliases.find((field) => observedFieldSet.has(field));
const fields = {
  id: pickField(["Hylak_id", "HYLAK_ID", "hylak_id", "id", "ID"]),
  name: pickField(["Lake_name", "LAKE_NAME", "lake_name", "name"]),
  area: pickField(["Lake_area", "LAKE_AREA", "lake_area"]),
  elevation: pickField(["Elevation", "ELEVATION", "elevation"]),
  depth: pickField(["Depth_avg", "DEPTH_AVG", "depth_avg"]),
  volume: pickField(["Vol_total", "VOL_TOTAL", "vol_total"]),
  shoreline: pickField(["Shore_len", "SHORE_LEN", "shore_len"]),
  lakeType: pickField(["Lake_type", "LAKE_TYPE", "lake_type"]),
  grandDatabaseId: pickField(["Grand_id", "GRAND_ID", "grand_id"]),
  discharge: pickField(["Dis_avg", "DIS_AVG", "dis_avg"]),
  residenceTime: pickField(["Res_time", "RES_TIME", "res_time"]),
  watershedArea: pickField(["Wshd_area", "WSHD_AREA", "wshd_area"]),
  pourLongitude: pickField(["Pour_long", "POUR_LONG", "pour_long"]),
  pourLatitude: pickField(["Pour_lat", "POUR_LAT", "pour_lat"]),
  country: pickField(["Country", "COUNTRY", "country"]),
  continent: pickField(["Continent", "CONTINENT", "continent"]),
  polygonSource: pickField(["Poly_src", "POLY_SRC", "poly_src"])
};
if (!fields.id)
  throw new Error(`Could not identify HydroLAKES id. Observed: ${observedFields.join(", ")}`);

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

const finite = (value) => (Number.isFinite(Number(value)) ? Number(value) : undefined);
const normalizeRing = (ring) =>
  ring
    .filter((point) => Number.isFinite(point?.[0]) && Number.isFinite(point?.[1]))
    .map(([longitude, latitude]) => ({ latitude, longitude }));
function polygonsOf(geometry) {
  const inputs =
    geometry?.type === "Polygon"
      ? [geometry.coordinates]
      : geometry?.type === "MultiPolygon"
        ? geometry.coordinates
        : [];
  return inputs
    .map((rings) => ({
      outer: normalizeRing(rings[0] ?? []),
      holes: rings
        .slice(1)
        .map(normalizeRing)
        .filter((ring) => ring.length >= 4)
    }))
    .filter((polygon) => polygon.outer.length >= 4);
}

const spoolRoot = await mkdtemp(join(tmpdir(), "jl-hydrolakes-spool-"));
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
function spool(key, lake) {
  const records = buffers.get(key) ?? [];
  records.push(JSON.stringify(lake));
  buffers.set(key, records);
  tileKeys.add(key);
  bufferedRecords += 1;
}

let featureCount = 0;
let lakeCount = 0;
let selectedFeatureCount = 0;
let peakRssBytes = process.memoryUsage().rss;
for (const candidate of candidates)
  for await (const feature of readFeatures(candidate)) {
    featureCount += 1;
    const polygons = polygonsOf(feature.geometry);
    if (!polygons.length) continue;
    const points = polygons.flatMap((polygon) => polygon.outer);
    const west = Math.min(...points.map((point) => point.longitude));
    const east = Math.max(...points.map((point) => point.longitude));
    const south = Math.min(...points.map((point) => point.latitude));
    const north = Math.max(...points.map((point) => point.latitude));
    if (bounds && (west > bounds.east || east < bounds.west || south > bounds.north || north < bounds.south)) {
      if (featureCount % 100_000 === 0) {
        peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss);
        console.error(`HydroLAKES streamed ${featureCount.toLocaleString()} records; selected ${selectedFeatureCount.toLocaleString()}.`);
      }
      continue;
    }
    selectedFeatureCount += 1;
    const properties = feature.properties ?? {};
    const rawId = String(properties[fields.id]);
    const typeCode = finite(properties[fields.lakeType]);
    const lake = {
      id: `hydrolakes:${rawId}`,
      polygons,
      ...(properties[fields.name] ? { name: String(properties[fields.name]) } : {}),
      ...(finite(properties[fields.area]) != null
        ? { areaSquareKilometers: finite(properties[fields.area]) }
        : {}),
      ...(finite(properties[fields.elevation]) != null
        ? { elevationMeters: finite(properties[fields.elevation]) }
        : {}),
      ...(finite(properties[fields.depth]) != null
        ? { averageDepthMeters: finite(properties[fields.depth]) }
        : {}),
      ...(finite(properties[fields.volume]) != null
        ? { volumeCubicKilometers: finite(properties[fields.volume]) }
        : {}),
      ...(finite(properties[fields.shoreline]) != null
        ? { shorelineKilometers: finite(properties[fields.shoreline]) }
        : {}),
      ...(typeCode != null
        ? { lakeTypeCode: typeCode, ...(typeCode === 2 ? { reservoir: true } : {}) }
        : {}),
      ...(finite(properties[fields.grandDatabaseId]) != null
        ? { grandDatabaseId: finite(properties[fields.grandDatabaseId]) }
        : {}),
      ...(finite(properties[fields.discharge]) != null
        ? { averageDischargeCubicMetersPerSecond: finite(properties[fields.discharge]) }
        : {}),
      ...(finite(properties[fields.residenceTime]) != null
        ? { residenceTimeDays: finite(properties[fields.residenceTime]) }
        : {}),
      ...(finite(properties[fields.watershedArea]) != null
        ? { watershedAreaSquareKilometers: finite(properties[fields.watershedArea]) }
        : {}),
      ...(finite(properties[fields.pourLongitude]) != null && finite(properties[fields.pourLatitude]) != null
        ? { pourPoint: { longitude: finite(properties[fields.pourLongitude]), latitude: finite(properties[fields.pourLatitude]) } }
        : {}),
      ...(properties[fields.country] ? { country: String(properties[fields.country]).trim() } : {}),
      ...(properties[fields.continent] ? { continent: String(properties[fields.continent]).trim() } : {}),
      ...(properties[fields.polygonSource] ? { polygonSource: String(properties[fields.polygonSource]).trim() } : {}),
      sourceRecordId: rawId
    };
    const nw = tileAt(north, west);
    const se = tileAt(south, east);
    for (let x = nw.x; x <= se.x; x += 1)
      for (let y = nw.y; y <= se.y; y += 1) {
        spool(`${zoom}/${x}/${y}`, lake);
      }
    lakeCount += 1;
    if (bufferedRecords >= 5_000) await flushBuffers();
    if (featureCount % 100_000 === 0) {
      peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss);
      console.error(`HydroLAKES streamed ${featureCount.toLocaleString()} records; selected ${selectedFeatureCount.toLocaleString()}.`);
    }
  }
await flushBuffers();
if (!lakeCount) throw new Error("The discovered source contains no polygon lakes.");

const generatedAt = new Date().toISOString();
for (const key of tileKeys) {
  const [z, x, y] = key.split("/").map(Number);
  const lakes = (await readFile(join(spoolRoot, String(z), String(x), `${y}.ndjson`), "utf8"))
    .split(/\r?\n/)
    .filter(Boolean)
    .map(JSON.parse);
  const address = { z, x, y };
  const directory = join(outputRoot, "hydroLakes", String(z), String(x));
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, `${y}.json`),
    `${JSON.stringify({
      schemaVersion: 1,
      tileFormatVersion: 1,
      kind: "hydroLakes",
      address,
      overtureRelease: release,
      generatedAt,
      features: [{ address, lakes, source: "HydroLAKES", generatedAt }]
    })}\n`
  );
}

await mkdir(outputRoot, { recursive: true });
await writeFile(
  join(outputRoot, "hydrolakes-import-report.json"),
  `${JSON.stringify(
    {
      sourceRoot,
      sourceBytes: (await stat(sourceRoot)).size,
      sourceFiles: candidates,
      generatedAt,
      observedFields,
      resolvedFields: fields,
      featureCount,
      selectedFeatureCount,
      lakeCount,
      tileCount: tileKeys.size,
      tileZoom: zoom,
      release,
      bounds: bounds ? [bounds.west, bounds.south, bounds.east, bounds.north] : null,
      importSeconds: (Date.now() - importStartedAt) / 1_000,
      peakRssBytes,
      attribution: "HydroLAKES / HydroSHEDS"
    },
    null,
    2
  )}\n`
);
console.log(
  JSON.stringify({
    outputRoot,
    lakeCount,
    featureCount,
    selectedFeatureCount,
    tileCount: tileKeys.size,
    importSeconds: (Date.now() - importStartedAt) / 1_000,
    peakRssBytes,
    observedFields,
    resolvedFields: fields
  })
);
await rm(spoolRoot, { recursive: true, force: true });
if (extractedArchiveRoot) await rm(extractedArchiveRoot, { recursive: true, force: true });
