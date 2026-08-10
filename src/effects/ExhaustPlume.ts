import * as THREE from "three";

/**
 * One engine's exhaust: nozzle, hot core, afterburner plume and shock cells.
 *
 * ## Why this is a raymarched volume and not particles
 *
 * The exhaust this replaces was a stack of 34 camera-facing sprites. Sprites
 * have no interior: from a chase view you see a smear whose brightness is the
 * sum of a few overlapping discs, and whatever you do to the colours it reads
 * as *a bright point behind the aircraft* rather than as a jet of gas. There is
 * no way to put shock cells in it, because shock cells are a structure *inside*
 * the volume, and no way to make the turbulence flow downstream, because each
 * sprite is pinned to the aircraft.
 *
 * So the plume is a single box mesh that the fragment shader raymarches. The
 * density, temperature and turbulence are evaluated per sample in the engine's
 * own local space, which buys all three of the things sprites could not do:
 *
 *  - **Structure.** Shock cells are a periodic constriction of the core, so
 *    they are modelled as one — a pinch in the jet radius and a spike in
 *    temperature that repeats downstream and decays, with the spacing itself
 *    perturbed by noise so no two cells are identical.
 *  - **Flow.** The turbulence field is sampled at a coordinate that *advects*
 *    downstream with time, so the gas visibly travels away from the engine
 *    instead of shimmering in place. Near the nozzle the noise amplitude is
 *    almost zero (the core flow is coherent); it grows with distance as the
 *    shear layer breaks up.
 *  - **Depth.** Emission accumulates against a transmittance term, so the plume
 *    self-occludes: the near side of the core is brighter than the far side and
 *    looking straight up the jet from astern is brighter than looking across
 *    it, which is exactly what a real plume does.
 *
 * One draw call per engine, and the cost scales with how much of the screen the
 * plume actually covers.
 */

/** Local-space box: the plume starts slightly *inside* the nozzle. */
const THROAT = 0.06;

export interface PlumeOptions {
  nozzleRadius: number;
  /** Plume length at full reheat, metres. */
  length: number;
  /** Tail radius as a multiple of the nozzle radius. */
  spread: number;
  /** Metres between shock cells at full reheat. */
  shockSpacing: number;
  shockIntensity: number;
  turbulence: number;
  afterburnerIntensity: number;
  /** Petals that visibly open under reheat. */
  variableNozzle: boolean;
  /**
   * Exit width ÷ exit height. 1 is an axisymmetric round nozzle; above 1 is a
   * two-dimensional vectoring nozzle like the F-22's F119, whose exit is a
   * wide flat slot. The jet rounds out downstream as it mixes with free air,
   * so this shapes the exit plane rather than the whole plume.
   */
  nozzleAspect?: number;
  /**
   * True when the aircraft's GLTF already contains the visible nozzle exterior.
   *
   * The model owns the physical nozzle skin. With this set the plume draws only
   * what is *inside* the engine — the incandescent duct, the flame holder, the
   * burner light and the free jet — and the procedural lip and petal assembly
   * are never added to the scene, because a second nozzle drawn over a modelled
   * one is synthetic geometry floating outside the aircraft.
   *
   * Left false, the procedural hardware stays on as the fallback for assets
   * that genuinely have no usable nozzle geometry.
   */
  modelOwnsExteriorNozzle?: boolean;
}

interface PlumeUniforms {
  [name: string]: THREE.IUniform;
}

