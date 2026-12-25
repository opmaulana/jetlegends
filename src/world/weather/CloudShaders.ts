import { LOOK_GRADE_GLSL } from "../../game/postfx/LookGrade";

/**
 * GLSL for the volumetric cloud field.
 *
 * Every cloud material compiles in one of two modes:
 *
 * - inline (no define): straight-alpha output into whatever framebuffer the
 *   overlay is drawing, depth tested against the overlay's opaque geometry.
 *   The fallback for contexts that cannot render to float targets.
 * - `CLOUD_OFFSCREEN`: premultiplied output into a reduced-resolution MRT
 *   target, colour in attachment 0 and alpha-weighted view depth in
 *   attachment 1. Rays stop at the occluder depth instead of being depth
 *   tested, so a cloud enclosing the aircraft veils it by exactly the cloud
 *   in front of it.
 *
 * Colours are display-referred in both modes: the overlay applies no tone
 * mapping to raw shaders, and the clouds were tuned that way.
 */

const OUTPUTS = /* glsl */ `
  #ifdef CLOUD_OFFSCREEN
  uniform sampler2D uOccluderDepth;
  uniform vec3 uCameraForward;
  layout(location = 0) out vec4 outColor;
  layout(location = 1) out vec4 outDepth;
  #else
  out vec4 outColor;
  #endif
`;

/** Interleaved gradient noise: blue-ish per-pixel offsets that a temporal filter converges quickly. */
const NOISE = /* glsl */ `
  float hash12(vec2 point) {
    vec3 p = fract(vec3(point.xyx) * 0.1031);
    p += dot(p, p.yzx + 33.33);
    return fract((p.x + p.y) * p.z);
  }

  float stepJitter(vec2 fragCoord, float frame) {
    #ifdef CLOUD_OFFSCREEN
    float ign = fract(52.9829189 * fract(dot(fragCoord, vec2(0.06711056, 0.00583715))));
    return fract(ign + frame * 0.61803398875) - 0.5;
    #else
    return hash12(fragCoord + frame) - 0.5;
    #endif
  }
`;

export const cloudVolumeVertexShader = /* glsl */ `
  precision highp float;

  in vec3 position;
  uniform mat4 modelMatrix;
  uniform mat4 modelViewMatrix;
  uniform mat4 projectionMatrix;
  uniform vec3 uCameraPosition;

  out vec3 vOrigin;
  out vec3 vDirection;
  out float vFogDepth;

  void main() {
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    vOrigin = vec3(inverse(modelMatrix) * vec4(uCameraPosition, 1.0));
    vDirection = position - vOrigin;
    vFogDepth = -mvPosition.z;
    gl_Position = projectionMatrix * mvPosition;
  }
`;

