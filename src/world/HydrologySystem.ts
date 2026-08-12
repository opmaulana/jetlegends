import * as THREE from "three";
import { renderFrameRotation, type FloatingOrigin } from "../game/FloatingOrigin";
import { ecefToENU, geodeticToECEF } from "./GeoCoordinates";
import type { ECEFCoord } from "./GeoCoordinates";
import type { RealElevationProvider } from "./RealElevationProvider";
import { HydrologyField } from "./hydrology/HydrologyField";
import { WaterStateField } from "./hydrology/WaterStateField";
import { getPlanetaryState } from "./PlanetaryState";
import {
  HYDROLOGY_CORE_SIZE,
  HYDROLOGY_DEM_ZOOM,
  HYDROLOGY_REGION_ZOOM,
  HydrologyRegion,
  hydrologyRegionAt,
  hydrologyRegionKey,
  mercatorTileYToLatitude,
  reconcileSeam,
  type HydrologyRegionData,
  type HydrologyRegionId
} from "./hydrology/HydrologyRegion";

interface ResidentWater {
  data: HydrologyRegionData;
  group: THREE.Group;
}

/** DEM-derived rivers/lakes plus the regional GPU field used by terrain. */
export class HydrologySystem {
  readonly group = new THREE.Group();
  readonly field = new HydrologyField(13);
  readonly waterState: WaterStateField;

  private readonly queued = new Map<string, HydrologyRegionId>();
  private readonly residents = new Map<string, ResidentWater>();
  private active: HydrologyRegion | null = null;
  private readonly material: THREE.ShaderMaterial;
  private lastRequested = "";

  constructor(
    private readonly provider: RealElevationProvider,
    private readonly origin: FloatingOrigin,
    normalTexture: THREE.Texture
  ) {
    this.waterState = getPlanetaryState().water;
    this.group.name = "hydrology-system";
    this.material = this.createMaterial(normalTexture);
    this.waterState.setSampler("dem", (latitude, longitude) => {
      const sample = this.field.sampleAt(latitude, longitude);
      if (!sample) return null;
      return {
        wet: sample.wet,
        kind: sample.wet ? "river" : "none",
        surfaceElevationMeters: this.provider.getHeightAt(latitude, longitude),
        depthMeters: sample.depthM,
        widthMeters: sample.wet ? Math.max(2, Math.sqrt(sample.catchmentKm2) * 1.8) : 0,
        flowDirectionRadians: 0,
        flowSpeedMetersPerSecond: sample.wet ? 0.65 : 0,
        persistence: sample.wet ? 0.62 : 0,
        confidence: sample.wet ? 0.58 : 0.45,
        source: "dem"
      };
    });
  }

  requestAround(latitude: number, longitude: number): void {
    const centre = hydrologyRegionAt(latitude, longitude);
    const n = 1 << HYDROLOGY_REGION_ZOOM;
    const offsets = [
      [0, 0], [-1, 0], [1, 0], [0, -1], [0, 1],
      [-1, -1], [1, -1], [-1, 1], [1, 1]
    ] as const;
    for (const [dx, dy] of offsets) {
        const id: HydrologyRegionId = {
          zoom: HYDROLOGY_REGION_ZOOM,
          x: ((centre.x + dx) % n + n) % n,
          y: Math.max(0, Math.min(n - 1, centre.y + dy))
        };
        const key = hydrologyRegionKey(id);
        const activeKey = this.active ? hydrologyRegionKey(this.active.id) : null;
        if (!this.residents.has(key) && key !== activeKey) {
          this.queued.set(key, id);
        }
    }
  }

  update(latitude: number, longitude: number, frameMs: number, elapsed: number): void {
    this.material.uniforms.uTime.value = elapsed;
    const currentKey = hydrologyRegionKey(hydrologyRegionAt(latitude, longitude));
    if (currentKey !== this.lastRequested) {
      this.lastRequested = currentKey;
      this.requestAround(latitude, longitude);
    }

    // Hydrology yields before every visible stage: skip a slow frame entirely,
    // and trim to 1 ms while the renderer is near its 16 ms target.
    const budgetMs = frameMs > 18 ? 0 : frameMs > 16 ? 1 : 3;
    if (budgetMs === 0) return;
    if (!this.active) {
      const next = this.queued.entries().next().value as [string, HydrologyRegionId] | undefined;
      if (!next) return;
      this.queued.delete(next[0]);
      this.active = new HydrologyRegion(next[1], this.provider);
      this.active.start();
    }
    if (!this.active.update(budgetMs)) {
      if (this.active.state === "failed") this.active = null;
      return;
    }

    const data = this.active.data!;
    const key = hydrologyRegionKey(data.id);
    const reconciled = this.reconcileNeighbours(data);
    this.field.install(data);
    for (const neighbour of reconciled) this.field.install(neighbour);
    const regionGroup = this.buildWaterGeometry(data);
    this.group.add(regionGroup);
    this.residents.set(key, { data, group: regionGroup });
    this.evictDistant(data.id);
    this.active = null;
  }

