import { describe, expect, it } from "vitest";
import type { RoadGraphTile, RoadSegment } from "../../src/world/roads/RoadGraph";
import {
  buildLightFieldCell,
  geodeticToEcef,
  referenceVehiclePosition,
  referenceVehicleVisible
} from "../../src/world/lights/LightFieldBuilder";
import {
  sampleTrafficStream,
  trafficActivityAt,
  trafficStreamCandidates,
  trafficStreamSelected
} from "../../src/world/roads/RoadTrafficSystem";
import { mercatorTileBounds } from "../../src/world/roads/RoadLeafAddressing";
import { mercatorX, mercatorY } from "../../src/world/roads/RoadLeafPack";
import {
  CityLightResidency,
  mercatorTileFor,
  mercatorTileRectangle
} from "../../src/cesium/lights/CityLightResidency";
import { InlineWorldWorker } from "../../src/world/worker/WorldWorkerPool";
import type { LightFieldCell } from "../../src/world/lights/LightFieldBuilder";
import { headlightIntensity, lampIntensity } from "../../src/world/lights/NightLightLevels";

const ORIGIN = { latitude: 40.758, longitude: -73.985 };
const CELL = mercatorTileFor(ORIGIN.latitude, ORIGIN.longitude, 13);

/** A connected street grid inside the cell around ORIGIN. */
function streetGrid(size = 12): RoadGraphTile {
  const segments: RoadSegment[] = [];
  const connectors: RoadGraphTile["connectors"][number][] = [];
  const node = (i: number, j: number) => `c${i}:${j}`;
  const point = (i: number, j: number) => ({
    longitude: ORIGIN.longitude + (i - size / 2) * 0.0024,
    latitude: ORIGIN.latitude + (j - size / 2) * 0.0009
  });
  for (let i = 0; i <= size; i += 1) {
    for (let j = 0; j <= size; j += 1) connectors.push({ id: node(i, j), ...point(i, j) });
  }
  const road = (
    id: string,
    roadClass: RoadSegment["roadClass"],
    a: [number, number],
    b: [number, number]
  ) =>
    segments.push({
      id,
      roadClass,
      geometry: [point(...a), point(...b)],
      sourceIds: [{ dataset: "Overture", recordId: id }],
      connectorRefs: [
        { connectorId: node(...a), at: 0 },
        { connectorId: node(...b), at: 1 }
      ],
      direction: "both",
      widthConfidence: "inferred-class"
    });
  for (let i = 0; i <= size; i += 1) {
    for (let j = 0; j < size; j += 1)
      road(`v${i}:${j}`, i % 3 === 0 ? "primary" : "residential", [i, j], [i, j + 1]);
  }
  for (let j = 0; j <= size; j += 1) {
    for (let i = 0; i < size; i += 1)
      road(`h${i}:${j}`, j % 4 === 0 ? "secondary" : "residential", [i, j], [i + 1, j]);
  }
  return { segments, connectors };
}

const flat = (height: number) => ({ sample: () => height });

function build(traffic = true, ground = flat(12)): LightFieldCell {
  return buildLightFieldCell({
    cell: CELL,
    features: [streetGrid()],
    ground,
    settlementIntensity: 0.9,
    regionalEmission: 0.9,
    traffic
  });
}

function toGeodeticHeight(cell: LightFieldCell, x: number, y: number, z: number): number {
  const px = cell.center[0] + x;
  const py = cell.center[1] + y;
  const pz = cell.center[2] + z;
  // Height above the WGS84 ellipsoid (Bowring), good to mm at these heights.
  const a = 6_378_137;
  const e2 = 0.00669437999014;
  const b = a * Math.sqrt(1 - e2);
  const p = Math.hypot(px, py);
  const theta = Math.atan2(pz * a, p * b);
  const ep2 = (a * a - b * b) / (b * b);
  const latitude = Math.atan2(
    pz + ep2 * b * Math.sin(theta) ** 3,
    p - e2 * a * Math.cos(theta) ** 3
  );
  const n = a / Math.sqrt(1 - e2 * Math.sin(latitude) ** 2);
  return p / Math.cos(latitude) - n;
}

