import {
  Cartesian3,
  Cartographic,
  Color,
  ColorGeometryInstanceAttribute,
  GeometryInstance,
  PerInstanceColorAppearance,
  PolygonGeometry,
  PolygonHierarchy,
  Primitive,
  ShadowMode,
  Math as CesiumMath,
  type Viewer
} from "cesium";
import { BuildingChunkManager } from "./BuildingChunkManager";
import type { BuildingInstance } from "./BuildingTypes";
import {
  fitSimpleBuilding,
  inferBuildingDimensions,
  representationForBuilding,
  type BuildingGraphTile,
  type SemanticBuilding,
  type SemanticBuildingPart
} from "../../world/buildings";
import type { NightLightingState } from "../../world/night";

interface RenderedBuildingTile {
  irregular?: Primitive;
  buildingCount: number;
  simpleCount: number;
  irregularCount: number;
}

export interface ProceduralBuildingStats {
  tiles: number;
  buildings: number;
  simpleInstances: number;
  irregularBuildings: number;
  drawBatches: number;
}

function centroid(building: SemanticBuilding): { longitude: number; latitude: number } {
  const points = building.footprint.polygons.flatMap((polygon) => polygon.outer.slice(0, -1));
  return {
    longitude: points.reduce((sum, point) => sum + point.longitude, 0) / Math.max(1, points.length),
    latitude: points.reduce((sum, point) => sum + point.latitude, 0) / Math.max(1, points.length)
  };
}

function partAsBuilding(part: SemanticBuildingPart, parent: SemanticBuilding): SemanticBuilding {
  return {
    ...parent,
    id: part.id,
    footprint: part.footprint,
    parts: undefined,
    sources: part.sources.length > 0 ? part.sources : parent.sources,
    heightMeters: part.heightMeters ?? parent.heightMeters,
    numFloors: part.numFloors ?? parent.numFloors,
    minHeightMeters: part.minHeightMeters ?? parent.minHeightMeters,
    minFloor: part.minFloor ?? parent.minFloor,
    facadeMaterial: part.facadeMaterial ?? parent.facadeMaterial,
    facadeColor: part.facadeColor ?? parent.facadeColor,
    roof: part.roof ?? parent.roof
  };
}

function polygonHierarchy(building: SemanticBuilding): PolygonHierarchy[] {
  return building.footprint.polygons.map(
    (polygon) =>
      new PolygonHierarchy(
        Cartesian3.fromDegreesArray(
          polygon.outer.flatMap((point) => [point.longitude, point.latitude])
        ),
        (polygon.holes ?? []).map(
          (hole) =>
            new PolygonHierarchy(
              Cartesian3.fromDegreesArray(
                hole.flatMap((point) => [point.longitude, point.latitude])
              )
            )
        )
      )
  );
}

function styleColor(building: SemanticBuilding): Color {
  if (building.facadeColor) {
    const parsed = Color.fromCssColorString(building.facadeColor);
    if (parsed) return parsed;
  }
  if (building.archetype === "industrial" || building.archetype === "warehouse")
    return Color.fromCssColorString("#77766f");
  if (building.archetype === "office" || building.archetype === "hotel")
    return Color.fromCssColorString("#78909c");
  if (building.facadeMaterial?.includes("brick")) return Color.fromCssColorString("#82564a");
  return Color.fromCssColorString("#b2aa9d");
}

/** Existing instanced fast path plus one worker-built Cesium batch for irregular polygons. */
export class ProceduralBuildingRenderer {
  private readonly simple: BuildingChunkManager;
  private readonly tiles = new Map<string, RenderedBuildingTile>();

  constructor(private readonly viewer: Viewer) {
    this.simple = new BuildingChunkManager(viewer);
  }

