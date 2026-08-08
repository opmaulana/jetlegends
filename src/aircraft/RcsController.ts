import * as THREE from "three";
import type { FlightInput } from "./FlightDynamics";

/**
 * Reaction Control System (RCS) Controller
 *
 * Provides reaction thruster torque for attitude control (pitch, roll, yaw)
 * when aerodynamic control surfaces lose authority due to low dynamic pressure
 * in the upper atmosphere or space vacuum.
 */
export class RcsController {
  /** Peak RCS angular acceleration in rad/s² */
  pitchTorque = 1.8;
  rollTorque = 2.4;
  yawTorque = 1.4;

  /** Dynamic pressure threshold (Pa) below which RCS becomes fully active */
  readonly dynamicPressureThreshold = 50;

  /**
   * Apply RCS attitude thrusters when dynamic pressure is low.
   * Returns RCS blend factor (0 = full aerodynamic control, 1 = full RCS vacuum control).
   */
  applyRCS(
    angularVelocity: THREE.Vector3,
    input: FlightInput,
    dynamicPressure: number,
    dt: number
  ): number {
    // Calculate RCS blend factor (0 to 1) based on dynamic pressure q
    const rcsBlend = 1.0 - THREE.MathUtils.clamp(dynamicPressure / this.dynamicPressureThreshold, 0, 1);

    if (rcsBlend <= 0.001) return 0;

    // Direct pitch/roll/yaw commands drive RCS torque
    const targetPitchRate = input.pitch * this.pitchTorque * rcsBlend;
    const targetRollRate = input.roll * this.rollTorque * rcsBlend;
    const targetYawRate = input.yaw * this.yawTorque * rcsBlend;

    // Damp angular velocity toward commanded RCS rate
    const damping = 3.5 * dt * rcsBlend;
    angularVelocity.x = THREE.MathUtils.lerp(angularVelocity.x, targetPitchRate, damping);
    angularVelocity.z = THREE.MathUtils.lerp(angularVelocity.z, targetRollRate, damping);
    angularVelocity.y = THREE.MathUtils.lerp(angularVelocity.y, targetYawRate, damping);

    return rcsBlend;
  }
}
