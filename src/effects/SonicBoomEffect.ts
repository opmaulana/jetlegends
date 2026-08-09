import * as THREE from "three";
import { rebaseRenderPosition } from "../game/FloatingOrigin";
import type { ECEFCoord } from "../world/GeoCoordinates";

const PULSE_COUNT = 3;
const PULSE_DURATION = 1.15;

/** Body-frame nose direction, and a scratch to rotate it into world space. */
const BODY_FORWARD = new THREE.Vector3(0, 0, 1);
const FORWARD = new THREE.Vector3();

interface ShockPulse {
  readonly group: THREE.Group;
  readonly cone: THREE.Mesh<THREE.ConeGeometry, THREE.MeshBasicMaterial>;
  readonly ring: THREE.Mesh<THREE.RingGeometry, THREE.MeshBasicMaterial>;
  age: number;
  span: number;
  intensity: number;
  active: boolean;
}

export function shockwaveOpacity(age: number, duration = PULSE_DURATION): number {
  const t = THREE.MathUtils.clamp(age / duration, 0, 1);
  const appear = THREE.MathUtils.smoothstep(t, 0, 0.08);
  return appear * (1 - t) * (1 - t);
}

/**
 * Strength of the Prandtl–Glauert condensation cloud, 0..1.
 *
 * The vapour cone in every famous transonic photograph is not the shock wave
 * and not the boom. It is water condensing in the low-pressure region behind
 * the expansion fan, which only happens in a narrow band of Mach numbers
 * around the barrier and only when the air is humid enough. So it peaks right
 * at Mach 1, dies away well before Mach 1.2, and a dry day gets nothing at all
 * — which is why the effect is rare in real life and should be rare here.
 */
export function vapourConeStrength(mach: number, humidity: number): number {
  // A band centred just under Mach 1: it builds through the transonic
  // deceleration of the flow over the airframe and is gone once the whole
  // field is cleanly supersonic.
  const band = mach <= 0.98
    ? THREE.MathUtils.smoothstep(mach, 0.86, 0.98)
    : 1 - THREE.MathUtils.smoothstep(mach, 0.98, 1.22);
  const air = THREE.MathUtils.smoothstep(humidity, 0.25, 0.7);
  return THREE.MathUtils.clamp(band, 0, 1) * air;
}

/**
 * The bell profile of the cone, as a radius fraction at axial fraction `u`.
 *
 * Exponent above one is what makes it a trumpet rather than a party hat: the
 * surface leaves the nose almost parallel to the airframe and then flares
 * hard toward the aft rim, which is the silhouette in the reference
 * photographs.
 */
export function vapourConeRadius(u: number): number {
  const t = THREE.MathUtils.clamp(u, 0, 1);
  return Math.pow(t, 1.45);
}

/**
 * Pooled condensation cone and expanding pressure front for Mach crossings.
 * The geometry remains in world space at the crossing point, so the aircraft
 * visibly outruns it instead of carrying a decorative ring on its tail.
 */
export class SonicBoomEffect {
  readonly group = new THREE.Group();

  private readonly pulses: ShockPulse[] = [];
  private nextPulse = 0;

  /**
   * The condensation cone, which — unlike the pulses — rides with the
   * aircraft. It is a standing feature of the flow field around the airframe,
   * so it belongs to the aeroplane for as long as the conditions hold, rather
   * than being left behind at the crossing point.
   */
  private readonly vapour: THREE.Mesh<THREE.LatheGeometry, THREE.ShaderMaterial>;
  private vapourLevel = 0;

