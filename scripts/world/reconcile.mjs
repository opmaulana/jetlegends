/**
 * Registry reconciliation.
 *
 * Compiled tiles are immutable and durable; the state registry is not. If the
 * registry is lost, restored from a backup, or rebuilt in a new environment, the
 * objects are still perfectly good — recompiling them would be an expensive way
 * to obtain bytes we already have.
 *
 * Reconciliation is therefore an explicit, authoritative operation that adopts
 * existing objects into the registry. It is NOT a normal publication path:
 * `BUILDING -> READY` remains the only way a build advertises a tile. Adoption
 * marks READY only after verifying, for each object:
 *
 *   - the key parses to a real address under the expected world revision
 *   - the object exists and is readable
 *   - the bytes decode as a valid JLST envelope
 *   - the envelope's own kind/address/release match the key it was found under
 *   - the digest matches recorded metadata where metadata exists
 *
 * Anything that fails is reported and left alone, never adopted.
 */
import { sha256 } from "./object-store.mjs";

const KEY_PATTERN =
  /^semantic\/revisions\/([^/]+)\/([^/]+)\/(\d+)\/(\d+)\/(\d+)\.jlst$/;

export function parseTileObjectKey(key) {
  const match = KEY_PATTERN.exec(key);
  if (!match) return null;
  const [, worldRevision, kind, z, x, y] = match;
  return {
    worldRevision,
    kind,
    z: Number(z),
    x: Number(x),
    y: Number(y)
  };
}

export const RECONCILE_OUTCOMES = Object.freeze({
  ADOPTED: "adopted",
  ALREADY_READY: "already-ready",
  SKIPPED_OTHER_REVISION: "skipped-other-revision",
  UNPARSEABLE_KEY: "unparseable-key",
  MISSING_OBJECT: "missing-object",
  INVALID_ENVELOPE: "invalid-envelope",
  ADDRESS_MISMATCH: "address-mismatch",
  RELEASE_MISMATCH: "release-mismatch",
  DIGEST_MISMATCH: "digest-mismatch",
  REFUSED_TRANSITION: "refused-transition"
});

/**
 * @param {{
 *   worldRevision: string,
 *   overtureRelease: string,
 *   objectStore: object,
 *   stateStore: object,
 *   decode: (bytes: Uint8Array) => object,
 *   prefix?: string,
 *   dryRun?: boolean
 * }} options
 */
export async function reconcileWorldRevision({
  worldRevision,
  overtureRelease,
  objectStore,
  stateStore,
  decode,
  prefix,
  dryRun = false
}) {
  if (!worldRevision || worldRevision === "latest") {
    throw new Error("Reconciliation requires a concrete immutable worldRevision.");
  }
  if (typeof decode !== "function") {
    throw new Error("Reconciliation requires a decode function to validate envelopes.");
  }

  const scanPrefix = prefix ?? `semantic/revisions/${worldRevision}/`;
  const keys = await objectStore.list(scanPrefix);
  const outcomes = [];
  const counts = Object.fromEntries(Object.values(RECONCILE_OUTCOMES).map((value) => [value, 0]));

  for (const key of keys) {
    const record = (outcome, detail) => {
      counts[outcome] += 1;
      outcomes.push({ key, outcome, ...(detail ? { detail } : {}) });
    };

    const descriptor = parseTileObjectKey(key);
    if (!descriptor) {
      record(RECONCILE_OUTCOMES.UNPARSEABLE_KEY);
      continue;
    }
    if (descriptor.worldRevision !== worldRevision) {
      // Another revision's objects are legitimately present (CURRENT/PREVIOUS
      // coexist). They must not be adopted into this revision's registry.
      record(RECONCILE_OUTCOMES.SKIPPED_OTHER_REVISION, descriptor.worldRevision);
      continue;
    }

    const head = await objectStore.head(key);
    if (!head.exists) {
      record(RECONCILE_OUTCOMES.MISSING_OBJECT);
      continue;
    }

    const bytes = await objectStore.get(key);
    if (!bytes) {
      record(RECONCILE_OUTCOMES.MISSING_OBJECT);
      continue;
    }

    const digest = sha256(bytes);
    if (head.digest && head.digest !== digest) {
      // Recorded metadata disagrees with the bytes on disk. Adopting either one
      // would be a guess, so refuse and surface it.
      record(RECONCILE_OUTCOMES.DIGEST_MISMATCH, { recorded: head.digest, actual: digest });
      continue;
    }

    let envelope;
    try {
      envelope = decode(bytes, descriptor.kind);
    } catch (error) {
      record(RECONCILE_OUTCOMES.INVALID_ENVELOPE, error.message);
      continue;
    }

    if (
      !envelope ||
      envelope.address?.z !== descriptor.z ||
      envelope.address?.x !== descriptor.x ||
      envelope.address?.y !== descriptor.y ||
      envelope.kind !== descriptor.kind
    ) {
      record(RECONCILE_OUTCOMES.ADDRESS_MISMATCH, {
        expected: descriptor,
        found: { kind: envelope?.kind, ...(envelope?.address ?? {}) }
      });
      continue;
    }

    if (overtureRelease && envelope.overtureRelease !== overtureRelease) {
      // A tile built from a different Overture release must never be served under
      // this revision; that is precisely the release mixing the design forbids.
      record(RECONCILE_OUTCOMES.RELEASE_MISMATCH, {
        expected: overtureRelease,
        found: envelope.overtureRelease
      });
      continue;
    }

    const existing = await stateStore.get(descriptor);
    if (existing.state === "READY" && existing.digest === digest) {
      record(RECONCILE_OUTCOMES.ALREADY_READY);
      continue;
    }

    if (dryRun) {
      record(RECONCILE_OUTCOMES.ADOPTED, { dryRun: true, digest });
      continue;
    }

    const adopted = await stateStore.adoptReady(descriptor, {
      digest,
      bytes: bytes.byteLength,
      verifiedBy: "reconcileWorldRevision"
    });
    if (!adopted.ok) {
      record(RECONCILE_OUTCOMES.REFUSED_TRANSITION, adopted.reason);
      continue;
    }
    record(adopted.alreadyReady ? RECONCILE_OUTCOMES.ALREADY_READY : RECONCILE_OUTCOMES.ADOPTED, {
      digest
    });
  }

  return {
    worldRevision,
    overtureRelease,
    scanPrefix,
    dryRun,
    objectsScanned: keys.length,
    counts,
    outcomes
  };
}