export const cloudVolumeFragmentShader = /* glsl */ `
  precision highp float;
  precision highp sampler3D;

  in vec3 vOrigin;
  in vec3 vDirection;
  in float vFogDepth;

  uniform mat4 modelMatrix;
  uniform sampler3D uDensityMap;
  uniform vec3 uSunDirection;
  uniform vec3 uSunColor;
  uniform vec3 uShadowColor;
  uniform vec3 uAmbientColor;
  uniform vec3 uFogColor;
  uniform float uFogDensity;
  uniform float uThreshold;
  uniform float uRange;
  uniform float uExtinction;
  uniform float uOpacity;
  uniform float uSteps;
  uniform float uFrame;
  uniform float uPhaseForward;
  uniform float uPhaseBack;
  uniform float uSilverLining;
  uniform float uBaseDarkening;
  uniform float uErosion;
  /** Domain-warp displacement, in volume units. Larger = more contorted. */
  uniform float uWarp;

  ${OUTPUTS}
  ${NOISE}

  vec2 hitBox(vec3 origin, vec3 direction) {
    const vec3 boxMin = vec3(-0.5);
    const vec3 boxMax = vec3(0.5);
    vec3 inverseDirection = 1.0 / direction;
    vec3 t0 = (boxMin - origin) * inverseDirection;
    vec3 t1 = (boxMax - origin) * inverseDirection;
    vec3 nearPoint = min(t0, t1);
    vec3 farPoint = max(t0, t1);
    return vec2(
      max(nearPoint.x, max(nearPoint.y, nearPoint.z)),
      min(farPoint.x, min(farPoint.y, farPoint.z))
    );
  }

  float densityAt(vec3 coordinate) {
    // ── Domain warp ─────────────────────────────────────────────────────────
    // The single most effective thing that separates a cloud from a blob. The
    // sample position is displaced by a low-frequency read of the same volume
    // before the shape is read, which bends the envelope's contours into
    // themselves: lobes lean and overhang, the silhouette stops being an
    // ellipsoid with noise subtracted from it, and no two directions through
    // the cloud look alike. One extra texture fetch buys all of it.
    vec3 warpSample = texture(uDensityMap, coordinate * 0.42 + vec3(0.31, 0.17, 0.53)).gba;
    vec3 warped = coordinate + (warpSample - 0.5) * uWarp;

    vec4 noise = texture(uDensityMap, warped);
    // Large Perlin billows minus high-frequency erosion: the edge breaks into
    // cauliflower lobes without spending five FBM octaves per ray step. Both
    // erosion bands bite a little harder than a plain subtraction would, so
    // the boundary shreds instead of fading uniformly to nothing.
    float erosion = max(0.0, noise.g - 0.44) * 0.42
      + max(0.0, noise.b - 0.50) * 0.26;
    float source = max(0.0, noise.r - erosion * uErosion);
    return smoothstep(uThreshold - uRange, uThreshold + uRange, source);
  }

  float henyeyGreenstein(float cosTheta, float g) {
    float g2 = g * g;
    return (1.0 - g2) /
      (12.56636 * pow(max(0.001, 1.0 + g2 - 2.0 * g * cosTheta), 1.5));
  }

  void main() {
    vec3 rayDirection = normalize(vDirection);
    vec2 bounds = hitBox(vOrigin, rayDirection);
    if (bounds.x > bounds.y) discard;
    bounds.x = max(bounds.x, 0.0);
    // World metres per unit of local ray parameter (boxes are scaled non-uniformly).
    vec3 worldStep = mat3(modelMatrix) * rayDirection;
    float worldPerLocal = length(worldStep);

    #ifdef CLOUD_OFFSCREEN
    // Stop at the nearest opaque overlay geometry (the aircraft).
    float cosView = max(1e-4, dot(worldStep / worldPerLocal, uCameraForward));
    float occluderView = texelFetch(uOccluderDepth, ivec2(gl_FragCoord.xy), 0).r;
    bounds.y = min(bounds.y, occluderView / cosView / worldPerLocal);
    if (bounds.x >= bounds.y) discard;
    #endif

    float stepSize = (bounds.y - bounds.x) / max(1.0, uSteps);
    float t = bounds.x + stepJitter(gl_FragCoord.xy, uFrame) * stepSize;
    vec3 sunDirection = normalize(uSunDirection);
    float cosTheta = dot(-rayDirection, sunDirection);
    float phase = henyeyGreenstein(cosTheta, uPhaseForward) * 0.7
      + henyeyGreenstein(cosTheta, uPhaseBack) * 0.3;

    vec3 accumulated = vec3(0.0);
    float transmittance = 1.0;
    float weightedT = 0.0;

    for (int stepIndex = 0; stepIndex < 64; stepIndex += 1) {
      if (float(stepIndex) >= uSteps || transmittance < 0.025) break;
      vec3 coordinate = vOrigin + rayDirection * t + 0.5;
      float density = densityAt(coordinate);

      if (density > 0.002) {
        // Two short probes toward the sun approximate self-shadowing. This is
        // what gives the volume a silver edge, bright towers and a genuinely
        // shaded underside rather than one flat translucent colour.
        float lightMass = densityAt(coordinate + sunDirection * 0.035)
          + densityAt(coordinate + sunDirection * 0.085) * 0.7;
        float directLight = exp(-lightMass * 1.9);
        // Beer-powder lighting keeps thin edges luminous while thick cores
        // absorb light. The two-lobe phase term adds the strong forward glow
        // and softer backscatter characteristic of water/ice clouds.
        float beer = exp(-lightMass * uExtinction * 0.14);
        float powder = 1.0 - exp(-density * 5.0);
        float silver = phase * powder * uSilverLining * 7.5;
        float baseLift = mix(1.0 - uBaseDarkening, 1.0, smoothstep(0.08, 0.72, coordinate.y));
        float lighting = (0.2 + directLight * beer * 0.68 + silver) * baseLift;
        vec3 sampleColor = mix(uShadowColor, uSunColor, clamp(lighting, 0.0, 1.15));
        sampleColor = mix(sampleColor, uAmbientColor, 0.12);

        // Beer-Lambert extinction along the view ray.
        float sampleAlpha = 1.0 - exp(-density * uExtinction * stepSize);
        float weight = transmittance * sampleAlpha;
        accumulated += weight * sampleColor;
        weightedT += weight * t;
        transmittance *= 1.0 - sampleAlpha;
      }

      t += stepSize;
    }

    float coverage = 1.0 - transmittance;
    float alpha = coverage * uOpacity;
    if (alpha < 0.004) discard;

    // Match the scene's exponential-squared aerial perspective.
    float fogAmount = 1.0 - exp(-uFogDensity * uFogDensity * vFogDepth * vFogDepth);
    vec3 color = accumulated / max(0.001, coverage);
    color = mix(color, uFogColor, clamp(fogAmount, 0.0, 1.0));

    #ifdef CLOUD_OFFSCREEN
    float meanDistance = weightedT / max(1e-4, coverage) * worldPerLocal;
    float viewDepth = meanDistance * cosView;
    outColor = vec4(color * alpha, alpha);
    outDepth = vec4(viewDepth * alpha, 0.0, 0.0, alpha);
    #else
    outColor = vec4(color, alpha);
    #endif
  }
`;

