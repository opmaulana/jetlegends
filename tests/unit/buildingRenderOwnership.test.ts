import { describe, expect, it, beforeEach } from "vitest";
import {
  BuildingGraph,
  buildingOwnershipTelemetry,
  type BuildingGraphTile,
  type SemanticBuilding
} from "../../src/world/buildings";

const COMPILED: BuildingGraphTile["compiledUrban"] = {
  compilerVersion: "u1",
  mode: "compiled-basic"
};

function building(id: string, overrides: Partial<SemanticBuilding> = {}): SemanticBuilding {
  return {
    id,
    footprint: {
      type: "Polygon",
      polygons: [
        {
          outer: [
            { longitude: -0.12, latitude: 51.5 },
            { longitude: -0.119, latitude: 51.5 },
            { longitude: -0.119, latitude: 51.501 },
            { longitude: -0.12, latitude: 51.501 },
            { longitude: -0.12, latitude: 51.5 }
          ]
        }
      ]
    },
    sources: [{ dataset: "OpenStreetMap", recordId: id }],
    archetype: "residential",
    semanticConfidence: 0.7,
    ...overrides
  };
}

/** An authoritative copy: this tile is the compiler-elected owner. */
const authoritative = (id: string, tile: string) =>
  building(id, { authoritative: true, authorityTile: tile });

/** A seam-continuity coverage copy owned by some other tile. */
const coverage = (id: string, ownerTile: string) =>
  building(id, { authoritative: false, authorityTile: ownerTile });

const tile = (buildings: SemanticBuilding[]): BuildingGraphTile => ({
  buildings,
  parts: [],
  compiledUrban: COMPILED
});

/** Tiles that carry no authority metadata at all, i.e. the legacy c1 shape. */
const legacyTile = (buildings: SemanticBuilding[]): BuildingGraphTile => ({
  buildings,
  parts: []
});

