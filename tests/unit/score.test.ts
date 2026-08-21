import { describe, expect, it } from "vitest";
import {
  BEATS_PER_BAR,
  CUE_MIN_DWELL_SECONDS,
  DRONE_MIDI,
  LAYER_MIX,
  PHRASE_BARS,
  PROGRESSION,
  PULSE_PATTERN,
  SCORE_LAYERS,
  SECONDS_PER_BAR,
  ScoreDirector,
  THEME,
  chordAtBar,
  duckForAfterburner,
  midiToHz,
  nextBarBoundary,
  selectCue,
  type FlightAudioState
} from "../../src/audio/Score";

/**
 * The score is adaptive, which means its failures are behavioural rather than
 * acoustic: a cue that flickers on the runway, a theme that enters on the
 * wrong beat, a transition that never finishes before the next one starts.
 * None of those is audible in a screenshot and all of them are decidable here.
 */

function flight(overrides: Partial<FlightAudioState> = {}): FlightAudioState {
  return {
    inFlight: true,
    crashed: false,
    stalled: false,
    landed: false,
    gearDown: false,
    speed: 220,
    mach: 0.64,
    throttle: 0.7,
    afterburner: 0,
    radarAltitude: 4000,
    verticalSpeed: 0,
    ...overrides
  };
}

describe("the composition", () => {
  it("is in A: the drone sits on the pitches the recordings put energy at", () => {
    // The F-16 recording's own tonal pair measures 55.2 Hz and 110.4 Hz. The
    // drone is written to land on top of it, which is what makes the engine
    // and the orchestra fuse rather than merely coexist.
    const [low, high] = DRONE_MIDI.map(midiToHz);
    expect(low).toBeCloseTo(55, 1);
    expect(high).toBeCloseTo(110, 1);
    expect(Math.abs(1200 * Math.log2(55.2 / low))).toBeLessThan(10);
    expect(Math.abs(1200 * Math.log2(110.4 / high))).toBeLessThan(10);
  });

  it("stays inside A Aeolian in every voice", () => {
    const aeolian = new Set([9, 11, 0, 2, 4, 5, 7]); // A B C D E F G
    const everyPitch = [
      ...DRONE_MIDI,
      ...PROGRESSION.flatMap((chord) => [
        ...chord.pad,
        chord.pulseRoot,
        chord.pulseFifth,
        ...chord.shimmer
      ]),
      ...THEME.map((note) => note.midi)
    ];
    for (const midi of everyPitch) {
      expect(aeolian.has(midi % 12), `midi ${midi} is outside A Aeolian`).toBe(true);
    }
  });

  it("keeps a bar at exactly the engine beds' loop length", () => {
    // The build script cuts every bed to three seconds because of this number.
    // If the tempo moves, the beds have to be rebuilt or they drift.
    expect(SECONDS_PER_BAR).toBe(3);
  });

  it("fills the phrase and never overruns it", () => {
    const totalBars = PROGRESSION.reduce((sum, chord) => sum + chord.bars, 0);
    expect(totalBars).toBe(PHRASE_BARS);
    const last = THEME[THEME.length - 1];
    expect(last.beat + last.beats).toBeLessThanOrEqual(PHRASE_BARS * BEATS_PER_BAR);
  });

  it("never overlaps two theme notes", () => {
    // One melodic line, one voice. Overlap would be an accidental harmony and
    // would double the level of the lead layer wherever it happened.
    for (let i = 1; i < THEME.length; i += 1) {
      const previous = THEME[i - 1];
      expect(THEME[i].beat).toBeGreaterThanOrEqual(previous.beat + previous.beats - 1e-9);
    }
  });

  it("writes the theme into the register the recordings leave open", () => {
    // 440-880 Hz. Below the 1.2 kHz the jets thin out at, above the mud, and
    // clear of the 400-1200 Hz band the F-16 takeoff owns outright at its peak.
    const frequencies = THEME.map((note) => midiToHz(note.midi));
    expect(Math.min(...frequencies)).toBeGreaterThanOrEqual(430);
    expect(Math.max(...frequencies)).toBeLessThanOrEqual(890);
  });

  it("voices the pad so no line leaps between chords", () => {
    for (let i = 1; i < PROGRESSION.length; i += 1) {
      const from = PROGRESSION[i - 1].pad;
      const to = PROGRESSION[i].pad;
      for (let voice = 0; voice < from.length; voice += 1) {
        expect(Math.abs(to[voice] - from[voice])).toBeLessThanOrEqual(2);
      }
    }
  });

  it("holds every theme note against the chord under it", () => {
    // Not a strict chord-tone rule — passing notes are the point of a melody —
    // but every note longer than a beat should belong to its harmony, or the
    // phrase leans on a dissonance it never resolves.
    for (const note of THEME) {
      if (note.beats <= 1) continue;
      const bar = Math.floor(note.beat / BEATS_PER_BAR);
      const chord = chordAtBar(bar);
      const tones = new Set(chord.pad.map((midi) => midi % 12));
      // The ninth is admitted: the phrase deliberately ends on A over G.
      tones.add((chord.pad[0] + 2) % 12);
      expect(tones.has(note.midi % 12), `${note.midi} over ${chord.name}`).toBe(true);
    }
  });

  it("resolves the pulse pattern to a full bar of eighths", () => {
    expect(PULSE_PATTERN).toHaveLength(8);
    expect(PULSE_PATTERN[0].velocity).toBe(1);
  });

  it("maps every bar of the phrase to a chord, in both directions", () => {
    expect(chordAtBar(0).name).toBe("Am");
    expect(chordAtBar(3).name).toBe("F");
    expect(chordAtBar(5).name).toBe("C");
    expect(chordAtBar(7).name).toBe("G");
    // The phrase loops, so bar 8 is bar 0 again and negative bars are legal —
    // the clock can be read before the origin during a scheduling catch-up.
    expect(chordAtBar(8).name).toBe("Am");
    expect(chordAtBar(-1).name).toBe("G");
  });
});

