import * as THREE from "three";
import { decorateFromAirportPack } from "./AirportAssetKit";
import { headingToRenderYaw } from "../GeoCoordinates";
import {
  registerAirport,
  siteRunways,
  type AirportRunwaySite,
  type AirportSite
} from "./AirportRegistry";

/**
 * Builds the visual airfield: runway surface, markings, edge and threshold
 * lights, a parallel taxiway, apron and a control tower.
 *
 * The geometry is laid out in runway-aligned space and then rotated as a whole,
 * so every marking stays square to the centreline regardless of the runway's
 * heading.
 */

const ASPHALT = 0x2e3238;
const PAINT = 0xe8eef2;

type PavementKind = "asphalt" | "concrete" | "grass";

/**
 * Map an OurAirports surface code to a pavement material.
 *
 * The catalog stores short ICAO-style codes (`ASP`, `CON`, `PEM`), not prose.
 * A previous substring test against words like "asphalt" matched almost
 * nothing — `"asph"` does not contain `"asphalt"` — so 9,839 of the catalog's
 * 10,088 runways classified as unpaved and rendered as green grass fields.
 * Cape Town, JFK and Delhi are all `ASP`.
 *
 * Codes are checked as prefixes because the field is inconsistently spelled
 * across sources (`ASP`, `ASPH`, `Asphalt`, `asphalt-grooved`).
 */
export function classifyRunwaySurface(surface: string): {
  paved: boolean;
  kind: PavementKind;
} {
  const code = String(surface ?? "").trim().toLowerCase();

  // Concrete first: "concrete" would otherwise be caught by a broader test.
  if (/^(con|pem|per|com|cop|portland)/.test(code)) {
    return { paved: true, kind: "concrete" };
  }
  if (/^(asp|asf|bit|tar|pav|mac)/.test(code)) {
    return { paved: true, kind: "asphalt" };
  }
  // Everything else — grass, gravel, dirt, water, unknown — stays unpaved.
  return { paved: false, kind: "grass" };
}

