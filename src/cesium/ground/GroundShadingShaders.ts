/**
 * The globe material: how the ground and the water are shaded.
 *
 * Cesium blends a globe material over the imagery and then lights the result
 * (`L * (a * material + (1 - a) * imagery)`, L its globe lighting), before
 * ground atmosphere and fog. Every surface here is described as
 *
 *   L r (w imagery + c) + e + (1 - s) g
 *
 * w: how much of the photographed imagery is still seen (less where it is
 *    wet, foamy or reflecting); c: extra lit colour (the land tint, foam);
 * e: radiance not from the sun (sky reflections, moon glitter); g: sun
 *    glitter, in HDR so it blooms; s: share of direct sun the clouds block,
 *    and r = what Cesium's lighting becomes with only its direct term
 *    shadowed, over what it is.
 *
 * Land is a slope/altitude tint, darkened and given a sky sheen when wet.
 * Water is Fresnel-weighted sky over the imagery, with glitter and foam. The
 * material colour and alpha are chosen so Cesium's blend and lighting produce
 * exactly that sum.
 *
 * Material code compiles ahead of Cesium's globe shader, so it uses its own
 * uniforms and Cesium's automatic ones only; `jl*` names are renamed by
 * Cesium's material system.
 */
/** Cumulus volumes that cast shadows on the ground, nearest first. */
export const CLOUD_SHADOW_SLOTS = 12;