describe("cue selection", () => {
  it("gives the launch screen the menu, whatever the aeroplane is doing", () => {
    expect(selectCue(flight({ inFlight: false, mach: 1.4 }))).toBe("menu");
  });

  it("reads the throttle, not history, to tell a departure from an arrival", () => {
    // Both are an aeroplane rolling fast with its wheels down. Nobody rolls
    // down a runway at idle to leave, and nobody lands at full power.
    const rolling = { landed: true, speed: 60, gearDown: true };
    expect(selectCue(flight({ ...rolling, throttle: 0.95 }))).toBe("takeoff");
    expect(selectCue(flight({ ...rolling, throttle: 0.1 }))).toBe("landing");
  });

  it("does not mistake taxiing for a rollout", () => {
    // An aeroplane spawned on the runway with the brakes off creeps at about
    // five metres per second. Below the taxi threshold that read as an arrival
    // and handed the player the full theme before they had flown anything.
    const ground = { landed: true, gearDown: true, throttle: 0.1 };
    expect(selectCue(flight({ ...ground, speed: 0 }))).toBe("preflight");
    expect(selectCue(flight({ ...ground, speed: 5.3 }))).toBe("preflight");
    expect(selectCue(flight({ ...ground, speed: 11 }))).toBe("preflight");
    // A real rollout is decelerating through forty.
    expect(selectCue(flight({ ...ground, speed: 40 }))).toBe("landing");
  });

  it("puts trouble ahead of everything except the crash itself", () => {
    expect(selectCue(flight({ stalled: true, mach: 1.2 }))).toBe("jeopardy");
    expect(selectCue(flight({ stalled: true, crashed: true }))).toBe("aftermath");
    expect(selectCue(flight({ radarAltitude: 200, verticalSpeed: -25 }))).toBe("jeopardy");
    // A brisk descent from height is a descent, not an emergency.
    expect(selectCue(flight({ radarAltitude: 6000, verticalSpeed: -25 }))).toBe("cruise");
  });

  it("treats a lit burner as supersonic whatever the Mach number says", () => {
    expect(selectCue(flight({ mach: 0.4, afterburner: 0.9 }))).toBe("supersonic");
    expect(selectCue(flight({ mach: 1.02, afterburner: 0 }))).toBe("supersonic");
  });

  it("separates the approach from the flare", () => {
    expect(selectCue(flight({ gearDown: true, radarAltitude: 800 }))).toBe("approach");
    expect(selectCue(flight({ gearDown: true, radarAltitude: 40 }))).toBe("landing");
    // Gear up at the same height is a low pass, not an arrival.
    expect(selectCue(flight({ gearDown: false, radarAltitude: 40, verticalSpeed: 4 }))).toBe(
      "takeoff"
    );
  });
});

