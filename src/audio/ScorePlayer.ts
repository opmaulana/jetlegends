/**
 * Renders `Score.ts` through Web Audio.
 *
 * The score is synthesised rather than streamed. That is not a compromise —
 * it is what makes it adaptive. A five-layer mix that has to move continuously
 * with the throttle, duck under an afterburner and re-cue on a bar line cannot
 * be done by crossfading rendered stems without shipping five parallel audio
 * streams and keeping them sample-locked; synthesised, each layer costs a
 * handful of nodes and can be gained, retuned and re-voiced per frame. The
 * whole score is about six hundred bytes of note data.
 *
 * ## Scheduling
 *
 * Note events are scheduled a bar ahead from the game's own update loop rather
 * than from a timer of their own. `setTimeout` and `setInterval` are throttled
 * in background tabs and jitter by tens of milliseconds under load, which is
 * catastrophic for rhythm; the audio clock is not, so every event is placed at
 * an absolute `AudioContext` time computed from the phrase origin and the
 * update loop only has to arrive *sometime* within the lookahead. If a frame
 * takes 200 ms the music does not flam.
 */
import {
  BEATS_PER_BAR,
  DRONE_MIDI,
  LAYER_MIX,
  PHRASE_BARS,
  PULSE_PATTERN,
  SCORE_LAYERS,
  SECONDS_PER_BAR,
  SECONDS_PER_BEAT,
  THEME,
  chordAtBar,
  duckForAfterburner,
  midiToHz,
  type Chord,
  type LayerMix,
  type ScoreCue,
  type ScoreLayer
} from "./Score";

/** How far ahead events are placed. One bar plus a margin. */
const LOOKAHEAD_SECONDS = SECONDS_PER_BAR + 0.25;

/** Below this a layer is treated as off and its voices are not scheduled at all. */
const AUDIBLE_THRESHOLD = 0.012;

/**
 * Fixed trim on the score bus, so `setMasterGain(1)` means reference level
 * rather than "however loud five layers happen to sum to".
 *
 * Measured, not guessed: every cue was rendered offline through this player
 * and the loudest — `climb`, with the pad, pulse, lead and shimmer all well up
 * — peaked at +3.4 dBFS with the master at unity. Five simultaneous layers add
 * up, and each voice's level was chosen against the others rather than against
 * the ceiling. This puts the worst case near −6 dBFS, which leaves the bus trim
 * in `AudioManager` free to be a mix decision instead of clipping protection.
 */
const SCORE_HEADROOM = 0.34;

export class ScorePlayer {
  private readonly master: GainNode;
  private readonly reverb: ConvolverNode;
  private readonly reverbSend: GainNode;
  private readonly layers = new Map<ScoreLayer, GainNode>();
  private readonly droneVoices: OscillatorNode[] = [];
  private readonly padVoices: OscillatorNode[] = [];
  private readonly shimmerVoices: OscillatorNode[] = [];

  /** Context time of bar 0, beat 0. Every event position derives from this. */
  private readonly origin: number;
  private nextBar = 0;
  private mix: LayerMix = { ...LAYER_MIX.menu };
  private targets: LayerMix = { ...LAYER_MIX.menu };
  private disposed = false;

  constructor(
    private readonly context: AudioContext,
    destination: AudioNode,
    origin: number
  ) {
    this.origin = origin;

    this.master = context.createGain();
    this.master.gain.value = 0;
    this.master.connect(destination);

    this.reverb = context.createConvolver();
    this.reverb.buffer = hallImpulse(context);
    this.reverbSend = context.createGain();
    this.reverbSend.gain.value = 0.34;
    this.reverbSend.connect(this.reverb);
    this.reverb.connect(this.master);

    for (const layer of SCORE_LAYERS) {
      const gain = context.createGain();
      gain.gain.value = 0;
      gain.connect(this.master);
      // The drone is dry. It is standing in for an engine, and an engine two
      // metres behind the pilot's head has no tail on it; reverb would move it
      // out of the aeroplane and into a concert hall, which is exactly the
      // fusion this layer exists to achieve, undone.
      if (layer !== "drone") gain.connect(this.reverbSend);
      this.layers.set(layer, gain);
    }

    this.buildDrone(origin);
    this.buildPad(origin);
    this.buildShimmer(origin);
    this.nextBar = Math.max(0, Math.floor((context.currentTime - origin) / SECONDS_PER_BAR));
  }

