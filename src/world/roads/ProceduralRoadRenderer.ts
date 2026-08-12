import {
  BillboardCollection,
  BoundingSphere,
  Cartesian3,
  Cartographic,
  Color,
  ColorGeometryInstanceAttribute,
  ComponentDatatype,
  DistanceDisplayCondition,
  DistanceDisplayConditionGeometryInstanceAttribute,
  Geometry,
  GeometryAttribute,
  GeometryAttributes,
  GeometryInstance,
  GroundPolylineGeometry,
  GroundPolylinePrimitive,
  HeightReference,
  Material,
  PerInstanceColorAppearance,
  PolylineCollection,
  PolylineColorAppearance,
  Primitive,
  PrimitiveType,
  type Viewer
} from "cesium";
import type { NightLightingState } from "../night";
import type { CivilizationRenderBudget } from "../../game/AdaptiveQuality";
import { activeRoadFlags, resolveRoadWidth, roadSurfaceAt } from "./RoadSemantics";
import {
  ROAD_SURFACE_BIAS_METERS,
  roadLodFor,
  roadPixelWidth,
  roadSurfaceEnabledAt
} from "./RoadLod";
import { buildMetricRoadRibbon } from "./MetricRoadGeometry";
import {
  deterministicRoadLightFixtures,
  roadLightingProfile,
  roadStableUnit
} from "./RoadNightLighting";
import {
  createRoadTrafficStreams,
  RoadTrafficSystem,
  type RoadTrafficStream
} from "./RoadTrafficSystem";
import type { RoadGraphTile, RoadSegment, RoadSurface } from "./RoadGraph";

interface RenderedRoadTile {
  data: RoadGraphTile;
  dataVertices: number;
  surface?: GroundPolylinePrimitive;
  shoulders?: Primitive;
  nearSurface?: Primitive;
  markings?: Primitive;
  bridges?: PolylineCollection;
  lights?: BillboardCollection;
  glow?: GroundPolylinePrimitive;
  traffic?: BillboardCollection;
  semantics?: GroundPolylinePrimitive;
  trafficStreams: readonly RoadTrafficStream[];
  lastMpp: number;
  lastNightBand: number;
  lastLampBand: number;
  lastEmissionBand: number;
  lastQuality: NightLightingState["quality"];
  lastBudgetBand: number;
  renderedSegments: number;
  renderedVertices: number;
  renderedTriangles: number;
  metricVertices: number;
  metricTriangles: number;
  eligibleLitRoads: number;
  glowSegments: number;
  glowVertices: number;
  glowAnchors: Cartesian3[];
}

export interface ProceduralRoadStats {
  tiles: number;
  segments: number;
  roadVertices: number;
  renderedSegments: number;
  renderedVertices: number;
  roadTriangles: number;
  metricRoadVertices: number;
  metricRoadTriangles: number;
  metricRoadDrawCalls: number;
  roadLightInstances: number;
  generatedLampInstances: number;
  visibleLampInstances: number;
  eligibleLitRoads: number;
  roadGlowSegments: number;
  visibleRoadGlowSegments: number;
  roadGlowVertices: number;
  visibleRoadGlowVertices: number;
  trafficStreams: number;
  trafficInstances: number;
  drawBatches: number;
}

const SURFACE_COLORS: Record<RoadSurface, Color> = {
  asphalt: Color.fromCssColorString("#34373a"),
  concrete: Color.fromCssColorString("#77766f"),
  paved: Color.fromCssColorString("#55585a"),
  gravel: Color.fromCssColorString("#756c5a"),
  dirt: Color.fromCssColorString("#795b3b"),
  paving_stones: Color.fromCssColorString("#77736b"),
  metal: Color.fromCssColorString("#646b70"),
  unknown: Color.fromCssColorString("#4b4d4e")
};

function destroyPrimitive<T extends { isDestroyed(): boolean; destroy(): unknown }>(
  primitive?: T
): void {
  if (primitive && !primitive.isDestroyed()) primitive.destroy();
}

export function surfaceAnchoredHeight(
  semanticHeight: number | undefined,
  sampledHeight: number | undefined,
  biasMeters = ROAD_SURFACE_BIAS_METERS
): number {
  return (sampledHeight ?? semanticHeight ?? 0) + biasMeters;
}

let lightSprite: HTMLCanvasElement | undefined;
function roadLightSprite(): HTMLCanvasElement {
  if (lightSprite) return lightSprite;
  const canvas = document.createElement("canvas");
  canvas.width = 16;
  canvas.height = 16;
  const context = canvas.getContext("2d")!;
  const gradient = context.createRadialGradient(8, 8, 0, 8, 8, 8);
  gradient.addColorStop(0, "rgba(255,241,190,1)");
  gradient.addColorStop(0.25, "rgba(255,196,94,.8)");
  gradient.addColorStop(1, "rgba(255,160,50,0)");
  context.fillStyle = gradient;
  context.fillRect(0, 0, 16, 16);
  lightSprite = canvas;
  return canvas;
}

/**
 * Vehicle light strength for a night factor and the traffic LOD weight.
 *
 * The floor is what makes this a crossfade instead of a switch: at cruise the
 * corridor still carries *moving* light, it is just not resolved into
 * individual vehicles. Descent resolves them rather than introducing them.
 */
export function headlightAlpha(nightFactor: number, trafficWeight: number): number {
  return (nightFactor > 0.2 ? 0.9 : 0.22) * (0.28 + 0.72 * Math.min(1, Math.max(0, trafficWeight)));
}

export function taillightAlpha(nightFactor: number, trafficWeight: number): number {
  return (
    (nightFactor > 0.2 ? 0.82 : 0.12) * (0.24 + 0.76 * Math.min(1, Math.max(0, trafficWeight)))
  );
}

