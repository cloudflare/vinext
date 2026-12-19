import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import {
  findEntry,
  startMultiStageHttpApp,
  type MultiStageHttpApp,
} from "./multi-stage-http-harness";

// multi-stage-http enables cacheComponents, which rejects `runtime = "edge"`,
// so the edge Route Handler cases live in this separate app without it.
const FIXTURE_ROOT = path.join(process.cwd(), "tests/fixtures/multi-stage-http-edge");

let app: MultiStageHttpApp | undefined;

beforeAll(async () => {
  app = await startMultiStageHttpApp(FIXTURE_ROOT);
}, 60_000);

afterAll(async () => {
  await app?.stop();
});

describe("HTTP multi-stage transport with an edge Route Handler", () => {
  it("keeps Route Handler modules out of the request-stage closure", () => {
    const { manifest } = app!;
    const [requestKey] = findEntry(manifest, "http-stage-request.ts");
    const keys = new Set<string>();
    const visit = (key: string) => {
      if (keys.has(key)) return;
      keys.add(key);
      const entry = manifest[key];
      for (const imported of [...(entry?.imports ?? []), ...(entry?.dynamicImports ?? [])]) {
        visit(imported);
      }
    };
    visit(requestKey);

    // The request stage reads `runtime` from the source at build time.
    expect([...keys].some((key) => key.endsWith("route.ts"))).toBe(false);
  });

  // The same rules as on a single server, in app-router-production-server.test.ts
  // (`/api/config-header-collision/edge` on app-basic): Next.js appends an edge
  // handler's value after config's, while config wins over a Node handler's.
  it.each([
    {
      pathname: "/api/config-header-collision/edge",
      collision: "config, handler",
      challenge: "Bearer realm=config, Basic realm=handler",
    },
    {
      pathname: "/api/config-header-collision",
      collision: "config",
      challenge: "Bearer realm=config, Basic realm=handler",
    },
  ])(
    "resolves config header collisions for $pathname after the stage round trip",
    async ({ pathname, collision, challenge }) => {
      const { requestServer, responseServer } = app!;
      const res = await fetch(`${requestServer.origin}${pathname}`);
      await res.text();

      expect(res.status).toBe(200);
      expect(res.headers.get("x-http-response-stage-pid")).toBe(String(responseServer.process.pid));
      expect({
        collision: res.headers.get("x-config-collision"),
        challenge: res.headers.get("www-authenticate"),
      }).toEqual({ collision, challenge });
    },
  );
});
