import {
  Cartesian3,
  ClassificationType,
  Color,
  DistanceDisplayCondition,
  Entity,
  HeightReference,
  LabelStyle,
  NearFarScalar,
  PointPrimitiveCollection,
  PolylineDashMaterialProperty,
  VerticalOrigin,
  type Viewer
} from "cesium";
import type { AirportCatalogEntry, CatalogRunway } from "../data/AirportCatalog";
import { getWorldPerfIsolationAtBoot } from "../game/WorldPerfBenchmarkConfig";
import type { DegreesRectangle } from "../world/elevation/ElevationGrid";
import type { AirportElevationFix, RunwayElevationFix } from "./CesiumRunwayElevations";

/**
 * Ground the layer places fixtures on: the terrain elevation service's worker
 * grids, sampled in O(1). Never `globe.getHeight`, which ray-tests every
 * triangle of a resident tile (about 0.3 ms a call) and answers from whatever
 * coarse tile happens to be resident 70 km out.
 */
export interface AirportGround {
  sample(longitude: number, latitude: number): number | undefined;
  isReady(rectangle: DegreesRectangle, level: number): boolean;
  ensure(rectangle: DegreesRectangle, level: number): Promise<void>;
}

/** Terrain level airport grids are made at: tiles of about 1.2 km. */
const AIRPORT_GROUND_LEVEL = 14;
/** Approach lights reach 300 m past a threshold. */
const AIRPORT_GROUND_MARGIN_METERS = 600;

/** The ground an airport's fixtures stand on: its runways plus the approach lights. */
export function airportGroundRectangle(airport: AirportCatalogEntry): DegreesRectangle {
  const latitudes = [airport.latitude];
  const longitudes = [airport.longitude];
  for (const runway of airport.runways ?? []) {
    if (!validRunway(runway)) continue;
    latitudes.push(runway.leLat, runway.heLat);
    longitudes.push(runway.leLon, runway.heLon);
  }
  const marginLatitude = AIRPORT_GROUND_MARGIN_METERS / 110_540;
  const marginLongitude =
    AIRPORT_GROUND_MARGIN_METERS /
    Math.max(1_000, 111_320 * Math.cos((airport.latitude * Math.PI) / 180));
  return {
    west: Math.min(...longitudes) - marginLongitude,
    south: Math.min(...latitudes) - marginLatitude,
    east: Math.max(...longitudes) + marginLongitude,
    north: Math.max(...latitudes) + marginLatitude
  };
}

export const RUNWAY_SURFACE_LIGHT_OFFSET_METERS = 0.08;
export const APPROACH_LIGHT_SUPPORT_HEIGHT_METERS = 0.35;
export const AIRPORT_LIGHT_MAX_GROUND_MPP = 180;

export type AirportLightKind =
  | "edge"
  | "centerline"
  | "threshold"
  | "runway-end"
  | "approach"
  | "beacon";

export type AirportLightCounts = Record<AirportLightKind, number>;

export interface AirportLightTelemetry {
  activeAirport: string | null;
  activeRunways: readonly string[];
  forcedVisible: boolean;
  groundMetresPerPixel: number;
  detailRadiusMeters: number;
  generated: AirportLightCounts;
  visible: AirportLightCounts;
  generatedTotal: number;
  visibleTotal: number;
}

export interface AirportLightProfile {
  kind: AirportLightKind;
  color: Color;
  pixelSize: number;
  nearScale: number;
  farScale: number;
}

