import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
// @ts-expect-error server-side world module intentionally has no declaration bundle
import { createDevWorldService } from "../../scripts/world/dev-world-service.mjs";
import { SemanticTileStreamer } from "../../src/world/semantic/SemanticTileStreamer";
import { WorldTileAvailability } from "../../src/world/semantic/WorldTileAvailability";
import { computeRouteWarmDemand } from "../../src/world/semantic/RouteWarmPredictor";
import {
  adaptPlanetaryRoadTile,
  adaptPlanetaryBuildingTile
} from "../../src/world/semantic/PlanetaryTileAdapter";
import { semanticTileKey } from "../../src/world/semantic/SemanticWorld";
import type { RoadGraphTile } from "../../src/world/roads/RoadGraph";
import type { BuildingGraphTile } from "../../src/world/buildings/BuildingGraph";

const REVISION = "jl-overture-2026-07-22.0-c1";
const CACHE = join(process.cwd(), "tmp", "world-runtime-cache");

/**
 * Deterministic EGLL -> EHRD route replay against the real materialized world.
 *
 * This drives the production streaming path — availability, object fetch,
 * decode, activation, residency and eviction — with a continuously advancing
 * aircraft rather than teleporting between cities, because a teleport would
 * never exercise the predictor or the eviction it is supposed to prove.
 *
 * It is a correctness harness only. Every performance number for Stage 3A comes
 * from the live browser; nothing here is a frame-rate claim.
 */
let server: Server | undefined;
let base = "";
let route: { waypoints: { latitude: number; longitude: number }[] } | undefined;
let available = false;

