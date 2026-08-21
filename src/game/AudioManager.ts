/**
 * The mixer, and the only thing the game talks to about sound.
 *
 * What sits underneath it: the recorded engine beds and the airfield
 * (`EngineVoice`, `src/audio/`), the adaptive score (`ScorePlayer`), and the
 * synthesised alerts and impacts that were always here. Those all predate this
 * class knowing anything about the flight; the reason it now does is that
 * *every* audible decision in the game is a mix decision between them, and
 * spreading that across three callers produced a soundtrack where the stall
 * warning, the afterburner and the theme all argued at once.
 *
 * ## Buses
 *
 * Everything lands on one of four buses under a single master, and the master
 * is the only place the player's volume setting is applied. Bus trims are
 * fixed ratios chosen once, so "the music is too loud relative to the engine"
 * is one number here rather than a search through every call site that
 * happened to multiply by `settings.volume`.
 *
 * The alert bus is trimmed *up* and ducks nothing, on purpose. A GPWS warning
 * that can be drowned out by an afterburner is not a warning.
 */
import type { GameSettings } from "./store";
import {
  AUDIO_BASE_PATH,
  loadAudioAssets,
  type AudioAssetId,
  type AudioAssetTable
} from "../audio/AudioAssets";
import { EngineVoice, type EngineDemand } from "../audio/EngineVoice";
import { ScorePlayer } from "../audio/ScorePlayer";
import {
  SECONDS_PER_BAR,
  ScoreDirector,
  type FlightAudioState,
  type ScoreCue
} from "../audio/Score";

type SoundName = "engine" | "gun" | "missile" | "explosion" | "success" | "warning" | "ui";

/** Fixed ratios between the buses. The player's slider scales all of them together. */
const BUS_TRIM = {
  music: 0.5,
  engine: 0.8,
  sfx: 0.9,
  alert: 1
} as const;

/** Metres. A remote aircraft closer than this, moving quickly, gets a pass. */
const TRAFFIC_PASS_RADIUS_METERS = 900;
/** Seconds between traffic passes, so a busy circuit does not become a queue of them. */
const TRAFFIC_PASS_COOLDOWN_SECONDS = 9;

export class AudioManager {
  private context: AudioContext | null = null;
  private master: GainNode | null = null;
  private buses: Record<keyof typeof BUS_TRIM, GainNode> | null = null;

  private engine: EngineVoice | null = null;
  private score: ScorePlayer | null = null;
  private readonly director = new ScoreDirector();
  private cue: ScoreCue = "menu";

  private buffers: AudioAssetTable = {};
  private assetsRequested = false;
  /** Context time of bar 0. Shared by the score and the engine beds. */
  private clockOrigin = 0;

  private ambienceGain: GainNode | null = null;
  private ambienceSource: AudioBufferSourceNode | null = null;

  private burnerLatched = false;
  private hasFlown = false;
  private trafficPassAt = -Infinity;

  // GPWS warning nodes
  private gpwsOsc: OscillatorNode | null = null;
  private gpwsGain: GainNode | null = null;
  private gpwsLfo: OscillatorNode | null = null;
  private gpwsLfoGain: GainNode | null = null;

  // Stall warning nodes
  private stallOsc: OscillatorNode | null = null;
  private stallGain: GainNode | null = null;
  private stallLfo: OscillatorNode | null = null;
  private stallLfoGain: GainNode | null = null;
  private stallFilter: BiquadFilterNode | null = null;

  private sonicBoomBuffer: AudioBuffer | null = null;
  private explosionBuffer: AudioBuffer | null = null;

  private settings: GameSettings;

  constructor(settings: GameSettings) {
    this.settings = settings;
  }

  updateSettings(settings: GameSettings): void {
    this.settings = settings;
    this.applyMasterGain();
    if (settings.muted) this.clearAlerts();
  }

  private applyMasterGain(): void {
    if (!this.master || !this.context) return;
    const target = this.settings.muted ? 0 : this.settings.volume;
    this.master.gain.setTargetAtTime(target, this.context.currentTime, 0.08);
  }

  // ── Flight ──────────────────────────────────────────────────────────────

