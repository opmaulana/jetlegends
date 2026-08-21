import {
  CustomShader,
  CustomShaderMode,
  CustomShaderTranslucencyMode,
  LightingModel,
  UniformType,
  VaryingType
} from "cesium";

/**
 * Texture-free façades. Position is already transformed by
 * EXT_mesh_gpu_instancing when this shader runs, so the lattice is measured in
 * meters and keeps a believable scale across differently sized buildings.
 */
export function createBuildingFacadeShader(): CustomShader {
  return new CustomShader({
    mode: CustomShaderMode.MODIFY_MATERIAL,
    lightingModel: LightingModel.PBR,
    translucencyMode: CustomShaderTranslucencyMode.OPAQUE,
    uniforms: {
      u_nightFactor: { type: UniformType.FLOAT, value: 0 },
      u_emissionEnabled: { type: UniformType.FLOAT, value: 1 },
      u_windowBrightness: { type: UniformType.FLOAT, value: 1 },
      u_localTimeHours: { type: UniformType.FLOAT, value: 12 },
      u_buildingProxyWeight: { type: UniformType.FLOAT, value: 0 },
      u_buildingAggregateWeight: { type: UniformType.FLOAT, value: 0 },
      u_floorWeight: { type: UniformType.FLOAT, value: 0 },
      u_windowWeight: { type: UniformType.FLOAT, value: 0 },
      u_localLightInteractionWeight: { type: UniformType.FLOAT, value: 0 }
    },
    varyings: {
      v_buildingPosition: VaryingType.VEC3,
      v_buildingNormal: VaryingType.VEC3,
      v_buildingId: VaryingType.FLOAT
    },
    vertexShaderText: `
      void vertexMain(VertexInput vsInput, inout czm_modelVertexOutput vsOutput) {
        v_buildingPosition = vsInput.attributes.positionMC;
        v_buildingNormal = normalize(vsInput.attributes.normalMC);
        v_buildingId = float(vsInput.featureIds.instanceFeatureId_0);
      }
    `,
    fragmentShaderText: `
      float buildingHash(float value) {
        return fract(sin(value * 127.1 + 311.7) * 43758.5453123);
      }

      float cyclicPeak(float hour, float peak, float halfWidth) {
        float delta = abs(hour - peak);
        delta = min(delta, 24.0 - delta);
        return 1.0 - smoothstep(0.0, halfWidth, delta);
      }

      float archetypeOccupancy(float archetype, float hour, float seed) {
        float office = 0.03 + 0.82 * cyclicPeak(hour, 15.0, 8.0)
          * (1.0 - 0.72 * cyclicPeak(hour, 2.5, 5.0));
        float residential = 0.10 + 0.72 * cyclicPeak(hour, 21.0, 7.0);
        float hotel = 0.32 + 0.36 * cyclicPeak(hour, 22.0, 9.0);
        float warehouse = 0.025 + 0.10 * cyclicPeak(hour, 19.0, 7.0);
        float hospital = 0.54 + 0.12 * cyclicPeak(hour, 19.0, 12.0);
        float profile = archetype < 0.2 ? residential :
          archetype < 0.4 ? office :
          archetype < 0.6 ? hotel :
          archetype < 0.8 ? warehouse : hospital;
        return clamp(profile * mix(0.72, 1.18, seed), 0.0, 1.0);
      }

      vec3 facadePalette(float style, float shade) {
        vec3 limestone = vec3(0.59, 0.55, 0.48);
        vec3 concrete = vec3(0.46, 0.49, 0.50);
        vec3 brick = vec3(0.42, 0.22, 0.15);
        vec3 glass = vec3(0.12, 0.22, 0.29);
        vec3 color = style < 0.25 ? limestone :
                     style < 0.50 ? concrete :
                     style < 0.75 ? brick : glass;
        return color * mix(0.78, 1.12, shade);
      }

      void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
        vec3 normal = normalize(v_buildingNormal);
        float idSeed = buildingHash(v_buildingId + 17.0);
        float shadeSeed = buildingHash(v_buildingId + 71.0);
        vec3 facade = facadePalette(idSeed, shadeSeed);

        float roof = smoothstep(0.68, 0.90, abs(normal.z));
        float horizontalMeters = abs(normal.x) > abs(normal.y)
          ? v_buildingPosition.y
          : v_buildingPosition.x;
        vec2 cell = fract(vec2(horizontalMeters / 3.35, v_buildingPosition.z / 3.15));
        float windowX = step(0.16, cell.x) * step(cell.x, 0.84);
        float windowY = step(0.23, cell.y) * step(cell.y, 0.78);
        float windowMask = windowX * windowY * (1.0 - roof);
        vec3 daylightGlass = mix(vec3(0.035, 0.065, 0.085), vec3(0.11, 0.19, 0.24), shadeSeed);
        if (u_emissionEnabled < 0.5) {
          vec3 unlitSurface = mix(facade, daylightGlass, windowMask);
          material.diffuse = mix(unlitSurface, facade * 0.56, roof);
          material.roughness = mix(0.84, 0.28, windowMask);
          material.emissive = vec3(0.0);
          material.alpha = 1.0;
          return;
        }

        // One stable hidden activity state resolves through aggregate, floor,
        // and window representations without CPU-side pane objects.
        vec2 windowIndex = floor(vec2(horizontalMeters / 3.35, v_buildingPosition.z / 3.15));
        float scheduleOffset = (buildingHash(v_buildingId + 93.0) - 0.5) * 1.8;
        float archetype = buildingHash(v_buildingId + 41.0);
        float occupancyLevel = archetypeOccupancy(
          archetype,
          mod(u_localTimeHours + scheduleOffset + 24.0, 24.0),
          idSeed
        );
        float buildingDark = step(0.16 + 0.24 * step(archetype, 0.2), buildingHash(v_buildingId + 219.0));
        float floorIndex = floor(v_buildingPosition.z / 3.15);
        float floorState = step(buildingHash(floorIndex * 37.0 + v_buildingId * 1.7), occupancyLevel);
        float paneState = step(
          buildingHash(dot(windowIndex, vec2(19.19, 7.13)) + v_buildingId),
          occupancyLevel
        );
        float occupancy = buildingDark * mix(floorState, paneState, u_windowWeight);
        vec3 nightGlass = mix(vec3(0.025, 0.035, 0.055), vec3(1.0, 0.68, 0.32), occupancy * u_nightFactor);
        vec3 windows = mix(daylightGlass, nightGlass, u_nightFactor);

        vec3 roofColor = facade * 0.56;
        vec3 surface = mix(facade, windows, windowMask);
        surface = mix(surface, roofColor, roof);

        material.diffuse = surface;
        material.roughness = mix(0.84, 0.28, windowMask);
        // The night ladder, innermost first. Proxy is whole-mass light with no
        // window structure at all — the honest reading of a building at the
        // altitude where its facade is a few pixels wide. It fades as
        // aggregate, floors and panes resolve, and because the LOD weights are
        // a normalized family the four can never sum to an overexposed city.
        float proxy = u_buildingProxyWeight * (0.35 + 0.65 * occupancyLevel) * 0.10;
        float aggregate = u_buildingAggregateWeight * occupancyLevel * 0.08 * (1.0 - roof);
        float floors = u_floorWeight * floorState * windowMask * 0.45;
        float windowsDetail = u_windowWeight * paneState * windowMask;
        // Facade spill: close in, a lit window throws light onto the wall
        // around it rather than ending at the pane's edge. Deliberately weak —
        // this is the contrast between dark surface and bright source (§12),
        // so the wall must stay clearly dimmer than the window lighting it.
        float spill = u_localLightInteractionWeight * occupancy
          * (1.0 - windowMask) * (1.0 - roof) * 0.10;
        material.emissive = vec3(1.0, 0.55, 0.22) * buildingDark
          * (proxy + aggregate + floors + windowsDetail + spill)
          * u_nightFactor * 0.72 * u_windowBrightness;
        material.alpha = 1.0;
      }
    `
  });
}
