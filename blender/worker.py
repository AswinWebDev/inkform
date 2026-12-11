"""
Sketchbook Blender worker.

Runs inside headless Blender (`Blender -b --factory-startup --python worker.py`).
Reads one JSON command per line on stdin and answers with one line on stdout,
prefixed by RESPONSE_PREFIX so Blender's own log lines can be ignored.

It only executes a fixed set of geometry operations ("shapes") with numeric
inputs that the Node server has already evaluated and clamped. It never runs
model-written code.

Coordinate frames
-----------------
Plans use the drawing frame: X right, Y up, Z toward the viewer (same as
three.js and glTF). Blender is Z-up, so a plan point (x, y, z) becomes the
Blender point (x, -z, y). The glTF exporter's +Y-up conversion maps it back,
so exported coordinates equal plan coordinates.

Exported node layout for one part (ids are validated snake_case):

    <id>            empty, identity, extras.sk_part = id     (selection root)
      <id>__T       mesh object: location = pivot, rotation, scale
      <id>__M       empty with scale -1 on the mirror axis   (only if mirrored)
        <id>__T2    linked duplicate of <id>__T
"""

import json
import math
import os
import sys
import time
import traceback

import bmesh
import bpy
from mathutils import Euler, Matrix, Vector

RESPONSE_PREFIX = "@@SKETCHBOOK@@"

# Plan -> Blender axis conversion: (x, y, z)_plan -> (x, -z, y)_blender
C = Matrix(((1, 0, 0), (0, 0, -1), (0, 1, 0)))
C4 = C.to_4x4()
C_INV = C.inverted()


def P(p):
    """Plan point -> Blender Vector."""
    x, y, z = (float(p[0]), float(p[1]), float(p[2]))
    return Vector((x, -z, y))


def PV(v):
    return P(v)


def respond(obj):
    sys.stdout.write(RESPONSE_PREFIX + json.dumps(obj) + "\n")
    sys.stdout.flush()


# ---------------------------------------------------------------- scene utils

def clear_scene():
    for ob in list(bpy.data.objects):
        bpy.data.objects.remove(ob, do_unlink=True)
    for coll in (bpy.data.meshes, bpy.data.curves, bpy.data.materials, bpy.data.cameras, bpy.data.lights):
        for block in list(coll):
            if block.users == 0:
                coll.remove(block)
    # A few blocks may keep fake users; remove anything left that is ours.
    for me in list(bpy.data.meshes):
        bpy.data.meshes.remove(me)
    for cu in list(bpy.data.curves):
        bpy.data.curves.remove(cu)
    for ma in list(bpy.data.materials):
        bpy.data.materials.remove(ma)
    for tex in list(bpy.data.textures):
        bpy.data.textures.remove(tex)


def link(ob):
    bpy.context.scene.collection.objects.link(ob)
    return ob


def mesh_from_object(ob):
    """Evaluate modifiers / curve geometry into a new standalone mesh datablock."""
    deps = bpy.context.evaluated_depsgraph_get()
    ob_eval = ob.evaluated_get(deps)
    me = bpy.data.meshes.new_from_object(ob_eval, preserve_all_data_layers=False, depsgraph=deps)
    me.transform(ob.matrix_world)
    return me


def remove_object(ob):
    data = ob.data
    bpy.data.objects.remove(ob, do_unlink=True)
    if data is not None and data.users == 0:
        if isinstance(data, bpy.types.Mesh):
            bpy.data.meshes.remove(data)
        elif isinstance(data, bpy.types.Curve):
            bpy.data.curves.remove(data)


# ---------------------------------------------------------------- 2D helpers

def catmull_rom(points, closed, samples_per_seg=6):
    """Resample a polyline through a centripetal-ish Catmull-Rom spline."""
    n = len(points)
    if n < 3:
        return [tuple(p) for p in points]
    dim = len(points[0])
    out = []
    seg_count = n if closed else n - 1
    for i in range(seg_count):
        p0 = points[(i - 1) % n] if closed else points[max(i - 1, 0)]
        p1 = points[i % n]
        p2 = points[(i + 1) % n]
        p3 = points[(i + 2) % n] if closed else points[min(i + 2, n - 1)]
        for s in range(samples_per_seg):
            t = s / samples_per_seg
            t2, t3 = t * t, t * t * t
            pt = []
            for d in range(dim):
                v = 0.5 * (
                    (2 * p1[d])
                    + (-p0[d] + p2[d]) * t
                    + (2 * p0[d] - 5 * p1[d] + 4 * p2[d] - p3[d]) * t2
                    + (-p0[d] + 3 * p1[d] - 3 * p2[d] + p3[d]) * t3
                )
                pt.append(v)
            out.append(tuple(pt))
    if not closed:
        out.append(tuple(points[-1]))
    return out


def dedupe(points, eps=1e-5, closed=False):
    out = []
    for p in points:
        if not out or sum((a - b) ** 2 for a, b in zip(p, out[-1])) > eps * eps:
            out.append(tuple(p))
    if closed and len(out) > 2 and sum((a - b) ** 2 for a, b in zip(out[0], out[-1])) <= eps * eps:
        out.pop()
    return out


def polygon_area(pts):
    a = 0.0
    for i in range(len(pts)):
        x1, y1 = pts[i]
        x2, y2 = pts[(i + 1) % len(pts)]
        a += x1 * y2 - x2 * y1
    return a / 2.0


PLANE_AXES = {
    # plane: (u axis, v axis, normal) in plan coordinates
    "XY": ((1, 0, 0), (0, 1, 0), (0, 0, 1)),
    "XZ": ((1, 0, 0), (0, 0, 1), (0, -1, 0)),
    "ZY": ((0, 0, 1), (0, 1, 0), (-1, 0, 0)),
}


def plane_matrix(plane, offset):
    u, v, n = PLANE_AXES.get(plane, PLANE_AXES["XY"])
    bu, bv, bn = PV(u), PV(v), PV(n)
    # offset is the plan coordinate of the slab centre along the plane normal axis
    origin = PV([abs(n[0]) * offset, abs(n[1]) * offset, abs(n[2]) * offset])
    m = Matrix.Identity(4)
    for r in range(3):
        m[r][0] = bu[r]
        m[r][1] = bv[r]
        m[r][2] = bn[r]
        m[r][3] = origin[r]
    return m


# ---------------------------------------------------------------- shape builders
# Every builder returns a list of temporary Blender objects whose evaluated
# geometry (in world space, Blender frame) forms the shape.


def build_box(s):
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0)
    sx, sy, sz = s["size"]
    # plan size (w, h, d) -> blender scale (w, d, h)
    bmesh.ops.scale(bm, vec=Vector((sx, sz, sy)), verts=bm.verts)
    bmesh.ops.translate(bm, vec=P(s["center"]), verts=bm.verts)
    me = bpy.data.meshes.new("box")
    bm.to_mesh(me)
    bm.free()
    ob = link(bpy.data.objects.new("box", me))
    r = float(s.get("round", 0) or 0)
    if r > 0:
        mod = ob.modifiers.new("bevel", "BEVEL")
        mod.width = min(r, 0.49 * min(sx, sy, sz))
        mod.segments = 4
        mod.limit_method = "ANGLE"
        mod.harden_normals = False
    return [ob]


