import * as THREE from "three";
import type { AircraftSpec } from "./AircraftData";
import { hasAircraftTag } from "./AircraftData";
import { airframeFor } from "./AeroModel";
import { gearLayoutFor, type GearLayout } from "./GearGeometry";

/**
 * Procedural aircraft construction.
 *
 * Everything here is generated in code — no model files — but built from smooth
 * lathed and extruded surfaces rather than the axis-aligned boxes the original
 * used. Meshes are given stable names (`elevatorL`, `aileronR`, `rudder`,
 * `afterburner`, `gear`) because `Aircraft` looks them up to animate control
 * surfaces and the exhaust.
 *
 * Convention: the nose points down **+Z**, wings span **X**, up is **Y**.
 */

let panelTexture: THREE.Texture | null = null;

/**
 * A shared procedural panel-line / weathering map. Used as a roughness map so
 * the skin catches light unevenly along panel seams — the single cheapest thing
 * that stops a procedural aircraft reading as flat plastic.
 */
function getPanelTexture(): THREE.Texture {
  if (panelTexture) return panelTexture;

  const size = 512;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d")!;

  ctx.fillStyle = "#8a8a8a";
  ctx.fillRect(0, 0, size, size);

  // Subtle large-scale mottling.
  for (let i = 0; i < 900; i += 1) {
    const radius = 6 + Math.random() * 34;
    const shade = 128 + (Math.random() - 0.5) * 40;
    ctx.fillStyle = `rgba(${shade},${shade},${shade},0.18)`;
    ctx.beginPath();
    ctx.arc(Math.random() * size, Math.random() * size, radius, 0, Math.PI * 2);
    ctx.fill();
  }

  // Panel seams.
  ctx.strokeStyle = "rgba(60,60,60,0.55)";
  ctx.lineWidth = 1.5;
  for (let x = 0; x < size; x += 64) {
    ctx.beginPath();
    ctx.moveTo(x + (Math.random() - 0.5) * 6, 0);
    ctx.lineTo(x + (Math.random() - 0.5) * 6, size);
    ctx.stroke();
  }
  for (let y = 0; y < size; y += 86) {
    ctx.beginPath();
    ctx.moveTo(0, y + (Math.random() - 0.5) * 6);
    ctx.lineTo(size, y + (Math.random() - 0.5) * 6);
    ctx.stroke();
  }

  // Rivet lines along the seams.
  ctx.fillStyle = "rgba(70,70,70,0.5)";
  for (let x = 0; x < size; x += 64) {
    for (let y = 4; y < size; y += 12) {
      ctx.fillRect(x, y, 1.4, 1.4);
    }
  }

  panelTexture = new THREE.CanvasTexture(canvas);
  panelTexture.wrapS = THREE.RepeatWrapping;
  panelTexture.wrapT = THREE.RepeatWrapping;
  panelTexture.repeat.set(3, 3);
  panelTexture.colorSpace = THREE.NoColorSpace;
  return panelTexture;
}

function skinMaterial(color: string, metalness = 0.72, roughness = 0.36): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    color,
    metalness,
    roughness,
    roughnessMap: getPanelTexture(),
    envMapIntensity: 1.15
  });
}

function canopyMaterial(): THREE.MeshPhysicalMaterial {
  return new THREE.MeshPhysicalMaterial({
    color: 0x0d2438,
    metalness: 0.1,
    roughness: 0.04,
    transmission: 0.55,
    thickness: 1.5,
    clearcoat: 1,
    clearcoatRoughness: 0.03,
    envMapIntensity: 2.2,
    transparent: true,
    opacity: 0.92
  });
}

/**
 * Build a fuselage as a lathe: a profile of radii along the body length gives a
 * smooth, area-ruled shape with a pointed nose and tapered tail.
 */
