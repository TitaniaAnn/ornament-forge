// Starts the worker. A page inside a sandboxed iframe has an opaque origin, and the browser
// won't let it construct a worker straight from the site's script. A blob the page made
// itself is allowed, so the fallback is a tiny blob that pulls the real script in. It has to
// be a classic worker: Chromium refuses module workers from blobs in an opaque origin. The
// script then can't tell where it came from, so the blob leaves the address in WORKER_BASE.

import workerUrl from "./worker.ts?worker&url";

export function spawn(): Worker {
  const url = new URL(workerUrl, import.meta.url).href;
  try {
    return new Worker(url, { type: "module" });
  } catch {
    const src = `self.WORKER_BASE=${JSON.stringify(url)};importScripts(self.WORKER_BASE);`;
    const blob = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
    const w = new Worker(blob);
    setTimeout(() => URL.revokeObjectURL(blob), 30_000);
    return w;
  }
}
