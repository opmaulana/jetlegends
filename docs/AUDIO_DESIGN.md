# Jet Legends — score and sound design

Six field recordings of jet aircraft came into this project as raw material.
This document is what was measured in them, what those measurements decided,
and how the resulting score and sound design are put together.

The short version: **the recordings chose the key.** Everything else follows
from that.

---

## 1. The survey

Nothing was composed until the sources had been analysed. Two independent
measurements were run over each file — a long-term average spectrum, and a peak
search scored by prominence above a median-filtered noise floor — because jet
noise is broadband and a single FFT peak in noise is as likely to be the noise
floor as a real partial.

### Level and duration

| Source | Length | Rate | Peak | RMS | Notes |
|---|---|---|---|---|---|
| `cryptowista-…-take-off-121951` | 36.3 s | 44.1 kHz | +1.7 dBFS | −15.3 dBFS | The only high-rate source. Steady full-power plateau 8–16 s |
| `…-afterburner-100712` | 5.6 s | 24 kHz | −7.1 dBFS | −21.2 dBFS | Ignition transient then a very steady tail (±0.6 dB) |
| `…-f16-takeoff-4-32368` | 62.9 s | 24 kHz | +3.5 dBFS | −22.4 dBFS | Two passes, peaking at 16 s and 42 s |
| `…-fly-by-synthesised-31710` | 55.1 s | 24 kHz | +1.0 dBFS | −19.8 dBFS | One long Doppler arc, closest at 21.8 s |
| `…-jets-passing-overhead-30115` | 29.8 s | 24 kHz | +0.4 dBFS | −13.4 dBFS | Several aircraft, level held within 2 dB throughout |
| `…-jet-engine-powering-down-101014` | 9.4 s | 24 kHz | −4.5 dBFS | −17.4 dBFS | Never actually stops; turbine whine to the last sample |

Four of the six decode above 0 dBFS. That is normal for MP3 — the decoder is
not bound by the encoder's input ceiling — and it is why every built asset
passes through an explicit peak ceiling after loudness normalisation rather
than being trusted to fit.

### Where the energy is

Percentage of total power per band:

| Source | 20–120 | 120–400 | 400–1200 | 1.2–4 k | 4 k+ | Centroid |
|---|---|---|---|---|---|---|
| Heavy takeoff | 33.5 | **57.9** | 7.3 | 1.4 | 0.0 | 791 Hz |
| Afterburner | **50.4** | 25.1 | 18.6 | 5.4 | 0.5 | 1561 Hz |
| F-16 takeoff | 3.8 | 24.7 | **58.1** | 13.3 | 0.2 | 1308 Hz |
| Fly-by | **46.7** | 38.2 | 13.3 | 1.7 | 0.1 | 1016 Hz |
| Overhead pass | 1.6 | **52.0** | 44.3 | 2.1 | 0.0 | 800 Hz |
| Spool-down | **43.2** | 9.9 | 8.5 | **35.9** | 2.5 | 2177 Hz |

Two things fall out of this table and both are load-bearing.

Above 4 kHz there is essentially nothing — at most 2.5%, usually under 0.5%.
Every asset is therefore built at 24 kHz, which is the native rate of five of
the six sources anyway, and the score's one always-audible layer is placed up
there where nothing can mask it.

Between 400 and 1200 Hz the F-16 takeoff holds 58% of its power and the
overhead pass 44%. That band belongs to the aeroplanes and the score does not
compete for it.

### Which pitches the engines actually sound

Prominence peaks, in semitones relative to A=440 equal temperament:

