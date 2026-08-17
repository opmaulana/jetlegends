import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// @ts-expect-error server-side world module intentionally has no declaration bundle
import { FilesystemObjectStore, MemoryObjectStore, sha256 } from "../../scripts/world/object-store.mjs";
// @ts-expect-error server-side world module intentionally has no declaration bundle
import { MemoryTileStateStore } from "../../scripts/world/tile-state.mjs";
// @ts-expect-error server-side world module intentionally has no declaration bundle
import { decodeSemanticTile, encodeSemanticTile } from "../../scripts/world/jlst.mjs";
// @ts-expect-error server-side world module intentionally has no declaration bundle
import { RECONCILE_OUTCOMES, parseTileObjectKey, reconcileWorldRevision } from "../../scripts/world/reconcile.mjs";

const REVISION = "jl-overture-2026-06-17.0-c1";
const RELEASE = "2026-06-17.0";

function keyFor(kind: string, z: number, x: number, y: number, revision = REVISION) {
  return `semantic/revisions/${revision}/${kind}/${z}/${x}/${y}.jlst`;
}

function tileBytes(
  kind: string,
  z: number,
  x: number,
  y: number,
  { release = RELEASE, address }: { release?: string; address?: object } = {}
) {
  return encodeSemanticTile({
    schemaVersion: 1,
    tileFormatVersion: 1,
    kind,
    address: address ?? { z, x, y },
    overtureRelease: release,
    generatedAt: "2026-08-17T00:00:00Z",
    features: [{ id: `${kind}-${x}-${y}` }]
  });
}

async function reconcile(objectStore: object, stateStore: object, extra: object = {}) {
  return reconcileWorldRevision({
    worldRevision: REVISION,
    overtureRelease: RELEASE,
    objectStore,
    stateStore,
    decode: decodeSemanticTile,
    ...extra
  });
}

describe("world revision reconciliation", () => {
  it("parses and rejects object keys", () => {
    expect(parseTileObjectKey(keyFor("roads", 13, 4093, 2724))).toEqual({
      worldRevision: REVISION,
      kind: "roads",
      z: 13,
      x: 4093,
      y: 2724
    });
    expect(parseTileObjectKey("semantic/revisions/rev/roads/13/1/1.json")).toBeNull();
    expect(parseTileObjectKey("nonsense")).toBeNull();
  });

  it("adopts existing verified objects into an empty registry without recompiling", async () => {
    // The scenario this exists for: the objects survived, the registry did not.
    const objectStore = new MemoryObjectStore();
    const stateStore = new MemoryTileStateStore();
    for (const [x, y] of [
      [1, 1],
      [1, 2],
      [2, 1]
    ]) {
      const bytes = tileBytes("roads", 13, x, y);
      await objectStore.put(keyFor("roads", 13, x, y), bytes, { worldRevision: REVISION });
    }

    expect((await stateStore.summary()).entries).toBe(0);

    const report = await reconcile(objectStore, stateStore);

    expect(report.objectsScanned).toBe(3);
    expect(report.counts[RECONCILE_OUTCOMES.ADOPTED]).toBe(3);
    for (const [x, y] of [
      [1, 1],
      [1, 2],
      [2, 1]
    ]) {
      const record = await stateStore.get({ worldRevision: REVISION, kind: "roads", z: 13, x, y });
      expect(record.state).toBe("READY");
      expect(record.digest).toMatch(/^[0-9a-f]{64}$/);
      expect(record.reconciledBy).toBe("reconcileWorldRevision");
    }
  });

  it("is idempotent", async () => {
    const objectStore = new MemoryObjectStore();
    const stateStore = new MemoryTileStateStore();
    await objectStore.put(keyFor("roads", 13, 5, 5), tileBytes("roads", 13, 5, 5), {
      worldRevision: REVISION
    });

    const first = await reconcile(objectStore, stateStore);
    const second = await reconcile(objectStore, stateStore);

    expect(first.counts[RECONCILE_OUTCOMES.ADOPTED]).toBe(1);
    expect(second.counts[RECONCILE_OUTCOMES.ADOPTED]).toBe(0);
    expect(second.counts[RECONCILE_OUTCOMES.ALREADY_READY]).toBe(1);
  });

  it("never adopts another revision's objects", async () => {
    const objectStore = new MemoryObjectStore();
    const stateStore = new MemoryTileStateStore();
    const otherRevision = "jl-overture-2026-07-22.0-c1";
    await objectStore.put(
      keyFor("roads", 13, 6, 6, otherRevision),
      tileBytes("roads", 13, 6, 6),
      { worldRevision: otherRevision }
    );

    // Scan the shared prefix so both revisions' objects are visible.
    const report = await reconcile(objectStore, stateStore, { prefix: "semantic/revisions/" });

    expect(report.counts[RECONCILE_OUTCOMES.SKIPPED_OTHER_REVISION]).toBe(1);
    expect(report.counts[RECONCILE_OUTCOMES.ADOPTED]).toBe(0);
    expect(
      (await stateStore.get({ worldRevision: REVISION, kind: "roads", z: 13, x: 6, y: 6 })).state
    ).toBe("UNKNOWN");
  });

  it("refuses a tile compiled from a different Overture release", async () => {
    const objectStore = new MemoryObjectStore();
    const stateStore = new MemoryTileStateStore();
    await objectStore.put(
      keyFor("roads", 13, 7, 7),
      tileBytes("roads", 13, 7, 7, { release: "2026-01-01.0" }),
      { worldRevision: REVISION }
    );

    const report = await reconcile(objectStore, stateStore);

    expect(report.counts[RECONCILE_OUTCOMES.RELEASE_MISMATCH]).toBe(1);
    expect(
      (await stateStore.get({ worldRevision: REVISION, kind: "roads", z: 13, x: 7, y: 7 })).state
    ).toBe("UNKNOWN");
  });

  it("refuses a tile whose envelope address disagrees with its key", async () => {
    const objectStore = new MemoryObjectStore();
    const stateStore = new MemoryTileStateStore();
    await objectStore.put(
      keyFor("roads", 13, 8, 8),
      tileBytes("roads", 13, 8, 8, { address: { z: 13, x: 999, y: 8 } }),
      { worldRevision: REVISION }
    );

    const report = await reconcile(objectStore, stateStore);

    expect(report.counts[RECONCILE_OUTCOMES.ADDRESS_MISMATCH]).toBe(1);
    expect(
      (await stateStore.get({ worldRevision: REVISION, kind: "roads", z: 13, x: 8, y: 8 })).state
    ).toBe("UNKNOWN");
  });

  it("refuses undecodable bytes", async () => {
    const objectStore = new MemoryObjectStore();
    const stateStore = new MemoryTileStateStore();
    await objectStore.put(keyFor("roads", 13, 9, 9), Buffer.from("not a jlst tile"), {
      worldRevision: REVISION
    });

    const report = await reconcile(objectStore, stateStore);

    expect(report.counts[RECONCILE_OUTCOMES.INVALID_ENVELOPE]).toBe(1);
  });

  it("refuses bytes whose digest disagrees with recorded metadata", async () => {
    const objectStore = new MemoryObjectStore();
    const stateStore = new MemoryTileStateStore();
    const key = keyFor("roads", 13, 10, 10);
    await objectStore.put(key, tileBytes("roads", 13, 10, 10), { worldRevision: REVISION });
    // Corrupt the recorded digest so metadata and bytes disagree.
    objectStore.objects.get(key)!.digest = sha256(Buffer.from("different"));

    const report = await reconcile(objectStore, stateStore);

    expect(report.counts[RECONCILE_OUTCOMES.DIGEST_MISMATCH]).toBe(1);
  });

  it("reports without mutating under dryRun", async () => {
    const objectStore = new MemoryObjectStore();
    const stateStore = new MemoryTileStateStore();
    await objectStore.put(keyFor("roads", 13, 12, 12), tileBytes("roads", 13, 12, 12), {
      worldRevision: REVISION
    });

    const report = await reconcile(objectStore, stateStore, { dryRun: true });

    expect(report.counts[RECONCILE_OUTCOMES.ADOPTED]).toBe(1);
    expect((await stateStore.summary()).entries).toBe(0);
  });

  it("requires a concrete revision", async () => {
    await expect(
      reconcileWorldRevision({
        worldRevision: "latest",
        overtureRelease: RELEASE,
        objectStore: new MemoryObjectStore(),
        stateStore: new MemoryTileStateStore(),
        decode: decodeSemanticTile
      })
    ).rejects.toThrow(/concrete immutable worldRevision/);
  });
});

