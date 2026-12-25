import * as THREE from "three";
import { Cartesian3, JulianDate, Matrix4, type Viewer } from "cesium";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CesiumGroundShading } from "../../src/cesium/ground/CesiumGroundShading";
import {
  CLOUD_SHADOW_SLOTS,
  GROUND_SHADING_GLSL
} from "../../src/cesium/ground/GroundShadingShaders";
import { FloatingOrigin } from "../../src/game/FloatingOrigin";
import { CloudLayer } from "../../src/world/weather/CloudLayer";
import type { WeatherSample } from "../../src/world/weather/WeatherTypes";

const WEATHER: WeatherSample = {
  cloudiness: 0.7,
  rainIntensity: 0,
  fogDensity: 0,
  turbidity: 2,
  windSpeed: 12,
  windDirection: 0.6,
  lightning: 0,
  turbulence: 0
};

describe("render-local directions in Earth-fixed axes", () => {
  it("match the difference of converted positions", () => {
    const origin = new FloatingOrigin({ latitude: 45.2, longitude: 7.6, altitude: 300 }, 3000);
    const base = new THREE.Vector3(120, 40, -80);
    for (const direction of [
      new THREE.Vector3(1, 0, 0),
      new THREE.Vector3(0, 1, 0),
      new THREE.Vector3(0, 0, 1),
      new THREE.Vector3(0.3, -0.5, 0.8).normalize()
    ]) {
      const a = origin.renderLocalToECEF(base);
      const b = origin.renderLocalToECEF(base.clone().addScaledVector(direction, 10));
      const converted = origin.renderDirectionToECEF(direction);
      expect(converted.x * 10).toBeCloseTo(b.x - a.x, 6);
      expect(converted.y * 10).toBeCloseTo(b.y - a.y, 6);
      expect(converted.z * 10).toBeCloseTo(b.z - a.z, 6);
    }
  });
});

describe("cloud shadow casters", () => {
  it("are the visible volumes nearest the camera, drawn in from their boxes", () => {
    const layer = new CloudLayer("ultra");
    const camera = new THREE.Vector3(0, 900, 0);
    layer.update(
      1 / 60,
      WEATHER,
      camera,
      new THREE.Vector3(0.3, 0.8, 0.2).normalize(),
      new THREE.Color(1, 0.95, 0.9),
      new THREE.Color(0.6, 0.7, 0.8),
      1
    );
    const casters = layer.shadowCasters(camera, 5);
    expect(casters.length).toBeGreaterThan(0);
    expect(casters.length).toBeLessThanOrEqual(5);
    const distances = casters.map((caster) => caster.center.distanceTo(camera));
    expect([...distances].sort((a, b) => a - b)).toEqual(distances);
    for (const caster of casters) {
      expect(caster.opacity).toBeGreaterThan(0);
      expect(caster.opacity).toBeLessThanOrEqual(0.75);
      expect(Math.abs(caster.axisX.y)).toBeLessThan(1e-9);
      expect(caster.axisX.dot(caster.axisZ)).toBeCloseTo(0, 9);
    }
  });
});

function fakeViewer() {
  const globe = {
    material: undefined as unknown,
    showWaterEffect: true,
    lambertDiffuseMultiplier: 0.9,
    vertexShadowDarkness: 0.3,
    lightingFadeOutDistance: 1e7,
    lightingFadeInDistance: 2e7
  };
  const camera = Cartesian3.fromDegrees(7.6, 45.2, 1500);
  const viewer = {
    isDestroyed: () => false,
    scene: {
      globe,
      atmosphere: {
        rayleighCoefficient: new Cartesian3(5.5e-6, 13e-6, 28.4e-6),
        mieCoefficient: new Cartesian3(21e-6, 21e-6, 21e-6),
        mieAnisotropy: 0.9
      }
    },
    camera: { positionWC: camera, viewMatrix: Matrix4.IDENTITY },
    clock: { currentTime: JulianDate.fromIso8601("2026-06-21T09:30:00Z") }
  };
  return { viewer: viewer as unknown as Viewer, globe, camera };
}

describe("ground shading weather", () => {
  beforeAll(() => {
    for (const name of ["HTMLCanvasElement", "HTMLImageElement", "HTMLVideoElement"]) {
      vi.stubGlobal(name, class {});
    }
  });
  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it("evaluates every shadow slot the material declares", () => {
    for (let slot = 0; slot < CLOUD_SHADOW_SLOTS; slot += 1) {
      expect(GROUND_SHADING_GLSL).toContain(`jlCloud${slot}a, jlCloud${slot}b, jlCloud${slot}c);`);
    }
    expect(GROUND_SHADING_GLSL).not.toContain(`jlCloud${CLOUD_SHADOW_SLOTS}a`);
  });

  it("packs casters relative to the camera, axes scaled by their extents, and empties the rest", () => {
    const { viewer, globe, camera } = fakeViewer();
    const shading = new CesiumGroundShading(viewer);
    const uniforms = (
      globe.material as { uniforms: Record<string, { x: number; y: number; z: number; w: number }> }
    ).uniforms;
    const center = { x: camera.x + 500, y: camera.y - 200, z: camera.z + 1_000 };
    shading.update({
      timeSeconds: 1,
      windSpeed: 5,
      windFromRadians: 0,
      wetness: 0.4,
      cloudShadows: [
        {
          centerECEF: center,
          axisX: { x: 1, y: 0, z: 0 },
          axisZ: { x: 0, y: 1, z: 0 },
          halfX: 400,
          halfZ: 250,
          opacity: 0.7
        }
      ]
    });
    expect(uniforms.jlCloud0a).toMatchObject({ x: 500, y: -200, z: 1_000, w: 0.7 });
    expect(uniforms.jlCloud0b.x).toBeCloseTo(1 / 400, 12);
    expect(uniforms.jlCloud0c.y).toBeCloseTo(1 / 250, 12);
    for (let slot = 1; slot < CLOUD_SHADOW_SLOTS; slot += 1) {
      expect(uniforms[`jlCloud${slot}a`].w).toBe(0);
    }
    expect(uniforms.jlWeather.x).toBeCloseTo(0.4);
    expect(uniforms.jlWeather.y).toBe(1);
    expect(shading.telemetry.shadowCasters).toBe(1);

    shading.update({ timeSeconds: 2, windSpeed: 5, windFromRadians: 0 });
    expect(uniforms.jlCloud0a.w).toBe(0);
    expect(uniforms.jlWeather.y).toBe(0);
    expect(uniforms.jlWeather.x).toBe(0);
  });
});
