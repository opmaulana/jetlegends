import {
  Cartesian3,
  ClassificationType,
  Color,
  DistanceDisplayCondition,
  Entity,
  HeightReference,
  LabelStyle,
  NearFarScalar,
  PolylineDashMaterialProperty,
  VerticalOrigin,
  type Viewer
} from "cesium";
import type { AirportCatalogEntry, CatalogRunway } from "../data/AirportCatalog";
import type { AirportElevationFix } from "./CesiumRunwayElevations";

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
  private lastLatitude = Number.NaN;
  private lastLongitude = Number.NaN;

  constructor(private readonly viewer: Viewer) {}

  setCatalog(airports: readonly AirportCatalogEntry[]): void {
    this.catalog = airports;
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
    this.buildingBucket = bucket;

    for (let index = 0; index < airport.runways.length; index += 1) {
      const runway = airport.runways[index];
      if (!validRunway(runway)) continue;
      this.addRunway(airport, runway, index);
    }
    this.buildingBucket = null;
  }

  clear(): void {
    for (const id of this.entityIds) this.viewer.entities.removeById(id);
    this.entityIds.clear();
    this.airportEntities.clear();
    this.focusAirport = null;
    this.elevations = null;
    this.lastLatitude = Number.NaN;
    this.lastLongitude = Number.NaN;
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
    const surveyed = airport.id === this.focusAirport?.id
      ? this.elevations?.runways.get(runway.id)
      : undefined;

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
          runway.leLon, runway.leLat, surveyed.leHeight + CENTRELINE_LIFT_METERS,
          runway.heLon, runway.heLat, surveyed.heHeight + CENTRELINE_LIFT_METERS
        ]),
        clampToGround: false
      }
      // Without a survey the only heights available are catalogue MSL, which is
      // the wrong datum for this globe by tens of metres. Draping is imperfect
      // but stays attached to the ground; these are distant fields where the
      // ripple is well under a pixel.
      : {
        positions: Cartesian3.fromDegreesArray([
          runway.leLon, runway.leLat, runway.heLon, runway.heLat
        ]),
        clampToGround: true,
        classificationType: ClassificationType.TERRAIN
      };

    this.add(new Entity({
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
    }));

    const names = runwayNames(runway.id);
    this.addThresholdLabel(`${prefix}-le`, names[0], runway.leLon, runway.leLat, surveyed?.leHeight);
    this.addThresholdLabel(`${prefix}-he`, names[1], runway.heLon, runway.heLat, surveyed?.heHeight);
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
    this.add(new Entity({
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
    }));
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
  }
}

function validRunway(runway: CatalogRunway): boolean {
  return Number.isFinite(runway.leLat) && Number.isFinite(runway.leLon)
    && Number.isFinite(runway.heLat) && Number.isFinite(runway.heLon)
    && Math.hypot(runway.heLat - runway.leLat, runway.heLon - runway.leLon) > 1e-6
    && runway.widthM > 0;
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
  const meanLatitude = ((latitudeA + latitudeB) * 0.5) * radians;
  const north = (latitudeB - latitudeA) * 111_320;
  const longitudeDelta = ((longitudeB - longitudeA + 540) % 360) - 180;
  const east = longitudeDelta * 111_320 * Math.cos(meanLatitude);
  return Math.hypot(east, north);
}
