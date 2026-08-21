/**
 * Cut the six raw jet recordings into the game's audio assets.
 *
 * The recordings are documentary material: a 36-second heavy takeoff, a
 * 63-second F-16 with two passes in it, five seconds of afterburner. None of
 * them is a game asset. This script is the whole of the distance between the
 * two, and it is a script rather than a folder of hand-edited files so that
 * every cut is inspectable, re-runnable and explained next to the numbers that
 * justify it.
 *
 * Two decisions are load-bearing and are argued where they are made:
 *
 *  - LOOPS ARE WAV. MP3 and AAC both pad the start and end of a stream with
 *    encoder delay, so a decoded loop is never the length it was encoded at
 *    and never joins back to itself. `decodeAudioData` gives no way to recover
 *    the exact boundaries. For engine beds — the one category the player hears
 *    continuously for an entire flight — a tick once per cycle is the defect
 *    that makes a soundtrack sound cheap, so the beds ship uncompressed at
 *    24 kHz mono and pay about 140 KB each for it.
 *  - EVERYTHING IS 24 kHz. Five of the six sources are 24 kHz already, so this
 *    is a resample for exactly one file and a straight copy for the rest.
 *    Above 11 kHz these recordings hold under half a percent of their energy;
 *    the band is not worth doubling every asset for.
 *
 * Every loop length here is a whole number of bars of the score's 3.000-second
 * bar (80 BPM, 4/4): three seconds for the engine beds, six for the airfield.
 * That is not tidiness. A bed loop whose period is unrelated to the music
 * drifts against it and the ear eventually finds the seam; locked to the bar,
 * the seam always lands on a downbeat, where it reads as part of the rhythm.
 * If the tempo in src/audio/Score.ts changes, these change with it.
 *
 * Usage: node scripts/audio/build-audio-assets.mjs [--source-dir=.] [--out=public/audio]
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import {
  deinterleave,
  encodeWav,
  fadeIn,
  fadeOut,
  gainToDb,
  highpass,
  interleave,
  loopCrossfade,
  lowpass,
  normalize,
  peak,
  rms,
  slice,
  steadiestWindow,
  toMono
} from "./dsp.mjs";

/* global Buffer, console */

const SAMPLE_RATE = 24_000;

/**
 * Provenance for the six recordings, keyed by the short name the recipes use.
 *
 * `credit` is copied verbatim into THIRD_PARTY_NOTICES.md and into the built
 * manifest, so a shipped asset can always be traced back to the file it came
 * from without consulting this script.
 */
const SOURCES = {
  "heavy-takeoff": {
    file: "cryptowista-airplane-jet-aircraft-take-off-121951.mp3",
    credit: "cryptowista — “Airplane jet aircraft take off” (Pixabay 121951)"
  },
  afterburner: {
    file: "freesound_community-afterburner-100712.mp3",
    credit: "Freesound Community — “Afterburner” (Pixabay 100712)"
  },
  "f16-takeoff": {
    file: "freesound_community-f16-takeoff-4-32368.mp3",
    credit: "Freesound Community — “F16 takeoff 4” (Pixabay 32368)"
  },
  "flyby-synth": {
    file: "freesound_community-fighter-jet-aircraft-fly-by-synthesised-31710.mp3",
    credit: "Freesound Community — “Fighter jet aircraft fly-by, synthesised” (Pixabay 31710)"
  },
  overhead: {
    file: "freesound_community-fighter-jets-passing-overhead-30115.mp3",
    credit: "Freesound Community — “Fighter jets passing overhead” (Pixabay 30115)"
  },
  "spool-down": {
    file: "freesound_community-jet-engine-powering-down-101014.mp3",
    credit: "Freesound Community — “Jet engine powering down” (Pixabay 101014)"
  }
};

/**
 * The cut list.
 *
 * `search` on a loop is a hint, not a cut: the builder scans that region for
 * the least dynamic window of the requested length and takes the loop from
 * there, so the choice survives someone replacing a source with a different
 * take. The times in the hints come from the level and spectrum survey in
 * docs/AUDIO_DESIGN.md.
 */