def build_ellipsoid(s):
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=48, v_segments=24, radius=1.0)
    rx, ry, rz = s["radii"]
    bmesh.ops.scale(bm, vec=Vector((rx, rz, ry)), verts=bm.verts)
    bmesh.ops.translate(bm, vec=P(s["center"]), verts=bm.verts)
    for f in bm.faces:
        f.smooth = True
    me = bpy.data.meshes.new("ellipsoid")
    bm.to_mesh(me)
    bm.free()
    return [link(bpy.data.objects.new("ellipsoid", me))]


def build_cylinder(s):
    a, b = P(s["start"]), P(s["end"])
    d = b - a
    length = max(d.length, 1e-4)
    r1 = max(float(s["radius"]), 1e-4)
    r2 = s.get("radiusEnd")
    r2 = r1 if r2 is None else max(float(r2), 0.0)
    bm = bmesh.new()
    bmesh.ops.create_cone(bm, cap_ends=True, cap_tris=False, segments=48, radius1=r1, radius2=r2, depth=length)
    # cone is along +Z centered at origin; rotate Z to d and move to midpoint
    rot = Vector((0, 0, 1)).rotation_difference(d.normalized()).to_matrix().to_4x4()
    bmesh.ops.transform(bm, matrix=Matrix.Translation((a + b) / 2) @ rot, verts=bm.verts)
    me = bpy.data.meshes.new("cylinder")
    bm.to_mesh(me)
    bm.free()
    ob = link(bpy.data.objects.new("cylinder", me))
    r = float(s.get("round", 0) or 0)
    if r > 0:
        mod = ob.modifiers.new("bevel", "BEVEL")
        mod.width = min(r, 0.45 * min(r1 if r1 > 0 else 1, length))
        mod.segments = 4
        mod.limit_method = "ANGLE"
    return [ob]


def build_extrude(s):
    pts = [tuple(map(float, p)) for p in s["points"]]
    pts = dedupe(pts, closed=True)
    if len(pts) < 3:
        raise ValueError("extrude needs at least 3 distinct points")
    if s.get("smooth"):
        pts = dedupe(catmull_rom(pts, closed=True, samples_per_seg=6), closed=True)
    if polygon_area(pts) < 0:
        pts.reverse()
    depth = max(float(s.get("depth", 0.1)), 0.002)
    r = max(float(s.get("round", 0) or 0), 0.0)
    r = min(r, depth * 0.45)
    cu = bpy.data.curves.new("extrude", "CURVE")
    cu.dimensions = "2D"
    cu.fill_mode = "BOTH"
    cu.resolution_u = 2
    cu.extrude = max(depth / 2.0 - r, 0.0005)
    if r > 0:
        cu.bevel_mode = "ROUND"
        cu.bevel_depth = r
        cu.bevel_resolution = 4
        cu.offset = -r  # keep the outline where it was drawn
    sp = cu.splines.new("POLY")
    sp.points.add(len(pts) - 1)
    for i, (u, v) in enumerate(pts):
        sp.points[i].co = (u, v, 0.0, 1.0)
    sp.use_cyclic_u = True
    ob = link(bpy.data.objects.new("extrude", cu))
    ob.matrix_world = plane_matrix(s.get("plane", "XY"), float(s.get("offset", 0.0)))
    return [ob]


def rings_to_mesh(name, rings, cap_start=True, cap_end=True, closed_ring=True, smooth=True):
    """rings: list of lists of Vector (blender frame); consecutive rings joined by quads."""
    bm = bmesh.new()
    vrings = [[bm.verts.new(v) for v in ring] for ring in rings]
    n = len(rings[0])
    for i in range(len(vrings) - 1):
        r0, r1 = vrings[i], vrings[i + 1]
        last = n if closed_ring else n - 1
        for j in range(last):
            j2 = (j + 1) % n
            verts = [r0[j], r0[j2], r1[j2], r1[j]]
            if len({id(v) for v in verts}) < 3:
                continue
            try:
                f = bm.faces.new(verts)
                f.smooth = smooth
            except ValueError:
                pass
    def cap(ring, flip):
        center = sum((v.co for v in ring), Vector()) / len(ring)
        c = bm.verts.new(center)
        for j in range(n):
            j2 = (j + 1) % n
            vs = [ring[j2], ring[j], c] if flip else [ring[j], ring[j2], c]
            try:
                f = bm.faces.new(vs)
                f.smooth = smooth
            except ValueError:
                pass
    if cap_start and closed_ring:
        cap(vrings[0], False)
    if cap_end and closed_ring:
        cap(vrings[-1], True)
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=1e-6)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    me = bpy.data.meshes.new(name)
    bm.to_mesh(me)
    bm.free()
    return link(bpy.data.objects.new(name, me))


AXIS_VEC = {"x": (1, 0, 0), "y": (0, 1, 0), "z": (0, 0, 1)}


def axis_frame(axis):
    """Return (axis, u, v) unit vectors in plan frame for revolving / lofting."""
    a = axis.lower() if isinstance(axis, str) else "y"
    if a == "x":
        return (1, 0, 0), (0, 1, 0), (0, 0, 1)
    if a == "z":
        return (0, 0, 1), (1, 0, 0), (0, 1, 0)
    return (0, 1, 0), (1, 0, 0), (0, 0, 1)


def build_lathe(s):
    profile = [tuple(map(float, p)) for p in s["profile"]]
    profile = [(max(r, 0.0), h) for r, h in profile]
    profile = dedupe(profile)
    if len(profile) < 2:
        raise ValueError("lathe needs at least 2 profile points")
    if s.get("smooth", True) and len(profile) >= 3:
        profile = [(max(r, 0.0), h) for r, h in catmull_rom(profile, closed=False, samples_per_seg=5)]
    segs = int(s.get("segments", 64))
    ax, u, v = axis_frame(s.get("axis", "y"))
    cx, cy, cz = map(float, s.get("center", (0, 0, 0)))
    rings = []
    for r, h in profile:
        ring = []
        for k in range(segs):
            t = 2 * math.pi * k / segs
            cu_, sv_ = math.cos(t) * r, math.sin(t) * r
            p = (
                cx + ax[0] * h + u[0] * cu_ + v[0] * sv_,
                cy + ax[1] * h + u[1] * cu_ + v[1] * sv_,
                cz + ax[2] * h + u[2] * cu_ + v[2] * sv_,
            )
            ring.append(P(p))
        rings.append(ring)
    cap_start = profile[0][0] > 1e-4
    cap_end = profile[-1][0] > 1e-4
    wall = float(s.get("wall", 0) or 0)
    ob = rings_to_mesh("lathe", rings, cap_start=cap_start and wall <= 0, cap_end=cap_end and wall <= 0)
    if wall > 0:
        mod = ob.modifiers.new("solidify", "SOLIDIFY")
        mod.thickness = wall
        mod.offset = -1.0
        mod.use_even_offset = True
    return [ob]


def section_ring(shape, a, b, segs):
    """2D ring of (du, dv) for a section of half-sizes a, b."""
    out = []
    for k in range(segs):
        t = 2 * math.pi * k / segs
        c, s_ = math.cos(t), math.sin(t)
        if shape == "rect":
            # superellipse with high exponent -> rounded rectangle
            e = 0.12
        elif shape == "round":
            e = 0.45
        else:
            e = 1.0
        x = math.copysign(abs(c) ** e, c) * a
        y = math.copysign(abs(s_) ** e, s_) * b
        out.append((x, y))
    return out


