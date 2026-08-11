import type { Cesium3DTileset, Viewer } from "cesium";
import { ProceduralBuildingRenderer } from "./buildings/ProceduralBuildingRenderer";
import { OsmBuildingsNightShader } from "./buildings/OsmBuildingsNightShader";
import { CesiumCityLightClusterLayer } from "./CesiumCityLightClusterLayer";
import {
  assertCompatibleManifest,
  semanticTileKey,
  WorldDataAttributionRegistry,
  type SemanticStreamPosition,
  type SemanticWorldManifest
} from "../world/semantic";
import { BuildingGraphStreamer, type BuildingGraphTile } from "../world/buildings";
import { ProceduralRoadRenderer, RoadGraphStreamer, type RoadGraphTile } from "../world/roads";
import { NightLightingSystem, type NightLightingQuality } from "../world/night";

export interface SemanticCivilizationFrame {
  latitude: number;
  longitude: number;
  groundMetresPerPixel: number;
  dayFraction: number;
  nightFactor: number;
  quality?: NightLightingQuality;
  predictedPositions?: readonly SemanticStreamPosition[];
}

export interface SemanticCivilizationTelemetry {
  release: string;
  attribution: readonly string[];
  roadTiles: number;
  roadSegments: number;
  connectors: number;
  roadVertices: number;
  roadLightInstances: number;
  buildingTiles: number;
  buildings: number;
  buildingParts: number;
  proceduralBuildings: number;
  irregularBuildings: number;
  premium3dActive: boolean;
  osmNightActive: boolean;
  cityClusters: number;
  lod: ReturnType<NightLightingSystem["update"]>;
}

/** Complete runtime composition; imagery remains a display-only sibling. */
export class SemanticCivilizationSystem {
  readonly manifest: SemanticWorldManifest;
  private readonly attributions = new WorldDataAttributionRegistry();
  private readonly roads: RoadGraphStreamer;
  private readonly buildings: BuildingGraphStreamer;
  private readonly roadRenderer: ProceduralRoadRenderer;
  private readonly buildingRenderer: ProceduralBuildingRenderer;
  private readonly clusters: CesiumCityLightClusterLayer;
  private readonly night = new NightLightingSystem();
  private readonly osmNight?: OsmBuildingsNightShader;
  private readonly attributionElement: HTMLDivElement;
  private destroyed = false;

  static async create(input: {
    viewer: Viewer;
    manifestUrl: string;
    osmBuildings?: Cesium3DTileset;
    fetchImpl?: typeof fetch;
  }): Promise<SemanticCivilizationSystem | undefined> {
    try {
      const response = await (input.fetchImpl ?? fetch)(input.manifestUrl);
      if (!response.ok) throw new Error(`manifest responded ${response.status}`);
      const manifest: unknown = await response.json();
      assertCompatibleManifest(manifest);
      const base = new URL(input.manifestUrl, window.location.href);
      const resolved: SemanticWorldManifest = {
        ...manifest,
        roads: { ...manifest.roads, template: new URL(manifest.roads.template, base).toString() },
        buildings: {
          ...manifest.buildings,
          template: new URL(manifest.buildings.template, base).toString()
        }
      };
      return new SemanticCivilizationSystem(input.viewer, resolved, input.osmBuildings);
    } catch (error) {
      console.warn(
        "Semantic world unavailable; retaining imagery/premium geometry and sparse fallback.",
        error
      );
      return undefined;
    }
  }

