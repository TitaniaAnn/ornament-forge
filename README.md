# ornament forge

Line-art PNG in, clay ornament cutter + embossing plunger STLs out.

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
| `FORGE_WORKERS` | `2` | drawings processed in parallel jobs |

A 12-drawing sheet takes about 2 minutes on one worker. Jobs live in memory, so restarting the server forgets running jobs (finished files stay on disk until the TTL).

The 3D viewer loads three.js from cdn.jsdelivr.net when you open it. Everything else works offline.

## deploy

**Fly.io**: `fly launch --no-deploy`, `fly volumes create forge_data --size 1 --region ord`, `fly deploy`, `fly scale count 1`. Config is in `fly.toml` (2 GB: a 12-drawing sheet peaks around 930 MB per job).

**Cloudflare Containers** (Workers Paid plan): `cd cloudflare && npm i && npx wrangler deploy`. Runs on `standard-1` (4 GiB, 1/2 vCPU) with one worker. Container disk resets when it sleeps (30 min idle), so finished files don't persist past that. Check `wrangler.jsonc` against Cloudflare's Containers docs before the first deploy; it hasn't been deployed yet.

**Cloudflare Tunnel** (free, runs on your own machine): `uvicorn app:app` then `cloudflared tunnel --url http://localhost:8000`.

Keep it at one instance on every host: job status lives in memory.

Before sharing the URL publicly, add auth. Anyone with the link can currently upload and use your CPU.
