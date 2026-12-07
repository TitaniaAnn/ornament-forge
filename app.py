"""
ornament forge web: upload line-art PNG -> clay ornament cutter + plunger STLs.

    pip install -r requirements.txt
    uvicorn app:app --reload          # http://localhost:8000

Jobs run in a small thread pool; the page polls /api/jobs/{id}.
Job folders live under $FORGE_DATA (default ./jobs) and are deleted after
$FORGE_TTL_HOURS (default 24).
"""
import os, shutil, threading, time, uuid, zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

import ornament_forge as forge

DATA = Path(os.environ.get("FORGE_DATA", "jobs")).resolve()
TTL = float(os.environ.get("FORGE_TTL_HOURS", 24)) * 3600
MAX_UPLOAD = 15 * 1024 * 1024
DATA.mkdir(parents=True, exist_ok=True)

app = FastAPI(title="ornament forge")
pool = ThreadPoolExecutor(max_workers=int(os.environ.get("FORGE_WORKERS", 2)))
jobs: dict[str, dict] = {}
lock = threading.Lock()

# form field -> (argparse dest, type, min, max)
PARAMS = {
    "shrink": ("shrink", float, 0.0, 0.3),
    "size": ("size", float, 20, 200),
    "fit": ("fit", str, None, None),
    "split": ("split", bool, None, None),
    "gap": ("gap", float, 0.1, 20),
    "border": ("border", float, 0, 10),
    "slab": ("slab", float, 2, 20),
    "relief_depth": ("relief_depth", float, 0.3, 4),
    "hole": ("hole", float, 0, 10),
    "min_neck": ("min_neck", float, 2, 20),
    "min_line": ("min_line", float, 0.3, 5),
    "clearance": ("clearance", float, 0.1, 1.5),
    "no_autofix": ("no_autofix", bool, None, None),
    "threshold": ("threshold", int, 1, 254),
}


def cleanup():
    now = time.time()
    for d in DATA.iterdir():
        if d.is_dir() and now - d.stat().st_mtime > TTL:
            shutil.rmtree(d, ignore_errors=True)
            jobs.pop(d.name, None)


def set_job(jid, **kw):
    with lock:
        jobs[jid].update(kw)


def work(jid, a):
    jdir = DATA / jid
    try:
        def progress(done, total, name):
            set_job(jid, done=done, total=total, current=name)
        results = forge.run(a, progress)
        out = []
        for r in results:
            if "error" in r:
                out.append({"name": r["name"], "error": r["error"]})
                continue
            rel = Path(r["outdir"]).relative_to(jdir)
            n = r["name"]
            out.append({k: r[k] for k in ("name", "fired_mm", "green_mm", "cutter_mm", "plunger_mm",
                                          "hole_mm", "fixes", "warnings")} | {
                "files": {kind: f"/api/jobs/{jid}/files/{rel}/{n}_{kind}"
                          for kind in ("preview.png", "cutter.stl", "plunger.stl",
                                       "outline.svg", "relief.svg", "report.txt")}})
        zpath = jdir / "ornaments.zip"
        with zipfile.ZipFile(zpath, "w", zipfile.ZIP_DEFLATED) as z:
            for f in (jdir / "out").rglob("*"):
                if f.is_file():
                    z.write(f, f.relative_to(jdir / "out"))
        contact = next((jdir / "out").glob("*_contact_sheet.png"), None)
        set_job(jid, status="done", results=out, zip=f"/api/jobs/{jid}/files/ornaments.zip",
                contact=f"/api/jobs/{jid}/files/out/{contact.name}" if contact else None)
    except SystemExit as e:
        set_job(jid, status="error", error=str(e))
    except Exception as e:
        set_job(jid, status="error", error=f"{type(e).__name__}: {e}")


@app.post("/api/process")
async def process(
    file: UploadFile = File(...),
    shrink: float = Form(...), size: float = Form(70), fit: str = Form("max"),
    split: bool = Form(False), gap: float = Form(1.5), border: float = Form(2.5),
    slab: float = Form(6.35), relief_depth: float = Form(1.2), hole: float = Form(4.0),
    min_neck: float = Form(6.0), min_line: float = Form(1.0), clearance: float = Form(0.4),
    no_autofix: bool = Form(False), threshold: int = Form(128),
):
    cleanup()
    data = await file.read()
    if len(data) > MAX_UPLOAD:
        raise HTTPException(413, "image over 15 MB")
    if not data[:8].startswith(b"\x89PNG") and not data[:3] == b"\xff\xd8\xff":
        raise HTTPException(415, "upload a PNG or JPEG")
    if fit not in ("max", "width", "height"):
        raise HTTPException(422, "fit must be max, width or height")
    given = locals()
    for field, (_, typ, lo, hi) in PARAMS.items():
        v = given[field]
        if lo is not None and not (lo <= v <= hi):
            raise HTTPException(422, f"{field} must be between {lo} and {hi}")

    jid = uuid.uuid4().hex[:12]
    jdir = DATA / jid
    (jdir / "out").mkdir(parents=True)
    stem = "".join(c for c in Path(file.filename or "drawing").stem if c.isalnum() or c in "-_")[:40] or "drawing"
    src = jdir / f"{stem}{'.png' if data[:4] == b'\x89PNG' else '.jpg'}"
    src.write_bytes(data)

    a = forge.build_parser().parse_args([str(src), "--shrink", str(shrink), "--out", str(jdir / "out")])
    for field, (dest, _, _, _) in PARAMS.items():
        setattr(a, dest, given[field])

    with lock:
        jobs[jid] = {"id": jid, "status": "running", "done": 0, "total": None, "current": None}
    pool.submit(work, jid, a)
    return {"id": jid}


@app.get("/api/jobs/{jid}")
def job_status(jid: str):
    with lock:
        j = jobs.get(jid)
    if not j:
        raise HTTPException(404, "job not found (jobs expire after a day)")
    return JSONResponse(j)


@app.get("/api/jobs/{jid}/files/{path:path}")
def job_file(jid: str, path: str):
    base = (DATA / jid).resolve()
    f = (base / path).resolve()
    if base not in f.parents or not f.is_file():
        raise HTTPException(404)
    media = {".stl": "model/stl", ".svg": "image/svg+xml", ".png": "image/png",
             ".txt": "text/plain", ".zip": "application/zip"}.get(f.suffix, "application/octet-stream")
    inline = f.suffix in (".png", ".svg", ".txt")
    return FileResponse(f, media_type=media, filename=None if inline else f.name)


app.mount("/", StaticFiles(directory=Path(__file__).parent / "static", html=True), name="static")
