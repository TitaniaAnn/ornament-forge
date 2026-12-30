# ornament forge

Line-art PNG or JPEG in, clay ornament cutter + embossing plunger STLs out. It runs entirely in the browser: the drawing is never uploaded, and there's no server to keep alive.

Drop in a drawing (or a sheet of drawings with "split" on), or switch to "words in a shape", type a few words and pick a circle, oval, square, hexagon, heart, star or tree. Then set your clay's shrinkage and the finished size, and get per drawing:

- `cutter.stl`: tapered cutting wall with a press flange. Print flange-down.
- `plunger.stl`: embosses the lines and punches the hanging hole in one press. The cap rests on the cutter flange, so every press hits the same depth. Print cap-down.
- `outline.svg` / `relief.svg` in fired mm
- a preview of the fired piece (bisque and underglaze-wash), the parts as seen in use, and a 3D picture of the printed cutter and plunger
- a 3D viewer, and a zip of everything with a report per drawing

Both STLs are mirrored so the ornament comes out right after you flip them over to use.

## run it

```
npm install
npm run dev      # http://localhost:5173
npm test
npm run build    # static site in dist/
```

Try it with `examples/sample_sheet.png` (12 drawings, split on). That sheet takes about 8 seconds in Chrome on a laptop.

## clay rules it enforces (fired sizes, all adjustable)

- silhouette parts narrower than 6 mm (legs, tails) get thickened; corners are left alone
- lines under 1 mm get thickened to 1.5 mm; specks get dropped
- sharp tips rounded, pinholes in the outline filled, stray separate pieces dropped
- hanging hole (switch it off for magnets) at the highest point in the middle 60% of the width that fits the punch tube

"warn only" turns all of that off and reports problems instead.

## how it's put together

- `src/engine/` is the forge, with no DOM in it, so it runs the same in a Web Worker and in the tests.
  - `raster.ts`: ink mask from pixels, exact distance transform for round-brush grow/shrink, flood fill, blobs, pen width, blur.
  - `trace.ts`: mask to outlines, simplified.
  - `geom.ts`: 2D offsets and booleans (Clipper2, through the `manifold-3d` WASM build).
  - `mesh.ts`: cutter and plunger are stacks of flat layers, so the mesh is built straight from the 2D outlines: one wall per outline, one triangulated ledge wherever the outline changes. Every mesh is checked to be a closed solid of the expected volume; anything that fails falls back to a boolean union.
  - `shade.ts`: the fired-piece pictures.
  - `forge.ts`: the clay rules, the part design, sheet splitting, the report.
- `src/worker.ts` runs a job off the main thread and posts each ornament back as it finishes.
- `src/main.ts`, `preview.ts`, `viewer.ts`, `zip.ts`: the page, the preview PNG and contact sheet (canvas), the 3D viewer (three.js, loaded when first opened), and the zip (built when you click).

## deploy

The build is a static folder (`dist/`), deployed as a Cloudflare Worker with static assets only, which the free plan covers. `wrangler.jsonc` points the Worker at `dist/` and runs `npm run build` itself, so the Cloudflare Git build only needs the deploy command `npx wrangler deploy`.

## the Python CLI

The original command-line version is in `tools/`. It makes the same parts:

```
pip install -r tools/requirements.txt
python3 tools/ornament_forge.py drawing.png --shrink 0.12 --size 70 [--split]
```
