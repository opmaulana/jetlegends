/**
 * Static GPU buffers for one cell of the night city: street lamps and traffic.
 *
 * Everything that used to change per frame on the CPU becomes a uniform:
 * lamp density is a per-lamp stable rank compared with a threshold, traffic
 * time-of-day selection is the same pure rule `trafficStreamSelected` applies,
 * and vehicles move along a packed path texture in the vertex shader. A cell
 * is built once (in a worker, from immutable road leaves and resident ground
 * heights) and then costs only its draw call. Pure and worker-safe.
 */
import type { SemanticTileAddress } from "../semantic/SemanticWorld";
import type { RoadGraphTile, RoadSegment } from "../roads/RoadGraph";
import { deterministicRoadLightFixtures, roadStableUnit } from "../roads/RoadNightLighting";
import { trafficStreamCandidates } from "../roads/RoadTrafficSystem";
import { mercatorTileBounds } from "../roads/RoadLeafAddressing";
import { mercatorX, mercatorY } from "../roads/RoadLeafPack";
import { isPavedTransport, resolveRoadWidth } from "../roads/RoadSemantics";

export interface GroundSampler {
  sample(longitude: number, latitude: number): number | undefined;
}

export interface LightFieldCellInput {
  cell: SemanticTileAddress;
  features: readonly RoadGraphTile[];
  ground: GroundSampler;
  settlementIntensity: number;
  regionalEmission: number;
  traffic: boolean;
}

/** Texels per path-texture row. */
export const PATH_TEXTURE_WIDTH = 1024;
/** Cap per cell: 4 MB of RGBA32F path data. */
export const MAXIMUM_PATH_TEXELS = 262_144;
const MAXIMUM_PATH_SPACING_METERS = 40;
const HEADLIGHT_HEIGHT_METERS = 0.7;
const TAIL_OFFSET_METERS = -3.4;

export interface LightFieldCell {
  key: string;
  /** ECEF origin all positions are relative to (metres). */
  center: [number, number, number];
  radiusMeters: number;
  lampCount: number;
  /** xyz relative to center. */
  lampPositions: Float32Array;
  /** rank, intensity, sizeMeters, packed rgb (r + g*256 + b*65536). */
  lampParams: Float32Array;
  /** Two lights (head, tail) per vehicle. */
  vehicleLightCount: number;
  /** pathOffset, pointCount, lengthMeters, phaseMeters. */
  vehicleA: Float32Array;
  /** speed m/s, alongOffsetMeters, selectUnit, kind (0 head / 1 tail). */
  vehicleB: Float32Array;
  /** contextDensity, corridorFloor, required (0/1), vehicle fraction in stream. */
  vehicleC: Float32Array;
  /** RGBA32F texels: xyz relative to center, cumulative metres. */
  pathTexels: Float32Array;
  pathTextureHeight: number;
  streams: number;
}

const WGS84_A = 6_378_137;
const WGS84_E2 = 0.00669437999014;

export function geodeticToEcef(
  longitude: number,
  latitude: number,
  height: number
): [number, number, number] {
  const lon = (longitude * Math.PI) / 180;
  const lat = (latitude * Math.PI) / 180;
  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  const n = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
  return [
    (n + height) * cosLat * Math.cos(lon),
    (n + height) * cosLat * Math.sin(lon),
    (n * (1 - WGS84_E2) + height) * sinLat
  ];
}

function mountHeight(segment: RoadSegment): number {
  if (segment.roadClass === "motorway" || segment.roadClass === "trunk") return 11;
  if (segment.roadClass === "primary" || segment.roadClass === "secondary") return 9;
  return 7;
}

function packColor(css: string): number {
  const hex = css.replace("#", "");
  const value = Number.parseInt(hex.length === 3 ? hex.replace(/./g, "$&$&") : hex.slice(0, 6), 16);
  const r = (value >> 16) & 255;
  const g = (value >> 8) & 255;
  const b = value & 255;
  return r + g * 256 + b * 65_536;
}

const JUNCTION_COLOR = packColor("#fff0c3");
const JUNCTION_CLASSES = new Set(["motorway", "trunk", "primary", "secondary", "tertiary"]);
const TRAFFIC_PRIORITY = [
  "motorway",
  "trunk",
  "primary",
  "secondary",
  "tertiary",
  "residential",
  "unclassified",
  "living_street",
  "service",
  "track",
  "unknown"
];
const VEHICLE_SPACING: Record<string, number> = {
  motorway: 70,
  trunk: 80,
  primary: 95,
  secondary: 130,
  tertiary: 170,
  residential: 260,
  living_street: 320,
  unclassified: 300,
  service: 320,
  track: 600,
  unknown: 320
};

