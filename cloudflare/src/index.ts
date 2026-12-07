import { DurableObject } from "cloudflare:workers";

interface Env {
  FORGE: DurableObjectNamespace<Forge>;
}

const PORT = 8000;
// The container's disk resets when it sleeps; finished files go with it.
const SLEEP_AFTER_MS = 30 * 60 * 1000;

export class Forge extends DurableObject<Env> {
  private starting: Promise<void> | undefined;
  private ready = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // A restarted Durable Object (after a deploy, say) forgets the timeout of a container that's still up.
    const container = ctx.container!;
    if (container.running) {
      void ctx.blockConcurrencyWhile(() => container.setInactivityTimeout(SLEEP_AFTER_MS));
    }
  }

  async fetch(request: Request): Promise<Response> {
    const container = this.ctx.container!;
    if (!this.ready || !container.running) {
      // Concurrent requests share one start and one readiness check.
      this.starting ??= this.startAndWaitForPort().finally(() => {
        this.starting = undefined;
      });
      try {
        await this.starting;
      } catch (error) {
        // Without this the page gets a bare 500 and can't say what happened.
        console.error("container did not start:", error);
        const why = error instanceof Error ? error.message : String(error);
        return Response.json({ detail: `the forge didn't start: ${why}. try again in a minute.` }, { status: 503 });
      }
    }
    const url = new URL(request.url);
    url.protocol = "http:";
    url.host = "container";
    const forwarded = new Request(url, request);
    forwarded.headers.delete("host");
    try {
      return await container.getTcpPort(PORT).fetch(forwarded);
    } catch (error) {
      this.ready = false; // check again on the next request; the page's poll will retry
      console.error("container request failed:", error);
      return Response.json({ detail: "the forge is restarting, try again in a moment" }, { status: 503 });
    }
  }

  private async startAndWaitForPort(): Promise<void> {
    const container = this.ctx.container!;
    this.ready = false;
    if (!container.running) {
      container.start({
        image: container.images.forge,
        instance: "standard-1", // 1/2 vCPU, 4 GiB
        env: { FORGE_DATA: "/data", FORGE_WORKERS: "1" }, // half a vCPU: one job at a time
        enableInternet: false, // the forge never calls out
      });
    }
    await container.setInactivityTimeout(SLEEP_AFTER_MS);

    const port = container.getTcpPort(PORT);
    let lastError: unknown;
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        const response = await port.fetch("http://container/api/health", { signal: AbortSignal.timeout(1000) });
        await response.body?.cancel();
        if (!response.ok) throw new Error(`health check returned ${response.status}`);
        this.ready = true;
        return;
      } catch (error) {
        lastError = error;
        await scheduler.wait(200);
      }
    }
    throw new Error(`container did not become ready on port ${PORT}`, { cause: lastError });
  }
}

export default {
  // static/ is served by the assets binding before this runs, so only /api/* gets here.
  // Every request goes to one named Durable Object, so there is exactly one container:
  // job status lives in that process's memory.
  async fetch(request: Request, env: Env): Promise<Response> {
    if (!new URL(request.url).pathname.startsWith("/api/")) {
      return Response.json({ detail: "not found" }, { status: 404 });
    }
    try {
      return await env.FORGE.getByName("main").fetch(request);
    } catch (error) {
      // Anything the Durable Object throws (a reset during a deploy, an overload, a bug) would
      // otherwise reach the page as a bare error with nothing to read.
      console.error("request failed:", error);
      const why = error instanceof Error ? error.message : String(error);
      return Response.json({ detail: `the server hit an error: ${why}` }, { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;
