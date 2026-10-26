/**
 * Night-ladder weights to light-field intensities. The curves are carried
 * over from the billboard renderer this replaces, so the city reads the same;
 * only emissive output now fades in with darkness instead of drawing glowing
 * dots at noon.
 */
import type { NightLightingState } from "../night";

function clampUnit(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function smoothstep(edge0: number, edge1: number, value: number): number {
  const t = clampUnit((value - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/** Emissive lights are invisible in daylight and reach full output by dusk. */
export function darknessGate(nightFactor: number): number {
  return smoothstep(0.08, 0.4, nightFactor);
}

export function lampIntensity(
  state: Pick<NightLightingState, "nightFactor" | "streetLampWeight">
): number {
  return darknessGate(state.nightFactor) * clampUnit(state.streetLampWeight) * 1.6;
}

export function headlightIntensity(nightFactor: number, trafficWeight: number): number {
  return (
    darknessGate(nightFactor) *
    (nightFactor > 0.2 ? 0.9 : 0.22) *
    (0.28 + 0.72 * clampUnit(trafficWeight)) *
    1.4
  );
}

export function taillightIntensity(nightFactor: number, trafficWeight: number): number {
  return (
    darknessGate(nightFactor) *
    (nightFactor > 0.2 ? 0.82 : 0.12) *
    (0.24 + 0.76 * clampUnit(trafficWeight)) *
    1.2
  );
}

/** Light extinction per metre: clear air keeps lights crisp to the horizon, haze swallows them. */
export function lightExtinction(atmosphericScatter: number): number {
  return 0.000015 + clampUnit(atmosphericScatter) * 0.00012;
}