function pavementTexture(kind: PavementKind): THREE.CanvasTexture {
  const size = 256;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext("2d")!;
  const base = kind === "asphalt" ? 50 : kind === "concrete" ? 158 : 84;
  context.fillStyle = `rgb(${base},${kind === "grass" ? base + 18 : base},${kind === "grass" ? base - 6 : base})`;
  context.fillRect(0, 0, size, size);

  // Deterministic aggregate/grain. Airport plates need a distinct material
  // read from the surrounding Sentinel/DEM surface even before decorations load.
  for (let index = 0; index < 5_000; index += 1) {
    const x = (index * 73 + index * index * 17) % size;
    const y = (index * 151 + index * index * 11) % size;
    const shade = ((index * 37) % 31) - 15;
    context.fillStyle = kind === "grass"
      ? `rgba(${70 + shade},${104 + shade},${58 + shade},0.28)`
      : `rgba(${base + shade},${base + shade},${base + shade},0.24)`;
    context.fillRect(x, y, kind === "grass" ? 2 : 1, 1);
  }
  if (kind === "concrete") {
    context.strokeStyle = "rgba(55,60,64,0.34)";
    context.lineWidth = 2;
    for (let line = 0; line <= size; line += 64) {
      context.beginPath(); context.moveTo(line, 0); context.lineTo(line, size); context.stroke();
      context.beginPath(); context.moveTo(0, line); context.lineTo(size, line); context.stroke();
    }
  } else if (kind === "asphalt") {
    context.strokeStyle = "rgba(18,20,22,0.28)";
    context.lineWidth = 1;
    for (let crack = 0; crack < 14; crack += 1) {
      context.beginPath();
      context.moveTo((crack * 47) % size, (crack * 83) % size);
      context.lineTo((crack * 47 + 28) % size, (crack * 83 + 51) % size);
      context.stroke();
    }
  } else {
    context.fillStyle = "rgba(210,225,160,0.07)";
    for (let stripe = 0; stripe < size; stripe += 18) context.fillRect(stripe, 0, 7, size);
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(kind === "grass" ? 10 : 18, kind === "grass" ? 10 : 42);
  texture.anisotropy = 8;
  return texture;
}

/** Runway heading in degrees, rounded to the nearest 10, as painted numbers. */
/**
 * Runway designators, preferring the published pair over a derived one.
 *
 * Painted designators are *magnetic* and rounded to the nearest 10°, while
 * `runway.heading` is a *true* bearing computed from the threshold coordinates.
 * Deriving the number from true heading therefore disagrees with the real
 * markings by however much magnetic variation is local: Cape Town's 01/19
 * (heading 346° true) came out as "35/17", a whole 2.5 designators off.
 *
 * The catalog already carries the published pair in `id` ("01/19", "11R/29L"),
 * low end first — matching the `leLat` and `heLat` fields. Use it, and only fall
 * back to the geometric estimate when the id is missing or malformed.
 */
export function runwayDesignators(id: string, headingRadians: number): [string, string] {
  const parts = String(id ?? "").split("/");
  if (parts.length === 2) {
    const le = parts[0].trim().toUpperCase();
    const he = parts[1].trim().toUpperCase();
    // Designators are 1-36 with an optional L/C/R parallel suffix.
    if (/^\d{1,2}[LCR]?$/.test(le) && /^\d{1,2}[LCR]?$/.test(he)) {
      const pad = (value: string) =>
        /^\d[LCR]?$/.test(value) ? `0${value}` : value;
      return [pad(le), pad(he)];
    }
  }
  return headingNumbers(headingRadians);
}

function headingNumbers(headingRadians: number): [string, string] {
  let degrees = (headingRadians * 180) / Math.PI;
  degrees = ((degrees % 360) + 360) % 360;
  const primary = Math.round(degrees / 10) || 36;
  const reciprocal = ((primary + 17) % 36) + 1;
  return [String(primary).padStart(2, "0"), String(reciprocal).padStart(2, "0")];
}

/** Draw runway numbers into a canvas texture (cheaper than extruded text). */
function numberTexture(text: string): THREE.CanvasTexture {
  const size = 256;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d")!;
  ctx.clearRect(0, 0, size, size);
  ctx.fillStyle = "#e8eef2";
  ctx.font = "bold 150px Inter, Arial, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, size / 2, size / 2);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

function distanceToRunway(x: number, z: number, runway: AirportRunwaySite): number {
  const half = runway.length / 2;
  const dx = Math.sin(runway.heading) * half;
  const dz = Math.cos(runway.heading) * half;
  const ax = runway.x - dx;
  const az = runway.z - dz;
  const bx = runway.x + dx;
  const bz = runway.z + dz;
  const lengthSquared = Math.max(1, (bx - ax) ** 2 + (bz - az) ** 2);
  const along = Math.min(1, Math.max(0, ((x - ax) * (bx - ax) + (z - az) * (bz - az)) / lengthSquared));
  return Math.hypot(x - (ax + (bx - ax) * along), z - (az + (bz - az) * along));
}

/** Shared physical siting used by both airport geometry and DEM earthworks. */
export function airportFacilityLayout(
  runways: AirportRunwaySite[],
  className: "large" | "medium" | "small"
): { x: number; z: number; side: number; radius: number } {
  const primary = runways[0];
  const offset = className === "large" ? 270 : className === "medium" ? 150 : 72;
  let bestSide = 1;
  let bestClearance = -Infinity;
  for (const side of [-1, 1]) {
    const x = primary.x + Math.cos(primary.heading) * offset * side;
    const z = primary.z - Math.sin(primary.heading) * offset * side;
    const clearance = Math.min(...runways.map((runway) => distanceToRunway(x, z, runway)));
    if (clearance > bestClearance) {
      bestClearance = clearance;
      bestSide = side;
    }
  }
  return {
    x: primary.x + Math.cos(primary.heading) * offset * bestSide,
    z: primary.z - Math.sin(primary.heading) * offset * bestSide,
    side: bestSide,
    radius: className === "large" ? 330 : className === "medium" ? 175 : 62
  };
}

export class AirportBuilder {
  readonly group = new THREE.Group();
  readonly site: AirportSite;
  /** Resolves when optional detailed terminal/vehicle assets have settled. */
  readonly ready: Promise<void>;
  private readonly lightMaterial: THREE.MeshBasicMaterial;
  private readonly disposables: Array<THREE.BufferGeometry | THREE.Material | THREE.Texture> = [];
  private readonly pavementMaterials = new Map<PavementKind, THREE.MeshStandardMaterial>();

  /**
   * @param buildGeometry Draw the airfield, or only register it.
   *
   * Under Cesium the pavement is never shown: the globe's own imagery is the
   * runway, and this group is hidden the moment the viewer attaches. Building
   * it anyway meant generating canvas textures, marking meshes, lights, taxiway,
   * apron and tower for an airfield that is discarded seconds later — visible at
   * startup as a runway that appears and then vanishes. Registration is the part
   * that matters regardless, because terrain flattening and wheel collision both
   * read the registered site.
   */
  constructor(site: AirportSite, buildGeometry = true) {
    this.site = site;
    registerAirport(site);

    this.group.name = `airport-${site.id}`;
    this.group.position.set(site.x, site.elevation, site.z);
    this.group.rotation.y = site.runways?.length ? 0 : site.heading;

    this.lightMaterial = new THREE.MeshBasicMaterial({ color: 0xfff2cc });
    this.disposables.push(this.lightMaterial);

    if (!buildGeometry) this.ready = Promise.resolve();
    else if (site.runways?.length) this.ready = this.buildMappedAirport();
    else {
      this.buildRunway();
      this.buildMarkings();
      this.buildLights();
      this.buildTaxiwayAndApron();
      this.buildTower();
      this.ready = Promise.resolve();
    }
  }

  private buildMappedAirport(): Promise<void> {
    const runways = siteRunways(this.site);
    for (const runway of runways) this.buildMappedRunway(runway);

    const primary = runways[0];
    const className = this.site.airportClass ?? "medium";
    const layout = airportFacilityLayout(runways, className);
    const apronX = layout.x;
    const apronZ = layout.z;
    if (className !== "small") {
      for (const runway of runways) {
        const towardApron =
          (apronX - runway.x) * Math.cos(runway.heading)
          + (apronZ - runway.z) * -Math.sin(runway.heading);
        this.buildMappedTaxiway(runway, towardApron >= 0 ? 1 : -1);
      }
    }
    this.buildMappedFacilities(primary, apronX, apronZ);
    return decorateFromAirportPack(
      this.group,
      this.site.airportClass ?? "medium",
      apronX + Math.cos(primary.heading) * 75,
      apronZ - Math.sin(primary.heading) * 75
    );
  }

  private buildMappedTaxiway(runway: AirportRunwaySite, side: number): void {
    const surfaceName = runway.surface.toLowerCase();
    if (!/asphalt|concrete|paved|bituminous|tarmac/.test(surfaceName)) return;
    const width = this.site.airportClass === "large" ? 24 : 18;
    const offset = side * (runway.width / 2 + (this.site.airportClass === "large" ? 58 : 42));
    const rise = runway.heElevation - runway.leElevation;
    const group = new THREE.Group();
    group.position.set(runway.x, (runway.leElevation + runway.heElevation) * 0.5, runway.z);
    group.rotation.order = "YXZ";
    group.rotation.y = runway.heading;
    group.rotation.x = -Math.atan2(rise, runway.length);
    this.group.add(group);

    const material = this.pavementMaterial("asphalt");
    const taxiway = new THREE.Mesh(
      this.track(new THREE.PlaneGeometry(width, runway.length * 0.82)),
      material
    );
    taxiway.rotation.x = -Math.PI / 2;
    taxiway.position.set(offset, 0.24, 0);
    taxiway.receiveShadow = true;
    group.add(taxiway);

    const connectorCount = this.site.airportClass === "large" ? 5 : 3;
    for (let index = 0; index < connectorCount; index += 1) {
      const z = -runway.length * 0.34 + index * (runway.length * 0.68 / Math.max(1, connectorCount - 1));
      const connector = new THREE.Mesh(
        this.track(new THREE.PlaneGeometry(Math.abs(offset) - runway.width / 2, width)),
        material
      );
      connector.rotation.x = -Math.PI / 2;
      connector.position.set(side * (runway.width / 2 + (Math.abs(offset) - runway.width / 2) / 2), 0.25, z);
      connector.receiveShadow = true;
      group.add(connector);
    }
  }

  private buildMappedRunway(runway: AirportRunwaySite): void {
    const runwayGroup = new THREE.Group();
    const rise = runway.heElevation - runway.leElevation;
    runwayGroup.position.set(
      runway.x,
      (runway.leElevation + runway.heElevation) * 0.5,
      runway.z
    );
    runwayGroup.rotation.order = "YXZ";
    runwayGroup.rotation.y = runway.heading;
    runwayGroup.rotation.x = -Math.atan2(rise, runway.length);
    runwayGroup.name = `runway-${runway.id}`;
    this.group.add(runwayGroup);

    const { paved, kind } = classifyRunwaySurface(runway.surface);
    const engineeredBase = new THREE.Mesh(
      this.track(new THREE.PlaneGeometry(runway.width + (paved ? 22 : 10), runway.length + 46)),
      this.pavementMaterial(paved ? "asphalt" : "grass")
    );
    engineeredBase.rotation.x = -Math.PI / 2;
    engineeredBase.position.y = 0.16;
    engineeredBase.receiveShadow = true;
    runwayGroup.add(engineeredBase);
    const surface = new THREE.Mesh(
      this.track(new THREE.PlaneGeometry(runway.width, runway.length)),
      this.pavementMaterial(kind)
    );
    surface.rotation.x = -Math.PI / 2;
    surface.position.y = 0.32;
    surface.receiveShadow = true;
    runwayGroup.add(surface);

    if (paved) {
      const paint = this.track(new THREE.MeshStandardMaterial({ color: PAINT, roughness: 0.72 }));
      const dashGeometry = this.track(new THREE.PlaneGeometry(1.4, 28));
      const count = Math.max(3, Math.floor((runway.length - 180) / 55));
      for (let i = 0; i < count; i += 1) {
        const dash = new THREE.Mesh(dashGeometry, paint);
        dash.rotation.x = -Math.PI / 2;
        dash.position.set(0, 0.38, -runway.length / 2 + 90 + i * ((runway.length - 180) / Math.max(1, count - 1)));
        runwayGroup.add(dash);
      }
      for (const end of [-1, 1]) {
        const bar = new THREE.Mesh(this.track(new THREE.PlaneGeometry(runway.width * 0.86, 3)), paint);
        bar.rotation.x = -Math.PI / 2;
        bar.position.set(0, 0.39, end * (runway.length / 2 - 10));
        runwayGroup.add(bar);
        const keyCount = Math.max(4, Math.min(8, Math.floor(runway.width / 5)));
        for (let key = 0; key < keyCount; key += 1) {
          const stripe = new THREE.Mesh(this.track(new THREE.PlaneGeometry(2.4, 28)), paint);
          stripe.rotation.x = -Math.PI / 2;
          stripe.position.set((key - (keyCount - 1) / 2) * 4.2, 0.385, end * (runway.length / 2 - 32));
          runwayGroup.add(stripe);
        }
      }

      const [leNumber, heNumber] = runwayDesignators(runway.id, runway.heading);
      for (const [text, end] of [[leNumber, -1], [heNumber, 1]] as Array<[string, number]>) {
        const texture = this.track(numberTexture(text));
        const label = new THREE.Mesh(
          this.track(new THREE.PlaneGeometry(Math.min(22, runway.width * 0.55), Math.min(22, runway.width * 0.55))),
          this.track(new THREE.MeshStandardMaterial({ map: texture, transparent: true, roughness: 0.72 }))
        );
        label.rotation.x = -Math.PI / 2;
        label.rotation.z = end > 0 ? Math.PI : 0;
        label.position.set(0, 0.395, end * (runway.length / 2 - 68));
        runwayGroup.add(label);
      }
    }

    if (runway.lighted) {
      const spacing = 70;
      const perSide = Math.max(2, Math.floor(runway.length / spacing));
      const lights = new THREE.InstancedMesh(
        this.track(new THREE.SphereGeometry(0.65, 5, 4)),
        this.lightMaterial,
        perSide * 2
      );
      const marker = new THREE.Object3D();
      let index = 0;
      for (let i = 0; i < perSide; i += 1) {
        const z = -runway.length / 2 + (i + 0.5) * (runway.length / perSide);
        for (const edge of [-1, 1]) {
          marker.position.set(edge * (runway.width / 2 + 1.8), 0.75, z);
          marker.updateMatrix();
          lights.setMatrixAt(index++, marker.matrix);
        }
      }
      lights.instanceMatrix.needsUpdate = true;
      runwayGroup.add(lights);
    }
  }

  private buildMappedFacilities(primary: AirportRunwaySite, apronX: number, apronZ: number): void {
    // Render-frame yaw: `primary.heading` is a compass bearing, and every
    // sin/cos and mesh rotation below is in render space.
    const heading = headingToRenderYaw(primary.heading);
    const className = this.site.airportClass ?? "medium";
    const side = ((apronX - primary.x) * Math.cos(heading) + (apronZ - primary.z) * -Math.sin(heading)) >= 0 ? 1 : -1;
    const dimensions = className === "large"
      ? { apronWidth: 520, apronDepth: 340, terminalWidth: 310, terminalHeight: 34, terminalDepth: 66 }
      : className === "small"
        ? { apronWidth: 78, apronDepth: 54, terminalWidth: 38, terminalHeight: 8, terminalDepth: 16 }
        : { apronWidth: 240, apronDepth: 180, terminalWidth: 150, terminalHeight: 20, terminalDepth: 38 };
    const apron = new THREE.Mesh(
      this.track(new THREE.PlaneGeometry(dimensions.apronWidth, dimensions.apronDepth)),
      this.pavementMaterial(className === "small" ? "asphalt" : "concrete")
    );
    apron.rotation.x = -Math.PI / 2;
    apron.rotation.z = -heading;
    apron.position.set(apronX, 0.24, apronZ);
    apron.receiveShadow = true;
    this.group.add(apron);

    // Painted stand guidance and service lanes sit on the engineered apron,
    // making its concrete/asphalt plate visually independent of the terrain.
    const apronPaint = this.track(new THREE.MeshStandardMaterial({ color: 0xd8bb45, roughness: 0.75 }));
    const standCount = className === "large" ? 12 : className === "medium" ? 6 : 2;
    for (let stand = 0; stand < standCount; stand += 1) {
      const line = new THREE.Mesh(
        this.track(new THREE.PlaneGeometry(1.1, dimensions.apronDepth * 0.42)),
        apronPaint
      );
      line.rotation.x = -Math.PI / 2;
      line.rotation.z = -heading;
      const lateral = (stand - (standCount - 1) / 2) * (dimensions.apronWidth * 0.78 / standCount);
      line.position.set(
        apronX + Math.sin(heading) * lateral,
        0.29,
        apronZ + Math.cos(heading) * lateral
      );
      this.group.add(line);
    }

    const terminal = new THREE.Group();
    terminal.position.set(
      apronX + Math.cos(heading) * dimensions.apronDepth * 0.36 * side,
      0,
      apronZ - Math.sin(heading) * dimensions.apronDepth * 0.36 * side
    );
    terminal.rotation.y = heading;
    const wall = this.track(new THREE.MeshStandardMaterial({ color: 0xb6bdc4, roughness: 0.7 }));
    const glass = this.track(new THREE.MeshStandardMaterial({ color: 0x18394a, roughness: 0.18, metalness: 0.22 }));
    const body = new THREE.Mesh(
      this.track(new THREE.BoxGeometry(dimensions.terminalWidth, dimensions.terminalHeight, dimensions.terminalDepth)),
      wall
    );
    body.position.y = dimensions.terminalHeight / 2;
    body.castShadow = body.receiveShadow = true;
    terminal.add(body);
    const concourse = new THREE.Mesh(
      this.track(new THREE.BoxGeometry(dimensions.terminalWidth * 0.88, Math.max(3, dimensions.terminalHeight * 0.34), 4)),
      glass
    );
    concourse.position.set(0, dimensions.terminalHeight * 0.72, -dimensions.terminalDepth / 2 - 0.2);
    terminal.add(concourse);

    if (className === "large") {
      // Multiple gate fingers make a hub read as a hub from the air instead of
      // one oversized rectangular building.
      for (let index = -2; index <= 2; index += 1) {
        const finger = new THREE.Mesh(this.track(new THREE.BoxGeometry(12, 7, 74)), wall);
        finger.position.set(index * 55, 4, -dimensions.terminalDepth / 2 - 35);
        finger.castShadow = finger.receiveShadow = true;
        terminal.add(finger);
        for (const gateSide of [-1, 1]) {
          const jetway = new THREE.Mesh(this.track(new THREE.BoxGeometry(16, 3, 3)), glass);
          jetway.position.set(index * 55 + gateSide * 13, 4.5, -dimensions.terminalDepth / 2 - 57);
          terminal.add(jetway);
        }
      }
    }
    this.group.add(terminal);

    if (this.site.iata) {
      const texture = this.track(numberTexture(this.site.iata));
      const sign = new THREE.Mesh(
        this.track(new THREE.PlaneGeometry(Math.min(54, dimensions.terminalWidth * 0.32), Math.max(7, dimensions.terminalHeight * 0.62))),
        this.track(new THREE.MeshBasicMaterial({ map: texture, transparent: true }))
      );
      sign.position.set(0, dimensions.terminalHeight * 0.64, -dimensions.terminalDepth / 2 - 0.25);
      terminal.add(sign);
    }

    const alongX = Math.sin(heading);
    const alongZ = Math.cos(heading);
    const outwardX = Math.cos(heading) * side;
    const outwardZ = -Math.sin(heading) * side;
    const concrete = this.track(new THREE.MeshStandardMaterial({ color: 0x929ba4, roughness: 0.82 }));

    if (className !== "small") {
      const towerHeight = className === "large" ? 58 : 36;
      const towerX = apronX + alongX * dimensions.apronWidth * 0.38 + outwardX * dimensions.apronDepth * 0.28;
      const towerZ = apronZ + alongZ * dimensions.apronWidth * 0.38 + outwardZ * dimensions.apronDepth * 0.28;
      const shaft = new THREE.Mesh(this.track(new THREE.CylinderGeometry(4.5, 7, towerHeight, 10)), concrete);
      shaft.position.set(towerX, towerHeight / 2, towerZ);
      shaft.castShadow = true;
      this.group.add(shaft);
      const cab = new THREE.Mesh(this.track(new THREE.CylinderGeometry(10, 8, 8, 10)), glass);
      cab.position.set(towerX, towerHeight + 2, towerZ);
      cab.castShadow = true;
      this.group.add(cab);
    }

    const hangarCount = className === "large" ? 5 : className === "medium" ? 2 : 1;
    for (let index = 0; index < hangarCount; index += 1) {
      const width = className === "small" ? 26 : className === "large" ? 70 : 52;
      const height = className === "small" ? 9 : className === "large" ? 24 : 18;
      const hangar = new THREE.Mesh(this.track(new THREE.BoxGeometry(width, height, width * 0.72)), concrete);
      hangar.position.set(
        apronX - alongX * dimensions.apronWidth * 0.38 + alongX * index * (width + 12) + outwardX * dimensions.apronDepth * 0.3,
        height / 2,
        apronZ - alongZ * dimensions.apronWidth * 0.38 + alongZ * index * (width + 12) + outwardZ * dimensions.apronDepth * 0.3
      );
      hangar.rotation.y = heading;
      hangar.castShadow = hangar.receiveShadow = true;
      this.group.add(hangar);
    }
  }

  private track<T extends THREE.BufferGeometry | THREE.Material | THREE.Texture>(item: T): T {
    this.disposables.push(item);
    return item;
  }

  private pavementMaterial(kind: PavementKind): THREE.MeshStandardMaterial {
    const existing = this.pavementMaterials.get(kind);
    if (existing) return existing;
    const texture = this.track(pavementTexture(kind));
    const material = this.track(new THREE.MeshStandardMaterial({
      map: texture,
      color: kind === "asphalt" ? 0x70747a : kind === "concrete" ? 0xc2c5c4 : 0x91a67a,
      roughness: kind === "asphalt" ? 0.92 : kind === "concrete" ? 0.78 : 1,
      metalness: 0
    }));
    this.pavementMaterials.set(kind, material);
    return material;
  }

  private buildRunway(): void {
    const { runwayLength, runwayWidth } = this.site;

    const asphalt = this.track(
      new THREE.MeshStandardMaterial({ color: ASPHALT, roughness: 0.94, metalness: 0.02 })
    );
    const surface = new THREE.Mesh(
      this.track(new THREE.PlaneGeometry(runwayWidth, runwayLength)),
      asphalt
    );
    surface.rotation.x = -Math.PI / 2;
    // Sit fractionally above the terrain to avoid z-fighting with the ground.
    surface.position.y = 0.12;
    surface.receiveShadow = true;
    surface.name = "runway-surface";
    this.group.add(surface);

    // Paved shoulders, slightly darker and wider.
    const shoulder = this.track(
      new THREE.MeshStandardMaterial({ color: 0x24272c, roughness: 0.97 })
    );
    const shoulders = new THREE.Mesh(
      this.track(new THREE.PlaneGeometry(runwayWidth * 1.5, runwayLength + 60)),
      shoulder
    );
    shoulders.rotation.x = -Math.PI / 2;
    shoulders.position.y = 0.06;
    shoulders.receiveShadow = true;
    this.group.add(shoulders);
  }

  private buildMarkings(): void {
    const { runwayLength, runwayWidth } = this.site;
    const paint = this.track(
      new THREE.MeshStandardMaterial({ color: PAINT, roughness: 0.7, metalness: 0 })
    );

    const addStripe = (width: number, length: number, x: number, z: number) => {
      const stripe = new THREE.Mesh(this.track(new THREE.PlaneGeometry(width, length)), paint);
      stripe.rotation.x = -Math.PI / 2;
      stripe.position.set(x, 0.2, z);
      this.group.add(stripe);
    };

    // Dashed centreline.
    const dashLength = 30;
    const gap = 20;
    const usable = runwayLength - 260;
    const dashCount = Math.floor(usable / (dashLength + gap));
    for (let i = 0; i < dashCount; i += 1) {
      const z = -usable / 2 + i * (dashLength + gap) + dashLength / 2;
      addStripe(1.6, dashLength, 0, z);
    }

    // Threshold "piano keys" at both ends.
    const half = runwayLength / 2;
    for (const end of [-1, 1]) {
      for (let i = -3; i <= 3; i += 1) {
        if (i === 0) continue;
        addStripe(2.6, 42, i * 5.5, end * (half - 40));
      }
      // Solid threshold bar.
      addStripe(runwayWidth * 0.9, 3, 0, end * (half - 12));
      // Touchdown zone markers.
      for (const side of [-1, 1]) {
        addStripe(3.2, 26, side * 9, end * (half - 130));
      }
    }

    // Painted runway designators.
    const [primary, reciprocal] = headingNumbers(this.site.heading);
    for (const [text, end] of [
      [primary, -1],
      [reciprocal, 1]
    ] as Array<[string, number]>) {
      const texture = this.track(numberTexture(text));
      const material = this.track(
        new THREE.MeshStandardMaterial({ map: texture, transparent: true, roughness: 0.7 })
      );
      const label = new THREE.Mesh(this.track(new THREE.PlaneGeometry(22, 22)), material);
      label.rotation.x = -Math.PI / 2;
      // Numbers read from the approach direction, so the far end is flipped.
      label.rotation.z = end < 0 ? 0 : Math.PI;
      label.position.set(0, 0.22, end * (half - 78));
      this.group.add(label);
    }
  }

  private buildLights(): void {
    const { runwayLength, runwayWidth } = this.site;
    const half = runwayLength / 2;

    // Edge lights, instanced — there are a lot of them.
    const spacing = 60;
    const perSide = Math.floor(runwayLength / spacing);
    const total = perSide * 2 + 8;
    const geometry = this.track(new THREE.SphereGeometry(0.9, 6, 5));
    const lights = new THREE.InstancedMesh(geometry, this.lightMaterial, total);
    lights.name = "runway-lights";

    const dummy = new THREE.Object3D();
    let index = 0;
    for (let i = 0; i < perSide; i += 1) {
      const z = -half + i * spacing + spacing / 2;
      for (const side of [-1, 1]) {
        dummy.position.set((side * runwayWidth) / 2 + side * 2, 0.9, z);
        dummy.updateMatrix();
        lights.setMatrixAt(index, dummy.matrix);
        index += 1;
      }
    }
    // Threshold lights across both ends.
    for (const end of [-1, 1]) {
      for (let i = -2; i <= 1; i += 1) {
        dummy.position.set(i * 7 + 3.5, 0.9, end * (half - 4));
        dummy.updateMatrix();
        lights.setMatrixAt(index, dummy.matrix);
        index += 1;
      }
    }
    lights.count = index;
    lights.instanceMatrix.needsUpdate = true;
    this.group.add(lights);
  }

  private buildTaxiwayAndApron(): void {
    const { runwayLength, runwayWidth } = this.site;
    const taxiwayOffset = runwayWidth * 2.4;

    const taxiMaterial = this.track(
      new THREE.MeshStandardMaterial({ color: 0x33383f, roughness: 0.93 })
    );

    const taxiway = new THREE.Mesh(
      this.track(new THREE.PlaneGeometry(26, runwayLength * 0.8)),
      taxiMaterial
    );
    taxiway.rotation.x = -Math.PI / 2;
    taxiway.position.set(taxiwayOffset, 0.1, 0);
    taxiway.receiveShadow = true;
    this.group.add(taxiway);

    // Connecting links at each end and the middle.
    for (const z of [-runwayLength * 0.35, 0, runwayLength * 0.35]) {
      const link = new THREE.Mesh(
        this.track(new THREE.PlaneGeometry(taxiwayOffset - runwayWidth / 2, 22)),
        taxiMaterial
      );
      link.rotation.x = -Math.PI / 2;
      link.position.set(runwayWidth / 2 + (taxiwayOffset - runwayWidth / 2) / 2, 0.1, z);
      link.receiveShadow = true;
      this.group.add(link);
    }

    const apron = new THREE.Mesh(
      this.track(new THREE.PlaneGeometry(200, 240)),
      taxiMaterial
    );
    apron.rotation.x = -Math.PI / 2;
    apron.position.set(taxiwayOffset + 120, 0.1, -runwayLength * 0.2);
    apron.receiveShadow = true;
    this.group.add(apron);
  }

  private buildTower(): void {
    const { runwayLength, runwayWidth } = this.site;
    const concrete = this.track(
      new THREE.MeshStandardMaterial({ color: 0x9aa3ad, roughness: 0.8, metalness: 0.05 })
    );
    const glass = this.track(
      new THREE.MeshPhysicalMaterial({
        color: 0x1b3a4a,
        roughness: 0.08,
        metalness: 0.2,
        transmission: 0.4,
        transparent: true,
        opacity: 0.85
      })
    );

    const base = new THREE.Mesh(this.track(new THREE.CylinderGeometry(7, 9, 46, 12)), concrete);
    base.position.set(runwayWidth * 2.4 + 150, 23, -runwayLength * 0.2 + 120);
    base.castShadow = true;
    base.receiveShadow = true;
    this.group.add(base);

    const cab = new THREE.Mesh(this.track(new THREE.CylinderGeometry(13, 11, 12, 12)), glass);
    cab.position.set(base.position.x, 50, base.position.z);
    cab.castShadow = true;
    this.group.add(cab);

    const roof = new THREE.Mesh(this.track(new THREE.CylinderGeometry(14, 14, 1.5, 12)), concrete);
    roof.position.set(base.position.x, 56.5, base.position.z);
    this.group.add(roof);

    // A couple of hangars for scale.
    for (let i = 0; i < 3; i += 1) {
      const hangar = new THREE.Mesh(this.track(new THREE.BoxGeometry(70, 26, 55)), concrete);
      hangar.position.set(
        runwayWidth * 2.4 + 150,
        13,
        -runwayLength * 0.2 - 60 - i * 70
      );
      hangar.castShadow = true;
      hangar.receiveShadow = true;
      this.group.add(hangar);
    }
  }

  /** Turn the runway lights on at dusk. */
  setNightFactor(night: number): void {
    this.lightMaterial.color.setRGB(1, 0.95, 0.8).multiplyScalar(0.15 + night * 2.2);
  }

  dispose(): void {
    for (const item of this.disposables) item.dispose();
  }
}
