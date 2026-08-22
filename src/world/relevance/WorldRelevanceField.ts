import {
  Cartesian3,
  Cartographic,
  Ellipsoid,
  IntersectionTests,
  Math as CesiumMath,
  Ray,
  type Camera,
  type PerspectiveFrustum
} from "cesium";

export const WORLD_RELEVANCE_BANDS = [
  "CORE",
  "NEAR_GUARD",
  "MID_GUARD",
  "PREDICTIVE",
  "BACKGROUND",
  "OUTSIDE"
] as const;

export type WorldRelevanceBand = (typeof WORLD_RELEVANCE_BANDS)[number];

export interface WorldRelevanceBounds {
  readonly center: Cartesian3;
  readonly radiusMeters: number;
}

export interface WorldRelevanceViewState {
  readonly positionWC: Cartesian3;
  readonly directionWC: Cartesian3;
  readonly rightWC: Cartesian3;
  readonly upWC: Cartesian3;
  readonly verticalFovRadians: number;
  readonly aspectRatio: number;
  readonly altitudeMeters: number;
  readonly velocityEastMetersPerSecond: number;
  readonly velocityNorthMetersPerSecond: number;
}

export interface WorldRelevanceTelemetry {
  fieldUpdates: number;
  fieldUpdateMs: number;
  fieldUpdateLastMs: number;
  fieldUpdateMaxMs: number;
  coreAreaSquareMeters: number;
  coreExtentMeters: number;
  nearGuardMeters: number;
  midGuardMeters: number;
  backgroundGuardMeters: number;
  predictiveLengthMeters: number;
  validGroundRays: number;
  fallbackGroundRays: number;
}

interface Point2 {
  x: number;
  y: number;
}

interface StableBandState {
  band: WorldRelevanceBand;
  lastTransitionMs: number;
}

const BAND_RANK: Readonly<Record<WorldRelevanceBand, number>> = {
  CORE: 0,
  NEAR_GUARD: 1,
  MID_GUARD: 2,
  PREDICTIVE: 3,
  BACKGROUND: 4,
  OUTSIDE: 5
};

const MIN_UPDATE_INTERVAL_MS = 66;
const MAX_UPDATE_INTERVAL_MS = 125;
const UPDATE_MOVE_METERS = 50;
const UPDATE_ALTITUDE_METERS = 25;
const UPDATE_ALTITUDE_RATIO = 0.03;
const UPDATE_ORIENTATION_RADIANS = CesiumMath.toRadians(1.5);
const DEMOTION_DWELL_MS = 1_200;
const DEMOTION_GUARD_SCALE = 1.22;
const PREDICTIVE_SECONDS = [2, 5, 10, 20] as const;

const clamp = (value: number, minimum: number, maximum: number): number =>
  Math.max(minimum, Math.min(maximum, value));

function cross(left: Point2, middle: Point2, right: Point2): number {
  return (middle.x - left.x) * (right.y - left.y) - (middle.y - left.y) * (right.x - left.x);
}

function convexHull(points: readonly Point2[]): Point2[] {
  const finite = points
    .filter((point) => Number.isFinite(point.x) && Number.isFinite(point.y))
    .sort((left, right) => left.x - right.x || left.y - right.y);
  if (finite.length <= 2) return [...finite];
  const lower: Point2[] = [];
  for (const point of finite) {
    while (lower.length >= 2 && cross(lower.at(-2)!, lower.at(-1)!, point) <= 0) lower.pop();
    lower.push(point);
  }
  const upper: Point2[] = [];
  for (let index = finite.length - 1; index >= 0; index -= 1) {
    const point = finite[index];
    while (upper.length >= 2 && cross(upper.at(-2)!, upper.at(-1)!, point) <= 0) upper.pop();
    upper.push(point);
  }
  lower.pop();
  upper.pop();
  return [...lower, ...upper];
}

function polygonArea(points: readonly Point2[]): number {
  let sum = 0;
  for (let index = 0; index < points.length; index += 1) {
    const next = points[(index + 1) % points.length];
    const point = points[index];
    sum += point.x * next.y - next.x * point.y;
  }
  return Math.abs(sum) * 0.5;
}

