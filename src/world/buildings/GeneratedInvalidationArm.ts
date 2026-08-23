/**
 * DEV-only arm for generated refresh scheduling.
 *
 * `forceGlobalRefresh` restores the original wave — every active roadFeature
 * key re-enqueued on any mutation — so exact local invalidation can be A/B'd
 * against it and used as a golden oracle in a live capture. `verify` runs the
 * local dirty set alongside the global wave and records any region the local
 * path left clean while the wave changed its output, which is the only failure
 * mode that matters: a false negative.
 *
 * Both are forced off outside DEV. The wave is precisely what this work
 * removes, and a stray storage key must not be able to reinstate a whole-world
 * generated re-evaluation in a shipped build.
 */
export const generatedInvalidationArm = { forceGlobalRefresh: false, verify: false };

export function readGeneratedInvalidationArmFromStorage(): void {
  if (!import.meta.env.DEV) {
    generatedInvalidationArm.forceGlobalRefresh = false;
    generatedInvalidationArm.verify = false;
    return;
  }
  try {
    const storage = globalThis.localStorage;
    generatedInvalidationArm.forceGlobalRefresh =
      storage?.getItem("jla.generatedInvalidationArm") === "global";
    generatedInvalidationArm.verify = storage?.getItem("jla.generatedInvalidationVerify") === "1";
  } catch {
    generatedInvalidationArm.forceGlobalRefresh = false;
    generatedInvalidationArm.verify = false;
  }
}
