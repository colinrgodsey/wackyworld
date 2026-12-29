"""Run headless inside Blender: blender --background <in.blend> --python blender_export_glb.py
     -- <out.glb> [<excluded-object-name> ...]

Exports ONLY the body: every CAMERA and LIGHT object is always excluded, plus any mesh
object named on the command line (a per-agent exclusion list - e.g. a backdrop/cyclorama
that happens to be large enough to wreck the bounding-box-based auto-scale the viewer
applies on load, see web/scene.js's normalizeImportedMesh). What's left is then
uniformly scaled, in place, so the surviving geometry's own world-space bounding box is
about 1.8m tall - "about 1.8 m by the body alone," not whatever scale the artist modeled
at, and not stretched/shrunk by a backdrop that's no longer there to throw the box off.

Used by scripts/export-busts.mjs, which also prints the exported object count and
names (via this script's own stdout) so a stray backdrop/light/camera that slipped
through an exclusion list is easy to notice, same as a model upload's reply.
"""
import math
import sys
import bpy
import mathutils

argv = sys.argv[sys.argv.index("--") + 1:]
out_path = argv[0]
rotate_z_180 = False
excluded_names = set()
for arg in argv[1:]:
    if arg == "--rotate-z-180":
        rotate_z_180 = True
    else:
        excluded_names.add(arg)

TARGET_HEIGHT = 1.8

always_excluded_types = {"CAMERA", "LIGHT"}
excluded = []
kept = []
for obj in bpy.data.objects:
    if obj.type in always_excluded_types or obj.name in excluded_names:
        excluded.append(obj)
    else:
        kept.append(obj)

if not kept:
    print("ERROR: nothing left to export after exclusions", file=sys.stderr)
    sys.exit(1)

# World-space bounding box of the surviving (body-only) geometry - local .dimensions
# alone doesn't account for a parented object's own offset, so this walks every mesh's
# 8 corners through its world matrix instead.
world_min = mathutils.Vector((float("inf"),) * 3)
world_max = mathutils.Vector((float("-inf"),) * 3)
for obj in kept:
    if obj.type != "MESH":
        continue
    for corner in obj.bound_box:
        world_co = obj.matrix_world @ mathutils.Vector(corner)
        world_min.x, world_min.y, world_min.z = (min(world_min[i], world_co[i]) for i in range(3))
        world_max.x, world_max.y, world_max.z = (max(world_max[i], world_co[i]) for i in range(3))

size = world_max - world_min
height = size.z  # these files are Z-up (heads climb in +Z); glTF's own exporter handles the Y-up conversion
if height <= 0:
    print(f"ERROR: computed a non-positive height ({height}) for the surviving geometry", file=sys.stderr)
    sys.exit(1)

scale_factor = TARGET_HEIGHT / height

# Scale only ROOT objects (no parent) in the surviving set - their children inherit the
# scale through Blender's normal parenting, so scaling a child too would double it.
rot_z_180 = mathutils.Matrix.Rotation(math.pi, 4, "Z") if rotate_z_180 else None
for obj in kept:
    if obj.parent is None:
        obj.location = obj.location * scale_factor
        obj.scale = obj.scale * scale_factor
        if rot_z_180 is not None:
            bpy.context.view_layer.update()
            obj.matrix_world = rot_z_180 @ obj.matrix_world

bpy.ops.object.select_all(action="DESELECT")
for obj in kept:
    obj.select_set(True)

bpy.ops.export_scene.gltf(
    filepath=out_path,
    export_format="GLB",
    use_selection=True,
    export_apply=True,
)

print(f"exported {out_path}")
print(f"EXPORT_SUMMARY parts={len(kept)} excluded={len(excluded)} height_m={TARGET_HEIGHT} rotate_z_180={rotate_z_180}")
print("EXPORT_KEPT " + ", ".join(sorted(o.name for o in kept)))
print("EXPORT_EXCLUDED " + ", ".join(sorted(o.name for o in excluded)))
