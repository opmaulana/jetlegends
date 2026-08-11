import type {
  BuildingArchetype,
  BuildingFootprint,
  BuildingPolygon,
  BuildingRoofDescriptor,
  BuildingScale,
  SemanticBuilding
} from "./BuildingGraph";
import type { GeoPoint } from "../roads";

const ARCHETYPE_WORDS: Readonly<Record<BuildingArchetype, readonly string[]>> = {
  residential: [
    "residential",
    "apartments",
    "apartment",
    "house",
    "detached",
    "terrace",
    "dormitory"
  ],
  office: ["office", "commercial"],
  "mixed-use": ["mixed", "mixed_use", "mixed-use"],
  hotel: ["hotel", "motel", "hostel"],
  retail: ["retail", "supermarket", "mall", "shop"],
  industrial: ["industrial", "factory", "manufacture"],
  warehouse: ["warehouse", "storage", "hangar"],
  civic: ["civic", "government", "public"],
  hospital: ["hospital", "clinic", "healthcare"],
  education: ["school", "college", "university", "education"],
  transport: ["transport", "terminal", "station", "airport"],
  agricultural: ["agricultural", "barn", "farm", "greenhouse"],
  religious: ["religious", "church", "mosque", "temple", "synagogue"],
  utility: ["utility", "power", "water_tower"],
  unknown: []
};

const FLOOR_HEIGHT: Readonly<Record<BuildingArchetype, number>> = {
  residential: 3.05,
  office: 3.65,
  "mixed-use": 3.35,
  hotel: 3.2,
  retail: 4.2,
  industrial: 5.5,
  warehouse: 6.5,
  civic: 3.7,
  hospital: 3.65,
  education: 3.45,
  transport: 4.8,
  agricultural: 4.2,
  religious: 4.5,
  utility: 4.0,
  unknown: 3.2
};

function samePoint(left: GeoPoint, right: GeoPoint): boolean {
  return (
    Math.abs(left.latitude - right.latitude) < 1e-9 &&
    Math.abs(left.longitude - right.longitude) < 1e-9
  );
}

function signedArea(ring: readonly GeoPoint[]): number {
  let area = 0;
  for (let index = 0; index < ring.length - 1; index += 1) {
    area +=
      ring[index].longitude * ring[index + 1].latitude -
      ring[index + 1].longitude * ring[index].latitude;
  }
  return area * 0.5;
}

export function normalizeBuildingRing(
  input: readonly GeoPoint[],
  clockwise = false
): readonly GeoPoint[] | undefined {
  const ring: GeoPoint[] = [];
  for (const point of input) {
    if (!Number.isFinite(point.latitude) || !Number.isFinite(point.longitude)) continue;
    if (!ring.at(-1) || !samePoint(ring.at(-1)!, point)) ring.push({ ...point });
  }
  if (ring.length > 1 && samePoint(ring[0], ring.at(-1)!)) ring.pop();
  if (ring.length < 3) return undefined;
  const cleaned: GeoPoint[] = [];
  for (let index = 0; index < ring.length; index += 1) {
    const previous = ring[(index - 1 + ring.length) % ring.length];
    const point = ring[index];
    const next = ring[(index + 1) % ring.length];
    const cross =
      (point.longitude - previous.longitude) * (next.latitude - point.latitude) -
      (point.latitude - previous.latitude) * (next.longitude - point.longitude);
    if (Math.abs(cross) > 1e-13 || samePoint(previous, next)) cleaned.push(point);
  }
  if (cleaned.length < 3) return undefined;
  cleaned.push({ ...cleaned[0] });
  const isClockwise = signedArea(cleaned) < 0;
  if (isClockwise !== clockwise) cleaned.reverse();
  return cleaned;
}

export function normalizeBuildingFootprint(
  footprint: BuildingFootprint
): BuildingFootprint | undefined {
  const polygons: BuildingPolygon[] = [];
  for (const polygon of footprint.polygons) {
    const outer = normalizeBuildingRing(polygon.outer, false);
    if (!outer) continue;
    const holes = (polygon.holes ?? [])
      .map((hole) => normalizeBuildingRing(hole, true))
      .filter((hole): hole is readonly GeoPoint[] => hole !== undefined);
    polygons.push({ outer, holes });
  }
  if (polygons.length === 0) return undefined;
  return { type: polygons.length > 1 ? "MultiPolygon" : "Polygon", polygons };
}

export function classifyBuilding(value?: string): BuildingArchetype {
  const normalized = (value ?? "").toLowerCase();
  for (const [archetype, words] of Object.entries(ARCHETYPE_WORDS)) {
    if (words.some((word) => normalized.includes(word))) return archetype as BuildingArchetype;
  }
  return "unknown";
}

function deterministic01(id: string): number {
  let hash = 0x811c9dc5;
  for (const character of id) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) / 0xffffffff;
}

export function inferBuildingDimensions(building: SemanticBuilding): {
  heightMeters: number;
  numFloors: number;
  inferredHeight: boolean;
  inferredFloors: boolean;
} {
  const floorHeight = FLOOR_HEIGHT[building.archetype];
  if (building.heightMeters && building.heightMeters > 0) {
    return {
      heightMeters: building.heightMeters,
      numFloors: building.numFloors ?? Math.max(1, Math.round(building.heightMeters / floorHeight)),
      inferredHeight: false,
      inferredFloors: building.numFloors === undefined
    };
  }
  if (building.numFloors && building.numFloors > 0) {
    return {
      heightMeters: building.numFloors * floorHeight,
      numFloors: building.numFloors,
      inferredHeight: true,
      inferredFloors: false
    };
  }
  const fallbackFloors =
    building.archetype === "industrial" || building.archetype === "warehouse"
      ? 1
      : 1 + Math.floor(deterministic01(building.id) * 4);
  return {
    heightMeters: Math.max(3.5, fallbackFloors * floorHeight),
    numFloors: fallbackFloors,
    inferredHeight: true,
    inferredFloors: true
  };
}

export function buildingScale(heightMeters: number): BuildingScale {
  if (heightMeters <= 8) return "small";
  if (heightMeters < 18) return "low-rise";
  if (heightMeters < 50) return "mid-rise";
  if (heightMeters <= 150) return "high-rise";
  return "supertall";
}

export function resolveRoof(building: SemanticBuilding): BuildingRoofDescriptor {
  if (building.roof) return building.roof;
  const { heightMeters } = inferBuildingDimensions(building);
  const scale = buildingScale(heightMeters);
  if (scale === "high-rise" || scale === "supertall" || building.archetype === "office") {
    return { shape: "flat", inferred: true };
  }
  const roll = deterministic01(`${building.id}:roof`);
  return { shape: roll < 0.48 ? "gabled" : roll < 0.68 ? "hipped" : "flat", inferred: true };
}