/** Coarse pressure bands keep bottleneck-attribution changes shader-only. */
export function roadMaterializationBand(qualityPressure: number): number {
  const bounded = Math.min(1, Math.max(0, qualityPressure));
  if (bounded > 0.8) return 1;
  if (bounded > 0.5) return 2;
  if (bounded > 0.2) return 3;
  return 4;
}

/** Tile-batched semantic road surfaces, connector patches, bridges and lights. */
export class ProceduralRoadRenderer {
  private readonly tiles = new Map<string, RenderedRoadTile>();
  private readonly rebuildQueue = new Set<string>();
  private state?: NightLightingState;
  private budget?: CivilizationRenderBudget;
  private settlementIntensity = 0;
  private readonly trafficSystem = new RoadTrafficSystem();
  private lastTrafficUpdateMs = performance.now();
  private lastTrafficVisualUpdateMs = 0;
  private trafficVisible = true;
  private roadsVisible = true;
  private lightsVisible = true;
  private glowVisible = true;
  private representation: "surface" | "semantics" | "metric" = "surface";
  private readonly surfaceHeights = new Map<string, number>();
  private readonly trafficSurfaceHeights = new Map<string, number>();
  private readonly visibilityOffset = new Cartesian3();
  private lastVisibilityStatsMs = Number.NEGATIVE_INFINITY;
  private cachedVisibleLampInstances = 0;
  private cachedVisibleGlowSegments = 0;
  private cachedVisibleGlowVertices = 0;
  private readonly forceNightVisibility =
    import.meta.env.DEV &&
    new URLSearchParams(window.location.search).get("forceRoadNightVisibility") === "1";

  constructor(private readonly viewer: Viewer) {}

  get rebuildQueueDepth(): number {
    return this.rebuildQueue.size;
  }

  setVisibility(
    roads: boolean,
    lights: boolean,
    glow = lights,
    traffic = lights,
    force = false
  ): void {
    if (
      !force &&
      roads === this.roadsVisible &&
      lights === this.lightsVisible &&
      glow === this.glowVisible &&
      traffic === this.trafficVisible
    )
      return;
    this.roadsVisible = roads;
    this.lightsVisible = lights;
    this.glowVisible = glow;
    this.trafficVisible = traffic;
    for (const tile of this.tiles.values()) {
      if (tile.surface) tile.surface.show = roads;
      if (tile.shoulders) tile.shoulders.show = roads;
      if (tile.nearSurface) tile.nearSurface.show = roads;
      if (tile.markings) tile.markings.show = roads;
      if (tile.bridges) tile.bridges.show = roads;
      if (tile.lights) tile.lights.show = lights;
      if (tile.glow) tile.glow.show = glow;
      if (tile.traffic) tile.traffic.show = traffic;
      if (tile.semantics) tile.semantics.show = roads && this.representation === "semantics";
    }
  }

  setRepresentation(representation: "surface" | "semantics" | "metric"): void {
    if (representation === this.representation) return;
    this.representation = representation;
    for (const key of this.tiles.keys()) this.rebuildQueue.add(key);
  }

  activateTile(key: string, tile: RoadGraphTile, groundMpp: number): void {
    this.deactivateTile(key);
    const rendered: RenderedRoadTile = {
      data: tile,
      dataVertices: tile.segments.reduce((sum, segment) => sum + segment.geometry.length, 0),
      lastMpp: groundMpp,
      lastNightBand: -1,
      lastLampBand: -1,
      lastEmissionBand: -1,
      lastQuality: this.state?.quality ?? "high",
      lastBudgetBand: -1,
      renderedSegments: 0,
      renderedVertices: 0,
      renderedTriangles: 0,
      metricVertices: 0,
      metricTriangles: 0,
      eligibleLitRoads: 0,
      glowSegments: 0,
      glowVertices: 0,
      glowAnchors: [],
      trafficStreams: []
    };
    this.tiles.set(key, rendered);
    // Fetch/decode may complete between rendered frames. Defer Cesium geometry
    // construction to the frame-budgeted update instead of materializing a
    // whole dense tile inside the promise continuation.
    this.rebuildQueue.add(key);
  }

  deactivateTile(key: string): void {
    const tile = this.tiles.get(key);
    if (!tile) return;
    if (tile.surface) this.viewer.scene.groundPrimitives.remove(tile.surface);
    if (tile.shoulders) this.viewer.scene.primitives.remove(tile.shoulders);
    if (tile.nearSurface) this.viewer.scene.primitives.remove(tile.nearSurface);
    if (tile.markings) this.viewer.scene.primitives.remove(tile.markings);
    if (tile.bridges) this.viewer.scene.primitives.remove(tile.bridges);
    if (tile.lights) this.viewer.scene.primitives.remove(tile.lights);
    if (tile.glow) this.viewer.scene.groundPrimitives.remove(tile.glow);
    if (tile.traffic) this.viewer.scene.primitives.remove(tile.traffic);
    if (tile.semantics) this.viewer.scene.groundPrimitives.remove(tile.semantics);
    this.rebuildQueue.delete(key);
    this.tiles.delete(key);
  }

