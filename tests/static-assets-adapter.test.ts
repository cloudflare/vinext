import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  cacheWarmupStatusSource,
  finalizeCacheAdapterPrerenderOutput,
  hasCacheAdapterPrerenderOutput,
} from "../packages/vinext/src/cache/cache-adapters-virtual.js";
import {
  appIsrCacheKey,
  appIsrFallbackShellKey,
  appIsrStaticShellRscKey,
  pagesIsrCacheKey,
  isrGet,
} from "../packages/vinext/src/server/isr-cache.js";
import { getCdnCacheAdapter, setCdnCacheAdapter } from "../packages/vinext/src/shims/cdn-cache.js";
import { staticAssetsAdapter } from "../packages/cloudflare/src/cache/static-assets-adapter.js";
import createStaticAssetsCacheAdapter, {
  StaticAssetsCacheAdapter,
} from "../packages/cloudflare/src/cache/static-assets-adapter.runtime.js";
import { runWithExecutionContext } from "../packages/vinext/src/shims/request-context.js";
import {
  headersContextFromRequest,
  runWithHeadersContext,
} from "../packages/vinext/src/shims/headers.js";
import {
  createRequestContext,
  runWithRequestContext,
} from "../packages/vinext/src/shims/unified-request-context.js";

describe("staticAssetsAdapter", () => {
  const roots: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  function createRoot(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-static-assets-cache-"));
    roots.push(root);
    return root;
  }

  function write(root: string, relativePath: string, contents: string): void {
    const file = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  }

  it("declares a read-only prerender output and validates the binding", () => {
    const descriptor = staticAssetsAdapter({ binding: "STATIC" });
    expect(descriptor.adapter.endsWith("static-assets-adapter.runtime.js")).toBe(true);
    expect(descriptor.options).toEqual({ binding: "STATIC" });
    expect(descriptor.capabilities).toEqual({
      buildIdentity: "response-header",
      warmup: "data-cache",
    });
    expect(hasCacheAdapterPrerenderOutput({ cdn: descriptor })).toBe(true);
    expect(cacheWarmupStatusSource({ cdn: descriptor })).toBe("data-cache");
    expect(() => staticAssetsAdapter({ binding: "" })).toThrow(/non-empty string/);
  });

  it.each([false, 60] as const)(
    "serves immutable build output through Assets (revalidate: %s)",
    async (revalidate) => {
      const root = createRoot();
      const clientOutDir = path.join(root, "build/client");
      write(
        root,
        "dist/server/vinext-prerender.json",
        JSON.stringify({
          buildId: "build-a",
          routes: [
            {
              route: "/",
              status: "rendered",
              revalidate,
              router: "app",
              headers: { "x-prerendered": "yes" },
            },
          ],
        }),
      );
      write(root, "dist/server/prerendered-routes/index.html", "<h1>static</h1>");
      write(root, "dist/server/prerendered-routes/index.rsc", "rsc payload");

      const descriptor = staticAssetsAdapter();
      await finalizeCacheAdapterPrerenderOutput({ cdn: descriptor }, root, {
        clientOutDir,
      });

      const assets = {
        async fetch(input: RequestInfo | URL) {
          const url = new URL(
            typeof input === "string" ? input : input instanceof URL ? input : input.url,
          );
          const file = path.join(clientOutDir, url.pathname.replace(/^\//, ""));
          return fs.existsSync(file)
            ? new Response(fs.readFileSync(file))
            : new Response("not found", { status: 404 });
        },
      };
      const adapter = createStaticAssetsCacheAdapter({ env: { ASSETS: assets } });
      expect(adapter).toBeInstanceOf(StaticAssetsCacheAdapter);

      const html = await adapter.get(appIsrCacheKey("/", "html", "build-a"));
      expect(html).toMatchObject({
        cacheControl: { revalidate },
        value: {
          kind: "APP_PAGE",
          html: "<h1>static</h1>",
          headers: { "x-prerendered": "yes" },
        },
      });

      const rsc = await adapter.get(appIsrCacheKey("/", "rsc", "build-a"));
      expect(rsc?.value?.kind).toBe("APP_PAGE");
      if (rsc?.value?.kind !== "APP_PAGE") throw new Error("expected APP_PAGE");
      expect(new TextDecoder().decode(rsc.value.rscData)).toBe("rsc payload");

      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_000);
      await expect(
        adapter.set(appIsrCacheKey("/", "html", "build-a"), null),
      ).resolves.toBeUndefined();
      await expect(adapter.revalidateTag("tag")).resolves.toBeUndefined();
      expect(await adapter.get(appIsrCacheKey("/", "html", "build-a"))).toEqual(html);
      await expect(adapter.get("missing")).resolves.toBeNull();
    },
  );

  it("packages prerender output written under build.outDir", async () => {
    const root = createRoot();
    write(
      root,
      "out/server/vinext-prerender.json",
      JSON.stringify({
        buildId: "build-a",
        routes: [{ route: "/", status: "rendered", revalidate: false, router: "app" }],
      }),
    );
    write(root, "out/server/prerendered-routes/index.html", "<h1>static</h1>");
    write(root, "out/server/prerendered-routes/index.rsc", "rsc payload");

    await finalizeCacheAdapterPrerenderOutput({ cdn: staticAssetsAdapter() }, root, {
      outDir: "out",
    });

    const adapter = createStaticAssetsCacheAdapter({
      env: {
        ASSETS: {
          async fetch(input: string) {
            const file = path.join(root, "out/client", new URL(input).pathname);
            return fs.existsSync(file)
              ? new Response(fs.readFileSync(file))
              : new Response(null, { status: 404 });
          },
        },
      },
    });
    const html = await adapter.get(appIsrCacheKey("/", "html", "build-a"));
    expect(html?.value).toMatchObject({ kind: "APP_PAGE", html: "<h1>static</h1>" });
    expect(fs.existsSync(path.join(root, "dist"))).toBe(false);
  });

  // As in Next.js, a page's special error that escaped the shell is packaged
  // with its status on both entries, and a redirect with its location.
  it.each([
    { status: 404, headers: undefined },
    { status: 307, headers: { location: "/target" } },
  ])(
    "packages a prerendered $status special error on both entries",
    async ({ status, headers }) => {
      const root = createRoot();
      write(
        root,
        "dist/server/vinext-prerender.json",
        JSON.stringify({
          buildId: "build-a",
          routes: [
            {
              route: "/special-error",
              status: "rendered",
              revalidate: 60,
              router: "app",
              responseStatus: status,
              ...(headers ? { headers } : {}),
            },
          ],
        }),
      );
      write(
        root,
        "dist/server/prerendered-routes/special-error.html",
        headers ? "" : "<h1>404</h1>",
      );
      write(root, "dist/server/prerendered-routes/special-error.rsc", "rsc payload with digest");

      await finalizeCacheAdapterPrerenderOutput({ cdn: staticAssetsAdapter() }, root);
      const adapter = createStaticAssetsCacheAdapter({
        env: {
          ASSETS: {
            async fetch(input: string) {
              const file = path.join(root, "dist/client", new URL(input).pathname);
              return fs.existsSync(file)
                ? new Response(fs.readFileSync(file))
                : new Response(null, { status: 404 });
            },
          },
        },
      });

      for (const kind of ["html", "rsc"] as const) {
        const cached = await adapter.get(appIsrCacheKey("/special-error", kind, "build-a"));
        expect(cached?.value).toMatchObject({ kind: "APP_PAGE", status, headers });
      }
    },
  );

  it("packages a PPR fallback shell apart from the page of its literal path", async () => {
    const root = createRoot();
    write(
      root,
      "dist/server/vinext-prerender.json",
      JSON.stringify({
        buildId: "build-a",
        routes: [
          {
            route: "/:lang/:slug",
            status: "rendered",
            revalidate: 60,
            router: "app",
            path: "/en/[slug]",
            fallback: true,
          },
        ],
      }),
    );
    write(root, "dist/server/prerendered-routes/en/[slug].html", "<h1>shell</h1>");
    write(root, "dist/server/prerendered-routes/en/[slug].rsc", "shell payload");

    await finalizeCacheAdapterPrerenderOutput({ cdn: staticAssetsAdapter() }, root);
    const adapter = createStaticAssetsCacheAdapter({
      env: {
        ASSETS: {
          async fetch(input: string) {
            const file = path.join(root, "dist/client", new URL(input).pathname);
            return fs.existsSync(file)
              ? new Response(fs.readFileSync(file))
              : new Response(null, { status: 404 });
          },
        },
      },
    });

    // A request for `/en/%5Bslug%5D` decodes to the shell's own pathname.
    for (const kind of ["html", "rsc"] as const) {
      const shell = await adapter.get(appIsrFallbackShellKey("/en/[slug]", kind, "build-a"));
      expect(shell?.value).toMatchObject({ kind: "APP_PAGE" });
      await expect(adapter.get(appIsrCacheKey("/en/[slug]", kind, "build-a"))).resolves.toBeNull();
    }
  });

  it("packages a fallback shell's resume data cache beside its HTML", async () => {
    const root = createRoot();
    write(
      root,
      "dist/server/vinext-prerender.json",
      JSON.stringify({
        buildId: "build-a",
        routes: [
          {
            route: "/:lang/:slug",
            status: "rendered",
            revalidate: 60,
            router: "app",
            path: "/en/[slug]",
            fallback: true,
          },
          { route: "/about", status: "rendered", revalidate: 60, router: "app", path: "/about" },
        ],
      }),
    );
    const resumeDataCache = JSON.stringify({ cache: { key: { body: "AA==" } }, fetch: {} });
    write(root, "dist/server/prerendered-routes/en/[slug].html", "<!DOCTYPE html><h1>shell</h1>");
    write(root, "dist/server/prerendered-routes/en/[slug].rsc", "shell payload");
    write(root, "dist/server/prerendered-routes/en/[slug].postponed", resumeDataCache);
    write(root, "dist/server/prerendered-routes/about.html", "<h1>about</h1>");
    // Only a fallback shell resumes, so a stray sidecar beside a page is ignored.
    write(root, "dist/server/prerendered-routes/about.postponed", resumeDataCache);

    await finalizeCacheAdapterPrerenderOutput({ cdn: staticAssetsAdapter() }, root);
    const adapter = createStaticAssetsCacheAdapter({
      env: {
        ASSETS: {
          async fetch(input: string) {
            const file = path.join(root, "dist/client", new URL(input).pathname);
            return fs.existsSync(file)
              ? new Response(fs.readFileSync(file))
              : new Response(null, { status: 404 });
          },
        },
      },
    });

    await expect(
      adapter.get(appIsrFallbackShellKey("/en/[slug]", "html", "build-a")),
    ).resolves.toMatchObject({ value: { kind: "APP_PAGE", postponed: resumeDataCache } });
    await expect(
      adapter.get(appIsrFallbackShellKey("/en/[slug]", "rsc", "build-a")),
    ).resolves.toMatchObject({ value: { kind: "APP_PAGE", postponed: undefined } });
    await expect(adapter.get(appIsrCacheKey("/about", "html", "build-a"))).resolves.toMatchObject({
      value: { kind: "APP_PAGE", html: "<h1>about</h1>", postponed: undefined },
    });
  });

  it("leaves out a fallback shell whose resume data cache is over the Workers Static Assets file size limit", async () => {
    const root = createRoot();
    write(
      root,
      "dist/server/vinext-prerender.json",
      JSON.stringify({
        buildId: "build-a",
        routes: [
          {
            route: "/:lang/:slug",
            status: "rendered",
            revalidate: 60,
            router: "app",
            path: "/en/[slug]",
            fallback: true,
          },
        ],
      }),
    );
    write(root, "dist/server/prerendered-routes/en/[slug].html", "<!DOCTYPE html><h1>shell</h1>");
    write(root, "dist/server/prerendered-routes/en/[slug].rsc", "shell payload");
    const postponedPath = path.join(root, "dist/server/prerendered-routes/en/[slug].postponed");
    write(root, "dist/server/prerendered-routes/en/[slug].postponed", "");
    fs.truncateSync(postponedPath, 25 * 1024 * 1024 + 1);

    await finalizeCacheAdapterPrerenderOutput({ cdn: staticAssetsAdapter() }, root);

    const files = fs.readdirSync(path.join(root, "dist/client"), { recursive: true });
    expect(files.filter((file) => String(file).endsWith(".postponed"))).toEqual([]);
    const adapter = createStaticAssetsCacheAdapter({
      env: {
        ASSETS: {
          async fetch(input: string) {
            const file = path.join(root, "dist/client", new URL(input).pathname);
            return fs.existsSync(file)
              ? new Response(fs.readFileSync(file))
              : new Response(null, { status: 404 });
          },
        },
      },
    });
    // Without its shell, the route renders blocking.
    await expect(
      adapter.get(appIsrFallbackShellKey("/en/[slug]", "html", "build-a")),
    ).resolves.toBeNull();
  });

  it.each(
    [false, true].flatMap((trailingSlash) =>
      ["first", "café", "with space"].flatMap((slug) =>
        [undefined, "fr"].map((locale) => ({ trailingSlash, slug, locale })),
      ),
    ),
  )(
    "packages Pages HTML and the complete props envelope (trailingSlash: $trailingSlash, slug: $slug, locale: $locale)",
    async ({ trailingSlash, slug, locale }) => {
      const root = createRoot();
      const pathname = `/posts/${encodeURIComponent(slug)}`;
      const artifactPathname = `${locale ? `/${locale}` : ""}${pathname}`;
      const props = {
        pageProps: { slug, text: "</script>" },
        appValue: "preserved",
        __N_SSG: true,
      };
      const nextData = JSON.stringify({ props, gsp: true, locale }).replaceAll("<", "\\u003c");
      const html = `<html><script id="__NEXT_DATA__" type="application/json">${nextData}</script></html>`;
      write(
        root,
        "dist/server/vinext-prerender.json",
        JSON.stringify({
          buildId: "build-a",
          trailingSlash,
          routes: [
            {
              route: "/posts/:slug",
              path: artifactPathname,
              status: "rendered",
              revalidate: 1,
              router: "pages",
            },
          ],
        }),
      );
      write(
        root,
        `dist/server/prerendered-routes${artifactPathname}${trailingSlash ? "/index" : ""}.html`,
        html,
      );
      const descriptor = staticAssetsAdapter();
      await finalizeCacheAdapterPrerenderOutput({ cdn: descriptor }, root);
      const adapter = createStaticAssetsCacheAdapter({
        env: {
          ASSETS: {
            async fetch(input: string) {
              const file = path.join(root, "dist/client", new URL(input).pathname);
              return fs.existsSync(file)
                ? new Response(fs.readFileSync(file))
                : new Response(null, { status: 404 });
            },
          },
        },
      });
      const key = pagesIsrCacheKey(pathname, "build-a", locale ? `locale:${locale}` : undefined);
      const cached = await adapter.get(key);
      expect(cached).toMatchObject({
        cacheControl: { revalidate: 1 },
        value: { kind: "PAGES", html, pageData: props },
      });
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
      await adapter.set(key, null);
      await adapter.revalidateTag("_N_T_/posts/first");
      expect(await adapter.get(key)).toEqual(cached);
      const previousAdapter = getCdnCacheAdapter();
      setCdnCacheAdapter(adapter);
      try {
        // Freshness is adapter-owned. A finite revalidate in an immutable
        // artifact must remain HIT even after its age exceeds that duration.
        expect(await isrGet(key)).toEqual({ value: cached, isStale: false });
      } finally {
        setCdnCacheAdapter(previousAdapter);
      }
      expect(await adapter.get(pagesIsrCacheKey("/posts/missing", "build-a"))).toBeNull();
    },
  );

  it.each([
    {
      name: "redirect",
      metadata: {
        responseStatus: 307,
        headers: { location: "/base/destination" },
        redirectProps: {
          pageProps: { __N_REDIRECT: "/destination", __N_REDIRECT_STATUS: 307 },
          __N_SSG: true,
          appValue: "preserved",
        },
      },
      expected: {
        kind: "REDIRECT",
        props: {
          pageProps: {
            __N_REDIRECT: "/destination",
            __N_REDIRECT_STATUS: 307,
          },
          __N_SSG: true,
          appValue: "preserved",
        },
      },
    },
    { name: "notFound", metadata: { notFound: true, responseStatus: 404 }, expected: null },
  ])("packages immutable localized Pages $name results", async ({ metadata, expected }) => {
    const root = createRoot();
    write(
      root,
      "dist/server/vinext-prerender.json",
      JSON.stringify({
        buildId: "build-a",
        routes: [
          {
            route: "/terminal",
            path: "/fr/terminal",
            locale: "fr",
            status: "rendered",
            router: "pages",
            revalidate: false,
            ...metadata,
          },
        ],
      }),
    );
    write(root, "dist/server/prerendered-routes/fr/terminal.html", "<html>terminal result</html>");
    await finalizeCacheAdapterPrerenderOutput({ cdn: staticAssetsAdapter() }, root);
    const adapter = createStaticAssetsCacheAdapter({
      env: {
        ASSETS: {
          async fetch(input: string) {
            const file = path.join(root, "dist/client", new URL(input).pathname);
            return fs.existsSync(file)
              ? new Response(fs.readFileSync(file))
              : new Response(null, { status: 404 });
          },
        },
      },
    });
    const key = pagesIsrCacheKey("/terminal", "build-a", "locale:fr");
    const cached = await adapter.get(key);
    expect(cached).not.toBeNull();
    expect(cached?.value).toEqual(expected);
    await adapter.set(key, null);
    expect(await adapter.get(key)).toEqual(cached);
  });

  it("retries a cache index fetch that failed", async () => {
    const indexResponses: Array<() => Promise<Response>> = [
      () => Promise.reject(new Error("network")),
      async () => new Response(null, { status: 503 }),
      async () => Response.json({}),
    ];
    const fetch = vi.fn(async (input: string) => {
      expect(new URL(input).pathname).toBe("/_vinext/static-cache/index.json");
      return indexResponses.shift()!();
    });
    const adapter = new StaticAssetsCacheAdapter({ fetch });
    await expect(adapter.get("missing")).rejects.toThrow("network");
    expect(await adapter.get("missing")).toBeNull();
    expect(await adapter.get("missing")).toBeNull();
    expect(await adapter.get("missing")).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("shares a pending cache index fetch kept alive by the starting request", async () => {
    let releaseIndex!: (response: Response) => void;
    const fetch = vi.fn(
      (_input: string) => new Promise<Response>((resolve) => (releaseIndex = resolve)),
    );
    const adapter = new StaticAssetsCacheAdapter({ fetch });
    const firstRequest = { waitUntil: vi.fn() };
    const laterRequest = { waitUntil: vi.fn() };
    const first = runWithExecutionContext(firstRequest, () => adapter["loadIndex"]());
    const later = runWithExecutionContext(laterRequest, () => adapter["loadIndex"]());
    expect(fetch).toHaveBeenCalledOnce();
    expect(firstRequest.waitUntil).toHaveBeenCalledOnce();
    expect(laterRequest.waitUntil).not.toHaveBeenCalled();
    releaseIndex(Response.json({ entry: {} }));
    expect(await first).toEqual({ entry: {} });
    expect(await later).toEqual({ entry: {} });
  });

  it("retries after a shared cache index fetch fails", async () => {
    const fetch = vi
      .fn<(input: string) => Promise<Response>>()
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce(Response.json({}));
    const adapter = new StaticAssetsCacheAdapter({ fetch });
    const request = { waitUntil: vi.fn() };
    const first = runWithExecutionContext(request, () => adapter["loadIndex"]());
    const later = runWithExecutionContext(request, () => adapter["loadIndex"]());
    await expect(first).rejects.toThrow("network");
    await expect(later).rejects.toThrow("network");
    await expect(request.waitUntil.mock.calls[0]![0]).resolves.toBeUndefined();
    expect(await runWithExecutionContext(request, () => adapter["loadIndex"]())).toEqual({});
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("does not share a pending cache index fetch started outside a request", async () => {
    let indexFetchStarted!: () => void;
    const started = new Promise<void>((resolve) => (indexFetchStarted = resolve));
    const fetch = vi.fn((_input: string) => {
      if (fetch.mock.calls.length > 1) return Promise.resolve(Response.json({}));
      indexFetchStarted();
      return new Promise<Response>(() => {});
    });
    const adapter = new StaticAssetsCacheAdapter({ fetch });
    void adapter.get("cancelled");
    await started;
    expect(await adapter.get("missing")).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("reads the Assets binding under the host of the request it serves (#5161)", async () => {
    const urls: string[] = [];
    const adapter = new StaticAssetsCacheAdapter({
      async fetch(input: RequestInfo | URL) {
        urls.push(String(input));
        return Response.json({});
      },
    });
    await runWithHeadersContext(
      headersContextFromRequest(
        new Request("https://example.com/blog", { headers: { host: "shop.example.com:8443" } }),
      ),
      () => adapter.get("missing"),
    );
    expect(urls).toEqual(["https://shop.example.com:8443/_vinext/static-cache/index.json"]);
  });

  it("reads under the host a Pages render records on its request context (#5161)", async () => {
    const urls: string[] = [];
    const adapter = new StaticAssetsCacheAdapter({
      async fetch(input: RequestInfo | URL) {
        urls.push(String(input));
        return Response.json({});
      },
    });
    await runWithRequestContext(createRequestContext({ requestHost: "pages.example.com" }), () =>
      adapter.get("missing"),
    );
    expect(urls).toEqual(["https://pages.example.com/_vinext/static-cache/index.json"]);
  });

  it("keeps the reserved host for reads outside a request or with a malformed Host", async () => {
    const urls: string[] = [];
    const assets = {
      async fetch(input: RequestInfo | URL) {
        urls.push(String(input));
        return new Response(null, { status: 503 });
      },
    };
    await new StaticAssetsCacheAdapter(assets).get("missing");
    await runWithHeadersContext(
      headersContextFromRequest(
        new Request("https://example.com/", { headers: { host: "evil.example/path" } }),
      ),
      () => new StaticAssetsCacheAdapter(assets).get("missing"),
    );
    expect(urls.map((url) => new URL(url).host)).toEqual(["vinext.invalid", "vinext.invalid"]);
  });

  it("remembers that the build packaged no cache index", async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 404 }));
    const adapter = new StaticAssetsCacheAdapter({ fetch });
    expect(await adapter.get("missing")).toBeNull();
    expect(await adapter.get("missing")).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("treats an unavailable cache index as a miss when releasing its body fails", async () => {
    const failingBody = (status: number) =>
      new Response(
        new ReadableStream({
          cancel() {
            throw new Error("cancel failed");
          },
        }),
        { status },
      );
    const fetch = vi
      .fn<(input: RequestInfo | URL) => Promise<Response>>()
      .mockResolvedValueOnce(failingBody(503))
      .mockResolvedValueOnce(failingBody(404));
    const adapter = new StaticAssetsCacheAdapter({ fetch });
    expect(await adapter.get("missing")).toBeNull();
    expect(await adapter.get("missing")).toBeNull();
    expect(await adapter.get("missing")).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  describe("segment prefetch data", () => {
    const decode = (buffer: ArrayBuffer) => new TextDecoder().decode(buffer);
    const segmentText = (segmentData: Record<string, ArrayBuffer> | undefined) =>
      Object.fromEntries(Object.entries(segmentData ?? {}).map(([k, v]) => [k, decode(v)]));

    // `/acme/dashboard` is a page without Cache Components (segments join its
    // RSC entry); `/globex/portal` a dynamic Cache Components page, whose
    // static shell is stored though the page isn't.
    function writeSegmentBuild(root: string) {
      const pageKey = "/$d$teamSlug/!KGRvbWFpbnMp/__PAGE__";
      write(
        root,
        "dist/server/vinext-prerender.json",
        JSON.stringify({
          buildId: "build-a",
          routes: [
            {
              route: "/[teamSlug]/(domains)/dashboard",
              path: "/acme/dashboard",
              status: "rendered",
              revalidate: 60,
              router: "app",
              fallback: false,
              segments: { entry: "rsc", keys: ["/_tree", "/_index", pageKey] },
            },
            {
              route: "/[teamSlug]/(domains)/portal",
              path: "/globex/portal",
              status: "skipped",
              reason: "dynamic",
              segments: {
                entry: "static-shell",
                keys: ["/_tree", "/_head"],
                revalidate: 30,
                expire: 300,
                headers: { "x-shell": "1" },
              },
            },
          ],
        }),
      );
      const dir = "dist/server/prerendered-routes";
      write(root, `${dir}/acme/dashboard.html`, "<h1>acme</h1>");
      write(root, `${dir}/acme/dashboard.rsc`, "acme payload");
      write(root, `${dir}/acme/dashboard.segments/_tree.segment.rsc`, "acme tree");
      write(root, `${dir}/acme/dashboard.segments/_index.segment.rsc`, "acme root");
      write(root, `${dir}/acme/dashboard.segments${pageKey}.segment.rsc`, "acme page");
      write(root, `${dir}/globex/portal.static-shell.rsc`, "portal shell");
      write(root, `${dir}/globex/portal.segments/_tree.segment.rsc`, "portal tree");
      write(root, `${dir}/globex/portal.segments/_head.segment.rsc`, "");
      return pageKey;
    }

    function assetsFrom(clientOutDir: string, urls: string[] = []) {
      return {
        urls,
        async fetch(input: RequestInfo | URL) {
          urls.push(String(input));
          const url = new URL(String(input));
          const file = path.join(clientOutDir, url.pathname.replace(/^\//, ""));
          return fs.existsSync(file)
            ? new Response(fs.readFileSync(file))
            : new Response("not found", { status: 404 });
        },
      };
    }

    it("packs a page's segments into its entry file, read in one Assets fetch", async () => {
      const root = createRoot();
      const clientOutDir = path.join(root, "dist/client");
      const pageKey = writeSegmentBuild(root);
      await finalizeCacheAdapterPrerenderOutput({ cdn: staticAssetsAdapter() }, root, {
        clientOutDir,
      });
      // The `.segments/` build files are not what the runtime reads.
      const packaged = fs.readdirSync(path.join(clientOutDir, "_vinext/static-cache"));
      expect(packaged.some((name) => name.includes("segment"))).toBe(false);

      const assets = assetsFrom(clientOutDir);
      const adapter = new StaticAssetsCacheAdapter(assets);
      await adapter.get("warm-the-index");
      assets.urls.length = 0;

      const rsc = await adapter.get(appIsrCacheKey("/acme/dashboard", "rsc", "build-a"));
      if (rsc?.value?.kind !== "APP_PAGE") throw new Error("expected APP_PAGE");
      expect(decode(rsc.value.rscData!)).toBe("acme payload");
      expect(segmentText(rsc.value.segmentData)).toEqual({
        "/_tree": "acme tree",
        "/_index": "acme root",
        [pageKey]: "acme page",
      });
      expect(assets.urls).toHaveLength(1);

      const shell = await adapter.get(appIsrStaticShellRscKey("/globex/portal", "build-a"));
      expect(shell).toMatchObject({
        cacheControl: { revalidate: 30, expire: 300 },
        value: { kind: "APP_PAGE", headers: { "x-shell": "1" } },
      });
      if (shell?.value?.kind !== "APP_PAGE") throw new Error("expected APP_PAGE");
      expect(decode(shell.value.rscData!)).toBe("portal shell");
      expect(segmentText(shell.value.segmentData)).toEqual({
        "/_tree": "portal tree",
        "/_head": "",
      });

      // The page's HTML entry carries none.
      const html = await adapter.get(appIsrCacheKey("/acme/dashboard", "html", "build-a"));
      if (html?.value?.kind !== "APP_PAGE") throw new Error("expected APP_PAGE");
      expect(html.value.segmentData).toBeUndefined();
    });

    it("reads segment entries by their bare asset path under the request's Host", async () => {
      const root = createRoot();
      const clientOutDir = path.join(root, "dist/client");
      writeSegmentBuild(root);
      await finalizeCacheAdapterPrerenderOutput({ cdn: staticAssetsAdapter() }, root, {
        clientOutDir,
      });
      const key = appIsrStaticShellRscKey("/globex/portal", "build-a");

      // A segment request carries `_rsc`, and `?dpl=` is on the page's chunk
      // URLs; neither reaches the Assets binding.
      const inRequest = assetsFrom(clientOutDir);
      const shell = await runWithHeadersContext(
        headersContextFromRequest(
          new Request("https://example.com/globex/portal?_rsc=1a2b3&dpl=dpl_123", {
            headers: {
              host: "shop.example.com",
              RSC: "1",
              "Next-Router-Prefetch": "1",
              "Next-Router-Segment-Prefetch": "/_tree",
            },
          }),
        ),
        () => new StaticAssetsCacheAdapter(inRequest).get(key),
      );
      expect(shell?.value?.kind).toBe("APP_PAGE");
      expect(inRequest.urls).toHaveLength(2);
      for (const url of inRequest.urls.map((value) => new URL(value))) {
        expect(url.origin).toBe("https://shop.example.com");
        expect(url.search).toBe("");
        expect(url.pathname).toMatch(/^\/_vinext\/static-cache\/(index\.json|[0-9a-f]{64}\.rsc)$/);
      }

      // Outside a request (a background regeneration that lost its scope), the
      // reserved host.
      const outside = assetsFrom(clientOutDir);
      expect((await new StaticAssetsCacheAdapter(outside).get(key))?.value?.kind).toBe(
        "APP_PAGE",
      );
      expect(outside.urls.map((value) => new URL(value).origin)).toEqual([
        "https://vinext.invalid",
        "https://vinext.invalid",
      ]);
    });

    it("misses an entry whose packed ranges don't fit its file", async () => {
      const root = createRoot();
      const clientOutDir = path.join(root, "dist/client");
      writeSegmentBuild(root);
      await finalizeCacheAdapterPrerenderOutput({ cdn: staticAssetsAdapter() }, root, {
        clientOutDir,
      });
      const indexPath = path.join(clientOutDir, "_vinext/static-cache/index.json");
      const index = JSON.parse(fs.readFileSync(indexPath, "utf8"));
      for (const metadata of Object.values(index) as Array<{ segments?: { ranges: object } }>) {
        if (metadata.segments) metadata.segments.ranges = { "/_tree": [0, 1_000_000] };
      }
      fs.writeFileSync(indexPath, JSON.stringify(index));

      const adapter = new StaticAssetsCacheAdapter(assetsFrom(clientOutDir));
      expect(await adapter.get(appIsrCacheKey("/acme/dashboard", "rsc", "build-a"))).toBeNull();
    });

    it("leaves static shells out past the deploy's file limit, with a warning naming the option", async () => {
      const root = createRoot();
      const clientOutDir = path.join(root, "dist/client");
      writeSegmentBuild(root);
      write(root, "dist/client/assets/app.js", "js");
      write(root, "dist/client/_headers", "/*\n  x: y");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      // app.js + the page's HTML and RSC entries + index.json = 4 files: the shell
      // would be the fifth.
      await finalizeCacheAdapterPrerenderOutput(
        { cdn: staticAssetsAdapter({ maxAssetFiles: 4 }) },
        root,
        { clientOutDir },
      );
      const adapter = new StaticAssetsCacheAdapter(assetsFrom(clientOutDir));
      expect(await adapter.get(appIsrStaticShellRscKey("/globex/portal", "build-a"))).toBeNull();
      // The page's own entry keeps its packed segments: they add no file.
      const rsc = await adapter.get(appIsrCacheKey("/acme/dashboard", "rsc", "build-a"));
      if (rsc?.value?.kind !== "APP_PAGE") throw new Error("expected APP_PAGE");
      expect(Object.keys(rsc.value.segmentData ?? {})).toHaveLength(3);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("maxAssetFiles"));

      // One more file of room, and the shell fits.
      warn.mockClear();
      await finalizeCacheAdapterPrerenderOutput(
        { cdn: staticAssetsAdapter({ maxAssetFiles: 5 }) },
        root,
        { clientOutDir },
      );
      expect(
        await new StaticAssetsCacheAdapter(assetsFrom(clientOutDir)).get(
          appIsrStaticShellRscKey("/globex/portal", "build-a"),
        ),
      ).not.toBeNull();
      expect(warn).not.toHaveBeenCalled();
    });

    it("validates maxAssetFiles", () => {
      expect(staticAssetsAdapter({ maxAssetFiles: 100_000 }).options).toEqual({
        maxAssetFiles: 100_000,
      });
      for (const maxAssetFiles of [0, -1, 1.5, Number.NaN]) {
        expect(() => staticAssetsAdapter({ maxAssetFiles })).toThrow(/positive whole number/);
      }
    });
  });

  it("fails clearly when the configured Assets binding is missing", () => {
    expect(() => createStaticAssetsCacheAdapter({ env: {} })).toThrow(/`ASSETS`/);
    expect(() =>
      createStaticAssetsCacheAdapter({ env: { ASSETS: {} }, options: { binding: "STATIC" } }),
    ).toThrow(/`STATIC`/);
  });
});
