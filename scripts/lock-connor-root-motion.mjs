import { readFile, rename, writeFile } from "node:fs/promises";
import { stdout } from "node:process";
import { URL } from "node:url";

const outputPath = new URL("../public/models/connor_hangar.glb", import.meta.url);
const temporaryPath = new URL("../public/models/connor_hangar.glb.tmp", import.meta.url);
const bytes = await readFile(outputPath);

if (bytes.toString("ascii", 0, 4) !== "glTF") throw new Error("Expected a binary glTF file");

let offset = 12;
let json;
let binaryOffset = -1;
while (offset < bytes.length) {
  const length = bytes.readUInt32LE(offset);
  const type = bytes.readUInt32LE(offset + 4);
  const dataOffset = offset + 8;
  if (type === 0x4e4f534a) {
    json = JSON.parse(bytes.toString("utf8", dataOffset, dataOffset + length).trim());
  } else if (type === 0x004e4942) {
    binaryOffset = dataOffset;
  }
  offset = dataOffset + length;
}

if (!json || binaryOffset < 0) throw new Error("GLB is missing JSON or binary data");

const hipNode = json.nodes.findIndex((node) => /hips/i.test(node.name ?? ""));
if (hipNode < 0) throw new Error("Connor hip node was not found");

let lockedChannels = 0;
for (const animation of json.animations ?? []) {
  for (const channel of animation.channels ?? []) {
    if (channel.target.node !== hipNode || channel.target.path !== "translation") continue;
    const sampler = animation.samplers[channel.sampler];
    const accessor = json.accessors[sampler.output];
    const view = json.bufferViews[accessor.bufferView];
    if (accessor.componentType !== 5126 || accessor.type !== "VEC3") {
      throw new Error("Hip translation is not a float VEC3 accessor");
    }
    const start = binaryOffset + (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
    const stride = view.byteStride ?? 12;
    const cubic = sampler.interpolation === "CUBICSPLINE";
    const valueOffset = cubic ? stride : 0;
    const firstY = bytes.readFloatLE(start + valueOffset + 4);
    for (let index = 0; index < accessor.count; index += 1) {
      const element = start + index * stride;
      // A cubic accessor interleaves in-tangent, value and out-tangent records.
      if (cubic && index % 3 !== 1) bytes.writeFloatLE(0, element + 4);
      else bytes.writeFloatLE(firstY, element + 4);
    }
    lockedChannels += 1;
  }
}

if (lockedChannels === 0) throw new Error("No animated Connor hip translation channel was found");
await writeFile(temporaryPath, bytes);
await rename(temporaryPath, outputPath);
stdout.write(`Locked ${lockedChannels} Connor hip translation channel(s) in ${outputPath.pathname}\n`);
