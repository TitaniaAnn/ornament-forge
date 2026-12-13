// Line art -> clay ornament cutter + embossing plunger.
//
// Clay rules enforced automatically (fired sizes, all adjustable):
//   - silhouette parts narrower than minNeck (6 mm) get thickened
//   - relief lines thinner than minLine (1 mm) get thickened; specks dropped
//   - sharp silhouette tips get rounded; pinholes in the outline get filled
//   - hanging-hole tube placed at the top centre (or holeAt)
// Both parts are mirrored so they come out right after you flip them over to use.

import * as G from "./geom";
import type { Geom } from "./geom";
import { type Layer, type Part, stack } from "./mesh";
import * as R from "./raster";
import type { Mask } from "./raster";
import { type Picture, renderOrnament } from "./shade";
import { maskToRings } from "./trace";

export interface Options {
  /** total shrinkage, wet to final fire, e.g. 0.12 */
  shrink: number;
  /** finished ornament size, fired mm, on the `fit` axis */
  size: number;
  fit: "max" | "width" | "height";
  /** sticker border around the drawing, fired mm (0 = cut on the drawing's own outline) */
  border: number;
  // clay rules, fired mm
  minNeck: number;
  minLine: number;
  /** keep relief this far inside the cut edge */
  edgeMargin: number;
  /** only warn, change nothing */
  noAutofix: boolean;
  // clay
  /** green slab thickness */
  slab: number;
  reliefDepth: number;
  press: number;
  // cutter / plunger, green mm
  cutterHeight: number;
  wall: number;
  tip: number;
  taperHeight: number;
  flange: number;
  flangeThick: number;
  clearance: number;
  capThick: number;
  reliefDraft: number;
  // hanging hole
  /** green diameter, 0 = none */
  hole: number;
  /** fired mm from the lower-left of the ornament */
  holeAt: [number, number] | null;
  tubeWall: number;
}

export const DEFAULTS: Options = {
  shrink: 0.12, size: 70, fit: "max", border: 2.5,
  minNeck: 6, minLine: 1, edgeMargin: 0.8, noAutofix: false,
  slab: 6.35, reliefDepth: 1.2, press: 0.3,
  cutterHeight: 15, wall: 1.4, tip: 0.45, taperHeight: 5, flange: 4, flangeThick: 2,
  clearance: 0.4, capThick: 3, reliefDraft: 0.25,
  hole: 4, holeAt: null, tubeWall: 0.9,
};

/** A filled shape for the parts drawing in the preview. */
export interface Swatch { shape: Geom; fill: string; edge?: string }

export interface Ornament {
  name: string;
  /** fired mm */
  outline: Geom;
  relief: Geom;
  hole: [number, number] | null;
  cutter: Part;
  plunger: Part;
  firedMm: [number, number];
  greenMm: [number, number];
  lineMm: number;
  fixes: string[];
  warnings: string[];
  report: string;
  /** [bisque, glazed] */
  renders: [Picture, Picture];
  /** the green parts as used, seen from above, back to front */
  parts: Swatch[];
}

const f1 = (x: number): string => x.toFixed(1);
const f2 = (x: number): string => x.toFixed(2);
const g = (x: number): string => String(+x.toPrecision(6));

function autoHole(outline: Geom, holeD: number, tubeWall: number, margin: number): [number, number] | null {
  const [minx, miny, maxx, maxy] = G.bounds(outline);
  const need = G.buffer(outline, -(holeD / 2 + tubeWall + margin));
  if (!need.length) return null;
  const w = maxx - minx;
  const mid = G.intersection(need, G.box(minx + 0.2 * w, miny, maxx - 0.2 * w, maxy));
  let best: [number, number] | null = null;
  for (const ring of mid.length ? mid : need) {
    if (G.area([ring]) <= 0) continue;                             // shells only
    for (const p of ring) if (!best || p[1] > best[1]) best = p;
  }
  if (!best) return null;
  // a flat top has no single highest point; take the middle of it when the tube fits there
  const cx = (minx + maxx) / 2, y = best[1] - 0.3;
  return [G.contains(need, cx, y) ? cx : best[0], y];
}

