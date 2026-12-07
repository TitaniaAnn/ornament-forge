#!/usr/bin/env python3
"""
ornament_forge: line-art PNG -> clay ornament cutter + embossing plunger.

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

deps: pip install opencv-python-headless numpy shapely trimesh manifold3d matplotlib
"""
import argparse, math, os, sys
import cv2
import numpy as np
from shapely.geometry import Polygon, Point
from shapely.ops import unary_union
from shapely import affinity as A
import trimesh
import manifold3d as m3d


# ======================================================================= raster
def disk(r):
    r = max(1, int(round(r)))
    return cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * r + 1, 2 * r + 1))


def load_ink(path, threshold):
    img = cv2.imread(path, cv2.IMREAD_UNCHANGED)
    if img is None:
        sys.exit(f"can't read {path}")
    if img.ndim == 3 and img.shape[2] == 4:                     # transparent -> white
        a = img[:, :, 3:4].astype(float) / 255
        img = (img[:, :, :3] * a + 255 * (1 - a)).astype(np.uint8)
    if img.ndim == 3:
        img = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    ink = (img < threshold).astype(np.uint8)
    ink = cv2.morphologyEx(ink, cv2.MORPH_OPEN, disk(1))         # drop scan noise
    if ink.sum() == 0:
        sys.exit("no dark pixels found; check --threshold")
    pad = 4
    return cv2.copyMakeBorder(ink, pad, pad, pad, pad, cv2.BORDER_CONSTANT, value=0)


def fill_outside(ink):
    """Everything not reachable from the image border through white."""
    h, w = ink.shape
    ff = (1 - ink).copy()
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
    keep = np.zeros_like(thin)
    count = 0
    for i in range(1, n):
        x, y, w, h, area = stats[i]
        # a corner trimmed by the opening is small and stubby; a leg or tail is long
        if area > 0.35 * min_px ** 2 and max(w, h) > 0.9 * min_px:
            keep[lab == i] = 1; count += 1
    if not count:
        return mask, 0
    out = mask | cv2.dilate(keep, disk(r * 0.75))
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
        return [(x * px_mm, (H - y) * px_mm) for x, y in c]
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
    return g.buffer(-r, join_style=1).buffer(r, join_style=1)


def thin_spots(g, width):
    lost = g.difference(opening(g, width / 2))
    return [p for p in polys(lost) if p.area > width ** 2 * 0.15]


def to_cs(g):
    from shapely.geometry import LinearRing
    contours = []
    for p in polys(g):
        ext = np.asarray(p.exterior.coords)[:-1]
        if not LinearRing(ext).is_ccw:
            ext = ext[::-1]
        contours.append(ext.tolist())
        for hole in p.interiors:
            h = np.asarray(hole.coords)[:-1]
            if LinearRing(h).is_ccw:
                h = h[::-1]
            contours.append(h.tolist())
    return m3d.CrossSection(contours, m3d.FillRule.Positive)


def extrude(g, h, z0=0.0):
    if g.is_empty or h <= 0:
        return None
    return m3d.Manifold.extrude(to_cs(g), h).translate((0, 0, z0))


def union_all(parts):
    parts = [p for p in parts if p is not None]
    out = parts[0]
    for p in parts[1:]:
        out = out + p
    return out


def to_trimesh(man):
    mesh = man.to_mesh()
    t = trimesh.Trimesh(vertices=np.asarray(mesh.vert_properties)[:, :3],
                        faces=np.asarray(mesh.tri_verts), process=True)
    bodies = t.split(only_watertight=False)
    if len(bodies) > 1:
        t = trimesh.util.concatenate([b for b in bodies if len(b.faces) > 50])
    return t