export const AIRPORT_LIGHT_PROFILES: Readonly<Record<AirportLightKind, AirportLightProfile>> = {
  edge: {
    kind: "edge",
    color: Color.fromBytes(236, 244, 242),
    pixelSize: 2.2,
    nearScale: 0.9,
    farScale: 0.55
  },
  centerline: {
    kind: "centerline",
    color: Color.fromBytes(225, 238, 235),
    pixelSize: 1.45,
    nearScale: 0.85,
    farScale: 0.5
  },
  threshold: {
    kind: "threshold",
    color: Color.fromBytes(0, 255, 74),
    pixelSize: 2.9,
    nearScale: 1,
    farScale: 0.72
  },
  "runway-end": {
    kind: "runway-end",
    color: Color.fromBytes(255, 18, 20),
    pixelSize: 3,
    nearScale: 1,
    farScale: 0.74
  },
  approach: {
    kind: "approach",
    color: Color.fromBytes(240, 248, 245),
    pixelSize: 1.9,
    nearScale: 0.9,
    farScale: 0.58
  },
  beacon: {
    kind: "beacon",
    color: Color.fromBytes(40, 255, 100),
    pixelSize: 3.5,
    nearScale: 1.05,
    farScale: 0.7
  }
};

export interface RunwayFixtureAnchor {
  surfaceHeightMeters: number;
  fixtureHeightMeters: number;
  verticalDeltaMeters: number;
}

export function runwaySurfaceHeightAt(
  runway: CatalogRunway,
  t: number,
  surveyed?: Pick<RunwayElevationFix, "leHeight" | "heHeight">
): number {
  const clamped = Math.max(0, Math.min(1, t));
  const low = surveyed?.leHeight ?? runway.leElevationM;
  const high = surveyed?.heHeight ?? runway.heElevationM;
  return low + (high - low) * clamped;
}

export function runwayFixtureAnchor(
  runway: CatalogRunway,
  t: number,
  surveyed?: Pick<RunwayElevationFix, "leHeight" | "heHeight">,
  offsetMeters = RUNWAY_SURFACE_LIGHT_OFFSET_METERS
): RunwayFixtureAnchor {
  const surfaceHeightMeters = runwaySurfaceHeightAt(runway, t, surveyed);
  const fixtureHeightMeters = surfaceHeightMeters + offsetMeters;
  return {
    surfaceHeightMeters,
    fixtureHeightMeters,
    verticalDeltaMeters: fixtureHeightMeters - surfaceHeightMeters
  };
}

export function runwayLightFixtureCount(runway: CatalogRunway): number {
  if (!runway.lighted || !validRunway(runway)) return 0;
  const steps = Math.max(2, Math.floor(Math.max(1, runway.lengthM) / 60));
  let centerline = 0;
  for (let index = 1; index < steps; index += 1) if (index % 2 === 0) centerline += 1;
  return (steps + 1) * 2 + centerline + 12 + 12;
}

/**
 * Clearance between the graded runway plane and the painted centreline.
 *
 * Enough to stay above terrain sampling noise across the strip, small enough
 * that the line still reads as paint on the ground rather than a floating wire.
 */
const CENTRELINE_LIFT_METERS = 0.5;

/** Earth-fixed runway markings drawn over Cesium's imagery and depth pass. */
export class CesiumAirportLayer {
  /** Surveyed threshold heights for the focus airport, when available. */
  private elevations: AirportElevationFix | null = null;
  private readonly entityIds = new Set<string>();
  private readonly airportEntities = new Map<string, Set<string>>();
  private catalog: readonly AirportCatalogEntry[] = [];
  private focusAirport: AirportCatalogEntry | null = null;
  private buildingBucket: Set<string> | null = null;
  private buildingLights: PointPrimitiveCollection | null = null;
  private readonly lightCollections = new Map<string, PointPrimitiveCollection>();
  private nightFactor = 0;
  private lightVisibility = true;
  private lightDetailRadius = 90_000;
  private atmosphericScatter = 0;
  private groundMetresPerPixel = Number.POSITIVE_INFINITY;
  private lastLatitude = Number.NaN;
  private lastLongitude = Number.NaN;
  private maximumSurfaceFixtureDelta = 0;
  private readonly forceLightVisibility =
    import.meta.env.DEV &&
    typeof window !== "undefined" &&
    new URLSearchParams(window.location.search).get("forceAirportLightsVisible") === "1";
  /**
   * Immutable DEV benchmark gate. Disabled lights are never allocated, so the
   * isolation removes both rendering and airport-streaming lifecycle work.
   */
  private readonly performanceLightsSuppressed = [
    "base",
    "roads-basic",
    "no-airport-lights",
    "system-no-civilization-visuals",
    "system-base-cesium",
    "system-minimal-cesium"
  ].includes(getWorldPerfIsolationAtBoot());
  /** Base/road-only captures exclude the whole procedural airport layer. */
  private readonly performanceLayerSuppressed = [
    "base",
    "roads-basic",
    "system-no-civilization-visuals",
    "system-base-cesium",
    "system-minimal-cesium"
  ].includes(getWorldPerfIsolationAtBoot());

