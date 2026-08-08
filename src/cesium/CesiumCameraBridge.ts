import type { Camera, Viewer } from "cesium";
import { Cartesian3, PerspectiveFrustum } from "cesium";
import type { GeodeticCoord } from "../world/GeoCoordinates";
import {
  renderLocalCameraToCesium,
  type RenderLocalCameraState,
  type Vector3Like
} from "./CesiumCameraMath";

/**
 * Applies a render-local camera pose to a live Cesium viewer each frame.
 *
 * All the frame math lives in `CesiumCameraMath` (which imports no Cesium
 * runtime, so it can be unit-tested); this class is only the part that touches
 * a `Viewer`. Cesium's own input handling is disabled by the viewer factory, so
 * `sync` is the only thing that moves the globe camera.
 */
export class CesiumCameraBridge {
  private readonly position = new Cartesian3();
  private readonly direction = new Cartesian3();
  private readonly up = new Cartesian3();

  constructor(private readonly viewer: Viewer) {}

  /** Push one frame's pose onto the Cesium camera. */
  sync(state: RenderLocalCameraState, originECEF: Vector3Like, refGeo: GeodeticCoord): void {
    if (this.viewer.isDestroyed()) return;
    const target = renderLocalCameraToCesium(state, originECEF, refGeo);
    const camera: Camera = this.viewer.camera;

    Cartesian3.fromElements(
      target.positionECEF.x,
      target.positionECEF.y,
      target.positionECEF.z,
      this.position
    );
    Cartesian3.fromElements(
      target.directionECEF.x,
      target.directionECEF.y,
      target.directionECEF.z,
      this.direction
    );
    Cartesian3.fromElements(target.upECEF.x, target.upECEF.y, target.upECEF.z, this.up);

    camera.setView({
      destination: this.position,
      orientation: { direction: this.direction, up: this.up }
    });

    const frustum = camera.frustum;
    if (frustum instanceof PerspectiveFrustum) {
      frustum.aspectRatio = state.aspect;
      frustum.fov = target.fovRadians;
    }
  }
}
