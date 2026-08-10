import * as THREE from "three";
import type { AircraftSpec } from "../aircraft/AircraftData";
import { engineVisualsFor, type EngineVisualConfig } from "../aircraft/EngineVisuals";
import { ExhaustPlume, glowTexture } from "./ExhaustPlume";
import { sootEmission, wakeEmission } from "./SootEmission";
import {
  ExhaustSmokeParticleField,
  SMOKE_FIELD_CAPACITY
} from "./ExhaustSmokeParticleField";
import { HeatDistortion, type HeatSegment } from "./HeatDistortion";
import {
  apertureAspect,
  apertureRadius,
  resolveExhaustPort,
  type ExhaustPort,
  type ResolvedExhaustPort
} from "../aircraft/ExhaustPort";
import { exhaustPortsFor } from "../aircraft/exhaustPortCatalog";
import type { QualityPreset } from "../game/store";
import type { ECEFCoord } from "../world/GeoCoordinates";
import { approach } from "../utils/smoothing";

/**
 * The whole propulsion effect, assembled from its layers.
 *
 * ```
 *   nozzle  →  hot core  →  afterburner flame  →  shock cells
 *                       →  turbulent plume     →  heat haze
 *                       →  soot, once it belongs to the atmosphere
 * ```
 *
 * Nothing here decides how bright the effect should be on its own. Every layer
 * is driven from engine state the flight model already computes — spool,
 * throttle, Mach, air density — so the visuals and the thrust are always
 * describing the same engine. That is the difference between an effect that
 * *illustrates* the aircraft and one that is merely attached to it.
 *
 * The plumes ride in the aircraft's body frame, so a floating-origin rebase
 * carries them without anything being told. Soot does not: once emitted it is
 * part of the world, so it holds render-local positions of its own and is
 * rebased explicitly.
 */

/** Per-quality raymarch and effect budget. */
interface ExhaustQuality {
  steps: number;
  octaves: number;
  heat: boolean;
  smoke: boolean;
}

const QUALITY: Record<QualityPreset, ExhaustQuality> = {
  low: { steps: 8, octaves: 1, heat: false, smoke: false },
  medium: { steps: 13, octaves: 2, heat: false, smoke: true },
  high: { steps: 20, octaves: 2, heat: true, smoke: true },
  ultra: { steps: 28, octaves: 3, heat: true, smoke: true }
};

/** Runtime-tunable multipliers for the development panel. */
export interface ExhaustTuning {
  plumeLength: number;
  plumeWidth: number;
  coreIntensity: number;
  shockSpacing: number;
  shockIntensity: number;
  turbulence: number;
  heatDistortion: number;
  smokeAmount: number;
  glow: number;
}

export const DEFAULT_TUNING: ExhaustTuning = {
  plumeLength: 1,
  plumeWidth: 1,
  coreIntensity: 1,
  shockSpacing: 1,
  shockIntensity: 1,
  turbulence: 1,
  heatDistortion: 1,
  smokeAmount: 1,
  glow: 1
};

/** Everything the flight model has to say about the engines this frame. */
export interface ExhaustDrive {
  /** 0..1 commanded throttle, after engine spool. */
  throttle: number;
  /** 0..1 afterburner spool. */
  afterburner: number;
  mach: number;
  /** Local air density over sea level. */
  densityRatio: number;
  /** World velocity of the aircraft, m/s. */
  velocity: THREE.Vector3;
  /** World-space wind, m/s. */
  wind: THREE.Vector3;
  /** 0 at night, 1 in full sun. */
  daylight: number;
  /** True while the aircraft is wrecked — the engines are out. */
  shutdown: boolean;
  /**
   * Thrust-vectoring nozzle position, −1..1 of full travel.
   *
   * The *same* rate-limited mechanical state the physics integrates — see
   * `EffectorDynamics.nozzlePitch`. Deliberately not a separate visual
   * animation signal: a second one would drift out of step with the moment the
   * aircraft is actually feeling, which is the whole failure mode the exhaust
   * port rig exists to prevent.
   */
  nozzlePitch: number;
}