const RECIPES = [
  {
    id: "engine-idle",
    kind: "loop",
    source: "f16-takeoff",
    // Well after the first pass has receded: an engine at low power heard from
    // a distance, which is what an idling aeroplane in the next stand sounds
    // like. Not the recession itself, 19-27 s — that slope falls 12 dB and no
    // window inside it is flatter than ±3 dB, which loops as a breath once
    // every three seconds. This plateau holds ±1 dB, and the 23 dB of make-up
    // gain it needs is spent on 24 kHz material that is low-passed anyway.
    search: [28, 37],
    loopSeconds: 3,
    fadeSeconds: 0.4,
    highpassHz: 45,
    lowpassHz: 5200,
    targetRmsDb: -21
  },
  {
    id: "engine-military",
    kind: "loop",
    // The only 44.1 kHz source in the set, and the only one holding a genuinely
    // steady full-power plateau (8-16 s, within 1 dB). Both facts make it the
    // reference bed the other two are matched to.
    source: "heavy-takeoff",
    search: [6, 16],
    loopSeconds: 3,
    fadeSeconds: 0.4,
    highpassHz: 38,
    targetRmsDb: -18
  },
  {
    id: "engine-afterburner",
    kind: "loop",
    source: "afterburner",
    // Half this recording's energy is below 120 Hz, which is the burner rather
    // than rumble, so it keeps a lower high-pass than the other beds and is
    // the one layer allowed to occupy the score's octave. Three decibels over
    // military, completing an even ladder across the three beds: most of the
    // loudness change across the throttle is mastered in here rather than
    // asked of a gain curve, which is what lets the crossfade stay flat.
    search: [1.6, 5.6],
    loopSeconds: 3,
    fadeSeconds: 0.35,
    highpassHz: 28,
    targetRmsDb: -15
  },
  {
    id: "airfield-ambience",
    kind: "loop",
    source: "overhead",
    // Held within 2 dB for its whole half-minute, several aircraft at once and
    // almost nothing below 120 Hz: an airfield, not an aeroplane. High-passed
    // hard so it never competes with the player's own engine.
    search: [14, 29],
    loopSeconds: 6,
    fadeSeconds: 0.75,
    highpassHz: 70,
    targetRmsDb: -27
  },
  {
    id: "takeoff-roll",
    kind: "one-shot",
    source: "heavy-takeoff",
    // Brake release to rotation, ending before the recording's long departure
    // decay: the aeroplane in the game is still there after rotation, so the
    // recorded fade would contradict it.
    trim: [1.5, 15.5],
    fadeInSeconds: 0.4,
    fadeOutSeconds: 1.8,
    highpassHz: 38,
    targetRmsDb: -18
  },
  {
    id: "burner-light",
    kind: "one-shot",
    source: "afterburner",
    // The ignition transient only. The loop above covers everything after it.
    trim: [0, 1.6],
    fadeInSeconds: 0.01,
    fadeOutSeconds: 0.3,
    highpassHz: 28,
    targetRmsDb: -15,
    ceilingDb: -1.5
  },
  {
    id: "flyby-near",
    kind: "one-shot",
    source: "f16-takeoff",
    // The file's second pass, which is 4 dB hotter and closer than its first.
    trim: [36.5, 46.5],
    fadeInSeconds: 0.5,
    fadeOutSeconds: 2,
    highpassHz: 45,
    targetRmsDb: -18
  },
  {
    id: "flyby-far",
    kind: "one-shot",
    source: "flyby-synth",
    // A 12-second Doppler arc through the closest point at 21.8 s. The source
    // runs 55 seconds because it starts inaudible; the approach only becomes
    // useful about six seconds out.
    trim: [16.5, 29],
    fadeInSeconds: 1,
    fadeOutSeconds: 2.5,
    highpassHz: 40,
    targetRmsDb: -20
  },
  {
    id: "pass-overhead",
    kind: "one-shot",
    source: "overhead",
    trim: [8.8, 15],
    fadeInSeconds: 0.3,
    fadeOutSeconds: 1.2,
    highpassHz: 70,
    targetRmsDb: -17
  },
  {
    id: "spool-down",
    kind: "one-shot",
    source: "spool-down",
    // The recording never actually stops — it holds the same turbine whine for
    // its full nine seconds and then ends. The long fade is the shutdown; it
    // is added here rather than left to the runtime so the asset means what
    // its name says.
    trim: [0, 9.4],
    fadeInSeconds: 0.15,
    fadeOutSeconds: 3,
    highpassHz: 35,
    targetRmsDb: -19
  }
];

function run(command, args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    const out = [];
    const err = [];
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new Error(`${command} exited ${code}: ${Buffer.concat(err).toString().slice(-800)}`));
    });
    if (input) child.stdin.end(input);
    else child.stdin.end();
  });
}

async function decode(file, channels) {
  const raw = await run("ffmpeg", [
    "-v", "error",
    "-i", file,
    "-ac", String(channels),
    "-ar", String(SAMPLE_RATE),
    "-f", "f32le",
    "-"
  ]);
  const samples = new Float32Array(raw.buffer, raw.byteOffset, Math.floor(raw.length / 4));
  return deinterleave(Float32Array.from(samples), channels);
}

async function encodeMp3(planes, outPath) {
  const packed = Buffer.from(interleave(planes).buffer);
  await run("ffmpeg", [
    "-v", "error",
    "-y",
    "-f", "f32le",
    "-ar", String(SAMPLE_RATE),
    "-ac", String(planes.length),
    "-i", "pipe:0",
    "-codec:a", "libmp3lame",
    "-b:a", "112k",
    outPath
  ], packed);
}

