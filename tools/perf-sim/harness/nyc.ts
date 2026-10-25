/**
 * Deterministic Manhattan-grid world at Overture density.
 *
 * The checked-in semantic fixture is a few kilobytes; the NYC pack the frame
 * drops were measured on (25,432 roads, 41,001 connectors, 28,523 buildings)
 * is a build artifact outside Git. This generator reproduces its structure —
 * a 29°-rotated street grid, avenue/street/service/footway mix, block-split
 * segments joined by connectors, rectangular footprints at real heights — so
 * every probe runs the game's own code on representative input.
 */
import type { RoadClass, RoadConnector, RoadGraphTile, RoadSegment } from "../../../src/world/roads";
import type { BuildingGraphTile, SemanticBuilding } from "../../../src/world/buildings";

export const MIDTOWN = { latitude: 40.758, longitude: -73.985 };
/** Manhattan's street grid runs 29° east of true north. */
const GRID_ROTATION = (29 * Math.PI) / 180;
const METERS_PER_DEGREE_LAT = 110_540;

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Local grid metres (along avenue = y, along street = x) to geodetic. */
export function gridToGeo(x: number, y: number, origin = MIDTOWN): { latitude: number; longitude: number } {
  const east = x * Math.cos(GRID_ROTATION) + y * Math.sin(GRID_ROTATION);
  const north = -x * Math.sin(GRID_ROTATION) + y * Math.cos(GRID_ROTATION);
  const metersPerDegreeLon = 111_320 * Math.cos((origin.latitude * Math.PI) / 180);
  return {
    latitude: origin.latitude + north / METERS_PER_DEGREE_LAT,
    longitude: origin.longitude + east / metersPerDegreeLon
  };
}

export interface LocalSegment {
  segment: RoadSegment;
  /** Same vertices in local east/north metres, for the GPU rasteriser. */
  local: { east: number; north: number }[];
  widthMeters: number;
}

const AVENUE_SPACING = 260;
const STREET_SPACING = 80;

function widthFor(roadClass: RoadClass): number {
  switch (roadClass) {
    case "motorway":
      return 24;
    case "primary":
      return 18;
    case "secondary":
      return 14;
    case "tertiary":
      return 11;
    case "residential":
      return 9;
    case "service":
      return 5;
    default:
      return 3;
  }
}

/**
 * Road network for a square of side `extentMeters` centred on `centre` (grid
 * metres). Segments are split at every intersection and carry 2–5 vertices,
 * matching Overture's block-level segmentation.
 */
