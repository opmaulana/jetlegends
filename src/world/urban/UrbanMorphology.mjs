import { stableUrbanSeed } from "./UrbanSeeds.mjs";

const METERS_PER_DEGREE_LATITUDE = 110_540;
const METERS_PER_DEGREE_LONGITUDE = 111_320;

function finite(value, fallback = 0) {
  return Number.isFinite(value) ? Number(value) : fallback;
}

function samePoint(left, right) {
  return left && right && left.longitude === right.longitude && left.latitude === right.latitude;
}

function geoPoint(input) {
  if (Array.isArray(input)) {
    const longitude = Number(input[0]);
    const latitude = Number(input[1]);
    return Number.isFinite(longitude) && Number.isFinite(latitude)
      ? { longitude, latitude }
      : undefined;
  }
  const longitude = Number(input?.longitude);
  const latitude = Number(input?.latitude);
  return Number.isFinite(longitude) && Number.isFinite(latitude)
    ? { longitude, latitude }
    : undefined;
}

function cleanRing(input) {
  if (!Array.isArray(input)) return [];
  const ring = input.map(geoPoint).filter(Boolean);
  if (ring.length > 1 && samePoint(ring[0], ring.at(-1))) ring.pop();
  return ring.length >= 3 ? ring : [];
}

/** Accept both runtime BuildingFootprint and compiler GeoJSON. */
export function urbanPolygons(input) {
  const footprint = input?.footprint ?? input;
  if (Array.isArray(footprint?.polygons)) {
    return footprint.polygons
      .map((polygon) => ({
        outer: cleanRing(polygon?.outer),
        holes: (polygon?.holes ?? []).map(cleanRing).filter((ring) => ring.length >= 3)
      }))
      .filter((polygon) => polygon.outer.length >= 3);
  }
  const geometry = input?.geometry ?? footprint;
  const inputs =
    geometry?.type === "Polygon"
      ? [geometry.coordinates]
      : geometry?.type === "MultiPolygon"
        ? geometry.coordinates
        : [];
  return (inputs ?? [])
    .map((polygon) => ({
      outer: cleanRing(polygon?.[0]),
      holes: (polygon?.slice?.(1) ?? []).map(cleanRing).filter((ring) => ring.length >= 3)
    }))
    .filter((polygon) => polygon.outer.length >= 3);
}

function ringAreaAndPerimeter(ring, longitude, latitude) {
  const cosLatitude = Math.max(0.01, Math.cos((latitude * Math.PI) / 180));
  const points = ring.map((point) => ({
    x: (point.longitude - longitude) * METERS_PER_DEGREE_LONGITUDE * cosLatitude,
    y: (point.latitude - latitude) * METERS_PER_DEGREE_LATITUDE
  }));
  let twiceArea = 0;
  let perimeter = 0;
  let centroidXNumerator = 0;
  let centroidYNumerator = 0;
  for (let index = 0; index < points.length; index += 1) {
    const point = points[index];
    const next = points[(index + 1) % points.length];
    const cross = point.x * next.y - next.x * point.y;
    twiceArea += cross;
    centroidXNumerator += (point.x + next.x) * cross;
    centroidYNumerator += (point.y + next.y) * cross;
    perimeter += Math.hypot(next.x - point.x, next.y - point.y);
  }
  const area = Math.abs(twiceArea) * 0.5;
  const centroid =
    Math.abs(twiceArea) > 1e-9
      ? {
          x: centroidXNumerator / (3 * twiceArea),
          y: centroidYNumerator / (3 * twiceArea)
        }
      : {
          x: points.reduce((sum, point) => sum + point.x, 0) / Math.max(1, points.length),
          y: points.reduce((sum, point) => sum + point.y, 0) / Math.max(1, points.length)
        };
  return { area, perimeter, points, centroid };
}

