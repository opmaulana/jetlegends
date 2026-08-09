import * as THREE from "three";
import type { AircraftSpec } from "./AircraftData";
import { hasAircraftTag } from "./AircraftData";
import { airframeFor } from "./AeroModel";

/**
 * Where an aircraft's engines are, and what their exhaust should look like.
 *
 * ## Why this is data rather than inference
 *
 * Finding nozzles automatically in an arbitrary glTF is not reliably possible.
 * The F-22 asset is a Sketchfab export whose nodes are called `Cube.055_27`;
 * there is nothing to match on, and the "aftmost cylindrical mesh" heuristics
 * that appear to work on one model pick the tailhook, the arrestor bay or a
 * panel line on the next. Guessing wrong is not a small error either — the
 * plume ends up on the aircraft's centreline, or inside the fuselage.
 *
 * So the positions are derived from the *airframe* the physics already agreed
 * on — wingspan, class, engine count — which every catalogue entry has, and any
 * aircraft that matters can override them outright. Defaults keep the whole
 * fifty-entry catalogue working; overrides keep the aircraft people actually
 * fly correct.
 *
 * Everything here is in body-frame metres: +X right, +Y up, +Z forward, so the
 * exhaust leaves along −Z.
 */
export interface EngineVisualConfig {
  /** How many independent exhausts to build. */
  count: number;
  /** Nozzle exit centres, body-frame metres. One per engine. */
  hardpoints: THREE.Vector3[];
  /** Nozzle exit radius, metres. */
  nozzleRadius: number;
  /** Visible plume length at full reheat, metres. */
  plumeLength: number;
  /** How far the plume spreads by its tail, as a multiple of the nozzle radius. */
  plumeSpread: number;
  /** Spacing between shock cells at full reheat, metres. */
  shockSpacing: number;
  /** 0..1 strength of the shock-cell modulation. */
  shockIntensity: number;
  /** 0..1 turbulent break-up downstream. */
  turbulence: number;
  /**
   * 0..1 soot tendency.
   *
   * A modern low-bypass turbofan running clean is very nearly invisible; the
   * F119 is famously smokeless. An older turbojet at part power is not. Making
   * every aircraft trail black smoke is the single fastest way to make an
   * exhaust effect look wrong, so this defaults low and is raised deliberately.
   */
  smokeTendency: number;
  /** 0..1 strength of the screen-space heat refraction. */
  heatIntensity: number;
  /** 0..1 how dramatic full reheat is. */
  afterburnerIntensity: number;
  /** Convergent-divergent nozzle whose petals visibly open under reheat. */
  variableNozzle: boolean;
  /**
   * Nozzle exit width ÷ height.
   *
   * 1 is a conventional axisymmetric nozzle. The F-22's F119 is a
   * two-dimensional thrust-vectoring design whose exit is a wide flat slot, so
   * a round plume drawn at it reads as a generic emitter bolted on behind the
   * aircraft rather than as that aircraft's engine.
   */
  nozzleAspect: number;
}

/**
 * Per-aircraft overrides.
 *
 * The F-22 numbers are measured from the loaded asset after it has been
 * normalised to the airframe's 13.6 m span and recentred on the simulation CG,
 * which is why they are expressed as fractions of span rather than absolutes.
 */
const OVERRIDES: Record<string, Partial<EngineVisualConfig> & { hardpointSpanFractions?: number[][] }> = {
  "f-22-raptor": {
    count: 2,
    // Two rectangular F119 nozzles either side of the tail boom.
    hardpointSpanFractions: [
      [-0.054, -0.019, -0.454],
      [0.054, -0.019, -0.454]
    ],
    nozzleRadius: 0.42,
    plumeLength: 11.5,
    plumeSpread: 2.6,
    shockSpacing: 1.15,
    shockIntensity: 0.85,
    turbulence: 0.9,
    // Two F119s with full-authority digital control: essentially smokeless.
    smokeTendency: 0.06,
    heatIntensity: 1,
    afterburnerIntensity: 1,
    variableNozzle: true,
    // The F119's rectangular vectoring exit, measured off the loaded asset.
    nozzleAspect: 1.9
  }
};

