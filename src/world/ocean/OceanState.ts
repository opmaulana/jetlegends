import { BathymetryField, type BathymetrySample } from "./BathymetryField";
import { OceanAppearanceField, type OceanAppearanceSample } from "./OceanAppearanceField";
import { OceanPhysicsField, type OceanPhysicsSample } from "./OceanPhysicsField";

export interface OceanStateSample {
  bathymetry: BathymetrySample;
  appearance: OceanAppearanceSample;
  physics: OceanPhysicsSample;
}

export class OceanState {
  constructor(
    readonly bathymetry = new BathymetryField(),
    readonly appearance = new OceanAppearanceField(),
    readonly physics = new OceanPhysicsField()
  ) {}

  sampleAt(
    latitude: number,
    longitude: number,
    unixTimeSeconds: number,
    fallbackWindSpeed = 6,
    fallbackWindDirection = 0
  ): OceanStateSample {
    const bathymetry = this.bathymetry.sampleAt(latitude, longitude);
    return {
      bathymetry,
      appearance: this.appearance.sampleAt(latitude, longitude, unixTimeSeconds),
      physics: this.physics.sampleAt(
        latitude,
        longitude,
        unixTimeSeconds,
        bathymetry,
        fallbackWindSpeed,
        fallbackWindDirection
      )
    };
  }
}