  /** Airports waiting for their ground grids, by build. */
  private readonly awaitingGround = new WeakSet<Set<string>>();

  constructor(
    private readonly viewer: Viewer,
    private readonly ground?: AirportGround
  ) {}

  setCatalog(airports: readonly AirportCatalogEntry[]): void {
    this.catalog = airports;
    if (this.performanceLayerSuppressed) return;
    if (this.focusAirport) {
      this.updateNearby(this.focusAirport.latitude, this.focusAirport.longitude, true);
    }
  }

  /**
   * Focus a field, optionally with threshold heights already surveyed against
   * this globe's terrain. The survey is what lets its centrelines be drawn as
   * straight graded lines instead of draped over the DEM.
   */
  showAirport(airport: AirportCatalogEntry, elevations: AirportElevationFix | null = null): void {
    this.focusAirport = airport;
    this.elevations = elevations;
    if (this.performanceLayerSuppressed) return;
    // Entities built before the survey landed still carry draped centrelines,
    // so drop this field's geometry and rebuild it against the new heights.
    this.removeAirport(airport.id);
    this.updateNearby(airport.latitude, airport.longitude, true);
  }

  /**
   * Stream the catalogue around the aircraft instead of allocating every
   * runway on Earth at startup.
   *
   * The window is sized to what can actually be drawn. Centrelines fade out at
   * 60 km and threshold labels at 45 km, so the previous 120 km / 32-airport
   * window kept up to three quarters of its entities alive purely to be culled
   * — and ground-clamped labels are not free when invisible, since each still
   * tracks terrain height as tiles stream. 70 km still gives over three minutes
   * of lead at Mach 1, far longer than an airport takes to build.
   */
  updateNearby(latitude: number, longitude: number, force = false): void {
    if (this.performanceLayerSuppressed) return;
    if (!force && Number.isFinite(this.lastLatitude)) {
      const moved = approximateDistanceMeters(
        latitude,
        longitude,
        this.lastLatitude,
        this.lastLongitude
      );
      if (moved < 20_000) return;
    }
    this.lastLatitude = latitude;
    this.lastLongitude = longitude;

    const nearby = this.catalog
      .filter((airport) => airport.runways?.some(validRunway))
      .map((airport) => ({
        airport,
        distance: approximateDistanceMeters(
          latitude,
          longitude,
          airport.latitude,
          airport.longitude
        )
      }))
      .filter((candidate) => candidate.distance <= 70_000)
      .sort((a, b) => a.distance - b.distance)
      .slice(0, 14)
      .map((candidate) => candidate.airport);

    if (this.focusAirport && !nearby.some((airport) => airport.id === this.focusAirport!.id)) {
      nearby.unshift(this.focusAirport);
    }
    const wanted = new Set(nearby.map((airport) => airport.id));
    for (const airportId of this.airportEntities.keys()) {
      if (!wanted.has(airportId)) this.removeAirport(airportId);
    }
    for (const airport of nearby) {
      if (!this.airportEntities.has(airport.id)) this.buildAirport(airport);
    }
  }

