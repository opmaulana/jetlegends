/**
 * US Standard Atmosphere Model (0 km to 500 km)
 *
 * Provides realistic continuous atmospheric density, pressure, temperature,
 * speed of sound, Mach number, and atmospheric layer classification.
 */

export interface AtmosphericState {
  /** Air density in kg/m³ (sea level ~1.225 kg/m³) */
  density: number;
  /** Air pressure in Pascals (sea level ~101325 Pa) */
  pressure: number;
  /** Air temperature in Kelvin (sea level ~288.15 K) */
  temperature: number;
  /** Speed of sound in m/s (sea level ~340.3 m/s) */
  speedOfSound: number;
  /** Atmospheric regime classification label */
  regime: "TROPOSPHERE" | "STRATOSPHERE" | "MESOSPHERE" | "THERMOSPHERE" | "ORBITAL SPACE";
}

const R_SPECIFIC = 287.05; // Specific gas constant for air J/(kg·K)
const GAMMA_AIR = 1.4; // Ratio of specific heats for air

/** Get physical atmospheric properties at altitude MSL in metres */
export function getAtmosphericState(altitudeMSL: number): AtmosphericState {
  const alt = Math.max(0, altitudeMSL);

  let temp: number;
  let pressure: number;

  if (alt <= 11000) {
    // Troposphere
    temp = 288.15 - 0.0065 * alt;
    pressure = 101325.0 * Math.pow(temp / 288.15, 5.25588);
  } else if (alt <= 20000) {
    // Tropopause / Lower Stratosphere
    temp = 216.65;
    pressure = 22632.0 * Math.exp(-0.00015769 * (alt - 11000));
  } else if (alt <= 32000) {
    // Mid Stratosphere
    temp = 216.65 + 0.001 * (alt - 20000);
    pressure = 5474.89 * Math.pow(temp / 216.65, -34.16319);
  } else if (alt <= 47000) {
    // Upper Stratosphere
    temp = 228.65 + 0.0028 * (alt - 32000);
    pressure = 868.02 * Math.pow(temp / 228.65, -12.2011);
  } else if (alt <= 51000) {
    // Stratopause
    temp = 270.65;
    pressure = 110.91 * Math.exp(-0.0001262 * (alt - 47000));
  } else if (alt <= 71000) {
    // Mesosphere 1
    temp = 270.65 - 0.0028 * (alt - 51000);
    pressure = 66.94 * Math.pow(temp / 270.65, 12.2011);
  } else if (alt <= 86000) {
    // Mesosphere 2
    temp = 214.65 - 0.002 * (alt - 71000);
    pressure = 3.96 * Math.pow(temp / 214.65, 17.0816);
  } else {
    // Thermosphere / Exosphere (>86 km) - smooth exponential tail
    temp = 186.87 + Math.min(300, (alt - 86000) * 0.001);
    pressure = 0.3734 * Math.exp(-(alt - 86000) / 7500);
  }

  // Density = P / (R * T)
  const density = Math.max(1e-12, pressure / (R_SPECIFIC * temp));
  const speedOfSound = Math.sqrt(GAMMA_AIR * R_SPECIFIC * temp);

  let regime: AtmosphericState["regime"];
  if (alt < 11000) regime = "TROPOSPHERE";
  else if (alt < 50000) regime = "STRATOSPHERE";
  else if (alt < 85000) regime = "MESOSPHERE";
  else if (alt < 120000) regime = "THERMOSPHERE";
  else regime = "ORBITAL SPACE";

  return {
    density,
    pressure,
    temperature: temp,
    speedOfSound,
    regime
  };
}

/** Calculate Mach number given airspeed and altitude MSL */
export function getMachNumber(airspeedMS: number, altitudeMSL: number): number {
  const state = getAtmosphericState(altitudeMSL);
  return airspeedMS / state.speedOfSound;
}