function buildFuselage(length: number, maxRadius: number, material: THREE.Material): THREE.Mesh {
  // [t along body 0..1, radius multiplier]
  const profile: Array<[number, number]> = [
    [0.0, 0.02],
    [0.04, 0.22],
    [0.1, 0.45],
    [0.2, 0.72],
    [0.32, 0.92],
    [0.46, 1.0],
    [0.62, 0.98],
    [0.76, 0.88],
    [0.88, 0.74],
    [1.0, 0.6]
  ];

  const points = profile.map(
    ([t, r]) => new THREE.Vector2(Math.max(0.01, r * maxRadius), (t - 0.5) * length)
  );
  const geometry = new THREE.LatheGeometry(points, 28);
  // Lathe spins around Y; rotate so the body runs along Z.
  geometry.rotateX(Math.PI / 2);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = "fuselage";
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

/** Geometry of a swept, tapered panel, shared by the mesh and its surfaces. */
interface PanelSpec {
  rootChord: number;
  tipChord: number;
  span: number;
  sweep: number;
  thickness: number;
}

/**
 * Build a swept, tapered lifting surface, rooted at the origin and extending
 * along +X, with the leading edge toward +Z (the nose).
 */
function buildWingPanel(panel: PanelSpec, material: THREE.Material): THREE.Mesh {
  const { rootChord, tipChord, span, sweep, thickness } = panel;

  // 2D planform: x is spanwise, y is chordwise with the leading edge positive.
  const shape = new THREE.Shape();
  shape.moveTo(0, rootChord * 0.5);
  shape.lineTo(span, rootChord * 0.5 - sweep);
  shape.lineTo(span, rootChord * 0.5 - sweep - tipChord);
  shape.lineTo(0, -rootChord * 0.5);
  shape.closePath();

  const geometry = new THREE.ExtrudeGeometry(shape, {
    depth: thickness,
    bevelEnabled: true,
    bevelThickness: thickness * 0.45,
    bevelSize: thickness * 0.6,
    bevelSegments: 2
  });

  // The shape lies in XY and extrudes along +Z. Rotating +90° about X maps
  // (x, y, z) → (x, -z, y): span stays on X, chord lands on +Z (leading edge
  // toward the nose) and the extrusion becomes thickness on Y. Rotating the
  // other way would bury the leading edge in the tail, which is what left the
  // control surfaces floating off the back of the wing.
  geometry.rotateX(Math.PI / 2);
  geometry.translate(0, thickness * 0.5, 0);

  const mesh = new THREE.Mesh(geometry, material);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

/** Z of the panel's trailing edge at a spanwise fraction (0 = root, 1 = tip). */
function trailingEdgeZ(panel: PanelSpec, fraction: number): number {
  const leadingEdge = panel.rootChord * 0.5 - panel.sweep * fraction;
  const chord = THREE.MathUtils.lerp(panel.rootChord, panel.tipChord, fraction);
  return leadingEdge - chord;
}

/**
 * A hinged control surface. The returned group sits *on the hinge line*, and
 * the mesh hangs aft of it, so rotating the group about X deflects the surface
 * exactly the way a real hinge would.
 */
function buildControlSurface(
  name: string,
  width: number,
  chord: number,
  thickness: number,
  material: THREE.Material
): THREE.Group {
  const pivot = new THREE.Group();
  pivot.name = name;
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(width, thickness, chord), material);
  mesh.position.z = -chord * 0.5;
  mesh.castShadow = true;
  pivot.add(mesh);
  return pivot;
}

/** A vertical hinged surface (rudder): hinges about Y instead of X. */
function buildVerticalSurface(
  name: string,
  height: number,
  chord: number,
  thickness: number,
  material: THREE.Material
): THREE.Group {
  const pivot = new THREE.Group();
  pivot.name = name;
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(thickness, height, chord), material);
  mesh.position.z = -chord * 0.5;
  mesh.castShadow = true;
  pivot.add(mesh);
  return pivot;
}

