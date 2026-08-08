import * as THREE from "three";
import type { QualityPreset } from "../game/store";
import { aridity, snowLineM, treeLineM } from "./climate/Climate";

/** Main camera enables this; three's Water reflection camera stays on layer 0. */
export const FOREST_RENDER_LAYER = 1;

interface TerrainGridMetadata {
  width: number;
  height: number;
  bounds: { minLat: number; maxLat: number; minLon: number; maxLon: number };
}

interface ForestPreset {
  maxTreesPerTile: number;
  buildDistance: number;
}

const PRESETS: Record<QualityPreset, ForestPreset> = {
  low: { maxTreesPerTile: 0, buildDistance: 0 },
  medium: { maxTreesPerTile: 100, buildDistance: 4_000 },
  high: { maxTreesPerTile: 220, buildDistance: 6_000 },
  ultra: { maxTreesPerTile: 400, buildDistance: 8_000 }
};

/** Deterministic integer hash used instead of Math.random during streaming. */
function random01(seed: number): number {
  let value = seed | 0;
  value = Math.imul(value ^ (value >>> 16), 0x45d9f3b);
  value = Math.imul(value ^ (value >>> 16), 0x45d9f3b);
  value ^= value >>> 16;
  return (value >>> 0) / 4_294_967_296;
}

/**
 * Near-field forest geometry. The fragment shader supplies the global canopy;
 * this system adds silhouettes only where individual trees can be resolved.
 */
export class ForestSystem {
  private readonly geometry: THREE.ConeGeometry;
  private readonly material: THREE.MeshStandardMaterial;
  private preset: ForestPreset;

  constructor(quality: QualityPreset = "high") {
    this.preset = PRESETS[quality];
    this.geometry = new THREE.ConeGeometry(2.2, 8, 5, 1, false);
    this.geometry.translate(0, 4, 0);
    this.material = new THREE.MeshStandardMaterial({
      color: 0x285b2b,
      roughness: 0.9,
      metalness: 0,
      transparent: false,
      // Kept opaque. alphaTest leaves room for a cutout atlas later without
      // entering three's transparent render-order path.
      alphaTest: 0.5,
      vertexColors: true
    });
  }

  applyPreset(quality: QualityPreset): void {
    this.preset = PRESETS[quality];
  }

  shouldBuild(zoom: number, distance: number): boolean {
    return zoom >= 12 && this.preset.maxTreesPerTile > 0 && distance <= this.preset.buildDistance;
  }

  /** Build one tile-local InstancedMesh and parent it to the terrain mesh. */
  buildForTile(
    tileMesh: THREE.Mesh,
    seed: number,
    vegetationAllowedAt?: (latitude: number, longitude: number) => boolean
  ): THREE.InstancedMesh | null {
    const metadata = tileMesh.geometry.userData.terrainGrid as TerrainGridMetadata | undefined;
    if (!metadata || this.preset.maxTreesPerTile === 0) return null;

    const position = tileMesh.geometry.getAttribute("position");
    const normal = tileMesh.geometry.getAttribute("normal");
    const terrain = tileMesh.geometry.getAttribute("aTerrain");
    if (!position || !normal || !terrain) return null;

    const capacity = this.preset.maxTreesPerTile;
    const instances = new THREE.InstancedMesh(this.geometry, this.material, capacity);
    instances.name = "near-field-forest";
    instances.userData.isTileForest = true;
    instances.layers.set(FOREST_RENDER_LAYER);
    instances.castShadow = false;
    instances.receiveShadow = true;

    const dummy = new THREE.Object3D();
    const up = new THREE.Vector3(0, 1, 0);
    const surfaceNormal = new THREE.Vector3();
    const quaternion = new THREE.Quaternion();
    const color = new THREE.Color();
    let placed = 0;

    // CPU placement is intentionally a coarse boolean version of the shader's
    // smooth blending. Pixel-perfect agreement would duplicate the shader and
    // adds no visible value beneath a continuous canopy treatment.
    const attempts = capacity * 5;
    for (let attempt = 0; attempt < attempts && placed < capacity; attempt += 1) {
      const u = 0.015 + random01(seed + attempt * 2_003) * 0.97;
      const v = 0.015 + random01(seed ^ (attempt * 7_919 + 0x51f15e)) * 0.97;
      const lat = metadata.bounds.maxLat - v * (metadata.bounds.maxLat - metadata.bounds.minLat);
      const lon = metadata.bounds.minLon + u * (metadata.bounds.maxLon - metadata.bounds.minLon);
      if (vegetationAllowedAt && !vegetationAllowedAt(lat, lon)) continue;
      const sample = this.sampleGrid(metadata, terrain, u, v);
      const dryness = aridity(lat, lon);
      if (sample.elevation < 3 || sample.elevation >= treeLineM(lat)) continue;
      if (sample.elevation >= snowLineM(lat) - 150 || sample.slope >= 0.6 || dryness >= 0.66) continue;

      // Thin woodland rejects more candidates; wet regions fill the allocation.
      if (random01(seed + attempt * 13_337) > Math.max(0.15, 1 - dryness)) continue;

      const point = this.sampleVectorGrid(metadata, position, u, v, dummy.position);
      this.sampleVectorGrid(metadata, normal, u, v, surfaceNormal).normalize();
      quaternion.setFromUnitVectors(up, surfaceNormal);
      const scale = 0.65 + random01(seed + attempt * 31_337) * 0.8;
      dummy.quaternion.copy(quaternion);
      dummy.rotateY(random01(seed + attempt * 47_519) * Math.PI * 2);
      dummy.scale.set(scale, scale, scale);
      // Cone geometry starts at local y=0, so its base sits on the DEM point.
      dummy.position.copy(point).addScaledVector(surfaceNormal, 0.15);
      dummy.updateMatrix();
      instances.setMatrixAt(placed, dummy.matrix);
      color.setHSL(0.29 + random01(seed + attempt * 5_021) * 0.035, 0.43, 0.19 + scale * 0.035);
      instances.setColorAt(placed, color);
      placed += 1;
    }

    if (placed === 0) return null;
    instances.count = placed;
    instances.instanceMatrix.needsUpdate = true;
    if (instances.instanceColor) instances.instanceColor.needsUpdate = true;
    instances.computeBoundingSphere();
    tileMesh.add(instances);
    return instances;
  }