  update(
    state: NightLightingState,
    settlementIntensity: number,
    budget?: CivilizationRenderBudget
  ): void {
    this.state = state;
    this.budget = budget;
    this.settlementIntensity = Math.max(0, Math.min(1, settlementIntensity));
    const nowMs = performance.now();
    this.trafficSystem.update((nowMs - this.lastTrafficUpdateMs) / 1000);
    this.lastTrafficUpdateMs = nowMs;
    const nightBand =
      this.forceNightVisibility ||
      (state.nightFactor > 0.2 && state.majorRoadGlowWeight + state.localRoadGlowWeight > 0.05)
        ? 1
        : 0;
    // Lamp existence is a discrete decision baked into a rebuilt billboard
    // batch, so it needs its own rebuild trigger. Without it the fixtures could
    // sit at whatever strength the last mpp-ratio rebuild happened to bake,
    // which is exactly the kind of stale representation that shows up as a
    // brightness step.
    const lampBand = this.forceNightVisibility
      ? 5
      : Math.round(Math.min(1, Math.max(0, state.streetLampWeight)) * 5);
    const emissionBand = Math.round(
      Math.min(1, Math.max(this.settlementIntensity, state.regionalEmission)) * 5
    );
    for (const [key, tile] of this.tiles) {
      const ratio =
        Math.max(tile.lastMpp, state.groundMetresPerPixel) /
        Math.max(0.1, Math.min(tile.lastMpp, state.groundMetresPerPixel));
      const budgetBand = roadMaterializationBand(budget?.qualityPressure ?? 0);
      const urgent =
        ratio > 1.55 ||
        nightBand !== tile.lastNightBand ||
        lampBand !== tile.lastLampBand ||
        emissionBand !== tile.lastEmissionBand ||
        state.quality !== tile.lastQuality;
      if (urgent || budgetBand !== tile.lastBudgetBand) this.rebuildQueue.add(key);
    }
    // One expensive terrain-primitive rebuild per rendered frame. Night/LOD
    // transitions therefore refine progressively instead of synchronizing all
    // resident road tiles into the same long frame.
    const nextKey = this.rebuildQueue.values().next().value as string | undefined;
    if (nextKey) {
      this.rebuildQueue.delete(nextKey);
      const tile = this.tiles.get(nextKey);
      if (tile) this.rebuild(tile, state.groundMetresPerPixel);
    }
    if (nowMs - this.lastTrafficVisualUpdateMs >= 100) {
      this.lastTrafficVisualUpdateMs = nowMs;
      this.updateTrafficPositions(state);
    }
  }

  get stats(): ProceduralRoadStats {
    this.refreshVisibilityStats();
    let segments = 0;
    let vertices = 0;
    let lights = 0;
    let batches = 0;
    let renderedSegments = 0;
    let renderedVertices = 0;
    let renderedTriangles = 0;
    let metricVertices = 0;
    let metricTriangles = 0;
    let metricDrawCalls = 0;
    let glowVertices = 0;
    let glowSegments = 0;
    let eligibleLitRoads = 0;
    let trafficStreams = 0;
    let trafficInstances = 0;
    for (const tile of this.tiles.values()) {
      segments += tile.data.segments.length;
      vertices += tile.dataVertices;
      lights += tile.lights?.length ?? 0;
      eligibleLitRoads += tile.eligibleLitRoads;
      glowSegments += tile.glowSegments;
      glowVertices += tile.glowVertices;
      trafficStreams += tile.trafficStreams.length;
      trafficInstances += tile.traffic?.length ?? 0;
      renderedSegments += tile.renderedSegments;
      renderedVertices += tile.renderedVertices;
      renderedTriangles += tile.renderedTriangles;
      metricVertices += tile.metricVertices;
      metricTriangles += tile.metricTriangles;
      metricDrawCalls +=
        Number(!!tile.nearSurface) + Number(!!tile.shoulders) + Number(!!tile.markings);
      batches +=
        Number(!!tile.surface) +
        Number(!!tile.shoulders) +
        Number(!!tile.nearSurface) +
        Number(!!tile.markings) +
        Number(!!tile.bridges) +
        Number(!!tile.lights) +
        Number(!!tile.glow) +
        Number(!!tile.traffic) +
        Number(!!tile.semantics);
    }
    return {
      tiles: this.tiles.size,
      segments,
      roadVertices: vertices,
      renderedSegments,
      renderedVertices,
      roadTriangles: renderedTriangles,
      metricRoadVertices: metricVertices,
      metricRoadTriangles: metricTriangles,
      metricRoadDrawCalls: metricDrawCalls,
      roadLightInstances: lights,
      generatedLampInstances: lights,
      visibleLampInstances: this.cachedVisibleLampInstances,
      eligibleLitRoads,
      roadGlowSegments: glowSegments,
      visibleRoadGlowSegments: this.cachedVisibleGlowSegments,
      roadGlowVertices: glowVertices,
      visibleRoadGlowVertices: this.cachedVisibleGlowVertices,
      trafficStreams,
      trafficInstances,
      drawBatches: batches
    };
  }

  destroy(): void {
    for (const key of [...this.tiles.keys()]) this.deactivateTile(key);
  }

