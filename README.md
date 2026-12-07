# ornament forge

Line-art PNG or JPEG in, clay ornament cutter + embossing plunger STLs out.

Drop in a drawing (or a sheet of drawings with "split" on), set your clay's shrinkage and the finished size, and get per drawing:

- `cutter.stl`: tapered cutting wall with a press flange. Print flange-down.
- `plunger.stl`: embosses the lines and punches the hanging hole in one press. The cap rests on the cutter flange, so every press hits the same depth. Print cap-down.
- `outline.svg` / `relief.svg` in fired mm
- a preview of the fired piece (bisque and underglaze-wash) plus the parts as seen in use
- a 3D viewer in the browser, and a zip of everything

Both STLs are mirrored so the ornament comes out right after you flip them over to use.

## run it

```
pip install -r requirements.txt
uvicorn app:app --reload
# http://localhost:8000
```

or

```
docker build -t ornament-forge .
docker run -p 8000:8000 -v forge-data:/data ornament-forge
```

Try it with `examples/sample_sheet.png` (12 drawings, split on).

The CLI still works on its own: `python3 ornament_forge.py drawing.png --shrink 0.12 --size 70 [--split]`.

## clay rules it enforces (fired sizes, all adjustable)

- silhouette parts narrower than 6 mm (legs, tails) get thickened; corners are left alone
- lines under 1 mm get thickened to 1.5 mm; specks get dropped
- sharp tips rounded, pinholes in the outline filled, stray separate pieces dropped
- hanging hole at the highest point in the middle 60% of the width that fits the punch tube

"warn only" turns all of that off and reports problems instead.

## config

| env | default | |
|---|---|---|
| `FORGE_DATA` | `./jobs` | where job folders go |
| `FORGE_TTL_HOURS` | `24` | job folders older than this get deleted on the next upload |
| `FORGE_WORKERS` | `2` | uploads processed at the same time |

A 12-drawing sheet takes about 5 seconds on one core and peaks around 150 MB. Running jobs live in memory, so restarting the server forgets them; finished jobs are read back from disk until the TTL.

## how it stays fast

- Cutter and plunger are stacks of flat layers, so the mesh is built straight from the 2D outlines: one wall per outline, one triangulated ledge wherever the outline changes. No 3D booleans. Every mesh is checked to be a closed solid of the expected volume, and anything that fails (say, a `--hole-at` that hangs over the edge) falls back to a boolean union.
- The STL writer and the preview are plain numpy/OpenCV/Pillow. No trimesh, scipy or matplotlib in the image.
- The fired-piece render is computed once and reused for bisque, wash and the contact sheet.
- The zip is built the first time someone downloads it. STLs go to the 3D viewer gzipped, about a third of the size.

The 3D viewer loads three.js from cdn.jsdelivr.net when you open it. Everything else works offline.

## deploy

**Cloudflare Containers** (Workers Paid plan): from the repo root, `npm i `cd cloudflare && npm i && npx wrangler deploy``cd cloudflare && npm i && npx wrangler deploy` npx wrangler deploy`. This is the setup the app is tuned for:

- The page itself (`static/`) is served from Cloudflare's edge as Worker static assets, so it opens instantly even when the container is asleep. Only `/api/*` reaches the container.
- The page pings `/api/health` as it loads, which starts the container while you're still picking a file. The server answers as soon as it's listening and imports the geometry libraries in the background.
- Runs on `standard-1` (1/2 vCPU, 4 GiB) with one worker. Expect roughly 10 seconds for a 12-drawing sheet. Memory is no longer the constraint, so a smaller instance type works if you'd trade speed for cost.
- Container disk resets when it sleeps (30 min idle), so finished files don't persist past that.
- Uses the `durable_object` scheduling policy (public beta; the old default policy is deprecated). The image is named in `wrangler.jsonc`, and the Durable Object in `cloudflare/src/index.ts` picks the instance size, starts the container, waits for `/api/health` and sets the sleep timeout itself. There is no `@cloudflare/containers` dependency; that package is deprecated and doesn't support this policy.

The config follows Cloudflare's Containers docs and passes `wrangler deploy --dry-run`, but it hasn't been deployed yet. A scheduling policy can't be changed after the first deploy, so this is the time to pick it.

**Fly.io**: `fly launch --no-deploy`, `fly volumes create forge_data --size 1 --region ord`, `fly deploy`, `fly scale count 1`. Config is in `fly.toml`.

**Cloudflare Tunnel** (free, runs on your own machine): `uvicorn app:app` then `cloudflared tunnel --url http://localhost:8000`.

Keep it at one instance on every host: job status lives in memory.

Before sharing the URL publicly, add auth. Anyone with the link can currently upload and use your CPU.
