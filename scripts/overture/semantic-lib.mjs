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

const TILE_KIND_CODES = Object.freeze({
  roads: 1,
  buildings: 2,
  water: 3,
  bathymetry: 4,
  infrastructure: 5,
  landUse: 6,
  landCover: 7,
  places: 8,
  hydroRivers: 9,
  surfaceWater: 10,
  hydroLakes: 11
});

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
  const kindCode = TILE_KIND_CODES[envelope.kind];
  if (!kindCode) throw new Error(`Unsupported semantic tile kind ${envelope.kind}.`);
  view.setUint8(8, kindCode);
  view.setUint32(12, payload.byteLength, true);
  output.set(payload, 16);
  return output;
}

export function normalizeSource(source = {}) {
  return {
    dataset: String(source.dataset ?? "Overture"),
    ...(source.record_id ? { recordId: String(source.record_id) } : {}),
    ...(source.license ? { license: String(source.license) } : {}),
    ...(Number.isFinite(source.confidence) ? { confidence: source.confidence } : {}),
    ...(source.update_time ? { updateTime: String(source.update_time) } : {}),
    ...(source.property ? { property: String(source.property) } : {})
  };
}

function speedRules(speedLimits) {
  if (!Array.isArray(speedLimits)) return [];
  return speedLimits.flatMap((entry) => {
    const speed =
      entry.max_speed ??
      entry.min_speed ??
      (Number.isFinite(entry.value) ? { value: entry.value, unit: entry.unit } : undefined);
    if (!Number.isFinite(speed?.value)) return [];
    return [
      {
        value: Number(speed.value),
        unit: String(speed.unit ?? "km/h"),
        kind: entry.min_speed && !entry.max_speed ? "minimum" : "maximum",
        ...(entry.is_max_speed_variable ? { variable: true } : {}),
        ...(Array.isArray(entry.between) && entry.between.length === 2
          ? { between: [Number(entry.between[0]), Number(entry.between[1])] }
          : {}),
        ...(entry.when ? { when: entry.when } : {})
      }
    ];
  });
}

