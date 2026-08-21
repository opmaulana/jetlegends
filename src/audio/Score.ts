/**
 * "Jet Legends" — the score. Composition, and the logic that decides which of
 * it is playing.
 *
 * Everything in this file is data and arithmetic; nothing here touches the
 * Web Audio API. `ScorePlayer` renders it. The split is what makes the music
 * testable: the interesting failures in an adaptive score are musical and
 * behavioural — a cue that flickers between two states on the runway, a theme
 * that enters on beat three, a layer that never reaches full level — and all
 * of those are decided here, where a unit test can watch them.
 *
 * ## The key comes from the recordings
 *
 * The six source recordings were surveyed before a note was written (the
 * numbers are in docs/AUDIO_DESIGN.md). Jet noise is broadband and mostly
 * unpitched, but two independent measurements — the long-term average spectrum
 * and a prominence search against a median noise floor — agree on which
 * pitches these particular engines actually put energy at. The strongest
 * recurring tonal anchor is A, appearing as a clean octave pair at 55.2 Hz and
 * 110.4 Hz in the F-16 recording (six hundredths of a semitone from concert
 * A₁ and A₂) and again at 109.0 Hz in the overhead pass. The next strongest
 * pitch class is F, at 177.6 Hz and 355.3 Hz. Then E, at 162.8 and 331.1.
 *
 * A, F and E — tonic, flattened sixth and fifth. The fleet is in A minor,
 * close enough to A=440 that no retuning is needed, and the score is written
 * in A Aeolian so that the engines are consonant with the music instead of
 * merely loud underneath it. The drone sits on A₁ and A₂ precisely where the
 * F-16's own octave pair sits, so at cruise the ear cannot separate the
 * aeroplane from the orchestra, which is the entire point.
 *
 * ## The tempo comes from the assets
 *
 * 80 BPM in 4/4 makes a bar exactly 3.000 seconds, which is the loop length of
 * every recorded engine bed. Bar-locked beds hide their seams on downbeats.
 * See the header of `scripts/audio/build-audio-assets.mjs`.
 *
 * ## Register is allocated, not left to chance
 *
 * The survey also measured where each recording puts its energy. The F-16
 * takeoff holds 58% of its power between 400 and 1200 Hz and the overhead pass
 * 44%; that band is the aeroplanes' and the score does not compete for it. The
 * theme is written for A₄–A₅ (440–880 Hz) and is ducked hard whenever the
 * afterburner is lit, which is dramatically right as well as spectrally: at
 * full burner you should hear the aircraft, not the tune. Above 1.2 kHz the
 * recordings hold at most 13% and above 4 kHz essentially nothing, so the
 * shimmer layer lives up there and is the one voice that is never masked.
 */

// ── Time ──────────────────────────────────────────────────────────────────

export const TEMPO_BPM = 80;
export const BEATS_PER_BAR = 4;
export const SECONDS_PER_BEAT = 60 / TEMPO_BPM;
export const SECONDS_PER_BAR = SECONDS_PER_BEAT * BEATS_PER_BAR;
/** Length of the harmonic loop, in bars. */
export const PHRASE_BARS = 8;
export const PHRASE_SECONDS = SECONDS_PER_BAR * PHRASE_BARS;

export const midiToHz = (midi: number): number => 440 * 2 ** ((midi - 69) / 12);

// ── Harmony ───────────────────────────────────────────────────────────────

export interface Chord {
  readonly name: string;
  /** Bars this chord holds, from the start of the phrase. */
  readonly bars: number;
  /**
   * Pad voicing, MIDI, close position around G₃–F₄.
   *
   * Voiced for smooth motion rather than for textbook root position: the top
   * voice walks C-C-C-B and the bottom A-A-G-G across the phrase, so the pad
   * changes chord without any voice jumping and the harmony arrives as a
   * colour change rather than as four new notes.
   */
  readonly pad: readonly number[];
  /** Root and fifth used by the pulse, an octave above the pad. */
  readonly pulseRoot: number;
  readonly pulseFifth: number;
  /** Two high partials for the shimmer layer. */
  readonly shimmer: readonly [number, number];
}

/**
 * i — ♭VI — ♭III — ♭VII, two bars each.
 *
 * Every chord is diatomic to A Aeolian and every one of them contains, or
 * happily tolerates, the tonic A held underneath: A is the root of Am, the
 * third of F, the sixth of C and the ninth of G. That is what lets the drone
 * be a true pedal point and never move — and the drone not moving is what lets
 * it fuse with an engine that also never moves.
 */
