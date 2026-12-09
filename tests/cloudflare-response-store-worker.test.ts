import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  createVinextResponseStoreHandler,
  createVinextResponseStoreOptions,
} from "../packages/cloudflare/src/cache/response-store-adapter.worker.js";
import createResponseStoreDataCacheAdapter, {
  captureResponseStoreAppPageDocument,
  captureResponseStoreFailedRender,
  captureResponseStoreRscData,
  captureResponseStoreStaticGeneration,
  deferResponseStoreAdmission,
} from "../packages/cloudflare/src/cache/response-store-data.runtime.js";
import createResponseStoreCdnCacheAdapter from "../packages/cloudflare/src/cache/response-store-cdn.runtime.js";
import { encodeCloudflareCacheTag } from "../packages/cloudflare/src/cache/cdn-adapter.runtime.js";
import {
  encodeResponseStoreSeedEntries,
  RESPONSE_STORE_SEED_PATH,
} from "../packages/cloudflare/src/cache/response-store-seed.js";
import { createCanonicalRscRequestHeaders } from "../packages/vinext/src/server/app-rsc-cache-busting.js";
import {
  VINEXT_RSC_VARY_HEADER,
  VINEXT_SPECIAL_ERROR_STATUS_HEADER,
} from "../packages/vinext/src/server/headers.js";
import { generateETag } from "../packages/vinext/src/server/http-conditional.js";

const stages = vi.hoisted(() => ({ request: vi.fn(), response: vi.fn() }));

vi.mock("virtual:vinext-request-stage", () => ({
  handleRequestStage: stages.request,
  requestStagePrerenderSecret: "seed-secret",
}));

vi.mock("virtual:vinext-response-stage", () => ({
  handleResponseStage: stages.response,
}));

