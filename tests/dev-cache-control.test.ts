/**
 * Next.js sends exactly `Cache-Control: no-store` on every development
 * document and RSC / data response, whatever the route's caching config. A
 * browser reuses a stored response for a history navigation without
 * revalidating it, so a storable document would let a back navigation restore
 * a page from before the latest edit. Development static assets stay
 * revalidatable.
 *
 * Ported from Next.js: test/development/dev-cache-control/dev-cache-control.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/development/dev-cache-control/dev-cache-control.test.ts
 * Source: the `routeModule.isDev` branches of
 * packages/next/src/build/templates/app-page-runtime.ts and
 * packages/next/src/server/route-modules/pages/pages-handler.ts
 * (vercel/next.js#97505).
 *
 * The browser back navigation itself is covered by the
 * `dev-back-navigation-cache` Playwright specs of both routers.
 */
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { ViteDevServer } from "vite-plus";
import { createServer, type Plugin, type ViteDevServer as CloudflareDevServer } from "vite";
import path from "node:path";
import { pathToFileURL } from "node:url";
import vinext from "../packages/vinext/src/index.js";
import {
  APP_FIXTURE_DIR,
  PAGES_FIXTURE_DIR,
  createIsolatedFixture,
  fetchRsc,
  removeIsolatedFixtureSync,
  sourceVinextWorkerDeps,
  startFixtureServer,
} from "./helpers.js";

const TIMEOUT = 60_000;
const ERROR_PAGE_FAILURES_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/pages-error-page-failures",
);
const CUSTOM_404_STATIC_PROPS_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/pages-custom-404-static-props",
);
const SKIP_PROXY_URL_NORMALIZE_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/pages-skip-proxy-url-normalize",
);
const PRIVATE_NEVER_CACHE = "private, no-cache, no-store, max-age=0, must-revalidate";

describe("dev Cache-Control (Pages Router)", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(PAGES_FIXTURE_DIR));
  }, TIMEOUT);

  afterAll(async () => {
    await server?.close();
  });

  for (const route of ["/about", "/gssp-named-export", "/isr-test"]) {
    it(
      `sends no-store for the ${route} document`,
      async () => {
        const res = await fetch(`${baseUrl}${route}`);
        await res.text();
        expect(res.status).toBe(200);
        expect(res.headers.get("cache-control")).toBe("no-store");
      },
      TIMEOUT,
    );
  }

  for (const route of ["/gssp-named-export", "/isr-test"]) {
    it(
      `sends no-store for the ${route} _next/data response`,
      async () => {
        const res = await fetch(`${baseUrl}/_next/data/test-build-id${route}.json`, {
          headers: { "x-nextjs-data": "1" },
        });
        await res.text();
        expect(res.status).toBe(200);
        expect(res.headers.get("cache-control")).toBe("no-store");
      },
      TIMEOUT,
    );
  }

  // With middleware, Next.js's router-server.ts sets its never-cache 404
  // policy, then answers a `_next/data` miss with the `{}` soft miss before
  // any page renders.
  it(
    "sends the never-cache policy for a middleware _next/data soft miss",
    async () => {
      const res = await fetch(`${baseUrl}/_next/data/test-build-id/does-not-exist.json`, {
        headers: { "x-nextjs-data": "1" },
      });
      expect(await res.text()).toBe("{}");
      expect(res.status).toBe(404);
      expect(res.headers.get("x-nextjs-matched-path")).toBe("/does-not-exist");
      expect(res.headers.get("cache-control")).toBe(PRIVATE_NEVER_CACHE);
    },
    TIMEOUT,
  );

  // A stale build ID's data URL reaches the same router-server.ts 404 case,
  // and the same middleware soft miss.
  it(
    "sends the never-cache policy for a stale build ID _next/data miss with middleware",
    async () => {
      const res = await fetch(`${baseUrl}/_next/data/stale-build-id/about.json`, {
        headers: { "x-nextjs-data": "1" },
      });
      await res.text();
      expect(res.status).toBe(404);
      expect(res.headers.get("cache-control")).toBe(PRIVATE_NEVER_CACHE);
    },
    TIMEOUT,
  );

  // A path a `fallback: false` page doesn't list makes Next.js throw
  // NoFallbackError and reach router-server.ts's 404 case, which sets its
  // never-cache policy; with middleware, the data request then gets the soft
  // miss before any page renders.
  it(
    "sends the never-cache policy for a fallback: false _next/data miss with middleware",
    async () => {
      const res = await fetch(`${baseUrl}/_next/data/test-build-id/blog/nonexistent-post.json`, {
        headers: { "x-nextjs-data": "1" },
      });
      await res.text();
      expect(res.status).toBe(404);
      expect(res.headers.get("cache-control")).toBe(PRIVATE_NEVER_CACHE);
    },
    TIMEOUT,
  );

  // Next.js renders error documents through the same base-server.ts `pipe()`,
  // whose development branch sends `no-store` over renderError()'s policy.
  for (const [route, status] of [
    ["/does-not-exist", 404],
    ["/gssp-throw", 500],
  ] as const) {
    it(
      `sends no-store for the ${status} document of ${route}`,
      async () => {
        const res = await fetch(`${baseUrl}${route}`);
        await res.text();
        expect(res.status).toBe(status);
        expect(res.headers.get("cache-control")).toBe("no-store");
      },
      TIMEOUT,
    );

    // Next.js derives draft mode for the error page too, and pages-handler.ts
    // sends the private draft-mode policy over the development `no-store`.
    it(
      `sends the private preview policy for the ${status} document of ${route} under a valid preview`,
      async () => {
        const previewRes = await fetch(`${baseUrl}/api/encoded-isr-preview`);
        await previewRes.text();
        const cookie = previewRes.headers
          .getSetCookie()
          .map((value) => value.split(";", 1)[0])
          .join("; ");
        expect(cookie).toContain("__prerender_bypass=");

        const res = await fetch(`${baseUrl}${route}`, { headers: { cookie } });
        await res.text();
        expect(res.status).toBe(status);
        expect(res.headers.get("cache-control")).toBe(PRIVATE_NEVER_CACHE);
      },
      TIMEOUT,
    );
  }
});

