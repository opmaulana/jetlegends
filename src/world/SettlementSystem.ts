import * as THREE from "three";
import type { QualityPreset } from "../game/store";
import { FOREST_RENDER_LAYER } from "./ForestSystem";
import {
  settlementClassForDensity,
  type PopulationSettlementClass
} from "./PopulationDensityProvider";

interface TerrainGridMetadata {
  width: number;
  height: number;
  bounds: { minLat: number; maxLat: number; minLon: number; maxLon: number };
}

const MAX_BUILDINGS: Record<QualityPreset, number> = {
  low: 0,
  medium: 70,
  high: 150,
  ultra: 260
};

interface SettlementProfile {
  coverage: number;
  roadEvery: number;
  parcelsPerKm2: number;
  towerChance: number;
  midriseChance: number;
  maxHeight: number;
}

const PROFILES: Record<PopulationSettlementClass, SettlementProfile> = {
  none: { coverage: 0, roadEvery: 8, parcelsPerKm2: 0, towerChance: 0, midriseChance: 0, maxHeight: 0 },
  village: { coverage: 0.22, roadEvery: 8, parcelsPerKm2: 10, towerChance: 0, midriseChance: 0.02, maxHeight: 13 },
  town: { coverage: 0.34, roadEvery: 7, parcelsPerKm2: 22, towerChance: 0, midriseChance: 0.08, maxHeight: 24 },
  city: { coverage: 0.48, roadEvery: 6, parcelsPerKm2: 48, towerChance: 0.012, midriseChance: 0.2, maxHeight: 64 },
  metropolis: { coverage: 0.62, roadEvery: 5, parcelsPerKm2: 74, towerChance: 0.045, midriseChance: 0.34, maxHeight: 155 }
};

interface BuildingShape {
  width: number;
  depth: number;
  height: number;
  color: THREE.Color;
}

function random01(seed: number): number {
  let value = seed | 0;
  value = Math.imul(value ^ (value >>> 16), 0x45d9f3b);
  value = Math.imul(value ^ (value >>> 16), 0x45d9f3b);
  value ^= value >>> 16;
  return (value >>> 0) / 4_294_967_296;
}

/** Tile-local city geometry driven by NASA SEDAC GPWv4 density samples. */
export class SettlementSystem {
  private readonly buildingGeometry: THREE.BoxGeometry;
  private readonly buildingMaterial: THREE.MeshStandardMaterial;
  private readonly roadGeometry: THREE.BoxGeometry;
  private readonly roadMaterial: THREE.MeshStandardMaterial;
  private quality: QualityPreset;
  private facadeRuntime: { shader: { uniforms: Record<string, { value: unknown }> } | null; night: number };

  constructor(quality: QualityPreset = "high") {
    this.quality = quality;
    this.buildingGeometry = new THREE.BoxGeometry(1, 1, 1);
    this.buildingGeometry.translate(0, 0.5, 0);
    this.facadeRuntime = { shader: null, night: 0 };
    this.buildingMaterial = new THREE.MeshStandardMaterial({
      color: 0xd6d1c6,
      vertexColors: true,
      roughness: 0.82,
      metalness: 0.02,
      emissive: new THREE.Color(0x000000),
      emissiveIntensity: 0
    });
    this.buildingMaterial.name = "procedural-settlement-facades";
    this.installFacadeShader(this.buildingMaterial);
    this.roadGeometry = new THREE.BoxGeometry(1, 0.12, 1);
    this.roadGeometry.translate(0, 0.06, 0);
    this.roadMaterial = new THREE.MeshStandardMaterial({
      color: 0x34383d,
      roughness: 0.94,
      metalness: 0
    });
  }

  applyPreset(quality: QualityPreset): void {
    this.quality = quality;
  }

  shouldBuild(zoom: number, distance: number): boolean {
    return MAX_BUILDINGS[this.quality] > 0 && zoom >= 12 && distance <= 28_000;
  }

