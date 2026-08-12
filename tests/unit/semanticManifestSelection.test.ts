import { describe, expect, it, vi } from "vitest";
import {
  DEVELOPMENT_NYC_SEMANTIC_MANIFEST_URL,
  resolveDevelopmentSemanticManifestUrl
} from "../../src/cesium/CesiumFlightConfig";

describe("development semantic manifest selection", () => {
  it("prefers an explicit query or configured endpoint without probing", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(
      resolveDevelopmentSemanticManifestUrl(
        "/data/semantic/manifest.json",
        "/custom.json",
        fetchImpl
      )
    ).resolves.toBe("/custom.json");
    await expect(
      resolveDevelopmentSemanticManifestUrl("https://world.example/manifest.json", null, fetchImpl)
    ).resolves.toBe("https://world.example/manifest.json");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("uses the real Manhattan pack when present and the fixture when absent", async () => {
    await expect(
      resolveDevelopmentSemanticManifestUrl(
        "/data/semantic/manifest.json",
        null,
        vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }))
      )
    ).resolves.toBe(DEVELOPMENT_NYC_SEMANTIC_MANIFEST_URL);
    await expect(
      resolveDevelopmentSemanticManifestUrl(
        "/data/semantic/manifest.json",
        null,
        vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 404 }))
      )
    ).resolves.toBe("/data/semantic/manifest.json");
  });
});