OTHER_AXES = {"x": ("y", "z"), "y": ("x", "z"), "z": ("x", "y")}


def build_loft(s):
    """Sections along an axis. Each section: at, size [a, b], center [c1, c2], where
    (a, b) and (c1, c2) are measured on the two remaining axes in xyz order:
    axis x -> (y, z); axis y -> (x, z); axis z -> (x, y)."""
    sections = s["sections"]
    if len(sections) < 2:
        raise ValueError("loft needs at least 2 sections")
    axis = str(s.get("axis", "x")).lower()
    if axis not in OTHER_AXES:
        axis = "x"
    ax = AXIS_VEC[axis]
    e1 = AXIS_VEC[OTHER_AXES[axis][0]]
    e2 = AXIS_VEC[OTHER_AXES[axis][1]]
    segs = int(s.get("segments", 36))
    secs = []
    for sec in sections:
        size = sec.get("size", [0.1, 0.1])
        center = sec.get("center", [0, 0])
        secs.append(
            (
                float(sec["at"]),
                max(float(size[0]), 0.0),
                max(float(size[1]), 0.0),
                float(center[0]),
                float(center[1]),
            )
        )
    secs.sort(key=lambda t: t[0])
    shape = s.get("shape", "ellipse")
    if s.get("smooth", True) and len(secs) >= 3:
        secs = [(p[0], max(p[1], 0), max(p[2], 0), p[3], p[4]) for p in catmull_rom(secs, closed=False, samples_per_seg=5)]
    rings = []
    for at, a, b, c1, c2 in secs:
        ring = []
        for d1, d2 in section_ring(shape, a / 2.0, b / 2.0, segs):
            p = [ax[i] * at + e1[i] * (c1 + d1) + e2[i] * (c2 + d2) for i in range(3)]
            ring.append(P(p))
        rings.append(ring)
    return [rings_to_mesh("loft", rings, cap_start=True, cap_end=True)]


def build_tube(s):
    pts = [tuple(map(float, p)) for p in s["points"]]
    closed = bool(s.get("closed", False))
    pts = dedupe(pts, closed=closed)
    if len(pts) < 2:
        raise ValueError("tube needs at least 2 points")
    radius = max(float(s.get("radius", 0.05)), 0.002)
    r_end = s.get("radiusEnd")
    r_end = radius if r_end is None else max(float(r_end), 0.0)
    if s.get("smooth", True) and len(pts) >= 3:
        pts = dedupe(catmull_rom(pts, closed=closed, samples_per_seg=8), closed=closed)
    # cumulative length for taper
    lengths = [0.0]
    for i in range(1, len(pts)):
        lengths.append(lengths[-1] + (Vector(pts[i]) - Vector(pts[i - 1])).length)
    total = max(lengths[-1], 1e-6)
    cu = bpy.data.curves.new("tube", "CURVE")
    cu.dimensions = "3D"
    cu.bevel_mode = "ROUND"
    cu.bevel_depth = radius
    cu.bevel_resolution = 5
    cu.use_fill_caps = True
    cu.twist_mode = "MINIMUM"
    cu.resolution_u = 1
    sp = cu.splines.new("POLY")
    sp.points.add(len(pts) - 1)
    for i, p in enumerate(pts):
        b = P(p)
        sp.points[i].co = (b.x, b.y, b.z, 1.0)
        t = lengths[i] / total
        sp.points[i].radius = max((radius + (r_end - radius) * t) / radius, 0.001)
    sp.use_cyclic_u = closed
    obs = [link(bpy.data.objects.new("tube", cu))]
    if s.get("caps") == "round" and not closed:
        for p, r in ((pts[0], radius), (pts[-1], r_end)):
            if r > 0.002:
                obs.extend(build_ellipsoid({"center": p, "radii": [r, r, r]}))
    return obs


def build_torus(s):
    radius = max(float(s.get("radius", 0.3)), 0.005)
    thick = max(float(s.get("thickness", 0.05)), 0.002)
    arc = float(s.get("arc", 360))
    arc = max(min(arc, 360.0), 5.0)
    start = math.radians(float(s.get("startAngle", 0)))
    ax, u, v = axis_frame(s.get("axis", "z"))
    cx, cy, cz = map(float, s.get("center", (0, 0, 0)))
    full = arc >= 359.9
    n = 64 if full else max(int(64 * arc / 360.0), 8)
    pts = []
    for k in range(n + (0 if full else 1)):
        t = start + math.radians(arc) * k / n
        pts.append(
            (
                cx + (u[0] * math.cos(t) + v[0] * math.sin(t)) * radius,
                cy + (u[1] * math.cos(t) + v[1] * math.sin(t)) * radius,
                cz + (u[2] * math.cos(t) + v[2] * math.sin(t)) * radius,
            )
        )
    return build_tube({"points": pts, "radius": thick, "closed": full, "smooth": False, "caps": s.get("caps", "round")})


def _dist_to_polygon(x, y, poly):
    best = 1e9
    n = len(poly)
    for i in range(n):
        ax, ay = poly[i]
        bx, by = poly[(i + 1) % n]
        dx, dy = bx - ax, by - ay
        l2 = dx * dx + dy * dy or 1e-12
        t = max(0.0, min(1.0, ((x - ax) * dx + (y - ay) * dy) / l2))
        qx, qy = ax + t * dx - x, ay + t * dy - y
        d = qx * qx + qy * qy
        if d < best:
            best = d
    return math.sqrt(best)


def _point_in_polygon(x, y, poly):
    inside = False
    j = len(poly) - 1
    for i in range(len(poly)):
        xi, yi = poly[i]
        xj, yj = poly[j]
        if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / ((yj - yi) or 1e-12) + xi:
            inside = not inside
        j = i
    return inside


