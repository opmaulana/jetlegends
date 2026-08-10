import * as THREE from "three";
import {
  apertureAspect,
  interiorOrigin,
  type ExhaustPort,
  type ResolvedExhaustPort
} from "../../aircraft/ExhaustPort";

/**
 * Development-only overlay for aligning exhaust ports to the rendered vent.
 *
 * ## Why this is a tool rather than an algorithm
 *
 * Nothing can compute where the vent is. The asset has unusable node names, and
 * a generic "aftmost mesh" rule picks tail hooks and fairings on real aircraft.
 * The only reliable way to know that a port sits exactly on the opening is for
 * a person to look straight up the nozzle and say so.
 *
 * So this draws the port's *claimed* geometry — aperture, axes, exhaust normal,
 * duct, pivot, product origins — in obvious debug colours over the aircraft.
 * Sitting the camera directly astern and nudging the numbers until the aperture
 * outline lands on the visible vent is the calibration. The resulting body-frame
 * values are then exported and pasted into `exhaustPortCatalog`.
 *
 * The workflow the specification asks for:
 *
 * ```
 *   load F-22 → rear camera → overlay port → align to visible vent
 *              → export body-frame numbers → gameplay uses saved values
 * ```
 *
 * ## Not shipped
 *
 * There is no UI here and nothing constructs this in the normal game path. It
 * is attached explicitly from the development panel, and `dispose` removes
 * every resource it made.
 */

/** Live nudges applied on top of the authored port, in body frame. */
export interface PortAdjustment {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  roll: number;
  width: number;
  height: number;
  interiorDepth: number;
  plumeInset: number;
}

export function zeroAdjustment(): PortAdjustment {
  return {
    x: 0,
    y: 0,
    z: 0,
    yaw: 0,
    pitch: 0,
    roll: 0,
    width: 0,
    height: 0,
    interiorDepth: 0,
    plumeInset: 0
  };
}

/** Apply a nudge to an authored port, returning a new port. */
export function adjustPort(port: ExhaustPort, adjustment: PortAdjustment): ExhaustPort {
  const rotation = new THREE.Quaternion().setFromEuler(
    new THREE.Euler(adjustment.pitch, adjustment.yaw, adjustment.roll, "YXZ")
  );
  return {
    ...port,
    position: port.position
      .clone()
      .add(new THREE.Vector3(adjustment.x, adjustment.y, adjustment.z)),
    orientation: port.orientation.clone().multiply(rotation),
    width: Math.max(0.01, port.width + adjustment.width),
    height: Math.max(0.01, port.height + adjustment.height),
    interiorDepth: Math.max(0, port.interiorDepth + adjustment.interiorDepth),
    plumeInset: port.plumeInset + adjustment.plumeInset,
    vectoring: port.vectoring
      ? {
        ...port.vectoring,
        pivot: port.vectoring.pivot
          .clone()
          .add(new THREE.Vector3(adjustment.x, adjustment.y, adjustment.z))
      }
      : undefined
  };
}

/**
 * Serialise calibrated ports as source that can be pasted into the catalog.
 *
 * The whole point of the exercise is to end with numbers in a file rather than
 * numbers in a running process, so the tool emits the file.
 */
export function exportPorts(ports: readonly ExhaustPort[]): string {
  const line = (value: number) => value.toFixed(4);
  return ports
    .map((port) => {
      const vector = port.vectoring;
      return [
        `{`,
        `  id: ${JSON.stringify(port.id)},`,
        `  position: new THREE.Vector3(${line(port.position.x)}, ${line(port.position.y)}, ${line(port.position.z)}),`,
        `  width: ${line(port.width)},`,
        `  height: ${line(port.height)},`,
        `  apertureShape: ${JSON.stringify(port.apertureShape)},`,
        `  interiorDepth: ${line(port.interiorDepth)},`,
        `  plumeInset: ${line(port.plumeInset)},`,
        `  glowInset: ${line(port.glowInset)},`,
        `  heatOriginInset: ${line(port.heatOriginInset)},`,
        `  wakeOriginInset: ${line(port.wakeOriginInset)},`,
        vector
          ? `  vectoring: { axis: new THREE.Vector3(${line(vector.axis.x)}, ${line(vector.axis.y)}, ${line(vector.axis.z)}), pivot: new THREE.Vector3(${line(vector.pivot.x)}, ${line(vector.pivot.y)}, ${line(vector.pivot.z)}), maxDeflectionRad: ${line(vector.maxDeflectionRad)} },`
          : `  // no vectoring`,
        `  modelOwnsExteriorNozzle: ${port.modelOwnsExteriorNozzle}`,
        `}`
      ].join("\n");
    })
    .join(",\n");
}

