import * as THREE from "three";
import { describe, expect, it } from "vitest";
import type { Aircraft } from "../../src/aircraft/Aircraft";
import { CameraController, MAX_FRAME_LAG } from "../../src/game/CameraController";
import { createManeuverCameraState } from "../../src/game/ManeuverCameraDirector";
import { ExhaustSmokeParticleField } from "../../src/effects/ExhaustSmokeParticleField";
import { geodeticToECEF } from "../../src/world/GeoCoordinates";

/**
 * The camera is part of the control feel, so it gets the same treatment as the
 * control law: the properties that make aggressive flying readable, written
 * down as things that can fail.
 */

/** A stand-in aircraft whose attitude the test drives directly. */
function makeAircraft(): Aircraft & { setAttitude(bank: number, pitch: number): void } {
  const orientation = new THREE.Quaternion();
  const stub = {
    visualSpan: 13.6,
    position: new THREE.Vector3(0, 3_000, 0),
    orientation,
    forwardVector: new THREE.Vector3(0, 0, 1),
    rightVector: new THREE.Vector3(1, 0, 0),
    upVector: new THREE.Vector3(0, 1, 0),
    state: {
      airspeed: 260,
      gForce: 1,
      afterburnerLevel: 0
    },
    setAttitude(bank: number, pitch: number) {
      orientation
        .setFromAxisAngle(new THREE.Vector3(1, 0, 0), -pitch)
        .multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), bank));
      stub.forwardVector.set(0, 0, 1).applyQuaternion(orientation);
      stub.rightVector.set(1, 0, 0).applyQuaternion(orientation);
      stub.upVector.set(0, 1, 0).applyQuaternion(orientation);
    }
  };
  return stub as unknown as Aircraft & { setAttitude(bank: number, pitch: number): void };
}

function camera(): THREE.PerspectiveCamera {
  return new THREE.PerspectiveCamera(60, 16 / 9, 2, 30_000);
}

