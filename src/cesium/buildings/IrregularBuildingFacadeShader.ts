import {
  CustomShader,
  CustomShaderMode,
  CustomShaderTranslucencyMode,
  LightingModel,
  UniformType,
  VaryingType
} from "cesium";

/** Facade/night shader for worker-built arbitrary footprint meshes. */
export function createIrregularBuildingFacadeShader(): CustomShader {
  return new CustomShader({
    mode: CustomShaderMode.MODIFY_MATERIAL,
    lightingModel: LightingModel.PBR,
    translucencyMode: CustomShaderTranslucencyMode.OPAQUE,
    uniforms: {
      u_nightFactor: { type: UniformType.FLOAT, value: 0 },
      u_emissionEnabled: { type: UniformType.FLOAT, value: 1 },
      u_localTimeHours: { type: UniformType.FLOAT, value: 12 },
      u_buildingProxyWeight: { type: UniformType.FLOAT, value: 0 },
      u_buildingAggregateWeight: { type: UniformType.FLOAT, value: 0 },
      u_floorWeight: { type: UniformType.FLOAT, value: 0 },
      u_windowWeight: { type: UniformType.FLOAT, value: 0 },
      u_localLightInteractionWeight: { type: UniformType.FLOAT, value: 0 }
    },
    varyings: {
      v_facadeMeters: VaryingType.VEC2,
      v_surfaceNormal: VaryingType.VEC3,
      v_buildingSeed: VaryingType.FLOAT,
      v_archetype: VaryingType.FLOAT
    },
    vertexShaderText: `
      void vertexMain(VertexInput vsInput, inout czm_modelVertexOutput vsOutput) {
        v_facadeMeters = vsInput.attributes.texCoord_0;
        v_surfaceNormal = normalize(vsInput.attributes.normalMC);
        v_buildingSeed = vsInput.attributes.texCoord_1.x;
        v_archetype = vsInput.attributes.texCoord_1.y;
      }
    `,
    fragmentShaderText: `
      float irregularHash(float value) {
        return fract(sin(value * 127.1 + 311.7) * 43758.5453123);
      }

      float cyclicPeak(float hour, float peak, float halfWidth) {
        float delta = min(abs(hour - peak), 24.0 - abs(hour - peak));
        return 1.0 - smoothstep(0.0, halfWidth, delta);
      }

      float occupancyFor(float archetype, float hour, float seed) {
        float residential = 0.10 + 0.72 * cyclicPeak(hour, 21.0, 7.0);
        float office = 0.03 + 0.82 * cyclicPeak(hour, 15.0, 8.0)
          * (1.0 - 0.72 * cyclicPeak(hour, 2.5, 5.0));
        float hotel = 0.32 + 0.36 * cyclicPeak(hour, 22.0, 9.0);
        float warehouse = 0.025 + 0.10 * cyclicPeak(hour, 19.0, 7.0);
        float hospital = 0.54 + 0.12 * cyclicPeak(hour, 19.0, 12.0);
        float profile = archetype < 0.5 ? residential :
          archetype < 1.5 ? office :
          archetype < 2.5 ? hotel :
          archetype < 3.5 ? warehouse : hospital;
        return clamp(profile * mix(0.72, 1.18, seed), 0.0, 1.0);
      }

      vec3 facadePalette(float seed) {
        vec3 limestone = vec3(0.59, 0.55, 0.48);
        vec3 concrete = vec3(0.46, 0.49, 0.50);
        vec3 brick = vec3(0.42, 0.22, 0.15);
        vec3 glass = vec3(0.12, 0.22, 0.29);
        return seed < 0.25 ? limestone : seed < 0.50 ? concrete : seed < 0.75 ? brick : glass;
      }

      void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
        vec3 normal = normalize(v_surfaceNormal);
        float idSeed = irregularHash(v_buildingSeed + 17.0);
        float roof = smoothstep(0.68, 0.90, abs(normal.z));
        vec2 cell = fract(vec2(v_facadeMeters.x / 3.35, v_facadeMeters.y / 3.15));
        float windowMask = step(0.16, cell.x) * step(cell.x, 0.84)
          * step(0.23, cell.y) * step(cell.y, 0.78) * (1.0 - roof);
        vec3 facade = facadePalette(irregularHash(v_buildingSeed + 71.0));
        vec3 daylightGlass = vec3(0.06, 0.11, 0.14);
        if (u_emissionEnabled < 0.5) {
          material.diffuse = mix(mix(facade, daylightGlass, windowMask), facade * 0.56, roof);
          material.roughness = mix(0.84, 0.28, windowMask);
          material.emissive = vec3(0.0);
          material.alpha = 1.0;
          return;
        }
        vec2 windowIndex = floor(vec2(v_facadeMeters.x / 3.35, v_facadeMeters.y / 3.15));
        float scheduleOffset = (irregularHash(v_buildingSeed + 93.0) - 0.5) * 1.8;
        float occupancyLevel = occupancyFor(
          v_archetype,
          mod(u_localTimeHours + scheduleOffset + 24.0, 24.0),
          idSeed
        );
        float buildingDark = step(0.18, irregularHash(v_buildingSeed + 219.0));
        float floorIndex = floor(v_facadeMeters.y / 3.15);
        float floorState = step(irregularHash(floorIndex * 37.0 + v_buildingSeed), occupancyLevel);
        float paneState = step(
          irregularHash(dot(windowIndex, vec2(19.19, 7.13)) + v_buildingSeed),
          occupancyLevel
        );
        float occupancy = buildingDark * mix(floorState, paneState, u_windowWeight);
        vec3 nightGlass = mix(vec3(0.025, 0.035, 0.055), vec3(1.0, 0.68, 0.32), occupancy);
        vec3 windows = mix(daylightGlass, nightGlass, u_nightFactor);
        material.diffuse = mix(mix(facade, windows, windowMask), facade * 0.56, roof);
        material.roughness = mix(0.84, 0.28, windowMask);
        // Same ladder as BuildingFacadeShader; see the commentary there.
        float proxy = u_buildingProxyWeight * (0.35 + 0.65 * occupancyLevel) * 0.10;
        float aggregate = u_buildingAggregateWeight * occupancyLevel * 0.08 * (1.0 - roof);
        float floors = u_floorWeight * floorState * windowMask * 0.45;
        float windowsDetail = u_windowWeight * paneState * windowMask;
        float spill = u_localLightInteractionWeight * occupancy
          * (1.0 - windowMask) * (1.0 - roof) * 0.10;
        material.emissive = vec3(1.0, 0.55, 0.22) * buildingDark
          * (proxy + aggregate + floors + windowsDetail + spill) * u_nightFactor * 0.72;
        material.alpha = 1.0;
      }
    `
  });
}