export const cloudDeckVertexShader = /* glsl */ `
  precision highp float;

  in vec3 position;
  in vec2 uv;
  uniform mat4 modelViewMatrix;
  uniform mat4 projectionMatrix;
  uniform float uRadius;

  out vec2 vUv;
  out float vViewDepth;

  void main() {
    vUv = uv;
    vec3 curvedPosition = position;
    // The deck is tangent at the aircraft. Bow its distant vertices down to the
    // same Earth curvature as Cesium so the cloud horizon follows the globe.
    curvedPosition.z -= dot(position.xy, position.xy)
      * uRadius * uRadius / (2.0 * 6378137.0);
    vec4 mvPosition = modelViewMatrix * vec4(curvedPosition, 1.0);
    vViewDepth = -mvPosition.z;
    gl_Position = projectionMatrix * mvPosition;
  }
`;

export const cloudDeckFragmentShader = /* glsl */ `
  precision highp float;

  in vec2 vUv;
  in float vViewDepth;
  uniform vec3 uLightColor;
  uniform vec3 uShadowColor;
  uniform vec2 uOffset;
  uniform float uLowCoverage;
  uniform float uMidCoverage;
  uniform float uHighCoverage;
  uniform float uOpacity;
  uniform float uScale;
  uniform float uSoftness;
  uniform sampler2D uObservationMap;
  uniform float uObservationWeight;

  ${OUTPUTS}

  float hash21(vec2 point) {
    point = fract(point * vec2(123.34, 456.21));
    point += dot(point, point + 45.32);
    return fract(point.x * point.y);
  }

  float valueNoise(vec2 point) {
    vec2 cell = floor(point);
    vec2 fraction = fract(point);
    fraction = fraction * fraction * (3.0 - 2.0 * fraction);
    return mix(
      mix(hash21(cell), hash21(cell + vec2(1.0, 0.0)), fraction.x),
      mix(hash21(cell + vec2(0.0, 1.0)), hash21(cell + 1.0), fraction.x),
      fraction.y
    );
  }

  float fbm(vec2 point) {
    float value = 0.0;
    float amplitude = 0.55;
    mat2 rotation = mat2(0.8, -0.6, 0.6, 0.8);
    for (int octave = 0; octave < 4; octave += 1) {
      value += valueNoise(point) * amplitude;
      point = rotation * point * 2.03 + 13.7;
      amplitude *= 0.5;
    }
    return value;
  }

  void main() {
    #ifdef CLOUD_OFFSCREEN
    if (vViewDepth > texelFetch(uOccluderDepth, ivec2(gl_FragCoord.xy), 0).r) discard;
    #endif
    vec2 centred = vUv - 0.5;
    vec2 point = centred * uScale + uOffset;
    vec3 observedCoverage = texture(uObservationMap, vUv).rgb;
    float lowCoverage = mix(uLowCoverage, observedCoverage.r, uObservationWeight);
    float midCoverage = mix(uMidCoverage, observedCoverage.g, uObservationWeight);
    float highCoverage = mix(uHighCoverage, observedCoverage.b, uObservationWeight);

    // Low cumulus / stratocumulus: cellular towers with eroded cauliflower
    // edges. Mid cloud: broader, softer sheets. High cirrus: stretched,
    // filamentary ice patterns. One shader evaluates all three so the orbital
    // view remains a single draw call even when live weather occupies every
    // altitude band.
    float lowBroad = fbm(point * 1.18);
    float lowDetail = fbm(point * 3.15 - 9.3);
    float lowDensity = lowBroad * 0.74 + lowDetail * 0.26;
    float lowThreshold = mix(0.82, 0.49, lowCoverage);
    float lowCloud = smoothstep(
      lowThreshold - uSoftness,
      lowThreshold + uSoftness,
      lowDensity
    ) * smoothstep(0.01, 0.12, lowCoverage);
    lowCloud *= mix(0.5, 1.0, smoothstep(0.3, 0.82, lowDetail));

    float midBroad = fbm(point * 0.54 + vec2(19.7, -8.1));
    float midDetail = fbm(point * 1.22 - vec2(4.0, 23.0));
    float midDensity = midBroad * 0.86 + midDetail * 0.14;
    float midThreshold = mix(0.84, 0.47, midCoverage);
    float midCloud = smoothstep(
      midThreshold - uSoftness * 1.6,
      midThreshold + uSoftness * 1.6,
      midDensity
    ) * smoothstep(0.01, 0.12, midCoverage) * 0.82;

    vec2 cirrusPoint = vec2(point.x * 0.25 + point.y * 0.08, point.y * 2.7);
    float highBroad = fbm(cirrusPoint + vec2(43.0, 11.0));
    float highDetail = valueNoise(cirrusPoint * 3.4 - 7.0);
    float highDensity = highBroad * smoothstep(0.26, 0.78, highDetail);
    float highThreshold = mix(0.82, 0.42, highCoverage);
    float highCloud = smoothstep(
      highThreshold - uSoftness * 0.72,
      highThreshold + uSoftness * 0.72,
      highDensity
    ) * smoothstep(0.01, 0.12, highCoverage) * 0.66;

    float cloud = 1.0
      - (1.0 - lowCloud) * (1.0 - midCloud) * (1.0 - highCloud);
    float edge = 1.0 - smoothstep(0.42, 0.5, length(centred));
    float alpha = cloud * edge * uOpacity;
    if (alpha < 0.003) discard;
    float lighting = smoothstep(
      0.28,
      0.9,
      max(lowDensity * lowCloud, max(midDensity * midCloud, highDensity * highCloud))
    );
    vec3 color = mix(uShadowColor, uLightColor, lighting);
    color += uLightColor * highCloud * 0.12;

    #ifdef CLOUD_OFFSCREEN
    outColor = vec4(color * alpha, alpha);
    outDepth = vec4(vViewDepth * alpha, 0.0, 0.0, alpha);
    #else
    outColor = vec4(color, alpha);
    #endif
  }
`;