// pages/_error.tsx itself fails.
describe("dev Cache-Control (Pages Router, failing error page)", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(ERROR_PAGE_FAILURES_FIXTURE_DIR));
  }, TIMEOUT);

  afterAll(async () => {
    await server?.close();
  });

  it(
    "sends no-store for the plain-text 500 fallback",
    async () => {
      const res = await fetch(`${baseUrl}/`);
      await res.text();
      expect(res.status).toBe(500);
      expect(res.headers.get("cache-control")).toBe("no-store");
    },
    TIMEOUT,
  );

  // base-server.ts renderErrorToResponseImpl() falls back to a 500 when the
  // error page fails for an unmatched route too, and `pipe()` sends it with the
  // development `no-store`. The fixture has no 404 page, so `_error` renders;
  // its error reaches Vite's development error page.
  it(
    "sends no-store for the 500 of an unmatched route whose error page fails",
    async () => {
      const res = await fetch(`${baseUrl}/does-not-exist-anywhere`);
      expect(await res.text()).toContain("error page failure");
      expect(res.status).toBe(500);
      expect(res.headers.get("cache-control")).toBe("no-store");
    },
    TIMEOUT,
  );

  // render.tsx throws for a page without a component, and the error document
  // goes out with the development `no-store`, over a next.config policy.
  for (const [kind, route] of [
    ["document", "/no-default-export"],
    ["_next/data response", "/_next/data/test-build-id/no-default-export.json"],
  ]) {
    it(
      `sends no-store for the ${kind} of a page without a default export`,
      async () => {
        const res = await fetch(`${baseUrl}${route}`, { headers: { "x-nextjs-data": "1" } });
        await res.text();
        expect(res.status).toBe(500);
        expect(res.headers.get("cache-control")).toBe("no-store");
      },
      TIMEOUT,
    );
  }
});