function pointSegmentDistance(point: Point2, start: Point2, end: Point2): number {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const denominator = dx * dx + dy * dy;
  if (denominator <= 1e-9) return Math.hypot(point.x - start.x, point.y - start.y);
  const t = clamp(((point.x - start.x) * dx + (point.y - start.y) * dy) / denominator, 0, 1);
  return Math.hypot(point.x - (start.x + dx * t), point.y - (start.y + dy * t));
}

function pointInPolygon(point: Point2, polygon: readonly Point2[]): boolean {
  let inside = false;
  for (
    let current = 0, previous = polygon.length - 1;
    current < polygon.length;
    previous = current++
  ) {
    const a = polygon[current];
    const b = polygon[previous];
    if (
      a.y > point.y !== b.y > point.y &&
      point.x < ((b.x - a.x) * (point.y - a.y)) / (b.y - a.y) + a.x
    ) {
      inside = !inside;
    }
  }
  return inside;
}

function distanceToPolygon(point: Point2, polygon: readonly Point2[]): number {
  if (polygon.length < 3) return Number.POSITIVE_INFINITY;
  if (pointInPolygon(point, polygon)) return 0;
  let distance = Number.POSITIVE_INFINITY;
  for (let index = 0; index < polygon.length; index += 1) {
    distance = Math.min(
      distance,
      pointSegmentDistance(point, polygon[index], polygon[(index + 1) % polygon.length])
    );
  }
  return distance;
}

function translatedDistance(point: Point2, polygon: readonly Point2[], offset: Point2): number {
  return distanceToPolygon({ x: point.x - offset.x, y: point.y - offset.y }, polygon);
}

/**
 * Central, cached view authority for world representation decisions.
 *
 * V1 projects the real perspective-frustum rays onto WGS84 and works in the
 * local east/north plane under the camera. Rays that miss the ellipsoid are
 * clamped in their horizontal direction to the lesser of the geometric WGS84
 * horizon and an altitude-scaled visual horizon. This produces a finite,
 * conservative footprint for horizon/upward/banked views without terrain I/O.
 */
export class WorldRelevanceField {
  readonly telemetry: WorldRelevanceTelemetry = {
    fieldUpdates: 0,
    fieldUpdateMs: 0,
    fieldUpdateLastMs: 0,
    fieldUpdateMaxMs: 0,
    coreAreaSquareMeters: 0,
    coreExtentMeters: 0,
    nearGuardMeters: 0,
    midGuardMeters: 0,
    backgroundGuardMeters: 0,
    predictiveLengthMeters: 0,
    validGroundRays: 0,
    fallbackGroundRays: 0
  };

  private core: Point2[] = [];
  private predictiveOffsets: Point2[] = [];
  private anchor = new Cartesian3();
  private east = new Cartesian3(1, 0, 0);
  private north = new Cartesian3(0, 1, 0);
  private up = new Cartesian3(0, 0, 1);
  private lastPosition = new Cartesian3(Number.NaN, Number.NaN, Number.NaN);
  private lastDirection = new Cartesian3(Number.NaN, Number.NaN, Number.NaN);
  private lastUp = new Cartesian3(Number.NaN, Number.NaN, Number.NaN);
  private lastAltitudeMeters = Number.NaN;
  private lastUpdateMs = Number.NEGATIVE_INFINITY;
  private nearGuardMeters = 1_000;
  private midGuardMeters = 4_000;
  private backgroundGuardMeters = 18_000;
  private velocity: Point2 = { x: 0, y: 0 };
  private readonly stableBands = new Map<string, StableBandState>();

  constructor(private readonly ellipsoid: Ellipsoid = Ellipsoid.WGS84) {}

  static viewStateFromCamera(
    camera: Camera,
    altitudeMeters: number,
    speedMetersPerSecond: number,
    headingDegrees?: number
  ): WorldRelevanceViewState {
    const frustum = camera.frustum as PerspectiveFrustum;
    const heading = CesiumMath.toRadians(headingDegrees ?? CesiumMath.toDegrees(camera.heading));
    return {
      positionWC: camera.positionWC,
      directionWC: camera.directionWC,
      rightWC: camera.rightWC,
      upWC: camera.upWC,
      verticalFovRadians:
        typeof frustum.fovy === "number" && Number.isFinite(frustum.fovy)
          ? frustum.fovy
          : Math.PI / 3,
      aspectRatio:
        typeof frustum.aspectRatio === "number" && Number.isFinite(frustum.aspectRatio)
          ? frustum.aspectRatio
          : 16 / 9,
      altitudeMeters,
      velocityEastMetersPerSecond: Math.sin(heading) * speedMetersPerSecond,
      velocityNorthMetersPerSecond: Math.cos(heading) * speedMetersPerSecond
    };
  }