export const PROGRESSION: readonly Chord[] = [
  { name: "Am", bars: 2, pad: [57, 60, 64], pulseRoot: 69, pulseFifth: 76, shimmer: [93, 100] },
  { name: "F", bars: 2, pad: [57, 60, 65], pulseRoot: 69, pulseFifth: 72, shimmer: [93, 96] },
  { name: "C", bars: 2, pad: [55, 60, 64], pulseRoot: 67, pulseFifth: 76, shimmer: [91, 100] },
  { name: "G", bars: 2, pad: [55, 59, 62], pulseRoot: 67, pulseFifth: 74, shimmer: [95, 98] }
];

/** The tonic pedal: A₁ and A₂, 55 and 110 Hz. */
export const DRONE_MIDI: readonly number[] = [33, 45];

export interface NoteEvent {
  /** Beat from the start of the eight-bar phrase. */
  readonly beat: number;
  readonly midi: number;
  readonly beats: number;
}

/**
 * The theme.
 *
 * Two rises and a settle, across thirty-two beats. It climbs the tonic triad
 * to A₅ in the second bar — the rotation — falls stepwise through the ♭VI,
 * climbs to A₅ once more over the ♭III, and comes down through the ♭VII to
 * land on A₄ an octave below where it peaked. The last note is the ninth of G
 * rather than a resolution, which is what turns the phrase back round into the
 * Am downbeat instead of ending on it.
 */
export const THEME: readonly NoteEvent[] = [
  { beat: 0, midi: 69, beats: 1.5 },
  { beat: 1.5, midi: 72, beats: 0.5 },
  { beat: 2, midi: 76, beats: 2 },
  { beat: 4, midi: 81, beats: 3 },
  { beat: 7, midi: 79, beats: 1 },
  { beat: 8, midi: 77, beats: 2 },
  { beat: 10, midi: 76, beats: 1 },
  { beat: 11, midi: 74, beats: 1 },
  { beat: 12, midi: 72, beats: 3 },
  { beat: 16, midi: 76, beats: 1.5 },
  { beat: 17.5, midi: 79, beats: 0.5 },
  { beat: 18, midi: 81, beats: 2 },
  { beat: 20, midi: 79, beats: 2 },
  { beat: 22, midi: 76, beats: 2 },
  { beat: 24, midi: 74, beats: 2 },
  { beat: 26, midi: 71, beats: 2 },
  { beat: 28, midi: 74, beats: 1 },
  { beat: 29, midi: 76, beats: 1 },
  { beat: 30, midi: 69, beats: 2 }
];

export interface PulseStep {
  readonly velocity: number;
  /** 0 takes the chord's root, 1 its fifth. */
  readonly degree: 0 | 1;
}

/**
 * Eight plucked eighth-notes per bar.
 *
 * Root on the strong beats, fifth on the weak ones, with the fourth eighth
 * accented so the bar leans forward rather than sitting square. This is the
 * layer that carries speed, so it wants momentum, not a metronome.
 */
export const PULSE_PATTERN: readonly PulseStep[] = [
  { velocity: 1, degree: 0 },
  { velocity: 0.3, degree: 1 },
  { velocity: 0.55, degree: 0 },
  { velocity: 0.3, degree: 1 },
  { velocity: 0.8, degree: 0 },
  { velocity: 0.3, degree: 1 },
  { velocity: 0.5, degree: 1 },
  { velocity: 0.42, degree: 0 }
];

/** Which chord is sounding at a given bar of the phrase. */
export function chordAtBar(bar: number): Chord {
  const within = ((bar % PHRASE_BARS) + PHRASE_BARS) % PHRASE_BARS;
  let cursor = 0;
  for (const chord of PROGRESSION) {
    cursor += chord.bars;
    if (within < cursor) return chord;
  }
  return PROGRESSION[PROGRESSION.length - 1];
}

// ── Cues ──────────────────────────────────────────────────────────────────

export type ScoreCue =
  | "menu"
  | "preflight"
  | "takeoff"
  | "climb"
  | "cruise"
  | "supersonic"
  | "approach"
  | "landing"
  | "jeopardy"
  | "aftermath";

export type ScoreLayer = "drone" | "pad" | "pulse" | "lead" | "shimmer";

export const SCORE_LAYERS: readonly ScoreLayer[] = ["drone", "pad", "pulse", "lead", "shimmer"];

export type LayerMix = Record<ScoreLayer, number>;