  /**
   * One call per flight update: engine, score and cued one-shots.
   *
   * Everything downstream reads the same snapshot, which is what stops the
   * engine and the music disagreeing about whether the aircraft is on the
   * ground — a class of bug that is inaudible in isolation and unmistakable
   * once the theme returns while the wheels are still off the runway.
   */
  updateFlight(state: FlightAudioState): void {
    if (this.settings.muted) return;
    const context = this.ensureContext();
    const now = context.currentTime;

    this.engine?.update({
      throttle: state.throttle,
      afterburner: state.afterburner,
      speed: state.speed
    });

    const transition = this.director.update(state, now);
    if (transition) {
      this.cue = transition.cue;
      this.score?.applyCue(
        transition.cue,
        state.afterburner,
        transition.startTime,
        transition.fadeSeconds
      );
      this.onCueEntered(transition.cue, state);
    } else {
      this.score?.setAfterburnerDuck(this.cue, state.afterburner);
    }
    this.score?.schedule(now);

    this.updateAmbience(state);
    this.updateBurnerLight(state);
    if (state.inFlight && !state.landed) this.hasFlown = true;
  }

  /**
   * Keep the score running on the launch screen.
   *
   * The menu is the one place the theme is stated in full, and note events are
   * scheduled a bar ahead from whichever update loop is running — so the menu
   * has to pump the score exactly as the flight does. Without this the
   * sustained layers hold and nothing is ever placed over them.
   */
  updateMenu(): void {
    if (this.settings.muted) return;
    const context = this.ensureContext();
    this.score?.schedule(context.currentTime);
    if (this.ambienceGain) {
      this.ambienceGain.gain.setTargetAtTime(0.3, context.currentTime, 0.8);
    }
  }

  /** Leaving the flight for the launch screen. Cues the shutdown and the menu music. */
  enterMenu(): void {
    if (this.settings.muted) return;
    const context = this.ensureContext();
    if (this.hasFlown) this.playAsset("spool-down", 0.9);
    this.hasFlown = false;
    this.burnerLatched = false;
    this.engine?.silence();
    const transition = this.director.force("menu", context.currentTime);
    this.cue = "menu";
    this.score?.applyCue("menu", 0, transition.startTime, 1.2);
  }

  /**
   * A one-shot tied to a cue arriving, rather than to a threshold being
   * crossed.
   *
   * Hanging these off the score's own transitions means they inherit its dwell
   * and hysteresis for free: the takeoff roll cannot fire twice because the
   * airspeed wobbled across three metres per second, because the cue behind it
   * cannot change that fast either.
   */
  private onCueEntered(cue: ScoreCue, state: FlightAudioState): void {
    if (cue === "takeoff" && state.landed) this.playAsset("takeoff-roll", 0.7);
    if (cue === "aftermath") this.play("explosion");
  }

  /** The burner's ignition crack, once per light-up. */
  private updateBurnerLight(state: FlightAudioState): void {
    if (!this.burnerLatched && state.afterburner > 0.15) {
      this.burnerLatched = true;
      this.playAsset("burner-light", 0.85);
    } else if (this.burnerLatched && state.afterburner < 0.05) {
      this.burnerLatched = false;
    }
  }

  /**
   * The airfield bed, audible near the ground and gone by circuit height.
   *
   * Several aircraft at once, which is right on a ramp and absurd at altitude,
   * so it is faded out over the first three hundred metres rather than left
   * running quietly all flight.
   */
  private updateAmbience(state: FlightAudioState): void {
    if (!this.ambienceGain || !this.context) return;
    const proximity = Math.max(0, 1 - state.radarAltitude / 300);
    const target = state.inFlight ? proximity * 0.85 : 0.35;
    this.ambienceGain.gain.setTargetAtTime(target, this.context.currentTime, 0.6);
  }

  /**
   * A remote aircraft has come close. Play a pass if it earns one.
   *
   * Called from the traffic update for each nearby aircraft, so it is on a hot
   * path and does nothing at all in the common case. Slow aircraft are ignored
   * because the recording is a fighter going past at speed and putting it on a
   * taxiing regional jet is worse than silence.
   */
  notifyTrafficProximity(distanceMeters: number, groundSpeedMps: number): void {
    if (this.settings.muted || !this.context) return;
    if (distanceMeters > TRAFFIC_PASS_RADIUS_METERS || groundSpeedMps < 80) return;
    const now = this.context.currentTime;
    if (now - this.trafficPassAt < TRAFFIC_PASS_COOLDOWN_SECONDS) return;
    this.trafficPassAt = now;
    const gain = 0.35 + 0.55 * (1 - distanceMeters / TRAFFIC_PASS_RADIUS_METERS);
    this.playAsset("pass-overhead", gain);
  }

  /** The Zen opener: a low, fast pass through the departure city. */
  playFlyby(near: boolean): void {
    this.playAsset(near ? "flyby-near" : "flyby-far", near ? 0.9 : 0.7);
  }

