/**
 * The small amount of signal processing the audio build needs.
 *
 * Deliberately hand-written rather than pulled from a library: the whole set
 * is four filters and a crossfade over Float32Arrays, and an audio dependency
 * would have to be audited, pinned and shipped to CI for the sake of about a
 * hundred lines. Everything here operates on planar channel arrays — an array
 * of Float32Array, one per channel — because that is what `ffmpeg -f f32le`
 * gives once de-interleaved and what the WAV writer wants back.
 */

/* global Buffer */

/** De-interleave a packed f32 buffer into one Float32Array per channel. */
export function deinterleave(samples, channels) {
  const frames = Math.floor(samples.length / channels);
  const planes = Array.from({ length: channels }, () => new Float32Array(frames));
  for (let frame = 0; frame < frames; frame += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      planes[channel][frame] = samples[frame * channels + channel];
    }
  }
  return planes;
}

export function interleave(planes) {
  const channels = planes.length;
  const frames = planes[0].length;
  const out = new Float32Array(frames * channels);
  for (let frame = 0; frame < frames; frame += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      out[frame * channels + channel] = planes[channel][frame];
    }
  }
  return out;
}

/** Average every channel down to one. Engine beds are mono by design. */
export function toMono(planes) {
  if (planes.length === 1) return planes;
  const frames = planes[0].length;
  const out = new Float32Array(frames);
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0;
    for (const plane of planes) sum += plane[frame];
    out[frame] = sum / planes.length;
  }
  return [out];
}

export function slice(planes, startFrame, endFrame) {
  const from = Math.max(0, Math.floor(startFrame));
  const to = Math.min(planes[0].length, Math.floor(endFrame));
  return planes.map((plane) => plane.slice(from, to));
}

export function rms(plane) {
  let sum = 0;
  for (let i = 0; i < plane.length; i += 1) sum += plane[i] * plane[i];
  return Math.sqrt(sum / Math.max(1, plane.length));
}

export function peak(planes) {
  let max = 0;
  for (const plane of planes) {
    for (let i = 0; i < plane.length; i += 1) {
      const value = Math.abs(plane[i]);
      if (value > max) max = value;
    }
  }
  return max;
}

export const dbToGain = (db) => 10 ** (db / 20);
export const gainToDb = (gain) => 20 * Math.log10(Math.max(gain, 1e-9));

export function applyGain(planes, gain) {
  for (const plane of planes) {
    for (let i = 0; i < plane.length; i += 1) plane[i] *= gain;
  }
  return planes;
}

/**
 * Set the material to a target RMS, then hold a peak ceiling.
 *
 * Loudness-matching by RMS rather than by peak is what lets the three engine
 * beds crossfade into each other without a step in level: peak normalisation
 * would line up their loudest transients and leave their *perceived* levels
 * up to nine decibels apart, which is audible as a lurch every time the
 * throttle crosses a layer boundary.
 */
export function normalize(planes, targetRmsDb, ceilingDb = -1) {
  const current = rms(toMono(planes)[0]);
  if (current > 1e-6) applyGain(planes, dbToGain(targetRmsDb) / current);
  const ceiling = dbToGain(ceilingDb);
  const currentPeak = peak(planes);
  if (currentPeak > ceiling) applyGain(planes, ceiling / currentPeak);
  return planes;
}

/** Transposed direct-form-II biquad, run forwards then backwards (zero phase). */
function biquad(plane, b0, b1, b2, a1, a2) {
  const forward = new Float32Array(plane.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < plane.length; i += 1) {
    const x0 = plane[i];
    const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
    forward[i] = y0;
  }
  x1 = 0;
  x2 = 0;
  y1 = 0;
  y2 = 0;
  const out = new Float32Array(plane.length);
  for (let i = plane.length - 1; i >= 0; i -= 1) {
    const x0 = forward[i];
    const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
    out[i] = y0;
  }
  return out;
}

/**
 * Second-order Butterworth high-pass, applied in both directions.
 *
 * Two reasons it is not optional. Every one of these recordings carries
 * sub-30 Hz handling and wind rumble that no speaker will reproduce but that
 * still eats headroom, so normalisation without it hands several decibels of
 * the mix to inaudible content. And the score's own drone lives at 55 Hz —
 * leaving the recordings' rumble in place puts a wall of untuned noise
 * directly on top of the one musical layer that has to stay legible.
 */
export function highpass(planes, sampleRate, cutoffHz) {
  const w = Math.tan((Math.PI * cutoffHz) / sampleRate);
  const norm = 1 / (1 + Math.SQRT2 * w + w * w);
  const b0 = norm;
  const b1 = -2 * norm;
  const b2 = norm;
  const a1 = 2 * (w * w - 1) * norm;
  const a2 = (1 - Math.SQRT2 * w + w * w) * norm;
  return planes.map((plane) => biquad(plane, b0, b1, b2, a1, a2));
}