describe("light field cell", () => {
  it("bakes lamps on the resident ground at their mounting height, inside the cell only", () => {
    const cell = build(false, flat(37));
    expect(cell.lampCount).toBeGreaterThan(50);
    const bounds = mercatorTileBounds(CELL);
    for (let lamp = 0; lamp < cell.lampCount; lamp += 1) {
      const height = toGeodeticHeight(
        cell,
        cell.lampPositions[lamp * 3],
        cell.lampPositions[lamp * 3 + 1],
        cell.lampPositions[lamp * 3 + 2]
      );
      expect(height).toBeGreaterThan(37 + 6.9);
      expect(height).toBeLessThan(37 + 11.1);
      // rank in [0,1), positive intensity and size
      expect(cell.lampParams[lamp * 4]).toBeGreaterThanOrEqual(0);
      expect(cell.lampParams[lamp * 4]).toBeLessThan(1);
      expect(cell.lampParams[lamp * 4 + 1]).toBeGreaterThan(0);
    }
    expect(bounds.maxX).toBeGreaterThan(mercatorX(ORIGIN.longitude));
    expect(bounds.minY).toBeLessThan(mercatorY(ORIGIN.latitude));
  });

  it("is deterministic across builds", () => {
    const first = build();
    const second = build();
    expect(Array.from(second.lampParams)).toEqual(Array.from(first.lampParams));
    expect(Array.from(second.vehicleA)).toEqual(Array.from(first.vehicleA));
  });

  it("selects traffic in the shader exactly as the CPU traffic rule does, at every hour", () => {
    const cell = build();
    const bounds = mercatorTileBounds(CELL);
    const startsInCell = (point: { longitude: number; latitude: number }) => {
      const x = mercatorX(point.longitude);
      const y = mercatorY(point.latitude);
      return x >= bounds.minX && x < bounds.maxX && y > bounds.minY && y <= bounds.maxY;
    };
    const candidates = trafficStreamCandidates(streetGrid(), 0.9).filter((candidate) =>
      startsInCell(candidate.points[0])
    );
    expect(cell.streams).toBe(candidates.length);
    // One representative light per stream: streams are keyed by their path offset.
    const streamLight = new Map<number, number>();
    for (let light = 0; light < cell.vehicleLightCount; light += 1) {
      if (!streamLight.has(cell.vehicleA[light * 4]))
        streamLight.set(cell.vehicleA[light * 4], light);
    }
    expect(streamLight.size).toBe(candidates.length);
    for (const hour of [3, 7.5, 12, 17.5, 22]) {
      const activity = trafficActivityAt(hour);
      for (const budget of [0.4, 1]) {
        const cpu = candidates.filter((candidate) =>
          trafficStreamSelected(candidate, activity, budget)
        ).length;
        let gpu = 0;
        for (const light of streamLight.values()) {
          const c = light * 4;
          const density = cell.vehicleC[c] * Math.max(activity, cell.vehicleC[c + 1]) * budget;
          if (density > 0 && (cell.vehicleC[c + 2] > 0.5 || cell.vehicleB[c + 2] <= density))
            gpu += 1;
        }
        expect(gpu).toBe(cpu);
      }
    }
  });

  it("walks the path texture to the same place the CPU traffic sampler reaches", () => {
    const cell = build();
    const candidates = trafficStreamCandidates(streetGrid(), 0.9);
    // Light 0 is the head light of the first vehicle of the first stream.
    const offset = cell.vehicleA[0];
    expect(offset).toBe(0);
    const firstStream = candidates
      .slice()
      .sort(
        (a, b) =>
          ["motorway", "trunk", "primary", "secondary", "tertiary", "residential"].indexOf(
            a.roadClass
          ) -
            ["motorway", "trunk", "primary", "secondary", "tertiary", "residential"].indexOf(
              b.roadClass
            ) || a.selectUnit - b.selectUnit
      )
      .find((candidate) => {
        const start = candidate.points[0];
        const bounds = mercatorTileBounds(CELL);
        const x = mercatorX(start.longitude);
        const y = mercatorY(start.latitude);
        return x >= bounds.minX && x < bounds.maxX && y > bounds.minY && y <= bounds.maxY;
      })!;
    for (const time of [0, 3.3, 41, 400]) {
      const gpu = referenceVehiclePosition(cell, cell.pathTexels, 0, time);
      const cpu = sampleTrafficStream(firstStream, time);
      const [x, y, z] = geodeticToEcef(cpu.longitude, cpu.latitude, 12 + 0.7);
      const error = Math.hypot(
        gpu[0] - (x - cell.center[0]),
        gpu[1] - (y - cell.center[1]),
        gpu[2] - (z - cell.center[2])
      );
      expect(error).toBeLessThan(0.5);
    }
  });

  it("thins vehicles within a stream as activity drops and keeps corridors alive", () => {
    const cell = build();
    const visible = (activity: number) => {
      let count = 0;
      for (let light = 0; light < cell.vehicleLightCount; light += 1) {
        if (referenceVehicleVisible(cell, light, activity, 1)) count += 1;
      }
      return count;
    };
    expect(visible(1)).toBeGreaterThan(visible(0.15));
    expect(visible(0.15)).toBeGreaterThan(0);
  });

  it("omits traffic where it was not requested", () => {
    const cell = build(false);
    expect(cell.vehicleLightCount).toBe(0);
    expect(cell.streams).toBe(0);
  });
});