/** Beyond this the volume is a few pixels; the halo carries it instead. */
const PLUME_CUTOFF_METRES = 1_400;
/** Beyond this soot stops being emitted at all. */
const SMOKE_CUTOFF_METRES = 900;

export class ExhaustSystem {
  /** Rides in the aircraft's body frame; add to the aircraft group. */
  readonly group = new THREE.Group();
  /** World-space soot; add to the scene, and rebase it. */
  readonly smokeGroup: THREE.Group;

  private readonly heat = new HeatDistortion();
  /**
   * Dark particulate. Near-silent on a healthy modern engine — see
   * `sootEmission` — and the thing that carries damage and dirty traffic later.
   */
  private smoke: ExhaustSmokeParticleField;
  /**
   * The clean hot wake. Present whenever the engine is working, soot or no
   * soot, because a high-power engine does not visually end at the bright core.
   */
  private wake: ExhaustSmokeParticleField;
  private plumes: ExhaustPlume[] = [];
  /** Authored port geometry, body frame. See `ExhaustPort`. */
  private ports: ExhaustPort[] = [];
  /** Ports resolved for this frame — the one transform every layer reads. */
  private readonly resolved: ResolvedExhaustPort[] = [];
  private config: EngineVisualConfig;
  private quality: ExhaustQuality = QUALITY.high;
  private tuning: ExhaustTuning = { ...DEFAULT_TUNING };

  /** Ignition flash, spiked when the burner lights and decayed after. */
  private ignition = 0;
  private lastReheat = 0;
  private lastThrottle = 0;
  private readonly segments: HeatSegment[] = [];

  private readonly worldNozzles: THREE.Vector3[] = [];
  private readonly wakeNozzles: THREE.Vector3[] = [];
  private readonly exhaustDirection = new THREE.Vector3();
  private readonly scratchStart = new THREE.Vector3();
  private readonly scratchEnd = new THREE.Vector3();
  private readonly scratchEdge = new THREE.Vector3();
  private readonly cameraRight = new THREE.Vector3();

  /** Metres of plume currently drawn, for telemetry. */
  plumeLength = 0;
  /** Peak refraction strength currently applied, for telemetry. */
  heatIntensity = 0;

  constructor(spec: AircraftSpec, quality: QualityPreset) {
    this.quality = QUALITY[quality];
    this.smokeGroup = new THREE.Group();
    this.smoke = new ExhaustSmokeParticleField({
      mode: "soot",
      capacity: SMOKE_FIELD_CAPACITY[quality]
    });
    // The wake runs at a lower capacity than the soot field: it is a low-opacity
    // haze whose read comes from overlap rather than from count, and it is the
    // one that is on almost all the time.
    this.wake = new ExhaustSmokeParticleField({
      mode: "wake",
      capacity: Math.round(SMOKE_FIELD_CAPACITY[quality] * 0.55)
    });
    this.smokeGroup.add(this.smoke.group, this.wake.group);
    this.config = engineVisualsFor(spec);
    this.ports = exhaustPortsFor(spec);
    this.build();
  }

  /** Ports resolved this frame, for the calibration overlay and telemetry. */
  get resolvedPorts(): readonly ResolvedExhaustPort[] {
    return this.resolved;
  }

  /** Authored port geometry, for the calibration overlay. */
  get exhaustPorts(): readonly ExhaustPort[] {
    return this.ports;
  }

  get activeSmokeParticles(): number {
    return this.smoke.activeCount + this.wake.activeCount;
  }

  /**
   * Light both fields from the current sky.
   *
   * Smoke is a medium, not a colour: the same particulate is near-black against
   * a bright noon sky and warm grey lit from behind at sunset. The old renderer
   * hard-coded one hex and looked like a decal in every other condition.
   */
  setLighting(sunColor: THREE.Color, skyColor: THREE.Color, sunIntensity: number): void {
    this.smoke.setLighting(sunColor, skyColor, sunIntensity);
    this.wake.setLighting(sunColor, skyColor, sunIntensity);
  }