export function buildLightFieldCell(input: LightFieldCellInput): LightFieldCell {
  // Rail and ferry identities are never lit or driven on.
  const features = input.features.map((feature) =>
    feature.segments.every(isPavedTransport)
      ? feature
      : { segments: feature.segments.filter(isPavedTransport), connectors: feature.connectors }
  );
  const bounds = mercatorTileBounds(input.cell);
  const inside = (longitude: number, latitude: number) => {
    const x = mercatorX(longitude);
    const y = mercatorY(latitude);
    return x >= bounds.minX && x < bounds.maxX && y > bounds.minY && y <= bounds.maxY;
  };
  const centerLongitude = ((bounds.minX + bounds.maxX) / 2 / (Math.PI * WGS84_A)) * 180;
  const centerLatitude =
    ((2 * Math.atan(Math.exp((bounds.minY + bounds.maxY) / 2 / WGS84_A)) - Math.PI / 2) * 180) /
    Math.PI;
  const centerHeight = input.ground.sample(centerLongitude, centerLatitude) ?? 0;
  const center = geodeticToEcef(centerLongitude, centerLatitude, centerHeight);
  let radius = 0;
  const relative = (longitude: number, latitude: number, height: number, out: number[]) => {
    const [x, y, z] = geodeticToEcef(longitude, latitude, height);
    const dx = x - center[0];
    const dy = y - center[1];
    const dz = z - center[2];
    radius = Math.max(radius, Math.hypot(dx, dy, dz));
    out.push(dx, dy, dz);
  };
  const groundAt = (longitude: number, latitude: number) =>
    input.ground.sample(longitude, latitude) ?? centerHeight;

  // Street lamps and junction lamps.
  const lampPositions: number[] = [];
  const lampParams: number[] = [];
  const connectorUse = new Map<string, number>();
  for (const feature of features) {
    for (const segment of feature.segments) {
      if (JUNCTION_CLASSES.has(segment.roadClass)) {
        for (const reference of segment.connectorRefs) {
          connectorUse.set(
            reference.connectorId,
            (connectorUse.get(reference.connectorId) ?? 0) + 1
          );
        }
      }
      const fixtures = deterministicRoadLightFixtures(
        segment,
        input.settlementIntensity,
        input.regionalEmission
      );
      if (fixtures.length === 0) continue;
      const mount = mountHeight(segment);
      const size = 4 + Math.min(6, resolveRoadWidth(segment) * 0.35);
      for (const fixture of fixtures) {
        if (!fixture.enabled) continue;
        const { longitude, latitude } = fixture.point;
        if (!inside(longitude, latitude)) continue;
        relative(longitude, latitude, groundAt(longitude, latitude) + mount, lampPositions);
        lampParams.push(
          fixture.fixtureSeed,
          fixture.intensity,
          size,
          packColor(fixture.profile.colorCss)
        );
      }
    }
    for (const connector of feature.connectors) {
      if ((connectorUse.get(connector.id) ?? 0) < 3) continue;
      if (!inside(connector.longitude, connector.latitude)) continue;
      relative(
        connector.longitude,
        connector.latitude,
        groundAt(connector.longitude, connector.latitude) + 9,
        lampPositions
      );
      lampParams.push(roadStableUnit(`${connector.id}:lamp`), 0.62, 7, JUNCTION_COLOR);
    }
  }

  // Traffic: every candidate stream whose first point lies in this cell.
  const pathTexels: number[] = [];
  const vehicleA: number[] = [];
  const vehicleB: number[] = [];
  const vehicleC: number[] = [];
  let streams = 0;
  if (input.traffic) {
    const candidates = features.flatMap((feature) =>
      trafficStreamCandidates(feature, input.settlementIntensity)
    );
    candidates.sort(
      (a, b) =>
        TRAFFIC_PRIORITY.indexOf(a.roadClass) - TRAFFIC_PRIORITY.indexOf(b.roadClass) ||
        a.selectUnit - b.selectUnit
    );
    for (const candidate of candidates) {
      const first = candidate.points[0];
      if (!first || !inside(first.longitude, first.latitude)) continue;
      const path = resamplePath(candidate.points, candidate.cumulativeMeters);
      if (pathTexels.length / 4 + path.length > MAXIMUM_PATH_TEXELS) break;
      const offset = pathTexels.length / 4;
      const point: number[] = [];
      for (const sample of path) {
        point.length = 0;
        relative(
          sample.longitude,
          sample.latitude,
          groundAt(sample.longitude, sample.latitude) + HEADLIGHT_HEIGHT_METERS,
          point
        );
        pathTexels.push(point[0], point[1], point[2], sample.distance);
      }
      const length = path.at(-1)!.distance;
      const vehicles = Math.max(
        1,
        Math.min(6, Math.round(length / (VEHICLE_SPACING[candidate.roadClass] ?? 300)))
      );
      for (let vehicle = 0; vehicle < vehicles; vehicle += 1) {
        const phase = (candidate.phaseMeters + (vehicle * length) / vehicles) % length;
        const fraction = (vehicle + 0.5) / vehicles;
        for (const kind of [0, 1]) {
          vehicleA.push(offset, path.length, length, phase);
          vehicleB.push(
            candidate.speedMetersPerSecond,
            kind === 0 ? 0 : TAIL_OFFSET_METERS,
            candidate.selectUnit,
            kind
          );
          vehicleC.push(
            candidate.contextDensity,
            candidate.corridorFloor,
            candidate.required ? 1 : 0,
            fraction
          );
        }
      }
      streams += 1;
    }
  }
  const texelCount = pathTexels.length / 4;
  const pathTextureHeight = Math.max(1, Math.ceil(texelCount / PATH_TEXTURE_WIDTH));
  const paddedTexels = new Float32Array(pathTextureHeight * PATH_TEXTURE_WIDTH * 4);
  paddedTexels.set(pathTexels);
  return {
    key: `${input.cell.z}/${input.cell.x}/${input.cell.y}`,
    center,
    radiusMeters: radius + 50,
    lampCount: lampPositions.length / 3,
    lampPositions: new Float32Array(lampPositions),
    lampParams: new Float32Array(lampParams),
    vehicleLightCount: vehicleA.length / 4,
    vehicleA: new Float32Array(vehicleA),
    vehicleB: new Float32Array(vehicleB),
    vehicleC: new Float32Array(vehicleC),
    pathTexels: paddedTexels,
    pathTextureHeight,
    streams
  };
}