// pages/404.tsx has getStaticProps.
describe("dev Cache-Control (Pages Router, custom 404 with getStaticProps)", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(CUSTOM_404_STATIC_PROPS_FIXTURE_DIR));
  }, TIMEOUT);

  afterAll(async () => {
    await server?.close();
  });

  // Without middleware, Next.js's router-server.ts renders /404 for a
  // `_next/data` request no page matches, and pages-handler.ts sends it with
  // the development `no-store`.
  it(
    "sends no-store for a _next/data request no page matches",
    async () => {
      const page = await (await fetch(`${baseUrl}/gsp-not-found`)).text();
      const buildId = /"buildId":"([^"]+)"/.exec(page)?.[1];
      expect(buildId).toBeTruthy();

      const res = await fetch(`${baseUrl}/_next/data/${buildId}/does-not-exist.json`, {
        headers: { "x-nextjs-data": "1" },
      });
      await res.text();
      expect(res.status).toBe(404);
      expect(res.headers.get("cache-control")).toBe("no-store");
    },
    TIMEOUT,
  );

  // A stale build ID's data URL reaches the same router-server.ts 404 case.
  it(
    "sends no-store for a _next/data request with a stale build ID",
    async () => {
      const res = await fetch(`${baseUrl}/_next/data/stale-build-id/gsp-not-found.json`, {
        headers: { "x-nextjs-data": "1" },
      });
      await res.text();
      expect(res.status).toBe(404);
      expect(res.headers.get("cache-control")).toBe("no-store");
    },
    TIMEOUT,
  );

  // Next.js derives draft mode for the /404 it renders for these misses, and
  // pages-handler.ts sends the private draft-mode policy over `no-store`.
  for (const [name, dataPath] of [
    ["no page matches", "BUILD_ID/does-not-exist.json"],
    ["has a stale build ID", "stale-build-id/gsp-not-found.json"],
  ]) {
    it(
      `sends the private preview policy for a _next/data request that ${name} under a valid preview`,
      async () => {
        const page = await (await fetch(`${baseUrl}/gsp-not-found`)).text();
        const buildId = /"buildId":"([^"]+)"/.exec(page)?.[1];
        expect(buildId).toBeTruthy();
        const previewRes = await fetch(`${baseUrl}/api/preview`);
        await previewRes.text();
        const cookie = previewRes.headers
          .getSetCookie()
          .map((value) => value.split(";", 1)[0])
          .join("; ");
        expect(cookie).toContain("__prerender_bypass=");

        const res = await fetch(`${baseUrl}/_next/data/${dataPath.replace("BUILD_ID", buildId!)}`, {
          headers: { cookie, "x-nextjs-data": "1" },
        });
        await res.text();
        expect(res.status).toBe(404);
        expect(res.headers.get("cache-control")).toBe(PRIVATE_NEVER_CACHE);
      },
      TIMEOUT,
    );
  }

  for (const page of ["gsp-not-found", "gssp-not-found"]) {
    it(
      `sends no-store for the completed /${page} 404`,
      async () => {
        const res = await fetch(`${baseUrl}/${page}`);
        expect(await res.text()).toContain("custom 404");
        expect(res.status).toBe(404);
        expect(res.headers.get("cache-control")).toBe("no-store");
      },
      TIMEOUT,
    );
  }
});

// With skipProxyUrlNormalize, a stale build ID's data miss is answered after
// the middleware step, where the request pipeline rebuilds it.
describe("dev Cache-Control (Pages Router, skipProxyUrlNormalize)", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(SKIP_PROXY_URL_NORMALIZE_FIXTURE_DIR));
  }, TIMEOUT);

  afterAll(async () => {
    await server?.close();
  });

  it(
    "sends no-store for a _next/data request with a stale build ID",
    async () => {
      const res = await fetch(`${baseUrl}/_next/data/stale-build-id/index.json`, {
        headers: { "x-nextjs-data": "1" },
      });
      await res.text();
      expect(res.status).toBe(404);
      expect(res.headers.get("cache-control")).toBe("no-store");
    },
    TIMEOUT,
  );
});

// Under the Cloudflare plugin, Pages routes are served by the Worker's
// generated server entry, not the Node dev server.
async function startCloudflarePagesDevServer(): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const root = await createIsolatedFixture(
    path.resolve(import.meta.dirname, "./fixtures/cf-pages-dev-cache-control"),
    "vinext-cf-pages-dev-cache-control-",
    undefined,
    path.resolve(import.meta.dirname, "./fixtures/cf-app-basic/node_modules"),
  );
  let server: CloudflareDevServer | undefined;
  const close = async () => {
    await server?.close();
    removeIsolatedFixtureSync(root);
  };
  try {
    const { cloudflare } = (await import(
      pathToFileURL(path.join(root, "node_modules/@cloudflare/vite-plugin/dist/index.mjs")).href
    )) as {
      cloudflare: (options: { inspectorPort: false; viteEnvironment: { name: string } }) => Plugin;
    };
    server = await createServer({
      root,
      // node_modules links to cf-app-basic's, shared with other dev servers.
      cacheDir: path.join(root, ".vite-cache"),
      configFile: false,
      plugins: [
        vinext({ appDir: root }),
        cloudflare({ inspectorPort: false, viteEnvironment: { name: "ssr" } }),
        sourceVinextWorkerDeps(),
      ],
      server: { host: "127.0.0.1", port: 0 },
      logLevel: "silent",
    });
    await server.listen();
  } catch (error) {
    await close();
    throw error;
  }
  const address = server.httpServer?.address();
  return {
    baseUrl: `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`,
    close,
  };
}

