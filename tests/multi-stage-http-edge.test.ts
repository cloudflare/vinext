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

// Ported from Next.js: test/e2e/app-dir/dynamic-params-request-modes/
// dynamic-params-request-modes.test.ts ("can try a less specific route after
// rejecting a closed matcher"). The response stage renders the closed route
// and rejects the slug; the request stage routes on to the next route that
// matches, then to the `fallback` rewrites. The POST and not-found cases are
// vinext's own: the route that answers still reads the body, and the
// rejection renders no not-found page, as Next.js rejects while routing.
describe("HTTP multi-stage transport past a dynamicParams = false rejection", () => {
  it.each([
    { pathname: "/overlap/known", text: "overlap-slug:known" },
    { pathname: "/overlap/unlisted", text: "overlap-rest:unlisted" },
    { pathname: "/api/overlap/known", text: "overlap-api-slug:known" },
    { pathname: "/api/overlap/unlisted", text: "overlap-api-rest:unlisted" },
    { pathname: "/fallback-closed/known", text: "fallback-closed:known" },
    { pathname: "/fallback-closed/unlisted", text: "overlap-slug:known" },
  ])("answers $pathname with the route that claims it", async ({ pathname, text }) => {
    const { requestServer, responseServer } = app!;
    // The second request reads whatever the shared cache kept from the first.
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await fetch(`${requestServer.origin}${pathname}`);
      const body = await res.text();

      expect(res.status).toBe(200);
      expect(res.headers.get("x-http-response-stage-pid")).toBe(String(responseServer.process.pid));
      expect(body).toContain(text);
    }
  });

  it("answers an RSC request for an unlisted slug with the catch-all's payload", async () => {
    const { requestServer } = app!;
    const res = await fetch(`${requestServer.origin}/overlap/unlisted`, {
      headers: { RSC: "1" },
    });
    const body = await res.text();

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/x-component");
    expect(body).toContain("overlap-rest:");
    expect(body).not.toContain("overlap-slug:");
  });

  it("hands the body of an unlisted POST to the catch-all Route Handler", async () => {
    const { requestServer } = app!;
    // A POST takes the full response graph, which routes on in one stage. The
    // closed handler exports only GET (a POST export would lift its check in
    // production, as in Next.js), so it rejects the slug before it resolves
    // the method, and the catch-all's POST reads the body.
    const res = await fetch(`${requestServer.origin}/api/overlap/unlisted`, {
      body: "payload",
      headers: { "content-type": "text/plain" },
      method: "POST",
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("overlap-api-rest:unlisted:payload");
  });

  it.each(["/overlap/unlisted", "/api/overlap/unlisted"])(
    "renders no not-found page for %s, which another route answers",
    async (pathname) => {
      const { requestServer } = app!;
      // The root not-found page fails with this header, so rendering it on the
      // way to the catch-all would fail the request.
      const res = await fetch(`${requestServer.origin}${pathname}`, {
        headers: { "x-test-not-found-throws": "1" },
      });
      const body = await res.text();

      expect(res.status).toBe(200);
      expect(body).toContain("rest:unlisted");
    },
  );

  it("answers 404 when no other route or rewrite claims the slug", async () => {
    const { requestServer } = app!;
    const listed = await fetch(`${requestServer.origin}/closed-only/known`);
    expect(await listed.text()).toContain("closed-only:known");
    const res = await fetch(`${requestServer.origin}/closed-only/unlisted`);
    const body = await res.text();

    expect(res.status).toBe(404);
    expect(body).not.toContain("closed-only:");
    expect(body).toContain("multi-stage-http-edge:not-found");
  });
});
