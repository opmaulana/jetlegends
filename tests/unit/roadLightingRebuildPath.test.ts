import { Cartesian3, Color, ColorGeometryInstanceAttribute } from "cesium";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  ProceduralRoadRenderer,
  REBUILD_REASON
} from "../../src/world/roads/ProceduralRoadRenderer";

/**
 * These tests execute the real rebuild() control flow, not just its policy
 * predicates. The Stage 1C temporal-dead-zone defect — reading `color` before
 * its declaration — passed every pure test because those never entered
 * rebuild(); it threw on the first real lighting refresh, aborting after
 * teardown and stripping the tile while the counters still advanced.
 */
function stubPrimitive(ids: string[], colour = [70, 73, 76, 209]) {
  const attrs = new Map(ids.map((id) => [id, { color: [...colour] }]));
  return {
    ready: true,
    releaseGeometryInstances: true,
    isDestroyed: () => false,
    destroy: () => undefined,
    getGeometryInstanceAttributes(id: string) {
      const found = attrs.get(id);
      if (!found) throw new Error(`unknown instance ${id}`);
      return found;
    },
    _attrs: attrs
  };
}

function stubViewer() {
  const collection = () => ({
    add: vi.fn((x: unknown) => x),
    remove: vi.fn(() => true),
    contains: vi.fn(() => true),
    removeAll: vi.fn()
  });
  return {
    scene: {
      primitives: collection(),
      groundPrimitives: collection(),
      globe: { ellipsoid: undefined },
      camera: { positionWC: new Cartesian3(0, 0, 0) }
    },
    camera: { positionWC: new Cartesian3(0, 0, 0) }
  };
}

function segment(id: string) {
  return {
    id,
    roadClass: "primary",
    connectorRefs: [],
    levelRules: [],
    flags: [],
    surface: "asphalt",
    geometry: [
      { latitude: 51.47, longitude: -0.45 },
      { latitude: 51.472, longitude: -0.448 }
    ]
  };
}

function builtTile(ids: string[]) {
  const near = stubPrimitive(ids);
  const surface = stubPrimitive(ids);
  const shoulders = stubPrimitive(ids.map((i) => `${i}:shoulder`));
  const markings = stubPrimitive(ids.map((i) => `${i}:centerline`));
  return {
    key: "tile-a",
    data: { segments: ids.map(segment), connectors: [] },
    centerECEF: new Cartesian3(0, 0, 0),
    tileRadiusMeters: 2000,
    // Any attribution class the renderer asks for resolves to a live counter
    // bag, so the test does not have to mirror the class taxonomy.
    classCounts: new Proxy({} as Record<string, Record<string, number>>, {
      get(target, key: string) {
        if (!target[key]) target[key] = new Proxy({} as Record<string, number>, {
          get: (t, k: string) => (k in t ? t[k] : 0),
          set: (t, k: string, v: number) => ((t[k] = v), true)
        });
        return target[key];
      }
    }),
    nearSurface: near,
    surface,
    shoulders,
    markings,
    bridges: undefined,
    semantics: undefined,
    glow: undefined,
    lights: undefined,
    traffic: undefined,
    trafficStreams: [],
    lampFixtures: undefined,
    lampDensity: 0,
    glowAnchors: [],
    nearDetail: true,
    trafficDetail: false,
    materializedNearDetail: true,
    materializedTrafficDetail: false,
    pendingRebuildReasons: REBUILD_REASON.NIGHT_BAND as number,
    rebuildCount: 1,
    geometryBuilt: true,
    lastMpp: 1.0,
    lastQuality: "ultra",
    lastNightBand: 0,
    lastLampBand: -1,
    lastEmissionBand: -1,
    lastLampDensityBand: -1,
    selectedLampFixtures: 0,
    selectedConnectorLamps: 0,
    materializedLampFixtures: 0,
    materializedConnectorLamps: 0,
    materializedLampSemanticBand: -1,
    dataVertices: 0,
    renderedSegments: 7,
    renderedVertices: 70,
    renderedTriangles: 700,
    metricVertices: 800,
    metricTriangles: 900,
    eligibleLitRoads: 3,
    glowSegments: 4,
    glowVertices: 40,
    farSurfaceSegments: 5,
    nearSurfaceSegments: 6,
    shoulderSegments: 7,
    markingSegments: 8,
    bridgeSegments: 0,
    semanticSegments: 0,
    connectorJunctions: 9,
    connectorJunctionTriangles: 10
  };
}