function accessRules(accessRestrictions) {
  if (!Array.isArray(accessRestrictions)) return [];
  return accessRestrictions.flatMap((entry) =>
    (entry?.access_type ?? entry?.value)
      ? [
          {
            value: String(entry.access_type ?? entry.value),
            ...(Array.isArray(entry.between) && entry.between.length === 2
              ? { between: [Number(entry.between[0]), Number(entry.between[1])] }
              : {}),
            ...(entry.when ? { when: entry.when } : {})
          }
        ]
      : []
  );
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
  const speeds = speedRules(input.speed_limits);
  const access = accessRules(input.access_restrictions);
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
    ...(speeds.length ? { speedRules: speeds } : {}),
    ...(access.length ? { accessRules: access } : {}),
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

function normalizeLine(geometry) {
  if (geometry?.type !== "LineString") return undefined;
  const coordinates = geometry.coordinates
    .map(([longitude, latitude]) => ({ longitude: Number(longitude), latitude: Number(latitude) }))
    .filter((point) => Number.isFinite(point.longitude) && Number.isFinite(point.latitude));
  return coordinates.length >= 2 ? { type: "LineString", coordinates } : undefined;
}

/** Preserve actual optional-theme semantics without inventing absent fields. */
export function normalizeSemanticEvidence(input, theme, report) {
  const geometry =
    input.geometry?.type === "Point"
      ? {
          type: "Point",
          longitude: Number(input.geometry.coordinates?.[0]),
          latitude: Number(input.geometry.coordinates?.[1])
        }
      : (normalizeFootprint(input.geometry) ?? normalizeLine(input.geometry));
  const validPoint =
    geometry?.type !== "Point" ||
    (Number.isFinite(geometry.longitude) && Number.isFinite(geometry.latitude));
  if (!geometry || !validPoint || !input.id) {
    report.skippedEvidence = (report.skippedEvidence ?? 0) + 1;
    return undefined;
  }
  return {
    id: String(input.id),
    theme,
    geometry,
    sources: (input.sources ?? []).map(normalizeSource),
    ...(input.subtype ? { subtype: String(input.subtype) } : {}),
    ...(input.class ? { class: String(input.class) } : {}),
    ...(input.name ? { name: String(input.name) } : {}),
    ...(input.basic_category || input.categories?.primary
      ? { primaryCategory: String(input.basic_category ?? input.categories.primary) }
      : {}),
    ...(Array.isArray(input.categories?.alternate)
      ? { alternateCategories: input.categories.alternate.map(String) }
      : {}),
    ...(input.taxonomy?.primary ? { taxonomyCategory: String(input.taxonomy.primary) } : {}),
    ...(Array.isArray(input.taxonomy?.hierarchy)
      ? { taxonomyHierarchy: input.taxonomy.hierarchy.map(String) }
      : {}),
    ...(typeof input.is_salt === "boolean" ? { isSalt: input.is_salt } : {}),
    ...(typeof input.is_intermittent === "boolean" ? { intermittent: input.is_intermittent } : {}),
    ...(input.level != null && Number.isFinite(Number(input.level))
      ? { level: Number(input.level) }
      : {}),
    ...(input.height != null && Number.isFinite(Number(input.height))
      ? { heightMeters: Number(input.height) }
      : {}),
    ...(input.elevation != null && Number.isFinite(Number(input.elevation))
      ? { elevationMeters: Number(input.elevation) }
      : {}),
    ...(input.surface ? { surface: String(input.surface) } : {}),
    ...(input.confidence != null && Number.isFinite(Number(input.confidence))
      ? { confidence: Number(input.confidence) }
      : {})
  };
}

function evidencePoints(feature) {
  if (feature.geometry.type === "Point") {
    return [{ longitude: feature.geometry.longitude, latitude: feature.geometry.latitude }];
  }
  return feature.geometry.type === "LineString"
    ? feature.geometry.coordinates
    : feature.geometry.polygons.flatMap((polygon) => polygon.outer);
}

function evidenceAddresses(feature, level, coverageBbox) {
  const points = evidencePoints(feature);
  const addresses = points.map((point) => webMercatorTile(point.latitude, point.longitude, level));
  let minimumX = Math.min(...addresses.map((address) => address.x));
  let maximumX = Math.max(...addresses.map((address) => address.x));
  let minimumY = Math.min(...addresses.map((address) => address.y));
  let maximumY = Math.max(...addresses.map((address) => address.y));
  if (Array.isArray(coverageBbox) && coverageBbox.length === 4) {
    const northwest = webMercatorTile(coverageBbox[3], coverageBbox[0], level);
    const southeast = webMercatorTile(coverageBbox[1], coverageBbox[2], level);
    minimumX = Math.max(minimumX, northwest.x);
    maximumX = Math.min(maximumX, southeast.x);
    minimumY = Math.max(minimumY, northwest.y);
    maximumY = Math.min(maximumY, southeast.y);
  }
  const result = [];
  for (let x = minimumX; x <= maximumX; x += 1)
    for (let y = minimumY; y <= maximumY; y += 1) result.push({ z: level, x, y });
  return result;
}

function evidenceOwnershipAddresses(feature, level, kind, coverageBbox) {
  if (kind === "water") return evidenceAddresses(feature, level, coverageBbox);
  const points = evidencePoints(feature);
  const longitude = points.reduce((sum, point) => sum + point.longitude, 0) / points.length;
  const latitude = points.reduce((sum, point) => sum + point.latitude, 0) / points.length;
  const address = webMercatorTile(latitude, longitude, level);
  if (Array.isArray(coverageBbox) && coverageBbox.length === 4) {
    const northwest = webMercatorTile(coverageBbox[3], coverageBbox[0], level);
    const southeast = webMercatorTile(coverageBbox[1], coverageBbox[2], level);
    address.x = Math.max(northwest.x, Math.min(southeast.x, address.x));
    address.y = Math.max(northwest.y, Math.min(southeast.y, address.y));
  }
  return [address];
}

export async function writeEvidenceTiles({
  evidence,
  outputDir,
  release,
  generatedAt,
  level,
  maximumLevel = level,
  maximumFeaturesPerTile = 20_000,
  format,
  coverageBbox
}) {
  const diagnostics = {};
  const extension = format === "json" ? "json" : "jlst";
  for (const [kind, features] of Object.entries(evidence)) {
    let groups = groupEvidence(features, level, kind, coverageBbox);
    const leaves = [];
    while (groups.size) {
      const next = new Map();
      for (const tile of groups.values()) {
        if (tile.features.length <= maximumFeaturesPerTile || tile.address.z >= maximumLevel) {
          leaves.push(tile);
          continue;
        }
        for (const feature of tile.features) {
          for (const address of evidenceOwnershipAddresses(
            feature,
            tile.address.z + 1,
            kind,
            coverageBbox
          )) {
            if (
              Math.floor(address.x / 2) !== tile.address.x ||
              Math.floor(address.y / 2) !== tile.address.y
            )
              continue;
            const key = `${address.z}/${address.x}/${address.y}`;
            const child = next.get(key) ?? { address, features: [] };
            child.features.push(feature);
            next.set(key, child);
          }
        }
      }
      groups = next;
    }
    diagnostics[kind] = [];
    for (const tile of leaves) {
      const storedFeatures =
        kind === "water"
          ? tile.features
          : [aggregateEvidenceTile(kind, tile.address, tile.features)];
      const envelope = {
        schemaVersion: SEMANTIC_SCHEMA_VERSION,
        tileFormatVersion: TILE_FORMAT_VERSION,
        kind,
        address: tile.address,
        overtureRelease: release,
        generatedAt,
        features: storedFeatures
      };
      const path = join(
        outputDir,
        kind,
        String(tile.address.z),
        String(tile.address.x),
        `${tile.address.y}.${extension}`
      );
      await mkdir(dirname(path), { recursive: true });
      const encoded =
        format === "json" ? `${JSON.stringify(envelope)}\n` : encodeSemanticTile(envelope);
      await writeFile(path, encoded);
      diagnostics[kind].push({
        address: tile.address,
        features: tile.features.length,
        storedFeatures: storedFeatures.length
      });
    }
  }
  return diagnostics;
}

function aggregateEvidenceTile(kind, address, features) {
  const categoryCounts = {};
  for (const feature of features) {
    const token = [
      feature.class,
      feature.subtype,
      feature.primaryCategory,
      ...(feature.alternateCategories ?? []),
      feature.taxonomyCategory,
      ...(feature.taxonomyHierarchy ?? [])
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    if (token) categoryCounts[token] = (categoryCounts[token] ?? 0) + 1;
  }
  const n = 2 ** address.z;
  const longitude = ((address.x + 0.5) / n) * 360 - 180;
  const mercator = Math.PI * (1 - (2 * (address.y + 0.5)) / n);
  const latitude = (Math.atan(Math.sinh(mercator)) * 180) / Math.PI;
  return {
    id: `overture-${kind}-aggregate-${address.z}-${address.x}-${address.y}`,
    theme: kind,
    geometry: { type: "Point", longitude, latitude },
    sources: [],
    aggregate: { sourceFeatureCount: features.length, categoryCounts }
  };
}

function groupEvidence(features, level, kind, coverageBbox) {
  const groups = new Map();
  for (const feature of features) {
    for (const address of evidenceOwnershipAddresses(feature, level, kind, coverageBbox)) {
      const key = `${address.z}/${address.x}/${address.y}`;
      const tile = groups.get(key) ?? { address, features: [] };
      tile.features.push(feature);
      groups.set(key, tile);
    }
  }
  return groups;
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
  maximumCoordinatesPerTile = 120000,
  maximumTrianglesPerTile = 180000,
  format
}) {
  const featureComplexity = (feature, kind) => {
    if (kind === "roads") {
      const coordinates = feature.geometry.length;
      return {
        coordinates,
        roadVertices: coordinates,
        connectors: feature.connectorRefs.length,
        ringVertices: 0,
        holes: 0,
        multiPolygons: 0,
        parts: 0,
        roadTriangles: Math.max(0, coordinates - 1) * 2,
        buildingTriangles: 0
      };
    }
    const polygons = feature.footprint.polygons;
    const ringVertices = polygons.reduce(
      (sum, polygon) =>
        sum +
        polygon.outer.length +
        polygon.holes.reduce((holeSum, hole) => holeSum + hole.length, 0),
      0
    );
    const holes = polygons.reduce((sum, polygon) => sum + polygon.holes.length, 0);
    // Roof triangulation plus wall quads; conservative enough to catch pathological rings.
    const buildingTriangles =
      Math.max(2, ringVertices - 2) + Math.max(0, ringVertices - polygons.length) * 2;
    return {
      coordinates: ringVertices,
      roadVertices: 0,
      connectors: 0,
      ringVertices,
      holes,
      multiPolygons: polygons.length > 1 ? 1 : 0,
      parts: 0,
      roadTriangles: 0,
      buildingTriangles
    };
  };
  const sumComplexity = (features, kind) =>
    features.reduce(
      (total, feature) => {
        const next = featureComplexity(feature, kind);
        for (const key of Object.keys(total)) total[key] += next[key];
        return total;
      },
      {
        coordinates: 0,
        roadVertices: 0,
        connectors: 0,
        ringVertices: 0,
        holes: 0,
        multiPolygons: 0,
        parts: 0,
        roadTriangles: 0,
        buildingTriangles: 0
      }
    );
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
        const complexity = sumComplexity(tile.features, kind);
        if (
          (tile.features.length > maximumFeaturesPerTile ||
            complexity.coordinates > maximumCoordinatesPerTile ||
            complexity.roadTriangles + complexity.buildingTriangles > maximumTrianglesPerTile) &&
          batch.level < maximumLevel
        ) {
          pending.push({ features: tile.features, level: batch.level + 1 });
        } else {
          finished.set(key, { ...tile, complexity });
        }
      }
    }
    return finished;
  };

  const roadGroups = adaptiveGroups(normalized.roads, "roads");
  const connectorIndex = new Map(
    normalized.connectors.map((connector) => [connector.id, connector])
  );
  const referencedConnectorIds = new Set(
    normalized.roads.flatMap((segment) =>
      segment.connectorRefs.map((reference) => reference.connectorId)
    )
  );
  const missingConnectorRefs = [...referencedConnectorIds].filter(
    (id) => !connectorIndex.has(id)
  ).length;
  const roads = new Map(
    [...roadGroups].map(([key, tile]) => [
      key,
      {
        address: tile.address,
        segments: tile.features,
        complexity: tile.complexity,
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
      { address: tile.address, buildings: tile.features, parts: [], complexity: tile.complexity }
    ])
  );
  const buildingTileById = new Map();
  for (const [key, tile] of buildings)
    for (const building of tile.buildings) buildingTileById.set(building.id, key);
  let orphanParts = 0;
  let attachedParts = 0;
  for (const part of normalized.parts) {
    const key = buildingTileById.get(part.buildingId);
    if (key) {
      buildings.get(key).parts.push(part);
      const partComplexity = featureComplexity(part, "buildings");
      const complexity = buildings.get(key).complexity;
      for (const field of Object.keys(complexity)) complexity[field] += partComplexity[field];
      complexity.parts += 1;
      attachedParts += 1;
    } else {
      orphanParts += 1;
    }
  }

  const tileDiagnostics = { roads: [], buildings: [] };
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
      const encoded =
        format === "json" ? `${JSON.stringify(envelope)}\n` : encodeSemanticTile(envelope);
      await writeFile(path, encoded);
      tileDiagnostics[kind].push({
        address: tile.address,
        features: kind === "roads" ? tile.segments.length : tile.buildings.length,
        bytes:
          typeof encoded === "string"
            ? new TextEncoder().encode(encoded).byteLength
            : encoded.byteLength,
        ...tile.complexity
      });
    }
  }
  return {
    roadTiles: roads.size,
    buildingTiles: buildings.size,
    missingConnectorRefs,
    attachedParts,
    orphanParts,
    complexity: {
      limits: {
        maximumFeaturesPerTile,
        maximumCoordinatesPerTile,
        maximumTrianglesPerTile
      },
      roads: tileDiagnostics.roads,
      buildings: tileDiagnostics.buildings
    },
    availableLevels: [
      ...new Set([...roads.values(), ...buildings.values()].map((tile) => tile.address.z))
    ].sort((a, b) => a - b)
  };
}
