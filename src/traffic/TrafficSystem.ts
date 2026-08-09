import { HeadingRateTracker, trafficAttitude } from "./TrafficAttitude";
import type {
  TrafficBoundingBox,
  TrafficProvider,
  TrafficStateVector
} from "./TrafficProvider";

/**
 * Turns a provider's coarse network snapshots into smooth, bounded traffic.
 *
 * Network samples arrive every ten seconds or worse; aircraft must not
 * teleport between them. Each entity therefore carries the latest sample and
 * dead-reckons it forward along its reported track, while a short blend window
 * eases the rendered position from where the previous prediction had the
 * aircraft to where the new sample says it should be. The result is
 * continuous motion that converges on truth with every update.
 *
 * Provider failures never propagate: the poll backs off exponentially and the
 * sky keeps flying on prediction until data returns.
 */

const METERS_PER_DEGREE_LAT = 111_320;

export interface TrafficEntityView {
  id: string;
  callsign: string;
  latitudeDeg: number;
  longitudeDeg: number;
  altitudeMeters: number;
  headingDeg: number;
  groundSpeedMps: number;
  onGround: boolean;
  /** Positive climbing, m/s — as reported, not differentiated from altitude. */
  verticalRateMps: number;
  /** False when the feed carried no altitude; the renderer must ground it. */
  altitudeReported: boolean;
  /**
   * Inferred attitude, radians. See `TrafficAttitude`.
   *
   * Neither angle is in the surveillance feed; both are recovered from the
   * flight path, because they are not independent of it. Without them every
   * aircraft in the sky flies wings-level through its turns and flat through its
   * climbs, which is the single most obviously synthetic thing about live
   * traffic.
   */
  pitchRad: number;
  bankRad: number;
  /** True while the runway-exclusivity rule is hiding this aircraft. */
  suppressed: boolean;
  /**
   * Recent ground track, oldest first, as [lat, lon] pairs.
   *
   * For the minimap only. Deliberately not drawn in the world: a real sky has
   * no lines hanging behind the aeroplanes in it, and the readable place for a
   * track is the map.
   */
  track: number[][];
}

/** Seconds between track breadcrumbs, and how many are kept. */
const TRACK_INTERVAL_SECONDS = 2.5;
const TRACK_POINTS = 7;

/** The player's active runway, as a corridor traffic must keep clear of. */
export interface RunwayCorridor {
  latitudeDeg: number;
  longitudeDeg: number;
  headingDeg: number;
  lengthMeters: number;
  elevationMeters: number;
}

/** Advance a state vector along its reported track by `seconds`. */
export function deadReckon(
  sample: TrafficStateVector,
  seconds: number
): { latitudeDeg: number; longitudeDeg: number; altitudeMeters: number } {
  if (sample.onGround || sample.groundSpeedMps <= 0.5) {
    return {
      latitudeDeg: sample.latitudeDeg,
      longitudeDeg: sample.longitudeDeg,
      altitudeMeters: sample.altitudeMeters
    };
  }
  const heading = (sample.headingDeg * Math.PI) / 180;
  const north = Math.cos(heading) * sample.groundSpeedMps * seconds;
  const east = Math.sin(heading) * sample.groundSpeedMps * seconds;
  const latitudeDeg = sample.latitudeDeg + north / METERS_PER_DEGREE_LAT;
  const metersPerDegreeLon =
    METERS_PER_DEGREE_LAT * Math.max(0.05, Math.cos((sample.latitudeDeg * Math.PI) / 180));
  return {
    latitudeDeg,
    longitudeDeg: sample.longitudeDeg + east / metersPerDegreeLon,
    altitudeMeters: Math.max(0, sample.altitudeMeters + sample.verticalRateMps * seconds)
  };
}

/**
 * Whether a position violates the player's runway during their own operation.
 *
 * The protected volume is the runway strip plus generous approach extensions
 * at both ends, up to 400 m above field elevation — threshold, strip and
 * short final. Traffic above that, or laterally clear, is untouched: the rule
 * clears the player's runway, it does not empty their sky.
 */
export function runwayConflict(
  position: { latitudeDeg: number; longitudeDeg: number; altitudeMeters: number },
  onGround: boolean,
  corridor: RunwayCorridor
): boolean {
  const aboveField = position.altitudeMeters - corridor.elevationMeters;
  if (!onGround && aboveField > 400) return false;

  const cosLat = Math.max(0.05, Math.cos((corridor.latitudeDeg * Math.PI) / 180));
  const north = (position.latitudeDeg - corridor.latitudeDeg) * METERS_PER_DEGREE_LAT;
  const east = (position.longitudeDeg - corridor.longitudeDeg) * METERS_PER_DEGREE_LAT * cosLat;
  const heading = (corridor.headingDeg * Math.PI) / 180;
  // Runway axis in local ENU: along-track from the reference threshold.
  const along = north * Math.cos(heading) + east * Math.sin(heading);
  const cross = -north * Math.sin(heading) + east * Math.cos(heading);

  const approachExtension = 2_500;
  return (
    Math.abs(cross) < 150
    && along > -approachExtension
    && along < corridor.lengthMeters + approachExtension
  );
}

