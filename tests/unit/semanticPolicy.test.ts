import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("semantic Earth policy", () => {
  it("has no production Google Roadmap or OSM cartographic road provider", async () => {
    const viewer = await readFile(resolve("src/cesium/CesiumFlightViewer.ts"), "utf8");
    const config = await readFile(resolve("src/cesium/CesiumFlightConfig.ts"), "utf8");
    expect(viewer).not.toContain("OpenStreetMapImageryProvider");
    expect(viewer).not.toContain("3830184");
    expect(config).not.toContain("3830184");
    expect(config).not.toContain("roadOverlay");
  });

  it("never reads Google imagery pixels into semantic state", async () => {
    const google = await readFile(resolve("src/cesium/GoogleImagery.ts"), "utf8");
    expect(google).not.toMatch(/getImageData|readPixels|canvas\.toDataURL|computer.?vision/i);
  });
});