describe("chase camera spring", () => {
  it("settles behind the aircraft without overshooting or ringing", () => {
    const view = camera();
    const controller = new CameraController(view);
    const aircraft = makeAircraft();
    controller.snapTo(aircraft);

    // Displace the camera, then let the spring recover.
    view.position.set(0, 3_400, 400);
    const distances: number[] = [];
    for (let frame = 0; frame < 240; frame += 1) {
      controller.update(aircraft, 1 / 60, 0);
      distances.push(view.position.distanceTo(aircraft.position));
    }
    const settled = distances.at(-1)!;
    // A critically damped spring approaches its target from one side only, so
    // the distance must not dip below the settled value and come back.
    const tail = distances.slice(60);
    expect(Math.min(...tail)).toBeGreaterThan(settled * 0.9);
    expect(Math.max(...tail)).toBeLessThan(settled * 1.25);
  });

  it("frames the aircraft identically at 30, 60 and 144 fps", () => {
    const framed = [30, 60, 144].map((fps) => {
      const view = camera();
      const controller = new CameraController(view);
      const aircraft = makeAircraft();
      controller.snapTo(aircraft);
      view.position.set(0, 3_400, 400);
      for (let frame = 0; frame < Math.round(2 * fps); frame += 1) {
        controller.update(aircraft, 1 / fps, 0);
      }
      return view.position.clone();
    });
    expect(framed[0].distanceTo(framed[1])).toBeLessThan(0.6);
    expect(framed[2].distanceTo(framed[1])).toBeLessThan(0.6);
  });

  it("lags a fast roll so the motion is readable, but only so far", () => {
    const view = camera();
    const controller = new CameraController(view);
    const aircraft = makeAircraft();
    controller.snapTo(aircraft);
    controller.update(aircraft, 1 / 60, 0);

    // Roll hard for a second and a half — well past the point at which an
    // unbounded lag would leave the aircraft sideways in frame.
    let bank = 0;
    let peakLag = 0;
    for (let frame = 0; frame < 90; frame += 1) {
      bank += 3.4 / 60;
      aircraft.setAttitude(bank, 0);
      controller.update(aircraft, 1 / 60, 0);
      peakLag = Math.max(peakLag, controller.lagDegrees);
    }
    // There *is* lag — that is the whole point…
    expect(peakLag).toBeGreaterThan(5);
    // …and it is bounded, so the camera can never be left facing the wrong way.
    expect(peakLag).toBeLessThanOrEqual((MAX_FRAME_LAG * 180) / Math.PI + 0.01);

    // Stop rolling and the camera catches up.
    for (let frame = 0; frame < 120; frame += 1) controller.update(aircraft, 1 / 60, 0);
    expect(controller.lagDegrees).toBeLessThan(1);
  });

  it("keeps the horizon partly stabilised rather than welded to the aircraft", () => {
    const view = camera();
    const controller = new CameraController(view);
    const aircraft = makeAircraft();
    controller.snapTo(aircraft);
    aircraft.setAttitude(Math.PI / 3, 0); // 60° of bank
    for (let frame = 0; frame < 240; frame += 1) controller.update(aircraft, 1 / 60, 0);

    const cameraRoll = Math.acos(
      THREE.MathUtils.clamp(view.up.dot(new THREE.Vector3(0, 1, 0)), -1, 1)
    );
    // Neither locked to the world (0°, so the roll would be invisible) nor to
    // the airframe (60°, so the horizon would spin).
    expect((cameraRoll * 180) / Math.PI).toBeGreaterThan(4);
    expect((cameraRoll * 180) / Math.PI).toBeLessThan(40);
  });

  it("stretches the field of view with speed without pumping it", () => {
    const view = camera();
    const controller = new CameraController(view);
    const aircraft = makeAircraft();
    controller.snapTo(aircraft);
    for (let frame = 0; frame < 180; frame += 1) controller.update(aircraft, 1 / 60, 0);
    const cruise = view.fov;

    (aircraft.state as { airspeed: number }).airspeed = 620;
    (aircraft.state as { afterburnerLevel: number }).afterburnerLevel = 1;
    const samples: number[] = [];
    for (let frame = 0; frame < 180; frame += 1) {
      controller.update(aircraft, 1 / 60, 0);
      samples.push(view.fov);
    }
    expect(view.fov).toBeGreaterThan(cruise + 3);
    // A handful of degrees, arriving smoothly — not an arcade zoom.
    expect(view.fov - cruise).toBeLessThan(12);
    for (let index = 1; index < samples.length; index += 1) {
      expect(Math.abs(samples[index] - samples[index - 1])).toBeLessThan(0.6);
    }
  });

  it("does not shake, however hard it is asked to", () => {
    // The camera used to carry an impulse accumulator and a multi-sine
    // oscillator whose displacement was added straight to `camera.position`,
    // fed by separation, load factor, turbulence, sonic booms and crashes. It
    // is gone, and `addShake` is a no-op that cannot be re-armed by passing a
    // bigger number.
    //
    // Vibrating the viewport does not make a manoeuvre feel violent — it makes
    // it unreadable, and hides the only thing worth watching. A 200°/s roll
    // filmed by a stabilised rig reads as more dramatic, not less.
    const view = camera();
    const controller = new CameraController(view);
    const aircraft = makeAircraft();
    controller.snapTo(aircraft);

    // Settle, so what follows is measured against a converged shot.
    for (let frame = 0; frame < 240; frame += 1) controller.update(aircraft, 1 / 60, 0);

    const settled = view.position.clone();
    let worstStep = 0;
    const previous = view.position.clone();
    for (let frame = 0; frame < 600; frame += 1) {
      // Everything that ever produced a jolt, every frame, at full strength.
      controller.addShake(1);
      controller.update(aircraft, 1 / 60, 0);
      worstStep = Math.max(worstStep, view.position.distanceTo(previous));
      previous.copy(view.position);
    }

    // Not "small". Zero: with the aircraft state constant there is nothing left
    // that can move the camera at all.
    expect(worstStep).toBe(0);
    expect(view.position.distanceTo(settled)).toBe(0);
  });

  it("settles completely and then stays there", () => {
    // No perpetual motion anywhere in Chase — no residual sway, no breathing,
    // no oscillator left running. Hold the aircraft still for twenty seconds
    // and the shot must converge and stop.
    const view = camera();
    const controller = new CameraController(view);
    const aircraft = makeAircraft();
    controller.snapTo(aircraft);

    for (let frame = 0; frame < 60 * 20; frame += 1) controller.update(aircraft, 1 / 60, 0);

    const position = view.position.clone();
    const quaternion = view.quaternion.clone();
    const fov = view.fov;

    for (let frame = 0; frame < 60 * 5; frame += 1) controller.update(aircraft, 1 / 60, 0);

    expect(view.position.distanceTo(position)).toBeLessThan(1e-6);
    expect(view.quaternion.angleTo(quaternion)).toBeLessThan(1e-6);
    expect(Math.abs(view.fov - fov)).toBeLessThan(1e-6);
  });

  it("holds a steady framing distance at cruise speed instead of vibrating", () => {
    // A damped spring chasing a moving target carries a standing lag
    // proportional to target speed. Without velocity feed-forward the camera
    // could never reach its framing distance in fast flight, so the
    // containment clamp fired every frame and fought the spring — the
    // aircraft visibly shook in the frame. The distance the camera holds must
    // settle, and must not depend much on how fast the aircraft is going.
    const settledDistance = (speed: number): { mean: number; ripple: number } => {
      const view = camera();
      const controller = new CameraController(view);
      const aircraft = makeAircraft();
      const velocity = new THREE.Vector3(0, 0, speed);
      (aircraft.state as unknown as { velocity: THREE.Vector3 }).velocity = velocity;
      (aircraft.state as unknown as { airspeed: number }).airspeed = speed;
      controller.snapTo(aircraft);

      const dt = 1 / 60;
      // Fly straight and level for four seconds to settle.
      for (let frame = 0; frame < 240; frame += 1) {
        aircraft.position.addScaledVector(velocity, dt);
        controller.update(aircraft, dt, 0);
      }
      // Then measure the framing distance over the next two seconds.
      const samples: number[] = [];
      for (let frame = 0; frame < 120; frame += 1) {
        aircraft.position.addScaledVector(velocity, dt);
        controller.update(aircraft, dt, 0);
        samples.push(view.position.distanceTo(aircraft.position));
      }
      const mean = samples.reduce((sum, value) => sum + value, 0) / samples.length;
      const ripple = Math.max(...samples) - Math.min(...samples);
      return { mean, ripple };
    };

    const slow = settledDistance(90);
    const fast = settledDistance(600);

    // The shot holds still: no measurable in-and-out at either speed.
    expect(slow.ripple).toBeLessThan(0.5);
    expect(fast.ripple).toBeLessThan(0.5);
    // And a jet at Mach 1.8 is framed at essentially the same distance as one
    // on approach, rather than being dragged out to the envelope boundary.
    expect(Math.abs(fast.mean - slow.mean)).toBeLessThan(slow.mean * 0.2);
  });

  it("holds the framing through a full-power takeoff acceleration", () => {
    // The case velocity feed-forward could not fix. A follower chasing a
    // world-space target trails by an amount proportional to speed, so while
    // the aircraft is *accelerating* the trail is growing every frame and the
    // aeroplane slides backwards in the shot — the jerk felt on the takeoff
    // roll. Smoothing the offset instead of the position makes translation
    // contribute nothing at all, at any acceleration.
    const view = camera();
    const controller = new CameraController(view);
    const aircraft = makeAircraft();
    const velocity = new THREE.Vector3(0, 0, 0);
    (aircraft.state as unknown as { velocity: THREE.Vector3 }).velocity = velocity;
    aircraft.position.set(0, 20, 0);
    controller.snapTo(aircraft);

    const dt = 1 / 60;
    controller.update(aircraft, dt, 0);
    const settled = view.position.distanceTo(aircraft.position);

    // Accelerate hard from a standstill to Mach 1 over twenty seconds, the
    // way a fighter leaves a runway.
    let worst = 0;
    for (let frame = 0; frame < 1_200; frame += 1) {
      velocity.z = Math.min(340, velocity.z + 17 * dt);
      (aircraft.state as unknown as { airspeed: number }).airspeed = velocity.z;
      aircraft.position.addScaledVector(velocity, dt);
      controller.update(aircraft, dt, 0);
      worst = Math.max(worst, Math.abs(view.position.distanceTo(aircraft.position) - settled));
    }

    // The aircraft never moves in the frame, however hard it is accelerating.
    expect(worst).toBeLessThan(0.5);
  });

  it("orbits the full sphere around the aircraft on free-look", () => {
    // Free-look used to cover a band around the aircraft's waist: the pitch
    // limit was applied to the player's input, and the chase shot's own ~14 deg
    // of elevation was subtracted from it, so the view could never actually
    // get above or below the aeroplane. Both axes must reach their stated
    // range, and the aircraft must stay the same size throughout.
    const view = camera();
    const controller = new CameraController(view);
    const aircraft = makeAircraft();
    controller.snapTo(aircraft);
    for (let frame = 0; frame < 120; frame += 1) controller.update(aircraft, 1 / 60, 0);

    const spherical = () => {
      const delta = view.position.clone().sub(aircraft.position);
      return {
        azimuth: (THREE.MathUtils.radToDeg(Math.atan2(delta.x, delta.z)) + 360) % 360,
        elevation: THREE.MathUtils.radToDeg(Math.asin(delta.y / delta.length())),
        radius: delta.length()
      };
    };
    const drag = (x: number, y: number, frames = 90) => {
      for (let frame = 0; frame < frames; frame += 1) {
        controller.look(x, y);
        controller.update(aircraft, 1 / 60, 0);
      }
    };

    // A full lap: every azimuth is reachable.
    const seen = new Set<number>();
    for (let step = 0; step < 24; step += 1) {
      drag(40, 0, 10);
      seen.add(Math.floor(spherical().azimuth / 45));
    }
    expect(seen.size).toBe(8);

    // Straight down on the aircraft from above…
    drag(0, -60);
    expect(spherical().elevation).toBeGreaterThan(80);
    const high = spherical().radius;
    // …and up at it from underneath.
    drag(0, 60);
    expect(spherical().elevation).toBeLessThan(-80);
    const low = spherical().radius;

    // Looking around never changes how big the aircraft is in frame.
    expect(Math.abs(high - low)).toBeLessThan(0.5);
  });

  it("recovers immediately when the look is dragged back off the limit", () => {
    // Anti-windup: the accumulator must not keep climbing past the elevation
    // clamp, or the player drags back and nothing happens until the surplus
    // has been unwound.
    const view = camera();
    const controller = new CameraController(view);
    const aircraft = makeAircraft();
    controller.snapTo(aircraft);
    for (let frame = 0; frame < 60; frame += 1) controller.update(aircraft, 1 / 60, 0);

    const elevation = () => {
      const delta = view.position.clone().sub(aircraft.position);
      return THREE.MathUtils.radToDeg(Math.asin(delta.y / delta.length()));
    };

    // Push hard into the top stop for a long time.
    for (let frame = 0; frame < 600; frame += 1) {
      controller.look(0, -80);
      controller.update(aircraft, 1 / 60, 0);
    }
    expect(elevation()).toBeGreaterThan(80);

    // A short drag the other way must move the view straight away.
    for (let frame = 0; frame < 30; frame += 1) {
      controller.look(0, 80);
      controller.update(aircraft, 1 / 60, 0);
    }
    expect(elevation()).toBeLessThan(60);
  });

  it("carries its hidden spring state through a floating-origin rebase", () => {
    const view = camera();
    const controller = new CameraController(view);
    const aircraft = makeAircraft();
    controller.snapTo(aircraft);
    for (let frame = 0; frame < 60; frame += 1) controller.update(aircraft, 1 / 60, 0);
    const before = view.position.distanceTo(aircraft.position);

    const oldOrigin = geodeticToECEF({ latitude: 40.64, longitude: -73.78, altitude: 0 });
    const newOrigin = geodeticToECEF({ latitude: 40.9, longitude: -73.2, altitude: 0 });
    controller.rebase(oldOrigin, newOrigin);
    // The caller rebases the visible camera and the aircraft; the controller
    // rebases what it hides. Nothing should jump on the next frame.
    controller.update(aircraft, 1 / 60, 0);
    expect(Math.abs(view.position.distanceTo(aircraft.position) - before)).toBeLessThan(2);
  });
});