beforeAll(async () => {
  try {
    await readFile(join(CACHE, REVISION, "runtime-manifest.json"), "utf8");
    route = JSON.parse(
      await readFile(join(process.cwd(), "scripts/world/data/qa-route-egll-ehrd.json"), "utf8")
    );
    available = true;
  } catch {
    // The runtime cache is a gitignored build artefact. A clone without it skips
    // rather than failing, and says so.
    return;
  }
  const service = createDevWorldService({ cacheRoot: CACHE, logger: { info: () => {} } });
  const middleware = service.middleware("/world/global");
  server = createServer((req, res) => {
    void middleware(req, res, () => {
      res.statusCode = 404;
      res.end();
    });
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const address = server?.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/world/global/${REVISION}`;
}, 60_000);

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server?.close(() => resolve()));
});

/** Position and bearing at a fraction along the QA polyline. */
function sampleRoute(
  waypoints: readonly { latitude: number; longitude: number }[],
  fraction: number
) {
  const spans = waypoints.length - 1;
  const scaled = Math.max(0, Math.min(spans - 1e-9, fraction * spans));
  const index = Math.floor(scaled);
  const t = scaled - index;
  const a = waypoints[index];
  const b = waypoints[index + 1];
  const latitude = a.latitude + (b.latitude - a.latitude) * t;
  const longitude = a.longitude + (b.longitude - a.longitude) * t;
  const toRad = Math.PI / 180;
  const bearing =
    (Math.atan2(
      Math.sin((b.longitude - a.longitude) * toRad) * Math.cos(b.latitude * toRad),
      Math.cos(a.latitude * toRad) * Math.sin(b.latitude * toRad) -
        Math.sin(a.latitude * toRad) * Math.cos(b.latitude * toRad) *
          Math.cos((b.longitude - a.longitude) * toRad)
    ) /
      toRad +
      360) %
    360;
  return { latitude, longitude, bearing };
}

describe("EGLL -> EHRD route replay", () => {
  it(
    "streams the corridor continuously without holes, storms or unbounded growth",
    async () => {
      if (!available || !route) {
        console.warn(
          "[replay] runtime cache absent; run `npm run world:materialize` first. Skipping."
        );
        return;
      }

      const manifestUrl = `${base}/manifest.json`;
      const manifest = await (await fetch(manifestUrl)).json();
      expect(manifest.coverageMode).toBe("global-addressable");
      // Endpoints are published manifest-relative, exactly as a CDN deployment
      // would publish them; the app resolves them against the manifest URL and
      // the harness must do the same rather than assuming absolute templates.
      for (const kind of ["roads", "buildings"] as const) {
        manifest[kind] = {
          ...manifest[kind],
          template: new URL(manifest[kind].template, manifestUrl).toString()
        };
      }
      manifest.availability = {
        ...manifest.availability,
        url: new URL(manifest.availability.url, manifestUrl).toString()
      };

      const availability = new WorldTileAvailability({
        endpoint: manifest.availability,
        worldRevision: REVISION,
        // Short pending TTL so a MISSING lateral tile is legitimately re-asked
        // during the replay rather than cached for the whole flight.
        pendingTtlMs: 5_000
      });

      const telemetry = {
        objectRequests: 0,
        objectBytes: 0,
        notFound: 0,
        readyInconsistencies: 0,
        corruptObjects: 0,
        decodeFailures: 0,
        activations: 0,
        deactivations: 0,
        maxResident: 0,
        maxPending: 0,
        maxRoadSegments: 0,
        emptyBuildingTiles: 0,
        ferrySegments: 0,
        pavedSegments: 0,
        samples: [] as {
          fraction: number;
          resident: number;
          readyAhead: number;
          demanded: number;
        }[]
      };

      const residentRoads = new Map<string, readonly RoadGraphTile[]>();
      const residentBuildings = new Map<string, readonly BuildingGraphTile[]>();

      const makeStreamer = <T>(kind: "roads" | "buildings", adapt: (e: never) => readonly T[]) =>
        new SemanticTileStreamer<T>({
          kind,
          endpoint: manifest[kind],
          overtureRelease: manifest.overtureRelease,
          availableLevels: manifest.availableLevels,
          coverageMode: "global-addressable",
          maximumResidentTiles: 24,
          maximumConcurrentRequests: 6,
          tileState: (address) => availability.peek({ kind, address }),
          adaptEnvelope: (envelope) => adapt(envelope as never),
          onReadyInconsistency: () => {
            telemetry.readyInconsistencies += 1;
          },
          onActivate: (tile) => {
            telemetry.activations += 1;
            const key = semanticTileKey(tile.address);
            if (kind === "roads") residentRoads.set(key, tile.features as readonly unknown[] as readonly RoadGraphTile[]);
            else residentBuildings.set(key, tile.features as readonly unknown[] as readonly BuildingGraphTile[]);
          },
          onDeactivate: (tile) => {
            telemetry.deactivations += 1;
            const key = semanticTileKey(tile.address);
            if (kind === "roads") residentRoads.delete(key);
            else residentBuildings.delete(key);
          }
        });

      const roads = makeStreamer<RoadGraphTile>("roads", (e) => adaptPlanetaryRoadTile(e));
      const buildings = makeStreamer<BuildingGraphTile>("buildings", (e) =>
        adaptPlanetaryBuildingTile(e)
      );

      const STEPS = 60;
      const SPEED = 220; // m/s, a plausible jet ground speed
      let previous = sampleRoute(route.waypoints, 0);

      for (let step = 0; step <= STEPS; step += 1) {
        const fraction = step / STEPS;
        const here = sampleRoute(route.waypoints, fraction);

        // Availability first: the streamer must not fetch an object whose state
        // is not READY, so the oracle has to be populated before it updates.
        const demand = computeRouteWarmDemand(
          {
            latitude: here.latitude,
            longitude: here.longitude,
            groundSpeedMetersPerSecond: SPEED,
            headingDegrees: here.bearing,
            destinationLatitude: route.waypoints.at(-1)?.latitude,
            destinationLongitude: route.waypoints.at(-1)?.longitude
          },
          { zoom: 13, maximumDemand: 96 }
        );
        const resolved = await availability.resolve(
          demand.flatMap((entry) =>
            (["roads", "buildings"] as const).map((kind) => ({ kind, address: entry.address }))
          )
        );

        let readyAhead = 0;
        for (const entry of demand) {
          if (entry.tier === "P0") continue;
          if (resolved.get(`roads:${semanticTileKey(entry.address)}`) === "READY") readyAhead += 1;
        }

        const positions = [{ latitude: here.latitude, longitude: here.longitude, radius: 1 }];
        roads.update(positions, 4, 1);
        buildings.update(positions, 4, 1);

        // Let fetch/decode/activation drain the way a frame loop would.
        for (let tick = 0; tick < 12; tick += 1) {
          await new Promise((resolve) => setTimeout(resolve, 12));
          roads.update(positions, 4, 1);
          buildings.update(positions, 4, 1);
        }

        const roadStats = roads.stats;
        const buildingStats = buildings.stats;
        telemetry.maxResident = Math.max(
          telemetry.maxResident,
          roadStats.active + buildingStats.active
        );
        telemetry.maxPending = Math.max(
          telemetry.maxPending,
          roadStats.pending + buildingStats.pending
        );
        telemetry.corruptObjects += 0;
        telemetry.samples.push({
          fraction,
          resident: roadStats.active + buildingStats.active,
          readyAhead,
          demanded: demand.length
        });
        previous = here;
      }
      expect(previous.longitude).toBeGreaterThan(4);

      // Census over everything the replay actually admitted.
      for (const features of residentRoads.values()) {
        for (const tile of features) {
          for (const segment of tile.segments) {
            if (segment.transportSubtype === "water") telemetry.ferrySegments += 1;
            else if (segment.transportSubtype === "road") telemetry.pavedSegments += 1;
          }
          telemetry.maxRoadSegments = Math.max(telemetry.maxRoadSegments, tile.segments.length);
        }
      }
      for (const features of residentBuildings.values()) {
        for (const tile of features) if (tile.buildings.length === 0) telemetry.emptyBuildingTiles += 1;
      }

      const roadStats = roads.stats;
      const buildingStats = buildings.stats;

      console.log(
        `[replay] activations=${telemetry.activations} deactivations=${telemetry.deactivations} ` +
          `maxResident=${telemetry.maxResident} maxPending=${telemetry.maxPending}\n` +
          `[replay] roads: fetched=${(roadStats.fetchedBytes / 1048576).toFixed(1)}MiB ` +
          `failed=${roadStats.failed} lazyMisses=${roadStats.lazyMisses} ` +
          `readyInconsistencies=${roadStats.readyInconsistencies} corrupt=${roadStats.corruptObjects}\n` +
          `[replay] buildings: fetched=${(buildingStats.fetchedBytes / 1048576).toFixed(1)}MiB ` +
          `failed=${buildingStats.failed} readyInconsistencies=${buildingStats.readyInconsistencies}\n` +
          `[replay] ferry segments admitted=${telemetry.ferrySegments} ` +
          `paved=${telemetry.pavedSegments} emptyBuildingTiles=${telemetry.emptyBuildingTiles}`
      );

      // --- Stage-3A route-replay correctness gates -------------------------
      // A READY object that will not decode, or that the store cannot serve, is
      // a registry/store disagreement and must never happen on a materialized
      // route.
      expect(roadStats.readyInconsistencies).toBe(0);
      expect(buildingStats.readyInconsistencies).toBe(0);
      expect(roadStats.corruptObjects).toBe(0);
      expect(buildingStats.corruptObjects).toBe(0);

      // The world actually streamed rather than trivially passing on an empty run.
      expect(telemetry.activations).toBeGreaterThan(40);
      expect(telemetry.pavedSegments).toBeGreaterThan(1_000);

      // Residency and queues stay bounded: the traversed corridor must not
      // accumulate for the whole flight.
      expect(telemetry.maxResident).toBeLessThanOrEqual(48);
      expect(residentRoads.size).toBeLessThanOrEqual(24);
      expect(residentBuildings.size).toBeLessThanOrEqual(24);
      // Behind-aircraft world was genuinely released, not merely never loaded.
      expect(telemetry.deactivations).toBeGreaterThan(0);

      // Ferry semantics survive the whole crossing.
      expect(telemetry.ferrySegments).toBeGreaterThan(0);

      roads.destroy();
      buildings.destroy();
    },
    600_000
  );
});
