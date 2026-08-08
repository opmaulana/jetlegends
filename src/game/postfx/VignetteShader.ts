import * as THREE from "three";

/**
 * Lightweight cinematic vignette + subtle chromatic shift at the frame edges.
 * Tuned to stay gentle so it never obscures the cockpit HUD.
 */
export const VignetteShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    // 0 = no vignette, 1 = strong
    intensity: { value: 0.55 },
    // How far from center the darkening begins (0..1)
    offset: { value: 1.05 },
    // Drives the G-load / damage redout overlay (0..1)
    redout: { value: 0.0 }
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float intensity;
    uniform float offset;
    uniform float redout;
    varying vec2 vUv;
    void main() {
      vec4 color = texture2D(tDiffuse, vUv);
      // Radial vignette: distance from screen center
      vec2 centered = vUv - 0.5;
      float dist = length(centered) * offset;
      float vignette = clamp(1.0 - dist * dist * intensity, 0.0, 1.0);
      color.rgb *= vignette;
      // Redout overlay (negative-G / damage): push toward red, drain greens/blues
      color.r = mix(color.r, color.r * 1.25 + 0.08, redout);
      color.g = mix(color.g, color.g * 0.55, redout);
      color.b = mix(color.b, color.b * 0.45, redout);
      gl_FragColor = color;
    }
  `
};