  private rebuild(tile: RenderedRoadTile, mpp: number): void {
    if (tile.surface) this.viewer.scene.groundPrimitives.remove(tile.surface);
    if (tile.shoulders) this.viewer.scene.primitives.remove(tile.shoulders);
    if (tile.nearSurface) this.viewer.scene.primitives.remove(tile.nearSurface);
    if (tile.markings) this.viewer.scene.primitives.remove(tile.markings);
    if (tile.bridges) this.viewer.scene.primitives.remove(tile.bridges);
    if (tile.lights) this.viewer.scene.primitives.remove(tile.lights);
    if (tile.glow) this.viewer.scene.groundPrimitives.remove(tile.glow);
    if (tile.traffic) this.viewer.scene.primitives.remove(tile.traffic);
    if (tile.semantics) this.viewer.scene.groundPrimitives.remove(tile.semantics);
    tile.surface = undefined;
    tile.shoulders = undefined;
    tile.nearSurface = undefined;
    tile.markings = undefined;
    tile.bridges = undefined;
    tile.lights = undefined;
    tile.glow = undefined;
    tile.traffic = undefined;
    tile.semantics = undefined;
    tile.trafficStreams = [];

    const surfaces: GeometryInstance[] = [];
    const shoulders: GeometryInstance[] = [];
    const nearSurfaces: GeometryInstance[] = [];
    const markings: GeometryInstance[] = [];
    const semanticLines: GeometryInstance[] = [];
    const glowInstances: GeometryInstance[] = [];
    const glowColors = new Map<string, Color>();
    const bridges = new PolylineCollection();
    const visible = new Set<string>();
    const quality = this.state?.quality ?? "high";
    const budget = this.budget;
    const ultraRoadDetail = quality === "ultra";
    let renderedVertices = 0;
    let renderedTriangles = 0;
    let metricVertices = 0;
    let metricTriangles = 0;
    let eligibleLitRoads = 0;
    let glowSegments = 0;
    let glowVertices = 0;
    const glowAnchors: Cartesian3[] = [];
    const addMetricRibbon = (
      target: GeometryInstance[],
      id: string,
      segment: RoadSegment,
      widthMeters: number,
      color: Color,
      extraHeightMeters = 0
    ): boolean => {
      const geometry = this.metricRibbonGeometry(segment, widthMeters, extraHeightMeters);
      if (!geometry) return false;
      target.push(
        new GeometryInstance({
          id,
          geometry,
          attributes: { color: ColorGeometryInstanceAttribute.fromColor(color) }
        })
      );
      metricVertices += (geometry.attributes.position?.values.length ?? 0) / 3;
      metricTriangles += geometry.indices ? geometry.indices.length / 3 : 0;
      return true;
    };
    for (const segment of tile.data.segments) {
      const width = resolveRoadWidth(segment);
      const lod = roadLodFor(segment.roadClass, width, mpp);
      if (lod === "hidden") continue;
      if (this.representation === "metric" && lod !== "near") continue;
      if (!roadSurfaceEnabledAt(segment.roadClass, mpp, quality, budget?.roadDetail ?? 1)) continue;
      const flags = activeRoadFlags(segment);
      if (flags.has("tunnel") || flags.has("indoor")) continue;
      visible.add(segment.id);
      renderedVertices += segment.geometry.length;
      const ribbonTriangles = Math.max(0, segment.geometry.length - 1) * 2;
      // Local light interaction: at very low altitude the carriageway is not
      // dark ground with lamps floating over it — it is a surface *lit by*
      // those lamps. This is the only place the basemap-adjacent geometry
      // brightens at night, and it is bounded so the ground stays darker than
      // the fixtures that light it (§12).
      const spill =
        (this.state?.nightFactor ?? 0) * (this.state?.localLightInteractionWeight ?? 0) * 0.3;
      const color = (
        this.representation === "metric"
          ? Color.fromCssColorString("#00d9ff")
          : flags.has("construction")
            ? Color.fromCssColorString("#8b6d39")
            : SURFACE_COLORS[roadSurfaceAt(segment)]
      )
        .brighten(spill, new Color())
        .withAlpha(this.representation === "surface" ? 0.82 : 0.96);
      if (this.representation === "semantics") {
        const semanticColor = Color.fromCssColorString(
          ["motorway", "trunk"].includes(segment.roadClass)
            ? "#ff3d52"
            : ["primary", "secondary"].includes(segment.roadClass)
              ? "#ffd640"
              : ["tertiary", "residential", "living_street"].includes(segment.roadClass)
                ? "#38e8ff"
                : "#9c7cff"
        );
        semanticLines.push(
          new GeometryInstance({
            id: `${segment.id}:semantic`,
            geometry: new GroundPolylineGeometry({
              positions: segment.geometry.map((point) =>
                Cartesian3.fromDegrees(point.longitude, point.latitude)
              ),
              width: ["motorway", "trunk", "primary"].includes(segment.roadClass) ? 5 : 3,
              granularity: 100
            }),
            attributes: {
              color: ColorGeometryInstanceAttribute.fromColor(semanticColor.withAlpha(0.98))
            }
          })
        );
        renderedTriangles += ribbonTriangles;
        continue;
      }
      if (
        this.state &&
        (this.forceNightVisibility ||
          (this.state.nightFactor > 0 &&
            this.state.majorRoadGlowWeight + this.state.localRoadGlowWeight > 0.04)) &&
        ["motorway", "trunk", "primary", "secondary", "tertiary"].includes(segment.roadClass) &&
        !flags.has("tunnel") &&
        (["motorway", "trunk", "primary"].includes(segment.roadClass) ||
          roadStableUnit(`${segment.id}:glow`) <= (budget?.roadGlowDensity ?? 1))
      ) {
        const hierarchy = ["motorway", "trunk", "primary"].includes(segment.roadClass) ? 1 : 0.62;
        const profile = roadLightingProfile(
          segment,
          this.settlementIntensity,
          this.state.regionalEmission
        );
        // The major-corridor RoadGraph is a network representation, not a
        // stochastic sample of individual fixtures. Dense urban motorways,
        // trunks and primaries therefore always carry corridor luminance even
        // when their fixture profile happens to sample dark.
        if (profile.enabled || ["motorway", "trunk", "primary"].includes(segment.roadClass)) {
          eligibleLitRoads += 1;
          let glowColor = glowColors.get(profile.family);
          if (!glowColor) {
            glowColor = Color.fromCssColorString(profile.colorCss).withAlpha(
              (this.forceNightVisibility ? 1 : this.state.nightFactor) *
                (this.forceNightVisibility
                  ? 1
                  : this.state.majorRoadGlowWeight + this.state.localRoadGlowWeight) *
                (0.58 + this.state.atmosphericScatter * 0.14)
            );
            glowColors.set(profile.family, glowColor);
          }
          glowInstances.push(
            new GeometryInstance({
              id: `${segment.id}:glow`,
              geometry: new GroundPolylineGeometry({
                positions: segment.geometry.map((point) =>
                  Cartesian3.fromDegrees(point.longitude, point.latitude)
                ),
                width: Math.max(1, Math.min(3, roadPixelWidth(width * 0.42 * hierarchy, mpp))),
                granularity: 250
              }),
              attributes: {
                color: ColorGeometryInstanceAttribute.fromColor(glowColor),
                distanceDisplayCondition:
                  DistanceDisplayConditionGeometryInstanceAttribute.fromDistanceDisplayCondition(
                    new DistanceDisplayCondition(0, budget?.roadGlowRadius ?? 150_000)
                  )
              }
            })
          );
          glowSegments += 1;
          glowVertices += segment.geometry.length;
          const anchor = segment.geometry[Math.floor(segment.geometry.length * 0.5)];
          if (anchor) glowAnchors.push(Cartesian3.fromDegrees(anchor.longitude, anchor.latitude));
        }
      }
      if (flags.has("bridge")) {
        const level = segment.levelRules?.[0]?.value ?? 1;
        const bridgeHeight = Math.max(1, level) * 3.5;
        if (lod === "near") {
          if (addMetricRibbon(nearSurfaces, segment.id, segment, width, color, bridgeHeight)) {
            renderedTriangles += ribbonTriangles;
          }
        } else {
          renderedTriangles += ribbonTriangles;
          bridges.add({
            positions: this.surfaceLinePositions(segment, bridgeHeight),
            width: Math.max(1, roadPixelWidth(width, mpp)),
            material: Material.fromType(Material.ColorType, { color })
          });
        }
      } else if (lod === "near") {
        const surface = roadSurfaceAt(segment);
        if (
          ultraRoadDetail &&
          (budget?.roadShoulderDetail ?? 1) > 0.62 &&
          ["motorway", "trunk", "primary", "secondary", "tertiary"].includes(segment.roadClass)
        ) {
          addMetricRibbon(
            shoulders,
            `${segment.id}:shoulder`,
            segment,
            width + (segment.roadClass === "motorway" ? 3 : 1.6),
            (surface === "dirt" || surface === "gravel"
              ? Color.fromCssColorString("#665b49")
              : Color.fromCssColorString("#696967")
            ).withAlpha(1),
            -0.015
          );
          renderedTriangles += ribbonTriangles;
        }
        addMetricRibbon(nearSurfaces, segment.id, segment, width, color);
        renderedTriangles += ribbonTriangles;
        if (
          (budget?.roadMarkingDetail ?? 1) > 0.42 &&
          width >= 6 &&
          ["motorway", "trunk", "primary", "secondary", "tertiary"].includes(segment.roadClass) &&
          surface !== "dirt" &&
          surface !== "gravel"
        ) {
          addMetricRibbon(
            markings,
            `${segment.id}:centerline`,
            segment,
            segment.direction === "both" ? 0.16 : 0.11,
            (segment.direction === "both" ? Color.YELLOW : Color.WHITE).withAlpha(0.78),
            0.015
          );
          renderedTriangles += ribbonTriangles;
        }
      } else {
        renderedTriangles += ribbonTriangles;
        surfaces.push(
          new GeometryInstance({
            id: segment.id,
            geometry: new GroundPolylineGeometry({
              positions: segment.geometry.map((point) =>
                Cartesian3.fromDegrees(point.longitude, point.latitude)
              ),
              width: roadPixelWidth(width, mpp),
              granularity: 250
            }),
            attributes: { color: ColorGeometryInstanceAttribute.fromColor(color) }
          })
        );
      }
    }
    // Junction pavement comes only from explicit RoadGraph connectors. A
    // geometric crossing with no connector remains two independent levels.
    const byConnector = new Map<string, RoadSegment[]>();
    for (const segment of tile.data.segments) {
      const flags = activeRoadFlags(segment);
      if (flags.has("bridge") || flags.has("tunnel") || flags.has("indoor")) continue;
      const level = segment.levelRules?.[0]?.value ?? 0;
      if (level !== 0 || roadLodFor(segment.roadClass, resolveRoadWidth(segment), mpp) !== "near") {
        continue;
      }
      for (const reference of segment.connectorRefs) {
        const connected = byConnector.get(reference.connectorId) ?? [];
        connected.push(segment);
        byConnector.set(reference.connectorId, connected);
      }
    }
    for (const connector of tile.data.connectors) {
      const connected = byConnector.get(connector.id) ?? [];
      if (connected.length < 2) continue;
      const radius = Math.max(...connected.map((segment) => resolveRoadWidth(segment) * 0.5));
      const geometry = this.metricJunctionGeometry(connector.longitude, connector.latitude, radius);
      nearSurfaces.push(
        new GeometryInstance({
          id: `${connector.id}:junction`,
          geometry,
          attributes: {
            color: ColorGeometryInstanceAttribute.fromColor(
              SURFACE_COLORS.asphalt.withAlpha(this.representation === "surface" ? 0.82 : 1)
            )
          }
        })
      );
      metricVertices += geometry.attributes.position?.values.length
        ? geometry.attributes.position.values.length / 3
        : 0;
      metricTriangles += geometry.indices ? geometry.indices.length / 3 : 0;
    }
    if (semanticLines.length > 0) {
      tile.semantics = new GroundPolylinePrimitive({
        geometryInstances: semanticLines,
        appearance: new PolylineColorAppearance(),
        asynchronous: true,
        allowPicking: false,
        releaseGeometryInstances: true,
        show: this.roadsVisible
      });
      this.viewer.scene.groundPrimitives.add(tile.semantics);
    }
    if (surfaces.length > 0) {
      tile.surface = new GroundPolylinePrimitive({
        geometryInstances: surfaces,
        appearance: new PolylineColorAppearance(),
        asynchronous: true,
        allowPicking: false,
        releaseGeometryInstances: true,
        show: true
      });
      this.viewer.scene.groundPrimitives.add(tile.surface);
    }
    const createMetricBatch = (instances: GeometryInstance[]): Primitive | undefined => {
      if (instances.length === 0) return undefined;
      const primitive = new Primitive({
        geometryInstances: instances,
        appearance: new PerInstanceColorAppearance({
          flat: true,
          translucent: true,
          closed: false
        }),
        // The metric mesh is already built and admitted one tile per frame.
        // Custom Geometry has no Cesium worker packer, so asking Primitive to
        // serialize it to a worker throws before the first render.
        asynchronous: false,
        allowPicking: false,
        releaseGeometryInstances: true
      });
      this.viewer.scene.primitives.add(primitive);
      return primitive;
    };
    tile.shoulders = createMetricBatch(shoulders);
    tile.nearSurface = createMetricBatch(nearSurfaces);
    tile.markings = createMetricBatch(markings);
    if (glowInstances.length > 0) {
      tile.glow = new GroundPolylinePrimitive({
        geometryInstances: glowInstances,
        appearance: new PolylineColorAppearance({ translucent: true }),
        asynchronous: true,
        allowPicking: false,
        releaseGeometryInstances: true,
        show: this.glowVisible
      });
      this.viewer.scene.groundPrimitives.add(tile.glow);
    }
    if (bridges.length > 0) {
      tile.bridges = bridges;
      this.viewer.scene.primitives.add(bridges);
    } else destroyPrimitive(bridges);

    const state = this.state;
    // Individual fixtures are the *street lamp* representation, so they are
    // gated on `streetLampWeight` rather than on road glow. Above that band the
    // corridor polylines carry the network's luminance instead, which is what
    // makes the handoff a crossfade rather than a pop: glow is already at full
    // strength everywhere lamps have not begun.
    if (
      state &&
      (this.forceNightVisibility ||
        (state.nightFactor > 0.2 &&
          state.majorRoadGlowWeight + state.localRoadGlowWeight > 0.05 &&
          state.streetLampWeight > 0.01))
    ) {
      const lights = new BillboardCollection({ scene: this.viewer.scene });
      for (const segment of tile.data.segments) {
        if (!roadSurfaceEnabledAt(segment.roadClass, mpp, quality, budget?.roadDetail ?? 1))
          continue;
        const fixtures = deterministicRoadLightFixtures(
          segment,
          this.forceNightVisibility ? 1 : this.settlementIntensity,
          this.forceNightVisibility ? 1 : state.regionalEmission
        );
        const stride = Math.max(
          1,
          Math.round(1 / Math.max(0.05, budget?.streetLampDensity ?? budget?.roadLightDensity ?? 1))
        );
        for (let sampleIndex = 0; sampleIndex < fixtures.length; sampleIndex += stride) {
          const fixture = fixtures[sampleIndex];
          if (!fixture.enabled) continue;
          const point = fixture.point;
          lights.add({
            position: Cartesian3.fromDegrees(point.longitude, point.latitude, 0.12),
            image: roadLightSprite(),
            width:
              (2 + (this.forceNightVisibility ? 1 : state.streetLampWeight)) *
              (1 + state.atmosphericScatter * 0.3),
            height:
              (2 + (this.forceNightVisibility ? 1 : state.streetLampWeight)) *
              (1 + state.atmosphericScatter * 0.3),
            color: Color.fromCssColorString(fixture.profile.colorCss).withAlpha(
              (this.forceNightVisibility ? 1 : state.nightFactor * state.streetLampWeight) *
                fixture.intensity
            ),
            heightReference: HeightReference.RELATIVE_TO_GROUND,
            disableDepthTestDistance: 8_000,
            distanceDisplayCondition: new DistanceDisplayCondition(
              0,
              budget?.streetLampDetailRadius ?? 30_000
            )
          });
        }
      }
      const segmentsByConnector = new Map<string, RoadSegment[]>();
      for (const segment of tile.data.segments) {
        if (activeRoadFlags(segment).has("tunnel")) continue;
        for (const reference of segment.connectorRefs) {
          const connected = segmentsByConnector.get(reference.connectorId) ?? [];
          connected.push(segment);
          segmentsByConnector.set(reference.connectorId, connected);
        }
      }
      for (const connector of tile.data.connectors) {
        const connected = segmentsByConnector.get(connector.id) ?? [];
        const important = connected.filter((segment) =>
          ["motorway", "trunk", "primary", "secondary"].includes(segment.roadClass)
        ).length;
        if (connected.length < 3 || important < 1) continue;
        const intersectionProbability = Math.min(
          0.88,
          0.18 + important * 0.14 + this.settlementIntensity * 0.22
        );
        if (roadStableUnit(`${connector.id}:intersection-light`) > intersectionProbability)
          continue;
        lights.add({
          position: Cartesian3.fromDegrees(connector.longitude, connector.latitude, 0.1),
          image: roadLightSprite(),
          width: important >= 3 ? 3.5 : 2.5,
          height: important >= 3 ? 3.5 : 2.5,
          color: Color.fromCssColorString("#fff0c3").withAlpha(
            (this.forceNightVisibility ? 1 : state.nightFactor * state.streetLampWeight) * 0.52
          ),
          heightReference: HeightReference.RELATIVE_TO_GROUND,
          disableDepthTestDistance: 8_000,
          distanceDisplayCondition: new DistanceDisplayCondition(
            0,
            budget?.streetLampDetailRadius ?? 30_000
          )
        });
      }
      if (lights.length > 0) {
        tile.lights = lights;
        this.viewer.scene.primitives.add(lights);
      } else destroyPrimitive(lights);
    }
    if (state) {
      const maximum = Math.max(
        0,
        Math.floor((budget?.maxTrafficInstances ?? 1_200) / Math.max(1, this.tiles.size))
      );
      tile.trafficStreams = createRoadTrafficStreams(
        tile.data,
        state.localTimeHours,
        Math.max(this.settlementIntensity, state.regionalEmission),
        budget?.trafficFlowDensity ?? 1,
        maximum
      );
      if (tile.trafficStreams.length > 0) {
        const traffic = new BillboardCollection({ scene: this.viewer.scene });
        for (const stream of tile.trafficStreams) {
          const point = this.trafficSystem.sample(stream);
          traffic.add({
            position: Cartesian3.fromDegrees(
              point.longitude,
              point.latitude,
              this.trafficSurfaceHeightAt(point) + 0.45
            ),
            image: roadLightSprite(),
            width: 2 + state.trafficWeight,
            height: 2 + state.trafficWeight,
            color: Color.fromCssColorString("#fff1cb").withAlpha(
              headlightAlpha(state.nightFactor, state.trafficWeight)
            ),
            heightReference: HeightReference.NONE,
            disableDepthTestDistance: 6_000,
            distanceDisplayCondition: new DistanceDisplayCondition(
              0,
              budget?.trafficIndividualRadius ?? 40_000
            )
          });
          const tail = this.trafficSystem.sample(stream, -0.16);
          traffic.add({
            position: Cartesian3.fromDegrees(
              tail.longitude,
              tail.latitude,
              this.trafficSurfaceHeightAt(tail) + 0.42
            ),
            image: roadLightSprite(),
            width: 1.5 + state.trafficWeight,
            height: 1.5 + state.trafficWeight,
            color: Color.fromCssColorString("#ff382f").withAlpha(
              taillightAlpha(state.nightFactor, state.trafficWeight)
            ),
            heightReference: HeightReference.NONE,
            disableDepthTestDistance: 6_000,
            distanceDisplayCondition: new DistanceDisplayCondition(
              0,
              budget?.trafficIndividualRadius ?? 40_000
            )
          });
        }
        tile.traffic = traffic;
        this.viewer.scene.primitives.add(traffic);
      }
    }
    tile.lastMpp = mpp;
    tile.lastNightBand =
      this.forceNightVisibility ||
      ((state?.nightFactor ?? 0) > 0.2 &&
        (state?.majorRoadGlowWeight ?? 0) + (state?.localRoadGlowWeight ?? 0) > 0.05)
        ? 1
        : 0;
    tile.lastLampBand = Math.round(Math.min(1, Math.max(0, state?.streetLampWeight ?? 0)) * 5);
    tile.lastEmissionBand = Math.round(
      Math.min(1, Math.max(this.settlementIntensity, state?.regionalEmission ?? 0)) * 5
    );
    tile.lastQuality = state?.quality ?? "high";
    tile.lastBudgetBand = roadMaterializationBand(budget?.qualityPressure ?? 0);
    tile.renderedSegments = visible.size;
    tile.renderedVertices = renderedVertices;
    tile.renderedTriangles = renderedTriangles;
    tile.metricVertices = metricVertices;
    tile.metricTriangles = metricTriangles;
    tile.eligibleLitRoads = eligibleLitRoads;
    tile.glowSegments = glowSegments;
    tile.glowVertices = glowVertices;
    tile.glowAnchors = glowAnchors;
    this.setVisibility(
      this.roadsVisible,
      this.lightsVisible,
      this.glowVisible,
      this.trafficVisible,
      true
    );
  }