| Source and moment | Prominent partials |
|---|---|
| F-16, quiet section | **55.2 Hz (A₁ +0.06)**, **110.4 Hz (A₂ +0.06)**, 356.6 Hz (F₄ +0.36) |
| Overhead pass, closest | **109.0 Hz (A₂ −0.16)**, 207.3, 224.8, 239.6, 355.3 Hz (F₄ +0.30) |
| Overhead pass, mid | 153.4, 189.8, **331.1 Hz (E₄ +0.08)** |
| Fly-by, closest | **177.6 Hz (F₃ +0.30)**, 279.9 Hz |
| Fly-by, mid | **162.8 Hz (E₃ −0.21)**, 333.8 Hz (E₄ +0.22) |
| Heavy takeoff, peak | 71.3, 199.2, 314.9, 685.0 Hz |
| Spool-down | 317.6, 806.1, 1461.6 Hz — the turbine whine, and the 36% above 1.2 kHz |

The recurring pitch classes, in order of how often and how strongly they
appear, are **A**, then **F**, then **E**.

Tonic, flattened sixth, fifth. That is A Aeolian, and the F-16's clean octave
pair at 55.2 / 110.4 Hz lands within six hundredths of a semitone of concert
A₁ and A₂ — near enough that nothing needs retuning.

---

## 2. What the survey decided

**Key: A minor (Aeolian), at A=440.** Not a stylistic preference. Written in
any other key, the drone beats against the engines; written in A, the two fuse.

**Drone at A₁ (55 Hz) and A₂ (110 Hz)** — deliberately the same two pitches the
F-16 recording puts its own tonal energy at. At cruise the ear cannot separate
the aeroplane from the orchestra, which is the point of the layer.

**Tempo: 80 BPM, 4/4.** A bar is therefore exactly 3.000 seconds, which is the
loop length of every recorded engine bed. A bed loop whose period is unrelated
to the music drifts against it until the ear finds the seam; locked to the bar,
the seam always lands on a downbeat and reads as rhythm.

**Register allocation:**

| Band | Occupant |
|---|---|
| 40–120 Hz | Score drone, and the afterburner bed (half its energy is here) |
| 120–400 Hz | Contested. Pad's lowest voice only |
| 400–1200 Hz | **The aeroplanes.** No score layer is written here |
| 440–880 Hz | The theme — ducked hard whenever the burner is lit |
| 1.2–2.6 kHz | Shimmer. At most 13% of any recording, so it is never masked |
| 4 kHz+ | Empty in every source |

---

## 3. The assets

Built by `scripts/audio/build-audio-assets.mjs`, which is the only place any of
these cuts are decided. Every loop point is found by searching the source for
its least dynamic window rather than by a hardcoded timestamp, so the recipes
survive a source being replaced with a different take.

```bash
node scripts/audio/build-audio-assets.mjs
```

### Loops — mono, 24 kHz, uncompressed WAV

| Asset | Length | From | Level | Loop steadiness |
|---|---|---|---|---|
| `engine-idle` | 3 s (1 bar) | F-16, 28.9 s — the jet well after it has receded | −21 dBFS | ±1.35 dB |
| `engine-military` | 3 s (1 bar) | Heavy takeoff, 8.2 s — the full-power plateau | −18 dBFS | ±1.28 dB |
| `engine-afterburner` | 3 s (1 bar) | Afterburner, 2.1 s — after the ignition transient | −15 dBFS | ±0.64 dB |
| `airfield-ambience` | 6 s (2 bars) | Overhead pass, 15.8 s | −27 dBFS | ±0.97 dB |

They are WAV, not MP3, because MP3 and AAC both pad a stream with encoder
delay and `decodeAudioData` offers no way to recover the exact boundaries — so
a compressed loop never joins back to itself. The engine bed is the one thing
the player hears continuously for an entire flight, and a tick once per cycle
is the defect that makes a soundtrack sound cheap. Four loops cost about
700 KB uncompressed and that is the right trade.

The three engine beds are mastered on an even 3 dB ladder — −21, −18, −15 —
so most of the loudness change across the throttle has already happened before
any gain curve is applied.

### One-shots — stereo, 24 kHz, MP3 112 kbps

