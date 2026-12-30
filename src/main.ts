// The page: pick a drawing, set the clay options, hand the pixels to a worker, show what comes back.
// Nothing is uploaded anywhere; the files exist only as blobs in this tab.

import { spawn } from "./spawn";
import "./style.css";
import { DEFAULTS, type Options } from "./engine/forge";
import { contactSheet, preview, toCanvas } from "./preview";
import type { Job, Reply, Result } from "./protocol";
import { type Font, type Shape, textArt } from "./textart";
import { type Viewer, snapshot, view } from "./viewer";
import { type Entry, zip } from "./zip";

type Done = Extract<Result, { ok: true }>;
/** A finished ornament with its downloads. */
interface Made { r: Done; preview: Blob; glazed: HTMLCanvasElement; urls: Record<string, string> }

const $ = <T extends HTMLElement = HTMLElement>(s: string): T => document.querySelector<T>(s)!;
const form = $<HTMLFormElement>("#form"), fileIn = $<HTMLInputElement>("#file"), drop = $("#drop"), go = $<HTMLButtonElement>("#go");
const grid = $("#grid"), modal = $("#modal"), stage = $("#mStage");

/** Longest side handed to the forge. Bigger scans gain nothing and cost time. */
const MAX_SIDE = 2400;

let mode: "drawing" | "text" = "drawing";
let file: File | null = null;
let thumb = "";
let worker: Worker | null = null;
let made: Made[] = [];
let base = "ornament";
let sheet: Blob | null = null;
let urls: string[] = [];

const esc = (s: unknown): string =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
function status(msg: string, kind?: "err" | "ok"): void {
  const s = $("#status");
  s.innerHTML = msg;
  s.style.color = kind === "err" ? "var(--err)" : kind === "ok" ? "var(--ok)" : "";
}
const bar = (f: number): void => { $("#bar div").style.width = `${Math.round(f * 100)}%`; };
function fail(m: string): void {
  status(`something broke: ${esc(m)}`, "err");
  $("#bar").hidden = true;
  worker?.terminate();
  worker = null;
  ready();
}
const url = (b: Blob): string => { const u = URL.createObjectURL(b); urls.push(u); return u; };

// ---------- choosing a drawing
drop.onclick = () => fileIn.click();
fileIn.onchange = () => pick(fileIn.files?.[0]);
for (const e of ["dragenter", "dragover"]) drop.addEventListener(e, (ev) => { ev.preventDefault(); drop.classList.add("over"); });
for (const e of ["dragleave", "drop"]) drop.addEventListener(e, (ev) => { ev.preventDefault(); drop.classList.remove("over"); });
drop.addEventListener("drop", (ev) => pick(ev.dataTransfer?.files[0]));
document.addEventListener("paste", (ev) => {
  const f = [...(ev.clipboardData?.files ?? [])].find((x) => x.type.startsWith("image/"));
  if (f) pick(f);
});

function pick(f: File | undefined): void {
  if (!f || !(/image\/(png|jpe?g)/.test(f.type) || /\.(png|jpe?g)$/i.test(f.name))) { status("that's not a PNG or JPEG.", "err"); return; }
  file = f;
  if (thumb) URL.revokeObjectURL(thumb);
  thumb = URL.createObjectURL(f);
  $("#dropMsg").innerHTML = `<img src="${thumb}" alt=""><small>${esc(f.name)} · click to change</small>`;
  go.disabled = false;
  status("");
}

// ---------- or words in a shape
const words = $<HTMLTextAreaElement>("#words"), shapeIn = $<HTMLSelectElement>("#shape"), fontIn = $<HTMLSelectElement>("#font");
const txtFile = $<HTMLInputElement>("#txtFile"), holeOn = $<HTMLInputElement>("#holeOn");
const hasWords = (): boolean => words.value.trim() !== "";
function ready(): void { go.disabled = !!worker || (mode === "text" ? !hasWords() : !file); }

const art = (): ReturnType<typeof textArt> =>
  textArt(words.value, shapeIn.value as Shape, fontIn.value as Font, holeOn.checked);
