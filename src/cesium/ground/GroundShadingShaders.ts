/**
 * The globe material: how the ground and the water are shaded.
 *
 * Cesium blends a globe material over the imagery and then lights the result
 * (`lighting * (a * material + (1 - a) * imagery)`), before ground atmosphere
 * and fog. The land part is a gentle slope/altitude tint. The water part
 * builds its radiance as
 *
 *   lighting * [(1 - F)(1 - f) imagery + f foam] + (1 - f)(F sky + specular)
 *
 * with F the Fresnel reflectance and f the whitecap cover, choosing the
 * material colour and alpha so Cesium's blend and lighting produce exactly
 * that: the photographed water stays lit as before, while reflection and
 * glitter carry their own radiance, glitter in HDR so it blooms.
 *
 * Material code compiles ahead of Cesium's globe shader, so it uses its own
 * uniforms and Cesium's automatic ones only; `jl*` names are renamed by
 * Cesium's material system.
 */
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

  // Water as (material colour, alpha) for Cesium's blend, per the header.
  vec4 jl_water(czm_materialInput materialInput) {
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
    vec3 specular = jl_ggx(n, v, sun, alpha) * czm_lightColorHdr * sunTransmittance
      * (sunUp * jlSkyParams.w);
    float moonUp = smoothstep(-0.02, 0.03, dot(jlMoon.xyz, upEC));
    specular += jl_ggx(n, v, jlMoon.xyz, max(alpha, 0.05)) * vec3(0.76, 0.84, 1.0)
      * (jlMoon.w * moonUp);

    // Whitecaps on the swell crests; where a pixel spans many, their mean cover.
    float foamDetail = jl_noised(jlFoamOctave.xyz + stretchedRel * jlFoamOctave.w).x;
    float crest = 0.55 * swell + 0.45 * foamDetail;
    float foamSharp = smoothstep(jlFoam.x - 0.035, jlFoam.x + 0.035, crest);
    float foam = mix(foamSharp, jlFoam.y, smoothstep(0.5, 2.0, footprint * jlFoamOctave.w));

    vec3 lighting = jl_cesiumLighting(upEC);
    float blend = fresnel + foam - fresnel * foam;
    vec3 color = (foam * vec3(jlFoam.z) + (1.0 - foam) * (fresnel * sky + specular) / lighting)
      / max(blend, 1e-3);
    return vec4(color, blend);
  }

  czm_material czm_getMaterial(czm_materialInput materialInput) {
    czm_material material = czm_getDefaultMaterial(materialInput);
    vec4 land = jl_landTint(materialInput);
    float water = 0.0;
    #ifdef HAS_WATER_MASK
    water = materialInput.waterMask * jlFoam.w;
    #endif
    if (water <= 0.0) {
      material.diffuse = land.rgb;
      material.alpha = land.a;
      return material;
    }
    vec4 sea = jl_water(materialInput);
    float landAlpha = (1.0 - water) * land.a;
    float seaAlpha = water * sea.a;
    float alpha = landAlpha + seaAlpha;
    material.diffuse = (land.rgb * landAlpha + sea.rgb * seaAlpha) / max(alpha, 1e-6);
    material.alpha = alpha;
    return material;
  }
`;
