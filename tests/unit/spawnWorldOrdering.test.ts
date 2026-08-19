import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  spawnNearFieldAddresses,
  warmSpawnWorld
} from "../../src/world/semantic/SpawnWorldCoordinator";
import { WorldTileAvailability } from "../../src/world/semantic/WorldTileAvailability";
import { webMercatorTileFor } from "../../src/world/semantic/SemanticWorld";

/**
 * Regression cover for the Stage-3A spawn-gate ordering defect.
 *
 * The near-field gate ran before the aeroplane had been seated. `FloatingOrigin`
 * is constructed over JFK, and the observer only converges on the airframe once
 * flight frames are running, so the gate asked the availability service about
 * New York and then reported the certified London world `degraded`. Worse, the
 * gate existed only on the boot path — a departure chosen from the menu goes
 * through `teleportToAirport`, which had no gate at all.
 *
 * The coordinate and bounding semantics are covered behaviourally below. The
 * ordering itself lives inside `Game`, which pulls in THREE, Cesium and the
 * whole scene graph and is not constructible under Vitest, so it is guarded
 * structurally against the sequence in the source. That is a weaker check than
 * a behavioural one and is written to fail loudly if the anchors move.
 */

const GAME_SOURCE = readFileSync(
  fileURLToPath(new URL("../../src/game/Game.ts", import.meta.url)),
  "utf8"
);

/** Body of a method, from its signature to the next top-level member. */
function methodBody(source: string, signature: string): string {
  const start = source.indexOf(signature);
  expect(start, `anchor not found: ${signature}`).toBeGreaterThan(-1);
  const next = source.indexOf("\n  private ", start + signature.length);
  const end = next === -1 ? source.length : next;
  return source.slice(start, end);
}

const JFK = { latitude: 40.6413, longitude: -73.7781 };
const EGLL = { latitude: 51.4706, longitude: -0.4619 };
const EHRD = { latitude: 51.9569, longitude: 4.4372 };

/**
 * Availability that only knows the certified corridor: the ring around EGLL and
 * the ring around EHRD are READY, everything else — JFK included — is MISSING.
 */
function corridorAvailability(latencyMs = 0) {
  const ready = new Set<string>();
  for (const point of [EGLL, EHRD]) {
    const here = webMercatorTileFor(point.latitude, point.longitude, 13);
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        for (const kind of ["roads", "buildings"]) {
          ready.add(`${kind}:13/${here.x + dx}/${here.y + dy}`);
        }
      }
    }
  }
  const asked: { kind: string; z: number; x: number; y: number }[] = [];
  const availability = new WorldTileAvailability({
    endpoint: { url: "https://world.test/availability", maximumBatch: 128 },
    worldRevision: "jl-overture-2026-07-22.0-c1",
    fetchImpl: (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        tiles: { kind: string; z: number; x: number; y: number }[];
      };
      asked.push(...body.tiles);
      if (latencyMs > 0) await new Promise((resolve) => setTimeout(resolve, latencyMs));
      return {
        ok: true,
        json: async () => ({
          worldRevision: "jl-overture-2026-07-22.0-c1",
          tiles: body.tiles.map((tile) => ({
            ...tile,
            state: ready.has(`${tile.kind}:${tile.z}/${tile.x}/${tile.y}`) ? "READY" : "MISSING"
          }))
        })
      };
    }) as unknown as typeof fetch
  });
  return { availability, asked };
}

