import {
  CustomShader,
  CustomShaderMode,
  CustomShaderTranslucencyMode,
  LightingModel,
  UniformType,
  VaryingType,
  type Cesium3DTileset
} from "cesium";
import type { NightLightingState } from "../../world/night";

function createOsmNightShader(): CustomShader {
  return new CustomShader({
    mode: CustomShaderMode.MODIFY_MATERIAL,
    lightingModel: LightingModel.PBR,
    translucencyMode: CustomShaderTranslucencyMode.OPAQUE,
    uniforms: {
      u_nightFactor: { type: UniformType.FLOAT, value: 0 },
      u_localTimeHours: { type: UniformType.FLOAT, value: 12 },
      u_proxyWeight: { type: UniformType.FLOAT, value: 0 },
      u_aggregateWeight: { type: UniformType.FLOAT, value: 0 },
      u_floorWeight: { type: UniformType.FLOAT, value: 0 },
      u_windowWeight: { type: UniformType.FLOAT, value: 0 },
      u_localLightInteractionWeight: { type: UniformType.FLOAT, value: 0 }
    },
    varyings: {
      v_osmPosition: VaryingType.VEC3,
      v_osmNormal: VaryingType.VEC3
    },
    vertexShaderText: `
      void vertexMain(VertexInput vsInput, inout czm_modelVertexOutput vsOutput) {
        v_osmPosition = vsInput.attributes.positionMC;
        v_osmNormal = normalize(vsInput.attributes.normalMC);
      }
    `,
    fragmentShaderText: `
      float osmHash(vec2 point) {
        return fract(sin(dot(point, vec2(127.1, 311.7))) * 43758.5453123);
      }
      void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
        vec3 normal = normalize(v_osmNormal);
        float wall = 1.0 - smoothstep(0.62, 0.88, abs(normal.z));
        float horizontal = abs(normal.x) > abs(normal.y) ? v_osmPosition.y : v_osmPosition.x;
        vec2 metres = vec2(horizontal, v_osmPosition.z);
        vec2 cell = fract(metres / vec2(3.35, 3.2));
        vec2 index = floor(metres / vec2(3.35, 3.2));
        float pane = step(0.16, cell.x) * step(cell.x, 0.84)
          * step(0.22, cell.y) * step(cell.y, 0.78) * wall;
        float buildingSeed = osmHash(floor(v_osmPosition.xy * 0.002));
        float schedule = 0.12 + 0.7 * (1.0 - smoothstep(19.0, 4.0 + 24.0,
          u_localTimeHours < 4.0 ? u_localTimeHours + 24.0 : u_localTimeHours));
        float floorState = step(osmHash(vec2(index.y, buildingSeed * 91.0)), schedule);
        float windowState = step(osmHash(index + buildingSeed * 37.0), schedule);
        float dark = step(0.15, osmHash(vec2(buildingSeed, 71.0)));
        float emission = dark * u_nightFactor * (
          u_proxyWeight * (0.35 + 0.65 * schedule) * 0.05 * wall
          + u_aggregateWeight * schedule * 0.035 * wall
          + u_floorWeight * floorState * pane * 0.28
          + u_windowWeight * windowState * pane * 0.85
          + u_localLightInteractionWeight * windowState * (1.0 - pane) * wall * 0.09
        );
        material.emissive += vec3(1.0, 0.69, 0.38) * emission;
      }
    `
  });
}

/** Shared dynamic night state layered onto the loaded premium OSM geometry. */
export class OsmBuildingsNightShader {
  private readonly shader: CustomShader;
  private enabled = true;

  constructor(private readonly tileset: Cesium3DTileset) {
    this.shader = createOsmNightShader();
    tileset.customShader = this.shader;
  }

  get active(): boolean {
    return this.enabled;
  }

  /** Fixed-config benchmark control; never called by gameplay settings. */
  setEnabled(enabled: boolean): void {
    if (enabled === this.enabled) return;
    this.enabled = enabled;
    this.tileset.customShader = enabled ? this.shader : undefined;
  }

  update(state: NightLightingState): void {
    if (!this.enabled) return;
    this.shader.setUniform("u_nightFactor", state.nightFactor);
    this.shader.setUniform("u_localTimeHours", state.localTimeHours);
    this.shader.setUniform("u_proxyWeight", state.buildingProxyWeight);
    this.shader.setUniform("u_aggregateWeight", state.buildingAggregateWeight);
    this.shader.setUniform("u_floorWeight", state.floorWeight);
    this.shader.setUniform("u_windowWeight", state.windowWeight);
    this.shader.setUniform("u_localLightInteractionWeight", state.localLightInteractionWeight);
  }

  destroy(): void {
    if (this.tileset.customShader === this.shader) this.tileset.customShader = undefined;
    if (!this.shader.isDestroyed()) this.shader.destroy();
  }
}