def auto_hole(outline, hole_d, tube_wall, margin):
    from shapely.geometry import box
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
    J = dict(join_style=1)

    parts = [extrude(green.buffer(a.wall + a.flange, **J).difference(green), a.flange_thick)]
    straight = a.cutter_height - a.flange_thick - a.taper_height
    parts.append(extrude(green.buffer(a.wall, **J).difference(green), straight, a.flange_thick))
    steps = max(4, int(a.taper_height / 0.2)); dz = a.taper_height / steps
    for i in range(steps):
        w = a.wall + (a.tip - a.wall) * (i + 0.5) / steps
        parts.append(extrude(green.buffer(w, **J).difference(green), dz + 1e-3,
                             a.flange_thick + straight + i * dz))
    cutter = union_all(parts)

    body = green.buffer(-a.clearance, **J)
    cap = green.buffer(a.wall + a.flange - 0.5, **J)
    face_h = a.slab - a.press
    body_len = a.cutter_height - face_h
    z_face = a.cap_thick + body_len
    pp = [extrude(cap, a.cap_thick), extrude(body, body_len, a.cap_thick)]
    tube = None
    if hole:
        tube = Point(hole).buffer(a.hole / 2 + a.tube_wall, 64)
        pp.append(extrude(tube, face_h + 0.3, z_face))
    r = relief.intersection(body.buffer(-0.8, **J))
    if tube is not None:
        r = r.difference(tube.buffer(0.8))
    n = max(3, int(a.relief_depth / 0.2)); dzr = a.relief_depth / n
    for i in range(n):
        layer = r.buffer(-a.relief_draft * (i + 0.5) / n, **J)
        if layer.is_empty:
            break
        pp.append(extrude(layer, dzr + 1e-3, z_face + i * dzr))
    plunger = union_all(pp)
    if hole:
        plunger = plunger - extrude(Point(hole).buffer(a.hole / 2, 64), z_face + face_h + 5, -1)
    return to_trimesh(cutter), to_trimesh(plunger), green


# ======================================================================= preview
def raster(g, res, bounds, H):
    minx, miny = bounds[0], bounds[1]
    img = np.zeros((H, int((bounds[2] - minx) * res) + 1), np.uint8)
    def pts(ring):
        c = np.asarray(ring.coords)
        return np.round(np.c_[(c[:, 0] - minx) * res, H - 1 - (c[:, 1] - miny) * res]).astype(np.int32)
    for p in polys(g):                      # per-polygon mask so holes can't erase other shapes
        m = np.zeros_like(img)
        cv2.fillPoly(m, [pts(p.exterior)], 1)
        for h in p.interiors:
            cv2.fillPoly(m, [pts(h)], 0)
        img |= m
    return img


def render_ornament(outline, relief, hole, hole_d, a, res=10, glaze=False):
    pad = 4
    b = outline.buffer(pad).bounds
    H = int((b[3] - b[1]) * res) + 1
    sil = raster(outline, res, b, H).astype(np.float32)
    rel = raster(relief, res, b, H).astype(np.float32)
    if hole:
        hm = raster(Point(hole).buffer(hole_d / 2, 48), res, b, H).astype(np.float32)
        sil = sil * (1 - hm)
    # soft, rounded slab edge (plastic-wrap look) and grooves
    dist = cv2.distanceTransform((sil > 0).astype(np.uint8), cv2.DIST_L2, 5) / res
    edge = np.clip(dist / 1.2, 0, 1) ** 0.5
    slab_t = a.slab * (1 - a.shrink)
    depth = a.relief_depth * (1 - a.shrink)
    grooves = cv2.GaussianBlur(rel, (0, 0), res * 0.18)
    height = slab_t * edge - depth * grooves * (sil > 0)
    height = cv2.GaussianBlur(height, (0, 0), res * 0.08)
    gy, gx = np.gradient(height * res)
    n = np.dstack([-gx, gy, np.ones_like(gx)])
    n /= np.linalg.norm(n, axis=2, keepdims=True)
    light = np.array([-0.45, 0.55, 0.7]); light /= np.linalg.norm(light)
    shade = np.clip(n @ light, 0, 1)
    base = np.array([0.86, 0.79, 0.69])                        # bisque
    col = base[None, None, :] * (0.35 + 0.75 * shade[..., None])
    if glaze:
        wash = np.array([0.18, 0.13, 0.11])
        g = np.clip(grooves * 1.4, 0, 1)[..., None]
        col = col * (1 - g) + wash * (0.6 + 0.5 * shade[..., None]) * g
        col = col * 0.92 + 0.06 * shade[..., None] ** 8          # clear-glaze sheen
    # drop shadow + background
    shadow = cv2.GaussianBlur(np.roll(np.roll(sil, int(1.5 * res), 0), int(1.2 * res), 1), (0, 0), res * 1.2)
    bg = np.array([0.95, 0.94, 0.92])[None, None, :] * (1 - 0.25 * shadow[..., None])
    m = np.clip(cv2.GaussianBlur(sil, (0, 0), 0.6), 0, 1)[..., None]
    return np.clip(bg * (1 - m) + col * m, 0, 1)