function buildParts(outlineF: Geom, reliefF: Geom, holeF: [number, number] | null, a: Options): { cutter: Part; plunger: Part; green: Geom } {
  const k = 1 / (1 - a.shrink);
  const S = (shape: Geom): Geom => G.simplify(G.scale(shape, -k, k), 0.04);      // green size + mirror
  const green = S(outlineF), relief = S(reliefF);
  const hole: [number, number] | null = holeF ? [-holeF[0] * k, holeF[1] * k] : null;

  // cutter: flange, straight wall, then the wall stepping in to the cutting tip
  const ring = (w: number): Geom => G.band(green, w, 0.01);
  const straight = a.cutterHeight - a.flangeThick - a.taperHeight;
  const steps = Math.max(4, Math.floor(a.taperHeight / 0.2));
  const zs = Array.from({ length: steps + 1 }, (_, i) => a.flangeThick + straight + (a.taperHeight * i) / steps);
  const cut: Layer[] = [
    { shape: ring(a.wall + a.flange), z0: 0, z1: a.flangeThick },
    { shape: ring(a.wall), z0: a.flangeThick, z1: zs[0] },
  ];
  for (let i = 0; i < steps; i++) cut.push({ shape: ring(a.wall + ((a.tip - a.wall) * (i + 0.5)) / steps), z0: zs[i], z1: zs[i + 1] });
  const cutter = stack(cut);

  // plunger: cap, body, then relief layers (with draft) and the hole punch tube on the face
  const body = G.buffer(green, -a.clearance);
  const cap = G.buffer(green, a.wall + a.flange - 0.5);
  const faceH = a.slab - a.press;
  const zFace = a.capThick + a.cutterHeight - faceH;
  let r = G.intersection(relief, G.buffer(body, -0.8));
  let bored = (shape: Geom): Geom => shape, tube: Geom | null = null;
  if (hole) {
    const bore = G.circle(hole[0], hole[1], a.hole / 2, 256);
    const disc = G.circle(hole[0], hole[1], a.hole / 2 + a.tubeWall, 256);
    r = G.difference(r, G.buffer(disc, 0.8));
    bored = (shape) => G.difference(shape, bore);                  // the hole runs through every layer
    tube = bored(disc);
  }
  const plunge: Layer[] = [
    { shape: bored(cap), z0: 0, z1: a.capThick },
    { shape: bored(body), z0: a.capThick, z1: zFace },
  ];
  const n = Math.max(3, Math.floor(a.reliefDepth / 0.2));
  let z = zFace;
  for (let i = 0; i < n; i++) {
    const layer = G.unpinch(G.buffer(r, (-a.reliefDraft * (i + 0.5)) / n));
    if (!layer.length) break;
    const top = zFace + (a.reliefDepth * (i + 1)) / n;
    plunge.push({ shape: tube ? [...layer, ...tube] : layer, z0: z, z1: top });
    z = top;
  }
  if (tube) plunge.push({ shape: tube, z0: z, z1: Math.max(z, zFace + faceH + 0.3) });
  return { cutter, plunger: stack(plunge), green };
}

