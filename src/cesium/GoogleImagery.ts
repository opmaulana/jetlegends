import {
  Credit,
  Resource,
  UrlTemplateImageryProvider,
  WebMercatorTilingScheme,
  type ImageryProvider
} from "cesium";

/**
 * Google's 2D satellite raster, via the Map Tiles API.
 *
 * ## Why this is hand-rolled
 *
 * CesiumJS has no Google 2D imagery provider. `GoogleMaps` in the Cesium API is
 * only a credential holder — `defaultApiKey` and `mapTilesApiEndpoint` — used by
 * `createGooglePhotorealistic3DTileset`, and the `GoogleEarthEnterprise*`
 * classes are the legacy on-premises product, not Maps satellite. So the raster
 * is fetched directly from the Map Tiles API, which Google publishes precisely
 * so that custom renderers can use its tiles.
 *
 * ## The session token
 *
 * The Map Tiles API is not a plain `{z}/{x}/{y}` endpoint. A session must be
 * created first, describing the map type and locale; it returns a token plus the
 * tile dimensions and image format the session will actually serve. The token
 * expires, which is why `expiry` is kept — a long flight outlives a session, and
 * a silently-expiring raster would look like a network fault.
 *
 * ```
 *   POST /v1/createSession   { mapType: "satellite", … }  →  { session, expiry, … }
 *   GET  /v1/2dtiles/{z}/{x}/{y}?session=…&key=…          →  tile
 * ```
 *
 * ## Terms
 *
 * Google requires visible attribution for Map Tiles content and restricts
 * caching to short-lived performance caching only. Both obligations are the
 * caller's; the credit below satisfies the first, and nothing here writes tiles
 * to persistent storage. Usage is billed per session and per tile, so this is
 * deliberately opt-in behind an API key rather than a default.
 */

const MAP_TILES_ENDPOINT = "https://tile.googleapis.com/v1";

/** Map types the Map Tiles API serves. Satellite is the one worth flying over. */
export type GoogleMapType = "satellite" | "roadmap" | "terrain";

export interface GoogleTileSession {
  session: string;
  /** Epoch seconds at which the token stops working. */
  expirySeconds: number;
  tileWidth: number;
  tileHeight: number;
  imageFormat: string;
}

interface CreateSessionResponse {
  session?: string;
  expiry?: string;
  tileWidth?: number;
  tileHeight?: number;
  imageFormat?: string;
}

/**
 * Open a Map Tiles session.
 *
 * @param apiKey Google Maps Platform key with the Map Tiles API enabled.
 * @param mapType Which raster to stream.
 * @param fetchImpl Injected for tests; defaults to the global `fetch`.
 */
