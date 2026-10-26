import { PATH_TEXTURE_WIDTH } from "../../world/lights/LightFieldBuilder";

/**
 * Shaders for the GPU city light field. Every per-light decision the CPU used
 * to make each frame (density thinning, time-of-day traffic selection,
 * vehicle motion, night intensity) is made here from static attributes and a
 * handful of uniforms.
 */

/** Sprite size in device pixels for a light of `meters` at eye distance, and its energy. */
const SPRITE_SIZE_GLSL = /* glsl */ `
  uniform float u_maxPointSize;
  uniform float u_extinction;

  // Returns (pointSize, energy). Below one pixel a light stays one pixel but
  // fades with its covered area, so distant lights do not shimmer.
  vec2 spriteSize(float meters, float distance) {
    float pixels = meters * czm_projection[1][1] * 0.5 * czm_viewport.w / max(distance, 1.0);
    return vec2(clamp(pixels, 1.0, u_maxPointSize), min(1.0, pixels * pixels));
  }

  // Lights sit a couple of metres above the ground they were placed on; coarse
  // terrain LOD can be higher than that at range, so pull toward the eye in
  // proportion to distance. Buildings, which are tens of metres, still occlude.
  vec4 biasedEye(vec4 positionEC) {
    float distance = length(positionEC.xyz);
    float bias = min(distance * 0.5, 2.0 + distance * 0.0015);
    positionEC.xyz -= normalize(positionEC.xyz) * bias;
    return positionEC;
  }

  vec3 unpackColor(float packed) {
    float b = floor(packed / 65536.0);
    float g = floor((packed - b * 65536.0) / 256.0);
    float r = packed - b * 65536.0 - g * 256.0;
    return vec3(r, g, b) / 255.0;
  }

  void cull() {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    gl_PointSize = 1.0;
  }
`;

export const LAMP_VERTEX_SHADER = /* glsl */ `
  in vec3 position;
  in vec4 params; // rank, intensity, sizeMeters, packed rgb

  uniform float u_lampDensity;
  uniform float u_lampIntensity;

  out vec3 v_color;

  ${SPRITE_SIZE_GLSL}

  void main() {
    if (params.x > u_lampDensity || u_lampIntensity <= 0.0) {
      cull();
      v_color = vec3(0.0);
      return;
    }
    vec4 positionEC = czm_modelView * vec4(position, 1.0);
    float distance = length(positionEC.xyz);
    vec2 sprite = spriteSize(params.z, distance);
    gl_Position = czm_projection * biasedEye(positionEC);
    gl_PointSize = sprite.x;
    float attenuation = exp(-distance * u_extinction);
    v_color = unpackColor(params.w) * params.y * u_lampIntensity * sprite.y * attenuation;
  }
`;

export const TRAFFIC_VERTEX_SHADER = /* glsl */ `
  in vec4 vehicleA; // pathOffset, pointCount, lengthMeters, phaseMeters
  in vec4 vehicleB; // speed, alongOffsetMeters, selectUnit, kind (0 head, 1 tail)
  in vec4 vehicleC; // contextDensity, corridorFloor, required, fraction

  uniform highp sampler2D u_paths;
  uniform float u_time;
  uniform float u_activity;
  uniform float u_trafficBudget;
  uniform float u_headlightIntensity;
  uniform float u_taillightIntensity;
  uniform float u_trafficMaxDistance;
  uniform vec3 u_centerWC;

  out vec3 v_color;

  ${SPRITE_SIZE_GLSL}

  vec4 pathTexel(int index) {
    return texelFetch(u_paths, ivec2(index % ${PATH_TEXTURE_WIDTH}, index / ${PATH_TEXTURE_WIDTH}), 0);
  }

  void main() {
    // Identical to trafficStreamSelected on the CPU.
    float density = vehicleC.x * max(u_activity, vehicleC.y) * u_trafficBudget;
    bool selected = density > 0.0 && (vehicleC.z > 0.5 || vehicleB.z <= density);
    bool running = vehicleC.w <= max(u_activity, vehicleC.y);
    float intensity = vehicleB.w < 0.5 ? u_headlightIntensity : u_taillightIntensity;
    if (!selected || !running || intensity <= 0.0) {
      cull();
      v_color = vec3(0.0);
      return;
    }
    int offset = int(vehicleA.x + 0.5);
    int count = int(vehicleA.y + 0.5);
    float along = mod(vehicleA.w + u_time * vehicleB.x + vehicleB.y, vehicleA.z);
    vec4 previous = pathTexel(offset);
    vec4 next = previous;
    for (int index = 1; index < 4096; index += 1) {
      if (index >= count) break;
      next = pathTexel(offset + index);
      if (next.w >= along) break;
      previous = next;
    }
    float t = clamp((along - previous.w) / max(next.w - previous.w, 0.001), 0.0, 1.0);
    vec3 position = mix(previous.xyz, next.xyz, t);
    // Keep to the right of the carriageway.
    vec3 tangent = next.xyz - previous.xyz;
    vec3 up = normalize(u_centerWC + position);
    vec3 right = cross(tangent, up);
    if (dot(right, right) > 1e-6) position += normalize(right) * 1.7;

    vec4 positionEC = czm_modelView * vec4(position, 1.0);
    float distance = length(positionEC.xyz);
    float fade = 1.0 - smoothstep(u_trafficMaxDistance * 0.7, u_trafficMaxDistance, distance);
    vec2 sprite = spriteSize(2.4, distance);
    gl_Position = czm_projection * biasedEye(positionEC);
    gl_PointSize = sprite.x;
    vec3 color = vehicleB.w < 0.5 ? vec3(1.0, 0.945, 0.796) : vec3(1.0, 0.22, 0.18);
    v_color = color * intensity * sprite.y * fade * exp(-distance * u_extinction);
  }
`;

export const LIGHT_FRAGMENT_SHADER = /* glsl */ `
  in vec3 v_color;

  void main() {
    vec2 offset = gl_PointCoord * 2.0 - 1.0;
    float radius2 = dot(offset, offset);
    if (radius2 > 1.0) discard;
    float glow = exp(-radius2 * 6.0) + exp(-radius2 * 1.6) * 0.3;
    out_FragColor = vec4(v_color * glow, 1.0);
  }
`;

export const LAMP_ATTRIBUTES = { position: 0, params: 1 } as const;
export const TRAFFIC_ATTRIBUTES = { vehicleA: 0, vehicleB: 1, vehicleC: 2 } as const;