  /** Fire a built one-shot. Silently does nothing when the asset never loaded. */
  playAsset(id: AudioAssetId, gain = 1): void {
    if (this.settings.muted) return;
    const buffer = this.buffers[id];
    if (!buffer || !this.buses) return;
    const context = this.ensureContext();
    const node = context.createGain();
    node.gain.value = gain;
    node.connect(this.buses.sfx);
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(node);
    source.start();
    source.onended = () => node.disconnect();
  }

  // ── Alerts ──────────────────────────────────────────────────────────────

  setAlerts(gpwsActive: boolean, stallActive: boolean): void {
    if (this.settings.muted) {
      this.clearAlerts();
      return;
    }
    const context = this.ensureContext();
    const bus = this.buses?.alert ?? context.destination;

    if (gpwsActive) {
      if (!this.gpwsOsc) {
        this.gpwsOsc = context.createOscillator();
        this.gpwsGain = context.createGain();
        this.gpwsOsc.type = "square";
        this.gpwsOsc.frequency.setValueAtTime(720, context.currentTime);
        this.gpwsOsc.connect(this.gpwsGain);
        this.gpwsGain.connect(bus);

        // A square LFO on the master gain is the beeping: three per second,
        // which is the cadence a real GPWS uses and which no musical layer in
        // the score shares, so it never reads as part of the rhythm.
        this.gpwsLfo = context.createOscillator();
        this.gpwsLfo.type = "square";
        this.gpwsLfo.frequency.value = 3;
        this.gpwsLfoGain = context.createGain();
        this.gpwsLfoGain.gain.value = 0.16;
        this.gpwsLfo.connect(this.gpwsLfoGain);
        this.gpwsLfoGain.connect(this.gpwsGain.gain);
        this.gpwsGain.gain.setValueAtTime(0.16, context.currentTime);

        this.gpwsOsc.start();
        this.gpwsLfo.start();
      }
    } else if (this.gpwsOsc) {
      this.gpwsOsc.stop();
      this.gpwsLfo?.stop();
      this.gpwsOsc = null;
      this.gpwsLfo = null;
      this.gpwsGain = null;
      this.gpwsLfoGain = null;
    }

    if (stallActive) {
      if (!this.stallOsc) {
        this.stallOsc = context.createOscillator();
        this.stallGain = context.createGain();
        this.stallOsc.type = "sawtooth";
        this.stallOsc.frequency.setValueAtTime(80, context.currentTime);

        this.stallFilter = context.createBiquadFilter();
        this.stallFilter.type = "lowpass";
        this.stallFilter.frequency.setValueAtTime(260, context.currentTime);

        this.stallLfo = context.createOscillator();
        this.stallLfo.frequency.value = 15;
        this.stallLfoGain = context.createGain();
        this.stallLfoGain.gain.value = 0.08;

        this.stallOsc.connect(this.stallFilter);
        this.stallFilter.connect(this.stallGain);
        this.stallGain.connect(bus);

        this.stallLfo.connect(this.stallLfoGain);
        this.stallLfoGain.connect(this.stallGain.gain);
        this.stallGain.gain.setValueAtTime(0.15, context.currentTime);

        this.stallOsc.start();
        this.stallLfo.start();
      }
    } else if (this.stallOsc) {
      this.stallOsc.stop();
      this.stallLfo?.stop();
      this.stallOsc = null;
      this.stallLfo = null;
      this.stallGain = null;
      this.stallLfoGain = null;
      this.stallFilter = null;
    }
  }

  private clearAlerts(): void {
    this.gpwsOsc?.stop();
    this.gpwsLfo?.stop();
    this.gpwsOsc = null;
    this.gpwsLfo = null;
    this.gpwsGain = null;
    this.gpwsLfoGain = null;

    this.stallOsc?.stop();
    this.stallLfo?.stop();
    this.stallOsc = null;
    this.stallLfo = null;
    this.stallGain = null;
    this.stallLfoGain = null;
    this.stallFilter = null;
  }

  // ── One-shot synthesis ──────────────────────────────────────────────────