describe("real lighting-refresh rebuild path", () => {
  const IDS = ["s1", "s2", "s3"];
  let renderer: ProceduralRoadRenderer;

  beforeEach(() => {
    // The renderer reads window.location.search in a field initializer.
    (globalThis as { window?: unknown }).window = {
      location: { search: "" },
      localStorage: { getItem: () => null, setItem: () => undefined }
    };
    renderer = new ProceduralRoadRenderer(stubViewer() as never);
    // Glow/lamp/traffic construct real Cesium primitives that need a WebGL
    // render state, unavailable headless. Disabling them keeps the geometry
    // lifecycle under test — scoped teardown, the colour-refresh call site and
    // handle preservation — which is exactly where the defects were. Their own
    // refresh is verified live in the browser probe.
    Object.defineProperty(renderer, "isolation", {
      value: Object.freeze({
        surfaces: true,
        glow: false,
        lamps: false,
        traffic: false,
        connectors: true,
        bridges: false,
        shoulders: true,
        markings: true
      }),
      configurable: true
    });
    (renderer as never as { state: unknown }).state = {
      quality: "ultra",
      nightFactor: 0.9,
      localLightInteractionWeight: 0.8,
      majorRoadGlowWeight: 0.5,
      localRoadGlowWeight: 0.4,
      groundMetresPerPixel: 1.0,
      atmosphericScatter: 0.5,
      regionalEmission: 0.4,
      streetLampWeight: 0.5,
      trafficWeight: 0.5
    };
  });

  function refresh(tile: ReturnType<typeof builtTile>) {
    (renderer as never as {
      rebuild: (t: unknown, m: number, mode: string) => void;
    }).rebuild(tile, 1.0, "lighting");
  }

  it("completes a lighting refresh without throwing", () => {
    const tile = builtTile(IDS);
    expect(() => refresh(tile)).not.toThrow();
  });

  it("retains the exact same pavement primitive handles", () => {
    const tile = builtTile(IDS);
    const before = {
      near: tile.nearSurface,
      surface: tile.surface,
      shoulders: tile.shoulders,
      markings: tile.markings
    };
    refresh(tile);
    expect(tile.nearSurface).toBe(before.near);
    expect(tile.surface).toBe(before.surface);
    expect(tile.shoulders).toBe(before.shoulders);
    expect(tile.markings).toBe(before.markings);
  });

  it("leaves geometry resident counters and markers intact", () => {
    const tile = builtTile(IDS);
    refresh(tile);
    expect(tile.metricTriangles).toBe(900);
    expect(tile.nearSurfaceSegments).toBe(6);
    expect(tile.shoulderSegments).toBe(7);
    expect(tile.markingSegments).toBe(8);
    expect(tile.connectorJunctions).toBe(9);
    expect(tile.lastMpp).toBe(1.0);
    expect(tile.geometryBuilt).toBe(true);
  });

  it("advances lighting markers", () => {
    const tile = builtTile(IDS);
    refresh(tile);
    expect(tile.lastNightBand).toBe(1);
    expect(tile.lastEmissionBand).toBeGreaterThanOrEqual(0);
  });

  it("updates pavement colour in place and records reuse without failures", () => {
    const tile = builtTile(IDS);
    const original = [...tile.nearSurface._attrs.get("s1")!.color];
    refresh(tile);
    const updated = tile.nearSurface._attrs.get("s1")!.color;
    expect(updated).not.toEqual(original);
    expect(renderer.lightingRefreshStats.geometryObjectsReused).toBeGreaterThan(0);
    expect(renderer.lightingRefreshStats.colourRefreshFailures).toBe(0);
  });

  // §7: the corruption class that only appears on the second transition.
  it("survives two sequential lighting refreshes", () => {
    const tile = builtTile(IDS);
    const near = tile.nearSurface;
    const markings = tile.markings;

    refresh(tile);
    expect(tile.nearSurface).toBe(near);
    expect(tile.metricTriangles).toBe(900);
    expect(tile.bridgeSegments).toBe(0);

    tile.pendingRebuildReasons = REBUILD_REASON.LAMP_BAND;
    refresh(tile);

    expect(tile.nearSurface).toBe(near);
    expect(tile.markings).toBe(markings);
    expect(tile.geometryBuilt).toBe(true);
    expect(tile.metricTriangles).toBe(900);
    expect(tile.nearSurfaceSegments).toBe(6);
    expect(tile.lastMpp).toBe(1.0);
    expect(renderer.lightingRefreshStats.colourRefreshFailures).toBe(0);
  });
});
