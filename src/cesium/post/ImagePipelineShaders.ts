import { LOOK_GRADE_GLSL } from "../../game/postfx/LookGrade";

/**
 * Shaders for the world's image pipeline: physically based bloom on scene
 * radiance, then the tone curve and the look grade.
 *
 * Bloom follows the downsample/upsample chain of Jimenez, "Next Generation
 * Post Processing in Call of Duty: Advanced Warfare" (SIGGRAPH 2014): a
 * 13-tap downsample whose bilinear taps cover 36 texels per output texel, a
 * Karis average on the first level so a single very bright texel cannot
 * flicker, and a 3x3 tent upsample that adds each level back on the way up.
 * Every level is half-float, so light keeps its intensity through the blur.
 */

const THIRTEEN_TAPS = /* glsl */ `
  uniform sampler2D colorTexture;
  uniform vec2 colorTextureDimensions;
  in vec2 v_textureCoordinates;

  vec3 jl_tap(vec2 offset) {
    vec3 color = texture(colorTexture, v_textureCoordinates + offset).rgb;
    // The sun disc and specular glints can exceed what half floats hold, and a
    // NaN from any one source would spread through the whole chain.
    if (any(isnan(color)) || any(isinf(color))) return vec3(0.0);
    return min(color, vec3(64.0));
  }

  // The five overlapping 2x2 groups of the 13-tap pattern, each an average of
  // four bilinear taps: the centre box, then the four corner boxes.
  void jl_groups(out vec3 groups[5]) {
    vec2 t = 1.0 / colorTextureDimensions;
    vec3 a = jl_tap(t * vec2(-2.0, 2.0));
    vec3 b = jl_tap(t * vec2(0.0, 2.0));
    vec3 c = jl_tap(t * vec2(2.0, 2.0));
    vec3 d = jl_tap(t * vec2(-2.0, 0.0));
    vec3 e = jl_tap(vec2(0.0));
    vec3 f = jl_tap(t * vec2(2.0, 0.0));
    vec3 g = jl_tap(t * vec2(-2.0, -2.0));
    vec3 h = jl_tap(t * vec2(0.0, -2.0));
    vec3 i = jl_tap(t * vec2(2.0, -2.0));
    vec3 j = jl_tap(t * vec2(-1.0, 1.0));
    vec3 k = jl_tap(t * vec2(1.0, 1.0));
    vec3 l = jl_tap(t * vec2(-1.0, -1.0));
    vec3 m = jl_tap(t * vec2(1.0, -1.0));
    groups[0] = (j + k + l + m) * 0.25;
    groups[1] = (a + b + d + e) * 0.25;
    groups[2] = (b + c + e + f) * 0.25;
    groups[3] = (d + e + g + h) * 0.25;
    groups[4] = (e + f + h + i) * 0.25;
  }
`;

/** First level: half resolution, Karis-averaged, soft-thresholded. */
export const BLOOM_PREFILTER_FS = /* glsl */ `
  ${THIRTEEN_TAPS}
  uniform float threshold;
  uniform float knee;

  float jl_karis(vec3 color) {
    return 1.0 / (1.0 + dot(color, vec3(0.2126, 0.7152, 0.0722)));
  }

  void main() {
    vec3 groups[5];
    jl_groups(groups);
    float total = 0.5 * jl_karis(groups[0]);
    vec3 color = groups[0] * total;
    for (int index = 1; index < 5; index += 1) {
      float weight = 0.125 * jl_karis(groups[index]);
      color += groups[index] * weight;
      total += weight;
    }
    color /= max(total, 1e-6);

    // Quadratic soft knee: light fades into the bloom instead of switching on
    // at the threshold.
    float brightness = max(color.r, max(color.g, color.b));
    float soft = clamp(brightness - threshold + knee, 0.0, 2.0 * knee);
    soft = soft * soft / (4.0 * knee + 1e-5);
    float contribution = max(soft, brightness - threshold) / max(brightness, 1e-5);
    out_FragColor = vec4(color * contribution, 1.0);
  }
`;