describe("filesystem object store", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "jl-world-store-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("publishes atomically, verifies the read-back and records metadata", async () => {
    const store = new FilesystemObjectStore({ root });
    const bytes = tileBytes("roads", 13, 3, 3);
    const key = keyFor("roads", 13, 3, 3);

    const published = await store.put(key, bytes, { worldRevision: REVISION });

    expect(published.verified).toBe(true);
    expect(published.digest).toBe(sha256(bytes));
    const head = await store.head(key);
    expect(head.exists).toBe(true);
    expect(head.digest).toBe(published.digest);
    expect(head.worldRevision).toBe(REVISION);
    expect(Buffer.from((await store.get(key))!).equals(Buffer.from(bytes))).toBe(true);
  });

  it("reports a missing object rather than throwing", async () => {
    const store = new FilesystemObjectStore({ root });
    expect(await store.head(keyFor("roads", 13, 1, 1))).toEqual({ exists: false });
    expect(await store.get(keyFor("roads", 13, 1, 1))).toBeNull();
  });

  it("refuses keys that would escape the store root", async () => {
    const store = new FilesystemObjectStore({ root });
    for (const key of ["../escape.jlst", "/absolute.jlst", "a/../../b.jlst"]) {
      await expect(store.put(key, Buffer.from("x"))).rejects.toThrow(/Refusing/);
    }
  });

  it("omits metadata sidecars and staging files from listings", async () => {
    const store = new FilesystemObjectStore({ root });
    await store.put(keyFor("roads", 13, 4, 4), tileBytes("roads", 13, 4, 4), {
      worldRevision: REVISION
    });
    await writeFile(join(root, "semantic", "stray.staging-1-2"), "junk");

    const keys = await store.list("semantic/");

    expect(keys).toEqual([keyFor("roads", 13, 4, 4)]);
  });

  it("reconciles from a real filesystem store end to end", async () => {
    const store = new FilesystemObjectStore({ root });
    const stateStore = new MemoryTileStateStore();
    await store.put(keyFor("buildings", 13, 20, 20), tileBytes("buildings", 13, 20, 20), {
      worldRevision: REVISION
    });

    const report = await reconcile(store, stateStore);

    expect(report.counts[RECONCILE_OUTCOMES.ADOPTED]).toBe(1);
    expect(
      (await stateStore.get({ worldRevision: REVISION, kind: "buildings", z: 13, x: 20, y: 20 }))
        .state
    ).toBe("READY");
  });
});
