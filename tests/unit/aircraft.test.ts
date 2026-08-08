import { describe, expect, it } from "vitest";
import { aircraft, aircraftCategories } from "../../src/data/aircraft";

describe("aircraft data", () => {
  it("has multiple categories from the legacy hangar idea", () => {
    expect(aircraftCategories).toContain("Fighter Jets");
    expect(aircraftCategories).toContain("Commercial Airliners");
    expect(aircraftCategories).toContain("Cargo Planes");
    expect(aircraftCategories.length).toBeGreaterThanOrEqual(5);
  });

  it("keeps every aircraft valid for the hangar UI", () => {
    for (const plane of aircraft) {
      expect(plane.id).toMatch(/^[a-z0-9-]+$/);
      expect(plane.displayName.length).toBeGreaterThan(2);
      expect(plane.speed).toBeGreaterThan(0);
      expect(plane.health).toBeGreaterThan(0);
      expect(plane.fuel).toBeGreaterThan(0);
      expect(plane.takeoffSpeed).toBeGreaterThan(0);
      expect(plane.description.length).toBeGreaterThan(20);
    }
  });

  it("includes non-combat aircraft for friendly missions", () => {
    expect(aircraft.some((plane) => plane.tags.includes("airliner"))).toBe(true);
    expect(aircraft.some((plane) => plane.tags.includes("cargo"))).toBe(true);
    expect(aircraft.some((plane) => plane.tags.includes("helicopter"))).toBe(true);
  });
});