describe("the director", () => {
  it("quantises an ordinary cue change to the next bar line", () => {
    const director = new ScoreDirector(0);
    director.force("cruise", 0);
    // Pencilled in, but nothing audible yet: the mix must not start moving
    // before the bar it was quantised to.
    expect(director.update(flight({ verticalSpeed: 8 }), 10)).toBeNull();
    expect(director.scheduled?.cue).toBe("climb");
    expect(director.scheduled?.startTime).toBe(12); // the next multiple of three seconds
    expect(director.cue).toBe("cruise");

    const committed = director.update(flight({ verticalSpeed: 8 }), 12.01);
    expect(committed?.cue).toBe("climb");
    expect(committed?.startTime).toBe(12);
    expect(committed?.fadeSeconds).toBe(SECONDS_PER_BAR * 2);
  });

  it("lets an emergency cut in immediately", () => {
    const director = new ScoreDirector(0);
    director.force("cruise", 0);
    const transition = director.update(flight({ stalled: true }), 10.4);
    expect(transition?.cue).toBe("jeopardy");
    expect(transition?.startTime).toBe(10.4);
    expect(transition?.fadeSeconds).toBeLessThan(0.5);
    expect(director.cue).toBe("jeopardy");
  });

  it("holds a cue for its dwell before allowing another", () => {
    const director = new ScoreDirector(0);
    director.force("climb", 0);
    const level = flight({ verticalSpeed: 0 });
    director.update(level, 1);
    expect(director.scheduled).toBeNull();
    director.update(level, CUE_MIN_DWELL_SECONDS - 0.1);
    expect(director.scheduled).toBeNull();
    director.update(level, CUE_MIN_DWELL_SECONDS + 0.1);
    expect(director.scheduled?.cue).toBe("cruise");
  });

  it("does not thrash when a threshold is being crossed repeatedly", () => {
    // The runway case that motivated the dwell: airspeed hunting either side
    // of the ground-roll threshold while the aeroplane accelerates.
    const director = new ScoreDirector(0);
    director.force("preflight", 0);
    let changes = 0;
    for (let step = 0; step < 400; step += 1) {
      const time = step * 0.05;
      const speed = 3 + Math.sin(step) * 1.4;
      if (director.update(flight({ landed: true, speed, throttle: 0.95 }), time)) changes += 1;
    }
    expect(changes).toBeLessThanOrEqual(2);
  });

  it("cancels a scheduled transition the flight has changed its mind about", () => {
    const director = new ScoreDirector(0);
    director.force("cruise", 0);
    director.update(flight({ verticalSpeed: 8 }), 10);
    expect(director.scheduled?.cue).toBe("climb");
    // Levelling off before the bar line arrives should leave the score where
    // it is rather than making it visit a cue the aeroplane already left — and
    // must never have started a crossfade that now has to be unwound.
    expect(director.update(flight({ verticalSpeed: 0 }), 11)).toBeNull();
    expect(director.scheduled).toBeNull();
    expect(director.cue).toBe("cruise");
  });

  it("commits a scheduled transition once its bar line passes", () => {
    const director = new ScoreDirector(0);
    director.force("cruise", 0);
    director.update(flight({ verticalSpeed: 8 }), 10);
    director.update(flight({ verticalSpeed: 8 }), 12.5);
    expect(director.cue).toBe("climb");
    expect(director.scheduled).toBeNull();
  });
});

describe("the mix", () => {
  it("defines every layer for every cue", () => {
    for (const [cue, mix] of Object.entries(LAYER_MIX)) {
      for (const layer of SCORE_LAYERS) {
        expect(mix[layer], `${cue}.${layer}`).toBeGreaterThanOrEqual(0);
        expect(mix[layer], `${cue}.${layer}`).toBeLessThanOrEqual(1);
      }
    }
  });

  it("spends the theme sparingly and returns it as a reward", () => {
    expect(LAYER_MIX.menu.lead).toBe(1);
    expect(LAYER_MIX.landing.lead).toBeGreaterThan(0.8);
    // Withheld through the departure, and gone entirely where a melody would
    // be the wrong thing to be listening to.
    expect(LAYER_MIX.takeoff.lead).toBeLessThan(0.5);
    expect(LAYER_MIX.supersonic.lead).toBe(0);
    expect(LAYER_MIX.jeopardy.lead).toBe(0);
  });

  it("takes the melody away under the burner and gives it straight back", () => {
    const cruise = LAYER_MIX.cruise;
    expect(duckForAfterburner(cruise, 0)).toEqual(cruise);
    const ducked = duckForAfterburner(cruise, 1);
    expect(ducked.lead).toBeCloseTo(cruise.lead * 0.2, 5);
    expect(ducked.pad).toBeLessThan(cruise.pad);
    // The drone is the layer that fuses with the engine, so the engine getting
    // louder is no reason to remove it.
    expect(ducked.drone).toBe(cruise.drone);
  });

  it("clamps a nonsensical burner value rather than inverting the mix", () => {
    expect(duckForAfterburner(LAYER_MIX.cruise, 4).lead).toBeCloseTo(
      LAYER_MIX.cruise.lead * 0.2,
      5
    );
    expect(duckForAfterburner(LAYER_MIX.cruise, -1)).toEqual(LAYER_MIX.cruise);
  });
});

describe("the bar clock", () => {
  it("returns the boundary itself when the time is already on one", () => {
    expect(nextBarBoundary(6, 0)).toBe(6);
    expect(nextBarBoundary(6.0000000001, 0)).toBe(6);
  });

  it("respects an origin that is not zero", () => {
    // Bars fall at 2, 5, 8, 11, 14 …
    expect(nextBarBoundary(11, 2)).toBe(11);
    expect(nextBarBoundary(11.4, 2)).toBe(14);
  });

  it("never schedules into the past", () => {
    expect(nextBarBoundary(-5, 0)).toBe(0);
  });
});