interface TrafficEntity {
  sample: TrafficStateVector;
  /** Where rendering had this aircraft when the sample arrived. */
  blendFromLat: number;
  blendFromLon: number;
  blendFromAlt: number;
  /** Seconds since the sample arrived (drives prediction and blending). */
  sinceSample: number;
  /** Seconds since this entity last appeared in any provider snapshot. */
  sinceSeen: number;
  /** Seconds since the last track breadcrumb was laid. */
  sinceTrack: number;
  /** Smooths the reported track into a turn rate, for the bank angle. */
  headingRate: HeadingRateTracker;
  view: TrafficEntityView;
}

const BLEND_SECONDS = 4;
const STALE_SECONDS = 60;

export interface TrafficSystemOptions {
  /** Base seconds between provider polls; the provider floor still applies. */
  pollIntervalSeconds?: number;
  /** Hard cap on simultaneously tracked aircraft. */
  maxEntities?: number;
  /** Half-size of the query box around the player, degrees. */
  boxRadiusDeg?: number;
}

export class TrafficSystem {
  private readonly entities = new Map<string, TrafficEntity>();
  private readonly pollInterval: number;
  private readonly maxEntities: number;
  private readonly boxRadiusDeg: number;
  private sinceFetch = Number.POSITIVE_INFINITY;
  private failures = 0;
  private fetching = false;
  private disposed = false;

  constructor(
    private readonly provider: TrafficProvider,
    options: TrafficSystemOptions = {}
  ) {
    this.pollInterval = Math.max(
      provider.minimumIntervalSeconds,
      options.pollIntervalSeconds ?? 20
    );
    this.maxEntities = options.maxEntities ?? 48;
    this.boxRadiusDeg = options.boxRadiusDeg ?? 1.2;
  }

  /** Seconds until the next poll may fire, honouring failure backoff. */
  private get currentInterval(): number {
    return Math.min(this.pollInterval * 2 ** this.failures, 300);
  }

  /**
   * Advance prediction/blending and (occasionally) kick off a poll.
   *
   * Synchronous and allocation-light: the network work happens off the frame,
   * and a slow or failing provider costs the frame loop nothing.
   */
  update(
    dt: number,
    centerLatDeg: number,
    centerLonDeg: number,
    activeRunway: RunwayCorridor | null
  ): void {
    this.sinceFetch += dt;
    if (!this.fetching && this.sinceFetch >= this.currentInterval) {
      this.beginFetch(centerLatDeg, centerLonDeg);
    }

    for (const [id, entity] of this.entities) {
      entity.sinceSample += dt;
      entity.sinceSeen += dt;
      if (entity.sinceSeen > STALE_SECONDS) {
        this.entities.delete(id);
        continue;
      }

      const predicted = deadReckon(entity.sample, entity.sinceSample);
      // Ease from the pre-update prediction onto the new track. smoothstep so
      // the correction has no velocity discontinuity at either end.
      const raw = Math.min(1, entity.sinceSample / BLEND_SECONDS);
      const blend = raw * raw * (3 - 2 * raw);
      const view = entity.view;
      view.latitudeDeg = entity.blendFromLat + (predicted.latitudeDeg - entity.blendFromLat) * blend;
      view.longitudeDeg = entity.blendFromLon + (predicted.longitudeDeg - entity.blendFromLon) * blend;
      view.altitudeMeters = entity.blendFromAlt + (predicted.altitudeMeters - entity.blendFromAlt) * blend;
      view.headingDeg = entity.sample.headingDeg;
      view.groundSpeedMps = entity.sample.groundSpeedMps;
      view.onGround = entity.sample.onGround;
      view.verticalRateMps = entity.sample.verticalRateMps;
      view.altitudeReported = entity.sample.altitudeReported;

      // Attitude from the flight path. The turn rate is smoothed across frames
      // rather than taken from one pair of samples: reported track is quantised
      // and arrives every few seconds, so a raw difference produces a bank angle
      // that snaps between values several degrees apart.
      const turnRate = entity.headingRate.update(view.headingDeg, dt);
      const attitude = trafficAttitude(
        view.groundSpeedMps,
        view.verticalRateMps,
        turnRate,
        view.onGround
      );
      view.pitchRad = attitude.pitch;
      view.bankRad = attitude.bank;

      // Lay a breadcrumb every couple of seconds so the map can draw where
      // this aircraft has come from. Bounded ring: the oldest point falls off.
      entity.sinceTrack += dt;
      if (entity.sinceTrack >= TRACK_INTERVAL_SECONDS) {
        entity.sinceTrack = 0;
        view.track.push([view.latitudeDeg, view.longitudeDeg]);
        if (view.track.length > TRACK_POINTS) view.track.shift();
      }
      view.suppressed = activeRunway !== null && runwayConflict(
        {
          latitudeDeg: view.latitudeDeg,
          longitudeDeg: view.longitudeDeg,
          altitudeMeters: view.altitudeMeters
        },
        view.onGround,
        activeRunway
      );
    }
  }