/** One drawing (dark pixels on an empty margin) -> everything for one ornament. */
export function forge(inkIn: Mask, name: string, a: Options): Ornament {
  const fixes: string[] = [], warnings: string[] = [];

  // ---- raster stage: scale so the finished ornament hits `size` on the `fit` axis
  const box = R.bbox(inkIn);
  if (!box) throw new Error("no dark pixels found; check the ink threshold");
  const inkW = box.x1 - box.x0 + 1, inkH = box.y1 - box.y0 + 1;
  const span = a.fit === "width" ? inkW : a.fit === "height" ? inkH : Math.max(inkW, inkH);
  const mmPerPx = (a.size - 2 * a.border) / span;
  if (!(mmPerPx > 0)) throw new Error("the border is wider than the ornament; make the size bigger or the border smaller");
  const px = (mm: number): number => mm / mmPerPx;
  // room for the border and the thickening to grow into
  let ink = R.pad(R.crop(inkIn, box.x0, box.y0, inkW, inkH), Math.ceil(px(a.border) + px(a.minNeck)) + 6);

  let lineMm = R.strokeWidth(ink) * mmPerPx;
  const target = a.minLine * 1.5;
  if (lineMm < a.minLine * 1.35 && !a.noAutofix) {
    ink = R.dilate(ink, Math.max(1, px((target - lineMm) / 2)));
    fixes.push(`lines thickened ${f2(lineMm)} -> ~${f2(target)} mm`);
    lineMm = target;
  } else if (lineMm < a.minLine) {
    warnings.push(`lines are ${f2(lineMm)} mm fired (< ${g(a.minLine)})`);
  }

  let sil = R.fillOutside(ink);
  if (a.border > 0) sil = R.dilate(sil, px(a.border));
  if (!a.noAutofix) {
    const t = R.thickenThin(sil, px(a.minNeck));
    sil = t.mask;
    if (t.count) fixes.push(`${t.count} thin silhouette part(s) thickened to ${g(a.minNeck)} mm`);
  }
  const soft = R.blur(R.toField(sil), Math.max(1, px(0.35)));
  for (let i = 0; i < sil.data.length; i++) sil.data[i] = soft.data[i] > 0.5 ? 1 : 0;

  // ---- vector stage
  let outline = G.clean(maskToRings(sil, mmPerPx));
  let relief = G.clean(maskToRings(ink, mmPerPx));
  if (!outline.length) throw new Error("nothing left of the drawing at this size");
  const [ox, oy] = G.bounds(outline);
  outline = G.translate(outline, -ox, -oy); relief = G.translate(relief, -ox, -oy);

  if (!a.noAutofix) {
    outline = G.opening(outline, (a.minNeck / 2) * 0.5);           // round sharp tips
    outline = G.solid(outline);                                    // fill pinholes
    const ps = G.pieces(outline).sort((p, q) => G.area(q) - G.area(p));
    if (!ps.length) throw new Error("the drawing is too thin to cut out at this size");
    if (ps.length > 1) {
      fixes.push(`${ps.length - 1} separate piece(s) dropped (ornament must be one piece)`);
      outline = ps[0];
    }
  } else {
    for (const p of G.thinSpots(outline, a.minNeck)) {
      const [cx, cy] = G.centroid(p);
      warnings.push(`silhouette < ${g(a.minNeck)} mm near (${cx.toFixed(0)},${cy.toFixed(0)})`);
    }
  }

  relief = G.intersection(relief, G.buffer(outline, -a.edgeMargin));
  if (!a.noAutofix) {
    const n0 = G.pieces(relief).length;
    relief = G.pieces(G.opening(relief, (a.minLine / 2) * 0.9)).filter((p) => G.area(p) > 2).flat();
    const n1 = G.pieces(relief).length;
    if (n1 < n0) fixes.push(`${n0 - n1} speck(s)/sub-${g(a.minLine)} mm sliver(s) removed from relief`);
  } else {
    for (const p of G.thinSpots(relief, a.minLine)) {
      const [cx, cy] = G.centroid(p);
      warnings.push(`relief < ${g(a.minLine)} mm near (${cx.toFixed(0)},${cy.toFixed(0)})`);
    }
  }

  // ---- hole
  const k = 1 / (1 - a.shrink);
  let hole: [number, number] | null = null;
  if (a.hole > 0) {
    if (a.holeAt) hole = a.holeAt;
    else {
      const gh = autoHole(G.scale(outline, k, k), a.hole, a.tubeWall, a.clearance + 1);
      hole = gh && [gh[0] / k, gh[1] / k];
    }
    if (!hole) warnings.push("no room for hanging-hole tube");
  }

  // ---- 3D
  const { cutter, plunger, green } = buildParts(outline, relief, hole, a);
  if (!(cutter.watertight && plunger.watertight)) warnings.push("a mesh is not watertight; run it through your slicer's repair");

  const renders = renderOrnament(outline, relief, hole, a.hole * (1 - a.shrink), a);

  // the green parts as used (un-mirrored back for readability)
  const used = G.scale(green, -1, 1);
  const parts: Swatch[] = [
    { shape: G.difference(G.buffer(used, a.wall + a.flange), used), fill: "#9fb4c7", edge: "#4a5d70" },
    { shape: G.buffer(used, -a.clearance), fill: "#f1e6d4", edge: "#8a6a4a" },
    { shape: G.intersection(G.scale(relief, k, k), G.buffer(used, -a.clearance - 0.8)), fill: "#5b4636" },
  ];
  if (hole) {
    parts.push({ shape: G.circle(hole[0] * k, hole[1] * k, a.hole / 2 + a.tubeWall, 64), fill: "#5b4636" });
    parts.push({ shape: G.circle(hole[0] * k, hole[1] * k, a.hole / 2, 64), fill: "#ffffff" });
  }

  const [, , fw, fh] = G.bounds(outline);
  const size3 = (p: Part): string => `${f1(p.size[0])} x ${f1(p.size[1])} x ${f1(p.size[2])} mm  watertight=${p.watertight ? "yes" : "no"}`;
  const lines = [
    name,
    `fired      ${f1(fw)} x ${f1(fh)} mm   (${f2(fw / 25.4)} x ${f2(fh / 25.4)} in)`,
    `green      ${f1(fw * k)} x ${f1(fh * k)} mm   (shrink ${(a.shrink * 100).toFixed(1)}%)`,
    `lines      ${f2(lineMm)} mm fired`,
    "hole       " + (hole ? `${f1(a.hole * (1 - a.shrink))} mm fired at (${f1(hole[0])}, ${f1(hole[1])})` : "none"),
    `cutter     ${size3(cutter)}`,
    `plunger    ${size3(plunger)}`,
    ...fixes.map((f) => `fix        ${f}`),
    ...warnings.map((w) => `WARNING    ${w}`),
  ];
  return {
    name, outline, relief, hole, cutter, plunger,
    firedMm: [fw, fh], greenMm: [fw * k, fh * k], lineMm, fixes, warnings,
    report: lines.join("\n") + "\n", renders, parts,
  };
}

