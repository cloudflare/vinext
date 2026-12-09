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

function requestUrl(input: RequestInfo | URL): string {
  return input instanceof Request ? input.url : input.toString();
}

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

  // A dynamic Cache Components path's own shell is packaged as a fallback
  // shell is, under the page's own key, with the status of a notFound() error
  // shell, as Next.js stores it (app-render.tsx) and seeding on Node does.
  it.each([
    { name: "own shell", responseStatus: undefined },
    { name: "notFound() error shell", responseStatus: 404 },
  ])("packages a dynamic path's $name with its postponed state", async ({ responseStatus }) => {
    const root = createRoot();
    const shellState = JSON.stringify({ prelude: true, postponed: { replayNodes: [] } });
    write(
      root,
      "dist/server/vinext-prerender.json",
      JSON.stringify({
        buildId: "build-a",
        routes: [
          {
            route: "/live/:id",
            status: "skipped",
            reason: "dynamic",
            path: "/live/1",
            postponedShell: {
              revalidate: 60,
              expire: 300,
              headers: { link: "</a.css>; rel=preload; as=style" },
              ...(responseStatus === undefined ? {} : { responseStatus }),
            },
          },
          // Without its state, a shell can't resume, so it isn't packaged.
          {
            route: "/live/:id",
            status: "skipped",
            reason: "dynamic",
            path: "/live/2",
            postponedShell: { revalidate: 60 },
          },
        ],
      }),
    );
    write(
      root,
      "dist/server/prerendered-routes/live/1.html",
      "<!DOCTYPE html><h1>shell</h1><!--vinext-ppr-dynamic-fallback-shell-->",
    );
    write(root, "dist/server/prerendered-routes/live/1.postponed", shellState);
    write(root, "dist/server/prerendered-routes/live/2.html", "<!DOCTYPE html><h1>shell</h1>");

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

    const shell = await adapter.get(appIsrCacheKey("/live/1", "html", "build-a"));
    expect(shell).toMatchObject({
      cacheControl: { revalidate: 60, expire: 300 },
      value: {
        kind: "APP_PAGE",
        html: "<!DOCTYPE html><h1>shell</h1><!--vinext-ppr-dynamic-fallback-shell-->",
        headers: { link: "</a.css>; rel=preload; as=style" },
        postponed: shellState,
      },
    });
    expect(shell?.value?.kind === "APP_PAGE" ? shell.value.status : null).toBe(responseStatus);
    await expect(adapter.get(appIsrCacheKey("/live/2", "html", "build-a"))).resolves.toBeNull();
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
        urls.push(requestUrl(input));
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
        urls.push(requestUrl(input));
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
        urls.push(requestUrl(input));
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
          urls.push(requestUrl(input));
          const url = new URL(requestUrl(input));
          const file = path.join(clientOutDir, url.pathname.replace(/^\//, ""));
          return fs.existsSync(file)
            ? new Response(fs.readFileSync(file))
            : new Response("not found", { status: 404 });
        },
      };
    }

    // A Link fires one request per segment, so each reads only its own bytes,
    // and the page's navigation read only its payload.
    it("stores each segment as its own asset, read one fetch at a time", async () => {
      const root = createRoot();
      const clientOutDir = path.join(root, "dist/client");
      const pageKey = writeSegmentBuild(root);
      await finalizeCacheAdapterPrerenderOutput({ cdn: staticAssetsAdapter() }, root, {
        clientOutDir,
      });
      // 3 of the page's and 2 of the shell's, under hashed names.
      const packaged = fs.readdirSync(path.join(clientOutDir, "_vinext/static-cache"));
      expect(packaged.filter((name) => /^[0-9a-f]{64}\.segment$/.test(name))).toHaveLength(5);

      const assets = assetsFrom(clientOutDir);
      const adapter = new StaticAssetsCacheAdapter(assets);
      await adapter.get("warm-the-index");
      assets.urls.length = 0;

      const rscKey = appIsrCacheKey("/acme/dashboard", "rsc", "build-a");
      const rsc = await adapter.get(rscKey);
      if (rsc?.value?.kind !== "APP_PAGE") throw new Error("expected APP_PAGE");
      expect(decode(rsc.value.rscData!)).toBe("acme payload");
      expect(rsc.value.segmentData).toBeUndefined();
      expect(rsc.value.segmentDataStoredApart).toBe(true);
      expect(assets.urls).toHaveLength(1);

      for (const [segmentKey, text] of [
        ["/_tree", "acme tree"],
        ["/_index", "acme root"],
        [pageKey, "acme page"],
      ] as const) {
        assets.urls.length = 0;
        expect(decode((await adapter.getSegment(rscKey, segmentKey))!)).toBe(text);
        expect(assets.urls).toHaveLength(1);
        expect(assets.urls[0]).toMatch(/\/_vinext\/static-cache\/[0-9a-f]{64}\.segment$/);
      }
      // A key the entry doesn't have, and an entry that has none.
      expect(await adapter.getSegment(rscKey, "/_head")).toBeNull();
      expect(
        await adapter.getSegment(appIsrCacheKey("/acme/dashboard", "html", "build-a"), "/_tree"),
      ).toBeNull();

      const shellKey = appIsrStaticShellRscKey("/globex/portal", "build-a");
      const shell = await adapter.get(shellKey);
      expect(shell).toMatchObject({
        cacheControl: { revalidate: 30, expire: 300 },
        value: { kind: "APP_PAGE", headers: { "x-shell": "1" }, segmentDataStoredApart: true },
      });
      if (shell?.value?.kind !== "APP_PAGE") throw new Error("expected APP_PAGE");
      expect(decode(shell.value.rscData!)).toBe("portal shell");
      expect(decode((await adapter.getSegment(shellKey, "/_tree"))!)).toBe("portal tree");
      expect(decode((await adapter.getSegment(shellKey, "/_head"))!)).toBe("");
      // Two paths' segments never share an asset: the page's key differs.
      expect(await adapter.getSegment(shellKey, pageKey)).toBeNull();

      // The page's HTML entry carries none.
      const html = await adapter.get(appIsrCacheKey("/acme/dashboard", "html", "build-a"));
      if (html?.value?.kind !== "APP_PAGE") throw new Error("expected APP_PAGE");
      expect(html.value.segmentData).toBeUndefined();
      expect(html.value.segmentDataStoredApart).toBeUndefined();
    });

    it("throws when a segment read fails, rather than reporting no segment", async () => {
      const root = createRoot();
      const clientOutDir = path.join(root, "dist/client");
      writeSegmentBuild(root);
      await finalizeCacheAdapterPrerenderOutput({ cdn: staticAssetsAdapter() }, root, {
        clientOutDir,
      });
      const assets = assetsFrom(clientOutDir);
      const adapter = new StaticAssetsCacheAdapter({
        async fetch(input: RequestInfo | URL) {
          return requestUrl(input).endsWith(".segment")
            ? new Response("unavailable", { status: 503 })
            : assets.fetch(input);
        },
      });
      await expect(
        adapter.getSegment(appIsrCacheKey("/acme/dashboard", "rsc", "build-a"), "/_tree"),
      ).rejects.toThrow(/503/);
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
      expect((await new StaticAssetsCacheAdapter(outside).get(key))?.value?.kind).toBe("APP_PAGE");
      expect(outside.urls.map((value) => new URL(value).origin)).toEqual([
        "https://vinext.invalid",
        "https://vinext.invalid",
      ]);
    });

    // The index every isolate loads first doesn't grow with the segments:
    // apart, their names are hashes of the keys; packed, their offsets are in
    // the entry's own file.
    it("keeps segment keys and offsets out of the index", async () => {
      const root = createRoot();
      const clientOutDir = path.join(root, "dist/client");
      const pageKey = writeSegmentBuild(root);
      const indexPath = path.join(clientOutDir, "_vinext/static-cache/index.json");
      for (const [maxAssetFiles, flag] of [
        [undefined, '"segmentsApart":true'],
        // html, rsc, the shell and index.json: no room left to store apart.
        [4, '"packedSegments":true'],
      ] as const) {
        await finalizeCacheAdapterPrerenderOutput(
          { cdn: staticAssetsAdapter(maxAssetFiles === undefined ? {} : { maxAssetFiles }) },
          root,
          { clientOutDir },
        );
        const index = fs.readFileSync(indexPath, "utf8");
        expect(index).toContain(flag);
        expect(index).not.toContain("/_tree");
        expect(index).not.toContain(pageKey);
      }
    });

    // Past the file limit, segments stay packed in the entry's file and are
    // read with it, as `segmentData`.
    it("packs the segments into the entry when the file limit leaves no room", async () => {
      const root = createRoot();
      const clientOutDir = path.join(root, "dist/client");
      const pageKey = writeSegmentBuild(root);
      await finalizeCacheAdapterPrerenderOutput(
        { cdn: staticAssetsAdapter({ maxAssetFiles: 4 }) },
        root,
        { clientOutDir },
      );
      const packaged = fs.readdirSync(path.join(clientOutDir, "_vinext/static-cache"));
      expect(packaged.some((name) => name.endsWith(".segment"))).toBe(false);

      const assets = assetsFrom(clientOutDir);
      const adapter = new StaticAssetsCacheAdapter(assets);
      await adapter.get("warm-the-index");
      assets.urls.length = 0;
      const rscKey = appIsrCacheKey("/acme/dashboard", "rsc", "build-a");
      const rsc = await adapter.get(rscKey);
      if (rsc?.value?.kind !== "APP_PAGE") throw new Error("expected APP_PAGE");
      expect(decode(rsc.value.rscData!)).toBe("acme payload");
      expect(segmentText(rsc.value.segmentData)).toEqual({
        "/_tree": "acme tree",
        "/_index": "acme root",
        [pageKey]: "acme page",
      });
      expect(rsc.value.segmentDataStoredApart).toBeUndefined();
      expect(assets.urls).toHaveLength(1);
      // Readers use the map; getSegment has nothing apart to read.
      expect(await adapter.getSegment(rscKey, "/_tree")).toBeNull();
    });

    function rewritePackedFiles(clientOutDir: string, contents: (id: string) => Buffer) {
      const dir = path.join(clientOutDir, "_vinext/static-cache");
      const index = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8")) as Record<
        string,
        { kind: string; packedSegments?: true }
      >;
      for (const [id, metadata] of Object.entries(index)) {
        if (metadata.packedSegments) {
          fs.writeFileSync(path.join(dir, `${id}.${metadata.kind}`), contents(id));
        }
      }
    }

    function packedFile(header: unknown, body: string, headerByteLength?: number) {
      const headerBytes = Buffer.from(JSON.stringify(header));
      const length = Buffer.alloc(4);
      length.writeUInt32BE(headerByteLength ?? headerBytes.byteLength);
      return Buffer.concat([length, headerBytes, Buffer.from(body)]);
    }

    it("misses an entry whose packed ranges don't fit its file", async () => {
      const root = createRoot();
      const clientOutDir = path.join(root, "dist/client");
      writeSegmentBuild(root);
      await finalizeCacheAdapterPrerenderOutput(
        { cdn: staticAssetsAdapter({ maxAssetFiles: 4 }) },
        root,
        { clientOutDir },
      );
      const key = appIsrCacheKey("/acme/dashboard", "rsc", "build-a");

      rewritePackedFiles(clientOutDir, () =>
        packedFile({ rscByteLength: 7, ranges: { "/_tree": [0, 1_000_000] } }, "payload"),
      );
      expect(await new StaticAssetsCacheAdapter(assetsFrom(clientOutDir)).get(key)).toBeNull();

      // A header length past the file's end.
      rewritePackedFiles(clientOutDir, () =>
        packedFile({ rscByteLength: 7, ranges: {} }, "payload", 1_000_000),
      );
      expect(await new StaticAssetsCacheAdapter(assetsFrom(clientOutDir)).get(key)).toBeNull();

      // A header that isn't JSON.
      rewritePackedFiles(clientOutDir, () =>
        Buffer.concat([Buffer.from([0, 0, 0, 3]), Buffer.from("{{{payload")]),
      );
      expect(await new StaticAssetsCacheAdapter(assetsFrom(clientOutDir)).get(key)).toBeNull();
    });

    // Next.js's collectSegmentData stores the whole payload as `/_full`
    // (collect-segment-data.tsx); its bytes are stored once, apart or packed.
    describe("a `/_full` response that is the payload", () => {
      function writeFullBuild(root: string) {
        writeSegmentBuild(root);
        const manifestPath = path.join(root, "dist/server/vinext-prerender.json");
        const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
        manifest.routes[0].segments.keys.push("/_full");
        fs.writeFileSync(manifestPath, JSON.stringify(manifest));
        write(
          root,
          "dist/server/prerendered-routes/acme/dashboard.segments/_full.segment.rsc",
          "acme payload",
        );
      }
      const allPackaged = (clientOutDir: string) => {
        const dir = path.join(clientOutDir, "_vinext/static-cache");
        return fs
          .readdirSync(dir)
          .filter((name) => name.endsWith(".rsc") || name.endsWith(".segment"))
          .map((name) => fs.readFileSync(path.join(dir, name), "latin1"))
          .join("\n");
      };
      const rscKey = appIsrCacheKey("/acme/dashboard", "rsc", "build-a");

      it("is read from the entry's own file when stored apart", async () => {
        const root = createRoot();
        const clientOutDir = path.join(root, "dist/client");
        writeFullBuild(root);
        await finalizeCacheAdapterPrerenderOutput({ cdn: staticAssetsAdapter() }, root, {
          clientOutDir,
        });
        expect(allPackaged(clientOutDir).split("acme payload")).toHaveLength(2);
        const adapter = new StaticAssetsCacheAdapter(assetsFrom(clientOutDir));
        expect(decode((await adapter.getSegment(rscKey, "/_full"))!)).toBe("acme payload");
      });

      it("points at the payload when packed", async () => {
        const root = createRoot();
        const clientOutDir = path.join(root, "dist/client");
        writeFullBuild(root);
        await finalizeCacheAdapterPrerenderOutput(
          { cdn: staticAssetsAdapter({ maxAssetFiles: 4 }) },
          root,
          { clientOutDir },
        );
        expect(allPackaged(clientOutDir).split("acme payload")).toHaveLength(2);
        const rsc = await new StaticAssetsCacheAdapter(assetsFrom(clientOutDir)).get(rscKey);
        if (rsc?.value?.kind !== "APP_PAGE") throw new Error("expected APP_PAGE");
        expect(segmentText(rsc.value.segmentData)["/_full"]).toBe("acme payload");
        expect(decode(rsc.value.rscData!)).toBe("acme payload");
      });
    });

    it("warns, naming the entry, when a page's segments can't be packed", async () => {
      const root = createRoot();
      const clientOutDir = path.join(root, "dist/client");
      writeSegmentBuild(root);
      fs.rmSync(
        path.join(root, "dist/server/prerendered-routes/acme/dashboard.segments/_tree.segment.rsc"),
      );
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      await finalizeCacheAdapterPrerenderOutput({ cdn: staticAssetsAdapter() }, root, {
        clientOutDir,
      });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("/acme/dashboard"));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("/_tree segment file is missing"));

      // The entry keeps its payload, without segments.
      const rsc = await new StaticAssetsCacheAdapter(assetsFrom(clientOutDir)).get(
        appIsrCacheKey("/acme/dashboard", "rsc", "build-a"),
      );
      if (rsc?.value?.kind !== "APP_PAGE") throw new Error("expected APP_PAGE");
      expect(decode(rsc.value.rscData!)).toBe("acme payload");
      expect(rsc.value.segmentData).toBeUndefined();
    });

    // Two concrete paths of one route share its segment keys; each path's
    // entry keeps its own responses.
    it("keeps two paths of one route apart", async () => {
      const root = createRoot();
      const clientOutDir = path.join(root, "dist/client");
      const route = "/[teamSlug]/dashboard";
      const keys = ["/_tree", "/$d$teamSlug/__PAGE__", "/!IWJhbmfpbmc"];
      write(
        root,
        "dist/server/vinext-prerender.json",
        JSON.stringify({
          buildId: "build-a",
          routes: ["/acme/dashboard", "/globex/dashboard"].map((pathname) => ({
            route,
            path: pathname,
            status: "rendered",
            revalidate: 60,
            router: "app",
            fallback: false,
            segments: { entry: "rsc", keys },
          })),
        }),
      );
      const dir = "dist/server/prerendered-routes";
      for (const team of ["acme", "globex"]) {
        write(root, `${dir}/${team}/dashboard.html`, `<h1>${team}</h1>`);
        write(root, `${dir}/${team}/dashboard.rsc`, `${team} payload`);
        for (const key of keys) {
          write(root, `${dir}/${team}/dashboard.segments${key}.segment.rsc`, `${team} ${key}`);
        }
      }
      await finalizeCacheAdapterPrerenderOutput({ cdn: staticAssetsAdapter() }, root, {
        clientOutDir,
      });

      const adapter = new StaticAssetsCacheAdapter(assetsFrom(clientOutDir));
      for (const team of ["acme", "globex"]) {
        const rscKey = appIsrCacheKey(`/${team}/dashboard`, "rsc", "build-a");
        for (const key of keys) {
          expect(decode((await adapter.getSegment(rscKey, key))!)).toBe(`${team} ${key}`);
        }
      }

      // Packed, too.
      await finalizeCacheAdapterPrerenderOutput(
        { cdn: staticAssetsAdapter({ maxAssetFiles: 5 }) },
        root,
        { clientOutDir },
      );
      const packed = new StaticAssetsCacheAdapter(assetsFrom(clientOutDir));
      for (const team of ["acme", "globex"]) {
        const rsc = await packed.get(appIsrCacheKey(`/${team}/dashboard`, "rsc", "build-a"));
        if (rsc?.value?.kind !== "APP_PAGE") throw new Error("expected APP_PAGE");
        expect(segmentText(rsc.value.segmentData)).toEqual(
          Object.fromEntries(keys.map((key) => [key, `${team} ${key}`])),
        );
      }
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
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("static shell"));
      // No room is left to store segments apart, so the entries stay packed, and
      // that is said too.
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("packed"));
    });

    it("warns, naming the option, when the file limit leaves entries packed", async () => {
      const root = createRoot();
      const clientOutDir = path.join(root, "dist/client");
      writeSegmentBuild(root);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      await finalizeCacheAdapterPrerenderOutput(
        { cdn: staticAssetsAdapter({ maxAssetFiles: 4 }) },
        root,
        { clientOutDir },
      );
      expect(warn).toHaveBeenCalledWith(
        expect.stringMatching(/2 entries keep their segment prefetch data packed.*maxAssetFiles/s),
      );

      warn.mockClear();
      await finalizeCacheAdapterPrerenderOutput({ cdn: staticAssetsAdapter() }, root, {
        clientOutDir,
      });
      expect(warn).not.toHaveBeenCalled();
    });

    it("throws when the index can't be read for a segment, rather than reporting no segment", async () => {
      const root = createRoot();
      const clientOutDir = path.join(root, "dist/client");
      writeSegmentBuild(root);
      await finalizeCacheAdapterPrerenderOutput({ cdn: staticAssetsAdapter() }, root, {
        clientOutDir,
      });
      const assets = assetsFrom(clientOutDir);
      let indexStatus = 503;
      const adapter = new StaticAssetsCacheAdapter({
        async fetch(input: RequestInfo | URL) {
          return requestUrl(input).endsWith("/index.json") && indexStatus !== 200
            ? new Response("unavailable", { status: indexStatus })
            : assets.fetch(input);
        },
      });
      const rscKey = appIsrCacheKey("/acme/dashboard", "rsc", "build-a");
      await expect(adapter.getSegment(rscKey, "/_tree")).rejects.toThrow(/503/);
      // A read of the entry is a miss: the page renders.
      expect(await adapter.get(rscKey)).toBeNull();
      // The failure isn't remembered: the next read loads the index.
      indexStatus = 200;
      expect(decode((await adapter.getSegment(rscKey, "/_tree"))!)).toBe("acme tree");
    });

    // Two pages with three segments each, and room for exactly three files:
    // the first is stored apart (added + 3 == room), the second stays packed.
    it("stores entries apart up to the room exactly, and packs the rest", async () => {
      const root = createRoot();
      const clientOutDir = path.join(root, "dist/client");
      const keys = ["/_tree", "/_index", "/dashboard/__PAGE__"];
      const pathnames = ["/acme/dashboard", "/globex/dashboard"];
      write(
        root,
        "dist/server/vinext-prerender.json",
        JSON.stringify({
          buildId: "build-a",
          routes: pathnames.map((pathname) => ({
            route: "/[teamSlug]/dashboard",
            path: pathname,
            status: "rendered",
            revalidate: 60,
            router: "app",
            fallback: false,
            segments: { entry: "rsc", keys },
          })),
        }),
      );
      const dir = "dist/server/prerendered-routes";
      for (const pathname of pathnames) {
        write(root, `${dir}${pathname}.html`, `<h1>${pathname}</h1>`);
        write(root, `${dir}${pathname}.rsc`, `${pathname} payload`);
        for (const key of keys) {
          write(root, `${dir}${pathname}.segments${key}.segment.rsc`, `${pathname} ${key}`);
        }
      }
      vi.spyOn(console, "warn").mockImplementation(() => {});
      // 2 HTML + 2 RSC entries + index.json = 5 files; 3 left.
      await finalizeCacheAdapterPrerenderOutput(
        { cdn: staticAssetsAdapter({ maxAssetFiles: 8 }) },
        root,
        { clientOutDir },
      );
      const packaged = fs.readdirSync(path.join(clientOutDir, "_vinext/static-cache"));
      expect(packaged.filter((name) => name.endsWith(".segment"))).toHaveLength(3);

      const adapter = new StaticAssetsCacheAdapter(assetsFrom(clientOutDir));
      const apartKey = appIsrCacheKey("/acme/dashboard", "rsc", "build-a");
      const apart = await adapter.get(apartKey);
      if (apart?.value?.kind !== "APP_PAGE") throw new Error("expected APP_PAGE");
      expect(apart.value.segmentDataStoredApart).toBe(true);
      expect(decode(apart.value.rscData!)).toBe("/acme/dashboard payload");
      for (const key of keys) {
        expect(decode((await adapter.getSegment(apartKey, key))!)).toBe(`/acme/dashboard ${key}`);
      }

      const packedKey = appIsrCacheKey("/globex/dashboard", "rsc", "build-a");
      const packed = await adapter.get(packedKey);
      if (packed?.value?.kind !== "APP_PAGE") throw new Error("expected APP_PAGE");
      expect(packed.value.segmentDataStoredApart).toBeUndefined();
      expect(decode(packed.value.rscData!)).toBe("/globex/dashboard payload");
      expect(segmentText(packed.value.segmentData)).toEqual(
        Object.fromEntries(keys.map((key) => [key, `/globex/dashboard ${key}`])),
      );
      expect(await adapter.getSegment(packedKey, "/_tree")).toBeNull();
    });

    // A `/_full` that isn't the payload (a page whose stored payload is another
    // render's) is a segment like any other.
    it("stores a `/_full` that differs from the payload as its own response", async () => {
      const root = createRoot();
      const clientOutDir = path.join(root, "dist/client");
      writeSegmentBuild(root);
      const manifestPath = path.join(root, "dist/server/vinext-prerender.json");
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      manifest.routes[0].segments.keys.push("/_full");
      fs.writeFileSync(manifestPath, JSON.stringify(manifest));
      write(
        root,
        "dist/server/prerendered-routes/acme/dashboard.segments/_full.segment.rsc",
        "acme full",
      );
      const rscKey = appIsrCacheKey("/acme/dashboard", "rsc", "build-a");

      await finalizeCacheAdapterPrerenderOutput({ cdn: staticAssetsAdapter() }, root, {
        clientOutDir,
      });
      const index = fs.readFileSync(
        path.join(clientOutDir, "_vinext/static-cache/index.json"),
        "utf8",
      );
      expect(index).not.toContain("fullIsPayload");
      const adapter = new StaticAssetsCacheAdapter(assetsFrom(clientOutDir));
      expect(decode((await adapter.getSegment(rscKey, "/_full"))!)).toBe("acme full");

      vi.spyOn(console, "warn").mockImplementation(() => {});
      await finalizeCacheAdapterPrerenderOutput(
        { cdn: staticAssetsAdapter({ maxAssetFiles: 4 }) },
        root,
        { clientOutDir },
      );
      const rsc = await new StaticAssetsCacheAdapter(assetsFrom(clientOutDir)).get(rscKey);
      if (rsc?.value?.kind !== "APP_PAGE") throw new Error("expected APP_PAGE");
      expect(decode(rsc.value.rscData!)).toBe("acme payload");
      expect(segmentText(rsc.value.segmentData)["/_full"]).toBe("acme full");
    });

    // Packed, the file would pass the 25 MiB asset limit; apart, each file fits.
    describe("an entry too large to pack", () => {
      const bigPayload = "x".repeat(25 * 1024 * 1024 - 8);
      function writeBigBuild(root: string) {
        writeSegmentBuild(root);
        write(root, "dist/server/prerendered-routes/acme/dashboard.rsc", bigPayload);
      }
      const rscKey = appIsrCacheKey("/acme/dashboard", "rsc", "build-a");

      it("stores its segments apart while there is room", async () => {
        const root = createRoot();
        const clientOutDir = path.join(root, "dist/client");
        writeBigBuild(root);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        await finalizeCacheAdapterPrerenderOutput({ cdn: staticAssetsAdapter() }, root, {
          clientOutDir,
        });
        expect(warn).not.toHaveBeenCalled();
        const adapter = new StaticAssetsCacheAdapter(assetsFrom(clientOutDir));
        const rsc = await adapter.get(rscKey);
        if (rsc?.value?.kind !== "APP_PAGE") throw new Error("expected APP_PAGE");
        expect(rsc.value.rscData!.byteLength).toBe(bigPayload.length);
        expect(rsc.value.segmentDataStoredApart).toBe(true);
        expect(decode((await adapter.getSegment(rscKey, "/_tree"))!)).toBe("acme tree");
      });

      it("keeps only its payload, with a warning, when there is no room", async () => {
        const root = createRoot();
        const clientOutDir = path.join(root, "dist/client");
        writeBigBuild(root);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        await finalizeCacheAdapterPrerenderOutput(
          { cdn: staticAssetsAdapter({ maxAssetFiles: 4 }) },
          root,
          { clientOutDir },
        );
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("25 MiB"));
        const adapter = new StaticAssetsCacheAdapter(assetsFrom(clientOutDir));
        const rsc = await adapter.get(rscKey);
        if (rsc?.value?.kind !== "APP_PAGE") throw new Error("expected APP_PAGE");
        expect(rsc.value.rscData!.byteLength).toBe(bigPayload.length);
        expect(rsc.value.segmentData).toBeUndefined();
        expect(rsc.value.segmentDataStoredApart).toBeUndefined();
      });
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