def make_preview(path, name, outline, relief, hole, green, cutter, plunger, a, fixes):
    import matplotlib; matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    from matplotlib.patches import PathPatch
    from matplotlib.path import Path as MPath
    def patch(g, **kw):
        V, Cd = [], []
        for p in polys(g):
            for ring in [p.exterior, *p.interiors]:
                c = np.asarray(ring.coords)
                V += c.tolist(); Cd += [MPath.MOVETO] + [MPath.LINETO] * (len(c) - 2) + [MPath.CLOSEPOLY]
        return PathPatch(MPath(V, Cd), **kw)

    fig, ax = plt.subplots(1, 3, figsize=(17, 7.5), gridspec_kw=dict(width_ratios=[1, 1, 1.15]))
    fw, fh = outline.bounds[2] - outline.bounds[0], outline.bounds[3] - outline.bounds[1]
    for i, (glaze, title) in enumerate([(False, "bisque"), (True, "underglaze wash + clear")]):
        img = render_ornament(outline, relief, hole, a.hole * (1 - a.shrink), a, glaze=glaze)
        ax[i].imshow(img); ax[i].axis("off")
        ax[i].set_title(f"fired, {title}\n{fw:.0f} x {fh:.0f} mm ({fw/25.4:.1f} x {fh/25.4:.1f} in)", fontsize=12)

    # parts, as used (un-mirrored back for readability)
    g = A.scale(green, -1, 1, origin=(0, 0))
    J = dict(join_style=1)
    ax[2].add_patch(patch(g.buffer(a.wall + a.flange, **J).difference(g), facecolor="#9fb4c7", edgecolor="#4a5d70"))
    ax[2].add_patch(patch(g.buffer(-a.clearance, **J), facecolor="#f1e6d4", edgecolor="#8a6a4a"))
    k = 1 / (1 - a.shrink)
    ax[2].add_patch(patch(A.scale(relief, k, k, origin=(0, 0)).intersection(g.buffer(-a.clearance - 0.8)),
                          facecolor="#5b4636", edgecolor="none"))
    if hole:
        ax[2].add_patch(patch(Point(hole[0] * k, hole[1] * k).buffer(a.hole / 2 + a.tube_wall),
                              facecolor="#5b4636", edgecolor="none"))
        ax[2].add_patch(patch(Point(hole[0] * k, hole[1] * k).buffer(a.hole / 2), facecolor="white", edgecolor="none"))
    bb = g.buffer(a.wall + a.flange).bounds
    ax[2].set_xlim(bb[0] - 3, bb[2] + 3); ax[2].set_ylim(bb[1] - 3, bb[3] + 3); ax[2].set_aspect("equal"); ax[2].axis("off")
    cb, pb = cutter.bounds, plunger.bounds
    ax[2].set_title(f"green parts, seen from above in use\ncutter {cb[1][0]-cb[0][0]:.0f} x {cb[1][1]-cb[0][1]:.0f} x "
                    f"{cb[1][2]:.0f} mm, plunger {pb[1][2]:.1f} mm tall", fontsize=12)
    note = f"{name}  |  shrink {a.shrink:.0%}  |  slab {a.slab} mm  |  emboss {a.relief_depth} mm"
    if fixes:
        note += "\nauto-fixes: " + "; ".join(fixes)
    fig.text(0.5, 0.02, note, ha="center", fontsize=10, color="#444", wrap=True)
    plt.tight_layout(rect=(0, 0.06, 1, 1)); plt.savefig(path, dpi=100); plt.close(fig)