  /** Rebuild for a different aircraft, keeping the same scene attachment. */
  setSpec(spec: AircraftSpec): void {
    this.config = engineVisualsFor(spec);
    this.ports = exhaustPortsFor(spec);
    this.build();
    this.smoke.reset();
    this.wake.reset();
  }

  setQuality(quality: QualityPreset): void {
    this.quality = QUALITY[quality];
    this.heat.setEnabled(this.quality.heat);
    // Capacity is fixed at construction — the field never grows a buffer at
    // runtime — so a tier change rebuilds both fields rather than resizing.
    const capacity = SMOKE_FIELD_CAPACITY[quality];
    if (capacity === this.smoke.particleCapacity) return;
    this.smokeGroup.remove(this.smoke.group, this.wake.group);
    this.smoke.dispose();
    this.wake.dispose();
    this.smoke = new ExhaustSmokeParticleField({ mode: "soot", capacity });
    this.wake = new ExhaustSmokeParticleField({
      mode: "wake",
      capacity: Math.round(capacity * 0.55)
    });
    this.smokeGroup.add(this.smoke.group, this.wake.group);
  }

  /** Development-panel overrides; pass a partial to nudge one parameter. */
  setTuning(tuning: Partial<ExhaustTuning>): void {
    this.tuning = { ...this.tuning, ...tuning };
  }

  get currentTuning(): Readonly<ExhaustTuning> {
    return this.tuning;
  }

  /** Attach the refraction stage to whichever world renderer is live. */
  attachHeat(viewer: Parameters<HeatDistortion["attach"]>[0]): void {
    this.heat.attach(viewer);
    this.heat.setEnabled(this.quality.heat);
  }

  detachHeat(): void {
    this.heat.detach();
  }

  /** Carry live exhaust products into a new floating-origin frame. */
  rebase(oldOrigin: ECEFCoord, newOrigin: ECEFCoord): void {
    this.smoke.rebase(oldOrigin, newOrigin);
    this.wake.rebase(oldOrigin, newOrigin);
  }

  reset(): void {
    this.smoke.reset();
    this.wake.reset();
    this.ignition = 0;
    this.lastReheat = 0;
    this.lastThrottle = 0;
  }

  private build(): void {
    for (const plume of this.plumes) {
      this.group.remove(plume.group);
      plume.dispose();
    }
    const texture = glowTexture();
    // One plume per authored exhaust port. Radius and aspect now come from the
    // port's real aperture rather than from a guessed radius plus a ratio, so a
    // flat F119 slot stays a flat slot at the exit plane.
    this.plumes = this.ports.map((port, index) => {
      const plume = new ExhaustPlume(
        `exhaust-${index}`,
        {
          nozzleRadius: apertureRadius(port),
          length: this.config.plumeLength,
          spread: this.config.plumeSpread,
          shockSpacing: this.config.shockSpacing,
          shockIntensity: this.config.shockIntensity,
          turbulence: this.config.turbulence,
          afterburnerIntensity: this.config.afterburnerIntensity,
          variableNozzle: this.config.variableNozzle,
          nozzleAspect: apertureAspect(port),
          modelOwnsExteriorNozzle: port.modelOwnsExteriorNozzle
        },
        texture
      );
      // Seated by the resolved port every frame; this is only the initial pose.
      plume.setPortTransform(port.position, port.orientation);
      this.group.add(plume.group);
      return plume;
    });
    this.resolved.length = 0;
  }

