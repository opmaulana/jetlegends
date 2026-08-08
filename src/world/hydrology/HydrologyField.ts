import * as THREE from "three";
import { mercatorGlobalPixel } from "../GeoCoordinates";
import {
  HYDROLOGY_CORE_SIZE,
  HYDROLOGY_DEM_ZOOM,
  hydrologyRegionAt,
  hydrologyRegionKey,
  type HydrologyRegionData
} from "./HydrologyRegion";

const TEXTURE_SIZE = HYDROLOGY_CORE_SIZE + 2;

interface ResidentRegion {
  data: HydrologyRegionData;
  layer: number;
  lastUsed: number;
}

export interface HydrologySample {
  catchmentKm2: number;
  depthM: number;
  wet: boolean;
}

/** Residency, LRU and the RG8 regional texture array shared by terrain/water. */
export class HydrologyField {
  readonly texture: THREE.DataArrayTexture;
  private readonly pixels: Uint8Array<ArrayBuffer>;
  private readonly regions = new Map<string, ResidentRegion>();
  private clock = 0;

  constructor(readonly maxRegions = 13) {
    this.pixels = new Uint8Array(new ArrayBuffer(TEXTURE_SIZE * TEXTURE_SIZE * 2 * maxRegions));
    this.texture = new THREE.DataArrayTexture(this.pixels, TEXTURE_SIZE, TEXTURE_SIZE, maxRegions);
    this.texture.format = THREE.RGFormat;
    this.texture.type = THREE.UnsignedByteType;
    this.texture.minFilter = THREE.LinearFilter;
    this.texture.magFilter = THREE.LinearFilter;
    this.texture.wrapS = THREE.ClampToEdgeWrapping;
    this.texture.wrapT = THREE.ClampToEdgeWrapping;
    this.texture.generateMipmaps = false;
    this.texture.needsUpdate = true;
  }

  install(data: HydrologyRegionData): number {
    this.clock += 1;
    const key = hydrologyRegionKey(data.id);
    const existing = this.regions.get(key);
    const layer = existing?.layer ?? hydrologyLayerFor(data.id, this.maxRegions);
    for (const [residentKey, resident] of this.regions) {
      if (resident.layer === layer && residentKey !== key) this.regions.delete(residentKey);
    }
    this.copyWithBorder(data, layer);
    this.regions.set(key, { data, layer, lastUsed: this.clock });
    // three r170 can upload a completed 2.1 MB layer without invalidating all
    // other resident regions in the array texture.
    this.texture.addLayerUpdate(layer);
    return layer;
  }

  layerFor(data: HydrologyRegionData): number | null {
    const resident = this.regions.get(hydrologyRegionKey(data.id));
    if (!resident) return null;
    resident.lastUsed = ++this.clock;
    return resident.layer;
  }

  sampleAt(latDeg: number, lonDeg: number): HydrologySample | null {
    const id = hydrologyRegionAt(latDeg, lonDeg);
    const resident = this.regions.get(hydrologyRegionKey(id));
    if (!resident) return null;
    resident.lastUsed = ++this.clock;
    const pixel = mercatorGlobalPixel(latDeg, lonDeg, HYDROLOGY_DEM_ZOOM);
    const x = Math.max(0, Math.min(HYDROLOGY_CORE_SIZE - 1, Math.floor(pixel.gx - id.x * HYDROLOGY_CORE_SIZE)));
    const y = Math.max(0, Math.min(HYDROLOGY_CORE_SIZE - 1, Math.floor(pixel.gy - id.y * HYDROLOGY_CORE_SIZE)));
    const index = (y * HYDROLOGY_CORE_SIZE + x) * 2;
    const areaCode = resident.data.water[index];
    const depthCode = resident.data.water[index + 1];
    return {
      catchmentKm2: Math.pow(2, (areaCode / 255) * 20) - 1,
      depthM: depthCode / 4,
      wet: areaCode > 0 || depthCode > 0
    };
  }

  get residentCount(): number {
    return this.regions.size;
  }

  clear(): void {
    this.regions.clear();
    this.pixels.fill(0);
    for (let layer = 0; layer < this.maxRegions; layer += 1) this.texture.addLayerUpdate(layer);
  }

  remove(id: { zoom: number; x: number; y: number }): void {
    const key = `${id.zoom}/${id.x}/${id.y}`;
    const resident = this.regions.get(key);
    if (!resident) return;
    this.regions.delete(key);
    const layerStride = TEXTURE_SIZE * TEXTURE_SIZE * 2;
    this.pixels.fill(0, resident.layer * layerStride, (resident.layer + 1) * layerStride);
    this.texture.addLayerUpdate(resident.layer);
  }

  dispose(): void {
    this.regions.clear();
    this.texture.dispose();
  }

  private copyWithBorder(data: HydrologyRegionData, layer: number): void {
    const layerStride = TEXTURE_SIZE * TEXTURE_SIZE * 2;
    const base = layer * layerStride;
    for (let y = 0; y < HYDROLOGY_CORE_SIZE; y += 1) {
      const source = y * HYDROLOGY_CORE_SIZE * 2;
      const target = base + ((y + 1) * TEXTURE_SIZE + 1) * 2;
      this.pixels.set(data.water.subarray(source, source + HYDROLOGY_CORE_SIZE * 2), target);
      // Replicated border is required because LinearFilter cannot cross array
      // layers; clamping directly at 1024 would expose every region boundary.
      this.pixels[target - 2] = this.pixels[target];
      this.pixels[target - 1] = this.pixels[target + 1];
      const right = target + (HYDROLOGY_CORE_SIZE - 1) * 2;
      this.pixels[right + 2] = this.pixels[right];
      this.pixels[right + 3] = this.pixels[right + 1];
    }
    const first = base + TEXTURE_SIZE * 2;
    const last = base + HYDROLOGY_CORE_SIZE * TEXTURE_SIZE * 2;
    this.pixels.copyWithin(base, first, first + TEXTURE_SIZE * 2);
    this.pixels.copyWithin(base + (TEXTURE_SIZE - 1) * TEXTURE_SIZE * 2, last, last + TEXTURE_SIZE * 2);
  }
}

/** Stable shader-compatible layer hash; a local 3x3 block has no collisions. */
export function hydrologyLayerFor(id: { x: number; y: number }, layers = 13): number {
  return ((id.x * 7 + id.y * 11) % layers + layers) % layers;
}
