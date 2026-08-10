import { HeadingRateTracker, trafficAttitude } from "./TrafficAttitude";
import type {
  TrafficBoundingBox,
  TrafficProvider,
  TrafficStateVector
} from "./TrafficProvider";
import { TrafficTrack, confidenceFor, type TrafficConfidence } from "./TrafficTrack";
import { estimateState } from "./TrafficTrackEstimator";
import {
  classifyPhase,
  isAirborneTraffic,
  NO_ROUTE_PROVIDER,
  type AirportReference,
  type TrafficPhase,
  type TrafficRouteIntent,
  type TrafficRouteProvider
} from "./TrafficRouteIntent";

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
 *
 * ## Three clocks, and why they must stay apart
 *
 * ```
 *   PHYSICS CLOCK        fixed-step simulation dt
 *   WORLD / SUN CLOCK    may be compressed — an eight-minute day is a setting
 *   LIVE TRAFFIC CLOCK   real elapsed seconds, plus provider timestamps
 * ```
 *
 * Live traffic is a window onto aeroplanes that genuinely exist right now, so
 * it advances in real seconds and nothing else. Scaling it by the day/night
 * cycle would make a real aircraft's ground speed a function of a gameplay
 * setting; the two are unrelated and must stay that way. This class therefore
 * takes `dt` in real seconds and additionally reads each sample's own provider
 * timestamp, so a snapshot that took eight seconds to reach the browser is
 * rendered where the aircraft is *now* rather than where it was when the
 * provider observed it.
 */

const METERS_PER_DEGREE_LAT = 111_320;

