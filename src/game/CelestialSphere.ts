import * as THREE from "three";

/** Radius the celestial bodies sit at. Inside the camera's far plane. */
const SKY_RADIUS = 14000;

/**
 * The night sky and the celestial bodies: stars, the Milky Way, the moon with
 * a real phase, and the sun's disc and glow.
 *
 * Everything lives on a sphere centred on the camera, so it never gets closer
 * no matter how far the player flies. Brightness is driven from a single
 * `nightFactor` so the whole sky fades in and out together with the day/night
 * cycle.
 *
 * Two things keep the sky *in* the sky. Depth testing lets terrain inside
 * `SKY_RADIUS` occlude it normally; a horizon fade in the point shaders handles
 * everything beyond that, which the depth buffer cannot help with.
 */
export class CelestialSphere {
  readonly group = new THREE.Group();

  private readonly stars: THREE.Points;
  private readonly starMaterial: THREE.ShaderMaterial;
  private readonly milkyWay: THREE.Points;
  private readonly milkyWayMaterial: THREE.ShaderMaterial;
  private readonly moon: THREE.Mesh;
  private readonly moonMaterial: THREE.ShaderMaterial;
  private readonly sun: THREE.Mesh;
  private readonly sunMaterial: THREE.ShaderMaterial;

  constructor() {
    this.group.name = "celestial";
    // Drawn first, behind everything, and never culled.
    this.group.renderOrder = -1;

    const starField = this.buildStars();
    this.stars = starField.points;
    this.starMaterial = starField.material;
    this.group.add(this.stars);

    const galaxy = this.buildMilkyWay();
    this.milkyWay = galaxy.points;
    this.milkyWayMaterial = galaxy.material;
    this.group.add(this.milkyWay);

    const moon = this.buildMoon();
    this.moon = moon.mesh;
    this.moonMaterial = moon.material;
    this.group.add(this.moon);

    const sun = this.buildSun();
    this.sun = sun.mesh;
    this.sunMaterial = sun.material;
    this.group.add(this.sun);
  }

  /**
   * A star catalogue with realistic magnitude and colour distribution: mostly
   * faint red dwarfs, a handful of bright blue-white giants. Uniform brightness
   * is the thing that makes a procedural starfield look fake.
   */
  private buildStars(): { points: THREE.Points; material: THREE.ShaderMaterial } {
    const count = 4500;
    const positions = new Float32Array(count * 3);
    const colors = new Float32Array(count * 3);
    const magnitudes = new Float32Array(count);

    const vector = new THREE.Vector3();
    const color = new THREE.Color();

    for (let i = 0; i < count; i += 1) {
      // Uniform on the sphere: acos gives an even latitude distribution where a
      // naive random angle would bunch stars at the poles.
      const theta = Math.random() * Math.PI * 2;
      const phi = Math.acos(2 * Math.random() - 1);
      vector
        .set(Math.sin(phi) * Math.cos(theta), Math.cos(phi), Math.sin(phi) * Math.sin(theta))
        .multiplyScalar(SKY_RADIUS);
      positions[i * 3] = vector.x;
      positions[i * 3 + 1] = vector.y;
      positions[i * 3 + 2] = vector.z;

      // Magnitude: a steep power curve, so bright stars are rare.
      const brightness = Math.pow(Math.random(), 3.2);
      magnitudes[i] = 0.25 + brightness * 2.6;

      // Colour by spectral class — cool orange through to hot blue-white.
      const temperature = Math.random();
      if (temperature < 0.6) color.setRGB(1, 0.82 + temperature * 0.15, 0.68 + temperature * 0.2);
      else if (temperature < 0.9) color.setRGB(1, 0.98, 0.95);
      else color.setRGB(0.75, 0.85, 1);
      colors[i * 3] = color.r;
      colors[i * 3 + 1] = color.g;
      colors[i * 3 + 2] = color.b;
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute("starColor", new THREE.BufferAttribute(colors, 3));
    geometry.setAttribute("magnitude", new THREE.BufferAttribute(magnitudes, 1));
    geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), SKY_RADIUS * 2);