const vertexShader = /* glsl */ `
  varying vec3 vLocal;
  void main() {
    vLocal = position;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const fragmentShader = /* glsl */ `
  precision highp float;

  varying vec3 vLocal;

  uniform vec3 uCameraLocal;
  /** Local unit → metres on each axis, so path length is physical. */
  uniform vec3 uScale;
  uniform float uTime;
  /** 0..1 reheat spool and 0..1 dry (military-power) heat. */
  uniform float uReheat;
  uniform float uDry;
  /** Short-lived spike when the burner lights. */
  uniform float uIgnition;
  uniform float uLength;
  uniform float uCoreRadius;
  uniform float uShockSpacing;
  uniform float uShockIntensity;
  uniform float uTurbulence;
  /** Downstream advection speed of the turbulence field, local units/second. */
  uniform float uFlowSpeed;
  /** Air density ratio, 0..1 — thin air makes a wider, fainter plume. */
  uniform float uDensity;
  /** Axial stretch from airspeed. */
  uniform float uStretch;
  uniform float uIntensity;
  /** Nozzle exit width:height. 1 = round, >1 = a flat rectangular slot. */
  uniform float uNozzleAspect;
  uniform int uSteps;
  uniform int uOctaves;

  float hash13(vec3 p) {
    p = fract(p * 0.1031);
    p += dot(p, p.zyx + 31.32);
    return fract((p.x + p.y) * p.z);
  }

  float vnoise(vec3 x) {
    vec3 i = floor(x);
    vec3 f = fract(x);
    f = f * f * (3.0 - 2.0 * f);
    float n000 = hash13(i);
    float n100 = hash13(i + vec3(1.0, 0.0, 0.0));
    float n010 = hash13(i + vec3(0.0, 1.0, 0.0));
    float n110 = hash13(i + vec3(1.0, 1.0, 0.0));
    float n001 = hash13(i + vec3(0.0, 0.0, 1.0));
    float n101 = hash13(i + vec3(1.0, 0.0, 1.0));
    float n011 = hash13(i + vec3(0.0, 1.0, 1.0));
    float n111 = hash13(i + vec3(1.0, 1.0, 1.0));
    return mix(
      mix(mix(n000, n100, f.x), mix(n010, n110, f.x), f.y),
      mix(mix(n001, n101, f.x), mix(n011, n111, f.x), f.y),
      f.z
    );
  }

  float fbm(vec3 p) {
    float sum = 0.0;
    float amplitude = 0.5;
    for (int octave = 0; octave < 4; octave += 1) {
      if (octave >= uOctaves) break;
      sum += amplitude * vnoise(p);
      p *= 2.03;
      amplitude *= 0.5;
    }
    return sum;
  }

  /**
   * Temperature → colour.
   *
   * A real plume is not a blue cone next to an orange cone. It is one
   * continuous field running from deep blue in the cooled outer shear layer,
   * through violet and pale blue, to very nearly white where the reheat flame
   * is burning hardest. The gold only ever appears in the fuel-rich zone right
   * at the nozzle, and only while the burner is lighting or at part reheat.
   */
  vec3 plumeColour(float temperature, float goldMix, float holder) {
    float t = clamp(temperature, 0.0, 1.2);
    vec3 colour = mix(vec3(0.04, 0.07, 0.26), vec3(0.16, 0.30, 1.05), smoothstep(0.0, 0.32, t));
    colour = mix(colour, vec3(0.52, 0.58, 1.35), smoothstep(0.28, 0.60, t));
    colour = mix(colour, vec3(1.15, 1.22, 1.62), smoothstep(0.58, 0.86, t));
    colour = mix(colour, vec3(1.85, 1.80, 1.72), smoothstep(0.84, 1.1, t));
    // Fuel-rich combustion, weighted to the hottest samples so it never washes
    // the cool outer plume orange.
    colour = mix(colour, vec3(1.7, 0.72, 0.13), clamp(goldMix, 0.0, 1.0) * smoothstep(0.25, 0.8, t));
    // The flame holder itself burns hotter than anything downstream of it, and
    // at that temperature the radiance goes pink-white rather than gold — the
    // rosette of lobes visible looking straight up a lit nozzle.
    return mix(colour, vec3(2.05, 1.05, 1.45), clamp(holder, 0.0, 1.0));
  }

  /** Slab intersection against the local box. Returns false when missed. */
  bool boxSpan(vec3 ro, vec3 rd, out float tNear, out float tFar) {
    vec3 lo = vec3(-1.0, -1.0, -1.0);
    vec3 hi = vec3(1.0, 1.0, ${THROAT.toFixed(3)});
    // A ray exactly parallel to one of the slabs makes the reciprocal
    // infinite and (lo - ro) zero on that axis, and 0 * Inf is NaN. Nudging
    // the divisor away from zero keeps the whole test finite.
    vec3 safe = mix(rd, vec3(1e-5), lessThan(abs(rd), vec3(1e-5)));
    vec3 inverse = 1.0 / safe;
    vec3 a = (lo - ro) * inverse;
    vec3 b = (hi - ro) * inverse;
    vec3 small = min(a, b);
    vec3 large = max(a, b);
    tNear = max(max(small.x, small.y), small.z);
    tFar = min(min(large.x, large.y), large.z);
    return tFar > max(tNear, 0.0);
  }

  void main() {
    vec3 rayOrigin = uCameraLocal;
    vec3 rayDir = normalize(vLocal - uCameraLocal);

    float tNear;
    float tFar;
    if (!boxSpan(rayOrigin, rayDir, tNear, tFar)) discard;
    tNear = max(tNear, 0.0);

    int steps = uSteps;
    float span = tFar - tNear;
    float stepSize = span / float(steps);
    // Physical length of one step, so brightness does not depend on which way
    // the anisotropic local box happens to be stretched.
    float physicalStep = length(rayDir * uScale) * stepSize;

    // Dither the entry point. Without it the fixed step count produces visible
    // concentric banding wherever the plume is viewed near-axially.
    float jitter = hash13(vec3(gl_FragCoord.xy, uTime * 60.0));
    float t = tNear + stepSize * jitter;

    float reheat = clamp(uReheat, 0.0, 1.0);
    float dry = clamp(uDry, 0.0, 1.0);
    // Dry thrust is a faint, almost colourless hot core; reheat is the event.
    float energy = max(dry * 0.16, reheat);
    if (energy <= 0.002) discard;
    float goldMix = clamp(uIgnition * 0.9 + (1.0 - reheat) * reheat * 1.4, 0.0, 1.0);

    vec3 accumulated = vec3(0.0);
    float transmittance = 1.0;

    for (int index = 0; index < 64; index += 1) {
      if (index >= steps || transmittance < 0.02) break;
      vec3 p = rayOrigin + rayDir * t;
      t += stepSize;

      // Axial coordinate: 0 at the nozzle exit, 1 at the tail of the plume.
      float axial = clamp(-p.z, 0.0, 1.0);

      // ── Nozzle cross-section ──────────────────────────────────────────────
      // A two-dimensional vectoring nozzle exits as a wide, flat, squared-off
      // slot, and the jet only becomes axisymmetric once it has mixed with
      // free air. Both the flattening and the squared corners relax with
      // distance, so the flame is seated in the actual vent geometry at the
      // exit plane instead of being a round blob parked behind the airframe.
      float roundOut = smoothstep(0.0, 0.5, axial);
      float aspect = mix(uNozzleAspect, 1.0, roundOut);
      vec2 slotSpace = vec2(p.x, p.y * aspect);
      // Blending the Euclidean and Chebyshev metrics gives a squircle: boxy at
      // the exit, circular downstream, with no cost beyond a mix.
      float rounded = length(slotSpace);
      float boxy = max(abs(slotSpace.x), abs(slotSpace.y));
      float radial = mix(boxy, rounded, 0.45 + 0.55 * roundOut);

      // ── Shock cells ────────────────────────────────────────────────────────
      // An underexpanded supersonic jet alternately over- and under-expands,
      // pinching the core and re-heating it at each compression. Spacing is
      // perturbed so the cells are never identical, and the whole structure
      // decays downstream as the jet mixes out.
      float cellPhase = (axial * uLength) / max(0.05, uShockSpacing);
      cellPhase += 0.14 * vnoise(vec3(axial * 3.0, uTime * 0.6, 0.0));
      float cells = sin(cellPhase * 6.2831853) * 0.5 + 0.5;
      float cellEnvelope = exp(-axial * 3.1) * uShockIntensity * reheat;
      float pinch = 1.0 - 0.2 * cellEnvelope * (cells * 2.0 - 1.0);

      // Jet radius: a tight throat that expands downstream, wider in thin air.
      // It tops out well inside the bounding box (see the wall fade below), so
      // there is room for the density to reach zero before the box ends.
      float widen = mix(0.85, 1.35, 1.0 - uDensity);
      float radius = mix(uCoreRadius, 0.62, pow(axial, 0.62)) * pinch * widen;
      radius = max(radius, 0.02);
      float across = radial / radius;
      if (across > 2.2) continue;

      // ── Turbulence, advected downstream ───────────────────────────────────
      // The sample coordinate slides along −Z with time, so the structure
      // travels away from the engine rather than boiling in place. Amplitude is
      // near zero at the nozzle, where the core flow is coherent, and grows as
      // the shear layer breaks up.
      float breakup = smoothstep(0.04, 0.62, axial) * uTurbulence;
      float flow = uTime * uFlowSpeed;
      float turbulence = fbm(vec3(p.xy * 3.4, axial * uLength * 0.42 + flow)) - 0.5;
      float wobble = 1.0 + turbulence * breakup * 1.7;

      // ── Flame holder and streamwise streaks ───────────────────────────────
      // A lit afterburner is not a smooth cone of light. The flame holder
      // anchors combustion in a ring of discrete lobes right at the nozzle —
      // the bright rosette you see looking up the pipe — and each of those
      // lobes trails downstream as a long filament, which is what gives a
      // reheated plume its feathered, streaked look rather than a painted
      // gradient. Both are angular structure, so both come from the azimuth.
      //
      // The epsilon keeps atan defined on the axis, where x and y are both
      // zero and the result would otherwise be driver-dependent.
      float theta = atan(p.y, p.x + 1e-6);
      // Fixed lobe count: the holder is a piece of hardware, so its rosette
      // stays put in the airframe's frame instead of swimming around.
      float rosette = 0.5 + 0.5 * cos(theta * 8.0);
      float holder = exp(-axial * 24.0) * reheat;
      // Filaments persist far downstream, softening as the shear layer mixes
      // them together, and are perturbed by the same turbulence field so they
      // shimmer and weave rather than sitting as fixed rays.
      float filaments = 0.5 + 0.5 * cos(theta * 15.0 + turbulence * 2.6);
      float filamentWeight = (1.0 - smoothstep(0.0, 0.78, axial)) * reheat * 0.34;

      // ── Density and temperature ───────────────────────────────────────────
      float radialFalloff = exp(-across * across * 2.3);
      float axialFalloff = (1.0 - smoothstep(0.55, 1.0, axial)) * (0.35 + 0.65 * reheat);
      float ignite = smoothstep(0.0, 0.06, axial);
      // ── Wall fade ─────────────────────────────────────────────────────────
      // A Gaussian never actually reaches zero, so a bounding box always cuts
      // it off somewhere — and because this box has a square cross-section,
      // that cut is a *rectangle drawn around the flame*. Forcing the density
      // to zero well before the faces removes the silhouette entirely, whatever
      // the jet is doing inside. The fade is brought in generously (0.5→0.86)
      // because the visible core lives inside radius ~0.62, so nothing of the
      // flame is lost and no square edge can survive at the box faces.
      float boxEdge = max(abs(p.x), abs(p.y));
      float wall = (1.0 - smoothstep(0.5, 0.86, boxEdge))
        * (1.0 - smoothstep(0.8, 0.99, axial));
      // The rosette and the filaments modulate how much gas is burning at this
      // angle, not merely how bright it looks — so they self-occlude and read
      // as structure inside the volume.
      float angular = 1.0
        + (rosette - 0.5) * holder * 1.7
        + (filaments - 0.5) * filamentWeight * 2.0;
      float density = radialFalloff * axialFalloff * wobble * ignite * energy * wall
        * max(0.15, angular);
      density = max(density, 0.0);
      if (density < 0.002) continue;

      float coreHeat = 1.0 - smoothstep(0.0, 0.9 + reheat * 0.35, axial);
      // GLSL smoothstep is *undefined* when edge0 > edge1 — writing the
      // descending ramp as smoothstep(0.9, 0.25, x) returns driver-dependent
      // garbage, and one NaN here poisons the temperature, the colour and the
      // whole accumulated radiance. Always ascending, subtracted from one.
      float coreWeight = 1.0 - smoothstep(0.25, 0.9, across);
      float shockHeat = 1.0 + cells * cellEnvelope * 2.4 * coreWeight;
      // The holder lobes are the hottest thing in the jet by a wide margin.
      float holderHeat = rosette * holder * coreWeight;
      float temperature = coreHeat * exp(-across * across * 1.5) * shockHeat
        * (0.28 + 0.72 * reheat) * (1.0 + uIgnition * 0.6)
        * (1.0 + holderHeat * 2.1);

      vec3 emission = plumeColour(temperature, goldMix, holderHeat * 0.85)
        * (0.5 + temperature * 1.9);
      accumulated += emission * density * physicalStep * transmittance * uIntensity;
      transmittance *= exp(-density * physicalStep * 0.32);
    }

    // Stretch is a brightness cue rather than a geometric one: at high Mach the
    // plume is thinner and longer, so the same energy is spread further.
    accumulated *= mix(1.0, 0.82, clamp(uStretch, 0.0, 1.0));
    // HDR, but bounded: a runaway sample must not be able to paint a white
    // block over the aircraft.
    accumulated = min(accumulated, vec3(8.0));
    // Never let a non-finite sample reach the framebuffer: a NaN survives
    // every comparison below and lands as an opaque white box.
    if (!(accumulated.r >= 0.0) || !(accumulated.g >= 0.0) || !(accumulated.b >= 0.0)) discard;
    float coverage = clamp(1.0 - transmittance, 0.0, 1.0);
    if (max(accumulated.r, max(accumulated.g, accumulated.b)) < 0.002 && coverage < 0.004) discard;
    // Premultiplied: the colour is already weighted by the density it came
    // from, and the alpha is how much of the background this column of gas
    // actually hides. Writing 1.0 here instead would make every pixel of the
    // bounding box fully opaque — and since this layer is composited over
    // Cesium, an opaque pixel with no light in it is a black hole punched
    // through the world.
    gl_FragColor = vec4(accumulated, coverage);
  }