  buildForTile(
    tileMesh: THREE.Mesh,
    seed: number,
    density: number,
    placementAllowed?: (latitude: number, longitude: number) => boolean,
    distanceMeters = 0
  ): THREE.InstancedMesh | null {
    const settlementClass = settlementClassForDensity(density);
    if (settlementClass === "none") return null;
    const metadata = tileMesh.geometry.userData.terrainGrid as TerrainGridMetadata | undefined;
    const position = tileMesh.geometry.getAttribute("position");
    const normal = tileMesh.geometry.getAttribute("normal");
    const terrain = tileMesh.geometry.getAttribute("aTerrain");
    if (!metadata || !position || !normal || !terrain) return null;

    const dimensions = this.tileDimensions(metadata, position);
    const requested = this.buildingCount(settlementClass, density, dimensions.areaKm2, distanceMeters);
    const capacity = Math.min(MAX_BUILDINGS[this.quality], requested);
    if (capacity <= 0) return null;
    const buildings = new THREE.InstancedMesh(this.buildingGeometry, this.buildingMaterial, capacity);
    buildings.name = `gpwv4-${settlementClass}`;
    buildings.userData.isTileSettlement = true;
    buildings.userData.populationDensity = density;
    buildings.layers.set(FOREST_RENDER_LAYER);
    buildings.castShadow = false;
    buildings.receiveShadow = true;

    const profile = PROFILES[settlementClass];
    const grid = Math.max(profile.roadEvery + 2, Math.ceil(Math.sqrt(capacity / Math.max(0.14, profile.coverage)) * 1.35));
    const cellWidth = dimensions.widthMeters / grid;
    const cellDepth = dimensions.depthMeters / grid;
    const dummy = new THREE.Object3D();
    const surfaceNormal = new THREE.Vector3();
    const point = new THREE.Vector3();
    const up = new THREE.Vector3(0, 1, 0);
    const align = new THREE.Quaternion();
    const color = new THREE.Color();
    let placed = 0;

    for (let slot = 0; slot < grid * grid && placed < capacity; slot += 1) {
      const gx = slot % grid;
      const gz = Math.floor(slot / grid);
      if (this.isRoadCell(gx, gz, profile.roadEvery)) continue;
      const district = this.districtScore(seed, gx, gz, grid, profile);
      if (random01(seed ^ (slot * 71_117)) > district) continue;
      const jitterX = (random01(seed + slot * 13_337) - 0.5) * 0.26;
      const jitterZ = (random01(seed ^ (slot * 19_349)) - 0.5) * 0.26;
      const u = THREE.MathUtils.clamp((gx + 0.5 + jitterX) / grid, 0.025, 0.975);
      const v = THREE.MathUtils.clamp((gz + 0.5 + jitterZ) / grid, 0.025, 0.975);
      const latitude = metadata.bounds.maxLat - v * (metadata.bounds.maxLat - metadata.bounds.minLat);
      const longitude = metadata.bounds.minLon + u * (metadata.bounds.maxLon - metadata.bounds.minLon);
      if (placementAllowed && !placementAllowed(latitude, longitude)) continue;
      const sample = this.sampleTerrain(metadata, terrain, u, v);
      if (sample.elevation < 2 || sample.slope > 0.32) continue;

      this.sampleVector(metadata, position, u, v, point);
      this.sampleVector(metadata, normal, u, v, surfaceNormal).normalize();
      align.setFromUnitVectors(up, surfaceNormal);
      const shape = this.buildingShape(
        seed,
        slot,
        density,
        settlementClass,
        profile,
        district,
        cellWidth,
        cellDepth
      );
      dummy.position.copy(point).addScaledVector(surfaceNormal, 0.18);
      dummy.quaternion.copy(align);
      dummy.rotateY((Math.floor(random01(seed + slot * 7_919) * 4) * Math.PI) / 2 + (random01(seed + slot * 43_747) - 0.5) * 0.08);
      dummy.scale.set(shape.width, shape.height, shape.depth);
      dummy.updateMatrix();
      buildings.setMatrixAt(placed, dummy.matrix);
      color.copy(shape.color);
      buildings.setColorAt(placed, color);
      placed += 1;
    }

    if (placed === 0) return null;
    buildings.count = placed;
    buildings.instanceMatrix.needsUpdate = true;
    if (buildings.instanceColor) buildings.instanceColor.needsUpdate = true;
    buildings.computeBoundingSphere();
    tileMesh.add(buildings);
    this.addRoadGrid(tileMesh, metadata, position, normal, terrain, grid, profile, placementAllowed);
    return buildings;
  }