def build_inflate(s):
    """Inflates a closed outline into a pillowy solid (like blowing up a drawing).
    The outline is triangulated with interior samples, then every vertex is lifted
    on a rounded profile of its distance to the outline; front and back share the rim."""
    from mathutils.geometry import delaunay_2d_cdt

    pts = [tuple(map(float, p)) for p in s["points"]]
    pts = dedupe(pts, closed=True)
    if len(pts) < 3:
        raise ValueError("inflate needs at least 3 points")
    if s.get("smooth", True) and len(pts) < 200:
        pts = dedupe(catmull_rom(pts, closed=True, samples_per_seg=4), closed=True)
    if polygon_area(pts) < 0:
        pts.reverse()
    # even spacing along the rim
    rim = []
    per = sum(math.dist(pts[i], pts[(i + 1) % len(pts)]) for i in range(len(pts)))
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    w, h = max(xs) - min(xs), max(ys) - min(ys)
    step = max(min(w, h) / 14.0, per / 220.0, 1e-3)
    for i in range(len(pts)):
        a, b = pts[i], pts[(i + 1) % len(pts)]
        seg = math.dist(a, b)
        k = max(int(seg / step), 1)
        for j in range(k):
            t = j / k
            rim.append((a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t))
    # interior samples on a jittered hex grid
    interior = []
    row = 0
    y = min(ys) + step * 0.5
    while y < max(ys):
        x = min(xs) + (step * 0.5 if row % 2 else 0.0)
        while x < max(xs):
            if _point_in_polygon(x, y, pts) and _dist_to_polygon(x, y, pts) > step * 0.45:
                interior.append((x, y))
            x += step
        y += step * 0.866
        row += 1
    verts = rim + interior
    n_rim = len(rim)
    edges = [(i, (i + 1) % n_rim) for i in range(n_rim)]
    face = [list(range(n_rim))]
    out = delaunay_2d_cdt([Vector((x, y)) for x, y in verts], edges, face, 1, 1e-6, False)
    out_verts, _out_edges, out_faces = out[0], out[1], out[2]
    depth = max(float(s.get("depth", 0.2)), 0.004)
    half = depth / 2.0
    dists = [_dist_to_polygon(v.x, v.y, pts) for v in out_verts]
    dmax = max(max(dists), 1e-6)
    lift = []
    for d in dists:
        t = min(d / dmax, 1.0)
        lift.append(half * math.sqrt(max(1.0 - (1.0 - t) ** 2, 0.0)))
    bm = bmesh.new()
    u, v_, n = PLANE_AXES.get(s.get("plane", "XY"), PLANE_AXES["XY"])
    off = float(s.get("offset", 0.0))
    origin = [abs(n[0]) * off, abs(n[1]) * off, abs(n[2]) * off]

    def to3(x, y, z):
        return P([origin[k] + u[k] * x + v_[k] * y + n[k] * z for k in range(3)])

    front = []
    back = []
    for i, vv in enumerate(out_verts):
        if lift[i] < 1e-7:
            shared = bm.verts.new(to3(vv.x, vv.y, 0.0))
            front.append(shared)
            back.append(shared)
        else:
            front.append(bm.verts.new(to3(vv.x, vv.y, lift[i])))
            back.append(bm.verts.new(to3(vv.x, vv.y, -lift[i])))
    for f in out_faces:
        if len(f) < 3:
            continue
        try:
            bm.faces.new([front[i] for i in f]).smooth = True
        except ValueError:
            pass
        try:
            bm.faces.new([back[i] for i in reversed(f)]).smooth = True
        except ValueError:
            pass
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=1e-7)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    me = bpy.data.meshes.new("inflate")
    bm.to_mesh(me)
    bm.free()
    return [link(bpy.data.objects.new("inflate", me))]


BUILDERS = {
    "box": build_box,
    "ellipsoid": build_ellipsoid,
    "cylinder": build_cylinder,
    "extrude": build_extrude,
    "lathe": build_lathe,
    "loft": build_loft,
    "tube": build_tube,
    "torus": build_torus,
    "inflate": build_inflate,
}


def shapes_to_bmesh(shapes):
    """Build shapes, evaluate them and merge into one bmesh (blender frame, world space)."""
    bm = bmesh.new()
    errors = []
    for i, s in enumerate(shapes):
        builder = BUILDERS.get(s.get("type"))
        if builder is None:
            errors.append("shape %d: unknown type %r" % (i, s.get("type")))
            continue
        try:
            obs = builder(s)
        except Exception as exc:  # keep building the other shapes
            errors.append("shape %d (%s): %s" % (i, s.get("type"), exc))
            continue
        for ob in obs:
            me = mesh_from_object(ob)
            bm.from_mesh(me)
            bpy.data.meshes.remove(me)
            remove_object(ob)
    return bm, errors


# ---------------------------------------------------------------- materials

FINISHES = {
    # finish: (metallic, roughness, extras)
    "matte": (0.0, 0.85, {}),
    "satin": (0.0, 0.5, {}),
    "glossy": (0.0, 0.22, {"coat": 0.6}),
    "ceramic": (0.0, 0.12, {"coat": 0.8}),
    "metal": (1.0, 0.32, {}),
    "chrome": (1.0, 0.06, {}),
    "glass": (0.0, 0.04, {"transmission": 1.0}),
    "wood": (0.0, 0.62, {}),
    "rubber": (0.0, 0.92, {}),
    "fabric": (0.0, 0.95, {"sheen": 0.6}),
    "glow": (0.0, 0.4, {"emission": 2.5}),
}


def hex_to_linear(hexstr):
    h = (hexstr or "#cccccc").lstrip("#")
    if len(h) == 3:
        h = "".join(c * 2 for c in h)
    try:
        r, g, b = (int(h[i : i + 2], 16) / 255.0 for i in (0, 2, 4))
    except ValueError:
        r, g, b = 0.8, 0.8, 0.8

    def lin(c):
        return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4

    return (lin(r), lin(g), lin(b), 1.0)


# "make it real" materials: (metallic, roughness, extras), used for exports of the Real look
REAL_MATERIALS = {
    "bark": (0.0, 0.9, {}),
    "leaves": (0.0, 0.7, {"sheen": 0.3}),
    "grass": (0.0, 0.75, {}),
    "wood": (0.0, 0.55, {}),
    "stone": (0.0, 0.85, {}),
    "painted_metal": (0.4, 0.35, {"coat": 0.4}),
    "brushed_metal": (1.0, 0.38, {}),
    "chrome": (1.0, 0.05, {}),
    "glass": (0.0, 0.03, {"transmission": 1.0}),
    "rubber": (0.0, 0.9, {}),
    "plastic": (0.0, 0.4, {}),
    "ceramic": (0.0, 0.12, {"coat": 0.8}),
    "fabric": (0.0, 0.95, {"sheen": 0.7}),
    "skin": (0.0, 0.55, {}),
    "fur": (0.0, 0.95, {"sheen": 0.8}),
    "water": (0.0, 0.05, {"transmission": 0.8}),
    "emissive": (0.0, 0.4, {"emission": 3.0}),
}


def make_material(name, spec):
    finish = (spec or {}).get("finish", "satin")
    color = hex_to_linear((spec or {}).get("color", "#cccccc"))
    metallic, rough, extra = FINISHES.get(finish, FINISHES["satin"])
    real = (spec or {}).get("real")
    if real in REAL_MATERIALS:
        metallic, rough, extra = REAL_MATERIALS[real]
    ma = bpy.data.materials.new(name)
    ma.use_nodes = True
    bsdf = ma.node_tree.nodes.get("Principled BSDF")
    bsdf.inputs["Base Color"].default_value = color
    bsdf.inputs["Metallic"].default_value = metallic
    bsdf.inputs["Roughness"].default_value = rough
    if "coat" in extra and "Coat Weight" in bsdf.inputs:
        bsdf.inputs["Coat Weight"].default_value = extra["coat"]
    if "transmission" in extra and "Transmission Weight" in bsdf.inputs:
        bsdf.inputs["Transmission Weight"].default_value = extra["transmission"]
    if "sheen" in extra and "Sheen Weight" in bsdf.inputs:
        bsdf.inputs["Sheen Weight"].default_value = extra["sheen"]
    if "emission" in extra and "Emission Color" in bsdf.inputs:
        bsdf.inputs["Emission Color"].default_value = color
        bsdf.inputs["Emission Strength"].default_value = extra["emission"]
    ma.diffuse_color = color  # workbench preview color
    ma.metallic = metallic
    ma.roughness = rough
    return ma


# ---------------------------------------------------------------- part assembly