`;

/**
 * The glowing engine interior — a furnace seen *up the pipe*, not a sprite in
 * front of it.
 *
 * The old interior was a flat matte cylinder and all the visible glow came from
 * an additive sprite composited on top of the airframe, which is why a burner
 * read as light painted over the tail rather than light coming out of the
 * exhaust. This material lights the recessed duct geometry itself: the emission
 * runs from cold dark metal at the lip to a hot rosette deep inside, so from
 * astern you look into a genuinely incandescent tunnel, and because the mesh is
 * opaque and depth-tested the airframe occludes it exactly as it would a real
 * cavity — the glow is *inside the model*, not over it.
 */
const ductVertexShader = /* glsl */ `
  varying float vDepth;
  varying vec3 vDuctLocal;
  uniform float uHeight;
  void main() {
    // Cylinder axis is local Y; the exit lip sits at -height/2, the flame
    // holder end at +height/2. Normalise to 0 at the lip, 1 deep inside.
    vDepth = clamp((position.y + uHeight * 0.5) / max(0.0001, uHeight), 0.0, 1.0);
    vDuctLocal = position;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const ductFragmentShader = /* glsl */ `
  precision highp float;
  varying float vDepth;
  varying vec3 vDuctLocal;
  uniform float uGlow;
  uniform float uReheat;
  uniform float uTime;
  uniform vec3 uHot;

  void main() {
    // Angular position around the duct axis (x,z of the cylinder), for the
    // flame-holder rosette — the ring of discrete burning lobes you see looking
    // straight up a lit nozzle, matching the raymarched plume's own rosette.
    float theta = atan(vDuctLocal.z, vDuctLocal.x);
    float rosette = 0.5 + 0.5 * cos(theta * 8.0);
    // Hottest deep inside, fading to the lip so the light is clearly recessed.
    float depthGlow = smoothstep(0.02, 1.0, vDepth);
    // A low, time-coherent flicker so the furnace lives rather than sitting flat.
    float flicker = 0.88 + 0.12 * sin(uTime * 26.0 + theta * 5.0);
    float g = uGlow * depthGlow * flicker;
    vec3 coldMetal = vec3(0.022, 0.018, 0.024);
    vec3 hot = uHot * (0.55 + 0.9 * rosette);
    vec3 colour = coldMetal + hot * g * (0.45 + uReheat * 1.1);
    gl_FragColor = vec4(colour, 1.0);
  }
`;

/**
 * The nozzle, the plume volume, the local light and the compact HDR glow that
 * stands in for bloom while the frame is being composited over Cesium.
 */
export class ExhaustPlume {
  readonly group = new THREE.Group();

  private readonly plume: THREE.Mesh<THREE.BoxGeometry, THREE.ShaderMaterial>;
  private readonly uniforms: PlumeUniforms;
  private readonly nozzleRing: THREE.Mesh<THREE.RingGeometry, THREE.MeshBasicMaterial>;
  private readonly nozzleInterior: THREE.Mesh<THREE.CylinderGeometry, THREE.ShaderMaterial>;
  private readonly ductUniforms: PlumeUniforms;
  /** Convergent-divergent nozzle flaps that iris open under reheat. */
  private readonly petalRoot = new THREE.Group();
  private readonly petalFlaps: THREE.Group[] = [];
  private readonly petalMaterial: THREE.MeshStandardMaterial;
  private readonly petalGeometry: THREE.BufferGeometry;
  private readonly glow: THREE.Sprite;
  private readonly light: THREE.PointLight;
  private readonly cameraLocal = new THREE.Vector3();
  private readonly options: PlumeOptions;
  /** Exit width:height, ≥1. Held so per-frame scaling never rounds the vent. */
  private readonly aspect: number;
  /** See `PlumeOptions.modelOwnsExteriorNozzle`. */
  private readonly modelOwnsExteriorNozzle: boolean;

  /** Metres of plume currently drawn, for the telemetry panel. */
  length = 0;

  constructor(name: string, options: PlumeOptions, glowTexture: THREE.Texture) {
    this.options = options;
    this.group.name = name;

    const radius = Math.max(0.05, options.nozzleRadius);
    const maxRadius = radius * options.spread;
    const aspect = Math.max(1, options.nozzleAspect ?? 1);
    this.aspect = aspect;
    this.modelOwnsExteriorNozzle = options.modelOwnsExteriorNozzle ?? false;

    this.uniforms = {
      uCameraLocal: { value: new THREE.Vector3() },
      uScale: { value: new THREE.Vector3(maxRadius, maxRadius, options.length) },
      uTime: { value: 0 },
      uReheat: { value: 0 },
      uDry: { value: 0 },
      uIgnition: { value: 0 },
      uLength: { value: options.length },
      uCoreRadius: { value: THREE.MathUtils.clamp(radius / maxRadius, 0.05, 0.9) },
      uShockSpacing: { value: options.shockSpacing },
      uShockIntensity: { value: options.shockIntensity },
      uTurbulence: { value: options.turbulence },
      uFlowSpeed: { value: 1.6 },
      uDensity: { value: 1 },
      uStretch: { value: 0 },
      uIntensity: { value: options.afterburnerIntensity },
      uNozzleAspect: { value: Math.max(1, options.nozzleAspect ?? 1) },
      uSteps: { value: 20 },
      uOctaves: { value: 2 }
    };

    // A closed box, so the silhouette is covered from every angle. An
    // open-ended cylinder leaves a hole straight up the middle when viewed from
    // directly astern, which is precisely the view the plume matters most in.
    const geometry = new THREE.BoxGeometry(2, 2, 1 + THROAT);
    geometry.translate(0, 0, -(1 - THROAT) / 2);
    this.plume = new THREE.Mesh(
      geometry,
      new THREE.ShaderMaterial({
        uniforms: this.uniforms,
        vertexShader,
        fragmentShader,
        transparent: true,
        depthTest: true,
        depthWrite: false,
        // Light adds; coverage composites. Three's `AdditiveBlending` uses
        // `srcA·srcA + dstA` for the alpha channel, which saturates the whole
        // bounding box to opaque — fatal when this canvas is composited over
        // the world renderer rather than owning the frame.
        blending: THREE.CustomBlending,
        blendEquation: THREE.AddEquation,
        blendSrc: THREE.OneFactor,
        blendDst: THREE.OneFactor,
        blendEquationAlpha: THREE.AddEquation,
        blendSrcAlpha: THREE.OneFactor,
        blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
        side: THREE.DoubleSide,
        toneMapped: false
      })
    );
    this.plume.name = `${name}-plume`;
    this.plume.scale.set(maxRadius, maxRadius, options.length);
    this.plume.frustumCulled = false;
    this.plume.renderOrder = 18;
    this.plume.visible = false;
    // The raymarch needs the eye position in *this mesh's* local space, and the
    // only place that is reliably known is immediately before the draw — after
    // the aircraft has moved, after a floating-origin rebase, and for whichever
    // camera is actually rendering.
    this.plume.onBeforeRender = (_renderer, _scene, camera) => this.syncCamera(camera);
    this.group.add(this.plume);

    // The engine interior — a recessed duct that lights up from within. Single
    // sided inward so from an off-axis rear view there is a real cavity behind
    // the lip, opaque and depth-tested so the airframe occludes it: the glow
    // comes out of the model, it is not laid over it.
    const ductHeight = radius * 2.6;
    this.ductUniforms = {
      uHeight: { value: ductHeight },
      uGlow: { value: 0 },
      uReheat: { value: 0 },
      uTime: { value: 0 },
      uHot: { value: new THREE.Color(1.9, 0.85, 1.05) }
    };
    this.nozzleInterior = new THREE.Mesh(
      new THREE.CylinderGeometry(radius * 0.96, radius * 0.62, ductHeight, 24, 1, true),
      new THREE.ShaderMaterial({
        uniforms: this.ductUniforms,
        vertexShader: ductVertexShader,
        fragmentShader: ductFragmentShader,
        side: THREE.BackSide,
        toneMapped: false
      })
    );
    this.nozzleInterior.name = `${name}-interior`;
    this.nozzleInterior.rotation.x = Math.PI / 2;
    // Seated a little deeper, so the incandescent end recedes into the fuselage
    // and the flame reads as emerging from inside the vent.
    this.nozzleInterior.position.z = radius * 1.2;
    this.nozzleInterior.renderOrder = 12;
    // The duct is flattened to the same slot as the exit. After the X rotation
    // the cylinder's local Z is the body's vertical, so that is the axis to
    // squash — otherwise a round duct shows through a rectangular vent.
    this.nozzleInterior.scale.z = 1 / aspect;
    this.group.add(this.nozzleInterior);

    // ── Variable nozzle petals ────────────────────────────────────────────────
    // A convergent-divergent nozzle is a ring of hinged flaps. They sit nearly
    // closed at idle and military power and iris open as the burner lights, then
    // close again as it cuts — the single most recognisable piece of engine
    // motion on a fighter. Built as real geometry hinged at the exit ring so the
    // opening is a rig, not a texture, and catches the burner's own light.
    this.petalMaterial = new THREE.MeshStandardMaterial({
      color: new THREE.Color(0.05, 0.05, 0.058),
      metalness: 0.86,
      roughness: 0.44,
      emissive: new THREE.Color(0, 0, 0),
      side: THREE.DoubleSide,
      toneMapped: false
    });
    this.petalGeometry = buildPetalGeometry(radius);
    const petalCount = 12;
    const hingeRadius = radius * 1.0;
    for (let index = 0; index < petalCount; index += 1) {
      const azimuth = new THREE.Group();
      azimuth.rotation.z = (index / petalCount) * Math.PI * 2;
      const flap = new THREE.Group();
      flap.position.x = hingeRadius;
      flap.add(new THREE.Mesh(this.petalGeometry, this.petalMaterial));
      azimuth.add(flap);
      this.petalRoot.add(azimuth);
      this.petalFlaps.push(flap);
    }
    this.petalRoot.name = `${name}-petals`;
    // Flatten the whole ring to the vent's slot proportions, as the duct and lip
    // are, so a rectangular F119 nozzle stays rectangular.
    this.petalRoot.scale.y = 1 / aspect;
    this.petalRoot.renderOrder = 13;
    if (!this.modelOwnsExteriorNozzle) this.group.add(this.petalRoot);

    // Nozzle lip. Its radius grows with reheat, standing in for the petals of a
    // convergent-divergent nozzle opening up.
    this.nozzleRing = new THREE.Mesh(
      new THREE.RingGeometry(radius * 0.78, radius * 1.08, 24),
      new THREE.MeshBasicMaterial({
        color: new THREE.Color(1.2, 0.42, 0.08),
        transparent: true,
        opacity: 0,
        blending: THREE.AdditiveBlending,
        // Premultiplied additive: adds light without also claiming the pixel,
        // so the globe behind stays visible through the glow.
        premultipliedAlpha: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        toneMapped: false
      })
    );
    this.nozzleRing.name = `${name}-lip`;
    this.nozzleRing.position.z = -radius * 0.02;
    this.nozzleRing.renderOrder = 19;
    // Flattened onto the vent's own proportions, so the hot lip traces the
    // rectangular exit rather than drawing a circle across it.
    this.nozzleRing.scale.y = 1 / aspect;
    if (!this.modelOwnsExteriorNozzle) this.group.add(this.nozzleRing);

    // A compact HDR halo. The composited frame bypasses the bloom pass — Cesium
    // owns the world render — so the plume has to carry its own soft falloff or
    // a night burner reads as a hard-edged shape. Deliberately small: this
    // supports the core, it is not how the effect becomes visible.
    this.glow = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: glowTexture,
        color: new THREE.Color(0.5, 0.65, 1.4),
        transparent: true,
        opacity: 0,
        blending: THREE.AdditiveBlending,
        premultipliedAlpha: true,
        depthWrite: false,
        depthTest: true,
        toneMapped: false
      })
    );
    this.glow.name = `${name}-glow`;
    // Seated in the exit plane rather than floating behind it, so what the
    // player sees is the inside of the nozzle lit up.
    this.glow.position.z = -radius * 0.08;
    this.glow.scale.setScalar(radius);
    this.glow.renderOrder = 17;
    this.group.add(this.glow);

    // Local light so the rear fuselage and stabilators actually catch the
    // burner at night, rather than the flame floating in front of a dark tail.
    this.light = new THREE.PointLight(0x6da7ff, 0, radius * 46, 2);
    this.light.name = `${name}-light`;
    this.light.position.z = -radius * 1.2;
    this.group.add(this.light);
  }

  /** Placement of this engine in the aircraft's body frame. */
  setHardpoint(point: THREE.Vector3): void {
    this.group.position.copy(point);
  }

  /**
   * Seat this plume on its exhaust port, in the aircraft's body frame.
   *
   * Position *and* orientation, which is what `setHardpoint` could not express.
   * A vectoring nozzle swings the jet through twenty degrees while the exit
   * stays in its vent, and an engine that is canted relative to the airframe
   * never pointed down body −Z in the first place — neither is representable by
   * a position alone. Both come from the one resolved port, so the plume cannot
   * disagree with the heat haze or the wake about where the engine is aimed.
   */
  setPortTransform(position: THREE.Vector3, orientation: THREE.Quaternion): void {
    this.group.position.copy(position);
    this.group.quaternion.copy(orientation);
  }

  /**
   * Drive the whole assembly from the engine's physical state.
   *
   * @param reheat 0..1 afterburner spool.
   * @param dry 0..1 heat above idle at military power.
   * @param ignition 0..1 decaying spike as the burner lights.
   * @param densityRatio Air density over sea level.
   * @param mach Current Mach number.
   * @param elapsed Seconds, for the advected turbulence field.
   * @param steps Raymarch samples this frame; the LOD lever.
   * @param octaves Noise octaves; the quality lever.
   * @param daylight 0 at night, 1 in full sun — the halo is only needed at night.
   */
  update(
    reheat: number,
    dry: number,
    ignition: number,
    densityRatio: number,
    mach: number,
    elapsed: number,
    steps: number,
    octaves: number,
    daylight: number
  ): void {
    const energy = Math.max(dry * 0.16, reheat);
    const visible = energy > 0.004;

    // ── Nozzle rig and interior furnace ───────────────────────────────────────
    // Driven every frame, whether or not the plume itself is drawn, so the vent
    // is always in the right state: petals closed and the duct dark cold metal
    // at cutoff, irising open and glowing from deep inside as the burner spools.
    // Because the ring follows the afterburner spool, the opening reads as the
    // rig moving, not a brightness flick.
    const open = THREE.MathUtils.clamp(Math.max(dry * 0.35, reheat), 0, 1);
    // Converged (nearly closed) at idle/military power, flared wide open at full
    // reheat — the signature nozzle motion.
    const petalAngle = THREE.MathUtils.lerp(0.44, -0.14, open);
    for (const flap of this.petalFlaps) flap.rotation.y = petalAngle;
    const petalGlow = Math.max(dry * 0.14, reheat);
    this.petalMaterial.emissive.setRGB(
      petalGlow * 0.95,
      petalGlow * 0.3,
      petalGlow * 0.42
    );
    this.ductUniforms.uGlow.value = THREE.MathUtils.clamp(Math.max(dry * 0.5, reheat), 0, 1.2);
    this.ductUniforms.uReheat.value = reheat;
    this.ductUniforms.uTime.value = elapsed;
    (this.ductUniforms.uHot.value as THREE.Color).setRGB(
      1.55 + reheat * 0.7,
      0.68 + reheat * 0.5,
      0.92 + reheat * 0.4
    );
    // At extreme range the volume is a handful of pixels and the raymarch is
    // pure waste; the halo alone carries the engine as a bright point, which is
    // all it should be from a kilometre away.
    this.plume.visible = visible && steps > 0;
    this.glow.visible = visible;
    this.nozzleRing.visible = visible || dry > 0.001;
    if (!visible) {
      this.light.intensity = 0;
      this.length = 0;
      return;
    }

    const options = this.options;
    // Plume length follows the energy in the jet, not the keypress: at military
    // power there is barely any visible flame, and full reheat is roughly six
    // times longer. Thin air lets the jet expand further before it mixes out.
    const altitudeStretch = THREE.MathUtils.lerp(1, 1.3, 1 - densityRatio);
    const machStretch = 1 + THREE.MathUtils.clamp(mach, 0, 2.2) * 0.16;
    const lengthScale = (0.14 + reheat * 0.86) * altitudeStretch * machStretch;
    this.length = options.length * lengthScale;
    this.plume.scale.z = this.length;
    (this.uniforms.uScale.value as THREE.Vector3).z = this.length;
    this.uniforms.uLength.value = this.length;

    const radialScale = (0.72 + reheat * 0.28) * THREE.MathUtils.lerp(1, 1.18, 1 - densityRatio);
    const maxRadius = options.nozzleRadius * options.spread * radialScale;
    this.plume.scale.x = maxRadius;
    this.plume.scale.y = maxRadius;
    (this.uniforms.uScale.value as THREE.Vector3).x = maxRadius;
    (this.uniforms.uScale.value as THREE.Vector3).y = maxRadius;
    this.uniforms.uCoreRadius.value = THREE.MathUtils.clamp(
      options.nozzleRadius / maxRadius,
      0.05,
      0.92
    );

    this.uniforms.uTime.value = elapsed;
    this.uniforms.uReheat.value = reheat;
    this.uniforms.uDry.value = dry;
    this.uniforms.uIgnition.value = ignition;
    this.uniforms.uDensity.value = THREE.MathUtils.clamp(densityRatio, 0.05, 1);
    this.uniforms.uStretch.value = THREE.MathUtils.clamp(mach / 2.2, 0, 1);
    this.uniforms.uSteps.value = Math.round(steps);
    this.uniforms.uOctaves.value = Math.round(octaves);
    // Shock cells sit closer together in a shorter plume, and the whole
    // structure stretches with the jet.
    this.uniforms.uShockSpacing.value = options.shockSpacing * (0.65 + reheat * 0.35);
    // Advection speed rises with jet velocity, so the structure visibly runs
    // faster downstream under reheat.
    this.uniforms.uFlowSpeed.value = 1.1 + reheat * 2.6 + mach * 0.5;

    // Nozzle petals open under reheat, and the lip glows with the flame holder
    // behind it. A convergent-divergent nozzle visibly *opens* as the burner
    // lights and closes again as it cuts — and because the ring follows the
    // afterburner spool (which ramps over AFTERBURNER_SPOOL_UP/DOWN), that
    // widening reads as the vent rigging opening and closing rather than a
    // brightness flick. Driven harder here so the motion is legible from a chase
    // view, with the flame anchored exactly at the vent exit plane.
    const petals = options.variableNozzle ? 1 + reheat * 0.42 : 1 + reheat * 0.12;
    // Scaled per axis, not uniformly: `setScalar` would reset the vent's
    // flattening every frame and turn a rectangular nozzle back into a circle.
    this.nozzleRing.scale.set(petals, petals / this.aspect, 1);
    const lip = this.nozzleRing.material;
    // Always a faint warm ring at military power so the vent is visibly present,
    // blooming as the burner opens it.
    lip.opacity = THREE.MathUtils.clamp(dry * 0.4 + reheat * 0.9, 0, 1);
    lip.color.setRGB(1.15 + reheat * 0.85, 0.4 + reheat * 0.55, 0.07 + reheat * 0.75);

    const halo = this.glow.material;
    // Visible at night, almost gone in daylight — where the shock cells and the
    // heat shimmer are what sell the effect instead. Brighter than before per
    // unit area, because it is now concentrated in the aperture rather than
    // spread thinly over the whole tail.
    halo.opacity = THREE.MathUtils.clamp(
      reheat * reheat * 0.72 * THREE.MathUtils.lerp(1, 0.3, daylight) + dry * 0.06,
      0,
      1
    );
    // ── Kept inside the vent ────────────────────────────────────────────────
    // The halo is a camera-facing sprite, so it has no idea where the airframe
    // is: at the old six nozzle-radii it was nearly three metres across per
    // engine, which on a jet whose nozzles are a metre and a half apart meant
    // the burner glowed *around* the back of the aircraft instead of out of
    // its exhausts. Sized to the aperture it stays where the light actually
    // comes from — inside the vent — and the plume aft of it does the work of
    // carrying the flame downstream.
    const haloWidth = options.nozzleRadius * (1.05 + reheat * 0.75);
    this.glow.scale.set(haloWidth, haloWidth / this.aspect, 1);
    halo.color.setRGB(0.45 + reheat * 0.7, 0.6 + reheat * 0.3, 1.45 - reheat * 0.15);

    this.light.color.setRGB(0.3 + reheat * 0.8, 0.55 + reheat * 0.28, 1.5 - reheat * 0.55);
    this.light.intensity = (dry * 2 + reheat * 16) * (1 + ignition * 0.8);
  }

  /**
   * Multiply the physically-derived values by the development panel's knobs.
   *
   * Applied *after* the engine-state update so what is being tuned is always a
   * ratio against the real behaviour, and leaving a slider at 1 is guaranteed
   * to be identical to not having the panel at all.
   */
  applyTuning(tuning: {
    plumeLength: number;
    plumeWidth: number;
    coreIntensity: number;
    shockSpacing: number;
    shockIntensity: number;
    turbulence: number;
    glow: number;
  }): void {
    if (!this.plume.visible && !this.glow.visible) return;
    const scale = this.uniforms.uScale.value as THREE.Vector3;
    this.length *= tuning.plumeLength;
    this.plume.scale.z *= tuning.plumeLength;
    scale.z = this.plume.scale.z;
    this.uniforms.uLength.value = this.plume.scale.z;
    this.plume.scale.x *= tuning.plumeWidth;
    this.plume.scale.y *= tuning.plumeWidth;
    scale.x = this.plume.scale.x;
    scale.y = this.plume.scale.y;
    this.uniforms.uCoreRadius.value = THREE.MathUtils.clamp(
      this.options.nozzleRadius / Math.max(0.01, this.plume.scale.x),
      0.05,
      0.92
    );
    this.uniforms.uIntensity.value = this.options.afterburnerIntensity * tuning.coreIntensity;
    this.uniforms.uShockSpacing.value =
      (this.uniforms.uShockSpacing.value as number) * tuning.shockSpacing;
    this.uniforms.uShockIntensity.value = this.options.shockIntensity * tuning.shockIntensity;
    this.uniforms.uTurbulence.value = this.options.turbulence * tuning.turbulence;
    this.glow.material.opacity *= tuning.glow;
  }

  /**
   * Refresh the shader's copy of the camera position, in this engine's local
   * space. Done in `onBeforeRender` so it is exact for the camera actually
   * drawing the frame, including any dev/preview camera.
   */
  syncCamera(camera: THREE.Camera): void {
    if (!this.plume.visible) return;
    this.plume.updateMatrixWorld();
    this.cameraLocal.setFromMatrixPosition(camera.matrixWorld);
    this.plume.worldToLocal(this.cameraLocal);
    (this.uniforms.uCameraLocal.value as THREE.Vector3).copy(this.cameraLocal);
  }

  dispose(): void {
    this.plume.geometry.dispose();
    this.plume.material.dispose();
    this.nozzleRing.geometry.dispose();
    this.nozzleRing.material.dispose();
    this.nozzleInterior.geometry.dispose();
    this.nozzleInterior.material.dispose();
    this.petalGeometry.dispose();
    this.petalMaterial.dispose();
    this.glow.material.dispose();
  }
}

