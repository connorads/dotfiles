#!/usr/bin/env python3
"""Headless Blender 5.3+ prep, decimation, topology audit, and 5-view renderer.

Usage:
    blender --background --python prep_and_render.py -- \
        --input raw.glb --out-glb model_60k.glb --out-dir eval/ \
        --decimate-tris 60000 --rot-y-deg 0 --mode both --res 512
"""

import argparse
import json
import math
import os
import sys

import bmesh
import bpy
from mathutils import Euler, Vector


def parse_args():
    argv = sys.argv
    argv = argv[argv.index("--") + 1 :] if "--" in argv else []
    p = argparse.ArgumentParser(
        description="Normalise, optionally decimate, audit, and render a 3D mesh in Blender."
    )
    p.add_argument("--input", required=True, help="Path to .glb, .gltf, .obj, .fbx, or .blend")
    p.add_argument("--out-dir", required=True, help="Output directory for renders and metrics.json")
    p.add_argument(
        "--out-glb", default=None, help="Optional path to export prepared/decimated .glb"
    )
    p.add_argument(
        "--decimate-tris", type=int, default=0, help="Target triangle count (0 = skip decimation)"
    )
    p.add_argument(
        "--rot-y-deg",
        type=float,
        default=0.0,
        help="Y-up glTF yaw rotation in degrees (use -90 for Tripo H3.5)",
    )
    p.add_argument("--res", type=int, default=512, help="Square render resolution (default: 512)")
    p.add_argument("--mode", choices=["clay", "textured", "both"], default="both")
    p.add_argument("--engine", choices=["eevee", "cycles"], default="eevee")
    return p.parse_args(argv)


def clear_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def import_asset(path: str):
    ext = os.path.splitext(path)[1].lower()
    if ext in (".glb", ".gltf"):
        bpy.ops.import_scene.gltf(filepath=path)
    elif ext == ".obj":
        bpy.ops.wm.obj_import(filepath=path)
    elif ext == ".fbx":
        bpy.ops.import_scene.fbx(filepath=path)
    elif ext == ".blend":
        with bpy.data.libraries.load(path, link=False) as (data_from, data_to):
            data_to.objects = list(data_from.objects)
        for obj in data_to.objects:
            if obj is not None:
                bpy.context.collection.objects.link(obj)
    else:
        raise ValueError(f"Unsupported asset extension: {ext}")


def mesh_objects():
    return [o for o in bpy.context.scene.objects if o.type == "MESH"]


def compute_bounds(objs):
    mins = Vector((math.inf, math.inf, math.inf))
    maxs = Vector((-math.inf, -math.inf, -math.inf))
    for obj in objs:
        for corner in obj.bound_box:
            w = obj.matrix_world @ Vector(corner)
            mins.x, mins.y, mins.z = min(mins.x, w.x), min(mins.y, w.y), min(mins.z, w.z)
            maxs.x, maxs.y, maxs.z = max(maxs.x, w.x), max(maxs.y, w.y), max(maxs.z, w.z)
    return mins, maxs


def apply_yaw_and_normalize(objs, rot_y_deg: float):
    """Apply optional Z-up yaw (matching glTF Y-up yaw), center X/Y, rest Z>=0, scale max dim to 1."""
    root = bpy.data.objects.new("PrepRoot", None)
    bpy.context.collection.objects.link(root)
    top = [o for o in bpy.context.scene.objects if o != root and o.parent is None]
    for o in top:
        o.parent = root
    if abs(rot_y_deg) > 1e-4:
        # In Blender Z-up, glTF Y-up yaw maps directly to rotation around Blender Z.
        root.rotation_euler = Euler((0.0, 0.0, math.radians(rot_y_deg)), "XYZ")
        bpy.context.view_layer.update()

    mins, maxs = compute_bounds(objs)
    size = maxs - mins
    scale = 1.0 / max(size.x, size.y, size.z, 1e-6)
    cx = (mins.x + maxs.x) * 0.5
    cy = (mins.y + maxs.y) * 0.5
    root.scale = (scale, scale, scale)
    root.location = (-cx * scale, -cy * scale, -mins.z * scale)
    bpy.context.view_layer.update()

    for o in top:
        bpy.ops.object.select_all(action="DESELECT")
        o.select_set(True)
        bpy.context.view_layer.objects.active = o
        bpy.ops.object.parent_clear(type="CLEAR_KEEP_TRANSFORM")
        bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    bpy.data.objects.remove(root, do_unlink=True)
    bpy.context.view_layer.update()
    return compute_bounds(objs)