  private pointVisible(position: Cartesian3, maximumDistance: number): boolean {
    Cartesian3.subtract(position, this.viewer.camera.positionWC, this.visibilityOffset);
    const distanceSquared = Cartesian3.magnitudeSquared(this.visibilityOffset);
    if (distanceSquared > maximumDistance * maximumDistance || distanceSquared < 1) return false;
    Cartesian3.normalize(this.visibilityOffset, this.visibilityOffset);
    // A conservative cone around the camera direction. Cesium remains the
    // authority for precise frustum/horizon culling; telemetry only needs a
    // cheap generated-vs-visible signal and must never become frame work.
    return Cartesian3.dot(this.visibilityOffset, this.viewer.camera.directionWC) > 0.28;
  }

  private refreshVisibilityStats(): void {
    const nowMs = performance.now();
    if (nowMs - this.lastVisibilityStatsMs < 250) return;
    this.lastVisibilityStatsMs = nowMs;
    let visibleLights = 0;
    let visibleGlowSegments = 0;
    let visibleGlowVertices = 0;
    for (const tile of this.tiles.values()) {
      if (tile.glow?.show && this.glowVisible) {
        for (const anchor of tile.glowAnchors) {
          if (!this.pointVisible(anchor, this.budget?.roadGlowRadius ?? 150_000)) continue;
          visibleGlowSegments += 1;
          visibleGlowVertices += tile.glowSegments > 0 ? tile.glowVertices / tile.glowSegments : 0;
        }
      }
      if (!tile.lights?.show || !this.lightsVisible) continue;
      for (let index = 0; index < tile.lights.length; index += 1) {
        const billboard = tile.lights.get(index);
        if (
          billboard.show &&
          this.pointVisible(billboard.position, this.budget?.streetLampDetailRadius ?? 30_000)
        ) {
          visibleLights += 1;
        }
      }
    }
    this.cachedVisibleLampInstances = visibleLights;
    this.cachedVisibleGlowSegments = visibleGlowSegments;
    this.cachedVisibleGlowVertices = Math.round(visibleGlowVertices);
  }