  /**
   * Advance every layer for this frame.
   *
   * @param aircraftPosition World position of the aircraft origin.
   * @param orientation World orientation of the airframe.
   * @param camera The camera the frame will be drawn with, for LOD and for
   *   projecting the heat segments.
   */
  update(
    dt: number,
    elapsed: number,
    drive: ExhaustDrive,
    aircraftPosition: THREE.Vector3,
    orientation: THREE.Quaternion,
    camera: THREE.PerspectiveCamera,
    scale = 1
  ): void {
    // ── Resolve the exhaust ports ───────────────────────────────────────────
    // Done once, first, before any layer runs. Everything downstream — plume,
    // interior, heat, soot, wake — reads these and none of them recompute a
    // nozzle position of their own, which is what makes it impossible for the
    // flame and the heat haze to end up pointing in different directions.
    for (let index = 0; index < this.ports.length; index += 1) {
      const existing = this.resolved[index];
      this.resolved[index] = resolveExhaustPort(
        this.ports[index],
        aircraftPosition,
        orientation,
        drive.shutdown ? 0 : drive.nozzlePitch,
        scale,
        existing
      );
    }
    this.resolved.length = this.ports.length;

    // Seat each plume on its port, in the body frame. This is what carries
    // thrust vectoring into the visible flame: the nozzle swings and the jet
    // swings with it, about the nozzle's own pivot rather than about the
    // plume's distant centre.
    for (let index = 0; index < this.plumes.length; index += 1) {
      const port = this.resolved[index];
      if (port) this.plumes[index].setPortTransform(port.bodyPosition, port.bodyQuaternion);
    }

    const reheat = drive.shutdown ? 0 : THREE.MathUtils.clamp(drive.afterburner, 0, 1);
    // Military power still has a hot, energetic core — it is simply not
    // burning fuel in the jet pipe. Driving "dry" off throttle rather than off
    // the burner is what gives idle a faint shimmer and MIL a real plume.
    const dry = drive.shutdown ? 0 : THREE.MathUtils.smoothstep(drive.throttle, 0.18, 1);

    // ── Afterburner transition ──────────────────────────────────────────────
    // Lighting the burner is an event: fuel floods the jet pipe and ignites,
    // there is a bright flash, and the plume forms over the following tenths of
    // a second as the spool catches up. Coming out is faster — the flame
    // collapses almost at once, and only the hot metal and the heat haze linger.
    const reheatRate = dt > 0 ? (reheat - this.lastReheat) / dt : 0;
    if (reheatRate > 0.4 && this.lastReheat < 0.35) {
      this.ignition = Math.min(1, this.ignition + reheatRate * dt * 4 + 0.35);
    }
    this.ignition = approach(this.ignition, 0, 3.4, dt);
    const throttleRate = dt > 0 ? (drive.throttle - this.lastThrottle) / dt : 0;
    this.lastReheat = reheat;
    this.lastThrottle = drive.throttle;

    // ── Level of detail ─────────────────────────────────────────────────────
    const distance = camera.position.distanceTo(aircraftPosition);
    const detail = 1 - THREE.MathUtils.smoothstep(distance, 90, PLUME_CUTOFF_METRES);
    const baseSteps = this.quality.steps;
    // Close in, the plume can cover a large share of the screen. Trading steps
    // for coverage keeps the cost roughly constant instead of spiking exactly
    // when the player pulls the camera in to look at it.
    const plumeRadius = this.config.nozzleRadius * this.config.plumeSpread * scale;
    const coverage = THREE.MathUtils.clamp(distance / Math.max(1, plumeRadius * 6), 0.4, 1);
    const steps = distance > PLUME_CUTOFF_METRES
      ? 0
      : Math.max(6, Math.round(baseSteps * (0.45 + 0.55 * detail) * coverage));
    const octaves = detail > 0.5 ? this.quality.octaves : Math.max(1, this.quality.octaves - 1);

    // ── Plumes ──────────────────────────────────────────────────────────────
    this.plumeLength = 0;
    for (const plume of this.plumes) {
      plume.update(
        reheat,
        dry,
        this.ignition,
        drive.densityRatio,
        drive.mach,
        elapsed,
        steps,
        octaves,
        drive.daylight
      );
      this.plumeLength = Math.max(this.plumeLength, plume.length);
    }
    this.applyTuning();

    // ── Soot ────────────────────────────────────────────────────────────────
    this.updateSmoke(dt, drive, aircraftPosition, orientation, distance, scale, throttleRate, reheatRate);

    // ── Heat haze ───────────────────────────────────────────────────────────
    this.updateHeat(drive, aircraftPosition, orientation, camera, elapsed, dry, reheat, detail);
  }

