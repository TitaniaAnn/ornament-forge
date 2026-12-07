import { Container, getContainer } from "@cloudflare/containers";

export class Forge extends Container {
  defaultPort = 8000;
  sleepAfter = "30m"; // container disk resets when it sleeps; finished files go with it
  envVars = { FORGE_DATA: "/data", FORGE_WORKERS: "1" };
}

export default {
  // every request goes to one named instance: job status lives in that process's memory
  fetch: (req: Request, env: { FORGE: DurableObjectNamespace<Forge> }) =>
    getContainer(env.FORGE, "main").fetch(req),
};
