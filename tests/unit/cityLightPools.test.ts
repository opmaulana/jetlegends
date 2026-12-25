import { PrimitiveType } from "cesium";
import { describe, expect, it, vi } from "vitest";

interface FakeResource {
  destroyed: number;
  vertexArrayDestroyable: boolean;
  destroy(): void;
  isDestroyed(): boolean;
}

function resource(): FakeResource {
  return {
    destroyed: 0,
    vertexArrayDestroyable: true,
    destroy() {
      this.destroyed += 1;
    },
    isDestroyed() {
      return this.destroyed > 0;
    }
  };
}

const created: { buffers: FakeResource[] } = { buffers: [] };

vi.mock("../../src/cesium/CesiumRendererInternals", () => {
  class VertexArray {
    destroyed = 0;
    constructor(readonly options: { attributes: { vertexBuffer: FakeResource }[] }) {}
    destroy() {
      this.destroyed += 1;
      // Cesium destroys the buffers a vertex array may destroy, as here.
      for (const attribute of this.options.attributes) {
        if (attribute.vertexBuffer.vertexArrayDestroyable) attribute.vertexBuffer.destroy();
      }
    }
    isDestroyed() {
      return this.destroyed > 0;
    }
  }
  class DrawCommand {
    constructor(readonly options: Record<string, unknown>) {
      Object.assign(this, options);
    }
  }
  return {
    CesiumRenderer: {
      Buffer: {
        createVertexBuffer: () => {
          const buffer = resource();
          created.buffers.push(buffer);
          return buffer;
        }
      },
      BufferUsage: { STATIC_DRAW: 0 },
      VertexArray,
      ShaderProgram: { fromCache: () => resource() },
      RenderState: { fromCache: (options: unknown) => options },
      DrawCommand,
      Pass: { TRANSLUCENT: 8, OPAQUE: 7 },
      Texture: class {},
      Sampler: class {},
      TextureWrap: { CLAMP_TO_EDGE: 0 }
    },
    sphereVisible: () => true
  };
});

const { CityLightField } = await import("../../src/cesium/lights/CityLightField");

function cell(lampCount: number) {
  return {
    key: "cell",
    center: [1_000_000, 2_000_000, 3_000_000] as [number, number, number],
    radiusMeters: 1_500,
    lampCount,
    lampPositions: new Float32Array(lampCount * 3),
    lampParams: new Float32Array(lampCount * 4),
    vehicleLightCount: 0,
    vehicleA: new Float32Array(0),
    vehicleB: new Float32Array(0),
    vehicleC: new Float32Array(0),
    pathTexels: new Float32Array(0),
    pathTextureHeight: 0,
    streams: 0
  };
}

function frame() {
  const commandList: { options: Record<string, unknown> }[] = [];
  return {
    commandList,
    state: {
      context: { webgl2: true, floatingPointTexture: true },
      commandList,
      cullingVolume: {},
      passes: { render: true, pick: false },
      frameNumber: 1
    }
  };
}

describe("city light pools", () => {
  it("draws each cell's pools as instanced ground quads before its lamp sprites", () => {
    const field = new CityLightField();
    field.state.lampIntensity = 1.6;
    field.setCell(cell(500));
    const { commandList, state } = frame();
    field.update(state as never);
    expect(commandList).toHaveLength(2);
    const [pool, lamp] = commandList.map((command) => command.options);
    expect(pool.primitiveType).toBe(PrimitiveType.TRIANGLE_STRIP);
    expect(pool.count).toBe(4);
    expect(pool.instanceCount).toBe(500);
    expect(lamp.primitiveType).toBe(PrimitiveType.POINTS);
    expect(field.stats.poolCommands).toBe(1);
  });

  it("skips pools without terrain to light, when declined, or in daylight", () => {
    const field = new CityLightField();
    field.state.lampIntensity = 1.6;
    field.setCell(cell(10));
    field.poolsVisible = false;
    let { commandList, state } = frame();
    field.update(state as never);
    expect(commandList.map((command) => command.options.primitiveType)).toEqual([
      PrimitiveType.POINTS
    ]);

    field.poolsVisible = true;
    field.state.poolIntensity = 0;
    ({ commandList, state } = frame());
    field.update(state as never);
    expect(commandList).toHaveLength(1);

    field.state.poolIntensity = 1.6;
    field.state.lampIntensity = 0;
    ({ commandList, state } = frame());
    field.update(state as never);
    expect(commandList).toHaveLength(0);
  });

  it("destroys the lamp buffers both draws share exactly once", () => {
    created.buffers.length = 0;
    const field = new CityLightField();
    field.state.lampIntensity = 1.6;
    field.setCell(cell(10));
    field.update(frame().state as never);
    const corners = created.buffers[0];
    const lampBuffers = created.buffers.slice(1);
    expect(lampBuffers).toHaveLength(2);
    field.removeCell("cell");
    for (const buffer of lampBuffers) expect(buffer.destroyed).toBe(1);
    // The corner buffer belongs to the field, not to any cell.
    expect(corners.destroyed).toBe(0);
    field.destroy();
    expect(corners.destroyed).toBe(1);
  });
});
