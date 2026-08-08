import * as THREE from "three";
import { BiomeSystem, type BiomeId } from "./BiomeSystem";
import { globalNoise } from "../../utils/noise";

// ── POI types ───────────────────────────────────────────────────────────────
export type PoiType =
  | "airport"
  | "carrier_fleet"
  | "volcano"
  | "canyon_arch"
  | "ruins"
  | "lighthouse"
  | "research_station"
  | "ski_lodge"
  | "oasis"
  | "shipwreck"
  | "glacier"
  | "mesa"
  | "watering_hole"
  | "baobab_grove"
  | "safari_camp"
  | "ice_cave"
  | "aurora_point"
  | "ancient_bridge"
  | "atoll"
  | "mountain_pass";

export interface PoiDef {
  type: PoiType;
  position: THREE.Vector3;
  /** Radius of the zone (for landing, detection, discovery). */
  radius: number;
  /** Display name. */
  name: string;
  /** The biome this POI sits in. */
  biome: BiomeId;
  /** Whether this POI has been discovered (persisted). */
  discovered: boolean;
}

/**
 * Procedural point-of-interest placer. Uses seeded noise to scatter POIs
 * across the world at biome-appropriate locations. Deterministic: same seed
 * always produces the same POI set. POIs are placed in a spatial grid so they
 * don't overlap, and filtered to only appear in compatible biomes.
 */
export class PointsOfInterest {
  private pois: Map<string, PoiDef> = new Map();
  private readonly biomeSys: BiomeSystem;
  private readonly seed: number;
  private readonly cellSize = 4000; // metres per POI grid cell
  private readonly scanRadius = 20; // grid cells in each direction from origin

  constructor(biomeSys: BiomeSystem, seed: number) {
    this.biomeSys = biomeSys;
    this.seed = seed;
  }

  /**
   * Generate POIs in the given region. Called as the player moves; uses a
   * spatial grid so each cell is generated at most once.
   */
  ensureRegion(centerX: number, centerZ: number): PoiDef[] {
    const gx0 = Math.floor(centerX / this.cellSize) - this.scanRadius;
    const gz0 = Math.floor(centerZ / this.cellSize) - this.scanRadius;
    const gx1 = Math.floor(centerX / this.cellSize) + this.scanRadius;
    const gz1 = Math.floor(centerZ / this.cellSize) + this.scanRadius;
    const found: PoiDef[] = [];

    for (let gx = gx0; gx <= gx1; gx++) {
      for (let gz = gz0; gz <= gz1; gz++) {
        const key = `${gx}_${gz}`;
        if (this.pois.has(key)) {
          const existing = this.pois.get(key) as PoiDef;
          if (!found.includes(existing)) found.push(existing);
          continue;
        }
        const poi = this.generateCell(gx, gz);
        if (poi) {
          this.pois.set(key, poi);
          found.push(poi);
        }
      }
    }
    return found;
  }

  /**
   * Try to place a POI in a grid cell. Uses noise to decide the type and
   * exact position, and only places if the biome is compatible.
   */
  private generateCell(gx: number, gz: number): PoiDef | null {
    const cx = (gx + 0.5) * this.cellSize;
    const cz = (gz + 0.5) * this.cellSize;

    // Deterministic random per cell via noise.
    const r = globalNoise.noise2D(gx * 0.37 + this.seed, gz * 0.53 + this.seed * 0.7);
    if (r < 0.2) return null; // 20% chance of empty cell (breathing room).

    const biome = this.biomeSys.sampleBiome(cx, cz);

    // Choose a POI type appropriate for this biome.
    const type = this.choosePoiType(biome, r);
    if (!type) return null;

    // Jitter position within the cell.
    const jx = globalNoise.noise2D(gx * 1.1 + this.seed, gz * 2.3) * this.cellSize * 0.3;
    const jz = globalNoise.noise2D(gx * 2.7, gz * 1.9 + this.seed) * this.cellSize * 0.3;
    const px = cx + jx;
    const pz = cz + jz;

    // Determine height from the biome height field.
    const heightNoise = globalNoise.noise2D(px * 0.001, pz * 0.001);
    let py = 10;
    if (type === "airport" || type === "carrier_fleet") {
      py = this.biomeSys.isWater(px, pz) ? 5 : 20;
    } else if (type === "volcano") {
      py = 200 + Math.abs(heightNoise) * 300;
    } else {
      py = 30 + heightNoise * 80;
    }

    return {
      type,
      position: new THREE.Vector3(px, py, pz),
      radius: type === "airport" ? 600 : 120,
      name: this.generatePoiName(type, gx, gz),
      biome,
      discovered: false
    };
  }

