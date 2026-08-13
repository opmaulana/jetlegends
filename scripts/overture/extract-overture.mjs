#!/usr/bin/env node
import { createReadStream } from "node:fs";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { createInterface } from "node:readline";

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
const reuseNdjson = process.argv.includes("--reuse-ndjson");
const evidenceOnly = process.argv.includes("--evidence-only");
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
const extractionStartedAt = Date.now();
// Road segments intersecting the requested box can terminate just outside it.
// Pull a conservative regional connector halo, then close by exact referenced
// ID. This retains graph topology without scanning the planet-wide connector
// parquet set for a bounded city proof.
const connectorMargin = Math.max(0.25, Math.max(maxLon - minLon, maxLat - minLat) * 0.5);
const sql = `
INSTALL spatial; LOAD spatial; INSTALL httpfs; LOAD httpfs;
SET s3_region='us-west-2';
COPY (
  WITH road_records AS MATERIALIZED (
    SELECT *
    FROM read_parquet('${root}/theme=transportation/type=segment/*', filename=true, hive_partitioning=1)
    WHERE subtype='road' AND bbox.xmin <= ${maxLon} AND bbox.xmax >= ${minLon}
      AND bbox.ymin <= ${maxLat} AND bbox.ymax >= ${minLat}
  ),
  connector_ids AS MATERIALIZED (
    SELECT DISTINCT connector.connector_id AS id
    FROM road_records, UNNEST(connectors) AS refs(connector)
  ),
  connector_records AS MATERIALIZED (
    SELECT *
    FROM read_parquet('${root}/theme=transportation/type=connector/*', filename=true, hive_partitioning=1)
    WHERE bbox.xmin <= ${maxLon + connectorMargin} AND bbox.xmax >= ${minLon - connectorMargin}
      AND bbox.ymin <= ${maxLat + connectorMargin} AND bbox.ymax >= ${minLat - connectorMargin}
  )
  SELECT 'road' AS record_group, to_json(struct_pack(
    id := id, subtype := subtype, class := class,
    geometry := ST_AsGeoJSON(geometry)::JSON, sources := sources,
    connectors := connectors, width_rules := width_rules, surface_rules := road_surface,
    speed_limits := speed_limits, access_restrictions := access_restrictions,
    road_flags := road_flags, level_rules := level_rules, name := names.primary
  )) AS record
  FROM road_records
  UNION ALL
  SELECT 'connector', to_json(struct_pack(id := connector.id, geometry := ST_AsGeoJSON(connector.geometry)::JSON))
  FROM connector_records connector
  INNER JOIN connector_ids wanted ON wanted.id = connector.id
  UNION ALL
  SELECT 'building', to_json(struct_pack(id := id, geometry := ST_AsGeoJSON(geometry)::JSON, sources := sources,
    subtype := subtype, class := class, height := height, num_floors := num_floors, min_height := min_height,
    min_floor := min_floor, facade_material := facade_material, facade_color := facade_color,
    roof_shape := roof_shape, roof_height := roof_height, roof_material := roof_material, roof_color := roof_color))
  FROM read_parquet('${root}/theme=buildings/type=building/*', filename=true, hive_partitioning=1)
  WHERE bbox.xmin <= ${maxLon} AND bbox.xmax >= ${minLon} AND bbox.ymin <= ${maxLat} AND bbox.ymax >= ${minLat}
  UNION ALL
  SELECT 'part', to_json(struct_pack(id := id, building_id := building_id, geometry := ST_AsGeoJSON(geometry)::JSON,
    sources := sources, height := height, num_floors := num_floors, min_height := min_height, min_floor := min_floor,
    facade_material := facade_material, facade_color := facade_color, roof_shape := roof_shape, roof_height := roof_height))
  FROM read_parquet('${root}/theme=buildings/type=building_part/*', filename=true, hive_partitioning=1)
  WHERE bbox.xmin <= ${maxLon} AND bbox.xmax >= ${minLon} AND bbox.ymin <= ${maxLat} AND bbox.ymax >= ${minLat}
  UNION ALL
  SELECT 'water', to_json(struct_pack(id := id, geometry := ST_AsGeoJSON(geometry)::JSON,
    sources := sources, subtype := subtype, class := class, name := names.primary,
    is_salt := is_salt, is_intermittent := is_intermittent, level := level))
  FROM read_parquet('${root}/theme=base/type=water/*', filename=true, hive_partitioning=1)
  WHERE bbox.xmin <= ${maxLon} AND bbox.xmax >= ${minLon} AND bbox.ymin <= ${maxLat} AND bbox.ymax >= ${minLat}
  UNION ALL
  SELECT 'infrastructure', to_json(struct_pack(id := id, geometry := ST_AsGeoJSON(geometry)::JSON,
    sources := sources, subtype := subtype, class := class, name := names.primary,
    level := level, height := height, surface := surface))
  FROM read_parquet('${root}/theme=base/type=infrastructure/*', filename=true, hive_partitioning=1)
  WHERE bbox.xmin <= ${maxLon} AND bbox.xmax >= ${minLon} AND bbox.ymin <= ${maxLat} AND bbox.ymax >= ${minLat}
  UNION ALL
  SELECT 'place', to_json(struct_pack(id := id, geometry := ST_AsGeoJSON(geometry)::JSON,
    sources := sources, categories := categories, basic_category := basic_category,
    taxonomy := taxonomy, name := names.primary, confidence := confidence))
  FROM read_parquet('${root}/theme=places/type=place/*', filename=true, hive_partitioning=1)
  WHERE bbox.xmin <= ${maxLon} AND bbox.xmax >= ${minLon} AND bbox.ymin <= ${maxLat} AND bbox.ymax >= ${minLat}
  UNION ALL
  SELECT 'landUse', to_json(struct_pack(id := id, geometry := ST_AsGeoJSON(geometry)::JSON,
    sources := sources, subtype := subtype, class := class, name := names.primary,
    level := level, elevation := elevation, surface := surface))
  FROM read_parquet('${root}/theme=base/type=land_use/*', filename=true, hive_partitioning=1)
  WHERE bbox.xmin <= ${maxLon} AND bbox.xmax >= ${minLon} AND bbox.ymin <= ${maxLat} AND bbox.ymax >= ${minLat}
  UNION ALL
  SELECT 'landCover', to_json(struct_pack(id := id, geometry := ST_AsGeoJSON(geometry)::JSON,
    sources := sources, subtype := subtype))
  FROM read_parquet('${root}/theme=base/type=land_cover/*', filename=true, hive_partitioning=1)
  WHERE bbox.xmin <= ${maxLon} AND bbox.xmax >= ${minLon} AND bbox.ymin <= ${maxLat} AND bbox.ymax >= ${minLat}
) TO '${output}.ndjson' (FORMAT JSON, ARRAY false);
`;
const evidenceSql = `
INSTALL spatial; LOAD spatial; INSTALL httpfs; LOAD httpfs;
SET s3_region='us-west-2';
COPY (
  SELECT 'water' AS record_group, to_json(struct_pack(id := id, geometry := ST_AsGeoJSON(geometry)::JSON,
    sources := sources, subtype := subtype, class := class, name := names.primary,
    is_salt := is_salt, is_intermittent := is_intermittent, level := level)) AS record
  FROM read_parquet('${root}/theme=base/type=water/*', filename=true, hive_partitioning=1)
  WHERE bbox.xmin <= ${maxLon} AND bbox.xmax >= ${minLon} AND bbox.ymin <= ${maxLat} AND bbox.ymax >= ${minLat}
  UNION ALL
  SELECT 'infrastructure', to_json(struct_pack(id := id, geometry := ST_AsGeoJSON(geometry)::JSON,
    sources := sources, subtype := subtype, class := class, name := names.primary,
    level := level, height := height, surface := surface))
  FROM read_parquet('${root}/theme=base/type=infrastructure/*', filename=true, hive_partitioning=1)
  WHERE bbox.xmin <= ${maxLon} AND bbox.xmax >= ${minLon} AND bbox.ymin <= ${maxLat} AND bbox.ymax >= ${minLat}
  UNION ALL
  SELECT 'place', to_json(struct_pack(id := id, geometry := ST_AsGeoJSON(geometry)::JSON,
    sources := sources, categories := categories, basic_category := basic_category,
    taxonomy := taxonomy, name := names.primary, confidence := confidence))
  FROM read_parquet('${root}/theme=places/type=place/*', filename=true, hive_partitioning=1)
  WHERE bbox.xmin <= ${maxLon} AND bbox.xmax >= ${minLon} AND bbox.ymin <= ${maxLat} AND bbox.ymax >= ${minLat}
  UNION ALL
  SELECT 'landUse', to_json(struct_pack(id := id, geometry := ST_AsGeoJSON(geometry)::JSON,
    sources := sources, subtype := subtype, class := class, name := names.primary,
    level := level, elevation := elevation, surface := surface))
  FROM read_parquet('${root}/theme=base/type=land_use/*', filename=true, hive_partitioning=1)
  WHERE bbox.xmin <= ${maxLon} AND bbox.xmax >= ${minLon} AND bbox.ymin <= ${maxLat} AND bbox.ymax >= ${minLat}
  UNION ALL
  SELECT 'landCover', to_json(struct_pack(id := id, geometry := ST_AsGeoJSON(geometry)::JSON,
    sources := sources, subtype := subtype))
  FROM read_parquet('${root}/theme=base/type=land_cover/*', filename=true, hive_partitioning=1)
  WHERE bbox.xmin <= ${maxLon} AND bbox.xmax >= ${minLon} AND bbox.ymin <= ${maxLat} AND bbox.ymax >= ${minLat}
) TO '${output}.ndjson' (FORMAT JSON, ARRAY false);
`;
await mkdir(dirname(output), { recursive: true });
const ndjsonPath = `${output}.ndjson`;
const stagedBytes = await stat(ndjsonPath)
  .then((entry) => entry.size)
  .catch(() => 0);