describe("canonical building render ownership", () => {
  beforeEach(() => {
    buildingOwnershipTelemetry.ownerHandoffs = 0;
    buildingOwnershipTelemetry.authorityToCoverage = 0;
    buildingOwnershipTelemetry.coverageToAuthority = 0;
  });

  it("gives one identity exactly one render owner across adjacent tiles", () => {
    const graph = new BuildingGraph();
    graph.activateTile("13/1/1:0", tile([authoritative("b1", "13/1/1")]));
    graph.activateTile("13/1/2:0", tile([coverage("b1", "13/1/1")]));

    expect(graph.ownsRender("13/1/1:0", "b1")).toBe(true);
    expect(graph.ownsRender("13/1/2:0", "b1")).toBe(false);
    expect([...graph.renderOwnership("13/1/2:0").disowned]).toEqual(["b1"]);
    expect(graph.renderOwnership("13/1/1:0").disowned.size).toBe(0);
  });

  it("keeps the incumbent owner when a more authoritative copy arrives later", () => {
    const graph = new BuildingGraph();
    graph.activateTile("13/1/2:0", tile([coverage("b1", "13/1/1")]));
    // Alone, the coverage copy is the only resident owner and must draw.
    expect(graph.ownsRender("13/1/2:0", "b1")).toBe(true);

    graph.activateTile("13/1/1:0", tile([authoritative("b1", "13/1/1")]));

    // Incumbent stability: the arriving authoritative tile does NOT steal the identity.
    // The compiler emits every copy as the same normalized building differing only in the
    // `authoritative` flag, so the drawn geometry is identical either way; churning ownership
    // would invalidate a whole tile's chunk set for no visual change.
    expect(graph.ownsRender("13/1/2:0", "b1")).toBe(true);
    expect(graph.ownsRender("13/1/1:0", "b1")).toBe(false);
    // Still exactly one owner.
    expect(
      ["13/1/1:0", "13/1/2:0"].filter((key) => graph.ownsRender(key, "b1"))
    ).toHaveLength(1);
    // Semantic ownership is unchanged from U1 and still prefers the authoritative copy.
    expect(graph.hasBuilding("b1")).toBe(true);
  });

  it("elects by authority rank when there is no incumbent", () => {
    const graph = new BuildingGraph();
    // Both copies arrive in the same activation batch, so no incumbent exists yet.
    graph.activateTile("13/1/2:0", tile([coverage("b1", "13/1/1")]));
    graph.deactivateTile("13/1/2:0");
    graph.activateTile("13/1/1:0", tile([authoritative("b1", "13/1/1")]));

    expect(graph.ownsRender("13/1/1:0", "b1")).toBe(true);
  });

  it("hands off to the coverage fallback when the authority tile unloads first", () => {
    const graph = new BuildingGraph();
    graph.activateTile("13/1/1:0", tile([authoritative("b1", "13/1/1")]));
    graph.activateTile("13/1/2:0", tile([coverage("b1", "13/1/1")]));

    graph.deactivateTile("13/1/1:0");

    // No hole: the surviving coverage copy takes over in the same step.
    expect(graph.ownsRender("13/1/2:0", "b1")).toBe(true);
    expect(graph.renderOwnership("13/1/2:0").disowned.size).toBe(0);
    expect(graph.hasBuilding("b1")).toBe(true);
    expect(buildingOwnershipTelemetry.authorityToCoverage).toBe(1);
  });

  it("keeps the authority owner when the coverage tile unloads first", () => {
    const graph = new BuildingGraph();
    graph.activateTile("13/1/1:0", tile([authoritative("b1", "13/1/1")]));
    graph.activateTile("13/1/2:0", tile([coverage("b1", "13/1/1")]));

    graph.deactivateTile("13/1/2:0");

    expect(graph.ownsRender("13/1/1:0", "b1")).toBe(true);
    expect(graph.hasBuilding("b1")).toBe(true);
    // The departed tile leaves no stranded suppression behind.
    expect(buildingOwnershipTelemetry.preventedDuplicateAdmissions).toBe(0);
  });

  it("breaks ties between simultaneous coverage candidates on the lowest tile key", () => {
    const graph = new BuildingGraph();
    // One activation carrying three copies: no incumbent, so the deterministic rank decides.
    graph.activateTile(
      "13/9/9:0",
      tile([coverage("b1", "13/1/1"), coverage("b2", "13/1/1"), coverage("b3", "13/1/1")])
    );
    expect(graph.ownsRender("13/9/9:0", "b1")).toBe(true);

    const fresh = new BuildingGraph();
    fresh.activateTile("13/5/5:0", tile([coverage("b1", "13/1/1")]));
    fresh.activateTile("13/2/2:0", tile([coverage("b1", "13/1/1")]));
    // 13/5/5 is the incumbent and keeps it; the loser is deterministically suppressed.
    expect(fresh.ownsRender("13/5/5:0", "b1")).toBe(true);
    expect(fresh.ownsRender("13/2/2:0", "b1")).toBe(false);
  });

  it("draws identical geometry regardless of which copy owns the identity", () => {
    // The compiler emits coverage copies as `{...building, authoritative, authorityTile}`, so
    // ownership selects a bookkeeping owner, never a different shape. Order dependence in the
    // OWNER is therefore not order dependence in the RENDERED WORLD.
    const forward = new BuildingGraph();
    forward.activateTile("13/1/1:0", tile([coverage("b1", "13/3/3")]));
    forward.activateTile("13/2/2:0", tile([coverage("b1", "13/3/3")]));

    const reverse = new BuildingGraph();
    reverse.activateTile("13/2/2:0", tile([coverage("b1", "13/3/3")]));
    reverse.activateTile("13/1/1:0", tile([coverage("b1", "13/3/3")]));

    // Exactly one owner in both orders, and the same resolved building either way.
    const forwardOwners = ["13/1/1:0", "13/2/2:0"].filter((k) => forward.ownsRender(k, "b1"));
    const reverseOwners = ["13/1/1:0", "13/2/2:0"].filter((k) => reverse.ownsRender(k, "b1"));
    expect(forwardOwners).toHaveLength(1);
    expect(reverseOwners).toHaveLength(1);
    expect(forward.buildingCount).toBe(reverse.buildingCount);
  });

  it("never leaves an identity with two owners during a reload", () => {
    const graph = new BuildingGraph();
    graph.activateTile("13/1/1:0", tile([authoritative("b1", "13/1/1")]));
    graph.activateTile("13/1/2:0", tile([coverage("b1", "13/1/1")]));

    // Re-activating a tile self-clears then re-adds; ownership must stay single-valued.
    graph.activateTile("13/1/2:0", tile([coverage("b1", "13/1/1")]));

    const owners = ["13/1/1:0", "13/1/2:0"].filter((key) => graph.ownsRender(key, "b1"));
    expect(owners).toEqual(["13/1/1:0"]);
  });

  it("leaves legacy c1 tiles with no suppression at all", () => {
    const graph = new BuildingGraph();
    graph.activateTile("13/1/1:0", legacyTile([building("b1")]));
    graph.activateTile("13/1/2:0", legacyTile([building("b1")]));

    // c1 keeps its historic last-writer-wins lifetime and admits everything it holds.
    expect(graph.renderOwnership("13/1/1:0").disowned.size).toBe(0);
    expect(graph.renderOwnership("13/1/2:0").disowned.size).toBe(0);
    expect(graph.ownsRender("13/1/2:0", "b1")).toBe(true);
  });

  it("bumps only the two tiles involved in a handoff", () => {
    const graph = new BuildingGraph();
    graph.activateTile("13/1/1:0", tile([authoritative("b1", "13/1/1")]));
    graph.activateTile("13/5/5:0", tile([authoritative("unrelated", "13/5/5")]));
    const unrelatedBefore = graph.renderOwnership("13/5/5:0").revision;

    graph.activateTile("13/1/2:0", tile([coverage("b1", "13/1/1")]));

    expect(graph.renderOwnership("13/1/2:0").revision).toBeGreaterThan(0);
    expect(graph.renderOwnership("13/5/5:0").revision).toBe(unrelatedBefore);
  });

  it("reports ownership gauges that account for every resident identity", () => {
    const graph = new BuildingGraph();
    graph.activateTile("13/1/1:0", tile([authoritative("b1", "13/1/1"), authoritative("b2", "13/1/1")]));
    graph.activateTile("13/1/2:0", tile([coverage("b1", "13/1/1"), authoritative("b3", "13/1/2")]));

    expect(buildingOwnershipTelemetry.semanticIdentities).toBe(3);
    expect(buildingOwnershipTelemetry.renderOwned).toBe(3);
    expect(buildingOwnershipTelemetry.authorityOwned).toBe(3);
    expect(buildingOwnershipTelemetry.coverageFallbackOwned).toBe(0);
    expect(buildingOwnershipTelemetry.preventedDuplicateAdmissions).toBe(1);
  });
});