export function lowpass(planes, sampleRate, cutoffHz) {
  const w = Math.tan((Math.PI * cutoffHz) / sampleRate);
  const norm = 1 / (1 + Math.SQRT2 * w + w * w);
  const b0 = w * w * norm;
  const b1 = 2 * b0;
  const b2 = b0;
  const a1 = 2 * (w * w - 1) * norm;
  const a2 = (1 - Math.SQRT2 * w + w * w) * norm;
  return planes.map((plane) => biquad(plane, b0, b1, b2, a1, a2));
}

export function fadeIn(planes, frames) {
  const count = Math.min(frames, planes[0].length);
  for (const plane of planes) {
    for (let i = 0; i < count; i += 1) plane[i] *= Math.sin((Math.PI / 2) * (i / count));
  }
  return planes;
}

export function fadeOut(planes, frames) {
  const length = planes[0].length;
  const count = Math.min(frames, length);
  for (const plane of planes) {
    for (let i = 0; i < count; i += 1) {
      plane[length - count + i] *= Math.cos((Math.PI / 2) * (i / count));
    }
  }
  return planes;
}

/**
 * Turn a region into a seamless loop of exactly `loopFrames`.
 *
 * The input must be `loopFrames + fadeFrames` long: the surplus tail is
 * crossfaded back over the head, so the last sample of the result runs into
 * the first the way the recording originally ran into its own continuation.
 * The fade law is equal power (sin/cos, sum of squares = 1) rather than
 * linear, because jet noise in the overlap is uncorrelated — a linear fade
 * would sum two decorrelated signals to 0.707 of their level and put an
 * audible dip at the loop point, which is precisely the artefact that makes a
 * looped engine bed sound like a loop.
 */
export function loopCrossfade(planes, loopFrames, fadeFrames) {
  if (planes[0].length < loopFrames + fadeFrames) {
    throw new Error(
      `loopCrossfade needs ${loopFrames + fadeFrames} frames, got ${planes[0].length}`
    );
  }
  return planes.map((plane) => {
    const out = plane.slice(0, loopFrames);
    for (let i = 0; i < fadeFrames; i += 1) {
      const t = i / fadeFrames;
      const headGain = Math.sin((Math.PI / 2) * t);
      const tailGain = Math.cos((Math.PI / 2) * t);
      out[i] = out[i] * headGain + plane[loopFrames + i] * tailGain;
    }
    return out;
  });
}

/**
 * Find the least dynamic window in a region — the best place to cut a loop.
 *
 * Chosen by the standard deviation of the short-term level in decibels, not of
 * the samples: a loop taken across a swell or a fade breathes once per cycle,
 * and the ear locks onto that period immediately even when the material is
 * otherwise pure noise. Windows quieter than a quarter of the region's own
 * peak are rejected so the search cannot "win" by picking silence, which is
 * always perfectly steady.
 */
export function steadiestWindow(plane, sampleRate, windowSeconds, searchFrom = 0, searchTo = Infinity) {
  const hop = Math.max(1, Math.round(sampleRate * 0.05));
  const windowHops = Math.max(1, Math.round((windowSeconds * sampleRate) / hop));
  const levels = [];
  for (let i = 0; i + hop <= plane.length; i += hop) {
    levels.push(rms(plane.subarray(i, i + hop)));
  }
  const first = Math.max(0, Math.floor(searchFrom / hop));
  const last = Math.min(levels.length - windowHops, Math.floor(searchTo / hop));
  // The silence guard is relative to the *search region*, not the file. A
  // deliberately quiet region — an engine heard from a distance, say — is
  // thirty decibels under the file's own peak, and a whole-file reference
  // rejects every window in it and silently returns the first one instead.
  const loudest = Math.max(...levels.slice(first, last + windowHops), 1e-9);
  let bestStart = first;
  let bestScore = Infinity;
  for (let start = first; start <= last; start += 1) {
    const window = levels.slice(start, start + windowHops);
    const mean = window.reduce((a, b) => a + b, 0) / window.length;
    if (mean < loudest * 0.25) continue;
    const db = window.map((v) => gainToDb(v));
    const dbMean = db.reduce((a, b) => a + b, 0) / db.length;
    const score = Math.sqrt(db.reduce((a, b) => a + (b - dbMean) ** 2, 0) / db.length);
    if (score < bestScore) {
      bestScore = score;
      bestStart = start;
    }
  }
  return { startFrame: bestStart * hop, deviationDb: bestScore };
}

/** 16-bit PCM WAV. Uncompressed on purpose — see the loop note in the builder. */
export function encodeWav(planes, sampleRate) {
  const channels = planes.length;
  const frames = planes[0].length;
  const dataBytes = frames * channels * 2;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write("WAVE", 8, "ascii");
  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * channels * 2, 28);
  buffer.writeUInt16LE(channels * 2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(dataBytes, 40);
  let offset = 44;
  for (let frame = 0; frame < frames; frame += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      const clamped = Math.max(-1, Math.min(1, planes[channel][frame]));
      buffer.writeInt16LE(Math.round(clamped * 32767), offset);
      offset += 2;
    }
  }
  return buffer;
}