export async function createGoogleTileSession(
  apiKey: string,
  mapType: GoogleMapType = "satellite",
  fetchImpl: typeof fetch = fetch
): Promise<GoogleTileSession> {
  const response = await fetchImpl(
    `${MAP_TILES_ENDPOINT}/createSession?key=${encodeURIComponent(apiKey)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mapType,
        language: "en-US",
        region: "US",
        // High-DPI tiles. The globe is the whole screen at altitude, and 256px
        // tiles on a 4K display are the difference between imagery and mush.
        scale: "scaleFactor2x",
        // No labels, borders or roads baked into the raster. Cartography
        // painted onto a photoreal globe reads as a rendering fault — the same
        // reason the OSM road overlay defaults off.
        overlay: false
      })
    }
  );

  if (!response.ok) {
    throw new Error(`Google Map Tiles createSession responded ${response.status}`);
  }

  const body = (await response.json()) as CreateSessionResponse;
  if (!body.session) throw new Error("Google Map Tiles createSession returned no session token");

  // `expiry` is epoch seconds as a string. A malformed or missing value is
  // treated as a short session rather than an infinite one: re-opening a session
  // is cheap, and treating a stale token as valid is what produces a globe that
  // silently stops loading tiles mid-flight.
  const parsedExpiry = Number.parseInt(body.expiry ?? "", 10);
  const expirySeconds = Number.isFinite(parsedExpiry)
    ? parsedExpiry
    : Math.floor(Date.now() / 1000) + 600;

  return {
    session: body.session,
    expirySeconds,
    tileWidth: body.tileWidth ?? 256,
    tileHeight: body.tileHeight ?? 256,
    imageFormat: body.imageFormat ?? "jpeg"
  };
}

/** Seconds of headroom before expiry at which a session counts as stale. */
const EXPIRY_MARGIN_SECONDS = 120;

export function sessionIsUsable(
  session: GoogleTileSession,
  nowSeconds = Date.now() / 1000
): boolean {
  return session.expirySeconds - nowSeconds > EXPIRY_MARGIN_SECONDS;
}

/**
 * Build the imagery provider for an open session.
 *
 * Web Mercator XYZ, which is what the Map Tiles API serves and what Cesium's
 * `WebMercatorTilingScheme` expects, so no reprojection is involved.
 */
export function googleImageryProvider(
  apiKey: string,
  session: GoogleTileSession
): ImageryProvider {
  return new UrlTemplateImageryProvider({
    url:
      `${MAP_TILES_ENDPOINT}/2dtiles/{z}/{x}/{y}`
      + `?session=${encodeURIComponent(session.session)}`
      + `&key=${encodeURIComponent(apiKey)}`,
    tilingScheme: new WebMercatorTilingScheme(),
    minimumLevel: 0,
    // The Map Tiles API serves satellite imagery to roughly this zoom. Asking
    // beyond it returns errors rather than sharper pixels.
    maximumLevel: 20,
    tileWidth: session.tileWidth,
    tileHeight: session.tileHeight,
    enablePickFeatures: false,
    hasAlphaChannel: false,
    // Required attribution. Google's terms oblige visible credit for Map Tiles
    // content; this is what puts it on screen.
    credit: new Credit("Imagery ©2024 Google", true)
  });
}


// ── ion-proxied route ───────────────────────────────────────────────────────

/**
 * Google 2D imagery through Cesium ion, which is how Hybrid gets it by default.
 *
 * ## Why this is not just `IonImageryProvider.fromAssetId`
 *
 * Because that throws. ion publishes the asset with `externalType:
 * "GOOGLE_2D_MAPS"`, and CesiumJS 1.129's `IonImageryProvider` does not know
 * that type:
 *
 * ```
 *   Unrecognized Cesium ion imagery type: GOOGLE_2D_MAPS
 * ```
 *
 * The asset itself is fine — the token resolves it and it serves tiles. It is
 * only the client-side switch statement that has not caught up. So the endpoint
 * is resolved directly and the provider built from what it returns, which also
 * avoids forcing a CesiumJS upgrade on the rest of the app.
 *
 * ## What the endpoint actually returns
 *
 * ion proxies Google's Map Tiles API rather than redirecting to it:
 *
 * ```
 *   url     https://assets.ion.cesium.com/proxy/3830182
 *   tiles   {url}/v1/2dtiles/{z}/{x}/{y}?session=…&key=…
 * ```
 *
 * Verified against the live service: that path returns 200 image/jpeg; dropping
 * `/v1` gives 404 and dropping `key` gives 401.
 *
 * ## The one-hour key
 *
 * `key` is a JWT with a 3600-second lifetime — shorter than a long flight. A
 * `retryCallback` re-resolves the endpoint on the first 401 and updates both the
 * failed tile's resource and the shared base resource, so the globe recovers
 * instead of silently going blank an hour in.
 */
export interface IonGoogleImageryEndpoint {
  url: string;
  session: string;
  key: string;
  tileWidth: number;
  tileHeight: number;
  attributions: readonly { html: string; collapsible?: boolean }[];
}

export const ION_ENDPOINT_BASE = "https://api.cesium.com/v1/assets";

export async function fetchIonGoogleImageryEndpoint(
  assetId: number,
  ionToken: string,
  fetchImpl: typeof fetch = fetch
): Promise<IonGoogleImageryEndpoint> {
  const response = await fetchImpl(
    `${ION_ENDPOINT_BASE}/${assetId}/endpoint?access_token=${encodeURIComponent(ionToken)}`
  );
  if (!response.ok) {
    throw new Error(`Cesium ion asset ${assetId} endpoint responded ${response.status}`);
  }
  const body = (await response.json()) as {
    options?: { url?: string; session?: string; key?: string; tileWidth?: number; tileHeight?: number };
    attributions?: { html: string; collapsible?: boolean }[];
  };
  const options = body.options ?? {};
  if (!options.url || !options.session || !options.key) {
    throw new Error(`Cesium ion asset ${assetId} did not return Google 2D tile credentials`);
  }
  return {
    url: options.url,
    session: options.session,
    key: options.key,
    tileWidth: options.tileWidth ?? 256,
    tileHeight: options.tileHeight ?? 256,
    attributions: body.attributions ?? []
  };
}

/** Build the imagery provider for an ion-proxied Google 2D asset. */
export function ionGoogleImageryProvider(
  endpoint: IonGoogleImageryEndpoint,
  refresh: () => Promise<IonGoogleImageryEndpoint>
): ImageryProvider {
  const resource = new Resource({
    url: `${endpoint.url}/v1/2dtiles/{z}/{x}/{y}`,
    queryParameters: { session: endpoint.session, key: endpoint.key },
    retryAttempts: 1,
    retryCallback: async (failed, error) => {
      const status = (error as { statusCode?: number } | undefined)?.statusCode;
      // Only an expired credential is worth re-resolving. Retrying a 404 or a
      // 500 would just double the load on a service that is already unhappy.
      if (status !== 401 && status !== 403) return false;
      try {
        const fresh = await refresh();
        // The failed tile derived its own copy of the query parameters, so both
        // it and the shared base have to be updated: the first fixes this tile,
        // the second fixes every tile requested after it.
        for (const target of [failed as Resource | undefined, resource]) {
          if (!target?.queryParameters) continue;
          target.queryParameters.session = fresh.session;
          target.queryParameters.key = fresh.key;
        }
        return true;
      } catch {
        return false;
      }
    }
  });

  return new UrlTemplateImageryProvider({
    url: resource,
    tilingScheme: new WebMercatorTilingScheme(),
    minimumLevel: 0,
    maximumLevel: 20,
    tileWidth: endpoint.tileWidth,
    tileHeight: endpoint.tileHeight,
    enablePickFeatures: false,
    hasAlphaChannel: false,
    // ion returns the attributions the licence requires — its own logo, the
    // commercial-use notice on Community plans, and Google's credit. They are
    // passed through verbatim rather than being replaced with our own string.
    credit: new Credit(
      endpoint.attributions.map((entry) => entry.html).join(" "),
      true
    )
  });
}
