import { describe, expect, it } from "vitest";

// @ts-expect-error server-side world module intentionally has no declaration bundle
import { MemoryObjectStore } from "../../scripts/world/object-store.mjs";
// @ts-expect-error server-side world module intentionally has no declaration bundle
import { MemoryTileStateStore } from "../../scripts/world/tile-state.mjs";
// @ts-expect-error server-side world module intentionally has no declaration bundle
import { WorldWarmCoordinator, WarmQuotaError, tileObjectKey } from "../../scripts/world/warm-coordinator.mjs";
// @ts-expect-error server-side world module intentionally has no declaration bundle
import { encodeSemanticTile, validateSemanticTileBytes } from "../../scripts/world/jlst.mjs";
import { SemanticTileCodec } from "../../src/world/semantic/SemanticTileCodec";

const REVISION = "jl-overture-2026-06-17.0-c1";
const RELEASE = "2026-06-17.0";
const LEVELS = [12, 13, 14];

/** A stand-in for the real Overture compiler, which arrives in Stage 2. */
function makeCompiler({ failFor = new Set<string>(), malformedFor = new Set<string>() } = {}) {
  const calls: string[] = [];
  const compile = async (descriptor: {
    kind: string;
    z: number;
    x: number;
    y: number;
  }) => {
    const key = `${descriptor.kind}:${descriptor.z}/${descriptor.x}/${descriptor.y}`;
    calls.push(key);
    if (failFor.has(key)) throw new Error(`synthetic source failure for ${key}`);
    const address =
      malformedFor.has(key)
        ? { z: descriptor.z, x: descriptor.x + 999, y: descriptor.y }
        : { z: descriptor.z, x: descriptor.x, y: descriptor.y };
    const bytes = encodeSemanticTile({
      schemaVersion: 1,
      tileFormatVersion: 1,
      kind: descriptor.kind,
      address,
      overtureRelease: RELEASE,
      generatedAt: "2026-08-17T00:00:00Z",
      features: [{ id: `${descriptor.kind}-${descriptor.x}-${descriptor.y}` }]
    });
    return { bytes, report: { sourceRecords: 1 } };
  };
  return { compile, calls };
}

function makeCoordinator(
  overrides: Record<string, unknown> = {},
  compiler = makeCompiler()
) {
  const stateStore = new MemoryTileStateStore({ maximumAttempts: 3 });
  const objectStore = new MemoryObjectStore();
  const coordinator = new WorldWarmCoordinator({
    worldRevision: REVISION,
    supportedLevels: LEVELS,
    stateStore,
    objectStore,
    compile: compiler.compile,
    validate: validateSemanticTileBytes,
    logger: { warn: () => {} },
    ...overrides
  });
  return { coordinator, stateStore, objectStore, compiler };
}

const tile = (x: number, y: number, kind = "roads") => ({ kind, z: 13, x, y });

/** The coordinator is untyped JS, so shape its dispositions for the assertions. */
interface TileDisposition {
  disposition: string;
  state?: string;
  buildId?: string;
}
interface Disposition {
  tiles: TileDisposition[];
}

