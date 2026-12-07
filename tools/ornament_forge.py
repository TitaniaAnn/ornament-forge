#!/usr/bin/env python3
"""
ornament_forge: line-art PNG or JPEG -> clay ornament cutter + embossing plunger.

    python3 ornament_forge.py drawing.png --shrink 0.12 --fired-width 60

Writes to ./<name>/ :
  <name>_outline.svg   ornament silhouette (fired mm), sticker border added
  <name>_relief.svg    lines that get embossed (fired mm)
  <name>_cutter.stl    print flange-down
  <name>_plunger.stl   print cap-down (relief up)
  <name>_preview.png   rendered fired ornament (bisque + underglaze-wash) and part layout
  <name>_report.txt    sizes, hole position, and every auto-fix that was applied

Input: black lines on white (or transparent). Any resolution; ~1000 px across works well.

Clay rules enforced automatically (fired sizes, all adjustable):
  - silhouette parts narrower than --min-neck (6 mm) get thickened
  - relief lines thinner than --min-line (1 mm) get thickened; specks dropped
  - sharp silhouette tips get rounded; pinholes in the outline get filled
  - hanging-hole tube placed at the top centre (or --hole-at)

Both STLs are mirrored so they come out right after you flip them over to use.

deps: pip install opencv-python-headless numpy shapely manifold3d pillow
"""
import argparse, math, os, sys, textwrap
import cv2
import numpy as np
from shapely.geometry import MultiPolygon, Polygon, Point, box
from shapely.ops import unary_union
from shapely import affinity as A, contains_xy
import manifold3d as m3d

J = dict(join_style=1)                                           # round joins everywhere


# ======================================================================= raster
def disk(r):
    r = max(1, int(round(r)))
    return cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * r + 1, 2 * r + 1))


def load_ink(path, threshold):
    img = cv2.imread(path, cv2.IMREAD_UNCHANGED)                 # keeps transparency, ignores EXIF rotation
    if img is None:
        sys.exit(f"can't read {path} (PNG and JPEG both work)")
    if img.ndim == 2 or img.shape[2] != 4:                       # nothing transparent to keep: read it again upright,
        img = cv2.imread(path, cv2.IMREAD_ANYCOLOR | cv2.IMREAD_ANYDEPTH)   # the way a phone photo was meant to be seen
    if img.dtype != np.uint8:                                    # 16-bit PNG
        img = cv2.convertScaleAbs(img, alpha=255.0 / np.iinfo(img.dtype).max)
    alpha = None
    if img.ndim == 3 and img.shape[2] == 4:
        alpha = img[:, :, 3].astype(np.uint16)
        img = cv2.cvtColor(img, cv2.COLOR_BGRA2GRAY)
    elif img.ndim == 3:
        img = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    if alpha is not None:                                        # transparent -> white
        img = ((img * alpha + 255 * (255 - alpha) + 127) // 255).astype(np.uint8)
    ink = (img < threshold).astype(np.uint8)
    ink = cv2.morphologyEx(ink, cv2.MORPH_OPEN, disk(1))         # drop scan noise
    if not cv2.countNonZero(ink):
        sys.exit("no dark pixels found; check --threshold")
    pad = 4
    return cv2.copyMakeBorder(ink, pad, pad, pad, pad, cv2.BORDER_CONSTANT, value=0)


def fill_outside(ink):
    """Everything not reachable from the image border through white."""
    h, w = ink.shape
    ff = 1 - ink
    mask = np.zeros((h + 2, w + 2), np.uint8)
    cv2.floodFill(ff, mask, (0, 0), 2)
    return (ff != 2).astype(np.uint8)


def stroke_width_px(ink):
    d = cv2.distanceTransform(ink, cv2.DIST_L2, 5)
    ridge = d[(d > 1) & (d >= cv2.dilate(d, np.ones((3, 3))) - 1e-6)]
    return 2 * float(np.median(ridge)) if ridge.size else 2.0


def thicken_thin(mask, min_px):
    """Grow any part of mask narrower than min_px up to roughly min_px."""
    r = min_px / 2
    opened = cv2.morphologyEx(mask, cv2.MORPH_OPEN, disk(r))
    thin = mask & (1 - opened)
    n, lab, stats, _ = cv2.connectedComponentsWithStats(thin)
    # a corner trimmed by the opening is small and stubby; a leg or tail is long
    good = ((stats[:, cv2.CC_STAT_AREA] > 0.35 * min_px ** 2) &
            (stats[:, cv2.CC_STAT_WIDTH:cv2.CC_STAT_HEIGHT + 1].max(axis=1) > 0.9 * min_px))
    good[0] = False
    count = int(good.sum())
    if not count:
        return mask, 0
    out = mask | cv2.dilate(good.astype(np.uint8)[lab], disk(r * 0.75))
    out = cv2.morphologyEx(out, cv2.MORPH_CLOSE, disk(r * 0.5))
    return out, count


def mask_to_geom(mask, px_mm, H):
    """Binary mask -> shapely (mm, y up), holes preserved."""
    cs, hier = cv2.findContours(mask.astype(np.uint8), cv2.RETR_CCOMP, cv2.CHAIN_APPROX_NONE)
    if hier is None:
        return Polygon()
    hier = hier[0]
    polys = []
    def conv(c):
        c = cv2.approxPolyDP(c, 0.6, True)[:, 0, :].astype(float)
        return np.c_[c[:, 0] * px_mm, (H - c[:, 1]) * px_mm]
    for i, c in enumerate(cs):
        if hier[i][3] != -1 or len(c) < 3:
            continue
        holes = []
        j = hier[i][2]
        while j != -1:
            if len(cs[j]) >= 3:
                holes.append(conv(cs[j]))
            j = hier[j][0]
        ext = conv(c)
        if len(ext) >= 3:
            polys.append(Polygon(ext, [h for h in holes if len(h) >= 3]).buffer(0))
    return unary_union(polys)


# ======================================================================= geometry
def polys(g):
    if g.is_empty:
        return []
    return [p for p in getattr(g, "geoms", [g]) if isinstance(p, Polygon) and not p.is_empty]


def opening(g, r):
    return g.buffer(-r, **J).buffer(r, **J)


def thin_spots(g, width):
    lost = g.difference(opening(g, width / 2))
    return [p for p in polys(lost) if p.area > width ** 2 * 0.15]


# ----------------------------------------------------------------------- meshes
class Part:
    """A finished triangle mesh: float32 vertices, int faces."""
    def __init__(self, v, f, watertight=True):
        self.v, self.f, self.is_watertight = v, f, watertight
        self.bounds = np.array([v.min(axis=0), v.max(axis=0)])
        self.extents = self.bounds[1] - self.bounds[0]

    def export(self, path):
        """Binary STL."""
        tri = self.v[self.f]
        n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
        n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-20)
        rec = np.zeros(len(tri), dtype=[("n", "<f4", 3), ("v", "<f4", (3, 3)), ("a", "<u2")])
        rec["n"], rec["v"] = n, tri
        with open(path, "wb") as fh:
            fh.write(b"ornament forge".ljust(80, b" ")); fh.write(np.uint32(len(tri)).tobytes()); fh.write(rec.tobytes())


