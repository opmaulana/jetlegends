/**
 * The catalogue of built audio assets, and the loader that fetches them.
 *
 * The ids here are the contract between `scripts/audio/build-audio-assets.mjs`
 * and the runtime; `tests/unit/engineVoice.test.ts` asserts that the built
 * manifest still contains exactly this set, at the levels claimed here, so deleting a recipe from the
 * build breaks a test rather than a flight.
 *
 * Loading is deliberately all-or-nothing per asset and never fatal. A missing
 * or undecodable file leaves that voice silent and the rest of the mix intact:
 * the engine falls back to the oscillator model it has always had, and the
 * score is synthesised from scratch anyway, so a failed fetch costs texture
 * rather than sound.
 */

export type AudioAssetId =
  | "engine-idle"
  | "engine-military"
  | "engine-afterburner"
  | "airfield-ambience"
  | "takeoff-roll"
  | "burner-light"
  | "flyby-near"
  | "flyby-far"
  | "pass-overhead"
  | "spool-down";

export interface AudioAssetSpec {
  readonly id: AudioAssetId;
  readonly file: string;
  /** Loops run continuously and are seamless; one-shots are fired and forgotten. */
  readonly kind: "loop" | "one-shot";
  /**
   * Level the asset was built to, in dBFS RMS.
   *
   * Carried into the runtime so a voice can be trimmed relative to the level
   * it was mastered at rather than by a number someone guessed while
   * listening. The engine beds are mastered three decibels apart on purpose —
   * idle, military, afterburner — which is most of the loudness change the
   * throttle needs before any gain is applied at all.
   */
  readonly masteredRmsDb: number;
}

export const AUDIO_ASSETS: readonly AudioAssetSpec[] = [
  { id: "engine-idle", file: "engine-idle.wav", kind: "loop", masteredRmsDb: -21 },
  { id: "engine-military", file: "engine-military.wav", kind: "loop", masteredRmsDb: -18 },
  { id: "engine-afterburner", file: "engine-afterburner.wav", kind: "loop", masteredRmsDb: -15 },
  { id: "airfield-ambience", file: "airfield-ambience.wav", kind: "loop", masteredRmsDb: -27 },
  { id: "takeoff-roll", file: "takeoff-roll.mp3", kind: "one-shot", masteredRmsDb: -18 },
  { id: "burner-light", file: "burner-light.mp3", kind: "one-shot", masteredRmsDb: -16 },
  { id: "flyby-near", file: "flyby-near.mp3", kind: "one-shot", masteredRmsDb: -22.3 },
  { id: "flyby-far", file: "flyby-far.mp3", kind: "one-shot", masteredRmsDb: -20 },
  { id: "pass-overhead", file: "pass-overhead.mp3", kind: "one-shot", masteredRmsDb: -17 },
  { id: "spool-down", file: "spool-down.mp3", kind: "one-shot", masteredRmsDb: -21.7 }
];

export const AUDIO_BASE_PATH = "/audio/";

/**
 * The engine beds, in the order the throttle crosses them.
 *
 * Order matters: it is the ladder the beds are mastered along — three decibels
 * apart, quietest first — and both `EngineVoice` and the test that guards that
 * spacing read the ordering from here rather than restating it.
 */
export const ENGINE_BED_IDS = [
  "engine-idle",
  "engine-military",
  "engine-afterburner"
] as const satisfies readonly AudioAssetId[];

export type EngineBedId = (typeof ENGINE_BED_IDS)[number];

export type AudioAssetTable = Partial<Record<AudioAssetId, AudioBuffer>>;

export interface AudioLoadResult {
  readonly buffers: AudioAssetTable;
  readonly missing: readonly AudioAssetId[];
}

/**
 * Fetch and decode every asset, tolerating any subset going missing.
 *
 * Runs the whole catalogue concurrently — it is under a megabyte and a half in
 * total and the browser will pipeline it — and resolves once every request has
 * settled one way or the other, so a caller can start playing the moment the
 * promise returns without checking each buffer's arrival separately.
 */
export async function loadAudioAssets(
  context: BaseAudioContext,
  basePath: string = AUDIO_BASE_PATH,
  fetchImpl: typeof fetch = fetch
): Promise<AudioLoadResult> {
  const buffers: AudioAssetTable = {};
  const missing: AudioAssetId[] = [];

  await Promise.all(
    AUDIO_ASSETS.map(async (asset) => {
      try {
        const response = await fetchImpl(`${basePath}${asset.file}`);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        buffers[asset.id] = await context.decodeAudioData(await response.arrayBuffer());
      } catch {
        // Not a fault worth surfacing to the player. Every voice that uses a
        // sample has a synthesised fallback or is simply optional texture.
        missing.push(asset.id);
      }
    })
  );

  return { buffers, missing };
}
