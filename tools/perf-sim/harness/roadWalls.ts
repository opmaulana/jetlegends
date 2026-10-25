/**
 * Which semantic roads the shipping renderer turns into terrain-classified
 * GroundPolylinePrimitive volumes, decided by the game's own policy functions.
 *
 * Mirrors ProceduralRoadRenderer.rebuild(): relevance band -> visual policy ->
 * roadLodFor (near is demoted to mid outside the 4 km near-detail band) ->
 * roadSurfaceEnabledAt. "near" becomes a metric ribbon Primitive (not
 * classified); "mid"/"far" becomes a ground polyline wall; major roads also get
 * a translucent ground-polyline glow wall at night.
 */
import { Cartographic, Rectangle } from "cesium";
import { ApproximateTerrainHeights } from "./cesiumInternals";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { groundMetresPerPixel } from "../../../src/cesium/PlanetImagery";
import {
  resolveRoadWidth,
  roadLodFor,
  roadPixelWidth,
  roadSegmentVisibleInPolicy,
  roadSurfaceEnabledAt,
  roadVisualPolicyForBand
} from "../../../src/world/roads";
import { ROAD_NEAR_DETAIL_ENTER_METERS } from "../../../src/world/roads/RoadVisualBand";
import type { Camera, Wall } from "./classificationRaster";
import type { LocalSegment } from "./nyc";

let terrainHeightsLoaded = false;

/** Load Cesium's shipped approximateTerrainHeights.json without a network fetch. */
export function loadApproximateTerrainHeights(): void {
  if (terrainHeightsLoaded) return;
  const require = createRequire(import.meta.url);
  const path = require.resolve("@cesium/engine/Source/Assets/approximateTerrainHeights.json");
  ApproximateTerrainHeights._terrainHeights = JSON.parse(
    readFileSync(path, "utf8")
  );
  terrainHeightsLoaded = true;
}

/** The volume height range Cesium itself assigns to a segment. */
export function cesiumVolumeHeights(segment: LocalSegment): { bottom: number; top: number } {
  const rectangle = Rectangle.fromCartographicArray(
    segment.segment.geometry.map((point) => Cartographic.fromDegrees(point.longitude, point.latitude))
  );
  const heights = ApproximateTerrainHeights.getMinimumMaximumHeights(rectangle);
  return { bottom: heights.minimumTerrainHeight, top: heights.maximumTerrainHeight };
}

export interface RoadWallScenario {
  camera: Camera;
  cssHeight: number;
  devicePixelRatio: number;
  quality: "high" | "ultra";
  night: boolean;
  /** Render tile edge, metres. Road render tiles are split below z13. */
  tileMeters?: number;
}

export interface RoadWallSelection {
  surfaceWalls: Wall[];
  glowWalls: Wall[];
  metricRibbonSegments: number;
  cheapCorridorSegments: number;
  groundPolylineSegments: number;
  groundMetresPerPixel: number;
  volumeHeights: { bottom: number; top: number };
}

/** Ground footprint of the view frustum, as WorldRelevanceField builds CORE. */
function frustumFootprint(camera: Camera): { x: number; y: number }[] {
  const h = (camera.headingDegrees * Math.PI) / 180;
  const p = (camera.pitchDegrees * Math.PI) / 180;
  const forward = { x: Math.sin(h) * Math.cos(p), y: Math.cos(h) * Math.cos(p), z: Math.sin(p) };
  const right = { x: Math.cos(h), y: -Math.sin(h), z: 0 };
  const up = {
    x: right.y * forward.z - right.z * forward.y,
    y: right.z * forward.x - right.x * forward.z,
    z: right.x * forward.y - right.y * forward.x
  };
  const tv = Math.tan(((camera.verticalFovDegrees * Math.PI) / 180) / 2);
  const th = tv * camera.aspect;
  const altitude = camera.altitudeMeters;
  const visualHorizon = Math.min(35_000, Math.max(7_000, 5_000 + Math.sqrt(altitude) * 120));
  const points = [{ x: 0, y: 0 }];
  for (const [sx, sy] of [
    [-th, -tv],
    [th, -tv],
    [th, tv],
    [-th, tv],
    [0, 0]
  ]) {
    const d = {
      x: forward.x + right.x * sx + up.x * sy,
      y: forward.y + right.y * sx + up.y * sy,
      z: forward.z + right.z * sx + up.z * sy
    };
    if (d.z < -1e-6) {
      const t = altitude / -d.z;
      points.push({ x: d.x * t, y: d.y * t });
    } else {
      const m = Math.hypot(d.x, d.y) || 1;
      points.push({ x: (d.x / m) * visualHorizon, y: (d.y / m) * visualHorizon });
    }
  }
  return points;
}

