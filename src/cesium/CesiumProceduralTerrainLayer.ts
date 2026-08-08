import { Material, type Viewer } from "cesium";

/**
 * Procedural classification evaluated directly on Cesium World Terrain.
 * Height and slope come from the Cesium tile being drawn, so procedural detail,
 * imagery, buildings and runways all share one geometry and one depth pass.
 */
export class CesiumProceduralTerrainLayer {
  private readonly material: Material;

  constructor(private readonly viewer: Viewer) {
    this.material = new Material({
      translucent: true,
      fabric: {
        type: "JetLegendsProceduralTerrain",
        uniforms: { detailStrength: 0.34 },
        source: `
          czm_material czm_getMaterial(czm_materialInput materialInput)
          {
            czm_material material = czm_getDefaultMaterial(materialInput);
            float height = materialInput.height;
            float slope = clamp(materialInput.slope / czm_piOverTwo, 0.0, 1.0);

            float cliffs = smoothstep(0.28, 0.78, slope);
            float alpine = smoothstep(1800.0, 3900.0, height);
            float snow = smoothstep(3200.0, 4700.0, height)
              * (1.0 - smoothstep(0.42, 0.82, slope));
            float glacier = smoothstep(4400.0, 5900.0, height)
              * (1.0 - cliffs * 0.7);
            float coast = (1.0 - smoothstep(6.0, 32.0, abs(height)))
              * (1.0 - smoothstep(0.12, 0.34, slope));

            vec3 rockColor = vec3(0.31, 0.29, 0.27);
            vec3 alpineColor = vec3(0.30, 0.36, 0.28);
            vec3 snowColor = vec3(0.91, 0.95, 0.985);
            vec3 glacierColor = vec3(0.66, 0.84, 0.94);
            vec3 coastColor = vec3(0.68, 0.59, 0.40);

            vec3 tint = mix(alpineColor, rockColor, cliffs);
            tint = mix(tint, snowColor, snow);
            tint = mix(tint, glacierColor, glacier * 0.52);
            tint = mix(tint, coastColor, coast);

            float feature = max(max(cliffs * 0.48, alpine * 0.12), snow * 0.62);
            feature = max(feature, glacier * 0.42);
            feature = max(feature, coast * 0.26);
            material.diffuse = tint;
            material.alpha = clamp(detailStrength * feature, 0.0, 0.42);
            material.specular = mix(0.02, 0.18, max(snow, glacier));
            material.shininess = mix(3.0, 18.0, max(snow, glacier));
            return material;
          }
        `
      }
    });
    viewer.scene.globe.material = this.material;
  }

  setInfluence(nearFieldInfluence: number): void {
    this.material.uniforms.detailStrength = Math.max(0, Math.min(1, nearFieldInfluence)) * 0.34;
  }

  destroy(): void {
    if (!this.viewer.isDestroyed() && this.viewer.scene.globe.material === this.material) {
      this.viewer.scene.globe.material = undefined;
    }
    if (!this.material.isDestroyed()) this.material.destroy();
  }
}