function drawWords(): void {
  const a = art();
  $("#textPv").replaceChildren(a.canvas);
  ready();
  if (!worker) status(a.fits ? "" : "too many words for this shape; the letters would fire too small to read.", a.fits ? undefined : "err");
}
for (const el of [words, shapeIn, fontIn]) el.addEventListener("input", () => { if (mode === "text") drawWords(); });
holeOn.onchange = () => {
  $("#holeRow").hidden = !holeOn.checked;
  if (mode === "text") drawWords();                                  // the words use the room the hole leaves
};
$("#loadTxt").onclick = (ev) => { ev.preventDefault(); txtFile.click(); };
txtFile.onchange = async () => {
  const f = txtFile.files?.[0];
  if (!f) return;
  words.value = (await f.text()).replace(/\r/g, "").trim().slice(0, words.maxLength);
  txtFile.value = "";
  drawWords();
};

for (const b of document.querySelectorAll<HTMLButtonElement>("#mode button")) {
  b.onclick = () => {
    mode = b.dataset.mode as typeof mode;
    for (const o of document.querySelectorAll("#mode button")) o.classList.toggle("on", o === b);
    drop.hidden = mode === "text";
    $("#splitRow").hidden = mode === "text";
    $("#textPane").hidden = mode !== "text";
    status("");
    if (mode === "text") drawWords(); else ready();
  };
}

const slug = (s: string, or: string): string => s.replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || or;

/** The picture's pixels, turned the way the camera meant and no bigger than MAX_SIDE. */
async function pixels(f: File): Promise<{ rgba: ArrayBuffer; width: number; height: number }> {
  let bmp: ImageBitmap;
  try { bmp = await createImageBitmap(f, { imageOrientation: "from-image" }); }
  catch { throw new Error("couldn't read that image. is it really a PNG or JPEG?"); }
  const s = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  const width = Math.max(1, Math.round(bmp.width * s)), height = Math.max(1, Math.round(bmp.height * s));
  const c = document.createElement("canvas");
  c.width = width; c.height = height;
  const ctx = c.getContext("2d", { willReadFrequently: true })!;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bmp, 0, 0, width, height);
  bmp.close();
  return { rgba: ctx.getImageData(0, 0, width, height).data.buffer as ArrayBuffer, width, height };
}

function options(): { a: Options; threshold: number; gapPct: number } {
  const v = Object.fromEntries(new FormData(form)) as Record<string, string>;
  const num = (k: string): number => {
    const x = parseFloat(v[k]);
    if (!Number.isFinite(x)) throw new Error(`${k.replace(/_/g, " ")} needs a number`);
    return x;
  };
  const a: Options = {
    ...DEFAULTS,
    shrink: num("shrink_pct") / 100, size: num("size"), fit: v.fit as Options["fit"], slab: num("slab"),
    reliefDepth: num("relief_depth"), hole: holeOn.checked ? num("hole") : 0, border: num("border"), minNeck: num("min_neck"),
    minLine: num("min_line"), clearance: num("clearance"), noAutofix: v.no_autofix !== undefined,
  };
  return { a, threshold: num("threshold"), gapPct: num("gap") };
}

// ---------- forging
form.onsubmit = async (ev) => {
  ev.preventDefault();
  if (worker || (mode === "text" ? !hasWords() : !file)) return;
  const text = mode === "text";
  go.disabled = true;
  bar(0);
  $("#bar").hidden = false;
  status(text ? "drawing the words…" : "reading the drawing…");
  try {
    const { a, threshold, gapPct } = options();
    let img: Awaited<ReturnType<typeof pixels>>;
    if (text) {
      const drawn = art();
      if (!drawn.fits) throw new Error("too many words for this shape. use fewer, break them over more lines, or pick a roomier shape");
      const c = drawn.canvas;
      img = { rgba: c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data.buffer as ArrayBuffer, width: c.width, height: c.height };
      base = slug(words.value, "words");
    } else {
      img = await pixels(file!);
      base = slug(file!.name.replace(/\.[^.]*$/, ""), "ornament");
    }
    reset();
    const split = !text && $<HTMLInputElement>("#split").checked;
    const job: Job = { ...img, name: base, threshold, split, gapPct, minSize: 0.08, options: a };
    const pending: Promise<void>[] = [];
    let failed = 0;
    worker = spawn();
    worker.onerror = (e) => fail(e.message || "the forge couldn't start");
    worker.onmessage = (m: MessageEvent<Reply>) => {
      const msg = m.data;
      if (msg.type === "progress") {
        bar(msg.done / msg.total);
        status(`forging ${esc(msg.name)} (${msg.done + 1} of ${msg.total})…`);
      } else if (msg.type === "result") {
        if (!msg.result.ok) { failed++; card(null, msg.result); } else pending.push(finish(msg.result, a));
      } else if (msg.type === "error") {
        fail(msg.message);
      } else {
        worker?.terminate();
        worker = null;
        void Promise.all(pending).then(async () => {
          bar(1);
          ready();
          made.sort((p, q) => p.r.index - q.r.index);
          if (split && made.length > 1) {
            sheet = await contactSheet(made.map((m2) => ({
              name: m2.r.name, img: m2.glazed,
              dims: `${m2.r.firedMm[0].toFixed(0)} x ${m2.r.firedMm[1].toFixed(0)} mm` + (m2.r.warnings.length ? `  (${m2.r.warnings.length} warning)` : ""),
            })));
            const link = $<HTMLAnchorElement>("#contact");
            link.href = url(sheet);
            link.hidden = false;
          }
          const n = made.length;
          $("#toolbar").hidden = n === 0;
          $("#count").textContent = `${n} ornament${n === 1 ? "" : "s"}`;
          status(`${n} ornament${n === 1 ? "" : "s"} ready.` + (failed ? ` ${failed} failed.` : ""), n ? "ok" : "err");
        }).catch((e: unknown) => fail(e instanceof Error ? e.message : String(e)));
      }
    };
    status("finding drawings…");
    worker.postMessage(job, [job.rgba]);
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e));
  }
};