/** One oversized triangle covering clip space; `vUv` spans the viewport. */
export const fullScreenVertexShader = /* glsl */ `
  precision highp float;
  in vec3 position;
  out vec2 vUv;
  void main() {
    vUv = position.xy * 0.5 + 0.5;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

/**
 * Full-resolution occluder depth → reduced-resolution linear view depth.
 * Each output texel keeps the nearest occluder in its footprint, so a ray is
 * never marched through geometry that covers any part of its pixel.
 */
export const occluderDownsampleFragmentShader = /* glsl */ `
  precision highp float;
  uniform highp sampler2D uDepth;
  uniform vec2 uRatio;
  uniform float uNear;
  uniform float uFar;
  out vec4 outColor;

  float viewDepth(float depth) {
    if (depth >= 1.0) return 1e30;
    float ndc = depth * 2.0 - 1.0;
    return 2.0 * uNear * uFar / (uFar + uNear - ndc * (uFar - uNear));
  }

  void main() {
    ivec2 size = textureSize(uDepth, 0);
    ivec2 first = ivec2(floor(gl_FragCoord.xy - 0.5) * uRatio);
    ivec2 last = min(size - 1, ivec2(ceil((floor(gl_FragCoord.xy - 0.5) + 1.0) * uRatio)) - 1);
    float nearest = 1.0;
    for (int y = 0; y < 4; y += 1) {
      for (int x = 0; x < 4; x += 1) {
        ivec2 texel = min(first + ivec2(x, y), last);
        nearest = min(nearest, texelFetch(uDepth, texel, 0).r);
      }
    }
    outColor = vec4(viewDepth(nearest), 0.0, 0.0, 1.0);
  }
