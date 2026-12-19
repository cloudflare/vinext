import fs from "node:fs";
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
const SERVER_ROOT = path.join(FIXTURE_ROOT, "dist/server");
// Each Route Handler sends its sentinel as `X-Route-Module`.
const EDGE_ROUTE_SENTINEL = "multi-stage-http-edge:edge-route-module";
const NODE_ROUTE_SENTINEL = "multi-stage-http-edge:node-route-module";
const ROUTE_SENTINELS = [EDGE_ROUTE_SENTINEL, NODE_ROUTE_SENTINEL];

let app: MultiStageHttpApp | undefined;

beforeAll(async () => {
  app = await startMultiStageHttpApp(FIXTURE_ROOT);
}, 60_000);

afterAll(async () => {
  await app?.stop();
});

describe("HTTP multi-stage transport with an edge Route Handler", () => {
  it("keeps Route Handler code out of the request-stage closure", () => {
    const { manifest } = app!;
    const [requestKey] = findEntry(manifest, "http-stage-request.ts");
    const keys = new Set<string>();
    const visit = (key: string) => {
      if (keys.has(key)) return;
      const entry = manifest[key];
      if (!entry) throw new Error(`Missing manifest entry ${key}`);
      keys.add(key);
      for (const imported of [...(entry.imports ?? []), ...(entry.dynamicImports ?? [])]) {
        visit(imported);
      }
    };
    visit(requestKey);
    const readChunk = (file: string) => fs.readFileSync(path.join(SERVER_ROOT, file), "utf8");
    const closureCode = [...keys].map((key) => readChunk(manifest[key]!.file)).join("\n");
    const serverCode = fs
      .readdirSync(SERVER_ROOT, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".js"))
      .map(readChunk)
      .join("\n");

    // The route code is in the build, but no chunk the request stage can load
    // holds it: the request stage reads `runtime` from the source at build time.
    for (const sentinel of ROUTE_SENTINELS) {
      expect(serverCode).toContain(sentinel);
      expect(closureCode).not.toContain(sentinel);
    }
  });

  // The same rules as on a single server, in app-router-production-server.test.ts
  // (`/api/config-header-collision/edge` on app-basic): Next.js appends an edge
  // handler's value after config's, while config wins over a Node handler's.
  it.each([
    {
      pathname: "/api/config-header-collision/edge",
      collision: "config, handler",
      challenge: "Bearer realm=config, Basic realm=handler",
      sentinel: EDGE_ROUTE_SENTINEL,
    },
    {
      pathname: "/api/config-header-collision",
      collision: "config",
      challenge: "Bearer realm=config, Basic realm=handler",
      sentinel: NODE_ROUTE_SENTINEL,
    },
  ])(
    "resolves config header collisions for $pathname after the stage round trip",
    async ({ pathname, collision, challenge, sentinel }) => {
      const { requestServer, responseServer } = app!;
      const res = await fetch(`${requestServer.origin}${pathname}`);
      await res.text();

      expect(res.status).toBe(200);
      expect(res.headers.get("x-http-response-stage-pid")).toBe(String(responseServer.process.pid));
      expect(res.headers.get("x-route-module")).toBe(sentinel);
      expect({
        collision: res.headers.get("x-config-collision"),
        challenge: res.headers.get("www-authenticate"),
      }).toEqual({ collision, challenge });
    },
  );
});