  play(name: SoundName): void {
    if (this.settings.muted) return;
    const context = this.ensureContext();
    const gain = context.createGain();
    gain.gain.value = 0.18;
    gain.connect(this.buses?.sfx ?? context.destination);

    if (name === "explosion") {
      // Cached for the same reason as the sonic boom: filling a decaying-noise
      // buffer per hit is a synchronous main-thread spike, and a crash is
      // already the worst moment to drop a frame.
      const source = context.createBufferSource();
      source.buffer = this.explosionWaveform(context);
      source.playbackRate.value = 0.9 + Math.random() * 0.2;
      source.connect(gain);
      source.start();
      gain.gain.exponentialRampToValueAtTime(0.001, context.currentTime + 0.55);
      return;
    }

    const osc = context.createOscillator();
    osc.type = name === "warning" ? "square" : "triangle";
    const base = {
      engine: 90,
      gun: 190,
      missile: 360,
      success: 620,
      warning: 760,
      ui: 420
    }[name];
    osc.frequency.value = base;
    osc.connect(gain);
    osc.start();
    osc.frequency.exponentialRampToValueAtTime(Math.max(40, base * 0.45), context.currentTime + 0.18);
    gain.gain.exponentialRampToValueAtTime(0.001, context.currentTime + 0.22);
    osc.stop(context.currentTime + 0.24);
  }

  private explosionWaveform(context: AudioContext): AudioBuffer {
    if (this.explosionBuffer && this.explosionBuffer.sampleRate === context.sampleRate) {
      return this.explosionBuffer;
    }
    const buffer = context.createBuffer(
      1,
      Math.ceil(context.sampleRate * 0.55),
      context.sampleRate
    );
    const data = buffer.getChannelData(0);
    for (let index = 0; index < data.length; index += 1) {
      data[index] = (Math.random() * 2 - 1) * (1 - index / data.length);
    }
    this.explosionBuffer = buffer;
    return buffer;
  }

  /**
   * The double-crack waveform, synthesised once and reused.
   *
   * Building it per boom meant filling a 1.25-second mono buffer sample by
   * sample — around 60 000 iterations of `random` plus three `exp` and a `sin`
   * — synchronously on the main thread, at the exact instant the aircraft
   * crosses Mach 1. That was a measured 6 ms spike in a 16 ms frame, which is
   * the stutter you feel accelerating through the barrier on takeoff. The
   * waveform does not depend on intensity, so it never needed rebuilding:
   * strength is a gain, and the per-boom variation is a small playback-rate
   * detune.
   */
  private sonicBoomWaveform(context: AudioContext): AudioBuffer {
    if (this.sonicBoomBuffer && this.sonicBoomBuffer.sampleRate === context.sampleRate) {
      return this.sonicBoomBuffer;
    }
    const duration = 1.25;
    const buffer = context.createBuffer(
      1,
      Math.ceil(context.sampleRate * duration),
      context.sampleRate
    );
    const data = buffer.getChannelData(0);
    for (let index = 0; index < data.length; index += 1) {
      const time = index / context.sampleRate;
      const first = Math.exp(-time * 34);
      const secondTime = Math.max(0, time - 0.16);
      const second = time >= 0.16 ? Math.exp(-secondTime * 42) : 0;
      const rumble = Math.exp(-time * 3.2) * Math.sin(time * Math.PI * 48);
      data[index] = (Math.random() * 2 - 1) * (first + second * 0.82) + rumble * 0.72;
    }
    this.sonicBoomBuffer = buffer;
    return buffer;
  }

  /** Low-frequency double impulse for an automatic or pilot-triggered shockwave. */
  playSonicBoom(intensity = 1): void {
    if (this.settings.muted) return;
    const context = this.ensureContext();
    const strength = Math.max(0.25, Math.min(1.2, intensity));
    const duration = 1.25;

    const source = context.createBufferSource();
    source.buffer = this.sonicBoomWaveform(context);
    // A little detune per boom so repeated crossings do not sound identical —
    // free variation, where regenerating the waveform cost a dropped frame.
    source.playbackRate.value = 0.94 + Math.random() * 0.12;
    const filter = context.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.setValueAtTime(260, context.currentTime);
    filter.frequency.exponentialRampToValueAtTime(72, context.currentTime + duration);
    const gain = context.createGain();
    gain.gain.setValueAtTime(0.34 * strength, context.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, context.currentTime + duration);
    source.connect(filter);
    filter.connect(gain);
    gain.connect(this.buses?.sfx ?? context.destination);
    source.start();
  }

  // ── Lifecycle ───────────────────────────────────────────────────────────