/**
 * The undercarriage, drawn from the same layout the physics rests on.
 *
 * `layout` is in metres but the rest of the model is built in authoring units
 * and scaled to size afterwards, so every dimension is divided by that same
 * factor here. The wheels therefore land exactly on the contact points the
 * suspension solves against, whatever the aircraft.
 */
function buildGear(layout: GearLayout, modelScale: number): THREE.Group {
  const gear = new THREE.Group();
  gear.name = "gear";
  const strutMaterial = new THREE.MeshStandardMaterial({ color: 0x2a2f38, metalness: 0.8, roughness: 0.4 });
  const tyreMaterial = new THREE.MeshStandardMaterial({ color: 0x14161a, metalness: 0.05, roughness: 0.9 });

  const toLocal = 1 / Math.max(1e-6, modelScale);
  const legLength = layout.legLength * toLocal;
  const wheelRadius = layout.wheelRadius * toLocal;
  const tyreTube = layout.tyreTube * toLocal;
  const strutRadius = Math.max(0.02, wheelRadius * 0.28);

  for (const point of layout.points) {
    const leg = new THREE.Group();
    const strut = new THREE.Mesh(
      new THREE.CylinderGeometry(strutRadius, strutRadius, legLength, 8),
      strutMaterial
    );
    strut.position.y = -legLength * 0.5;
    leg.add(strut);
    const wheel = new THREE.Mesh(
      new THREE.TorusGeometry(wheelRadius, tyreTube, 8, 14),
      tyreMaterial
    );
    wheel.rotation.y = Math.PI / 2;
    wheel.position.y = -legLength;
    leg.add(wheel);
    leg.position.set(point.x * toLocal, 0, point.z * toLocal);
    leg.castShadow = true;
    gear.add(leg);
  }
  return gear;
}

/**
 * Resize a finished model so its wingspan matches the airframe the physics
 * flies.
 *
 * The parts above are authored in their own units, where a fighter comes out 62
 * long with a 65-unit span. `buildAirframe` sizes that same aircraft at around
 * a 10 m span, so the drawn aeroplane was roughly six times larger than the one
 * being simulated — which is why it towered over real runways and appeared to
 * hover above the tarmac on stilts. Normalising against the airframe puts model,
 * physics and world in one set of units.
 */
function fitToAirframe(group: THREE.Group, targetSpan: number): number {
  const bounds = new THREE.Box3().setFromObject(group);
  const span = bounds.max.x - bounds.min.x;
  if (!Number.isFinite(span) || span <= 1e-6) return 1;
  return targetSpan / span;
}

/**
 * Build the visual for a spec. Fighters get the full treatment; airliners,
 * cargo and helicopters get proportionally adjusted variants of the same parts.
 */