describe("spawn gate warms the intended spawn, not the pre-launch observer", () => {
  it("warms the departure field rather than the default origin the camera starts at", async () => {
    // The exact defect: the pre-launch observer is still over JFK while the
    // flight is meant to begin at Heathrow.
    const stale = corridorAvailability();
    const staleResult = await warmSpawnWorld({
      ...JFK,
      zoom: 13,
      availability: stale.availability
    });
    expect(staleResult.outcome).toBe("degraded");
    expect(staleResult.ready).toBe(0);

    const intended = corridorAvailability();
    const result = await warmSpawnWorld({
      ...EGLL,
      zoom: 13,
      availability: intended.availability
    });
    expect(result.outcome).toBe("ready");
    expect(result.ready).toBe(18);
    // The warmed coordinates are reported, so QA can assert the position rather
    // than infer it from the outcome.
    expect(result.latitude).toBeCloseTo(EGLL.latitude, 4);
    expect(result.longitude).toBeCloseTo(EGLL.longitude, 4);
  });

  it("is airport-agnostic: another field warms its own spawn", async () => {
    const { availability, asked } = corridorAvailability();
    const result = await warmSpawnWorld({ ...EHRD, zoom: 13, availability });

    expect(result.outcome).toBe("ready");
    expect(result.latitude).toBeCloseTo(EHRD.latitude, 4);
    expect(result.longitude).toBeCloseTo(EHRD.longitude, 4);

    // Nothing in the gate resolves toward Heathrow when Rotterdam is the spawn.
    const egll = webMercatorTileFor(EGLL.latitude, EGLL.longitude, 13);
    expect(asked.some((tile) => tile.x === egll.x && tile.y === egll.y)).toBe(false);
  });

  it("degrades within its bound instead of holding the player on a loading screen", async () => {
    const { availability } = corridorAvailability(200);
    const started = Date.now();
    const result = await warmSpawnWorld({
      ...EGLL,
      zoom: 13,
      availability,
      timeoutMs: 20
    });
    expect(result.outcome).toBe("degraded");
    expect(result.reason).toContain("did not resolve");
    expect(Date.now() - started).toBeLessThan(150);
  });

  it("gates one ring, never the route", async () => {
    const { availability, asked } = corridorAvailability();
    await warmSpawnWorld({ ...EGLL, zoom: 13, availability });

    // Nine addresses across two kinds. A route-wide preload would be hundreds.
    expect(spawnNearFieldAddresses(EGLL.latitude, EGLL.longitude, 13)).toHaveLength(9);
    expect(asked).toHaveLength(18);
    // In particular the destination end of the corridor is not touched at spawn.
    const ehrd = webMercatorTileFor(EHRD.latitude, EHRD.longitude, 13);
    expect(asked.some((tile) => tile.x === ehrd.x && tile.y === ehrd.y)).toBe(false);
  });
});

describe("spawn gate ordering in the launch sequence", () => {
  it("reads the seated aircraft, not the observer", () => {
    const warm = methodBody(GAME_SOURCE, "private async warmSpawnSemanticWorld(): Promise<void> {");
    expect(warm).toContain("this.origin.renderLocalToGeodetic(this.player.position)");
    expect(warm).not.toContain("currentObserverGeodetic");
  });

  it("boot seats the aeroplane before warming its world", () => {
    const boot = methodBody(GAME_SOURCE, "private async boot(cesiumHost?: HTMLElement): Promise<void> {");
    const seated = boot.indexOf("this.launchFlight();");
    const warmed = boot.indexOf("await this.warmSpawnSemanticWorld();");
    expect(seated).toBeGreaterThan(-1);
    expect(warmed).toBeGreaterThan(-1);
    expect(warmed).toBeGreaterThan(seated);
  });

  it("a departure chosen from the menu is gated before controls are released", () => {
    const teleport = methodBody(
      GAME_SOURCE,
      "private async teleportToAirport(airport: AirportCatalogEntry): Promise<void> {"
    );
    const installed = teleport.indexOf("this.installAirport(airport, elevations);");
    const warmed = teleport.indexOf("await this.warmSpawnSemanticWorld();");
    const released = teleport.indexOf("store.startFlight();");
    expect(installed).toBeGreaterThan(-1);
    expect(warmed).toBeGreaterThan(-1);
    expect(released).toBeGreaterThan(-1);
    // Seated by installAirport, warmed, and only then handed to the player.
    expect(warmed).toBeGreaterThan(installed);
    expect(released).toBeGreaterThan(warmed);
  });
});
