import {
  BillboardCollection,
  Cartesian3,
  Cartographic,
  Color,
  ColorGeometryInstanceAttribute,
  DistanceDisplayCondition,
  GeometryInstance,
  GroundPolylineGeometry,
  GroundPolylinePrimitive,
  HeightReference,
  Material,
  PolylineCollection,
  PolylineColorAppearance,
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
  surface?: GroundPolylinePrimitive;
  shoulders?: GroundPolylinePrimitive;
  nearSurface?: GroundPolylinePrimitive;
  markings?: GroundPolylinePrimitive;
  bridges?: PolylineCollection;
  lights?: BillboardCollection;
  glow?: PolylineCollection;
  traffic?: BillboardCollection;
  semantics?: GroundPolylinePrimitive;
  trafficStreams: readonly RoadTrafficStream[];
  lastMpp: number;
  lastNightBand: number;
  lastQuality: NightLightingState["quality"];
  lastBudgetBand: number;
  renderedSegments: number;
  renderedVertices: number;
  renderedTriangles: number;
}

export interface ProceduralRoadStats {
  tiles: number;
  segments: number;
  roadVertices: number;
  renderedSegments: number;
  renderedVertices: number;
  roadTriangles: number;
  roadLightInstances: number;
  roadGlowVertices: number;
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
  private representation: "surface" | "semantics" = "surface";
  private readonly surfaceHeights = new Map<string, number>();

  constructor(private readonly viewer: Viewer) {}

