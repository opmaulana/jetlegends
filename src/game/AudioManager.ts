import type { GameSettings } from "./store";

type SoundName = "engine" | "gun" | "missile" | "explosion" | "success" | "warning" | "ui";

export class AudioManager {
  private context: AudioContext | null = null;
  private engineOsc: OscillatorNode | null = null;
  private engineGain: GainNode | null = null;
  
  // Wind noise nodes
  private windSource: AudioBufferSourceNode | null = null;
  private windFilter: BiquadFilterNode | null = null;
  private windGain: GainNode | null = null;
  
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

  private settings: GameSettings;

  constructor(settings: GameSettings) {
    this.settings = settings;
  }

  updateSettings(settings: GameSettings): void {
    this.settings = settings;
    if (this.engineGain) {
      this.engineGain.gain.value = settings.muted ? 0 : settings.volume * 0.08;
    }
    if (settings.muted) {
      this.clearAlerts();
      if (this.windGain) this.windGain.gain.value = 0;
    }
  }

  setEngine(throttle: number, speed: number): void {
    if (this.settings.muted) return;
    const context = this.ensureContext();

    // 1. Engine sound synthesis (sawtooth wave)
    if (!this.engineOsc || !this.engineGain) {
      this.engineOsc = context.createOscillator();
      this.engineGain = context.createGain();
      this.engineOsc.type = "sawtooth";
      this.engineOsc.connect(this.engineGain);
      this.engineGain.connect(context.destination);
      this.engineOsc.start();
    }
    
    // Scale engine pitch and volume dynamically
    this.engineOsc.frequency.setTargetAtTime(55 + throttle * 90 + speed * 0.12, context.currentTime, 0.05);
    this.engineGain.gain.setTargetAtTime(this.settings.volume * (0.025 + throttle * 0.08), context.currentTime, 0.08);

    // 2. Canopy wind noise synthesis (bandpass filtered white noise)
    if (!this.windSource || !this.windGain || !this.windFilter) {
      const bufferSize = 2 * context.sampleRate;
      const noiseBuffer = context.createBuffer(1, bufferSize, context.sampleRate);
      const output = noiseBuffer.getChannelData(0);
      for (let i = 0; i < bufferSize; i++) {
        output[i] = Math.random() * 2 - 1;
      }
      
      const source = context.createBufferSource();
      source.buffer = noiseBuffer;
      source.loop = true;
      
      const filter = context.createBiquadFilter();
      filter.type = "bandpass";
      filter.Q.value = 1.6; // soft bandpass resonance
      
      const gain = context.createGain();
      gain.gain.value = 0.0;
      
      source.connect(filter);
      filter.connect(gain);
      gain.connect(context.destination);
      source.start();
      
      this.windSource = source;
      this.windFilter = filter;
      this.windGain = gain;
    }
    
    // Wind noise pitch and volume increase with airspeed
    const targetCutoff = 130 + speed * 1.5; // pitch scales up
    const targetVolume = this.settings.volume * (speed * 0.00075); // volume scales up
    this.windFilter.frequency.setTargetAtTime(targetCutoff, context.currentTime, 0.1);
    this.windGain.gain.setTargetAtTime(targetVolume, context.currentTime, 0.12);
  }