def apply_array(bm, arr):
    if not arr:
        return
    count = int(arr.get("count", 1))
    if count <= 1:
        return
    base = list(bm.verts) + []
    geom = list(bm.verts) + list(bm.edges) + list(bm.faces)
    mode = arr.get("mode", "linear")
    for k in range(1, count):
        dup = bmesh.ops.duplicate(bm, geom=geom)
        verts = [e for e in dup["geom"] if isinstance(e, bmesh.types.BMVert)]
        if mode == "radial":
            ax_name = arr.get("axis", "y")
            ax = PV(AXIS_VEC.get(ax_name, (0, 1, 0)))
            total = float(arr.get("angle", 360.0))
            step = total / count if abs(total) >= 359.9 else (total / max(count - 1, 1))
            angle = math.radians(step * k)
            center = P(arr.get("center", (0, 0, 0)))
            m = Matrix.Translation(center) @ Matrix.Rotation(angle, 4, ax) @ Matrix.Translation(-center)
            bmesh.ops.transform(bm, matrix=m, verts=verts)
        else:
            step = arr.get("step", (0.2, 0, 0))
            bmesh.ops.translate(bm, vec=P([step[0] * k, step[1] * k, step[2] * k]), verts=verts)


def mark_sharp(bm, angle_deg):
    limit = math.radians(angle_deg)
    for e in bm.edges:
        if len(e.link_faces) == 2:
            a = e.link_faces[0].normal.angle(e.link_faces[1].normal, 0.0)
            e.smooth = a < limit
        else:
            e.smooth = True
    for f in bm.faces:
        f.smooth = True


def plan_rotation_matrix(rot_deg):
    rx, ry, rz = (math.radians(float(a)) for a in (rot_deg or (0, 0, 0)))
    r_plan = Euler((rx, ry, rz), "XYZ").to_matrix()
    return C @ r_plan @ C_INV


# ---------------------------------------------------------------- stick to the parent

STICK_MAX_GROUPS = 120


def part_matrix(tf, bm):
    """World matrix (Blender frame) of a part: p' = pivot + move + R*S*(p - pivot).
    A part without a pivot pivots on the centre of its geometry, as in build_part."""
    pivot = tf.get("pivot")
    if pivot is None:
        lo, hi, _ = bm_size(bm)
        pivot_b = (lo + hi) / 2
    else:
        pivot_b = P(pivot)
    sx, sy, sz = (float(a) for a in (tf.get("scale") or (1, 1, 1)))
    if min(abs(sx), abs(sy), abs(sz)) < 1e-4:
        raise ValueError("degenerate scale")
    rot = plan_rotation_matrix(tf.get("rotate"))
    scale_b = Matrix.Diagonal(Vector((sx, sz, sy, 1.0)))
    move_b = P(tf.get("move") or (0, 0, 0))
    m = Matrix.Translation(pivot_b + move_b) @ rot.to_4x4() @ scale_b @ Matrix.Translation(-pivot_b)
    return m, pivot_b


def vert_groups(bm):
    """Connected pieces of the mesh, then pieces whose boxes touch merged into one group
    (a bow made of three shapes moves as one; separate confetti dots each move alone)."""
    bm.verts.ensure_lookup_table()
    seen = set()
    islands = []
    for v in bm.verts:
        if v.index in seen:
            continue
        stack = [v]
        seen.add(v.index)
        isl = []
        while stack:
            cur = stack.pop()
            isl.append(cur)
            for e in cur.link_edges:
                o = e.other_vert(cur)
                if o.index not in seen:
                    seen.add(o.index)
                    stack.append(o)
        islands.append(isl)
    boxes = []
    for isl in islands:
        lo = Vector((min(v.co.x for v in isl), min(v.co.y for v in isl), min(v.co.z for v in isl)))
        hi = Vector((max(v.co.x for v in isl), max(v.co.y for v in isl), max(v.co.z for v in isl)))
        boxes.append((lo, hi))
    parent = list(range(len(islands)))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    for i in range(len(islands)):
        for j in range(i + 1, len(islands)):
            (a0, a1), (b0, b1) = boxes[i], boxes[j]
            if all(min(a1[k], b1[k]) - max(a0[k], b0[k]) > 1e-5 for k in range(3)):
                parent[find(i)] = find(j)
    groups = {}
    for i, isl in enumerate(islands):
        groups.setdefault(find(i), []).extend(isl)
    return list(groups.values())


def face_samples(tree, pc, half, reach, a, s, direction, n=24):
    """Where a grid of parallel rays meets the parent from one side: the visible face."""
    others = [k for k in range(3) if k != a]
    hits = []
    for i in range(n):
        for j in range(n):
            o = pc.copy()
            o[others[0]] = pc[others[0]] + half[others[0]] * (2 * (i + 0.5) / n - 1)
            o[others[1]] = pc[others[1]] + half[others[1]] * (2 * (j + 0.5) / n - 1)
            o[a] = pc[a] + s * (half[a] + reach)
            loc, nor, _i, _d = tree.ray_cast(o, direction, reach * 3)
            if loc is not None:
                nor = nor.normalized()
                hits.append((loc, -nor if nor.dot(direction) > 0 else nor))
    return hits


