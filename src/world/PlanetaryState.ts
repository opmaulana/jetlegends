import { RegionalCharacterField } from "./character/RegionalCharacterField";
import { SurfaceWaterObservationField } from "./hydrology/SurfaceWaterObservationField";
import { HydroLakeField } from "./hydrology/HydroLakeField";
import { SemanticWaterField } from "./hydrology/SemanticWaterField";
import { WaterStateField } from "./hydrology/WaterStateField";
import { BathymetryField } from "./ocean/BathymetryField";
import { OceanAppearanceField } from "./ocean/OceanAppearanceField";
import { OceanPhysicsField } from "./ocean/OceanPhysicsField";
import { OceanState } from "./ocean/OceanState";
import { OceanMaskField } from "./ocean/OceanMaskField";
import { AtmosphericFlowField } from "./weather/AtmosphericFlowField";
import { CloudObservationField } from "./weather/CloudObservationField";
import { CloudStateField } from "./weather/CloudStateField";
import { WeatherObservationField } from "./weather/WeatherObservationField";
import { LiveEnvironmentManifestProvider } from "./live/LiveEnvironmentManifest";

/** One authority graph shared by render, streaming, weather and physics. */
export class PlanetaryState {
  readonly liveEnvironment = new LiveEnvironmentManifestProvider();
  readonly water = new WaterStateField();
  readonly surfaceWaterObservations = new SurfaceWaterObservationField();
  readonly hydroLakes = new HydroLakeField();
  readonly semanticWater = new SemanticWaterField();
  readonly bathymetry = new BathymetryField();
  readonly oceanAppearance = new OceanAppearanceField();
  readonly oceanPhysics = new OceanPhysicsField();
  readonly ocean = new OceanState(this.bathymetry, this.oceanAppearance, this.oceanPhysics);
  readonly oceanMask = new OceanMaskField();
  readonly regionalCharacter = new RegionalCharacterField();
  readonly weatherObservations = new WeatherObservationField();
  readonly cloudObservations = new CloudObservationField();
  readonly cloudState = new CloudStateField();
  readonly atmosphericFlow = new AtmosphericFlowField();

  constructor() {
    this.water.setSampler("jrc-gsw", (latitude, longitude) =>
      this.surfaceWaterObservations.sampleAt(latitude, longitude)
    );
    this.water.setSampler("semantic", (latitude, longitude) =>
      this.semanticWater.sampleAt(latitude, longitude)
    );
    this.water.setSampler("hydrolakes", (latitude, longitude) =>
      this.hydroLakes.sampleAt(latitude, longitude)
    );
    this.oceanMask.addSampler((latitude, longitude) => {
      const water = this.water.sampleAt(latitude, longitude);
      return water.wet && water.kind === "ocean"
        ? {
            coverage: 1,
            confidence: water.confidence,
            source:
              water.source === "cesium-mask"
                ? ("cesium-water-mask" as const)
                : ("overture-water" as const)
          }
        : null;
    });
  }
}

let sharedPlanetaryState: PlanetaryState | undefined;

export function getPlanetaryState(): PlanetaryState {
  sharedPlanetaryState ??= new PlanetaryState();
  return sharedPlanetaryState;
}
