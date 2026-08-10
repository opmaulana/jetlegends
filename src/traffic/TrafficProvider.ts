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
  /**
   * Whether the feed actually carried kinematics for this aircraft.
   *
   * "Reported zero" and "not reported" are completely different statements and
   * have to stay different all the way to the prediction. Surveillance feeds
   * routinely drop velocity and track for a sample or two, and collapsing that
   * into a literal zero pins an airliner motionless in the sky until the next
   * snapshot arrives — the single most obviously broken thing live traffic can
   * do. A parked aeroplane genuinely reporting 0 kt must still be parked; an
   * airliner whose velocity field is missing must carry on flying.
   */
  velocityReported: boolean;
  headingReported: boolean;
  verticalRateReported: boolean;
  onGround: boolean;
  /**
   * Provider timestamp of the sample, epoch seconds.
   *
   * The moment the *provider* observed this state, not the moment the browser
   * received it. By the time an OpenSky snapshot arrives it is routinely
   * several seconds old, and prediction that starts from ingest renders the
   * whole sky lagging by that much. See `TrafficSystem`.
   */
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
 * dropped; rows without kinematics are marked as such rather than being given
 * zeros — see `velocityReported`.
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
    const velocity = typeof row[9] === "number" ? row[9] : null;
    const track = typeof row[10] === "number" ? row[10] : null;
    const verticalRate = typeof row[11] === "number" ? row[11] : null;
    vectors.push({
      id,
      callsign: typeof row[1] === "string" ? row[1].trim() : "",
      latitudeDeg: lat,
      longitudeDeg: lon,
      altitudeMeters: geoAltitude ?? baroAltitude ?? 0,
      altitudeReported: geoAltitude !== null || baroAltitude !== null,
      headingDeg: track ?? 0,
      headingReported: track !== null,
      groundSpeedMps: velocity ?? 0,
      velocityReported: velocity !== null,
      verticalRateMps: verticalRate ?? 0,
      verticalRateReported: verticalRate !== null,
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