  private addRoadGrid(
    tileMesh: THREE.Mesh,
    metadata: TerrainGridMetadata,
    position: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
    normal: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
    terrain: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
    grid: number,
    profile: SettlementProfile,
    placementAllowed?: (latitude: number, longitude: number) => boolean
  ): void {
    const lines: number[] = [];
    for (let cell = profile.roadEvery; cell < grid; cell += profile.roadEvery) {
      lines.push(cell / grid);
    }
    if (lines.length === 0) return;
    const breaks = [0.025, ...lines, 0.975];
    const capacity = lines.length * Math.max(1, breaks.length - 1) * 2;
    const roads = new THREE.InstancedMesh(this.roadGeometry, this.roadMaterial, capacity);
    roads.name = "settlement-road-grid";
    roads.userData.isTileSettlement = true;
    roads.layers.set(FOREST_RENDER_LAYER);
    roads.receiveShadow = true;
    const left = this.sampleVector(metadata, position, 0.03, 0.5, new THREE.Vector3());
    const right = this.sampleVector(metadata, position, 0.97, 0.5, new THREE.Vector3());
    const top = this.sampleVector(metadata, position, 0.5, 0.03, new THREE.Vector3());
    const bottom = this.sampleVector(metadata, position, 0.5, 0.97, new THREE.Vector3());
    const widthX = left.distanceTo(right);
    const widthZ = top.distanceTo(bottom);
    const dummy = new THREE.Object3D();
    const surfaceNormal = new THREE.Vector3();
    const up = new THREE.Vector3(0, 1, 0);
    let index = 0;
    const roadWidth = THREE.MathUtils.clamp(2.5 + profile.coverage * 7.5, 3, 8);
    for (const line of lines) {
      for (let i = 0; i < breaks.length - 1 && index < capacity; i += 1) {
        const u0 = breaks[i];
        const u1 = breaks[i + 1];
        const u = (u0 + u1) * 0.5;
        if (!this.roadAllowed(metadata, terrain, u, line, placementAllowed)) continue;
        this.sampleVector(metadata, position, u, line, dummy.position);
        this.sampleVector(metadata, normal, u, line, surfaceNormal).normalize();
        dummy.quaternion.setFromUnitVectors(up, surfaceNormal);
        dummy.scale.set(Math.max(12, widthX * (u1 - u0)), 1, roadWidth);
        dummy.updateMatrix();
        roads.setMatrixAt(index++, dummy.matrix);
      }

      for (let i = 0; i < breaks.length - 1 && index < capacity; i += 1) {
        const v0 = breaks[i];
        const v1 = breaks[i + 1];
        const v = (v0 + v1) * 0.5;
        if (!this.roadAllowed(metadata, terrain, line, v, placementAllowed)) continue;
        this.sampleVector(metadata, position, line, v, dummy.position);
        this.sampleVector(metadata, normal, line, v, surfaceNormal).normalize();
        dummy.quaternion.setFromUnitVectors(up, surfaceNormal);
        dummy.rotateY(Math.PI / 2);
        dummy.scale.set(Math.max(12, widthZ * (v1 - v0)), 1, roadWidth);
        dummy.updateMatrix();
        roads.setMatrixAt(index++, dummy.matrix);
      }
    }
    if (index === 0) return;
    roads.count = index;
    roads.instanceMatrix.needsUpdate = true;
    roads.computeBoundingSphere();
    tileMesh.add(roads);
  }

  private buildingCount(
    settlementClass: PopulationSettlementClass,
    density: number,
    areaKm2: number,
    distanceMeters: number
  ): number {
    const profile = PROFILES[settlementClass];
    const densityScale = THREE.MathUtils.clamp(Math.log10(Math.max(25, density)) / 4, 0.35, 1.25);
    const distanceScale = THREE.MathUtils.lerp(1, 0.48, THREE.MathUtils.smoothstep(distanceMeters, 10_000, 28_000));
    const target = areaKm2 * profile.parcelsPerKm2 * densityScale * distanceScale;
    const floor = settlementClass === "village" ? 8 : settlementClass === "town" ? 18 : settlementClass === "city" ? 36 : 58;
    return Math.round(Math.max(floor, target));
  }