  constructor() {
    // ── Prandtl–Glauert vapour cone ─────────────────────────────────────────
    // A lathed bell whose apex sits forward on the airframe and whose rim
    // flares out behind it. Drawn as a thin shell: the fragment shader keys
    // opacity off the viewing angle, so the silhouette — where the line of
    // sight passes along the surface and through the most vapour — is dense,
    // and the part facing the camera is nearly clear. That is what makes a
    // surface of revolution read as a volume of mist instead of a solid cone.
    const profile: THREE.Vector2[] = [];
    const segments = 26;
    for (let index = 0; index <= segments; index += 1) {
      const u = index / segments;
      profile.push(new THREE.Vector2(Math.max(0.0001, vapourConeRadius(u)), u));
    }
    const vapourGeometry = new THREE.LatheGeometry(profile, 48);
    // Lathe spins around +Y; the cone has to open aft along −Z.
    vapourGeometry.rotateX(-Math.PI / 2);

    this.vapour = new THREE.Mesh(
      vapourGeometry,
      new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        blending: THREE.NormalBlending,
        uniforms: {
          uOpacity: { value: 0 },
          uColor: { value: new THREE.Color(0xeef6f9) }
        },
        vertexShader: /* glsl */ `
          varying vec3 vNormalView;
          varying vec3 vViewDirection;
          varying float vAxial;
          void main() {
            vec4 viewPosition = modelViewMatrix * vec4(position, 1.0);
            vNormalView = normalize(normalMatrix * normal);
            vViewDirection = normalize(-viewPosition.xyz);
            // 0 at the apex, 1 at the aft rim. The lathe profile put that in
            // the local Z extent, which the mesh scale maps to cone length.
            vAxial = clamp(-position.z, 0.0, 1.0);
            gl_Position = projectionMatrix * viewPosition;
          }
        `,
        fragmentShader: /* glsl */ `
          uniform float uOpacity;
          uniform vec3 uColor;
          varying vec3 vNormalView;
          varying vec3 vViewDirection;
          varying float vAxial;

          void main() {
            if (uOpacity <= 0.002) discard;
            // Grazing incidence = a long path through the shell = dense
            // vapour. Face-on = almost nothing.
            float facing = abs(dot(normalize(vNormalView), normalize(vViewDirection)));
            float rim = pow(1.0 - facing, 1.5);
            // Fade in off the apex and soften the aft rim so the bell has no
            // cut edge where the geometry simply stops.
            float front = smoothstep(0.04, 0.32, vAxial);
            float back = 1.0 - smoothstep(0.72, 1.0, vAxial);
            float opacity = uOpacity * rim * front * back;
            if (opacity < 0.004) discard;
            gl_FragColor = vec4(uColor, opacity);
          }
        `
      })
    );
    this.vapour.name = "vapour-cone";
    this.vapour.frustumCulled = false;
    this.vapour.renderOrder = 6;
    this.vapour.visible = false;
    this.group.add(this.vapour);

    for (let index = 0; index < PULSE_COUNT; index += 1) {
      const coneMaterial = new THREE.MeshBasicMaterial({
        color: 0xdff8ff,
        transparent: true,
        opacity: 0,
        depthWrite: false,
        side: THREE.DoubleSide,
        blending: THREE.AdditiveBlending
      });
      const ringMaterial = coneMaterial.clone();
      ringMaterial.color.set(0xffffff);

      // ConeGeometry points along +Y by default. Move its apex to the origin,
      // then rotate so it widens down body -Z behind the aircraft.
      const coneGeometry = new THREE.ConeGeometry(1, 1, 40, 1, true);
      coneGeometry.translate(0, -0.5, 0);
      coneGeometry.rotateX(Math.PI / 2);
      const cone = new THREE.Mesh(coneGeometry, coneMaterial);
      const ring = new THREE.Mesh(new THREE.RingGeometry(0.72, 1, 48), ringMaterial);
      cone.renderOrder = 7;
      ring.renderOrder = 8;

      const pulseGroup = new THREE.Group();
      pulseGroup.visible = false;
      pulseGroup.add(cone, ring);
      this.group.add(pulseGroup);
      this.pulses.push({
        group: pulseGroup,
        cone,
        ring,
        age: 0,
        span: 1,
        intensity: 1,
        active: false
      });
    }
  }

  trigger(
    position: THREE.Vector3,
    orientation: THREE.Quaternion,
    span: number,
    intensity = 1
  ): void {
    const pulse = this.pulses[this.nextPulse];
    this.nextPulse = (this.nextPulse + 1) % this.pulses.length;
    pulse.group.position.copy(position);
    pulse.group.quaternion.copy(orientation);
    pulse.age = 0;
    pulse.span = Math.max(2, span);
    pulse.intensity = THREE.MathUtils.clamp(intensity, 0.25, 1.25);
    pulse.active = true;
    pulse.group.visible = true;
    this.layout(pulse);
  }

  /**
   * Sit the condensation cone on the airframe for this frame.
   *
   * Called every frame with the current flow conditions; the cone appears and
   * collapses on its own as the aircraft moves through the transonic band.
   *
   * @param humidity 0..1 from the live weather.
   */
  setVapour(
    mach: number,
    humidity: number,
    position: THREE.Vector3,
    orientation: THREE.Quaternion,
    span: number,
    dt: number
  ): void {
    const target = vapourConeStrength(mach, humidity);
    // Condensation forms and clears fast, but not instantly — a hard cut on
    // and off at the band edges looks like a toggled decal.
    const rate = 1 - Math.exp(-Math.max(0, dt) * (target > this.vapourLevel ? 7 : 4));
    this.vapourLevel += (target - this.vapourLevel) * rate;

    if (this.vapourLevel <= 0.004) {
      this.vapour.visible = false;
      return;
    }
    this.vapour.visible = true;
    this.vapour.position.copy(position);
    this.vapour.quaternion.copy(orientation);
    // Apex forward of the aircraft, rim flaring out well behind the tail.
    const length = span * 1.55;
    const radius = span * 0.62;
    this.vapour.scale.set(radius, radius, length);
    this.vapour.position.addScaledVector(
      FORWARD.copy(BODY_FORWARD).applyQuaternion(orientation),
      span * 0.34
    );
    this.vapour.material.uniforms.uOpacity.value = this.vapourLevel * 0.5;
  }

  update(dt: number): void {
    for (const pulse of this.pulses) {
      if (!pulse.active) continue;
      pulse.age += Math.max(0, dt);
      if (pulse.age >= PULSE_DURATION) {
        pulse.active = false;
        pulse.group.visible = false;
        continue;
      }
      this.layout(pulse);
    }
  }

  reset(): void {
    this.nextPulse = 0;
    this.vapourLevel = 0;
    this.vapour.visible = false;
    for (const pulse of this.pulses) {
      pulse.active = false;
      pulse.group.visible = false;
      pulse.age = 0;
    }
  }

  rebase(oldOrigin: ECEFCoord, newOrigin: ECEFCoord): void {
    for (const pulse of this.pulses) {
      if (pulse.active) {
        rebaseRenderPosition(pulse.group.position, oldOrigin, newOrigin, pulse.group.position);
      }
    }
  }

  private layout(pulse: ShockPulse): void {
    const t = pulse.age / PULSE_DURATION;
    const alpha = shockwaveOpacity(pulse.age) * pulse.intensity;
    const length = pulse.span * THREE.MathUtils.lerp(1.8, 6.5, t);
    const radius = pulse.span * THREE.MathUtils.lerp(0.2, 1.25, Math.sqrt(t));
    pulse.cone.scale.set(radius, radius, length);
    pulse.ring.position.set(0, 0, -length);
    pulse.ring.scale.setScalar(radius * THREE.MathUtils.lerp(1, 1.7, t));
    pulse.cone.material.opacity = alpha * 0.2;
    pulse.ring.material.opacity = alpha * 0.78;
  }

  dispose(): void {
    this.vapour.geometry.dispose();
    this.vapour.material.dispose();
    for (const pulse of this.pulses) {
      pulse.cone.geometry.dispose();
      pulse.cone.material.dispose();
      pulse.ring.geometry.dispose();
      pulse.ring.material.dispose();
    }
  }
}
