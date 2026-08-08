import * as THREE from "three";

// ── Runway definition ───────────────────────────────────────────────────────
export interface RunwayDef {
  name: string;
  /** Offset from airport origin (metres). */
  x: number;
  z: number;
  width: number;
  length: number;
  /** Rotation in radians (0 = north-south). */
  rotation: number;
}

/**
 * Default runway layout shared by build (RunwaySystem) and collision
 * (LandingSystem) — no more duplicated literals.
 */
export const DEFAULT_RUNWAYS: RunwayDef[] = [
  { name: "RWY 09/27", x: 0, z: 0, width: 96, length: 2600, rotation: 0 },
  { name: "LEFT PARALLEL", x: -430, z: 160, width: 70, length: 1850, rotation: 0 },
  { name: "RIGHT PARALLEL", x: 430, z: -120, width: 70, length: 1850, rotation: 0 },
  { name: "AIR FORCE", x: 780, z: -160, width: 80, length: 1650, rotation: Math.PI * 0.5 }
];

/**
 * Represents one airport placed at an arbitrary world position. Stores the
 * origin and provides runway collision rectangles, gate positions, and
 * parking-stand positions relative to that origin, so all the airport systems
 * work identically regardless of where the airport is in the world.
 */
export class AirportInstance {
  /** Unique identifier (e.g. "airport_2_-1"). */
  readonly id: string;
  /** World-space origin of this airport. */
  readonly origin: THREE.Vector3;
  /** Runway definitions (offsets from origin). */
  readonly runways: RunwayDef[];
  /** Gate positions (world-space, offset from origin). */
  readonly gates: THREE.Vector3[];
  /** Parking stand position (world-space). */
  readonly parkingStand: THREE.Vector3;
  /** Helipad position (world-space). */
  readonly helipadPosition: THREE.Vector3;
  /** Player start on the main runway threshold (world-space). */
  readonly playerStart: THREE.Vector3;
  /** Approach arrow position (world-space). */
  readonly approachArrow: THREE.Vector3;
  /** Tanker orbit position (world-space). */
  readonly tankerPosition: THREE.Vector3;

  constructor(id: string, origin: THREE.Vector3, runways: RunwayDef[] = DEFAULT_RUNWAYS) {
    this.id = id;
    this.origin = origin.clone();
    this.runways = runways;

    // Derive dependent positions from the main runway.
    const main = runways[0];
    this.playerStart = new THREE.Vector3(
      origin.x + main.x,
      origin.y + 8,
      origin.z + main.z + main.length / 2 - 160
    );

    // Gate positions: 6 gates along the east side of the terminal.
    this.gates = [];
    for (let i = 0; i < 6; i++) {
      this.gates.push(
        new THREE.Vector3(
          origin.x + (-1170 + i * 130),
          origin.y + 8,
          origin.z + 1090
        )
      );
    }

    // Parking stand, helipad, approach arrow, tanker — all offset from origin.
    this.parkingStand = new THREE.Vector3(origin.x - 760, origin.y + 8, origin.z + 1120);
    this.helipadPosition = new THREE.Vector3(origin.x - 1050, origin.y + 4, origin.z + 360);
    this.approachArrow = new THREE.Vector3(
      origin.x + main.x,
      origin.y + 28,
      origin.z + main.z + main.length / 2 + 220
    );
    this.tankerPosition = new THREE.Vector3(origin.x + 1180, origin.y + 310, origin.z - 920);
  }

  /**
   * Get collision rectangles for all runways (world-space). Used by
   * LandingSystem to detect if the player is on a runway.
   */
  getRunwayRects(): RunwayRect[] {
    return this.runways.map(rw => ({
      x: this.origin.x + rw.x,
      z: this.origin.z + rw.z,
      width: rw.width + 80,
      length: rw.length + 180,
      rotation: rw.rotation
    }));
  }

  /** Distance from a world position to the main runway centre. */
  distanceToMain(position: THREE.Vector3): number {
    const main = this.runways[0];
    const cx = this.origin.x + main.x;
    const cz = this.origin.z + main.z;
    return Math.sqrt((position.x - cx) ** 2 + (position.z - cz) ** 2);
  }

  /** Nearest gate to a world position. */
  nearestGate(position: THREE.Vector3): { index: number; position: THREE.Vector3; distance: number } {
    let best = { index: 0, position: this.gates[0], distance: Infinity };
    for (let i = 0; i < this.gates.length; i++) {
      const d = position.distanceTo(this.gates[i]);
      if (d < best.distance) {
        best = { index: i, position: this.gates[i], distance: d };
      }
    }
    return best;
  }
}

/** Axis-aligned (or rotated) runway collision rectangle. */
export interface RunwayRect {
  x: number;
  z: number;
  width: number;
  length: number;
  rotation: number;
}
