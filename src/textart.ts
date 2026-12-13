// Words in a shape, drawn as the line art the forge already understands: the shape's line
// becomes the ornament's outline and the letters become the embossed relief.

export const SHAPES = ["circle", "oval", "square", "hexagon", "heart", "star", "tree"] as const;
export type Shape = (typeof SHAPES)[number];

/** Lettering choices. These are font stacks, so the exact face depends on the device. */
export const FONTS = {
  bold: '800 100px system-ui, "Segoe UI", "Helvetica Neue", Arial, sans-serif',
  rounded: '700 100px ui-rounded, "Arial Rounded MT Bold", "Nunito", system-ui, sans-serif',
  serif: '700 100px Georgia, "Times New Roman", serif',
  script: '400 100px "Snell Roundhand", "Segoe Script", "Brush Script MT", cursive',
  typewriter: '700 100px "Courier New", Courier, monospace',
} as const;
export type Font = keyof typeof FONTS;

const SIDE = 1400, UNIT = 620, LINE = 22;
/** Letters shorter than this many pixels would fire too small to read. */
const MIN_PX = 64;

/** The shape in unit coordinates: x and y from -1 to 1, y down. */
function path(shape: Shape): Path2D {
  const p = new Path2D();
  const poly = (pts: [number, number][]): void => { pts.forEach(([x, y], i) => (i ? p.lineTo(x, y) : p.moveTo(x, y))); p.closePath(); };
  if (shape === "circle") p.arc(0, 0, 1, 0, Math.PI * 2);
  else if (shape === "oval") p.ellipse(0, 0, 1, 0.72, 0, 0, Math.PI * 2);
  else if (shape === "square") p.roundRect(-1, -1, 2, 2, 0.2);
  else if (shape === "hexagon") poly([0, 1, 2, 3, 4, 5].map((i) => [Math.cos((i * Math.PI) / 3), Math.sin((i * Math.PI) / 3) ]));
  else if (shape === "star") {
    poly(Array.from({ length: 10 }, (_, i) => {
      const r = i % 2 ? 0.56 : 1, t = -Math.PI / 2 + (i * Math.PI) / 5;
      return [r * Math.cos(t), r * Math.sin(t) + 0.05];
    }));
  } else if (shape === "heart") {
    p.moveTo(0, -0.55);
    p.bezierCurveTo(0.25, -1.05, 1.05, -0.95, 1, -0.3);
    p.bezierCurveTo(0.97, 0.25, 0.4, 0.6, 0, 1);
    p.bezierCurveTo(-0.4, 0.6, -0.97, 0.25, -1, -0.3);
    p.bezierCurveTo(-1.05, -0.95, -0.25, -1.05, 0, -0.55);
    p.closePath();
  } else {
    const right: [number, number][] = [[0, -1], [0.46, -0.4], [0.26, -0.4], [0.7, 0.14], [0.44, 0.14], [0.92, 0.74], [0.17, 0.74], [0.17, 1]];
    poly([...right, ...right.slice(1).reverse().map(([x, y]) => [-x, y] as [number, number])]);
  }
  return p;
}

export interface Art { canvas: HTMLCanvasElement; /** false when the words had to be drawn too small to fire legibly */ fits: boolean }

/** Draws the shape with the words fitted inside it, black on white. `hole` keeps the top clear for the hanging hole. */
export function textArt(text: string, shape: Shape, font: Font, hole: boolean): Art {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = SIDE;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, SIDE, SIDE);
  const outline = path(shape);
  ctx.translate(SIDE / 2, SIDE / 2);

  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  ctx.font = FONTS[font];
  const widths = lines.map((l) => ctx.measureText(l).width / 100);    // per pixel of font size
  const pad = (LINE * 1.6) / UNIT, top = hole ? -0.62 : -1;
  const inside = (x: number, y: number): boolean => {
    if (y < top) return false;
    ctx.save();
    ctx.scale(UNIT, UNIT);                                             // the path is in unit coordinates, the point in pixels
    const hit = ctx.isPointInPath(outline, x * UNIT + SIDE / 2, y * UNIT + SIDE / 2);
    ctx.restore();
    return hit;
  };
  /** Do the lines, at this size and centred on this height, stay inside the shape? */
  const ok = (size: number, cy: number): boolean => lines.every((_, i) => {
    const lh = (size * 1.12) / UNIT, half = (widths[i] * size) / UNIT / 2 + pad;
    const y = cy + (i - (lines.length - 1) / 2) * lh;
    const tall = lh / 2 + pad / 2;                                     // a grid over the line's box: shapes have notches
    for (let v = -1; v <= 1; v += 0.25) for (let f = -1; f <= 1; f += 0.25) if (!inside(f * half, y + v * tall)) return false;
    return true;
  });
  let size = 0, at = 0;
  for (let cy = -0.3; cy <= 0.5; cy += 0.05) {
    let lo = 0, hi = 700;
    while (hi - lo > 2) { const mid = (lo + hi) / 2; if (ok(mid, cy)) lo = mid; else hi = mid; }
    if (lo > size + 1) { size = lo; at = cy; }
  }
  const fits = !lines.length || size >= MIN_PX;
  size = Math.max(size, MIN_PX / 2);

  ctx.save();
  ctx.scale(UNIT, UNIT);
  ctx.lineWidth = LINE / UNIT;
  ctx.lineJoin = "round";
  ctx.strokeStyle = "#000";
  ctx.stroke(outline);
  ctx.restore();
  ctx.font = FONTS[font].replace("100px", `${size}px`);
  ctx.fillStyle = "#000";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  lines.forEach((l, i) => ctx.fillText(l, 0, at * UNIT + (i - (lines.length - 1) / 2) * size * 1.12));
  return { canvas, fits };
}
