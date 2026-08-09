import { Cartesian4, PostProcessStage, type Viewer } from "cesium";

/**
 * Screen-space heat refraction behind the engines.
 *
 * ## Why this lives in Cesium's pipeline rather than Three's
 *
 * The renderers are stacked: Cesium draws the world — terrain, sky, cloud,
 * cities — on one canvas, and the transparent Three.js layer composites the
 * aircraft and its effects on top. The scenery the exhaust needs to distort is
 * therefore in a *different WebGL context*, and a refraction pass in the Three
 * layer would have nothing to sample: everywhere except the aeroplane, that
 * layer is empty.
 *
 * Adding the distortion as a Cesium post-process stage puts it exactly where
 * the pixels are. It also lands on the right side of the compositing order for
 * free: the world shimmers, the aircraft drawn over it does not, and neither
 * does the HUD, which is DOM.
 *
 * ## Why the field is attached to the nozzle, not to the screen
 *
 * A circular blur behind the aeroplane is the wrong effect — it moves with the
 * airframe, so it reads as a lens smudge rather than as hot gas. The plume's
 * nozzle and tail are projected into clip space on the CPU each frame and
 * handed over as two screen-space points per engine. The shader measures each
 * fragment's distance to *that segment*, so the shimmer is anchored to the jet:
 * strongest immediately aft of the nozzle, decaying downstream as the gas
 * cools, and correctly foreshortened when the plume points at the camera.
 *
 * ## Why the uniforms are four separate vectors
 *
 * Cesium's post-process uniform binding takes its type from the value it is
 * handed, and a `vec4[]` array wants an array of `Cartesian4`s with the WebGL
 * `UniformArray` path behind it. Handing it a flat number array fails inside
 * the renderer rather than at the call site, and takes the whole world render
 * down with it. Four discrete `Cartesian4`s are unambiguous, and four engines
 * is already more than anything in the catalogue carries with reheat.
 */

/** Engines the shader supports; the aircraft flown here have at most four. */
const MAX_ENGINES = 4;

export interface HeatSegment {
  /** Nozzle position in normalised device coordinates, −1..1. */
  startX: number;
  startY: number;
  /** Plume tail in the same coordinates. */
  endX: number;
  endY: number;
  /** Screen-space radius of the plume at the nozzle, in NDC units. */
  radius: number;
  /** 0..1 refraction strength. */
  strength: number;
}

const fragmentShader = /* glsl */ `
  uniform sampler2D colorTexture;
  uniform float uTime;
  uniform float uCount;
  uniform float uAspect;
  // xy = nozzle NDC, zw = plume tail NDC. Cesium strips block comments with a
  // regex that assumes every one of them spans several lines, so a one-line
  // doc comment in a post-process shader takes the whole world render down.
  // Line comments only in here.
  uniform vec4 uSeg0;
  uniform vec4 uSeg1;
  uniform vec4 uSeg2;
  uniform vec4 uSeg3;
  // x = NDC radius at the nozzle, y = strength.
  uniform vec4 uPar0;
  uniform vec4 uPar1;
  uniform vec4 uPar2;
  uniform vec4 uPar3;

  in vec2 v_textureCoordinates;

  float hash13(vec3 p) {
    p = fract(p * 0.1031);
    p += dot(p, p.zyx + 31.32);
    return fract((p.x + p.y) * p.z);
  }

  float vnoise(vec3 x) {
    vec3 i = floor(x);
    vec3 f = fract(x);
    f = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(mix(hash13(i), hash13(i + vec3(1.0, 0.0, 0.0)), f.x),
          mix(hash13(i + vec3(0.0, 1.0, 0.0)), hash13(i + vec3(1.0, 1.0, 0.0)), f.x), f.y),
      mix(mix(hash13(i + vec3(0.0, 0.0, 1.0)), hash13(i + vec3(1.0, 0.0, 1.0)), f.x),
          mix(hash13(i + vec3(0.0, 1.0, 1.0)), hash13(i + vec3(1.0, 1.0, 1.0)), f.x), f.y),
      f.z
    );
  }

  vec2 plumeDisplacement(vec2 ndc, vec4 segment, vec4 params, float index) {
    float radius = params.x;
    float strength = params.y;
    if (strength <= 0.001 || radius <= 0.0) return vec2(0.0);

    vec2 aspect = vec2(uAspect, 1.0);
    vec2 start = segment.xy;
    vec2 along = segment.zw - start;
    float lengthSq = max(dot(along * aspect, along * aspect), 1e-6);
    // Where this fragment sits along the plume: 0 at the nozzle, 1 at the tail.
    float axial = clamp(dot((ndc - start) * aspect, along * aspect) / lengthSq, 0.0, 1.0);
    vec2 closest = start + along * axial;
    float lateral = length((ndc - closest) * aspect);

    // The jet widens downstream, so the affected band widens with it.
    float band = radius * (0.85 + axial * 2.1);
    float across = 1.0 - smoothstep(band * 0.25, band, lateral);
    // Hottest right at the nozzle; the refraction dies as the gas cools.
    float downstream = exp(-axial * 2.2);
    float envelope = across * downstream * strength;
    if (envelope <= 0.002) return vec2(0.0);

    // Turbulence that runs downstream with the flow, so the shimmer travels
    // rather than crawling in place.
    vec3 coarse = vec3(ndc * 26.0 + index * 7.0, uTime * 2.6 - axial * 8.0);
    vec3 fine = vec3(ndc * 51.0 + 11.3, uTime * 4.1 - axial * 13.0);
    float wobbleX = vnoise(coarse) - 0.5 + (vnoise(fine) - 0.5) * 0.5;
    float wobbleY = vnoise(coarse.zxy + 5.7) - 0.5 + (vnoise(fine.yzx + 2.1) - 0.5) * 0.5;
    return vec2(wobbleX, wobbleY) * envelope * 0.016;
  }

  void main() {
    vec2 uv = v_textureCoordinates;
    if (uCount < 0.5) {
      out_FragColor = texture(colorTexture, uv);
      return;
    }

    vec2 ndc = uv * 2.0 - 1.0;
    vec2 displacement = plumeDisplacement(ndc, uSeg0, uPar0, 0.0);
    if (uCount > 1.5) displacement += plumeDisplacement(ndc, uSeg1, uPar1, 1.0);
    if (uCount > 2.5) displacement += plumeDisplacement(ndc, uSeg2, uPar2, 2.0);
    if (uCount > 3.5) displacement += plumeDisplacement(ndc, uSeg3, uPar3, 3.0);

    out_FragColor = texture(colorTexture, uv + displacement);
  }
`;

