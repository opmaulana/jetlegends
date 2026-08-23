import { measureUrbanFootprint, urbanBuildingHeight } from "./UrbanMorphology.mjs";

export const DEFAULT_LANDMARK_DEFINITIONS = Object.freeze([
  {
    canonicalId: "burj-khalifa",
    name: "Burj Khalifa",
    aliases: ["Burj Dubai"],
    longitude: 55.274376,
    latitude: 25.197197,
    matchRadiusMeters: 120,
    renderPolicy: "SOURCE_GEOMETRY",
    exclusionRadiusMeters: 130,
    importance: 1,
    maxVisibleDistanceMeters: 90_000,
    expectedHeightMeters: 828,
    heightToleranceRatio: 0.3,
    footprintAreaRangeSquareMeters: [1_000, 35_000]
  },
  {
    canonicalId: "london-eye",
    sourceIds: ["81f82996-243f-4ab3-85c2-d2c72d863dd6"],
    name: "London Eye",
    aliases: ["Millennium Wheel"],
    longitude: -0.1196,
    latitude: 51.5033,
    matchRadiusMeters: 130,
    renderPolicy: "SOURCE_GEOMETRY",
    exclusionRadiusMeters: 110,
    importance: 1,
    maxVisibleDistanceMeters: 45_000,
    expectedHeightMeters: 135,
    heightToleranceRatio: 0.35
  },
  {
    canonicalId: "eiffel-tower",
    name: "Eiffel Tower",
    aliases: ["Tour Eiffel"],
    longitude: 2.2945,
    latitude: 48.8584,
    matchRadiusMeters: 140,
    renderPolicy: "SOURCE_GEOMETRY",
    exclusionRadiusMeters: 120,
    importance: 1,
    maxVisibleDistanceMeters: 65_000,
    expectedHeightMeters: 330,
    heightToleranceRatio: 0.25,
    footprintAreaRangeSquareMeters: [1_000, 35_000]
  },
  {
    canonicalId: "empire-state-building",
    sourceIds: ["0e8abfe5-a7f3-4e8e-b6f0-db1fb0bb5b0c"],
    name: "Empire State Building",
    aliases: ["Empire State"],
    longitude: -73.9857,
    latitude: 40.7484,
    matchRadiusMeters: 110,
    renderPolicy: "SOURCE_GEOMETRY",
    exclusionRadiusMeters: 105,
    importance: 1,
    maxVisibleDistanceMeters: 60_000,
    expectedHeightMeters: 381,
    heightToleranceRatio: 0.25,
    footprintAreaRangeSquareMeters: [2_000, 18_000]
  },
  {
    canonicalId: "one-world-trade-center",
    sourceIds: ["619188bb-d1a3-4dae-9399-b971a791a5d4"],
    name: "One World Trade Center",
    aliases: ["Freedom Tower", "1 World Trade Center"],
    longitude: -74.0134,
    latitude: 40.7127,
    matchRadiusMeters: 120,
    renderPolicy: "SOURCE_GEOMETRY",
    exclusionRadiusMeters: 120,
    importance: 1,
    maxVisibleDistanceMeters: 70_000,
    expectedHeightMeters: 541,
    heightToleranceRatio: 0.28,
    footprintAreaRangeSquareMeters: [1_500, 18_000]
  },
  {
    canonicalId: "petronas-towers",
    name: "Petronas Towers",
    aliases: ["Petronas Twin Towers"],
    longitude: 101.7117,
    latitude: 3.1579,
    matchRadiusMeters: 180,
    renderPolicy: "SOURCE_GEOMETRY",
    exclusionRadiusMeters: 180,
    importance: 1,
    maxVisibleDistanceMeters: 70_000,
    expectedHeightMeters: 452,
    heightToleranceRatio: 0.3,
    footprintAreaRangeSquareMeters: [1_000, 30_000]
  },
  {
    canonicalId: "marina-bay-sands",
    name: "Marina Bay Sands",
    aliases: ["Marina Bay Sands Hotel"],
    longitude: 103.8607,
    latitude: 1.2834,
    matchRadiusMeters: 260,
    renderPolicy: "SOURCE_GEOMETRY",
    exclusionRadiusMeters: 280,
    importance: 1,
    maxVisibleDistanceMeters: 55_000,
    expectedHeightMeters: 207,
    heightToleranceRatio: 0.35,
    footprintAreaRangeSquareMeters: [10_000, 160_000]
  },
  {
    canonicalId: "tokyo-skytree",
    name: "Tokyo Skytree",
    aliases: ["Tokyo Sky Tree"],
    longitude: 139.8107,
    latitude: 35.7101,
    matchRadiusMeters: 120,
    renderPolicy: "SOURCE_GEOMETRY",
    exclusionRadiusMeters: 115,
    importance: 1,
    maxVisibleDistanceMeters: 80_000,
    expectedHeightMeters: 634,
    heightToleranceRatio: 0.25,
    footprintAreaRangeSquareMeters: [700, 20_000]
  },
  {
    canonicalId: "cn-tower",
    name: "CN Tower",
    aliases: ["Canadian National Tower"],
    longitude: -79.3871,
    latitude: 43.6426,
    matchRadiusMeters: 120,
    renderPolicy: "SOURCE_GEOMETRY",
    exclusionRadiusMeters: 115,
    importance: 1,
    maxVisibleDistanceMeters: 70_000,
    expectedHeightMeters: 553,
    heightToleranceRatio: 0.25,
    footprintAreaRangeSquareMeters: [700, 20_000]
  }
]);