/** Further levels: plain 13-tap downsample. */
export const BLOOM_DOWNSAMPLE_FS = /* glsl */ `
  ${THIRTEEN_TAPS}

  void main() {
    vec3 groups[5];
    jl_groups(groups);
    vec3 color = groups[0] * 0.5
      + (groups[1] + groups[2] + groups[3] + groups[4]) * 0.125;
    out_FragColor = vec4(color, 1.0);
  }
`;

/** Tent upsample of the smaller level, plus this level's own downsample. */
export const BLOOM_UPSAMPLE_FS = /* glsl */ `
  uniform sampler2D colorTexture;
  uniform vec2 colorTextureDimensions;
  uniform sampler2D levelTexture;
  uniform float radius;
  in vec2 v_textureCoordinates;

  void main() {
    vec2 t = radius / colorTextureDimensions;
    vec2 uv = v_textureCoordinates;
    vec3 sum = texture(colorTexture, uv).rgb * 4.0;
    sum += (texture(colorTexture, uv + vec2(t.x, 0.0)).rgb
      + texture(colorTexture, uv - vec2(t.x, 0.0)).rgb
      + texture(colorTexture, uv + vec2(0.0, t.y)).rgb
      + texture(colorTexture, uv - vec2(0.0, t.y)).rgb) * 2.0;
    sum += texture(colorTexture, uv + t).rgb
      + texture(colorTexture, uv - t).rgb
      + texture(colorTexture, uv + vec2(t.x, -t.y)).rgb
      + texture(colorTexture, uv + vec2(-t.x, t.y)).rgb;
    out_FragColor = vec4(sum / 16.0 + texture(levelTexture, uv).rgb, 1.0);
  }
`;

/**
 * Bloom, exposure, Cesium's own PBR Neutral curve and gamma, then the look
 * grade. With no bloom and a neutral grade this is Cesium's tone stage
 * instruction for instruction, so the world renders exactly as it did.
 */
export const IMAGE_FINALIZE_FS = /* glsl */ `
  uniform sampler2D colorTexture;
  uniform sampler2D bloomTexture;
  uniform float bloomIntensity;
  uniform float exposure;
  uniform vec3 grade;
  in vec2 v_textureCoordinates;

  ${LOOK_GRADE_GLSL}

  // The bloom level is half resolution and its texture is sampled nearest,
  // so filter it here; four fetches are cheaper than another full pass.
  vec3 jl_bloom(vec2 uv) {
    ivec2 size = textureSize(bloomTexture, 0);
    vec2 position = uv * vec2(size) - 0.5;
    ivec2 base = ivec2(floor(position));
    vec2 f = fract(position);
    ivec2 last = size - 1;
    vec3 c00 = texelFetch(bloomTexture, clamp(base, ivec2(0), last), 0).rgb;
    vec3 c10 = texelFetch(bloomTexture, clamp(base + ivec2(1, 0), ivec2(0), last), 0).rgb;
    vec3 c01 = texelFetch(bloomTexture, clamp(base + ivec2(0, 1), ivec2(0), last), 0).rgb;
    vec3 c11 = texelFetch(bloomTexture, clamp(base + ivec2(1, 1), ivec2(0), last), 0).rgb;
    return mix(mix(c00, c10, f.x), mix(c01, c11, f.x), f.y);
  }

  void main() {
    vec4 fragmentColor = texture(colorTexture, v_textureCoordinates);
    vec3 color = fragmentColor.rgb;
    #ifdef JL_BLOOM
    if (bloomIntensity > 0.0) {
      color += jl_bloom(v_textureCoordinates) * bloomIntensity;
    }
    #endif
    color *= vec3(exposure);
    color = czm_pbrNeutralTonemapping(color);
    color = jl_grade(color, grade);
    color = czm_inverseGamma(color);
    out_FragColor = vec4(color, fragmentColor.a);
  }
`;
