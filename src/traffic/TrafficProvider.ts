/**
 * Live real-world air traffic, behind a provider abstraction.
 *
 * The game consumes only `TrafficProvider`; OpenSky is the default public
 * implementation. Anything with position, track and speed can be swapped in —
 * an ADS-B receiver, a paid feed, or the deterministic fake the tests use.
 */

export interface TrafficStateVector {
  /** Stable aircraft identifier (ICAO 24-bit address for OpenSky). */
  id: string;
  callsign: string;
  latitudeDeg: number;
  longitudeDeg: number;
  /** Geometric altitude, metres MSL. Meaningless unless `altitudeReported`. */
  altitudeMeters: number;
  /**
   * Whether the feed actually carried an altitude for this aircraft.
   *
   * On-ground traffic almost always reports neither a geometric nor a
   * barometric altitude, and the absence used to collapse to a literal zero —
   * i.e. sea level. Every parked aeroplane at a field above MSL was therefore
   * placed underground, and every one at a field below the rendered terrain
   * surface was left hanging in the air. "No altitude" and "zero altitude" are
   * different statements and have to stay different all the way to the renderer,
   * which can then put the aircraft on the ground where it belongs.
   */
  altitudeReported: boolean;
  /** True track, degrees clockwise from north. */
  headingDeg: number;
  groundSpeedMps: number;
  verticalRateMps: number;
  onGround: boolean;
  /** Provider timestamp of the sample, epoch seconds. */
  timestamp: number;
}

export interface TrafficBoundingBox {
  latMinDeg: number;
  latMaxDeg: number;
  lonMinDeg: number;
  lonMaxDeg: number;
}

export interface TrafficProvider {
  readonly name: string;
  /** The provider's own resolution/rate floor; poll no faster than this. */
  readonly minimumIntervalSeconds: number;
  fetchStates(box: TrafficBoundingBox, signal?: AbortSignal): Promise<TrafficStateVector[]>;
}

/**
 * Parse an OpenSky `/states/all` response body.
 *
 * OpenSky returns positional arrays, not objects, and any field may be null:
 * index 0 icao24 · 1 callsign · 2 origin country · 5 lon · 6 lat ·
 * 7 baro altitude · 8 on ground · 9 velocity · 10 true track ·
 * 11 vertical rate · 13 geometric altitude. Rows without a position are
 * dropped; rows without kinematics get conservative zeros so the entity still
 * renders where it was reported.
 */
export function parseOpenSkyStates(body: unknown, fallbackTime: number): TrafficStateVector[] {
  if (typeof body !== "object" || body === null) return [];
  const time = typeof (body as { time?: unknown }).time === "number"
    ? (body as { time: number }).time
    : fallbackTime;
  const states = (body as { states?: unknown }).states;
  if (!Array.isArray(states)) return [];

  const vectors: TrafficStateVector[] = [];
  for (const row of states) {
    if (!Array.isArray(row)) continue;
    const id = typeof row[0] === "string" ? row[0].trim() : "";
    const lon = typeof row[5] === "number" ? row[5] : null;
    const lat = typeof row[6] === "number" ? row[6] : null;
    if (!id || lon === null || lat === null) continue;
    const geoAltitude = typeof row[13] === "number" ? row[13] : null;
    const baroAltitude = typeof row[7] === "number" ? row[7] : null;
    vectors.push({
      id,
      callsign: typeof row[1] === "string" ? row[1].trim() : "",
      latitudeDeg: lat,
      longitudeDeg: lon,
      altitudeMeters: geoAltitude ?? baroAltitude ?? 0,
      altitudeReported: geoAltitude !== null || baroAltitude !== null,
      headingDeg: typeof row[10] === "number" ? row[10] : 0,
      groundSpeedMps: typeof row[9] === "number" ? row[9] : 0,
      verticalRateMps: typeof row[11] === "number" ? row[11] : 0,
      onGround: row[8] === true,
      timestamp: time
    });
  }
  return vectors;
}

/**
 * The OpenSky Network's public REST feed (opensky-network.org).
 *
 * Anonymous access resolves to 10-second state snapshots under a small daily
 * request budget, so the poll interval is deliberately generous and the
 * bounding box is kept tight around the player. Registered credentials, when
 * provided via environment, raise the budget; the failure path is identical
 * either way — the caller backs off and the sky simply stays as it was.
 */
export class OpenSkyTrafficProvider implements TrafficProvider {
  readonly name = "OpenSky Network";
  readonly minimumIntervalSeconds = 15;

  constructor(
    // The default goes through the app's own origin: the Vite dev server
    // proxies `/opensky` (see vite.config.ts) because OpenSky does not grant
    // CORS to arbitrary origins. Deployments point this at their own relay.
    private readonly baseUrl = (import.meta.env?.VITE_OPENSKY_URL as string | undefined)
      || "/opensky",
    private readonly username = import.meta.env?.VITE_OPENSKY_USERNAME as string | undefined,
    private readonly password = import.meta.env?.VITE_OPENSKY_PASSWORD as string | undefined
  ) {}

  async fetchStates(
    box: TrafficBoundingBox,
    signal?: AbortSignal
  ): Promise<TrafficStateVector[]> {
    const url = `${this.baseUrl}/states/all`
      + `?lamin=${box.latMinDeg.toFixed(3)}&lomin=${box.lonMinDeg.toFixed(3)}`
      + `&lamax=${box.latMaxDeg.toFixed(3)}&lomax=${box.lonMaxDeg.toFixed(3)}`;
    const headers: Record<string, string> = {};
    if (this.username && this.password) {
      headers.Authorization = `Basic ${btoa(`${this.username}:${this.password}`)}`;
    }
    const response = await fetch(url, { headers, signal });
    if (!response.ok) {
      throw new Error(`OpenSky responded ${response.status}`);
    }
    return parseOpenSkyStates(await response.json(), Date.now() / 1000);
  }
}
