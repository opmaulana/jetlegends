import { describe, expect, it } from "vitest";

// @ts-expect-error server-side world module intentionally has no declaration bundle
import * as materializationPolicy from "../../scripts/world/materialization-policy.mjs";

const {
  assertMaterializedEnvelope,
  canPublishMaterialization,
  canSkipMaterializationUnit,
  normalizeMaterializationState,
  publishedMaterializationDisposition,
  recordMaterializationUnit,
  requiresCertifiedDigest,
  unverifiedMaterializationUnits
} = materializationPolicy;

describe("runtime world materialization policy", () => {
  it("does not let a conflicted unit pass after state is serialized and resumed", () => {
    const state = normalizeMaterializationState(undefined);
    recordMaterializationUnit(state, "A", { objects: 2 }, []);
    recordMaterializationUnit(state, "B", { objects: 2 }, [
      "buildings:13/4085/2725 conflicts with A"
    ]);

    const resumed = normalizeMaterializationState(JSON.parse(JSON.stringify(state)));
    expect(canSkipMaterializationUnit(resumed, "A")).toBe(true);
    expect(canSkipMaterializationUnit(resumed, "B")).toBe(false);
    expect(unverifiedMaterializationUnits(resumed, ["A", "B"])).toEqual(["B"]);
    expect(
      canPublishMaterialization({
        state: resumed,
        unitNames: ["A", "B"],
        failures: [],
        canonicalObjects: 4,
        expectedObjects: 4,
        roads: 2,
        buildings: 2,
        addresses: 2,
        networkAttempts: 0
      })
    ).toBe(false);
  });

  it("invalidates v1 unit verification while preserving canonical digest evidence", () => {
    const state = normalizeMaterializationState({
      units: { A: { verified: true } },
      canonical: { "roads:13/1/2": { digest: "abc", bytes: 3, unit: "A" } }
    });
    expect(canSkipMaterializationUnit(state, "A")).toBe(false);
    expect(state.canonical).toHaveProperty("roads:13/1/2");
  });

  it("keeps the certified road oracle active for a c2 building revision", () => {
    expect(requiresCertifiedDigest("c2", "c1", "roads")).toBe(true);
    expect(requiresCertifiedDigest("c2", "c1", "buildings")).toBe(false);
    expect(requiresCertifiedDigest("c1", "c1", "buildings")).toBe(true);
  });

  it("seals a published immutable revision against forced or partial rebuilds", () => {
    const state = normalizeMaterializationState(undefined);
    recordMaterializationUnit(state, "A", { objects: 2 }, []);
    expect(
      publishedMaterializationDisposition({
        manifestExists: true,
        force: false,
        state,
        unitNames: ["A"]
      })
    ).toBe("sealed");
    expect(() =>
      publishedMaterializationDisposition({
        manifestExists: true,
        force: true,
        state,
        unitNames: ["A"]
      })
    ).toThrow(/published immutable revision/);
    expect(() =>
      publishedMaterializationDisposition({
        manifestExists: true,
        force: false,
        state,
        unitNames: ["A", "B"]
      })
    ).toThrow(/published immutable revision/);
  });

  it("requires compiler-envelope coherence before publication", () => {
    const feature = {
      id: "b1",
      authoritative: true,
      authorityTile: "13/1/2",
      urban: { descriptorVersion: 1 },
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [0, 0],
            [0.001, 0],
            [0.001, 0.001],
            [0, 0]
          ]
        ]
      }
    };
    expect(() =>
      assertMaterializedEnvelope(
        {
          address: { z: 13, x: 1, y: 2 },
          urbanCompilerVersion: "u1",
          urbanMode: "compiled-basic",
          features: [feature]
        },
        { compilerVersion: "c2", kind: "buildings" }
      )
    ).not.toThrow();
    expect(() =>
      assertMaterializedEnvelope(
        { address: { z: 13, x: 1, y: 2 }, features: [feature] },
        {
          compilerVersion: "c2",
          kind: "buildings"
        }
      )
    ).toThrow(/canonical u1/);
    expect(() =>
      assertMaterializedEnvelope(
        {
          address: { z: 13, x: 1, y: 2 },
          urbanCompilerVersion: "u1",
          urbanMode: "compiled-basic",
          features: [{ ...feature, geometry: { type: "LineString", coordinates: [] } }]
        },
        { compilerVersion: "c2", kind: "buildings" }
      )
    ).toThrow(/incomplete/);
    expect(() =>
      assertMaterializedEnvelope(
        { urbanCompilerVersion: "u1", urbanMode: "compiled-basic", features: [] },
        { compilerVersion: "c2", kind: "roads" }
      )
    ).toThrow(/unexpectedly carries/);
  });
});
