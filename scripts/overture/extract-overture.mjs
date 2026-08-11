#!/usr/bin/env node
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import process from "node:process";

function option(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0) return process.argv[index + 1];
  return (
    process.argv.find((argument) => argument.startsWith(`--${name}=`))?.slice(name.length + 3) ??
    fallback
  );
}

const release = option("release", process.env.OVERTURE_RELEASE);
const bbox = option("bbox");
const output = resolve(option("output", "tmp/overture-extract.json"));
if (!release || release === "latest")
  throw new Error("A concrete --release or OVERTURE_RELEASE is required.");
if (!bbox || bbox.split(",").length !== 4)
  throw new Error(
    "--bbox=minLon,minLat,maxLon,maxLat is required; planet downloads are never implicit."
  );
const [minLon, minLat, maxLon, maxLat] = bbox.split(",").map(Number);
if (![minLon, minLat, maxLon, maxLat].every(Number.isFinite)) throw new Error("Invalid --bbox.");
if (Math.abs(maxLon - minLon) > 12 || Math.abs(maxLat - minLat) > 12) {
  throw new Error(
    "One extraction is capped at 12×12 degrees. Use explicit regional batches for a global build."
  );
}

const root = `s3://overturemaps-us-west-2/release/${release}`;
const sql = `
INSTALL spatial; LOAD spatial; INSTALL httpfs; LOAD httpfs;
SET s3_region='us-west-2';
COPY (
  SELECT 'road' AS record_group, to_json(struct_pack(
    id := id, subtype := subtype, class := class,
    geometry := from_json(ST_AsGeoJSON(geometry), 'JSON'), sources := sources,
    connectors := connectors, width_rules := width_rules, surface_rules := surface_rules,
    speed_limits := speed_limits, access_restrictions := access_restrictions,
    road_flags := road_flags, level_rules := level_rules
  )) AS record
  FROM read_parquet('${root}/theme=transportation/type=segment/*', filename=true, hive_partitioning=1)
  WHERE subtype='road' AND bbox.xmin <= ${maxLon} AND bbox.xmax >= ${minLon}
    AND bbox.ymin <= ${maxLat} AND bbox.ymax >= ${minLat}
  UNION ALL
  SELECT 'connector', to_json(struct_pack(id := id, geometry := from_json(ST_AsGeoJSON(geometry), 'JSON')))
  FROM read_parquet('${root}/theme=transportation/type=connector/*', filename=true, hive_partitioning=1)
  WHERE bbox.xmin <= ${maxLon} AND bbox.xmax >= ${minLon} AND bbox.ymin <= ${maxLat} AND bbox.ymax >= ${minLat}
  UNION ALL
  SELECT 'building', to_json(struct_pack(id := id, geometry := from_json(ST_AsGeoJSON(geometry), 'JSON'), sources := sources,
    subtype := subtype, class := class, height := height, num_floors := num_floors, min_height := min_height,
    min_floor := min_floor, facade_material := facade_material, facade_color := facade_color,
    roof_shape := roof_shape, roof_height := roof_height, roof_material := roof_material, roof_color := roof_color))
  FROM read_parquet('${root}/theme=buildings/type=building/*', filename=true, hive_partitioning=1)
  WHERE bbox.xmin <= ${maxLon} AND bbox.xmax >= ${minLon} AND bbox.ymin <= ${maxLat} AND bbox.ymax >= ${minLat}
  UNION ALL
  SELECT 'part', to_json(struct_pack(id := id, building_id := building_id, geometry := from_json(ST_AsGeoJSON(geometry), 'JSON'),
    sources := sources, height := height, num_floors := num_floors, min_height := min_height, min_floor := min_floor,
    facade_material := facade_material, facade_color := facade_color, roof_shape := roof_shape, roof_height := roof_height))
  FROM read_parquet('${root}/theme=buildings/type=building_part/*', filename=true, hive_partitioning=1)
  WHERE bbox.xmin <= ${maxLon} AND bbox.xmax >= ${minLon} AND bbox.ymin <= ${maxLat} AND bbox.ymax >= ${minLat}
) TO '${output}.ndjson' (FORMAT JSON, ARRAY false);
`;
await mkdir(dirname(output), { recursive: true });
const result = spawnSync("duckdb", ["-c", sql], { stdio: "inherit" });
if (result.error?.code === "ENOENT") {
  throw new Error("DuckDB CLI is required. Install DuckDB with the spatial and httpfs extensions.");
}
if (result.status !== 0) process.exit(result.status ?? 1);
await writeFile(
  `${output}.metadata.json`,
  `${JSON.stringify({ release, bbox: [minLon, minLat, maxLon, maxLat], generatedAt: new Date().toISOString() }, null, 2)}\n`
);
const grouped = { roads: [], connectors: [], buildings: [], parts: [] };
for (const line of (await readFile(`${output}.ndjson`, "utf8")).split("\n")) {
  if (!line.trim()) continue;
  const row = JSON.parse(line);
  const record = typeof row.record === "string" ? JSON.parse(row.record) : row.record;
  if (record.geometry?.type === "LineString") record.geometry = record.geometry.coordinates;
  if (row.record_group === "connector") {
    grouped.connectors.push({
      id: record.id,
      longitude: record.geometry.coordinates[0],
      latitude: record.geometry.coordinates[1]
    });
  } else if (row.record_group === "road") grouped.roads.push(record);
  else if (row.record_group === "building") grouped.buildings.push(record);
  else if (row.record_group === "part") grouped.parts.push(record);
}
await writeFile(output, `${JSON.stringify(grouped)}\n`);
globalThis.console.log(`Bounded Overture extract written to ${output}`);