  /** Current entity views, unsuppressed first; bounded by `maxEntities`. */
  collect(target: TrafficEntityView[] = []): TrafficEntityView[] {
    target.length = 0;
    for (const entity of this.entities.values()) target.push(entity.view);
    return target;
  }

  /** Ingest a provider snapshot; exposed for tests to drive deterministically. */
  ingest(samples: TrafficStateVector[], centerLatDeg: number, centerLonDeg: number): void {
    for (const sample of samples) {
      const existing = this.entities.get(sample.id);
      if (existing) {
        // The rendered position becomes the blend origin, so the correction to
        // the fresh sample is a glide rather than a jump.
        existing.blendFromLat = existing.view.latitudeDeg;
        existing.blendFromLon = existing.view.longitudeDeg;
        existing.blendFromAlt = existing.view.altitudeMeters;
        existing.sample = sample;
        existing.sinceSample = 0;
        existing.sinceSeen = 0;
        existing.view.callsign = sample.callsign || existing.view.callsign;
      } else {
        this.entities.set(sample.id, {
          sample,
          blendFromLat: sample.latitudeDeg,
          blendFromLon: sample.longitudeDeg,
          blendFromAlt: sample.altitudeMeters,
          sinceSample: 0,
          sinceSeen: 0,
          sinceTrack: 0,
          headingRate: new HeadingRateTracker(),
          view: {
            id: sample.id,
            callsign: sample.callsign,
            latitudeDeg: sample.latitudeDeg,
            longitudeDeg: sample.longitudeDeg,
            altitudeMeters: sample.altitudeMeters,
            headingDeg: sample.headingDeg,
            groundSpeedMps: sample.groundSpeedMps,
            onGround: sample.onGround,
            verticalRateMps: sample.verticalRateMps,
            altitudeReported: sample.altitudeReported,
            pitchRad: 0,
            bankRad: 0,
            suppressed: false,
            track: [[sample.latitudeDeg, sample.longitudeDeg]]
          }
        });
      }
    }

    // Bound the population: keep the aircraft nearest the player.
    if (this.entities.size > this.maxEntities) {
      const byDistance = [...this.entities.values()].sort((a, b) => {
        const da = (a.view.latitudeDeg - centerLatDeg) ** 2
          + (a.view.longitudeDeg - centerLonDeg) ** 2;
        const db = (b.view.latitudeDeg - centerLatDeg) ** 2
          + (b.view.longitudeDeg - centerLonDeg) ** 2;
        return da - db;
      });
      for (const entity of byDistance.slice(this.maxEntities)) {
        this.entities.delete(entity.view.id);
      }
    }
  }

  /** Number of consecutive failed polls, for telemetry and tests. */
  get failureCount(): number {
    return this.failures;
  }

  get entityCount(): number {
    return this.entities.size;
  }

  dispose(): void {
    this.disposed = true;
    this.entities.clear();
  }

  private beginFetch(centerLatDeg: number, centerLonDeg: number): void {
    this.fetching = true;
    this.sinceFetch = 0;
    const box: TrafficBoundingBox = {
      latMinDeg: centerLatDeg - this.boxRadiusDeg,
      latMaxDeg: centerLatDeg + this.boxRadiusDeg,
      lonMinDeg: centerLonDeg - this.boxRadiusDeg,
      lonMaxDeg: centerLonDeg + this.boxRadiusDeg
    };
    this.provider
      .fetchStates(box)
      .then((samples) => {
        if (this.disposed) return;
        this.failures = 0;
        this.ingest(samples, centerLatDeg, centerLonDeg);
      })
      .catch(() => {
        // Downtime, rate limiting, missing credentials: back off and keep
        // predicting from the last good data.
        if (!this.disposed) this.failures = Math.min(this.failures + 1, 5);
      })
      .finally(() => {
        this.fetching = false;
      });
  }
}
