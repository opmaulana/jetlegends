import {
  Cartesian3,
  Color,
  ColorGeometryInstanceAttribute,
  DistanceDisplayCondition,
  DistanceDisplayConditionGeometryInstanceAttribute,
  GeometryInstance,
  GroundPolylineGeometry,
  GroundPolylinePrimitive,
  GroundPrimitive,
  PerInstanceColorAppearance,
  PolygonGeometry,
  PolygonHierarchy,
  PolylineColorAppearance,
  type Viewer
} from "cesium";
import type { HydroGraphTile, HydroReach } from "../world/hydrology/HydroGraph";
import type { HydroLake, HydroLakeTile } from "../world/hydrology/HydroLakeField";
import { semanticTileKey } from "../world/semantic";
import { getWorldPerfIsolationAtBoot } from "../game/WorldPerfBenchmarkConfig";

type HydroTier = "major" | "medium" | "local";
type HydroPrimitive = GroundPolylinePrimitive | GroundPrimitive;

interface ResidentHydroPrimitive {
  primitive: HydroPrimitive;
  tier: HydroTier;
  features: number;
}

export interface CesiumHydroRendererStats {
  riverBatches: number;
  renderedReaches: number;
  lakeBatches: number;
  renderedLakePolygons: number;
}

/** Batched, screen-space LOD rendering for streamed HydroRIVERS/HydroLAKES tiles. */
export class CesiumHydroRenderer {
  private riversEnabled = true;
  private lakesEnabled = true;
  private readonly rivers = new Map<string, ResidentHydroPrimitive[]>();
  private readonly lakes = new Map<string, ResidentHydroPrimitive[]>();
  private metresPerPixel = 0;
  private lodBand = -1;
  private readonly systemVisualsSuppressed =
    getWorldPerfIsolationAtBoot() === "system-no-civilization-visuals";

  constructor(private readonly viewer: Viewer) {}

  activateRiverTile(tile: HydroGraphTile): void {
    const key = semanticTileKey(tile.address);
    this.deactivateRiverTile(tile.address);
    const prioritized = [...tile.reaches]
      .sort((a, b) => riverPriority(b) - riverPriority(a) || a.id.localeCompare(b.id))
      .slice(0, 2_400);
    const groups = new Map<HydroTier, HydroReach[]>();
    for (const reach of prioritized) {
      const tier = riverTier(reach);
      const reaches = groups.get(tier) ?? [];
      reaches.push(reach);
      groups.set(tier, reaches);
    }
    const resident: ResidentHydroPrimitive[] = [];
    for (const [tier, reaches] of groups) {
      const instances = reaches.flatMap((reach) => {
        const coordinates = decimate(reach.coordinates, tier === "major" ? 96 : tier === "medium" ? 56 : 32);
        if (coordinates.length < 2) return [];
        return [new GeometryInstance({
          id: reach.id,
          geometry: new GroundPolylineGeometry({
            positions: coordinates.map((point) => Cartesian3.fromDegrees(point.longitude, point.latitude)),
            width: tier === "major" ? 3.2 : tier === "medium" ? 2.2 : 1.35,
            granularity: tier === "major" ? 1_000 : 500
          }),
          attributes: {
            color: ColorGeometryInstanceAttribute.fromColor(riverColor(tier)),
            distanceDisplayCondition: DistanceDisplayConditionGeometryInstanceAttribute.fromDistanceDisplayCondition(
              new DistanceDisplayCondition(0, tier === "major" ? 3_000_000 : tier === "medium" ? 800_000 : 180_000)
            )
          }
        })];
      });
      if (!instances.length) continue;
      const primitive = new GroundPolylinePrimitive({
        geometryInstances: instances,
        appearance: new PolylineColorAppearance({ translucent: true }),
        asynchronous: true,
        allowPicking: false,
        releaseGeometryInstances: true,
        show: this.visible(tier, "river")
      });
      this.viewer.scene.groundPrimitives.add(primitive);
      resident.push({ primitive, tier, features: instances.length });
    }
    this.rivers.set(key, resident);
  }

  activateLakeTile(tile: HydroLakeTile): void {
    const key = semanticTileKey(tile.address);
    this.deactivateLakeTile(tile.address);
    const groups = new Map<HydroTier, HydroLake[]>();
    for (const lake of [...tile.lakes].sort((a, b) => (b.areaSquareKilometers ?? 0) - (a.areaSquareKilometers ?? 0)).slice(0, 1_200)) {
      const area = lake.areaSquareKilometers ?? 0;
      const tier: HydroTier = area >= 250 ? "major" : area >= 5 ? "medium" : "local";
      const lakes = groups.get(tier) ?? [];
      lakes.push(lake);
      groups.set(tier, lakes);
    }
    const resident: ResidentHydroPrimitive[] = [];
    for (const [tier, lakes] of groups) {
      const instances: GeometryInstance[] = [];
      for (const lake of lakes) {
        for (const [polygonIndex, polygon] of lake.polygons.entries()) {
          if (polygon.outer.length < 4) continue;
          const hierarchy = new PolygonHierarchy(
            decimate(polygon.outer, tier === "major" ? 320 : tier === "medium" ? 180 : 96)
              .map((point) => Cartesian3.fromDegrees(point.longitude, point.latitude)),
            (polygon.holes ?? []).filter((hole) => hole.length >= 4).map((hole) => new PolygonHierarchy(
              decimate(hole, 64).map((point) => Cartesian3.fromDegrees(point.longitude, point.latitude))
            ))
          );
          instances.push(new GeometryInstance({
            id: `${lake.id}:${polygonIndex}`,
            geometry: new PolygonGeometry({ polygonHierarchy: hierarchy, vertexFormat: PerInstanceColorAppearance.VERTEX_FORMAT }),
            attributes: {
              color: ColorGeometryInstanceAttribute.fromColor(lakeColor(lake)),
              distanceDisplayCondition: DistanceDisplayConditionGeometryInstanceAttribute.fromDistanceDisplayCondition(
                new DistanceDisplayCondition(0, tier === "major" ? 4_000_000 : tier === "medium" ? 900_000 : 160_000)
              )
            }
          }));
        }
      }
      if (!instances.length) continue;
      const primitive = new GroundPrimitive({
        geometryInstances: instances,
        appearance: new PerInstanceColorAppearance({ flat: true, translucent: true, closed: false }),
        asynchronous: true,
        allowPicking: false,
        releaseGeometryInstances: true,
        show: this.visible(tier, "lake")
      });
      this.viewer.scene.groundPrimitives.add(primitive);
      resident.push({ primitive, tier, features: instances.length });
    }
    this.lakes.set(key, resident);
  }

