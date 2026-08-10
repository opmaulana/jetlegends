import * as THREE from "three";
import type { AirframeModel } from "./AeroModel";

/**
 * Aerodynamic coefficients as functions of flow state.
 *
 * Everything here is a pure function of angle of attack, sideslip, the
 * non-dimensional body rates and the control deflections. Keeping it separate
 * from the integrator means the aerodynamics can be reasoned about — and
 * unit-tested — without running a whole flight.
 */

/** Control-surface deflections, each -1..1 of full travel. */
export interface ControlDeflection {
  elevator: number;
  aileron: number;
  rudder: number;
  /** 0..1 speedbrake extension. */
  airbrake: number;
  /** 0..1 high-lift devices. */
  flaps: number;
  gearDown: boolean;
}

export interface AeroCoefficients {
  /** Lift, drag and side force, all in the wind axes. */
  cl: number;
  cd: number;
  cy: number;
  /** Roll, pitch and yaw moment coefficients, in body axes. */
  croll: number;
  cpitch: number;
  cyaw: number;
  /** True once the wing is past its stall angle. */
  stalled: boolean;
}

/**
 * Lift coefficient across the whole alpha range, including past the stall.
 *
 * Below the stall this is the familiar straight line. Past it, the flow
 * separates and the wing stops being a wing: lift collapses toward the value a
 * flat plate would give at the same angle, `2·sin α·cos α`. Modelling the
 * post-stall branch rather than clamping is what makes a departure recoverable
 * by unloading — push the nose down, alpha falls back below the break, and the
 * lift curve reattaches on its own.
 */
export function liftCoefficient(alpha: number, airframe: AirframeModel, flaps: number): number {
  const stall = airframe.stallAlpha;
  // ── Vortex lift ──────────────────────────────────────────────────────────
  // The non-linear term of the Polhamus leading-edge-suction analogy. On a
  // swept, sharp-edged fighter planform the flow rolls up into stable vortices
  // whose cores sit over the upper surface, and the lift they add grows as
  // sin²α — negligible in cruise, substantial by the time the aircraft is
  // manoeuvring hard, and the reason such a wing keeps working at angles where a
  // straight one has stopped.
  //
  // Bounded, because `sin²α·cosα` peaks near 55° and falls away on its own: it
  // cannot run away, and past the stall the flat-plate branch takes over
  // entirely rather than this being added to it for ever.
  const vortex = airframe.vortexLift
    * Math.sin(alpha) * Math.abs(Math.sin(alpha)) * Math.cos(alpha);
  const attached = airframe.cl0 + airframe.clAlpha * alpha + vortex + 1.05 * flaps;
  const magnitude = Math.abs(alpha);

  if (magnitude <= stall) return attached;

  // Blend to the flat-plate branch over ~12 degrees past the break, so the
  // stall is a departure rather than a step change.
  const blend = THREE.MathUtils.smoothstep(magnitude, stall, stall + 0.21);
  const plate = 2 * Math.sin(alpha) * Math.cos(alpha);
  const peak = airframe.cl0
    + airframe.clAlpha * stall
    + airframe.vortexLift * Math.sin(stall) * Math.abs(Math.sin(stall)) * Math.cos(stall)
    + 1.05 * flaps;
  const held = Math.sign(alpha) * peak;
  return THREE.MathUtils.lerp(held, plate, blend);
}

/**
 * Drag: parasite, induced, wave and configuration.
 *
 * Induced drag rises with the square of lift and falls with aspect ratio —
 * this is the term that makes a hard turn bleed speed, and the reason a long
 * thin wing glides where a delta does not.
 */
export function dragCoefficient(
  cl: number,
  alpha: number,
  mach: number,
  airframe: AirframeModel,
  controls: ControlDeflection
): number {
  const parasite = airframe.cd0
    + (controls.gearDown ? 0.021 : 0)
    + controls.airbrake * 0.085
    + controls.flaps * 0.055;

  const induced = (cl * cl) / (Math.PI * airframe.aspectRatio * airframe.oswald);

  // ── Transonic wave drag ─────────────────────────────────────────────────
  // The rise is sharp just past the critical Mach number and then eases off
  // supersonically: the classic drag "hump" that makes the first push through
  // Mach 1 the expensive part.
  //
  // The peak used to reach roughly four times the subsonic drag and decay only
  // weakly, which put the low-altitude thrust/drag equilibrium *exactly* at
  // Mach 1 — the aircraft could sit at 0.99 with the burner lit and never get
  // through. That is wrong for an area-ruled supersonic fighter twice over:
  // the hump is too tall, and past its peak a shaped supersonic airframe
  // recovers far more than this allowed. Lower peak, stronger post-peak
  // relief, so the barrier is a real obstacle that costs energy to cross
  // rather than a wall, and Mach 2 is reachable with height to work in.
  const over = mach - airframe.machCritical;
  const peak = over <= 0 ? 0 : 0.020 + 0.055 * Math.min(1, over / 0.18);
  const supersonicRelief = 1 - 0.45 * THREE.MathUtils.smoothstep(mach, 1.2, 2.0);
  const wave = peak * supersonicRelief;

  // Separated flow past the stall is enormously draggy.
  const separation = Math.max(0, Math.abs(alpha) - airframe.stallAlpha) * 1.35;

  return parasite + induced + wave * airframe.waveDragScale + separation;
}