def rings(g):
    """Rings of g as (N,2) arrays with the solid on the left (shells CCW, holes CW), each
    starting at its lowest-left vertex so the same ring always gives the same bytes."""
    out = []
    for p in polys(g):
        for j, ring in enumerate([p.exterior, *p.interiors]):
            c = np.round(np.asarray(ring.coords)[:-1, :2], 6)
            if len(c) < 3:
                continue
            x, y = c[:, 0], c[:, 1]
            if (np.dot(x, np.roll(y, -1)) - np.dot(y, np.roll(x, -1)) > 0) != (j == 0):
                c = c[::-1]
            out.append(np.ascontiguousarray(np.roll(c, -np.lexsort((c[:, 1], c[:, 0]))[0], axis=0)))
    return out


def stack_direct(layers):
    """Mesh a stack of prisms [(shape, z0, z1), ...] (bottom to top, each starting where the
    last one ended) without any 3D booleans. A ring that repeats from one layer to the next
    becomes one tall wall; rings that start or stop at a level outline the ledges and
    overhangs there, which get triangulated flat. Only right when neighbouring outlines are
    identical or don't touch, so the result is checked: returns None unless it is a closed
    solid of the expected volume."""
    V, T, blocks, nv = [], [], {}, 0
    def block(key, r, z):                                        # index of ring r's vertices at height z
        nonlocal nv
        if (key, z) not in blocks:
            blocks[key, z] = nv; V.append(np.c_[r, np.full(len(r), z)]); nv += len(r)
        return blocks[key, z]
    def flat(parts, z, up):                                      # parts: [(key, ring, reversed)]
        if parts:
            t = np.asarray(m3d.triangulate([r[::-1] if rev else r for _, r, rev in parts]), dtype=np.int64)
            t = np.concatenate([block(k, r, z) + (np.arange(len(r))[::-1] if rev else np.arange(len(r)))
                                for k, r, rev in parts])[t]
            T.append(t if up else t[:, ::-1])
    def wall(key, r, za, zb):
        i = np.arange(len(r)); j = (i + 1) % len(r)
        lo, hi = block(key, r, za), block(key, r, zb)
        T.append(np.r_[np.c_[lo + i, lo + j, hi + j], np.c_[lo + i, hi + j, hi + i]])
    def inside(g, items):                                        # is each ring inside shape g?
        if g.is_empty or not items:
            return [False] * len(items)
        return contains_xy(g, [r[0, 0] for _, r in items], [r[0, 1] for _, r in items])

    walls, prev, vol = {}, Polygon(), 0.0                        # walls: ring key -> (ring, z it started at)
    for g, z0, z1 in [*layers, (Polygon(), layers[-1][2], layers[-1][2])]:
        cur = {r.tobytes(): r for r in rings(g)}
        gone = [(k, r) for k, (r, _) in walls.items() if k not in cur]
        new = [(k, r) for k, r in cur.items() if k not in walls]
        up, down = [], []
        for (k, r), swallowed in zip(gone, inside(g, gone)):     # the old ring edges a ledge, or an overhang covers it
            (down if swallowed else up).append((k, r, swallowed))
        for (k, r), on_top in zip(new, inside(prev, new)):       # the new ring stands on the old shape, or overhangs it
            (up if on_top else down).append((k, r, on_top))
        flat(up, z0, True); flat(down, z0, False)
        for k, r in gone:
            wall(k, r, walls.pop(k)[1], z0)
        for k, r in new:
            walls[k] = (r, z0)
        prev = g; vol += g.area * (z1 - z0)
    v, f = np.concatenate(V).astype(np.float32), np.concatenate(T).astype(np.uint32)
    man = m3d.Manifold(m3d.Mesh(vert_properties=v, tri_verts=f))
    if man.status() != m3d.Error.NoError or man.is_empty() or abs(man.volume() - vol) > 2e-3 * vol:
        return None
    return Part(v, f)


