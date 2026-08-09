import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import type { GearLayout } from "./GearGeometry";

/**
 * Load and rig a glTF aircraft.
 *
 * ## Why nothing here looks anything up by name
 *
 * The F-22 asset is a Sketchfab export, so every node is called `Cube.055_27`
 * or `Empty.007_35`. There is no `rudder`, no `gear_L`, nothing to match on —
 * which is what the procedural aircraft relies on (`getObjectByName("aileronR")`).
 *
 * What the asset *does* have is a single 25-second showcase animation that
 * exercises every moving part in turn, and that turns out to be a far better
 * description of the rig than names would be. Each system moves in its own
 * window of the timeline:
 *
 * ```
 *   0.4s ─ 6.5s   undercarriage and its doors
 *   7.9s ─ 14.2s  weapons bay doors
 *  16.7s ─ 24.0s  control surfaces, swept one axis at a time
 * ```
 *
 * So the parts are identified by **when they move**, then separated by **where
 * they are**, and each hinge axis is recovered from the rotation the artist
 * authored rather than guessed. The result is a rig derived entirely from the
 * asset, which means a re-export with different node numbering still works, and
 * an asset that does not match fails loudly instead of animating the wrong part.
 */

/** Timeline boundaries between the showcase animation's three sections. */
const GEAR_SECTION_END = 7;
const BAY_SECTION_END = 15;

/** A rotation smaller than this between adjacent keys is noise, not motion. */
const MOTION_EPSILON_DEG = 0.25;

export interface RiggedAircraftModel {
  /** Scaled to metres, nose down +Z, ready to add to the scene. */
  readonly group: THREE.Group;
  /** Contact points derived from where the wheels actually are. */
  readonly gearLayout: GearLayout;
  /** Deflect the control surfaces, each -1..1 in the pilot's sense. */
  setControls(elevator: number, aileron: number, rudder: number): void;
  /** 0 = fully retracted, 1 = fully down. */
  setGear(position: number): void;
  /** Advance the gear animation toward its target. */
  update(dt: number): void;
  dispose(): void;
}

type SurfaceRole = "rudder" | "stabilator" | "aileron" | "flaperon";

interface Hinge {
  node: THREE.Object3D;
  /** Rest orientation, before any deflection. */
  rest: THREE.Quaternion;
  /** Local hinge axis, recovered from the authored rotation. */
  axis: THREE.Vector3;
  /** Full travel, radians. */
  travel: number;
  /** +1 or -1, chosen so a positive command deflects the surface correctly. */
  sense: number;
}

const scratchQuat = new THREE.Quaternion();
const scratchInverse = new THREE.Quaternion();
const scratchVector = new THREE.Vector3();
const scratchBox = new THREE.Box3();

/**
 * Per-node summary of everything the showcase animation says about a part.
 */
interface TrackSummary {
  node: THREE.Object3D;
  /** First and last time this node's rotation actually changes. */
  start: number;
  end: number;
  axis: THREE.Vector3;
  travel: number;
  hasRotation: boolean;
  hasTranslation: boolean;
}