  private choosePoiType(biome: BiomeId, r: number): PoiType | null {
    const def = this.biomeSys.getDef(biome);
    if (def.canHaveAirport && r > 0.7) return "airport";
    const candidates = def.poiTypes;
    if (candidates.length === 0) return null;
    // Pick deterministically from the candidates.
    const idx = Math.abs(Math.floor(r * 100)) % candidates.length;
    return candidates[idx] as PoiType;
  }

  private generatePoiName(type: PoiType, gx: number, gz: number): string {
    // Deterministic name generation from cell coordinates.
    const prefixes: Record<string, string[]> = {
      airport: ["Skyline", "Eagle's Nest", "Horizon", "Crosswind", "Blue Ridge"],
      carrier_fleet: ["USS Liberty", "USS Vanguard", "USS Tempest", "USS Starboard"],
      volcano: ["Mount Ember", "Cinder Peak", "Firethroat", "Ashfall Crater"],
      canyon_arch: ["Rainbow Arch", "Wind Bridge", "Skygate", "Eagle's Arch"],
      ruins: ["Lost Temple", "Ancient Spire", "Forgotten Keep", "Stone Circle"],
      lighthouse: ["Stormwatch Light", "Seaward Beacon", "Coastal Eye", "Star Point"],
      research_station: ["Polar Base Alpha", "Frostbite Station", "Ice Lab", "Aurora Post"],
      ski_lodge: ["Summit Lodge", "Alpine Retreat", "Powder Haven", "Crystal Cabin"],
      oasis: ["Mirage Spring", "Palm Haven", "Desert Pearl", "Golden Oasis"],
      shipwreck: ["The Rusty Baron", "Sunken Pride", "Coral Grave", "Brine Wreck"],
      glacier: ["Crystal Glacier", "Frozen River", "Blue Ice Field", "Frost Tongue"],
      mesa: ["Flatiron Mesa", "Tabletop Rise", "Red Plateau", "Iron Mesa"],
      watering_hole: ["Savanna Spring", "Dust Bowl Pool", "Golden Drink", "Twilight Water"],
      baobab_grove: ["Ancient Grove", "Elephant Trees", "Root Circle", "Sunset Baobabs"],
      safari_camp: ["Safari Outpost", "Bush Camp", "Ranger Station", "Savanna Base"],
      ice_cave: ["Frozen Hollow", "Crystal Cavern", "Ice Labyrinth", "Frost Depths"],
      aurora_point: ["Aurora Summit", "Northern Light Point", "Polar Crown", "Skyfire Peak"],
      ancient_bridge: ["Stone Span", "Ruin Bridge", "Lost Crossing", "Elder Arch"],
      atoll: ["Blue Lagoon", "Ring Island", "Coral Atoll", "Emerald Ring"],
      mountain_pass: ["Eagle Pass", "Wind Gap", "Summit Saddle", "Cloud Pass"]
    };
    const names = prefixes[type] ?? ["Unknown"];
    const idx = Math.abs(gx * 7 + gz * 13) % names.length;
    return names[idx];
  }

  /** Get all known POIs. */
  getAll(): PoiDef[] {
    return Array.from(this.pois.values());
  }

  /** Find POIs within a radius of a position. */
  near(position: THREE.Vector3, radius: number): PoiDef[] {
    return this.getAll().filter(
      p => p.position.distanceTo(position) < radius + p.radius
    );
  }

  /** Mark a POI as discovered. */
  discover(poi: PoiDef): void {
    poi.discovered = true;
  }
}