  private buildAirport(airport: AirportCatalogEntry): void {
    const bucket = new Set<string>();
    this.airportEntities.set(airport.id, bucket);
    const ground = this.ground;
    const rectangle = ground ? airportGroundRectangle(airport) : undefined;
    if (ground && rectangle && !ground.isReady(rectangle, AIRPORT_GROUND_LEVEL)) {
      // Airports build 70 km out, minutes before they matter: wait for the
      // worker grids instead of asking Cesium per fixture.
      this.awaitingGround.add(bucket);
      void ground.ensure(rectangle, AIRPORT_GROUND_LEVEL).then(() => {
        // Removed, rebuilt or cleared meanwhile: that build owns the airport now.
        if (!this.awaitingGround.delete(bucket)) return;
        if (this.airportEntities.get(airport.id) !== bucket || this.viewer.isDestroyed()) return;
        this.populateAirport(airport, bucket);
      });
      return;
    }
    this.populateAirport(airport, bucket);
  }

  private populateAirport(airport: AirportCatalogEntry, bucket: Set<string>): void {
    this.buildingBucket = bucket;
    const lights = this.performanceLightsSuppressed ? null : new PointPrimitiveCollection();
    if (lights) {
      this.viewer.scene.primitives.add(lights);
      this.lightCollections.set(airport.id, lights);
    }
    this.buildingLights = lights;

    for (let index = 0; index < airport.runways.length; index += 1) {
      const runway = airport.runways[index];
      if (!validRunway(runway)) continue;
      this.addRunway(airport, runway, index);
    }
    if (airport.runways.some((runway) => runway.lighted && validRunway(runway))) {
      this.addAirportBeacon(airport);
    }
    this.buildingBucket = null;
    this.buildingLights = null;
    if (lights) this.updateLightCollection(lights);
  }

  clear(): void {
    for (const id of this.entityIds) this.viewer.entities.removeById(id);
    this.entityIds.clear();
    this.airportEntities.clear();
    for (const lights of this.lightCollections.values()) {
      this.viewer.scene.primitives.remove(lights);
    }
    this.lightCollections.clear();
    this.maximumSurfaceFixtureDelta = 0;
    this.focusAirport = null;
    this.elevations = null;
    this.lastLatitude = Number.NaN;
    this.lastLongitude = Number.NaN;
  }

  setNightState(
    nightFactor: number,
    detailRadius = 90_000,
    atmosphericScatter = 0,
    groundMetresPerPixel = Number.POSITIVE_INFINITY
  ): void {
    this.nightFactor = Math.max(0, Math.min(1, nightFactor));
    this.lightDetailRadius = Math.max(10_000, detailRadius);
    this.atmosphericScatter = Math.max(0, Math.min(1, atmosphericScatter));
    this.groundMetresPerPixel = Math.max(0, groundMetresPerPixel);
    for (const lights of this.lightCollections.values()) this.updateLightCollection(lights);
  }

  setLightVisibility(visible: boolean): void {
    this.lightVisibility = visible;
    for (const lights of this.lightCollections.values()) this.updateLightCollection(lights);
  }

  get lightCount(): number {
    let count = 0;
    for (const lights of this.lightCollections.values()) count += lights.length;
    return count;
  }

  get telemetry(): AirportLightTelemetry {
    const generated = emptyAirportLightCounts();
    const visible = emptyAirportLightCounts();
    const collections = this.focusAirport
      ? [this.lightCollections.get(this.focusAirport.id)].filter(
          (collection): collection is PointPrimitiveCollection => collection !== undefined
        )
      : [...this.lightCollections.values()];
    for (const collection of collections) {
      for (let index = 0; index < collection.length; index += 1) {
        const point = collection.get(index);
        const kind = point.id as AirportLightKind | undefined;
        if (!kind || !(kind in generated)) continue;
        generated[kind] += 1;
        if (collection.show && point.show && this.pointVisible(point.position)) visible[kind] += 1;
      }
    }
    return {
      activeAirport: this.focusAirport?.id ?? null,
      activeRunways:
        this.focusAirport?.runways.filter(validRunway).map((runway) => runway.id) ?? [],
      forcedVisible: this.forceLightVisibility,
      groundMetresPerPixel: this.groundMetresPerPixel,
      detailRadiusMeters: this.lightDetailRadius,
      generated,
      visible,
      generatedTotal: Object.values(generated).reduce((sum, count) => sum + count, 0),
      visibleTotal: Object.values(visible).reduce((sum, count) => sum + count, 0)
    };
  }