const APERTURE_COLOR = 0x00ff88;
const AXIS_X_COLOR = 0xff3355;
const AXIS_Y_COLOR = 0x33ff55;
const NORMAL_COLOR = 0x3388ff;
const INTERIOR_COLOR = 0xffaa00;
const PIVOT_COLOR = 0xff00ff;
const PLUME_COLOR = 0x00ffff;
const WAKE_COLOR = 0xffffff;

/**
 * Build the outline of one aperture in the port's own plane.
 *
 * A round port and a 1.9:1 slot must be visibly different shapes here, or the
 * overlay cannot tell you that the aperture is wrong — which is most of what it
 * is for.
 */
function apertureOutline(port: ExhaustPort, segments = 64): THREE.BufferGeometry {
  const points: THREE.Vector3[] = [];
  const halfWidth = port.width * 0.5;
  const halfHeight = port.height * 0.5;
  // Superellipse: exponent 2 is an ellipse, large exponents approach a
  // rectangle, and a squircle sits between — which is what the F119 exit is.
  const exponent =
    port.apertureShape === "rectangular"
      ? 12
      : port.apertureShape === "squircle"
        ? 4
        : 2;
  for (let index = 0; index <= segments; index += 1) {
    const theta = (index / segments) * Math.PI * 2;
    const cos = Math.cos(theta);
    const sin = Math.sin(theta);
    const x = Math.sign(cos) * Math.pow(Math.abs(cos), 2 / exponent) * halfWidth;
    const y = Math.sign(sin) * Math.pow(Math.abs(sin), 2 / exponent) * halfHeight;
    points.push(new THREE.Vector3(x, y, 0));
  }
  return new THREE.BufferGeometry().setFromPoints(points);
}

function segment(color: number): THREE.Line {
  const geometry = new THREE.BufferGeometry().setFromPoints([
    new THREE.Vector3(),
    new THREE.Vector3()
  ]);
  return new THREE.Line(
    geometry,
    // Depth test off: the whole point is to see the port through the airframe
    // while aligning it. This is the one place ignoring depth is correct.
    new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true })
  );
}

function marker(color: number, size: number): THREE.Mesh {
  return new THREE.Mesh(
    new THREE.SphereGeometry(size, 8, 6),
    new THREE.MeshBasicMaterial({ color, depthTest: false, transparent: true })
  );
}

interface PortGizmo {
  group: THREE.Group;
  outline: THREE.Line;
  axisX: THREE.Line;
  axisY: THREE.Line;
  normal: THREE.Line;
  duct: THREE.Line;
  centre: THREE.Mesh;
  pivot: THREE.Mesh;
  plume: THREE.Mesh;
  heat: THREE.Mesh;
  wake: THREE.Mesh;
}

export class ExhaustPortCalibrator {
  readonly group = new THREE.Group();
  private readonly gizmos: PortGizmo[] = [];
  private ports: ExhaustPort[] = [];

  constructor() {
    this.group.name = "exhaust-port-calibrator";
    // Drawn last so the overlay is never hidden behind the effects it is
    // measuring.
    this.group.renderOrder = 9_999;
    this.group.visible = false;
  }

  get visible(): boolean {
    return this.group.visible;
  }

  setVisible(visible: boolean): void {
    this.group.visible = visible;
  }

  /** Rebuild gizmos for a new port set. */
  setPorts(ports: readonly ExhaustPort[]): void {
    this.clear();
    this.ports = ports.map((port) => port);
    for (const port of this.ports) {
      const group = new THREE.Group();
      const outline = new THREE.Line(
        apertureOutline(port),
        new THREE.LineBasicMaterial({
          color: APERTURE_COLOR,
          depthTest: false,
          transparent: true
        })
      );
      const gizmo: PortGizmo = {
        group,
        outline,
        axisX: segment(AXIS_X_COLOR),
        axisY: segment(AXIS_Y_COLOR),
        normal: segment(NORMAL_COLOR),
        duct: segment(INTERIOR_COLOR),
        centre: marker(APERTURE_COLOR, port.width * 0.06),
        pivot: marker(PIVOT_COLOR, port.width * 0.07),
        plume: marker(PLUME_COLOR, port.width * 0.05),
        heat: marker(INTERIOR_COLOR, port.width * 0.04),
        wake: marker(WAKE_COLOR, port.width * 0.05)
      };
      group.add(
        gizmo.outline,
        gizmo.axisX,
        gizmo.axisY,
        gizmo.normal,
        gizmo.duct,
        gizmo.centre,
        gizmo.pivot,
        gizmo.plume,
        gizmo.heat,
        gizmo.wake
      );
      this.group.add(group);
      this.gizmos.push(gizmo);
    }
  }