describe("dev Cache-Control (Pages Router, Cloudflare dev)", () => {
  let close: (() => Promise<void>) | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    ({ baseUrl, close } = await startCloudflarePagesDevServer());
  }, 180_000);

  afterAll(async () => {
    await close?.();
  });

  async function get(pathname: string, headers: Record<string, string> = {}) {
    const res = await fetch(`${baseUrl}${pathname}`, { headers, redirect: "manual" });
    const body = await res.text();
    return { body, cacheControl: res.headers.get("cache-control"), status: res.status };
  }

  async function buildId(): Promise<string> {
    const { body } = await get("/");
    const id = /"buildId":"([^"]+)"/.exec(body)?.[1];
    expect(id).toBeTruthy();
    return id!;
  }

  // Next.js's pages-handler.ts sends every rendered page with `no-store` in
  // development, over a next.config Cache-Control too.
  for (const route of ["/", "/config", "/gssp", "/gsp", "/not-found", "/does-not-exist"]) {
    it(
      `sends no-store for the ${route} document`,
      async () => {
        const { cacheControl, status } = await get(route);
        expect(status).toBe(route === "/not-found" || route === "/does-not-exist" ? 404 : 200);
        expect(cacheControl).toBe("no-store");
      },
      TIMEOUT,
    );
  }

  for (const [page, status] of [
    ["gssp", 200],
    ["gsp", 200],
    // Next.js's router-server.ts renders /404 for a data request no page matches.
    ["does-not-exist", 404],
  ] as const) {
    it(
      `sends no-store for the /${page} _next/data response`,
      async () => {
        const { cacheControl, status: actual } = await get(
          `/_next/data/${await buildId()}/${page}.json`,
          { "x-nextjs-data": "1" },
        );
        expect(actual).toBe(status);
        expect(cacheControl).toBe("no-store");
      },
      TIMEOUT,
    );
  }

  // The Worker request stage answers a stale build ID's data URL, which
  // Next.js's router-server.ts renders as /404.
  it(
    "sends no-store for a _next/data request with a stale build ID",
    async () => {
      const { cacheControl, status } = await get("/_next/data/stale-build-id/gssp.json", {
        "x-nextjs-data": "1",
      });
      expect(status).toBe(404);
      expect(cacheControl).toBe("no-store");
    },
    TIMEOUT,
  );

  // Not a Cache-Control check, but the same Worker serving development: Next.js's
  // render.tsx writes `serializeError(dev, err)` into the error page's
  // __NEXT_DATA__.err, which in development is errorToJSON, not the generic
  // production error.
  it(
    "puts the development error shape in the error page's __NEXT_DATA__.err",
    async () => {
      const { body, status } = await get("/gssp-throw");
      expect(status).toBe(500);
      const json = /<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(body)?.[1];
      expect(json).toBeTruthy();
      const data = JSON.parse(json!);
      expect(data.page).toBe("/_error");
      expect(data.err).toMatchObject({
        name: "Error",
        source: "server",
        // The thrown message's color and hyperlink escapes are stripped.
        message: "intentional development gSSP throw, see docs",
      });
      expect(data.err.stack).toContain("development gSSP throw");
      expect(data.err).not.toHaveProperty("statusCode");
    },
    TIMEOUT,
  );

  // In development, Next.js's edge entry rethrows (edge-ssr.ts), its sandbox
  // tags the error `edge-server` (sandbox.ts `withTaggedErrors`), and the dev
  // server renders `_error` with it.
  it(
    "puts the development error shape, from the edge server, in an edge page's error page",
    async () => {
      const { body, status } = await get("/edge-throws");
      expect(status).toBe(500);
      const json = /<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(body)?.[1];
      expect(json).toBeTruthy();
      const data = JSON.parse(json!);
      expect(data.page).toBe("/_error");
      expect(data.err).toMatchObject({
        name: "Error",
        source: "edge-server",
        message: "intentional development edge render throw",
      });
      expect(data.err).not.toHaveProperty("statusCode");
    },
    TIMEOUT,
  );

  // A redirect, a notFound data response and a response user code ended leave
  // pages-handler.ts before its development `no-store`, with their own policy.
  it(
    "keeps a getServerSideProps redirect's own policy, as a document and as data",
    async () => {
      const document = await get("/redirect");
      expect(document.status).toBe(307);
      expect(document.cacheControl).toBe(PRIVATE_NEVER_CACHE);
      const data = await get(`/_next/data/${await buildId()}/redirect.json`, {
        "x-nextjs-data": "1",
      });
      expect(data.status).toBe(200);
      expect(data.body).toContain("__N_REDIRECT");
      expect(data.cacheControl).toBe(PRIVATE_NEVER_CACHE);
    },
    TIMEOUT,
  );

  it(
    "keeps a getServerSideProps notFound data response's own policy",
    async () => {
      const { body, cacheControl, status } = await get(
        `/_next/data/${await buildId()}/not-found.json`,
        { "x-nextjs-data": "1" },
      );
      expect(status).toBe(404);
      expect(body).toBe('{"notFound":true}');
      expect(cacheControl).toBe(PRIVATE_NEVER_CACHE);
    },
    TIMEOUT,
  );

  it(
    "keeps the policy of a response getServerSideProps ended",
    async () => {
      const { body, cacheControl } = await get("/ends-response");
      expect(body).toBe("ended in getServerSideProps");
      expect(cacheControl).toBe("public, max-age=3600");
    },
    TIMEOUT,
  );

  // Only a redirect result keeps its policy: a page that renders with a 3xx
  // status but no redirect result still reaches pages-handler.ts's
  // development `no-store`.
  it(
    "sends no-store for a rendered document with a 3xx status",
    async () => {
      const res = await fetch(`${baseUrl}/redirect-status`, { redirect: "manual" });
      await res.text();
      expect(res.status).toBe(301);
      expect(res.headers.get("cache-control")).toBe("no-store");
    },
    TIMEOUT,
  );

  // Next.js only answers a subresource with its plain-text, never-cache 404
  // when routing finds no output; a matched page that renders a 404 status
  // reaches pages-handler.ts's development `no-store`.
  it(
    "sends no-store for a matched page's 404 to a subresource request",
    async () => {
      const { body, cacheControl, status } = await get("/status-404", {
        "sec-fetch-dest": "image",
      });
      expect(status).toBe(404);
      expect(body).toContain("status 404");
      expect(cacheControl).toBe("no-store");
    },
    TIMEOUT,
  );

  // Next.js throws NoFallbackError for a path a `fallback: false` page doesn't
  // list, and the router renders /404, which the development server sends
  // with `no-store`.
  it(
    "sends no-store for a fallback: false _next/data miss",
    async () => {
      const { cacheControl, status } = await get(
        `/_next/data/${await buildId()}/fallback-false/unlisted.json`,
        { "x-nextjs-data": "1" },
      );
      expect(status).toBe(404);
      expect(cacheControl).toBe("no-store");
    },
    TIMEOUT,
  );

  // base-server.ts answers a non-GET request to a static page with 405 before
  // the page renders, so it doesn't get the development `no-store`.
  it(
    "keeps the 405 for a POST to a static page without no-store",
    async () => {
      const res = await fetch(`${baseUrl}/`, { method: "POST", redirect: "manual" });
      await res.text();
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET, HEAD");
      expect(res.headers.get("cache-control")).toBeNull();
    },
    TIMEOUT,
  );

  // Next.js derives draft mode for the /404 it renders, and pages-handler.ts
  // sends the private draft-mode policy over `no-store`.
  it(
    "sends the private preview policy for a 404 and a getServerSideProps document under a valid preview",
    async () => {
      const previewRes = await fetch(`${baseUrl}/api/preview`);
      await previewRes.text();
      const cookie = previewRes.headers
        .getSetCookie()
        .map((value) => value.split(";", 1)[0])
        .join("; ");
      expect(cookie).toContain("__prerender_bypass=");

      const { cacheControl, status } = await get("/does-not-exist", { cookie });
      expect(status).toBe(404);
      expect(cacheControl).toBe(PRIVATE_NEVER_CACHE);
      // A getServerSideProps page keeps the draft-mode policy too.
      const gssp = await get("/gssp", { cookie });
      expect(gssp.status).toBe(200);
      expect(gssp.cacheControl).toBe(PRIVATE_NEVER_CACHE);
    },
    TIMEOUT,
  );

  // An invalid preview cookie isn't draft mode: tryGetPreviewData() clears it
  // and returns false, so pages-handler.ts keeps the development `no-store`.
  it(
    "sends no-store for documents that clear an invalid preview cookie",
    async () => {
      const cookie = "__prerender_bypass=invalid; __next_preview_data=invalid";
      for (const [pathname, expectedStatus] of [
        ["/gssp", 200],
        ["/not-found", 404],
        ["/does-not-exist", 404],
      ] as const) {
        const res = await fetch(`${baseUrl}${pathname}`, { headers: { cookie } });
        await res.text();
        expect(res.status).toBe(expectedStatus);
        expect(res.headers.get("cache-control")).toBe("no-store");
      }
    },
    TIMEOUT,
  );
});