  get surfaceFixtureMaxDeltaMeters(): number {
    return this.maximumSurfaceFixtureDelta;
  }

  destroy(): void {
    if (!this.viewer.isDestroyed()) this.clear();
  }

  /**
   * Draw runway *markings* only — never pavement.
   *
   * The aerial imagery already contains the real runway, photographed at its
   * true position, width and shape. Painting a generated corridor on top of it
   * put a second, slightly misregistered runway over the first: catalogue
   * endpoints are surveyed thresholds, not the pixel edges of the pavement, and
   * `widthM` is the declared width, not the paved shoulder-to-shoulder extent.
   * The mismatch showed up as dark slabs cutting across the photographed
   * taxiways and grass — worst wherever the two disagreed by a few metres.
   *
   * The corridors were also the single largest ground-primitive cost here: two
   * terrain-classified volumes per runway, each re-clipped against the terrain
   * as tiles stream in, for pavement the imagery was already drawing for free.
   *
   * What imagery cannot supply is legibility from the air, so the centreline
   * and the threshold designators are still drawn on top of it.
   */
  private addRunway(airport: AirportCatalogEntry, runway: CatalogRunway, index: number): void {
    const prefix = `jl-airport-${airport.id}-${index}`;
    // The survey only ever covers the focus field; other nearby airports share
    // the runway id strings ("09/27" is everywhere) and must not borrow heights
    // measured hundreds of kilometres away.
    const surveyed =
      airport.id === this.focusAirport?.id ? this.elevations?.runways.get(runway.id) : undefined;

    const material = new PolylineDashMaterialProperty({
      color: Color.fromCssColorString("#f1f5f7"),
      gapColor: Color.TRANSPARENT,
      dashLength: 24
    });

    // A real runway is a graded plane: straight between its thresholds, however
    // the hillside underneath it moves. `clampToGround` instead drapes the line
    // over every DEM vertex it crosses, so at Lukla — 60 m of rise in 515 m,
    // across terrain tiles that never resolved the cut-and-fill of the strip
    // itself — the centreline visibly bent and rippled over the ground rather
    // than running down the runway.
    //
    // Once the thresholds have been surveyed against that same terrain, the
    // honest line is the straight one between them.
    //
    // Deliberately no `depthFailMaterial`. Adding one made the paint render at
    // full strength *through* the world: lined up on Mumbai's 14, the 09/27
    // centreline 850 m to the north drew as a bright dashed line straight
    // across the horizon, over terrain, buildings and everything between. Paint
    // on the ground is occluded by the ground, and letting the depth buffer say
    // so is the whole point of drawing it in 3D.
    const centreline = surveyed
      ? {
          positions: Cartesian3.fromDegreesArrayHeights([
            runway.leLon,
            runway.leLat,
            surveyed.leHeight + CENTRELINE_LIFT_METERS,
            runway.heLon,
            runway.heLat,
            surveyed.heHeight + CENTRELINE_LIFT_METERS
          ]),
          clampToGround: false
        }
      : // Without a survey the only heights available are catalogue MSL, which is
        // the wrong datum for this globe by tens of metres. Draping is imperfect
        // but stays attached to the ground; these are distant fields where the
        // ripple is well under a pixel.
        {
          positions: Cartesian3.fromDegreesArray([
            runway.leLon,
            runway.leLat,
            runway.heLon,
            runway.heLat
          ]),
          clampToGround: true,
          classificationType: ClassificationType.TERRAIN
        };

    this.add(
      new Entity({
        id: `${prefix}-centreline`,
        polyline: {
          ...centreline,
          width: 2,
          material,
          // Centrelines are approach and rollout guidance, not cartography. At
          // 60 km every runway within a metro area painted a dashed line across
          // the sky at eye level — from Mumbai's 14 you saw 09/27, Juhu and Navi
          // Mumbai all at once, striping the horizon. Inside 6 km the line marks
          // the runway you are actually using or turning onto; past that it is
          // sub-pixel noise that only reads as a glitch.
          distanceDisplayCondition: new DistanceDisplayCondition(0, 6_000),
          // zIndex only applies to ground-clamped polylines. Supplying it to the
          // surveyed, straight 3D line is ignored and emits a warning every time a
          // focus airport is rebuilt.
          ...(surveyed ? {} : { zIndex: 30 })
        }
      })
    );

    const names = runwayNames(runway.id);
    this.addThresholdLabel(
      `${prefix}-le`,
      names[0],
      runway.leLon,
      runway.leLat,
      surveyed?.leHeight
    );
    this.addThresholdLabel(
      `${prefix}-he`,
      names[1],
      runway.heLon,
      runway.heLat,
      surveyed?.heHeight
    );
    if (runway.lighted) this.addRunwayLights(runway, surveyed);
  }