  setVisibility(roads: boolean, lights: boolean, glow = lights, traffic = lights): void {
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

  setRepresentation(representation: "surface" | "semantics"): void {
    if (representation === this.representation) return;
    this.representation = representation;
    for (const key of this.tiles.keys()) this.rebuildQueue.add(key);
  }

  activateTile(key: string, tile: RoadGraphTile, groundMpp: number): void {
    this.deactivateTile(key);
    const rendered: RenderedRoadTile = {
      data: tile,
      lastMpp: groundMpp,
      lastNightBand: -1,
      lastQuality: this.state?.quality ?? "high",
      lastBudgetBand: -1,
      renderedSegments: 0,
      renderedVertices: 0,
      renderedTriangles: 0,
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
    if (tile.shoulders) this.viewer.scene.groundPrimitives.remove(tile.shoulders);
    if (tile.nearSurface) this.viewer.scene.groundPrimitives.remove(tile.nearSurface);
    if (tile.markings) this.viewer.scene.groundPrimitives.remove(tile.markings);
    if (tile.bridges) this.viewer.scene.primitives.remove(tile.bridges);
    if (tile.lights) this.viewer.scene.primitives.remove(tile.lights);
    if (tile.glow) this.viewer.scene.primitives.remove(tile.glow);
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
      state.nightFactor > 0.2 && state.roadAggregateWeight + state.roadDetailWeight > 0.05 ? 1 : 0;
    for (const [key, tile] of this.tiles) {
      const ratio =
        Math.max(tile.lastMpp, state.groundMetresPerPixel) /
        Math.max(0.1, Math.min(tile.lastMpp, state.groundMetresPerPixel));
      const budgetBand = Math.round((budget?.roadDetail ?? 1) * 4);
      const urgent =
        ratio > 1.55 || nightBand !== tile.lastNightBand || state.quality !== tile.lastQuality;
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
    let segments = 0;
    let vertices = 0;
    let lights = 0;
    let batches = 0;
    let renderedSegments = 0;
    let renderedVertices = 0;
    let renderedTriangles = 0;
    let glowVertices = 0;
    let trafficStreams = 0;
    let trafficInstances = 0;
    for (const tile of this.tiles.values()) {
      segments += tile.data.segments.length;
      vertices += tile.data.segments.reduce((sum, segment) => sum + segment.geometry.length, 0);
      lights += tile.lights?.length ?? 0;
      glowVertices += tile.glow ? tile.renderedVertices : 0;
      trafficStreams += tile.trafficStreams.length;
      trafficInstances += tile.traffic?.length ?? 0;
      renderedSegments += tile.renderedSegments;
      renderedVertices += tile.renderedVertices;
      renderedTriangles += tile.renderedTriangles;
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
      roadLightInstances: lights,
      roadGlowVertices: glowVertices,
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
    if (tile.shoulders) this.viewer.scene.groundPrimitives.remove(tile.shoulders);
    if (tile.nearSurface) this.viewer.scene.groundPrimitives.remove(tile.nearSurface);
    if (tile.markings) this.viewer.scene.groundPrimitives.remove(tile.markings);
    if (tile.bridges) this.viewer.scene.primitives.remove(tile.bridges);
    if (tile.lights) this.viewer.scene.primitives.remove(tile.lights);
    if (tile.glow) this.viewer.scene.primitives.remove(tile.glow);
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
    const glow = new PolylineCollection();
    const glowMaterials = new Map<string, Material>();
    const bridges = new PolylineCollection();
    const visible = new Set<string>();
    const quality = this.state?.quality ?? "high";
    const budget = this.budget;
    const ultraRoadDetail = quality === "ultra";
    let renderedVertices = 0;
    let renderedTriangles = 0;
    const ribbonGeometry = (positions: Cartesian3[], widthMeters: number) =>
      new GroundPolylineGeometry({
        positions,
        width: roadPixelWidth(widthMeters, mpp),
        granularity: 50
      });
    for (const segment of tile.data.segments) {
      const width = resolveRoadWidth(segment);
      const lod = roadLodFor(segment.roadClass, width, mpp);
      if (lod === "hidden") continue;
      if (!roadSurfaceEnabledAt(segment.roadClass, mpp, quality, budget?.roadDetail ?? 1)) continue;
      const flags = activeRoadFlags(segment);
      if (flags.has("tunnel") || flags.has("indoor")) continue;
      visible.add(segment.id);
      renderedVertices += segment.geometry.length;
      const ribbonTriangles = Math.max(0, segment.geometry.length - 1) * 2;
      const color = (
        flags.has("construction")
          ? Color.fromCssColorString("#8b6d39")
          : SURFACE_COLORS[roadSurfaceAt(segment)]
      ).withAlpha(this.representation === "surface" ? 0.82 : 1);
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
        this.state?.nightFactor &&
        Math.max(this.state.roadAggregateWeight, this.state.roadDetailWeight * 0.45) > 0.04 &&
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
        if (profile.enabled) {
          let glowMaterial = glowMaterials.get(profile.family);
          if (!glowMaterial) {
            glowMaterial = Material.fromType(Material.ColorType, {
              color: Color.fromCssColorString(profile.colorCss).withAlpha(
              this.state.nightFactor *
                Math.max(this.state.roadAggregateWeight, this.state.roadDetailWeight * 0.45) *
                (0.58 + this.state.atmosphericScatter * 0.14)
              )
            });
            glowMaterials.set(profile.family, glowMaterial);
          }
          glow.add({
            positions: this.surfaceLinePositions(
              segment,
              flags.has("bridge") ? 3.5 * Math.max(1, segment.levelRules?.[0]?.value ?? 1) : 0.08
            ),
            width: Math.max(1, Math.min(3, roadPixelWidth(width * 0.42 * hierarchy, mpp))),
            material: glowMaterial,
            distanceDisplayCondition: new DistanceDisplayCondition(
              0,
              budget?.roadGlowRadius ?? 150_000
            )
          });
        }
      }
      if (flags.has("bridge")) {
        renderedTriangles += ribbonTriangles;
        const level = segment.levelRules?.[0]?.value ?? 1;
        bridges.add({
          positions: this.surfaceLinePositions(segment, Math.max(1, level) * 3.5),
          width: Math.max(1, roadPixelWidth(width, mpp)),
          material: Material.fromType(Material.ColorType, { color })
        });
      } else if (lod === "near") {
        const positions = segment.geometry.map((point) =>
          Cartesian3.fromDegrees(point.longitude, point.latitude)
        );
        const surface = roadSurfaceAt(segment);
        if (
          ultraRoadDetail &&
          (budget?.roadShoulderDetail ?? 1) > 0.62 &&
          ["motorway", "trunk", "primary", "secondary", "tertiary"].includes(segment.roadClass)
        ) {
          shoulders.push(
            new GeometryInstance({
              id: `${segment.id}:shoulder`,
              geometry: ribbonGeometry(
                positions,
                width + (segment.roadClass === "motorway" ? 3 : 1.6)
              ),
              attributes: {
                color: ColorGeometryInstanceAttribute.fromColor(
                  (surface === "dirt" || surface === "gravel"
                    ? Color.fromCssColorString("#665b49")
                    : Color.fromCssColorString("#696967")
                  ).withAlpha(1)
                )
              }
            })
          );
          renderedTriangles += ribbonTriangles;
        }
        nearSurfaces.push(
          new GeometryInstance({
            id: segment.id,
            geometry: ribbonGeometry(positions, width),
            attributes: { color: ColorGeometryInstanceAttribute.fromColor(color) }
          })
        );
        renderedTriangles += ribbonTriangles;
        if (
          (budget?.roadMarkingDetail ?? 1) > 0.42 &&
          width >= 6 &&
          ["motorway", "trunk", "primary", "secondary", "tertiary"].includes(segment.roadClass) &&
          surface !== "dirt" &&
          surface !== "gravel"
        ) {
          markings.push(
            new GeometryInstance({
              id: `${segment.id}:centerline`,
              geometry: ribbonGeometry(positions, segment.direction === "both" ? 0.16 : 0.11),
              attributes: {
                color: ColorGeometryInstanceAttribute.fromColor(
                  (segment.direction === "both" ? Color.YELLOW : Color.WHITE).withAlpha(0.78)
                )
              }
            })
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
    const createRibbonBatch = (
      instances: GeometryInstance[]
    ): GroundPolylinePrimitive | undefined => {
      if (instances.length === 0) return undefined;
      const primitive = new GroundPolylinePrimitive({
        geometryInstances: instances,
        appearance: new PolylineColorAppearance(),
        asynchronous: true,
        allowPicking: false,
        releaseGeometryInstances: true
      });
      this.viewer.scene.groundPrimitives.add(primitive);
      return primitive;
    };
    tile.shoulders = createRibbonBatch(shoulders);
    tile.nearSurface = createRibbonBatch(nearSurfaces);
    tile.markings = createRibbonBatch(markings);
    if (glow.length > 0) {
      tile.glow = glow;
      this.viewer.scene.primitives.add(glow);
    } else destroyPrimitive(glow);
    if (bridges.length > 0) {
      tile.bridges = bridges;
      this.viewer.scene.primitives.add(bridges);
    } else destroyPrimitive(bridges);

    const state = this.state;
    if (
      state &&
      state.nightFactor > 0.2 &&
      state.roadAggregateWeight + state.roadDetailWeight > 0.05
    ) {
      const lights = new BillboardCollection({ scene: this.viewer.scene });
      for (const segment of tile.data.segments) {
        if (!roadSurfaceEnabledAt(segment.roadClass, mpp, quality, budget?.roadDetail ?? 1)) continue;
        const fixtures = deterministicRoadLightFixtures(
          segment,
          this.settlementIntensity,
          state.regionalEmission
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
            width: (state.roadDetailWeight > 0.35 ? 3 : 2) * (1 + state.atmosphericScatter * 0.3),
            height: (state.roadDetailWeight > 0.35 ? 3 : 2) * (1 + state.atmosphericScatter * 0.3),
            color: Color.fromCssColorString(fixture.profile.colorCss).withAlpha(
              state.nightFactor *
                Math.max(state.roadAggregateWeight, state.roadDetailWeight) *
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
        if (roadStableUnit(`${connector.id}:intersection-light`) > intersectionProbability) continue;
        lights.add({
          position: Cartesian3.fromDegrees(connector.longitude, connector.latitude, 0.1),
          image: roadLightSprite(),
          width: important >= 3 ? 3.5 : 2.5,
          height: important >= 3 ? 3.5 : 2.5,
          color: Color.fromCssColorString("#fff0c3").withAlpha(
            state.nightFactor * Math.max(state.roadAggregateWeight, state.roadDetailWeight) * 0.52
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
        this.settlementIntensity,
        budget?.trafficFlowDensity ?? 1,
        maximum
      );
      if (tile.trafficStreams.length > 0) {
        const traffic = new BillboardCollection({ scene: this.viewer.scene });
        for (const stream of tile.trafficStreams) {
          const point = this.trafficSystem.sample(stream);
          traffic.add({
            position: Cartesian3.fromDegrees(point.longitude, point.latitude, 0.45),
            image: roadLightSprite(),
            width: state.roadDetailWeight > 0.2 ? 3 : 2,
            height: state.roadDetailWeight > 0.2 ? 3 : 2,
            color: Color.fromCssColorString("#fff1cb").withAlpha(
              state.nightFactor > 0.2 ? 0.9 : 0.22
            ),
            heightReference: HeightReference.RELATIVE_TO_GROUND,
            disableDepthTestDistance: 6_000,
            distanceDisplayCondition: new DistanceDisplayCondition(
              0,
              budget?.trafficIndividualRadius ?? 40_000
            )
          });
          const tail = this.trafficSystem.sample(stream, -0.16);
          traffic.add({
            position: Cartesian3.fromDegrees(tail.longitude, tail.latitude, 0.42),
            image: roadLightSprite(),
            width: state.roadDetailWeight > 0.2 ? 2.5 : 1.5,
            height: state.roadDetailWeight > 0.2 ? 2.5 : 1.5,
            color: Color.fromCssColorString("#ff382f").withAlpha(
              state.nightFactor > 0.2 ? 0.82 : 0.12
            ),
            heightReference: HeightReference.RELATIVE_TO_GROUND,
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
    tile.lastNightBand = state?.nightFactor && state.nightFactor > 0.2 ? 1 : 0;
    tile.lastQuality = state?.quality ?? "high";
    tile.lastBudgetBand = Math.round((budget?.roadDetail ?? 1) * 4);
    tile.renderedSegments = visible.size;
    tile.renderedVertices = renderedVertices;
    tile.renderedTriangles = renderedTriangles;
    this.setVisibility(this.roadsVisible, this.lightsVisible, this.glowVisible, this.trafficVisible);
  }

  private updateTrafficPositions(state: NightLightingState): void {
    if (!this.trafficVisible) return;
    for (const tile of this.tiles.values()) {
      if (!tile.traffic) continue;
      for (let index = 0; index < tile.trafficStreams.length; index += 1) {
        const point = this.trafficSystem.sample(tile.trafficStreams[index]);
        const headlight = tile.traffic.get(index * 2);
        headlight.position = Cartesian3.fromDegrees(point.longitude, point.latitude, 0.45);
        headlight.color = Color.fromCssColorString("#fff1cb").withAlpha(
          state.nightFactor > 0.2 ? 0.9 : 0.22
        );
        const stream = tile.trafficStreams[index];
        const tail = this.trafficSystem.sample(stream, -0.16);
        const taillight = tile.traffic.get(index * 2 + 1);
        taillight.position = Cartesian3.fromDegrees(tail.longitude, tail.latitude, 0.42);
        taillight.color = Color.fromCssColorString("#ff382f").withAlpha(
          state.nightFactor > 0.2 ? 0.82 : 0.12
        );
      }
    }
  }

  private surfaceLinePositions(segment: RoadSegment, extraHeightMeters: number): Cartesian3[] {
    return segment.geometry.map((point) => {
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
      return Cartesian3.fromDegrees(
        point.longitude,
        point.latitude,
        surfaceAnchoredHeight(point.elevationMeters, sampled, ROAD_SURFACE_BIAS_METERS + extraHeightMeters)
      );
    });
  }
}
