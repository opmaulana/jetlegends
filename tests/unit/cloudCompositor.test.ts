import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { CloudLayer } from "../../src/world/weather/CloudLayer";
import { quantizeCloudScale } from "../../src/world/weather/CloudCompositor";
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

function step(layer: CloudLayer, camera: THREE.Vector3, dt = 1 / 60): void {
  layer.update(
    dt,
    WEATHER,
    camera,
    new THREE.Vector3(0.3, 0.8, 0.2).normalize(),
    new THREE.Color(1, 0.95, 0.9),
    new THREE.Color(0.6, 0.7, 0.8),
    1
  );
}

/** Every volume's position relative to the camera, in a stable order. */
function relativeVolumes(layer: CloudLayer, camera: THREE.Vector3): number[][] {
  const root = layer.mesh.getObjectByName("volumetric-cloud-volumes")!;
  return root.children
    .filter((child) => child.name.startsWith("volumetric-cloud-"))
    .map((child) => [child.position.x - camera.x, child.position.z - camera.z]);
}

describe("cloud field", () => {
  it("stays put relative to the camera across a floating-origin rebase", () => {
    const layer = new CloudLayer("ultra");
    const camera = new THREE.Vector3(180_000, 900, -95_000);
    step(layer, camera);
    // Zero wind for the comparison frames, so only the rebase can move anything.
    const before = relativeVolumes(layer, camera);
    const rebased = new THREE.Vector3(0, 900, 0);
    layer.rebase(new THREE.Vector3().subVectors(rebased, camera));
    layer.update(
      0,
      WEATHER,
      rebased,
      new THREE.Vector3(0.3, 0.8, 0.2).normalize(),
      new THREE.Color(1, 0.95, 0.9),
      new THREE.Color(0.6, 0.7, 0.8),
      1
    );
    const after = relativeVolumes(layer, rebased);
    expect(after.length).toBe(before.length);
    after.forEach((position, index) => {
      expect(position[0]).toBeCloseTo(before[index][0], 3);
      expect(position[1]).toBeCloseTo(before[index][1], 3);
    });
    layer.dispose();
  });

  it("draws inline until a renderer that can render float targets is attached", () => {
    const layer = new CloudLayer("high");
    step(layer, new THREE.Vector3());
    expect(layer.telemetry.resolutionScale).toBe(1);
    expect(layer.mesh.getObjectByName("volumetric-cloud-volumes")).toBeDefined();
    layer.dispose();
  });

  it("snaps requested resolution to a fixed ladder", () => {
    expect(quantizeCloudScale(0.5)).toBe(0.5);
    expect(quantizeCloudScale(0.49)).toBe(0.42);
    expect(quantizeCloudScale(0.3)).toBe(0.25);
    expect(quantizeCloudScale(0.1)).toBe(0.25);
    expect(quantizeCloudScale(1)).toBe(0.75);
  });
});
