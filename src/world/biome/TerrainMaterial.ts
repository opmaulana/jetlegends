import * as THREE from "three";

let detailTexture: THREE.Texture | null = null;

/**
 * A procedural grain texture used as terrain surface detail.
 *
 * Two octaves of value noise plus a fine speckle. It is deliberately neutral
 * grey with low contrast: it modulates the biome colour rather than replacing
 * it, so terrain keeps its palette while gaining surface texture.
 */
function getDetailTexture(): THREE.Texture {
  if (detailTexture) return detailTexture;

  const size = 512;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d")!;
  const image = ctx.createImageData(size, size);

  // Hash-based value noise, tileable by wrapping the lattice.
  const hash = (x: number, y: number) => {
    const n = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
    return n - Math.floor(n);
  };
  const smooth = (t: number) => t * t * (3 - 2 * t);
  const valueNoise = (x: number, y: number, period: number) => {
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    const xf = smooth(x - xi);
    const yf = smooth(y - yi);
    const wrap = (v: number) => ((v % period) + period) % period;
    const a = hash(wrap(xi), wrap(yi));
    const b = hash(wrap(xi + 1), wrap(yi));
    const c = hash(wrap(xi), wrap(yi + 1));
    const d = hash(wrap(xi + 1), wrap(yi + 1));
    return a + (b - a) * xf + (c - a) * yf + (a - b - c + d) * xf * yf;
  };

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const u = x / size;
      const v = y / size;
      let value = valueNoise(u * 8, v * 8, 8) * 0.6;
      value += valueNoise(u * 24, v * 24, 24) * 0.3;
      value += hash(x, y) * 0.1;

      const shade = Math.round(THREE.MathUtils.clamp(value, 0, 1) * 255);
      const index = (y * size + x) * 4;
      image.data[index] = shade;
      image.data[index + 1] = shade;
      image.data[index + 2] = shade;
      image.data[index + 3] = 255;
    }
  }

  ctx.putImageData(image, 0, 0);
  detailTexture = new THREE.CanvasTexture(canvas);
  detailTexture.wrapS = THREE.RepeatWrapping;
  detailTexture.wrapT = THREE.RepeatWrapping;
  detailTexture.colorSpace = THREE.NoColorSpace;
  detailTexture.anisotropy = 4;
  return detailTexture;
}


/**
 * Terrain material: a standard PBR material with **triplanar** detail texturing
 * patched in.
 *
 * Terrain chunks have no useful UVs — they are displaced planes, so any planar
 * UV mapping smears badly on cliffs and mesas, exactly where detail matters
 * most. Triplanar sampling projects the detail texture along all three world
 * axes and blends by the surface normal, which stays stable on vertical faces.
 *
 * Two scales are sampled: a fine one for close-range grain and a much larger
 * one to break up the obvious repetition of the fine tile at distance.
 */
let emptyHydrologyTexture: THREE.DataArrayTexture | null = null;
let emptySurfaceTexture: THREE.DataTexture | null = null;

interface TerrainShaderRuntime {
  shader: { uniforms: Record<string, { value: unknown }> } | null;
  surfaceTexture: THREE.Texture | null;
  surfaceBlend: number;
}

function getEmptySurfaceTexture(): THREE.DataTexture {
  if (emptySurfaceTexture) return emptySurfaceTexture;
  emptySurfaceTexture = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);
  emptySurfaceTexture.colorSpace = THREE.SRGBColorSpace;
  emptySurfaceTexture.needsUpdate = true;
  return emptySurfaceTexture;
}

function getEmptyHydrologyTexture(): THREE.DataArrayTexture {
  if (emptyHydrologyTexture) return emptyHydrologyTexture;
  emptyHydrologyTexture = new THREE.DataArrayTexture(
    new Uint8Array(new ArrayBuffer(2)),
    1,
    1,
    1
  );
  emptyHydrologyTexture.format = THREE.RGFormat;
  emptyHydrologyTexture.type = THREE.UnsignedByteType;
  emptyHydrologyTexture.needsUpdate = true;
  return emptyHydrologyTexture;
}