  /**
   * Build the graph and start the download before the flight needs any of it.
   *
   * The one-shot waveforms are a one-time cost of several milliseconds and,
   * left to happen on demand, land on whichever frame first needs a sound —
   * for the sonic boom, the frame the aircraft crosses Mach 1, which is
   * exactly when the player is watching for the effect. The asset fetch is
   * started here for the same reason and is not awaited: the score and the
   * synthesised engine are audible immediately, and the recorded beds join
   * them on a bar line whenever they arrive.
   *
   * Safe to call repeatedly, and safe to call before the browser will allow an
   * audio context: it does nothing and the lazy path still works.
   */
  prewarm(): void {
    if (this.settings.muted) return;
    try {
      const context = this.ensureContext();
      this.sonicBoomWaveform(context);
      this.explosionWaveform(context);
    } catch {
      // No gesture yet, or no audio device. Not a fault: the first real sound
      // will build what it needs, exactly as before.
    }
  }

  private async loadAssets(): Promise<void> {
    if (this.assetsRequested || !this.context) return;
    this.assetsRequested = true;
    const { buffers } = await loadAudioAssets(this.context, AUDIO_BASE_PATH);
    this.buffers = buffers;
    if (!this.context) return;
    // On the next bar line, so a late arrival is still phase-locked to the
    // score and to whichever beds are already running.
    const bar = Math.ceil((this.context.currentTime - this.clockOrigin) / SECONDS_PER_BAR);
    this.engine?.attachBeds(buffers, this.clockOrigin + bar * SECONDS_PER_BAR);
    this.startAmbience();
  }

  private startAmbience(): void {
    const buffer = this.buffers["airfield-ambience"];
    if (!buffer || !this.context || !this.buses || this.ambienceSource) return;
    const gain = this.context.createGain();
    gain.gain.value = 0;
    gain.connect(this.buses.sfx);
    const source = this.context.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    source.connect(gain);
    source.start();
    this.ambienceGain = gain;
    this.ambienceSource = source;
  }

  dispose(): void {
    this.engine?.dispose();
    this.engine = null;
    this.score?.dispose();
    this.score = null;
    this.ambienceSource?.stop();
    this.ambienceSource = null;
    this.ambienceGain = null;
    this.clearAlerts();
    void this.context?.close();
    this.context = null;
    this.master = null;
    this.buses = null;
  }

  /**
   * Ask a suspended context to resume, at most twice a second.
   *
   * Before the page has seen a gesture the browser refuses, and the promise
   * rejects. This runs from the frame loop, so retrying on every frame means
   * sixty rejected promises a second for as long as the player sits on the
   * launch screen — and an unhandled rejection each time. The gesture listener
   * installed below is what actually starts the audio; this is the fallback
   * for the case where the context was suspended again later, by a tab going
   * to the background.
   */
  private lastResumeAttempt = 0;

  private pokeResume(): void {
    const context = this.context;
    if (!context || context.state !== "suspended") return;
    const now = Date.now();
    if (now - this.lastResumeAttempt < 500) return;
    this.lastResumeAttempt = now;
    void context.resume().catch(() => {
      // Still no gesture. The listener below will get it.
    });
  }

  private ensureContext(): AudioContext {
    if (this.context) {
      this.pokeResume();
      return this.context;
    }

    const context = new AudioContext();
    for (const type of ["pointerdown", "keydown", "touchstart"]) {
      window.addEventListener(
        type,
        () => {
          void context.resume().catch(() => {});
        },
        { once: true, passive: true }
      );
    }
    this.context = context;
    // The bar clock starts here and never restarts. Everything phase-locked —
    // the score's transitions, the engine beds, beds attached later — measures
    // from this one instant, so they cannot drift apart.
    this.clockOrigin = context.currentTime;

    this.master = context.createGain();
    this.master.gain.value = this.settings.muted ? 0 : this.settings.volume;
    this.master.connect(context.destination);

    const buses = {} as Record<keyof typeof BUS_TRIM, GainNode>;
    for (const [name, trim] of Object.entries(BUS_TRIM) as [keyof typeof BUS_TRIM, number][]) {
      const bus = context.createGain();
      bus.gain.value = trim;
      bus.connect(this.master);
      buses[name] = bus;
    }
    this.buses = buses;

    this.engine = new EngineVoice(context, buses.engine, this.buffers, this.clockOrigin);
    this.score = new ScorePlayer(context, buses.music, this.clockOrigin);
    this.score.setMasterGain(1, 0.6);
    this.score.applyCue("menu", 0, this.clockOrigin, 2);

    // Start the download the moment there is somewhere to decode into, which
    // in practice is the first frame of the launch screen. Deferring it to the
    // flight put a megabyte and a half on the wire at the exact moment the
    // world was streaming its first tiles, and left the menu with no airfield
    // under it. Not awaited — everything here is already audible without it.
    void this.loadAssets();

    this.pokeResume();
    return context;
  }
}

export type { EngineDemand, FlightAudioState };