/**
 * One nozzle flap, hinged at the exit ring.
 *
 * A flat tapered quad in the hinge's local frame: the wide edge sits on the
 * exit ring (origin), the narrow edge reaches aft and slightly outward. The
 * flap is then tilted about its hinge each frame to open or close the throat —
 * so the whole iris is rigid geometry rotating on a hinge, exactly like the
 * real convergent-divergent hardware, rather than a scaled sprite.
 */
function buildPetalGeometry(radius: number): THREE.BufferGeometry {
  const count = 12;
  const width = (2 * Math.PI * radius / count) * 0.92;
  const tipWidth = width * 0.58;
  const length = radius * 1.05;
  const outward = radius * 0.12;
  const geometry = new THREE.BufferGeometry();
  const positions = new Float32Array([
    0, -width / 2, 0,
    0, width / 2, 0,
    outward, tipWidth / 2, -length,
    outward, -tipWidth / 2, -length
  ]);
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setIndex([0, 1, 2, 0, 2, 3]);
  geometry.computeVertexNormals();
  return geometry;
}

let sharedGlowTexture: THREE.DataTexture | null = null;

/**
 * A soft radial falloff, generated numerically.
 *
 * Built as raw data rather than through a 2D canvas so it works identically in
 * the browser and in a headless test, which has no DOM canvas at all.
 *
 * ## Why the colour channels carry the falloff too
 *
 * The halo sprite composites with `premultipliedAlpha: true`, which for a
 * *sprite* changes only the blend factor (`blendSrc` → `OneFactor`) — three's
 * sprite shader, unlike `MeshBasicMaterial`, has no `premultiplied_alpha_
 * fragment` chunk, so nothing ever multiplies RGB by alpha on the GPU. With a
 * flat white RGB that made every texel of the quad add the same full-intensity
 * white, and the halo rendered as a hard white *square* behind each nozzle
 * regardless of the falloff sitting unused in the alpha channel.
 *
 * So the falloff is baked into RGB here, which is what "premultiplied" means
 * in the first place. Alpha keeps it as well, so the texture is still correct
 * for any consumer that does its own blending.
 */
export function glowTexture(): THREE.DataTexture {
  if (sharedGlowTexture) return sharedGlowTexture;
  const size = 64;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const dx = ((x + 0.5) / size) * 2 - 1;
      const dy = ((y + 0.5) / size) * 2 - 1;
      const radius = Math.min(1, Math.sqrt(dx * dx + dy * dy));
      // A high exponent keeps the halo tight around the core. A broad falloff
      // here is exactly the "featureless bloom sphere" this must not become.
      const density = Math.pow(1 - radius, 2.6);
      const level = Math.round(density * 255);
      const offset = (y * size + x) * 4;
      data[offset] = level;
      data[offset + 1] = level;
      data[offset + 2] = level;
      data[offset + 3] = level;
    }
  }
  sharedGlowTexture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  sharedGlowTexture.minFilter = THREE.LinearFilter;
  sharedGlowTexture.magFilter = THREE.LinearFilter;
  sharedGlowTexture.generateMipmaps = false;
  sharedGlowTexture.needsUpdate = true;
  return sharedGlowTexture;
}
