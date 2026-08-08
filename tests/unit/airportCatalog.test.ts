import { describe, expect, it } from "vitest";
import {
  airportMatchesQuery,
  airportSearchRank,
  type AirportCatalogEntry
} from "../../src/data/AirportCatalog";

function airport(iata: string, municipality: string, name: string): AirportCatalogEntry {
  return {
    id: iata.toLowerCase(), icao: `V${iata}`, iata, name,
    type: "large_airport", municipality, country: "Test", region: "Test",
    continent: "AS", latitude: 0, longitude: 0, elevationM: 0,
    scheduled: true, scenic: false, runways: []
  };
}

describe("global airport search", () => {
  const examples = [
    airport("DEL", "New Delhi", "Indira Gandhi International Airport"),
    airport("BOM", "Mumbai", "Chhatrapati Shivaji Maharaj International Airport"),
    airport("MCT", "Muscat", "Muscat International Airport"),
    airport("DXB", "Dubai", "Dubai International Airport")
  ];

  it.each(["DEL", "Delhi", "Mumbai", "Muscat", "Dubai"])("finds %s globally", (query) => {
    expect(examples.some((entry) => airportMatchesQuery(entry, query))).toBe(true);
  });

  it("ranks an exact IATA code ahead of a name-only match", () => {
    const exact = airport("DXB", "Dubai", "Dubai International Airport");
    const incidental = airport("DWC", "Dubai", "Dubai World Central");
    expect(airportSearchRank(exact, "DXB")).toBeLessThan(airportSearchRank(incidental, "DXB"));
  });
});
