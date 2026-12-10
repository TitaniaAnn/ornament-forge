// The forge, off the main thread. One worker per job: it loads Manifold, works through the
// drawings, posts each result as it finishes, and is thrown away afterwards.

import Module from "manifold-3d";
import wasmUrl from "manifold-3d/manifold.wasm?url";
import { type Options, findDrawings, forge, toSvg } from "./engine/forge";
import { useManifold } from "./engine/geom";
import { toStl } from "./engine/mesh";
import { inkFromRgba } from "./engine/raster";
import type { Job, Reply, Result } from "./protocol";

// Set by the page when it had to start this worker from a blob (see spawn.ts).
const base = (self as { WORKER_BASE?: string }).WORKER_BASE ?? import.meta.url;

const post = (m: Reply, transfer: Transferable[] = []): void => (self as unknown as Worker).postMessage(m, transfer);

function pack(index: number, name: string, ink: Parameters<typeof forge>[0], a: Options): { result: Result; transfer: Transferable[] } {
  try {
    const o = forge(ink, name, a);
    const cutterStl = toStl(o.cutter), plungerStl = toStl(o.plunger);
    const result: Result = {
      index, name, ok: true,
      firedMm: o.firedMm, greenMm: o.greenMm, cutterMm: o.cutter.size, plungerMm: o.plunger.size,
      fixes: o.fixes, warnings: o.warnings, report: o.report,
      outlineSvg: toSvg(o.outline), reliefSvg: toSvg(o.relief),
      cutterStl, plungerStl, renders: o.renders, parts: o.parts,
    };
    return { result, transfer: [cutterStl, plungerStl, o.renders[0].rgba.buffer, o.renders[1].rgba.buffer] };
  } catch (e) {
    return { result: { index, name, ok: false, error: e instanceof Error ? e.message : String(e) }, transfer: [] };
  }
}

self.onmessage = async (ev: MessageEvent<Job>) => {
  const job = ev.data;
  try {
    const wasm = await Module({ locateFile: () => new URL(wasmUrl, base).href });
    wasm.setup();
    useManifold(wasm);

    const ink = inkFromRgba(new Uint8ClampedArray(job.rgba), job.width, job.height, job.threshold);
    if (!ink.data.some(Boolean)) throw new Error("no dark pixels found; check the ink threshold");
    const drawings = job.split ? findDrawings(ink, (job.gapPct / 100) * ink.w, job.minSize) : [ink];
    if (!drawings.length) throw new Error("couldn't find any drawings on the sheet");
    const names = job.split ? drawings.map((_, i) => `${job.name}_${String(i + 1).padStart(2, "0")}`) : [job.name];
    for (let i = 0; i < drawings.length; i++) {
      post({ type: "progress", done: i, total: drawings.length, name: names[i] });
      const { result, transfer } = pack(i, names[i], drawings[i], job.options);
      post({ type: "result", result }, transfer);
    }
    post({ type: "done", total: drawings.length });
  } catch (e) {
    post({ type: "error", message: e instanceof Error ? e.message : String(e) });
  }
};