export function createAircraftVisual(spec: AircraftSpec): THREE.Group {
  const group = new THREE.Group();
  group.name = `aircraft-${spec.id}`;

  const scale = spec.scale;
  const isAirliner = hasAircraftTag(spec, "airliner") || hasAircraftTag(spec, "cargo");
  const isHeli = hasAircraftTag(spec, "helicopter");
  const isStealth = hasAircraftTag(spec, "stealth");

  const skin = skinMaterial(spec.color, isStealth ? 0.45 : 0.75, isStealth ? 0.55 : 0.32);
  const darkSkin = skinMaterial("#2b323d", 0.85, 0.35);
  const accent = skinMaterial(isAirliner ? "#2a8fff" : "#ffb347", 0.6, 0.4);

  if (isHeli) {
    return buildHelicopter(group, spec, skin, darkSkin, scale);
  }

  // ── Fuselage ──────────────────────────────────────────────────────────────
  const bodyLength = (isAirliner ? 110 : 62) * scale;
  const bodyRadius = (isAirliner ? 7.5 : 4.6) * scale;
  group.add(buildFuselage(bodyLength, bodyRadius, skin));

  // ── Canopy / cockpit ──────────────────────────────────────────────────────
  const canopy = new THREE.Mesh(
    new THREE.SphereGeometry(bodyRadius * 0.78, 18, 12, 0, Math.PI * 2, 0, Math.PI * 0.55),
    canopyMaterial()
  );
  canopy.name = "canopy";
  canopy.scale.set(0.85, 0.7, isAirliner ? 1.6 : 2.4);
  canopy.position.set(0, bodyRadius * 0.55, bodyLength * (isAirliner ? 0.3 : 0.16));
  group.add(canopy);

  // ── Main wing ─────────────────────────────────────────────────────────────
  const wing: PanelSpec = {
    span: (isAirliner ? 52 : 30) * scale,
    rootChord: (isAirliner ? 24 : 30) * scale,
    tipChord: (isAirliner ? 8 : 10) * scale,
    sweep: (isAirliner ? 14 : 20) * scale,
    thickness: (isAirliner ? 1.6 : 1.3) * scale
  };
  const wingRootX = bodyRadius * 0.6;
  const wingY = isAirliner ? -bodyRadius * 0.35 : 0;
  const wingZ = isAirliner ? -bodyLength * 0.03 : -bodyLength * 0.06;
  /** Spanwise station of the aileron's inboard-to-outboard midpoint. */
  const aileronStation = 0.72;

  for (const side of [-1, 1]) {
    const panel = buildWingPanel(wing, skin);
    panel.scale.x = side;
    panel.position.set(side * wingRootX, wingY, wingZ);
    // A touch of dihedral so the wings aren't dead flat.
    panel.rotation.z = side * (isAirliner ? -0.07 : -0.03);
    group.add(panel);

    // Aileron, hinged exactly on the outboard trailing edge.
    const aileron = buildControlSurface(
      side < 0 ? "aileronL" : "aileronR",
      wing.span * 0.3,
      wing.rootChord * 0.18,
      wing.thickness * 0.8,
      accent
    );
    aileron.position.set(
      side * (wingRootX + wing.span * aileronStation),
      wingY,
      wingZ + trailingEdgeZ(wing, aileronStation)
    );
    group.add(aileron);
  }

  // ── Horizontal tail with elevators ────────────────────────────────────────
  const tail: PanelSpec = {
    span: wing.span * 0.36,
    rootChord: wing.rootChord * 0.45,
    tipChord: wing.rootChord * 0.25,
    sweep: wing.rootChord * 0.22,
    thickness: wing.thickness * 0.8
  };
  const tailRootX = bodyRadius * 0.45;
  const tailY = bodyRadius * 0.1;
  const tailZ = -bodyLength * 0.42;
  const elevatorStation = 0.5;

  for (const side of [-1, 1]) {
    const stab = buildWingPanel(tail, skin);
    stab.scale.x = side;
    stab.position.set(side * tailRootX, tailY, tailZ);
    group.add(stab);

    const elevator = buildControlSurface(
      side < 0 ? "elevatorL" : "elevatorR",
      tail.span * 0.8,
      tail.rootChord * 0.3,
      tail.thickness * 0.85,
      accent
    );
    elevator.position.set(
      side * (tailRootX + tail.span * elevatorStation),
      tailY,
      tailZ + trailingEdgeZ(tail, elevatorStation)
    );
    group.add(elevator);
  }

  // ── Vertical fin + rudder ─────────────────────────────────────────────────
  const finHeight = (isAirliner ? 20 : 14) * scale;
  const fin: PanelSpec = {
    span: finHeight,
    rootChord: tail.rootChord * 1.15,
    tipChord: tail.rootChord * 0.5,
    sweep: tail.rootChord * 0.75,
    thickness: wing.thickness * 0.8
  };
  const finMesh = buildWingPanel(fin, skin);
  // Stand the panel upright: +X span becomes +Y height.
  finMesh.rotation.z = Math.PI / 2;
  finMesh.position.set(0, bodyRadius * 0.45, tailZ + tail.rootChord * 0.15);
  group.add(finMesh);

  const rudderStation = 0.45;
  const rudder = buildVerticalSurface(
    "rudder",
    finHeight * 0.6,
    fin.rootChord * 0.3,
    fin.thickness,
    accent
  );
  rudder.position.set(
    0,
    bodyRadius * 0.45 + finHeight * rudderStation,
    tailZ + tail.rootChord * 0.15 + trailingEdgeZ(fin, rudderStation)
  );
  group.add(rudder);

  // ── Engines ───────────────────────────────────────────────────────────────
  if (isAirliner) {
    for (const side of [-1, 1]) {
      const nacelle = new THREE.Mesh(
        new THREE.CylinderGeometry(bodyRadius * 0.52, bodyRadius * 0.46, bodyRadius * 2.4, 16),
        darkSkin
      );
      nacelle.rotation.x = Math.PI / 2;
      // Hang the pod under and slightly ahead of the wing at 40% span.
      nacelle.position.set(
        side * (wingRootX + wing.span * 0.4),
        wingY - bodyRadius * 0.85,
        wingZ + trailingEdgeZ(wing, 0.4) + wing.rootChord * 0.75
      );
      nacelle.castShadow = true;
      group.add(nacelle);
    }
  } else {
    const nozzleRadius = bodyRadius * 0.62;
    for (const side of [-1, 1]) {
      const nozzle = new THREE.Mesh(
        new THREE.CylinderGeometry(nozzleRadius, nozzleRadius * 0.82, bodyRadius * 1.4, 14, 1, true),
        darkSkin
      );
      nozzle.rotation.x = Math.PI / 2;
      nozzle.position.set(side * bodyRadius * 0.55, 0, -bodyLength * 0.48);
      group.add(nozzle);
    }
  }

  const airframe = airframeFor(spec);
  const modelScale = fitToAirframe(group, airframe.span);
  group.add(buildGear(gearLayoutFor(airframe), modelScale));
  group.scale.setScalar(modelScale);
  return group;
}