export const GROUND_SHADING_GLSL = /* glsl */ `
  const float JL_PI = 3.14159265;
  // Noise lattice period; must match GroundNoise.NOISE_PERIOD.
  const float JL_NOISE_PERIOD = 256.0;

  vec3 jl_hash33(vec3 cell) {
    cell = mod(cell, JL_NOISE_PERIOD);
    vec3 p = fract(cell * vec3(0.1031, 0.1030, 0.0973));
    p += dot(p, p.yxz + 33.33);
    return fract((p.xxy + p.yxx) * p.zyx) * 2.0 - 1.0;
  }

  // Quintic gradient noise with its analytic gradient (Quilez); mirrored in GroundNoise.ts.
  vec4 jl_noised(vec3 x) {
    vec3 i = floor(x);
    vec3 f = x - i;
    vec3 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
    vec3 du = 30.0 * f * f * (f * (f - 2.0) + 1.0);
    vec3 ga = jl_hash33(i);
    vec3 gb = jl_hash33(i + vec3(1.0, 0.0, 0.0));
    vec3 gc = jl_hash33(i + vec3(0.0, 1.0, 0.0));
    vec3 gd = jl_hash33(i + vec3(1.0, 1.0, 0.0));
    vec3 ge = jl_hash33(i + vec3(0.0, 0.0, 1.0));
    vec3 gf = jl_hash33(i + vec3(1.0, 0.0, 1.0));
    vec3 gg = jl_hash33(i + vec3(0.0, 1.0, 1.0));
    vec3 gh = jl_hash33(i + vec3(1.0, 1.0, 1.0));
    float va = dot(ga, f);
    float vb = dot(gb, f - vec3(1.0, 0.0, 0.0));
    float vc = dot(gc, f - vec3(0.0, 1.0, 0.0));
    float vd = dot(gd, f - vec3(1.0, 1.0, 0.0));
    float ve = dot(ge, f - vec3(0.0, 0.0, 1.0));
    float vf = dot(gf, f - vec3(1.0, 0.0, 1.0));
    float vg = dot(gg, f - vec3(0.0, 1.0, 1.0));
    float vh = dot(gh, f - vec3(1.0, 1.0, 1.0));
    float k = -va + vb + vc - vd + ve - vf - vg + vh;
    float value = va + u.x * (vb - va) + u.y * (vc - va) + u.z * (ve - va)
      + u.x * u.y * (va - vb - vc + vd) + u.y * u.z * (va - vc - ve + vg)
      + u.z * u.x * (va - vb - ve + vf) + k * u.x * u.y * u.z;
    vec3 gradient = ga + u.x * (gb - ga) + u.y * (gc - ga) + u.z * (ge - ga)
      + u.x * u.y * (ga - gb - gc + gd) + u.y * u.z * (ga - gc - ge + gg)
      + u.z * u.x * (ga - gb - ge + gf) + (-ga + gb + gc - gd + ge - gf - gg + gh) * u.x * u.y * u.z
      + du * (vec3(vb, vc, ve) - va
        + u.yzx * vec3(va - vb - vc + vd, va - vc - ve + vg, va - vb - ve + vf)
        + u.zxy * vec3(va - vb - ve + vf, va - vb - vc + vd, va - vc - ve + vg)
        + u.yzx * u.zxy * k);
    return vec4(value, gradient);
  }

  // What Cesium will multiply this material by: its globe lighting, replicated.
  vec3 jl_cesiumLighting(vec3 normalEC) {
    #if defined(ENABLE_VERTEX_LIGHTING)
    float diffuse = clamp(
      max(dot(normalEC, czm_lightDirectionEC), 0.0) * jlLighting.x + jlLighting.y, 0.0, 1.0);
    return max(czm_lightColor * diffuse, vec3(1e-3));
    #elif defined(ENABLE_DAYNIGHT_SHADING)
    float diffuse = clamp(max(dot(normalEC, czm_lightDirectionEC), 0.0) * 5.0 + 0.3, 0.0, 1.0);
    diffuse = mix(1.0, diffuse, jlLighting.w);
    return max(czm_lightColor * diffuse, vec3(1e-3));
    #else
    return vec3(1.0);
    #endif
  }

  // Relative air mass along a ray at elevation sine mu (Kasten-Young shape, finite at the horizon).
  float jl_airmass(float mu) {
    mu = max(mu, 0.0);
    return 1.0 / (mu + 0.0247 * exp(-11.0 * mu));
  }

  // Vertical optical depth from Cesium's own scattering coefficients and scale heights.
  vec3 jl_opticalDepth() {
    return jlSky.xyz * 8000.0 + vec3(jlSky.w * 1200.0);
  }

  // Single-scattering sky radiance seen along direction (Hoffman-Preetham form).
  vec3 jl_skyRadiance(vec3 direction, vec3 up, vec3 sun) {
    float mu = dot(direction, up);
    float sunMu = dot(sun, up);
    float cosTheta = dot(direction, sun);
    vec3 tau = jl_opticalDepth();
    vec3 inscattered = 1.0 - exp(-tau * jl_airmass(mu));
    vec3 sunTransmittance = exp(-tau * jl_airmass(sunMu));
    float g = jlSkyParams.x;
    float rayleighPhase = 0.0596831 * (1.0 + cosTheta * cosTheta);
    float miePhase = 0.0795775 * (1.0 - g * g)
      / pow(max(1.0 + g * g - 2.0 * g * cosTheta, 1e-4), 1.5);
    vec3 betaR = jlSky.xyz;
    vec3 albedo = (betaR * rayleighPhase + vec3(jlSky.w * miePhase)) / (betaR + vec3(jlSky.w));
    float daylight = smoothstep(-0.12, 0.02, sunMu);
    return albedo * inscattered * sunTransmittance * daylight * jlSkyParams.y + vec3(jlSkyParams.z);
  }

  // GGX microfacet specular times the cosine, for a light of unit radiance.
  float jl_ggx(vec3 n, vec3 v, vec3 l, float alpha) {
    float nDotL = dot(n, l);
    if (nDotL <= 0.0) return 0.0;
    vec3 h = normalize(v + l);
    float nDotH = max(dot(n, h), 0.0);
    float nDotV = max(dot(n, v), 1e-3);
    float a2 = alpha * alpha;
    float d = nDotH * nDotH * (a2 - 1.0) + 1.0;
    float distribution = a2 / (JL_PI * d * d);
    float k = alpha * 0.5;
    float visibility = 1.0 / ((nDotL * (1.0 - k) + k) * (nDotV * (1.0 - k) + k));
    float fresnel = 0.02 + 0.98 * pow(1.0 - max(dot(v, h), 0.0), 5.0);
    return distribution * visibility * fresnel * 0.25 * nDotL;
  }

  // One resolved wave octave: its slope, faded out where a pixel cannot hold it.
  vec3 jl_waveSlope(vec4 octave, vec3 stretchedRel, float footprint, float scale,
                    inout float filteredSlope, out float value) {
    float keep = 1.0 - smoothstep(0.35, 1.5, footprint * octave.w);
    vec4 n = jl_noised(octave.xyz + stretchedRel * octave.w);
    value = n.x;
    vec3 w = jlWind.xyz;
    // Chain rule through the (symmetric) stretch along the wind.
    vec3 gradient = n.yzw + w * (dot(w, n.yzw) * jlWind.w);
    float meanSquare = scale * scale * 0.4966;  // squared tangent-gradient RMS of the noise
    filteredSlope += meanSquare * (1.0 - keep * keep);
    return gradient * (scale * keep);
  }

  vec4 jl_landTint(czm_materialInput materialInput) {
    float height = materialInput.height;
    float slope = clamp(materialInput.slope / czm_piOverTwo, 0.0, 1.0);
    float cliffs = smoothstep(0.28, 0.78, slope);
    float alpine = smoothstep(1800.0, 3900.0, height);
    float snow = smoothstep(3200.0, 4700.0, height) * (1.0 - smoothstep(0.42, 0.82, slope));
    float glacier = smoothstep(4400.0, 5900.0, height) * (1.0 - cliffs * 0.7);
    float coast = (1.0 - smoothstep(6.0, 32.0, abs(height)))
      * (1.0 - smoothstep(0.12, 0.34, slope));
    vec3 tint = mix(vec3(0.30, 0.36, 0.28), vec3(0.31, 0.29, 0.27), cliffs);
    tint = mix(tint, vec3(0.91, 0.95, 0.985), snow);
    tint = mix(tint, vec3(0.66, 0.84, 0.94), glacier * 0.52);
    tint = mix(tint, vec3(0.68, 0.59, 0.40), coast);
    float feature = max(max(cliffs * 0.48, alpine * 0.12), snow * 0.62);
    feature = max(feature, glacier * 0.42);
    feature = max(feature, coast * 0.26);
    return vec4(tint, clamp(detailStrength * feature, 0.0, 0.42));
  }

  // The parts of a surface's radiance, per the header.
  struct JlSurface {
    float imagery;
    vec3 lit;
    vec3 emitted;
    vec3 glitter;
  };

  JlSurface jl_water(czm_materialInput materialInput) {
    vec3 toEye = materialInput.positionToEyeEC;
    float distance = length(toEye);
    vec3 v = toEye / max(distance, 1e-3);
    vec3 upEC = materialInput.normalEC;
    vec3 upWC = czm_inverseViewRotation * upEC;
    vec3 relWC = czm_inverseViewRotation * (-toEye);
    vec3 w = jlWind.xyz;
    vec3 stretchedRel = relWC + w * (dot(w, relWC) * jlWind.w);

    // Ground metres under one pixel, stretched at grazing angles.
    float pixelMeters = distance / (czm_projection[1][1] * 0.5 * czm_viewport.w);
    float footprint = pixelMeters / max(dot(upEC, v), 0.08);

    float filteredSlope = 0.0;
    float swell;
    float unused;
    vec3 slope = jl_waveSlope(jlOctave0, stretchedRel, footprint, jlSlopes.x, filteredSlope, swell);
    slope += jl_waveSlope(jlOctave1, stretchedRel, footprint, jlSlopes.y, filteredSlope, unused);
    slope += jl_waveSlope(jlOctave2, stretchedRel, footprint, jlSlopes.z, filteredSlope, unused);
    slope -= upWC * dot(slope, upWC);
    vec3 n = normalize(czm_viewRotation * normalize(upWC - slope));
    float alpha = sqrt(max(jlSlopes.w + filteredSlope, 1e-4));

    float nDotV = max(dot(n, v), 1e-3);
    float fresnel = 0.02 + 0.98 * pow(1.0 - nDotV, 5.0);
    vec3 reflected = reflect(-v, n);
    vec3 sky = jl_skyRadiance(reflected, upEC, czm_sunDirectionEC);
    // A reflection aimed below the horizon sees the sea, not the sky.
    sky *= mix(0.35, 1.0, smoothstep(-0.05, 0.02, dot(reflected, upEC)));

    vec3 sun = czm_lightDirectionEC;
    float sunUp = smoothstep(-0.02, 0.03, dot(sun, upEC));
    vec3 sunTransmittance = exp(-jl_opticalDepth() * jl_airmass(dot(sun, upEC)));
    vec3 glitter = jl_ggx(n, v, sun, alpha) * czm_lightColorHdr * sunTransmittance
      * (sunUp * jlSkyParams.w);
    float moonUp = smoothstep(-0.02, 0.03, dot(jlMoon.xyz, upEC));
    vec3 moonGlitter = jl_ggx(n, v, jlMoon.xyz, max(alpha, 0.05)) * vec3(0.76, 0.84, 1.0)
      * (jlMoon.w * moonUp);

    // Whitecaps on the swell crests; where a pixel spans many, their mean cover.
    float foamDetail = jl_noised(jlFoamOctave.xyz + stretchedRel * jlFoamOctave.w).x;
    float crest = 0.55 * swell + 0.45 * foamDetail;
    float foamSharp = smoothstep(jlFoam.x - 0.035, jlFoam.x + 0.035, crest);
    float foam = mix(foamSharp, jlFoam.y, smoothstep(0.5, 2.0, footprint * jlFoamOctave.w));

    JlSurface surface;
    surface.imagery = (1.0 - fresnel) * (1.0 - foam);
    surface.lit = vec3(foam * jlFoam.z);
    surface.emitted = (1.0 - foam) * (fresnel * sky + moonGlitter);
    surface.glitter = (1.0 - foam) * glitter;
    return surface;
  }

  // How much near-ground detail darkens a land pixel: micro-relief shaded by
  // the sun, plus albedo variation, both world-anchored. Cesium's blend can
  // darken the imagery but never brighten it, so this works like a detail
  // map in its darkening form; its mean is a few percent at most.
  float jl_groundDetail(czm_materialInput materialInput, vec3 v, vec3 n) {
    // Near-ground influence: 0 at altitude, 1 low over the ground.
    float strength = jlWeather.z;
    if (strength <= 0.0) return 0.0;
    vec3 toEye = materialInput.positionToEyeEC;
    float distance = length(toEye);
    float pixelMeters = distance / (czm_projection[1][1] * 0.5 * czm_viewport.w);
    float footprint = pixelMeters / max(dot(n, v), 0.15);
    // Each octave only where a pixel is small enough to hold it.
    float keep0 = 1.0 - smoothstep(0.3, 1.0, footprint * jlDetail0.w);
    float keep1 = 1.0 - smoothstep(0.3, 1.0, footprint * jlDetail1.w);
    if (keep0 <= 0.0) return 0.0;
    vec3 rel = czm_inverseViewRotation * (-toEye);
    vec4 coarse = jl_noised(jlDetail0.xyz + rel * jlDetail0.w);
    vec4 fine = keep1 > 0.0 ? jl_noised(jlDetail1.xyz + rel * jlDetail1.w) : vec4(0.0);
    vec3 upWC = czm_inverseViewRotation * n;
    // Slopes of a few degrees, the finer octave steeper as real ground is.
    vec3 slope = coarse.yzw * (0.22 * keep0) + fine.yzw * (0.32 * keep1);
    slope -= upWC * dot(slope, upWC);
    vec3 relief = normalize(czm_viewRotation * normalize(upWC - slope));
    vec3 sun = czm_lightDirectionEC;
    float direct = max(dot(n, sun), 0.0);
    float shade = direct > 0.02 ? clamp(max(dot(relief, sun), 0.0) / direct, 0.0, 1.0) : 1.0;
    float albedo = clamp(0.5 + (0.6 * coarse.x * keep0 + 0.4 * fine.x * keep1) * 2.6, 0.0, 1.0);
    return strength * keep0 * (0.22 * (1.0 - shade) + 0.09 * albedo);
  }

  JlSurface jl_land(czm_materialInput materialInput) {
    vec4 tint = jl_landTint(materialInput);
    float wet = jlWeather.x;
    // Water in the pores darkens the ground; a wet film reflects the sky at
    // grazing angles.
    vec3 v = normalize(materialInput.positionToEyeEC);
    vec3 n = materialInput.normalEC;
    float sheen = wet * 0.35 * (0.02 + 0.98 * pow(1.0 - max(dot(n, v), 0.0), 5.0));
    float darken = (1.0 - 0.3 * wet) * (1.0 - sheen) * (1.0 - jl_groundDetail(materialInput, v, n));
    JlSurface surface;
    surface.imagery = (1.0 - tint.a) * darken;
    surface.lit = tint.rgb * (tint.a * darken);
    surface.emitted = sheen > 0.0
      ? sheen * jl_skyRadiance(reflect(-v, n), n, czm_sunDirectionEC)
      : vec3(0.0);
    surface.glitter = vec3(0.0);
    return surface;
  }

  // Share of direct sun one cumulus volume blocks at a ground point: step
  // toward the sun to the cloud's mid-height plane, then a soft ellipse.
  // a = (centre relative to the camera, opacity); b, c = the cloud's axes
  // divided by its half extents; all in Earth-fixed axes.
  // ragged: noise in [-1, 1] that roughens the footprint's edge.
  float jl_cloudShadow(vec3 groundRel, vec3 sunWC, vec3 upWC, float ragged,
                       vec4 a, vec4 b, vec4 c) {
    if (a.w <= 0.0) return 0.0;
    float rise = dot(a.xyz - groundRel, upWC);
    float sunUp = dot(sunWC, upWC);
    if (rise <= 0.0 || sunUp <= 0.02) return 0.0;
    vec3 p = groundRel + sunWC * (rise / sunUp) - a.xyz;
    float r = length(vec2(dot(p, b.xyz), dot(p, c.xyz))) * (1.0 + 0.3 * ragged);
    return a.w * (1.0 - smoothstep(0.45, 1.0, r));
  }

  float jl_cloudShadows(czm_materialInput materialInput) {
    if (jlWeather.y <= 0.0) return 0.0;
    vec3 groundRel = czm_inverseViewRotation * (-materialInput.positionToEyeEC);
    vec3 upWC = czm_inverseViewRotation * materialInput.normalEC;
    vec3 sunWC = czm_inverseViewRotation * czm_sunDirectionEC;
    // One noise read per pixel roughens every cloud's edge alike.
    float ragged = jl_noised(jlShadowOctave.xyz + groundRel * jlShadowOctave.w).x * 2.5;
    float lit = 1.0;
${Array.from(
  { length: CLOUD_SHADOW_SLOTS },
  (_, slot) =>
    `    lit *= 1.0 - jl_cloudShadow(groundRel, sunWC, upWC, ragged, jlCloud${slot}a, jlCloud${slot}b, jlCloud${slot}c);`
).join("\n")}
    return 1.0 - lit;
  }

  // Cesium's lighting with only its direct term scaled by (1 - shadow).
  vec3 jl_shadowedLighting(vec3 normalEC, float shadow) {
    #if defined(ENABLE_VERTEX_LIGHTING)
    float diffuse = clamp(
      max(dot(normalEC, czm_lightDirectionEC), 0.0) * jlLighting.x * (1.0 - shadow) + jlLighting.y,
      0.0, 1.0);
    return max(czm_lightColor * diffuse, vec3(1e-3));
    #elif defined(ENABLE_DAYNIGHT_SHADING)
    float diffuse = clamp(
      max(dot(normalEC, czm_lightDirectionEC), 0.0) * 5.0 * (1.0 - shadow) + 0.3, 0.0, 1.0);
    diffuse = mix(1.0, diffuse, jlLighting.w);
    return max(czm_lightColor * diffuse, vec3(1e-3));
    #else
    return vec3(1.0);
    #endif
  }

  czm_material czm_getMaterial(czm_materialInput materialInput) {
    czm_material material = czm_getDefaultMaterial(materialInput);
    float water = 0.0;
    #ifdef HAS_WATER_MASK
    water = materialInput.waterMask * jlFoam.w;
    #endif
    JlSurface surface = jl_land(materialInput);
    if (water > 0.0) {
      JlSurface sea = jl_water(materialInput);
      surface.imagery = mix(surface.imagery, sea.imagery, water);
      surface.lit = mix(surface.lit, sea.lit, water);
      surface.emitted = mix(surface.emitted, sea.emitted, water);
      surface.glitter = mix(surface.glitter, sea.glitter, water);
    }
    float shadow = jl_cloudShadows(materialInput);
    vec3 lighting = jl_cesiumLighting(materialInput.normalEC);
    float ratio = shadow > 0.0
      ? dot(jl_shadowedLighting(materialInput.normalEC, shadow), vec3(1.0)) / dot(lighting, vec3(1.0))
      : 1.0;
    // L (A M + (1 - A) imagery) = L r (w imagery + c) + e + (1 - s) g
    float alpha = clamp(1.0 - ratio * surface.imagery, 0.0, 1.0);
    vec3 premultiplied = ratio * surface.lit
      + (surface.emitted + (1.0 - shadow) * surface.glitter) / lighting;
    material.diffuse = alpha > 1e-5 ? premultiplied / alpha : vec3(0.0);
    material.alpha = alpha;
    return material;
  }
`;
