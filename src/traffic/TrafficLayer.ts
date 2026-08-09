import * as THREE from "three";
import type { TrafficEntityView } from "./TrafficSystem";

/**
 * Draws live traffic as a bounded instanced fleet.
 *
 * Positions are re-projected from geodetic coordinates every frame through
 * the caller-supplied projector, so a floating-origin rebase needs no special
 * handling here — remote aircraft are geographically anchored by definition.
 * Two instanced meshes (fuselage + wing) share one matrix computation, giving
 * a readable jet silhouette at two draw calls for the whole sky.
 */
export class TrafficLayer {
  readonly group = new THREE.Group();

  private readonly capacity: number;
  private readonly fuselage: THREE.InstancedMesh;
  private readonly wing: THREE.InstancedMesh;
  private readonly dummy = new THREE.Object3D();
  private readonly position = new THREE.Vector3();
  private readonly ahead = new THREE.Vector3();

  constructor(capacity = 48) {
    this.capacity = capacity;
    const material = new THREE.MeshStandardMaterial({
      color: 0xdde4ea,
      metalness: 0.35,
      roughness: 0.55
    });

    // An airliner-scale silhouette: pointed fuselage plus a swept-look wing
    // plate. Real proportions, so distance reads honestly.
    const fuselageGeometry = new THREE.CapsuleGeometry(1.9, 34, 3, 8);
    fuselageGeometry.rotateX(Math.PI / 2);
    const wingGeometry = new THREE.BoxGeometry(34, 0.5, 6.5);

    this.fuselage = new THREE.InstancedMesh(fuselageGeometry, material, capacity);
    this.wing = new THREE.InstancedMesh(wingGeometry, material, capacity);
    for (const mesh of [this.fuselage, this.wing]) {
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.frustumCulled = false;
      mesh.count = 0;
      this.group.add(mesh);
    }
  }

  /**
   * Re-project and pose every visible entity.
   *
   * @param project Converts a geodetic position into render-local space —
   *   `FloatingOrigin.geodeticToRenderLocal` in the game, a stub in tests.
   */
  update(
    entities: readonly TrafficEntityView[],
    project: (
      geo: { latitude: number; longitude: number; altitude: number },
      target: THREE.Vector3
    ) => THREE.Vector3
  ): void {
    let drawn = 0;
    for (const entity of entities) {
      if (entity.suppressed || drawn >= this.capacity) continue;
      project(
        {
          latitude: entity.latitudeDeg,
          longitude: entity.longitudeDeg,
          altitude: entity.altitudeMeters
        },
        this.position
      );
      // Orientation from the local ground track: project a point slightly
      // ahead along the reported heading and look at it. This stays correct in
      // whatever tangent frame the floating origin currently uses.
      const headingRad = (entity.headingDeg * Math.PI) / 180;
      const aheadMeters = 500;
      project(
        {
          latitude: entity.latitudeDeg + (Math.cos(headingRad) * aheadMeters) / 111_320,
          longitude:
            entity.longitudeDeg
            + (Math.sin(headingRad) * aheadMeters)
              / (111_320 * Math.max(0.05, Math.cos((entity.latitudeDeg * Math.PI) / 180))),
          altitude: entity.altitudeMeters
        },
        this.ahead
      );

      this.dummy.position.copy(this.position);
      this.dummy.lookAt(this.ahead);
      this.dummy.scale.setScalar(1);
      this.dummy.updateMatrix();
      this.fuselage.setMatrixAt(drawn, this.dummy.matrix);
      this.wing.setMatrixAt(drawn, this.dummy.matrix);
      drawn += 1;
    }
    this.fuselage.count = drawn;
    this.wing.count = drawn;
    this.fuselage.instanceMatrix.needsUpdate = true;
    this.wing.instanceMatrix.needsUpdate = true;
  }

  dispose(): void {
    this.fuselage.geometry.dispose();
    this.wing.geometry.dispose();
    (this.fuselage.material as THREE.Material).dispose();
  }
}