describe("night light levels", () => {
  it("emit nothing in daylight and full output at night", () => {
    expect(lampIntensity({ nightFactor: 0, streetLampWeight: 1 })).toBe(0);
    expect(lampIntensity({ nightFactor: 1, streetLampWeight: 1 })).toBeGreaterThan(1);
    expect(headlightIntensity(0.02, 1)).toBe(0);
    expect(headlightIntensity(1, 1)).toBeGreaterThan(0.9);
  });
});

class FakeField {
  readonly cells = new Map<string, LightFieldCell>();
  setCell(cell: LightFieldCell): void {
    this.cells.set(cell.key, cell);
  }
  removeCell(key: string): void {
    this.cells.delete(key);
  }
}

describe("city light residency", () => {
  function residency(options: { failFirst?: boolean } = {}) {
    const field = new FakeField();
    const workers = new InlineWorldWorker(1, {
      fetchImpl: async () => {
        if (options.failFirst) {
          options.failFirst = false;
          return new Response("", { status: 500 });
        }
        return new Response(
          JSON.stringify({
            schemaVersion: 1,
            tileFormatVersion: 1,
            kind: "roads",
            address: CELL,
            overtureRelease: "r",
            generatedAt: "",
            features: [streetGrid()]
          }),
          { headers: { "content-type": "application/json" } }
        );
      }
    });
    workers.broadcast({
      type: "roads:configure",
      config: {
        endpoint: { template: "https://world.test/{z}/{x}/{y}.json", format: "json" },
        overtureRelease: "r",
        availableLevels: [13],
        globalAddressable: false,
        indexedAddresses: [CELL]
      }
    });
    const ensured: unknown[] = [];
    const controller = new CityLightResidency({
      workers,
      elevation: {
        ensure: async (rectangle, level) => {
          ensured.push({ rectangle, level });
        }
      },
      availability: {
        state: (address) => (address.x === CELL.x && address.y === CELL.y ? "ready" : "absent")
      },
      availableLevels: [13],
      field: field as never,
      radius: 1
    });
    return { controller, field, ensured };
  }

  const frame = (
    nowMs: number,
    overrides: Partial<Parameters<CityLightResidency["update"]>[0]> = {}
  ) => ({
    latitude: ORIGIN.latitude,
    longitude: ORIGIN.longitude,
    altitudeMeters: 600,
    building: true,
    regionalEmission: 0.9,
    settlementIntensity: 0.9,
    nowMs,
    ...overrides
  });

  async function settle(controller: CityLightResidency, start: number, frames = 20) {
    for (let index = 0; index < frames; index += 1) {
      controller.update(frame(start + index * 300));
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  it("builds the cells around the aircraft after ensuring their ground", async () => {
    const { controller, field, ensured } = residency();
    await settle(controller, 0);
    expect(field.cells.has(`13/${CELL.x}/${CELL.y}`)).toBe(true);
    expect(ensured.length).toBeGreaterThanOrEqual(9);
    const stats = controller.stats;
    expect(stats.wanted).toBe(9);
    expect(stats.built).toBe(9);
    // The aircraft's own cell carries traffic.
    expect(field.cells.get(`13/${CELL.x}/${CELL.y}`)!.vehicleLightCount).toBeGreaterThan(0);
  });

  it("releases cells left behind and never builds while lights are off", async () => {
    const { controller, field } = residency();
    for (let index = 0; index < 5; index += 1) {
      controller.update(frame(index * 300, { building: false }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(field.cells.size).toBe(0);
    await settle(controller, 1_000);
    expect(field.cells.size).toBeGreaterThan(0);
    const far = mercatorTileRectangle({ z: 13, x: CELL.x + 10, y: CELL.y });
    for (let index = 0; index < 4; index += 1) {
      controller.update(frame(20_000 + index * 300, { longitude: (far.west + far.east) / 2 }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(field.cells.has(`13/${CELL.x}/${CELL.y}`)).toBe(false);
  });

  it("backs off after a failed build instead of retrying every tick", async () => {
    const { controller, field } = residency({ failFirst: true });
    await settle(controller, 0, 3);
    expect(controller.stats.failures).toBe(1);
    expect(field.cells.has(`13/${CELL.x}/${CELL.y}`)).toBe(false);
    await settle(controller, 20_000, 6);
    expect(field.cells.has(`13/${CELL.x}/${CELL.y}`)).toBe(true);
  });
});
