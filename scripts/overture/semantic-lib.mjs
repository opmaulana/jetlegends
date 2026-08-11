import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { TextEncoder } from "node:util";
import { SEMANTIC_SCHEMA_VERSION, TILE_FORMAT_VERSION } from "./manifest.mjs";

const ROAD_CLASSES = new Set([
  "motorway",
  "trunk",
  "primary",
  "secondary",
  "tertiary",
  "residential",
  "living_street",
  "unclassified",
  "service",
  "pedestrian",
  "footway",
  "steps",
  "path",
  "track",
  "cycleway",
  "bridleway",
  "unknown"
]);

export function webMercatorTile(latitude, longitude, z) {
  const scale = 2 ** z;
  const lat = Math.max(-85.05112878, Math.min(85.05112878, latitude));
  return {
    z,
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

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, nested]) => [key, stable(nested)])
    );
  }
  return value;
}

export function encodeSemanticTile(envelope) {
  const payload = new TextEncoder().encode(JSON.stringify(stable(envelope)));
  const output = new Uint8Array(16 + payload.byteLength);
  output.set([0x4a, 0x4c, 0x53, 0x54]);
  const view = new DataView(output.buffer);
  view.setUint16(4, SEMANTIC_SCHEMA_VERSION, true);
  view.setUint16(6, TILE_FORMAT_VERSION, true);
  view.setUint8(8, envelope.kind === "roads" ? 1 : 2);
  view.setUint32(12, payload.byteLength, true);
  output.set(payload, 16);
  return output;
}

export function normalizeSource(source = {}) {
  return {
    dataset: String(source.dataset ?? "Overture"),
    ...(source.record_id ? { recordId: String(source.record_id) } : {}),
    ...(Number.isFinite(source.confidence) ? { confidence: source.confidence } : {}),
    ...(source.update_time ? { updateTime: String(source.update_time) } : {}),
    ...(source.property ? { property: String(source.property) } : {})
  };
}

function rule(ruleValue, normalizer = (value) => value) {
  return {
    value: normalizer(ruleValue.value ?? ruleValue.values),
    ...(Array.isArray(ruleValue.between) && ruleValue.between.length === 2
      ? { between: [Number(ruleValue.between[0]), Number(ruleValue.between[1])] }
      : {})
  };
}

function roadFlag(value) {
  return String(value).replace(/^is_/, "").replace("under_construction", "construction");
}

export function normalizeRoad(input, report) {
  if (input.subtype !== "road" || !Array.isArray(input.geometry) || input.geometry.length < 2) {
    report.skippedRoads += 1;
    return undefined;
  }
  const roadClass = ROAD_CLASSES.has(input.class) ? input.class : "unknown";
  const widths = (input.width_rules ?? [])
    .map((entry) => rule(entry, Number))
    .filter((entry) => entry.value > 0);
  return {
    id: String(input.id),
    geometry: input.geometry.map(([longitude, latitude, elevationMeters]) => ({
      longitude: Number(longitude),
      latitude: Number(latitude),
      ...(Number.isFinite(elevationMeters) ? { elevationMeters } : {})
    })),
    roadClass,
    sourceIds: (input.sources ?? []).map(normalizeSource),
    connectorRefs: (input.connectors ?? []).map((entry) => ({
      connectorId: String(entry.connector_id),
      at: Number(entry.at)
    })),
    ...(widths.length ? { widthRules: widths } : {}),
    ...(input.surface_rules?.length
      ? { surfaceRules: input.surface_rules.map((entry) => rule(entry)) }
      : {}),
    ...(input.speed_limits?.length
      ? { speedRules: input.speed_limits.map((entry) => rule(entry, Number)) }
      : {}),
    ...(input.access_restrictions?.length
      ? { accessRules: input.access_restrictions.map((entry) => rule(entry, String)) }
      : {}),
    ...(input.road_flags?.length
      ? {
          flagRules: input.road_flags.map((entry) => rule(entry, (values) => values.map(roadFlag)))
        }
      : {}),
    ...(input.level_rules?.length
      ? { levelRules: input.level_rules.map((entry) => rule(entry, Number)) }
      : {}),
    ...(input.name ? { name: String(input.name) } : {}),
    widthConfidence: widths.length ? "source" : "inferred-class"
  };
}