def to_cs(g):
    return m3d.CrossSection([r.tolist() for r in rings(g)], m3d.FillRule.Positive)


def stack_csg(layers):
    """Same stack as stack_direct, as a 3D union of overlapping extrusions. Slow, takes anything."""
    top = layers[-1][2]
    man = m3d.Manifold.batch_boolean(
        [m3d.Manifold.extrude(to_cs(g), z1 - z0 + (1e-3 if z1 < top else 0)).translate((0, 0, z0))
         for g, z0, z1 in layers], m3d.OpType.Add)
    bodies = man.decompose()
    if len(bodies) > 1:                                          # drop boolean crumbs
        man = m3d.Manifold.compose([b for b in bodies if b.num_tri() > 50])
    mesh = man.to_mesh()
    v, inv = np.unique(np.asarray(mesh.vert_properties)[:, :3].astype(np.float32), axis=0, return_inverse=True)
    f = inv.reshape(-1)[np.asarray(mesh.tri_verts)]              # weld, then drop what collapsed in float32:
    f = f[(f[:, 0] != f[:, 1]) & (f[:, 1] != f[:, 2]) & (f[:, 0] != f[:, 2])]          # zero-length edges
    _, back, n = np.unique(np.sort(f, axis=1), axis=0, return_inverse=True, return_counts=True)
    f = f[n[back.reshape(-1)] == 1]                                                    # back-to-back fins
    return Part(v, f, man.status() == m3d.Error.NoError)


def stack(layers):
    layers = [(g, z0, z1) for g, z0, z1 in layers if z1 > z0 and not g.is_empty]
    try:
        part = stack_direct(layers)
    except Exception:
        part = None
    return part or stack_csg(layers)


def auto_hole(outline, hole_d, tube_wall, margin):
    minx, miny, maxx, maxy = outline.bounds
    need = outline.buffer(-(hole_d / 2 + tube_wall + margin))
    if need.is_empty:
        return None
    w = maxx - minx
    mid = need.intersection(box(minx + 0.2 * w, miny, maxx - 0.2 * w, maxy))
    g = mid if not mid.is_empty else need
    best = max((c for p in polys(g) for c in p.exterior.coords), key=lambda c: c[1])
    return best[0], best[1] - 0.3


def write_svg(g, path):
    minx, miny, maxx, maxy = g.bounds
    W, H = maxx + 1, maxy + 1
    d = []
    for p in polys(g):
        for ring in [p.exterior, *p.interiors]:
            pts = np.asarray(ring.coords)
            d.append("M" + " L".join(f"{x:.3f},{H - y:.3f}" for x, y in pts) + " Z")
    with open(path, "w") as f:
        f.write(f'<svg xmlns="http://www.w3.org/2000/svg" width="{W:.2f}mm" height="{H:.2f}mm" '
                f'viewBox="0 0 {W:.3f} {H:.3f}"><path fill="black" fill-rule="evenodd" '
                f'd="{" ".join(d)}"/></svg>\n')


