import * as THREE from "three";
import { getAtmosphericState } from "../world/AtmosphereModel";

/**
 * Space & High-Altitude Environment
 *
 * Controls high-altitude starfield visibility, Earth limb atmosphere glowing rim,
 * and space lighting transitions.
 */
export class SpaceEnvironment {
  readonly group = new THREE.Group();

  private readonly starPoints: THREE.Points;
  private readonly starMaterial: THREE.PointsMaterial;
  private readonly limbMesh: THREE.Mesh;
  private readonly limbMaterial: THREE.ShaderMaterial;

  constructor() {
    // 1. Procedural Starfield
    const starCount = 3500;
    const geometry = new THREE.BufferGeometry();
    const positions = new Float32Array(starCount * 3);
    const colors = new Float32Array(starCount * 3);
    const sizes = new Float32Array(starCount);

    const radius = 80000;
    for (let i = 0; i < starCount; i += 1) {
      // Uniform spherical point distribution
      const u = Math.random();
      const v = Math.random();
      const theta = u * 2.0 * Math.PI;
      const phi = Math.acos(2.0 * v - 1.0);

      positions[i * 3] = radius * Math.sin(phi) * Math.cos(theta);
      positions[i * 3 + 1] = radius * Math.cos(phi);
      positions[i * 3 + 2] = radius * Math.sin(phi) * Math.sin(theta);

      // Star temperature color variations (blue-white to warm yellow)
      const temp = Math.random();
      colors[i * 3] = 0.8 + temp * 0.2;
      colors[i * 3 + 1] = 0.85 + temp * 0.15;
      colors[i * 3 + 2] = 0.9 + (1.0 - temp) * 0.1;

      sizes[i] = 1.0 + Math.random() * 2.5;
    }

    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));

    this.starMaterial = new THREE.PointsMaterial({
      size: 2.5,
      vertexColors: true,
      transparent: true,
      opacity: 0.0,
      depthWrite: false,
      sizeAttenuation: false
    });

    this.starPoints = new THREE.Points(geometry, this.starMaterial);
    this.group.add(this.starPoints);

    // 2. Earth Atmospheric Limb Glow Ring (Shader)
    const limbGeo = new THREE.RingGeometry(6378137, 6478137, 64);
    this.limbMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uSunDir: { value: new THREE.Vector3(0, 1, 0) },
        uLimbColor: { value: new THREE.Color(0x4ca6ff) },
        uIntensity: { value: 0.0 }
      },
      vertexShader: `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform vec3 uSunDir;
        uniform vec3 uLimbColor;
        uniform float uIntensity;
        varying vec2 vUv;
        void main() {
          float rim = smoothstep(0.0, 1.0, vUv.x) * (1.0 - smoothstep(0.8, 1.0, vUv.x));
          gl_FragColor = vec4(uLimbColor, rim * uIntensity);
        }
      `,
      transparent: true,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      depthWrite: false
    });

    this.limbMesh = new THREE.Mesh(limbGeo, this.limbMaterial);
    this.limbMesh.rotation.x = Math.PI / 2;
    this.group.add(this.limbMesh);
  }

  /** Update star opacity and atmospheric limb based on camera altitude and sun direction */
  update(
    cameraPos: THREE.Vector3,
    sunDir: THREE.Vector3,
    dayFactor: number,
    altitudeMSL: number
  ): void {
    // Keep space environment centered on camera position
    this.group.position.copy(cameraPos);

    altitudeMSL = Math.max(0, altitudeMSL);

    // Dynamic star visibility:
    // At sea level (day): 0 opacity.
    // At night: 1 opacity.
    // In upper atmosphere (20km - 100km) during day: star visibility smoothly emerges as air thins out.
    const atmos = getAtmosphericState(altitudeMSL);
    const airDensityRatio = atmos.density / 1.225;

    // Atmospheric scattering obscures stars during the day
    const daylightObscuration = dayFactor * airDensityRatio;
    const targetStarOpacity = THREE.MathUtils.clamp(1.0 - daylightObscuration, 0.0, 1.0);

    this.starMaterial.opacity = THREE.MathUtils.lerp(this.starMaterial.opacity, targetStarOpacity, 0.1);

    // Limb glow intensity peaks at high altitude (near space)
    const limbIntensity = THREE.MathUtils.clamp((altitudeMSL - 15000) / 85000, 0, 1) * 0.8;
    this.limbMaterial.uniforms.uIntensity.value = limbIntensity;
    this.limbMaterial.uniforms.uSunDir.value.copy(sunDir);
  }

  dispose(): void {
    this.starPoints.geometry.dispose();
    this.starMaterial.dispose();
    this.limbMesh.geometry.dispose();
    this.limbMaterial.dispose();
    this.group.clear();
  }
}
