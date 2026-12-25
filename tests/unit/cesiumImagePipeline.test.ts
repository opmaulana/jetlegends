import {
  Event as CesiumEvent,
  PostProcessStage,
  PostProcessStageCollection,
  Tonemapper,
  type Scene
} from "cesium";
import { describe, expect, it } from "vitest";
import { CesiumImagePipeline } from "../../src/cesium/post/CesiumImagePipeline";
import { NEUTRAL_LOOK, lookFor } from "../../src/game/postfx/LookGrade";

interface ToneStage {
  _isSupported(context: unknown): boolean;
}

function fakeScene(hdrSupported = true) {
  const postProcessStages = new PostProcessStageCollection();
  const preUpdate = new CesiumEvent();
  const scene = {
    postProcessStages,
    preUpdate,
    highDynamicRangeSupported: hdrSupported,
    highDynamicRange: hdrSupported
  };
  const frame = () => preUpdate.raiseEvent();
  const tone = () => (postProcessStages as unknown as { _tonemapping: ToneStage })._tonemapping;
  const names = () =>
    Array.from(
      { length: postProcessStages.length },
      (_, index) => postProcessStages.get(index).name
    );
  return { scene: scene as unknown as Scene, raw: scene, postProcessStages, frame, tone, names };
}

const night = lookFor({ sunElevationDegrees: -30, overcast: 0, precipitation: 0 });

describe("Cesium image pipeline", () => {
  it("runs instead of Cesium's tone stage, ahead of stages added later", () => {
    const { scene, postProcessStages, tone, names } = fakeScene();
    const pipeline = new CesiumImagePipeline(scene, { bloom: true });
    // A later stage that expects display colour, like the exhaust heat shimmer.
    postProcessStages.add(
      new PostProcessStage({ name: "later", fragmentShader: "void main() {}" })
    );
    expect(names()).toEqual(["jl_image", "jl_finalize_plain", "later"]);
    expect(tone()._isSupported({})).toBe(false);
    expect(pipeline.telemetry.active).toBe(true);
  });

  it("blooms only when the look asks for it and quality allows, switching variants in place", () => {
    const { scene, postProcessStages, frame } = fakeScene();
    const pipeline = new CesiumImagePipeline(scene, { bloom: true });
    const bloomRoot = postProcessStages.get(0);
    const plainRoot = postProcessStages.get(1);

    pipeline.setLook(NEUTRAL_LOOK);
    frame();
    expect([bloomRoot.enabled, plainRoot.enabled]).toEqual([false, true]);

    pipeline.setLook(night);
    frame();
    expect([bloomRoot.enabled, plainRoot.enabled]).toEqual([true, false]);
    expect(pipeline.telemetry.bloomIntensity).toBeCloseTo(night.bloom.intensity);
    expect(pipeline.telemetry.purkinje).toBeCloseTo(night.grade.purkinje);

    pipeline.setBloom(false);
    frame();
    expect([bloomRoot.enabled, plainRoot.enabled]).toEqual([false, true]);
    expect(postProcessStages.get(0)).toBe(bloomRoot);
  });

  it("re-bypasses a tone stage Cesium replaced, and hands back to Cesium without HDR", () => {
    const { scene, raw, postProcessStages, frame, tone } = fakeScene();
    const pipeline = new CesiumImagePipeline(scene, { bloom: true });
    postProcessStages.tonemapper = Tonemapper.ACES;
    expect(tone()._isSupported({})).not.toBe(false);
    frame();
    expect(tone()._isSupported({})).toBe(false);
    expect(pipeline.telemetry.rebypassed).toBe(1);

    raw.highDynamicRange = false;
    frame();
    expect(pipeline.telemetry.active).toBe(false);
    expect(postProcessStages.get(0).enabled || postProcessStages.get(1).enabled).toBe(false);
    expect(tone()._isSupported).toBe(Object.getPrototypeOf(tone())._isSupported);
  });

  it("removes itself and restores Cesium's stage on destroy", () => {
    const { scene, tone, names } = fakeScene();
    const pipeline = new CesiumImagePipeline(scene, { bloom: true });
    pipeline.destroy();
    expect(names()).toEqual([]);
    expect(tone()._isSupported).toBe(Object.getPrototypeOf(tone())._isSupported);
    pipeline.destroy();
  });

  it("leaves Cesium alone where HDR rendering is unsupported", () => {
    const { scene, tone, names } = fakeScene(false);
    const pipeline = new CesiumImagePipeline(scene, { bloom: true });
    expect(names()).toEqual([]);
    expect(tone()._isSupported).toBe(Object.getPrototypeOf(tone())._isSupported);
    expect(pipeline.telemetry.active).toBe(false);
  });
});