  /**
   * Apply the development multipliers.
   *
   * Deliberately applied after the physical update rather than folded into it,
   * so the numbers being tuned stay the same numbers the engine state produced
   * and a tuning session cannot quietly become the shipped behaviour.
   */
  private applyTuning(): void {
    const tuning = this.tuning;
    if (
      tuning.plumeLength === 1
      && tuning.plumeWidth === 1
      && tuning.coreIntensity === 1
      && tuning.shockSpacing === 1
      && tuning.shockIntensity === 1
      && tuning.turbulence === 1
      && tuning.glow === 1
    ) {
      return;
    }
    for (const plume of this.plumes) plume.applyTuning(tuning);
    this.plumeLength *= tuning.plumeLength;
  }

  private updateSmoke(
    dt: number,
    drive: ExhaustDrive,
    aircraftPosition: THREE.Vector3,
    orientation: THREE.Quaternion,
    distance: number,
    scale: number,
    throttleRate: number,
    reheatRate: number
  ): void {
    // On the lowest tier the soot field has no capacity at all, but the clean
    // wake still runs: it is the cheap one, and an engine that visually stops
    // dead at the bright core is the thing this milestone exists to fix.
    if (!this.quality.smoke) {
      if (this.smoke.activeCount > 0) this.smoke.update(dt, drive.wind);
      this.updateWake(dt, drive, distance, scale);
      return;
    }

    // Emission geometry comes from the resolved ports, so soot leaves the
    // engine along the *deflected* exhaust axis rather than along the airframe's
    // −Z. Under full vectoring those differ by twenty degrees.
    this.worldNozzles.length = 0;
    if (this.resolved.length === 0) return;
    this.exhaustDirection.copy(this.resolved[0].worldDirection);
    for (const port of this.resolved) this.worldNozzles.push(port.plumeOrigin.clone());

    const rate = drive.shutdown || distance > SMOKE_CUTOFF_METRES
      ? 0
      : sootEmission(
        this.config.smokeTendency * this.tuning.smokeAmount,
        drive.throttle,
        throttleRate,
        reheatRate,
        drive.densityRatio
      );
    // Exhaust velocity relative to the aircraft. Enough that the puff clearly
    // leaves the engine, not so much that it outruns the physics and reads as a
    // projectile.
    const jetSpeed = 40 + drive.afterburner * 95;
    this.smoke.emit(
      dt,
      rate,
      this.worldNozzles,
      this.exhaustDirection,
      drive.velocity,
      jetSpeed,
      scale * this.config.nozzleRadius * 2.4
    );
    this.smoke.update(dt, drive.wind);
    this.updateWake(dt, drive, distance, scale);
  }

  /**
   * The clean hot wake, downstream of the visible flame.
   *
   * Driven by power rather than by soot, because they are unrelated: a
   * smokeless engine at full reheat has a strong wake and no particulate
   * whatsoever. The nozzle set and exhaust direction computed for the soot pass
   * are reused, so this costs one extra emit.
   */
  private updateWake(
    dt: number,
    drive: ExhaustDrive,
    distance: number,
    scale: number
  ): void {
    if (this.resolved.length === 0) {
      this.wake.update(dt, drive.wind);
      return;
    }
    // The wake starts aft of the exit, in air the jet has already passed
    // through, and follows the same deflected axis.
    this.wakeNozzles.length = 0;
    for (const port of this.resolved) this.wakeNozzles.push(port.wakeOrigin);
    const rate = drive.shutdown || distance > SMOKE_CUTOFF_METRES
      ? 0
      : wakeEmission(drive.throttle, drive.afterburner, drive.mach, drive.densityRatio);
    // Projected-size LOD: the wake is a low-contrast haze, so it is the first
    // thing that stops being worth drawing as the aircraft shrinks. Faded out
    // rather than switched off, so there is no pop.
    this.wake.setOpacityScale(1 - THREE.MathUtils.smoothstep(distance, 320, SMOKE_CUTOFF_METRES));
    // Starts further aft than the soot: this is the air the jet has already
    // passed through, not the gas leaving the nozzle.
    const jetSpeed = 55 + drive.afterburner * 120;
    this.wake.emit(
      dt,
      rate,
      this.wakeNozzles,
      this.exhaustDirection,
      drive.velocity,
      jetSpeed,
      scale * this.config.nozzleRadius * 3.1
    );
    this.wake.update(dt, drive.wind);
  }