def decimate_meshes(objs, target_tris: int):
    total_polys = sum(len(o.data.polygons) for o in objs)
    if target_tris <= 0 or total_polys <= target_tris:
        return total_polys, total_polys
    ratio = target_tris / float(total_polys)
    for o in objs:
        bpy.ops.object.select_all(action="DESELECT")
        o.select_set(True)
        bpy.context.view_layer.objects.active = o
        mod = o.modifiers.new("Decimate", "DECIMATE")
        mod.ratio = max(0.001, min(1.0, ratio))
        bpy.ops.object.modifier_apply(modifier=mod.name)
    after_polys = sum(len(o.data.polygons) for o in objs)
    return total_polys, after_polys


def inspect_topology(objs, input_path: str):
    total_verts = total_faces = tris = quads = ngons = non_manifold = boundary = loose = 0
    has_uvs = False
    depsgraph = bpy.context.evaluated_depsgraph_get()
    for obj in objs:
        eval_obj = obj.evaluated_get(depsgraph)
        me = eval_obj.to_mesh()
        if me.uv_layers:
            has_uvs = True
        bm = bmesh.new()
        bm.from_mesh(me)
        total_verts += len(bm.verts)
        total_faces += len(bm.faces)
        for f in bm.faces:
            n = len(f.verts)
            if n == 3:
                tris += 1
            elif n == 4:
                quads += 1
            else:
                ngons += 1
        for e in bm.edges:
            if not e.is_manifold:
                non_manifold += 1
            if e.is_boundary:
                boundary += 1
        for v in bm.verts:
            if not v.link_edges:
                loose += 1
        bm.free()
        eval_obj.to_mesh_clear()

    mins, maxs = compute_bounds(objs)
    size = maxs - mins
    return {
        "input": os.path.abspath(input_path),
        "mesh_objects": len(objs),
        "vertices": total_verts,
        "faces": total_faces,
        "tris": tris,
        "quads": quads,
        "ngons": ngons,
        "tri_equivalent": tris + 2 * quads + ngons * 3,
        "quad_ratio": round(quads / total_faces, 4) if total_faces else 0.0,
        "non_manifold_edges": non_manifold,
        "boundary_edges": boundary,
        "loose_verts": loose,
        "has_uvs": has_uvs,
        "has_textures": len(bpy.data.images) > 0,
        "normalized_size": [round(size.x, 4), round(size.y, 4), round(size.z, 4)],
    }


def setup_render(res: int, engine: str):
    scene = bpy.context.scene
    if engine == "cycles":
        scene.render.engine = "CYCLES"
        scene.cycles.device = "CPU"
        scene.cycles.samples = 32
        scene.cycles.use_denoising = True
    else:
        for cand in ("BLENDER_EEVEE_NEXT", "BLENDER_EEVEE"):
            try:
                scene.render.engine = cand
                break
            except TypeError:
                continue
    scene.render.resolution_x = res
    scene.render.resolution_y = res
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA"
    scene.render.film_transparent = True
    scene.view_settings.view_transform = "AgX"

    world = bpy.data.worlds.new("EvalWorld")
    scene.world = world
    world.use_nodes = True
    bg = world.node_tree.nodes.get("Background")
    if bg:
        bg.inputs[0].default_value = (0.85, 0.85, 0.85, 1.0)
        bg.inputs[1].default_value = 0.7


def add_studio_lights():
    target = Vector((0.0, 0.0, 0.5))
    specs = [
        ("KeyLight", "AREA", (2.2, -2.5, 2.2), (1.0, 0.98, 0.95), 140.0, 2.0),
        ("FillLight", "AREA", (-2.4, -1.6, 1.4), (0.92, 0.96, 1.0), 75.0, 2.5),
        ("RimLight", "AREA", (0.0, 2.8, 2.0), (1.0, 1.0, 1.0), 90.0, 2.0),
    ]
    for name, ltype, loc, col, energy, size in specs:
        ldata = bpy.data.lights.new(name=name, type=ltype)
        ldata.energy = energy
        ldata.color = col
        ldata.size = size
        lobj = bpy.data.objects.new(name=name, object_data=ldata)
        bpy.context.collection.objects.link(lobj)
        lobj.location = loc
        lobj.rotation_euler = (target - Vector(loc)).to_track_quat("-Z", "Y").to_euler()