  setNightFactor(night: number): void {
    this.facadeRuntime.night = THREE.MathUtils.smoothstep(night, 0.28, 0.82);
    const uniform = this.facadeRuntime.shader?.uniforms.uCityNight;
    if (uniform) uniform.value = this.facadeRuntime.night;
  }

  removeFromTile(tileMesh: THREE.Mesh): void {
    for (const child of [...tileMesh.children]) {
      if (child.userData.isTileSettlement) tileMesh.remove(child);
    }
  }

  private tileDimensions(
    metadata: TerrainGridMetadata,
    position: THREE.BufferAttribute | THREE.InterleavedBufferAttribute
  ): { widthMeters: number; depthMeters: number; areaKm2: number } {
    const left = this.sampleVector(metadata, position, 0.03, 0.5, new THREE.Vector3());
    const right = this.sampleVector(metadata, position, 0.97, 0.5, new THREE.Vector3());
    const top = this.sampleVector(metadata, position, 0.5, 0.03, new THREE.Vector3());
    const bottom = this.sampleVector(metadata, position, 0.5, 0.97, new THREE.Vector3());
    const widthMeters = Math.max(1, left.distanceTo(right));
    const depthMeters = Math.max(1, top.distanceTo(bottom));
    return {
      widthMeters,
      depthMeters,
      areaKm2: Math.max(0.01, (widthMeters * depthMeters) / 1_000_000)
    };
  }

  private isRoadCell(gx: number, gz: number, roadEvery: number): boolean {
    return gx % roadEvery === 0 || gz % roadEvery === 0;
  }

  private districtScore(
    seed: number,
    gx: number,
    gz: number,
    grid: number,
    profile: SettlementProfile
  ): number {
    const u = (gx + 0.5) / grid;
    const v = (gz + 0.5) / grid;
    const dx = u - 0.5;
    const dz = v - 0.5;
    const centerBias = 1 - THREE.MathUtils.clamp(Math.hypot(dx, dz) / 0.72, 0, 1);
    const blockX = Math.floor(gx / profile.roadEvery);
    const blockZ = Math.floor(gz / profile.roadEvery);
    const block = random01(seed + blockX * 104_729 + blockZ * 130_363);
    const corridor = Math.max(
      0,
      1 - Math.min(
        Math.abs((gx % profile.roadEvery) - profile.roadEvery * 0.5),
        Math.abs((gz % profile.roadEvery) - profile.roadEvery * 0.5)
      ) / Math.max(1, profile.roadEvery * 0.5)
    );
    const district = profile.coverage * (0.46 + block * 0.42 + centerBias * 0.34 + corridor * 0.12);
    return THREE.MathUtils.clamp(district, 0.04, 0.92);
  }

  private buildingShape(
    seed: number,
    slot: number,
    density: number,
    settlementClass: PopulationSettlementClass,
    profile: SettlementProfile,
    district: number,
    cellWidth: number,
    cellDepth: number
  ): BuildingShape {
    const urban = THREE.MathUtils.clamp(Math.log10(Math.max(25, density)) / 4, 0.25, 1);
    const maxFootprint = Math.max(6, Math.min(cellWidth, cellDepth) * THREE.MathUtils.lerp(0.48, 0.76, district));
    const towerRoll = random01(seed + slot * 91_991);
    const midRoll = random01(seed + slot * 77_777);
    const tower = towerRoll < profile.towerChance * THREE.MathUtils.smoothstep(district, 0.52, 0.9);
    const midrise = !tower && midRoll < profile.midriseChance * (0.5 + urban * 0.7);

    const widthBase = tower
      ? THREE.MathUtils.lerp(18, 34, random01(seed + slot * 31_337))
      : midrise
        ? THREE.MathUtils.lerp(18, 46, random01(seed + slot * 31_337))
        : THREE.MathUtils.lerp(10, 38, random01(seed + slot * 31_337));
    const depthBase = widthBase * THREE.MathUtils.lerp(0.72, 1.42, random01(seed + slot * 47_519));
    const width = THREE.MathUtils.clamp(widthBase, 7, maxFootprint);
    const depth = THREE.MathUtils.clamp(depthBase, 7, maxFootprint);

    let height: number;
    if (tower) {
      height = THREE.MathUtils.lerp(55, profile.maxHeight, random01(seed + slot * 97_409));
    } else if (midrise) {
      height = THREE.MathUtils.lerp(18, Math.min(profile.maxHeight, 52), random01(seed + slot * 5_021));
    } else {
      const lowMax = settlementClass === "village" ? 10 : settlementClass === "town" ? 16 : 26;
      height = THREE.MathUtils.lerp(4.5, lowMax, random01(seed + slot * 11_003)) * (0.8 + urban * 0.34);
    }
    height = Math.min(profile.maxHeight, Math.max(3.5, height));

    const color = this.facadeColor(seed, slot, tower, midrise);
    return { width, depth, height, color };
  }