  update(view: WorldRelevanceViewState, nowMs = performance.now()): boolean {
    const elapsed = nowMs - this.lastUpdateMs;
    if (elapsed < MIN_UPDATE_INTERVAL_MS) return false;
    const altitudeDelta = Math.abs(view.altitudeMeters - this.lastAltitudeMeters);
    const altitudeThreshold = Math.max(
      UPDATE_ALTITUDE_METERS,
      Math.abs(this.lastAltitudeMeters) * UPDATE_ALTITUDE_RATIO
    );
    const moved = Cartesian3.distance(view.positionWC, this.lastPosition);
    const directionChanged = this.safeAngle(view.directionWC, this.lastDirection);
    const bankChanged = this.safeAngle(view.upWC, this.lastUp);
    if (
      this.core.length > 0 &&
      elapsed < MAX_UPDATE_INTERVAL_MS &&
      moved < UPDATE_MOVE_METERS &&
      altitudeDelta < altitudeThreshold &&
      directionChanged < UPDATE_ORIENTATION_RADIANS &&
      bankChanged < UPDATE_ORIENTATION_RADIANS
    ) {
      return false;
    }

    const startedMs = performance.now();
    this.rebuildField(view);
    Cartesian3.clone(view.positionWC, this.lastPosition);
    Cartesian3.clone(view.directionWC, this.lastDirection);
    Cartesian3.clone(view.upWC, this.lastUp);
    this.lastAltitudeMeters = view.altitudeMeters;
    this.lastUpdateMs = nowMs;
    const updateMs = performance.now() - startedMs;
    this.telemetry.fieldUpdates += 1;
    this.telemetry.fieldUpdateMs += updateMs;
    this.telemetry.fieldUpdateLastMs = updateMs;
    this.telemetry.fieldUpdateMaxMs = Math.max(this.telemetry.fieldUpdateMaxMs, updateMs);
    return true;
  }

  bandFor(bounds: WorldRelevanceBounds, guardScale = 1): WorldRelevanceBand {
    if (this.core.length < 3) return "BACKGROUND";
    const point = this.toLocal(bounds.center);
    const radius = Math.max(0, bounds.radiusMeters);
    const distance = Math.max(0, distanceToPolygon(point, this.core) - radius);
    if (distance <= 0) return "CORE";
    if (distance <= this.nearGuardMeters * guardScale) return "NEAR_GUARD";
    if (distance <= this.midGuardMeters * guardScale) return "MID_GUARD";
    if (
      this.predictiveOffsets.some(
        (offset) => translatedDistance(point, this.core, offset) <= radius
      )
    ) {
      return "PREDICTIVE";
    }
    if (distance <= this.backgroundGuardMeters * guardScale) return "BACKGROUND";
    return "OUTSIDE";
  }

  stableBandFor(
    key: string,
    bounds: WorldRelevanceBounds,
    nowMs = performance.now()
  ): WorldRelevanceBand {
    const raw = this.bandFor(bounds);
    const previous = this.stableBands.get(key);
    if (!previous) {
      this.stableBands.set(key, { band: raw, lastTransitionMs: nowMs });
      return raw;
    }
    if (raw === previous.band) return raw;
    if (BAND_RANK[raw] < BAND_RANK[previous.band]) {
      previous.band = raw;
      previous.lastTransitionMs = nowMs;
      return raw;
    }
    const retained = this.bandFor(bounds, DEMOTION_GUARD_SCALE);
    if (
      BAND_RANK[retained] <= BAND_RANK[previous.band] ||
      nowMs - previous.lastTransitionMs < DEMOTION_DWELL_MS
    ) {
      return previous.band;
    }
    previous.band = raw;
    previous.lastTransitionMs = nowMs;
    return raw;
  }

  release(key: string): void {
    this.stableBands.delete(key);
  }

