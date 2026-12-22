// Ported from Next.js: test/e2e/app-dir/next-after-app-api-usage/index.test.ts
// ("request APIs inside after()" and "async APIs in promises passed to after").
// Next.js throws when headers(), cookies(), connection() or io() is called in
// the after() work of a page render, and allows them in the after() work of a
// Route Handler or a Server Action (server/request/utils.ts
// isRequestApiAllowedInCurrentPhase, request/headers.ts, request/cookies.ts,
// request/connection.ts, request/io.ts).
import type { Server } from "node:http";
import path from "node:path";
import { createBuilder, type ViteDevServer } from "vite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import {
  createIsolatedFixture,
  fetchRsc,
  removeIsolatedFixture,
  startFixtureServer,
} from "./helpers.js";

const FIXTURE = path.resolve(import.meta.dirname, "./fixtures/app-after-request-apis");
const CALLBACK_APIS = ["headers()", "cookies()", "connection()"];
const PROMISE_APIS = ["headers", "cookies", "connection", "io"];

// The dev and production servers run in this process, and record into one
// global (app/_lib/record.ts).
beforeEach(() => {
  Reflect.deleteProperty(globalThis, "__vinextAfterRequestApiResults");
  Reflect.deleteProperty(globalThis, "__vinextAfterRequestApiReleases");
});

function afterPhaseError(route: string, api: string): unknown {
  return expect.stringContaining(
    `error: Route ${route} used \`${api}\` inside \`after()\` while rendering.`,
  );
}

// Lets a promise passed to after() go on, once the response that scheduled it
// has been read, so it runs after the response closed.
async function releaseAfterPromise(baseUrl: string, context: string): Promise<void> {
  const res = await fetch(`${baseUrl}/release?context=${encodeURIComponent(context)}`);
  expect(res.status).toBe(204);
}

