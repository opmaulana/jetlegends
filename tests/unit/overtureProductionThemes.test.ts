import { describe, expect, it } from "vitest";
// @ts-expect-error executable importer module intentionally has no declaration bundle
import { normalizeSemanticEvidence } from "../../scripts/overture/semantic-lib.mjs";

const point = { type: "Point", coordinates: [4.4, 51.9] };
const report = () => ({ skippedEvidence: 0 });

describe("Overture v1.17 production theme normalization", () => {
  it("preserves real water salinity, intermittency, name, and level", () => {
    expect(
      normalizeSemanticEvidence(
        {
          id: "water-1",
          geometry: point,
          subtype: "canal",
          class: "water",
          name: "Nieuwe Waterweg",
          is_salt: true,
          is_intermittent: false,
          level: 0,
          sources: []
        },
        "water",
        report()
      )
    ).toMatchObject({
      id: "water-1",
      subtype: "canal",
      name: "Nieuwe Waterweg",
      isSalt: true,
      intermittent: false,
      level: 0
    });
  });

  it("uses the v1.17 place taxonomy while retaining deprecated categories during transition", () => {
    expect(
      normalizeSemanticEvidence(
        {
          id: "place-1",
          geometry: point,
          basic_category: "industrial_port",
          categories: { primary: "port", alternate: ["shipping"] },
          taxonomy: { primary: "transportation", hierarchy: ["infrastructure", "port"] },
          confidence: 0.93,
          sources: []
        },
        "places",
        report()
      )
    ).toMatchObject({
      primaryCategory: "industrial_port",
      alternateCategories: ["shipping"],
      taxonomyCategory: "transportation",
      taxonomyHierarchy: ["infrastructure", "port"],
      confidence: 0.93
    });
  });

  it("accepts land-cover records whose production schema has subtype but no class", () => {
    expect(
      normalizeSemanticEvidence(
        {
          id: "cover-1",
          geometry: point,
          subtype: "forest",
          sources: []
        },
        "landCover",
        report()
      )
    ).toMatchObject({ subtype: "forest", theme: "landCover" });
  });

  it("does not fabricate zero-valued evidence from nullable numeric fields", () => {
    const evidence = normalizeSemanticEvidence(
      {
        id: "nullable-infrastructure",
        geometry: point,
        level: null,
        height: null,
        elevation: null,
        confidence: null,
        sources: []
      },
      "infrastructure",
      report()
    );
    expect(evidence).not.toHaveProperty("level");
    expect(evidence).not.toHaveProperty("heightMeters");
    expect(evidence).not.toHaveProperty("elevationMeters");
    expect(evidence).not.toHaveProperty("confidence");
  });
});