def stick_to_parent(bm, part, stats):
    """Moves each piece of a decoration part (confetti, spots, a highlight, buttons) onto
    its parent's real surface and turns flat pieces to lie along it. Works in world space
    with both parts' transforms, so the pieces land where the parent actually is."""
    from mathutils.bvhtree import BVHTree

    st = part["stick"]
    pbm, perrors = shapes_to_bmesh(st.get("shapes") or [])
    if perrors:
        stats["errors"].extend("stick parent: %s" % e for e in perrors)
    apply_array(pbm, st.get("array"))
    if len(pbm.faces) == 0:
        pbm.free()
        raise ValueError("parent has no surface")
    m_par, _ = part_matrix(st, pbm)
    bmesh.ops.transform(pbm, matrix=m_par, verts=pbm.verts)
    if st.get("mirror") in ("x", "z"):
        geom = list(pbm.verts) + list(pbm.edges) + list(pbm.faces)
        dup = bmesh.ops.duplicate(pbm, geom=geom)
        verts = [e for e in dup["geom"] if isinstance(e, bmesh.types.BMVert)]
        flip = Matrix.Diagonal(Vector((-1.0, 1.0, 1.0, 1.0))) if st["mirror"] == "x" else Matrix.Diagonal(Vector((1.0, -1.0, 1.0, 1.0)))
        bmesh.ops.transform(pbm, matrix=flip, verts=verts)
    pbm.normal_update()
    tree = BVHTree.FromBMesh(pbm)
    plo, phi, _ = bm_size(pbm)
    pc = (plo + phi) / 2
    half = (phi - plo) / 2
    reach = (phi - plo).length + 1.0
    pbm.free()

    m_child, pivot_b = part_matrix(part, bm)
    if part.get("pivot") is None:
        # keep the pivot build_part would have used before the pieces moved
        part["pivot"] = [pivot_b.x, pivot_b.z, -pivot_b.y]
    bmesh.ops.transform(bm, matrix=m_child, verts=bm.verts)
    groups = vert_groups(bm)
    info = {"pieces": len(groups), "ray": 0, "pulled": 0, "nearest": 0, "maxMove": 0.0}
    faces = {}
    if len(groups) > STICK_MAX_GROUPS:
        info["skipped"] = True
        groups = []
    for g in groups:
        lo = Vector((min(v.co.x for v in g), min(v.co.y for v in g), min(v.co.z for v in g)))
        hi = Vector((max(v.co.x for v in g), max(v.co.y for v in g), max(v.co.z for v in g)))
        c = (lo + hi) / 2
        ext = hi - lo
        order = sorted(range(3), key=lambda k: ext[k])
        thin = None
        if ext[order[0]] < 0.6 * ext[order[1]]:
            thin = Vector((0.0, 0.0, 0.0))
            thin[order[0]] = 1.0
        # cast toward the parent along the axis where the piece sticks out most
        d = [(c[k] - pc[k]) / max(half[k], 1e-4) for k in range(3)]
        a = max(range(3), key=lambda k: abs(d[k]))
        s = 1.0 if d[a] >= 0 else -1.0
        direction = Vector((0.0, 0.0, 0.0))
        direction[a] = -s
        hit = None
        o = c.copy()
        o[a] = pc[a] + s * (half[a] + reach)
        loc, nor, _i, _dist = tree.ray_cast(o, direction, reach * 3)
        if loc is not None:
            nor = nor.normalized()
            # the face the ray met faces back toward where the ray came from
            hit = (loc, -nor if nor.dot(direction) > 0 else nor)
            info["ray"] += 1
        else:
            # off the parent's outline (or in a notch): the closest point of that same face
            face = faces.get((a, s))
            if face is None:
                face = faces[(a, s)] = face_samples(tree, pc, half, reach, a, s, direction)
            others = [k for k in range(3) if k != a]
            best = min(face, key=lambda h: sum((h[0][k] - c[k]) ** 2 for k in others), default=None)
            if best is not None:
                hit = best
                info["pulled"] += 1
        if hit is None:
            loc, nor, _i, _dist = tree.find_nearest(c)
            if loc is None:
                continue
            nor = nor.normalized()
            hit = (loc, -nor if nor.dot(loc - pc) < 0 else nor)
            info["nearest"] += 1
        loc, n = hit
        rot = Matrix.Identity(4)
        if thin is not None:
            if thin.dot(n) < 0:
                thin = -thin
            rot = thin.rotation_difference(n).to_matrix().to_4x4()
        spin = Matrix.Translation(c) @ rot @ Matrix.Translation(-c)
        moved = [spin @ v.co for v in g]
        proj = [p.dot(n) for p in moved]
        h = (max(proj) - min(proj)) / 2
        target = loc + n * h * (0.2 if thin is not None else 0.3)
        m = Matrix.Translation(target - c) @ spin
        for v in g:
            v.co = m @ v.co
        info["maxMove"] = max(info["maxMove"], (target - c).length)
    bmesh.ops.transform(bm, matrix=m_child.inverted(), verts=bm.verts)
    bm.normal_update()
    info["maxMove"] = round(info["maxMove"], 4)
    stats["stick"] = info


# ---------------------------------------------------------------- make it real

def bm_size(bm):
    xs = [v.co for v in bm.verts]
    lo = Vector((min(c.x for c in xs), min(c.y for c in xs), min(c.z for c in xs)))
    hi = Vector((max(c.x for c in xs), max(c.y for c in xs), max(c.z for c in xs)))
    return lo, hi, max((hi - lo).length, 1e-4)


def foliage_bmesh(bm, seed):
    """A lush cluster: the drawn shape becomes a core covered in overlapping leaf puffs,
    each slightly tinted so the canopy reads as many leaves, not one blob."""
    import random

    rnd = random.Random(seed)
    lo, hi, size = bm_size(bm)
    centre = (lo + hi) / 2
    faces = [f for f in bm.faces if f.calc_area() > 0]
    total = sum(f.calc_area() for f in faces) or 1.0
    r = max(size * 0.085, 0.008)
    count = int(min(max(total / (r * r * 1.4), 40), 170))
    out = bmesh.new()
    col = out.loops.layers.color.new("Col")
    # core: the drawn shape, a little smaller, so the puffs never leave holes
    core = bm.copy()
    bmesh.ops.scale(core, vec=Vector((0.9, 0.9, 0.9)), space=Matrix.Translation(-centre), verts=core.verts)
    me_tmp = bpy.data.meshes.new("core_tmp")
    core.to_mesh(me_tmp)
    core.free()
    out.from_mesh(me_tmp)
    bpy.data.meshes.remove(me_tmp)
    for f in out.faces:
        for lp in f.loops:
            lp[col] = (0.78, 0.82, 0.78, 1.0)
    # area-weighted samples on the surface, pushed a little inward
    cum = []
    acc = 0.0
    for f in faces:
        acc += f.calc_area()
        cum.append(acc)
    import bisect

    for _ in range(count):
        f = faces[min(bisect.bisect_left(cum, rnd.random() * total), len(faces) - 1)]
        vs = [v.co for v in f.verts]
        a, b = rnd.random(), rnd.random()
        if a + b > 1:
            a, b = 1 - a, 1 - b
        p = vs[0] + (vs[1] - vs[0]) * a + (vs[-1] - vs[0]) * b
        n = f.normal if f.normal.length > 0 else (p - centre).normalized()
        rad = r * rnd.uniform(0.65, 1.3)
        c = p - n * rad * 0.25 + Vector((rnd.uniform(-1, 1), rnd.uniform(-1, 1), rnd.uniform(-1, 1))) * r * 0.25
        res = bmesh.ops.create_icosphere(out, subdivisions=2, radius=rad, matrix=Matrix.Translation(c))
        tint = rnd.uniform(0.82, 1.15)
        warm = rnd.uniform(-0.06, 0.06)
        colour = (min(tint + warm, 1.3) * 0.85, min(tint, 1.3) * 0.9, min(tint - warm, 1.3) * 0.8, 1.0)
        seen = set()
        for v in res["verts"]:
            for face in v.link_faces:
                if face.index in seen and face.index != -1:
                    continue
                seen.add(face.index)
                for lp in face.loops:
                    lp[col] = colour
    bm.free()
    for f in out.faces:
        f.smooth = True
    return out


def box_uv(bm, size):
    """Box-projected UVs so the browser's material textures have somewhere to go."""
    uv = bm.loops.layers.uv.verify()
    k = 2.0 / max(size, 1e-4)
    for f in bm.faces:
        n = f.normal
        ax = max(range(3), key=lambda i: abs(n[i]))
        for lp in f.loops:
            co = lp.vert.co
            if ax == 0:
                lp[uv].uv = (co.y * k, co.z * k)
            elif ax == 1:
                lp[uv].uv = (co.x * k, co.z * k)
            else:
                lp[uv].uv = (co.x * k, co.y * k)


