import * as THREE from "three";

export interface Bounds2D {
  x: number;
  z: number;
  width: number;
  length: number;
  rotation?: number;
}

export function pointInRect2D(point: THREE.Vector3, bounds: Bounds2D, padding = 0): boolean {
  const rotation = bounds.rotation ?? 0;
  const dx = point.x - bounds.x;
  const dz = point.z - bounds.z;
  const cos = Math.cos(-rotation);
  const sin = Math.sin(-rotation);
  const localX = dx * cos - dz * sin;
  const localZ = dx * sin + dz * cos;
  return (
    Math.abs(localX) <= bounds.width / 2 + padding &&
    Math.abs(localZ) <= bounds.length / 2 + padding
  );
}

export function nearestPointOnSegment(
  point: THREE.Vector3,
  start: THREE.Vector3,
  end: THREE.Vector3
): THREE.Vector3 {
  const segment = end.clone().sub(start);
  const lengthSq = segment.lengthSq();
  if (lengthSq === 0) return start.clone();
  const t = Math.max(0, Math.min(1, point.clone().sub(start).dot(segment) / lengthSq));
  return start.clone().add(segment.multiplyScalar(t));
}