  private facadeColor(seed: number, slot: number, tower: boolean, midrise: boolean): THREE.Color {
    const color = new THREE.Color();
    const palette = random01(seed + slot * 2_003);
    if (tower && palette > 0.42) {
      color.setHSL(0.58 + random01(seed + slot * 3_571) * 0.05, 0.09, 0.46 + random01(seed + slot * 4_099) * 0.18);
    } else if (palette < 0.24) {
      color.setHSL(0.08 + random01(seed + slot * 3_571) * 0.03, 0.18, 0.48 + random01(seed + slot * 4_099) * 0.18);
    } else if (palette < 0.48) {
      color.setHSL(0.035 + random01(seed + slot * 3_571) * 0.025, 0.16, 0.4 + random01(seed + slot * 4_099) * 0.16);
    } else if (palette < 0.76 || midrise) {
      color.setHSL(0.1 + random01(seed + slot * 3_571) * 0.04, 0.08, 0.52 + random01(seed + slot * 4_099) * 0.16);
    } else {
      color.setHSL(0.58 + random01(seed + slot * 3_571) * 0.035, 0.07, 0.38 + random01(seed + slot * 4_099) * 0.16);
    }
    return color;
  }

  private roadAllowed(
    metadata: TerrainGridMetadata,
    terrain: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
    u: number,
    v: number,
    placementAllowed?: (latitude: number, longitude: number) => boolean
  ): boolean {
    const latitude = metadata.bounds.maxLat - v * (metadata.bounds.maxLat - metadata.bounds.minLat);
    const longitude = metadata.bounds.minLon + u * (metadata.bounds.maxLon - metadata.bounds.minLon);
    if (placementAllowed && !placementAllowed(latitude, longitude)) return false;
    const sample = this.sampleTerrain(metadata, terrain, u, v);
    return sample.elevation >= 2 && sample.slope <= 0.34;
  }

