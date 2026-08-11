import {
  BillboardCollection,
  Cartesian3,
  Cartographic,
  Color,
  DistanceDisplayCondition,
  HeightReference,
  Math as CesiumMath,
  type Viewer
} from "cesium";
import { BuildingChunkManager } from "./BuildingChunkManager";
import type { BuildingInstance, IrregularBuildingInstance } from "./BuildingTypes";
import {
  fitSimpleBuilding,
  inferBuildingDimensions,
  representationForBuilding,
  resolveRoof,
  type BuildingGraphTile,
  type SemanticBuilding,
  type SemanticBuildingPart
} from "../../world/buildings";
import {
  buildingObstructionProfile,
  obstructionLightIntensity,
  type BuildingObstructionProfile
} from "../../world/buildings/BuildingObstructionLighting";
import type { NightLightingState } from "../../world/night";

interface RenderedBuildingTile {
  irregularChunks: number;
  buildingCount: number;
  simpleCount: number;
  irregularCount: number;
  generatedCount: number;
  candidateSignature: string;
  obstruction?: BillboardCollection;
  obstructionProfiles: readonly BuildingObstructionProfile[];
}

const MAX_IRREGULAR_BUILDINGS_PER_CHUNK = 1_024;

export interface ProceduralBuildingStats {
  tiles: number;
  buildings: number;
  simpleInstances: number;
  irregularBuildings: number;
  generatedBuildings: number;
  drawBatches: number;
  residentChunks: number;
  pendingChunks: number;
  workerQueue: number;
  gpuUploadQueue: number;
  vertices: number;
  triangles: number;
  glbBytes: number;
  obstructionLights: number;
  workerMaxMs: number;
  uploadMaxMs: number;
  transferredBytes: number;
}