function reset(): void {
  closeModal();
  for (const u of urls) URL.revokeObjectURL(u);
  urls = []; made = []; sheet = null;
  grid.innerHTML = "";
  $("#toolbar").hidden = true;
  $("#contact").hidden = true;
}

async function finish(r: Done, a: Options): Promise<void> {
  const renders = r.renders.map(toCanvas);
  const shot = await snapshot([
    { stl: r.cutterStl, colour: 0x8fa9bf },
    { stl: r.plungerStl, colour: 0xe0b48a, shift: r.cutterMm[0] + 12 },
  ], 1200, 900);
  const pv = await preview(r, renders, a, shot);
  const stl = (b: ArrayBuffer): Blob => new Blob([b], { type: "model/stl" });
  const svg = (s: string): Blob => new Blob([s], { type: "image/svg+xml" });
  const m: Made = {
    r, preview: pv, glazed: renders[1],
    urls: {
      preview: url(pv), cutter: url(stl(r.cutterStl)), plunger: url(stl(r.plungerStl)),
      outline: url(svg(r.outlineSvg)), relief: url(svg(r.reliefSvg)),
    },
  };
  made.push(m);
  card(m, r);
}

// ---------- results
function card(m: Made | null, r: Result): void {
  const c = document.createElement("div");
  c.dataset.index = String(r.index);
  if (!m || !r.ok) {
    c.className = "card failed";
    c.innerHTML = `<div class="body"><h3>${esc(r.name)}</h3>failed: ${esc(r.ok ? "" : r.error)}</div>`;
  } else {
    const inch = (mm: number): string => (mm / 25.4).toFixed(1), f1 = (x: number): string => x.toFixed(1);
    const notes = r.fixes.map((f) => `<li class="fix">${esc(f)}</li>`).join("") + r.warnings.map((w) => `<li class="warn">${esc(w)}</li>`).join("");
    const n = esc(r.name);
    c.className = "card";
    c.innerHTML = `
      <img class="pv" decoding="async" width="1700" height="750" src="${m.urls.preview}" alt="preview of ${n}">
      <div class="body">
        <h3>${n}${r.warnings.length ? '<span class="tag">check</span>' : ""}</h3>
        <div class="meta">
          fired <b>${f1(r.firedMm[0])} × ${f1(r.firedMm[1])} mm</b> (${inch(r.firedMm[0])} × ${inch(r.firedMm[1])} in)
          · wet ${f1(r.greenMm[0])} × ${f1(r.greenMm[1])} mm<br>
          cutter ${r.cutterMm.map(f1).join(" × ")} mm · plunger ${f1(r.plungerMm[2])} mm tall
        </div>
        ${notes ? `<ul class="notes">${notes}</ul>` : ""}
        <div class="btns">
          <button class="ghost" type="button" data-act="3d">view 3D</button>
          <a class="ghost" href="${m.urls.cutter}" download="${n}_cutter.stl">cutter.stl</a>
          <a class="ghost" href="${m.urls.plunger}" download="${n}_plunger.stl">plunger.stl</a>
          <a class="ghost" href="${m.urls.outline}" download="${n}_outline.svg">outline.svg</a>
          <a class="ghost" href="${m.urls.relief}" download="${n}_relief.svg">relief.svg</a>
        </div>
      </div>`;
    c.querySelector<HTMLElement>('[data-act="3d"]')!.onclick = () => void open3d(m, "cutter");
    c.querySelector<HTMLElement>("img.pv")!.onclick = () => openImg(m);
  }
  // previews finish out of order; keep the cards in drawing order
  const after = [...grid.children].find((el) => Number((el as HTMLElement).dataset.index) > r.index);
  grid.insertBefore(c, after ?? null);
}