def make_clay_material():
    mat = bpy.data.materials.new("EvalClay")
    mat.use_nodes = True
    bsdf = mat.node_tree.nodes.get("Principled BSDF")
    if bsdf:
        bsdf.inputs["Base Color"].default_value = (0.62, 0.60, 0.58, 1.0)
        bsdf.inputs["Roughness"].default_value = 0.65
        if "Specular IOR Level" in bsdf.inputs:
            bsdf.inputs["Specular IOR Level"].default_value = 0.25
    return mat


def render_views(out_dir: str, prefix: str, center_z: float):
    cam_data = bpy.data.cameras.new("EvalCam")
    cam_obj = bpy.data.objects.new("EvalCam", cam_data)
    bpy.context.collection.objects.link(cam_obj)
    bpy.context.scene.camera = cam_obj

    target = Vector((0.0, 0.0, center_z))
    dist = 3.0
    views = [
        ("front", (0.0, -dist, center_z), "ORTHO", 1.25),
        ("right", (dist, 0.0, center_z), "ORTHO", 1.25),
        ("back", (0.0, dist, center_z), "ORTHO", 1.25),
        ("left", (-dist, 0.0, center_z), "ORTHO", 1.25),
        ("three_quarter", (dist * 0.62, -dist * 0.78, center_z + 0.35), "PERSP", 50.0),
    ]
    paths = {}
    for name, loc, ctype, val in views:
        cam_data.type = ctype
        if ctype == "ORTHO":
            cam_data.ortho_scale = val
        else:
            cam_data.lens = val
        cam_obj.location = loc
        cam_obj.rotation_euler = (target - Vector(loc)).to_track_quat("-Z", "Y").to_euler()
        out_path = os.path.join(out_dir, f"{prefix}_{name}.png")
        bpy.context.scene.render.filepath = out_path
        bpy.ops.render.render(write_still=True)
        paths[name] = os.path.abspath(out_path)
    bpy.data.objects.remove(cam_obj, do_unlink=True)
    return paths


def main():
    args = parse_args()
    os.makedirs(args.out_dir, exist_ok=True)
    clear_scene()
    import_asset(args.input)
    objs = mesh_objects()
    if not objs:
        raise RuntimeError(f"No mesh objects found in {args.input}")

    mins, maxs = apply_yaw_and_normalize(objs, args.rot_y_deg)
    before_polys, after_polys = decimate_meshes(objs, args.decimate_tris)

    exported_glb = None
    if args.out_glb:
        os.makedirs(os.path.dirname(os.path.abspath(args.out_glb)), exist_ok=True)
        bpy.ops.object.select_all(action="DESELECT")
        for o in objs:
            o.select_set(True)
        bpy.ops.export_scene.gltf(
            filepath=args.out_glb,
            use_selection=True,
            export_format="GLB",
            export_texcoords=True,
            export_normals=True,
            export_materials="EXPORT",
        )
        exported_glb = {
            "path": os.path.abspath(args.out_glb),
            "bytes": os.path.getsize(args.out_glb),
        }

    center_z = (mins.z + maxs.z) * 0.5
    metrics = inspect_topology(objs, args.input)
    metrics["decimation"] = {"before_faces": before_polys, "after_faces": after_polys}
    if exported_glb:
        metrics["exported_glb"] = exported_glb

    setup_render(args.res, args.engine)
    add_studio_lights()

    renders = {}
    if args.mode in ("textured", "both"):
        renders["textured"] = render_views(args.out_dir, "textured", center_z)
    if args.mode in ("clay", "both"):
        clay_mat = make_clay_material()
        saved = {o.name: list(o.data.materials) for o in objs}
        for o in objs:
            o.data.materials.clear()
            o.data.materials.append(clay_mat)
        renders["clay"] = render_views(args.out_dir, "clay", center_z)
        for o in objs:
            o.data.materials.clear()
            for m in saved[o.name]:
                o.data.materials.append(m)

    metrics["renders"] = renders
    with open(os.path.join(args.out_dir, "metrics.json"), "w") as f:
        json.dump(metrics, f, indent=2)
    print(json.dumps(metrics, indent=2))


if __name__ == "__main__":
    main()
