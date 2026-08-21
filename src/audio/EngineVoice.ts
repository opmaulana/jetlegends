/**
 * The player's own engine: three recorded beds, one synthesised spool tone and
 * the canopy wind, mixed from the throttle.
 *
 * The recordings do the work the oscillator never could. Idle, military power
 * and afterburner were captured at three genuinely different power settings,
 * so the change in *character* across the throttle — the shift from a distant
 * hollow rumble to a hard broadband roar — is real rather than a filter sweep
 * pretending. What the recordings cannot do is move continuously, and the ear
 * reads continuous pitch movement as the engine responding to the hand on the
 * throttle. So both are here, and each is used for what it is good at.
 *
 * ## Why the beds never change playback rate
 *
 * The obvious way to make a sampled engine follow the throttle is to vary
 * `playbackRate`, and this deliberately does not. The beds are cut to exactly
 * three seconds because that is one bar of the score (see `Score.ts`), and a
 * bed played at 0.92× is 3.26 seconds long, drifting a quarter of a second
 * against the music every cycle until its seam is landing in a different place
 * each time round. Bar-locked loops hide their seams on downbeats; detuned
 * ones advertise them. The continuous pitch movement comes from the spool tone
 * and the tracking formant filter instead, both of which can slide freely
 * because neither has a loop point to protect.
 */
import type { AudioAssetTable, EngineBedId } from "./AudioAssets";
import { ENGINE_BED_IDS } from "./AudioAssets";

export interface EngineDemand {
  /** 0..1 commanded thrust up to military power. */
  throttle: number;
  /** 0..1 afterburner spool, on top of military. */
  afterburner: number;
  /** True airspeed, m/s. */
  speed: number;
}

export type EngineBedGains = Record<EngineBedId, number>;

/**
 * Total power on a 0..2 axis: 1 is military, 2 is full burner.
 *
 * A single scalar for everything downstream that only cares "how hard is it
 * working" — the formant tracker, the low shelf — so those never have to
 * re-decide how throttle and afterburner combine.
 */
export function enginePower(demand: Pick<EngineDemand, "throttle" | "afterburner">): number {
  const throttle = clamp01(demand.throttle);
  const afterburner = clamp01(demand.afterburner);
  return throttle + afterburner;
}

/**
 * How loudly each recorded bed plays at a given demand.
 *
 * Idle and military are an equal-power crossfade: they are two takes of the
 * same thing at different powers, so exactly one of them should be describing
 * the engine at any moment and the sum of their squares stays at one through
 * the transition. Uncorrelated noise sums in power, not in amplitude, and a
 * linear fade between them would dip three decibels in the middle of the
 * throttle range — a hole the player hears as the engine losing its nerve at
 * half power.
 *
 * The afterburner bed is *added* rather than crossfaded in, because that is
 * what an afterburner is: raw fuel burning in the exhaust of an engine that is
 * still running at military power underneath. Swapping the core out for it
 * would remove the engine at the exact moment there is most of it. The core is
 * pulled down a quarter as compensation so full burner does not simply arrive
 * as everything at once.
 */
export function engineBedGains(demand: Pick<EngineDemand, "throttle" | "afterburner">): EngineBedGains {
  const throttle = clamp01(demand.throttle);
  const afterburner = clamp01(demand.afterburner);
  const core = 1 - 0.25 * afterburner;
  return {
    "engine-idle": Math.cos((Math.PI / 2) * throttle) * core,
    "engine-military": Math.sin((Math.PI / 2) * throttle) * core,
    // Curved so the first crack of burner is immediately audible rather than
    // creeping in over the first third of the spool.
    "engine-afterburner": afterburner ** 0.7
  };
}

/**
 * Centre of the resonant peak swept across the bed bus, in Hz.
 *
 * This is the continuous half of the engine. Real turbine noise moves its
 * spectral emphasis up as the spool accelerates, and because it is a filter on
 * broadband material it can track the throttle sample-by-sample without
 * touching the loops. 320 Hz at idle to 1150 Hz at full burner covers the band
 * the recordings actually put their energy in.
 */
export function engineFormantHz(power: number): number {
  return 320 + clamp(power, 0, 2) * 415;
}