export function manhattanRoads(
  extentMeters: number,
  seed = 1,
  centre = { x: 0, y: 0 }
): { tile: RoadGraphTile; local: LocalSegment[] } {
  const random = mulberry32(seed);
  const segments: RoadSegment[] = [];
  const connectors: RoadConnector[] = [];
  const local: LocalSegment[] = [];
  const half = extentMeters / 2;
  const connectorIds = new Map<string, string>();
  const connectorAt = (x: number, y: number): string => {
    const key = `${Math.round(x)}:${Math.round(y)}`;
    let id = connectorIds.get(key);
    if (!id) {
      id = `c${connectorIds.size}`;
      connectorIds.set(key, id);
      connectors.push({ id, ...gridToGeo(x, y) });
    }
    return id;
  };
  const push = (roadClass: RoadClass, points: { x: number; y: number }[]) => {
    const id = `s${segments.length}`;
    const width = widthFor(roadClass);
    const geometry = points.map((point) => gridToGeo(point.x, point.y));
    const segment: RoadSegment = {
      id,
      geometry,
      roadClass,
      sourceIds: [{ dataset: "Overture", recordId: id }],
      connectorRefs: [
        { connectorId: connectorAt(points[0].x, points[0].y), at: 0 },
        { connectorId: connectorAt(points.at(-1)!.x, points.at(-1)!.y), at: 1 }
      ],
      widthRules: [{ value: width }],
      surfaceRules: [{ value: "asphalt" }],
      direction: random() < 0.6 ? "forward" : "both",
      widthConfidence: "source"
    };
    segments.push(segment);
    local.push({
      segment,
      widthMeters: width,
      local: points.map((point) => {
        const east = point.x * Math.cos(GRID_ROTATION) + point.y * Math.sin(GRID_ROTATION);
        const north = -point.x * Math.sin(GRID_ROTATION) + point.y * Math.cos(GRID_ROTATION);
        return { east, north };
      })
    });
  };
  const polyline = (ax: number, ay: number, bx: number, by: number) => {
    const count = 2 + Math.floor(random() * 4);
    return Array.from({ length: count }, (_, index) => {
      const t = index / (count - 1);
      const jitter = index === 0 || index === count - 1 ? 0 : (random() - 0.5) * 2;
      return { x: ax + (bx - ax) * t + jitter, y: ay + (by - ay) * t + jitter };
    });
  };
  const x0 = centre.x - half;
  const y0 = centre.y - half;
  for (let x = x0; x <= centre.x + half; x += AVENUE_SPACING) {
    const avenueIndex = Math.round((x - x0) / AVENUE_SPACING);
    const avenueClass: RoadClass =
      avenueIndex % 9 === 0 ? "motorway" : avenueIndex % 2 === 0 ? "primary" : "secondary";
    for (let y = y0; y < centre.y + half; y += STREET_SPACING) {
      push(avenueClass, polyline(x, y, x, y + STREET_SPACING));
    }
  }
  for (let y = y0; y <= centre.y + half; y += STREET_SPACING) {
    const streetIndex = Math.round((y - y0) / STREET_SPACING);
    const streetClass: RoadClass = streetIndex % 10 === 0 ? "tertiary" : "residential";
    for (let x = x0; x < centre.x + half; x += AVENUE_SPACING) {
      push(streetClass, polyline(x, y, x + AVENUE_SPACING, y));
      // Mid-block service lanes and pedestrian paths: Overture's dense tail.
      if (random() < 0.3) push("service", polyline(x + 90, y, x + 90, y + STREET_SPACING * 0.6));
      if (random() < 0.9) push("footway", polyline(x + 20, y + 4, x + 240, y + 4));
      if (random() < 0.9) push("footway", polyline(x + 20, y - 4, x + 240, y - 4));
    }
  }
  return { tile: { segments, connectors }, local };
}

/**
 * `count` rectangular buildings packed into blocks around `centre`, with
 * Manhattan-like height distribution (mostly 15–60 m, a tail to 300 m).
 */
export function manhattanBuildings(count: number, seed = 7, centre = { x: 0, y: 0 }): BuildingGraphTile {
  const random = mulberry32(seed);
  const buildings: SemanticBuilding[] = [];
  const perBlock = 18;
  const blocksPerRow = Math.ceil(Math.sqrt(count / perBlock));
  for (let index = 0; index < count; index += 1) {
    const block = Math.floor(index / perBlock);
    const slot = index % perBlock;
    const bx = centre.x + (block % blocksPerRow) * AVENUE_SPACING - (blocksPerRow * AVENUE_SPACING) / 2;
    const by = centre.y + Math.floor(block / blocksPerRow) * STREET_SPACING - (blocksPerRow * STREET_SPACING) / 2;
    const x = bx + 12 + (slot % 9) * 26;
    const y = by + 10 + Math.floor(slot / 9) * 30;
    const w = 14 + random() * 10;
    const d = 16 + random() * 10;
    const corners = [
      [x, y],
      [x + w, y],
      [x + w, y + d],
      [x, y + d],
      [x, y]
    ].map(([cx, cy]) => gridToGeo(cx, cy));
    const tall = random();
    const height = tall > 0.985 ? 150 + random() * 200 : tall > 0.85 ? 60 + random() * 90 : 12 + random() * 45;
    buildings.push({
      id: `b${seed}-${index}`,
      footprint: { type: "Polygon", polygons: [{ outer: corners }] },
      sources: [
        random() < 0.5
          ? { dataset: "OpenStreetMap", recordId: `w${100_000 + index}` }
          : { dataset: "Microsoft ML Buildings", recordId: `m${index}` }
      ],
      archetype: tall > 0.85 ? "office" : random() < 0.7 ? "residential" : "retail",
      heightMeters: height,
      numFloors: Math.max(1, Math.round(height / 3.4)),
      roof: { shape: "flat" },
      semanticConfidence: 0.9
    });
  }
  return { buildings, parts: [] };
}