function insideConvex(point: { x: number; y: number }, polygon: { x: number; y: number }[]): boolean {
  // Footprint points are not ordered; use the hull's angular order about its centroid.
  const cx = polygon.reduce((s, q) => s + q.x, 0) / polygon.length;
  const cy = polygon.reduce((s, q) => s + q.y, 0) / polygon.length;
  const ordered = [...polygon].sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
  for (let index = 0; index < ordered.length; index += 1) {
    const a = ordered[index];
    const b = ordered[(index + 1) % ordered.length];
    if ((b.x - a.x) * (point.y - a.y) - (b.y - a.y) * (point.x - a.x) < -1e-6) return false;
  }
  return true;
}

export function selectRoadWalls(
  segments: readonly LocalSegment[],
  scenario: RoadWallScenario,
  heightOverride?: { bottom: number; top: number }
): RoadWallSelection {
  loadApproximateTerrainHeights();
  const { camera } = scenario;
  const tileMeters = scenario.tileMeters ?? 1_850;
  const mpp = groundMetresPerPixel(
    camera.altitudeMeters,
    (camera.verticalFovDegrees * Math.PI) / 180,
    scenario.cssHeight
  );
  const footprint = frustumFootprint(camera);
  const nearGuard = Math.min(5_000, Math.max(900, 750 + Math.sqrt(camera.altitudeMeters) * 45));
  const tileRadius = (tileMeters * Math.SQRT2) / 2;
  const surfaceWalls: Wall[] = [];
  const glowWalls: Wall[] = [];
  let metricRibbonSegments = 0;
  let cheapCorridorSegments = 0;
  let groundPolylineSegments = 0;
  let volumeHeights = heightOverride ?? { bottom: 0, top: 0 };
  for (const entry of segments) {
    const first = entry.local[0];
    const tileCentre = {
      x: (Math.floor(first.east / tileMeters) + 0.5) * tileMeters,
      y: (Math.floor(first.north / tileMeters) + 0.5) * tileMeters
    };
    const centreDistance = Math.hypot(tileCentre.x, tileCentre.y);
    const tileTouchesCore =
      insideConvex(tileCentre, footprint) ||
      footprint.some((point) => Math.hypot(point.x - tileCentre.x, point.y - tileCentre.y) <= tileRadius);
    let band: "CORE" | "NEAR_GUARD" | "OUTSIDE" = "OUTSIDE";
    if (tileTouchesCore) band = "CORE";
    else if (
      footprint.some((point) => Math.hypot(point.x - tileCentre.x, point.y - tileCentre.y) - tileRadius <= nearGuard)
    )
      band = "NEAR_GUARD";
    if (band === "OUTSIDE") continue;
    const policy = roadVisualPolicyForBand(band, camera.altitudeMeters);
    if (!roadSegmentVisibleInPolicy(entry.segment, policy)) continue;
    const width = resolveRoadWidth(entry.segment);
    const nearDetail = Math.max(0, centreDistance - tileRadius) <= ROAD_NEAR_DETAIL_ENTER_METERS;
    const rawLod = roadLodFor(entry.segment.roadClass, width, mpp);
    const lod = rawLod === "near" && !nearDetail ? "mid" : rawLod;
    if (lod === "hidden") continue;
    if (!roadSurfaceEnabledAt(entry.segment.roadClass, mpp, scenario.quality, 1)) continue;
    if (policy.tier === "CORRIDOR" || policy.tier === "MAJOR_NETWORK") {
      cheapCorridorSegments += 1;
      continue;
    }
    const heights = heightOverride ?? cesiumVolumeHeights(entry);
    volumeHeights = heights;
    const walls = (widthPx: number): Wall[] =>
      entry.local.slice(1).map((point, index) => ({
        a: entry.local[index],
        b: point,
        bottom: heights.bottom,
        top: heights.top,
        widthPx: widthPx * scenario.devicePixelRatio
      }));
    const major = ["motorway", "trunk", "primary"].includes(entry.segment.roadClass);
    if (scenario.night && (major || ["secondary", "tertiary"].includes(entry.segment.roadClass))) {
      const hierarchy = major ? 1 : 0.62;
      glowWalls.push(...walls(Math.max(1, Math.min(3, roadPixelWidth(width * 0.42 * hierarchy, mpp)))));
    }
    if (lod === "near") {
      metricRibbonSegments += 1;
    } else {
      groundPolylineSegments += 1;
      surfaceWalls.push(...walls(roadPixelWidth(width, mpp)));
    }
  }
  return {
    surfaceWalls,
    glowWalls,
    metricRibbonSegments,
    cheapCorridorSegments,
    groundPolylineSegments,
    groundMetresPerPixel: mpp,
    volumeHeights
  };
}