export async function loadAircraftModel(
  url: string,
  targetSpan: number
): Promise<RiggedAircraftModel> {
  const gltf = await new GLTFLoader().loadAsync(url);
  const root = gltf.scene;
  const clip = gltf.animations[0];
  if (!clip) throw new Error(`${url} has no animation to derive a rig from`);

  const byUuid = new Map<string, THREE.Object3D>();
  root.traverse((child) => byUuid.set(child.uuid, child));

  const summaries = summariseTracks(root, clip);

  // ── Ground equipment ──────────────────────────────────────────────────────
  // The boarding ladder is the one animated node that only ever *translates* —
  // it is wheeled into place rather than hinged — and it sits well outside the
  // airframe. Everything that belongs to the aeroplane rotates about a hinge.
  for (const summary of summaries.values()) {
    if (summary.hasTranslation && !summary.hasRotation) summary.node.visible = false;
  }

  // Normalise to metres before any geometry is measured, so gear positions and
  // hinge tests are all in the units the physics uses.
  const modelScale = fitSpan(root, targetSpan);
  root.scale.setScalar(modelScale);
  root.updateMatrixWorld(true);
  const modelCentreOffset = recentreOnCentreOfGravity(root, targetSpan);

  // The detailed rig is the shadow caster. Cesium's runway is composited on a
  // separate canvas, so `AircraftGroundShadow` supplies a local receiver while
  // these real exterior meshes provide the silhouette, gear and tail detail.
  root.traverseVisible((child) => {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
  });

  const moving = [...summaries.values()].filter((s) => s.hasRotation && s.travel > 0.02);
  const gearNodes = moving.filter((s) => s.start < GEAR_SECTION_END);
  const surfaceNodes = moving.filter((s) => s.start >= BAY_SECTION_END);

  if (gearNodes.length === 0) throw new Error(`${url}: no undercarriage found in the animation`);
  if (surfaceNodes.length === 0) throw new Error(`${url}: no control surfaces found in the animation`);

  const hinges = classifySurfaces(surfaceNodes, root);

  // ── Gear animation ────────────────────────────────────────────────────────
  // Only the undercarriage tracks go into the mixer. The control surfaces are
  // driven directly below, and a mixer holding their tracks would overwrite
  // those writes every frame.
  const gearUuids = new Set(gearNodes.map((s) => s.node.uuid));
  const gearClip = new THREE.AnimationClip(
    "gear",
    -1,
    clip.tracks.filter((track) => {
      const node = resolveTrackNode(root, track.name);
      return node !== undefined && gearUuids.has(node.uuid);
    })
  );
  const gearWindow = {
    start: Math.min(...gearNodes.map((s) => s.start)),
    end: Math.max(...gearNodes.map((s) => s.end))
  };

  const mixer = new THREE.AnimationMixer(root);
  const gearAction = mixer.clipAction(gearClip);
  gearAction.play();
  gearAction.paused = true;

  // Which end of the window is "down"?
  //
  // The showcase animation may deploy the gear or retract it, and nothing in
  // the file says which. Scrubbing to each end and measuring how far the wheels
  // hang below the aircraft settles it — assuming the wrong one leaves the
  // aeroplane sitting on the runway with its undercarriage tucked away.
  const extentAt = (time: number): number => {
    gearAction.time = time;
    mixer.update(0);
    root.updateMatrixWorld(true);
    let lowest = 0;
    for (const summary of gearNodes) {
      const box = visibleBounds(summary.node, new THREE.Box3());
      if (!box.isEmpty()) lowest = Math.min(lowest, box.min.y);
    }
    return lowest;
  };
  const downTime = extentAt(gearWindow.start) <= extentAt(gearWindow.end)
    ? gearWindow.start
    : gearWindow.end;

  // Contact points are taken with the gear deployed — that is the only pose in
  // which the wheels are where the aircraft will actually rest on them.
  extentAt(downTime);
  const gearLayout = deriveGearLayout(gearNodes, root);

  // Exhaust is no longer part of the rig. The plume, nozzle glow, heat haze
  // and soot are owned by `ExhaustSystem` and attached to the aircraft's
  // *unscaled* body frame, so the hardpoints in `EngineVisuals` are real
  // metres rather than authoring units divided back out of the model scale.
  void byUuid;
  void modelCentreOffset;
  return new RiggedModel(
    root,
    gearLayout,
    hinges,
    mixer,
    gearAction,
    {
      down: downTime,
      up: downTime === gearWindow.start ? gearWindow.end : gearWindow.start
    }
  );
}

class RiggedModel implements RiggedAircraftModel {
  private gearPosition = 1;
  private gearTarget = 1;

  constructor(
    readonly group: THREE.Group,
    readonly gearLayout: GearLayout,
    private readonly hinges: Map<SurfaceRole, Hinge[]>,
    private readonly mixer: THREE.AnimationMixer,
    private readonly gearAction: THREE.AnimationAction,
    private readonly gearWindow: { down: number; up: number }
  ) {
    this.applyGear();
  }

  setControls(elevator: number, aileron: number, rudder: number): void {
    // Stabilators are the F-22's only pitch surface, and they also move
    // differentially with roll — which is why the aircraft has no separate
    // elevator to drive.
    this.deflect("stabilator", (index) => elevator + (index === 0 ? -aileron : aileron) * 0.4);
    this.deflect("aileron", (index) => (index === 0 ? -aileron : aileron));
    this.deflect("flaperon", (index) => (index === 0 ? -aileron : aileron) * 0.7);
    this.deflect("rudder", () => rudder);
  }