  private addRunwayLights(runway: CatalogRunway, surveyed?: RunwayElevationFix): void {
    const collection = this.buildingLights;
    if (!collection) return;
    const length = Math.max(1, runway.lengthM);
    const steps = Math.max(2, Math.floor(length / 60));
    const meanLat = ((runway.leLat + runway.heLat) * 0.5 * Math.PI) / 180;
    const east = (runway.heLon - runway.leLon) * 111_320 * Math.cos(meanLat);
    const north = (runway.heLat - runway.leLat) * 110_540;
    const magnitude = Math.max(1, Math.hypot(east, north));
    const sideEast = (-north / magnitude) * runway.widthM * 0.5;
    const sideNorth = (east / magnitude) * runway.widthM * 0.5;
    const add = (
      longitude: number,
      latitude: number,
      height: number,
      profile: AirportLightProfile
    ) =>
      collection.add({
        id: profile.kind,
        position: Cartesian3.fromDegrees(longitude, latitude, height),
        color: profile.color,
        pixelSize: profile.pixelSize,
        outlineColor: Color.BLACK.withAlpha(0.35),
        outlineWidth: 0.5,
        scaleByDistance: new NearFarScalar(
          250,
          profile.nearScale,
          this.lightDetailRadius,
          profile.farScale
        ),
        distanceDisplayCondition: new DistanceDisplayCondition(0, this.lightDetailRadius)
      });
    const addSurface = (
      longitude: number,
      latitude: number,
      t: number,
      profile: AirportLightProfile,
      lateralSurfaceHeight?: number
    ) => {
      const anchor = runwayFixtureAnchor(runway, t, surveyed);
      const residentSurface = surveyed ? undefined : this.ground?.sample(longitude, latitude);
      const surfaceHeight = lateralSurfaceHeight ?? residentSurface ?? anchor.surfaceHeightMeters;
      const fixtureHeight = surfaceHeight + RUNWAY_SURFACE_LIGHT_OFFSET_METERS;
      this.maximumSurfaceFixtureDelta = Math.max(
        this.maximumSurfaceFixtureDelta,
        Math.abs(fixtureHeight - surfaceHeight)
      );
      add(longitude, latitude, fixtureHeight, profile);
    };
    for (let index = 0; index <= steps; index += 1) {
      const t = index / steps;
      const longitude = runway.leLon + (runway.heLon - runway.leLon) * t;
      const latitude = runway.leLat + (runway.heLat - runway.leLat) * t;
      for (const side of [-1, 1]) {
        addSurface(
          longitude + (sideEast * side) / Math.max(1, 111_320 * Math.cos(meanLat)),
          latitude + (sideNorth * side) / 110_540,
          t,
          AIRPORT_LIGHT_PROFILES.edge
        );
      }
      if (index > 0 && index < steps && index % 2 === 0) {
        addSurface(longitude, latitude, t, AIRPORT_LIGHT_PROFILES.centerline);
      }
    }
    for (const endpoint of [
      { longitude: runway.leLon, latitude: runway.leLat, t: 0, direction: -1 },
      { longitude: runway.heLon, latitude: runway.heLat, t: 1, direction: 1 }
    ]) {
      for (const across of [-0.75, 0, 0.75]) {
        const acrossEast = sideEast * 2 * across;
        const acrossNorth = sideNorth * 2 * across;
        addSurface(
          endpoint.longitude + acrossEast / Math.max(1, 111_320 * Math.cos(meanLat)),
          endpoint.latitude + acrossNorth / 110_540,
          endpoint.t,
          AIRPORT_LIGHT_PROFILES.threshold
        );
        const endEast = (east / magnitude) * endpoint.direction * 2.5;
        const endNorth = (north / magnitude) * endpoint.direction * 2.5;
        addSurface(
          endpoint.longitude + (acrossEast + endEast) / Math.max(1, 111_320 * Math.cos(meanLat)),
          endpoint.latitude + (acrossNorth + endNorth) / 110_540,
          endpoint.t,
          AIRPORT_LIGHT_PROFILES["runway-end"]
        );
      }
    }
    // Conservative symmetric approach bars: the catalogue identifies the
    // runway axis but not a certified ALS family, so no standard is claimed.
    for (const direction of [-1, 1]) {
      const origin =
        direction < 0
          ? {
              longitude: runway.leLon,
              latitude: runway.leLat,
              height: runwaySurfaceHeightAt(runway, 0, surveyed)
            }
          : {
              longitude: runway.heLon,
              latitude: runway.heLat,
              height: runwaySurfaceHeightAt(runway, 1, surveyed)
            };
      for (let index = 1; index <= 6; index += 1) {
        const alongEast = (east / magnitude) * 50 * index * direction;
        const alongNorth = (north / magnitude) * 50 * index * direction;
        const longitude = origin.longitude + alongEast / Math.max(1, 111_320 * Math.cos(meanLat));
        const latitude = origin.latitude + alongNorth / 110_540;
        const terrainHeight = this.ground?.sample(longitude, latitude);
        add(
          longitude,
          latitude,
          (terrainHeight ?? origin.height) + APPROACH_LIGHT_SUPPORT_HEIGHT_METERS,
          AIRPORT_LIGHT_PROFILES.approach
        );
      }
    }
  }

