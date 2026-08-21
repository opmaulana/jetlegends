import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AUDIO_ASSETS, ENGINE_BED_IDS, type AudioAssetId } from "../../src/audio/AudioAssets";
import {
  engineBedGains,
  engineBusGain,
  engineFormantHz,
  engineFormantQ,
  enginePower,
  spoolToneGain,
  spoolToneHz,
  windBandHz,
  windGain
} from "../../src/audio/EngineVoice";
import { SECONDS_PER_BAR } from "../../src/audio/Score";

/**
 * The engine is three recorded beds mixed by arithmetic, so the arithmetic is
 * where it goes wrong: a crossfade that dips in the middle, a curve that
 * leaves the burner inaudible for its first third, a level that steps when the
 * throttle crosses a layer boundary. All of those are silent bugs — the sound
 * is still there, it is just wrong — which is exactly the kind worth pinning.
 */

const manifestPath = path.join(process.cwd(), "public/audio/manifest.json");

interface ManifestEntry {
  id: AudioAssetId;
  kind: "loop" | "one-shot";
  durationSeconds: number;
  rmsDb: number;
  peakDb: number;
  channels: number;
  sampleRate: number;
}

function loadManifest(): { assets: ManifestEntry[] } | null {
  try {
    return JSON.parse(readFileSync(manifestPath, "utf8")) as { assets: ManifestEntry[] };
  } catch {
    return null;
  }
}

describe("bed mixing", () => {
  it("holds its level across the whole throttle range", () => {
    // The failure this exists for: a linear crossfade between two uncorrelated
    // noise beds sums to 0.707 at the midpoint, three decibels down, and the
    // engine appears to lose its nerve at half power.
    let quietest = Infinity;
    let loudest = 0;
    for (let throttle = 0; throttle <= 1.0001; throttle += 0.02) {
      const gains = engineBedGains({ throttle, afterburner: 0 });
      const power = Math.hypot(gains["engine-idle"], gains["engine-military"]);
      quietest = Math.min(quietest, power);
      loudest = Math.max(loudest, power);
    }
    expect(20 * Math.log10(loudest / quietest)).toBeLessThan(0.5);
  });

  it("hands the engine over from idle to military and no further", () => {
    const idle = engineBedGains({ throttle: 0, afterburner: 0 });
    expect(idle["engine-idle"]).toBeCloseTo(1, 5);
    expect(idle["engine-military"]).toBeCloseTo(0, 5);
    expect(idle["engine-afterburner"]).toBe(0);

    const military = engineBedGains({ throttle: 1, afterburner: 0 });
    expect(military["engine-idle"]).toBeCloseTo(0, 5);
    expect(military["engine-military"]).toBeCloseTo(1, 5);
  });

  it("adds the burner on top of the engine instead of replacing it", () => {
    // An afterburner is raw fuel burning in the exhaust of an engine that is
    // still running. Crossfading to it would remove the engine at the exact
    // moment there is most of it.
    const lit = engineBedGains({ throttle: 1, afterburner: 1 });
    expect(lit["engine-military"]).toBeGreaterThan(0.5);
    expect(lit["engine-afterburner"]).toBeCloseTo(1, 5);
  });

  it("makes the first crack of burner immediately audible", () => {
    // A linear curve would leave the burner under a tenth of its level for the
    // first tenth of the spool, and the light-up would creep rather than crack.
    expect(engineBedGains({ throttle: 1, afterburner: 0.1 })["engine-afterburner"]).toBeGreaterThan(
      0.18
    );
  });

  it("survives values the flight model should never produce", () => {
    for (const bad of [Number.NaN, -1, 4]) {
      const gains = engineBedGains({ throttle: bad, afterburner: bad });
      for (const id of ENGINE_BED_IDS) {
        expect(Number.isFinite(gains[id]), `${id} at ${bad}`).toBe(true);
        expect(gains[id]).toBeGreaterThanOrEqual(0);
        expect(gains[id]).toBeLessThanOrEqual(1);
      }
    }
  });
});