  setAlerts(gpwsActive: boolean, stallActive: boolean): void {
    if (this.settings.muted) {
      this.clearAlerts();
      return;
    }
    const context = this.ensureContext();
    
    // 1. GPWS "PULL UP" warning beep alarm (beeping square wave)
    if (gpwsActive) {
      if (!this.gpwsOsc) {
        this.gpwsOsc = context.createOscillator();
        this.gpwsGain = context.createGain();
        this.gpwsOsc.type = "square";
        this.gpwsOsc.frequency.setValueAtTime(720, context.currentTime); // high alert pitch
        this.gpwsOsc.connect(this.gpwsGain);
        this.gpwsGain.connect(context.destination);
        
        // Low frequency square wave oscillator to automate the beeping
        this.gpwsLfo = context.createOscillator();
        this.gpwsLfo.type = "square";
        this.gpwsLfo.frequency.value = 3.0; // 3 beeps per second
        
        this.gpwsLfoGain = context.createGain();
        this.gpwsLfoGain.gain.value = this.settings.volume * 0.16; // alarm volume modulation
        
        this.gpwsLfo.connect(this.gpwsLfoGain);
        this.gpwsLfoGain.connect(this.gpwsGain.gain); // modulate master gain
        
        this.gpwsGain.gain.setValueAtTime(this.settings.volume * 0.16, context.currentTime);
        
        this.gpwsOsc.start();
        this.gpwsLfo.start();
      }
    } else {
      if (this.gpwsOsc) {
        this.gpwsOsc.stop();
        this.gpwsLfo?.stop();
        this.gpwsOsc = null;
        this.gpwsLfo = null;
        this.gpwsGain = null;
        this.gpwsLfoGain = null;
      }
    }
    
    // 2. Stall warning buzzer alarm (mechanical vibrating low-pass buzz)
    if (stallActive) {
      if (!this.stallOsc) {
        this.stallOsc = context.createOscillator();
        this.stallGain = context.createGain();
        this.stallOsc.type = "sawtooth";
        this.stallOsc.frequency.setValueAtTime(80, context.currentTime); // low pitch buzzer
        
        this.stallFilter = context.createBiquadFilter();
        this.stallFilter.type = "lowpass";
        this.stallFilter.frequency.setValueAtTime(260, context.currentTime); // muffled cockpit sound
        
        // High frequency vibration modulation (15Hz vibrato)
        this.stallLfo = context.createOscillator();
        this.stallLfo.frequency.value = 15.0; 
        this.stallLfoGain = context.createGain();
        this.stallLfoGain.gain.value = this.settings.volume * 0.08;
        
        this.stallOsc.connect(this.stallFilter);
        this.stallFilter.connect(this.stallGain);
        this.stallGain.connect(context.destination);
        
        this.stallLfo.connect(this.stallLfoGain);
        this.stallLfoGain.connect(this.stallGain.gain); // modulate gain
        
        this.stallGain.gain.setValueAtTime(this.settings.volume * 0.15, context.currentTime);
        
        this.stallOsc.start();
        this.stallLfo.start();
      }
    } else {
      if (this.stallOsc) {
        this.stallOsc.stop();
        this.stallLfo?.stop();
        this.stallOsc = null;
        this.stallLfo = null;
        this.stallGain = null;
        this.stallLfoGain = null;
        this.stallFilter = null;
      }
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

  play(name: SoundName): void {
    if (this.settings.muted) return;
    const context = this.ensureContext();
    const gain = context.createGain();
    gain.gain.value = this.settings.volume * 0.18;
    gain.connect(context.destination);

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

  /** Low-frequency double impulse for an automatic or pilot-triggered shockwave. */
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
  private sonicBoomBuffer: AudioBuffer | null = null;
  private explosionBuffer: AudioBuffer | null = null;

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
    gain.gain.setValueAtTime(this.settings.volume * 0.34 * strength, context.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, context.currentTime + duration);
    source.connect(filter);
    filter.connect(gain);
    gain.connect(context.destination);
    source.start();
  }

  dispose(): void {
    this.engineOsc?.stop();
    this.engineOsc = null;
    this.engineGain = null;
    
    this.windSource?.stop();
    this.windSource = null;
    this.windFilter = null;
    this.windGain = null;
    
    this.clearAlerts();
    void this.context?.close();
  }

  /**
   * Build the audio context and the cached one-shot waveforms up front.
   *
   * Both are one-time costs of several milliseconds, and left to happen on
   * demand they land on whichever frame first needs a sound. For the sonic
   * boom that is the frame the aircraft crosses Mach 1 — a dropped frame at
   * the exact moment the player is watching for the effect. Called at launch,
   * where the flight is not running yet and a few milliseconds cost nothing.
   *
   * Safe to call repeatedly, and safe to call before the browser will allow an
   * audio context: it simply does nothing and the lazy path still works.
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

  private ensureContext(): AudioContext {
    this.context ??= new AudioContext();
    if (this.context.state === "suspended") void this.context.resume();
    return this.context;
  }
}