  private addAirportBeacon(airport: AirportCatalogEntry): void {
    const collection = this.buildingLights;
    if (!collection) return;
    const surfaceHeight =
      (airport.id === this.focusAirport?.id ? this.elevations?.fieldHeight : undefined) ??
      this.ground?.sample(airport.longitude, airport.latitude) ??
      airport.elevationM;
    const profile = AIRPORT_LIGHT_PROFILES.beacon;
    collection.add({
      id: profile.kind,
      position: Cartesian3.fromDegrees(airport.longitude, airport.latitude, surfaceHeight + 22),
      color: profile.color,
      pixelSize: profile.pixelSize,
      outlineColor: Color.BLACK.withAlpha(0.35),
      outlineWidth: 0.5,
      scaleByDistance: new NearFarScalar(
        250,
        profile.nearScale,
        this.lightDetailRadius,
        profile.farScale
      ),
      distanceDisplayCondition: new DistanceDisplayCondition(0, this.lightDetailRadius)
    });
  }

  private updateLightCollection(lights: PointPrimitiveCollection): void {
    lights.show =
      this.forceLightVisibility ||
      (this.lightVisibility &&
        this.nightFactor > 0.16 &&
        this.groundMetresPerPixel <= AIRPORT_LIGHT_MAX_GROUND_MPP);
    for (let index = 0; index < lights.length; index += 1) {
      const point = lights.get(index);
      const kind = point.id as AirportLightKind | undefined;
      const profile = kind ? AIRPORT_LIGHT_PROFILES[kind] : undefined;
      if (profile) {
        point.color = profile.color;
        point.pixelSize = profile.pixelSize * (1 + this.atmosphericScatter * 0.12);
        point.scaleByDistance = new NearFarScalar(
          250,
          profile.nearScale,
          this.lightDetailRadius,
          profile.farScale * (1 + this.atmosphericScatter * 0.08)
        );
      }
      point.distanceDisplayCondition = new DistanceDisplayCondition(0, this.lightDetailRadius);
    }
  }