  deactivateRiverTile(address: HydroGraphTile["address"]): void {
    this.remove(this.rivers, semanticTileKey(address));
  }

  deactivateLakeTile(address: HydroLakeTile["address"]): void {
    this.remove(this.lakes, semanticTileKey(address));
  }

  update(metresPerPixel: number): void {
    this.metresPerPixel = Math.max(0, metresPerPixel);
    const nextBand = this.metresPerPixel < 70 ? 2 : this.metresPerPixel < 260 ? 1 : 0;
    // Primitive show state changes only at the two screen-space thresholds.
    // Avoid walking and dirtying Cesium ground commands on every flight frame.
    if (nextBand === this.lodBand) return;
    this.lodBand = nextBand;
    this.refreshVisibility();
  }

  get stats(): CesiumHydroRendererStats {
    const riverEntries = [...this.rivers.values()].flat();
    const lakeEntries = [...this.lakes.values()].flat();
    return {
      riverBatches: riverEntries.length,
      renderedReaches: riverEntries.reduce((sum, entry) => sum + entry.features, 0),
      lakeBatches: lakeEntries.length,
      renderedLakePolygons: lakeEntries.reduce((sum, entry) => sum + entry.features, 0)
    };
  }

  destroy(): void {
    for (const key of [...this.rivers.keys()]) this.remove(this.rivers, key);
    for (const key of [...this.lakes.keys()]) this.remove(this.lakes, key);
  }

  /**
   * Player layer switches.
   *
   * Switching a kind off releases its primitives outright rather than hiding them, so "off"
   * means the geometry is gone. Its tiles stay resident in the hydrology streamer, so switching
   * back on re-admits them on the next residency pass.
   */
  setLayerVisibility(input: { rivers: boolean; lakes: boolean }): void {
    if (input.rivers === this.riversEnabled && input.lakes === this.lakesEnabled) return;
    const riversDisabled = this.riversEnabled && !input.rivers;
    const lakesDisabled = this.lakesEnabled && !input.lakes;
    this.riversEnabled = input.rivers;
    this.lakesEnabled = input.lakes;
    if (riversDisabled) for (const key of [...this.rivers.keys()]) this.remove(this.rivers, key);
    if (lakesDisabled) for (const key of [...this.lakes.keys()]) this.remove(this.lakes, key);
    this.refreshVisibility();
  }

  /** Re-apply show state to every resident primitive. Only on a band or layer change. */
  private refreshVisibility(): void {
    for (const [map, kind] of [
      [this.rivers, "river"],
      [this.lakes, "lake"]
    ] as const) {
      for (const entries of map.values()) {
        for (const entry of entries) entry.primitive.show = this.visible(entry.tier, kind);
      }
    }
  }

  private visible(tier: HydroTier, kind: "river" | "lake" = "river"): boolean {
    if (kind === "river" ? !this.riversEnabled : !this.lakesEnabled) return false;
    return (
      !this.systemVisualsSuppressed &&
      (tier === "major" ||
        (tier === "medium" ? this.metresPerPixel < 260 : this.metresPerPixel < 70))
    );
  }

  private remove(map: Map<string, ResidentHydroPrimitive[]>, key: string): void {
    for (const entry of map.get(key) ?? []) this.viewer.scene.groundPrimitives.remove(entry.primitive);
    map.delete(key);
  }
}

function riverPriority(reach: HydroReach): number {
  return (reach.streamOrder ?? 1) * 1_000 + Math.log1p(reach.dischargeCubicMetersPerSecond ?? 0) * 100;
}

function riverTier(reach: HydroReach): HydroTier {
  if ((reach.streamOrder ?? 0) >= 6 || (reach.dischargeCubicMetersPerSecond ?? 0) >= 1_000) return "major";
  if ((reach.streamOrder ?? 0) >= 4 || (reach.dischargeCubicMetersPerSecond ?? 0) >= 80) return "medium";
  return "local";
}

function decimate<T>(values: readonly T[], maximum: number): T[] {
  if (values.length <= maximum) return [...values];
  const result: T[] = [];
  for (let index = 0; index < maximum; index += 1) result.push(values[Math.round(index * (values.length - 1) / (maximum - 1))]);
  return result;
}

function riverColor(tier: HydroTier): Color {
  return Color.fromCssColorString(tier === "major" ? "#397fa2" : tier === "medium" ? "#39758e" : "#356877").withAlpha(tier === "local" ? 0.68 : 0.84);
}

function lakeColor(lake: HydroLake): Color {
  return Color.fromCssColorString(lake.reservoir ? "#39778c" : "#347d99").withAlpha(0.78);
}