/** Q of that peak. Tighter at high power, where the roar wants a focus. */
export function engineFormantQ(power: number): number {
  return 0.7 + clamp(power, 0, 2) * 0.45;
}

/**
 * Fundamental of the synthesised spool tone.
 *
 * Kept from the original oscillator engine unchanged. It was the whole engine
 * once and it is a supporting voice now, but the mapping was right: a pitch
 * that rises with commanded thrust and again, more gently, with the airspeed
 * the inlet is being fed.
 */
export function spoolToneHz(demand: Pick<EngineDemand, "throttle" | "speed">): number {
  return 55 + clamp01(demand.throttle) * 90 + Math.max(0, demand.speed) * 0.12;
}

/**
 * Level of the spool tone, relative to the master engine gain.
 *
 * Much quieter than it used to be. On its own a sawtooth is the sound of a
 * synthesiser rather than of an aeroplane; sitting under three real beds, at a
 * sixth of their level, it stops being heard as a tone at all and is heard as
 * the engine responding.
 */
export function spoolToneGain(demand: Pick<EngineDemand, "throttle" | "afterburner">): number {
  return 0.16 * (0.28 + 0.72 * clamp01(demand.throttle)) * (1 - 0.4 * clamp01(demand.afterburner));
}

/** Bandpass centre for canopy wind. Unchanged mapping, now exported to be tested. */
export function windBandHz(speed: number): number {
  return 130 + Math.max(0, speed) * 1.5;
}

/** Canopy wind level. Rises from nothing at rest to a roar in the transonic. */
export function windGain(speed: number): number {
  return Math.min(0.55, Math.max(0, speed) * 0.00075);
}

/**
 * Master level for the whole engine bus.
 *
 * The beds are already mastered three decibels apart, so most of the loudness
 * change across the throttle has happened before this is applied; the curve
 * here only has to add the last of it.
 */
export function engineBusGain(demand: Pick<EngineDemand, "throttle" | "afterburner">): number {
  return 0.34 + 0.42 * clamp01(demand.throttle) + 0.24 * clamp01(demand.afterburner);
}

function clamp01(value: number): number {
  return clamp(value, 0, 1);
}

function clamp(value: number, min: number, max: number): number {
  if (Number.isNaN(value)) return min;
  return Math.min(max, Math.max(min, value));
}

interface Bed {
  readonly source: AudioBufferSourceNode;
  readonly gain: GainNode;
}

/**
 * The live engine graph.
 *
 * Every bed runs for the whole flight and is mixed by gain alone — none is
 * ever started or stopped in response to the throttle. Starting a looping
 * buffer costs a discontinuity at the splice and, worse, resets its phase
 * against the bar, so a player who nudges the throttle through military power
 * repeatedly would hear the loop restart each time. Three permanently running
 * sources cost three voices.
 */
export class EngineVoice {
  private readonly beds = new Map<EngineBedId, Bed>();
  private readonly formant: BiquadFilterNode;
  private readonly bedBus: GainNode;
  private readonly bus: GainNode;
  private readonly spoolOsc: OscillatorNode;
  private readonly spoolGain: GainNode;
  private readonly spoolFilter: BiquadFilterNode;
  private readonly windSource: AudioBufferSourceNode;
  private readonly windFilter: BiquadFilterNode;
  private readonly windGainNode: GainNode;
  private disposed = false;