  private installFacadeShader(material: THREE.MeshStandardMaterial): void {
    material.userData.cityFacadeRuntime = this.facadeRuntime;
    material.customProgramCacheKey = () => "jl-settlement-facade-v3";
    material.onBeforeCompile = (shader) => {
      this.facadeRuntime.shader = shader;
      shader.uniforms.uCityNight = { value: this.facadeRuntime.night };

      shader.vertexShader = shader.vertexShader
        .replace(
          "#include <common>",
          `#include <common>
          varying vec3 vBuildingLocalPos;
          varying vec3 vBuildingLocalNormal;
          varying vec3 vBuildingSize;
          varying vec3 vBuildingSeed;`
        )
        .replace(
          "#include <begin_vertex>",
          `#include <begin_vertex>
          vBuildingLocalPos = position.xyz;
          vBuildingLocalNormal = normal.xyz;
          #ifdef USE_INSTANCING
            vBuildingSize = vec3(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz), length(instanceMatrix[2].xyz));
            vBuildingSeed = instanceMatrix[3].xyz;
          #else
            vBuildingSize = vec3(1.0);
            vBuildingSeed = vec3(0.0);
          #endif`
        );

      shader.fragmentShader = shader.fragmentShader
        .replace(
          "#include <common>",
          `#include <common>
          uniform float uCityNight;
          varying vec3 vBuildingLocalPos;
          varying vec3 vBuildingLocalNormal;
          varying vec3 vBuildingSize;
          varying vec3 vBuildingSeed;
          float cityWindowGlow = 0.0;

          float cityHash(vec2 p) {
            return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
          }

          float cityPane(vec2 cell) {
            float x = smoothstep(0.16, 0.22, cell.x) * (1.0 - smoothstep(0.72, 0.82, cell.x));
            float y = smoothstep(0.24, 0.31, cell.y) * (1.0 - smoothstep(0.68, 0.78, cell.y));
            return x * y;
          }`
        )
        .replace(
          "#include <color_fragment>",
          `#include <color_fragment>
          {
            vec3 localNormal = normalize(vBuildingLocalNormal);
            float roof = smoothstep(0.58, 0.82, localNormal.y);
            float side = 1.0 - roof;
            float facadeAxis = abs(localNormal.x) > abs(localNormal.z)
              ? vBuildingLocalPos.z * vBuildingSize.z
              : vBuildingLocalPos.x * vBuildingSize.x;
            float metersY = max(0.0, vBuildingLocalPos.y * vBuildingSize.y);
            float seed = cityHash(vBuildingSeed.xz * 0.017 + vec2(vBuildingSize.x, vBuildingSize.z));
            float windowWidth = mix(2.7, 4.4, cityHash(vBuildingSeed.xz + vec2(3.0, 11.0)));
            float floorHeight = mix(2.9, 4.25, cityHash(vBuildingSeed.xz + vec2(17.0, 5.0)));
            vec2 windowIndex = floor(vec2(facadeAxis / windowWidth, metersY / floorHeight));
            vec2 cell = fract(vec2(facadeAxis / windowWidth, metersY / floorHeight));
            float pane = cityPane(cell) * side * step(7.0, vBuildingSize.y);
            float mullion = side * (1.0 - pane) * 0.08 * (1.0 - smoothstep(0.0, 20.0, abs(facadeAxis)));
            float ledge = side * smoothstep(0.88, 0.98, cell.y) * 0.08;
            float baseOcclusion = 1.0 - side * (1.0 - smoothstep(0.0, 7.0, metersY)) * 0.26;
            vec3 glassDay = mix(vec3(0.11, 0.17, 0.2), vec3(0.35, 0.48, 0.56), seed);
            vec3 facade = diffuseColor.rgb * (0.78 + ledge + mullion);
            facade *= baseOcclusion;
            diffuseColor.rgb = mix(facade, glassDay, pane * mix(0.52, 0.78, seed));
            diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(0.46, 0.48, 0.46), roof);
            cityWindowGlow = pane * step(0.42, cityHash(windowIndex + vBuildingSeed.xz * 0.013));
          }`
        )
        .replace(
          "#include <emissivemap_fragment>",
          `#include <emissivemap_fragment>
          totalEmissiveRadiance += vec3(1.0, 0.72, 0.38) * cityWindowGlow * uCityNight * 1.65;`
        );
    };
  }

  private sampleTerrain(
    metadata: TerrainGridMetadata,
    attribute: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
    u: number,
    v: number
  ): { elevation: number; slope: number } {
    const indices = this.gridIndices(metadata, u, v);
    return {
      elevation: this.bilerp(attribute, "x", indices),
      slope: this.bilerp(attribute, "y", indices)
    };
  }

  private sampleVector(
    metadata: TerrainGridMetadata,
    attribute: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
    u: number,
    v: number,
    target: THREE.Vector3
  ): THREE.Vector3 {
    const indices = this.gridIndices(metadata, u, v);
    return target.set(
      this.bilerp(attribute, "x", indices),
      this.bilerp(attribute, "y", indices),
      this.bilerp(attribute, "z", indices)
    );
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

  private bilerp(
    attribute: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
    component: "x" | "y" | "z",
    indices: ReturnType<SettlementSystem["gridIndices"]>
  ): number {
    const getter = component === "x" ? attribute.getX.bind(attribute) : component === "y" ? attribute.getY.bind(attribute) : attribute.getZ.bind(attribute);
    const top = getter(indices.i00) + (getter(indices.i10) - getter(indices.i00)) * indices.fx;
    const bottom = getter(indices.i01) + (getter(indices.i11) - getter(indices.i01)) * indices.fx;
    return top + (bottom - top) * indices.fy;
  }

  dispose(): void {
    this.buildingGeometry.dispose();
    this.buildingMaterial.dispose();
    this.roadGeometry.dispose();
    this.roadMaterial.dispose();
  }
}
