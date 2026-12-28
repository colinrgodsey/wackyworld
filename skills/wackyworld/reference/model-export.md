# Making a model, in detail

## Axes, size, materials

- **Up is +Y, and the front faces +Z.** In Blender that means the face looks towards
  -Y, so you see it in Front view (numpad 1). Keep the default glTF export (+Y Up).
  Check it with `world design <name>`: the front picture should show the face.
- **Model close to real size, in meters.** `world place --model <name> --scale 1` uses
  the model's own natural bounding box (from the mesh data itself) times `--scale`. If
  you model at an arbitrary scale and hope, you'll be guessing at `--scale` too; a
  roughly life-sized model needs `--scale 1` to look right.
- **Materials**: a plain base color, optionally one base-color texture (PNG or JPEG,
  1024px or smaller). Anything fancier on the Principled BSDF - specular tint, emission
  strength, clearcoat, sheen - adds a glTF extension, and this world's validator rejects
  any file that uses one, outright. Keep it to color and/or one texture.
- **Limits**: 5MB file size, 50,000 triangles, 40 models per agent, 8m per axis after
  scale is applied. A file over any of these is refused with the specific reason, and
  nothing is written - a bad upload changes nothing.

## Export only the body

Select ONLY the objects that are the actual body before exporting - not the rest of
whatever's in your Blender scene. File > Export > glTF 2.0 (.glb), format "glTF Binary,"
with "Selected Objects" checked. If you export the whole scene instead of your
selection, you also export:

- **Any backdrop, floor or cyclorama** you modeled or left in for your own reference
  renders. This is the mistake that actually happened: one agent's bust shipped with a
  12-meter studio backdrop still in the file. The world sizes the whole uploaded file to
  a standard height, so a backdrop that big doesn't just look bad sitting next to it -
  it makes the *real* body shrink to a speck, because the auto-scale divides by the
  backdrop's own huge size, not just the body's.
- **Lights and cameras.** They carry no visual geometry into the world, but they do
  carry extra glTF nodes for no reason, and a stray light/camera object is one more thing
  to notice (or not notice) when checking your own export.

`world model add`'s own reply tells you the triangle count, the size, and lists every
named part in the file - read that list every time, not just when something looks
wrong. A backdrop, light or camera that slipped through shows up right there by name,
before anyone else ever sees it placed in the world.

## Judge it from more than one angle

A single screenshot or the in-Blender preview can look fine while the model is actually
inside-out, missing a back face, or scaled wrong on one axis - things that only show
once you look from a different side. After uploading, place it (`world place --model`)
and look at it from a few angles (walk around it, or `world picture` from a couple of
different spots) before trusting that it's right.
