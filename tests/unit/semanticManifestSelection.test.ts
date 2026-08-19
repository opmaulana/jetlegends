import { describe, expect, it, vi } from "vitest";
import {
  DEVELOPMENT_GLOBAL_SEMANTIC_MANIFEST_URL,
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

  /**
   * Precedence: the Phase-4.5 global-addressable world when the local world
   * service is serving it, then the checked-out Manhattan pack, then the
   * fixture. Each tier is probed with its own response so the order is actually
   * exercised rather than inferred from a blanket 200.
   */
  function serving(available: readonly string[]) {
    return vi.fn<typeof fetch>().mockImplementation(async (input: RequestInfo | URL) =>
      new Response(null, { status: available.includes(String(input)) ? 200 : 404 })
    );
  }

  it("prefers the global-addressable world when the world service serves it", async () => {
    await expect(
      resolveDevelopmentSemanticManifestUrl(
        "/data/semantic/manifest.json",
        null,
        serving([DEVELOPMENT_GLOBAL_SEMANTIC_MANIFEST_URL, DEVELOPMENT_NYC_SEMANTIC_MANIFEST_URL])
      )
    ).resolves.toBe(DEVELOPMENT_GLOBAL_SEMANTIC_MANIFEST_URL);
  });

  it("falls back to the Manhattan pack when no world service is running", async () => {
    await expect(
      resolveDevelopmentSemanticManifestUrl(
        "/data/semantic/manifest.json",
        null,
        serving([DEVELOPMENT_NYC_SEMANTIC_MANIFEST_URL])
      )
    ).resolves.toBe(DEVELOPMENT_NYC_SEMANTIC_MANIFEST_URL);
  });

  it("falls back to the fixture when neither pack is present", async () => {
    await expect(
      resolveDevelopmentSemanticManifestUrl("/data/semantic/manifest.json", null, serving([]))
    ).resolves.toBe("/data/semantic/manifest.json");
  });
});