/** How many engines an aircraft of this class carries. */
function engineCountFor(spec: AircraftSpec): number {
  if (hasAircraftTag(spec, "helicopter")) return 1;
  if (hasAircraftTag(spec, "airliner") || hasAircraftTag(spec, "cargo") || hasAircraftTag(spec, "tanker")) {
    return spec.scale >= 1.6 ? 4 : 2;
  }
  if (hasAircraftTag(spec, "bomber")) return 4;
  return 2;
}

/**
 * Build the default engine layout for a catalogue entry.
 *
 * Fighter nozzles sit at the very back of the fuselage, close to the
 * centreline. Transport engines hang under the wing, spaced across the span.
 * Both are proportional to the airframe the physics flies, so a re-scaled or
 * newly added aircraft gets a sensible layout without being authored.
 */
export function engineVisualsFor(spec: AircraftSpec): EngineVisualConfig {
  const airframe = airframeFor(spec);
  const span = airframe.span;
  const override = OVERRIDES[spec.id];
  const count = override?.count ?? engineCountFor(spec);
  const wingMounted =
    hasAircraftTag(spec, "airliner")
    || hasAircraftTag(spec, "cargo")
    || hasAircraftTag(spec, "tanker")
    || hasAircraftTag(spec, "bomber");

  let hardpoints: THREE.Vector3[];
  if (override?.hardpointSpanFractions) {
    hardpoints = override.hardpointSpanFractions.map(
      ([x, y, z]) => new THREE.Vector3(x * span, y * span, z * span)
    );
  } else if (wingMounted) {
    // Spread pods across the half-span, hung below and ahead of the wing.
    hardpoints = [];
    const perSide = Math.max(1, Math.round(count / 2));
    for (let side = -1; side <= 1; side += 2) {
      for (let index = 0; index < perSide; index += 1) {
        const fraction = 0.22 + (index / Math.max(1, perSide)) * 0.28;
        hardpoints.push(new THREE.Vector3(side * span * fraction, -span * 0.045, -span * 0.05));
      }
    }
    hardpoints = hardpoints.slice(0, count);
  } else if (count === 1) {
    hardpoints = [new THREE.Vector3(0, -span * 0.015, -span * 0.44)];
  } else {
    const separation = span * 0.055;
    hardpoints = [];
    for (let index = 0; index < count; index += 1) {
      const offset = (index - (count - 1) / 2) * separation * 2;
      hardpoints.push(new THREE.Vector3(offset, -span * 0.018, -span * 0.45));
    }
  }

  const fighter = !wingMounted && !hasAircraftTag(spec, "helicopter");
  const base: EngineVisualConfig = {
    count,
    hardpoints,
    nozzleRadius: span * (wingMounted ? 0.055 : 0.031),
    plumeLength: span * (fighter ? 0.84 : 0.3),
    plumeSpread: fighter ? 2.6 : 2.1,
    shockSpacing: span * 0.085,
    shockIntensity: fighter ? 0.85 : 0.2,
    turbulence: 0.9,
    // Older airframes and high-bypass transports show more; modern fighters
    // barely any. Nothing sits at zero, so a hard throttle transient still
    // produces a puff.
    smokeTendency: hasAircraftTag(spec, "classic") ? 0.5 : wingMounted ? 0.25 : 0.12,
    heatIntensity: fighter ? 1 : 0.7,
    afterburnerIntensity: fighter ? 1 : 0.25,
    variableNozzle: fighter,
    // Round unless an aircraft is known to have a shaped exit.
    nozzleAspect: 1
  };

  return {
    ...base,
    ...override,
    count,
    hardpoints
  };
}