  /**
   * The tonic pedal: A₁ and A₂, each as a sine plus a detuned saw.
   *
   * The sine carries the fundamental — 55 Hz, where the F-16 recording puts
   * its own octave — and the saw, low-passed to 180 Hz and eight cents sharp,
   * supplies the slow beating that keeps a held bass note from sounding like a
   * test tone. It never changes pitch for the whole flight.
   */
  private buildDrone(startTime: number): void {
    const target = this.layers.get("drone");
    if (!target) return;
    for (const midi of DRONE_MIDI) {
      const frequency = midiToHz(midi);

      const sine = this.context.createOscillator();
      sine.type = "sine";
      sine.frequency.value = frequency;
      const sineGain = this.context.createGain();
      sineGain.gain.value = 0.5;
      sine.connect(sineGain);
      sineGain.connect(target);
      sine.start(startTime);
      this.droneVoices.push(sine);

      const saw = this.context.createOscillator();
      saw.type = "sawtooth";
      saw.frequency.value = frequency;
      saw.detune.value = 8;
      const sawFilter = this.context.createBiquadFilter();
      sawFilter.type = "lowpass";
      sawFilter.frequency.value = 180;
      const sawGain = this.context.createGain();
      sawGain.gain.value = 0.16;
      saw.connect(sawFilter);
      sawFilter.connect(sawGain);
      sawGain.connect(target);
      saw.start(startTime);
      this.droneVoices.push(saw);
    }
  }

  /** Three sustained voices that glide between chord tones at each bar line. */
  private buildPad(startTime: number): void {
    const target = this.layers.get("pad");
    if (!target) return;
    const chord = chordAtBar(0);
    for (let voice = 0; voice < chord.pad.length; voice += 1) {
      const osc = this.context.createOscillator();
      osc.type = "triangle";
      osc.frequency.value = midiToHz(chord.pad[voice]);
      // A few cents apart so three triangles read as an ensemble rather than
      // as one instrument playing a chord.
      osc.detune.value = (voice - 1) * 5;
      const filter = this.context.createBiquadFilter();
      filter.type = "lowpass";
      // Kept under the band the F-16 recording owns. The pad's job is warmth
      // beneath the aeroplanes, and everything it would put above 900 Hz would
      // be masked during exactly the moments it matters most.
      filter.frequency.value = 900;
      filter.Q.value = 0.6;
      const gain = this.context.createGain();
      gain.gain.value = 0.22;
      osc.connect(filter);
      filter.connect(gain);
      gain.connect(target);
      osc.start(startTime);
      this.padVoices.push(osc);
    }
  }

  /** Two high sines with slow independent tremolo. The only layer nothing masks. */
  private buildShimmer(startTime: number): void {
    const target = this.layers.get("shimmer");
    if (!target) return;
    const chord = chordAtBar(0);
    for (let voice = 0; voice < 2; voice += 1) {
      const osc = this.context.createOscillator();
      osc.type = "sine";
      osc.frequency.value = midiToHz(chord.shimmer[voice]);
      const gain = this.context.createGain();
      gain.gain.value = 0.09;

      const lfo = this.context.createOscillator();
      lfo.type = "sine";
      // Deliberately not a common divisor of the tempo: a tremolo locked to
      // the bar turns into a rhythm, and this layer is meant to be weather.
      lfo.frequency.value = 0.11 + voice * 0.07;
      const lfoGain = this.context.createGain();
      lfoGain.gain.value = 0.05;
      lfo.connect(lfoGain);
      lfoGain.connect(gain.gain);
      lfo.start(startTime);

      osc.connect(gain);
      gain.connect(target);
      osc.start(startTime);
      this.shimmerVoices.push(osc, lfo);
    }
  }

  /**
   * Fade the whole score in or out. `1` is reference level, not full scale —
   * see `SCORE_HEADROOM`.
   */
  setMasterGain(gain: number, timeConstant = 0.25): void {
    if (this.disposed) return;
    this.master.gain.setTargetAtTime(
      Math.max(0, gain) * SCORE_HEADROOM,
      this.context.currentTime,
      timeConstant
    );
  }

