import { Container, getContainer } from "@cloudflare/containers";

export class Forge extends Container {
  defaultPort = 8000;
  sleepAfter = "30m"; // container disk resets when it sleeps; finished files go with it
  envVars = { FORGE_DATA: "/data", FORGE_WORKERS: "1" }; // half a vCPU: one job at a time
}

export default {
  // static/ is served by the assets binding before this runs, so only /api/* gets here.
  // Every request goes to one named instance: job status lives in that process's memory.
  fetch: (req: Request, env: { FORGE: DurableObjectNamespace<Forge> }) =>
    new URL(req.url).pathname.startsWith("/api/")
      ? getContainer(env.FORGE, "main").fetch(req)
      : new Response("not found", { status: 404 }),
};