function closeRing(ring) {
  if (!Array.isArray(ring) || ring.length < 3) return undefined;
  const points = ring
    .map(([longitude, latitude]) => ({ longitude: Number(longitude), latitude: Number(latitude) }))
    .filter((point) => Number.isFinite(point.longitude) && Number.isFinite(point.latitude));
  if (points.length < 3) return undefined;
  const first = points[0];
  const last = points.at(-1);
  if (first.longitude !== last.longitude || first.latitude !== last.latitude)
    points.push({ ...first });
  return points.length >= 4 ? points : undefined;
}

export function normalizeFootprint(geometry) {
  const polygonInputs =
    geometry?.type === "Polygon"
      ? [geometry.coordinates]
      : geometry?.type === "MultiPolygon"
        ? geometry.coordinates
        : [];
  const polygons = polygonInputs
    .map((polygon) => {
      const outer = closeRing(polygon[0]);
      if (!outer) return undefined;
      return { outer, holes: polygon.slice(1).map(closeRing).filter(Boolean) };
    })
    .filter(Boolean);
  if (!polygons.length) return undefined;
  return { type: polygons.length > 1 ? "MultiPolygon" : "Polygon", polygons };
}

function archetype(value = "") {
  const text = String(value).toLowerCase();
  for (const [type, words] of Object.entries({
    residential: ["house", "residential", "apartment"],
    office: ["office", "commercial"],
    hotel: ["hotel"],
    retail: ["retail", "shop"],
    industrial: ["industrial", "factory"],
    warehouse: ["warehouse", "hangar"],
    hospital: ["hospital", "clinic"],
    education: ["school", "university"],
    transport: ["terminal", "station"],
    religious: ["church", "mosque", "temple"],
    civic: ["civic", "government"]
  }))
    if (words.some((word) => text.includes(word))) return type;
  return "unknown";
}

function roof(input) {
  const supported = new Set(["flat", "gabled", "hipped", "pyramidal", "skillion"]);
  if (!input.roof_shape) return undefined;
  return {
    shape: supported.has(input.roof_shape) ? input.roof_shape : "flat",
    ...(Number.isFinite(input.roof_height) ? { heightMeters: input.roof_height } : {}),
    ...(Number.isFinite(input.roof_direction) ? { directionDegrees: input.roof_direction } : {}),
    ...(input.roof_orientation ? { orientation: input.roof_orientation } : {}),
    ...(input.roof_material ? { material: input.roof_material } : {}),
    ...(input.roof_color ? { color: input.roof_color } : {})
  };
}

function commonBuilding(input, footprint) {
  return {
    id: String(input.id),
    footprint,
    sources: (input.sources ?? []).map(normalizeSource),
    ...(input.subtype ? { subtype: input.subtype } : {}),
    ...(input.class ? { buildingClass: input.class, rawClass: input.class } : {}),
    archetype: archetype(input.class ?? input.subtype),
    ...(Number.isFinite(input.height) && input.height >= 0 ? { heightMeters: input.height } : {}),
    ...(Number.isInteger(input.num_floors) && input.num_floors > 0
      ? { numFloors: input.num_floors }
      : {}),
    ...(Number.isFinite(input.min_height) && input.min_height >= 0
      ? { minHeightMeters: input.min_height }
      : {}),
    ...(Number.isInteger(input.min_floor) && input.min_floor >= 0
      ? { minFloor: input.min_floor }
      : {}),
    ...(input.facade_material ? { facadeMaterial: input.facade_material } : {}),
    ...(input.facade_color ? { facadeColor: input.facade_color } : {}),
    ...(roof(input) ? { roof: roof(input) } : {})
  };
}

export function normalizeBuilding(input, report) {
  const footprint = normalizeFootprint(input.geometry);
  if (!footprint) {
    report.skippedBuildings += 1;
    return undefined;
  }
  return {
    ...commonBuilding(input, footprint),
    semanticConfidence: Number.isFinite(input.confidence) ? input.confidence : 0.7
  };
}