  setGear(position: number): void {
    this.gearTarget = THREE.MathUtils.clamp(position, 0, 1);
  }

  update(dt: number): void {
    if (this.gearPosition !== this.gearTarget) {
      // Real undercarriage takes several seconds to cycle, and the authored
      // animation is paced for that, so it is played at its own rate.
      const span = Math.max(0.5, Math.abs(this.gearWindow.up - this.gearWindow.down));
      const step = dt / span;
      const delta = this.gearTarget - this.gearPosition;
      this.gearPosition += Math.sign(delta) * Math.min(Math.abs(delta), step);
      this.applyGear();
    }
    this.mixer.update(0);
  }

  dispose(): void {
    this.mixer.stopAllAction();
    this.group.traverse((child) => {
      const mesh = child as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.geometry?.dispose();
      const material = mesh.material;
      if (Array.isArray(material)) material.forEach((entry) => entry.dispose());
      else material?.dispose();
    });
  }

  /** Scrub the authored retraction, rather than inventing a new one. */
  private applyGear(): void {
    const { down, up } = this.gearWindow;
    this.gearAction.time = THREE.MathUtils.lerp(up, down, this.gearPosition);
    this.mixer.update(0);
  }

  private deflect(role: SurfaceRole, command: (index: number) => number): void {
    const group = this.hinges.get(role);
    if (!group) return;
    for (let index = 0; index < group.length; index += 1) {
      const hinge = group[index];
      const amount = THREE.MathUtils.clamp(command(index), -1, 1);
      scratchQuat.setFromAxisAngle(hinge.axis, amount * hinge.travel * hinge.sense);
      hinge.node.quaternion.copy(hinge.rest).multiply(scratchQuat);
    }
  }
}

/**
 * Reduce every rotation track to when it moves, about what axis, and how far.
 */
function summariseTracks(root: THREE.Object3D, clip: THREE.AnimationClip): Map<string, TrackSummary> {
  const summaries = new Map<string, TrackSummary>();
  const epsilon = THREE.MathUtils.degToRad(MOTION_EPSILON_DEG);

  for (const track of clip.tracks) {
    const node = resolveTrackNode(root, track.name);
    if (!node) continue;

    let summary = summaries.get(node.uuid);
    if (!summary) {
      summary = {
        node,
        start: Infinity,
        end: -Infinity,
        axis: new THREE.Vector3(1, 0, 0),
        travel: 0,
        hasRotation: false,
        hasTranslation: false
      };
      summaries.set(node.uuid, summary);
    }

    if (track.name.endsWith(".position")) summary.hasTranslation = true;
    if (!track.name.endsWith(".quaternion")) continue;
    summary.hasRotation = true;

    const times = track.times;
    const values = track.values;
    const first = new THREE.Quaternion(values[0], values[1], values[2], values[3]);
    scratchInverse.copy(first).invert();

    const previous = first.clone();
    let widest = 0;
    for (let index = 0; index < times.length; index += 1) {
      const offset = index * 4;
      scratchQuat.set(values[offset], values[offset + 1], values[offset + 2], values[offset + 3]);

      // Motion window: adjacent keys that actually differ.
      if (index > 0 && previous.angleTo(scratchQuat) > epsilon) {
        summary.start = Math.min(summary.start, times[index - 1]);
        summary.end = Math.max(summary.end, times[index]);
      }
      previous.copy(scratchQuat);

      // Hinge axis and travel come from the extreme pose relative to rest.
      const swing = scratchQuat.premultiply(scratchInverse);
      const angle = 2 * Math.acos(THREE.MathUtils.clamp(Math.abs(swing.w), -1, 1));
      if (angle > widest) {
        widest = angle;
        const sin = Math.sqrt(Math.max(1e-9, 1 - swing.w * swing.w));
        summary.axis.set(swing.x / sin, swing.y / sin, swing.z / sin).normalize();
      }
    }
    summary.travel = Math.max(summary.travel, widest);
  }

  return summaries;
}