/**
 * What each cue sounds like.
 *
 * Read down the `lead` column and the shape of the whole score is visible: the
 * theme is stated in full on the menu, withheld for the entire departure,
 * allowed back as the aircraft settles into the climb, and returned complete
 * only on the rollout after a landing. It is the reward, so it is spent
 * sparingly — and it is removed outright at full burner and in trouble, where
 * a melody would be the wrong thing to be listening to.
 */
export const LAYER_MIX: Record<ScoreCue, LayerMix> = {
  menu: { drone: 0.55, pad: 0.78, pulse: 0.12, lead: 1, shimmer: 0.38 },
  preflight: { drone: 0.62, pad: 0.34, pulse: 0, lead: 0.14, shimmer: 0.1 },
  takeoff: { drone: 0.88, pad: 0.52, pulse: 0.78, lead: 0.38, shimmer: 0.14 },
  climb: { drone: 0.74, pad: 0.7, pulse: 0.56, lead: 0.66, shimmer: 0.55 },
  cruise: { drone: 0.52, pad: 0.58, pulse: 0.22, lead: 0.28, shimmer: 0.82 },
  supersonic: { drone: 1, pad: 0.3, pulse: 1, lead: 0, shimmer: 0.28 },
  approach: { drone: 0.58, pad: 0.66, pulse: 0.34, lead: 0.24, shimmer: 0.46 },
  landing: { drone: 0.44, pad: 0.8, pulse: 0.08, lead: 0.88, shimmer: 0.32 },
  jeopardy: { drone: 0.95, pad: 0.18, pulse: 0, lead: 0, shimmer: 0 },
  aftermath: { drone: 0.28, pad: 0.22, pulse: 0, lead: 0, shimmer: 0.08 }
};

export interface FlightAudioState {
  /** False on the launch screen and in the hangar. */
  inFlight: boolean;
  crashed: boolean;
  stalled: boolean;
  /** Wheels on the ground. */
  landed: boolean;
  gearDown: boolean;
  /** m/s true airspeed. */
  speed: number;
  mach: number;
  throttle: number;
  /** 0..1 afterburner spool. */
  afterburner: number;
  /** Metres above the terrain below. */
  radarAltitude: number;
  /** m/s, positive up. */
  verticalSpeed: number;
}

/**
 * Cues that must arrive on the frame they are asked for.
 *
 * Everything else waits for a bar line and for the minimum dwell, because a
 * score that re-cues the instant a number crosses a threshold spends its life
 * crossfading. These four cannot wait: leaving the flight, hitting the ground
 * and departing the envelope are all moments where music from the previous
 * situation is actively wrong.
 */
const URGENT_CUES: ReadonlySet<ScoreCue> = new Set<ScoreCue>([
  "menu",
  "aftermath",
  "jeopardy",
  "supersonic"
]);

/** Two bars. Long enough that no threshold can chatter, short enough to feel responsive. */
export const CUE_MIN_DWELL_SECONDS = SECONDS_PER_BAR * 2;

/** How long a normal cue change takes to crossfade, in bars. */
export const CUE_CROSSFADE_BARS = 2;

/**
 * The cue the current flight state asks for, before dwell and quantisation.
 *
 * Ordered by priority rather than by chronology, so the answer never depends
 * on which branch happened to be written first. Ground handling is decided by
 * the throttle rather than by remembered history: an aeroplane rolling fast
 * with the throttle up is departing, and one rolling fast with it closed has
 * just arrived. That distinction is worth more than a state machine, and it
 * cannot get out of step with the aircraft.
 */
export function selectCue(state: FlightAudioState): ScoreCue {
  if (!state.inFlight) return "menu";
  if (state.crashed) return "aftermath";
  if (state.stalled || (state.radarAltitude < 250 && state.verticalSpeed < -18)) return "jeopardy";

  if (state.landed) {
    // 12 m/s — about 23 knots — is comfortably above any taxi speed and far
    // below any touchdown. Under it the aeroplane is parked or manoeuvring on
    // the ground, whatever the throttle is doing. The first threshold tried
    // here was 3 m/s, and it put the full theme on screen the instant the
    // aircraft was spawned on the runway: at rest with the brakes off it
    // creeps at five, which read as a rollout, which is the reward cue.
    if (state.speed < 12) return "preflight";
    return state.throttle > 0.55 ? "takeoff" : "landing";
  }

  if (state.mach >= 0.98 || state.afterburner > 0.65) return "supersonic";
  if (state.gearDown && state.radarAltitude < 120) return "landing";
  if (state.gearDown && state.radarAltitude < 1200) return "approach";
  if (state.radarAltitude < 900 && state.verticalSpeed > 1.5) return "takeoff";
  if (state.verticalSpeed > 2.5) return "climb";
  return "cruise";
}