/**
 * The full coefficient set for the current flow state.
 *
 * `p`, `q` and `r` are the body roll, pitch and yaw rates already
 * non-dimensionalised by `span/2V` (roll, yaw) or `chord/2V` (pitch). Damping
 * terms use them directly, and they are what make the airframe resist its own
 * rotation instead of spinning freely once disturbed.
 */
export function aeroCoefficients(
  alpha: number,
  beta: number,
  p: number,
  q: number,
  r: number,
  mach: number,
  airframe: AirframeModel,
  controls: ControlDeflection
): AeroCoefficients {
  const cl = liftCoefficient(alpha, airframe, controls.flaps);
  const cd = dragCoefficient(cl, alpha, mach, airframe, controls);
  const cy = airframe.cyBeta * beta;

  // How separated the flow is, for the static-stability shift below. Control
  // authority is *not* faded here any more: it is faded per surface group in
  // `ControlAllocator.surfaceEffectiveness`, because the flaperons, the
  // stabilators and the canted rudders sit in completely different flow and lose
  // their effectiveness at completely different rates. One shared number forced
  // them to fade together, which is precisely what made high-alpha yaw control
  // vanish at the same moment as roll control instead of outlasting it.
  //
  // The deflections arriving here have already been scaled by that per-surface
  // effectiveness. Applying a fade again would count it twice.
  const separation = THREE.MathUtils.smoothstep(
    Math.abs(alpha),
    airframe.stallAlpha,
    airframe.stallAlpha + 0.18
  );

  // Static pitch stability is not one number across the alpha range. Below the
  // stall it is whatever the centre-of-gravity position makes it — negative and
  // restoring on a conventional airframe, positive and divergent on a
  // relaxed-stability fighter. Once the flow separates, the centre of pressure
  // walks aft toward the flat-plate half-chord and the term turns stabilising on
  // any airframe, which is what gives a Cobra an aerodynamic reason to stop
  // pitching instead of tumbling onto its back.
  const cmAlpha = THREE.MathUtils.lerp(
    airframe.cmAlpha,
    airframe.cmAlphaSeparated,
    separation
  );

  const cpitch = cmAlpha * alpha
    + airframe.cmQ * q
    + airframe.cmElevator * controls.elevator;

  // ── Autorotation ─────────────────────────────────────────────────────────
  // Past the stall the down-going wing is the *more* separated one, so it makes
  // less lift and more drag than the up-going one. Roll rate then reinforces
  // itself and yaws the aircraft the way it is rolling. That pair of couplings
  // is the entire mechanism of a spin, and it is the reason there is no spin
  // button anywhere in this codebase: the aircraft either is in a state where
  // autorotation is available or it is not, and the controls only decide what
  // disturbance it gets.
  //
  // Saturating in roll rate rather than linear, because the real moment peaks
  // and falls away while `clP`'s honest damping keeps growing with p̂. Where the
  // two cross is the steady spin rate — found by the airframe, not written down.
  const autorotation = Math.tanh(p * 6) * separation;

  const croll = airframe.clBeta * beta
    + airframe.clP * p
    + airframe.clPAuto * autorotation
    + airframe.clR * r
    + airframe.clAileron * controls.aileron;

  const cyaw = airframe.cnBeta * beta
    + airframe.cnR * r
    + airframe.cnPAuto * autorotation
    + airframe.cnRudder * controls.rudder
    + airframe.cnAileron * controls.aileron;

  return {
    cl,
    cd,
    cy,
    croll,
    cpitch,
    cyaw,
    stalled: Math.abs(alpha) > airframe.stallAlpha
  };
}

/**
 * Thrust available now, in newtons.
 *
 * Jet thrust falls with air density, so a climb costs progressively more of it
 * — the reason a service ceiling exists at all rather than the aircraft simply
 * climbing until it runs out of fuel.
 */
export function availableThrust(
  airframe: AirframeModel,
  throttle: number,
  afterburner: number,
  densityRatio: number,
  mach = 0
): number {
  const lapse = Math.pow(
    THREE.MathUtils.clamp(densityRatio, 0, 1),
    airframe.thrustLapseExponent
  );
  const reheat = 1 + (airframe.afterburnerRatio - 1) * afterburner;
  const ramRecovery = 1 + airframe.ramThrustGain
    * THREE.MathUtils.smoothstep(mach, 0.45, 1.8);
  return airframe.dryThrust
    * lapse
    * ramRecovery
    * THREE.MathUtils.clamp(throttle, 0, 1)
    * reheat;
}
