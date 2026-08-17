import { describe, expect, it } from "vitest";

// @ts-expect-error server-side world module intentionally has no declaration bundle
import { WorldRevision, WorldRevisionError, composeWorldRevision, mayCompile, mayServe, maySelectForNewSession } from "../../scripts/world/world-revision.mjs";
// @ts-expect-error server-side world module intentionally has no declaration bundle
import { WorldWarmCoordinator } from "../../scripts/world/warm-coordinator.mjs";
// @ts-expect-error server-side world module intentionally has no declaration bundle
import { MemoryTileStateStore } from "../../scripts/world/tile-state.mjs";
// @ts-expect-error server-side world module intentionally has no declaration bundle
import { MemoryObjectStore } from "../../scripts/world/object-store.mjs";
// @ts-expect-error server-side world module intentionally has no declaration bundle
import { encodeSemanticTile } from "../../scripts/world/jlst.mjs";

const JULY = "2026-07-22.0";
const JUNE = "2026-06-17.0";

function revision(overrides: Record<string, unknown> = {}) {
  return new WorldRevision({
    worldRevision: composeWorldRevision({ overtureRelease: JULY, compilerVersion: "c1" }),
    overtureRelease: JULY,
    overtureSchemaVersion: "1.18.0",
    compilerVersion: "c1",
    supportedLevels: [12, 13, 14],
    ...overrides
  });
}

describe("world revision lifecycle", () => {
  it("composes an identity from everything that can change tile bytes", () => {
    expect(composeWorldRevision({ overtureRelease: JULY, compilerVersion: "c1" })).toBe(
      "jl-overture-2026-07-22.0-c1"
    );
    // A compiler change must produce a different revision, not silently reuse one.
    expect(composeWorldRevision({ overtureRelease: JULY, compilerVersion: "c2" })).not.toBe(
      composeWorldRevision({ overtureRelease: JULY, compilerVersion: "c1" })
    );
    expect(() => composeWorldRevision({ overtureRelease: "latest", compilerVersion: "c1" })).toThrow(
      /concrete Overture release/
    );
  });

  it("serves and compiles while ACTIVE_BUILDABLE", () => {
    const active = revision();
    expect(active.lifecycle).toBe("ACTIVE_BUILDABLE");
    expect(active.mayCompile).toBe(true);
    expect(active.mayServe).toBe(true);
    expect(maySelectForNewSession(active.lifecycle)).toBe(true);
    expect(active.assertCompilable(JULY)).toBe(true);
  });

  it("becomes CACHE_ONLY when its pinned release disappears upstream", () => {
    // Exactly the situation Overture created by pruning the June release.
    const june = revision({
      worldRevision: composeWorldRevision({ overtureRelease: JUNE, compilerVersion: "c1" }),
      overtureRelease: JUNE
    });
    expect(june.mayCompile).toBe(true);

    const observed = june.withObservedUpstream({ availableReleases: [JULY] });

    expect(observed.lifecycle).toBe("CACHE_ONLY");
    // Compiled tiles remain perfectly good...
    expect(observed.mayServe).toBe(true);
    // ...but new areas can no longer be materialised under this revision.
    expect(observed.mayCompile).toBe(false);
    expect(maySelectForNewSession(observed.lifecycle)).toBe(false);
  });

  it("refuses to compile under CACHE_ONLY, naming the migration path", () => {
    const cacheOnly = revision({ lifecycle: "CACHE_ONLY" });
    expect(() => cacheOnly.assertCompilable(JULY)).toThrow(WorldRevisionError);
    expect(() => cacheOnly.assertCompilable(JULY)).toThrow(/CACHE_ONLY and cannot compile/);
    expect(() => cacheOnly.assertCompilable(JULY)).toThrow(/migrate to the current buildable revision/);
  });

  it("never compiles an old revision from a newer release", () => {
    // The subtlest available failure: build from whatever Overture publishes now
    // and file it under the old revision. That mixes two releases under one
    // immutable identity.
    const june = revision({
      worldRevision: composeWorldRevision({ overtureRelease: JUNE, compilerVersion: "c1" }),
      overtureRelease: JUNE
    });
    expect(() => june.assertCompilable(JULY)).toThrow(/never mixes releases/);
    expect(() => june.assertCompilable(JULY)).toThrow(/pinned to Overture 2026-06-17\.0/);
    expect(june.assertCompilable(JUNE)).toBe(true);
  });

  it("recovers to ACTIVE_BUILDABLE if the release reappears", () => {
    const cacheOnly = revision({ lifecycle: "CACHE_ONLY" });
    const observed = cacheOnly.withObservedUpstream({ availableReleases: [JULY] });
    expect(observed.lifecycle).toBe("ACTIVE_BUILDABLE");
    expect(observed.mayCompile).toBe(true);
  });

  it("keeps RETIRED sticky and out of new sessions", () => {
    const retired = revision().withObservedUpstream({ availableReleases: [JULY], retired: true });
    expect(retired.lifecycle).toBe("RETIRED");
    expect(maySelectForNewSession(retired.lifecycle)).toBe(false);
    expect(mayServe(retired.lifecycle)).toBe(false);
    expect(mayCompile(retired.lifecycle)).toBe(false);
    // Still retired even when the source is present.
    expect(retired.withObservedUpstream({ availableReleases: [JULY] }).lifecycle).toBe("RETIRED");
  });

  it("rejects a floating or unknown identity", () => {
    expect(() => revision({ worldRevision: "latest" })).toThrow(/concrete immutable worldRevision/);
    expect(() => revision({ overtureRelease: "latest" })).toThrow(/concrete Overture release/);
    expect(() => revision({ lifecycle: "SOMETIMES" })).toThrow(/Unknown revision lifecycle/);
    expect(() => revision({ compilerVersion: "" })).toThrow(/compilerVersion is required/);
  });

  it("round-trips through JSON so the lifecycle can be persisted", () => {
    const json = revision({ stacCatalogUrl: "https://stac.overturemaps.org/catalog.json" }).toJSON();
    const restored = new WorldRevision(json);
    expect(restored.toJSON()).toEqual(json);
    expect(restored.overtureSchemaVersion).toBe("1.18.0");
    expect(restored.stacCatalogUrl).toBe("https://stac.overturemaps.org/catalog.json");
  });
});