  /**
   * Draw the resolved ports for this frame.
   *
   * Takes the *resolved* ports rather than recomputing anything, so the overlay
   * is showing what the effects are actually using. An overlay that did its own
   * maths could agree with the vent while the plume disagreed, which is exactly
   * the failure it is supposed to catch.
   */
  update(
    resolved: readonly ResolvedExhaustPort[],
    aircraftPosition: THREE.Vector3,
    aircraftOrientation: THREE.Quaternion,
    scale = 1
  ): void {
    if (!this.group.visible) return;
    const right = new THREE.Vector3();
    const up = new THREE.Vector3();
    const point = new THREE.Vector3();

    for (let index = 0; index < this.gizmos.length && index < resolved.length; index += 1) {
      const gizmo = this.gizmos[index];
      const port = this.ports[index];
      const state = resolved[index];

      gizmo.group.position.copy(state.worldPosition);
      gizmo.group.quaternion.copy(state.worldQuaternion);
      gizmo.group.scale.setScalar(scale);

      // Local-space gizmos: the group already carries the port transform, so
      // these are drawn in the port's own frame and stay square to the aperture.
      setLine(gizmo.axisX, new THREE.Vector3(), new THREE.Vector3(port.width * 0.75, 0, 0));
      setLine(gizmo.axisY, new THREE.Vector3(), new THREE.Vector3(0, port.height * 0.75, 0));
      // Exhaust normal, aft.
      setLine(gizmo.normal, new THREE.Vector3(), new THREE.Vector3(0, 0, -port.width * 2));
      // Interior duct runs forward, into the engine.
      setLine(gizmo.duct, new THREE.Vector3(), new THREE.Vector3(0, 0, port.interiorDepth));
      gizmo.centre.position.set(0, 0, 0);
      gizmo.plume.position.set(0, 0, port.plumeInset);
      gizmo.heat.position.set(0, 0, port.heatOriginInset);
      gizmo.wake.position.set(0, 0, port.wakeOriginInset);

      if (port.vectoring) {
        // The pivot is authored in body frame, so it has to come back through
        // the port transform rather than being drawn in port-local space.
        point
          .copy(port.vectoring.pivot)
          .multiplyScalar(scale)
          .applyQuaternion(aircraftOrientation)
          .add(aircraftPosition);
        gizmo.pivot.position.copy(gizmo.group.worldToLocal(point));
        gizmo.pivot.visible = true;
      } else {
        gizmo.pivot.visible = false;
      }
      void right;
      void up;
    }
  }

  /** One line per port, for the development telemetry panel. */
  describe(resolved: readonly ResolvedExhaustPort[]): string[] {
    return resolved.map((state, index) => {
      const port = this.ports[index];
      const v = (vector: THREE.Vector3) =>
        `${vector.x.toFixed(2)},${vector.y.toFixed(2)},${vector.z.toFixed(2)}`;
      return [
        state.id,
        `pos ${v(state.worldPosition)}`,
        `dir ${v(state.worldDirection)}`,
        `aper ${state.width.toFixed(2)}x${state.height.toFixed(2)}`,
        `aspect ${apertureAspect(state).toFixed(2)}`,
        `defl ${THREE.MathUtils.radToDeg(state.deflectionRad).toFixed(1)}°`,
        `plume ${v(state.plumeOrigin)}`,
        `heat ${v(state.heatOrigin)}`,
        `wake ${v(state.wakeOrigin)}`,
        port ? `interior ${v(interiorOrigin(port, state))}` : ""
      ].join(" · ");
    });
  }

  private clear(): void {
    for (const gizmo of this.gizmos) {
      gizmo.group.traverse((child) => {
        const mesh = child as THREE.Mesh | THREE.Line;
        (mesh.geometry as THREE.BufferGeometry | undefined)?.dispose();
        const material = mesh.material as THREE.Material | THREE.Material[] | undefined;
        if (Array.isArray(material)) material.forEach((entry) => entry.dispose());
        else material?.dispose();
      });
      this.group.remove(gizmo.group);
    }
    this.gizmos.length = 0;
  }

  dispose(): void {
    this.clear();
  }
}

function setLine(line: THREE.Line, from: THREE.Vector3, to: THREE.Vector3): void {
  const position = line.geometry.getAttribute("position") as THREE.BufferAttribute;
  position.setXYZ(0, from.x, from.y, from.z);
  position.setXYZ(1, to.x, to.y, to.z);
  position.needsUpdate = true;
}