# ======================================================================= sheet splitting
def find_drawings(ink, gap_px, min_frac):
    """Split a sheet into separate drawings. Ink closer than gap_px counts as one drawing."""
    sil = fill_outside(ink)
    grown = cv2.dilate(sil, disk(gap_px / 2))
    n, lab, stats, _ = cv2.connectedComponentsWithStats(grown, connectivity=8)
    found = []
    for i in range(1, n):
        x, y, w, h, _ = stats[i]
        member = (lab == i) & (ink > 0)
        size = int(((lab == i) & (sil > 0)).sum())
        if member.any():
            found.append((x, y, w, h, member, size))
    if not found:
        return []
    biggest = max(f[5] for f in found)
    found = [f for f in found if f[5] >= biggest * min_frac]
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
    return [cv2.copyMakeBorder(m[y:y + h, x:x + w].astype(np.uint8), 4, 4, 4, 4, cv2.BORDER_CONSTANT, value=0)
            for x, y, w, h, m, _ in ordered]


def contact_sheet(items, path):
    import matplotlib; matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    n = len(items); cols = min(4, n); rows = math.ceil(n / cols)
    fig, axes = plt.subplots(rows, cols, figsize=(4.2 * cols, 4.6 * rows), squeeze=False)
    for ax in axes.flat:
        ax.axis("off")
    for ax, (name, img, dims) in zip(axes.flat, items):
        ax.imshow(img); ax.set_title(f"{name}\n{dims}", fontsize=11)
    plt.tight_layout(); plt.savefig(path, dpi=90); plt.close(fig)


# ======================================================================= main
def build_parser():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("png")
    ap.add_argument("--name", help="output name (default: png filename)")
    ap.add_argument("--out", default=".", help="parent output folder")
    ap.add_argument("--shrink", type=float, required=True, help="total shrinkage, e.g. 0.12")
    ap.add_argument("--size", type=float, default=70, help="finished ornament size, fired mm, on the --fit axis")
    ap.add_argument("--fit", choices=["max", "width", "height"], default="max",
                    help="which dimension --size sets (max = longest side)")
    ap.add_argument("--split", action="store_true",
                    help="the PNG is a sheet of several drawings; make one set per drawing")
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
    """Process a.png per the options. Returns a list of per-drawing result dicts.
    progress(done, total, name) is called as drawings finish."""
    base = a.name or os.path.splitext(os.path.basename(a.png))[0]
    ink = load_ink(a.png, a.threshold)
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
        before = len(polys(outline))
        outline = opening(outline, a.min_neck / 2 * 0.5)                    # round sharp tips
        outline = unary_union([Polygon(p.exterior) for p in polys(outline)])  # fill pinholes
        ps = sorted(polys(outline), key=lambda p: -p.area)
        if len(ps) > 1:
            fixes.append(f"{len(ps)-1} separate piece(s) dropped (ornament must be one piece)")
            outline = ps[0]
    else:
        for p in thin_spots(outline, a.min_neck):
            c = p.centroid; warns.append(f"silhouette < {a.min_neck} mm near ({c.x:.0f},{c.y:.0f})")

    relief = relief.intersection(outline.buffer(-a.edge_margin, join_style=1))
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

    make_preview(P("preview.png"), name, outline, relief, hole, green, cutter, plunger, a, fixes)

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
    open(P("report.txt"), "w").write("\n".join(lines) + "\n")
    print("\n".join(lines)); print(f"-> {outdir}/\n")
    img = render_ornament(outline, relief, hole, a.hole * (1 - a.shrink), a, res=6, glaze=True)
    return {"name": name, "img": img, "outdir": outdir,
            "dims": f"{fw:.0f} x {fh:.0f} mm" + (f"  ({len(warns)} warning)" if warns else ""),
            "fired_mm": [round(fw, 1), round(fh, 1)], "green_mm": [round(fw * k, 1), round(fh * k, 1)],
            "cutter_mm": [round(float(x), 1) for x in cutter.extents],
            "plunger_mm": [round(float(x), 1) for x in plunger.extents],
            "hole_mm": [round(hole[0], 1), round(hole[1], 1)] if hole else None,
            "fixes": fixes, "warnings": warns}


if __name__ == "__main__":
    main()
