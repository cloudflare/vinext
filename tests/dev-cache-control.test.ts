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
  // development `no-store`. The fixture has no 404 page, so `_error` renders.
  it(
    "sends no-store for the plain-text 500 fallback of an unmatched route",
    async () => {
      const res = await fetch(`${baseUrl}/does-not-exist-anywhere`);
      expect(await res.text()).toContain("Internal Server Error");
      expect(res.status).toBe(500);
      expect(res.headers.get("cache-control")).toBe("no-store");
    },
    TIMEOUT,
  );

  // Next.js's renderError() sets its never-cache policy before the error
  // page's hooks run, over the next.config `Cache-Control` the fixture sets,
  // and `pipe()` only sends `no-store` over it for a response it sends itself.
  it(
    "keeps the never-cache policy when the error page's getInitialProps ends the response",
    async () => {
      const res = await fetch(`${baseUrl}/?end-in-hook`);
      expect(await res.text()).toBe("ended in getInitialProps");
      expect(res.status).toBe(500);
      expect(res.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
    },
    TIMEOUT,
  );

  // A notFound render goes through Next.js's pages-handler.ts
  // `render404(..., false)`, which leaves the response's policy as it is.
  // pages-handler.ts only fills a missing policy before it.
  for (const [method, path] of [
    ["getServerSideProps", "/not-found-page"],
    ["getStaticProps", "/static-not-found-page"],
  ]) {
    it(
      `keeps the page's policy when an error hook ends a ${method} notFound`,
      async () => {
        const res = await fetch(`${baseUrl}${path}?end-in-hook`);
        expect(await res.text()).toBe("ended in getInitialProps");
        expect(res.status).toBe(404);
        expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
      },
      TIMEOUT,
    );

    // The preview-cookie cleanup stays private even when a hook ends the
    // response, as production's finalizePagesPreviewResponse keeps it.
    it(
      `keeps a preview-cookie cleanup private when an error hook ends a ${method} notFound`,
      async () => {
        const res = await fetch(`${baseUrl}${path}?end-in-hook`, {
          headers: { cookie: "__prerender_bypass=tampered" },
        });
        expect(await res.text()).toBe("ended in getInitialProps");
        expect(res.status).toBe(404);
        expect(res.headers.get("cache-control")).toBe(PRIVATE_NEVER_CACHE);
        expect(res.headers.getSetCookie()).toEqual([
          expect.stringMatching(/^__prerender_bypass=; Expires=/),
          expect.stringMatching(/^__next_preview_data=; Expires=/),
        ]);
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

  // base-server.ts renderError() sets its never-cache policy before the /404
  // page's hooks run for a path no page matches, so a response
  // `_app.getInitialProps` ends keeps it.
  it(
    "keeps the never-cache policy when _app.getInitialProps ends an unmatched route's 404",
    async () => {
      const res = await fetch(`${baseUrl}/does-not-exist?end-in-hook`);
      expect(await res.text()).toBe("ended in getInitialProps");
      expect(res.status).toBe(404);
      expect(res.headers.get("cache-control")).toBe(PRIVATE_NEVER_CACHE);
    },
    TIMEOUT,
  );

  for (const page of ["gsp-not-found", "gssp-not-found"]) {
    // Next.js's pages-handler.ts only fills a missing /404 policy, so a
    // response `_app.getInitialProps` ends keeps the page's.
    it(
      `keeps the page's policy when _app.getInitialProps ends the /${page} 404`,
      async () => {
        const res = await fetch(`${baseUrl}/${page}?end-in-hook`);
        expect(await res.text()).toBe("ended in getInitialProps");
        expect(res.status).toBe(404);
        expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
      },
      TIMEOUT,
    );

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

  // base-server.ts renderError() sets its never-cache policy before the /404
  // page's hooks run, so a response `_app.getInitialProps` ends keeps it.
  // First in this block: once /404 renders, its getStaticProps entry answers
  // later 404s without running `_app`.
  it(
    "keeps the never-cache policy when _app.getInitialProps ends an unmatched route's 404",
    async () => {
      const { body, cacheControl, status } = await get("/does-not-exist?end-in-hook");
      expect(body).toBe("ended in getInitialProps");
      expect(status).toBe(404);
      expect(cacheControl).toBe(PRIVATE_NEVER_CACHE);
    },
    TIMEOUT,
  );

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
    "keeps a notFound data response's own policy when getServerSideProps sets the marker header",
    async () => {
      const res = await fetch(
        `${baseUrl}/_next/data/${await buildId()}/not-found-spoofed-marker.json`,
        { headers: { "x-nextjs-data": "1" }, redirect: "manual" },
      );
      expect(await res.text()).toBe('{"notFound":true}');
      expect(res.status).toBe(404);
      expect(res.headers.get("cache-control")).toBe(PRIVATE_NEVER_CACHE);
      expect(res.headers.has("x-vinext-pages-own-cache-control")).toBe(false);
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

  // Only the handler's own mark keeps a policy: a page that sets the marker's
  // header itself (from getServerSideProps and next.config, whose copy, the
  // app's own header, may reach the response), or renders with a 3xx status
  // but no redirect result, still reaches pages-handler.ts's development
  // `no-store`.
  for (const [route, status] of [
    ["/spoofed-marker", 200],
    ["/redirect-status", 301],
  ] as const) {
    it(
      `sends no-store for the rendered ${route} document`,
      async () => {
        const res = await fetch(`${baseUrl}${route}`, { redirect: "manual" });
        await res.text();
        expect(res.status).toBe(status);
        expect(res.headers.get("cache-control")).toBe("no-store");
      },
      TIMEOUT,
    );
  }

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
      expect(res.headers.has("x-vinext-pages-own-cache-control")).toBe(false);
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
});

// The policy a forced /404 render starts from when `_app.getInitialProps` ends
// the response under the Cloudflare plugin. Next.js's pages-handler.ts renders
// the 404 on the source page's res, so the policy it holds stays, whether
// next.config set it or the source's `_app.getInitialProps` replaced it; a
// missing one is filled (the getServerSideProps `revalidate: 0` default, or
// the getStaticProps lifetime) before `render404(..., false)`. A
// `fallback: false` miss reaches router-server.ts's 404 case instead, which
// sets the never-cache policy over any other. Each case has a server of its
// own: the first /404 render stores its getStaticProps entry, which answers
// later 404s without running `_app`.
for (const [route, expected] of [
  ["/not-found", PRIVATE_NEVER_CACHE],
  ["/gsp-not-found", "s-maxage=30, stale-while-revalidate=31535970"],
  // next.config sets `public, max-age=3600` on these three.
  ["/not-found-config", "public, max-age=3600"],
  // The source page's `_app.getInitialProps` replaces it with `public, max-age=60`.
  ["/gsp-not-found-app-policy", "public, max-age=60"],
  ["/fallback-false/unlisted", PRIVATE_NEVER_CACHE],
] as const) {
  describe(`dev Cache-Control (Pages Router, Cloudflare dev, ${route} 404 ended early)`, () => {
    let close: (() => Promise<void>) | undefined;
    let baseUrl: string;

    beforeAll(async () => {
      ({ baseUrl, close } = await startCloudflarePagesDevServer());
    }, 180_000);

    afterAll(async () => {
      await close?.();
    });

    it(
      `sends ${expected} when _app.getInitialProps ends the 404`,
      async () => {
        const res = await fetch(`${baseUrl}${route}?end-in-hook`, { redirect: "manual" });
        expect(await res.text()).toBe("ended in getInitialProps");
        expect(res.status).toBe(404);
        expect(res.headers.get("cache-control")).toBe(expected);
        expect(res.headers.has("x-vinext-pages-own-cache-control")).toBe(false);
      },
      TIMEOUT,
    );
  });
}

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