describe("warm coordinator honours revision lifecycle", () => {
  it("refuses to compile a missing tile under CACHE_ONLY but still serves READY", async () => {
    const stateStore = new MemoryTileStateStore();
    const objectStore = new MemoryObjectStore();
    const calls: string[] = [];
    const compile = async (descriptor: { kind: string; z: number; x: number; y: number }) => {
      calls.push(`${descriptor.z}/${descriptor.x}/${descriptor.y}`);
      return {
        bytes: encodeSemanticTile({
          schemaVersion: 1,
          tileFormatVersion: 1,
          kind: descriptor.kind,
          address: { z: descriptor.z, x: descriptor.x, y: descriptor.y },
          overtureRelease: JULY,
          generatedAt: "2026-08-17T00:00:00Z",
          features: []
        })
      };
    };

    const buildable = revision();
    const coordinator = new WorldWarmCoordinator({
      worldRevision: buildable.worldRevision,
      revision: buildable,
      supportedLevels: [13],
      stateStore,
      objectStore,
      compile,
      logger: { warn: () => {} }
    });

    // Compile one tile while the revision is still buildable.
    await coordinator.requestWarm({ tiles: [{ kind: "roads", z: 13, x: 1, y: 1 }], sessionId: "s1" });
    await coordinator.drain();
    expect(calls).toHaveLength(1);

    // Upstream prunes the pinned release.
    const cacheOnly = buildable.withObservedUpstream({ availableReleases: ["2027-01-01.0"] });
    expect(cacheOnly.lifecycle).toBe("CACHE_ONLY");
    coordinator.revision = cacheOnly;

    const warm = await coordinator.requestWarm({
      tiles: [
        { kind: "roads", z: 13, x: 1, y: 1 }, // already READY
        { kind: "roads", z: 13, x: 2, y: 2 } // never compiled
      ],
      sessionId: "s2"
    });
    await coordinator.drain();

    expect(warm.lifecycle).toBe("CACHE_ONLY");
    const byTile = Object.fromEntries(
      warm.tiles.map((t: { x: number; disposition: string }) => [t.x, t.disposition])
    );
    // The compiled tile still serves; the missing one is refused, not built.
    expect(byTile[1]).toBe("already-ready");
    expect(byTile[2]).toBe("revision-not-buildable");
    expect(calls).toHaveLength(1);
    expect(coordinator.stats.revisionNotBuildable).toBe(1);
    expect(
      (await stateStore.get({ worldRevision: cacheOnly.worldRevision, kind: "roads", z: 13, x: 2, y: 2 }))
        .state
    ).not.toBe("READY");
  });
});
