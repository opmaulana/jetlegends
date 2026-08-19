import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isSearchableGeodetic } from "../../src/game/Game";
import { NavigationSystem } from "../../src/ui/NavigationSystem";

/**
 * Airport installation is a world operation; navigation intent belongs to the
 * player. `installAirport` used to do both, so choosing a departure field
 * silently overwrote an already-chosen destination.
 *
 * `Game` pulls in THREE, Cesium and the whole scene graph and is not
 * constructible under Vitest, so the decoupling is guarded structurally against
 * the source. The pure pieces are covered behaviourally.
 */
const GAME_SOURCE = readFileSync(
  fileURLToPath(new URL("../../src/game/Game.ts", import.meta.url)),
  "utf8"
);

function methodBody(source: string, signature: string): string {
  const start = source.indexOf(signature);
  expect(start, `anchor not found: ${signature}`).toBeGreaterThan(-1);
  const next = source.indexOf("\n  private ", start + signature.length);
  return source.slice(start, next === -1 ? source.length : next);
}

describe("airport installation does not rewrite navigation intent", () => {
  it("installAirport never sets a destination", () => {
    const install = methodBody(GAME_SOURCE, "private installAirport(");
    expect(install).not.toContain("setDestination");
  });

  it("an explicit destination command is still what sets the destination", () => {
    // The store command handler owns destination intent.
    expect(GAME_SOURCE).toContain('if (next.airportCommand.kind === "destination")');
    const handler = GAME_SOURCE.slice(
      GAME_SOURCE.indexOf('if (next.airportCommand.kind === "destination")')
    ).slice(0, 400);
    expect(handler).toContain("this.navSystem.setDestination(");
  });

  it("Zen still owns its own destination, because choosing it is the command", () => {
    const zen = methodBody(GAME_SOURCE, "private beginZenFlight(target: ZenTarget): void {");
    expect(zen).toContain("this.navSystem.setDestination(");
  });
});

describe("navigation destination lifecycle", () => {
  it("starts with no destination rather than a fixed seed airport", () => {
    expect(new NavigationSystem().getDestination()).toBeNull();
  });

  it("keeps an explicitly chosen destination until something else chooses one", () => {
    const nav = new NavigationSystem();
    const rotterdam = {
      id: "ehrd",
      icao: "EHRD",
      name: "Rotterdam The Hague Airport",
      geodetic: { latitude: 51.9569, longitude: 4.4372, altitude: 0 },
      headingRad: 0,
      runwayLengthMeters: 2200,
      runwayWidthMeters: 45,
      runwayName: "06/24",
      glideslopeAngleDeg: 3,
      flatRadiusMeters: 0,
      blendRadiusMeters: 0
    };
    nav.setDestination(rotterdam);
    expect(nav.getDestination()?.icao).toBe("EHRD");
  });
});

describe("crash recovery cannot search the catalogue from a bad position", () => {
  it("accepts real positions", () => {
    expect(isSearchableGeodetic({ latitude: 51.4706, longitude: -0.4619 })).toBe(true);
    expect(isSearchableGeodetic({ latitude: -90, longitude: 180 })).toBe(true);
  });

  it("rejects NaN, infinite and out-of-range coordinates", () => {
    for (const bad of [
      { latitude: Number.NaN, longitude: -0.4619 },
      { latitude: 51.47, longitude: Number.NaN },
      { latitude: Number.POSITIVE_INFINITY, longitude: 0 },
      { latitude: 0, longitude: Number.NEGATIVE_INFINITY },
      { latitude: 91, longitude: 0 },
      { latitude: 0, longitude: 181 }
    ]) {
      expect(isSearchableGeodetic(bad), JSON.stringify(bad)).toBe(false);
    }
  });
});