def add_style_modifiers(ob, surface, size, seed, levels=2, bevel_k=0.018):
    if surface == "bevel":
        mod = ob.modifiers.new("bevel", "BEVEL")
        mod.width = min(max(size * bevel_k, 0.002), 0.03)
        mod.segments = 3
        mod.limit_method = "ANGLE"
        mod.angle_limit = math.radians(35)
    elif surface == "organic":
        if not any(m.type == "SUBSURF" for m in ob.modifiers):
            sub = ob.modifiers.new("subsurf", "SUBSURF")
            sub.levels = 2
            sub.render_levels = 2
        tex = bpy.data.textures.new("bark_%d" % seed, "CLOUDS")
        tex.noise_scale = max(size * 0.08, 0.005)
        tex.noise_depth = 3
        disp = ob.modifiers.new("displace", "DISPLACE")
        disp.texture = tex
        disp.texture_coords = "LOCAL"
        disp.strength = size * 0.035
        disp.mid_level = 0.5
    elif surface == "foliage":
        tex = bpy.data.textures.new("leaf_%d" % seed, "CLOUDS")
        tex.noise_scale = max(size * 0.05, 0.004)
        disp = ob.modifiers.new("displace", "DISPLACE")
        disp.texture = tex
        disp.texture_coords = "LOCAL"
        disp.strength = size * 0.02
        disp.mid_level = 0.5
    elif surface == "smooth":
        if not any(m.type == "SUBSURF" for m in ob.modifiers):
            sub = ob.modifiers.new("subsurf", "SUBSURF")
            sub.levels = levels
            sub.render_levels = levels
            sub.quality = 2
    elif surface == "facets":
        faces = len(ob.data.polygons)
        dec = ob.modifiers.new("decimate", "DECIMATE")
        dec.decimate_type = "COLLAPSE"
        dec.ratio = min(max(260.0 / max(faces, 1), 0.04), 1.0)


# inflated parts at least this big (drawing units) and with fewer faces than this get one
# subdivision level in the plain build: it rounds their rim; on small ones it only costs bytes
DEFAULT_SUBDIV_SIZE = 0.8
DEFAULT_SUBDIV_FACES = 6000


def build_part(part, collection_root=None):
    """Create the node hierarchy for one part. Returns (root_empty, stats)."""
    pid = part["id"]
    t0 = time.perf_counter()
    root = bpy.data.objects.new(pid, None)
    root.empty_display_size = 0.1
    root["sk_part"] = pid
    link(root)
    stats = {"id": pid, "verts": 0, "faces": 0, "errors": []}
    if part.get("visible", True) is False:
        stats["hidden"] = True
        return root, stats

    bm, errors = shapes_to_bmesh(part.get("shapes", []))
    stats["errors"].extend(errors)

    # boolean cuts
    cuts = part.get("cut") or []
    if cuts and len(bm.verts) > 0:
        cut_bm, cut_errors = shapes_to_bmesh(cuts)
        stats["errors"].extend(cut_errors)
        if len(cut_bm.verts) > 0:
            me_a = bpy.data.meshes.new("cut_a")
            bm.to_mesh(me_a)
            ob_a = link(bpy.data.objects.new("cut_a", me_a))
            me_b = bpy.data.meshes.new("cut_b")
            cut_bm.to_mesh(me_b)
            ob_b = link(bpy.data.objects.new("cut_b", me_b))
            mod = ob_a.modifiers.new("bool", "BOOLEAN")
            mod.operation = "DIFFERENCE"
            mod.solver = "EXACT"
            mod.object = ob_b
            try:
                me_res = mesh_from_object(ob_a)
                if len(me_res.vertices) > 0:
                    bm.free()
                    bm = bmesh.new()
                    bm.from_mesh(me_res)
                bpy.data.meshes.remove(me_res)
            except Exception as exc:
                stats["errors"].append("cut failed: %s" % exc)
            remove_object(ob_a)
            remove_object(ob_b)
        cut_bm.free()

    apply_array(bm, part.get("array"))

    if part.get("stick") and len(bm.verts) > 0:
        try:
            stick_to_parent(bm, part, stats)
        except Exception as exc:  # a failed stick keeps the model's placement
            stats["errors"].append("stick failed: %s" % exc)

    if len(bm.verts) == 0:
        bm.free()
        stats["errors"].append("part produced no geometry")
        return root, stats

    style = part.get("style") or None
    surface = style.get("surface") if isinstance(style, dict) else None
    seed = int(style.get("seed", 1)) if isinstance(style, dict) else 1
    if surface == "foliage":
        bm = foliage_bmesh(bm, seed)
        stats["foliage"] = True
    _lo, _hi, style_size = bm_size(bm)

    smooth_level = int(part.get("smooth", 0) or 0)
    if surface == "facets":
        smooth_level = 0
    organic = all(sh.get("type") in ("inflate", "ellipsoid", "lathe", "loft", "tube", "torus") for sh in part.get("shapes", []))
    # the plain build (and "as drawn" in a look) gets a clean finish: hard parts a small bevel
    # that catches the light on their edges; inflated parts (triangulated) one level of
    # subdivision so they read smooth instead of faceted. Lathes, lofts, spheres and tubes
    # are built with enough segments already.
    finish = None
    if surface in (None, "as_drawn"):
        if not organic:
            finish = "bevel"
        elif (
            smooth_level == 0
            and style_size >= DEFAULT_SUBDIV_SIZE
            and len(bm.faces) < DEFAULT_SUBDIV_FACES
            and all(sh.get("type") == "inflate" for sh in part.get("shapes", []))
        ):
            finish = "smooth"
    sharp = float(part.get("sharpAngle", 80.0 if organic else 38.0))
    mark_sharp(bm, 180.0 if smooth_level > 0 or finish == "smooth" else sharp)
    if surface == "facets":
        for f in bm.faces:
            f.smooth = False
    elif surface == "foliage":
        for f in bm.faces:
            f.smooth = True

    # origin at pivot
    pivot_plan = part.get("pivot")
    if pivot_plan is None:
        pivot_plan = [0, 0, 0]
        # default pivot: bbox center (plan frame)
        xs = [v.co for v in bm.verts]
        lo = Vector((min(c.x for c in xs), min(c.y for c in xs), min(c.z for c in xs)))
        hi = Vector((max(c.x for c in xs), max(c.y for c in xs), max(c.z for c in xs)))
        pivot_b = (lo + hi) / 2
    else:
        pivot_b = P(pivot_plan)
    bmesh.ops.translate(bm, vec=-pivot_b, verts=bm.verts)
    if surface:
        box_uv(bm, style_size)

    me = bpy.data.meshes.new(pid + "__mesh")
    bm.to_mesh(me)
    bm.free()
    if len(me.color_attributes):
        me.color_attributes.active_color_index = 0
        me.color_attributes.render_color_index = 0
    me.materials.append(make_material(pid + "__mat", part.get("material")))

    ob = link(bpy.data.objects.new(pid + "__T", me))
    if smooth_level > 0:
        mod = ob.modifiers.new("subsurf", "SUBSURF")
        mod.levels = min(smooth_level, 3)
        mod.render_levels = min(smooth_level, 3)
        mod.quality = 2
    if surface:
        add_style_modifiers(ob, surface, style_size, seed)
    if finish:
        add_style_modifiers(ob, finish, style_size, seed, levels=1, bevel_k=0.012)
    rot = plan_rotation_matrix(part.get("rotate"))
    sx, sy, sz = (float(a) for a in (part.get("scale") or (1, 1, 1)))
    scale_b = Matrix.Diagonal(Vector((sx, sz, sy, 1.0)))
    move_b = P(part.get("move") or (0, 0, 0))
    local = Matrix.Translation(pivot_b + move_b) @ rot.to_4x4() @ scale_b
    ob.parent = root
    ob.matrix_parent_inverse = Matrix.Identity(4)
    ob.matrix_basis = local

    mirror = part.get("mirror")
    if mirror in ("x", "z"):
        mir = link(bpy.data.objects.new(pid + "__M", None))
        mir.parent = root
        mir.matrix_parent_inverse = Matrix.Identity(4)
        mir.scale = (-1.0, 1.0, 1.0) if mirror == "x" else (1.0, -1.0, 1.0)
        twin = link(bpy.data.objects.new(pid + "__T2", me))
        twin.parent = mir
        twin.matrix_parent_inverse = Matrix.Identity(4)
        twin.matrix_basis = local
        if smooth_level > 0:
            mod2 = twin.modifiers.new("subsurf", "SUBSURF")
            mod2.levels = min(smooth_level, 3)
            mod2.render_levels = min(smooth_level, 3)
            mod2.quality = 2
        if surface:
            add_style_modifiers(twin, surface, style_size, seed)
        if finish:
            add_style_modifiers(twin, finish, style_size, seed, levels=1, bevel_k=0.012)

    stats["verts"] = len(me.vertices)
    stats["faces"] = len(me.polygons)
    stats["ms"] = round((time.perf_counter() - t0) * 1000, 1)
    return root, stats