  removeFromTile(tileMesh: THREE.Mesh): void {
    for (const child of [...tileMesh.children]) {
      if (child.userData.isTileForest) tileMesh.remove(child);
    }
  }

  private sampleGrid(
    metadata: TerrainGridMetadata,
    attribute: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
    u: number,
    v: number
  ): { elevation: number; slope: number } {
    const indices = this.gridIndices(metadata, u, v);
    const elevation = this.bilerp(
      attribute.getX(indices.i00), attribute.getX(indices.i10),
      attribute.getX(indices.i01), attribute.getX(indices.i11), indices.fx, indices.fy
    );
    const slope = this.bilerp(
      attribute.getY(indices.i00), attribute.getY(indices.i10),
      attribute.getY(indices.i01), attribute.getY(indices.i11), indices.fx, indices.fy
    );
    return { elevation, slope };
  }

  private sampleVectorGrid(
    metadata: TerrainGridMetadata,
    attribute: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
    u: number,
    v: number,
    target: THREE.Vector3
  ): THREE.Vector3 {
    const indices = this.gridIndices(metadata, u, v);
    target.set(
      this.bilerp(attribute.getX(indices.i00), attribute.getX(indices.i10), attribute.getX(indices.i01), attribute.getX(indices.i11), indices.fx, indices.fy),
      this.bilerp(attribute.getY(indices.i00), attribute.getY(indices.i10), attribute.getY(indices.i01), attribute.getY(indices.i11), indices.fx, indices.fy),
      this.bilerp(attribute.getZ(indices.i00), attribute.getZ(indices.i10), attribute.getZ(indices.i01), attribute.getZ(indices.i11), indices.fx, indices.fy)
    );
    return target;
  }

  private gridIndices(metadata: TerrainGridMetadata, u: number, v: number) {
    const x = u * (metadata.width - 1);
    const y = v * (metadata.height - 1);
    const x0 = Math.min(metadata.width - 2, Math.floor(x));
    const y0 = Math.min(metadata.height - 2, Math.floor(y));
    return {
      i00: y0 * metadata.width + x0,
      i10: y0 * metadata.width + x0 + 1,
      i01: (y0 + 1) * metadata.width + x0,
      i11: (y0 + 1) * metadata.width + x0 + 1,
      fx: x - x0,
      fy: y - y0
    };
  }

  private bilerp(a: number, b: number, c: number, d: number, fx: number, fy: number): number {
    const top = a + (b - a) * fx;
    const bottom = c + (d - c) * fx;
    return top + (bottom - top) * fy;
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }
}