describe("dev Cache-Control (App Router)", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(APP_FIXTURE_DIR, { appRouter: true }));
  }, TIMEOUT);

  afterAll(async () => {
    await server?.close();
  });

  // A page without segment config, `dynamic = "force-static"`,
  // `dynamic = "force-dynamic"` and `revalidate = 3600`.
  for (const route of ["/", "/static-test", "/dynamic-test", "/unstable-cache-test"]) {
    it(
      `sends no-store for the ${route} document`,
      async () => {
        const res = await fetch(`${baseUrl}${route}`, { redirect: "manual" });
        await res.text();
        expect(res.status).toBe(200);
        expect(res.headers.get("cache-control")).toBe("no-store");
      },
      TIMEOUT,
    );

    it(
      `sends no-store for the ${route} RSC response`,
      async () => {
        const res = await fetchRsc(baseUrl, route, { redirect: "manual" });
        await res.arrayBuffer();
        expect(res.status).toBe(200);
        expect(res.headers.get("cache-control")).toBe("no-store");
      },
      TIMEOUT,
    );
  }

  // Next.js renders an unmatched route's 404, and a `dynamicParams = false`
  // miss, through base-server.ts `pipe()`, whose development branch sends
  // `no-store` over router-server.ts's never-cache policy.
  for (const route of ["/does-not-exist", "/encoded-parity/static/unlisted"]) {
    it(
      `sends no-store for the ${route} 404 document`,
      async () => {
        const res = await fetch(`${baseUrl}${route}`, { redirect: "manual" });
        await res.text();
        expect(res.status).toBe(404);
        expect(res.headers.get("cache-control")).toBe("no-store");
      },
      TIMEOUT,
    );

    it(
      `sends no-store for the ${route} 404 RSC response`,
      async () => {
        const res = await fetchRsc(baseUrl, route, { redirect: "manual" });
        await res.arrayBuffer();
        expect(res.status).toBe(404);
        expect(res.headers.get("cache-control")).toBe("no-store");
      },
      TIMEOUT,
    );
  }

  // router-server.ts answers a subresource's 404 in plain text before any
  // render, so it keeps the never-cache policy in development too.
  it(
    "keeps the never-cache policy on a subresource's plain-text 404",
    async () => {
      const res = await fetch(`${baseUrl}/does-not-exist.png`, {
        headers: { "sec-fetch-dest": "image" },
      });
      await res.text();
      expect(res.status).toBe(404);
      expect(res.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
    },
    TIMEOUT,
  );

  // A hybrid app's Pages page goes through the same development override,
  // also over a next.config Cache-Control.
  it(
    "sends no-store for a hybrid Pages document and data response over a config Cache-Control",
    async () => {
      const res = await fetch(`${baseUrl}/dev-cache-control-config`);
      const html = await res.text();
      expect(res.status).toBe(200);
      // The rule applies, but not its Cache-Control.
      expect(res.headers.get("x-dev-cache-control-config")).toBe("1");
      expect(res.headers.get("cache-control")).toBe("no-store");

      const buildId = html.match(/"buildId":"([^"]+)"/)?.[1];
      expect(buildId).toBeTruthy();
      const data = await fetch(`${baseUrl}/_next/data/${buildId}/dev-cache-control-config.json`, {
        headers: { "x-nextjs-data": "1" },
      });
      expect(await data.json()).toMatchObject({ pageProps: { rendered: true } });
      expect(data.status).toBe(200);
      expect(data.headers.get("x-dev-cache-control-config")).toBe("1");
      expect(data.headers.get("cache-control")).toBe("no-store");
    },
    TIMEOUT,
  );

  // Next.js sends `no-store` on every development App response, a segment
  // prefetch's route tree included, over a next.config Cache-Control.
  it(
    "sends no-store for a route-tree prefetch over a config Cache-Control",
    async () => {
      const res = await fetch(`${baseUrl}/action-cache-control/config-policy`, {
        headers: {
          RSC: "1",
          "Next-Router-Prefetch": "1",
          "Next-Router-Segment-Prefetch": "/_tree",
        },
      });
      await res.arrayBuffer();
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
    },
    TIMEOUT,
  );

  // Next.js's action handler sets its never-cache policy during the render,
  // and app-page-runtime.ts then sends the development `no-store` over it.
  it(
    "sends no-store for Server Action responses",
    async () => {
      const html = await (await fetch(`${baseUrl}/action-cache-control`)).text();
      const actionIds = [...html.matchAll(/name="\$ACTION_ID_([^"]+)"/g)].map((m) => m[1]);
      const actionId = (name: string): string => {
        const id = actionIds.find((candidate) => candidate.endsWith(`#${name}`));
        if (!id) throw new Error(`action-cache-control did not render ${name}`);
        return id;
      };
      const fetchAction = (id: string) =>
        fetch(`${baseUrl}/action-cache-control`, {
          method: "POST",
          headers: {
            Accept: "text/x-component",
            "Content-Type": "text/plain;charset=UTF-8",
            "Next-Action": id,
            Origin: baseUrl,
          },
          body: "[]",
          redirect: "manual",
        });
      const submitForm = (id: string) => {
        const form = new FormData();
        form.append(`$ACTION_ID_${id}`, "");
        return fetch(`${baseUrl}/action-cache-control`, {
          method: "POST",
          headers: { Origin: baseUrl },
          body: form,
          redirect: "manual",
        });
      };

      const cases: Array<[string, Promise<Response>, number]> = [
        ["fetch action", fetchAction(actionId("setTheme")), 200],
        // Both stream the target, whose own policy is `public, s-maxage=300`:
        // a page's from next.config, a Route Handler's Flight body its own.
        ["fetch action redirect", fetchAction(actionId("redirectToConfigPolicy")), 200],
        [
          "fetch action redirect to a Flight route",
          fetchAction(actionId("redirectToRscRoute")),
          200,
        ],
        ["failed fetch action", fetchAction(actionId("failAction")), 500],
        // A well-formed id the dev server doesn't know: 409.
        ["unknown action", fetchAction("/app/actions/does-not-exist.ts#missingAction"), 409],
        ["form action", submitForm(actionId("setTheme")), 200],
        ["form action redirect", submitForm(actionId("redirectToConfigPolicy")), 303],
      ];
      for (const [label, pending, status] of cases) {
        const res = await pending;
        await res.body?.cancel();
        if (label.startsWith("fetch action redirect")) {
          // The redirect streamed its target rather than falling back.
          expect(res.headers.get("x-action-redirect")).toMatch(
            /^\/action-cache-control\/(config-policy|rsc-route)$/,
          );
          expect(res.headers.get("content-type")).toContain("text/x-component");
        }
        expect({
          label,
          status: res.status,
          cacheControl: res.headers.get("cache-control"),
        }).toEqual({ label, status, cacheControl: "no-store" });
      }
    },
    TIMEOUT,
  );

  // Next.js keeps development assets revalidatable, so the browser answers a
  // page load with a conditional request and reuses the stored body on 304.
  // Vite's own middleware serves the dev modules, with its own `ETag`.
  it(
    "keeps development static assets revalidatable",
    async () => {
      // The document's own module script, the client entry.
      const html = await (await fetch(`${baseUrl}/`)).text();
      const assetPath = html.match(/<script type="module" src="(\/[^"]+)"/)?.[1];
      expect(assetPath).toBeTruthy();

      const first = await fetch(`${baseUrl}${assetPath}`);
      await first.arrayBuffer();
      expect(first.status).toBe(200);
      expect(first.headers.get("cache-control")).not.toMatch(/no-store/);
      const etag = first.headers.get("etag");
      expect(etag).toBeTruthy();

      const revalidated = await fetch(`${baseUrl}${assetPath}`, {
        headers: { "if-none-match": etag! },
      });
      await revalidated.arrayBuffer();
      expect(revalidated.status).toBe(304);
    },
    TIMEOUT,
  );
});