interface PathSample {
  longitude: number;
  latitude: number;
  distance: number;
}

/** Subdivide long spans so a vehicle follows the terrain between road vertices. */
function resamplePath(
  points: readonly { longitude: number; latitude: number }[],
  cumulative: readonly number[]
): PathSample[] {
  const samples: PathSample[] = [
    { longitude: points[0].longitude, latitude: points[0].latitude, distance: 0 }
  ];
  for (let index = 1; index < points.length; index += 1) {
    const from = points[index - 1];
    const to = points[index];
    const span = cumulative[index] - cumulative[index - 1];
    const steps = Math.max(1, Math.ceil(span / MAXIMUM_PATH_SPACING_METERS));
    for (let step = 1; step <= steps; step += 1) {
      const t = step / steps;
      samples.push({
        longitude: from.longitude + (to.longitude - from.longitude) * t,
        latitude: from.latitude + (to.latitude - from.latitude) * t,
        distance: cumulative[index - 1] + span * t
      });
    }
  }
  return samples;
}

/**
 * Reference implementations of TRAFFIC_VERTEX_SHADER's decisions, line for
 * line. The shader is a transliteration of these; tests hold them equal to
 * the CPU traffic rules (trafficStreamSelected, sampleTrafficStream).
 */
export function referenceVehicleVisible(
  cell: LightFieldCell,
  light: number,
  activity: number,
  budget: number
): boolean {
  const b = light * 4;
  const density = cell.vehicleC[b] * Math.max(activity, cell.vehicleC[b + 1]) * budget;
  const selected = density > 0 && (cell.vehicleC[b + 2] > 0.5 || cell.vehicleB[b + 2] <= density);
  const running = cell.vehicleC[b + 3] <= Math.max(activity, cell.vehicleC[b + 1]);
  return selected && running;
}

export function referenceVehiclePosition(
  cell: LightFieldCell,
  pathTexels: Float32Array,
  light: number,
  timeSeconds: number
): [number, number, number] {
  const b = light * 4;
  const offset = Math.round(cell.vehicleA[b]);
  const count = Math.round(cell.vehicleA[b + 1]);
  const length = cell.vehicleA[b + 2];
  const raw = cell.vehicleA[b + 3] + timeSeconds * cell.vehicleB[b] + cell.vehicleB[b + 1];
  const along = raw - length * Math.floor(raw / length);
  const texel = (index: number) =>
    pathTexels.subarray((offset + index) * 4, (offset + index) * 4 + 4);
  let previous = texel(0);
  let next = previous;
  for (let index = 1; index < count; index += 1) {
    next = texel(index);
    if (next[3] >= along) break;
    previous = next;
  }
  const t = Math.min(
    1,
    Math.max(0, (along - previous[3]) / Math.max(next[3] - previous[3], 0.001))
  );
  return [
    previous[0] + (next[0] - previous[0]) * t,
    previous[1] + (next[1] - previous[1]) * t,
    previous[2] + (next[2] - previous[2]) * t
  ];
}