def select_hierarchy(roots):
    for ob in bpy.context.scene.objects:
        ob.select_set(False)
    for r in roots:
        stack = [r]
        while stack:
            o = stack.pop()
            o.select_set(True)
            stack.extend(o.children)


def export_glb(path, roots):
    select_hierarchy(roots)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=path,
        export_format="GLB",
        use_selection=True,
        export_apply=True,
        export_yup=True,
        export_extras=True,
        export_materials="EXPORT",
        export_normals=True,
        export_texcoords=True,
        export_tangents=False,
        export_animations=False,
        export_cameras=False,
        export_lights=False,
        export_skins=False,
        export_morph=False,
        export_attributes=False,
        export_vertex_color="ACTIVE",
        export_draco_mesh_compression_enable=False,
    )


# ---------------------------------------------------------------- preview renders

def world_bbox(roots):
    lo = Vector((1e9, 1e9, 1e9))
    hi = Vector((-1e9, -1e9, -1e9))
    deps = bpy.context.evaluated_depsgraph_get()
    found = False
    for r in roots:
        stack = [r]
        while stack:
            o = stack.pop()
            stack.extend(o.children)
            if o.type != "MESH":
                continue
            oe = o.evaluated_get(deps)
            for corner in oe.bound_box:
                w = o.matrix_world @ Vector(corner)
                lo = Vector((min(lo.x, w.x), min(lo.y, w.y), min(lo.z, w.z)))
                hi = Vector((max(hi.x, w.x), max(hi.y, w.y), max(hi.z, w.z)))
                found = True
    if not found:
        return Vector((-1, -1, -1)), Vector((1, 1, 1))
    return lo, hi


def render_views(roots, views, size):
    scene = bpy.context.scene
    scene.render.engine = "BLENDER_WORKBENCH"
    scene.render.resolution_x = size
    scene.render.resolution_y = size
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = False
    scene.render.image_settings.file_format = "PNG"
    shading = scene.display.shading
    shading.light = "STUDIO"
    shading.color_type = "MATERIAL"
    shading.show_object_outline = True
    shading.object_outline_color = (0.1, 0.1, 0.12)
    shading.show_cavity = True
    shading.cavity_type = "WORLD"
    scene.display.render_aa = "8"
    if scene.world is None:
        scene.world = bpy.data.worlds.new("w")
    scene.world.color = (1.0, 1.0, 1.0)
    # hide helper empties
    lo, hi = world_bbox(roots)
    center = (lo + hi) / 2
    extent = max((hi - lo).length, 0.1)
    cam_data = bpy.data.cameras.new("cam")
    cam = link(bpy.data.objects.new("cam", cam_data))
    scene.camera = cam
    out = []
    for view in views:
        name = view["name"]
        path = view["path"]
        if name == "front":
            # plan +Z looking toward -Z  ==  blender -Y looking +Y
            cam_data.type = "ORTHO"
            cam_data.ortho_scale = max(hi.x - lo.x, hi.z - lo.z) * 1.15 + 0.05
            cam.location = center + Vector((0, -extent * 3, 0))
            cam.rotation_euler = Euler((math.radians(90), 0, 0), "XYZ")
        elif name == "top":
            cam_data.type = "ORTHO"
            cam_data.ortho_scale = max(hi.x - lo.x, hi.y - lo.y) * 1.15 + 0.05
            cam.location = center + Vector((0, 0, extent * 3))
            cam.rotation_euler = Euler((0, 0, 0), "XYZ")
        elif name == "side":
            cam_data.type = "ORTHO"
            cam_data.ortho_scale = max(hi.y - lo.y, hi.z - lo.z) * 1.15 + 0.05
            cam.location = center + Vector((extent * 3, 0, 0))
            cam.rotation_euler = Euler((math.radians(90), 0, math.radians(90)), "XYZ")
        else:  # three_quarter
            cam_data.type = "PERSP"
            cam_data.lens = 50
            direction = Vector((0.9, -1.25, 0.75)).normalized()
            cam.location = center + direction * extent * 1.65
            look = (center - cam.location).normalized()
            cam.rotation_euler = look.to_track_quat("-Z", "Y").to_euler()
        scene.render.filepath = path
        os.makedirs(os.path.dirname(path), exist_ok=True)
        bpy.ops.render.render(write_still=True)
        out.append(path)
    remove_object(cam)
    return out


# ---------------------------------------------------------------- commands

def cmd_ping(_msg):
    return {"pong": True, "blender": bpy.app.version_string}


def cmd_build_part(msg):
    clear_scene()
    root, stats = build_part(msg["part"])
    t0 = time.perf_counter()
    export_glb(msg["glb"], [root])
    stats["exportMs"] = round((time.perf_counter() - t0) * 1000, 1)
    return {"stats": stats}


def cmd_build_object(msg):
    clear_scene()
    roots, all_stats = [], []
    for part in msg["parts"]:
        root, stats = build_part(part)
        roots.append(root)
        all_stats.append(stats)
    result = {"stats": all_stats}
    if msg.get("glb"):
        t0 = time.perf_counter()
        export_glb(msg["glb"], roots)
        result["exportMs"] = round((time.perf_counter() - t0) * 1000, 1)
    if msg.get("renders"):
        t0 = time.perf_counter()
        result["renders"] = render_views(roots, msg["renders"], int(msg.get("renderSize", 512)))
        result["renderMs"] = round((time.perf_counter() - t0) * 1000, 1)
    if msg.get("blend"):
        os.makedirs(os.path.dirname(msg["blend"]), exist_ok=True)
        bpy.ops.wm.save_as_mainfile(filepath=msg["blend"], compress=True, copy=True)
    return result


COMMANDS = {
    "ping": cmd_ping,
    "build_part": cmd_build_part,
    "build_object": cmd_build_object,
}


def main():
    respond({"ready": True, "blender": bpy.app.version_string})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except json.JSONDecodeError as exc:
            respond({"id": None, "ok": False, "error": "bad json: %s" % exc})
            continue
        mid = msg.get("id")
        handler = COMMANDS.get(msg.get("cmd"))
        if handler is None:
            respond({"id": mid, "ok": False, "error": "unknown command"})
            continue
        t0 = time.perf_counter()
        try:
            result = handler(msg)
            result.update({"id": mid, "ok": True, "ms": round((time.perf_counter() - t0) * 1000, 1)})
            respond(result)
        except Exception as exc:
            respond({"id": mid, "ok": False, "error": str(exc), "trace": traceback.format_exc()[-2000:]})


main()