# ======================================================================= parts
def build_parts(outline_f, relief_f, hole_f, a):
    k = 1.0 / (1.0 - a.shrink)
    S = lambda g: A.scale(g, -k, k, origin=(0, 0)).simplify(0.04)   # green size + mirror
    green, relief = S(outline_f), S(relief_f)
    hole = (-hole_f[0] * k, hole_f[1] * k) if hole_f else None

    # cutter: flange, straight wall, then the wall stepping in to the cutting tip
    ring = lambda w: green.buffer(w, **J).simplify(0.01).difference(green)
    straight = a.cutter_height - a.flange_thick - a.taper_height
    steps = max(4, int(a.taper_height / 0.2))
    zs = a.flange_thick + straight + a.taper_height * np.arange(steps + 1) / steps
    layers = [(ring(a.wall + a.flange), 0.0, a.flange_thick), (ring(a.wall), a.flange_thick, zs[0])]
    layers += [(ring(a.wall + (a.tip - a.wall) * (i + 0.5) / steps), zs[i], zs[i + 1]) for i in range(steps)]
    cutter = stack(layers)

    # plunger: cap, body, then relief layers (with draft) and the hole punch tube on the face
    body = green.buffer(-a.clearance, **J)
    cap = green.buffer(a.wall + a.flange - 0.5, **J)
    face_h = a.slab - a.press
    z_face = a.cap_thick + a.cutter_height - face_h
    r = relief.intersection(body.buffer(-0.8, **J))
    bored, tube = (lambda g: g), None
    if hole:
        bore, tube = Point(hole).buffer(a.hole / 2, 64), Point(hole).buffer(a.hole / 2 + a.tube_wall, 64)
        r = r.difference(tube.buffer(0.8))
        bored = lambda g: g.difference(bore)                     # the hole runs through every layer
        tube = bored(tube)
    layers = [(bored(cap), 0.0, a.cap_thick), (bored(body), a.cap_thick, z_face)]
    n = max(3, int(a.relief_depth / 0.2))
    z = z_face
    for i in range(n):
        layer = r.buffer(-a.relief_draft * (i + 0.5) / n, **J)
        if layer.is_empty:
            break
        top = z_face + a.relief_depth * (i + 1) / n
        layers.append((MultiPolygon(polys(layer) + polys(tube)) if tube else layer, z, top))
        z = top
    if tube:
        layers.append((tube, z, max(z, z_face + face_h + 0.3)))
    return cutter, stack(layers), green


# ======================================================================= preview
LIGHT = tuple(float(x) for x in np.array([-0.45, 0.55, 0.7]) / np.linalg.norm([-0.45, 0.55, 0.7]))
rgb = lambda h: tuple(int(h[i:i + 2], 16) for i in (1, 3, 5))


def raster(g, res, bounds, H):
    minx, miny = bounds[0], bounds[1]
    img = np.zeros((H, int((bounds[2] - minx) * res) + 1), np.uint8)
    def pts(ring):
        c = np.asarray(ring.coords)
        return np.round(np.c_[(c[:, 0] - minx) * res, H - 1 - (c[:, 1] - miny) * res]).astype(np.int32)
    for p in polys(g):                      # one even-odd fill per polygon: holes stay open without erasing other shapes
        cv2.fillPoly(img, [pts(r) for r in (p.exterior, *p.interiors)], 1)
    return img


