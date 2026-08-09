export interface TerrainContour {
  elevation: number;
  path: string;
  shoreline: boolean;
}

export interface MapPoint { latitude: number; longitude: number }

function toCartesian(point: MapPoint): [number, number, number] {
  const lat = point.latitude * Math.PI / 180;
  const lon = point.longitude * Math.PI / 180;
  return [Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)];
}

/** Sample the shortest great-circle arc, split where it crosses the dateline. */
export function greatCircleRoute(start: MapPoint, end: MapPoint, samples = 32): MapPoint[][] {
  const a = toCartesian(start);
  const b = toCartesian(end);
  const dot = Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]));
  const omega = Math.acos(dot);
  const sinOmega = Math.sin(omega);
  const segments: MapPoint[][] = [[]];
  let previousLongitude = start.longitude;

  for (let index = 0; index <= samples; index += 1) {
    const t = index / samples;
    let x: number;
    let y: number;
    let z: number;
    if (sinOmega < 1e-7) {
      x = a[0] + (b[0] - a[0]) * t;
      y = a[1] + (b[1] - a[1]) * t;
      z = a[2] + (b[2] - a[2]) * t;
    } else {
      const left = Math.sin((1 - t) * omega) / sinOmega;
      const right = Math.sin(t * omega) / sinOmega;
      x = a[0] * left + b[0] * right;
      y = a[1] * left + b[1] * right;
      z = a[2] * left + b[2] * right;
    }
    const latitude = Math.atan2(z, Math.hypot(x, y)) * 180 / Math.PI;
    const longitude = Math.atan2(y, x) * 180 / Math.PI;
    if (index > 0 && Math.abs(longitude - previousLongitude) > 180) segments.push([]);
    segments[segments.length - 1].push({ latitude, longitude });
    previousLongitude = longitude;
  }
  return segments.filter((segment) => segment.length > 1);
}

export interface RegionalTerrainSnapshot {
  contours: TerrainContour[];
  radiusMeters: number;
  minElevation: number;
  maxElevation: number;
}

export type ElevationSampler = (latitude: number, longitude: number) => number;

const EARTH_RADIUS = 6_378_137;

/** Project a destination into the aircraft-centred local tangent map. */
export function regionalMapDestination(
  current: MapPoint,
  destination: MapPoint,
  radiusMeters: number
): { x: number; y: number; inside: boolean } {
  const deltaLatitude = (destination.latitude - current.latitude) * Math.PI / 180;
  let deltaLongitude = destination.longitude - current.longitude;
  deltaLongitude = ((deltaLongitude + 540) % 360) - 180;
  const east = deltaLongitude * Math.PI / 180
    * EARTH_RADIUS
    * Math.max(0.08, Math.cos(current.latitude * Math.PI / 180));
  const north = deltaLatitude * EARTH_RADIUS;
  const radius = Math.max(1, radiusMeters);
  const rawX = east / radius * 45;
  const rawY = -north / radius * 45;
  const edge = Math.max(1, Math.abs(rawX) / 43, Math.abs(rawY) / 43);
  return {
    x: 50 + rawX / edge,
    y: 50 + rawY / edge,
    inside: Math.hypot(east, north) <= radius
  };
}

/** One aircraft placed on the minimap. */
export interface MiniMapContact {
  id: string;
  x: number;
  y: number;
  headingDeg: number;
  onGround: boolean;
  /** Callsign, or empty when the aircraft is not transmitting one. */
  label: string;
  /** SVG path of where this aircraft has been, or "" when too short to draw. */
  trackPath: string;
}

/** Labels drawn at once. More than a few and they overlap into noise. */
const LABELLED_CONTACTS = 4;

/**
 * Place nearby traffic on the map, dropping anything outside the mapped area.
 *
 * `regionalMapDestination` clamps out-of-range points to the rim, which is the
 * right behaviour for the single route destination — you always want to know
 * which way it is — and the wrong one for traffic, where it would pile every
 * distant contact onto the edge of the map and imply company that is not
 * there. Clamped contacts are therefore discarded rather than drawn.
 */
export function projectMiniMapTraffic(
  traffic: readonly {
    id: string;
    callsign: string;
    latitude: number;
    longitude: number;
    headingDeg: number;
    onGround: boolean;
    track?: number[][];
  }[],
  current: MapPoint,
  radiusMeters: number
): MiniMapContact[] {
  const contacts: MiniMapContact[] = [];
  for (const aircraft of traffic) {
    const point = regionalMapDestination(
      current,
      { latitude: aircraft.latitude, longitude: aircraft.longitude },
      radiusMeters
    );
    if (!point.inside) continue;

    // The ground track, as a polyline ending at the aircraft. Points that fall
    // outside the mapped area are dropped rather than clamped, so a track
    // entering from off-map simply starts at the rim.
    let trackPath = "";
    const history = aircraft.track ?? [];
    if (history.length > 1) {
      const segments: string[] = [];
      for (const [latitude, longitude] of history) {
        const step = regionalMapDestination(current, { latitude, longitude }, radiusMeters);
        if (!step.inside) continue;
        segments.push(
          `${segments.length === 0 ? "M" : "L"}${step.x.toFixed(2)} ${step.y.toFixed(2)}`
        );
      }
      if (segments.length > 1) {
        segments.push(`L${point.x.toFixed(2)} ${point.y.toFixed(2)}`);
        trackPath = segments.join("");
      }
    }

    contacts.push({
      id: aircraft.id,
      x: point.x,
      y: point.y,
      headingDeg: aircraft.headingDeg,
      onGround: aircraft.onGround,
      // Only the closest few are labelled; the rest stay as bare chevrons.
      label: contacts.length < LABELLED_CONTACTS ? aircraft.callsign : "",
      trackPath
    });
  }
  return contacts;
}