/** Split a sheet into separate drawings, in reading order. Ink closer than gapPx counts as one
 *  drawing; blobs smaller than minFrac of the biggest are ignored. */
export function findDrawings(ink: Mask, gapPx: number, minFrac: number): Mask[] {
  const sil = R.fillOutside(ink);
  const { labels, blobs } = R.components(R.dilate(sil, gapPx / 2));
  const size = new Float64Array(blobs.length), inked = new Uint8Array(blobs.length);
  for (let i = 0; i < labels.length; i++) {
    if (sil.data[i]) size[labels[i]]++;
    if (ink.data[i]) inked[labels[i]] = 1;
  }
  let found = blobs.map((b, i) => ({ ...b, i })).filter((b) => b.i > 0 && inked[b.i]);
  if (!found.length) return [];
  const biggest = Math.max(...found.map((b) => size[b.i]));
  found = found.filter((b) => size[b.i] >= biggest * minFrac);
  // reading order: group into rows by vertical centre, then left to right
  found.sort((p, q) => p.y - q.y);
  const rows: { top: number; bot: number; items: typeof found }[] = [];
  for (const b of found) {
    const cy = b.y + b.h / 2;
    const row = rows.find((r) => r.top <= cy && cy <= r.bot);
    if (row) row.items.push(b);
    else rows.push({ top: b.y, bot: b.y + b.h, items: [b] });
  }
  return rows.flatMap((r) => r.items.sort((p, q) => p.x - q.x)).map((b) => {
    const out = R.mask(b.w, b.h);
    for (let y = 0; y < b.h; y++) {
      for (let x = 0; x < b.w; x++) {
        const j = (b.y + y) * ink.w + b.x + x;
        out.data[y * b.w + x] = labels[j] === b.i && ink.data[j] ? 1 : 0;
      }
    }
    return R.pad(out, 4);
  });
}

/** A shape as a standalone SVG, sized in millimetres. */
export function toSvg(shape: Geom): string {
  const [, , maxx, maxy] = shape.length ? G.bounds(shape) : [0, 0, 0, 0];
  const W = maxx + 1, H = maxy + 1;
  const d = shape.map((r) => "M" + r.map(([x, y]) => `${x.toFixed(3)},${(H - y).toFixed(3)}`).join(" L") + " Z").join(" ");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W.toFixed(2)}mm" height="${H.toFixed(2)}mm" ` +
    `viewBox="0 0 ${W.toFixed(3)} ${H.toFixed(3)}"><path fill="black" fill-rule="evenodd" d="${d}"/></svg>\n`;
}