export function createTerrainMaterial(
  hydrologyTexture?: THREE.DataArrayTexture
): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.95,
    metalness: 0.0
  });
  const runtime: TerrainShaderRuntime = { shader: null, surfaceTexture: null, surfaceBlend: 0 };
  material.userData.terrainShaderRuntime = runtime;
  material.onBeforeCompile = (shader) => {
    runtime.shader = shader;
    shader.uniforms.uDetailMap = { value: getDetailTexture() };
    shader.uniforms.uDetailScale = { value: 0.06 };
    shader.uniforms.uMacroScale = { value: 0.0035 };
    shader.uniforms.uDetailStrength = { value: 0.34 };
    shader.uniforms.uHydrologyMap = { value: hydrologyTexture ?? getEmptyHydrologyTexture() };
    shader.uniforms.uHydrologyEnabled = { value: hydrologyTexture ? 1 : 0 };
    shader.uniforms.uSurfaceMap = { value: runtime.surfaceTexture ?? getEmptySurfaceTexture() };
    shader.uniforms.uSurfaceBlend = { value: runtime.surfaceBlend };
    shader.uniforms.uSurfaceTexel = { value: new THREE.Vector2(1 / 256, 1 / 256) };

    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        `#include <common>
        attribute vec3 aTerrain;
        attribute float aAridity;
        attribute vec3 aHydroPixel;
        attribute vec2 aSurfaceUv;
        varying vec3 vTerrainWorldPos;
        varying vec3 vTerrainWorldNormal;
        varying vec3 vTerrainSignal;
        varying float vTerrainAridity;
        varying vec3 vHydroPixel;
        varying vec2 vSurfaceUv;`
      )
      .replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
        vTerrainWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
        vTerrainWorldNormal = normalize(mat3(modelMatrix) * objectNormal);
        vTerrainSignal = aTerrain;
        vTerrainAridity = aAridity;
        vHydroPixel = aHydroPixel;
        vSurfaceUv = aSurfaceUv;`
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        `#include <common>
        uniform sampler2D uDetailMap;
        uniform float uDetailScale;
        uniform float uMacroScale;
        uniform float uDetailStrength;
        uniform highp sampler2DArray uHydrologyMap;
        uniform float uHydrologyEnabled;
        uniform sampler2D uSurfaceMap;
        uniform float uSurfaceBlend;
        uniform vec2 uSurfaceTexel;
        varying vec3 vTerrainWorldPos;
        varying vec3 vTerrainWorldNormal;
        varying vec3 vTerrainSignal;
        varying float vTerrainAridity;
        varying vec3 vHydroPixel;
        varying vec2 vSurfaceUv;

        // Fine-detail sample, shared between the colour and roughness stages.
        // three's chunks declare roughnessFactor well after <color_fragment>, so
        // the two effects have to be injected at different points and pass the
        // value through a file-scope global rather than a local.
        float terrainFineDetail;
        float terrainSurfaceRoughness;

        // Blend three axis-aligned projections by the surface normal.
        float triplanarDetail(vec3 worldPos, vec3 normal, float scale) {
          vec3 blend = abs(normal);
          blend = pow(blend, vec3(4.0));
          blend /= max(blend.x + blend.y + blend.z, 0.0001);
          float xProjection = texture2D(uDetailMap, worldPos.zy * scale).r;
          float yProjection = texture2D(uDetailMap, worldPos.xz * scale).r;
          float zProjection = texture2D(uDetailMap, worldPos.xy * scale).r;
          return xProjection * blend.x + yProjection * blend.y + zProjection * blend.z;
        }

        float terrainSeaLevelTemp(float latitude) {
          float t = min(abs(latitude), 90.0) / 90.0;
          return 27.0 - 52.0 * t * t;
        }

        float terrainSnowLine(float latitude) {
          return max(0.0, (terrainSeaLevelTemp(latitude) + 5.0) / 0.0065);
        }

        float terrainTreeLine(float latitude) {
          float a = min(abs(latitude), 90.0);
          float summerBoost = 2.0 + 8.0 * smoothstep(15.0, 65.0, a);
          return max(0.0, (terrainSeaLevelTemp(latitude) + summerBoost - 10.0) / 0.0065);
        }`
      )
      .replace(
        "#include <color_fragment>",
        `#include <color_fragment>
        {
          vec3 n = normalize(vTerrainWorldNormal);
          terrainFineDetail = triplanarDetail(vTerrainWorldPos, n, uDetailScale);
          float macro = triplanarDetail(vTerrainWorldPos, n, uMacroScale);
          float canopy = triplanarDetail(vTerrainWorldPos, n, 0.04);
          float elev = vTerrainSignal.x;
          float slope = max(0.0, vTerrainSignal.y);
          float latitude = vTerrainSignal.z;
          float transitionNoise = (macro - 0.5) * 180.0 + (terrainFineDetail - 0.5) * 35.0;
          float snowLine = terrainSnowLine(latitude);
          float treeLine = terrainTreeLine(latitude);

          // Snow retreats from cliffs and favours pole-facing aspects. In the
          // local ENU frame +Z is north, so the hemisphere sign converts that
          // into the colder/pole-facing direction on both halves of Earth.
          float poleAspect = clamp(0.85 + 0.22 * sign(latitude) * n.z, 0.6, 1.1);
          float snow = smoothstep(
            snowLine - 180.0 + transitionNoise,
            snowLine + 220.0 + transitionNoise,
            elev
          );
          snow *= 1.0 - smoothstep(0.28, 0.85, slope);
          snow *= poleAspect;

          float gentle = 1.0 - smoothstep(0.35, 0.72, slope);
          float belowTrees = 1.0 - smoothstep(treeLine - 180.0, treeLine + 220.0, elev + transitionNoise);
          float moisture = 1.0 - vTerrainAridity;
          float forest = belowTrees * smoothstep(0.34, 0.62, moisture) * gentle;
          float desert = smoothstep(0.62, 0.84, vTerrainAridity) * gentle;
          float alpineRock = smoothstep(treeLine - 120.0, treeLine + 500.0, elev - transitionNoise);
          alpineRock *= 1.0 - smoothstep(snowLine - 150.0, snowLine + 150.0, elev);
          float rock = max(smoothstep(0.38, 0.82, slope), alpineRock * 0.72);
          float beach = smoothstep(-1.0, 2.5, elev) * (1.0 - smoothstep(15.0, 28.0, elev));
          beach *= 1.0 - smoothstep(0.14, 0.32, slope);
          float lakebed = 1.0 - smoothstep(-2.0, 0.5, elev);

          vec3 grassColor = vec3(0.30, 0.43, 0.20);
          vec3 desertColor = vec3(0.68, 0.55, 0.34);
          vec3 forestColor = vec3(0.105, 0.275, 0.115);
          vec3 rockColor = vec3(0.42, 0.40, 0.37);
          vec3 snowColor = vec3(0.96, 0.975, 0.99);
          vec3 beachColor = vec3(0.76, 0.71, 0.52);
          vec3 lakebedColor = vec3(0.075, 0.20, 0.29);

          vec3 surface = mix(grassColor, desertColor, desert);
          // Canopy-sized variation reads as crowns and clearings at cruise
          // altitude without paying for geometry outside the near field.
          vec3 canopyJitter = vec3(0.90 + canopy * 0.16, 0.91 + macro * 0.18, 0.88 + canopy * 0.12);
          surface = mix(surface, forestColor * canopyJitter, forest);
          surface = mix(surface, rockColor, rock);
          surface = mix(surface, snowColor, clamp(snow, 0.0, 1.0));
          surface = mix(surface, beachColor, beach);
          surface = mix(surface, lakebedColor, lakebed);

          // Observed Sentinel-2 colour is the primary surface once it arrives.
          // Climate classification stays underneath as a seamless offline and
          // loading fallback; DEM hillshade and hydrology remain independent.
          vec2 safeSurfaceUv = clamp(vSurfaceUv, uSurfaceTexel * 0.65, vec2(1.0) - uSurfaceTexel * 0.65);
          vec3 observedSurface = texture2D(uSurfaceMap, safeSurfaceUv).rgb;
          vec3 observedBlur = (
            texture2D(uSurfaceMap, safeSurfaceUv + vec2(uSurfaceTexel.x, 0.0)).rgb +
            texture2D(uSurfaceMap, safeSurfaceUv - vec2(uSurfaceTexel.x, 0.0)).rgb +
            texture2D(uSurfaceMap, safeSurfaceUv + vec2(0.0, uSurfaceTexel.y)).rgb +
            texture2D(uSurfaceMap, safeSurfaceUv - vec2(0.0, uSurfaceTexel.y)).rgb
          ) * 0.25;
          // Mild unsharp masking restores relief and urban edges lost during
          // reprojection without inventing land-cover colours.
          observedSurface = clamp(observedSurface * 1.18 - observedBlur * 0.18, 0.0, 1.0);
          observedSurface = pow(max(observedSurface, vec3(0.0)), vec3(0.94));
          float observedLuma = dot(observedSurface, vec3(0.2126, 0.7152, 0.0722));
          observedSurface = mix(vec3(observedLuma), observedSurface, 1.08);
          float observedBlend = uSurfaceBlend * uSurfaceBlend * (3.0 - 2.0 * uSurfaceBlend);
          surface = mix(surface, observedSurface, observedBlend);

          // Regional RG8 hydrology is addressed from global z12 Mercator
          // pixels, so every terrain LOD reaches the same source texel. Layers
          // use a stable hash shared with HydrologyField; the replicated border
          // lets linear filtering cross the final cell without a hard seam.
          vec2 regionId = floor(vHydroPixel.xy / 1024.0);
          vec2 localHydro = vHydroPixel.xy - regionId * 1024.0;
          float hydroLayer = mod(regionId.x * 7.0 + regionId.y * 11.0, 13.0);
          vec2 hydroUv = (localHydro + 1.5) / 1026.0;
          vec2 hydro = texture(uHydrologyMap, vec3(hydroUv, hydroLayer)).rg;
          float wet = max(smoothstep(0.002, 0.018, hydro.r), smoothstep(0.002, 0.014, hydro.g));
          wet *= vHydroPixel.z * uHydrologyEnabled;
          wet *= 1.0 - smoothstep(snowLine - 100.0, snowLine + 180.0, elev);
          surface = mix(surface, vec3(0.045, 0.19, 0.25), wet * 0.72);

          // Incoming vertex colour is the preserved baked hillshade.
          float hillshade = diffuseColor.r;
          // Satellite pixels already contain illumination. Retain only enough
          // DEM shading to make relief respond coherently to the 3D geometry.
          hillshade = mix(hillshade, 0.55 + hillshade * 0.45, observedBlend);
          float detail = (
            (terrainFineDetail - 0.5) * uDetailStrength +
            (macro - 0.5) * uDetailStrength * 1.25
          ) * mix(1.0, 0.28, observedBlend);
          diffuseColor.rgb = surface * hillshade * clamp(1.0 + detail, 0.58, 1.42);
          terrainSurfaceRoughness = mix(0.12, 0.0, snow) - lakebed * 0.18 + rock * 0.04;
        }`
      )
      .replace(
        "#include <roughnessmap_fragment>",
        `#include <roughnessmap_fragment>
        // Rougher where the fine grain is dark, so light catches unevenly.
        roughnessFactor = clamp(
          roughnessFactor + (terrainFineDetail - 0.5) * 0.25 + terrainSurfaceRoughness,
          0.32,
          1.0
        );`
      );
  };

  // Anything that patches a shader needs a distinct cache key, or three will
  // reuse another material's compiled program and silently drop the patch.
  material.customProgramCacheKey = () => "terrain-real-surface-v6";

  return material;
}

/** Select the surface texture for the mesh about to be rendered. */
export function bindTerrainSurfaceTexture(
  material: THREE.MeshStandardMaterial,
  texture: THREE.Texture | null,
  blend = texture ? 1 : 0
): void {
  const runtime = material.userData.terrainShaderRuntime as TerrainShaderRuntime | undefined;
  if (runtime) {
    runtime.surfaceTexture = texture;
    runtime.surfaceBlend = texture ? THREE.MathUtils.clamp(blend, 0, 1) : 0;
  }
  const uniforms = runtime?.shader?.uniforms;
  if (!uniforms) return;
  uniforms.uSurfaceMap.value = texture ?? getEmptySurfaceTexture();
  uniforms.uSurfaceBlend.value = runtime?.surfaceBlend ?? 0;
}

export function disposeTerrainDetailTexture(): void {
  detailTexture?.dispose();
  detailTexture = null;
}