function principalEnvelope(points) {
  if (points.length === 0) {
    return { width: 0, depth: 0, heading: 0 };
  }
  const meanX = points.reduce((sum, point) => sum + point.x, 0) / points.length;
  const meanY = points.reduce((sum, point) => sum + point.y, 0) / points.length;
  let xx = 0;
  let yy = 0;
  let xy = 0;
  for (const point of points) {
    const x = point.x - meanX;
    const y = point.y - meanY;
    xx += x * x;
    yy += y * y;
    xy += x * y;
  }
  let heading = 0.5 * Math.atan2(2 * xy, xx - yy);
  const project = (angle) => {
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const rotated = points.map((point) => ({
      along: point.x * cos + point.y * sin,
      across: -point.x * sin + point.y * cos
    }));
    return {
      width:
        Math.max(...rotated.map((point) => point.along)) -
        Math.min(...rotated.map((point) => point.along)),
      depth:
        Math.max(...rotated.map((point) => point.across)) -
        Math.min(...rotated.map((point) => point.across))
    };
  };
  let envelope = project(heading);
  if (envelope.depth > envelope.width) {
    heading += Math.PI * 0.5;
    envelope = { width: envelope.depth, depth: envelope.width };
  }
  return { ...envelope, heading };
}

export function measureUrbanFootprint(input) {
  const polygons = urbanPolygons(input);
  const outerPoints = polygons.flatMap((polygon) => polygon.outer);
  const allPoints = polygons.flatMap((polygon) => [polygon.outer, ...polygon.holes]).flat();
  const referenceLongitude =
    allPoints.reduce((sum, point) => sum + point.longitude, 0) / Math.max(1, allPoints.length);
  const referenceLatitude =
    allPoints.reduce((sum, point) => sum + point.latitude, 0) / Math.max(1, allPoints.length);
  let areaSquareMeters = 0;
  let perimeterMeters = 0;
  let centroidXMoment = 0;
  let centroidYMoment = 0;
  const localOuterPoints = [];
  let holeCount = 0;
  for (const polygon of polygons) {
    const outer = ringAreaAndPerimeter(polygon.outer, referenceLongitude, referenceLatitude);
    areaSquareMeters += outer.area;
    centroidXMoment += outer.centroid.x * outer.area;
    centroidYMoment += outer.centroid.y * outer.area;
    perimeterMeters += outer.perimeter;
    localOuterPoints.push(...outer.points);
    for (const hole of polygon.holes) {
      const measured = ringAreaAndPerimeter(hole, referenceLongitude, referenceLatitude);
      areaSquareMeters -= measured.area;
      centroidXMoment -= measured.centroid.x * measured.area;
      centroidYMoment -= measured.centroid.y * measured.area;
      perimeterMeters += measured.perimeter;
      holeCount += 1;
    }
  }
  areaSquareMeters = Math.max(0, areaSquareMeters);
  const centroidX =
    areaSquareMeters > 1e-9
      ? centroidXMoment / areaSquareMeters
      : localOuterPoints.reduce((sum, point) => sum + point.x, 0) /
        Math.max(1, localOuterPoints.length);
  const centroidY =
    areaSquareMeters > 1e-9
      ? centroidYMoment / areaSquareMeters
      : localOuterPoints.reduce((sum, point) => sum + point.y, 0) /
        Math.max(1, localOuterPoints.length);
  const cosLatitude = Math.max(0.01, Math.cos((referenceLatitude * Math.PI) / 180));
  const longitude = referenceLongitude + centroidX / (METERS_PER_DEGREE_LONGITUDE * cosLatitude);
  const latitude = referenceLatitude + centroidY / METERS_PER_DEGREE_LATITUDE;
  const envelope = principalEnvelope(localOuterPoints);
  const widthMeters = Math.max(0, envelope.width);
  const depthMeters = Math.max(0, envelope.depth);
  const boxArea = Math.max(1e-6, widthMeters * depthMeters);
  const aspectRatio = widthMeters / Math.max(1e-6, depthMeters);
  const compactness =
    perimeterMeters > 0
      ? Math.max(0, Math.min(1, (4 * Math.PI * areaSquareMeters) / perimeterMeters ** 2))
      : 0;
  return {
    longitude: finite(longitude),
    latitude: finite(latitude),
    areaSquareMeters,
    perimeterMeters,
    widthMeters,
    depthMeters,
    headingRadians: finite(envelope.heading),
    aspectRatio,
    compactness,
    envelopeFill: Math.max(0, Math.min(1, areaSquareMeters / boxArea)),
    polygonCount: polygons.length,
    holeCount,
    vertexCount: outerPoints.length + polygons.flatMap((polygon) => polygon.holes).flat().length
  };
}