  scoreFor(bounds: WorldRelevanceBounds): number {
    const band = this.bandFor(bounds);
    const point = this.toLocal(bounds.center);
    const distance = Math.max(0, distanceToPolygon(point, this.core) - bounds.radiusMeters);
    return BAND_RANK[band] * 1_000_000 + distance;
  }

  secondsUntilVisible(bounds: WorldRelevanceBounds): number {
    const speedSquared = this.velocity.x * this.velocity.x + this.velocity.y * this.velocity.y;
    if (speedSquared < 1) return Number.POSITIVE_INFINITY;
    const point = this.toLocal(bounds.center);
    const along = (point.x * this.velocity.x + point.y * this.velocity.y) / speedSquared;
    if (along < 0) return Number.POSITIVE_INFINITY;
    const lateralX = point.x - this.velocity.x * along;
    const lateralY = point.y - this.velocity.y * along;
    const corridorRadius =
      this.telemetry.coreExtentMeters + this.nearGuardMeters + bounds.radiusMeters;
    return Math.hypot(lateralX, lateralY) <= corridorRadius ? along : Number.POSITIVE_INFINITY;
  }

  private rebuildField(view: WorldRelevanceViewState): void {
    const cartographic = this.ellipsoid.cartesianToCartographic(view.positionWC);
    const surface = new Cartographic(cartographic.longitude, cartographic.latitude, 0);
    this.ellipsoid.cartographicToCartesian(surface, this.anchor);
    this.ellipsoid.geodeticSurfaceNormal(this.anchor, this.up);
    Cartesian3.cross(Cartesian3.UNIT_Z, this.up, this.east);
    if (Cartesian3.magnitudeSquared(this.east) < 1e-8)
      Cartesian3.clone(Cartesian3.UNIT_Y, this.east);
    Cartesian3.normalize(this.east, this.east);
    Cartesian3.cross(this.up, this.east, this.north);
    Cartesian3.normalize(this.north, this.north);

    const altitude = Math.max(0, view.altitudeMeters || cartographic.height);
    const earthRadius = this.ellipsoid.maximumRadius;
    const geometricHorizon = Math.sqrt(Math.max(0, altitude * (2 * earthRadius + altitude)));
    // A ray/ellipsoid miss sees the geometric horizon, but assigning that whole
    // hundreds-of-kilometres span to CORE would label sub-pixel roads as full
    // detail. The fallback is therefore a conservative *visual scheduling*
    // horizon: it grows sub-linearly with altitude while BACKGROUND continues
    // beyond it through cheaper network representation.
    const visualHorizon = clamp(5_000 + Math.sqrt(altitude) * 120, 7_000, 35_000);
    const fallbackDistance = Math.min(geometricHorizon || visualHorizon, visualHorizon);
    const tanVertical = Math.tan(clamp(view.verticalFovRadians, 0.2, Math.PI - 0.2) * 0.5);
    const tanHorizontal = tanVertical * clamp(view.aspectRatio, 0.4, 4);
    const rayDirections = [
      this.frustumRay(view, -tanHorizontal, -tanVertical),
      this.frustumRay(view, tanHorizontal, -tanVertical),
      this.frustumRay(view, tanHorizontal, tanVertical),
      this.frustumRay(view, -tanHorizontal, tanVertical),
      Cartesian3.normalize(view.directionWC, new Cartesian3())
    ];
    const points: Point2[] = [{ x: 0, y: 0 }];
    let valid = 0;
    let fallback = 0;
    for (const direction of rayDirections) {
      const ray = new Ray(view.positionWC, direction);
      const interval = IntersectionTests.rayEllipsoid(ray, this.ellipsoid);
      const distance = interval && interval.start >= 0 ? interval.start : undefined;
      if (distance !== undefined && Number.isFinite(distance)) {
        points.push(this.toLocal(Ray.getPoint(ray, distance, new Cartesian3())));
        valid += 1;
      } else {
        let east = Cartesian3.dot(direction, this.east);
        let north = Cartesian3.dot(direction, this.north);
        let magnitude = Math.hypot(east, north);
        if (magnitude < 1e-6) {
          east = Cartesian3.dot(view.directionWC, this.east);
          north = Cartesian3.dot(view.directionWC, this.north);
          magnitude = Math.max(1e-6, Math.hypot(east, north));
        }
        points.push({
          x: (east / magnitude) * fallbackDistance,
          y: (north / magnitude) * fallbackDistance
        });
        fallback += 1;
      }
    }
    this.core = convexHull(points);
    if (this.core.length < 3 || polygonArea(this.core) < 1) {
      const direction = this.horizontalDirection(view.directionWC);
      const side = { x: direction.y, y: -direction.x };
      const ahead = Math.max(2_000, fallbackDistance);
      const halfWidth = Math.max(1_000, ahead * tanHorizontal * 0.5);
      this.core = convexHull([
        { x: -side.x * 500, y: -side.y * 500 },
        { x: side.x * 500, y: side.y * 500 },
        {
          x: direction.x * ahead + side.x * halfWidth,
          y: direction.y * ahead + side.y * halfWidth
        },
        { x: direction.x * ahead - side.x * halfWidth, y: direction.y * ahead - side.y * halfWidth }
      ]);
    }

    const rootAltitude = Math.sqrt(altitude);
    this.nearGuardMeters = clamp(750 + rootAltitude * 45, 900, 5_000);
    this.midGuardMeters = clamp(2_500 + rootAltitude * 120, 4_000, 15_000);
    this.backgroundGuardMeters = clamp(10_000 + rootAltitude * 300, 18_000, 50_000);
    this.velocity = {
      x: Number.isFinite(view.velocityEastMetersPerSecond) ? view.velocityEastMetersPerSecond : 0,
      y: Number.isFinite(view.velocityNorthMetersPerSecond) ? view.velocityNorthMetersPerSecond : 0
    };
    this.predictiveOffsets = PREDICTIVE_SECONDS.map((seconds) => ({
      x: this.velocity.x * seconds,
      y: this.velocity.y * seconds
    }));
    const coreExtent = this.core.reduce(
      (maximum, point) => Math.max(maximum, Math.hypot(point.x, point.y)),
      0
    );
    this.telemetry.coreAreaSquareMeters = polygonArea(this.core);
    this.telemetry.coreExtentMeters = coreExtent;
    this.telemetry.nearGuardMeters = this.nearGuardMeters;
    this.telemetry.midGuardMeters = this.midGuardMeters;
    this.telemetry.backgroundGuardMeters = this.backgroundGuardMeters;
    this.telemetry.predictiveLengthMeters =
      Math.hypot(this.velocity.x, this.velocity.y) * PREDICTIVE_SECONDS.at(-1)!;
    this.telemetry.validGroundRays = valid;
    this.telemetry.fallbackGroundRays = fallback;
  }