`;

/**
 * Temporal accumulation at cloud resolution. The current sample is
 * reprojected into the previous frame through its own alpha-weighted depth
 * and the wind drift since then; the history is clamped to the current 3×3
 * neighbourhood so disocclusion and parallax cannot ghost.
 */
export const cloudResolveFragmentShader = /* glsl */ `
  precision highp float;
  uniform sampler2D uCurrent;
  uniform sampler2D uCurrentDepth;
  uniform sampler2D uHistory;
  uniform mat4 uInverseViewProjectionRelative;
  uniform mat4 uPreviousViewProjectionRelative;
  uniform vec3 uCameraForward;
  uniform vec3 uCloudMotion;
  uniform float uHistoryWeight;
  in vec2 vUv;
  out vec4 outColor;

  void main() {
    ivec2 texel = ivec2(gl_FragCoord.xy);
    ivec2 last = textureSize(uCurrent, 0) - 1;
    vec4 current = texelFetch(uCurrent, texel, 0);
    vec4 low = current;
    vec4 high = current;
    for (int y = -1; y <= 1; y += 1) {
      for (int x = -1; x <= 1; x += 1) {
        vec4 neighbour = texelFetch(uCurrent, clamp(texel + ivec2(x, y), ivec2(0), last), 0);
        low = min(low, neighbour);
        high = max(high, neighbour);
      }
    }
    if (uHistoryWeight <= 0.0) {
      outColor = current;
      return;
    }
    vec2 depth = texelFetch(uCurrentDepth, texel, 0).ra;
    // Empty pixels reproject as distant sky: the clamp discards their history anyway.
    float view = depth.y > 0.01 ? depth.x / depth.y : 20000.0;
    vec4 farPoint = uInverseViewProjectionRelative * vec4(vUv * 2.0 - 1.0, 1.0, 1.0);
    vec3 direction = normalize(farPoint.xyz / farPoint.w);
    vec3 relative = direction * (view / max(1e-4, dot(direction, uCameraForward)));
    vec4 previous = uPreviousViewProjectionRelative * vec4(relative - uCloudMotion, 1.0);
    if (previous.w <= 0.0) {
      outColor = current;
      return;
    }
    vec2 previousUv = previous.xy / previous.w * 0.5 + 0.5;
    if (any(lessThan(previousUv, vec2(0.0))) || any(greaterThan(previousUv, vec2(1.0)))) {
      outColor = current;
      return;
    }
    vec4 history = clamp(texture(uHistory, previousUv), low, high);
    outColor = mix(current, history, uHistoryWeight);
  }
`;

/**
 * Upsample the resolved clouds over the overlay, premultiplied.
 *
 * Nearest-depth upsampling: where the four low-resolution texels agree with
 * this pixel's own occluder depth the clouds are filtered bilinearly; at a
 * silhouette the texel whose depth matches is taken alone, so the aircraft
 * edge stays sharp instead of growing a low-resolution halo.
 */
export const cloudCompositeFragmentShader = /* glsl */ `
  precision highp float;
  uniform sampler2D uClouds;
  uniform sampler2D uLowDepth;
  uniform highp sampler2D uFullDepth;
  uniform float uNear;
  uniform float uFar;
  /** The world's look grade (saturation, contrast, Purkinje), so clouds grade with the ground. */
  uniform vec3 uGrade;
  in vec2 vUv;
  out vec4 outColor;

  ${LOOK_GRADE_GLSL}

  float viewDepth(float depth) {
    if (depth >= 1.0) return 1e30;
    float ndc = depth * 2.0 - 1.0;
    return 2.0 * uNear * uFar / (uFar + uNear - ndc * (uFar - uNear));
  }

  void main() {
    float full = viewDepth(texture(uFullDepth, vUv).r);
    vec2 size = vec2(textureSize(uClouds, 0));
    vec2 position = vUv * size - 0.5;
    ivec2 base = ivec2(floor(position));
    ivec2 last = ivec2(size) - 1;
    float tolerance = 0.08 * max(full, 1.0);
    bool agrees = true;
    float bestError = 1e38;
    ivec2 best = clamp(base, ivec2(0), last);
    for (int i = 0; i < 4; i += 1) {
      ivec2 texel = clamp(base + ivec2(i & 1, i >> 1), ivec2(0), last);
      float error = abs(texelFetch(uLowDepth, texel, 0).r - full);
      if (error > tolerance) agrees = false;
      if (error < bestError) {
        bestError = error;
        best = texel;
      }
    }
    vec4 clouds = agrees ? texture(uClouds, vUv) : texelFetch(uClouds, best, 0);
    if (clouds.a > 0.0 && (uGrade.x != 1.0 || uGrade.y != 1.0 || uGrade.z > 0.0)) {
      // Cloud colours are display-referred and premultiplied: grade the
      // display-linear colour, as the world's post chain does after its curve.
      vec3 display = clouds.rgb / clouds.a;
      vec3 graded = jl_grade(pow(max(display, vec3(0.0)), vec3(2.2)), uGrade);
      clouds.rgb = pow(graded, vec3(1.0 / 2.2)) * clouds.a;
    }
    outColor = clouds;
  }
`;