  sampleAt(latitude: number, longitude: number) {
    return this.field.sampleAt(latitude, longitude);
  }

  /** Authoritative fused water sample used by gameplay and new render stages. */
  sampleWaterAt(latitude: number, longitude: number) {
    return this.waterState.sampleAt(latitude, longitude);
  }

  get telemetry() {
    return {
      demWaterRegions: this.field.residentCount,
      hydroRiverReaches: this.waterState.hydroGraph.reachCount,
      hydroRiverTiles: this.waterState.hydroGraph.residentTileCount,
      queuedRegions: this.queued.size,
      activeRegion: this.active ? hydrologyRegionKey(this.active.id) : null
    };
  }

  onRebase(oldOriginECEF: ECEFCoord, newOriginECEF: ECEFCoord): void {
    const rotation = renderFrameRotation(oldOriginECEF, newOriginECEF);
    for (const resident of this.residents.values()) {
      const centreLat = mercatorTileYToLatitude(resident.data.id.y + 0.5, HYDROLOGY_REGION_ZOOM);
      const centreLon = ((resident.data.id.x + 0.5) / Math.pow(2, HYDROLOGY_REGION_ZOOM)) * 360 - 180;
      const centreECEF = geodeticToECEF({ latitude: centreLat, longitude: centreLon, altitude: 0 });
      this.origin.ecefToRenderLocal(centreECEF, resident.group.position);
      resident.group.quaternion.premultiply(rotation).normalize();
    }
  }

  reset(): void {
    for (const resident of this.residents.values()) {
      resident.group.traverse((object) => {
        if ((object as THREE.Mesh).isMesh) (object as THREE.Mesh).geometry.dispose();
      });
      this.group.remove(resident.group);
    }
    this.residents.clear();
    this.queued.clear();
    this.active = null;
    this.lastRequested = "";
    this.field.clear();
  }

  private reconcileNeighbours(data: HydrologyRegionData): HydrologyRegionData[] {
    const changed: HydrologyRegionData[] = [];
    const east = this.residents.get(`${HYDROLOGY_REGION_ZOOM}/${data.id.x + 1}/${data.id.y}`)?.data;
    const west = this.residents.get(`${HYDROLOGY_REGION_ZOOM}/${data.id.x - 1}/${data.id.y}`)?.data;
    const south = this.residents.get(`${HYDROLOGY_REGION_ZOOM}/${data.id.x}/${data.id.y + 1}`)?.data;
    const north = this.residents.get(`${HYDROLOGY_REGION_ZOOM}/${data.id.x}/${data.id.y - 1}`)?.data;
    if (east) { reconcileSeam(data, east, "east-west"); changed.push(east); }
    if (west) { reconcileSeam(west, data, "east-west"); changed.push(west); }
    if (south) { reconcileSeam(data, south, "north-south"); changed.push(south); }
    if (north) { reconcileSeam(north, data, "north-south"); changed.push(north); }
    return changed;
  }

  /** Keep the intended 3x3 fine working set instead of growing forever. */
  private evictDistant(centre: HydrologyRegionId): void {
    const n = 1 << HYDROLOGY_REGION_ZOOM;
    while (this.residents.size > 9) {
      let farthestKey = "";
      let farthestDistance = -1;
      for (const [key, resident] of this.residents) {
        const rawDx = Math.abs(resident.data.id.x - centre.x);
        const dx = Math.min(rawDx, n - rawDx);
        const dy = Math.abs(resident.data.id.y - centre.y);
        const distance = Math.max(dx, dy);
        if (distance > farthestDistance) {
          farthestDistance = distance;
          farthestKey = key;
        }
      }
      const evicted = this.residents.get(farthestKey);
      if (!evicted) return;
      evicted.group.traverse((object) => {
        if ((object as THREE.Mesh).isMesh) (object as THREE.Mesh).geometry.dispose();
      });
      this.group.remove(evicted.group);
      this.field.remove(evicted.data.id);
      this.residents.delete(farthestKey);
    }
  }