def render_ornament(outline, relief, hole, hole_d, a, res=10):
    """The fired ornament from above, as (bisque, underglaze-wash) uint8 RGB images."""
    b = outline.buffer(4).bounds
    H = int((b[3] - b[1]) * res) + 1
    sil = raster(outline, res, b, H)
    if hole:
        sil[raster(Point(hole).buffer(hole_d / 2, 48), res, b, H) > 0] = 0
    silf = sil.astype(np.float32)
    # soft, rounded slab edge (plastic-wrap look) and grooves
    edge = np.sqrt(np.clip(cv2.distanceTransform(sil, cv2.DIST_L2, 5) / (1.2 * res), 0, 1))
    grooves = cv2.GaussianBlur(raster(relief, res, b, H).astype(np.float32), (0, 0), res * 0.18)
    height = a.slab * (1 - a.shrink) * edge - a.relief_depth * (1 - a.shrink) * grooves * silf
    gy, gx = np.gradient(cv2.GaussianBlur(height, (0, 0), res * 0.08) * res)
    shade = np.clip((-LIGHT[0] * gx + LIGHT[1] * gy + LIGHT[2]) / np.sqrt(gx * gx + gy * gy + 1), 0, 1)[..., None]
    bisque = np.float32([0.86, 0.79, 0.69]) * (0.35 + 0.75 * shade)
    g = np.clip(grooves * 1.4, 0, 1)[..., None]
    glazed = bisque * (1 - g) + np.float32([0.18, 0.13, 0.11]) * (0.6 + 0.5 * shade) * g
    glazed = glazed * 0.92 + 0.06 * shade ** 8                   # clear-glaze sheen
    # drop shadow + background
    shadow = cv2.GaussianBlur(np.roll(silf, (int(1.5 * res), int(1.2 * res)), (0, 1)), (0, 0), res * 1.2)[..., None]
    bg = np.float32([0.95, 0.94, 0.92]) * (1 - 0.25 * shadow)
    m = np.clip(cv2.GaussianBlur(silf, (0, 0), 0.6), 0, 1)[..., None]
    done = lambda col: (np.clip(bg * (1 - m) + col * m, 0, 1) * 255 + 0.5).astype(np.uint8)
    return done(bisque), done(glazed)


def fit(img, w, h):
    s = min(w / img.shape[1], h / img.shape[0])
    size = max(1, round(img.shape[1] * s)), max(1, round(img.shape[0] * s))
    return cv2.resize(img, size, interpolation=cv2.INTER_AREA if s < 1 else cv2.INTER_CUBIC)


def paste(canvas, img, cx, cy):
    y, x = int(cy - img.shape[0] / 2), int(cx - img.shape[1] / 2)
    canvas[y:y + img.shape[0], x:x + img.shape[1]] = img


def save_png(canvas, path, labels):
    """labels: [(x_centre, y_top, text, size, colour)]. Pillow's built-in font, so no font files needed."""
    from PIL import Image, ImageDraw, ImageFont
    im = Image.fromarray(canvas)
    d = ImageDraw.Draw(im)
    for x, y, text, size, colour in labels:
        d.multiline_text((x, y), text, font=ImageFont.load_default(size), fill=colour, anchor="ma", align="center", spacing=6)
    im.save(path, compress_level=3)


def make_preview(path, name, outline, relief, hole, green, cutter, plunger, a, fixes, renders):
    W, H, top, bot, pad = 1700, 750, 78, 672, 20
    canvas = np.full((H, W, 3), 255, np.uint8)
    xs = pad + (W - 2 * pad) * np.cumsum([0, 1, 1, 1.15]) / 3.15     # panel edges
    mid = (xs[:-1] + xs[1:]) / 2
    fw, fh = outline.bounds[2] - outline.bounds[0], outline.bounds[3] - outline.bounds[1]
    labels = []
    for i, title in enumerate(["bisque", "underglaze wash + clear"]):
        paste(canvas, fit(renders[i], xs[i + 1] - xs[i] - pad, bot - top), mid[i], (top + bot) / 2)
        labels.append((mid[i], 16, f"fired, {title}\n{fw:.0f} x {fh:.0f} mm ({fw/25.4:.1f} x {fh/25.4:.1f} in)", 17, "#000"))

    # parts, as used (un-mirrored back for readability)
    g = A.scale(green, -1, 1, origin=(0, 0))
    k = 1 / (1 - a.shrink)
    bb = g.buffer(a.wall + a.flange).bounds
    bb = (bb[0] - 3, bb[1] - 3, bb[2] + 3, bb[3] + 3)
    s = min((xs[3] - xs[2] - pad) / (bb[2] - bb[0]), (bot - top) / (bb[3] - bb[1]))
    ox, oy = mid[2] - (bb[0] + bb[2]) / 2 * s, (top + bot) / 2 + (bb[1] + bb[3]) / 2 * s
    def draw(geom, face, edge=None):
        for p in polys(geom):
            rs = [np.round(np.c_[ox + np.asarray(r.coords)[:, 0] * s, oy - np.asarray(r.coords)[:, 1] * s] * 16).astype(np.int32)
                  for r in (p.exterior, *p.interiors)]
            cv2.fillPoly(canvas, rs, rgb(face), cv2.LINE_AA, 4)
            if edge:
                cv2.polylines(canvas, rs, True, rgb(edge), 1, cv2.LINE_AA, 4)
    draw(g.buffer(a.wall + a.flange, **J).difference(g), "#9fb4c7", "#4a5d70")
    draw(g.buffer(-a.clearance, **J), "#f1e6d4", "#8a6a4a")
    draw(A.scale(relief, k, k, origin=(0, 0)).intersection(g.buffer(-a.clearance - 0.8)), "#5b4636")
    if hole:
        draw(Point(hole[0] * k, hole[1] * k).buffer(a.hole / 2 + a.tube_wall), "#5b4636")
        draw(Point(hole[0] * k, hole[1] * k).buffer(a.hole / 2), "#ffffff")
    ce = cutter.extents
    labels.append((mid[2], 16, f"green parts, seen from above in use\ncutter {ce[0]:.0f} x {ce[1]:.0f} x "
                               f"{cutter.bounds[1][2]:.0f} mm, plunger {plunger.bounds[1][2]:.1f} mm tall", 17, "#000"))
    note = f"{name}  |  shrink {a.shrink:.0%}  |  slab {a.slab} mm  |  emboss {a.relief_depth} mm"
    if fixes:
        note += "\n" + "\n".join(textwrap.wrap("auto-fixes: " + "; ".join(fixes), 190))
    labels.append((W / 2, bot + 16, note, 14, "#444"))
    save_png(canvas, path, labels)