function buildHelicopter(
  group: THREE.Group,
  spec: AircraftSpec,
  skin: THREE.Material,
  darkSkin: THREE.Material,
  scale: number
): THREE.Group {
  const body = new THREE.Mesh(new THREE.CapsuleGeometry(6 * scale, 20 * scale, 8, 16), skin);
  body.rotation.x = Math.PI / 2;
  body.castShadow = true;
  body.name = "fuselage";
  group.add(body);

  const boom = new THREE.Mesh(new THREE.CylinderGeometry(1.6 * scale, 1 * scale, 26 * scale, 10), skin);
  boom.rotation.x = Math.PI / 2;
  boom.position.z = -22 * scale;
  group.add(boom);

  const rotorHub = new THREE.Mesh(new THREE.CylinderGeometry(1.2 * scale, 1.2 * scale, 2 * scale, 8), darkSkin);
  rotorHub.position.y = 7 * scale;
  group.add(rotorHub);

  const rotor = new THREE.Group();
  rotor.name = "rotor";
  for (let i = 0; i < 4; i += 1) {
    const blade = new THREE.Mesh(new THREE.BoxGeometry(34 * scale, 0.4 * scale, 2.4 * scale), darkSkin);
    blade.rotation.y = (i / 4) * Math.PI * 2;
    blade.position.applyAxisAngle(new THREE.Vector3(0, 1, 0), (i / 4) * Math.PI * 2);
    rotor.add(blade);
  }
  rotor.position.y = 8 * scale;
  group.add(rotor);

  const airframe = airframeFor(spec);
  const modelScale = fitToAirframe(group, airframe.span);
  group.add(buildGear(gearLayoutFor(airframe), modelScale));
  group.scale.setScalar(modelScale);
  return group;
}