  private frustumRay(
    view: WorldRelevanceViewState,
    horizontal: number,
    vertical: number
  ): Cartesian3 {
    const result = Cartesian3.clone(view.directionWC, new Cartesian3());
    Cartesian3.multiplyByScalar(view.rightWC, horizontal, this.scratchRight);
    Cartesian3.add(result, this.scratchRight, result);
    Cartesian3.multiplyByScalar(view.upWC, vertical, this.scratchUp);
    Cartesian3.add(result, this.scratchUp, result);
    return Cartesian3.normalize(result, result);
  }

  private toLocal(position: Cartesian3): Point2 {
    Cartesian3.subtract(position, this.anchor, this.scratchDelta);
    return {
      x: Cartesian3.dot(this.scratchDelta, this.east),
      y: Cartesian3.dot(this.scratchDelta, this.north)
    };
  }

  private horizontalDirection(direction: Cartesian3): Point2 {
    const x = Cartesian3.dot(direction, this.east);
    const y = Cartesian3.dot(direction, this.north);
    const magnitude = Math.max(1e-6, Math.hypot(x, y));
    return { x: x / magnitude, y: y / magnitude };
  }

  private safeAngle(left: Cartesian3, right: Cartesian3): number {
    if (!Number.isFinite(right.x + right.y + right.z)) return Number.POSITIVE_INFINITY;
    return Cartesian3.angleBetween(left, right);
  }

  private readonly scratchRight = new Cartesian3();
  private readonly scratchUp = new Cartesian3();
  private readonly scratchDelta = new Cartesian3();
}