  private updateTrafficPositions(state: NightLightingState): void {
    if (!this.trafficVisible) return;
    const headlightColor = Color.fromCssColorString("#fff1cb").withAlpha(
      headlightAlpha(state.nightFactor, state.trafficWeight)
    );
    const taillightColor = Color.fromCssColorString("#ff382f").withAlpha(
      taillightAlpha(state.nightFactor, state.trafficWeight)
    );
    for (const tile of this.tiles.values()) {
      if (!tile.traffic) continue;
      for (let index = 0; index < tile.trafficStreams.length; index += 1) {
        const point = this.trafficSystem.sample(tile.trafficStreams[index]);
        const headlight = tile.traffic.get(index * 2);
        headlight.position = Cartesian3.fromDegrees(
          point.longitude,
          point.latitude,
          this.trafficSurfaceHeightAt(point) + 0.45
        );
        headlight.color = headlightColor;
        const stream = tile.trafficStreams[index];
        const tail = this.trafficSystem.sample(stream, -0.16);
        const taillight = tile.traffic.get(index * 2 + 1);
        taillight.position = Cartesian3.fromDegrees(
          tail.longitude,
          tail.latitude,
          this.trafficSurfaceHeightAt(tail) + 0.42
        );
        taillight.color = taillightColor;
      }
    }
  }