/** glTF tracks are named `<nodeName>.<property>`; three uuid-keys them on load. */
function resolveTrackNode(root: THREE.Object3D, trackName: string): THREE.Object3D | undefined {
  const nodeName = trackName.slice(0, trackName.lastIndexOf("."));
  return THREE.PropertyBinding.findNode(root, nodeName) ?? undefined;
}

/**
 * Sort the control surfaces into roles by where they sit on the airframe.
 *
 * A vertical tail is the only surface high above the waterline; everything else
 * is a trailing-edge panel, split into the all-moving tailplanes at the very
 * back and the wing panels ahead of them, then into inboard flaperons and
 * outboard ailerons.
 */
function classifySurfaces(
  surfaces: TrackSummary[],
  root: THREE.Object3D
): Map<SurfaceRole, Hinge[]> {
  const centres = new Map<TrackSummary, THREE.Vector3>();
  for (const surface of surfaces) {
    centres.set(surface, centreOf(surface.node));
  }

  const bounds = scratchBox.setFromObject(root);
  const waterline = bounds.min.y + (bounds.max.y - bounds.min.y) * 0.55;
  const vertical = surfaces.filter((s) => centres.get(s)!.y > waterline);
  const horizontal = surfaces.filter((s) => centres.get(s)!.y <= waterline);

  // The tailplanes are the aftmost horizontal pair.
  const byAft = [...horizontal].sort((a, b) => centres.get(a)!.z - centres.get(b)!.z);
  const tailplanes = byAft.slice(0, 2);
  const wingPanels = byAft.slice(2);
  // Inboard first, so index 0/1 is always left/right within each pair.
  const byOutboard = [...wingPanels].sort(
    (a, b) => Math.abs(centres.get(a)!.x) - Math.abs(centres.get(b)!.x)
  );

  const roles = new Map<SurfaceRole, Hinge[]>();
  roles.set("rudder", toHinges(vertical, centres, "rudder"));
  roles.set("stabilator", toHinges(tailplanes, centres, "stabilator"));
  roles.set("flaperon", toHinges(byOutboard.slice(0, 2), centres, "flaperon"));
  roles.set("aileron", toHinges(byOutboard.slice(2, 4), centres, "aileron"));
  return roles;
}

/**
 * Build the hinges for one role, left-hand surface first.
 *
 * The sign of each hinge is *measured*, not assumed. The asset's two vertical
 * tails, for instance, carry mirrored axes, so feeding both the same angle
 * would deflect them in opposite directions and yaw nothing. Rotating a test
 * point and seeing which way it actually goes settles it for any asset.
 */
function toHinges(
  surfaces: TrackSummary[],
  centres: Map<TrackSummary, THREE.Vector3>,
  role: SurfaceRole
): Hinge[] {
  const ordered = [...surfaces].sort((a, b) => centres.get(a)!.x - centres.get(b)!.x);
  return ordered.map((surface) => {
    const rest = surface.node.quaternion.clone();
    // Where does the trailing edge go for a positive rotation?
    const local = surface.node.worldToLocal(centres.get(surface)!.clone());
    const moved = local.clone().applyQuaternion(
      scratchQuat.setFromAxisAngle(surface.axis, surface.travel)
    );
    scratchVector.copy(moved).sub(local);
    surface.node.localToWorld(moved);

    // A rudder is judged by sideways travel, every other surface by vertical.
    const measured = role === "rudder" ? scratchVector.x : scratchVector.y;
    return {
      node: surface.node,
      rest,
      axis: surface.axis.clone(),
      travel: surface.travel,
      // Positive elevator is nose-up, which is trailing edge *up*; positive
      // rudder is nose-right, which is trailing edge to the right.
      sense: measured >= 0 ? 1 : -1
    };
  });
}

/**
 * Derive the undercarriage layout from where the wheels actually are.
 *
 * The procedural aircraft has to assume proportions; a real model does not need
 * to be asked. Taking the contact points straight off the deployed gear is what
 * keeps the aeroplane's wheels on the tarmac rather than near it.
 */