// ---------- everything, zipped
const zipBtn = $<HTMLButtonElement>("#zip");
zipBtn.onclick = async () => {
  if (!made.length) return;
  const label = zipBtn.textContent;
  zipBtn.disabled = true;
  zipBtn.textContent = "zipping…";
  try {
    const enc = new TextEncoder(), entries: Entry[] = [];
    const bytes = async (b: Blob): Promise<Uint8Array> => new Uint8Array(await b.arrayBuffer());
    for (const { r, preview: pv } of made) {
      const p = `${base}/${r.name}/${r.name}_`;
      entries.push(
        { name: `${p}cutter.stl`, data: new Uint8Array(r.cutterStl) },
        { name: `${p}plunger.stl`, data: new Uint8Array(r.plungerStl) },
        { name: `${p}outline.svg`, data: enc.encode(r.outlineSvg) },
        { name: `${p}relief.svg`, data: enc.encode(r.reliefSvg) },
        { name: `${p}preview.png`, data: await bytes(pv), store: true },
        { name: `${p}report.txt`, data: enc.encode(r.report) },
      );
    }
    if (sheet) entries.push({ name: `${base}/${base}_contact_sheet.png`, data: await bytes(sheet), store: true });
    const u = URL.createObjectURL(await zip(entries)), link = document.createElement("a");
    link.href = u;
    link.download = `${base}.zip`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(u), 60_000);
  } catch (e) {
    status(`couldn't build the zip: ${esc(e instanceof Error ? e.message : e)}`, "err");
  } finally {
    zipBtn.disabled = false;
    zipBtn.textContent = label;
  }
};

// ---------- modal: preview picture + 3D viewer
let viewer: Viewer | null = null;
let opened = 0;
$("#mClose").onclick = closeModal;
modal.onclick = (e) => { if (e.target === modal) closeModal(); };
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeModal(); });

function closeModal(): void {
  opened++;
  modal.classList.remove("open");
  viewer?.close();
  viewer = null;
  stage.querySelectorAll("canvas,img").forEach((n) => n.remove());
}

type Tab = "preview" | "cutter" | "plunger" | "both";
function tabs(m: Made, active: Tab): void {
  const s = $("#mSeg");
  s.innerHTML = "";
  for (const [k, text] of [["preview", "preview"], ["cutter", "cutter"], ["plunger", "plunger"], ["both", "together"]] as [Tab, string][]) {
    const b = document.createElement("button");
    b.textContent = text;
    b.type = "button";
    if (k === active) b.className = "on";
    b.onclick = () => (k === "preview" ? openImg(m) : void open3d(m, k));
    s.append(b);
  }
}

function openImg(m: Made): void {
  closeModal();
  modal.classList.add("open");
  $("#mTitle").textContent = m.r.name;
  tabs(m, "preview");
  $("#mHint").textContent = "";
  const img = new Image();
  img.src = m.urls.preview;
  stage.append(img);
}

async function open3d(m: Made, which: Exclude<Tab, "preview">): Promise<void> {
  closeModal();
  const mine = opened;
  modal.classList.add("open");
  $("#mTitle").textContent = m.r.name;
  tabs(m, which);
  $("#mHint").textContent = "drag to orbit · scroll to zoom · parts shown as printed (flip both to use)";
  const parts = [];
  if (which !== "plunger") parts.push({ stl: m.r.cutterStl, colour: 0x8fa9bf });
  if (which !== "cutter") parts.push({ stl: m.r.plungerStl, colour: 0xe0b48a, shift: which === "both" ? m.r.cutterMm[0] + 12 : 0 });
  try {
    const v = await view(stage, parts, () => mine === opened);
    if (mine === opened) viewer = v; else v?.close();
  } catch {
    if (mine === opened) $("#mHint").textContent = "the 3D viewer couldn't start here (it needs WebGL). the STL downloads still work.";
  }
}
