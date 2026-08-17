import * as THREE from "three";
import type { QualityPreset } from "../game/store";
import { OceanState, type OceanStateSample } from "./ocean/OceanState";
import { getPlanetaryState } from "./PlanetaryState";
import { CesiumBathymetryProvider } from "./ocean/CesiumBathymetryProvider";
import { CachedOceanDataProvider } from "./ocean/CachedOceanDataProvider";

const EARTH_RADIUS_METERS = 6_371_008.8;
const OUTER_RADIUS_METERS = 92_000;
const MASK_SIZE = 64;

function clamp255(value: number): number {
  return Math.max(0, Math.min(255, value));
}

/**
 * Globe-aligned near ocean made from concentric curved clipmap rings.
 *
 * The global ocean remains part of the Cesium globe. This renderer supplies
 * parallax, waves and reflection near the aircraft without translating a
 * finite square across the planet. Ring vertices follow Earth's curvature and
 * the outer rim fades before its last sample.
 */
export class OceanSystem {
  readonly mesh = new THREE.Group();
  readonly normalTexture: THREE.Texture;
  readonly state: OceanState;
  private readonly material: THREE.ShaderMaterial;
  private readonly geometries: THREE.BufferGeometry[] = [];
  private quality: QualityPreset;
  private latitude = 0;
  private longitude = 0;
  private lastStateUpdate = -Infinity;
  private currentState: OceanStateSample;
  private triangleCount = 0;
  private readonly planetaryState = getPlanetaryState();
  private readonly bathymetryProvider = new CesiumBathymetryProvider();
  private readonly oceanDataProvider = new CachedOceanDataProvider(
    undefined,
    undefined,
    undefined,
    this.planetaryState.liveEnvironment
  );
  private readonly oceanMask = this.planetaryState.oceanMask;
  private readonly semanticWater = this.planetaryState.semanticWater;
  private readonly maskData = new Uint8Array(MASK_SIZE * MASK_SIZE * 4);
  private readonly maskTexture = new THREE.DataTexture(
    this.maskData,
    MASK_SIZE,
    MASK_SIZE,
    THREE.RGBAFormat
  );
  private lastMaskLatitude = Number.NaN;
  private lastMaskLongitude = Number.NaN;
  private maskedCoverage = 0;
  private maskSource = "none";
  private semanticWaterRevision = -1;
  private observedSemanticWaterRevision = -1;
  private oceanMaskRevision = -1;
  private observedOceanMaskRevision = -1;
  private semanticWaterChangedElapsed = -Infinity;
  private lastObservationMilliseconds = Number.NaN;
  private velocityEastMetersPerSecond = 0;
  private velocityNorthMetersPerSecond = 0;

  constructor(quality: QualityPreset = "high") {
    this.quality = quality;
    this.state = this.planetaryState.ocean;
    this.bathymetryProvider.attach(this.state.bathymetry, this.oceanMask);
    this.state.appearance.setSampler(this.oceanDataProvider.appearanceSampler);
    this.state.physics.setSampler(this.oceanDataProvider.physicsSampler);
    this.normalTexture = this.buildNormalTexture();
    this.currentState = this.state.sampleAt(0, 0, Date.now() / 1_000);
    // Nearest plus conservative multi-sampling below prevents wet texels from
    // interpolating across a known coastline into a neighbouring land texel.
    this.maskTexture.minFilter = THREE.NearestFilter;
    this.maskTexture.magFilter = THREE.NearestFilter;
    this.maskTexture.wrapS = THREE.ClampToEdgeWrapping;
    this.maskTexture.wrapT = THREE.ClampToEdgeWrapping;
    this.maskTexture.needsUpdate = true;
    this.material = this.createMaterial();
    this.mesh.name = "planetary-ocean-clipmap";
    this.rebuildRings();
  }