export function normalizePart(input, report) {
  const footprint = normalizeFootprint(input.geometry);
  if (!footprint || !input.building_id) {
    report.skippedParts += 1;
    return undefined;
  }
  const normalized = commonBuilding(input, footprint);
  delete normalized.archetype;
  delete normalized.buildingClass;
  delete normalized.rawClass;
  return { ...normalized, buildingId: String(input.building_id) };
}

function centroidGeometry(feature, kind) {
  const points =
    kind === "roads"
      ? feature.geometry
      : feature.footprint.polygons.flatMap((polygon) => polygon.outer);
  return {
    longitude: points.reduce((sum, point) => sum + point.longitude, 0) / points.length,
    latitude: points.reduce((sum, point) => sum + point.latitude, 0) / points.length
  };
}

export async function writeSemanticTiles({
  normalized,
  outputDir,
  release,
  generatedAt,
  level,
  maximumLevel,
  maximumFeaturesPerTile,
  format
}) {
  const adaptiveGroups = (features, kind) => {
    const pending = [{ features, level }];
    const finished = new Map();
    while (pending.length > 0) {
      const batch = pending.pop();
      const groups = new Map();
      for (const feature of batch.features) {
        const center = centroidGeometry(feature, kind);
        const address = webMercatorTile(center.latitude, center.longitude, batch.level);
        const key = `${address.z}/${address.x}/${address.y}`;
        const tile = groups.get(key) ?? { address, features: [] };
        tile.features.push(feature);
        groups.set(key, tile);
      }
      for (const [key, tile] of groups) {
        if (tile.features.length > maximumFeaturesPerTile && batch.level < maximumLevel) {
          pending.push({ features: tile.features, level: batch.level + 1 });
        } else {
          finished.set(key, tile);
        }
      }
    }
    return finished;
  };

  const roadGroups = adaptiveGroups(normalized.roads, "roads");
  const connectorIndex = new Map(
    normalized.connectors.map((connector) => [connector.id, connector])
  );
  const roads = new Map(
    [...roadGroups].map(([key, tile]) => [
      key,
      {
        address: tile.address,
        segments: tile.features,
        connectors: [
          ...new Set(
            tile.features.flatMap((segment) =>
              segment.connectorRefs.map((reference) => reference.connectorId)
            )
          )
        ]
          .map((id) => connectorIndex.get(id))
          .filter(Boolean)
      }
    ])
  );

  const buildingGroups = adaptiveGroups(normalized.buildings, "buildings");
  const buildings = new Map(
    [...buildingGroups].map(([key, tile]) => [
      key,
      { address: tile.address, buildings: tile.features, parts: [] }
    ])
  );
  const buildingTileById = new Map();
  for (const [key, tile] of buildings)
    for (const building of tile.buildings) buildingTileById.set(building.id, key);
  for (const part of normalized.parts) {
    const key = buildingTileById.get(part.buildingId);
    if (key) buildings.get(key).parts.push(part);
  }

  for (const [kind, collection] of [
    ["roads", roads],
    ["buildings", buildings]
  ]) {
    for (const tile of collection.values()) {
      const graphTile =
        kind === "roads"
          ? { segments: tile.segments, connectors: tile.connectors }
          : { buildings: tile.buildings, parts: tile.parts };
      const envelope = {
        schemaVersion: SEMANTIC_SCHEMA_VERSION,
        tileFormatVersion: TILE_FORMAT_VERSION,
        kind,
        address: tile.address,
        overtureRelease: release,
        generatedAt,
        features: [graphTile]
      };
      const extension = format === "json" ? "json" : "jlst";
      const path = join(
        outputDir,
        kind,
        String(tile.address.z),
        String(tile.address.x),
        `${tile.address.y}.${extension}`
      );
      await mkdir(dirname(path), { recursive: true });
      await writeFile(
        path,
        format === "json" ? `${JSON.stringify(envelope)}\n` : encodeSemanticTile(envelope)
      );
    }
  }
  return {
    roadTiles: roads.size,
    buildingTiles: buildings.size,
    availableLevels: [
      ...new Set([...roads.values(), ...buildings.values()].map((tile) => tile.address.z))
    ].sort((a, b) => a - b)
  };
}