interface Point { x: number; y: number }

export type RegionalSamplePoint = MapPoint;

function edgeIntersection(
  a: number,
  b: number,
  threshold: number,
  start: Point,
  end: Point
): Point | null {
  const da = a - threshold;
  const db = b - threshold;
  if ((da < 0 && db < 0) || (da > 0 && db > 0) || da === db) return null;
  const t = da === 0 ? 0 : da / (da - db);
  return {
    x: start.x + (end.x - start.x) * t,
    y: start.y + (end.y - start.y) * t
  };
}

function contourPath(values: number[][], threshold: number): string {
  const size = values.length;
  const scale = 100 / (size - 1);
  const segments: string[] = [];

  for (let row = 0; row < size - 1; row += 1) {
    for (let column = 0; column < size - 1; column += 1) {
      const x = column * scale;
      const y = row * scale;
      const nw = values[row][column];
      const ne = values[row][column + 1];
      const se = values[row + 1][column + 1];
      const sw = values[row + 1][column];
      const hits = [
        edgeIntersection(nw, ne, threshold, { x, y }, { x: x + scale, y }),
        edgeIntersection(ne, se, threshold, { x: x + scale, y }, { x: x + scale, y: y + scale }),
        edgeIntersection(se, sw, threshold, { x: x + scale, y: y + scale }, { x, y: y + scale }),
        edgeIntersection(sw, nw, threshold, { x, y: y + scale }, { x, y })
      ].filter((point): point is Point => point !== null);

      if (hits.length === 2) {
        segments.push(`M${hits[0].x.toFixed(2)} ${hits[0].y.toFixed(2)}L${hits[1].x.toFixed(2)} ${hits[1].y.toFixed(2)}`);
      } else if (hits.length === 4) {
        // Resolve the saddle consistently from the cell centre.
        const centre = (nw + ne + se + sw) * 0.25;
        const pairs = centre >= threshold
          ? [[hits[0], hits[1]], [hits[2], hits[3]]]
          : [[hits[0], hits[3]], [hits[1], hits[2]]];
        for (const [from, to] of pairs) {
          segments.push(`M${from.x.toFixed(2)} ${from.y.toFixed(2)}L${to.x.toFixed(2)} ${to.y.toFixed(2)}`);
        }
      }
    }
  }

  return segments.join("");
}

/** Generate a small north-up grid of geographic sample coordinates. */
export function regionalTerrainSamplePoints(
  latitude: number,
  longitude: number,
  radiusMeters = 32_000,
  gridSize = 11
): RegionalSamplePoint[] {
  const size = Math.max(5, gridSize | 1);
  const cosLatitude = Math.max(0.08, Math.cos(latitude * Math.PI / 180));
  const points: RegionalSamplePoint[] = [];

  for (let row = 0; row < size; row += 1) {
    const north = radiusMeters * (1 - row / (size - 1) * 2);
    const sampleLatitude = latitude + north / EARTH_RADIUS * 180 / Math.PI;
    for (let column = 0; column < size; column += 1) {
      const east = radiusMeters * (column / (size - 1) * 2 - 1);
      const sampleLongitude = longitude + east / (EARTH_RADIUS * cosLatitude) * 180 / Math.PI;
      points.push({ latitude: sampleLatitude, longitude: sampleLongitude });
    }
  }
  return points;
}

export function buildRegionalTerrainSnapshotFromElevations(
  elevations: readonly number[],
  radiusMeters = 32_000,
  gridSize = 11
): RegionalTerrainSnapshot {
  const size = Math.max(5, gridSize | 1);
  const values: number[][] = [];
  let minElevation = Number.POSITIVE_INFINITY;
  let maxElevation = Number.NEGATIVE_INFINITY;
  for (let row = 0; row < size; row += 1) {
    const line: number[] = [];
    for (let column = 0; column < size; column += 1) {
      const index = row * size + column;
      const elevation = Number.isFinite(elevations[index]) ? elevations[index] : 0;
      line.push(elevation);
      minElevation = Math.min(minElevation, elevation);
      maxElevation = Math.max(maxElevation, elevation);
    }
    values.push(line);
  }

  if (!Number.isFinite(minElevation) || !Number.isFinite(maxElevation)) {
    minElevation = 0;
    maxElevation = 0;
  }
  const span = Math.max(1, maxElevation - minElevation);
  const thresholds = [0, 0.22, 0.42, 0.62, 0.82]
    .map((value, index) => index === 0 ? value : minElevation + span * value)
    .filter((value, index, all) => (
      value >= minElevation
      && value <= maxElevation
      && all.findIndex((candidate) => Math.abs(candidate - value) < Math.max(8, span * 0.035)) === index
    ));
  const contours = thresholds
    .map((elevation) => ({
      elevation,
      path: contourPath(values, elevation),
      shoreline: Math.abs(elevation) < 0.5
    }))
    .filter((contour) => contour.path.length > 0);

  return { contours, radiusMeters, minElevation, maxElevation };
}

/** Sample a small north-up grid and vectorise its actual elevation boundaries. */
export function buildRegionalTerrainSnapshot(
  latitude: number,
  longitude: number,
  sampleElevation: ElevationSampler,
  radiusMeters = 32_000,
  gridSize = 11
): RegionalTerrainSnapshot {
  const points = regionalTerrainSamplePoints(latitude, longitude, radiusMeters, gridSize);
  return buildRegionalTerrainSnapshotFromElevations(
    points.map((point) => sampleElevation(point.latitude, point.longitude)),
    radiusMeters,
    gridSize
  );
}