describe("Stage 1b — local missing-to-ready pipeline", () => {
  it("A: takes a tile MISSING -> QUEUED -> BUILDING -> published -> READY and serves bytes", async () => {
    const { coordinator, stateStore, objectStore } = makeCoordinator();
    const descriptor = { worldRevision: REVISION, ...tile(4093, 2724) };

    expect((await stateStore.get(descriptor)).state).toBe("UNKNOWN");
    await stateStore.markMissing(descriptor);
    expect((await stateStore.get(descriptor)).state).toBe("MISSING");

    const warm = await coordinator.requestWarm({ tiles: [tile(4093, 2724)], sessionId: "s1" });
    expect(warm.tiles[0].disposition).toBe("queued");
    expect((await stateStore.get(descriptor)).state).toBe("QUEUED");

    const [result] = await coordinator.drain();
    expect(result.ok).toBe(true);

    const record = await stateStore.get(descriptor);
    expect(record.state).toBe("READY");
    expect(record.digest).toMatch(/^[0-9a-f]{64}$/);

    // The published bytes are fetchable and decode through the *runtime* codec.
    const bytes = await objectStore.get(tileObjectKey(descriptor));
    expect(bytes).not.toBeNull();
    const envelope = SemanticTileCodec.decode(new Uint8Array(bytes!), "roads");
    expect(envelope.address).toEqual({ z: 13, x: 4093, y: 2724 });
    expect(envelope.overtureRelease).toBe(RELEASE);
  });

  it("B: a second request for the same tile is READY with zero recompilation", async () => {
    const { coordinator, compiler } = makeCoordinator();

    await coordinator.requestWarm({ tiles: [tile(1, 1)], sessionId: "s1" });
    await coordinator.drain();
    expect(compiler.calls).toHaveLength(1);

    const second = await coordinator.requestWarm({ tiles: [tile(1, 1)], sessionId: "s2" });
    expect(second.tiles[0].disposition).toBe("already-ready");
    await coordinator.drain();

    // The decisive assertion: the compiler was never invoked again.
    expect(compiler.calls).toHaveLength(1);
    expect(coordinator.stats.alreadyReady).toBe(1);
    expect(coordinator.stats.buildsStarted).toBe(1);

    const availability = await coordinator.describeAvailability({ tiles: [tile(1, 1)] });
    expect(availability.tiles[0].state).toBe("READY");
  });

  it("C: many simultaneous requests for one tile deduplicate to a single build", async () => {
    const { coordinator, compiler } = makeCoordinator();

    // 100 sessions all want Heathrow's tile at once.
    const warms = await Promise.all(
      Array.from({ length: 100 }, (_, index) =>
        coordinator.requestWarm({ tiles: [tile(2, 2)], sessionId: `session-${index}` })
      )
    );
    await coordinator.drain();

    expect(compiler.calls).toHaveLength(1);
    expect(coordinator.stats.buildsEnqueued).toBe(1);
    expect(coordinator.stats.buildsDeduplicated).toBe(99);
    const queued = warms.filter((warm: Disposition) => warm.tiles[0].disposition === "queued");
    expect(queued).toHaveLength(1);
  });

  it("D: an abandoned lease is retried by another worker and still reaches READY", async () => {
    let clock = 1_000;
    const compiler = makeCompiler();
    const { coordinator, stateStore } = makeCoordinator({ now: () => clock }, compiler);
    // Share the clock with the registry so lease expiry is observable.
    (stateStore as unknown as { now: () => number }).now = () => clock;

    const descriptor = { worldRevision: REVISION, ...tile(7, 7) };
    await coordinator.requestWarm({
      tiles: [tile(7, 7)],
      sessionId: "doomed",
      priority: 1
    });
    expect((await stateStore.get(descriptor)).state).toBe("QUEUED");

    // The worker dies: its queue entry is dropped without ever running.
    coordinator.queue.length = 0;
    expect((await stateStore.get(descriptor)).state).toBe("QUEUED");

    // Past the lease, the tile is retryable rather than a permanent zombie.
    clock += 200_000;
    expect((await stateStore.get(descriptor)).state).toBe("FAILED_RETRYABLE");

    const retry = await coordinator.requestWarm({ tiles: [tile(7, 7)], sessionId: "healthy" });
    expect(retry.tiles[0].disposition).toBe("queued");
    const [result] = await coordinator.drain();

    expect(result.ok).toBe(true);
    expect((await stateStore.get(descriptor)).state).toBe("READY");
    expect(compiler.calls).toHaveLength(1);
  });

  it("E: a failed publication never exposes READY", async () => {
    const { coordinator, stateStore, objectStore } = makeCoordinator();
    objectStore.failNextPut = "simulated S3 outage";

    await coordinator.requestWarm({ tiles: [tile(9, 9)], sessionId: "s1" });
    const [result] = await coordinator.drain();

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("publish");
    const record = await stateStore.get({ worldRevision: REVISION, ...tile(9, 9) });
    expect(record.state).toBe("FAILED_RETRYABLE");
    expect(record.state).not.toBe("READY");
    expect(coordinator.stats.publishFailures).toBe(1);

    const availability = await coordinator.describeAvailability({ tiles: [tile(9, 9)] });
    expect(availability.tiles[0].state).toBe("FAILED_RETRYABLE");
  });

  it("E2: malformed compiler output is rejected permanently and never published", async () => {
    const compiler = makeCompiler({ malformedFor: new Set(["roads:13/11/11"]) });
    const { coordinator, stateStore, objectStore } = makeCoordinator({}, compiler);

    await coordinator.requestWarm({ tiles: [tile(11, 11)], sessionId: "s1" });
    const [result] = await coordinator.drain();

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("validation");
    // Address mismatch is not worth retrying: identical inputs reproduce it.
    const record = await stateStore.get({ worldRevision: REVISION, ...tile(11, 11) });
    expect(record.state).toBe("FAILED_PERMANENT");
    expect(objectStore.objects.size).toBe(0);
  });

  it("F: caps addresses per request so a malformed route cannot enqueue a continent", async () => {
    const { coordinator } = makeCoordinator({ quotas: { maximumAddressesPerRequest: 10 } });
    await expect(
      coordinator.requestWarm({
        tiles: Array.from({ length: 40 }, (_, index) => tile(index, 5)),
        sessionId: "greedy"
      })
    ).rejects.toBeInstanceOf(WarmQuotaError);
    expect(coordinator.stats.buildsEnqueued).toBe(0);
  });

  it("F: refuses a request whose geographic extent exceeds the span guard", async () => {
    const { coordinator } = makeCoordinator({ quotas: { maximumRequestSpanDegrees: 2 } });
    // Two tiles on opposite sides of the world.
    await expect(
      coordinator.requestWarm({
        tiles: [
          { kind: "roads", z: 12, x: 10, y: 1000 },
          { kind: "roads", z: 12, x: 4000, y: 1000 }
        ],
        sessionId: "planet"
      })
    ).rejects.toThrow(/capped at 2x2 degrees/);
    expect(coordinator.stats.quotaRejections).toBeGreaterThan(0);
  });

  it("F: bounds outstanding builds per session", async () => {
    const { coordinator } = makeCoordinator({ quotas: { maximumQueuedPerSession: 3 } });
    const warm = await coordinator.requestWarm({
      tiles: Array.from({ length: 8 }, (_, index) => tile(20 + index, 30)),
      sessionId: "s1"
    });
    expect(warm.tiles.filter((t: TileDisposition) => t.disposition === "queued")).toHaveLength(3);
    expect(warm.tiles.filter((t: TileDisposition) => t.disposition === "session-quota-exhausted")).toHaveLength(
      5
    );
  });

  it("F: gives up permanently after the retry budget rather than rebuilding forever", async () => {
    const compiler = makeCompiler({ failFor: new Set(["roads:13/13/13"]) });
    const { coordinator, stateStore } = makeCoordinator({}, compiler);
    const descriptor = { worldRevision: REVISION, ...tile(13, 13) };

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await coordinator.requestWarm({ tiles: [tile(13, 13)], sessionId: `s${attempt}` });
      await coordinator.drain();
    }

    const record = await stateStore.get(descriptor);
    expect(record.state).toBe("FAILED_PERMANENT");
    // Three attempts, not five: the budget stopped it.
    expect(compiler.calls.length).toBeLessThanOrEqual(3);
    expect(coordinator.deadLetter.length).toBeGreaterThan(0);
  });

  it("marks an unsupported zoom level unsupported instead of queueing it", async () => {
    const { coordinator, stateStore, compiler } = makeCoordinator();
    const warm = await coordinator.requestWarm({
      tiles: [{ kind: "roads", z: 3, x: 1, y: 1 }],
      sessionId: "s1"
    });
    expect(warm.tiles[0].disposition).toBe("unsupported-level");
    expect(
      (await stateStore.get({ worldRevision: REVISION, kind: "roads", z: 3, x: 1, y: 1 })).state
    ).toBe("UNSUPPORTED");
    await coordinator.drain();
    expect(compiler.calls).toHaveLength(0);
  });

  it("refuses a floating world revision outright", () => {
    expect(
      () =>
        new WorldWarmCoordinator({
          worldRevision: "latest",
          supportedLevels: LEVELS,
          stateStore: new MemoryTileStateStore(),
          objectStore: new MemoryObjectStore(),
          compile: async () => ({ bytes: new Uint8Array([1]) })
        })
    ).toThrow(/concrete immutable worldRevision/);
  });
});