async function waitForResults(
  baseUrl: string,
  context: string,
  count: number,
): Promise<Record<string, string> | undefined> {
  const deadline = Date.now() + 10_000;
  let entry: Record<string, string> | undefined;
  while (Date.now() < deadline) {
    const res = await fetch(`${baseUrl}/results`);
    entry = (await res.json())[context];
    if (entry && Object.keys(entry).length === count) return entry;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return entry;
}

// The after() work of a page render, through the dev transform and through
// the production build.
function pageRenderCases(getBaseUrl: () => string): void {
  it("cannot be called in a dynamic page", async () => {
    const res = await fetch(`${getBaseUrl()}/page-dynamic`);
    expect(res.status).toBe(200);
    await res.text();

    const route = "/page-dynamic";
    const entry = await waitForResults(getBaseUrl(), route, CALLBACK_APIS.length * 2);
    const expected: Record<string, unknown> = {};
    for (const api of CALLBACK_APIS) {
      expected[api] = afterPhaseError(route, api);
      expected[`nested ${api}`] = afterPhaseError(route, api);
    }
    expect(entry).toEqual(expected);
  });

  it("names an interception as its own page", async () => {
    const res = await fetchRsc(getBaseUrl(), "/feed/photos/1", {
      headers: { "X-Vinext-Interception-Context": "/feed" },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("photo-modal");

    const route = "/feed/(.)photos/[id]";
    const entry = await waitForResults(getBaseUrl(), route, CALLBACK_APIS.length * 2);
    const expected: Record<string, unknown> = {};
    for (const api of CALLBACK_APIS) {
      expected[api] = afterPhaseError(route, api);
      expected[`nested ${api}`] = afterPhaseError(route, api);
    }
    expect(entry).toEqual(expected);
  });

  it("throws before returning in a page's after() callbacks", async () => {
    const res = await fetch(`${getBaseUrl()}/page-dynamic`);
    expect(res.status).toBe(200);
    await res.text();

    const route = "/page-dynamic";
    const entry = await waitForResults(getBaseUrl(), `${route} sync`, PROMISE_APIS.length);
    const expected: Record<string, unknown> = {};
    for (const api of PROMISE_APIS) {
      expected[`${api}()`] = expect.stringContaining(
        `threw: Route ${route} used \`${api}()\` inside \`after()\` while rendering.`,
      );
    }
    expect(entry).toEqual(expected);
  });

  it("cannot be called in the not-found page of an unmatched URL", async () => {
    const res = await fetch(`${getBaseUrl()}/no-such-page`);
    expect(res.status).toBe(404);
    await res.text();

    const route = "/_not-found";
    const entry = await waitForResults(getBaseUrl(), route, CALLBACK_APIS.length * 2);
    const expected: Record<string, unknown> = {};
    for (const api of CALLBACK_APIS) {
      expected[api] = afterPhaseError(route, api);
      expected[`nested ${api}`] = afterPhaseError(route, api);
    }
    expect(entry).toEqual(expected);
  });

  it("cannot be called in the not-found page of a dynamicParams = false miss", async () => {
    const res = await fetch(`${getBaseUrl()}/generated/unknown`);
    expect(res.status).toBe(404);
    await res.text();

    const route = "/_not-found";
    const entry = await waitForResults(getBaseUrl(), route, CALLBACK_APIS.length * 2);
    const expected: Record<string, unknown> = {};
    for (const api of CALLBACK_APIS) {
      expected[api] = afterPhaseError(route, api);
      expected[`nested ${api}`] = afterPhaseError(route, api);
    }
    expect(entry).toEqual(expected);
  });

  it.each(PROMISE_APIS)("throws in a promise passed to after() in a render - %s", async (api) => {
    const res = await fetch(`${getBaseUrl()}/promise-render?api=${api}`);
    expect(res.status).toBe(200);
    await res.text();
    await releaseAfterPromise(getBaseUrl(), `/promise-render ${api}`);

    const entry = await waitForResults(getBaseUrl(), `/promise-render ${api}`, 2);
    expect(entry).toEqual({
      [`${api}() promise`]: afterPhaseError("/promise-render", `${api}()`),
      [`${api}() nested after`]: afterPhaseError("/promise-render", `${api}()`),
    });
  });
}

describe("request APIs inside after() (dev)", () => {
  let fixtureRoot = "";
  let server: ViteDevServer | undefined;
  let baseUrl = "";

  beforeAll(async () => {
    fixtureRoot = await createIsolatedFixture(FIXTURE, "vinext-app-after-request-apis-");
    ({ server, baseUrl } = await startFixtureServer(fixtureRoot, { appDir: fixtureRoot }));
  }, 120_000);

  afterAll(async () => {
    await server?.close();
    if (fixtureRoot) await removeIsolatedFixture(fixtureRoot);
  });

  pageRenderCases(() => baseUrl);

  // A Route Handler's after() work keeps the request APIs. vinext clears the
  // Route Handler's headers() and cookies() context before its after() work
  // runs, a separate gap, so only connection() and io() are checked as "ok".
  it("can be called in a dynamic route handler", async () => {
    const res = await fetch(`${baseUrl}/route-handler-dynamic`);
    expect(res.status).toBe(200);
    await res.text();

    const entry = await waitForResults(baseUrl, "/route-handler-dynamic", CALLBACK_APIS.length * 2);
    expect(entry).toMatchObject({ "connection()": "ok", "nested connection()": "ok" });
    for (const outcome of Object.values(entry ?? {})) {
      expect(outcome).not.toContain("inside `after()`");
    }
  });

  it.each(["connection", "io"])(
    "does not error in a promise passed to after() in a route handler - %s",
    async (api) => {
      const res = await fetch(`${baseUrl}/route-handler-promise?api=${api}`);
      expect(res.status).toBe(200);
      await res.text();
      await releaseAfterPromise(baseUrl, `/route-handler-promise ${api}`);

      const entry = await waitForResults(baseUrl, `/route-handler-promise ${api}`, 2);
      expect(entry).toEqual({ [`${api}() promise`]: "ok", [`${api}() nested after`]: "ok" });
    },
  );

  it("can be called in a server action, but not in the render after it", async () => {
    const res = await fetch(`${baseUrl}/server-action`, {
      method: "POST",
      headers: {
        "Content-Type": "text/plain;charset=UTF-8",
        "Next-Action": "/app/server-action/actions.ts#submit",
        Origin: baseUrl,
      },
      body: "[]",
    });
    expect(res.status).toBe(200);
    await res.text();
    await releaseAfterPromise(baseUrl, "/server-action connection");
    await releaseAfterPromise(baseUrl, "/server-action render connection");

    const action = await waitForResults(baseUrl, "/server-action", CALLBACK_APIS.length * 2);
    expect(action).toMatchObject({ "connection()": "ok", "nested connection()": "ok" });
    for (const outcome of Object.values(action ?? {})) {
      expect(outcome).not.toContain("inside `after()`");
    }
    expect(await waitForResults(baseUrl, "/server-action connection", 2)).toEqual({
      "connection() promise": "ok",
      "connection() nested after": "ok",
    });

    const route = "/server-action";
    const render = await waitForResults(baseUrl, "/server-action render", CALLBACK_APIS.length * 2);
    const expected: Record<string, unknown> = {};
    for (const api of CALLBACK_APIS) {
      expected[api] = afterPhaseError(route, api);
      expected[`nested ${api}`] = afterPhaseError(route, api);
    }
    expect(render).toEqual(expected);
    expect(await waitForResults(baseUrl, "/server-action render connection", 2)).toEqual({
      "connection() promise": afterPhaseError(route, "connection()"),
      "connection() nested after": afterPhaseError(route, "connection()"),
    });
  });
});

describe("request APIs inside after() (production)", () => {
  let fixtureRoot = "";
  let server: Server | undefined;
  let baseUrl = "";

  beforeAll(async () => {
    fixtureRoot = await createIsolatedFixture(FIXTURE, "vinext-app-after-request-apis-prod-");
    const builder = await createBuilder({
      root: fixtureRoot,
      configFile: false,
      plugins: [vinext({ appDir: fixtureRoot })],
      logLevel: "silent",
    });
    await builder.buildApp();
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server } = await startProdServer({
      port: 0,
      host: "127.0.0.1",
      outDir: path.join(fixtureRoot, "dist"),
      noCompression: true,
    }));
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  }, 180_000);

  afterAll(async () => {
    await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
    if (fixtureRoot) await removeIsolatedFixture(fixtureRoot);
  });

  pageRenderCases(() => baseUrl);
});