describe("exhaust soot across a floating-origin rebase", () => {
  it("moves with the world instead of being wiped or left behind", () => {
    const smoke = new ExhaustSmokeParticleField({ mode: "soot", capacity: 64 });
    smoke.emit(
      1,
      1,
      [new THREE.Vector3(0, 0, 0)],
      new THREE.Vector3(0, 0, -1),
      new THREE.Vector3(0, 0, 120),
      60,
      1
    );
    smoke.update(1 / 60, new THREE.Vector3());
    expect(smoke.activeCount).toBeGreaterThan(0);

    // Birth position is the whole trajectory: the shader derives the path from
    // it in closed form, so rebasing it moves the entire plume exactly.
    const mesh = smoke.group.children[0] as THREE.Mesh;
    const spawn = mesh.geometry.getAttribute("aSpawn");
    const before = new THREE.Vector3(spawn.getX(0), spawn.getY(0), spawn.getZ(0));

    const oldOrigin = geodeticToECEF({ latitude: 40.64, longitude: -73.78, altitude: 0 });
    const newOrigin = geodeticToECEF({ latitude: 40.65, longitude: -73.77, altitude: 0 });
    smoke.rebase(oldOrigin, newOrigin);
    smoke.update(1 / 60, new THREE.Vector3());

    const after = new THREE.Vector3(spawn.getX(0), spawn.getY(0), spawn.getZ(0));
    // Still alive…
    expect(smoke.activeCount).toBeGreaterThan(0);
    // …and shifted by the frame change rather than left at the old coordinates.
    expect(after.distanceTo(before)).toBeGreaterThan(500);
    expect(Number.isFinite(after.length())).toBe(true);
    smoke.dispose();
  });
});