/**
 * Attenuate the melodic layers under the afterburner.
 *
 * A duck rather than a cue change, so it tracks the burner continuously and
 * recovers the moment it is cut. The lead is nearly removed, the pad halved
 * and the shimmer barely touched — that ordering follows the burner's own
 * spectrum, which is half below 120 Hz and thins out above 1.2 kHz, so the
 * layers it actually masks are the ones taken away.
 */
export function duckForAfterburner(mix: LayerMix, afterburner: number): LayerMix {
  const burner = Math.min(1, Math.max(0, afterburner));
  return {
    drone: mix.drone,
    pad: mix.pad * (1 - 0.45 * burner),
    pulse: mix.pulse * (1 - 0.2 * burner),
    lead: mix.lead * (1 - 0.8 * burner),
    shimmer: mix.shimmer * (1 - 0.3 * burner)
  };
}

/** The next bar line at or after `time`, on a clock that started at `origin`. */
export function nextBarBoundary(time: number, origin: number): number {
  const elapsed = time - origin;
  const bars = Math.ceil(elapsed / SECONDS_PER_BAR - 1e-9);
  return origin + Math.max(0, bars) * SECONDS_PER_BAR;
}

export interface CueTransition {
  readonly cue: ScoreCue;
  /** When the crossfade should begin, in context time. */
  readonly startTime: number;
  /** Seconds the crossfade takes. */
  readonly fadeSeconds: number;
}

/**
 * Holds the cue and decides when it is allowed to change.
 *
 * Pure apart from the clock it is handed, so a test can run a whole flight
 * through it in a loop and assert on what the music did.
 */
export class ScoreDirector {
  private current: ScoreCue = "menu";
  private enteredAt = 0;
  private pending: CueTransition | null = null;

  constructor(private readonly origin: number = 0) {}

  get cue(): ScoreCue {
    return this.current;
  }

  /** The transition committed to but not yet reached, if any. */
  get scheduled(): CueTransition | null {
    return this.pending;
  }

  /**
   * Advance to `time` and return a transition if the mix should move now.
   *
   * A returned transition always means the cue has *changed* — never that one
   * has merely been pencilled in for a coming bar line. That distinction is
   * the whole reason the pending slot exists rather than being returned
   * straight to the caller. An aeroplane hunting either side of a threshold
   * schedules and unschedules the same transition over and over; if each
   * scheduling handed the player a crossfade to start, cancelling it would
   * leave a ramp already running towards a mix the score had decided against,
   * and twenty seconds of that leaves the levels somewhere no cue describes.
   * Nothing audible happens until a transition commits.
   *
   * Returns null on the overwhelming majority of calls — this runs at the
   * flight update rate.
   */
  update(state: FlightAudioState, time: number): CueTransition | null {
    if (this.pending && time >= this.pending.startTime) {
      const committed = this.pending;
      this.current = committed.cue;
      this.enteredAt = committed.startTime;
      this.pending = null;
      return committed;
    }

    const wanted = selectCue(state);
    if (wanted === this.current) {
      // A cue that comes back before its scheduled replacement lands cancels
      // it, rather than being made to wait out a transition to somewhere it no
      // longer wants to go.
      this.pending = null;
      return null;
    }
    if (this.pending?.cue === wanted) return null;

    if (URGENT_CUES.has(wanted)) {
      const transition: CueTransition = { cue: wanted, startTime: time, fadeSeconds: 0.35 };
      this.current = wanted;
      this.enteredAt = time;
      this.pending = null;
      return transition;
    }

    if (time - this.enteredAt < CUE_MIN_DWELL_SECONDS) return null;

    this.pending = {
      cue: wanted,
      startTime: nextBarBoundary(time, this.origin),
      fadeSeconds: SECONDS_PER_BAR * CUE_CROSSFADE_BARS
    };
    return null;
  }

  /** Force a cue immediately, for scene changes the flight state cannot express. */
  force(cue: ScoreCue, time: number): CueTransition {
    this.current = cue;
    this.enteredAt = time;
    this.pending = null;
    return { cue, startTime: time, fadeSeconds: 0.35 };
  }
}
