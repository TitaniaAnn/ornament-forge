// The preview picture for each ornament (two fired views and the green parts), and the
// contact sheet for a whole sheet of drawings. Drawn on a canvas, saved as PNG.

import type { Options, Swatch } from "./engine/forge";
import type { Picture } from "./engine/shade";

type Done = Extract<import("./protocol").Result, { ok: true }>;

const FONT = "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";

function blank(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, w, h);
  ctx.imageSmoothingQuality = "high";
  return [c, ctx];
}

export function toCanvas(p: Picture): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = p.w; c.height = p.h;
  c.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(p.rgba), p.w, p.h), 0, 0);
  return c;
}

/** Draw `img` as large as fits in w x h, centred on (cx, cy). */
function paste(ctx: CanvasRenderingContext2D, img: HTMLCanvasElement, w: number, h: number, cx: number, cy: number): void {
  const s = Math.min(w / img.width, h / img.height), dw = img.width * s, dh = img.height * s;
  ctx.drawImage(img, cx - dw / 2, cy - dh / 2, dw, dh);
}

/** Centred lines of text, top at y. */
function label(ctx: CanvasRenderingContext2D, x: number, y: number, text: string, size: number, colour: string): void {
  ctx.font = `${size}px ${FONT}`; ctx.fillStyle = colour; ctx.textAlign = "center"; ctx.textBaseline = "top";
  text.split("\n").forEach((line, i) => ctx.fillText(line, x, y + i * (size + 6)));
}

export function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/)) {
    if (line && line.length + 1 + word.length > width) { out.push(line); line = word; } else line = line ? `${line} ${word}` : word;
  }
  if (line) out.push(line);
  return out;
}

function drawParts(ctx: CanvasRenderingContext2D, parts: Swatch[], x0: number, x1: number, top: number, bot: number): void {
  let bb = [Infinity, Infinity, -Infinity, -Infinity];
  for (const ring of parts[0].shape) {
    for (const [x, y] of ring) bb = [Math.min(bb[0], x), Math.min(bb[1], y), Math.max(bb[2], x), Math.max(bb[3], y)];
  }
  bb = [bb[0] - 3, bb[1] - 3, bb[2] + 3, bb[3] + 3];
  const s = Math.min((x1 - x0) / (bb[2] - bb[0]), (bot - top) / (bb[3] - bb[1]));
  const ox = (x0 + x1) / 2 - ((bb[0] + bb[2]) / 2) * s, oy = (top + bot) / 2 + ((bb[1] + bb[3]) / 2) * s;
  for (const part of parts) {
    ctx.beginPath();
    for (const ring of part.shape) {
      ring.forEach(([x, y], i) => (i ? ctx.lineTo(ox + x * s, oy - y * s) : ctx.moveTo(ox + x * s, oy - y * s)));
      ctx.closePath();
    }
    ctx.fillStyle = part.fill; ctx.fill("evenodd");
    if (part.edge) { ctx.strokeStyle = part.edge; ctx.lineWidth = 1; ctx.stroke(); }
  }
}

const png = (c: HTMLCanvasElement): Promise<Blob> =>
  new Promise((ok, no) => c.toBlob((b) => (b ? ok(b) : no(new Error("couldn't encode the preview"))), "image/png"));

/** `shot` is a 3D picture of the printed parts; without one the page has three panels instead of four. */
export function preview(r: Done, renders: HTMLCanvasElement[], a: Options, shot: HTMLCanvasElement | null): Promise<Blob> {
  const W = 1700, H = 750, top = 78, bot = 672, pad = 20, size = shot ? 15 : 17;
  const [c, ctx] = blank(W, H);
  const weights = shot ? [1, 1, 1.1, 1.5] : [1, 1, 1.15], total = weights.reduce((x, y) => x + y, 0);
  const xs = [pad];
  for (const w of weights) xs.push(xs[xs.length - 1] + ((W - 2 * pad) * w) / total);
  const mid = weights.map((_, i) => (xs[i] + xs[i + 1]) / 2);
  const [fw, fh] = r.firedMm;
  ["bisque", "underglaze wash + clear"].forEach((title, i) => {
    paste(ctx, renders[i], xs[i + 1] - xs[i] - pad, bot - top, mid[i], (top + bot) / 2);
    label(ctx, mid[i], 16, `fired, ${title}\n${fw.toFixed(0)} x ${fh.toFixed(0)} mm (${(fw / 25.4).toFixed(1)} x ${(fh / 25.4).toFixed(1)} in)`, size, "#000");
  });
  drawParts(ctx, r.parts, xs[2] + pad / 2, xs[3] - pad / 2, top, bot);
  const ce = r.cutterMm, sizes = `cutter ${ce[0].toFixed(0)} x ${ce[1].toFixed(0)} x ${ce[2].toFixed(0)} mm, plunger ${r.plungerMm[2].toFixed(1)} mm tall`;
  if (shot) {
    label(ctx, mid[2], 16, "green parts\nseen from above in use", size, "#000");
    paste(ctx, shot, xs[4] - xs[3] - pad, bot - top, mid[3], (top + bot) / 2);
    label(ctx, mid[3], 16, `the printed cutter and plunger\n${sizes}`, size, "#000");
  } else {
    label(ctx, mid[2], 16, `green parts, seen from above in use\n${sizes}`, size, "#000");
  }
  let note = `${r.name}  |  shrink ${Math.round(a.shrink * 100)}%  |  slab ${a.slab} mm  |  emboss ${a.reliefDepth} mm`;
  if (r.fixes.length) note += "\n" + wrap("auto-fixes: " + r.fixes.join("; "), 190).join("\n");
  label(ctx, W / 2, bot + 16, note, 14, "#444");
  return png(c);
}

export function contactSheet(items: { name: string; img: HTMLCanvasElement; dims: string }[]): Promise<Blob> {
  const n = items.length, cols = Math.min(4, n), rows = Math.ceil(n / cols), cw = 380, ch = 420, head = 58;
  const [c, ctx] = blank(cols * cw, rows * ch);
  items.forEach(({ name, img, dims }, j) => {
    const cx = ((j % cols) + 0.5) * cw, y0 = Math.floor(j / cols) * ch;
    paste(ctx, img, cw - 30, ch - head - 12, cx, y0 + head + (ch - head) / 2 - 6);
    label(ctx, cx, y0 + 10, `${name}\n${dims}`, 15, "#000");
  });
  return png(c);
}