# ======================================================================= sheet splitting
def find_drawings(ink, gap_px, min_frac):
    """Split a sheet into separate drawings. Ink closer than gap_px counts as one drawing."""
    sil = fill_outside(ink)
    grown = cv2.dilate(sil, disk(gap_px / 2))
    n, lab, stats, _ = cv2.connectedComponentsWithStats(grown, connectivity=8)
    size = np.bincount(lab[sil > 0], minlength=n)                # silhouette pixels per blob
    inked = np.bincount(lab[ink > 0], minlength=n) > 0
    found = [(*stats[i, :4], i) for i in range(1, n) if inked[i]]
    if not found:
        return []
    biggest = max(size[f[4]] for f in found)
    found = [f for f in found if size[f[4]] >= biggest * min_frac]
    # reading order: group into rows by vertical centre, then left to right
    found.sort(key=lambda f: f[1])
    rows = []
    for f in found:
        cy = f[1] + f[3] / 2
        for r in rows:
            if r["top"] <= cy <= r["bot"]:
                r["items"].append(f); break
        else:
            rows.append({"top": f[1], "bot": f[1] + f[3], "items": [f]})
    ordered = [f for r in rows for f in sorted(r["items"], key=lambda f: f[0])]
    crop = lambda x, y, w, h, i: ((lab[y:y + h, x:x + w] == i) & (ink[y:y + h, x:x + w] > 0)).astype(np.uint8)
    return [cv2.copyMakeBorder(crop(*f), 4, 4, 4, 4, cv2.BORDER_CONSTANT, value=0) for f in ordered]