  /**
   * Project each plume into screen space and hand the segments to the
   * refraction stage.
   *
   * A plume pointing away from the camera projects to a short segment and a
   * plume seen broadside to a long one, entirely for free — which is exactly
   * the foreshortening the shimmer needs to look attached to the aircraft.
   */
  private updateHeat(
    drive: ExhaustDrive,
    aircraftPosition: THREE.Vector3,
    orientation: THREE.Quaternion,
    camera: THREE.PerspectiveCamera,
    elapsed: number,
    dry: number,
    reheat: number,
    detail: number
  ): void {
    if (!this.heat.isAttached) {
      this.heatIntensity = 0;
      return;
    }
    this.segments.length = 0;
    const strength = this.config.heatIntensity
      * this.tuning.heatDistortion
      * (dry * 0.38 + reheat)
      // Refraction is a density effect: thin air bends light far less, so the
      // same plume shimmers hard at sea level and barely at all in the
      // stratosphere. This is why the altitude response is not an opacity fade.
      * Math.sqrt(THREE.MathUtils.clamp(drive.densityRatio, 0, 1))
      * detail;

    if (strength > 0.01 && !drive.shutdown) {
      this.exhaustDirection.set(0, 0, -1).applyQuaternion(orientation);
      this.cameraRight.setFromMatrixColumn(camera.matrixWorld, 0).normalize();
      const radius = this.config.nozzleRadius * this.config.plumeSpread * 0.7;

      for (let index = 0; index < this.plumes.length; index += 1) {
        const plume = this.plumes[index];
        if (plume.length <= 0.01) continue;
        this.scratchStart
          .copy(this.config.hardpoints[index])
          .applyQuaternion(orientation)
          .add(aircraftPosition);
        this.scratchEnd
          .copy(this.scratchStart)
          .addScaledVector(this.exhaustDirection, plume.length);
        this.scratchEdge.copy(this.scratchStart).addScaledVector(this.cameraRight, radius);

        this.scratchStart.project(camera);
        this.scratchEnd.project(camera);
        this.scratchEdge.project(camera);
        // A point behind the eye projects to nonsense; drop the whole segment
        // rather than smearing the far side of the screen.
        if (this.scratchStart.z > 1 || this.scratchStart.z < -1) continue;

        const ndcRadius = Math.max(
          0.004,
          Math.hypot(
            this.scratchEdge.x - this.scratchStart.x,
            this.scratchEdge.y - this.scratchStart.y
          )
        );
        this.segments.push({
          startX: this.scratchStart.x,
          startY: this.scratchStart.y,
          endX: this.scratchEnd.x,
          endY: this.scratchEnd.y,
          radius: ndcRadius,
          strength: THREE.MathUtils.clamp(strength, 0, 1.4)
        });
      }
    }

    this.heat.setSegments(this.segments, elapsed, camera.aspect);
    this.heatIntensity = this.heat.peakStrength;
  }

  dispose(): void {
    this.heat.detach();
    for (const plume of this.plumes) plume.dispose();
    this.plumes = [];
    this.smoke.dispose();
    this.wake.dispose();
  }
}