function deriveGearLayout(gear: TrackSummary[], root: THREE.Object3D): GearLayout {
  const legs = gear
    .map((summary) => ({ summary, box: visibleBounds(summary.node, new THREE.Box3()) }))
    .filter((entry) => !entry.box.isEmpty());

  // The struts are the tallest gear parts; the doors are small flaps. Sorting by
  // how far each hangs below the aircraft picks the legs out of the doors.
  const rootBounds = visibleBounds(root, new THREE.Box3());
  const contactDrop = Math.max(0.2, -rootBounds.min.y);

  const centre = new THREE.Vector3();
  const candidates = legs
    .map((entry) => ({ point: entry.box.getCenter(centre.clone()), low: entry.box.min.y }))
    .sort((a, b) => a.low - b.low)
    .slice(0, 3);

  const nose = candidates.reduce((best, entry) => (entry.point.z > best.point.z ? entry : best));
  const mains = candidates.filter((entry) => entry !== nose).sort((a, b) => a.point.x - b.point.x);

  const at = (x: number, z: number) => new THREE.Vector3(x, -contactDrop, z);
  const points = mains.length === 2
    ? [at(0, nose.point.z), at(mains[0].point.x, mains[0].point.z), at(mains[1].point.x, mains[1].point.z)]
    // A model without a recognisable pair of mains still has to produce a
    // tricycle, or the suspension solver has nothing to push against.
    : [at(0, nose.point.z), at(-contactDrop, -contactDrop), at(contactDrop, -contactDrop)];

  return {
    contactDrop,
    points,
    legLength: contactDrop * 0.62,
    wheelRadius: contactDrop * 0.28,
    tyreTube: contactDrop * 0.1
  };
}

/** Resize so the model's wingspan matches the airframe the physics flies. */
function fitSpan(root: THREE.Object3D, targetSpan: number): number {
  root.updateMatrixWorld(true);
  const bounds = visibleBounds(root);
  const span = bounds.max.x - bounds.min.x;
  if (!Number.isFinite(span) || span <= 1e-6) return 1;
  return targetSpan / span;
}

/**
 * Move the model so its origin sits where the physics believes the aircraft is.
 *
 * Everything downstream — the aerodynamic forces, the gear moment arms, the
 * camera, the contrail emitters — treats the group's origin as the centre of
 * gravity. This asset is authored with its origin on the ground between the
 * wheels instead (its bounds run from −0.10 to +0.58 in Y), so dropping it in
 * unchanged would apply every aerodynamic force at tarmac level and leave the
 * undercarriage with almost no moment arm to hold the aeroplane up with.
 *
 * Lateral and longitudinal centring come from the model's own bounds. Height is
 * set from the undercarriage instead: the wheels are placed the same fraction
 * of a wingspan below the origin that `GearGeometry` assumes for every other
 * aircraft, so a real model and a procedural one rest on the runway alike.
 */
function recentreOnCentreOfGravity(root: THREE.Object3D, targetSpan: number): THREE.Vector3 {
  const bounds = visibleBounds(root);
  const centre = bounds.getCenter(new THREE.Vector3());
  const wheelsBelowCentre = targetSpan * 0.135;
  const offset = new THREE.Vector3(
    -centre.x / root.scale.x,
    -(bounds.min.y + wheelsBelowCentre) / root.scale.y,
    -centre.z / root.scale.z
  );

  for (const child of root.children) {
    child.position.add(offset);
  }
  root.updateMatrixWorld(true);
  return offset;
}

/**
 * Bounds of what is actually drawn.
 *
 * `Box3.setFromObject` walks hidden children too, so the boarding ladder —
 * parked off the right wingtip and switched off above — would otherwise stretch
 * the measured span by a third and shrink the whole aeroplane to compensate.
 */
function visibleBounds(root: THREE.Object3D, target = new THREE.Box3()): THREE.Box3 {
  target.makeEmpty();
  root.updateMatrixWorld(true);
  root.traverseVisible((child) => {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    mesh.geometry.computeBoundingBox();
    const box = mesh.geometry.boundingBox;
    if (box) target.union(box.clone().applyMatrix4(mesh.matrixWorld));
  });
  return target;
}

function centreOf(node: THREE.Object3D): THREE.Vector3 {
  const box = visibleBounds(node);
  return box.isEmpty() ? node.getWorldPosition(new THREE.Vector3()) : box.getCenter(new THREE.Vector3());
}
