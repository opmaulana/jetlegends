import {
  BillboardCollection,
  Cartesian3,
  CircleGeometry,
  Color,
  ColorGeometryInstanceAttribute,
  GeometryInstance,
  GroundPolylineGeometry,
  GroundPolylinePrimitive,
  GroundPrimitive,
  HeightReference,
  Material,
  PerInstanceColorAppearance,
  PolylineCollection,
  PolylineColorAppearance,
  type Viewer
} from "cesium";
import type { NightLightingState } from "../night";
import { activeRoadFlags, resolveRoadWidth, roadSurfaceAt } from "./RoadSemantics";
import { roadLodFor, roadPixelWidth } from "./RoadLod";
import { deterministicRoadLightSamples } from "./RoadNightLighting";
import type { RoadGraphTile, RoadSegment, RoadSurface } from "./RoadGraph";

interface RenderedRoadTile {
  data: RoadGraphTile;
  surface?: GroundPolylinePrimitive;
  junctions?: GroundPrimitive;
  bridges?: PolylineCollection;
  lights?: BillboardCollection;
  lastMpp: number;
  lastNightBand: number;
}

export interface ProceduralRoadStats {
  tiles: number;
  segments: number;
  roadVertices: number;
  roadLightInstances: number;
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

function linePositions(segment: RoadSegment, height = 0): Cartesian3[] {
  return segment.geometry.map((point) =>
    Cartesian3.fromDegrees(point.longitude, point.latitude, point.elevationMeters ?? height)
  );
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
  private state?: NightLightingState;
  private settlementIntensity = 0;

  constructor(private readonly viewer: Viewer) {}

  activateTile(key: string, tile: RoadGraphTile, groundMpp: number): void {
    this.deactivateTile(key);
    const rendered: RenderedRoadTile = { data: tile, lastMpp: groundMpp, lastNightBand: -1 };
    this.tiles.set(key, rendered);
    this.rebuild(rendered, groundMpp);
  }

  deactivateTile(key: string): void {
    const tile = this.tiles.get(key);
    if (!tile) return;
    if (tile.surface) this.viewer.scene.groundPrimitives.remove(tile.surface);
    if (tile.junctions) this.viewer.scene.groundPrimitives.remove(tile.junctions);
    if (tile.bridges) this.viewer.scene.primitives.remove(tile.bridges);
    if (tile.lights) this.viewer.scene.primitives.remove(tile.lights);
    this.tiles.delete(key);
  }

  update(state: NightLightingState, settlementIntensity: number): void {
    this.state = state;
    this.settlementIntensity = Math.max(0, Math.min(1, settlementIntensity));
    const nightBand =
      state.nightFactor > 0.2 && state.roadAggregateWeight + state.roadDetailWeight > 0.05 ? 1 : 0;
    for (const tile of this.tiles.values()) {
      const ratio =
        Math.max(tile.lastMpp, state.groundMetresPerPixel) /
        Math.max(0.1, Math.min(tile.lastMpp, state.groundMetresPerPixel));
      if (ratio > 1.55 || nightBand !== tile.lastNightBand)
        this.rebuild(tile, state.groundMetresPerPixel);
    }
  }

  get stats(): ProceduralRoadStats {
    let segments = 0;
    let vertices = 0;
    let lights = 0;
    let batches = 0;
    for (const tile of this.tiles.values()) {
      segments += tile.data.segments.length;
      vertices += tile.data.segments.reduce((sum, segment) => sum + segment.geometry.length, 0);
      lights += tile.lights?.length ?? 0;
      batches +=
        Number(!!tile.surface) +
        Number(!!tile.junctions) +
        Number(!!tile.bridges) +
        Number(!!tile.lights);
    }
    return {
      tiles: this.tiles.size,
      segments,
      roadVertices: vertices,
      roadLightInstances: lights,
      drawBatches: batches
    };
  }

  destroy(): void {
    for (const key of [...this.tiles.keys()]) this.deactivateTile(key);
  }

  private rebuild(tile: RenderedRoadTile, mpp: number): void {
    if (tile.surface) this.viewer.scene.groundPrimitives.remove(tile.surface);
    if (tile.junctions) this.viewer.scene.groundPrimitives.remove(tile.junctions);
    if (tile.bridges) this.viewer.scene.primitives.remove(tile.bridges);
    if (tile.lights) this.viewer.scene.primitives.remove(tile.lights);
    tile.surface = undefined;
    tile.junctions = undefined;
    tile.bridges = undefined;
    tile.lights = undefined;

    const surfaces: GeometryInstance[] = [];
    const bridges = new PolylineCollection();
    const visible = new Set<string>();
    for (const segment of tile.data.segments) {
      const width = resolveRoadWidth(segment);
      if (roadLodFor(segment.roadClass, width, mpp) === "hidden") continue;
      const flags = activeRoadFlags(segment);
      if (flags.has("tunnel") || flags.has("indoor")) continue;
      visible.add(segment.id);
      const color = (
        flags.has("construction")
          ? Color.fromCssColorString("#8b6d39")
          : SURFACE_COLORS[roadSurfaceAt(segment)]
      ).withAlpha(0.96);
      if (flags.has("bridge")) {
        const level = segment.levelRules?.[0]?.value ?? 1;
        bridges.add({
          positions: linePositions(segment, 5 + Math.max(0, level) * 3.5),
          width: Math.max(1, roadPixelWidth(width, mpp)),
          material: Material.fromType(Material.ColorType, { color })
        });
      } else {
        surfaces.push(
          new GeometryInstance({
            id: segment.id,
            geometry: new GroundPolylineGeometry({
              positions: linePositions(segment),
              width: roadPixelWidth(width, mpp),
              granularity: 250
            }),
            attributes: { color: ColorGeometryInstanceAttribute.fromColor(color) }
          })
        );
      }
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
    if (bridges.length > 0) {
      tile.bridges = bridges;
      this.viewer.scene.primitives.add(bridges);
    } else destroyPrimitive(bridges);

    const connectorInstances: GeometryInstance[] = [];
    for (const connector of tile.data.connectors) {
      const connected = tile.data.segments.filter(
        (segment) =>
          visible.has(segment.id) &&
          segment.connectorRefs.some((reference) => reference.connectorId === connector.id)
      );
      if (connected.length < 2) continue;
      const radius = Math.max(...connected.map((segment) => resolveRoadWidth(segment))) * 0.62;
      connectorInstances.push(
        new GeometryInstance({
          id: connector.id,
          geometry: new CircleGeometry({
            center: Cartesian3.fromDegrees(connector.longitude, connector.latitude),
            radius,
            vertexFormat: PerInstanceColorAppearance.VERTEX_FORMAT
          }),
          attributes: {
            color: ColorGeometryInstanceAttribute.fromColor(Color.fromCssColorString("#3b3d3f"))
          }
        })
      );
    }
    if (connectorInstances.length > 0) {
      tile.junctions = new GroundPrimitive({
        geometryInstances: connectorInstances,
        appearance: new PerInstanceColorAppearance({ flat: true, translucent: false }),
        asynchronous: true,
        allowPicking: false,
        releaseGeometryInstances: true
      });
      this.viewer.scene.groundPrimitives.add(tile.junctions);
    }

    const state = this.state;
    if (
      state &&
      state.nightFactor > 0.2 &&
      state.roadAggregateWeight + state.roadDetailWeight > 0.05
    ) {
      const lights = new BillboardCollection({ scene: this.viewer.scene });
      for (const segment of tile.data.segments) {
        for (const point of deterministicRoadLightSamples(
          segment,
          this.settlementIntensity,
          state.regionalEmission
        )) {
          lights.add({
            position: Cartesian3.fromDegrees(point.longitude, point.latitude, 4.5),
            image: roadLightSprite(),
            width: state.roadDetailWeight > 0.35 ? 10 : 5,
            height: state.roadDetailWeight > 0.35 ? 10 : 5,
            color: Color.WHITE.withAlpha(
              state.nightFactor * Math.max(state.roadAggregateWeight, state.roadDetailWeight)
            ),
            heightReference: HeightReference.RELATIVE_TO_GROUND,
            disableDepthTestDistance: 8_000
          });
        }
      }
      if (lights.length > 0) {
        tile.lights = lights;
        this.viewer.scene.primitives.add(lights);
      } else destroyPrimitive(lights);
    }
    tile.lastMpp = mpp;
    tile.lastNightBand = state?.nightFactor && state.nightFactor > 0.2 ? 1 : 0;
  }
}