  activateTile(key: string, tile: BuildingGraphTile, osmTilesetHealthy: boolean): void {
    this.deactivateTile(key);
    const parts = new Map<string, SemanticBuildingPart[]>();
    for (const part of tile.parts) {
      const collection = parts.get(part.buildingId) ?? [];
      collection.push(part);
      parts.set(part.buildingId, collection);
    }
    const candidates = tile.buildings
      .flatMap((building) => {
        const buildingParts = building.parts ?? parts.get(building.id) ?? [];
        return buildingParts.length > 0
          ? buildingParts.map((part) => partAsBuilding(part, building))
          : [building];
      })
      .filter(
        (building) =>
          representationForBuilding(building, {
            osmTilesetHealthy,
            proceduralEnabled: true
          }) === "procedural"
      );

    const allPoints = candidates.flatMap((building) =>
      building.footprint.polygons.flatMap((polygon) => polygon.outer)
    );
    if (allPoints.length === 0) {
      this.tiles.set(key, { buildingCount: 0, simpleCount: 0, irregularCount: 0 });
      return;
    }
    const originLongitude =
      allPoints.reduce((sum, point) => sum + point.longitude, 0) / allPoints.length;
    const originLatitude =
      allPoints.reduce((sum, point) => sum + point.latitude, 0) / allPoints.length;
    const originCartographic = Cartographic.fromDegrees(originLongitude, originLatitude);
    const originHeight = this.viewer.scene.globe.getHeight(originCartographic) ?? 0;
    const cosLatitude = Math.cos(CesiumMath.toRadians(originLatitude));
    const simpleBuildings: BuildingInstance[] = [];
    const irregularInstances: GeometryInstance[] = [];

    for (const building of candidates) {
      const dimensions = inferBuildingDimensions(building);
      const center = centroid(building);
      const fit = fitSimpleBuilding(building);
      const terrain =
        this.viewer.scene.globe.getHeight(
          Cartographic.fromDegrees(center.longitude, center.latitude)
        ) ?? originHeight;
      if (fit.simple) {
        simpleBuildings.push({
          eastMeters: (center.longitude - originLongitude) * 111_320 * cosLatitude,
          northMeters: (center.latitude - originLatitude) * 110_540,
          baseHeightMeters: terrain - originHeight + (building.minHeightMeters ?? 0),
          widthMeters: fit.widthMeters,
          depthMeters: fit.depthMeters,
          heightMeters: dimensions.heightMeters,
          headingRadians: fit.headingRadians,
          stableSeed:
            [...building.id].reduce(
              (hash, character) => Math.imul(hash ^ character.charCodeAt(0), 16_777_619),
              2_166_136_261
            ) >>> 0,
          archetypeCode: ["residential", "office", "hotel", "warehouse", "hospital"].indexOf(
            building.archetype
          ),
          numFloors: dimensions.numFloors,
          styleCode: 0
        });
        continue;
      }
      for (const hierarchy of polygonHierarchy(building)) {
        irregularInstances.push(
          new GeometryInstance({
            id: building.id,
            geometry: new PolygonGeometry({
              polygonHierarchy: hierarchy,
              height: terrain + dimensions.heightMeters,
              extrudedHeight: terrain + (building.minHeightMeters ?? 0),
              perPositionHeight: false,
              vertexFormat: PerInstanceColorAppearance.VERTEX_FORMAT
            }),
            attributes: { color: ColorGeometryInstanceAttribute.fromColor(styleColor(building)) }
          })
        );
      }
    }

    if (simpleBuildings.length > 0) {
      void this.simple
        .loadChunk({
          id: key,
          longitudeDegrees: originLongitude,
          latitudeDegrees: originLatitude,
          originHeightMeters: originHeight,
          buildings: simpleBuildings,
          maximumDrawDistanceMeters: 90_000
        })
        .catch((error) => console.warn(`Unable to build simple building tile ${key}.`, error));
    }
    let irregular: Primitive | undefined;
    if (irregularInstances.length > 0) {
      irregular = new Primitive({
        geometryInstances: irregularInstances,
        appearance: new PerInstanceColorAppearance({ flat: false, translucent: false }),
        asynchronous: true,
        allowPicking: false,
        releaseGeometryInstances: true,
        shadows: ShadowMode.RECEIVE_ONLY
      });
      this.viewer.scene.primitives.add(irregular);
    }
    this.tiles.set(key, {
      irregular,
      buildingCount: candidates.length,
      simpleCount: simpleBuildings.length,
      irregularCount: irregularInstances.length
    });
  }

  deactivateTile(key: string): void {
    this.simple.unloadChunk(key);
    const tile = this.tiles.get(key);
    if (tile?.irregular) this.viewer.scene.primitives.remove(tile.irregular);
    this.tiles.delete(key);
  }

  updateNight(state: NightLightingState): void {
    this.simple.setNightState(state);
  }

  get stats(): ProceduralBuildingStats {
    let buildings = 0;
    let simpleInstances = 0;
    let irregularBuildings = 0;
    let batches = 0;
    for (const tile of this.tiles.values()) {
      buildings += tile.buildingCount;
      simpleInstances += tile.simpleCount;
      irregularBuildings += tile.irregularCount;
      batches += Number(tile.simpleCount > 0) + Number(!!tile.irregular);
    }
    return {
      tiles: this.tiles.size,
      buildings,
      simpleInstances,
      irregularBuildings,
      drawBatches: batches
    };
  }

  destroy(): void {
    for (const key of [...this.tiles.keys()]) this.deactivateTile(key);
    this.simple.destroy();
  }
}