  /**
   * Move to a cue's mix over `fadeSeconds`, starting at `startTime`.
   *
   * Uses a linear ramp from a pinned current value rather than
   * `setTargetAtTime`: an exponential approach never actually arrives, so a
   * two-bar transition would still be creeping towards its target when the
   * next one was scheduled, and successive cues would compound into a mix that
   * matches none of them.
   */
  applyCue(cue: ScoreCue, afterburner: number, startTime: number, fadeSeconds: number): void {
    if (this.disposed) return;
    this.targets = duckForAfterburner(LAYER_MIX[cue], afterburner);
    this.rampToTargets(startTime, fadeSeconds);
  }

  /** Re-apply the current cue's mix with a new afterburner duck. Cheap; called per frame. */
  setAfterburnerDuck(cue: ScoreCue, afterburner: number): void {
    if (this.disposed) return;
    this.targets = duckForAfterburner(LAYER_MIX[cue], afterburner);
    this.rampToTargets(this.context.currentTime, 0.12);
  }

  private rampToTargets(startTime: number, fadeSeconds: number): void {
    const when = Math.max(startTime, this.context.currentTime);
    for (const layer of SCORE_LAYERS) {
      const node = this.layers.get(layer);
      if (!node) continue;
      const value = this.targets[layer];
      node.gain.cancelScheduledValues(when);
      node.gain.setValueAtTime(node.gain.value, when);
      node.gain.linearRampToValueAtTime(value, when + Math.max(0.02, fadeSeconds));
      this.mix[layer] = value;
    }
  }

  /**
   * Place every event that starts inside the lookahead window.
   *
   * Called from the flight update. Catches up bar by bar, but refuses to
   * schedule more than a few bars in one call: after a tab has been
   * backgrounded the clock can be minutes ahead, and dutifully scheduling
   * every intervening note would place thousands of nodes at times already in
   * the past. Skipping to the present loses nothing — the phrase is a loop.
   */
  schedule(now: number): void {
    if (this.disposed) return;
    const horizon = now + LOOKAHEAD_SECONDS;
    const currentBar = Math.floor((now - this.origin) / SECONDS_PER_BAR);
    if (this.nextBar < currentBar - 1) this.nextBar = currentBar;

    let guard = 0;
    while (this.barTime(this.nextBar) < horizon && guard < 8) {
      this.scheduleBar(this.nextBar);
      this.nextBar += 1;
      guard += 1;
    }
  }

  private barTime(bar: number): number {
    return this.origin + bar * SECONDS_PER_BAR;
  }

  private scheduleBar(bar: number): void {
    const barStart = this.barTime(bar);
    const chord = chordAtBar(bar);
    this.retunePad(chord, barStart);
    this.retuneShimmer(chord, barStart);

    if (this.audible("pulse")) this.schedulePulse(chord, barStart);
    if (this.audible("lead")) this.scheduleTheme(bar, barStart);
  }

  private audible(layer: ScoreLayer): boolean {
    return this.targets[layer] > AUDIBLE_THRESHOLD || this.mix[layer] > AUDIBLE_THRESHOLD;
  }

  private retunePad(chord: Chord, at: number): void {
    for (let voice = 0; voice < this.padVoices.length; voice += 1) {
      const frequency = midiToHz(chord.pad[voice % chord.pad.length]);
      const param = this.padVoices[voice].frequency;
      param.cancelScheduledValues(at);
      param.setValueAtTime(param.value, at);
      // A short glide rather than a jump: three sustained voices switching
      // pitch instantaneously click, and the slide is the chord change
      // *arriving* rather than merely having happened.
      param.linearRampToValueAtTime(frequency, at + 0.14);
    }
  }

  private retuneShimmer(chord: Chord, at: number): void {
    for (let voice = 0; voice < 2; voice += 1) {
      const osc = this.shimmerVoices[voice * 2];
      if (!osc) continue;
      const param = osc.frequency;
      param.cancelScheduledValues(at);
      param.setValueAtTime(param.value, at);
      param.linearRampToValueAtTime(midiToHz(chord.shimmer[voice]), at + 0.6);
    }
  }

  private schedulePulse(chord: Chord, barStart: number): void {
    const target = this.layers.get("pulse");
    if (!target) return;
    for (let step = 0; step < PULSE_PATTERN.length; step += 1) {
      const { velocity, degree } = PULSE_PATTERN[step];
      const midi = degree === 0 ? chord.pulseRoot : chord.pulseFifth;
      this.pluck(midiToHz(midi), barStart + step * (SECONDS_PER_BEAT / 2), velocity, target);
    }
  }