/** Hermite smoothstep, so this module does not pull in a 3D maths library. */
function smoothstep(value: number, edge0: number, edge1: number): number {
  if (!(edge1 > edge0)) return value >= edge1 ? 1 : 0;
  const t = Math.max(0, Math.min(1, (value - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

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
   * 1 while the feed is current, falling toward 0 through a long outage.
   *
   * The renderer's cue that a contact is being extrapolated rather than
   * observed. A stale aeroplane should fade, not freeze and not vanish
   * abruptly — and it must never be presented at full confidence when the last
   * real observation of it was a minute ago.
   */
  confidence: number;
  /**
   * Which confidence band the contact is in — see `TrafficConfidence`.
   *
   * The scalar above is for fading; this is for anything that needs to *decide*
   * something. A gap in the feed reads as `predicted`, not as an error, because
   * dead reckoning through a gap is the system working as designed.
   */
  confidenceState: TrafficConfidence;
  /** Seconds since the provider observed this state, including transit. */
  sampleAgeSeconds: number;
  /**
   * What the aircraft appears to be doing. Inferred, and honestly graded.
   *
   * Never a claimed route: see `TrafficRouteIntent` for why the two are kept
   * apart. `phaseConfidence` is 0 when the geometry genuinely does not say.
   */
  phase: TrafficPhase;
  phaseConfidence: number;
  /**
   * Filed route, when a route provider actually supplied one.
   *
   * `null` is the normal case — state-vector feeds do not carry routes, and
   * nothing in this system invents one.
   */
  route: TrafficRouteIntent | null;
  /** Smoothed turn rate the estimator is flying this contact on, rad/s. */
  turnRateRadPerSec: number;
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

/**
 * Advance a state vector along its reported track by `seconds`.
 *
 * `seconds` is *real* elapsed time, and it includes however long the sample
 * took to reach the browser — see `TrafficEntity.sinceSample`.
 */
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
  /**
   * Seconds of prediction to apply to the sample.
   *
   * Seeded with how old the observation already was when it reached the browser
   * and advanced in real time from there, so the rendered aircraft represents
   * approximately *now* rather than where the provider saw it several seconds
   * ago.
   */
  sinceSample: number;
  /**
   * Seconds since the sample was ingested — the blend clock, and only that.
   *
   * Deliberately separate from `sinceSample`. Blending is about easing the
   * rendered position from the previous prediction onto the new one, which
   * starts when the sample *arrives*; driving it from the prediction age
   * instead means a sample that was already several seconds old skips the
   * entire blend window and lands as the teleport the window exists to prevent.
   */
  sinceIngest: number;
  /** Seconds since this entity last appeared in any provider snapshot. */
  sinceSeen: number;
  /** Seconds since the last track breadcrumb was laid. */
  sinceTrack: number;
  /** Smooths the reported track into a turn rate, for the bank angle. */
  headingRate: HeadingRateTracker;
  /** Recent observations, and the manoeuvre they imply. See `TrafficTrack`. */
  track: TrafficTrack;
  /** Correction window chosen for the current sample — see `blendSecondsFor`. */
  blendSeconds: number;
  view: TrafficEntityView;
}

const BLEND_SECONDS = 4;

/**
 * How long to spend absorbing a correction, given how large it is.
 *
 * A fixed window is wrong at both ends. Four seconds spent gliding onto a
 * 30-metre correction is invisible and fine; four seconds spent gliding onto a
 * three-kilometre one is an airliner visibly sliding sideways across the sky at
 * several hundred knots of drift, which is far more conspicuous than the jump
 * it was meant to hide.
 *
 * So the window shortens as the error grows: gentle when the prediction was
 * good, firm when it was not. Past `SNAP_ERROR_METERS` there is no window at
 * all — an error that large is not a prediction error, it is an identity being
 * reused or a provider glitch, and the only correct response is to place the
 * aircraft where the feed says it is.
 */
const GENTLE_ERROR_METERS = 250;
const FIRM_ERROR_METERS = 2_500;
const SNAP_ERROR_METERS = 25_000;
const GENTLE_BLEND_SECONDS = 5;
const FIRM_BLEND_SECONDS = 1.5;

export function blendSecondsFor(errorMeters: number): number {
  if (!Number.isFinite(errorMeters) || errorMeters <= 0) return GENTLE_BLEND_SECONDS;
  if (errorMeters >= SNAP_ERROR_METERS) return 0;
  if (errorMeters <= GENTLE_ERROR_METERS) return GENTLE_BLEND_SECONDS;
  if (errorMeters >= FIRM_ERROR_METERS) return FIRM_BLEND_SECONDS;
  const t = (errorMeters - GENTLE_ERROR_METERS) / (FIRM_ERROR_METERS - GENTLE_ERROR_METERS);
  return GENTLE_BLEND_SECONDS + (FIRM_BLEND_SECONDS - GENTLE_BLEND_SECONDS) * t;
}
/** Beyond this the contact is removed: prediction has stopped meaning anything. */
const STALE_SECONDS = 60;
/**
 * Outage after which a contact starts visibly losing confidence, seconds.
 *
 * Between the provider interval and here the aircraft is dead-reckoned at full
 * confidence, because that is exactly what dead reckoning is for. Past it the
 * prediction is increasingly a guess, and the renderer is told so rather than
 * being left to present a stale extrapolation as fact.
 */
const FADE_AFTER_SECONDS = 25;
/**
 * Largest provider sample age prediction will act on, seconds.
 *
 * A clock skew of minutes — the provider's or the browser's — would otherwise
 * fling a contact hundreds of kilometres along its track on the frame it
 * arrived. Bounded, a bad clock costs a small position error instead.
 */
const MAX_SAMPLE_AGE = 30;

/**
 * Fill a fresh sample's missing kinematics from the last one that had them.
 *
 * The distinction being preserved is between "the aircraft reports zero" and
 * "the provider does not currently know". A surveillance feed drops velocity
 * and track for a sample or two routinely, and treating the gap as a stop
 * freezes an airliner in mid-air until the next snapshot — which is precisely
 * the frozen-aeroplane defect this exists to prevent. A genuine reported zero
 * still stops the aircraft, because that is a measurement.
 */
function carryKinematics(
  sample: TrafficStateVector,
  previous: TrafficStateVector
): TrafficStateVector {
  if (sample.velocityReported && sample.headingReported && sample.verticalRateReported) {
    return sample;
  }
  return {
    ...sample,
    groundSpeedMps: sample.velocityReported ? sample.groundSpeedMps : previous.groundSpeedMps,
    velocityReported: sample.velocityReported || previous.velocityReported,
    headingDeg: sample.headingReported ? sample.headingDeg : previous.headingDeg,
    headingReported: sample.headingReported || previous.headingReported,
    // Vertical rate is the noisiest field in the feed and the one whose stale
    // value does the most damage — a carried-forward climb rate flies the
    // aircraft steadily into orbit. Held level instead when it is missing.
    verticalRateMps: sample.verticalRateReported ? sample.verticalRateMps : 0,
    verticalRateReported: sample.verticalRateReported
  };
}

export interface TrafficSystemOptions {
  /** Base seconds between provider polls; the provider floor still applies. */
  pollIntervalSeconds?: number;
  /** Hard cap on simultaneously tracked aircraft. */
  maxEntities?: number;
  /** Half-size of the query box around the player, degrees. */
  boxRadiusDeg?: number;
  /**
   * Hide parked and taxiing aircraft. Default true.
   *
   * The airborne traffic layer's remit is aeroplanes that are flying. Ground
   * movements are a different system with different needs (stands, pushback,
   * taxi routing) and are not modelled by extrapolating a state vector.
   */
  suppressGroundTraffic?: boolean;
  /**
   * Airports used for proximity reasoning in phase classification.
   *
   * Optional: with none supplied, phases degrade to the non-terminal labels
   * (`climb`/`descent`/`cruise`) rather than being guessed.
   */
  airports?: readonly AirportReference[];
  /** Source of filed routes, if one exists. Defaults to "there is none". */
  routeProvider?: TrafficRouteProvider;
}

export class TrafficSystem {
  private readonly entities = new Map<string, TrafficEntity>();
  private readonly pollInterval: number;
  private readonly maxEntities: number;
  private readonly boxRadiusDeg: number;
  private readonly suppressGroundTraffic: boolean;
  private readonly airports: readonly AirportReference[];
  private readonly routeProvider: TrafficRouteProvider;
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
    this.suppressGroundTraffic = options.suppressGroundTraffic ?? true;
    this.airports = options.airports ?? [];
    this.routeProvider = options.routeProvider ?? NO_ROUTE_PROVIDER;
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
      entity.sinceIngest += dt;
      entity.sinceSeen += dt;
      if (entity.sinceSeen > STALE_SECONDS) {
        this.entities.delete(id);
        continue;
      }

      // Where the aircraft actually is now, on the manoeuvre its history
      // implies — an arc when it is turning, a line when it is not. See
      // `TrafficTrackEstimator`.
      const predicted = estimateState(
        entity.sample,
        entity.track.derive(),
        entity.sinceSample
      );
      // Ease from the pre-update prediction onto the new track. smoothstep so
      // the correction has no velocity discontinuity at either end. The window
      // was sized when the sample landed, from how large the correction is.
      const window = entity.blendSeconds;
      const raw = window > 0 ? Math.min(1, entity.sinceIngest / window) : 1;
      const blend = raw * raw * (3 - 2 * raw);
      const view = entity.view;
      view.latitudeDeg = entity.blendFromLat + (predicted.latitudeDeg - entity.blendFromLat) * blend;
      view.longitudeDeg = entity.blendFromLon + (predicted.longitudeDeg - entity.blendFromLon) * blend;
      view.altitudeMeters = entity.blendFromAlt + (predicted.altitudeMeters - entity.blendFromAlt) * blend;
      // Predicted heading, not the last reported one: an aircraft being flown
      // round an arc has to be pointing along that arc, or it tracks a curve
      // while aimed down the tangent it entered on.
      view.headingDeg = predicted.headingDeg;
      view.groundSpeedMps = predicted.groundSpeedMps;
      view.onGround = entity.sample.onGround;
      view.verticalRateMps = predicted.verticalRateMps;
      view.turnRateRadPerSec = predicted.turnRateRadPerSec;
      view.altitudeReported = entity.sample.altitudeReported;
      view.sampleAgeSeconds = entity.sinceSample;
      // FRESH → PREDICTED → DEGRADED → STALE → removed. Nothing here freezes: a
      // contact keeps flying its last known solution and simply loses
      // confidence as the outage grows, until `STALE_SECONDS` retires it above.
      view.confidence = 1 - smoothstep(entity.sinceSeen, FADE_AFTER_SECONDS, STALE_SECONDS);
      view.confidenceState = confidenceFor(entity.sinceSeen);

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
      // Two independent reasons not to draw this contact.
      //
      // The first is the airborne layer's remit: parked and taxiing aeroplanes
      // are not air traffic, and drawing them fills every field the player
      // visits with static models they fly straight through. The contact stays
      // *tracked* rather than being dropped, so a real departure simply stops
      // being suppressed as it rotates instead of popping into existence.
      //
      // The second is the player's own runway, which stays clear during their
      // operation.
      const groundClutter = this.suppressGroundTraffic && !isAirborneTraffic(entity.sample);
      view.suppressed = groundClutter || (activeRunway !== null && runwayConflict(
        {
          latitudeDeg: view.latitudeDeg,
          longitudeDeg: view.longitudeDeg,
          altitudeMeters: view.altitudeMeters
        },
        view.onGround,
        activeRunway
      ));
    }
  }

  /** Current entity views, unsuppressed first; bounded by `maxEntities`. */
  collect(target: TrafficEntityView[] = []): TrafficEntityView[] {
    target.length = 0;
    for (const entity of this.entities.values()) target.push(entity.view);
    return target;
  }

  /**
   * Ingest a provider snapshot; exposed for tests to drive deterministically.
   *
   * @param nowSeconds Real epoch seconds at ingest. Each sample's own provider
   *   timestamp is subtracted from this so prediction starts from how old the
   *   observation actually is, not from when the browser happened to receive
   *   it. Defaults to the wall clock.
   */
  ingest(
    samples: TrafficStateVector[],
    centerLatDeg: number,
    centerLonDeg: number,
    nowSeconds: number = Date.now() / 1000
  ): void {
    for (const raw of samples) {
      const existing = this.entities.get(raw.id);
      const sample = existing ? carryKinematics(raw, existing.sample) : raw;
      // How stale the observation already is. Bounded defensively: a provider
      // clock that is minutes out — or ahead — must not launch an aircraft
      // across the map or drag it backwards.
      const age = Number.isFinite(sample.timestamp)
        ? Math.min(MAX_SAMPLE_AGE, Math.max(0, nowSeconds - sample.timestamp))
        : 0;

      if (existing) {
        existing.track.push(sample);
        // The rendered position becomes the blend origin, so the correction to
        // the fresh sample is a glide rather than a jump.
        existing.blendFromLat = existing.view.latitudeDeg;
        existing.blendFromLon = existing.view.longitudeDeg;
        existing.blendFromAlt = existing.view.altitudeMeters;
        existing.sample = sample;
        existing.sinceSample = age;
        existing.sinceIngest = 0;
        existing.sinceSeen = 0;
        existing.view.callsign = sample.callsign || existing.view.callsign;
        const phase = classifyPhase(sample, this.airports);
        existing.view.phase = phase.phase;
        existing.view.phaseConfidence = phase.confidence;
        existing.view.route = this.routeProvider.routeFor(sample.id);

        // Size the correction window from how wrong the prediction turned out
        // to be, measured against where this sample says the aircraft is at the
        // moment it lands — which is the sample projected forward by its own
        // age, not the raw sample. Comparing against the raw sample would
        // charge the prediction for the network latency and shorten every
        // window on a slow connection.
        const truth = estimateState(sample, existing.track.derive(), age);
        const cosLat = Math.max(0.05, Math.cos((truth.latitudeDeg * Math.PI) / 180));
        const north = (existing.view.latitudeDeg - truth.latitudeDeg) * METERS_PER_DEGREE_LAT;
        const east =
          (existing.view.longitudeDeg - truth.longitudeDeg) * METERS_PER_DEGREE_LAT * cosLat;
        existing.blendSeconds = blendSecondsFor(Math.hypot(north, east));
      } else {
        // A brand-new airborne contact with no usable motion solution is not
        // rendered at all rather than being nailed to one spot: a frozen
        // aeroplane is a worse lie than an absent one, and the next snapshot is
        // seconds away.
        if (!sample.onGround && !sample.velocityReported) continue;
        const track = new TrafficTrack();
        track.push(sample);
        const phase = classifyPhase(sample, this.airports);
        this.entities.set(sample.id, {
          sample,
          blendFromLat: sample.latitudeDeg,
          blendFromLon: sample.longitudeDeg,
          blendFromAlt: sample.altitudeMeters,
          sinceSample: age,
          sinceIngest: 0,
          sinceSeen: 0,
          sinceTrack: 0,
          headingRate: new HeadingRateTracker(),
          track,
          // A first sighting has nothing to correct from: it *is* the origin.
          blendSeconds: BLEND_SECONDS,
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
            confidence: 1,
            confidenceState: "fresh",
            sampleAgeSeconds: age,
            phase: phase.phase,
            phaseConfidence: phase.confidence,
            route: this.routeProvider.routeFor(sample.id),
            turnRateRadPerSec: 0,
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