/**
 * Owns the Cesium post-process stage and the uniforms behind it.
 *
 * Detached from the viewer's lifetime on purpose: the world renderer is torn
 * down and rebuilt whenever the player switches between Cesium and Google 3D,
 * and the effect has to survive that by simply re-attaching.
 */
export class HeatDistortion {
  private stage: PostProcessStage | null = null;
  private viewer: Viewer | null = null;
  private readonly segments = Array.from({ length: MAX_ENGINES }, () => new Cartesian4());
  private readonly params = Array.from({ length: MAX_ENGINES }, () => new Cartesian4());
  private count = 0;
  private time = 0;
  private aspect = 1.7;
  private enabled = true;

  /** Strongest per-engine refraction currently applied, for telemetry. */
  peakStrength = 0;

  /**
   * Attach to a viewer, replacing any previous attachment.
   *
   * The uniform values are getters, so Cesium reads the current numbers itself
   * once per frame — there is no upload for the game loop to schedule.
   */
  attach(viewer: Viewer): void {
    this.detach();
    this.viewer = viewer;
    try {
      this.stage = new PostProcessStage({
        name: "jl-exhaust-heat",
        fragmentShader,
        uniforms: {
          uTime: () => this.time,
          uCount: () => this.count,
          uAspect: () => this.aspect,
          uSeg0: () => this.segments[0],
          uSeg1: () => this.segments[1],
          uSeg2: () => this.segments[2],
          uSeg3: () => this.segments[3],
          uPar0: () => this.params[0],
          uPar1: () => this.params[1],
          uPar2: () => this.params[2],
          uPar3: () => this.params[3]
        }
      });
      viewer.scene.postProcessStages.add(this.stage);
      this.stage.enabled = this.enabled;
    } catch (error) {
      // A driver that will not compile the stage must not take the world with
      // it: the plume itself is unaffected, only the shimmer is lost.
      console.warn("Exhaust heat distortion unavailable:", error);
      this.stage = null;
    }
  }

  detach(): void {
    if (this.stage && this.viewer && !this.viewer.isDestroyed()) {
      this.viewer.scene.postProcessStages.remove(this.stage);
    }
    this.stage = null;
    this.viewer = null;
  }

  /** Quality/LOD switch. Keeps the stage attached so it can come back cheaply. */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (this.stage) this.stage.enabled = enabled;
    if (!enabled) {
      this.count = 0;
      this.peakStrength = 0;
    }
  }

  get isAttached(): boolean {
    return this.stage !== null;
  }

  /** Replace this frame's set of hot plumes. */
  setSegments(segments: readonly HeatSegment[], elapsed: number, aspect: number): void {
    this.time = elapsed;
    this.aspect = aspect > 0 ? aspect : 1;
    if (!this.enabled) {
      this.count = 0;
      return;
    }
    const count = Math.min(segments.length, MAX_ENGINES);
    this.count = count;
    this.peakStrength = 0;
    for (let index = 0; index < count; index += 1) {
      const segment = segments[index];
      const target = this.segments[index];
      target.x = segment.startX;
      target.y = segment.startY;
      target.z = segment.endX;
      target.w = segment.endY;
      const params = this.params[index];
      params.x = segment.radius;
      params.y = segment.strength;
      this.peakStrength = Math.max(this.peakStrength, segment.strength);
    }
  }
}