function normalizedName(value) {
  return String(value ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function distanceMeters(leftLongitude, leftLatitude, rightLongitude, rightLatitude) {
  const toRadians = Math.PI / 180;
  const latitudeDelta = (rightLatitude - leftLatitude) * toRadians;
  const longitudeDelta = (rightLongitude - leftLongitude) * toRadians;
  const a =
    Math.sin(latitudeDelta * 0.5) ** 2 +
    Math.cos(leftLatitude * toRadians) *
      Math.cos(rightLatitude * toRadians) *
      Math.sin(longitudeDelta * 0.5) ** 2;
  return 12_742_000 * Math.asin(Math.min(1, Math.sqrt(a)));
}

function candidateSourceIds(building) {
  const values = new Set([String(building?.id ?? "")]);
  const sourceValue = building?.sources ?? building?.source ?? [];
  const sourceList = Array.isArray(sourceValue) ? sourceValue : [sourceValue];
  for (const source of sourceList) {
    const recordId = source?.recordId ?? source?.record_id;
    if (!recordId) continue;
    values.add(String(recordId));
    values.add(`${source?.dataset ?? "Overture"}:${recordId}`);
  }
  return new Set([...values].filter(Boolean).map((value) => value.toLowerCase()));
}

function heightMatches(definition, building) {
  if (!definition.expectedHeightMeters) return false;
  const actual = urbanBuildingHeight(building);
  const tolerance = definition.heightToleranceRatio ?? 0.25;
  return (
    Math.abs(actual - definition.expectedHeightMeters) / definition.expectedHeightMeters <=
    tolerance
  );
}

function footprintMatches(definition, metrics) {
  const range = definition.footprintAreaRangeSquareMeters;
  return !range || (metrics.areaSquareMeters >= range[0] && metrics.areaSquareMeters <= range[1]);
}

export function matchLandmark(building, definitions = DEFAULT_LANDMARK_DEFINITIONS) {
  const metrics = measureUrbanFootprint(building);
  const sources = candidateSourceIds(building);
  const name = normalizedName(building?.name ?? building?.names?.primary);
  for (const definition of definitions) {
    if (
      (definition.sourceIds ?? []).some((sourceId) => sources.has(String(sourceId).toLowerCase()))
    ) {
      return { definition, confidence: 1, matchMethod: "source-id", distanceMeters: 0 };
    }
    const distance = distanceMeters(
      metrics.longitude,
      metrics.latitude,
      definition.longitude,
      definition.latitude
    );
    if (distance > definition.matchRadiusMeters) continue;
    const aliases = [definition.name, ...(definition.aliases ?? [])].map(normalizedName);
    if (name && aliases.some((alias) => name === alias || name.includes(alias))) {
      return {
        definition,
        confidence: Math.max(0.82, 1 - distance / (definition.matchRadiusMeters * 5)),
        matchMethod: "name-coordinate",
        distanceMeters: distance
      };
    }
    // Geometry fallback is deliberately much tighter than the named match.
    // It exists for legacy source tiles whose compiler dropped names, not as a
    // general "nearest tall building" heuristic.
    if (
      !name &&
      distance <= Math.min(45, definition.matchRadiusMeters * 0.4) &&
      heightMatches(definition, building) &&
      footprintMatches(definition, metrics)
    ) {
      return {
        definition,
        confidence: Math.max(0.72, 0.9 - distance / 250),
        matchMethod: "geometry-coordinate",
        distanceMeters: distance
      };
    }
  }
  return undefined;
}

export class LandmarkRegistry {
  constructor(definitions = DEFAULT_LANDMARK_DEFINITIONS) {
    const ids = new Set();
    this.definitions = definitions.map((definition) => {
      if (!definition.canonicalId || ids.has(definition.canonicalId)) {
        throw new Error(`Duplicate or missing landmark id ${definition.canonicalId}.`);
      }
      ids.add(definition.canonicalId);
      return Object.freeze({ ...definition });
    });
  }

  match(building) {
    return matchLandmark(building, this.definitions);
  }

  definition(canonicalId) {
    return this.definitions.find((entry) => entry.canonicalId === canonicalId);
  }

  excludesGenericAt(longitude, latitude, activeCanonicalIds, candidateCanonicalId) {
    const active =
      activeCanonicalIds instanceof Set ? activeCanonicalIds : new Set(activeCanonicalIds ?? []);
    return this.definitions.some(
      (definition) =>
        definition.canonicalId !== candidateCanonicalId &&
        active.has(definition.canonicalId) &&
        distanceMeters(longitude, latitude, definition.longitude, definition.latitude) <=
          definition.exclusionRadiusMeters
    );
  }
}

export const defaultLandmarkRegistry = new LandmarkRegistry();
