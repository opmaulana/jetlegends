import { describe, expect, it } from "vitest";
import {
  GOOGLE_2D_IMAGERY_ION_ASSET_ID,
  cesiumWorldLoadPlan,
  resolveCesiumWorldSource,
  worldSourceFallbackReason,
  type CesiumWorldSource
} from "../../src/cesium/CesiumWorldSource";
import {
  createGoogleTileSession,
  fetchIonGoogleImageryEndpoint,
  googleImageryProvider,
  ionGoogleImageryProvider,
  sessionIsUsable
} from "../../src/cesium/GoogleImagery";

/**
 * The Hybrid world source.
 *
 * Colour, geometry and buildings are three separable layers. Hybrid swaps only
 * the raster — Google's 2D satellite instead of Cesium World Imagery — and keeps
 * Cesium's terrain mesh, its water mask and the OSM Buildings tileset, along
 * with every bit of building-streaming tuning standard mode already has.
 */

const ALL: CesiumWorldSource[] = ["cesium-standard", "hybrid", "google-photorealistic"];

describe("what each world source loads", () => {
  it("gives Hybrid a Cesium globe with Google colour on it", () => {
    const plan = cesiumWorldLoadPlan("hybrid");
    expect(plan.cesiumGlobe).toBe(true);
    expect(plan.standardGeodata).toBe(true);
    expect(plan.googleImagery).toBe(true);
    // Emphatically not the 3D tileset: Hybrid's whole point is Cesium geometry.
    expect(plan.googleTiles).toBe(false);
  });

  it("keeps OSM buildings in Hybrid, exactly as in standard", () => {
    expect(cesiumWorldLoadPlan("hybrid").osmBuildings).toBe(true);
    expect(cesiumWorldLoadPlan("cesium-standard").osmBuildings).toBe(true);
  });

  it("never puts OSM buildings on Google Photorealistic", () => {
    // Both are 3D Tiles, so this is possible and wrong: Google's tiles already
    // contain textured buildings, so adding OSM draws two representations of the
    // same city in the same space — z-fighting, mismatched roof heights and
    // doubled GPU cost for no gain.
    const plan = cesiumWorldLoadPlan("google-photorealistic");
    expect(plan.osmBuildings).toBe(false);
    expect(plan.cesiumGlobe).toBe(false);
    expect(plan.standardGeodata).toBe(false);
    expect(plan.googleTiles).toBe(true);
  });

  it("never streams both world geometries at once", () => {
    for (const source of ALL) {
      const plan = cesiumWorldLoadPlan(source);
      expect(plan.googleTiles && plan.standardGeodata).toBe(false);
    }
  });

  it("only asks for Google imagery in the mode that uses it", () => {
    expect(cesiumWorldLoadPlan("cesium-standard").googleImagery).toBe(false);
    expect(cesiumWorldLoadPlan("google-photorealistic").googleImagery).toBe(false);
  });
});

describe("a mode is only offered when it can actually be served", () => {
  it("needs nothing but an ion token for Hybrid", () => {
    // Imagery, terrain and buildings all come from ion — Google's raster is ion
    // asset 3830182 — so there is no second credential to configure.
    expect(resolveCesiumWorldSource("hybrid", true)).toBe("hybrid");
    expect(worldSourceFallbackReason("hybrid", true, false)).toBeNull();
  });

  it("degrades Hybrid to standard without ion, and says why", () => {
    expect(resolveCesiumWorldSource("hybrid", false)).toBe("cesium-standard");
    expect(worldSourceFallbackReason("hybrid", false, false)).toMatch(/ion access token/i);
  });

  it("still gates photorealistic on ion", () => {
    expect(resolveCesiumWorldSource("google-photorealistic", false)).toBe("cesium-standard");
    expect(resolveCesiumWorldSource("google-photorealistic", true))
      .toBe("google-photorealistic");
  });

  it("reports no fallback reason when a mode is honoured", () => {
    expect(worldSourceFallbackReason("cesium-standard", false, false)).toBeNull();
    expect(worldSourceFallbackReason("google-photorealistic", true, false)).toBeNull();
  });
});