  private pointVisible(position: Cartesian3): boolean {
    // "Visible" here means the fixture survived the explicit show/night/MPP
    // chain and its DistanceDisplayCondition. Frustum culling is intentionally
    // left to Cesium: an approach bar just outside the current viewport is
    // still operationally available and must not be diagnosed as switched off.
    return Cartesian3.distance(this.viewer.camera.positionWC, position) <= this.lightDetailRadius;
  }

  /**
   * `height` is the surveyed threshold elevation, when one exists.
   *
   * Falling back to `CLAMP_TO_GROUND` is what put Lukla's "06" partway up the
   * mountainside: clamping resolves against whichever terrain tile is currently
   * loaded, and on a 12% strip in a gorge a coarse tile can sit a few hundred
   * metres above the threshold. Pinning the label to the measured height keeps
   * it on the pavement no matter which LOD is resident.
   */
  private addThresholdLabel(
    id: string,
    text: string,
    longitude: number,
    latitude: number,
    height?: number
  ): void {
    if (!text) return;
    const pinned = Number.isFinite(height);
    this.add(
      new Entity({
        id,
        position: pinned
          ? Cartesian3.fromDegrees(longitude, latitude, height! + CENTRELINE_LIFT_METERS)
          : Cartesian3.fromDegrees(longitude, latitude),
        label: {
          text,
          font: "700 19px Inter, Arial, sans-serif",
          fillColor: Color.WHITE,
          outlineColor: Color.BLACK,
          outlineWidth: 3,
          style: LabelStyle.FILL_AND_OUTLINE,
          verticalOrigin: VerticalOrigin.CENTER,
          heightReference: pinned ? HeightReference.NONE : HeightReference.CLAMP_TO_GROUND,
          scaleByDistance: new NearFarScalar(200, 1.15, 30_000, 0.35),
          translucencyByDistance: new NearFarScalar(200, 1, 45_000, 0),
          distanceDisplayCondition: new DistanceDisplayCondition(0, 45_000),
          disableDepthTestDistance: 0
        }
      })
    );
  }

  private add(entity: Entity): void {
    this.viewer.entities.add(entity);
    this.entityIds.add(entity.id);
    this.buildingBucket?.add(entity.id);
  }

  private removeAirport(airportId: string): void {
    const bucket = this.airportEntities.get(airportId);
    if (!bucket) return;
    for (const id of bucket) {
      this.viewer.entities.removeById(id);
      this.entityIds.delete(id);
    }
    this.airportEntities.delete(airportId);
    const lights = this.lightCollections.get(airportId);
    if (lights) this.viewer.scene.primitives.remove(lights);
    this.lightCollections.delete(airportId);
  }
}

function emptyAirportLightCounts(): AirportLightCounts {
  return {
    edge: 0,
    centerline: 0,
    threshold: 0,
    "runway-end": 0,
    approach: 0,
    beacon: 0
  };
}

function validRunway(runway: CatalogRunway): boolean {
  return (
    Number.isFinite(runway.leLat) &&
    Number.isFinite(runway.leLon) &&
    Number.isFinite(runway.heLat) &&
    Number.isFinite(runway.heLon) &&
    Math.hypot(runway.heLat - runway.leLat, runway.heLon - runway.leLon) > 1e-6 &&
    runway.widthM > 0
  );
}

function runwayNames(id: string): [string, string] {
  const [low = "", high = ""] = id.split("/");
  return [low.trim().toUpperCase(), high.trim().toUpperCase()];
}

function approximateDistanceMeters(
  latitudeA: number,
  longitudeA: number,
  latitudeB: number,
  longitudeB: number
): number {
  const radians = Math.PI / 180;
  const meanLatitude = (latitudeA + latitudeB) * 0.5 * radians;
  const north = (latitudeB - latitudeA) * 111_320;
  const longitudeDelta = ((longitudeB - longitudeA + 540) % 360) - 180;
  const east = longitudeDelta * 111_320 * Math.cos(meanLatitude);
  return Math.hypot(east, north);
}
