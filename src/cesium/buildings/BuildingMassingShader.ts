import {
  CustomShader,
  CustomShaderMode,
  CustomShaderTranslucencyMode,
  LightingModel,
  UniformType,
  VaryingType
} from "cesium";

/**
 * Cheap shader for the persistent city-mass tier.
 *
 * Massing answers only "a building exists here". Running the facade shader's
 * floor schedule, pane lattice, spill and window hashes over every one of a
 * city's tens of thousands of proxy boxes defeats that tier's purpose and
 * duplicates the structural/full representations. Keep stable material and
 * aggregate night emission, but leave resolved facade work to the near tiers.
 */
export function createBuildingMassingShader(): CustomShader {
  return new CustomShader({
    mode: CustomShaderMode.MODIFY_MATERIAL,
    lightingModel: LightingModel.PBR,
    translucencyMode: CustomShaderTranslucencyMode.OPAQUE,
    uniforms: {
      u_nightFactor: { type: UniformType.FLOAT, value: 0 },
      u_emissionEnabled: { type: UniformType.FLOAT, value: 1 },
      u_buildingProxyWeight: { type: UniformType.FLOAT, value: 0 },
      u_buildingAggregateWeight: { type: UniformType.FLOAT, value: 0 }
    },
    varyings: {
      v_massingNormal: VaryingType.VEC3,
      v_massingId: VaryingType.FLOAT
    },
    vertexShaderText: `
      void vertexMain(VertexInput vsInput, inout czm_modelVertexOutput vsOutput) {
        v_massingNormal = normalize(vsInput.attributes.normalMC);
        v_massingId = float(vsInput.featureIds.instanceFeatureId_0);
      }
    `,
    fragmentShaderText: `
      float massingHash(float value) {
        return fract(sin(value * 127.1 + 311.7) * 43758.5453123);
      }

      void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
        float seed = massingHash(v_massingId + 17.0);
        float shade = mix(0.78, 1.08, massingHash(v_massingId + 71.0));
        vec3 limestone = vec3(0.51, 0.48, 0.43);
        vec3 concrete = vec3(0.39, 0.42, 0.43);
        vec3 brick = vec3(0.36, 0.20, 0.15);
        vec3 facade = (seed < 0.42 ? limestone : seed < 0.78 ? concrete : brick) * shade;
        float roof = smoothstep(0.68, 0.90, abs(normalize(v_massingNormal).z));

        material.diffuse = mix(facade, facade * 0.58, roof);
        material.roughness = 0.86;
        if (u_emissionEnabled < 0.5) {
          material.emissive = vec3(0.0);
          material.alpha = 1.0;
          return;
        }
        float occupancy = mix(0.22, 0.72, massingHash(v_massingId + 219.0));
        float aggregate = u_buildingProxyWeight * 0.075
          + u_buildingAggregateWeight * 0.045 * (1.0 - roof);
        material.emissive = vec3(1.0, 0.57, 0.25)
          * aggregate * occupancy * u_nightFactor;
        material.alpha = 1.0;
      }
    `
  });
}