    const material = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      // Depth testing ON. With it off the starfield ignored the depth buffer
      // entirely, and because `transparent` puts it in the pass that runs
      // *after* opaque geometry, every star below the horizon painted straight
      // over the terrain — the ground came out speckled with stars at night.
      depthTest: true,
      blending: THREE.AdditiveBlending,
      uniforms: { uOpacity: { value: 0 }, uTime: { value: 0 } },
      vertexShader: /* glsl */ `
        attribute vec3 starColor;
        attribute float magnitude;
        uniform float uTime;
        varying vec3 vColor;
        varying float vTwinkle;
        varying float vAboveHorizon;
        void main() {
          vColor = starColor;
          // Slow, per-star scintillation.
          vTwinkle = 0.82 + 0.18 * sin(uTime * 2.2 + magnitude * 37.0);
          // Depth alone is not enough: terrain past the sky radius cannot
          // occlude anything, so the lower hemisphere is faded out directly.
          // The band dips slightly below zero because at altitude you really do
          // see a little way past the geometric horizon.
          vAboveHorizon = smoothstep(-0.06, 0.02, normalize(position).y);
          gl_PointSize = magnitude * 3.4 * vTwinkle;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uOpacity;
        varying vec3 vColor;
        varying float vTwinkle;
        varying float vAboveHorizon;
        void main() {
          if (vAboveHorizon <= 0.0) discard;
          vec2 uv = gl_PointCoord - 0.5;
          float d = length(uv);
          if (d > 0.5) discard;
          // Soft airy disc rather than a hard square.
          float core = smoothstep(0.5, 0.0, d);
          // Boosted: the night exposure is deliberately low, so the additive
          // star contribution has to be strong to survive tone mapping.
          gl_FragColor = vec4(vColor * 1.8, core * core * uOpacity * vTwinkle * vAboveHorizon);
        }
      `
    });

    const points = new THREE.Points(geometry, material);
    points.frustumCulled = false;
    return { points, material };
  }

  /**
   * The Milky Way as a dense band of faint stars plus diffuse glow, tilted off
   * the horizon the way the galactic plane actually sits.
   */
  private buildMilkyWay(): { points: THREE.Points; material: THREE.ShaderMaterial } {
    const count = 6000;
    const positions = new Float32Array(count * 3);
    const sizes = new Float32Array(count);
    const densities = new Float32Array(count);

    const vector = new THREE.Vector3();
    // Tilt of the galactic plane relative to the horizon.
    const tilt = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.9, 0.4, 0.3));

    for (let i = 0; i < count; i += 1) {
      const theta = Math.random() * Math.PI * 2;
      // Concentrate toward the galactic equator: a gaussian-ish latitude.
      const spread = (Math.random() + Math.random() + Math.random() - 1.5) * 0.22;
      const phi = Math.PI / 2 + spread;

      vector
        .set(Math.sin(phi) * Math.cos(theta), Math.cos(phi), Math.sin(phi) * Math.sin(theta))
        .applyQuaternion(tilt)
        .multiplyScalar(SKY_RADIUS * 0.99);

      positions[i * 3] = vector.x;
      positions[i * 3 + 1] = vector.y;
      positions[i * 3 + 2] = vector.z;
      sizes[i] = 1.0 + Math.random() * 2.0;
      // Denser toward the core, and dimmer out at the edges of the band.
      densities[i] = (1 - Math.abs(spread) / 0.33) * (0.35 + Math.random() * 0.65);
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute("size", new THREE.BufferAttribute(sizes, 1));
    geometry.setAttribute("density", new THREE.BufferAttribute(densities, 1));
    geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), SKY_RADIUS * 2);

    const material = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      // See the starfield above: depth testing plus a horizon fade is what keeps
      // the sky in the sky.
      depthTest: true,
      blending: THREE.AdditiveBlending,
      uniforms: { uOpacity: { value: 0 } },
      vertexShader: /* glsl */ `
        attribute float size;
        attribute float density;
        varying float vDensity;
        varying float vAboveHorizon;
        void main() {
          vDensity = density;
          vAboveHorizon = smoothstep(-0.06, 0.02, normalize(position).y);
          gl_PointSize = size;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uOpacity;
        varying float vDensity;
        varying float vAboveHorizon;
        void main() {
          if (vAboveHorizon <= 0.0) discard;
          vec2 uv = gl_PointCoord - 0.5;
          float d = length(uv);
          if (d > 0.5) discard;
          float core = smoothstep(0.5, 0.0, d) * vAboveHorizon;
          // Faintly warm toward the galactic core, cool at the rim.
          // Mostly cool interstellar dust with only a hint of warmth at the
          // densest part. Too much warmth read as brown blotches rather than a
          // band of stars.
          vec3 color = mix(vec3(0.70, 0.76, 0.95), vec3(0.98, 0.94, 0.88), vDensity * 0.45);
          gl_FragColor = vec4(color * 1.5, core * vDensity * 0.22 * uOpacity);
        }
      `
    });

    const points = new THREE.Points(geometry, material);
    points.frustumCulled = false;
    return { points, material };
  }

  /** The moon: a lit disc with a terminator that sweeps through its phase. */
  private buildMoon(): { mesh: THREE.Mesh; material: THREE.ShaderMaterial } {
    const material = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      // Terrain in front of the moon should hide it, not be shone through.
      depthTest: true,
      uniforms: { uOpacity: { value: 0 }, uPhase: { value: 0.25 } },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uOpacity;
        uniform float uPhase;
        varying vec2 vUv;

        float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }

        void main() {
          vec2 uv = vUv - 0.5;
          float d = length(uv) * 2.0;
          if (d > 1.0) discard;

          // Sphere normal for the visible disc, used for the terminator.
          float z = sqrt(max(0.0, 1.0 - d * d));
          vec3 normal = normalize(vec3(uv * 2.0, z));

          // Phase: rotate the light direction around the disc.
          float angle = uPhase * 6.28318;
          vec3 lightDir = normalize(vec3(cos(angle), 0.25, sin(angle)));
          float lit = smoothstep(-0.08, 0.12, dot(normal, lightDir));

          // Maria: darker basalt patches.
          float mottle = hash(floor(uv * 14.0)) * 0.5 + hash(floor(uv * 30.0)) * 0.3;
          vec3 surface = mix(vec3(0.78, 0.77, 0.72), vec3(0.55, 0.55, 0.56), mottle * 0.55);

          // Soft limb so the disc doesn't have a hard alias edge.
          float edge = smoothstep(1.0, 0.94, d);
          gl_FragColor = vec4(surface * (0.06 + lit * 0.94), edge * uOpacity);
        }
      `
    });

    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material);
    mesh.frustumCulled = false;
    return { mesh, material };
  }

  /** The sun's disc with a soft chromatic bloom around it. */
  private buildSun(): { mesh: THREE.Mesh; material: THREE.ShaderMaterial } {
    const material = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      // A mountain between you and the sun should occlude the disc.
      depthTest: true,
      blending: THREE.AdditiveBlending,
      uniforms: { uOpacity: { value: 1 }, uColor: { value: new THREE.Color(0xfff2d8) } },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uOpacity;
        uniform vec3 uColor;
        varying vec2 vUv;
        void main() {
          vec2 uv = vUv - 0.5;
          float d = length(uv) * 2.0;
          if (d > 1.0) discard;
          // Hard disc, then a wide falloff for the atmospheric glow.
          float disc = smoothstep(0.16, 0.10, d);
          float glow = pow(max(0.0, 1.0 - d), 3.5) * 0.5;
          gl_FragColor = vec4(uColor, (disc + glow) * uOpacity);
        }
      `
    });

    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material);
    mesh.frustumCulled = false;
    return { mesh, material };
  }

  /**
   * Place and light everything for this frame.
   *
   * `nightFactor` is 1 in full dark. Stars appear before the Milky Way does —
   * the galactic band is genuinely faint and only shows once the sky is properly
   * black, which is what makes its appearance feel earned.
   */
  update(
    cameraPosition: THREE.Vector3,
    sunDirection: THREE.Vector3,
    sunColor: THREE.Color,
    nightFactor: number,
    cloudiness: number,
    elapsed: number
  ): void {
    // The whole sphere rides with the camera so it never gets closer.
    this.group.position.copy(cameraPosition);

    const clearSky = 1 - cloudiness * 0.85;
    const starVisibility = THREE.MathUtils.smoothstep(nightFactor, 0.15, 0.75) * clearSky;
    const galaxyVisibility = THREE.MathUtils.smoothstep(nightFactor, 0.55, 0.95) * clearSky;

    this.starMaterial.uniforms.uOpacity.value = starVisibility;
    this.starMaterial.uniforms.uTime.value = elapsed;
    this.milkyWayMaterial.uniforms.uOpacity.value = galaxyVisibility;
    this.stars.visible = starVisibility > 0.01;
    this.milkyWay.visible = galaxyVisibility > 0.01;

    // Slow axial rotation, so the sky wheels overnight.
    this.stars.rotation.y = elapsed * 0.004;
    this.milkyWay.rotation.y = elapsed * 0.004;

    // ── Sun ─────────────────────────────────────────────────────────────────
    const sunScale = SKY_RADIUS * 0.16;
    this.sun.position.copy(sunDirection).multiplyScalar(SKY_RADIUS * 0.96);
    this.sun.scale.setScalar(sunScale);
    this.sun.lookAt(this.group.position);
    (this.sunMaterial.uniforms.uColor.value as THREE.Color).copy(sunColor);
    // Fades as it sets, and dims under cloud.
    this.sunMaterial.uniforms.uOpacity.value =
      THREE.MathUtils.clamp(sunDirection.y * 3 + 0.25, 0, 1) * clearSky;
    this.sun.visible = this.sunMaterial.uniforms.uOpacity.value > 0.01;

    // ── Moon ────────────────────────────────────────────────────────────────
    // Opposite the sun, offset so it isn't a perfect anti-solar point.
    this.moon.position.set(-sunDirection.x, -sunDirection.y, -sunDirection.z);
    this.moon.position.applyAxisAngle(new THREE.Vector3(0, 1, 0), 0.6);
    this.moon.position.y += 0.28;
    this.moon.position.normalize().multiplyScalar(SKY_RADIUS * 0.94);
    this.moon.scale.setScalar(SKY_RADIUS * 0.055);
    this.moon.lookAt(this.group.position);
    this.moonMaterial.uniforms.uOpacity.value = starVisibility * 0.95;
    // Phase drifts slowly across nights.
    this.moonMaterial.uniforms.uPhase.value = (elapsed * 0.0015) % 1;
    this.moon.visible = this.moon.position.y > -SKY_RADIUS * 0.1 && starVisibility > 0.02;
  }

  dispose(): void {
    this.stars.geometry.dispose();
    this.starMaterial.dispose();
    this.milkyWay.geometry.dispose();
    this.milkyWayMaterial.dispose();
    this.moon.geometry.dispose();
    this.moonMaterial.dispose();
    this.sun.geometry.dispose();
    this.sunMaterial.dispose();
  }
}