/**
 * The manoeuvre-law camera.
 *
 * Direct Law lifts the roll-rate and alpha caps, and the rates it reaches are
 * several times what the chase camera was tuned against. Every adaptive term in
 * `updateChase` used to saturate well before the airframe did — and past
 * saturation the camera stops adapting while the aircraft keeps accelerating,
 * which is what read as the render shaking during stunts.
 *
 * These are presentational guarantees only. Nothing here touches the flight
 * model, and the same manoeuvre is flown whether the camera is watching or not.
 */
describe("direct-law camera compensation", () => {
  /** Spin the airframe at a fixed body rate and report how far the shot rolled. */
  function rollWorld(rateRadPerSec: number, maneuverBlend: number): number {
    const view = camera();
    const controller = new CameraController(view);
    const aircraft = makeAircraft();
    (aircraft.state as { angularVelocity?: THREE.Vector3 }).angularVelocity =
      new THREE.Vector3(0, 0, -rateRadPerSec);
    controller.setManeuverBlend(maneuverBlend);

    const dt = 1 / 60;
    let bank = 0;
    // Settle, so the measurement is of the roll and not of the camera arriving.
    for (let i = 0; i < 30; i += 1) controller.update(aircraft, dt);

    const startUp = view.up.clone();
    for (let i = 0; i < 60; i += 1) {
      bank += rateRadPerSec * dt;
      aircraft.setAttitude(bank, 0);
      controller.update(aircraft, dt);
    }
    return startUp.angleTo(view.up);
  }

  it("spins the horizon less under the manoeuvre law than under normal law", () => {
    // A Direct-law rolling pull. The airframe rolls exactly the same amount in
    // both cases; what differs is how much of it the camera adopts.
    const normal = rollWorld(6, 0);
    const maneuver = rollWorld(6, 1);
    expect(maneuver).toBeLessThan(normal);
  });

  it("keeps adapting at post-stall rates instead of saturating", () => {
    // The failure this fixes: past ~3.3 rad/s the aggressiveness term pinned at
    // 1 and every downstream term froze, so 4 rad/s and 12 rad/s were treated
    // identically. With the wider scale the camera goes on softening.
    const fast = rollWorld(5, 1);
    const violent = rollWorld(12, 1);
    // Four times the aircraft's roll must not cost four times the world's.
    expect(violent).toBeLessThan(fast * 3);
  });

  it("still frames the aircraft — a softer chase, never a lost one", () => {
    const view = camera();
    const controller = new CameraController(view);
    const aircraft = makeAircraft();
    (aircraft.state as { angularVelocity?: THREE.Vector3 }).angularVelocity =
      new THREE.Vector3(0, 0, -12);
    controller.setManeuverBlend(1);

    const dt = 1 / 60;
    let bank = 0;
    let worstDistance = 0;
    for (let i = 0; i < 240; i += 1) {
      bank += 12 * dt;
      aircraft.setAttitude(bank, 0);
      controller.update(aircraft, dt);
      worstDistance = Math.max(worstDistance, view.position.distanceTo(aircraft.position));
      expect(Number.isFinite(view.position.lengthSq())).toBe(true);
    }
    // Loosening the attitude tracking must not let the shot drift away: the
    // camera is carried by the aircraft, so distance is bounded by the framing.
    expect(worstDistance).toBeLessThan(aircraft.visualSpan * 8);
  });

  it("ignores a nonsense blend rather than propagating it", () => {
    const view = camera();
    const controller = new CameraController(view);
    controller.setManeuverBlend(Number.NaN);
    controller.setManeuverBlend(4);
    controller.setManeuverBlend(-2);
    const aircraft = makeAircraft();
    controller.update(aircraft, 1 / 60);
    expect(Number.isFinite(view.position.lengthSq())).toBe(true);
  });
});

