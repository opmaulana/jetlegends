/**
 * DEV-only arm for the fallback population query.
 *
 * `useLegacyQuery` restores the object-materializing path so the aggregate
 * count can be A/B'd in interleaved cell positions, and `verify` runs both and
 * records mismatches. Both are forced off outside DEV: the aggregate query is
 * production policy, and a stray storage key must not be able to reinstate a
 * ~200k-identity traversal per road tile in a shipped build.
 */
export const localCountArm = { useLegacyQuery: false, verify: false };

export function readLocalCountArmFromStorage(): void {
  if (!import.meta.env.DEV) {
    localCountArm.useLegacyQuery = false;
    localCountArm.verify = false;
    return;
  }
  try {
    const storage = globalThis.localStorage;
    localCountArm.useLegacyQuery = storage?.getItem("jla.localCountArm") === "legacy";
    localCountArm.verify = storage?.getItem("jla.localCountVerify") === "1";
  } catch {
    localCountArm.useLegacyQuery = false;
    localCountArm.verify = false;
  }
}