  /**
   * Convert the exact semantic centerline into a constant-width ECEF mesh.
   * MPP, viewport size, FOV and DPR are intentionally absent from this method:
   * perspective is the only thing allowed to change its apparent width.
   */
  private metricRibbonGeometry(
    segment: RoadSegment,
    widthMeters: number,
    extraHeightMeters: number
  ): Geometry | undefined {
    const origin = segment.geometry[0];
    if (!origin || segment.geometry.length < 2) return undefined;
    const cosLatitude = Math.max(0.05, Math.cos((origin.latitude * Math.PI) / 180));
    const centerline = segment.geometry.map((point) => ({
      xMeters: (point.longitude - origin.longitude) * 111_320 * cosLatitude,
      yMeters: (point.latitude - origin.latitude) * 110_540
    }));
    const ribbon = buildMetricRoadRibbon(centerline, widthMeters);
    if (ribbon.vertices.length < 4 || ribbon.indices.length < 6) return undefined;

    const points: Cartesian3[] = [];
    const values = new Float64Array(ribbon.vertices.length * 3);
    for (let index = 0; index < ribbon.vertices.length; index += 1) {
      const vertex = ribbon.vertices[index];
      const source = segment.geometry[vertex.centerlineIndex];
      const longitude = origin.longitude + vertex.xMeters / (111_320 * cosLatitude);
      const latitude = origin.latitude + vertex.yMeters / 110_540;
      const position = Cartesian3.fromDegrees(
        longitude,
        latitude,
        this.surfaceHeightAt(source) + ROAD_SURFACE_BIAS_METERS + extraHeightMeters
      );
      points.push(position);
      values[index * 3] = position.x;
      values[index * 3 + 1] = position.y;
      values[index * 3 + 2] = position.z;
    }
    const indices =
      ribbon.vertices.length > 65_535
        ? new Uint32Array(ribbon.indices)
        : new Uint16Array(ribbon.indices);
    const attributes = new GeometryAttributes();
    attributes.position = new GeometryAttribute({
      componentDatatype: ComponentDatatype.DOUBLE,
      componentsPerAttribute: 3,
      values
    });
    return new Geometry({
      attributes,
      indices,
      primitiveType: PrimitiveType.TRIANGLES,
      boundingSphere: BoundingSphere.fromPoints(points)
    });
  }