  private scheduleTheme(bar: number, barStart: number): void {
    const target = this.layers.get("lead");
    if (!target) return;
    const phraseBar = ((bar % PHRASE_BARS) + PHRASE_BARS) % PHRASE_BARS;
    const from = phraseBar * BEATS_PER_BAR;
    const to = from + BEATS_PER_BAR;
    for (const note of THEME) {
      if (note.beat < from || note.beat >= to) continue;
      this.leadNote(
        midiToHz(note.midi),
        barStart + (note.beat - from) * SECONDS_PER_BEAT,
        note.beats * SECONDS_PER_BEAT,
        target
      );
    }
  }

  /**
   * A short plucked note: filtered saw with a fast decay on both amplitude and
   * cutoff, so it opens bright and closes dark the way a struck string does.
   */
  private pluck(frequency: number, at: number, velocity: number, target: AudioNode): void {
    const osc = this.context.createOscillator();
    osc.type = "sawtooth";
    osc.frequency.value = frequency;

    const filter = this.context.createBiquadFilter();
    filter.type = "lowpass";
    filter.Q.value = 3;
    filter.frequency.setValueAtTime(Math.min(6000, frequency * 7), at);
    filter.frequency.exponentialRampToValueAtTime(Math.max(180, frequency * 1.2), at + 0.22);

    const gain = this.context.createGain();
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(0.24 * velocity, at + 0.006);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.34);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(target);
    osc.start(at);
    osc.stop(at + 0.36);
  }

  /**
   * A theme note: two triangles a few cents apart, with a slow vibrato that
   * only reaches full depth after a third of a second.
   *
   * The delayed vibrato is the difference between a synthesiser and something
   * played: no wind or string player puts vibrato on the attack, and its
   * absence there is most of what makes a held note sound intended rather than
   * generated.
   */
  private leadNote(frequency: number, at: number, duration: number, target: AudioNode): void {
    const gain = this.context.createGain();
    const attack = 0.06;
    const release = Math.min(0.4, duration * 0.5);
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(0.2, at + attack);
    gain.gain.setValueAtTime(0.2, at + Math.max(attack, duration - release));
    gain.gain.exponentialRampToValueAtTime(0.0001, at + duration);
    gain.connect(target);

    const vibrato = this.context.createOscillator();
    vibrato.frequency.value = 5.2;
    const vibratoDepth = this.context.createGain();
    vibratoDepth.gain.setValueAtTime(0, at);
    vibratoDepth.gain.linearRampToValueAtTime(4.5, at + Math.min(0.45, duration * 0.6));
    vibrato.connect(vibratoDepth);
    vibrato.start(at);
    vibrato.stop(at + duration + 0.05);

    for (const detune of [-6, 6]) {
      const osc = this.context.createOscillator();
      osc.type = "triangle";
      osc.frequency.value = frequency;
      osc.detune.value = detune;
      vibratoDepth.connect(osc.detune);
      osc.connect(gain);
      osc.start(at);
      osc.stop(at + duration + 0.05);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const voice of [...this.droneVoices, ...this.padVoices, ...this.shimmerVoices]) {
      try {
        voice.stop();
      } catch {
        // Already stopped by a context teardown racing this call. Harmless.
      }
    }
    this.master.disconnect();
  }
}

/**
 * A synthesised hall: two and a bit seconds of exponentially decaying noise,
 * decorrelated between the channels and darkening as it falls.
 *
 * Shipping a recorded impulse response would cost a few hundred kilobytes for
 * an effect that is entirely background, and the darkening is the part that
 * matters anyway — a flat noise decay sounds like a spring reverb, and this
 * score wants distance rather than a metal plate.
 */
function hallImpulse(context: BaseAudioContext): AudioBuffer {
  const seconds = 2.2;
  const frames = Math.ceil(context.sampleRate * seconds);
  const buffer = context.createBuffer(2, frames, context.sampleRate);
  for (let channel = 0; channel < 2; channel += 1) {
    const data = buffer.getChannelData(channel);
    let lowpassed = 0;
    for (let i = 0; i < frames; i += 1) {
      const t = i / frames;
      const decay = (1 - t) ** 2.6;
      // A one-pole low-pass whose coefficient tightens as the tail decays, so
      // the late reflections are duller than the early ones.
      const alpha = 0.5 - 0.34 * t;
      lowpassed += alpha * ((Math.random() * 2 - 1) - lowpassed);
      data[i] = lowpassed * decay;
    }
  }
  return buffer;
}