| Asset | Length | From | Fired when |
|---|---|---|---|
| `takeoff-roll` | 14 s | Heavy takeoff, 1.5–15.5 s | The `takeoff` cue arrives while the wheels are down |
| `burner-light` | 1.6 s | Afterburner, ignition transient | Afterburner crosses 0.15 |
| `flyby-near` | 10 s | F-16's second pass | The Zen opener's low pass |
| `flyby-far` | 12.5 s | Fly-by, the Doppler arc | Reserved for distant passes |
| `pass-overhead` | 6.2 s | Overhead pass, 8.8–15 s | Traffic within 900 m doing over 80 m/s |
| `spool-down` | 9.4 s | Powering-down, whole file | Leaving a flight for the menu |

`spool-down`'s source never actually stops — it holds the same whine for nine
seconds and then the file ends. The three-second fade that makes it a shutdown
is added at build time rather than at runtime, so the asset means what its name
says.

---

## 4. The score

Composition and cue logic live in `src/audio/Score.ts`, which contains no Web
Audio at all; `src/audio/ScorePlayer.ts` renders it. The split is what makes
the music testable — the interesting failures in an adaptive score are
behavioural, and `tests/unit/score.test.ts` can watch all of them.

### Harmony

Eight bars, twenty-four seconds: **Am — F — C — G** (i, ♭VI, ♭III, ♭VII), two
bars each, voiced close around G₃–F₄ so no line moves more than a whole tone
between chords. Every chord tolerates the tonic A held underneath — root of Am,
third of F, sixth of C, ninth of G — which is what lets the drone be a true
pedal point and never move.

### The theme

Thirty-two beats. It climbs the tonic triad to A₅ in the second bar (the
rotation), falls stepwise through the ♭VI, climbs to A₅ again over the ♭III,
and comes down through the ♭VII to land on A₄ — the ninth of G rather than a
resolution, which turns the phrase back into the Am downbeat instead of ending
on it. Range A₄–A₅, 440–880 Hz, inside the pocket the survey identified.

### Layers

| Layer | Voice | Register |
|---|---|---|
| `drone` | Sine + detuned saw on A₁ and A₂. Dry, no reverb — it is standing in for an engine two metres behind the pilot's head | 55–110 Hz |
| `pad` | Three triangles, low-passed at 900 Hz, gliding between chord tones at bar lines | 196–349 Hz |
| `pulse` | Eight plucked eighths per bar, root on the strong beats and fifth on the weak | 330–660 Hz |
| `lead` | The theme. Two detuned triangles with vibrato that only reaches depth after a third of a second | 440–880 Hz |
| `shimmer` | Two sines with slow independent tremolo, deliberately not locked to the tempo | 1.5–2.6 kHz |

### Cues

| Cue | drone | pad | pulse | lead | shimmer |
|---|---|---|---|---|---|
| `menu` | 0.55 | 0.78 | 0.12 | **1.00** | 0.38 |
| `preflight` | 0.62 | 0.34 | — | 0.14 | 0.10 |
| `takeoff` | 0.88 | 0.52 | 0.78 | 0.38 | 0.14 |
| `climb` | 0.74 | 0.70 | 0.56 | 0.66 | 0.55 |
| `cruise` | 0.52 | 0.58 | 0.22 | 0.28 | **0.82** |
| `supersonic` | **1.00** | 0.30 | **1.00** | — | 0.28 |
| `approach` | 0.58 | 0.66 | 0.34 | 0.24 | 0.46 |
| `landing` | 0.44 | 0.80 | 0.08 | **0.88** | 0.32 |
| `jeopardy` | 0.95 | 0.18 | — | — | — |
| `aftermath` | 0.28 | 0.22 | — | — | 0.08 |