async function buildLoop(recipe, sourceDir, outDir) {
  const source = SOURCES[recipe.source];
  let planes = toMono(await decode(path.join(sourceDir, source.file), 2));
  if (recipe.highpassHz) planes = highpass(planes, SAMPLE_RATE, recipe.highpassHz);
  if (recipe.lowpassHz) planes = lowpass(planes, SAMPLE_RATE, recipe.lowpassHz);

  const needSeconds = recipe.loopSeconds + recipe.fadeSeconds;
  const found = steadiestWindow(
    planes[0],
    SAMPLE_RATE,
    needSeconds,
    recipe.search[0] * SAMPLE_RATE,
    recipe.search[1] * SAMPLE_RATE - needSeconds * SAMPLE_RATE
  );
  const region = slice(planes, found.startFrame, found.startFrame + needSeconds * SAMPLE_RATE);
  let loop = loopCrossfade(
    region,
    Math.round(recipe.loopSeconds * SAMPLE_RATE),
    Math.round(recipe.fadeSeconds * SAMPLE_RATE)
  );
  loop = normalize(loop, recipe.targetRmsDb, recipe.ceilingDb ?? -1);

  const file = `${recipe.id}.wav`;
  const bytes = encodeWav(loop, SAMPLE_RATE);
  await writeFile(path.join(outDir, file), bytes);
  return {
    entry: {
      id: recipe.id,
      file,
      kind: "loop",
      channels: 1,
      sampleRate: SAMPLE_RATE,
      durationSeconds: Number((loop[0].length / SAMPLE_RATE).toFixed(3)),
      rmsDb: Number(gainToDb(rms(loop[0])).toFixed(1)),
      peakDb: Number(gainToDb(peak(loop)).toFixed(1)),
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex").slice(0, 16),
      source: source.file,
      credit: source.credit,
      cut: {
        fromSeconds: Number((found.startFrame / SAMPLE_RATE).toFixed(2)),
        searchedSeconds: recipe.search,
        loopDeviationDb: Number(found.deviationDb.toFixed(2))
      }
    },
    log: `  ${recipe.id.padEnd(19)} loop  ${(loop[0].length / SAMPLE_RATE).toFixed(2)}s @ ${(found.startFrame / SAMPLE_RATE).toFixed(2)}s  steadiness ±${found.deviationDb.toFixed(2)} dB`
  };
}

async function buildOneShot(recipe, sourceDir, outDir) {
  const source = SOURCES[recipe.source];
  let planes = await decode(path.join(sourceDir, source.file), 2);
  planes = slice(planes, recipe.trim[0] * SAMPLE_RATE, recipe.trim[1] * SAMPLE_RATE);
  if (recipe.highpassHz) planes = highpass(planes, SAMPLE_RATE, recipe.highpassHz);
  fadeIn(planes, Math.round(recipe.fadeInSeconds * SAMPLE_RATE));
  fadeOut(planes, Math.round(recipe.fadeOutSeconds * SAMPLE_RATE));
  planes = normalize(planes, recipe.targetRmsDb, recipe.ceilingDb ?? -1);

  const file = `${recipe.id}.mp3`;
  const outPath = path.join(outDir, file);
  await encodeMp3(planes, outPath);
  const { size } = await import("node:fs").then((fs) => fs.promises.stat(outPath));
  const bytes = await import("node:fs").then((fs) => fs.promises.readFile(outPath));
  return {
    entry: {
      id: recipe.id,
      file,
      kind: "one-shot",
      channels: 2,
      sampleRate: SAMPLE_RATE,
      durationSeconds: Number((planes[0].length / SAMPLE_RATE).toFixed(3)),
      rmsDb: Number(gainToDb(rms(toMono(planes.map((p) => p.slice()))[0])).toFixed(1)),
      peakDb: Number(gainToDb(peak(planes)).toFixed(1)),
      bytes: size,
      sha256: createHash("sha256").update(bytes).digest("hex").slice(0, 16),
      source: source.file,
      credit: source.credit,
      cut: { fromSeconds: recipe.trim[0], toSeconds: recipe.trim[1] }
    },
    log: `  ${recipe.id.padEnd(19)} shot  ${(planes[0].length / SAMPLE_RATE).toFixed(2)}s  ${(size / 1024).toFixed(0)} KB`
  };
}

async function main() {
  const args = Object.fromEntries(
    process.argv.slice(2).map((arg) => {
      const [key, value = "true"] = arg.replace(/^--/, "").split("=");
      return [key, value];
    })
  );
  const sourceDir = path.resolve(args["source-dir"] ?? ".");
  const outDir = path.resolve(args.out ?? "public/audio");
  await mkdir(outDir, { recursive: true });

  console.log(`Jet Legends audio build\n  sources ${sourceDir}\n  output  ${outDir}\n`);
  const entries = [];
  let total = 0;
  for (const recipe of RECIPES) {
    const built =
      recipe.kind === "loop"
        ? await buildLoop(recipe, sourceDir, outDir)
        : await buildOneShot(recipe, sourceDir, outDir);
    entries.push(built.entry);
    total += built.entry.bytes;
    console.log(built.log);
  }

  const manifest = {
    generatedBy: "scripts/audio/build-audio-assets.mjs",
    sampleRate: SAMPLE_RATE,
    totalBytes: total,
    assets: entries
  };
  await writeFile(path.join(outDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`\n  ${entries.length} assets, ${(total / 1024).toFixed(0)} KB total`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
