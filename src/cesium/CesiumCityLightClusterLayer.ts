import { BillboardCollection, Cartesian3, Color, HeightReference, type Viewer } from "cesium";
import { clusterBuildings, type NightLightingState } from "../world/night";
import type { SemanticBuilding } from "../world/buildings";

let sprite: HTMLCanvasElement | undefined;
function clusterSprite(): HTMLCanvasElement {
  if (sprite) return sprite;
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 64;
  const context = canvas.getContext("2d")!;
  const gradient = context.createRadialGradient(32, 32, 1, 32, 32, 32);
  gradient.addColorStop(0, "rgba(255,225,165,.9)");
  gradient.addColorStop(0.2, "rgba(255,185,95,.38)");
  gradient.addColorStop(1, "rgba(255,130,40,0)");
  context.fillStyle = gradient;
  context.fillRect(0, 0, 64, 64);
  sprite = canvas;
  return canvas;
}

/** GPU sprites that bridge Black Marble to actual semantic building emission. */
export class CesiumCityLightClusterLayer {
  private readonly collection: BillboardCollection;
  private intensities: number[] = [];
  private visible = true;

  constructor(private readonly viewer: Viewer) {
    this.collection = new BillboardCollection({ scene: viewer.scene });
    viewer.scene.primitives.add(this.collection);
  }

  setBuildings(buildings: readonly SemanticBuilding[]): void {
    this.collection.removeAll();
    const clusters = clusterBuildings(buildings);
    this.intensities = clusters.map((cluster) => cluster.intensity);
    for (const cluster of clusters) {
      this.collection.add({
        position: Cartesian3.fromDegrees(cluster.longitude, cluster.latitude, 20),
        image: clusterSprite(),
        width: 24 + cluster.intensity * 54,
        height: 24 + cluster.intensity * 54,
        heightReference: HeightReference.RELATIVE_TO_GROUND,
        color: Color.WHITE,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
        show: false
      });
    }
  }

  update(state: NightLightingState): void {
    const alpha = state.nightFactor * state.cityClusterWeight;
    for (let index = 0; index < this.collection.length; index += 1) {
      const billboard = this.collection.get(index);
      billboard.show = this.visible && alpha > 0.004;
      billboard.scale = 1 + state.atmosphericScatter * 0.32;
      billboard.color = Color.WHITE.withAlpha(
        alpha *
          (0.28 + (this.intensities[index] ?? 0) * 0.72) *
          (1 + state.atmosphericScatter * 0.18)
      );
    }
  }

  get clusterCount(): number {
    return this.collection.length;
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    if (!visible) {
      for (let index = 0; index < this.collection.length; index += 1) {
        this.collection.get(index).show = false;
      }
    }
  }

  destroy(): void {
    this.viewer.scene.primitives.remove(this.collection);
  }
}
