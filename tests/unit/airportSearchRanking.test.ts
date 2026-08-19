import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  airportMatchesQuery,
  airportSearchRank,
  type AirportCatalogEntry
} from "../../src/data/AirportCatalog";

/**
 * Regression cover for departures leaving from the wrong continent.
 *
 * The catalogue contains an unscheduled turf strip in Robinson, Texas whose
 * name is exactly "Heathrow Airport". The old ranking scored a name *prefix*
 * (tier 5) above every non-prefix match (tier 6/7), and had no notion of how
 * significant an airport is — so searching "Heathrow" put Robinson above London
 * Heathrow, and the first Take off button in the list departed from Texas.
 */

const CATALOG: readonly AirportCatalogEntry[] = (() => {
  const raw = JSON.parse(
    readFileSync(fileURLToPath(new URL("../../public/data/airports.json", import.meta.url)), "utf8")
  ) as AirportCatalogEntry[] | { airports: AirportCatalogEntry[] };
  return Array.isArray(raw) ? raw : raw.airports;
})();

/** The catalogue order a player actually sees for a typed query. */
function searchResults(query: string): AirportCatalogEntry[] {
  return CATALOG.filter((airport) => airportMatchesQuery(airport, query)).sort(
    (a, b) => airportSearchRank(a, query) - airportSearchRank(b, query)
  );
}

describe("airport search ranking", () => {
  it("keeps the Robinson, Texas decoy in the catalogue", () => {
    // The fix must not work by removing or special-casing data.
    const decoy = CATALOG.find((airport) => airport.icao === "TE17");
    expect(decoy).toBeDefined();
    expect(decoy?.name).toBe("Heathrow Airport");
    expect(decoy?.municipality).toBe("Robinson");
    expect(decoy?.country).toBe("US");
  });

  it("ranks London Heathrow above the identically named Texas strip", () => {
    const results = searchResults("Heathrow");
    expect(results[0]?.icao).toBe("EGLL");
    const london = results.findIndex((a) => a.icao === "EGLL");
    const robinson = results.findIndex((a) => a.icao === "TE17");
    expect(robinson).toBeGreaterThan(london);
  });

  it("still honours exact code lookups", () => {
    expect(searchResults("LHR")[0]?.icao).toBe("EGLL");
    expect(searchResults("EGLL")[0]?.icao).toBe("EGLL");
    expect(searchResults("EHRD")[0]?.icao).toBe("EHRD");
  });

  it("is not Heathrow-specific: major fields win their own name generally", () => {
    // Each of these has smaller same-name or same-city entries in the catalogue.
    expect(searchResults("Gatwick")[0]?.icao).toBe("EGKK");
    expect(searchResults("Schiphol")[0]?.icao).toBe("EHAM");
    expect(searchResults("Rotterdam")[0]?.icao).toBe("EHRD");
  });

  it("prefers the larger scheduled field when relevance ties", () => {
    const results = searchResults("London");
    // London City, Gatwick, Heathrow, Luton, Stansted are all "London" entries;
    // whichever leads must at least be a real scheduled airport, never a strip.
    expect(results[0]?.scheduled).toBe(true);
    expect(results[0]?.type).not.toBe("small_airport");
  });

  it("never ranks an unscheduled strip first for a major airport's own name", () => {
    for (const query of ["Heathrow", "Gatwick", "Schiphol", "Charles de Gaulle"]) {
      const top = searchResults(query)[0];
      expect(top, query).toBeDefined();
      expect(top?.scheduled, `${query} -> ${top?.icao} ${top?.name}`).toBe(true);
    }
  });
});