/**
 * The camera is a stabilised rig, and these are the properties that make it one.
 *
 * Zero shake is covered above. These cover the three ways a shake-free camera
 * can still feel unstable: a field of view that pumps, a rotation that
 * reproduces the airframe's, and automatic framing that fights the player's own
 * view.
 */
describe("the camera behaves like a cinema rig", () => {
  it("keeps the field of view inside a narrow band, monotonically", () => {
    // One target, one damped response. Several systems each nudging the FOV on
    // their own timescale is how a camera ends up breathing without settling.
    const view = camera();
    const controller = new CameraController(view);
    const aircraft = makeAircraft();
    controller.snapTo(aircraft);

    const seen: number[] = [];
    const state = aircraft.state as unknown as Record<string, number>;
    for (let frame = 0; frame < 60 * 30; frame += 1) {
      // Accelerate hard, light the burner, then throw the throttle around —
      // every input that used to move the lens.
      state.airspeed = Math.min(620, frame * 0.6);
      state.afterburnerLevel = frame % 40 < 20 ? 1 : 0;
      state.gForce = 1 + (frame % 120 < 60 ? 8 : 0);
      controller.update(aircraft, 1 / 60, 0);
      seen.push(view.fov);
    }

    // Inside the stated band, never wandering off …
    expect(Math.min(...seen)).toBeGreaterThan(52);
    expect(Math.max(...seen)).toBeLessThan(76);
    // … and never lurching: no single frame may move it perceptibly.
    for (let i = 1; i < seen.length; i += 1) {
      expect(Math.abs(seen[i] - seen[i - 1])).toBeLessThan(0.25);
    }
  });

  it("bounds its own rotation however violently the aircraft rotates", () => {
    // A fighter may rotate at several hundred degrees a second. The camera
    // filming it may not — reproducing that in the viewport is the difference
    // between watching a spin and being in one.
    const view = camera();
    const controller = new CameraController(view);
    const aircraft = makeAircraft();
    controller.snapTo(aircraft);
    for (let frame = 0; frame < 120; frame += 1) controller.update(aircraft, 1 / 60, 0);

    let worstRate = 0;
    const previous = view.quaternion.clone();
    for (let frame = 0; frame < 60 * 6; frame += 1) {
      // A tumbling airframe: rolling and pitching through complete revolutions
      // several times a second.
      aircraft.setAttitude(Math.sin(frame * 0.9) * Math.PI, Math.cos(frame * 0.7) * 1.2);
      controller.update(aircraft, 1 / 60, 0);
      worstRate = Math.max(worstRate, view.quaternion.angleTo(previous) * 60);
      previous.copy(view.quaternion);
    }

    // The ceiling is ~3.5 rad/s; allow a little numerical headroom.
    expect(worstRate).toBeLessThan(3.6);
  });

  it("stands the automatic framing down while the player looks around", () => {
    // Two things moving the same shot in different directions is
    // micro-oscillation the player cannot diagnose: the player drags left, the
    // director's lateral offset or world stabilisation eases right, and the
    // view hunts. The look wins.
    //
    // Tested directly on the arbitration rather than through the resulting
    // geometry: give the director a large framing offset, then run the same
    // manoeuvre with and without the player looking around, and the offset must
    // reach the shot in one case and not the other.
    const framed = (freeLook: boolean): THREE.Vector3 => {
      const view = camera();
      const controller = new CameraController(view);
      const aircraft = makeAircraft();
      controller.snapTo(aircraft);
      controller.setManeuverCamera({
        ...createManeuverCameraState(),
        lateralOffset: 1.1,
        verticalOffset: 0.8
      });
      for (let frame = 0; frame < 60 * 6; frame += 1) {
        if (freeLook) controller.look(6, 0);
        controller.update(aircraft, 1 / 60, 0);
      }
      return view.position.clone().sub(aircraft.position);
    };

    const automatic = framed(false);
    const looking = framed(true);

    // With the hand off the mouse the director's framing is fully applied …
    expect(Math.abs(automatic.y)).toBeGreaterThan(0.5);
    // … and while the player is looking around it has stood down, so the only
    // thing moving the shot is the drag.
    expect(Math.abs(looking.y)).toBeLessThan(Math.abs(automatic.y) * 0.6);
  });

  it("produces the same shot at 30, 60, 120 and 240 fps", () => {
    const settled = (fps: number): THREE.Vector3 => {
      const view = camera();
      const controller = new CameraController(view);
      const aircraft = makeAircraft();
      controller.snapTo(aircraft);
      const dt = 1 / fps;
      for (let frame = 0; frame < Math.round(6 * fps); frame += 1) {
        const t = frame * dt;
        (aircraft.state as unknown as Record<string, number>).airspeed = 200 + t * 40;
        aircraft.setAttitude(Math.sin(t * 2) * 0.9, 0.2);
        controller.update(aircraft, dt, 0);
      }
      return view.position.clone();
    };

    const reference = settled(60);
    for (const fps of [30, 120, 240]) {
      expect(settled(fps).distanceTo(reference)).toBeLessThan(1.5);
    }
  });
});
