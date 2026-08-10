import { describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import {
  FloatingOrigin,
  rebaseRenderPosition,
  renderFrameRotation
} from "../../src/game/FloatingOrigin";
import { geodeticToECEF, type GeodeticCoord } from "../../src/world/GeoCoordinates";
import {
  clearAirports,
  findRunway,
  rebaseAirports,
  registerAirport,
  type AirportSite
} from "../../src/world/airport/AirportRegistry";

describe("FloatingOrigin Manager", () => {
  it("initializes with reference geodetic location", () => {
    const initGeo: GeodeticCoord = { latitude: 37.7749, longitude: -122.4194, altitude: 500 };
    const origin = new FloatingOrigin(initGeo, 3000);

    const geo = origin.currentRefGeodetic;
    expect(geo.latitude).toBeCloseTo(37.7749, 4);
    expect(geo.longitude).toBeCloseTo(-122.4194, 4);
    expect(geo.altitude).toBeCloseTo(500, 2);
  });

  it("does not rebase when observer moves within threshold distance", () => {
    const initGeo: GeodeticCoord = { latitude: 40.6413, longitude: -73.7781, altitude: 10 };
    const origin = new FloatingOrigin(initGeo, 3000);
    const callback = vi.fn();
    origin.onRebase(callback);

    // Move observer 1,500m east in local render coordinates
    const localPos = new THREE.Vector3(1500, 10, 0);
    const rebased = origin.setObserverRenderLocal(localPos);

    expect(rebased).toBe(false);
    expect(callback).not.toHaveBeenCalled();
  });

  it("does not rebase during an ordinary regional flight or climb", () => {
    const origin = new FloatingOrigin({ latitude: 40.6413, longitude: -73.7781, altitude: 10 });
    const callback = vi.fn();
    origin.onRebase(callback);

    expect(origin.setObserverRenderLocal(new THREE.Vector3(80_000, 60_000, 70_000))).toBe(false);
    expect(callback).not.toHaveBeenCalled();
    expect(origin.setObserverRenderLocal(new THREE.Vector3(260_000, 0, 0))).toBe(true);
    expect(callback).toHaveBeenCalledOnce();
  });

  it("triggers rebase when observer moves past threshold distance", () => {
    const initGeo: GeodeticCoord = { latitude: 40.6413, longitude: -73.7781, altitude: 10 };
    const origin = new FloatingOrigin(initGeo, 3000);
    const callback = vi.fn();
    origin.onRebase(callback);

    // Move observer 4,000m north in local render coordinates
    const localPos = new THREE.Vector3(0, 10, 4000);
    const rebased = origin.setObserverRenderLocal(localPos);

    expect(rebased).toBe(true);
    expect(callback).toHaveBeenCalledOnce();

    const [deltaENU] = callback.mock.calls[0];
    expect(deltaENU.z).toBeCloseTo(4000, 0);

    // After rebase, the observer's local render position relative to the new origin is ~0
    const newRenderLocal = origin.ecefToRenderLocal(origin.currentObserverECEF);
    expect(newRenderLocal.length()).toBeCloseTo(0, 3);
  });

  it("preserves authoritative geodetic position across rebase operations", () => {
    const targetGeo: GeodeticCoord = { latitude: 51.47, longitude: -0.4543, altitude: 10000 };
    const origin = new FloatingOrigin(targetGeo, 2000);

    const observerGeoBefore = origin.currentObserverGeodetic;
    origin.rebase();
    const observerGeoAfter = origin.currentObserverGeodetic;

    expect(observerGeoAfter.latitude).toBeCloseTo(observerGeoBefore.latitude, 5);
    expect(observerGeoAfter.longitude).toBeCloseTo(observerGeoBefore.longitude, 5);
    expect(observerGeoAfter.altitude).toBeCloseTo(observerGeoBefore.altitude, 2);
  });

  it("rotates velocity and attitude axes between distant tangent frames", () => {
    const oldOrigin = geodeticToECEF({ latitude: 0, longitude: 0, altitude: 1000 });
    const newOrigin = geodeticToECEF({ latitude: 0, longitude: 90, altitude: 1000 });
    const rotation = renderFrameRotation(oldOrigin, newOrigin);

    // Render +X is *west* — see `enuToRenderLocal` — so it points toward −ECEF Y
    // at longitude 0, which at longitude 90 is local down.
    const west = new THREE.Vector3(1, 0, 0).applyQuaternion(rotation);
    expect(west.x).toBeCloseTo(0, 5);
    expect(west.y).toBeCloseTo(-1, 5);
    expect(west.z).toBeCloseTo(0, 5);
  });

  it("preserves a point's global location across an exact frame change", () => {
    const oldOrigin = geodeticToECEF({ latitude: 27.99, longitude: 86.93, altitude: 9000 });
    const newOrigin = geodeticToECEF({ latitude: 28.04, longitude: 87.02, altitude: 12000 });
    const local = new THREE.Vector3(740, 3300, 1800);
    const moved = rebaseRenderPosition(local, oldOrigin, newOrigin);

    const oldFrame = new FloatingOrigin({ latitude: 27.99, longitude: 86.93, altitude: 9000 });
    const newFrame = new FloatingOrigin({ latitude: 28.04, longitude: 87.02, altitude: 12000 });
    const ecefBefore = oldFrame.renderLocalToECEF(local);
    const ecefAfter = newFrame.renderLocalToECEF(moved);
    expect(ecefAfter.x).toBeCloseTo(ecefBefore.x, 5);
    expect(ecefAfter.y).toBeCloseTo(ecefBefore.y, 5);
    expect(ecefAfter.z).toBeCloseTo(ecefBefore.z, 5);
  });

  it("keeps repeated climbs continuous through vertical origin rebases", () => {
    const origin = new FloatingOrigin({ latitude: 27.99, longitude: 86.93, altitude: 1000 }, 3000);
    const aircraftLocal = new THREE.Vector3();
    let rebases = 0;

    origin.onRebase((_delta, oldOrigin, newOrigin) => {
      rebaseRenderPosition(aircraftLocal, oldOrigin, newOrigin, aircraftLocal);
      rebases += 1;
    });

    let previousAltitude = origin.currentObserverGeodetic.altitude;
    for (let step = 0; step < 30; step += 1) {
      aircraftLocal.y += 1000;
      origin.setObserverRenderLocal(aircraftLocal);
      const altitude = origin.currentObserverGeodetic.altitude;
      expect(altitude).toBeGreaterThan(previousAltitude + 999);
      expect(altitude).toBeLessThan(previousAltitude + 1001);
      previousAltitude = altitude;
    }

    expect(rebases).toBeGreaterThan(5);
    expect(previousAltitude).toBeCloseTo(31_000, 0);
  });

  it("rebases the physical runway with its visible airport", () => {
    const oldFrame = new FloatingOrigin(
      { latitude: 40.6413, longitude: -73.7781, altitude: 4 },
      20_000
    );
    const site: AirportSite = {
      id: "rebase-test",
      x: 9000,
      z: 1200,
      elevation: 4,
      heading: Math.PI / 2,
      runwayLength: 3000,
      runwayWidth: 60,
      flatRadius: 2000,
      blendRadius: 3500,
      runways: [{
        id: "09/27",
        x: 0,
        z: 0,
        heading: Math.PI / 2,
        length: 3000,
        width: 60,
        surface: "asphalt",
        lighted: true,
        leElevation: 0,
        heElevation: 2
      }]
    };

    clearAirports();
    registerAirport(site);
    const oldOrigin = { ...oldFrame.currentOriginECEF };
    oldFrame.setObserverRenderLocal(new THREE.Vector3(22_000, 0, 0));
    const newOrigin = { ...oldFrame.currentOriginECEF };
    rebaseAirports(oldOrigin, newOrigin);

    const runway = site.runways![0];
    const physicalCentre = findRunway(site.x + runway.x, site.z + runway.z);
    expect(physicalCentre?.onRunway).toBe(true);
    // The old local coordinates must no longer contain an invisible collision
    // runway after the origin has moved roughly 22 km east.
    expect(findRunway(9000, 1200)).toBeNull();
    clearAirports();
  });
});
