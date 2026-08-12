import { RegionalCharacterField } from "./character/RegionalCharacterField";
import { SurfaceWaterObservationField } from "./hydrology/SurfaceWaterObservationField";
import { WaterStateField } from "./hydrology/WaterStateField";
import { BathymetryField } from "./ocean/BathymetryField";
import { OceanAppearanceField } from "./ocean/OceanAppearanceField";
import { OceanPhysicsField } from "./ocean/OceanPhysicsField";
import { OceanState } from "./ocean/OceanState";
import { AtmosphericFlowField } from "./weather/AtmosphericFlowField";
import { CloudObservationField } from "./weather/CloudObservationField";
import { CloudStateField } from "./weather/CloudStateField";
import { WeatherObservationField } from "./weather/WeatherObservationField";

/** One authority graph shared by render, streaming, weather and physics. */
export class PlanetaryState {
  readonly water = new WaterStateField();
  readonly surfaceWaterObservations = new SurfaceWaterObservationField();
  readonly bathymetry = new BathymetryField();
  readonly oceanAppearance = new OceanAppearanceField();
  readonly oceanPhysics = new OceanPhysicsField();
  readonly ocean = new OceanState(this.bathymetry, this.oceanAppearance, this.oceanPhysics);
  readonly regionalCharacter = new RegionalCharacterField();
  readonly weatherObservations = new WeatherObservationField();
  readonly cloudObservations = new CloudObservationField();
  readonly cloudState = new CloudStateField();
  readonly atmosphericFlow = new AtmosphericFlowField();

  constructor() {
    this.water.setSampler("jrc-gsw", (latitude, longitude) =>
      this.surfaceWaterObservations.sampleAt(latitude, longitude)
    );
  }
}

let sharedPlanetaryState: PlanetaryState | undefined;

export function getPlanetaryState(): PlanetaryState {
  sharedPlanetaryState ??= new PlanetaryState();
  return sharedPlanetaryState;
}