  private rebuildRings(): void {
    for (const child of [...this.mesh.children]) this.mesh.remove(child);
    for (const geometry of this.geometries) geometry.dispose();
    this.geometries.length = 0;
    this.triangleCount = 0;

    const angularSegments = this.quality === "ultra" ? 192 : this.quality === "low" ? 64 : 128;
    const radialSegments = this.quality === "ultra" ? 18 : this.quality === "low" ? 6 : 11;
    const bands = [
      [0, 1_800],
      [1_650, 7_500],
      [7_100, 28_000],
      [26_500, OUTER_RADIUS_METERS]
    ] as const;
    bands.forEach(([innerRadius, outerRadius], index) => {
      const geometry = buildCurvedAnnulus(
        innerRadius,
        outerRadius,
        radialSegments,
        angularSegments
      );
      this.geometries.push(geometry);
      this.triangleCount += (geometry.index?.count ?? 0) / 3;
      const ring = new THREE.Mesh(geometry, this.material);
      ring.name = `ocean-ring-${index}`;
      ring.frustumCulled = true;
      ring.renderOrder = -2;
      ring.receiveShadow = true;
      this.mesh.add(ring);
    });
  }

  private createMaterial(): THREE.ShaderMaterial {
    const colour = this.currentState.appearance.linearRgb;
    return new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uAlpha: { value: 1 },
        uSunDirection: { value: new THREE.Vector3(-0.5, 0.7, 0.3) },
        uHorizonColour: { value: new THREE.Color(0x8fb5ca) },
        uDayFactor: { value: 1 },
        uDeepColour: { value: new THREE.Color(colour[0], colour[1], colour[2]) },
        uTurbidity: { value: this.currentState.appearance.turbidity },
        uWaveHeight: { value: this.currentState.physics.significantWaveHeightMeters },
        uWavePeriod: { value: this.currentState.physics.meanPeriodSeconds },
        uWaveDirection: { value: this.currentState.physics.meanDirectionRadians },
        uCurrent: {
          value: new THREE.Vector2(
            this.currentState.physics.currentEastMetersPerSecond,
            this.currentState.physics.currentNorthMetersPerSecond
          )
        },
        uDepthMeters: { value: this.currentState.bathymetry.depthMeters },
        uShoalingFactor: { value: this.currentState.physics.shoalingFactor },
        uNormalMap: { value: this.normalTexture },
        uOceanMask: { value: this.maskTexture }
      },
      vertexShader: `
        attribute float aRadius;
        uniform float uTime;
        uniform float uWaveHeight;
        uniform float uWavePeriod;
        uniform float uWaveDirection;
        uniform vec2 uCurrent;
        varying vec3 vWorldPosition;
        varying float vRadius;
        varying float vWave;
        varying vec2 vOceanUv;
        void main() {
          vec3 transformed = position;
          vec2 direction = vec2(sin(uWaveDirection), cos(uWaveDirection));
          vec2 crossDirection = vec2(-direction.y, direction.x);
          vec2 currentOffset = uCurrent * uTime;
          float periodScale = clamp(uWavePeriod / 8.0, 0.55, 1.8);
          float largeWave = sin(dot(transformed.xz - currentOffset, direction) * 0.011 / periodScale - uTime * 1.15 / periodScale);
          float crossWave = sin(dot(transformed.xz - currentOffset, crossDirection) * 0.024 - uTime * 1.8 + 1.7);
          float detail = sin((transformed.x + transformed.z) * 0.071 + uTime * 2.6);
          float distanceAttenuation = 1.0 - smoothstep(18000.0, 70000.0, aRadius);
          vWave = (largeWave * 0.58 + crossWave * 0.29 + detail * 0.13);
          vOceanUv = transformed.xz / ${OUTER_RADIUS_METERS * 2}.0 + 0.5;
          transformed.y += vWave * uWaveHeight * distanceAttenuation;
          vec4 world = modelMatrix * vec4(transformed, 1.0);
          vWorldPosition = world.xyz;
          vRadius = aRadius;
          gl_Position = projectionMatrix * viewMatrix * world;
        }
      `,
      fragmentShader: `
        uniform float uTime;
        uniform float uAlpha;
        uniform float uTurbidity;
        uniform float uWaveHeight;
        uniform float uWavePeriod;
        uniform float uWaveDirection;
        uniform float uDepthMeters;
        uniform float uShoalingFactor;
        uniform vec2 uCurrent;
        uniform vec3 uSunDirection;
        uniform vec3 uHorizonColour;
        uniform float uDayFactor;
        uniform vec3 uDeepColour;
        uniform sampler2D uNormalMap;
        uniform sampler2D uOceanMask;
        varying vec3 vWorldPosition;
        varying float vRadius;
        varying float vWave;
        varying vec2 vOceanUv;
        void main() {
          float oceanCoverage = texture2D(uOceanMask, vOceanUv).r;
          if (oceanCoverage < 0.004) discard;
          vec2 currentDrift = uCurrent * uTime * 0.0008;
          vec2 direction = vec2(sin(uWaveDirection), cos(uWaveDirection));
          vec2 crossDirection = vec2(-direction.y, direction.x);
          vec2 oriented = vec2(dot(vWorldPosition.xz, direction), dot(vWorldPosition.xz, crossDirection));
          float periodScale = clamp(uWavePeriod / 8.0, 0.55, 1.8);
          vec2 uvA = oriented * vec2(0.0042 / periodScale, 0.0061) + vec2(uTime * 0.018, -uTime * 0.012) - currentDrift;
          vec2 uvB = oriented.yx * vec2(0.0073, 0.0052) + vec2(-uTime * 0.011, uTime * 0.015) - currentDrift.yx;
          vec3 normalA = texture2D(uNormalMap, uvA).xyz * 2.0 - 1.0;
          vec3 normalB = texture2D(uNormalMap, uvB).xyz * 2.0 - 1.0;
          vec2 orientedSlope = vec2(normalA.x + normalB.y, normalA.y + normalB.x);
          vec2 worldSlope = direction * orientedSlope.x + crossDirection * orientedSlope.y;
          vec3 normal = normalize(vec3(worldSlope.x, 2.25, worldSlope.y));
          vec3 viewDirection = normalize(cameraPosition - vWorldPosition);
          float fresnel = pow(1.0 - max(0.0, dot(normal, viewDirection)), 3.0);
          vec3 halfVector = normalize(viewDirection + normalize(uSunDirection));
          float glint = pow(max(0.0, dot(normal, halfVector)), mix(95.0, 180.0, clamp(1.0 / periodScale, 0.0, 1.0))) * 1.35 * uDayFactor;
          vec3 shallow = mix(vec3(0.025, 0.23, 0.24), vec3(0.11, 0.22, 0.12), uTurbidity);
          float shallowAuthority = 1.0 - smoothstep(18.0, 180.0, uDepthMeters);
          vec3 colour = mix(uDeepColour, shallow, shallowAuthority * 0.72 + 0.08 + vWave * 0.035);
          vec3 reflectedSky = mix(uHorizonColour * 0.28, uHorizonColour, 0.25 + uDayFactor * 0.75);
          colour = mix(colour, reflectedSky, fresnel * 0.62) + glint;
          float steepness = uWaveHeight / max(1.0, uWavePeriod * uWavePeriod * 0.055);
          float foam = smoothstep(0.68, 1.0, vWave * 0.5 + 0.5)
            * smoothstep(0.08, 0.32, steepness * uShoalingFactor)
            * mix(0.14, 0.75, shallowAuthority);
          colour = mix(colour, mix(vec3(0.18, 0.22, 0.25), vec3(0.82, 0.9, 0.92), uDayFactor), foam);
          colour *= mix(0.16, 1.0, uDayFactor);
          float rim = 1.0 - smoothstep(78000.0, 92000.0, vRadius);
          gl_FragColor = vec4(colour, uAlpha * rim * oceanCoverage * 0.91);
        }
      `,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide
      // No `fog: true`. The scene always carries a FogExp2, and three responds to
      // that flag by writing three's own fog uniforms into the program — which
      // this shader never declares, so `refreshFogUniforms` threw on every frame
      // the ocean was visible and aborted the whole Three pass. Distance and
      // daylight response come from `uHorizonColour`, `uDayFactor` and the `rim`
      // fade in the fragment shader instead.
    });
  }

  /** Observer coordinates drive data fields; geometry remains render-local. */
  setObservationLocation(latitude: number, longitude: number): void {
    const now = performance.now();
    if (Number.isFinite(this.lastObservationMilliseconds)) {
      const dt = Math.max(0.001, (now - this.lastObservationMilliseconds) / 1_000);
      const east =
        (((longitude - this.longitude + 540) % 360) - 180) *
        111_320 *
        Math.max(0.05, Math.cos((latitude * Math.PI) / 180));
      const north = (latitude - this.latitude) * 111_132;
      const distance = Math.hypot(east, north);
      if (distance < 5_000 && dt < 2) {
        const blend = 1 - Math.exp(-dt / 2.5);
        this.velocityEastMetersPerSecond = THREE.MathUtils.lerp(
          this.velocityEastMetersPerSecond,
          east / dt,
          blend
        );
        this.velocityNorthMetersPerSecond = THREE.MathUtils.lerp(
          this.velocityNorthMetersPerSecond,
          north / dt,
          blend
        );
      } else {
        // A QA teleport is not a 20,000 km/s aircraft. Reset prediction so it
        // cannot create a request corridor across the entire planet.
        this.velocityEastMetersPerSecond = 0;
        this.velocityNorthMetersPerSecond = 0;
      }
    }
    this.lastObservationMilliseconds = now;
    this.latitude = latitude;
    this.longitude = longitude;
    this.bathymetryProvider.warm(latitude, longitude);
    this.oceanDataProvider.warm(
      latitude,
      longitude,
      this.velocityEastMetersPerSecond,
      this.velocityNorthMetersPerSecond
    );
    const moved =
      !Number.isFinite(this.lastMaskLatitude) ||
      Math.hypot(
        (latitude - this.lastMaskLatitude) * 111_132,
        (longitude - this.lastMaskLongitude) * 111_320 * Math.cos((latitude * Math.PI) / 180)
      ) > 8_000;
    if (moved) this.rebuildMask(latitude, longitude);
  }

  update(
    elapsed: number,
    sunDirection?: THREE.Vector3,
    horizonColour?: THREE.Color,
    dayFactor = 1
  ): void {
    this.material.uniforms.uTime.value = elapsed;
    if (sunDirection) {
      (this.material.uniforms.uSunDirection.value as THREE.Vector3).copy(sunDirection);
    }
    if (horizonColour) {
      (this.material.uniforms.uHorizonColour.value as THREE.Color).copy(horizonColour);
    }
    this.material.uniforms.uDayFactor.value = THREE.MathUtils.clamp(dayFactor, 0, 1);
    if (
      this.semanticWater.revision !== this.observedSemanticWaterRevision ||
      this.oceanMask.revision !== this.observedOceanMaskRevision
    ) {
      this.observedSemanticWaterRevision = this.semanticWater.revision;
      this.observedOceanMaskRevision = this.oceanMask.revision;
      this.semanticWaterChangedElapsed = elapsed;
    }
    if (
      (this.observedSemanticWaterRevision !== this.semanticWaterRevision ||
        this.observedOceanMaskRevision !== this.oceanMaskRevision) &&
      elapsed - this.semanticWaterChangedElapsed >= 1
    ) {
      this.semanticWaterRevision = this.observedSemanticWaterRevision;
      this.oceanMaskRevision = this.observedOceanMaskRevision;
      this.rebuildMask(this.latitude, this.longitude);
    }
    if (elapsed - this.lastStateUpdate > 2) {
      this.lastStateUpdate = elapsed;
      this.currentState = this.state.sampleAt(this.latitude, this.longitude, Date.now() / 1_000);
      const colour = this.currentState.appearance.linearRgb;
      (this.material.uniforms.uDeepColour.value as THREE.Color).setRGB(...colour);
      this.material.uniforms.uTurbidity.value = this.currentState.appearance.turbidity;
      this.material.uniforms.uWaveHeight.value =
        this.currentState.physics.significantWaveHeightMeters;
      this.material.uniforms.uWavePeriod.value = this.currentState.physics.meanPeriodSeconds;
      this.material.uniforms.uWaveDirection.value = this.currentState.physics.meanDirectionRadians;
      (this.material.uniforms.uCurrent.value as THREE.Vector2).set(
        this.currentState.physics.currentEastMetersPerSecond,
        this.currentState.physics.currentNorthMetersPerSecond
      );
      this.material.uniforms.uDepthMeters.value = this.currentState.bathymetry.depthMeters;
      this.material.uniforms.uShoalingFactor.value = this.currentState.physics.shoalingFactor;
    }
  }

  /** Blend into the global globe representation; no finite sheet is exposed. */
  setViewAltitude(altitudeMSL: number): void {
    const localWater = 1 - THREE.MathUtils.smoothstep(altitudeMSL, 18_000, 65_000);
    this.mesh.visible = localWater > 0.003 && this.maskedCoverage > 0;
    this.material.uniforms.uAlpha.value = localWater;
  }

  applyPreset(quality: QualityPreset): void {
    if (quality === this.quality) return;
    this.quality = quality;
    this.rebuildRings();
  }

  get sample(): OceanStateSample {
    return this.currentState;
  }

  get telemetry() {
    const dataProvider = this.oceanDataProvider.telemetry;
    return {
      localSurfaceTriangles: this.triangleCount,
      bathymetrySource: this.currentState.bathymetry.source,
      bathymetryDepthMeters: this.currentState.bathymetry.depthMeters,
      oceanColourSource: this.currentState.appearance.source,
      oceanColourValidTime: this.currentState.appearance.validTime,
      oceanColourFreshness: dataProvider.appearanceFreshness,
      oceanReflectance: {
        rrs443: this.currentState.appearance.rrs443,
        rrs560: this.currentState.appearance.rrs560,
        rrs665: this.currentState.appearance.rrs665
      },
      waveSource: this.currentState.physics.source,
      waveValidTime: this.currentState.physics.waveValidTime ?? this.currentState.physics.validTime,
      waveFreshness: dataProvider.waveFreshness,
      currentValidTime: this.currentState.physics.currentValidTime,
      currentFreshness: dataProvider.currentFreshness,
      significantWaveHeightMeters: this.currentState.physics.significantWaveHeightMeters,
      meanWavePeriodSeconds: this.currentState.physics.meanPeriodSeconds,
      meanWaveDirectionRadians: this.currentState.physics.meanDirectionRadians,
      currentEastMetersPerSecond: this.currentState.physics.currentEastMetersPerSecond,
      currentNorthMetersPerSecond: this.currentState.physics.currentNorthMetersPerSecond,
      bathymetryCachedCells: this.bathymetryProvider.cachedCellCount,
      bathymetryProvider: this.bathymetryProvider.telemetry,
      maskCoverage: this.maskedCoverage,
      maskSource: this.maskSource,
      oceanDataProvider: dataProvider
    };
  }

  private buildNormalTexture(): THREE.Texture {
    const size = 256;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const context = canvas.getContext("2d")!;
    const image = context.createImageData(size, size);
    const octaves = [
      { fx: 3, fy: 2, amp: 0.55, phase: 0 },
      { fx: -2, fy: 5, amp: 0.4, phase: 1.7 },
      { fx: 7, fy: 3, amp: 0.35, phase: 3.1 },
      { fx: 13, fy: 6, amp: 0.24, phase: 2.4 },
      { fx: -17, fy: 11, amp: 0.18, phase: 1.1 },
      { fx: 29, fy: -19, amp: 0.09, phase: 5.5 }
    ];
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const u = (x / size) * Math.PI * 2;
        const v = (y / size) * Math.PI * 2;
        let du = 0;
        let dv = 0;
        for (const octave of octaves) {
          const cosine = Math.cos(octave.fx * u + octave.fy * v + octave.phase) * octave.amp;
          du += cosine * octave.fx;
          dv += cosine * octave.fy;
        }
        const index = (y * size + x) * 4;
        image.data[index] = clamp255(128 - du * 9);
        image.data[index + 1] = clamp255(128 - dv * 9);
        image.data[index + 2] = 255;
        image.data[index + 3] = 255;
      }
    }
    context.putImageData(image, 0, 0);
    const texture = new THREE.CanvasTexture(canvas);
    texture.wrapS = THREE.RepeatWrapping;
    texture.wrapT = THREE.RepeatWrapping;
    return texture;
  }

  private rebuildMask(latitude: number, longitude: number): void {
    this.lastMaskLatitude = latitude;
    this.lastMaskLongitude = longitude;
    const longitudeScale = 111_320 * Math.max(0.05, Math.cos((latitude * Math.PI) / 180));
    let wet = 0;
    let strongestSource = "none";
    for (let y = 0; y < MASK_SIZE; y += 1)
      for (let x = 0; x < MASK_SIZE; x += 1) {
        const east = (((x + 0.5) / MASK_SIZE) * 2 - 1) * OUTER_RADIUS_METERS;
        const north = (((y + 0.5) / MASK_SIZE) * 2 - 1) * OUTER_RADIUS_METERS;
        const halfCell = OUTER_RADIUS_METERS / MASK_SIZE;
        const samples = [
          [0, 0],
          [-halfCell, -halfCell],
          [halfCell, -halfCell],
          [-halfCell, halfCell],
          [halfCell, halfCell]
        ].map(([offsetEast, offsetNorth]) =>
          this.oceanMask.sampleAt(
            latitude + (north + offsetNorth) / 111_132,
            longitude + (east + offsetEast) / longitudeScale
          )
        );
        const conservativeCoverage = Math.min(
          ...samples.map((sample) => sample.coverage * sample.confidence)
        );
        const sample = samples.reduce((best, candidate) =>
          candidate.confidence > best.confidence ? candidate : best
        );
        const coverage = Math.round(conservativeCoverage * 255);
        const offset = (y * MASK_SIZE + x) * 4;
        this.maskData[offset] = coverage;
        this.maskData[offset + 1] = coverage;
        this.maskData[offset + 2] = coverage;
        this.maskData[offset + 3] = 255;
        if (coverage > 0) {
          wet += 1;
          strongestSource = sample.source;
        }
      }
    this.maskedCoverage = wet / (MASK_SIZE * MASK_SIZE);
    this.maskSource = strongestSource;
    this.maskTexture.needsUpdate = true;
  }

  dispose(): void {
    for (const geometry of this.geometries) geometry.dispose();
    this.geometries.length = 0;
    this.material.dispose();
    this.normalTexture.dispose();
    this.maskTexture.dispose();
    this.mesh.clear();
  }
}

export function buildCurvedAnnulus(
  innerRadius: number,
  outerRadius: number,
  radialSegments: number,
  angularSegments: number
): THREE.BufferGeometry {
  const positions: number[] = [];
  const radii: number[] = [];
  const indices: number[] = [];
  for (let radial = 0; radial <= radialSegments; radial += 1) {
    const fraction = radial / radialSegments;
    const radius = THREE.MathUtils.lerp(innerRadius, outerRadius, fraction);
    const curvature = -(radius * radius) / (2 * EARTH_RADIUS_METERS);
    for (let angular = 0; angular <= angularSegments; angular += 1) {
      const angle = (angular / angularSegments) * Math.PI * 2;
      positions.push(Math.sin(angle) * radius, curvature, Math.cos(angle) * radius);
      radii.push(radius);
    }
  }
  const stride = angularSegments + 1;
  for (let radial = 0; radial < radialSegments; radial += 1) {
    for (let angular = 0; angular < angularSegments; angular += 1) {
      const first = radial * stride + angular;
      indices.push(first, first + stride, first + 1, first + 1, first + stride, first + stride + 1);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("aRadius", new THREE.Float32BufferAttribute(radii, 1));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();
  return geometry;
}