  /** Run-length quads split 4x4 so the frustum can reject most of a region. */
  private buildWaterGeometry(data: HydrologyRegionData): THREE.Group {
    const region = new THREE.Group();
    region.name = `hydrology-${hydrologyRegionKey(data.id)}`;
    const centreLat = mercatorTileYToLatitude(data.id.y + 0.5, HYDROLOGY_REGION_ZOOM);
    const centreLon = ((data.id.x + 0.5) / Math.pow(2, HYDROLOGY_REGION_ZOOM)) * 360 - 180;
    const centreECEF = geodeticToECEF({ latitude: centreLat, longitude: centreLon, altitude: 0 });
    const centreENU = ecefToENU(centreECEF, this.origin.currentRefGeodetic);
    region.position.set(centreENU.east, centreENU.up, centreENU.north);

    const divisions = 4;
    const span = HYDROLOGY_CORE_SIZE / divisions;
    for (let sy = 0; sy < divisions; sy += 1) {
      for (let sx = 0; sx < divisions; sx += 1) {
        const positions: number[] = [];
        const uvs: number[] = [];
        const indices: number[] = [];
        const minX = sx * span;
        const maxX = minX + span;
        const minY = sy * span;
        const maxY = minY + span;
        for (let y = minY; y < maxY; y += 1) {
          let x = minX;
          while (x < maxX) {
            while (x < maxX && !this.isGeometryWater(data, y * data.width + x)) x += 1;
            if (x >= maxX) break;
            const runStart = x;
            while (x < maxX && this.isGeometryWater(data, y * data.width + x)) x += 1;
            const runEnd = x;
            const leftCell = y * data.width + runStart;
            const rightCell = y * data.width + runEnd - 1;
            const leftAltitude = Math.max(data.elevations[leftCell], data.filled[leftCell]);
            const rightAltitude = Math.max(data.elevations[rightCell], data.filled[rightCell]);
            const base = positions.length / 3;
            this.pushPoint(positions, data.id, runStart, y, leftAltitude, centreENU);
            this.pushPoint(positions, data.id, runEnd, y, rightAltitude, centreENU);
            this.pushPoint(positions, data.id, runStart, y + 1, leftAltitude, centreENU);
            this.pushPoint(positions, data.id, runEnd, y + 1, rightAltitude, centreENU);
            uvs.push(0, 0, runEnd - runStart, 0, 0, 1, runEnd - runStart, 1);
            indices.push(base, base + 2, base + 1, base + 1, base + 2, base + 3);
          }
        }
        if (positions.length === 0) continue;
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
        geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
        geometry.setIndex(indices);
        geometry.computeBoundingSphere();
        const mesh = new THREE.Mesh(geometry, this.material);
        mesh.renderOrder = 1;
        mesh.frustumCulled = true;
        region.add(mesh);
      }
    }
    return region;
  }

  private isGeometryWater(data: HydrologyRegionData, index: number): boolean {
    // Shallow water is more stable as a terrain-shader wet term. The ocean owns
    // everything at and below 1 m MSL, where rivers simply merge into the sea.
    return data.water[index * 2 + 1] >= 2 && data.elevations[index] > 1;
  }

  private pushPoint(
    positions: number[],
    id: HydrologyRegionId,
    pixelX: number,
    pixelY: number,
    altitude: number,
    centreENU: { east: number; up: number; north: number }
  ): void {
    const worldPixels = 256 * Math.pow(2, HYDROLOGY_DEM_ZOOM);
    const gx = id.x * HYDROLOGY_CORE_SIZE + pixelX;
    const gy = id.y * HYDROLOGY_CORE_SIZE + pixelY;
    const longitude = (gx / worldPixels) * 360 - 180;
    const latitude = mercatorTileYToLatitude(gy / 256, HYDROLOGY_DEM_ZOOM);
    const point = ecefToENU(
      geodeticToECEF({ latitude, longitude, altitude }),
      this.origin.currentRefGeodetic
    );
    positions.push(point.east - centreENU.east, point.up - centreENU.up, point.north - centreENU.north);
  }

  private createMaterial(normalTexture: THREE.Texture): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      uniforms: { uNormalMap: { value: normalTexture }, uTime: { value: 0 } },
      vertexShader: `
        varying vec3 vWorldPosition;
        varying vec2 vUv;
        void main() {
          vec3 transformed = position;
          vec4 worldPosition = modelMatrix * vec4(transformed, 1.0);
          vec3 toCamera = cameraPosition - worldPosition.xyz;
          transformed.y += min(12.0, dot(toCamera, toCamera) * 3.0e-8);
          worldPosition = modelMatrix * vec4(transformed, 1.0);
          vWorldPosition = worldPosition.xyz;
          vUv = uv;
          gl_Position = projectionMatrix * viewMatrix * worldPosition;
        }
      `,
      fragmentShader: `
        uniform sampler2D uNormalMap;
        uniform float uTime;
        varying vec3 vWorldPosition;
        varying vec2 vUv;
        void main() {
          vec2 rippleUv = vWorldPosition.xz * 0.018 + vec2(uTime * 0.018, -uTime * 0.012);
          vec3 ripple = texture2D(uNormalMap, rippleUv).xyz * 2.0 - 1.0;
          float glint = pow(max(0.0, ripple.z), 5.0) * 0.18;
          vec3 colour = vec3(0.035, 0.20, 0.29) + glint;
          gl_FragColor = vec4(colour, 0.76);
        }
      `,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide
    });
  }

  dispose(): void {
    for (const resident of this.residents.values()) {
      resident.group.traverse((object) => {
        if ((object as THREE.Mesh).isMesh) (object as THREE.Mesh).geometry.dispose();
      });
    }
    this.residents.clear();
    this.queued.clear();
    this.group.clear();
    this.material.dispose();
    this.waterState.hydroGraph.clear();
    this.field.dispose();
  }
}
