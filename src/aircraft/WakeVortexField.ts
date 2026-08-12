import * as THREE from "three";

export interface WakeEmitterSample {
  id: string;
  position: THREE.Vector3;
  spanMeters: number;
  massKilograms: number;
  airspeedMetersPerSecond: number;
  densityKilogramsPerCubicMeter: number;
  loadFactor: number;
  wind: THREE.Vector3;
  turbulence: number;
  shearPerSecond?: number;
}

export interface WakeVortexSegment {
  emitterId: string;
  left: THREE.Vector3;
  right: THREE.Vector3;
  circulationSquareMetersPerSecond: number;
  coreRadiusMeters: number;
  ageSeconds: number;
  strength: number;
}

export interface WakeEncounter {
  verticalVelocityMetersPerSecond: number;
  rollRateRadiansPerSecond: number;
  strength: number;
}

/** Bounded aerodynamic wake authority, independent of smoke/contrail visuals. */
export class WakeVortexField {
  private readonly segments: WakeVortexSegment[] = [];
  private readonly rightAxis = new THREE.Vector3();
  private readonly accumulators = new Map<string, number>();

  constructor(
    readonly maximumSegments = 96,
    readonly emissionIntervalSeconds = 0.18
  ) {}

  emit(sample: WakeEmitterSample, orientation: THREE.Quaternion, dt: number): void {
    if (sample.airspeedMetersPerSecond < 18 || sample.loadFactor < 0.1) return;
    const accumulator = (this.accumulators.get(sample.id) ?? 0) + Math.max(0, dt);
    if (accumulator < this.emissionIntervalSeconds) {
      this.accumulators.set(sample.id, accumulator);
      return;
    }
    this.accumulators.set(sample.id, accumulator % this.emissionIntervalSeconds);
    const liftNewtons = sample.massKilograms * 9.80665 * Math.abs(sample.loadFactor);
    const circulation =
      liftNewtons /
      Math.max(
        1,
        sample.densityKilogramsPerCubicMeter * sample.airspeedMetersPerSecond * sample.spanMeters
      );
    this.rightAxis
      .set(-1, 0, 0)
      .applyQuaternion(orientation)
      .multiplyScalar(sample.spanMeters * 0.43);
    const segment: WakeVortexSegment = {
      emitterId: sample.id,
      left: sample.position.clone().sub(this.rightAxis),
      right: sample.position.clone().add(this.rightAxis),
      circulationSquareMetersPerSecond: circulation,
      coreRadiusMeters: Math.max(0.5, sample.spanMeters * 0.045),
      ageSeconds: 0,
      strength: 1
    };
    this.segments.push(segment);
    if (this.segments.length > this.maximumSegments)
      this.segments.splice(0, this.segments.length - this.maximumSegments);
  }

  update(
    dt: number,
    wind: THREE.Vector3,
    turbulence: number,
    shearPerSecond = 0,
    activeLimit = this.maximumSegments
  ): void {
    const step = Math.max(0, Math.min(0.1, dt));
    for (let index = this.segments.length - 1; index >= 0; index -= 1) {
      const segment = this.segments[index];
      segment.ageSeconds += step;
      const sinkRate = Math.max(
        0.15,
        Math.min(
          3.5,
          segment.circulationSquareMetersPerSecond / (Math.PI * segment.coreRadiusMeters * 18)
        )
      );
      const shear = Math.max(-0.5, Math.min(0.5, shearPerSecond)) * step;
      segment.left.addScaledVector(wind, step).y -= sinkRate * step;
      segment.right.addScaledVector(wind, step).y -= sinkRate * step;
      segment.left.x -= shear * segment.coreRadiusMeters;
      segment.right.x += shear * segment.coreRadiusMeters;
      segment.coreRadiusMeters += step * (0.15 + turbulence * 1.2);
      const decayRate = 0.025 + turbulence * 0.42 + Math.abs(shearPerSecond) * 0.18;
      segment.strength *= Math.exp(-decayRate * step);
      if (segment.strength < 0.025 || segment.ageSeconds > 180) this.segments.splice(index, 1);
    }
    const limit = Math.max(0, Math.min(this.maximumSegments, Math.floor(activeLimit)));
    if (this.segments.length > limit) this.segments.splice(0, this.segments.length - limit);
  }

  sampleEncounter(
    position: THREE.Vector3,
    spanMeters: number,
    excludedEmitterId?: string
  ): WakeEncounter {
    let verticalVelocity = 0;
    let rollRate = 0;
    let strength = 0;
    for (const segment of this.segments) {
      if (segment.emitterId === excludedEmitterId) continue;
      for (const [centre, direction] of [
        [segment.left, -1],
        [segment.right, 1]
      ] as const) {
        const distance = Math.max(segment.coreRadiusMeters, position.distanceTo(centre));
        if (distance > Math.max(120, spanMeters * 6)) continue;
        const induced =
          (segment.circulationSquareMetersPerSecond / (Math.PI * 2 * distance)) * segment.strength;
        verticalVelocity += induced * direction;
        rollRate += (induced / Math.max(1, spanMeters)) * direction;
        strength = Math.max(strength, segment.strength * Math.exp(-distance / 80));
      }
    }
    return {
      verticalVelocityMetersPerSecond: verticalVelocity,
      rollRateRadiansPerSecond: rollRate,
      strength
    };
  }

  get activeCount(): number {
    return this.segments.length;
  }

  reset(): void {
    this.segments.length = 0;
    this.accumulators.clear();
  }
}