describe("Cloudflare Response Store Worker", () => {
  afterEach(() => vi.restoreAllMocks());

  beforeEach(() => {
    stages.request.mockReset();
    stages.response.mockReset();
    stages.request.mockImplementation((request, _env, _context, dispatchResponseStage) =>
      dispatchResponseStage(request, { kind: "app-page" }, { cache: "shared" }),
    );
  });

  // `vinext deploy` seeds the build's fallback shells through the uploaded
  // version's gateway, which stores them as the data adapter's set() does.
  describe("prerender seed endpoint", () => {
    const shellKey = "app:build-a:/blog/[slug]:fallback-shell:html";
    const seedRequest = (secret: string | null, method = "POST") =>
      new Request(`https://example.com${RESPONSE_STORE_SEED_PATH}`, {
        method,
        headers: secret === null ? {} : { "x-vinext-prerender-secret": secret },
        ...(method === "POST"
          ? {
              body: encodeResponseStoreSeedEntries([
                {
                  key: shellKey,
                  value: {
                    kind: "APP_PAGE",
                    html: "<html>shell</html>",
                    rscData: new TextEncoder().encode("shell-rsc").buffer,
                    headers: undefined,
                    postponed: undefined,
                    status: undefined,
                  },
                  context: { revalidate: 60, tags: ["_N_T_/blog/[slug]"] },
                },
              ]),
            }
          : {}),
      });
    const createStore = () => {
      const puts: { body: string; headers: Headers; url: string }[] = [];
      const store = {
        fetch: vi.fn(),
        getTagExpiration: vi.fn(),
        purge: vi.fn(),
        put: vi.fn(async (request: Request, response: Response) => {
          puts.push({ body: await response.text(), headers: response.headers, url: request.url });
          return { backingStoreUpdated: true, edgePurgeAccepted: true };
        }),
        invalidate: vi.fn(),
        refresh: vi.fn(),
      };
      return { puts, store };
    };
    const context = () => ({ passThroughOnException: vi.fn(), waitUntil: vi.fn() });

    it("stores the entries the build's secret sends as data cache entries", async () => {
      const { puts, store } = createStore();
      const response = await createVinextResponseStoreHandler(store).fetch(
        seedRequest("seed-secret"),
        {} as never,
        context(),
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ written: 1 });
      expect(stages.request).not.toHaveBeenCalled();
      expect(puts).toHaveLength(1);
      expect(new URL(puts[0]!.url).pathname).toMatch(/^\/__vinext_data\//);
      expect(puts[0]!.headers.get("Cache-Control")).toBe(
        "public, max-age=60, stale-while-revalidate=315360000",
      );
      expect(puts[0]!.headers.get("Cache-Tag")).toBe(encodeCloudflareCacheTag("_N_T_/blog/[slug]"));

      // The data adapter reads the seeded shell back as its own.
      store.fetch.mockImplementation(
        async () =>
          new Response(puts[0]!.body, {
            headers: { "X-Workers-Response-Store": "BLOB-FRESH" },
          }),
      );
      const entry = await createResponseStoreDataCacheAdapter().get(shellKey);
      expect(entry?.value).toMatchObject({ kind: "APP_PAGE", html: "<html>shell</html>" });
      expect(
        new TextDecoder().decode((entry?.value as { rscData: ArrayBuffer } | undefined)?.rscData),
      ).toBe("shell-rsc");
    });

    it.each([
      ["a wrong secret", seedRequest("other-build")],
      ["no secret", seedRequest(null)],
      ["a GET", seedRequest("seed-secret", "GET")],
    ])("answers %s with a 404 and stores nothing", async (_name, request) => {
      const { store } = createStore();
      const response = await createVinextResponseStoreHandler(store).fetch(
        request,
        {} as never,
        context(),
      );

      expect(response.status).toBe(404);
      expect(store.put).not.toHaveBeenCalled();
      expect(stages.request).not.toHaveBeenCalled();
    });

    it("rejects a body that isn't a seed", async () => {
      const { store } = createStore();
      const response = await createVinextResponseStoreHandler(store).fetch(
        new Request(`https://example.com${RESPONSE_STORE_SEED_PATH}`, {
          method: "POST",
          headers: { "x-vinext-prerender-secret": "seed-secret" },
          body: JSON.stringify({ entries: [{ key: 1 }] }),
        }),
        {} as never,
        context(),
      );

      expect(response.status).toBe(400);
      expect(store.put).not.toHaveBeenCalled();
    });
  });

  it("hands the render the path's own shell its page read finds", () => {
    expect(createResponseStoreCdnCacheAdapter({}).pageReadsOwnShells).toBe(true);
  });

  it("preserves explicit browser policy through the shared header builder", () => {
    const adapter = createResponseStoreCdnCacheAdapter({});
    expect(
      adapter.buildResponseHeaders({
        cacheControl: "max-age=3600",
        browserCacheControl: "private, max-age=10",
      }),
    ).toMatchObject({
      "Cache-Control": "private, max-age=10",
      "Cloudflare-CDN-Cache-Control": "public, max-age=3600",
    });
  });

  // Next.js serves the page res.revalidate() regenerated from then on
  // (server/api-utils/node/api-resolver.ts:247, v16.4.6). A Pages page lives
  // in the Store as the responses the gateway stores under its path tag,
  // which are dropped, edge copies included.
  it("drops the stored page responses of a page res.revalidate() regenerated", async () => {
    const mutationResult = { backingStoreUpdated: true, edgePurgeAccepted: true };
    const store = {
      fetch: vi.fn(),
      getTagExpiration: vi.fn(),
      purge: vi.fn(async () => mutationResult),
      put: vi.fn(),
      invalidate: vi.fn(),
      refresh: vi.fn(),
    };
    createVinextResponseStoreHandler(store);
    const adapter = createResponseStoreCdnCacheAdapter({});

    await adapter.revalidateRegeneratedPage!("_N_T_/blog/post");
    expect(store.purge).toHaveBeenCalledExactlyOnceWith({
      tags: [encodeCloudflareCacheTag("_N_T_/blog/post")],
    });

    // revalidatePath() and revalidateTag() leave the Store to the data adapter.
    store.purge.mockClear();
    await adapter.revalidateTag("_N_T_/blog/post");
    expect(store.purge).not.toHaveBeenCalled();
    expect(store.invalidate).not.toHaveBeenCalled();
  });

  // Next.js renders a revalidated page once and serves what it stored
  // (server/api-utils/node/api-resolver.ts:247, v16.4.6). The gateway stores
  // the revalidation's render under the key the page's GET reads, after
  // purging the page's other stored responses.
  it("stores the page res.revalidate() regenerated where its GET reads it", async () => {
    const mutationResult = { backingStoreUpdated: true, edgePurgeAccepted: true };
    const calls: string[] = [];
    const puts: { body: string; headers: Headers; options: unknown; url: string }[] = [];
    const store = {
      fetch: vi.fn(
        async (_request: Request) =>
          new Response(null, { headers: { "X-Workers-Response-Store": "MISS" }, status: 404 }),
      ),
      getTagExpiration: vi.fn(async () => 0),
      purge: vi.fn(async () => {
        calls.push("purge");
        return mutationResult;
      }),
      put: vi.fn(async (request: Request, response: Response, options?: unknown) => {
        calls.push("put");
        puts.push({
          body: await response.text(),
          headers: response.headers,
          options,
          url: request.url,
        });
        return mutationResult;
      }),
      invalidate: vi.fn(),
      refresh: vi.fn(),
    };
    const identityRequest = new Request("https://cache-identity.vinext.invalid/post");
    const identityProps = {
      kind: "pages-page",
      requestHost: "cache-identity.vinext.invalid",
      resolvedUrl: "/post",
    };
    const pageProps = { ...identityProps, requestHost: "example.com" };
    stages.request.mockImplementation(async (request: Request, _env, _context, dispatch) => {
      if (request.method === "HEAD") {
        return dispatch(request, pageProps, {
          cache: "bypass",
          revalidatedCacheIdentity: { props: identityProps, request: identityRequest },
        });
      }
      if (new URL(request.url).pathname === "/post") {
        return dispatch(request, pageProps, {
          cache: "shared",
          cacheIdentity: {
            props: identityProps,
            regenerateFromDispatch: true,
            request: identityRequest,
          },
        });
      }
      return dispatch(request, { kind: "pages-api" }, { cache: "bypass" });
    });
    let revalidated: Response | undefined;
    stages.response.mockImplementation(
      async (request: Request, _env, _context, _props, dispatchRequestStage) => {
        if (request.method === "HEAD") {
          return new Response("<html>fresh</html>", {
            headers: {
              "Cloudflare-CDN-Cache-Control": "public, max-age=60",
              "Content-Type": "text/html; charset=utf-8",
              "x-nextjs-cache": "REVALIDATED",
              "x-vinext-revalidated-cache-tag": encodeURIComponent("_N_T_/post"),
            },
          });
        }
        if (new URL(request.url).pathname === "/post") return new Response("<html>render</html>");
        revalidated = await dispatchRequestStage(
          new Request("https://example.com/post", {
            headers: { "x-prerender-revalidate": "secret" },
            method: "HEAD",
          }),
        );
        return new Response("revalidated");
      },
    );
    const handler = createVinextResponseStoreHandler(store);
    const context = { passThroughOnException: vi.fn(), waitUntil: vi.fn() };
    await handler.fetch(
      new Request("https://example.com/api/revalidate", { method: "POST" }),
      {} as never,
      context,
    );

    expect(calls).toEqual(["purge", "put"]);
    expect(store.purge).toHaveBeenCalledExactlyOnceWith({
      tags: [encodeCloudflareCacheTag("_N_T_/post")],
    });
    expect(puts).toHaveLength(1);
    expect(puts[0].body).toBe("<html>fresh</html>");
    expect(puts[0].headers.get("x-vinext-revalidated-cache-tag")).toBeNull();
    expect(puts[0].headers.get("x-nextjs-cache")).toBeNull();
    expect(puts[0].options).toMatchObject({
      purgeExisting: true,
      revalidator: { id: "vinext:response" },
    });
    // res.revalidate() sees the success, without the tag it would purge again.
    expect(revalidated!.headers.get("x-nextjs-cache")).toBe("REVALIDATED");
    expect(revalidated!.headers.get("x-vinext-revalidated-cache-tag")).toBeNull();
    expect(await revalidated!.text()).toBe("<html>fresh</html>");

    // The page's GET reads the key the revalidation stored under.
    await handler.fetch(new Request("https://example.com/post"), {} as never, context);
    expect(store.fetch.mock.calls.map(([request]) => request.url)).toContain(puts[0].url);
  });

  // Next.js regenerates an `unstable_onlyGenerated` page only when its
  // response cache holds it, and otherwise answers 404 + REVALIDATED
  // (route-modules/pages/pages-handler.ts:553, v16.4.6). The gateway asks the
  // Store under the page's cookie-less GET identity.
  describe("unstable_onlyGenerated revalidation", () => {
    const identityRequest = new Request("https://cache-identity.vinext.invalid/post");
    const identityProps = {
      kind: "pages-page",
      requestHost: "cache-identity.vinext.invalid",
      resolvedUrl: "/post",
    };
    const run = async (lookup: () => Promise<Response>) => {
      const mutationResult = { backingStoreUpdated: true, edgePurgeAccepted: true };
      const store = {
        fetch: vi.fn(async (_request: Request) => lookup()),
        getTagExpiration: vi.fn(async () => 0),
        purge: vi.fn(async () => mutationResult),
        put: vi.fn(async () => mutationResult),
        invalidate: vi.fn(),
        refresh: vi.fn(),
      };
      stages.request.mockImplementation(async (request: Request, _env, _context, dispatch) =>
        request.method === "HEAD"
          ? dispatch(
              request,
              { ...identityProps, requestHost: "example.com" },
              {
                cache: "bypass",
                revalidatedCacheIdentity: { props: identityProps, request: identityRequest },
              },
            )
          : dispatch(request, { kind: "pages-api" }, { cache: "bypass" }),
      );
      const rendered: Request[] = [];
      let revalidated: Response | undefined;
      stages.response.mockImplementation(
        async (request: Request, _env, _context, _props, dispatchRequestStage) => {
          if (request.method === "HEAD") {
            rendered.push(request);
            return new Response("<html>fresh</html>", {
              headers: {
                "Cloudflare-CDN-Cache-Control": "public, max-age=60",
                "Content-Type": "text/html; charset=utf-8",
                "x-nextjs-cache": "REVALIDATED",
                "x-vinext-revalidated-cache-tag": encodeURIComponent("_N_T_/post"),
              },
            });
          }
          revalidated = await dispatchRequestStage(
            new Request("https://example.com/post", {
              headers: {
                "x-prerender-revalidate": "secret",
                "x-prerender-revalidate-if-generated": "1",
              },
              method: "HEAD",
            }),
          );
          return new Response("revalidated");
        },
      );
      await createVinextResponseStoreHandler(store).fetch(
        new Request("https://example.com/api/revalidate", { method: "POST" }),
        {} as never,
        { passThroughOnException: vi.fn(), waitUntil: vi.fn() },
      );
      return { rendered, revalidated: revalidated!, store };
    };

    it("answers a page the Store doesn't hold with 404 + REVALIDATED, rendering nothing", async () => {
      const { rendered, revalidated, store } = await run(
        async () =>
          new Response(null, { headers: { "X-Workers-Response-Store": "MISS" }, status: 404 }),
      );

      expect(revalidated.status).toBe(404);
      expect(revalidated.headers.get("x-nextjs-cache")).toBe("REVALIDATED");
      expect(rendered).toHaveLength(0);
      expect(store.purge).not.toHaveBeenCalled();
      expect(store.put).not.toHaveBeenCalled();
    });

    it("regenerates and stores a page the Store holds", async () => {
      const { rendered, revalidated, store } = await run(
        async () =>
          new Response("<html>old</html>", {
            headers: { "X-Workers-Response-Store": "BLOB-FRESH" },
          }),
      );

      expect(store.fetch).toHaveBeenCalled();
      // The render's own check reads the data cache, which doesn't hold the
      // gateway's pages, so it renders as a plain revalidation.
      expect(rendered).toHaveLength(1);
      expect(rendered[0]!.headers.has("x-prerender-revalidate-if-generated")).toBe(false);
      expect(revalidated.status).toBe(200);
      expect(store.purge).toHaveBeenCalledOnce();
      expect(store.put).toHaveBeenCalledOnce();
    });

    it("fails the call when the lookup fails, rather than skip a stored page", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { rendered, revalidated, store } = await run(async () => {
        throw new Error("Store unavailable");
      });

      expect(revalidated.status).toBe(500);
      expect(rendered).toHaveLength(0);
      expect(store.put).not.toHaveBeenCalled();
    });
  });

  it("leaves a revalidation it can't store to res.revalidate()'s purge", async () => {
    const store = {
      fetch: vi.fn(),
      getTagExpiration: vi.fn(),
      purge: vi.fn(),
      put: vi.fn(),
      invalidate: vi.fn(),
      refresh: vi.fn(),
    };
    stages.request.mockImplementation(async (request: Request, _env, _context, dispatch) =>
      request.method === "HEAD"
        ? dispatch(request, { kind: "pages-page" }, { cache: "bypass" })
        : dispatch(request, { kind: "pages-api" }, { cache: "bypass" }),
    );
    let revalidated: Response | undefined;
    stages.response.mockImplementation(
      async (request: Request, _env, _context, _props, dispatchRequestStage) => {
        if (request.method === "HEAD") {
          return new Response("<html>fresh</html>", {
            headers: {
              "Cloudflare-CDN-Cache-Control": "public, max-age=60",
              "x-vinext-revalidated-cache-tag": encodeURIComponent("_N_T_/post"),
            },
          });
        }
        revalidated = await dispatchRequestStage(
          new Request("https://example.com/post", { method: "HEAD" }),
        );
        return new Response("revalidated");
      },
    );
    await createVinextResponseStoreHandler(store).fetch(
      new Request("https://example.com/api/revalidate", { method: "POST" }),
      {} as never,
      { passThroughOnException: vi.fn(), waitUntil: vi.fn() },
    );
    expect(store.purge).not.toHaveBeenCalled();
    expect(store.put).not.toHaveBeenCalled();
    expect(revalidated!.headers.get("x-vinext-revalidated-cache-tag")).toBe(
      encodeURIComponent("_N_T_/post"),
    );
  });

  it.each(["unchanged", "vary", "header", "cookie", "status", "marker"])(
    "preserves browser policy after Response Store composition: %s",
    async (mutation) => {
      const store = {
        fetch: vi.fn(
          async () =>
            new Response("cached", {
              headers: {
                "Cache-Control": "max-age=10, stale-while-revalidate=60",
                Age: "2",
              },
            }),
        ),
        getTagExpiration: vi.fn(),
        purge: vi.fn(),
        put: vi.fn(),
        invalidate: vi.fn(),
        refresh: vi.fn(),
      };
      stages.request.mockImplementation(async (request, _env, _context, dispatch) => {
        const response = await dispatch(
          request,
          { kind: "app-route" },
          {
            cache: "shared",
          },
        );
        const headers = new Headers(response.headers);
        if (mutation === "vary") headers.set("Vary", "Accept");
        if (mutation === "header") headers.set("X-Visitor", "alice");
        if (mutation === "cookie") headers.set("Set-Cookie", "visitor=alice");
        if (mutation === "marker")
          headers.set("x-vinext-cloudflare-shared-response-stage", "forged");
        return new Response(response.body, { headers, status: mutation === "status" ? 201 : 200 });
      });
      const response = await createVinextResponseStoreHandler(store).fetch(
        new Request("https://example.com/api/policy"),
        {} as never,
        { passThroughOnException: vi.fn(), waitUntil: vi.fn() },
      );
      expect(response.headers.get("Cache-Control")).toBe(
        mutation === "marker" ? "no-store" : "max-age=10, stale-while-revalidate=60",
      );
      expect(response.headers.get("X-Vinext-Cache")).toBe(mutation === "marker" ? null : "HIT");
      expect(response.headers.get("x-vinext-cloudflare-shared-response-stage")).toBeNull();
      expect(await response.text()).toBe("cached");
    },
  );

  it("seals framework variance in opaque requests without changing cached responses", async () => {
    const requests: Request[] = [];
    const fetch = vi.fn(async (request: Request) => {
      requests.push(request);
      return new Response("cached body", {
        headers: {
          "Cache-Control": "public, max-age=60",
          "Content-Type": "text/plain",
          Vary: VINEXT_RSC_VARY_HEADER,
          "X-App-Header": "preserved",
        },
        status: 203,
        statusText: "Cached",
      });
    });
    const mutationResult = { backingStoreUpdated: true, edgePurgeAccepted: true };
    const store = {
      fetch,
      getTagExpiration: vi.fn(async () => 0),
      purge: vi.fn(async () => mutationResult),
      put: vi.fn(async () => mutationResult),
      invalidate: vi.fn(async () => mutationResult),
      refresh: vi.fn(async () => mutationResult),
    };
    const handler = createVinextResponseStoreHandler(store);
    const env = {} as Parameters<typeof handler.fetch>[1];
    const context = {
      passThroughOnException: vi.fn(),
      waitUntil: vi.fn(),
    };

    const html = await handler.fetch(new Request("https://example.com/page"), env, context);
    const rsc = await handler.fetch(
      new Request("https://example.com/page", { headers: { RSC: "1" } }),
      env,
      context,
    );

    expect(html.status).toBe(203);
    expect(html.statusText).toBe("Cached");
    expect(html.headers.get("content-type")).toBe("text/plain");
    expect(html.headers.get("vary")).toBe(VINEXT_RSC_VARY_HEADER);
    expect(html.headers.get("x-app-header")).toBe("preserved");
    expect(await html.text()).toBe("cached body");
    expect(await rsc.text()).toBe("cached body");

    expect(requests).toHaveLength(2);
    const [htmlKey, rscKey] = requests as [Request, Request];
    expect(htmlKey.url).not.toBe(rscKey.url);
    for (const key of [htmlKey, rscKey]) {
      expect(new URL(key.url).searchParams.get("__workers_response_store")).toMatch(
        /^v1\.[0-9a-f]{64}$/,
      );
      expect(new URL(key.url).searchParams.has("__vinext_response_store")).toBe(false);
    }
    for (const name of VINEXT_RSC_VARY_HEADER.split(",")) {
      expect(htmlKey.headers.get(name.trim())).toBe("vinext-keyed");
      expect(rscKey.headers.get(name.trim())).toBe("vinext-keyed");
    }
  });

  // The Cache API ignores `Vary`, so each router-header combination needs a key
  // of its own: a `/_tree` response must never answer a segment request, nor a
  // segment the page's navigation payload. `_rsc` (a hash of those headers)
  // and `dpl` select nothing; a segment request drops its whole query
  // (server/app-segment-data.ts, SEGMENT_PREFETCH_CACHE_KEY_HEADERS).
  it("keys the five router-header combinations apart, and none by `_rsc` or `dpl`", async () => {
    const requests: Request[] = [];
    const store = {
      fetch: vi.fn(async (request: Request) => {
        requests.push(request);
        return new Response("cached", { headers: { "Cache-Control": "public, max-age=60" } });
      }),
      getTagExpiration: vi.fn(async () => 0),
      purge: vi.fn(),
      put: vi.fn(),
      invalidate: vi.fn(),
      refresh: vi.fn(),
    };
    const handler = createVinextResponseStoreHandler(store);
    const context = { passThroughOnException: vi.fn(), waitUntil: vi.fn() };
    const combinations: Record<string, Record<string, string>> = {
      document: {},
      navigation: { RSC: "1" },
      prefetch: { RSC: "1", "Next-Router-Prefetch": "1" },
      tree: { RSC: "1", "Next-Router-Prefetch": "1", "Next-Router-Segment-Prefetch": "/_tree" },
      segment: {
        RSC: "1",
        "Next-Router-Prefetch": "1",
        "Next-Router-Segment-Prefetch": "/$d$teamSlug/!KGRvbWFpbnMp/__PAGE__",
      },
    };
    const keyOf = async (url: string, headers: Record<string, string>) => {
      requests.length = 0;
      const response = await handler.fetch(new Request(url, { headers }), {} as never, context);
      await response.body?.cancel();
      expect(requests).toHaveLength(1);
      return requests[0]!.url;
    };

    const keys = new Map<string, string>();
    for (const [name, headers] of Object.entries(combinations)) {
      const key = await keyOf("https://example.com/acme/dashboard", headers);
      keys.set(name, key);
      expect(await keyOf("https://example.com/acme/dashboard?_rsc=abc12&dpl=dpl_1", headers)).toBe(
        key,
      );
      expect(new URL(key).searchParams.has("_rsc")).toBe(false);
      expect(new URL(key).searchParams.has("dpl")).toBe(false);
    }
    expect(new Set(keys.values()).size).toBe(5);

    // No query selects segment data; elsewhere a user query still keys apart.
    expect(
      await keyOf("https://example.com/acme/dashboard?team=globex", combinations.segment!),
    ).toBe(keys.get("segment"));
    expect(
      await keyOf("https://example.com/acme/dashboard?team=globex", combinations.navigation!),
    ).not.toBe(keys.get("navigation"));
    // Another segment, or another pathname, is another entry.
    expect(
      await keyOf("https://example.com/acme/dashboard", {
        ...combinations.segment!,
        "Next-Router-Segment-Prefetch": "/_index",
      }),
    ).not.toBe(keys.get("segment"));
    expect(await keyOf("https://example.com/globex/portal", combinations.segment!)).not.toBe(
      keys.get("segment"),
    );
    // The deployment id header leaves the key alone: keys are per Worker version.
    expect(
      await keyOf("https://example.com/acme/dashboard", {
        ...combinations.segment!,
        "x-deployment-id": "dpl_2",
      }),
    ).toBe(keys.get("segment"));
  });

  it("sanitizes response-stage props once on cache hits", async () => {
    const toJSON = vi.fn(() => ({ kind: "app-page" }));
    stages.request.mockImplementation((request, _env, _context, dispatchResponseStage) =>
      dispatchResponseStage(request, { toJSON }, { cache: "shared" }),
    );
    const store = {
      fetch: vi.fn(
        async () => new Response("cached", { headers: { "Cache-Control": "public, max-age=60" } }),
      ),
      getTagExpiration: vi.fn(async () => 0),
      purge: vi.fn(),
      put: vi.fn(),
      invalidate: vi.fn(),
      refresh: vi.fn(),
    };
    const handler = createVinextResponseStoreHandler(store);

    const response = await handler.fetch(new Request("https://example.com/hit"), {} as never, {
      passThroughOnException: vi.fn(),
      waitUntil: vi.fn(),
    });

    expect(await response.text()).toBe("cached");
    expect(toJSON).toHaveBeenCalledOnce();
    expect(stages.response).not.toHaveBeenCalled();
  });

  it("reuses prepared response-stage props on cache misses", async () => {
    const toJSON = vi.fn(() => ({ kind: "app-page" }));
    stages.request.mockImplementation((request, _env, _context, dispatchResponseStage) =>
      dispatchResponseStage(request, { toJSON }, { cache: "shared" }),
    );
    stages.response.mockResolvedValue(
      new Response("rendered", { headers: { "Cache-Control": "public, max-age=60" } }),
    );
    const mutationResult = { backingStoreUpdated: true, edgePurgeAccepted: true };
    const put = vi.fn(
      async (
        _request: Request,
        _response: Response,
        _options?: { revalidator?: { id: string; args: unknown[] } },
      ) => mutationResult,
    );
    const store = {
      fetch: vi.fn(
        async () =>
          new Response(null, {
            headers: { "X-Workers-Response-Store": "MISS" },
            status: 404,
          }),
      ),
      getTagExpiration: vi.fn(async () => 0),
      purge: vi.fn(async () => mutationResult),
      put,
      invalidate: vi.fn(async () => mutationResult),
      refresh: vi.fn(async () => mutationResult),
    };
    const handler = createVinextResponseStoreHandler(store);

    const response = await handler.fetch(new Request("https://example.com/miss"), {} as never, {
      passThroughOnException: vi.fn(),
      waitUntil: vi.fn(),
    });

    expect(await response.text()).toBe("rendered");
    expect(toJSON).toHaveBeenCalledOnce();
    expect(stages.response).toHaveBeenCalledOnce();
    const options = put.mock.calls[0]?.[2];
    expect(options?.revalidator?.args).toHaveLength(1);
    expect(JSON.parse(String(options?.revalidator?.args[0]))).toEqual({
      props: { kind: "app-page" },
      request: {
        headers: [["host", "example.com"]],
        method: "GET",
        url: "https://example.com/miss",
      },
    });
  });

  it.each(["throw", 500, 503, 404] as const)(
    "renders and repopulates after a failed response lookup (%s)",
    async (failure) => {
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
      const cancel = vi.fn();
      const failed = new Response(new ReadableStream({ cancel }), {
        status: typeof failure === "number" ? failure : 500,
      });
      const fetch = vi.fn(async () => {
        if (failure === "throw") throw new Error("metadata overloaded");
        return failed;
      });
      const store = {
        fetch,
        getTagExpiration: vi.fn(),
        purge: vi.fn(),
        put: vi.fn(),
        invalidate: vi.fn(),
        refresh: vi.fn(),
      };
      stages.response.mockResolvedValue(
        new Response("rendered", {
          headers: { "Cache-Control": "public, max-age=60" },
        }),
      );
      const response = await createVinextResponseStoreHandler(store).fetch(
        new Request("https://example.com/outage"),
        {} as never,
        { passThroughOnException: vi.fn(), waitUntil: vi.fn() },
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("rendered");
      expect(response.headers.get("X-Vinext-Cache")).toBe("MISS");
      expect(store.put).toHaveBeenCalledOnce();
      expect(errorLog).toHaveBeenCalledOnce();
      if (failure !== "throw") expect(cancel).toHaveBeenCalledOnce();
    },
  );

  it.each([false, true])("handles a fill outage with warmup=%s", async (warmup) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const store = {
      fetch: vi.fn().mockRejectedValue(new Error("lookup unavailable")),
      getTagExpiration: vi.fn(),
      purge: vi.fn(),
      invalidate: vi.fn(),
      refresh: vi.fn(),
      put: vi.fn().mockRejectedValue(new Error("fill unavailable")),
    };
    stages.response.mockResolvedValue(
      new Response("rendered", {
        headers: { "Cache-Control": "public, max-age=60" },
      }),
    );
    const result = createVinextResponseStoreHandler(store).fetch(
      new Request("https://example.com/outage", {
        headers: warmup ? { "User-Agent": "vinext-cloudflare-cdn-warm" } : {},
      }),
      {} as never,
      { passThroughOnException: vi.fn(), waitUntil: vi.fn() },
    );
    if (warmup) {
      await expect(result).rejects.toThrow("fill unavailable");
    } else {
      const response = await result;
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("rendered");
      expect(response.headers.get("X-Vinext-Cache")).toBe("MISS");
    }
    expect(store.put).toHaveBeenCalledOnce();
    // No client waits on a warm-up, so it renders the document whole.
    expect(stages.response.mock.calls[0]?.[5]).toEqual(
      warmup ? { cache: "shared", renderWholeDocument: true } : { cache: "shared" },
    );
  });

  // A page's notFound(), forbidden() and unauthorized() are stored with their
  // status, as in Next.js.
  it.each(
    [401, 403, 404].flatMap((status) =>
      ["BLOB-FRESH", "BLOB-STALE", "MISS"].map((marker) => ({ marker, status })),
    ),
  )("distinguishes a stored $status from a 404 $marker lookup", async ({ marker, status }) => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = {
      fetch: vi.fn(
        async () =>
          new Response("stored not found", {
            status: marker === "MISS" ? 404 : status,
            headers: {
              "X-Workers-Response-Store": marker,
              "Cache-Control": "private, max-age=300",
            },
          }),
      ),
      getTagExpiration: vi.fn(),
      purge: vi.fn(),
      put: vi.fn(),
      invalidate: vi.fn(),
      refresh: vi.fn(),
    };
    stages.response.mockResolvedValue(
      new Response("rendered not found", {
        status,
        headers: {
          "Cache-Control": "private, max-age=300",
          "Cloudflare-CDN-Cache-Control": "public, max-age=60",
        },
      }),
    );
    const response = await createVinextResponseStoreHandler(store).fetch(
      new Request("https://example.com/metadata-404"),
      {} as never,
      { passThroughOnException: vi.fn(), waitUntil: vi.fn() },
    );
    const miss = marker === "MISS";
    expect(response.status).toBe(status);
    expect(response.headers.get("X-Vinext-Cache")).toBe(miss ? "MISS" : "HIT");
    expect(response.headers.get("Cache-Control")).toBe("private, max-age=300");
    expect(await response.text()).toBe(miss ? "rendered not found" : "stored not found");
    expect(stages.response).toHaveBeenCalledTimes(miss ? 1 : 0);
    expect(store.put).toHaveBeenCalledTimes(miss ? 1 : 0);
    expect(errorLog).not.toHaveBeenCalled();
  });

  it.each([301, 302, 307, 308])("preserves a cached %s redirect", async (status) => {
    const store = {
      fetch: vi.fn(async () => new Response(null, { status, headers: { Location: "/target" } })),
      getTagExpiration: vi.fn(),
      purge: vi.fn(),
      put: vi.fn(),
      invalidate: vi.fn(),
      refresh: vi.fn(),
    };
    const response = await createVinextResponseStoreHandler(store).fetch(
      new Request("https://example.com/redirect"),
      {} as never,
      { passThroughOnException: vi.fn(), waitUntil: vi.fn() },
    );
    expect(response.status).toBe(status);
    expect(response.headers.get("Location")).toBe("/target");
    expect(response.headers.get("X-Vinext-Cache")).toBe("HIT");
    expect(stages.response).not.toHaveBeenCalled();
  });

  it.each(["throw", 503] as const)(
    "re-renders a warmup when its RSC lookup fails (%s)",
    async (failure) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      stages.request.mockImplementation((request, _env, _context, dispatch) =>
        dispatch(
          request,
          {
            kind: "app-page",
            isRscRequest: false,
            matchKind: "request",
            interceptionContext: null,
            interceptionId: null,
            mountedSlotsHeader: null,
          },
          { cache: "shared" },
        ),
      );
      const cancel = vi.fn();
      const fetch = vi.fn().mockResolvedValueOnce(new Response(new ReadableStream({ cancel })));
      if (failure === "throw") fetch.mockRejectedValueOnce(new Error("metadata overloaded"));
      else fetch.mockResolvedValueOnce(new Response("unavailable", { status: failure }));
      const store = {
        fetch,
        getTagExpiration: vi.fn(),
        purge: vi.fn(),
        put: vi.fn(async () => ({ backingStoreUpdated: true, edgePurgeAccepted: true })),
        invalidate: vi.fn(),
        refresh: vi.fn(),
      };
      stages.response.mockImplementation(async () => {
        captureResponseStoreRscData(Promise.resolve(new TextEncoder().encode("flight").buffer));
        return new Response("rendered", { headers: { "Cache-Control": "public, max-age=60" } });
      });
      const response = await createVinextResponseStoreHandler(store).fetch(
        new Request("https://example.com/warm", {
          headers: { "User-Agent": "vinext-cloudflare-cdn-warm" },
        }),
        {} as never,
        { passThroughOnException: vi.fn(), waitUntil: vi.fn() },
      );
      expect(await response.text()).toBe("rendered");
      expect(response.headers.get("X-Vinext-Cache")).toBe("MISS");
      expect(cancel).toHaveBeenCalledOnce();
      expect(store.put).toHaveBeenCalledTimes(2);
    },
  );

  it("serializes response-stage props once on bypasses", async () => {
    const toJSON = vi.fn(() => ({ kind: "app-page" }));
    stages.request.mockImplementation((request, _env, _context, dispatchResponseStage) =>
      dispatchResponseStage(request, { toJSON }, { cache: "bypass" }),
    );
    stages.response.mockResolvedValue(
      new Response("rendered", { headers: { "Cache-Control": "private, max-age=10" } }),
    );
    const store = {
      fetch: vi.fn(),
      getTagExpiration: vi.fn(),
      purge: vi.fn(),
      put: vi.fn(),
      invalidate: vi.fn(),
      refresh: vi.fn(),
    };
    const handler = createVinextResponseStoreHandler(store);

    const response = await handler.fetch(new Request("https://example.com/bypass"), {} as never, {
      passThroughOnException: vi.fn(),
      waitUntil: vi.fn(),
    });

    expect(await response.text()).toBe("rendered");
    expect(response.headers.get("X-Vinext-Cache")).toBe("BYPASS");
    expect(response.headers.get("Cache-Control")).toBe("private, max-age=10");
    expect(toJSON).toHaveBeenCalledOnce();
    expect(store.fetch).not.toHaveBeenCalled();
  });
});