  private constructor(
    private readonly viewer: Viewer,
    manifest: SemanticWorldManifest,
    osmBuildings?: Cesium3DTileset
  ) {
    this.manifest = manifest;
    this.attributions.addManifest(manifest);
    this.roadRenderer = new ProceduralRoadRenderer(viewer);
    this.buildingRenderer = new ProceduralBuildingRenderer(viewer);
    this.clusters = new CesiumCityLightClusterLayer(viewer);
    this.roads = new RoadGraphStreamer(
      manifest,
      (tile) =>
        tile.features.forEach((feature: RoadGraphTile) =>
          this.roadRenderer.activateTile(
            semanticTileKey(tile.address),
            feature,
            this.night.state.groundMetresPerPixel
          )
        ),
      (tile) => this.roadRenderer.deactivateTile(semanticTileKey(tile.address))
    );
    this.buildings = new BuildingGraphStreamer(
      manifest,
      (tile) => {
        tile.features.forEach((feature: BuildingGraphTile) =>
          this.buildingRenderer.activateTile(semanticTileKey(tile.address), feature, !!osmBuildings)
        );
        this.clusters.setBuildings(this.buildings.graph.values());
      },
      (tile) => {
        this.buildingRenderer.deactivateTile(semanticTileKey(tile.address));
        queueMicrotask(() => this.clusters.setBuildings(this.buildings.graph.values()));
      }
    );
    if (osmBuildings) this.osmNight = new OsmBuildingsNightShader(osmBuildings);

    this.attributionElement = document.createElement("div");
    this.attributionElement.className = "jl-semantic-attribution";
    this.attributionElement.textContent = this.attributions.list().join(" · ");
    this.attributionElement.setAttribute("aria-label", "Semantic world data attribution");
    Object.assign(this.attributionElement.style, {
      position: "absolute",
      right: "6px",
      bottom: "22px",
      color: "rgba(255,255,255,.82)",
      background: "rgba(0,0,0,.52)",
      font: "10px sans-serif",
      padding: "2px 5px",
      pointerEvents: "none",
      zIndex: "2"
    });
    viewer.container.appendChild(this.attributionElement);
  }

  update(frame: SemanticCivilizationFrame): void {
    if (this.destroyed) return;
    const positions: SemanticStreamPosition[] = [
      { latitude: frame.latitude, longitude: frame.longitude, priority: 0 },
      ...(frame.predictedPositions ?? []).slice(0, 5)
    ];
    const state = this.night.update({
      dayFraction: frame.dayFraction,
      nightFactor: frame.nightFactor,
      groundMetresPerPixel: frame.groundMetresPerPixel,
      regionalEmission: Math.min(
        1,
        Math.log1p(this.buildings.graph.buildingCount) / Math.log(5_001)
      ),
      quality: frame.quality
    });
    const radius = frame.groundMetresPerPixel > 100 ? 1 : frame.groundMetresPerPixel > 12 ? 1 : 0;
    this.roads.update(positions, frame.groundMetresPerPixel, radius);
    this.buildings.update(positions, frame.groundMetresPerPixel, radius);
    this.roadRenderer.update(state, state.regionalEmission);
    this.buildingRenderer.updateNight(state);
    this.clusters.update(state);
    this.osmNight?.update(state);
  }

  get telemetry(): SemanticCivilizationTelemetry {
    const roadStream = this.roads.stats;
    const buildingStream = this.buildings.stats;
    const roadRender = this.roadRenderer.stats;
    const buildingRender = this.buildingRenderer.stats;
    return {
      release: this.manifest.overtureRelease,
      attribution: this.attributions.list(),
      roadTiles: roadStream.active,
      roadSegments: this.roads.graph.segmentCount,
      connectors: this.roads.graph.connectorCount,
      roadVertices: roadRender.roadVertices,
      roadLightInstances: roadRender.roadLightInstances,
      buildingTiles: buildingStream.active,
      buildings: this.buildings.graph.buildingCount,
      buildingParts: this.buildings.graph.partCount,
      proceduralBuildings: buildingRender.buildings,
      irregularBuildings: buildingRender.irregularBuildings,
      premium3dActive: this.osmNight !== undefined,
      osmNightActive: this.osmNight?.active ?? false,
      cityClusters: this.clusters.clusterCount,
      lod: this.night.state
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.roads.destroy();
    this.buildings.destroy();
    this.roadRenderer.destroy();
    this.buildingRenderer.destroy();
    this.clusters.destroy();
    this.osmNight?.destroy();
    this.attributionElement.remove();
  }
}
