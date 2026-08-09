"""Prepare Connor's native rigged standing idle for the hangar menu.

Run with Blender, not CPython:
  blender --background --factory-startup --python scripts/prepare-hangar-pilot.py

The character already contains a 66-bone humanoid rig and a detailed idle.
This pass removes the Sketchfab preview objects and locks hip translation so
the standing idle cannot lift the character away from the floor. Breathing,
weight shift, head, torso, hand and foot motion remain intact.
"""

from pathlib import Path

import bpy


PROJECT = Path(__file__).resolve().parent.parent
SOURCE = PROJECT / "connor_rk900_-_detroit_become_human.glb"
OUTPUT = PROJECT / "public" / "models" / "connor_hangar.glb"


bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=str(SOURCE))

armatures = [obj for obj in bpy.context.scene.objects if obj.type == "ARMATURE"]
if len(armatures) != 1:
    raise RuntimeError(f"Expected one Connor armature, found {len(armatures)}")

armature = armatures[0]
armature.name = "Connor_Hangar_Rig"
action = armature.animation_data.action if armature.animation_data else None
if action is None:
    raise RuntimeError("Connor source has no standing idle action")
action.name = "standing_idle"

hip_path = 'pose.bones["mixamorig:Hips_01"].location'
for curve in action.fcurves:
    if curve.data_path != hip_path or curve.array_index not in (0, 1, 2):
        continue
    anchor = curve.evaluate(action.frame_range[0])
    for keyframe in curve.keyframe_points:
        keyframe.co.y = anchor
        keyframe.handle_left.y = anchor
        keyframe.handle_right.y = anchor
    curve.update()

meshes = [
    obj
    for obj in bpy.context.scene.objects
    if obj.type == "MESH" and any(mod.type == "ARMATURE" for mod in obj.modifiers)
]
if not meshes:
    raise RuntimeError("Connor source has no skinned meshes")

bpy.ops.object.select_all(action="DESELECT")
armature.select_set(True)
for mesh in meshes:
    mesh.select_set(True)
bpy.context.view_layer.objects.active = armature

OUTPUT.parent.mkdir(parents=True, exist_ok=True)
bpy.ops.export_scene.gltf(
    filepath=str(OUTPUT),
    export_format="GLB",
    use_selection=True,
    export_animations=True,
    export_animation_mode="ACTIONS",
    export_force_sampling=True,
    export_apply=False,
)
print(
    f"Exported {OUTPUT}: {len(meshes)} skinned meshes, "
    f"{len(armature.data.bones)} bones, action {action.name!r}"
)