describe("Cloudflare Response Store Worker query-free cache identity", () => {
  type PutOptions = { purgeExisting?: boolean; revalidator?: { id: string; args: unknown[] } };
  type StoredEntry = { body: string; headers: Headers; options?: PutOptions; status: number };

  beforeEach(() => {
    stages.request.mockReset();
    stages.response.mockReset();
  });

  function createMemoryStore() {
    const entries = new Map<string, StoredEntry>();
    const mutationResult = { backingStoreUpdated: true, edgePurgeAccepted: true };
    const fetch = vi.fn(async (request: Request) => {
      const entry = entries.get(request.url);
      if (!entry) {
        return new Response(null, { headers: { "X-Workers-Response-Store": "MISS" }, status: 404 });
      }
      // The backend marks every stored entry, which tells a stored 404 from
      // its miss.
      const headers = new Headers(entry.headers);
      headers.set("X-Workers-Response-Store", "BLOB-FRESH");
      return new Response(entry.body, { headers, status: entry.status });
    });
    const put = vi.fn(async (request: Request, response: Response, options?: PutOptions) => {
      entries.set(request.url, {
        body: await response.text(),
        headers: new Headers(response.headers),
        options,
        status: response.status,
      });
      return mutationResult;
    });
    return {
      entries,
      store: {
        fetch,
        getTagExpiration: vi.fn(async () => 0),
        purge: vi.fn(async () => mutationResult),
        put,
        invalidate: vi.fn(async () => mutationResult),
        refresh: vi.fn(async () => mutationResult),
      },
    };
  }

  function pageProps(resolvedUrl: string) {
    return {
      interceptionContext: null,
      interceptionId: null,
      isRscRequest: false,
      kind: "app-page",
      matchKind: "request",
      mountedSlotsHeader: null,
      renderMode: "navigation",
      resolvedUrl,
    };
  }

  function dispatchWithIdentity(withIdentity = true, overrides: Record<string, unknown> = {}) {
    stages.request.mockImplementation((request: Request, _env, _context, dispatchResponseStage) => {
      const url = new URL(request.url);
      const identityUrl = new URL(url);
      identityUrl.search = "";
      const props = { ...pageProps(`${url.pathname}${url.search}`), ...overrides };
      return dispatchResponseStage(
        request,
        props,
        withIdentity
          ? {
              cache: "shared",
              cacheIdentity: {
                props: { ...props, resolvedUrl: url.pathname },
                queryFree: true,
                request: new Request(identityUrl, { headers: request.headers }),
              },
            }
          : { cache: "shared" },
      );
    });
  }

  function context() {
    return { passThroughOnException: vi.fn(), waitUntil: vi.fn() };
  }

  function revalidatorInvocation(entry: StoredEntry | undefined) {
    return JSON.parse(String(entry?.options?.revalidator?.args.at(-1))) as {
      props: { resolvedUrl: string; isRscRequest: boolean };
      request: { url: string };
    };
  }

  it("serves two queries from one entry keyed and replayed by the identity", async () => {
    dispatchWithIdentity();
    const renderedUrls: string[] = [];
    stages.response.mockImplementation(async (request: Request, _env, _context, props) => {
      renderedUrls.push(`${request.url} ${(props as { resolvedUrl: string }).resolvedUrl}`);
      // Data-cache writes replay the render that produced them.
      await createResponseStoreDataCacheAdapter().set("data-key", null, { revalidate: 60 });
      return new Response("rendered", { headers: { "Cache-Control": "public, max-age=60" } });
    });
    const { entries, store } = createMemoryStore();
    const handler = createVinextResponseStoreHandler(store);

    const first = await handler.fetch(
      new Request("https://example.com/page?q=a"),
      {} as never,
      context(),
    );
    const second = await handler.fetch(
      new Request("https://example.com/page?q=b"),
      {} as never,
      context(),
    );

    expect(first.headers.get("X-Vinext-Cache")).toBe("MISS");
    expect(await first.text()).toBe("rendered");
    expect(second.headers.get("X-Vinext-Cache")).toBe("HIT");
    expect(await second.text()).toBe("rendered");
    expect(renderedUrls).toEqual(["https://example.com/page?q=a /page?q=a"]);
    const [firstKey, secondKey] = store.fetch.mock.calls.map(([request]) => request.url);
    expect(secondKey).toBe(firstKey);
    expect(new URL(firstKey!).pathname).toBe("/page");
    expect(new URL(firstKey!).searchParams.has("q")).toBe(false);

    const routeEntry = entries.get(firstKey!);
    expect(routeEntry?.options?.revalidator?.id).toBe("vinext:response");
    expect(revalidatorInvocation(routeEntry)).toMatchObject({
      props: { resolvedUrl: "/page" },
      request: { url: "https://example.com/page" },
    });
    const dataEntry = [...entries.values()].find(
      (entry) => entry.options?.revalidator?.id === "vinext:data",
    );
    expect(JSON.parse(String(dataEntry?.options?.revalidator?.args.at(-1)))).toMatchObject({
      props: { resolvedUrl: "/page?q=a" },
      request: { url: "https://example.com/page?q=a" },
    });
    // Its replay stores a path's own shell under the page's keys, as the
    // render that wrote it did. The RSC key is the page's other stored part:
    // the router headers that select it are in the key, so `_rsc`, a hash of
    // them, isn't (`cacheKeyUrl`).
    const parts = JSON.parse(String(dataEntry?.options?.revalidator?.args[1])) as {
      document: string;
      rsc: string;
    };
    expect(parts.document).toBe(firstKey);
    expect(parts.rsc).not.toBe(firstKey);
    expect(new URL(parts.rsc).pathname).toBe("/page");
    // It is the key the page's RSC navigation reads.
    dispatchWithIdentity(true, { isRscRequest: true });
    store.fetch.mockClear();
    await (
      await handler.fetch(
        new Request("https://example.com/page?_rsc=abc", {
          headers: createCanonicalRscRequestHeaders(),
        }),
        {} as never,
        context(),
      )
    ).text();
    expect(store.fetch.mock.calls[0]?.[0].url).toBe(parts.rsc);
  });

  // A data entry may be read in the part of a page a stored shell holds, which
  // resuming the shell skips: its replay renders the page whole, or the cached
  // function never runs and the regeneration fails with "did not rewrite data
  // key". A shell regenerates as the render that misses it stores it.
  it("replays a data entry's render whole, and a shell's as a miss renders it", async () => {
    dispatchWithIdentity();
    const { entries, store } = createMemoryStore();
    const handler = createVinextResponseStoreHandler(store);
    const dataCache = createResponseStoreDataCacheAdapter();
    stages.response.mockImplementation(async () => {
      if (!(await dataCache.get("html:/[slug]"))) {
        await dataCache.set(
          "html:/[slug]",
          { kind: "APP_PAGE", html: "<!--fallback-->", status: 200 } as never,
          { revalidate: 60, tags: [] },
        );
      }
      if (!(await dataCache.get("data:/page"))) {
        await dataCache.set(
          "data:/page",
          { kind: "FETCH", data: { body: "", headers: {}, url: "" }, revalidate: 60 } as never,
          { revalidate: 60, tags: [] },
        );
      }
      return new Response("rendered", { headers: { "Cache-Control": "no-store" } });
    });
    await (
      await handler.fetch(new Request("https://example.com/page"), {} as never, context())
    ).text();

    const regenerate = async (isShell: boolean) => {
      const [url, entry] = [...entries.entries()].find(
        ([, entry]) =>
          entry.options?.revalidator?.id === "vinext:data" &&
          entry.body.includes("APP_PAGE") === isShell,
      )!;
      stages.response.mockClear();
      await createVinextResponseStoreOptions().regenerate(
        {
          args: entry.options!.revalidator!.args as string[],
          id: "vinext:data",
          reason: "stale",
          request: new Request(url),
        } as never,
        { ctx: context(), env: {} } as never,
      );
      return stages.response.mock.calls[0]![5];
    };

    expect(await regenerate(false)).toEqual({ cache: "bypass", regeneratesDataEntry: true });
    expect(await regenerate(true)).toEqual({ cache: "bypass" });
  });

  it("recomputes a data entry once when its replay reads it in two scopes", async () => {
    dispatchWithIdentity();
    const { entries, store } = createMemoryStore();
    const handler = createVinextResponseStoreHandler(store);
    const dataCache = createResponseStoreDataCacheAdapter();
    let computed = 0;
    const reads: unknown[] = [];
    stages.response.mockImplementation(async () => {
      // As generateStaticParams and the page read one cached fetch.
      for (let scope = 0; scope < 2; scope++) {
        const read = await dataCache.get("data:/page");
        reads.push(read?.value);
        if (!read) {
          computed++;
          await dataCache.set(
            "data:/page",
            { kind: "FETCH", data: { body: String(computed), headers: {}, url: "" } } as never,
            { revalidate: 60, tags: [] },
          );
        }
      }
      return new Response("rendered", { headers: { "Cache-Control": "no-store" } });
    });
    await (
      await handler.fetch(new Request("https://example.com/page"), {} as never, context())
    ).text();
    const [dataKey, dataEntry] = [...entries.entries()].find(
      ([, entry]) => entry.options?.revalidator?.id === "vinext:data",
    )!;
    computed = 0;
    reads.length = 0;

    const regenerated = await createVinextResponseStoreOptions().regenerate(
      {
        args: dataEntry.options!.revalidator!.args as string[],
        id: "vinext:data",
        reason: "stale",
        request: new Request(dataKey),
      } as never,
      { ctx: context(), env: {} } as never,
    );

    expect(computed).toBe(1);
    expect(reads).toEqual([
      undefined,
      expect.objectContaining({ data: expect.objectContaining({ body: "1" }) }),
    ]);
    expect(await regenerated.text()).toContain('"body":"1"');
  });

  // A Pages page's custom _app can read the request host, so it regenerates
  // from the request that filled it, while the key names the identity.
  it("regenerates from the dispatch when the identity asks to", async () => {
    stages.request.mockImplementation((request: Request, _env, _context, dispatchResponseStage) => {
      const props = pageProps("/page");
      return dispatchResponseStage(request, props, {
        cache: "shared",
        cacheIdentity: {
          props: { ...props, requestOrigin: "https://cache-identity.vinext.invalid" },
          regenerateFromDispatch: true,
          request: new Request("https://cache-identity.vinext.invalid/page"),
        },
      });
    });
    stages.response.mockImplementation(
      async () => new Response("rendered", { headers: { "Cache-Control": "public, max-age=60" } }),
    );
    const { entries, store } = createMemoryStore();
    const handler = createVinextResponseStoreHandler(store);

    const first = await handler.fetch(
      new Request("https://tenant-a.example/page"),
      {} as never,
      context(),
    );
    await first.text();
    const second = await handler.fetch(
      new Request("https://tenant-b.example/page"),
      {} as never,
      context(),
    );

    expect(second.headers.get("X-Vinext-Cache")).toBe("HIT");
    const [key] = store.fetch.mock.calls.map(([request]) => request.url);
    expect(new URL(key!).origin).toBe("https://cache-identity.vinext.invalid");
    expect(revalidatorInvocation(entries.get(key!))).toMatchObject({
      request: { url: "https://tenant-a.example/page" },
    });

    // A custom _app reads req.headers.host, which a regeneration keeps.
    stages.response.mockClear();
    await createVinextResponseStoreOptions().regenerate(
      {
        args: entries.get(key!)!.options!.revalidator!.args as string[],
        id: "vinext:response",
        reason: "stale",
        request: new Request(key!),
      } as never,
      { ctx: context(), env: {} } as never,
    );
    const [replayedRequest] = stages.response.mock.calls[0]!;
    expect((replayedRequest as Request).url).toBe("https://tenant-a.example/page");
    expect((replayedRequest as Request).headers.get("host")).toBe("tenant-a.example");
  });

  // A Pages page rendered per request, such as one whose getInitialProps
  // runs, is keyed by its own host, and its regeneration reads the same host.
  it("regenerates an entry keyed by its host with that host", async () => {
    stages.request.mockImplementation((request: Request, _env, _context, dispatchResponseStage) =>
      dispatchResponseStage(request, pageProps("/page"), { cache: "shared" }),
    );
    stages.response.mockImplementation(
      async () => new Response("rendered", { headers: { "Cache-Control": "public, max-age=60" } }),
    );
    const { entries, store } = createMemoryStore();
    const handler = createVinextResponseStoreHandler(store);

    const response = await handler.fetch(
      new Request("https://tenant-a.example/page"),
      {} as never,
      context(),
    );
    await response.text();

    const [key] = store.fetch.mock.calls.map(([request]) => request.url);
    stages.response.mockClear();
    await createVinextResponseStoreOptions().regenerate(
      {
        args: entries.get(key!)!.options!.revalidator!.args as string[],
        id: "vinext:response",
        reason: "stale",
        request: new Request(key!),
      } as never,
      { ctx: context(), env: {} } as never,
    );
    const [replayedRequest] = stages.response.mock.calls[0]!;
    expect((replayedRequest as Request).url).toBe("https://tenant-a.example/page");
    expect((replayedRequest as Request).headers.get("host")).toBe("tenant-a.example");
  });

  it("keys the full request when no identity is given", async () => {
    dispatchWithIdentity(false);
    stages.response.mockImplementation(
      async () => new Response("rendered", { headers: { "Cache-Control": "public, max-age=60" } }),
    );
    const { entries, store } = createMemoryStore();
    const handler = createVinextResponseStoreHandler(store);

    for (const query of ["a", "b"]) {
      const response = await handler.fetch(
        new Request(`https://example.com/page?q=${query}`),
        {} as never,
        context(),
      );
      expect(response.headers.get("X-Vinext-Cache")).toBe("MISS");
      await response.text();
    }

    expect(stages.response).toHaveBeenCalledTimes(2);
    expect(entries.size).toBe(2);
    expect([...entries.values()].map((entry) => revalidatorInvocation(entry).request.url)).toEqual([
      "https://example.com/page?q=a",
      "https://example.com/page?q=b",
    ]);
  });

  describe("a path's own shell", () => {
    const shell = (html: string) => ({
      kind: "APP_PAGE" as const,
      html,
      rscData: undefined,
      headers: undefined,
      postponed: "state",
      status: undefined,
    });
    const shellContext = (part: "document" | "rsc") => ({
      appPageShellPart: part,
      cacheControl: { revalidate: 60 },
      revalidate: 60,
      tags: ["_N_T_/page"],
    });
    const dynamicResponse = () =>
      new Response("dynamic", { headers: { "Cache-Control": "private, no-store" } });

    async function fetchPage(
      handler: ReturnType<typeof createVinextResponseStoreHandler>,
      url = "https://example.com/page",
    ) {
      const ctx = context();
      const response = await handler.fetch(new Request(url), {} as never, ctx);
      const body = await response.text();
      await Promise.all(ctx.waitUntil.mock.calls.map(([promise]) => promise));
      return { body, response };
    }

    it("is stored under its page's keys and read through the gateway's read", async () => {
      dispatchWithIdentity();
      const { entries, store } = createMemoryStore();
      const handler = createVinextResponseStoreHandler(store);
      const dataCache = createResponseStoreDataCacheAdapter();
      const reads: unknown[] = [];
      stages.response.mockImplementation(async () => {
        const read = await dataCache.get("html:/page", { appPageShellPart: "document" });
        reads.push(read?.value);
        if (!read) {
          await dataCache.set("html:/page", shell("<!--shell-->"), shellContext("document"));
          await dataCache.set("rsc:/page", shell(""), shellContext("rsc"));
        }
        return dynamicResponse();
      });

      const first = await fetchPage(handler);
      // The shell's read was the gateway's.
      expect(store.fetch).toHaveBeenCalledTimes(1);
      const pageKey = store.fetch.mock.calls[0]![0].url;
      const stored = [...entries.entries()];
      expect(stored.map(([url]) => url)).toContain(pageKey);
      expect(stored).toHaveLength(2);
      // The RSC part leaves its edge copy, as the page's other part does.
      expect(stored.map(([url, entry]) => [url === pageKey, entry.options?.purgeExisting])).toEqual(
        [
          [true, true],
          [false, false],
        ],
      );
      for (const [, entry] of stored) {
        expect(entry.headers.get("X-Vinext-Response-Store-Page-Shell")).toBe("1");
        expect(entry.options?.revalidator?.id).toBe("vinext:data");
        // A shell regenerates as one, under the page's keys.
        expect(JSON.parse(String(entry.options?.revalidator?.args[1]))).toEqual({
          document: pageKey,
          ownShell: true,
          rsc: stored.find(([url]) => url !== pageKey)![0],
          shell: true,
        });
      }

      // Every query shares the page's shell, which is never served.
      const second = await fetchPage(handler, "https://example.com/page?q=a");
      expect(second.body).toBe("dynamic");
      expect(store.fetch).toHaveBeenCalledTimes(2);
      expect(reads).toEqual([undefined, shell("<!--shell-->")]);
      expect(first.body).toBe("dynamic");
    });

    it("hands an RSC navigation its page's RSC part through the gateway's read", async () => {
      dispatchWithIdentity();
      const { entries, store } = createMemoryStore();
      const handler = createVinextResponseStoreHandler(store);
      const dataCache = createResponseStoreDataCacheAdapter();
      stages.response.mockImplementationOnce(async () => {
        await dataCache.set("html:/page", shell("<!--shell-->"), shellContext("document"));
        await dataCache.set("rsc:/page", shell("rsc-shell"), shellContext("rsc"));
        return dynamicResponse();
      });
      await fetchPage(handler);
      const pageKey = store.fetch.mock.calls[0]![0].url;
      const rscKey = [...entries.keys()].find((url) => url !== pageKey)!;
      stages.request.mockImplementation(
        (request: Request, _env, _context, dispatchResponseStage) => {
          const props = { ...pageProps("/page"), isRscRequest: true };
          return dispatchResponseStage(request, props, {
            cache: "shared",
            cacheIdentity: {
              props,
              queryFree: true,
              request: new Request("https://example.com/page?_rsc", {
                headers: createCanonicalRscRequestHeaders(),
              }),
            },
          });
        },
      );
      const reads: unknown[] = [];
      stages.response.mockImplementationOnce(async () => {
        reads.push((await dataCache.get("rsc:/page", { appPageShellPart: "rsc" }))?.value);
        return dynamicResponse();
      });

      const navigation = await fetchPage(handler, "https://example.com/page?_rsc");

      expect(navigation.body).toBe("dynamic");
      expect(reads).toEqual([shell("rsc-shell")]);
      // The RSC part's read was the gateway's.
      expect(store.fetch.mock.calls.slice(1).map(([request]) => request.url)).toEqual([rscKey]);
    });

    it("regenerates under its page's keys", async () => {
      dispatchWithIdentity();
      const { entries, store } = createMemoryStore();
      const handler = createVinextResponseStoreHandler(store);
      const dataCache = createResponseStoreDataCacheAdapter();
      stages.response.mockImplementation(async () => {
        const read = await dataCache.get("html:/page", { appPageShellPart: "document" });
        if (!read) {
          await dataCache.set("html:/page", shell("<!--fresh-->"), shellContext("document"));
          await dataCache.set("rsc:/page", shell("fresh"), shellContext("rsc"));
        }
        return dynamicResponse();
      });
      await fetchPage(handler);
      const pageKey = store.fetch.mock.calls[0]![0].url;
      const rscKey = [...entries.keys()].find((url) => url !== pageKey)!;
      entries.delete(rscKey);

      const regenerated = await createVinextResponseStoreOptions().regenerate(
        {
          args: entries.get(pageKey)!.options!.revalidator!.args as string[],
          id: "vinext:data",
          reason: "stale",
          request: new Request(pageKey),
        } as never,
        { ctx: context(), env: {} } as never,
      );

      // The regeneration returns the document part for the Store to store
      // under its key, and stores the RSC part under the page's RSC key.
      expect(regenerated.headers.get("X-Vinext-Response-Store-Page-Shell")).toBe("1");
      expect(await regenerated.text()).toContain("<!--fresh-->");
      expect(entries.get(rscKey)?.body).toContain("fresh");
    });

    it("regenerates both parts when the Store regenerates one", async () => {
      dispatchWithIdentity();
      const { entries, store } = createMemoryStore();
      const handler = createVinextResponseStoreHandler(store);
      const dataCache = createResponseStoreDataCacheAdapter();
      let version = "first";
      const documentStates: unknown[] = [];
      stages.response.mockImplementation(async () => {
        const read = await dataCache.get("html:/page", { appPageShellPart: "document" });
        documentStates.push(read && (read.cacheState ?? "fresh"));
        if (!read || read.cacheState === "stale") {
          await dataCache.set("html:/page", shell(`<!--${version}-->`), shellContext("document"));
          await dataCache.set("rsc:/page", shell(version), shellContext("rsc"));
        }
        return dynamicResponse();
      });
      await fetchPage(handler);
      const pageKey = store.fetch.mock.calls[0]![0].url;
      const rscKey = [...entries.keys()].find((url) => url !== pageKey)!;
      version = "second";

      const regenerated = await createVinextResponseStoreOptions().regenerate(
        {
          args: entries.get(rscKey)!.options!.revalidator!.args as string[],
          id: "vinext:data",
          reason: "stale",
          request: new Request(rscKey),
        } as never,
        { ctx: context(), env: {} } as never,
      );

      // The document part, fresh to the Store, reads stale to the regeneration.
      expect(documentStates).toEqual([null, "stale"]);
      expect(await regenerated.text()).toContain("second");
      expect(entries.get(pageKey)?.body).toContain("<!--second-->");
    });

    it("fails a shell's read when the Store can't say what its page's key holds", async () => {
      dispatchWithIdentity();
      const { store } = createMemoryStore();
      const handler = createVinextResponseStoreHandler(store);
      const dataCache = createResponseStoreDataCacheAdapter();
      vi.spyOn(console, "error").mockImplementation(() => {});
      const reads: PromiseSettledResult<unknown>[] = [];
      stages.response.mockImplementation(async () => {
        store.fetch.mockRejectedValueOnce(new Error("unavailable"));
        reads.push(
          ...(await Promise.allSettled([dataCache.get("rsc:/page", { appPageShellPart: "rsc" })])),
        );
        return dynamicResponse();
      });

      await fetchPage(handler);

      // A page may be stored there, so a shell isn't written over it.
      expect(reads).toEqual([{ status: "rejected", reason: new Error("unavailable") }]);
    });

    it("purges a shell's edge copies when its page is stored over it", async () => {
      dispatchWithIdentity();
      const { entries, store } = createMemoryStore();
      const handler = createVinextResponseStoreHandler(store);
      const dataCache = createResponseStoreDataCacheAdapter();
      stages.response.mockImplementationOnce(async () => {
        await dataCache.set("html:/page", shell("<!--shell-->"), shellContext("document"));
        await dataCache.set("rsc:/page", shell(""), shellContext("rsc"));
        return dynamicResponse();
      });
      await fetchPage(handler);
      const pageKey = store.fetch.mock.calls[0]![0].url;
      const rscKey = [...entries.keys()].find((url) => url !== pageKey)!;
      stages.response.mockImplementationOnce(async () => {
        captureResponseStoreRscData(Promise.resolve(new TextEncoder().encode("rsc").buffer));
        return new Response("page", { headers: { "Cache-Control": "public, max-age=60" } });
      });

      await fetchPage(handler);

      expect(entries.get(pageKey)?.body).toBe("page");
      expect(entries.get(rscKey)?.body).toBe("rsc");
      expect([pageKey, rscKey].map((url) => entries.get(url)?.options?.purgeExisting)).toEqual([
        true,
        true,
      ]);
    });

    it("purges a shell's edge copies when its admitted page is stored over it", async () => {
      dispatchWithIdentity();
      const { entries, store } = createMemoryStore();
      const handler = createVinextResponseStoreHandler(store);
      const dataCache = createResponseStoreDataCacheAdapter();
      stages.response.mockImplementationOnce(async () => {
        await dataCache.set("html:/page", shell("<!--shell-->"), shellContext("document"));
        await dataCache.set("rsc:/page", shell(""), shellContext("rsc"));
        return dynamicResponse();
      });
      await fetchPage(handler);
      const pageKey = store.fetch.mock.calls[0]![0].url;
      const rscKey = [...entries.keys()].find((url) => url !== pageKey)!;
      stages.response.mockImplementationOnce(async () => {
        captureResponseStoreRscData(Promise.resolve(new TextEncoder().encode("rsc").buffer));
        const response = new Response("page", {
          headers: { "Cache-Control": "public, max-age=60" },
        });
        return deferResponseStoreAdmission(response, async (admitted) => admitted) ?? response;
      });

      await fetchPage(handler);

      expect(entries.get(pageKey)?.body).toBe("page");
      expect(entries.get(rscKey)?.body).toBe("rsc");
      expect([pageKey, rscKey].map((url) => entries.get(url)?.options?.purgeExisting)).toEqual([
        true,
        true,
      ]);
    });

    it("purges a shell's other part the render found when its page is stored over it", async () => {
      dispatchWithIdentity();
      const { entries, store } = createMemoryStore();
      const handler = createVinextResponseStoreHandler(store);
      const dataCache = createResponseStoreDataCacheAdapter();
      stages.response.mockImplementationOnce(async () => {
        await dataCache.set("html:/page", shell("<!--shell-->"), shellContext("document"));
        return dynamicResponse();
      });
      await fetchPage(handler);
      const pageKey = store.fetch.mock.calls[0]![0].url;
      // An RSC navigation finds no RSC part, and reads the shell's document.
      dispatchWithIdentity(true, { isRscRequest: true });
      const reads: unknown[] = [];
      stages.response.mockImplementationOnce(async () => {
        reads.push((await dataCache.get("html:/page", { appPageShellPart: "document" }))?.value);
        captureResponseStoreAppPageDocument()?.({ html: "page" });
        return new Response("rsc", { headers: { "Cache-Control": "public, max-age=60" } });
      });

      await fetchPage(handler);

      expect(reads).toEqual([shell("<!--shell-->")]);
      expect(entries.get(pageKey)?.body).toBe("page");
      expect(entries.get(pageKey)?.options?.purgeExisting).toBe(true);
    });

    it("re-renders a warm-up whose page's RSC part is a shell", async () => {
      dispatchWithIdentity();
      const { entries, store } = createMemoryStore();
      const handler = createVinextResponseStoreHandler(store);
      const dataCache = createResponseStoreDataCacheAdapter();
      stages.response.mockImplementationOnce(async () => {
        await dataCache.set("html:/page", shell("<!--shell-->"), shellContext("document"));
        await dataCache.set("rsc:/page", shell(""), shellContext("rsc"));
        return dynamicResponse();
      });
      await fetchPage(handler);
      const pageKey = store.fetch.mock.calls[0]![0].url;
      const rscKey = [...entries.keys()].find((url) => url !== pageKey)!;
      const rscShell = entries.get(rscKey)!;
      // The document is stored, its RSC part is still the shell's.
      entries.set(pageKey, {
        body: "page",
        headers: new Headers({ "Cache-Control": "public, max-age=60" }),
        options: undefined,
        status: 200,
      });
      entries.set(rscKey, rscShell);
      const reads: unknown[] = [];
      stages.response.mockImplementationOnce(async () => {
        reads.push((await dataCache.get("html:/page", { appPageShellPart: "document" }))?.value);
        captureResponseStoreRscData(Promise.resolve(new TextEncoder().encode("rsc").buffer));
        return new Response("page", { headers: { "Cache-Control": "public, max-age=60" } });
      });

      const warmup = context();
      const response = await handler.fetch(
        new Request("https://example.com/page", {
          headers: { "user-agent": "vinext-cloudflare-cdn-warm" },
        }),
        {} as never,
        warmup,
      );
      await response.text();

      // The render reads the document's page from the Store, not a shell.
      expect(reads).toEqual([
        expect.objectContaining({ kind: "APP_PAGE", html: "", postponed: undefined }),
      ]);
      expect(entries.get(rscKey)?.body).toBe("rsc");
      // Only the shell's edge copy is purged.
      expect([pageKey, rscKey].map((url) => entries.get(url)?.options?.purgeExisting)).toEqual([
        undefined,
        true,
      ]);
    });

    it("renders a page whose key holds a warm-up's shell for a dispatch storing only its own part", async () => {
      dispatchWithIdentity(false);
      const { entries, store } = createMemoryStore();
      const handler = createVinextResponseStoreHandler(store);
      const dataCache = createResponseStoreDataCacheAdapter();
      // A warm-up stores both parts, so the path's shell lands under the key.
      stages.response.mockImplementationOnce(async () => {
        await dataCache.set("html:/page", shell("<!--shell-->"), shellContext("document"));
        return dynamicResponse();
      });
      const warmup = context();
      await (
        await handler.fetch(
          new Request("https://example.com/page", {
            headers: { "user-agent": "vinext-cloudflare-cdn-warm" },
          }),
          {} as never,
          warmup,
        )
      ).text();
      await Promise.all(warmup.waitUntil.mock.calls.map(([promise]) => promise));
      expect([...entries.values()].some((entry) => entry.body.includes("<!--shell-->"))).toBe(true);
      stages.response.mockImplementationOnce(
        async () => new Response("page", { headers: { "Cache-Control": "public, max-age=60" } }),
      );

      const { body, response } = await fetchPage(handler);

      expect(body).toBe("page");
      expect(response.headers.get("x-vinext-cache")).not.toBe("HIT");
    });

    it("leaves a shell it can't read to the render's read", async () => {
      dispatchWithIdentity();
      const { store } = createMemoryStore();
      const handler = createVinextResponseStoreHandler(store);
      const dataCache = createResponseStoreDataCacheAdapter();
      vi.spyOn(console, "error").mockImplementation(() => {});
      stages.response.mockImplementationOnce(async () => {
        await dataCache.set("html:/page", shell("<!--shell-->"), shellContext("document"));
        return dynamicResponse();
      });
      await fetchPage(handler);
      const stored = store.fetch.getMockImplementation()!;
      store.fetch.mockImplementationOnce(async (request: Request) => {
        const response = await stored(request);
        const body = new ReadableStream({
          pull(controller) {
            controller.error(new Error("reset"));
          },
        });
        return new Response(body, response);
      });
      const reads: unknown[] = [];
      stages.response.mockImplementationOnce(async () => {
        reads.push((await dataCache.get("html:/page", { appPageShellPart: "document" }))?.value);
        return dynamicResponse();
      });

      await fetchPage(handler);

      expect(reads).toEqual([shell("<!--shell-->")]);
      expect(store.fetch).toHaveBeenCalledTimes(3);
    });

    it("leaves a shell its gateway's lookup failed to read to the render's read", async () => {
      dispatchWithIdentity();
      const { store } = createMemoryStore();
      const handler = createVinextResponseStoreHandler(store);
      const dataCache = createResponseStoreDataCacheAdapter();
      vi.spyOn(console, "error").mockImplementation(() => {});
      stages.response.mockImplementationOnce(async () => {
        await dataCache.set("html:/page", shell("<!--shell-->"), shellContext("document"));
        return dynamicResponse();
      });
      await fetchPage(handler);
      store.fetch.mockRejectedValueOnce(new Error("unavailable"));
      const reads: unknown[] = [];
      stages.response.mockImplementationOnce(async () => {
        reads.push((await dataCache.get("html:/page", { appPageShellPart: "document" }))?.value);
        return dynamicResponse();
      });

      await fetchPage(handler);

      expect(reads).toEqual([shell("<!--shell-->")]);
    });

    it("purges a shell the render found after its gateway's lookup failed", async () => {
      dispatchWithIdentity();
      const { entries, store } = createMemoryStore();
      const handler = createVinextResponseStoreHandler(store);
      const dataCache = createResponseStoreDataCacheAdapter();
      vi.spyOn(console, "error").mockImplementation(() => {});
      stages.response.mockImplementationOnce(async () => {
        await dataCache.set("html:/page", shell("<!--shell-->"), shellContext("document"));
        await dataCache.set("rsc:/page", shell(""), shellContext("rsc"));
        return dynamicResponse();
      });
      await fetchPage(handler);
      const pageKey = store.fetch.mock.calls[0]![0].url;
      const rscKey = [...entries.keys()].find((url) => url !== pageKey)!;
      store.fetch.mockRejectedValueOnce(new Error("unavailable"));
      stages.response.mockImplementationOnce(async () => {
        await dataCache.get("html:/page", { appPageShellPart: "document" });
        captureResponseStoreRscData(Promise.resolve(new TextEncoder().encode("rsc").buffer));
        return new Response("page", { headers: { "Cache-Control": "public, max-age=60" } });
      });

      await fetchPage(handler);

      expect(entries.get(pageKey)?.body).toBe("page");
      expect([pageKey, rscKey].map((url) => entries.get(url)?.options?.purgeExisting)).toEqual([
        true,
        true,
      ]);
    });

    it("regenerates a shell under the data cache's keys with both of its parts", async () => {
      dispatchWithIdentity(false);
      const { entries, store } = createMemoryStore();
      const handler = createVinextResponseStoreHandler(store);
      const dataCache = createResponseStoreDataCacheAdapter();
      let version = "first";
      const documentStates: unknown[] = [];
      stages.response.mockImplementation(async () => {
        const read = await dataCache.get("html:/page", { appPageShellPart: "document" });
        documentStates.push(read && (read.cacheState ?? "fresh"));
        if (!read || read.cacheState === "stale") {
          await dataCache.set("html:/page", shell(`<!--${version}-->`), shellContext("document"));
          await dataCache.set("rsc:/page", shell(version), shellContext("rsc"));
        }
        return dynamicResponse();
      });
      await fetchPage(handler);
      const [documentKey, rscKey] = [...entries.keys()];
      expect(new URL(documentKey!).pathname).toContain("__vinext_data");
      version = "second";

      const regenerated = await createVinextResponseStoreOptions().regenerate(
        {
          args: entries.get(rscKey!)!.options!.revalidator!.args as string[],
          id: "vinext:data",
          reason: "stale",
          request: new Request(rscKey!),
        } as never,
        { ctx: context(), env: {} } as never,
      );

      expect(documentStates).toEqual([null, "stale"]);
      expect(await regenerated.text()).toContain("second");
      expect(entries.get(documentKey!)?.body).toContain("<!--second-->");
    });

    it("reads a shell's parts as they are in a replay of another entry", async () => {
      dispatchWithIdentity();
      const { entries, store } = createMemoryStore();
      const handler = createVinextResponseStoreHandler(store);
      const dataCache = createResponseStoreDataCacheAdapter();
      const documentStates: unknown[] = [];
      stages.response.mockImplementation(async () => {
        const read = await dataCache.get("html:/page", { appPageShellPart: "document" });
        documentStates.push(read && (read.cacheState ?? "fresh"));
        if (!read) {
          await dataCache.set("html:/page", shell("<!--shell-->"), shellContext("document"));
          await dataCache.set("rsc:/page", shell(""), shellContext("rsc"));
        }
        await dataCache.set(
          "data:/page",
          { kind: "FETCH", data: { body: "", headers: {}, url: "" }, revalidate: 60 } as never,
          { revalidate: 60, tags: [] },
        );
        return dynamicResponse();
      });
      await fetchPage(handler);
      const pageKey = store.fetch.mock.calls[0]![0].url;
      const dataKey = [...entries.entries()].find(
        ([, entry]) => !entry.headers.has("X-Vinext-Response-Store-Page-Shell"),
      )![0];
      const fetches = store.fetch.mock.calls.length;

      await createVinextResponseStoreOptions().regenerate(
        {
          args: entries.get(dataKey)!.options!.revalidator!.args as string[],
          id: "vinext:data",
          reason: "stale",
          request: new Request(dataKey),
        } as never,
        { ctx: context(), env: {} } as never,
      );

      // The replay reads the shell under its page's key, still fresh.
      expect(store.fetch.mock.calls[fetches]![0].url).toBe(pageKey);
      expect(documentStates).toEqual([null, "fresh"]);
    });

    it.each([
      ["a Route Handler", false, { isRscRequest: false, kind: "app-route-handler" }],
      ["an App page", true, {}],
    ])("serves %s that sets a shell's marker itself", async (_name, withIdentity, overrides) => {
      dispatchWithIdentity(withIdentity, overrides);
      stages.response.mockImplementation(
        async () =>
          new Response("route", {
            headers: {
              "Cache-Control": "public, max-age=60",
              "X-Vinext-Response-Store-Page-Shell": "1",
            },
          }),
      );
      const { store } = createMemoryStore();
      const handler = createVinextResponseStoreHandler(store);

      await fetchPage(handler, "https://example.com/route");
      const second = await fetchPage(handler, "https://example.com/route");

      expect(second.body).toBe("route");
      expect(second.response.headers.get("X-Vinext-Cache")).toBe("HIT");
      expect(stages.response).toHaveBeenCalledTimes(1);
    });

    it("leaves a page stored under its page's key to the render", async () => {
      dispatchWithIdentity();
      const { entries, store } = createMemoryStore();
      const handler = createVinextResponseStoreHandler(store);
      const dataCache = createResponseStoreDataCacheAdapter();
      stages.response.mockImplementationOnce(async () => {
        captureResponseStoreRscData(Promise.resolve(new TextEncoder().encode("rsc").buffer));
        return new Response("html", { headers: { "Cache-Control": "public, max-age=60" } });
      });
      await fetchPage(handler);
      const pageKey = store.fetch.mock.calls[0]![0].url;
      // The document's entry is gone, its RSC payload's stays.
      entries.delete(pageKey);
      const reads: unknown[] = [];
      stages.response.mockImplementationOnce(async () => {
        reads.push(
          (await dataCache.get("html:/page", { appPageShellPart: "document" }))?.value,
          (await dataCache.get("rsc:/page", { appPageShellPart: "rsc" }))?.value,
        );
        return dynamicResponse();
      });

      await fetchPage(handler);

      expect(reads).toEqual([
        undefined,
        expect.objectContaining({ kind: "APP_PAGE", html: "", postponed: undefined }),
      ]);
      expect(store.purge).not.toHaveBeenCalled();
    });
  });

  it("stores both parts of a page only under a query-free identity", async () => {
    stages.response.mockImplementation(async () => {
      captureResponseStoreRscData(Promise.resolve(new TextEncoder().encode("rsc").buffer));
      return new Response("html", { headers: { "Cache-Control": "public, max-age=60" } });
    });
    const storedUrls = async () => {
      const { entries, store } = createMemoryStore();
      const handler = createVinextResponseStoreHandler(store);
      const ctx = context();
      const response = await handler.fetch(
        new Request("https://example.com/page?q=a"),
        {} as never,
        ctx,
      );
      await response.text();
      await Promise.all(ctx.waitUntil.mock.calls.map(([promise]) => promise));
      return [...entries.values()].map((entry) => revalidatorInvocation(entry).request.url);
    };

    dispatchWithIdentity();
    expect((await storedUrls()).sort()).toEqual([
      "https://example.com/page",
      "https://example.com/page?_rsc",
    ]);

    // An identity that keeps the query, as a public cache policy's does, is
    // cached per full URL, so it stores its own part.
    stages.request.mockImplementation((request: Request, _env, _context, dispatchResponseStage) => {
      const props = pageProps("/page?q=a");
      return dispatchResponseStage(request, props, {
        cache: "shared",
        cacheIdentity: { props, request: new Request(request.url) },
      });
    });
    expect(await storedUrls()).toEqual(["https://example.com/page?q=a"]);
  });

  it("stores and regenerates App page RSC without the request's params and path headers", async () => {
    dispatchWithIdentity(true, { isRscRequest: true });
    const rscHeaders = {
      "Cache-Control": "public, max-age=60",
      "X-Vinext-Params": encodeURIComponent(JSON.stringify({ slug: "page" })),
      "X-Vinext-Rendered-Path-And-Search": encodeURIComponent("/page?q=a"),
    };
    stages.response.mockImplementation(async () => new Response("rsc", { headers: rscHeaders }));
    const { entries, store } = createMemoryStore();
    const handler = createVinextResponseStoreHandler(store);

    const miss = await handler.fetch(
      new Request("https://example.com/page?q=a"),
      {} as never,
      context(),
    );
    // The request stage recomposes both headers for every App page RSC
    // response, HITs included.
    expect(miss.headers.get("X-Vinext-Rendered-Path-And-Search")).toBe(
      encodeURIComponent("/page?q=a"),
    );
    await miss.text();
    const [entry] = [...entries.values()];
    expect(entry?.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect(entry?.headers.has("x-vinext-cloudflare-shared-response-stage")).toBe(false);
    expect(entry?.headers.has("X-Vinext-Params")).toBe(false);
    expect(entry?.headers.has("X-Vinext-Rendered-Path-And-Search")).toBe(false);

    stages.response.mockClear();
    const regenerated = await createVinextResponseStoreOptions().regenerate(
      {
        args: entry!.options!.revalidator!.args as string[],
        id: "vinext:response",
        reason: "stale",
        request: new Request("https://example.com/page"),
      } as never,
      { ctx: context(), env: {} } as never,
    );
    const [replayedRequest, , , replayedProps, , replayedOptions] = stages.response.mock.calls[0]!;
    expect((replayedRequest as Request).url).toBe("https://example.com/page");
    expect(replayedProps).toMatchObject({ resolvedUrl: "/page" });
    // No client waits on a regeneration, so it renders the document whole.
    // Only the store invokes it, for an entry it holds, so admission is known.
    expect(replayedOptions).toEqual({
      cache: "shared",
      regeneratesStoredEntry: true,
      renderWholeDocument: true,
    });
    expect(regenerated.headers.has("X-Vinext-Params")).toBe(false);
    expect(regenerated.headers.has("X-Vinext-Rendered-Path-And-Search")).toBe(false);
  });

  it("stores and regenerates an intercepted App page RSC with its params", async () => {
    // An intercepted response's params include its target's, which the
    // request stage doesn't match, so they can't be recomposed.
    dispatchWithIdentity(true, {
      interceptionContext: "/feed",
      isRscRequest: true,
      matchKind: "interception",
    });
    const params = encodeURIComponent(JSON.stringify({ id: "1" }));
    stages.response.mockImplementation(
      async () =>
        new Response("rsc", {
          headers: {
            "Cache-Control": "public, max-age=60",
            "X-Vinext-Params": params,
            "X-Vinext-Rendered-Path-And-Search": encodeURIComponent("/photos/1?q=a"),
          },
        }),
    );
    const { entries, store } = createMemoryStore();
    await (
      await createVinextResponseStoreHandler(store).fetch(
        new Request("https://example.com/photos/1?q=a"),
        {} as never,
        context(),
      )
    ).text();
    const [entry] = [...entries.values()];
    expect(entry?.headers.get("X-Vinext-Params")).toBe(params);
    expect(entry?.headers.has("X-Vinext-Rendered-Path-And-Search")).toBe(false);

    const regenerated = await createVinextResponseStoreOptions().regenerate(
      {
        args: entry!.options!.revalidator!.args as string[],
        id: "vinext:response",
        reason: "stale",
        request: new Request("https://example.com/photos/1"),
      } as never,
      { ctx: context(), env: {} } as never,
    );
    expect(regenerated.headers.get("X-Vinext-Params")).toBe(params);
    expect(regenerated.headers.has("X-Vinext-Rendered-Path-And-Search")).toBe(false);
  });

  it.each(["private, max-age=10", "no-store", "no-cache"])(
    "guards provisional browser policy before deferred admission: %s",
    async (cacheControl) => {
      dispatchWithIdentity(true, { kind: "app-page", isRscRequest: false });
      stages.response.mockImplementation(async () => {
        const response = new Response("provisional", {
          headers: { "Cache-Control": cacheControl, "Cloudflare-CDN-Cache-Control": "max-age=60" },
        });
        return (
          deferResponseStoreAdmission(response, async (admitted) => {
            // Completion can discover a late dynamic API and reject admission.
            await admitted.arrayBuffer();
            return new Response(null, { headers: { "Cache-Control": "no-store" } });
          }) ?? response
        );
      });
      const { store } = createMemoryStore();
      const ctx = context();
      const response = await createVinextResponseStoreHandler(store).fetch(
        new Request("https://example.com/provisional"),
        {} as never,
        ctx,
      );
      expect(response.headers.get("Cache-Control")).toBe(
        cacheControl.startsWith("private")
          ? "no-store, must-revalidate"
          : cacheControl === "no-cache"
            ? "no-cache"
            : cacheControl,
      );
      await response.text();
      await Promise.all(ctx.waitUntil.mock.calls.map(([promise]) => promise));
      expect(store.put).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["an App route handler", "stored", { isRscRequest: false, kind: "app-route-handler" }],
    ["an App route handler", "admitted", { isRscRequest: false, kind: "app-route-handler" }],
    ["an App page HTML response", "stored", { isRscRequest: false, kind: "app-page" }],
  ])("keeps params and path headers that %s returns when %s", async (_name, path, overrides) => {
    // The request stage recomposes these headers only for App page RSC
    // responses, so every other entry must replay them as rendered.
    dispatchWithIdentity(overrides.kind === "app-page", overrides);
    const routeHeaders = {
      "Cache-Control": "public, max-age=60",
      "X-Vinext-Params": encodeURIComponent(JSON.stringify({ slug: "route" })),
      "X-Vinext-Rendered-Path-And-Search": encodeURIComponent("/route"),
    };
    stages.response.mockImplementation(async () => {
      const response = new Response("route", { headers: routeHeaders });
      return path === "admitted"
        ? (deferResponseStoreAdmission(response, async (admitted) => admitted) ?? response)
        : response;
    });
    const { entries, store } = createMemoryStore();
    const handler = createVinextResponseStoreHandler(store);

    for (const expectedStatus of ["MISS", "HIT"]) {
      const ctx = context();
      const response = await handler.fetch(
        new Request("https://example.com/route"),
        {} as never,
        ctx,
      );
      expect(response.headers.get("X-Vinext-Cache")).toBe(expectedStatus);
      if (path === "admitted" && expectedStatus === "MISS") {
        expect(response.headers.get("Cache-Control")).toBe("no-store, must-revalidate");
      }
      expect(response.headers.get("X-Vinext-Params")).toBe(routeHeaders["X-Vinext-Params"]);
      expect(response.headers.get("X-Vinext-Rendered-Path-And-Search")).toBe(
        routeHeaders["X-Vinext-Rendered-Path-And-Search"],
      );
      await response.text();
      await Promise.all(ctx.waitUntil.mock.calls.map(([promise]) => promise));
    }
    expect(stages.response).toHaveBeenCalledTimes(1);

    const [entry] = [...entries.values()];
    const regenerated = await createVinextResponseStoreOptions().regenerate(
      {
        args: entry!.options!.revalidator!.args as string[],
        id: "vinext:response",
        reason: "stale",
        request: new Request("https://example.com/route"),
      } as never,
      { ctx: context(), env: {} } as never,
    );
    expect(regenerated.headers.get("X-Vinext-Params")).toBe(routeHeaders["X-Vinext-Params"]);
    expect(regenerated.headers.get("X-Vinext-Rendered-Path-And-Search")).toBe(
      routeHeaders["X-Vinext-Rendered-Path-And-Search"],
    );
  });

  it("seeds the canonical RSC entry under the identity during warmup", async () => {
    dispatchWithIdentity();
    stages.response.mockImplementation(async () => {
      captureResponseStoreRscData(Promise.resolve(new TextEncoder().encode("rsc").buffer));
      return new Response("html", { headers: { "Cache-Control": "public, max-age=60" } });
    });
    const { entries, store } = createMemoryStore();
    const handler = createVinextResponseStoreHandler(store);

    const warmup = await handler.fetch(
      new Request("https://example.com/page?q=a", {
        headers: { "user-agent": "vinext-cloudflare-cdn-warm" },
      }),
      {} as never,
      context(),
    );
    await warmup.text();

    // The seed is stored first, so a failed write leaves the document missing too.
    const invocations = [...entries.values()].map(revalidatorInvocation);
    expect(invocations).toEqual([
      expect.objectContaining({
        props: expect.objectContaining({ isRscRequest: true, resolvedUrl: "/page" }),
        request: expect.objectContaining({ url: "https://example.com/page?_rsc" }),
      }),
      expect.objectContaining({
        props: expect.objectContaining({ isRscRequest: false, resolvedUrl: "/page" }),
        request: expect.objectContaining({ url: "https://example.com/page" }),
      }),
    ]);
    // Both parts regenerate together.
    expect([...entries.values()].map((entry) => entry.options?.revalidator?.args[0])).toEqual([
      "vinext:page-parts",
      "vinext:page-parts",
    ]);
    // Neither write purges an edge copy. Regenerations write the other part
    // the same way.
    expect([...entries.values()].map((entry) => entry.options?.purgeExisting)).toEqual([
      undefined,
      undefined,
    ]);

    // A later canonical RSC navigation with any query reaches the seeded entry.
    stages.response.mockClear();
    stages.request.mockImplementation((_request, _env, _context, dispatchResponseStage) => {
      const props = { ...pageProps("/page"), isRscRequest: true };
      return dispatchResponseStage(
        new Request("https://example.com/page?q=b&_rsc", {
          headers: createCanonicalRscRequestHeaders(),
        }),
        { ...props, resolvedUrl: "/page?q=b" },
        {
          cache: "shared",
          cacheIdentity: {
            props,
            queryFree: true,
            request: new Request("https://example.com/page?_rsc", {
              headers: createCanonicalRscRequestHeaders(),
            }),
          },
        },
      );
    });
    const rsc = await handler.fetch(
      new Request("https://example.com/page?q=b&_rsc"),
      {} as never,
      context(),
    );
    expect(rsc.headers.get("X-Vinext-Cache")).toBe("HIT");
    expect(await rsc.text()).toBe("rsc");
    expect(stages.response).not.toHaveBeenCalled();
  });

  // As in Next.js, the page's RSC entry takes its document's status, and a
  // redirect is a 200 that carries its location. The request stage sends a
  // marked 403 or 404 to a Link's segment prefetch as a 200.
  it.each([
    { documentStatus: 404, location: null, marker: "404", rscStatus: 404 },
    { documentStatus: 403, location: null, marker: "403", rscStatus: 403 },
    { documentStatus: 307, location: "/target", marker: null, rscStatus: 200 },
  ])(
    "seeds the RSC entry of a $documentStatus document with status $rscStatus",
    async ({ documentStatus, location, marker, rscStatus }) => {
      dispatchWithIdentity();
      stages.response.mockImplementation(async () => {
        captureResponseStoreRscData(Promise.resolve(new TextEncoder().encode("rsc").buffer));
        return new Response("html", {
          headers: {
            "Cache-Control": "public, max-age=60",
            ...(location ? { Location: location } : {}),
          },
          status: documentStatus,
        });
      });
      const { entries, store } = createMemoryStore();

      const warmup = await createVinextResponseStoreHandler(store).fetch(
        new Request("https://example.com/page", {
          headers: { "user-agent": "vinext-cloudflare-cdn-warm" },
        }),
        {} as never,
        context(),
      );
      await warmup.text();

      const stored = [...entries.values()].map((entry) => ({
        body: entry.body,
        location: entry.headers.get("Location"),
        marker: entry.headers.get(VINEXT_SPECIAL_ERROR_STATUS_HEADER),
        status: entry.status,
      }));
      expect(stored).toEqual([
        { body: "rsc", location, marker, status: rscStatus },
        { body: "html", location, marker: null, status: documentStatus },
      ]);
    },
  );

  it("stores, serves and regenerates an admitted RSC response with its completed status", async () => {
    dispatchWithIdentity(true, { isRscRequest: true });
    stages.response.mockImplementation(async () => {
      const response = new Response("rsc", {
        headers: { "Cache-Control": "no-store, must-revalidate" },
      });
      return (
        deferResponseStoreAdmission(
          response,
          async (admitted) =>
            new Response(await admitted.arrayBuffer(), {
              headers: { "Cache-Control": "public, max-age=60" },
              status: 403,
            }),
        ) ?? response
      );
    });
    const { entries, store } = createMemoryStore();
    const handler = createVinextResponseStoreHandler(store);

    const missContext = context();
    const miss = await handler.fetch(
      new Request("https://example.com/page"),
      {} as never,
      missContext,
    );
    expect(miss.status).toBe(200);
    expect(await miss.text()).toBe("rsc");
    await Promise.all(missContext.waitUntil.mock.calls.map(([promise]) => promise));
    const [entry] = [...entries.values()];
    expect(entry?.status).toBe(403);

    const hit = await handler.fetch(
      new Request("https://example.com/page"),
      {} as never,
      context(),
    );
    expect(hit.status).toBe(403);
    expect(hit.headers.get("X-Vinext-Cache")).toBe("HIT");
    expect(await hit.text()).toBe("rsc");

    stages.response.mockImplementation(
      async () =>
        new Response("regenerated", {
          headers: { "Cache-Control": "public, max-age=60" },
          status: 403,
        }),
    );
    const regenerated = await createVinextResponseStoreOptions().regenerate(
      {
        args: entry!.options!.revalidator!.args as string[],
        id: "vinext:response",
        reason: "stale",
        request: new Request("https://example.com/page"),
      } as never,
      { ctx: context(), env: {} } as never,
    );
    expect(regenerated.status).toBe(403);
    expect(await regenerated.text()).toBe("regenerated");
  });

  // Next.js's ETag hashes the page it sends, so a regeneration that renders
  // the same page keeps the validator its clients hold.
  it("stores a page with Next.js's ETag of its payload", async () => {
    dispatchWithIdentity();
    let body = "page";
    stages.response.mockImplementation(async (request: Request) => {
      const isWarmup = request.headers.get("user-agent") === "vinext-cloudflare-cdn-warm";
      if (isWarmup) {
        captureResponseStoreRscData(Promise.resolve(new TextEncoder().encode("rsc").buffer));
      }
      // The stored ETag replaces one the render set.
      const response = new Response(body, {
        headers: {
          "Cache-Control": "public, max-age=60",
          ...(isWarmup ? {} : { ETag: 'W/"rendered"' }),
        },
      });
      return isWarmup
        ? response
        : (deferResponseStoreAdmission(response, async (admitted) => admitted) ?? response);
    });
    const { entries, store } = createMemoryStore();
    const handler = createVinextResponseStoreHandler(store);

    const missContext = context();
    const miss = await handler.fetch(
      new Request("https://example.com/a"),
      {} as never,
      missContext,
    );
    await miss.text();
    await Promise.all(missContext.waitUntil.mock.calls.map(([promise]) => promise));
    body = "\uFEFFwarmed";
    const warmup = await handler.fetch(
      new Request("https://example.com/b", {
        headers: { "user-agent": "vinext-cloudflare-cdn-warm" },
      }),
      {} as never,
      context(),
    );
    await warmup.text();

    const stored = [...entries.values()];
    // Next.js decodes the rendered page as a stream, which drops a BOM. It
    // sends a page's RSC payload from a Buffer, without an ETag. The warm-up
    // stores the RSC payload before its document.
    expect(stored.map((entry) => entry.headers.get("ETag"))).toEqual([
      generateETag("page"),
      null,
      generateETag("warmed"),
    ]);
    const hit = await handler.fetch(
      new Request("https://example.com/a", {
        headers: { "Cache-Control": "max-age=0", "If-None-Match": generateETag("page") },
      }),
      {} as never,
      context(),
    );
    expect(hit.status).toBe(304);
    expect(hit.headers.get("X-Vinext-Cache")).toBe("HIT");

    body = "page";
    const regenerated = await createVinextResponseStoreOptions().regenerate(
      {
        args: stored[0]!.options!.revalidator!.args as string[],
        id: "vinext:response",
        reason: "stale",
        request: new Request("https://example.com/a"),
      } as never,
      { ctx: context(), env: {} } as never,
    );
    expect(regenerated.headers.get("ETag")).toBe(generateETag("page"));
    expect(await regenerated.text()).toBe("page");
  });

  // Next.js sends a route handler's ETag, if it sets one, and a page's RSC
  // payload without one, so the store's per-revision ETag never reaches a HIT.
  it.each([
    ["a route handler", { isRscRequest: false, kind: "app-route-handler" }, null],
    [
      "a route handler that sets an ETag",
      { isRscRequest: false, kind: "app-route-handler" },
      'W/"app"',
    ],
    ["a page's RSC payload", { isRscRequest: true }, null],
  ])("sends %s with its own ETag on a HIT", async (_name, overrides, etag) => {
    dispatchWithIdentity(false, overrides);
    stages.response.mockImplementation(
      async () =>
        new Response("payload", {
          headers: { "Cache-Control": "public, max-age=60", ...(etag ? { ETag: etag } : {}) },
        }),
    );
    const { store } = createMemoryStore();
    // The store gives an entry without an ETag a per-revision one.
    const fetch = store.fetch;
    store.fetch = vi.fn(async (request: Request) => {
      const response = await fetch(request);
      if (response.status !== 200 || response.headers.has("ETag")) return response;
      const headers = new Headers(response.headers);
      headers.set("ETag", 'W/"entry:1"');
      return new Response(response.body, { headers, status: response.status });
    });
    const handler = createVinextResponseStoreHandler(store);

    await (
      await handler.fetch(new Request("https://example.com/a"), {} as never, context())
    ).text();
    const hit = await handler.fetch(
      new Request("https://example.com/a", {
        headers: { "Cache-Control": "max-age=0", "If-None-Match": "*" },
      }),
      {} as never,
      context(),
    );

    expect(hit.headers.get("X-Vinext-Cache")).toBe("HIT");
    expect(hit.status).toBe(200);
    expect(hit.headers.get("ETag")).toBe(etag);
    expect([...hit.headers.keys()].some((name) => name.includes("without-etag"))).toBe(false);
    expect(await hit.text()).toBe("payload");
  });

  // Next.js gives a Pages page its ETag whatever its status.
  it.each([401, 403])("stores a Pages page with status %i with its ETag", async (status) => {
    dispatchWithIdentity(true, {
      isDataRequest: false,
      kind: "hybrid-pages",
      resourceKind: "page",
    });
    stages.response.mockImplementation(
      async () =>
        new Response("denied", { headers: { "Cache-Control": "public, max-age=60" }, status }),
    );
    const { entries, store } = createMemoryStore();
    const handler = createVinextResponseStoreHandler(store);

    await (
      await handler.fetch(new Request("https://example.com/a"), {} as never, context())
    ).text();
    expect([...entries.values()][0]?.headers.get("ETag")).toBe(generateETag("denied"));

    const hit = await handler.fetch(
      new Request("https://example.com/a", {
        headers: { "Cache-Control": "max-age=0", "If-None-Match": generateETag("denied") },
      }),
      {} as never,
      context(),
    );
    expect(hit.headers.get("X-Vinext-Cache")).toBe("HIT");
    expect(hit.status).toBe(304);
  });

  // With `generateEtags: false`, Next.js sends a page without an ETag, so it
  // never answers a conditional request with a 304.
  it("gives a page no ETag with generateEtags: false", async () => {
    vi.stubEnv("__VINEXT_GENERATE_ETAGS", "false");
    try {
      dispatchWithIdentity();
      stages.response.mockImplementation(
        async () => new Response("page", { headers: { "Cache-Control": "public, max-age=60" } }),
      );
      const { entries, store } = createMemoryStore();
      // The store gives an entry without an ETag a per-revision one.
      const fetch = store.fetch;
      store.fetch = vi.fn(async (request: Request) => {
        const response = await fetch(request);
        if (response.status !== 200) return response;
        const headers = new Headers(response.headers);
        headers.set("ETag", 'W/"entry:1"');
        return new Response(response.body, { headers, status: response.status });
      });
      const handler = createVinextResponseStoreHandler(store);

      await (
        await handler.fetch(new Request("https://example.com/page"), {} as never, context())
      ).text();
      expect([...entries.values()][0]?.headers.has("ETag")).toBe(false);

      const hit = await handler.fetch(
        new Request("https://example.com/page", {
          headers: { "Cache-Control": "max-age=0", "If-None-Match": "*" },
        }),
        {} as never,
        context(),
      );
      expect(hit.status).toBe(200);
      expect(hit.headers.get("X-Vinext-Cache")).toBe("HIT");
      expect(hit.headers.has("ETag")).toBe(false);
      expect(await hit.text()).toBe("page");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps a page's own ETag with generateEtags: false but never sends a 304", async () => {
    vi.stubEnv("__VINEXT_GENERATE_ETAGS", "false");
    try {
      dispatchWithIdentity();
      stages.response.mockImplementation(
        async () =>
          new Response("page", {
            headers: { "Cache-Control": "public, max-age=60", ETag: '"own"' },
          }),
      );
      const { store } = createMemoryStore();
      const handler = createVinextResponseStoreHandler(store);

      await (
        await handler.fetch(new Request("https://example.com/page"), {} as never, context())
      ).text();
      const hit = await handler.fetch(
        new Request("https://example.com/page", {
          headers: { "Cache-Control": "max-age=0", "If-None-Match": '"own"' },
        }),
        {} as never,
        context(),
      );
      expect(hit.status).toBe(200);
      expect(hit.headers.get("X-Vinext-Cache")).toBe("HIT");
      expect(hit.headers.get("ETag")).toBe('"own"');
      expect(await hit.text()).toBe("page");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // Next.js's response cache buffers an App page it stores into the string it
  // sends, so a MISS carries the page's ETag and answers a matching request
  // with a 304 (server/response-cache/utils.ts, server/send-payload.ts).
  it.each([
    ["admitted", true],
    ["filled", false],
  ])("sends an App page MISS it stores %s with its ETag", async (_name, admitted) => {
    dispatchWithIdentity();
    stages.response.mockImplementation(async () => {
      const response = new Response("page", {
        headers: { "Cache-Control": "public, max-age=60" },
      });
      return admitted
        ? (deferResponseStoreAdmission(response, async (completed) => completed) ?? response)
        : response;
    });
    const { store } = createMemoryStore();
    const handler = createVinextResponseStoreHandler(store);
    const etag = generateETag("page");

    const missContext = context();
    const miss = await handler.fetch(
      new Request("https://example.com/a"),
      {} as never,
      missContext,
    );
    expect(miss.headers.get("X-Vinext-Cache")).toBe("MISS");
    expect(miss.headers.get("ETag")).toBe(etag);
    expect(await miss.text()).toBe("page");
    await Promise.all(missContext.waitUntil.mock.calls.map(([promise]) => promise));

    // A conditional request that misses gets its 304 once the page is stored.
    stages.response.mockClear();
    const conditionalContext = context();
    const conditionalMiss = await handler.fetch(
      new Request("https://example.com/b", {
        headers: { "Cache-Control": "max-age=0", "If-None-Match": etag },
      }),
      {} as never,
      conditionalContext,
    );
    await Promise.all(conditionalContext.waitUntil.mock.calls.map(([promise]) => promise));
    expect(stages.response).toHaveBeenCalledTimes(1);
    expect(conditionalMiss.headers.get("X-Vinext-Cache")).toBe("MISS");
    expect(conditionalMiss.status).toBe(304);
    expect(conditionalMiss.headers.get("ETag")).toBe(etag);
  });

  // Next.js sends the string it stored, so a MISS and the HIT after it carry
  // the same ETag: admission strips this request's client trace metadata, and
  // the MISS sends the admitted body.
  it("sends an admitted App page MISS as the body it stores", async () => {
    dispatchWithIdentity(false);
    stages.response.mockImplementation(async () => {
      const response = new Response("page<meta trace>", {
        headers: { "Cache-Control": "public, max-age=60" },
      });
      return (
        deferResponseStoreAdmission(response, async (completed) => {
          await completed.arrayBuffer();
          return new Response("page", { headers: { "Cache-Control": "public, max-age=60" } });
        }) ?? response
      );
    });
    const { entries, store } = createMemoryStore();
    const handler = createVinextResponseStoreHandler(store);
    const ctx = context();

    const miss = await handler.fetch(new Request("https://example.com/page"), {} as never, ctx);
    expect(await miss.text()).toBe("page");
    await Promise.all(ctx.waitUntil.mock.calls.map(([promise]) => promise));
    expect(miss.headers.get("ETag")).toBe(generateETag("page"));
    expect([...entries.values()][0]?.headers.get("ETag")).toBe(generateETag("page"));
  });

  it("answers a conditional App page MISS with a 304 after admission", async () => {
    dispatchWithIdentity(false);
    stages.response.mockImplementation(async () => {
      const response = new Response("page", {
        headers: { "Cache-Control": "public, max-age=60" },
      });
      return deferResponseStoreAdmission(response, async (completed) => completed) ?? response;
    });
    const { entries, store } = createMemoryStore();
    const handler = createVinextResponseStoreHandler(store);
    const ctx = context();

    const response = await handler.fetch(
      new Request("https://example.com/page", {
        headers: { "Cache-Control": "max-age=0", "If-None-Match": generateETag("page") },
      }),
      {} as never,
      ctx,
    );
    await Promise.all(ctx.waitUntil.mock.calls.map(([promise]) => promise));

    expect(response.status).toBe(304);
    expect(response.headers.get("X-Vinext-Cache")).toBe("MISS");
    expect(response.headers.get("ETag")).toBe(generateETag("page"));
    // It carries the stored page's policy, not the pending one.
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect([...entries.values()][0]?.headers.get("ETag")).toBe(generateETag("page"));
  });

  it("sends an App page MISS admission rejects without an ETag", async () => {
    dispatchWithIdentity();
    stages.response.mockImplementation(async () => {
      const response = new Response("page", {
        headers: { "Cache-Control": "public, max-age=60" },
      });
      return (
        deferResponseStoreAdmission(response, async (completed) => {
          // Completion can discover a late dynamic API and reject admission.
          await completed.arrayBuffer();
          return new Response(null, { headers: { "Cache-Control": "no-store" } });
        }) ?? response
      );
    });
    const { store } = createMemoryStore();
    const ctx = context();

    const response = await createVinextResponseStoreHandler(store).fetch(
      new Request("https://example.com/page", {
        headers: { "Cache-Control": "max-age=0", "If-None-Match": generateETag("page") },
      }),
      {} as never,
      ctx,
    );
    await Promise.all(ctx.waitUntil.mock.calls.map(([promise]) => promise));

    expect(response.status).toBe(200);
    expect(response.headers.has("ETag")).toBe(false);
    expect(await response.text()).toBe("page");
    expect(store.put).not.toHaveBeenCalled();
  });

  // Next.js answers a prerender whose render reported an error with a 500 it
  // never stores (build/templates/app-page-runtime.ts, `'error' in
  // cacheEntry`). Admission answers it so and tells the adapter, which sends
  // that 500 rather than the streamed page.
  it.each([
    ["document", {}, "<html>error.tsx</html>"],
    ["RSC payload", { isRscRequest: true }, ""],
  ])(
    "sends the 500 admission answers an App page %s whose render reported an error with",
    async (_name, overrides, body) => {
      dispatchWithIdentity(false, overrides);
      stages.response.mockImplementation(async () => {
        const response = new Response("<html>error.tsx</html>", {
          headers: { "Cache-Control": "public, max-age=60" },
        });
        return (
          deferResponseStoreAdmission(response, async (completed) => {
            await completed.arrayBuffer();
            captureResponseStoreFailedRender();
            return new Response(body || null, {
              headers: {
                "Cache-Control": "private, no-cache, no-store, max-age=0, must-revalidate",
              },
              status: 500,
            });
          }) ?? response
        );
      });
      const { store } = createMemoryStore();
      const ctx = context();

      const response = await createVinextResponseStoreHandler(store).fetch(
        new Request("https://example.com/page"),
        {} as never,
        ctx,
      );
      await Promise.all(ctx.waitUntil.mock.calls.map(([promise]) => promise));

      expect(response.status).toBe(500);
      expect(response.headers.has("X-Vinext-Cache")).toBe(false);
      expect(response.headers.has("ETag")).toBe(false);
      expect(response.headers.get("Cache-Control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(await response.text()).toBe(body);
      expect(store.put).not.toHaveBeenCalled();
    },
  );

  // Next.js stores an RSC MISS before it sends it, as the stored payload with
  // the entry's policy and no ETag.
  it("sends an admitted App page RSC MISS with its admitted policy", async () => {
    dispatchWithIdentity(false, { isRscRequest: true });
    stages.response.mockImplementation(async () => {
      const response = new Response("rsc", { headers: { "Cache-Control": "public, max-age=60" } });
      return deferResponseStoreAdmission(response, async (completed) => completed) ?? response;
    });
    const { store } = createMemoryStore();
    const ctx = context();

    const response = await createVinextResponseStoreHandler(store).fetch(
      new Request("https://example.com/page"),
      {} as never,
      ctx,
    );
    expect(response.headers.get("X-Vinext-Cache")).toBe("MISS");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect(response.headers.has("ETag")).toBe(false);
    expect(await response.text()).toBe("rsc");
    await Promise.all(ctx.waitUntil.mock.calls.map(([promise]) => promise));
  });

  // Next.js buffers only a page it generates statically, and streams a dynamic
  // one. A render without a shared policy streams ahead of its admission.
  it("streams an App page MISS without a shared policy ahead of admission", async () => {
    dispatchWithIdentity(false);
    let releaseAdmission!: () => void;
    const admissionGate = new Promise<void>((resolve) => {
      releaseAdmission = resolve;
    });
    stages.response.mockImplementation(async () => {
      const response = new Response("page");
      return (
        deferResponseStoreAdmission(response, async (completed) => {
          await admissionGate;
          return completed;
        }) ?? response
      );
    });
    const { store } = createMemoryStore();
    const ctx = context();

    const response = await createVinextResponseStoreHandler(store).fetch(
      new Request("https://example.com/page"),
      {} as never,
      ctx,
    );
    expect(response.headers.get("X-Vinext-Cache")).toBe("MISS");
    expect(response.headers.has("ETag")).toBe(false);
    expect(await response.text()).toBe("page");
    releaseAdmission();
    await Promise.all(ctx.waitUntil.mock.calls.map(([promise]) => promise));
  });

  // Next.js buffers a MISS only for a route its prerender manifest lists
  // (`isSSG`). Once the build's classification is known, it decides whether
  // the MISS waits for admission, over the policy the render declared.
  it.each([
    { cacheControl: "s-maxage=60, stale-while-revalidate", isStatic: false, waits: false },
    { cacheControl: "no-store, must-revalidate", isStatic: true, waits: true },
  ])(
    "lets the build's classification decide whether a MISS waits for admission (static: $isStatic)",
    async ({ cacheControl, isStatic, waits }) => {
      dispatchWithIdentity(false);
      let releaseAdmission!: () => void;
      const admissionGate = new Promise<void>((resolve) => {
        releaseAdmission = resolve;
      });
      stages.response.mockImplementation(async () => {
        captureResponseStoreStaticGeneration(isStatic);
        const response = new Response("page", { headers: { "Cache-Control": cacheControl } });
        return (
          deferResponseStoreAdmission(response, async (completed) => {
            await admissionGate;
            return completed;
          }) ?? response
        );
      });
      const { store } = createMemoryStore();
      const ctx = context();

      const pending = createVinextResponseStoreHandler(store).fetch(
        new Request("https://example.com/page"),
        {} as never,
        ctx,
      );
      const timeout = Symbol("timeout");
      const settled = await Promise.race([
        pending,
        new Promise<typeof timeout>((resolve) => setTimeout(() => resolve(timeout), 50)),
      ]);
      expect(settled === timeout).toBe(waits);
      releaseAdmission();
      const response = await pending;
      expect(response.headers.get("X-Vinext-Cache")).toBe("MISS");
      expect(await response.text()).toBe("page");
      await Promise.all(ctx.waitUntil.mock.calls.map(([promise]) => promise));
    },
  );

  it("sends an App page's RSC payload MISS without an ETag", async () => {
    dispatchWithIdentity(false, { isRscRequest: true });
    stages.response.mockImplementation(async () => {
      const response = new Response("rsc", {
        headers: { "Cache-Control": "public, max-age=60" },
      });
      return deferResponseStoreAdmission(response, async (completed) => completed) ?? response;
    });
    const { store } = createMemoryStore();
    const ctx = context();

    const response = await createVinextResponseStoreHandler(store).fetch(
      new Request("https://example.com/page"),
      {} as never,
      ctx,
    );
    expect(response.headers.has("ETag")).toBe(false);
    expect(await response.text()).toBe("rsc");
    await Promise.all(ctx.waitUntil.mock.calls.map(([promise]) => promise));
  });
});