let obstructionSpriteCanvas: HTMLCanvasElement | undefined;
function obstructionSprite(): HTMLCanvasElement {
  if (obstructionSpriteCanvas) return obstructionSpriteCanvas;
  const canvas = document.createElement("canvas");
  canvas.width = 16;
  canvas.height = 16;
  const context = canvas.getContext("2d")!;
  const gradient = context.createRadialGradient(8, 8, 0, 8, 8, 8);
  gradient.addColorStop(0, "rgba(255,255,255,1)");
  gradient.addColorStop(0.18, "rgba(255,42,30,1)");
  gradient.addColorStop(1, "rgba(255,0,0,0)");
  context.fillStyle = gradient;
  context.fillRect(0, 0, 16, 16);
  obstructionSpriteCanvas = canvas;
  return canvas;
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

function archetypeCode(building: SemanticBuilding): number {
  if (building.archetype === "office") return 1;
  if (building.archetype === "hotel") return 2;
  if (building.archetype === "warehouse" || building.archetype === "industrial") return 3;
  if (building.archetype === "hospital") return 4;
  return 0;
}

function reportChunkError(message: string, error: unknown): void {
  if (error instanceof Error && error.message === "BuildingChunkManager was destroyed.") return;
  console.warn(message, error);
}

function candidateSignatureFor(buildings: readonly SemanticBuilding[]): string {
  let hash = 2_166_136_261;
  for (const building of buildings) {
    for (const character of building.id) {
      hash ^= character.charCodeAt(0);
      hash = Math.imul(hash, 16_777_619);
    }
  }
  return `${buildings.length}:${hash >>> 0}`;
}

/** Existing instanced fast path plus one worker-built Cesium batch for irregular polygons. */
export class ProceduralBuildingRenderer {
  private readonly simple: BuildingChunkManager;
  private readonly tiles = new Map<string, RenderedBuildingTile>();
  private lastObstructionUpdateMs = 0;
  private obstructionVisible = true;
  private obstructionDetailRadius = 70_000;

  constructor(private readonly viewer: Viewer) {
    this.simple = new BuildingChunkManager(viewer);
  }

  activateTile(
    key: string,
    tile: BuildingGraphTile,
    osmTilesetHealthy: boolean,
    premiumMatch?: (building: SemanticBuilding) => boolean
  ): void {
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
            proceduralEnabled: true,
            premiumMatched: premiumMatch?.(building) ?? false
          }) === "procedural"
      );
    const candidateSignature = candidateSignatureFor(candidates);
    if (this.tiles.get(key)?.candidateSignature === candidateSignature) return;
    this.deactivateTile(key);

    const allPoints = candidates.flatMap((building) =>
      building.footprint.polygons.flatMap((polygon) => polygon.outer)
    );
    if (allPoints.length === 0) {
      this.tiles.set(key, {
        irregularChunks: 0,
        buildingCount: 0,
        simpleCount: 0,
        irregularCount: 0,
        generatedCount: 0,
        candidateSignature,
        obstructionProfiles: []
      });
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
    const irregularBuildings: IrregularBuildingInstance[] = [];
    const generatedOnly = candidates.every((building) =>
      building.sources.some((source) => source.dataset.includes("synthetic fallback"))
    );
    const obstruction = new BillboardCollection({ scene: this.viewer.scene });
    const obstructionProfiles: BuildingObstructionProfile[] = [];

    for (const building of candidates) {
      const dimensions = inferBuildingDimensions(building);
      const center = centroid(building);
      const fit = fitSimpleBuilding(building);
      const terrain =
        this.viewer.scene.globe.getHeight(
          Cartographic.fromDegrees(center.longitude, center.latitude)
        ) ?? originHeight;
      const stableSeed =
        [...building.id].reduce(
          (hash, character) => Math.imul(hash ^ character.charCodeAt(0), 16_777_619),
          2_166_136_261
        ) >>> 0;
      const minHeight = Math.max(0, building.minHeightMeters ?? (building.minFloor ?? 0) * 3.1);
      const obstructionProfile = buildingObstructionProfile(building);
      if (obstructionProfile.eligible) {
        const vertices = building.footprint.polygons[0]?.outer ?? [];
        for (let lightIndex = 0; lightIndex < obstructionProfile.lightCount; lightIndex += 1) {
          const anchor =
            lightIndex === 0 || vertices.length === 0
              ? center
              : vertices[Math.min(vertices.length - 1, Math.floor((lightIndex * vertices.length) / obstructionProfile.lightCount))];
          obstruction.add({
            position: Cartesian3.fromDegrees(
              anchor.longitude,
              anchor.latitude,
              terrain + obstructionProfile.heightMeters + 1.5
            ),
            image: obstructionSprite(),
            width: 5,
            height: 5,
            color: Color.RED.withAlpha(0),
            heightReference: HeightReference.NONE,
            disableDepthTestDistance: 20_000,
            distanceDisplayCondition: new DistanceDisplayCondition(
              0,
              this.obstructionDetailRadius
            )
          });
          obstructionProfiles.push(obstructionProfile);
        }
      }
      const generated = building.sources.some((source) =>
        source.dataset.includes("synthetic fallback")
      );
      if (fit.simple && (resolveRoof(building).shape === "flat" || generated)) {
        simpleBuildings.push({
          eastMeters: (center.longitude - originLongitude) * 111_320 * cosLatitude,
          northMeters: (center.latitude - originLatitude) * 110_540,
          baseHeightMeters: terrain - originHeight + minHeight,
          widthMeters: fit.widthMeters,
          depthMeters: fit.depthMeters,
          heightMeters: Math.max(1, dimensions.heightMeters - minHeight),
          headingRadians: fit.headingRadians,
          stableSeed,
          archetypeCode: archetypeCode(building),
          numFloors: dimensions.numFloors,
          styleCode: building.facadeMaterial?.includes("brick")
            ? 2
            : building.facadeMaterial?.includes("stucco")
              ? 1
              : 0
        });
        continue;
      }
      irregularBuildings.push({
        building,
        baseHeightMeters: terrain - originHeight,
        stableSeed,
        archetypeCode: archetypeCode(building),
        styleCode: building.facadeMaterial?.includes("brick") ? 2 : 0
      });
    }

    if (simpleBuildings.length > 0) {
      void this.simple
        .loadChunk({
          id: key,
          longitudeDegrees: originLongitude,
          latitudeDegrees: originLatitude,
          originHeightMeters: originHeight,
          buildings: simpleBuildings,
          maximumDrawDistanceMeters: generatedOnly ? 160_000 : 90_000,
          generatedMassing: generatedOnly
        })
        .catch((error) => reportChunkError(`Unable to build simple building tile ${key}.`, error));
    }
    const irregularChunks = Math.ceil(
      irregularBuildings.length / MAX_IRREGULAR_BUILDINGS_PER_CHUNK
    );
    for (let chunkIndex = 0; chunkIndex < irregularChunks; chunkIndex += 1) {
      const chunk = irregularBuildings.slice(
        chunkIndex * MAX_IRREGULAR_BUILDINGS_PER_CHUNK,
        (chunkIndex + 1) * MAX_IRREGULAR_BUILDINGS_PER_CHUNK
      );
      void this.simple
        .loadChunk({
          id: `${key}:irregular:${chunkIndex}`,
          longitudeDegrees: originLongitude,
          latitudeDegrees: originLatitude,
          originHeightMeters: originHeight,
          buildings: [],
          irregularBuildings: chunk,
          maximumDrawDistanceMeters: generatedOnly ? 160_000 : 90_000,
          generatedMassing: generatedOnly
        })
        .catch((error) =>
          reportChunkError(`Unable to build irregular building tile ${key}:${chunkIndex}.`, error)
        );
    }
    const hasObstruction = obstruction.length > 0;
    if (hasObstruction) this.viewer.scene.primitives.add(obstruction);
    else obstruction.destroy();
    this.tiles.set(key, {
      irregularChunks,
      buildingCount: candidates.length,
      simpleCount: simpleBuildings.length,
      irregularCount: irregularBuildings.length,
      generatedCount: candidates.filter((building) =>
        building.sources.some((source) => source.dataset.includes("synthetic fallback"))
      ).length,
      candidateSignature,
      obstruction: hasObstruction ? obstruction : undefined,
      obstructionProfiles
    });
  }

  deactivateTile(key: string): void {
    const tile = this.tiles.get(key);
    this.simple.unloadChunk(key);
    if (tile?.obstruction) this.viewer.scene.primitives.remove(tile.obstruction);
    for (let chunkIndex = 0; chunkIndex < (tile?.irregularChunks ?? 0); chunkIndex += 1) {
      this.simple.unloadChunk(`${key}:irregular:${chunkIndex}`);
    }
    this.tiles.delete(key);
  }

  updateNight(state: NightLightingState): void {
    this.simple.setNightState(state);
    if (!this.obstructionVisible) return;
    const nowMs = performance.now();
    if (nowMs - this.lastObstructionUpdateMs < 100) return;
    this.lastObstructionUpdateMs = nowMs;
    const simulationSeconds = state.localTimeHours * 3_600;
    for (const tile of this.tiles.values()) {
      if (!tile.obstruction) continue;
      for (let index = 0; index < tile.obstructionProfiles.length; index += 1) {
        const profile = tile.obstructionProfiles[index];
        const intensity = obstructionLightIntensity(profile, simulationSeconds) * state.nightFactor;
        tile.obstruction.get(index).color = (profile.whiteStrobe ? Color.WHITE : Color.RED).withAlpha(
          intensity
        );
      }
    }
  }

  setUploadBudget(uploadsPerFrame: number): void {
    this.simple.setUploadBudget(uploadsPerFrame);
  }

  setDetailBudget(detail: number): void {
    this.simple.setDetailBudget(detail);
  }

  setGeneratedMassingRadius(radiusMeters: number): void {
    this.simple.setGeneratedMassingRadius(radiusMeters);
  }

  setObstructionDetailRadius(radius: number): void {
    const next = Math.max(1_000, radius);
    if (Math.abs(next - this.obstructionDetailRadius) < 1_000) return;
    this.obstructionDetailRadius = next;
    for (const tile of this.tiles.values()) {
      if (!tile.obstruction) continue;
      for (let index = 0; index < tile.obstruction.length; index += 1) {
        tile.obstruction.get(index).distanceDisplayCondition = new DistanceDisplayCondition(0, next);
      }
    }
  }

  setVisibility(simple: boolean, irregular: boolean, obstruction = simple): void {
    this.obstructionVisible = obstruction;
    this.simple.setVisibility(simple, irregular);
    for (const tile of this.tiles.values()) if (tile.obstruction) tile.obstruction.show = obstruction;
  }

  get stats(): ProceduralBuildingStats {
    let buildings = 0;
    let simpleInstances = 0;
    let irregularBuildings = 0;
    let generatedBuildings = 0;
    let batches = 0;
    let obstructionLights = 0;
    for (const tile of this.tiles.values()) {
      buildings += tile.buildingCount;
      simpleInstances += tile.simpleCount;
      irregularBuildings += tile.irregularCount;
      generatedBuildings += tile.generatedCount;
      batches += Number(tile.simpleCount > 0) + tile.irregularChunks;
      obstructionLights += tile.obstruction?.length ?? 0;
    }
    const chunks = this.simple.stats;
    return {
      tiles: this.tiles.size,
      buildings,
      simpleInstances,
      irregularBuildings,
      generatedBuildings,
      drawBatches: batches,
      residentChunks: chunks.residentChunks,
      pendingChunks: chunks.pendingChunks,
      workerQueue: chunks.workerQueue,
      gpuUploadQueue: chunks.gpuUploadQueue,
      vertices: chunks.vertices,
      triangles: chunks.triangles,
      glbBytes: chunks.glbBytes,
      obstructionLights,
      workerMaxMs: chunks.workerMaxMs,
      uploadMaxMs: chunks.uploadMaxMs,
      transferredBytes: chunks.transferredBytes
    };
  }

  destroy(): void {
    for (const key of [...this.tiles.keys()]) this.deactivateTile(key);
    this.simple.destroy();
  }
}