export function urbanBuildingUseClass(building) {
  const explicit = String(building?.archetype ?? "").toLowerCase();
  if (explicit && explicit !== "unknown") return explicit;
  const text = String(building?.buildingClass ?? building?.class ?? building?.subtype ?? "")
    .toLowerCase()
    .replaceAll("_", "-");
  const table = [
    ["residential", ["house", "residential", "apartment", "terrace", "detached"]],
    ["office", ["office", "commercial"]],
    ["mixed-use", ["mixed-use", "mixed"]],
    ["hotel", ["hotel", "motel", "hostel"]],
    ["retail", ["retail", "shop", "mall", "supermarket"]],
    ["industrial", ["industrial", "factory", "manufactur"]],
    ["warehouse", ["warehouse", "storage", "hangar"]],
    ["civic", ["civic", "government", "public"]],
    ["hospital", ["hospital", "clinic", "healthcare"]],
    ["education", ["school", "college", "university", "education"]],
    ["transport", ["terminal", "station", "airport", "transport"]],
    ["agricultural", ["agricultural", "barn", "farm", "greenhouse"]],
    ["religious", ["church", "mosque", "temple", "synagogue", "religious"]],
    ["utility", ["utility", "power", "water-tower"]]
  ];
  return table.find(([, words]) => words.some((word) => text.includes(word)))?.[0] ?? "unknown";
}

export function urbanBuildingHeight(building) {
  const height = Number(building?.heightMeters ?? building?.height);
  if (height > 0) return height;
  const floors = Number(building?.numFloors ?? building?.num_floors);
  const useClass = urbanBuildingUseClass(building);
  const floorHeight =
    useClass === "office"
      ? 3.65
      : useClass === "warehouse"
        ? 6.5
        : useClass === "industrial"
          ? 5.5
          : useClass === "retail"
            ? 4.2
            : 3.2;
  if (floors > 0) return floors * floorHeight;
  return Math.max(
    3.5,
    (1 + (stableUrbanSeed(String(building?.id ?? "unknown")) % 4)) * floorHeight
  );
}

function partHeight(part) {
  return Number(part?.heightMeters ?? part?.height ?? 0);
}

export function classifyUrbanMorphology(
  building,
  metrics = measureUrbanFootprint(building),
  context = {}
) {
  if (context.landmark) return "landmark";
  const useClass = urbanBuildingUseClass(building);
  const height = urbanBuildingHeight(building);
  const parts = building?.parts ?? [];
  const partHeights = parts.map(partHeight).filter((value) => value > 0);
  const tallestPart = Math.max(0, ...partHeights);
  const shortestPart = Math.min(...partHeights.filter((value) => value > 0), tallestPart || 0);
  const skylinePercentile = finite(context.localSkylinePercentile);

  if (height >= 300 || skylinePercentile >= 0.999) return "supertall";
  if (["civic", "hospital", "education", "religious", "transport"].includes(useClass)) {
    return "civic";
  }
  if (["warehouse", "industrial", "agricultural", "utility"].includes(useClass)) {
    return useClass === "warehouse" || metrics.aspectRatio >= 2.2 ? "warehouse" : "industrial";
  }
  if (useClass === "hotel") return height >= 45 ? "hotel" : "slab";
  if (useClass === "mixed-use") return height >= 45 ? "podium-tower" : "mixed-use";
  if (metrics.holeCount > 0) return "courtyard";
  if (parts.length >= 2 && tallestPart >= Math.max(45, shortestPart * 1.8)) {
    return shortestPart > 0 && shortestPart <= tallestPart * 0.45
      ? "podium-tower"
      : "setback-tower";
  }
  if (height >= 90) return useClass === "office" ? "office-tower" : "point-tower";
  if (height >= 45) return metrics.aspectRatio >= 2.8 ? "slab" : "point-tower";
  if (metrics.aspectRatio >= 4 && metrics.areaSquareMeters >= 500 && height >= 20) return "slab";
  if (metrics.envelopeFill < 0.72 || metrics.polygonCount > 1 || metrics.vertexCount >= 12) {
    return metrics.areaSquareMeters >= 900 ? "perimeter-block" : "mixed-use";
  }
  if (metrics.areaSquareMeters <= 420 && height <= 18) return "detached-lowrise";
  if (metrics.aspectRatio >= 2.2 && height <= 30) return "row-building";
  if (height >= 22 || metrics.areaSquareMeters >= 1_600) return "perimeter-block";
  return "detached-lowrise";
}