  private metricJunctionGeometry(
    longitude: number,
    latitude: number,
    radiusMeters: number
  ): Geometry {
    const sides = 12;
    const height = this.surfaceHeightAt({ longitude, latitude }) + ROAD_SURFACE_BIAS_METERS + 0.004;
    const cosLatitude = Math.max(0.05, Math.cos((latitude * Math.PI) / 180));
    const points: Cartesian3[] = [Cartesian3.fromDegrees(longitude, latitude, height)];
    for (let side = 0; side < sides; side += 1) {
      const angle = (side / sides) * Math.PI * 2;
      points.push(
        Cartesian3.fromDegrees(
          longitude + (Math.cos(angle) * radiusMeters) / (111_320 * cosLatitude),
          latitude + (Math.sin(angle) * radiusMeters) / 110_540,
          height
        )
      );
    }
    const values = new Float64Array(points.length * 3);
    points.forEach((point, index) => {
      values[index * 3] = point.x;
      values[index * 3 + 1] = point.y;
      values[index * 3 + 2] = point.z;
    });
    const indices = new Uint16Array(sides * 3);
    for (let side = 0; side < sides; side += 1) {
      indices[side * 3] = 0;
      indices[side * 3 + 1] = side + 1;
      indices[side * 3 + 2] = ((side + 1) % sides) + 1;
    }
    const attributes = new GeometryAttributes();
    attributes.position = new GeometryAttribute({
      componentDatatype: ComponentDatatype.DOUBLE,
      componentsPerAttribute: 3,
      values
    });
    return new Geometry({
      attributes,
      indices,
      primitiveType: PrimitiveType.TRIANGLES,
      boundingSphere: BoundingSphere.fromPoints(points)
    });
  }

  private surfaceHeightAt(point: RoadSegment["geometry"][number]): number {
    const key = `${point.longitude.toFixed(6)}:${point.latitude.toFixed(6)}`;
    let sampled = this.surfaceHeights.get(key);
    if (sampled === undefined) {
      sampled = this.viewer.scene.globe.getHeight(
        Cartographic.fromDegrees(point.longitude, point.latitude)
      );
      if (sampled !== undefined) {
        if (this.surfaceHeights.size > 30_000) this.surfaceHeights.clear();
        this.surfaceHeights.set(key, sampled);
      }
    }
    return sampled ?? point.elevationMeters ?? 0;
  }

  private trafficSurfaceHeightAt(point: RoadSegment["geometry"][number]): number {
    // Moving billboards cannot use RELATIVE_TO_GROUND: changing thousands of
    // clamped positions makes Cesium resubscribe every vehicle to terrain on
    // every visual tick. Cache a ~10 m surface sample and submit ordinary ECEF
    // positions instead. The road-relative 42–45 cm offset remains unchanged.
    const key = `${point.longitude.toFixed(4)}:${point.latitude.toFixed(4)}`;
    let sampled = this.trafficSurfaceHeights.get(key);
    if (sampled === undefined) {
      sampled = this.viewer.scene.globe.getHeight(
        Cartographic.fromDegrees(point.longitude, point.latitude)
      );
      if (sampled !== undefined) {
        if (this.trafficSurfaceHeights.size > 30_000) this.trafficSurfaceHeights.clear();
        this.trafficSurfaceHeights.set(key, sampled);
      }
    }
    return sampled ?? point.elevationMeters ?? 0;
  }

  private surfaceLinePositions(segment: RoadSegment, extraHeightMeters: number): Cartesian3[] {
    return segment.geometry.map((point) => {
      return Cartesian3.fromDegrees(
        point.longitude,
        point.latitude,
        this.surfaceHeightAt(point) + ROAD_SURFACE_BIAS_METERS + extraHeightMeters
      );
    });
  }
}
