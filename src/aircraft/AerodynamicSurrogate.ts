import type * as THREE from "three";
import type { AeroEnvironmentSample } from "./AeroEnvironmentSample";
import type { AirframeModel } from "./AeroModel";
import type { ControlDeflection } from "./Aerodynamics";

export interface AerodynamicSurrogateInput {
  bodyAirVelocity: THREE.Vector3;
  bodyAngularVelocity: THREE.Vector3;
  mach: number;
  environment: AeroEnvironmentSample;
  airframe: AirframeModel;
  controls: ControlDeflection;
}

export interface AerodynamicSurrogateOutput {
  forceBodyNewtons: THREE.Vector3;
  torqueBodyNewtonMeters: THREE.Vector3;
  alphaRadians: number;
  betaRadians: number;
  stalled: boolean;
  confidence: number;
}

/**
 * Optional model-data boundary. No surrogate ships until validated CFD or
 * flight-test tables exist; FlightDynamics therefore retains analytic aero.
 */
export interface AerodynamicSurrogate {
  readonly id: string;
  readonly dataProvenance: string;
  readonly validatedEnvelope: string;
  evaluate(input: AerodynamicSurrogateInput): AerodynamicSurrogateOutput | null;
}
