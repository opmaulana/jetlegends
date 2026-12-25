import { JulianDate, type Viewer } from "cesium";
import { describe, expect, it } from "vitest";
import { CesiumSunClock, setCesiumLocalTime } from "../../src/cesium/CesiumFlightViewer";

function fakeViewer() {
  const writes: JulianDate[] = [];
  const clock = {
    get currentTime(): JulianDate {
      return writes.at(-1)!;
    },
    set currentTime(time: JulianDate) {
      writes.push(time);
    }
  };
  return { viewer: { clock } as unknown as Viewer, writes };
}

describe("Cesium sun clock", () => {
  it("rewrites the clock once per local minute, not once per frame", () => {
    const { viewer, writes } = fakeViewer();
    const clock = new CesiumSunClock();
    // 22:00:30, mid-minute.
    const start = (22 * 60 + 0.5) / 1440;
    // Two seconds of 120 Hz frames with the time of day advancing in real time.
    for (let frame = 0; frame < 240; frame += 1) {
      clock.sync(viewer, start + frame / 120 / 86_400, -73.98);
    }
    expect(writes).toHaveLength(1);
    expect(clock.sync(viewer, start + 61 / 86_400, -73.98)).toBe(true);
    expect(writes).toHaveLength(2);
  });

  it("follows the observer across longitude, one minute of solar time at a time", () => {
    const { viewer, writes } = fakeViewer();
    const clock = new CesiumSunClock();
    clock.sync(viewer, 0.5, -73.98);
    expect(clock.sync(viewer, 0.5, -73.8)).toBe(false);
    expect(clock.sync(viewer, 0.5, -73.7)).toBe(true);
    // Each write is exactly what the direct conversion gives for that observer.
    const { viewer: reference, writes: expected } = fakeViewer();
    setCesiumLocalTime(reference, 0.5, -73.7);
    expect(JulianDate.equals(writes.at(-1)!, expected[0])).toBe(true);
  });

  it("writes immediately when the time of day jumps", () => {
    const { viewer, writes } = fakeViewer();
    const clock = new CesiumSunClock();
    clock.sync(viewer, 0.9, 10);
    clock.sync(viewer, 0.25, 10);
    expect(writes).toHaveLength(2);
  });
});