describe("the continuous half of the engine", () => {
  it("rises monotonically with power, everywhere it is asked to", () => {
    const curves = [
      (p: number) => engineFormantHz(p),
      (p: number) => engineFormantQ(p),
      (p: number) => engineBusGain({ throttle: Math.min(1, p), afterburner: Math.max(0, p - 1) })
    ];
    for (const curve of curves) {
      let previous = -Infinity;
      for (let power = 0; power <= 2.0001; power += 0.05) {
        const value = curve(power);
        expect(value).toBeGreaterThanOrEqual(previous);
        previous = value;
      }
    }
  });

  it("sweeps the formant across the band the recordings occupy", () => {
    expect(engineFormantHz(0)).toBeCloseTo(320, 0);
    expect(engineFormantHz(2)).toBeCloseTo(1150, 0);
  });

  it("keeps the spool tone a supporting voice, not the engine", () => {
    // It was the whole engine once. Left at that level under three recorded
    // beds it reads as a synthesiser sitting in the cockpit.
    expect(spoolToneGain({ throttle: 1, afterburner: 0 })).toBeLessThan(0.2);
    expect(spoolToneGain({ throttle: 0, afterburner: 0 })).toBeGreaterThan(0);
    // Pulled back further under the burner, which owns that register.
    expect(spoolToneGain({ throttle: 1, afterburner: 1 })).toBeLessThan(
      spoolToneGain({ throttle: 1, afterburner: 0 })
    );
  });

  it("tracks the throttle and the airspeed in the spool pitch", () => {
    expect(spoolToneHz({ throttle: 0, speed: 0 })).toBeCloseTo(55, 5);
    expect(spoolToneHz({ throttle: 1, speed: 0 })).toBeCloseTo(145, 5);
    expect(spoolToneHz({ throttle: 1, speed: 300 })).toBeGreaterThan(
      spoolToneHz({ throttle: 1, speed: 0 })
    );
  });

  it("gives the canopy no wind at rest and a ceiling at speed", () => {
    expect(windGain(0)).toBe(0);
    expect(windGain(-40)).toBe(0);
    expect(windGain(400)).toBeGreaterThan(0.2);
    expect(windGain(100_000)).toBeLessThanOrEqual(0.55);
    expect(windBandHz(0)).toBeCloseTo(130, 5);
    expect(windBandHz(300)).toBeGreaterThan(windBandHz(100));
  });

  it("reads power as one number for both throttle and burner", () => {
    expect(enginePower({ throttle: 0, afterburner: 0 })).toBe(0);
    expect(enginePower({ throttle: 1, afterburner: 0 })).toBe(1);
    expect(enginePower({ throttle: 1, afterburner: 1 })).toBe(2);
    expect(enginePower({ throttle: 9, afterburner: 9 })).toBe(2);
  });
});

describe("the built assets", () => {
  const manifest = loadManifest();

  it.runIf(manifest)("contains exactly the catalogue the runtime asks for", () => {
    const built = new Set(manifest?.assets.map((asset) => asset.id));
    for (const asset of AUDIO_ASSETS) {
      expect(built.has(asset.id), `${asset.id} is missing from the built manifest`).toBe(true);
    }
    expect(built.size).toBe(AUDIO_ASSETS.length);
  });

  it.runIf(manifest)("agrees with the catalogue about kind and mastered level", () => {
    for (const asset of AUDIO_ASSETS) {
      const entry = manifest?.assets.find((candidate) => candidate.id === asset.id);
      expect(entry, asset.id).toBeDefined();
      expect(entry?.kind, asset.id).toBe(asset.kind);
      // Half a decibel of tolerance: the peak ceiling can pull a cut down
      // slightly after RMS normalisation has set it.
      expect(Math.abs((entry?.rmsDb ?? 0) - asset.masteredRmsDb), asset.id).toBeLessThan(0.6);
    }
  });

  it.runIf(manifest)("locks every loop to a whole number of bars", () => {
    // If this fails the beds drift against the music and their seams stop
    // landing on downbeats. See the header of build-audio-assets.mjs.
    for (const entry of manifest?.assets ?? []) {
      if (entry.kind !== "loop") continue;
      const bars = entry.durationSeconds / SECONDS_PER_BAR;
      expect(Math.abs(bars - Math.round(bars)), `${entry.id} is ${bars} bars`).toBeLessThan(0.001);
    }
  });

  it.runIf(manifest)("ships loops uncompressed and mono, and leaves headroom", () => {
    for (const entry of manifest?.assets ?? []) {
      if (entry.kind === "loop") {
        expect(entry.channels, entry.id).toBe(1);
      }
      expect(entry.peakDb, entry.id).toBeLessThanOrEqual(0);
      expect(entry.sampleRate, entry.id).toBe(24_000);
    }
  });

  it.runIf(manifest)("keeps the engine beds three decibels apart, in order", () => {
    // Most of the loudness change across the throttle happens at mastering
    // rather than in a gain curve, which is why the crossfade can be flat.
    const levels = ENGINE_BED_IDS.map(
      (id) => AUDIO_ASSETS.find((asset) => asset.id === id)?.masteredRmsDb ?? 0
    );
    for (let i = 1; i < levels.length; i += 1) {
      expect(levels[i] - levels[i - 1]).toBeCloseTo(levels[1] - levels[0], 5);
      expect(levels[i]).toBeGreaterThan(levels[i - 1]);
    }
  });
});