describe("Google 2D imagery", () => {
  it("points at the ion asset the imagery is published under", () => {
    expect(GOOGLE_2D_IMAGERY_ION_ASSET_ID).toBe(3_830_182);
  });

  it("opens a Map Tiles session when a direct key is used", async () => {
    // CesiumJS has no Google 2D imagery provider, so the direct route has to do
    // the createSession handshake itself.
    let captured: { url: string; body: unknown } | null = null;
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      captured = { url, body: JSON.parse(String(init?.body ?? "{}")) };
      return {
        ok: true,
        json: async () => ({
          session: "SESSION123",
          expiry: String(Math.floor(Date.now() / 1000) + 3_600),
          tileWidth: 512,
          tileHeight: 512,
          imageFormat: "jpeg"
        })
      };
    }) as unknown as typeof fetch;

    const session = await createGoogleTileSession("KEY", "satellite", fakeFetch);
    expect(session.session).toBe("SESSION123");
    expect(session.tileWidth).toBe(512);
    expect(captured!.url).toContain("createSession");
    expect(captured!.body).toMatchObject({ mapType: "satellite" });
    // No cartography baked into the raster — labels and borders painted onto a
    // photoreal globe read as a rendering fault.
    expect(captured!.body).toMatchObject({ overlay: false });
  });

  it("treats a missing or malformed expiry as a short session, not an endless one", async () => {
    const fakeFetch = (async () => ({
      ok: true,
      json: async () => ({ session: "S" })
    })) as unknown as typeof fetch;
    const session = await createGoogleTileSession("KEY", "satellite", fakeFetch);
    // A stale token treated as valid is what makes a globe silently stop
    // loading tiles mid-flight.
    expect(session.expirySeconds).toBeGreaterThan(Date.now() / 1000);
    expect(session.expirySeconds).toBeLessThan(Date.now() / 1000 + 3_600);
  });

  it("refuses a session response with no token", async () => {
    const fakeFetch = (async () => ({ ok: true, json: async () => ({}) })) as unknown as typeof fetch;
    await expect(createGoogleTileSession("KEY", "satellite", fakeFetch)).rejects.toThrow();
  });

  it("surfaces an HTTP failure rather than returning a broken session", async () => {
    const fakeFetch = (async () => ({ ok: false, status: 403 })) as unknown as typeof fetch;
    await expect(createGoogleTileSession("KEY", "satellite", fakeFetch)).rejects.toThrow(/403/);
  });

  it("counts a nearly-expired session as unusable", () => {
    const now = 1_000_000;
    expect(sessionIsUsable({ session: "s", expirySeconds: now + 3_600, tileWidth: 256, tileHeight: 256, imageFormat: "jpeg" }, now)).toBe(true);
    expect(sessionIsUsable({ session: "s", expirySeconds: now + 30, tileWidth: 256, tileHeight: 256, imageFormat: "jpeg" }, now)).toBe(false);
  });

  it("carries the required Google attribution on the imagery layer", () => {
    // Google's terms oblige visible credit for Map Tiles content.
    const provider = googleImageryProvider("KEY", {
      session: "S",
      expirySeconds: Date.now() / 1000 + 3_600,
      tileWidth: 256,
      tileHeight: 256,
      imageFormat: "jpeg"
    });
    expect(provider.credit?.html).toMatch(/Google/i);
  });
});

describe("the ion-proxied Google 2D route", () => {
  const endpointBody = {
    externalType: "GOOGLE_2D_MAPS",
    type: "IMAGERY",
    attributions: [
      { html: "<span>Cesium ion</span>", collapsible: false },
      { html: "<a>Upgrade for commercial use.</a>", collapsible: false },
      { html: "<img alt=\"Google\">", collapsible: false }
    ],
    options: {
      url: "https://assets.ion.cesium.com/proxy/3830182",
      imageFormat: "jpeg",
      tileWidth: 256,
      tileHeight: 256,
      session: "SESSION",
      key: "KEYJWT"
    }
  };

  const okFetch = (async () => ({
    ok: true,
    json: async () => endpointBody
  })) as unknown as typeof fetch;

  it("reads the proxy url and credentials from the ion endpoint", async () => {
    // Not IonImageryProvider.fromAssetId: ion publishes this as externalType
    // GOOGLE_2D_MAPS, which CesiumJS 1.129 rejects outright.
    const endpoint = await fetchIonGoogleImageryEndpoint(3_830_182, "TOKEN", okFetch);
    expect(endpoint.url).toContain("/proxy/3830182");
    expect(endpoint.session).toBe("SESSION");
    expect(endpoint.key).toBe("KEYJWT");
    expect(endpoint.attributions).toHaveLength(3);
  });

  it("refuses an endpoint that carries no tile credentials", async () => {
    const bare = (async () => ({ ok: true, json: async () => ({ options: {} }) })) as unknown as typeof fetch;
    await expect(fetchIonGoogleImageryEndpoint(1, "T", bare)).rejects.toThrow(/credentials/i);
  });

  it("surfaces an ion HTTP failure", async () => {
    const bad = (async () => ({ ok: false, status: 404 })) as unknown as typeof fetch;
    await expect(fetchIonGoogleImageryEndpoint(1, "T", bad)).rejects.toThrow(/404/);
  });

  it("builds tile URLs on the verified /v1/2dtiles path", async () => {
    // Verified against the live service: this path returns 200 image/jpeg,
    // dropping /v1 gives 404, and dropping the key gives 401.
    const endpoint = await fetchIonGoogleImageryEndpoint(3_830_182, "TOKEN", okFetch);
    const provider = ionGoogleImageryProvider(endpoint, async () => endpoint);
    expect(String((provider as unknown as { url: unknown }).url)).toContain("/v1/2dtiles/{z}/{x}/{y}");
  });

  it("passes ion's own attributions through rather than inventing one", async () => {
    // The Community plan requires the commercial-use notice, and Google
    // requires its credit. Substituting our own string would drop both.
    const endpoint = await fetchIonGoogleImageryEndpoint(3_830_182, "TOKEN", okFetch);
    const provider = ionGoogleImageryProvider(endpoint, async () => endpoint);
    expect(provider.credit?.html).toContain("Google");
    expect(provider.credit?.html).toContain("commercial use");
  });
});