Read the `lead` column and the shape of the whole score is visible. The theme
is stated in full on the menu, withheld for the entire departure, allowed back
as the aircraft settles into the climb, and returned complete only on the
rollout after a landing. It is the reward, so it is spent sparingly — and it is
removed outright at full burner and in trouble, where a melody is the wrong
thing to be listening to.

### How cues change

Cue selection is priority-ordered and stateless. Ground handling is decided by
speed and throttle rather than by remembered history: below 12 m/s the
aeroplane is parked or taxiing; above it, rolling with the throttle up is a
departure and rolling with it closed is an arrival. That reads correctly
without a state machine that can get out of step with the aircraft.

Ordinary changes wait for a two-bar minimum dwell and then quantise to the next
bar line, crossfading over two bars. Four cues bypass both — `menu`,
`aftermath`, `jeopardy` and `supersonic` — because music from the previous
situation is actively wrong in all of them.

A transition is only handed to the player when it *commits*, never when it is
pencilled in. An aeroplane hunting either side of a threshold schedules and
cancels the same transition repeatedly; if each scheduling started a crossfade,
cancelling would leave a ramp running toward a mix the score had decided
against.

### Ducking

The afterburner ducks the melodic layers continuously rather than triggering a
cue: lead ×0.2 at full burner, pad ×0.55, pulse ×0.8, shimmer ×0.7, drone
untouched. That ordering follows the burner's own spectrum — half below 120 Hz,
thinning above 1.2 kHz — so the layers it actually masks are the ones removed.

---

## 5. The mix

`src/game/AudioManager.ts` owns one master and four buses. The player's volume
setting is applied at the master and nowhere else.

```
master ── music  ×0.5  ── ScorePlayer
       ── engine ×0.8  ── EngineVoice ── beds ─ formant ─┐
       │                              ── spool tone ─────┤
       │                              ── canopy wind ────┘
       ── sfx    ×0.9  ── one-shots, airfield bed, sonic boom, explosion
       └─ alert  ×1.0  ── GPWS, stall
```

The alert bus is trimmed highest and ducks nothing. A GPWS warning that can be
drowned out by an afterburner is not a warning.

### The engine

Three recorded beds crossfaded from the throttle, plus the synthesised spool
tone that used to be the whole engine and is now a supporting voice at a sixth
of the beds' level.

Idle and military are an **equal-power** crossfade — uncorrelated noise sums in
power, and a linear fade between them dips 3 dB at half throttle, which is
audible as the engine losing its nerve. The afterburner bed is **added** rather
than crossfaded in, because that is what an afterburner is: fuel burning in the
exhaust of an engine still running at military power underneath.

The beds never change `playbackRate`. That would be the obvious way to make a
sampled engine follow the throttle, and it would unlock every bed from the bar.
Continuous pitch movement comes from the spool tone and from a peaking filter
swept 320 → 1150 Hz with power, neither of which has a loop point to protect.

Assets are fetched asynchronously and are never awaited. Until they arrive the
engine is the oscillator model alone; beds join it on the next bar line, so a
slow network costs texture rather than silence, and an offline load leaves the
game sounding exactly as it did before any of this existed.

---

## 6. Rebuilding

```bash
node scripts/audio/build-audio-assets.mjs
```

Then check the guards:

```bash
npx vitest run tests/unit/score.test.ts tests/unit/engineVoice.test.ts
```

`tests/unit/engineVoice.test.ts` compares the built `manifest.json` against the
typed catalogue in `src/audio/AudioAssets.ts` — ids, kinds, mastered levels,
channel counts and the bar-locked loop lengths — so a recipe that drifts from
what the runtime expects fails a test rather than a flight. If the tempo in
`Score.ts` ever changes, the loop lengths in the build script must change with
it, and that test is what will say so.

---

## 7. Sources

The six recordings are third-party material and are credited in
`THIRD_PARTY_NOTICES.md`. Their filenames follow the download convention of a
well-known stock-audio library; **the licence has been recorded on that basis
and should be confirmed against the original download pages before release.**
