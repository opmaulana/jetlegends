import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { classifyRunwaySurface, runwayDesignators } from "../../src/world/airport/AirportBuilder";

interface CatalogRunway {
  surface: string;
}

interface CatalogAirport {
  icao?: string;
  iata?: string;
  scheduled?: boolean;
  runways?: CatalogRunway[];
}

function loadCatalog(): CatalogAirport[] {
  const raw = JSON.parse(readFileSync("public/data/airports.json", "utf8")) as unknown;
  if (Array.isArray(raw)) return raw as CatalogAirport[];
  const record = raw as Record<string, unknown>;
  return (record.airports ?? Object.values(record)[0]) as CatalogAirport[];
}

describe("classifyRunwaySurface", () => {
  it("treats the OurAirports short codes as paved", () => {
    // These are the codes the catalog actually stores. A word-substring test
    // matched none of them, which rendered real asphalt runways as grass.
    expect(classifyRunwaySurface("ASP")).toEqual({ paved: true, kind: "asphalt" });
    expect(classifyRunwaySurface("ASPH")).toEqual({ paved: true, kind: "asphalt" });
    expect(classifyRunwaySurface("Asphalt")).toEqual({ paved: true, kind: "asphalt" });
    expect(classifyRunwaySurface("BIT")).toEqual({ paved: true, kind: "asphalt" });
    expect(classifyRunwaySurface("CON")).toEqual({ paved: true, kind: "concrete" });
    expect(classifyRunwaySurface("PEM")).toEqual({ paved: true, kind: "concrete" });
  });

  it("keeps genuinely unpaved surfaces unpaved", () => {
    for (const code of ["GRS", "GRE", "GVL", "TURF", "WATER", "UNK", "X", "unknown", ""]) {
      expect(classifyRunwaySurface(code).paved, code).toBe(false);
    }
  });

  it("classifies the overwhelming majority of scheduled-airport runways as paved", () => {
    // The complete catalog also contains thousands of grass farm strips and
    // water aerodromes. Scheduled airports remain the useful regression set
    // for ensuring that pavement codes have not fallen back to grass.
    const runways = loadCatalog()
      .filter((airport) => airport.scheduled)
      .flatMap((airport) => airport.runways ?? []);
    const paved = runways.filter((runway) => classifyRunwaySurface(runway.surface).paved);
    // Before the fix this ratio was 2.5%; anything below ~70% means the code
    // mapping has regressed again.
    expect(runways.length).toBeGreaterThan(1000);
    expect(paved.length / runways.length).toBeGreaterThan(0.7);
  });

  it("renders Cape Town and JFK as paved, not grass", () => {
    const catalog = loadCatalog();
    for (const code of ["FACT", "KJFK"]) {
      const airport = catalog.find((entry) => entry.icao === code);
      expect(airport, code).toBeDefined();
      for (const runway of airport?.runways ?? []) {
        expect(classifyRunwaySurface(runway.surface).paved, `${code} ${runway.surface}`).toBe(true);
      }
    }
  });
});

describe("runwayDesignators", () => {
  it("uses the published magnetic pair, not the true heading", () => {
    // Cape Town 01/19 sits at 346 degrees TRUE. Deriving from heading gives
    // 35/17 — the local magnetic variation — which is not what is painted.
    const trueHeading = (346 * Math.PI) / 180;
    expect(runwayDesignators("01/19", trueHeading)).toEqual(["01", "19"]);
    expect(runwayDesignators("16/34", (136 * Math.PI) / 180)).toEqual(["16", "34"]);
  });

  it("keeps parallel-runway suffixes", () => {
    expect(runwayDesignators("11R/29L", 0)).toEqual(["11R", "29L"]);
    expect(runwayDesignators("9L/27R", 0)).toEqual(["09L", "27R"]);
  });

  it("falls back to the geometric estimate when the id is unusable", () => {
    expect(runwayDesignators("", (90 * Math.PI) / 180)).toEqual(["09", "27"]);
    expect(runwayDesignators("ALL/WAY", (90 * Math.PI) / 180)).toEqual(["09", "27"]);
  });
});