if (!reuseNdjson || stagedBytes === 0) {
  const result = spawnSync("duckdb", ["-c", evidenceOnly ? evidenceSql : sql], {
    stdio: "inherit"
  });
  if (result.error?.code === "ENOENT") {
    throw new Error(
      "DuckDB CLI is required. Install DuckDB with the spatial and httpfs extensions."
    );
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
} else {
  globalThis.console.log(`Reusing ${stagedBytes} staged NDJSON bytes from ${ndjsonPath}`);
}
const grouped = {
  roads: [],
  connectors: [],
  buildings: [],
  parts: [],
  water: [],
  infrastructure: [],
  places: [],
  landUse: [],
  landCover: []
};
const lines = createInterface({ input: createReadStream(ndjsonPath), crlfDelay: Infinity });
for await (const line of lines) {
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
  else if (row.record_group === "water") grouped.water.push(record);
  else if (row.record_group === "infrastructure") grouped.infrastructure.push(record);
  else if (row.record_group === "place") grouped.places.push(record);
  else if (row.record_group === "landUse") grouped.landUse.push(record);
  else if (row.record_group === "landCover") grouped.landCover.push(record);
}
await writeFile(output, `${JSON.stringify(grouped)}\n`);
await writeFile(
  `${output}.metadata.json`,
  `${JSON.stringify(
    {
      release,
      overtureSchema: "v1.17.0",
      bbox: [minLon, minLat, maxLon, maxLat],
      generatedAt: new Date().toISOString(),
      extractionSeconds: (Date.now() - extractionStartedAt) / 1000,
      mode: evidenceOnly ? "evidence-only" : "complete",
      reusedNdjson: reuseNdjson,
      stagedBytes: (await stat(ndjsonPath)).size,
      records: Object.fromEntries(
        Object.entries(grouped).map(([kind, records]) => [kind, records.length])
      )
    },
    null,
    2
  )}\n`
);
globalThis.console.log(`Bounded Overture extract written to ${output}`);
