import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PopulationDensityProvider,
  settlementClassForDensity
} from "../../src/world/PopulationDensityProvider";

afterEach(() => vi.unstubAllGlobals());

describe("GPWv4 settlement density", () => {
  it.each([
    [0, "none"],
    [25, "village"],
    [250, "town"],
    [1_000, "city"],
    [5_000, "metropolis"]
  ] as const)("classifies %s people/km² as %s", (density, expected) => {
    expect(settlementClassForDensity(density)).toBe(expected);
  });

  it("reads the public NASA SEDAC 2020 sample as a numeric density", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ samples: [{ value: "4133.646972656" }] })
    });
    vi.stubGlobal("fetch", fetchMock);
    const provider = new PopulationDensityProvider(true);
    await expect(provider.getDensity(28.6, 77.2)).resolves.toBeCloseTo(4133.647, 3);
    const url = String(fetchMock.mock.calls[0][0]);
    expect(url).toContain("gis.earthdata.nasa.gov");
    expect(url).toContain("1593576000000");
  });
});