def contact_sheet(items, path):
    n = len(items); cols = min(4, n); rows = math.ceil(n / cols)
    cw, ch, head = 380, 420, 58
    canvas = np.full((rows * ch, cols * cw, 3), 255, np.uint8)
    labels = []
    for j, (name, img, dims) in enumerate(items):
        cx, y0 = (j % cols + 0.5) * cw, (j // cols) * ch
        paste(canvas, fit(img, cw - 30, ch - head - 12), cx, y0 + head + (ch - head) / 2 - 6)
        labels.append((cx, y0 + 10, f"{name}\n{dims}", 15, "#000"))
    save_png(canvas, path, labels)


# ======================================================================= main
def build_parser():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("image", help="PNG or JPEG")
    ap.add_argument("--name", help="output name (default: image filename)")
    ap.add_argument("--out", default=".", help="parent output folder")
    ap.add_argument("--shrink", type=float, required=True, help="total shrinkage, e.g. 0.12")
    ap.add_argument("--size", type=float, default=70, help="finished ornament size, fired mm, on the --fit axis")
    ap.add_argument("--fit", choices=["max", "width", "height"], default="max",
                    help="which dimension --size sets (max = longest side)")
    ap.add_argument("--split", action="store_true",
                    help="the image is a sheet of several drawings; make one set per drawing")
    ap.add_argument("--gap", type=float, default=1.5,
                    help="with --split: parts closer than this %% of image width count as one drawing")
    ap.add_argument("--min-size", type=float, default=0.08,
                    help="with --split: ignore blobs smaller than this fraction of the largest drawing")
    ap.add_argument("--border", type=float, default=2.5, help="sticker border around the drawing, fired mm (0 = cut on the drawing's own outline)")
    ap.add_argument("--threshold", type=int, default=128)
    g = ap.add_argument_group("clay rules (fired mm)")
    g.add_argument("--min-neck", type=float, default=6.0)
    g.add_argument("--min-line", type=float, default=1.0)
    g.add_argument("--edge-margin", type=float, default=0.8, help="keep relief this far inside the cut edge")
    g.add_argument("--no-autofix", action="store_true", help="only warn, change nothing")
    g = ap.add_argument_group("clay")
    g.add_argument("--slab", type=float, default=6.35, help="green slab thickness")
    g.add_argument("--relief-depth", type=float, default=1.2)
    g.add_argument("--press", type=float, default=0.3)
    g = ap.add_argument_group("cutter / plunger (green mm)")
    g.add_argument("--cutter-height", type=float, default=15.0)
    g.add_argument("--wall", type=float, default=1.4)
    g.add_argument("--tip", type=float, default=0.45)
    g.add_argument("--taper-height", type=float, default=5.0)
    g.add_argument("--flange", type=float, default=4.0)
    g.add_argument("--flange-thick", type=float, default=2.0)
    g.add_argument("--clearance", type=float, default=0.4)
    g.add_argument("--cap-thick", type=float, default=3.0)
    g.add_argument("--relief-draft", type=float, default=0.25)
    g = ap.add_argument_group("hanging hole")
    g.add_argument("--hole", type=float, default=4.0, help="green diameter, 0 = none")
    g.add_argument("--hole-at", type=float, nargs=2, metavar=("X", "Y"), help="fired mm from lower-left of the ornament")
    g.add_argument("--tube-wall", type=float, default=0.9)
    return ap


def run(a, progress=None):
    """Process a.image per the options. Returns a list of per-drawing result dicts.
    progress(done, total, name) is called as drawings finish."""
    base = a.name or os.path.splitext(os.path.basename(a.image))[0]
    ink = load_ink(a.image, a.threshold)
    drawings = [ink] if not a.split else find_drawings(ink, a.gap / 100 * ink.shape[1], a.min_size)
    names = [base] if not a.split else [f"{base}_{i:02d}" for i in range(1, len(drawings) + 1)]
    if a.split:
        print(f"found {len(drawings)} drawing(s)\n")
    results = []
    for i, (d, nm) in enumerate(zip(drawings, names)):
        if progress:
            progress(i, len(drawings), nm)
        try:
            results.append(process(d, nm, a))
        except Exception as e:
            print(f"{nm}: FAILED ({e})\n")
            results.append({"name": nm, "error": str(e)})
    if progress:
        progress(len(drawings), len(drawings), None)
    ok = [r for r in results if "error" not in r]
    if a.split and ok:
        path = os.path.join(a.out, f"{base}_contact_sheet.png")
        contact_sheet([(r["name"], r["img"], r["dims"]) for r in ok], path)
        print(f"contact sheet -> {path}")
    return results


def main():
    run(build_parser().parse_args())


def process(ink, name, a):
    outdir = os.path.join(a.out, name); os.makedirs(outdir, exist_ok=True)
    P = lambda s: os.path.join(outdir, f"{name}_{s}")
    fixes, warns = [], []

    # ---- raster stage: scale so the finished ornament hits --size on the --fit axis
    Hpx = ink.shape[0]
    ys, xs = np.nonzero(ink)
    ink_w, ink_h = xs.max() - xs.min() + 1, ys.max() - ys.min() + 1
    span = {"width": ink_w, "height": ink_h, "max": max(ink_w, ink_h)}[a.fit]
    mm_per_px = (a.size - 2 * a.border) / span
    px = lambda mm: mm / mm_per_px

    sw_mm = stroke_width_px(ink) * mm_per_px
    target = a.min_line * 1.5
    if sw_mm < a.min_line * 1.35 and not a.no_autofix:
        ink = cv2.dilate(ink, disk(max(1, px((target - sw_mm) / 2))))
        fixes.append(f"lines thickened {sw_mm:.2f} -> ~{target:.2f} mm")
        sw_mm = target
    elif sw_mm < a.min_line:
        warns.append(f"lines are {sw_mm:.2f} mm fired (< {a.min_line})")

    sil = fill_outside(ink)
    if a.border > 0:
        sil = cv2.dilate(sil, disk(px(a.border)))
    if not a.no_autofix:
        sil, n = thicken_thin(sil, px(a.min_neck))
        if n:
            fixes.append(f"{n} thin silhouette part(s) thickened to {a.min_neck:g} mm")

    blur = cv2.GaussianBlur(sil.astype(np.float32), (0, 0), max(1.0, px(0.35)))
    sil = (blur > 0.5).astype(np.uint8)

    # ---- vector stage
    outline = mask_to_geom(sil, mm_per_px, Hpx)
    relief = mask_to_geom(ink, mm_per_px, Hpx)
    ox, oy = outline.bounds[0], outline.bounds[1]
    outline = A.translate(outline, -ox, -oy); relief = A.translate(relief, -ox, -oy)

    if not a.no_autofix:
        outline = opening(outline, a.min_neck / 2 * 0.5)                    # round sharp tips
        outline = unary_union([Polygon(p.exterior) for p in polys(outline)])  # fill pinholes
        ps = sorted(polys(outline), key=lambda p: -p.area)
        if len(ps) > 1:
            fixes.append(f"{len(ps)-1} separate piece(s) dropped (ornament must be one piece)")
            outline = ps[0]
    else:
        for p in thin_spots(outline, a.min_neck):
            c = p.centroid; warns.append(f"silhouette < {a.min_neck} mm near ({c.x:.0f},{c.y:.0f})")

    relief = relief.intersection(outline.buffer(-a.edge_margin, **J))
    if not a.no_autofix:
        n0 = len(polys(relief))
        relief = opening(relief, a.min_line / 2 * 0.9)
        relief = unary_union([p for p in polys(relief) if p.area > 2.0])
        if len(polys(relief)) < n0:
            fixes.append(f"{n0 - len(polys(relief))} speck(s)/sub-{a.min_line:g} mm sliver(s) removed from relief")
    else:
        for p in thin_spots(relief, a.min_line):
            c = p.centroid; warns.append(f"relief < {a.min_line} mm near ({c.x:.0f},{c.y:.0f})")

    # ---- hole
    hole = None
    if a.hole > 0:
        k = 1 / (1 - a.shrink)
        if a.hole_at:
            hole = tuple(a.hole_at)
        else:
            gh = auto_hole(A.scale(outline, k, k, origin=(0, 0)), a.hole, a.tube_wall, a.clearance + 1.0)
            hole = (gh[0] / k, gh[1] / k) if gh else None
        if hole is None:
            warns.append("no room for hanging-hole tube")

    write_svg(outline, P("outline.svg")); write_svg(relief, P("relief.svg"))

    # ---- 3D
    cutter, plunger, green = build_parts(outline, relief, hole, a)
    cutter.export(P("cutter.stl")); plunger.export(P("plunger.stl"))
    if not (cutter.is_watertight and plunger.is_watertight):
        warns.append("a mesh is not watertight; run it through your slicer's repair")

    renders = render_ornament(outline, relief, hole, a.hole * (1 - a.shrink), a)
    make_preview(P("preview.png"), name, outline, relief, hole, green, cutter, plunger, a, fixes, renders)

    fw, fh = outline.bounds[2], outline.bounds[3]
    k = 1 / (1 - a.shrink)
    lines = [f"{name}",
             f"fired      {fw:.1f} x {fh:.1f} mm   ({fw/25.4:.2f} x {fh/25.4:.2f} in)",
             f"green      {fw*k:.1f} x {fh*k:.1f} mm   (shrink {a.shrink:.1%})",
             f"lines      {sw_mm:.2f} mm fired",
             f"hole       " + (f"{a.hole*(1-a.shrink):.1f} mm fired at ({hole[0]:.1f}, {hole[1]:.1f})" if hole else "none"),
             f"cutter     {cutter.extents[0]:.1f} x {cutter.extents[1]:.1f} x {cutter.extents[2]:.1f} mm  watertight={cutter.is_watertight}",
             f"plunger    {plunger.extents[0]:.1f} x {plunger.extents[1]:.1f} x {plunger.extents[2]:.1f} mm  watertight={plunger.is_watertight}"]
    lines += [f"fix        {f}" for f in fixes] + [f"WARNING    {w}" for w in warns]
    with open(P("report.txt"), "w") as f:
        f.write("\n".join(lines) + "\n")
    print("\n".join(lines) + f"\n-> {outdir}/\n")
    return {"name": name, "img": fit(renders[1], 420, 420), "outdir": outdir,
            "dims": f"{fw:.0f} x {fh:.0f} mm" + (f"  ({len(warns)} warning)" if warns else ""),
            "fired_mm": [round(fw, 1), round(fh, 1)], "green_mm": [round(fw * k, 1), round(fh * k, 1)],
            "cutter_mm": [round(float(x), 1) for x in cutter.extents],
            "plunger_mm": [round(float(x), 1) for x in plunger.extents],
            "hole_mm": [round(hole[0], 1), round(hole[1], 1)] if hole else None,
            "fixes": fixes, "warnings": warns}


if __name__ == "__main__":
    main()