  constructor(
    private readonly context: AudioContext,
    destination: AudioNode,
    buffers: AudioAssetTable,
    startTime: number
  ) {
    this.bus = context.createGain();
    this.bus.gain.value = 0;
    this.bus.connect(destination);

    this.formant = context.createBiquadFilter();
    this.formant.type = "peaking";
    this.formant.gain.value = 6;
    this.formant.frequency.value = engineFormantHz(0);
    this.formant.Q.value = engineFormantQ(0);
    this.formant.connect(this.bus);

    this.bedBus = context.createGain();
    this.bedBus.gain.value = 1;
    this.bedBus.connect(this.formant);

    this.attachBeds(buffers, startTime);

    this.spoolOsc = context.createOscillator();
    this.spoolOsc.type = "sawtooth";
    this.spoolFilter = context.createBiquadFilter();
    this.spoolFilter.type = "lowpass";
    this.spoolFilter.frequency.value = 900;
    this.spoolGain = context.createGain();
    this.spoolGain.gain.value = 0;
    this.spoolOsc.connect(this.spoolFilter);
    this.spoolFilter.connect(this.spoolGain);
    this.spoolGain.connect(this.bus);
    this.spoolOsc.start(startTime);

    this.windSource = context.createBufferSource();
    this.windSource.buffer = whiteNoise(context);
    this.windSource.loop = true;
    this.windFilter = context.createBiquadFilter();
    this.windFilter.type = "bandpass";
    this.windFilter.Q.value = 1.6;
    this.windGainNode = context.createGain();
    this.windGainNode.gain.value = 0;
    this.windSource.connect(this.windFilter);
    this.windFilter.connect(this.windGainNode);
    // Wind bypasses the engine bus: it is the airframe, not the engine, and
    // muting the engine on the ramp should not mute the air going past.
    this.windGainNode.connect(destination);
    this.windSource.start(startTime);
  }

  /** True when at least one recorded bed made it in. */
  get hasSamples(): boolean {
    return this.beds.size > 0;
  }

  /**
   * Add recorded beds that were not available when the voice was built.
   *
   * The assets are fetched over the network and the engine has to make a noise
   * before they arrive, so the voice starts as the oscillator model alone and
   * the beds join it when they land. `startTime` must be a bar line: a bed
   * that starts anywhere else is out of phase with the others and with the
   * score for the rest of the flight, which is the one thing the fixed
   * playback rate exists to prevent. Already-attached beds are left alone, so
   * this is safe to call more than once.
   */
  attachBeds(buffers: AudioAssetTable, startTime: number): void {
    if (this.disposed) return;
    for (const id of ENGINE_BED_IDS) {
      if (this.beds.has(id)) continue;
      const buffer = buffers[id];
      if (!buffer) continue;
      const source = this.context.createBufferSource();
      source.buffer = buffer;
      source.loop = true;
      const gain = this.context.createGain();
      gain.gain.value = 0;
      source.connect(gain);
      gain.connect(this.bedBus);
      source.start(Math.max(startTime, this.context.currentTime));
      this.beds.set(id, { source, gain });
    }
  }

  update(demand: EngineDemand): void {
    if (this.disposed) return;
    const now = this.context.currentTime;
    const power = enginePower(demand);
    const gains = engineBedGains(demand);

    for (const [id, bed] of this.beds) {
      bed.gain.gain.setTargetAtTime(gains[id], now, 0.09);
    }
    this.formant.frequency.setTargetAtTime(engineFormantHz(power), now, 0.12);
    this.formant.Q.setTargetAtTime(engineFormantQ(power), now, 0.2);
    this.bus.gain.setTargetAtTime(engineBusGain(demand), now, 0.08);

    this.spoolOsc.frequency.setTargetAtTime(spoolToneHz(demand), now, 0.05);
    this.spoolGain.gain.setTargetAtTime(spoolToneGain(demand), now, 0.08);

    this.windFilter.frequency.setTargetAtTime(windBandHz(demand.speed), now, 0.1);
    this.windGainNode.gain.setTargetAtTime(windGain(demand.speed), now, 0.12);
  }

  /** Silence everything immediately, without tearing the graph down. */
  silence(): void {
    if (this.disposed) return;
    const now = this.context.currentTime;
    this.bus.gain.setTargetAtTime(0, now, 0.05);
    this.windGainNode.gain.setTargetAtTime(0, now, 0.05);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const bed of this.beds.values()) bed.source.stop();
    this.beds.clear();
    this.spoolOsc.stop();
    this.windSource.stop();
  }
}

/**
 * Two seconds of white noise, rebuilt per context.
 *
 * Two seconds rather than one because a shorter loop of noise has an audible
 * period — the ear finds the repeat in white noise surprisingly quickly — and
 * this one is not bar-locked to anything, so it is free to be as long as it
 * needs to be.
 */
function whiteNoise(context: BaseAudioContext): AudioBuffer {
  const frames = Math.ceil(context.sampleRate * 2);
  const buffer = context.createBuffer(1, frames, context.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < frames; i += 1) data[i] = Math.random() * 2 - 1;
  return buffer;
}
