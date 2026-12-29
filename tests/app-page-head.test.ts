import { describe, expect, it, vi } from "vite-plus/test";
import {
  collectAppPageSearchParams,
  prepareAppPageHead,
  resolveActiveParallelRouteHeadInputs,
  resolveAppPageHead,
  resolveInterceptLayoutsBesidePage,
  type AppPageHeadParallelRoute,
} from "../packages/vinext/src/server/app-page-head.js";
import type { AppPageParams } from "../packages/vinext/src/server/app-page-boundary.js";
import { resolveHttpAccessFallbackMetadata } from "../packages/vinext/src/server/app-page-http-access-fallback-metadata.js";
import {
  prepareParallelAppPageHead,
  selectHttpAccessFallbackHeadBranch,
} from "../packages/vinext/src/server/app-page-parallel-head.js";
import { applyFileBasedMetadata } from "../packages/vinext/src/server/file-based-metadata.js";

describe("app page head resolution", () => {
  it("prepares viewport independently while generated metadata is pending", async () => {
    // Ported from Next.js: test/e2e/app-dir/metadata-streaming/metadata-streaming.test.ts
    // https://github.com/vercel/next.js/blob/v16.2.7/test/e2e/app-dir/metadata-streaming/metadata-streaming.test.ts
    let releaseMetadata: (() => void) | undefined;
    const metadataGate = new Promise<void>((resolve) => {
      releaseMetadata = resolve;
    });

    const prepared = prepareAppPageHead<Record<string, unknown>>({
      layoutModules: [],
      metadataRoutes: [],
      pageModule: {
        async generateMetadata() {
          await metadataGate;
          return { title: "streamed page" };
        },
        generateViewport() {
          return { themeColor: "#123456" };
        },
      },
      params: {},
      routePath: "/streamed",
    });

    expect(prepared.hasDynamicMetadata).toBe(true);
    await expect(prepared.viewport).resolves.toMatchObject({
      themeColor: [{ color: "#123456" }],
    });

    let metadataSettled = false;
    void prepared.metadata.then(() => {
      metadataSettled = true;
    });
    await Promise.resolve();
    expect(metadataSettled).toBe(false);

    releaseMetadata?.();
    await expect(prepared.metadata).resolves.toMatchObject({ title: "streamed page" });
  });

  it("reports whether the matched route has generated metadata", async () => {
    // Ported from Next.js: test/e2e/app-dir/metadata-streaming/metadata-streaming.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/metadata-streaming/metadata-streaming.test.ts
    const staticResult = await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [],
      metadataRoutes: [],
      pageModule: { metadata: { title: "static page" } },
      params: {},
      routePath: "/static",
    });

    const generatedResult = await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [],
      metadataRoutes: [],
      pageModule: {
        async generateMetadata() {
          return { title: "generated page" };
        },
      },
      params: {},
      routePath: "/generated",
    });

    expect(staticResult.hasDynamicMetadata).toBe(false);
    expect(generatedResult.hasDynamicMetadata).toBe(true);
  });

  it("collects repeated search params into a null-prototype object", () => {
    const { hasSearchParams, pageSearchParams } = collectAppPageSearchParams(
      new URLSearchParams("__proto__=safe&tag=a&tag=b"),
    );

    expect(hasSearchParams).toBe(true);
    expect(Object.getPrototypeOf(pageSearchParams)).toBe(null);
    expect(Reflect.get(pageSearchParams, "__proto__")).toBe("safe");
    expect(pageSearchParams.tag).toEqual(["a", "b"]);
  });

  it("preserves query keys that collide with Object prototype names", async () => {
    let generatedSearchParams: Record<string, unknown> | undefined;

    const page = {
      async generateMetadata(props: { searchParams?: Promise<Record<string, unknown>> }) {
        generatedSearchParams = await props.searchParams;
        return null;
      },
    };

    const result = await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [],
      metadataRoutes: [],
      pageModule: page,
      params: {},
      routePath: "/",
      routeSegments: [],
      searchParams: new URLSearchParams(
        "constructor=ctor&toString=stringifier&__proto__=prototype",
      ),
    });

    expect(Reflect.get(result.pageSearchParams, "constructor")).toBe("ctor");
    expect(Reflect.get(result.pageSearchParams, "toString")).toBe("stringifier");
    expect(Reflect.get(result.pageSearchParams, "__proto__")).toBe("prototype");
    expect(Reflect.get(generatedSearchParams ?? {}, "constructor")).toBe("ctor");
    expect(Reflect.get(generatedSearchParams ?? {}, "toString")).toBe("stringifier");
    expect(Reflect.get(generatedSearchParams ?? {}, "__proto__")).toBe("prototype");
  });

  it("resolves layout and page metadata with parent chaining and page-only search params", async () => {
    const layoutSearchParamsSeen: unknown[] = [];
    const layoutParamsSeen: unknown[] = [];
    const pageParentImages: unknown[] = [];

    const rootLayout = {
      metadata: {
        openGraph: {
          images: ["/root-og.png"],
        },
        title: { default: "Root", template: "%s | Root" },
      },
      viewport: {
        width: "device-width",
      },
    };
    const nestedLayout = {
      async generateMetadata(
        props: { params?: Promise<Record<string, string | string[]>>; searchParams?: unknown },
        parent: Promise<unknown>,
      ) {
        layoutSearchParamsSeen.push(props.searchParams);
        layoutParamsSeen.push(await props.params);
        const parentMetadata = await parent;
        const parentOpenGraph =
          typeof parentMetadata === "object" && parentMetadata
            ? Reflect.get(parentMetadata, "openGraph")
            : null;
        const parentImages =
          typeof parentOpenGraph === "object" && parentOpenGraph
            ? Reflect.get(parentOpenGraph, "images")
            : [];
        return {
          openGraph: {
            images: [...(Array.isArray(parentImages) ? parentImages : []), "/nested-og.png"],
          },
        };
      },
    };
    const page = {
      async generateMetadata(
        props: { searchParams?: Promise<Record<string, string | string[]>> },
        parent: Promise<unknown>,
      ) {
        const searchParams = await props.searchParams;
        const parentMetadata = await parent;
        const parentOpenGraph =
          typeof parentMetadata === "object" && parentMetadata
            ? Reflect.get(parentMetadata, "openGraph")
            : null;
        const parentImages =
          typeof parentOpenGraph === "object" && parentOpenGraph
            ? Reflect.get(parentOpenGraph, "images")
            : [];
        pageParentImages.push(...(Array.isArray(parentImages) ? parentImages : []));

        const tagValue = searchParams?.tag;
        return {
          description: `tag ${Array.isArray(tagValue) ? tagValue.join(",") : tagValue}`,
          title: "Post",
        };
      },
      viewport: {
        initialScale: 1,
      },
    };

    const result = await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [rootLayout, nestedLayout],
      layoutTreePositions: [0, 1],
      metadataRoutes: [],
      pageModule: page,
      params: { slug: "post" },
      routePath: "/blog/[slug]",
      routeSegments: ["blog", "[slug]"],
      searchParams: new URLSearchParams("tag=next&tag=vinext"),
    });

    // Like Next.js's resolveImages, each segment's images resolve as it
    // merges, here against the social-image fallback base, so `parent` gets
    // resolved descriptors.
    const resolvedImages = [
      { url: `http://localhost:${process.env.PORT || 3000}/root-og.png` },
      { url: `http://localhost:${process.env.PORT || 3000}/nested-og.png` },
    ];
    expect(result.metadata).toEqual({
      description: "tag next,vinext",
      openGraph: {
        description: "tag next,vinext",
        images: resolvedImages,
        title: "Post | Root",
        url: null,
      },
      title: "Post | Root",
      twitter: {
        card: "summary_large_image",
        description: "tag next,vinext",
        images: resolvedImages,
        title: "Post | Root",
      },
    });
    expect(result.viewport).toEqual({
      colorScheme: null,
      initialScale: 1,
      themeColor: null,
      width: "device-width",
    });
    expect(result.pageSearchParams).toEqual({ tag: ["next", "vinext"] });
    expect(result.hasSearchParams).toBe(true);
    expect(layoutSearchParamsSeen).toEqual([undefined]);
    expect(layoutParamsSeen).toEqual([{}]);
    expect(pageParentImages).toEqual(resolvedImages);
  });

  it("normalizes `./` metadata URLs against the pathname without a metadataBase", async () => {
    // Next.js's resolveRelativeUrl resolves `./` URLs with
    // `path.posix.resolve(pathname, url)`, so `parent` gets a normalized path.
    // https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/lib/metadata/resolvers/resolve-url.ts
    let parentMetadata: Record<string, unknown> | undefined;
    const result = await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [
        {
          metadata: {
            alternates: { canonical: "./../feed" },
            pagination: { next: "./c/./../d/" },
          },
        },
      ],
      layoutTreePositions: [0],
      metadataRoutes: [],
      pageModule: {
        async generateMetadata(_props: unknown, parent: Promise<Record<string, unknown>>) {
          parentMetadata = await parent;
          return {};
        },
      },
      params: {},
      pathname: "/a/b",
      routePath: "/a/b",
      routeSegments: ["a", "b"],
    });

    const resolvedUrls = {
      alternates: { canonical: { url: "/a/feed" } },
      pagination: { previous: null, next: "/a/b/d" },
    };
    expect(parentMetadata).toMatchObject(resolvedUrls);
    expect(result.metadata).toMatchObject(resolvedUrls);
  });

  it("resolves each segment's metadata URLs against its own metadataBase", async () => {
    // Next.js's mergeMetadata resolves alternates, openGraph.url, pagination
    // and itunes per segment, so `parent` gets the layout's absolute URLs and a
    // later metadataBase leaves them alone.
    // https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/lib/metadata/resolve-metadata.ts
    const layout = {
      metadata: {
        metadataBase: new URL("https://parent.example"),
        alternates: { canonical: "./", languages: { de: "/de" } },
        openGraph: { url: "/og-items" },
        pagination: { previous: "/items?page=1" },
        itunes: { appId: "1", appArgument: "./app" },
      },
    };
    let parentMetadata: Record<string, unknown> | undefined;
    const result = await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [layout],
      layoutTreePositions: [0],
      metadataRoutes: [],
      pageModule: {
        async generateMetadata(_props: unknown, parent: Promise<Record<string, unknown>>) {
          parentMetadata = await parent;
          return { metadataBase: new URL("https://child.example") };
        },
      },
      params: {},
      pathname: "/items",
      routePath: "/items",
      routeSegments: ["items"],
      trailingSlash: true,
    });

    const resolvedUrls = {
      alternates: {
        canonical: { url: "https://parent.example/items/" },
        languages: { de: [{ url: "https://parent.example/de/" }] },
        media: null,
        types: null,
      },
      openGraph: expect.objectContaining({ url: "https://parent.example/og-items/" }),
      pagination: { previous: "https://parent.example/items?page=1", next: null },
      itunes: { appId: "1", appArgument: "https://parent.example/items/app/" },
    };
    expect(parentMetadata).toMatchObject(resolvedUrls);
    expect(result.metadata).toMatchObject({
      ...resolvedUrls,
      metadataBase: new URL("https://child.example"),
    });
  });

  it("keeps a URL's trailing slash when joining it to a metadataBase path", async () => {
    // Next.js's resolveUrl joins with `path.posix.join(metadataBase.pathname, url)`,
    // which keeps the URL's terminal slash.
    // https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/lib/metadata/resolvers/resolve-url.ts
    let parentMetadata: Record<string, unknown> | undefined;
    const result = await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [
        {
          metadata: {
            metadataBase: new URL("https://example.com/base/"),
            alternates: { canonical: "/docs/", languages: { de: "/" } },
            openGraph: { url: "/og/" },
            pagination: { next: "/page/2/" },
            itunes: { appId: "1", appArgument: "/app/" },
          },
        },
      ],
      layoutTreePositions: [0],
      metadataRoutes: [],
      pageModule: {
        async generateMetadata(_props: unknown, parent: Promise<Record<string, unknown>>) {
          parentMetadata = await parent;
          return {};
        },
      },
      params: {},
      pathname: "/docs",
      routePath: "/docs",
      routeSegments: ["docs"],
    });

    const resolvedUrls = {
      alternates: expect.objectContaining({
        canonical: { url: "https://example.com/base/docs/" },
        languages: { de: [{ url: "https://example.com/base/" }] },
      }),
      openGraph: expect.objectContaining({ url: "https://example.com/base/og/" }),
      pagination: { previous: null, next: "https://example.com/base/page/2/" },
      itunes: { appId: "1", appArgument: "https://example.com/base/app/" },
    };
    expect(parentMetadata).toMatchObject(resolvedUrls);
    expect(result.metadata).toMatchObject(resolvedUrls);
  });

  it("normalizes a URL joined to a metadataBase path as path.posix.join does", async () => {
    // Next.js's resolveUrl joins with `path.posix.join(metadataBase.pathname, url)`,
    // which collapses repeated separators and `.`/`..` segments.
    // https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/lib/metadata/resolvers/resolve-url.ts
    let parentMetadata: Record<string, unknown> | undefined;
    const result = await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [
        {
          metadata: {
            metadataBase: new URL("https://example.com/base/"),
            alternates: { canonical: "/a//b/", languages: { de: "/de//x" } },
            openGraph: { url: "/x/../og//" },
            pagination: { previous: "/page/./1" },
            itunes: { appId: "1", appArgument: "/app//deep/" },
          },
        },
      ],
      layoutTreePositions: [0],
      metadataRoutes: [],
      pageModule: {
        async generateMetadata(_props: unknown, parent: Promise<Record<string, unknown>>) {
          parentMetadata = await parent;
          return {};
        },
      },
      params: {},
      pathname: "/a/b",
      routePath: "/a/b",
      routeSegments: ["a", "b"],
    });

    const resolvedUrls = {
      alternates: expect.objectContaining({
        canonical: { url: "https://example.com/base/a/b/" },
        languages: { de: [{ url: "https://example.com/base/de/x" }] },
      }),
      openGraph: expect.objectContaining({ url: "https://example.com/base/og/" }),
      pagination: { previous: "https://example.com/base/page/1", next: null },
      itunes: { appId: "1", appArgument: "https://example.com/base/app/deep/" },
    };
    expect(parentMetadata).toMatchObject(resolvedUrls);
    expect(result.metadata).toMatchObject(resolvedUrls);
  });

  it("resolves a bare `.` metadata URL against the metadataBase path, not the pathname", async () => {
    // Next.js's resolveRelativeUrl only rewrites URLs starting with `./`, so
    // `.` reaches resolveUrl's `path.posix.join(metadataBase.pathname, ".")`.
    // https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/lib/metadata/resolvers/resolve-url.ts
    let parentMetadata: Record<string, unknown> | undefined;
    const result = await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [
        {
          metadata: {
            metadataBase: new URL("https://example.com/base/"),
            alternates: { canonical: "." },
            openGraph: { url: "." },
          },
        },
      ],
      layoutTreePositions: [0],
      metadataRoutes: [],
      pageModule: {
        async generateMetadata(_props: unknown, parent: Promise<Record<string, unknown>>) {
          parentMetadata = await parent;
          return {};
        },
      },
      params: {},
      pathname: "/docs",
      routePath: "/docs",
      routeSegments: ["docs"],
    });

    const resolvedUrls = {
      alternates: expect.objectContaining({ canonical: { url: "https://example.com/base" } }),
      openGraph: expect.objectContaining({ url: "https://example.com/base" }),
    };
    expect(parentMetadata).toMatchObject(resolvedUrls);
    expect(result.metadata).toMatchObject(resolvedUrls);
  });

  it("resolves metadata URLs against a string metadataBase as a URL", async () => {
    // Next.js's mergeMetadata normalizes a string metadataBase with `new URL()`
    // (normalizeMetadataBase) before resolving the segment's URLs.
    // https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/lib/metadata/resolve-metadata.ts
    let parentMetadata: Record<string, unknown> | undefined;
    const result = await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [
        {
          metadata: {
            metadataBase: "https://example.com/base/",
            alternates: { canonical: "/docs" },
          },
        },
      ],
      layoutTreePositions: [0],
      metadataRoutes: [],
      pageModule: {
        async generateMetadata(_props: unknown, parent: Promise<Record<string, unknown>>) {
          parentMetadata = await parent;
          return { metadataBase: new URL("https://example.com/base/") };
        },
      },
      params: {},
      pathname: "/docs",
      routePath: "/docs",
      routeSegments: ["docs"],
    });

    const resolvedUrls = {
      alternates: expect.objectContaining({
        canonical: { url: "https://example.com/base/docs" },
      }),
    };
    expect(parentMetadata).toMatchObject(resolvedUrls);
    expect(result.metadata).toMatchObject(resolvedUrls);
  });

  it("skips the trailing slash for any resolved URL containing `?`, as Next.js does", async () => {
    // Next.js's resolveAbsoluteUrlWithPathname checks the whole resolved string
    // for `?` and appends the slash to its end.
    // https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/lib/metadata/resolvers/resolve-url.ts
    const result = await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [
        {
          metadata: {
            metadataBase: new URL("https://base.test"),
            alternates: { canonical: "/b#x" },
            itunes: { appId: "1", appArgument: "https://base.test/a#?h" },
          },
        },
      ],
      layoutTreePositions: [0],
      metadataRoutes: [],
      pageModule: { metadata: {} },
      params: {},
      pathname: "/b",
      routePath: "/b",
      routeSegments: ["b"],
      trailingSlash: true,
    });

    expect(result.metadata).toMatchObject({
      alternates: expect.objectContaining({ canonical: { url: "https://base.test/b#x/" } }),
      itunes: { appId: "1", appArgument: "https://base.test/a#?h" },
    });
  });

  it("gives parent a null openGraph url when the segment's openGraph has none", async () => {
    // Next.js's resolveOpenGraph sets `url` to `null` when the value has none.
    // https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/lib/metadata/resolvers/resolve-opengraph.ts
    let parentMetadata: Record<string, unknown> | undefined;
    await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [{ metadata: { openGraph: { siteName: "Site" } } }],
      layoutTreePositions: [0],
      metadataRoutes: [],
      pageModule: {
        async generateMetadata(_props: unknown, parent: Promise<Record<string, unknown>>) {
          parentMetadata = await parent;
          return {};
        },
      },
      params: {},
      pathname: "/docs",
      routePath: "/docs",
      routeSegments: ["docs"],
    });

    expect(parentMetadata?.openGraph).toMatchObject({ siteName: "Site", url: null });
  });

  it("joins a protocol-relative metadata URL to the metadataBase path, as Next.js does", async () => {
    // Next.js's resolveUrl tries `new URL(url)` without a base first; a
    // protocol-relative string fails it, so it joins with metadataBase.pathname.
    // https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/lib/metadata/resolvers/resolve-url.ts
    let parentMetadata: Record<string, unknown> | undefined;
    const result = await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [
        {
          metadata: {
            metadataBase: new URL("https://base.test/base/"),
            alternates: { canonical: "//cdn.test/path" },
            openGraph: { url: "//cdn.test/og" },
          },
        },
      ],
      layoutTreePositions: [0],
      metadataRoutes: [],
      pageModule: {
        async generateMetadata(_props: unknown, parent: Promise<Record<string, unknown>>) {
          parentMetadata = await parent;
          return {};
        },
      },
      params: {},
      pathname: "/docs",
      routePath: "/docs",
      routeSegments: ["docs"],
    });

    const resolvedUrls = {
      alternates: expect.objectContaining({
        canonical: { url: "https://base.test/base/cdn.test/path" },
      }),
      openGraph: expect.objectContaining({ url: "https://base.test/base/cdn.test/og" }),
    };
    expect(parentMetadata).toMatchObject(resolvedUrls);
    expect(result.metadata).toMatchObject(resolvedUrls);
  });

  it("adds the trailing slash to an absolute metadata URL without a metadataBase", async () => {
    // Next.js's resolveAbsoluteUrlWithPathname keeps the URL as written without
    // a metadataBase, but still applies trailingSlash to a parseable absolute URL.
    // https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/lib/metadata/resolvers/resolve-url.ts
    let parentMetadata: Record<string, unknown> | undefined;
    const result = await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [
        {
          metadata: {
            alternates: { canonical: "https://same.test/post" },
            openGraph: { url: "https://same.test/og" },
            pagination: { next: "/relative" },
          },
        },
      ],
      layoutTreePositions: [0],
      metadataRoutes: [],
      pageModule: {
        async generateMetadata(_props: unknown, parent: Promise<Record<string, unknown>>) {
          parentMetadata = await parent;
          return { metadataBase: new URL("https://same.test") };
        },
      },
      params: {},
      pathname: "/post",
      routePath: "/post",
      routeSegments: ["post"],
      trailingSlash: true,
    });

    const resolvedUrls = {
      alternates: expect.objectContaining({ canonical: { url: "https://same.test/post/" } }),
      openGraph: expect.objectContaining({ url: "https://same.test/og/" }),
      pagination: { previous: null, next: "/relative" },
    };
    expect(parentMetadata).toMatchObject(resolvedUrls);
    expect(result.metadata).toMatchObject(resolvedUrls);
  });

  it("resolves viewport descriptors with parent chaining", async () => {
    // Matches Next.js's sequential parent resolution in accumulateViewport:
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/metadata/resolve-metadata.ts
    const parentViewports: unknown[] = [];
    const rootLayout = {
      viewport: {
        themeColor: "#111111",
        viewportFit: "cover",
        width: "device-width",
      },
    };
    const nestedLayout = {
      async generateViewport(
        _props: unknown,
        parent: Promise<unknown> = Promise.resolve({ height: "default-parent" }),
      ) {
        parentViewports.push(await parent);
        return {
          initialScale: 2,
          themeColor: {
            color: "#222222",
            media: "(prefers-color-scheme: dark)",
          },
        };
      },
    };
    const page = {
      async generateViewport(...args: [unknown, Promise<unknown>]) {
        parentViewports.push(await args[1]);
        return {
          interactiveWidget: "overlays-content",
          viewportFit: undefined,
        };
      },
    };

    const result = await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [rootLayout, nestedLayout],
      layoutTreePositions: [0, 1],
      metadataRoutes: [],
      pageModule: page,
      params: {},
      routePath: "/nested",
      routeSegments: ["nested"],
    });

    expect(parentViewports).toEqual([
      {
        colorScheme: null,
        initialScale: 1,
        themeColor: [{ color: "#111111" }],
        viewportFit: "cover",
        width: "device-width",
      },
      {
        colorScheme: null,
        initialScale: 2,
        themeColor: [
          {
            color: "#222222",
            media: "(prefers-color-scheme: dark)",
          },
        ],
        viewportFit: "cover",
        width: "device-width",
      },
    ]);
    expect(result.viewport).toEqual({
      colorScheme: null,
      initialScale: 2,
      interactiveWidget: "overlays-content",
      themeColor: [
        {
          color: "#222222",
          media: "(prefers-color-scheme: dark)",
        },
      ],
      viewportFit: undefined,
      width: "device-width",
    });
  });

  it("keeps layout tree positions aligned when layout module slots are empty", async () => {
    const nestedLayoutParamsSeen: unknown[] = [];

    const rootLayout = {
      metadata: {
        title: "Root",
      },
    };
    const nestedLayout = {
      async generateMetadata(props: { params?: Promise<Record<string, string | string[]>> }) {
        nestedLayoutParamsSeen.push(await props.params);
        return {
          description: "Nested",
        };
      },
    };

    const result = await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [rootLayout, null, nestedLayout],
      layoutTreePositions: [0, 2, 1],
      metadataRoutes: [],
      params: { slug: "post" },
      routePath: "/blog/[slug]",
      routeSegments: ["blog", "[slug]"],
    });

    expect(result.metadata).toEqual({
      description: "Nested",
      title: "Root",
    });
    expect(nestedLayoutParamsSeen).toEqual([{}]);
  });

  it("passes scoped params to layout metadata and full params/searchParams to page metadata", async () => {
    // Ported from Next.js: test/e2e/app-dir/layout-params/layout-params.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/layout-params/layout-params.test.ts
    const layoutParamCalls: AppPageParams[] = [];
    let pageParams: AppPageParams | null = null;
    let pageSearchParams: Record<string, string | string[]> = {};

    const rootLayout = {
      async generateMetadata({ params }: { params: Promise<AppPageParams> }) {
        layoutParamCalls.push(await params);
        return { title: "root" };
      },
    };
    const categoryLayout = {
      async generateMetadata({ params }: { params: Promise<AppPageParams> }) {
        layoutParamCalls.push(await params);
        return { description: "category" };
      },
    };
    const page = {
      async generateMetadata({
        params,
        searchParams,
      }: {
        params: Promise<AppPageParams>;
        searchParams: Promise<Record<string, string | string[]>>;
      }) {
        pageParams = await params;
        pageSearchParams = await searchParams;
        return { keywords: ["page"] };
      },
    };

    const result = await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [rootLayout, categoryLayout],
      layoutTreePositions: [1, 2],
      metadataRoutes: [],
      pageModule: page,
      params: { category: "books", id: "dune" },
      routePath: "/shop/[category]/[id]",
      routeSegments: ["shop", "[category]", "[id]"],
      searchParams: new URLSearchParams("tag=a&tag=b&q=hello"),
    });

    expect(layoutParamCalls).toEqual([{}, { category: "books" }]);
    expect(pageParams).toEqual({ category: "books", id: "dune" });
    expect({ ...pageSearchParams }).toEqual({
      q: "hello",
      tag: ["a", "b"],
    });
    expect(result.hasSearchParams).toBe(true);
    expect(result.metadata).toMatchObject({
      description: "category",
      keywords: ["page"],
    });
  });

  it("passes observed searchParams to primary and parallel page viewports", async () => {
    // Ported from Next.js: test/e2e/app-dir/use-cache-search-params/
    // app/search-params-used-generate-viewport/page.tsx
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/use-cache-search-params/app/search-params-used-generate-viewport/page.tsx
    const observeParamAccess = vi.fn();
    const viewportColors: string[] = [];
    const createPageModule = () => ({
      async generateViewport({
        searchParams,
      }: {
        searchParams: Promise<Record<string, string | string[]>>;
      }) {
        const query = await searchParams;
        viewportColors.push(typeof query.color === "string" ? query.color : "missing");
        return { themeColor: typeof query.color === "string" ? query.color : "black" };
      },
    });

    const result = await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [],
      metadataRoutes: [],
      pageModule: createPageModule(),
      parallelRoutes: [{ pageModule: createPageModule(), routeSegments: ["dashboard"] }],
      params: {},
      routePath: "/dashboard",
      routeSegments: ["dashboard"],
      searchParams: new URLSearchParams("color=red"),
      searchParamsObserver: { observeParamAccess },
    });

    expect(viewportColors).toEqual(["red", "red"]);
    expect(observeParamAccess).toHaveBeenCalled();
    expect(result.viewport.themeColor).toEqual([{ color: "red" }]);
  });

  it("accumulates the primary page viewport before named slots", async () => {
    // Next.js seeds the loader tree with `children` before named parallel
    // segments, then walks those branches in insertion order.
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/build/webpack/loaders/next-app-loader/index.ts
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/metadata/resolve-metadata.ts
    const parentViewports: Array<{ source: string; viewport: unknown }> = [];
    const firstSlotLayout = {
      async generateViewport(_props: unknown, parent: Promise<unknown>) {
        parentViewports.push({ source: "first layout", viewport: await parent });
        return { height: 111 };
      },
    };
    const firstSlotPage = {
      async generateViewport(_props: unknown, parent: Promise<unknown>) {
        parentViewports.push({ source: "first page", viewport: await parent });
        return { maximumScale: 7, minimumScale: 0.5 };
      },
    };
    const secondSlotPage = {
      async generateViewport(_props: unknown, parent: Promise<Record<string, unknown>>) {
        const viewport = await parent;
        parentViewports.push({ source: "second page", viewport });
        return { initialScale: viewport.minimumScale === 0.5 ? 4 : 5 };
      },
    };
    const primaryPage = {
      async generateViewport(_props: unknown, parent: Promise<Record<string, unknown>>) {
        const viewport = await parent;
        parentViewports.push({ source: "primary page", viewport });
        return { maximumScale: viewport.initialScale === 4 ? 2 : 9 };
      },
    };

    const result = await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [{ viewport: { viewportFit: "cover" } }],
      metadataRoutes: [],
      pageModule: primaryPage,
      parallelRoutes: [
        {
          layoutModules: [firstSlotLayout],
          pageModule: firstSlotPage,
          routeSegments: ["dashboard"],
        },
        {
          pageModule: secondSlotPage,
          routeSegments: ["dashboard"],
        },
      ],
      params: {},
      routePath: "/dashboard",
      routeSegments: ["dashboard"],
    });

    expect(parentViewports).toEqual([
      {
        source: "primary page",
        viewport: {
          colorScheme: null,
          initialScale: 1,
          themeColor: null,
          viewportFit: "cover",
          width: "device-width",
        },
      },
      {
        source: "first layout",
        viewport: {
          colorScheme: null,
          initialScale: 1,
          maximumScale: 9,
          themeColor: null,
          viewportFit: "cover",
          width: "device-width",
        },
      },
      {
        source: "first page",
        viewport: {
          colorScheme: null,
          height: 111,
          initialScale: 1,
          maximumScale: 9,
          themeColor: null,
          viewportFit: "cover",
          width: "device-width",
        },
      },
      {
        source: "second page",
        viewport: {
          colorScheme: null,
          height: 111,
          initialScale: 1,
          maximumScale: 7,
          minimumScale: 0.5,
          themeColor: null,
          viewportFit: "cover",
          width: "device-width",
        },
      },
    ]);
    expect(result.viewport).toMatchObject({
      height: 111,
      initialScale: 4,
      maximumScale: 7,
      minimumScale: 0.5,
      viewportFit: "cover",
    });
  });

  it("bubbles layout metadata errors", async () => {
    await expect(
      resolveAppPageHead<Record<string, unknown>>({
        layoutModules: [
          {
            generateMetadata() {
              throw new Error("layout metadata failed");
            },
          },
        ],
        metadataRoutes: [],
        params: {},
        routePath: "/",
        routeSegments: [],
      }),
    ).rejects.toThrow("layout metadata failed");
  });

  it("bubbles layout viewport errors", async () => {
    await expect(
      resolveAppPageHead<Record<string, unknown>>({
        layoutModules: [
          {
            generateViewport() {
              throw new Error("layout viewport failed");
            },
          },
        ],
        metadataRoutes: [],
        params: {},
        routePath: "/",
        routeSegments: [],
      }),
    ).rejects.toThrow("layout viewport failed");
  });

  it("includes active parallel route metadata in resolved head", async () => {
    const slotParentDescriptions: unknown[] = [];
    const rootLayout = {
      metadata: {
        description: "Root description",
        title: "Root title",
      },
    };
    const page = {
      metadata: {
        title: "Page title",
      },
    };
    const slotPage = {
      async generateMetadata(_props: unknown, parent: Promise<Record<string, unknown>>) {
        const parentMetadata = await parent;
        slotParentDescriptions.push(parentMetadata.description);
        return {
          openGraph: {
            title: "Slot OG title",
          },
        };
      },
    };

    const result = await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [rootLayout],
      layoutTreePositions: [0],
      metadataRoutes: [],
      pageModule: page,
      parallelRoutes: [
        {
          pageModule: slotPage,
          routeSegments: ["dashboard"],
        },
      ],
      params: {},
      routePath: "/dashboard",
      routeSegments: ["dashboard"],
    });

    expect(slotParentDescriptions).toEqual(["Root description"]);
    expect(result.metadata).toEqual({
      description: "Root description",
      openGraph: {
        description: "Root description",
        title: "Slot OG title",
        url: null,
      },
      title: "Page title",
      twitter: {
        card: "summary",
        description: "Root description",
        title: "Slot OG title",
      },
    });
  });

  it("includes nested active parallel route layout metadata", async () => {
    const result = await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [],
      metadataRoutes: [],
      parallelRoutes: [
        {
          layoutModules: [
            { metadata: { description: "slot root" } },
            { metadata: { title: "nested slot layout" } },
          ],
          pageModule: { metadata: { openGraph: { title: "slot page" } } },
          routeSegments: ["dashboard"],
        },
      ],
      params: {},
      routePath: "/dashboard",
      routeSegments: ["dashboard"],
    });

    expect(result.metadata).toMatchObject({
      description: "slot root",
      title: "nested slot layout",
      openGraph: { title: "slot page" },
    });
  });

  it("uses mirrored slot params for parallel route metadata", () => {
    const slotPage = {};
    expect(
      resolveActiveParallelRouteHeadInputs({
        params: { primary: "value" },
        routeSegments: ["dashboard"],
        slotParams: { sidebar: { member: "alice" } },
        slots: { sidebar: { page: slotPage, routeSegments: ["[member]"] } },
      }),
    ).toEqual([
      {
        head: {
          layoutDirectories: [],
          layoutModules: [],
          layoutParams: [],
          layoutTreePositions: [],
          pageDirectory: ["@sidebar", "[member]"],
          pageModule: slotPage,
          params: { member: "alice" },
          routeSegments: ["[member]"],
          slotSegments: ["@sidebar"],
          slotTreePositions: [1],
        },
        ownerTreePosition: 0,
        slotKey: "sidebar",
      },
    ]);
  });

  it("orders nested slot head inputs like Next.js's children-first tree walk", () => {
    const outerFirst = {};
    const outerSecond = {};
    const inner = {};

    const inputs = resolveActiveParallelRouteHeadInputs({
      layoutTreePositions: [0, 2],
      params: {},
      routeSegments: ["dashboard", "settings"],
      slots: {
        outerFirst: { layoutIndex: 0, page: outerFirst },
        outerSecond: { layoutIndex: 0, page: outerSecond },
        inner: { layoutIndex: 1, page: inner },
      },
    });

    expect(inputs.map((input) => input.head.pageModule)).toEqual([inner, outerFirst, outerSecond]);
  });

  it("orders one owner's slots by name, as Turbopack's loader tree does", () => {
    const alpha = { metadata: { title: "alpha" } };
    const beta = { metadata: { title: "beta" } };

    // Discovery order (the record's key order) must not decide which slot's
    // metadata merges last.
    const inputs = resolveActiveParallelRouteHeadInputs({
      layoutTreePositions: [0],
      params: {},
      routeSegments: [],
      slots: {
        "beta@@beta": { layoutIndex: 0, name: "beta", page: beta },
        "alpha@@alpha": { layoutIndex: 0, name: "alpha", page: alpha },
      },
    });

    expect(inputs.map((input) => input.head.pageModule)).toEqual([alpha, beta]);
  });

  it("orders slot names by code point, as Turbopack's BTreeMap does", () => {
    const bmp = { metadata: { title: "bmp" } };
    const astral = { metadata: { title: "astral" } };

    // @豈 (U+F900) sorts before @𐀀 (U+10000) by UTF-8 bytes, but after it by
    // UTF-16 code units.
    const inputs = resolveActiveParallelRouteHeadInputs({
      layoutTreePositions: [0],
      params: {},
      routeSegments: [],
      slots: {
        "\u{10000}@@\u{10000}": { layoutIndex: 0, name: "\u{10000}", page: astral },
        "\u{F900}@@\u{F900}": { layoutIndex: 0, name: "\u{F900}", page: bmp },
      },
    });

    expect(inputs.map((input) => input.head.pageModule)).toEqual([bmp, astral]);
  });

  it("orders slots by their own directory, not the layout that renders them", () => {
    const alpha = { metadata: { title: "alpha" } };
    const zeta = { metadata: { title: "zeta" } };

    // app/@alpha and app/(group)/@zeta with no (group) layout: the root layout
    // renders both, but the walk finishes (group) under root's `children`
    // first. Next.js 16.2.7 (Turbopack) titles such a page "alpha".
    const inputs = resolveActiveParallelRouteHeadInputs({
      layoutTreePositions: [0],
      params: {},
      routeSegments: ["(group)"],
      slots: {
        "alpha@@alpha": { layoutIndex: 0, name: "alpha", ownerTreePosition: 0, page: alpha },
        "zeta@(group)/@zeta": { layoutIndex: 0, name: "zeta", ownerTreePosition: 1, page: zeta },
      },
    });

    expect(inputs.map((input) => input.head.pageModule)).toEqual([zeta, alpha]);
  });

  it("carries slot-local not-found metadata with owner-scoped params", () => {
    const slotNotFound = {};

    expect(
      resolveActiveParallelRouteHeadInputs({
        layoutTreePositions: [1],
        params: { locale: "en", slug: "primary" },
        routeSegments: ["[locale]", "dashboard"],
        slotParams: { sidebar: { member: "alice", slug: "slot" } },
        slots: {
          sidebar: {
            layoutIndex: 0,
            notFound: slotNotFound,
            notFoundTreePosition: 1,
            page: {},
            routeSegments: ["[member]", "[slug]"],
          },
        },
      }),
    ).toEqual([
      expect.objectContaining({
        notFoundModule: slotNotFound,
        notFoundParams: { locale: "en", member: "alice" },
      }),
    ]);
  });

  it("takes the not-found head from a slot's own file only when its page renders", async () => {
    // Next.js renders an unmatched slot's default.tsx as a `__DEFAULT__`
    // segment without the slot directory's files, so its not-found.tsx never
    // supplies the head; the route's not-found does. A slot page's own does.
    const resolveTitle = async (page: Record<string, unknown> | null) => {
      const metadata = await resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
        boundaryModule: { metadata: { title: "Parent not found" } },
        boundaryParams: {},
        errorConvention: "not-found",
        layoutModules: [{ metadata: { title: "Root layout" } }],
        layoutTreePositions: [0],
        metadataRoutes: [],
        parallelBranches: resolveActiveParallelRouteHeadInputs({
          layoutTreePositions: [0],
          params: {},
          routeSegments: ["panel"],
          slots: {
            panel: {
              layoutIndex: 0,
              notFound: { metadata: { title: "Slot not found" } },
              notFoundTreePosition: 0,
              page,
              routeSegments: page ? [] : null,
            },
          },
        }),
        params: {},
        routePath: "/panel",
        routeSegments: ["panel"],
      });
      return metadata?.title;
    };

    expect(await resolveTitle(null)).toBe("Parent not found");
    expect(await resolveTitle({})).toBe("Slot not found");

    // An intercepted page rendered into the slot is a real segment below the
    // slot root, so the slot root's not-found still applies without a slot page.
    const slotNotFound: Record<string, unknown> = { metadata: { title: "Slot not found" } };
    expect(
      resolveActiveParallelRouteHeadInputs({
        interceptPage: {},
        interceptSlotKey: "panel",
        layoutTreePositions: [0],
        params: {},
        routeSegments: ["panel"],
        slots: {
          panel: { layoutIndex: 0, notFound: slotNotFound, notFoundTreePosition: 0, page: null },
        },
      }),
    ).toEqual([expect.objectContaining({ notFoundModule: slotNotFound })]);
  });

  it("keeps slot-root layout head inputs for intercepted slots", () => {
    const slotLayout = { metadata: { description: "slot root" } };
    const interceptLayout = { metadata: { title: "intercept" } };
    const interceptNotFound = { metadata: { title: "intercept not found" } };
    const interceptPage = {};
    expect(
      resolveActiveParallelRouteHeadInputs({
        interceptLayouts: [interceptLayout],
        interceptBranchSegments: ["[photo]", "[comment]"],
        interceptLayoutSegments: [["[photo]"]],
        interceptNotFound,
        interceptNotFoundTreePosition: 2,
        interceptPage,
        interceptParams: { locale: "en", photo: "42", comment: "7" },
        interceptSlotKey: "modal",
        interceptSourcePageSegments: ["[locale]", "@modal", "(.)photos", "[photo]", "[comment]"],
        layoutTreePositions: [1],
        params: { locale: "en" },
        routeSegments: ["[locale]", "photos"],
        slots: { modal: { layout: slotLayout, layoutIndex: 0 } },
      }),
    ).toEqual([
      {
        head: {
          // The intercepting page's folders, as deep below the slot as each
          // one's branch segments reach.
          layoutDirectories: [
            ["[locale]", "@modal"],
            ["[locale]", "@modal", "(.)photos"],
          ],
          layoutModules: [slotLayout, interceptLayout],
          layoutParams: [{ locale: "en" }, { locale: "en", photo: "42" }],
          layoutsBesidePage: [false, false],
          layoutTreePositions: [0, 2],
          pageDirectory: ["[locale]", "@modal", "(.)photos", "[photo]", "[comment]"],
          pageModule: interceptPage,
          params: { locale: "en", photo: "42", comment: "7" },
          routeSegments: ["[locale]", "@modal", "(.)photos", "[photo]", "[comment]"],
          slotSegments: ["[locale]", "@modal"],
        },
        notFoundModule: interceptNotFound,
        notFoundModuleRouteSegments: ["[locale]", "@modal"],
        notFoundSegments: ["[locale]", "@modal", "(.)photos", "[photo]"],
        notFoundParams: { locale: "en", photo: "42", comment: "7" },
        ownerTreePosition: 1,
        slotKey: "modal",
      },
    ]);
  });

  it("scopes a nested intercept not-found before the intercepted child params", () => {
    const interceptNotFound = {};

    expect(
      resolveActiveParallelRouteHeadInputs({
        interceptBranchSegments: ["video", "[id]"],
        interceptNotFoundBranchSegments: ["[locale]", "feed", "video", "[id]"],
        interceptNotFound,
        interceptNotFoundTreePosition: 3,
        interceptPage: {},
        interceptParams: { locale: "en", id: "42" },
        interceptSlotKey: "modal",
        layoutTreePositions: [0],
        params: {},
        routeSegments: ["source"],
        slots: { modal: { layoutIndex: 0 } },
      }),
    ).toEqual([
      expect.objectContaining({
        notFoundModule: interceptNotFound,
        notFoundParams: { locale: "en" },
      }),
    ]);

    expect(
      resolveActiveParallelRouteHeadInputs({
        interceptBranchSegments: ["video", "[id]"],
        interceptNotFoundBranchSegments: ["[locale]", "feed", "video", "[id]"],
        interceptNotFound,
        interceptNotFoundTreePosition: 0,
        interceptPage: {},
        interceptParams: { locale: "en", id: "42" },
        interceptSlotKey: "modal",
        params: {},
        routeSegments: ["source"],
        slots: { modal: {} },
      }),
    ).toEqual([
      expect.objectContaining({
        notFoundModule: interceptNotFound,
        notFoundParams: {},
      }),
    ]);
  });

  it("scopes parallel layout metadata params by tree position", async () => {
    const seen: Record<string, unknown>[] = [];
    const makeLayout = () => ({
      async generateMetadata({ params }: { params: Promise<Record<string, unknown>> }) {
        seen.push(await params);
        return null;
      },
    });

    await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [],
      metadataRoutes: [],
      parallelRoutes: [
        {
          layoutModules: [makeLayout(), makeLayout()],
          layoutTreePositions: [0, 1],
          pageModule: {},
          params: { owner: "root", team: "alpha", member: "bob" },
          routeSegments: ["[team]", "[member]"],
        },
      ],
      params: {},
      routePath: "/alpha/bob",
      routeSegments: [],
    });

    expect(seen).toEqual([{ owner: "root" }, { owner: "root", team: "alpha" }]);
  });

  // Extends Next.js's generateMetadata parent-resolution coverage:
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/metadata/app/dynamic/%5Bslug%5D/page.tsx
  it("passes the parent to regular generateMetadata with default and rest parameters", async () => {
    const fallbackMetadata = { description: "Fallback description" };
    const receivedArgCounts: number[] = [];
    const withDefault = async function (
      _props: unknown,
      parent = Promise.resolve(fallbackMetadata),
    ) {
      receivedArgCounts.push(arguments.length);
      return { title: String((await parent).description) };
    };
    const withRest = async function (...args: [unknown, Promise<Record<string, unknown>>?]) {
      receivedArgCounts.push(args.length);
      const parent = args[1] ?? Promise.resolve(fallbackMetadata);
      return { title: String((await parent).description) };
    };
    const titles: unknown[] = [];

    for (const generateMetadata of [withDefault, withRest]) {
      const result = await resolveAppPageHead<Record<string, unknown>>({
        layoutModules: [{ metadata: { description: "Root description" } }],
        layoutTreePositions: [0],
        metadataRoutes: [],
        pageModule: { generateMetadata },
        params: {},
        routePath: "/",
        routeSegments: [],
      });
      titles.push(result.metadata?.title);
    }

    expect(withDefault.length).toBe(1);
    expect(withRest.length).toBe(0);
    expect(receivedArgCounts).toEqual([2, 2]);
    expect(titles).toEqual(["Root description", "Root description"]);
  });

  // Regression: a cached `generateMetadata` that does not declare the
  // `parent` argument must NOT receive it. Passing the parent into the cache
  // wrapper feeds it to the cache-key encoder, which throws on non-serializable
  // values such as a `URL` `metadataBase` ("URL objects are not supported").
  it("omits the parent argument for cached generateMetadata that does not declare it", async () => {
    const receivedArgCounts: number[] = [];
    const rootLayout = {
      metadata: {
        metadataBase: new URL("https://example.com"),
        title: "Root",
      },
    };
    const generateMetadata = async function () {
      receivedArgCounts.push(arguments.length);
      return { title: "Page" };
    };
    Object.assign(generateMetadata, {
      [Symbol.for("vinext.useCacheFunction")]: true,
      [Symbol.for("vinext.useCacheAcceptsSecondArgument")]: false,
    });

    const result = await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [rootLayout],
      layoutTreePositions: [0],
      metadataRoutes: [],
      pageModule: { generateMetadata },
      params: {},
      routePath: "/",
      routeSegments: [],
    });

    // Only `props` was passed (no parent).
    expect(receivedArgCounts).toEqual([1]);
    // metadataBase from the root layout still flows into the resolved metadata.
    expect(result.metadata?.metadataBase).toBeInstanceOf(URL);
    expect(String(result.metadata?.metadataBase)).toBe("https://example.com/");
    expect(result.metadata?.title).toBe("Page");
  });

  it("passes the parent argument to cached generateMetadata that declares it", async () => {
    const receivedArgCounts: number[] = [];
    const rootLayout = {
      metadata: {
        metadataBase: new URL("https://example.com"),
        description: "Root description",
      },
    };
    const generateMetadata = async function (
      _props: unknown,
      parent: Promise<Record<string, unknown>>,
    ) {
      receivedArgCounts.push(arguments.length);
      const parentMetadata = await parent;
      return { title: String(parentMetadata.description) };
    };
    Object.assign(generateMetadata, {
      [Symbol.for("vinext.useCacheFunction")]: true,
    });

    const result = await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [rootLayout],
      layoutTreePositions: [0],
      metadataRoutes: [],
      pageModule: { generateMetadata },
      params: {},
      routePath: "/",
      routeSegments: [],
    });

    expect(receivedArgCounts).toEqual([2]);
    expect(result.metadata?.title).toBe("Root description");
  });

  // Extends Next.js's cached generateMetadata parent-argument coverage:
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/use-cache/use-cache.test.ts
  it("passes the parent to cached generateMetadata with default and rest parameters", async () => {
    const fallbackMetadata = { description: "Fallback description" };
    const receivedArgCounts: number[] = [];
    const withDefault = async function (
      _props: unknown,
      parent = Promise.resolve(fallbackMetadata),
    ) {
      receivedArgCounts.push(arguments.length);
      return { title: String((await parent).description) };
    };
    const withRest = async function (...args: [unknown, Promise<Record<string, unknown>>?]) {
      receivedArgCounts.push(args.length);
      const parent = args[1] ?? Promise.resolve(fallbackMetadata);
      return { title: String((await parent).description) };
    };
    const titles: unknown[] = [];

    for (const generateMetadata of [withDefault, withRest]) {
      Object.assign(generateMetadata, {
        [Symbol.for("vinext.useCacheFunction")]: true,
        [Symbol.for("vinext.useCacheAcceptsSecondArgument")]: true,
      });
      const result = await resolveAppPageHead<Record<string, unknown>>({
        layoutModules: [{ metadata: { description: "Root description" } }],
        layoutTreePositions: [0],
        metadataRoutes: [],
        pageModule: { generateMetadata },
        params: {},
        routePath: "/",
        routeSegments: [],
      });
      titles.push(result.metadata?.title);
    }

    expect(withDefault.length).toBe(1);
    expect(withRest.length).toBe(0);
    expect(receivedArgCounts).toEqual([2, 2]);
    expect(titles).toEqual(["Root description", "Root description"]);
  });

  it("lets an active slot page's title override the primary page's, as Turbopack orders them", async () => {
    // Turbopack puts `children` before the named slots in the loader tree, so
    // Next.js merges the slot page's metadata, title included, after the page.
    // Next.js 16.2.7 probe: page "TEAM PAGE TITLE" + @members/page "TEAM
    // MEMBERS PAGE TITLE" renders the slot's title with `next build --turbopack`.
    const page = {
      metadata: {
        description: "Primary page",
        title: "Page title",
      },
    };
    const slotPage = {
      metadata: {
        openGraph: {
          title: "Slot OG title",
        },
        title: "Slot page title",
      },
    };

    const result = await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [{ metadata: { title: "Root" } }],
      layoutTreePositions: [0],
      metadataRoutes: [],
      pageModule: page,
      parallelRoutes: [
        {
          pageModule: slotPage,
          routeSegments: ["dashboard"],
        },
      ],
      params: {},
      routePath: "/dashboard",
      routeSegments: ["dashboard"],
    });

    expect(result.metadata).toEqual({
      description: "Primary page",
      openGraph: {
        description: "Primary page",
        title: "Slot OG title",
        url: null,
      },
      title: "Slot page title",
      twitter: {
        card: "summary",
        description: "Primary page",
        title: "Slot OG title",
      },
    });
  });

  it("lets a page's title template wrap a later slot's title, as every item but the last two does", async () => {
    // Next.js's accumulateMetadata lets every loader-tree item but the last two
    // set the template, and each slot adds two items (its directory and its
    // page), so only the last slot's page is among them. Next.js 16.2.7
    // (Turbopack, `next start`) titles all three shapes below this way.
    const resolveTitle = async (
      pageModule: Record<string, unknown>,
      parallelRoutes: {
        layoutModules?: Record<string, unknown>[];
        pageModule: Record<string, unknown>;
      }[],
    ) =>
      (
        await resolveAppPageHead<Record<string, unknown>>({
          layoutModules: [{ metadata: { title: { default: "Root", template: "%s | Root" } } }],
          layoutTreePositions: [0],
          metadataRoutes: [],
          pageModule,
          parallelRoutes,
          params: {},
          routePath: "/",
          routeSegments: [],
        })
      ).metadata?.title;
    const slotA = { pageModule: { metadata: { title: { default: "A", template: "%s | A" } } } };
    const slotB = { pageModule: { metadata: { title: "B" } } };

    // [root layout, page, @a, @a page, @b, @b page]: "Y | X" on /ta.
    expect(await resolveTitle({}, [slotA, slotB])).toBe("B | A");
    // The same with a layout in @b: "Y | X" on /tb.
    expect(await resolveTitle({}, [slotA, { ...slotB, layoutModules: [{}] }])).toBe("B | A");
    // The route's page sets it too when a slot follows: "Y | P" on /tc.
    expect(
      await resolveTitle({ metadata: { title: { default: "P", template: "%s | P" } } }, [slotB]),
    ).toBe("B | P");
  });

  it("resolves each title with the template of the title before it, as Next.js does", async () => {
    // Next.js's accumulateMetadata stashes the resolved title's own template
    // after every loader-tree item but the last two, the page's segment and
    // the page. So a layout's template skips the page beside it, and a title
    // without a template clears it. Each case is titled as Next.js 16.2.7
    // titles it (Turbopack and webpack, `next build`).
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/metadata/resolve-metadata.ts (accumulateMetadata)
    const template = (name: string, defaultTitle?: string) => ({
      metadata: {
        title: { template: `%s | ${name}`, ...(defaultTitle ? { default: defaultTitle } : {}) },
      },
    });
    const titled = (title: unknown) => ({ metadata: { title } });
    const resolveTitle = async (
      routeSegments: string[],
      layouts: [number, Record<string, unknown>][],
      pageModule: Record<string, unknown>,
      parallelRoutes?: {
        layoutModules?: Record<string, unknown>[];
        layoutsBesidePage?: boolean[];
        pageModule: Record<string, unknown>;
      }[],
    ) =>
      (
        await resolveAppPageHead<Record<string, unknown>>({
          layoutModules: layouts.map(([, module]) => module),
          layoutTreePositions: layouts.map(([position]) => position),
          metadataRoutes: [],
          pageModule,
          parallelRoutes,
          params: {},
          routePath: `/${routeSegments.join("/")}`,
          routeSegments,
        })
      ).metadata?.title;

    // A root layout's template and the home page beside it.
    const acme = template("Acme", "Acme");
    expect(await resolveTitle([], [[0, acme]], titled("Home"))).toBe("Home");
    expect(await resolveTitle(["child"], [[0, acme]], titled("Child"))).toBe("Child | Acme");
    expect(await resolveTitle(["child", "grand"], [[0, acme]], titled("Grand"))).toBe(
      "Grand | Acme",
    );
    expect(await resolveTitle(["notitle"], [[0, acme]], {})).toBe("Acme");

    // `/td` and `/te/child`: a nested layout's template beside its page, and above it.
    const td = template("TD", "TD");
    expect(
      await resolveTitle(
        ["td"],
        [
          [0, {}],
          [1, td],
        ],
        titled("DP"),
      ),
    ).toBe("DP");
    expect(
      await resolveTitle(
        ["td", "child"],
        [
          [0, {}],
          [1, td],
        ],
        titled("EP"),
      ),
    ).toBe("EP | TD");

    // `/tf/mid/leaf`: a plain-string middle layout clears the template.
    const tf: [number, Record<string, unknown>][] = [
      [0, {}],
      [1, template("TF", "TF")],
      [2, titled("Mid")],
    ];
    expect(await resolveTitle(["tf", "mid", "leaf"], tf, titled("Leaf"))).toBe("Leaf");
    expect(await resolveTitle(["tf", "mid", "notitle"], tf, {})).toBe("Mid | TF");

    // `/tg/child`: `title.absolute` skips the template.
    expect(
      await resolveTitle(["tg", "child"], [[1, template("TG", "TG")]], titled({ absolute: "A" })),
    ).toBe("A");

    // `/th`: a template-only layout without a default.
    const th = template("TH");
    expect(await resolveTitle(["th"], [[1, th]], {})).toBeUndefined();
    expect(await resolveTitle(["th", "child"], [[1, th]], titled("Child"))).toBe("Child | TH");

    // `/ti/nested` and `/tj/extra`: a nested layout's template overrides its
    // parent's below it, but not beside its own page.
    const nested: [number, Record<string, unknown>][] = [
      [1, template("TI", "TI")],
      [2, template("NESTED", "Nested")],
    ];
    expect(await resolveTitle(["ti", "nested"], nested, {})).toBe("Nested | TI");
    expect(await resolveTitle(["ti", "nested"], nested, titled("Extra"))).toBe("Extra | TI");
    expect(await resolveTitle(["ti", "nested", "child"], nested, titled("C"))).toBe("C | NESTED");
    expect(await resolveTitle(["ti", "nested", "child", "deep"], nested, {})).toBe("Nested | TI");

    // `/tk`: the last slot's layout template beside its page.
    expect(
      await resolveTitle(["tk"], [[1, template("TK", "TK")]], {}, [
        {
          layoutModules: [template("YL", "YL")],
          layoutsBesidePage: [true],
          pageModule: titled("Y"),
        },
      ]),
    ).toBe("Y | TK");
    // `/tl`: an earlier slot's plain-string page clears its layout's template.
    expect(
      await resolveTitle(["tl"], [[1, template("TL", "TL")]], {}, [
        { layoutModules: [template("XL", "XL")], pageModule: titled("X") },
        { pageModule: titled("Y") },
      ]),
    ).toBe("Y");
  });

  it("treats only an intercepting layout in its page's own directory as beside it", async () => {
    // Next.js 16.2.7 (Turbopack) soft-navigates `/k` to `k/(.)photo/[id]`,
    // titled "Photo", under a root `%s | Root` template: "Photo | Root" when
    // `(.)photo/[id]/layout` is titled "Plain", but "Photo" when
    // `(.)photo/layout` is titled "Mid". The same holds for `/` to `(.)rp/[id]`.
    const root = { metadata: { title: { default: "Root", template: "%s | Root" } } };
    const photo = { metadata: { title: "Photo" } };
    const leaf = { layout: { metadata: { title: "Plain" } }, segments: ["(.)photo", "[id]"] };
    const middle = { layout: { metadata: { title: "Mid" } }, segments: ["(.)photo"] };
    const branchSegments = ["(.)photo", "[id]"];
    const resolveTitle = async (
      routeSegments: string[],
      parallelRoute: AppPageHeadParallelRoute<Record<string, unknown>>,
    ) =>
      (
        await resolveAppPageHead<Record<string, unknown>>({
          layoutModules: [root],
          layoutTreePositions: [0],
          metadataRoutes: [],
          pageModule: null,
          parallelRoutes: [parallelRoute],
          params: {},
          routePath: `/${routeSegments.join("/")}`,
          routeSegments,
        })
      ).metadata?.title;

    // A sibling intercept, which replaces `children`.
    for (const [routeSegments, { layout, segments }, title] of [
      [["k"], leaf, "Photo | Root"],
      [["k"], middle, "Photo"],
      [[], leaf, "Photo | Root"],
      [[], middle, "Photo"],
    ] as const) {
      const layoutsBesidePage = resolveInterceptLayoutsBesidePage([segments], branchSegments);
      expect(
        await resolveTitle([...routeSegments], {
          layoutModules: [layout],
          layoutsBesidePage,
          pageModule: photo,
          routeSegments: [...routeSegments],
        }),
      ).toBe(title);
    }

    // A slot intercept that heads the route.
    for (const [{ layout, segments }, title] of [
      [leaf, "Photo | Root"],
      [middle, "Photo"],
    ] as const) {
      const [input] = resolveActiveParallelRouteHeadInputs({
        interceptBranchSegments: branchSegments,
        interceptLayoutSegments: [segments],
        interceptLayouts: [layout],
        interceptPage: photo,
        interceptSlotKey: "modal",
        interceptSourcePageSegments: ["g", "@modal", ...branchSegments],
        layoutTreePositions: [0],
        params: {},
        routeSegments: ["g"],
        slots: { modal: { layoutIndex: 0 } },
      });
      expect(await resolveTitle(["g"], input.head)).toBe(title);
    }
  });

  it("counts a slot page's route groups as segments between it and the slot's layouts", async () => {
    // Next.js 16.2.7 (Turbopack) titles `/s` "Grouped Page | Slot" for
    // `@slot/layout` with a template and `@slot/(group)/page`, and `/u`
    // "Deep Page | A" for `@slot/(a)/layout` and `@slot/(a)/(b)/page`: each
    // route group is a loader-tree segment, though `routeSegments` is `[]`.
    const root = { metadata: { title: { default: "Root", template: "%s | Root" } } };
    const slotLayout = { metadata: { title: { default: "Slot", template: "%s | Slot" } } };
    const groupLayout = { metadata: { title: { default: "A", template: "%s | A" } } };
    const resolveTitle = async (slot: {
      configLayouts?: Record<string, unknown>[];
      configLayoutTreePositions?: number[];
      page: Record<string, unknown>;
      pageTreePosition: number;
    }) => {
      const parallelRoutes = resolveActiveParallelRouteHeadInputs({
        layoutTreePositions: [0, 1],
        params: {},
        routeSegments: ["s"],
        slots: { slot: { ...slot, layout: slotLayout, layoutIndex: 1, routeSegments: [] } },
      }).map((input) => input.head);
      return (
        await resolveAppPageHead<Record<string, unknown>>({
          layoutModules: [root, {}],
          layoutTreePositions: [0, 1],
          metadataRoutes: [],
          pageModule: {},
          parallelRoutes,
          params: {},
          routePath: "/s",
          routeSegments: ["s"],
        })
      ).metadata?.title;
    };

    expect(
      await resolveTitle({ page: { metadata: { title: "Grouped Page" } }, pageTreePosition: 1 }),
    ).toBe("Grouped Page | Slot");
    expect(
      await resolveTitle({
        configLayouts: [groupLayout],
        configLayoutTreePositions: [1],
        page: { metadata: { title: "Deep Page" } },
        pageTreePosition: 2,
      }),
    ).toBe("Deep Page | A");
    // `/t`: without the group, the slot's layout is beside its page.
    expect(
      await resolveTitle({ page: { metadata: { title: "Direct Page" } }, pageTreePosition: 0 }),
    ).toBe("Direct Page | Root");
  });

  it("hands a page the template of the title before it, even one it doesn't apply", async () => {
    // Next.js's `parent` is its ResolvedMetadata, whose title keeps the last
    // title's own template, even one the page beside it doesn't get.
    const seenTitles: unknown[] = [];
    const page = {
      async generateMetadata(_props: unknown, parent: Promise<Record<string, unknown>>) {
        seenTitles.push((await parent).title);
        return { title: "Page" };
      },
    };
    const resolveTitle = async (routeSegments: string[], layouts: Record<string, unknown>[]) =>
      (
        await resolveAppPageHead<Record<string, unknown>>({
          layoutModules: layouts,
          layoutTreePositions: layouts.map((_, index) => index),
          metadataRoutes: [],
          pageModule: page,
          params: {},
          routePath: `/${routeSegments.join("/")}`,
          routeSegments,
        })
      ).metadata?.title;
    const site = { metadata: { title: { default: "Site", template: "%s | Site" } } };

    // A plain-string layout beside the page clears the template it hands on,
    // but the page still gets the one from before that layout.
    expect(await resolveTitle(["mid"], [site, { metadata: { title: "Mid" } }])).toBe("Page | Site");
    // Above the page, it clears the template for the page too.
    expect(await resolveTitle(["mid", "leaf"], [site, { metadata: { title: "Mid" } }])).toBe(
      "Page",
    );
    // A template beside the page reaches it in `parent` without wrapping it.
    expect(await resolveTitle([], [site])).toBe("Page");
    expect(seenTitles).toEqual([
      { absolute: "Mid | Site", template: null },
      { absolute: "Mid | Site", template: null },
      { absolute: "Site", template: "%s | Site" },
    ]);
  });

  it("resolves openGraph and twitter titles with their own templates, as Next.js does", async () => {
    // Next.js's accumulateMetadata stashes `titleTemplates.openGraph` and
    // `.twitter` under the same `i < metadataItems.length - 2` rule as
    // `title`'s. Each case is titled as Next.js 16.2.7 titles it (Turbopack
    // and webpack, `next dev`).
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/metadata/resolve-metadata.ts (accumulateMetadata)
    const seenTitles: unknown[] = [];
    const social = {
      metadata: {
        openGraph: { title: { template: "%s | OG", default: "OG Default" } },
        twitter: { title: { template: "%s | TW", default: "TW Default" } },
      },
    };
    const titled = (title: string) => ({
      async generateMetadata(_props: unknown, parent: Promise<Record<string, unknown>>) {
        const resolved = await parent;
        seenTitles.push([resolved.openGraph, resolved.twitter]);
        return { openGraph: { title }, twitter: { title } };
      },
    });
    const resolveSocialTitles = async (
      routeSegments: string[],
      layouts: [number, Record<string, unknown>][],
      pageModule: Record<string, unknown>,
    ) => {
      const { metadata } = await resolveAppPageHead<Record<string, unknown>>({
        layoutModules: layouts.map(([, module]) => module),
        layoutTreePositions: layouts.map(([position]) => position),
        metadataRoutes: [],
        pageModule,
        params: {},
        routePath: `/${routeSegments.join("/")}`,
        routeSegments,
      });
      return [metadata?.openGraph?.title, metadata?.twitter?.title];
    };

    // `/social`: the layout's templates skip the page beside it.
    expect(await resolveSocialTitles(["social"], [[1, social]], titled("Beside"))).toEqual([
      "Beside",
      "Beside",
    ]);
    // `/social/child`: they wrap a deeper page's titles, and `parent` holds
    // each title as `{ absolute, template }`, and twitter its resolved card.
    expect(await resolveSocialTitles(["social", "child"], [[1, social]], titled("Child"))).toEqual([
      "Child | OG",
      "Child | TW",
    ]);
    expect(seenTitles.at(-1)).toEqual([
      { title: { absolute: "OG Default", template: "%s | OG" }, url: null },
      { card: "summary", title: { absolute: "TW Default", template: "%s | TW" } },
    ]);
    // `/social/inherit`: a page without them shows the layout's defaults.
    expect(await resolveSocialTitles(["social", "inherit"], [[1, social]], {})).toEqual([
      "OG Default",
      "TW Default",
    ]);
    // `/social/extra`: a template beside the page gives way to the one above it.
    const extra = {
      metadata: { openGraph: { title: { template: "%s | Extra OG", default: "Extra" } } },
    };
    expect(
      await resolveSocialTitles(
        ["social", "extra"],
        [
          [1, social],
          [2, extra],
        ],
        { metadata: { openGraph: { title: "Extra" } } },
      ),
    ).toEqual(["Extra | OG", "TW Default"]);
    // `/social/plain/leaf`: a plain-string title, or a value without a title,
    // clears the template.
    const plain = {
      metadata: { openGraph: { title: "Plain OG" }, twitter: { description: "Plain TW" } },
    };
    expect(
      await resolveSocialTitles(
        ["social", "plain", "leaf"],
        [
          [1, social],
          [2, plain],
        ],
        titled("Leaf"),
      ),
    ).toEqual(["Leaf", "Leaf"]);
    // `/social/og-only`: a missing twitter title comes from openGraph's.
    expect(
      await resolveSocialTitles(["social", "og-only"], [[1, social]], {
        metadata: { openGraph: { title: "OG Only" }, twitter: { card: "summary" } },
      }),
    ).toEqual(["OG Only | OG", "OG Only | OG"]);
    // `/social/cleared`: a layout beside the page that clears them still
    // hands the page the templates from before it.
    expect(
      await resolveSocialTitles(
        ["social", "cleared"],
        [
          [1, social],
          [2, { metadata: { openGraph: null, twitter: undefined } }],
        ],
        titled("Page"),
      ),
    ).toEqual(["Page | OG", "Page | TW"]);
    // Next.js resolves a present `undefined` to `null` too.
    expect(seenTitles.at(-1)).toStrictEqual([null, null]);
  });

  it("hands each resolver the title resolved before it as { absolute, template }", async () => {
    // Next.js passes each resolver its ResolvedMetadata, whose title keeps the
    // template the next title gets beside the resolved string.
    const seenTitles: Record<string, unknown> = {};
    const reader = (source: string, metadata: Record<string, unknown> = {}) => ({
      async generateMetadata(_props: unknown, parent: Promise<Record<string, unknown>>) {
        seenTitles[source] = (await parent).title;
        return metadata;
      },
    });
    const result = await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [
        { metadata: { title: { default: "Root", template: "%s | Root" } } },
        reader("nested layout"),
      ],
      layoutTreePositions: [0, 1],
      metadataRoutes: [],
      pageModule: reader("page"),
      parallelRoutes: [
        { pageModule: { metadata: { title: { default: "Alpha", template: "%s | Alpha" } } } },
        { pageModule: reader("second slot") },
      ],
      params: {},
      routePath: "/feed",
      routeSegments: ["feed"],
    });

    expect(seenTitles).toEqual({
      "nested layout": { absolute: "Root", template: "%s | Root" },
      page: { absolute: "Root", template: "%s | Root" },
      "second slot": { absolute: "Alpha | Root", template: "%s | Alpha" },
    });
    expect(result.metadata?.title).toBe("Alpha | Root");
  });

  it("hands each slot the metadata resolved before it in the loader tree", async () => {
    // Next.js calls every generateMetadata() with the metadata merged from
    // everything before it: the layouts, the page, then each earlier slot.
    const seenParents: Record<string, unknown>[] = [];
    const result = await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [{ metadata: { description: "Root" } }],
      layoutTreePositions: [0],
      metadataRoutes: [],
      pageModule: { metadata: { applicationName: "Feed" } },
      parallelRoutes: [
        { pageModule: { metadata: { creator: "Alpha", title: "Alpha" } } },
        {
          pageModule: {
            async generateMetadata(_props: unknown, parent: Promise<Record<string, unknown>>) {
              seenParents.push(await parent);
              return { publisher: "Beta" };
            },
          },
        },
      ],
      params: {},
      routePath: "/",
      routeSegments: [],
    });

    expect(seenParents).toEqual([
      expect.objectContaining({
        applicationName: "Feed",
        creator: "Alpha",
        description: "Root",
        title: { absolute: "Alpha", template: null },
      }),
    ]);
    expect(result.metadata).toMatchObject({ publisher: "Beta" });
  });

  it("calls a cached slot resolver that reads its parent once that parent settles", async () => {
    // Next.js starts every generateMetadata() up front except a "use cache"
    // one that reads `parent`: encoding its arguments waits for the parent,
    // which another cached resolver may still be computing, so it runs once
    // that parent settles (resolve-metadata.ts getResult).
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/metadata/resolve-metadata.ts
    const calls: string[] = [];
    let releaseLayout: (() => void) | undefined;
    const layoutGate = new Promise<void>((resolve) => {
      releaseLayout = resolve;
    });
    const cached = <T extends object>(fn: T) =>
      Object.assign(fn, {
        [Symbol.for("vinext.useCacheFunction")]: true,
        [Symbol.for("vinext.useCacheAcceptsSecondArgument")]: true,
      });
    const seenPageParents: Record<string, unknown>[] = [];
    const slotLayout = {
      generateMetadata: cached(async (_props: unknown, parent: Promise<unknown>) => {
        calls.push("layout");
        await parent;
        await layoutGate;
        return { creator: "Slot layout" };
      }),
    };
    const slotPage = {
      generateMetadata: cached(
        async (_props: unknown, parent: Promise<Record<string, unknown>>) => {
          calls.push("page");
          seenPageParents.push(await parent);
          return { title: "Slot page" };
        },
      ),
    };

    const prepared = prepareAppPageHead<Record<string, unknown>>({
      layoutModules: [{ metadata: { description: "Root" } }],
      layoutTreePositions: [0],
      metadataRoutes: [],
      pageModule: { metadata: { applicationName: "Feed" } },
      parallelRoutes: [{ layoutModules: [slotLayout], layoutParams: [{}], pageModule: slotPage }],
      params: {},
      routePath: "/",
      routeSegments: [],
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toEqual(["layout"]);

    releaseLayout?.();
    await expect(prepared.metadata).resolves.toMatchObject({
      creator: "Slot layout",
      title: "Slot page",
    });
    expect(calls).toEqual(["layout", "page"]);
    expect(seenPageParents).toEqual([
      expect.objectContaining({ applicationName: "Feed", creator: "Slot layout" }),
    ]);
  });

  it("calls a cached slot generateViewport() that reads its parent once that parent settles", async () => {
    // Next.js's getResult defers a "use cache" generateViewport() that reads
    // `parent` as it does generateMetadata(): its cache key waits for that
    // parent, which another cached resolver may still be computing.
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/metadata/resolve-metadata.ts (getResult)
    const calls: string[] = [];
    let releaseLayout: (() => void) | undefined;
    const layoutGate = new Promise<void>((resolve) => {
      releaseLayout = resolve;
    });
    const cached = <T extends object>(fn: T) =>
      Object.assign(fn, {
        [Symbol.for("vinext.useCacheFunction")]: true,
        [Symbol.for("vinext.useCacheAcceptsSecondArgument")]: true,
      });
    const seenPageParents: Record<string, unknown>[] = [];
    const slotLayout = {
      generateViewport: cached(async (_props: unknown, parent: Promise<unknown>) => {
        calls.push("layout");
        await parent;
        await layoutGate;
        return { themeColor: "#111111" };
      }),
    };
    const interceptPage = {
      generateViewport: cached(
        async (_props: unknown, parent: Promise<Record<string, unknown>>) => {
          calls.push("page");
          seenPageParents.push(await parent);
          return { colorScheme: "dark" as const };
        },
      ),
    };
    const slotLayoutBranch = { layoutModules: [slotLayout], layoutParams: [{}] };

    const prepared = prepareAppPageHead<Record<string, unknown>>({
      hiddenParallelRoutes: [
        {
          parallelRouteIndex: 0,
          route: { ...slotLayoutBranch, pageModule: interceptPage },
          sharedLayoutCount: 1,
        },
      ],
      layoutModules: [{ viewport: { width: 400 } }],
      layoutTreePositions: [0],
      metadataRoutes: [],
      pageModule: { metadata: { title: "Feed page" } },
      parallelRoutes: [{ ...slotLayoutBranch, pageModule: {} }],
      params: {},
      routePath: "/",
      routeSegments: [],
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toEqual(["layout"]);

    releaseLayout?.();
    await expect(prepared.routeErrors).resolves.toBeNull();
    expect(calls).toEqual(["layout", "page"]);
    expect(seenPageParents).toEqual([
      expect.objectContaining({ themeColor: [{ color: "#111111" }], width: 400 }),
    ]);
  });

  it("omits the parent for a cached generateViewport() that does not declare it", async () => {
    const receivedArgCounts: number[] = [];
    const generateViewport = async function () {
      receivedArgCounts.push(arguments.length);
      return { themeColor: "#222222" };
    };
    Object.assign(generateViewport, {
      [Symbol.for("vinext.useCacheFunction")]: true,
      [Symbol.for("vinext.useCacheAcceptsSecondArgument")]: false,
    });

    await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [],
      metadataRoutes: [],
      pageModule: { generateViewport },
      params: {},
      routePath: "/",
      routeSegments: [],
    });
    expect(receivedArgCounts).toEqual([1]);
  });

  it("fails with an earlier segment's delayed signal over a later one's immediate one", async () => {
    // Next.js starts every generateMetadata() and generateViewport() up front,
    // but accumulateMetadata and accumulateViewport await their results in
    // loader-tree order, so the earlier segment's signal wins.
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/metadata/resolve-metadata.ts
    const notFoundError = Object.assign(new Error("NEXT_NOT_FOUND"), {
      digest: "NEXT_HTTP_ERROR_FALLBACK;404",
    });
    const redirectError = Object.assign(new Error("NEXT_REDIRECT"), {
      digest: "NEXT_REDIRECT;replace;/elsewhere;307;",
    });
    const delayedNotFound = async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      throw notFoundError;
    };
    const immediateRedirect = () => {
      throw redirectError;
    };
    // Either a slot's layout or a hidden intercept after that slot is
    // delayed, and a later slot's page throws at once.
    const prepare = (key: "generateMetadata" | "generateViewport", hidden: boolean) =>
      prepareAppPageHead<Record<string, unknown>>({
        hiddenParallelRoutes: hidden
          ? [
              {
                parallelRouteIndex: 0,
                route: { pageModule: { [key]: delayedNotFound } },
                sharedLayoutCount: 0,
              },
            ]
          : null,
        layoutModules: [],
        metadataRoutes: [],
        pageModule: { metadata: { title: "Feed page" } },
        parallelRoutes: [
          hidden
            ? { pageModule: { metadata: { description: "Feed slot" } } }
            : { layoutModules: [{ [key]: delayedNotFound }], layoutParams: [{}], pageModule: {} },
          { pageModule: { [key]: immediateRedirect } },
        ],
        params: {},
        routePath: "/",
        routeSegments: [],
      });

    for (const key of ["generateMetadata", "generateViewport"] as const) {
      const fromSlot = prepare(key, false);
      await expect(fromSlot.routeErrors).rejects.toBe(notFoundError);
      await expect(key === "generateMetadata" ? fromSlot.metadata : fromSlot.viewport).rejects.toBe(
        notFoundError,
      );
      // A hidden intercept's own error throws in its slot, and the later
      // slot's is the route's.
      const fromHidden = prepare(key, true);
      await expect(fromHidden.hiddenErrors).rejects.toBe(notFoundError);
      await expect(fromHidden.routeErrors).rejects.toBe(redirectError);
    }
  });

  it("starts a hidden slot intercept in its slot's place in the loader tree", async () => {
    // Next.js's prerenderMetadata and prerenderViewport call every resolver in
    // loader-tree order, where the intercept takes its slot's place: after the
    // slot's shared layout, before the next slot.
    for (const key of ["generateMetadata", "generateViewport"] as const) {
      const started: string[] = [];
      const segment = (name: string) => ({
        [key]() {
          started.push(name);
          return {};
        },
      });
      const prepared = prepareAppPageHead<Record<string, unknown>>({
        hiddenParallelRoutes: [
          {
            parallelRouteIndex: 0,
            route: {
              layoutModules: [segment("modal layout"), segment("intercept layout")],
              layoutParams: [{}, {}],
              pageModule: segment("intercept page"),
            },
            sharedLayoutCount: 1,
          },
        ],
        layoutModules: [segment("root layout")],
        layoutTreePositions: [0],
        metadataRoutes: [],
        pageModule: segment("page"),
        parallelRoutes: [
          {
            layoutModules: [segment("modal layout")],
            layoutParams: [{}],
            pageModule: segment("modal page"),
          },
          { pageModule: segment("later slot page") },
        ],
        params: {},
        routePath: "/",
        routeSegments: [],
      });
      await prepared.routeErrors;
      expect(started, key).toEqual([
        "root layout",
        "page",
        "modal layout",
        "intercept layout",
        "intercept page",
        "modal page",
        "later slot page",
      ]);
    }
  });

  it("reads each shown value once, when the walk merges it", async () => {
    // Next.js's accumulateMetadata merges each item once, so a getter that
    // only works on its first read still resolves.
    let reads = 0;
    const onceOnly = () => ({
      get description(): string {
        reads++;
        if (reads > 1) throw new Error("read twice");
        return "Once";
      },
    });
    const result = await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [],
      metadataRoutes: [],
      pageModule: { metadata: { title: "Feed page" } },
      parallelRoutes: [{ pageModule: { generateMetadata: onceOnly } }],
      params: {},
      routePath: "/",
      routeSegments: [],
    });

    expect(result.metadata).toMatchObject({ description: "Once", title: "Feed page" });
    expect(reads).toBe(1);
  });

  it("fails with an earlier item's merge error over a later hidden intercept's signal", async () => {
    // Next.js's accumulateMetadata and accumulateViewport merge each value as
    // they reach it, so a value that throws while merging, here a getter that
    // calls notFound(), fails at its own place in the loader tree: before a
    // later intercept's redirect(), and without waiting for one that hangs.
    const notFoundError = Object.assign(new Error("NEXT_NOT_FOUND"), {
      digest: "NEXT_HTTP_ERROR_FALLBACK;404",
    });
    const redirectError = Object.assign(new Error("NEXT_REDIRECT"), {
      digest: "NEXT_REDIRECT;replace;/elsewhere;307;",
    });
    const throwingValue = {
      generateMetadata: () => ({
        get description(): string {
          throw notFoundError;
        },
      }),
      generateViewport: () => ({
        themeColor: {
          get color(): string {
            throw notFoundError;
          },
        },
      }),
    };
    for (const key of ["generateMetadata", "generateViewport"] as const) {
      for (const hiddenResult of ["redirect", "pending"] as const) {
        const prepared = prepareAppPageHead<Record<string, unknown>>({
          hiddenParallelRoutes: [
            {
              parallelRouteIndex: 1,
              route: {
                pageModule: {
                  [key]:
                    hiddenResult === "redirect"
                      ? () => {
                          throw redirectError;
                        }
                      : () => new Promise(() => {}),
                },
              },
              sharedLayoutCount: 0,
            },
          ],
          layoutModules: [],
          metadataRoutes: [],
          pageModule: { metadata: { title: "Feed page" } },
          parallelRoutes: [
            { pageModule: { [key]: throwingValue[key] } },
            { pageModule: { metadata: { description: "Modal slot" } } },
          ],
          params: {},
          routePath: "/",
          routeSegments: [],
        });
        await expect(prepared.routeErrors, `${key} ${hiddenResult}`).rejects.toBe(notFoundError);
        await expect(
          key === "generateMetadata" ? prepared.metadata : prepared.viewport,
          `${key} ${hiddenResult}`,
        ).rejects.toBe(notFoundError);
      }
    }
  });

  it("resolves a slot intercept's head once, after everything before it in the loader tree", async () => {
    // Next.js renders one loader tree, so the modal slot's layout runs once
    // and the intercepting page's parent holds the layouts, the source page,
    // every earlier slot, and the slot's layout.
    const slotLayout = {
      generateMetadata: vi.fn(async () => ({ creator: "Modal layout" })),
      generateViewport: vi.fn(() => ({ themeColor: "#000000" })),
    };
    const seenInterceptParents: Record<string, unknown>[] = [];
    const interceptPage = {
      async generateMetadata(_props: unknown, parent: Promise<Record<string, unknown>>) {
        seenInterceptParents.push(await parent);
        return { title: "Intercept" };
      },
      generateViewport: vi.fn(() => ({ colorScheme: "dark" as const })),
    };
    const slotLayoutBranch = { layoutModules: [slotLayout], layoutParams: [{}] };

    const prepared = prepareAppPageHead<Record<string, unknown>>({
      hiddenParallelRoutes: [
        {
          parallelRouteIndex: 1,
          route: { ...slotLayoutBranch, pageModule: interceptPage },
          sharedLayoutCount: 1,
        },
      ],
      layoutModules: [{ metadata: { description: "Root" } }],
      layoutTreePositions: [0],
      metadataRoutes: [],
      pageModule: { metadata: { applicationName: "Feed", title: "Feed page" } },
      parallelRoutes: [{ pageModule: { metadata: { keywords: ["alpha"] } } }, slotLayoutBranch],
      params: {},
      routePath: "/",
      routeSegments: [],
    });

    await expect(prepared.metadata).resolves.toMatchObject({ title: "Feed page" });
    await prepared.viewport;
    await prepared.hiddenErrors;
    expect(slotLayout.generateMetadata).toHaveBeenCalledTimes(1);
    expect(slotLayout.generateViewport).toHaveBeenCalledTimes(1);
    expect(interceptPage.generateViewport).toHaveBeenCalledTimes(1);
    expect(seenInterceptParents).toEqual([
      expect.objectContaining({
        applicationName: "Feed",
        creator: "Modal layout",
        description: "Root",
        keywords: ["alpha"],
      }),
    ]);
  });

  it("leaves a shown slot's own errors to its outlet, and an earlier one to the route's", async () => {
    // Next.js throws a heading slot intercept's metadata errors in its page's
    // segment. One its parent rejected with first, such as a layout's, still
    // reaches the route, as later branches inherit it too.
    const interceptError = new Error("intercept");
    const layoutError = new Error("layout");
    const prepare = (layoutThrows: boolean) =>
      prepareAppPageHead<Record<string, unknown>>({
        layoutModules: [
          layoutThrows
            ? {
                generateMetadata() {
                  throw layoutError;
                },
              }
            : { metadata: { title: "Layout" } },
        ],
        layoutTreePositions: [0],
        metadataRoutes: [],
        outletParallelRouteIndex: 0,
        parallelRoutes: [
          {
            pageModule: {
              generateMetadata() {
                throw interceptError;
              },
            },
          },
          { pageModule: { metadata: { keywords: ["later"] } } },
        ],
        params: {},
        routePath: "/",
        routeSegments: [],
      });

    const own = prepare(false);
    await expect(own.metadata).rejects.toBe(interceptError);
    await expect(own.hiddenErrors).rejects.toBe(interceptError);
    await expect(own.routeErrors).resolves.toBeNull();

    const inherited = prepare(true);
    await expect(inherited.routeErrors).rejects.toBe(layoutError);
    await expect(inherited.hiddenErrors).resolves.toBeNull();
  });

  it("fails the route on its viewport error while a shown slot's own metadata is still pending", async () => {
    // A viewport error is checked against the outlet's viewport only, so it
    // never waits on the outlet's generateMetadata().
    const viewportError = new Error("viewport");
    const prepared = prepareAppPageHead<Record<string, unknown>>({
      layoutModules: [],
      metadataRoutes: [],
      outletParallelRouteIndex: 0,
      pageModule: {
        generateViewport() {
          throw viewportError;
        },
      },
      parallelRoutes: [{ pageModule: { generateMetadata: () => new Promise(() => {}) } }],
      params: {},
      routePath: "/",
      routeSegments: [],
    });

    const timedOut = Symbol("timed out");
    const outcome = await Promise.race([
      prepared.routeErrors.then(
        () => null,
        (error: unknown) => error,
      ),
      new Promise((resolve) => setTimeout(resolve, 200, timedOut)),
    ]);
    expect(outcome).toBe(viewportError);
  });

  it("leaves a source page's error to the route, not a hidden slot intercept that inherits it", async () => {
    // Next.js accumulates metadata in loader-tree order, so the source page's
    // error comes first: it throws once, on the route, never also in the modal.
    for (const kind of ["generateMetadata", "generateViewport"] as const) {
      const pageError = new Error(`source page ${kind}`);
      const prepared = prepareAppPageHead<Record<string, unknown>>({
        hiddenParallelRoutes: [
          {
            parallelRouteIndex: 0,
            route: {
              pageModule: {
                async [kind](_props: unknown, parent: Promise<unknown>) {
                  await parent;
                  return {};
                },
              },
            },
            sharedLayoutCount: 0,
          },
        ],
        layoutModules: [],
        metadataRoutes: [],
        pageModule: {
          [kind]() {
            throw pageError;
          },
        },
        parallelRoutes: [{ pageModule: { metadata: { description: "Feed slot" } } }],
        params: {},
        routePath: "/",
        routeSegments: [],
      });

      await expect(prepared.routeErrors, kind).rejects.toBe(pageError);
      await expect(prepared.hiddenErrors, kind).resolves.toBeNull();
    }
  });

  it("fails the route on a later slot's error while a shown slot's own metadata is still pending", async () => {
    // The route checks each resolver's error as it rejects, so an outlet slot
    // whose generateMetadata() never settles can't hold a later slot's error.
    const laterError = new Error("later slot");
    const prepared = prepareAppPageHead<Record<string, unknown>>({
      layoutModules: [],
      metadataRoutes: [],
      outletParallelRouteIndex: 0,
      parallelRoutes: [
        { pageModule: { generateMetadata: () => new Promise(() => {}) } },
        {
          pageModule: {
            generateMetadata() {
              throw laterError;
            },
          },
        },
      ],
      params: {},
      routePath: "/",
      routeSegments: [],
    });

    const timedOut = Symbol("timed out");
    const outcome = await Promise.race([
      prepared.routeErrors.then(
        () => null,
        (error: unknown) => error,
      ),
      new Promise((resolve) => setTimeout(resolve, 200, timedOut)),
    ]);
    expect(outcome).toBe(laterError);
  });

  it("never holds the route's errors behind the outlet slot", async () => {
    // The route's errors never wait on the outlet slot, whose resolvers may
    // never settle. A later route item's resolver error counts in loader-tree
    // order until it reads `parent`. What only the outlet slot settling makes
    // known, a failed merge or an error after reading `parent`, counts after
    // every error in place, so an in-place error beats an earlier deferred one.
    const pending = Symbol("pending");
    const outletError = new Error("outlet slot");
    const laterError = new Error("later slot");
    const kinds = [
      {
        key: "generateMetadata",
        middle: { description: "middle" },
        value: { description: "value" },
      },
      {
        key: "generateViewport",
        failsToMerge: { themeColor: [null] },
        middle: { themeColor: "red" },
        value: { colorScheme: "dark" },
      },
    ] as const;
    const cases = kinds.flatMap((kind) => {
      const outlets = {
        pending: () => new Promise(() => {}),
        rejected() {
          throw outletError;
        },
        resolved: () => kind.value,
      };
      const middles: Record<string, Record<string, unknown>> = {
        absent: {},
        null: { [kind.key]: () => null },
        value: { [kind.key]: () => kind.middle },
        "reads parent": {
          async [kind.key](_props: unknown, parent: Promise<unknown>) {
            await parent;
            return kind.middle;
          },
        },
        ...("failsToMerge" in kind
          ? { "fails to merge": { [kind.key]: () => kind.failsToMerge } }
          : {}),
      };
      const laters = {
        throws() {
          throw laterError;
        },
        resolves: () => kind.value,
        async "reads parent, then throws"(_props: unknown, parent: Promise<unknown>) {
          await parent;
          throw laterError;
        },
      };
      return Object.entries(outlets).flatMap(([outlet, outletResolver]) =>
        Object.entries(middles).flatMap(([middle, middleModule]) =>
          Object.entries(laters).map(([later, laterResolver]) => {
            const prepared = prepareAppPageHead<Record<string, unknown>>({
              layoutModules: [],
              metadataRoutes: [],
              outletParallelRouteIndex: 0,
              parallelRoutes: [
                { pageModule: { [kind.key]: outletResolver } },
                { pageModule: middleModule },
                { pageModule: { [kind.key]: laterResolver } },
              ],
              params: {},
              routePath: "/",
              routeSegments: [],
            });
            const expected =
              later === "throws"
                ? laterError
                : outlet === "pending"
                  ? pending
                  : outlet === "rejected"
                    ? null
                    : middle === "fails to merge"
                      ? TypeError
                      : later === "resolves"
                        ? null
                        : laterError;
            const label = `${kind.key}: ${outlet} outlet, ${middle} middle, later ${later}`;
            return { expected, label, prepared };
          }),
        ),
      );
    });

    const timeout = new Promise((resolve) => setTimeout(resolve, 100, pending));
    const outcomes = await Promise.all(
      cases.map(({ prepared }) =>
        Promise.race([
          prepared.routeErrors.then(
            () => null,
            (error: unknown) => error,
          ),
          timeout,
        ]),
      ),
    );
    for (const [index, { expected, label }] of cases.entries()) {
      if (expected === TypeError) expect(outcomes[index], label).toBeInstanceOf(TypeError);
      else expect(outcomes[index], label).toBe(expected);
    }
  });

  it("settles the route while the outlet slot's generateViewport() is pending after its generateMetadata() failed", async () => {
    // The route's errors never wait on the outlet branch, so its pending
    // counterpart can't keep the route's outlet suspended.
    const outletError = new Error("outlet slot");
    const prepared = prepareAppPageHead<Record<string, unknown>>({
      layoutModules: [],
      metadataRoutes: [],
      outletParallelRouteIndex: 0,
      parallelRoutes: [
        {
          pageModule: {
            generateMetadata() {
              throw outletError;
            },
            generateViewport: () => new Promise(() => {}),
          },
        },
      ],
      params: {},
      routePath: "/",
      routeSegments: [],
    });

    const timedOut = Symbol("timed out");
    const settle = (errors: Promise<null>) =>
      Promise.race([
        errors.then(
          () => "resolved",
          (error: unknown) => error,
        ),
        new Promise((resolve) => setTimeout(resolve, 200, timedOut)),
      ]);
    expect(await settle(prepared.hiddenErrors)).toBe(outletError);
    expect(await settle(prepared.routeErrors)).toBe("resolved");
  });

  it("throws the outlet slot's earlier delayed signal over its later immediate one", async () => {
    // Its own errors, too, are taken in loader-tree order.
    const notFoundError = Object.assign(new Error("NEXT_NOT_FOUND"), {
      digest: "NEXT_HTTP_ERROR_FALLBACK;404",
    });
    const redirectError = Object.assign(new Error("NEXT_REDIRECT"), {
      digest: "NEXT_REDIRECT;replace;/elsewhere;307;",
    });
    for (const key of ["generateMetadata", "generateViewport"] as const) {
      const prepared = prepareAppPageHead<Record<string, unknown>>({
        layoutModules: [],
        metadataRoutes: [],
        outletParallelRouteIndex: 0,
        parallelRoutes: [
          {
            layoutModules: [
              {
                async [key]() {
                  await new Promise((resolve) => setTimeout(resolve, 20));
                  throw notFoundError;
                },
              },
            ],
            layoutParams: [{}],
            pageModule: {
              [key]() {
                throw redirectError;
              },
            },
          },
        ],
        params: {},
        routePath: "/",
        routeSegments: [],
      });
      await expect(prepared.hiddenErrors, key).rejects.toBe(notFoundError);
      await expect(prepared.routeErrors, key).resolves.toBeNull();
    }
  });

  it("fails the route on a later slot's own error even when it is the outlet slot's error", async () => {
    // Only an error a later slot took from the outlet through `parent` stays
    // the outlet's. The slot's own, even the same shared error, is the route's.
    const sharedError = new Error("boom");
    for (const key of ["generateMetadata", "generateViewport"] as const) {
      const prepare = (laterReadsParent: boolean) =>
        prepareAppPageHead<Record<string, unknown>>({
          layoutModules: [],
          metadataRoutes: [],
          outletParallelRouteIndex: 0,
          parallelRoutes: [
            {
              pageModule: {
                [key]() {
                  throw sharedError;
                },
              },
            },
            {
              pageModule: laterReadsParent
                ? {
                    async [key](_props: unknown, parent: Promise<unknown>) {
                      await parent;
                      return {};
                    },
                  }
                : {
                    [key]() {
                      throw sharedError;
                    },
                  },
            },
          ],
          params: {},
          routePath: "/",
          routeSegments: [],
        });

      const own = prepare(false);
      await expect(own.hiddenErrors, key).rejects.toBe(sharedError);
      await expect(own.routeErrors, key).rejects.toBe(sharedError);

      const inherited = prepare(true);
      await expect(inherited.hiddenErrors, key).rejects.toBe(sharedError);
      await expect(inherited.routeErrors, key).resolves.toBeNull();
    }
  });

  it("throws a value that fails to merge as its own item's error, even when a later slot inherits it", async () => {
    // Every generateViewport() can resolve and merging one still throw, as on
    // JavaScript's `themeColor: [null]`. Next.js's accumulateViewport merges
    // each value at its own place in the loader tree, so the failure is that
    // item's: the route's for its page, the outlet slot's for that slot. A
    // later slot that awaits `parent` takes the failure from it, which stays
    // the earlier item's.
    const laterSlot = {
      pageModule: {
        async generateViewport(_props: unknown, parent: Promise<unknown>) {
          await parent;
          return {};
        },
      },
    };
    const prepare = (owner: "page" | "slot", outletParallelRouteIndex: number | null) =>
      prepareAppPageHead<Record<string, unknown>>({
        layoutModules: [],
        metadataRoutes: [],
        outletParallelRouteIndex,
        pageModule:
          owner === "page"
            ? { generateViewport: () => ({ themeColor: [null] }) }
            : { metadata: {} },
        parallelRoutes: [
          owner === "slot"
            ? { pageModule: { generateViewport: () => ({ themeColor: [null] }) } }
            : { pageModule: { metadata: { title: "Slot" } } },
          laterSlot,
        ],
        params: {},
        routePath: "/",
        routeSegments: [],
      });

    for (const [owner, outletParallelRouteIndex, failing] of [
      ["page", null, "routeErrors"],
      ["page", 0, "routeErrors"],
      ["slot", null, "routeErrors"],
      ["slot", 0, "hiddenErrors"],
    ] as const) {
      const label = `${owner} with outlet ${outletParallelRouteIndex}`;
      const prepared = prepare(owner, outletParallelRouteIndex);
      const mergeError: unknown = await prepared.viewport.catch((error: unknown) => error);
      expect(mergeError, label).toBeInstanceOf(TypeError);
      await expect(prepared[failing], label).rejects.toBe(mergeError);
      await expect(
        prepared[failing === "routeErrors" ? "hiddenErrors" : "routeErrors"],
        label,
      ).resolves.toBeNull();
    }
  });

  it("uses parallel route slot page title when no primary page module is present", async () => {
    // Ported from Next.js: test/e2e/app-dir/metadata-streaming-parallel-routes/metadata-streaming-parallel-routes.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/metadata-streaming-parallel-routes/metadata-streaming-parallel-routes.test.ts
    //
    // Reproduces:
    //   "should change metadata when navigating between two pages under a slot
    //   when children is not rendered"
    //
    // The route has no `pageModule` (the layout doesn't render children and there
    // is no children-slot default to fill in). The active title must come from
    // the parallel slot's page metadata.
    const rootLayout = {
      metadata: {
        title: "Root",
      },
    };
    const parallelLayout = {
      metadata: {
        title: "parallel-routes-no-children layout title",
      },
    };
    const slotPage = {
      metadata: {
        title: "first page - @bar",
      },
    };

    const result = await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [rootLayout, parallelLayout],
      layoutTreePositions: [0, 1],
      metadataRoutes: [],
      pageModule: null,
      parallelRoutes: [
        {
          layoutModules: [],
          pageModule: slotPage,
          routeSegments: ["parallel-routes-no-children", "@bar", "first"],
        },
      ],
      params: {},
      routePath: "/parallel-routes-no-children/first",
      routeSegments: ["parallel-routes-no-children", "first"],
    });

    expect(result.metadata?.title).toBe("first page - @bar");
  });

  it("uses parallel layout title when neither primary page nor slot page set a title", async () => {
    // Ported from Next.js: test/e2e/app-dir/metadata-streaming-parallel-routes/metadata-streaming-parallel-routes.test.ts
    //
    // Reproduces:
    //   "should still render metadata if children is not rendered in parallel
    //   routes layout"
    //
    // The route has only a `default.tsx` (no `metadata`) at the children slot and
    // the parallel slots render their default fallbacks (no `metadata`). The
    // active title must come from the parallel layout's metadata.
    const rootLayout = {
      metadata: {
        title: "Root",
      },
    };
    const parallelLayout = {
      metadata: {
        title: "parallel-routes-default layout title",
      },
    };
    const defaultPage = {
      // default.tsx with no metadata
    };
    const slotDefault = {
      // @bar/default.tsx with no metadata
    };

    const result = await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [rootLayout, parallelLayout],
      layoutTreePositions: [0, 1],
      metadataRoutes: [],
      pageModule: defaultPage,
      parallelRoutes: [
        {
          layoutModules: [],
          pageModule: slotDefault,
          routeSegments: ["parallel-routes-default"],
        },
      ],
      params: {},
      routePath: "/parallel-routes-default",
      routeSegments: ["parallel-routes-default"],
    });

    expect(result.metadata?.title).toBe("parallel-routes-default layout title");
  });

  it("bubbles active parallel page metadata errors", async () => {
    await expect(
      resolveAppPageHead<Record<string, unknown>>({
        layoutModules: [],
        layoutTreePositions: [],
        metadataRoutes: [],
        pageModule: null,
        parallelRoutes: [
          {
            pageModule: {
              generateMetadata() {
                throw new Error("slot metadata failed");
              },
            },
            routeSegments: ["dashboard"],
          },
        ],
        params: {},
        routePath: "/dashboard",
        routeSegments: ["dashboard"],
      }),
    ).rejects.toThrow("slot metadata failed");
  });

  // Next.js's resolveMetadataItems resolves every segment's image files before
  // accumulateMetadata calls any generateMetadata, for an error convention's
  // head too (next/dist/lib/metadata/resolve-metadata.js, 16.2.7).
  it("fails an HTTP-access fallback head with a branch file's error before any generateMetadata runs", async () => {
    const generateMetadata = vi.fn(async () => {
      throw new Error("layout generateMetadata failed");
    });
    const metadata = resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
      applyFileBasedMetadata,
      boundaryModule: { metadata: { title: "Not found" } },
      boundaryParams: {},
      errorConvention: "not-found",
      layoutModules: [{ generateMetadata }],
      layoutTreePositions: [0],
      metadataRoutes: [
        {
          type: "opengraph-image",
          isDynamic: true,
          filePath: "/tmp/app/opengraph-image.tsx",
          routePrefix: "",
          routeSegments: [],
          servedUrl: "/opengraph-image",
          contentType: "image/png",
          module: {
            generateImageMetadata: () =>
              new Promise((_, reject) => setTimeout(() => reject(new Error("file failed")), 10)),
          },
        },
      ],
      params: {},
      routePath: "/missing",
      routeSegments: ["missing"],
    });

    await expect(metadata).rejects.toThrow("file failed");
    expect(generateMetadata).not.toHaveBeenCalled();
  });

  // resolveMetadataItems awaits each loader-tree node's resolveStaticMetadata
  // before it descends, so a deeper file never runs after an ancestor's
  // rejects (next/dist/lib/metadata/resolve-metadata.js, 16.2.7).
  it("never runs a nested route group's image file after an ancestor's rejects", async () => {
    const groupImageMetadata = vi.fn(() => [{ id: "group" }]);
    const imageFile = (routeSegments: string[], generateImageMetadata: () => unknown) => ({
      type: "opengraph-image" as const,
      isDynamic: true,
      filePath: `/tmp/app/${routeSegments.map((segment) => `${segment}/`).join("")}opengraph-image.tsx`,
      routePrefix: routeSegments.length > 0 ? `/${routeSegments.join("/")}` : "",
      routeSegments,
      servedUrl: `${routeSegments.length > 0 ? `/${routeSegments.join("/")}` : ""}/opengraph-image`,
      contentType: "image/png",
      module: { generateImageMetadata },
    });
    const prepared = prepareAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      // The first layout is app/(a)/(b)/layout.tsx, so the root's and (a)'s
      // files both merge before it.
      layoutModules: [{ generateMetadata: async () => ({ title: "layout" }) }],
      layoutTreePositions: [2],
      metadataRoutes: [
        imageFile(
          [],
          () => new Promise((_, reject) => setTimeout(() => reject(new Error("root failed")), 10)),
        ),
        imageFile(["(a)"], groupImageMetadata),
      ],
      pageModule: { metadata: { title: "page" } },
      params: {},
      routePath: "/page",
      routeSegments: ["(a)", "(b)", "page"],
    });

    await expect(prepared.metadata).rejects.toThrow("root failed");
    expect(groupImageMetadata).not.toHaveBeenCalled();
  });

  // resolveMetadataItemsImpl awaits collectMetadata for every parallelRoutes
  // key, depth first, before accumulateMetadata calls any generateMetadata,
  // and next-app-loader gives an active slot's nodes their folders' files
  // (resolve-metadata.ts, next-app-loader/index.ts, canary 988c816).
  describe("an active parallel slot's image files", () => {
    const imageFile = (routeSegments: string[], generateImageMetadata: () => unknown) => ({
      type: "opengraph-image" as const,
      isDynamic: true,
      filePath: `/tmp/app/${routeSegments.map((segment) => `${segment}/`).join("")}opengraph-image.tsx`,
      routePrefix: `/${routeSegments.join("/")}`,
      routeSegments,
      servedUrl: `/${routeSegments.join("/")}/opengraph-image`,
      contentType: "image/png",
      module: { generateImageMetadata },
    });
    const rejectAfter = (ms: number, message: string) => () =>
      new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms));
    // The root layout's @modal slot as the route manifest gives it:
    // `pageDirectorySegments` are its page's folders on disk, which a root page's
    // `routeSegments` leave route groups out of.
    const modalSlotInputs = (
      routeSegments: string[],
      pageSegments: string[],
      slotRouteSegments: string[] = pageSegments,
    ) =>
      resolveActiveParallelRouteHeadInputs<Record<string, unknown>>({
        layoutTreePositions: [0],
        params: {},
        routeSegments,
        slots: {
          "modal@@modal": {
            layoutIndex: 0,
            name: "modal",
            page: { metadata: { title: "modal" } },
            pageDirectorySegments: pageSegments,
            pageTreePosition: pageSegments.length,
            routeSegments: slotRouteSegments,
          },
        },
      });
    const prepare = (
      metadataRoutes: ReturnType<typeof imageFile>[],
      generateMetadata: () => Promise<unknown>,
      // app/@modal/dashboard/page.tsx renders in the root layout's slot.
      slotPageSegments: string[] = ["dashboard"],
      slotRouteSegments: string[] = slotPageSegments,
      routeSegments: string[] = ["dashboard"],
    ) =>
      prepareAppPageHead<Record<string, unknown>>({
        applyFileBasedMetadata,
        layoutModules: [{ metadata: { title: "root" } }],
        layoutTreePositions: [0],
        metadataRoutes,
        pageModule: { generateMetadata },
        parallelRoutes: modalSlotInputs(routeSegments, slotPageSegments, slotRouteSegments).map(
          (input) => input.head,
        ),
        params: {},
        routePath: `/${routeSegments.join("/")}`,
        routeSegments,
      });

    it("fails the head with a slot file's error before any generateMetadata runs", async () => {
      const generateMetadata = vi.fn(async () => {
        throw new Error("page generateMetadata failed");
      });
      // app/@sidebar isn't rendered here, so its files never run.
      const inactiveSlotImageMetadata = vi.fn(() => [{ id: "sidebar" }]);
      const prepared = prepare(
        [
          imageFile(["@modal", "dashboard"], rejectAfter(10, "slot file failed")),
          imageFile(["@sidebar", "dashboard"], inactiveSlotImageMetadata),
        ],
        generateMetadata,
      );

      await expect(prepared.metadata).rejects.toThrow("slot file failed");
      expect(generateMetadata).not.toHaveBeenCalled();
      expect(inactiveSlotImageMetadata).not.toHaveBeenCalled();
    });

    it("never runs a slot file after a children branch file rejects", async () => {
      const generateMetadata = vi.fn(async () => ({ title: "page" }));
      const slotImageMetadata = vi.fn(rejectAfter(0, "slot file failed"));
      const prepared = prepare(
        [
          imageFile(["@modal", "dashboard"], slotImageMetadata),
          imageFile(["dashboard"], rejectAfter(10, "page file failed")),
        ],
        generateMetadata,
      );

      await expect(prepared.metadata).rejects.toThrow("page file failed");
      expect(generateMetadata).not.toHaveBeenCalled();
      expect(slotImageMetadata).not.toHaveBeenCalled();
    });

    // The slot's own folders, route groups included, lead to its page, not
    // the route's: app/@modal/(overlay)/dashboard/page.tsx.
    it("resolves a grouped slot branch's files before any generateMetadata runs", async () => {
      const generateMetadata = vi.fn(async () => {
        throw new Error("page generateMetadata failed");
      });
      // app/@modal/other isn't on the slot's branch.
      const siblingImageMetadata = vi.fn(() => [{ id: "other" }]);
      const prepared = prepare(
        [
          imageFile(["@modal", "(overlay)", "dashboard"], rejectAfter(10, "slot file failed")),
          imageFile(["@modal", "other"], siblingImageMetadata),
        ],
        generateMetadata,
        ["(overlay)", "dashboard"],
      );

      await expect(prepared.metadata).rejects.toThrow("slot file failed");
      expect(generateMetadata).not.toHaveBeenCalled();
      expect(siblingImageMetadata).not.toHaveBeenCalled();
    });

    // A slot's root page, app/@modal/(g)/page.tsx, has no folders in its
    // `routeSegments`, but its page's folders keep the route group above it.
    it("resolves the route group folder above a slot's root page first", async () => {
      const generateMetadata = vi.fn(async () => {
        throw new Error("page generateMetadata failed");
      });
      const prepared = prepare(
        [imageFile(["@modal", "(g)"], rejectAfter(10, "slot file failed"))],
        generateMetadata,
        ["(g)"],
        [],
        [],
      );

      await expect(prepared.metadata).rejects.toThrow("slot file failed");
      expect(generateMetadata).not.toHaveBeenCalled();
    });

    // With app/@modal/(a)/page.tsx and app/@modal/(b)/page.tsx at the slot's
    // root, the route manifest selects (a), and next-app-loader never reads (b).
    it("doesn't resolve a sibling route group's files at a slot's root first", async () => {
      const calls: string[] = [];
      const generateMetadata = vi.fn(async () => {
        calls.push("generateMetadata");
        return { title: "page" };
      });
      const prepared = prepare(
        [
          imageFile(["@modal", "(b)"], () => {
            calls.push("(b) file");
            return [{ id: "b" }];
          }),
        ],
        generateMetadata,
        ["(a)"],
        [],
        [],
      );

      await prepared.metadata;
      expect(calls[0]).toBe("generateMetadata");
    });

    // With app/@modal/page.tsx, the slot's page fills its `children`, and
    // next-app-loader never reads a page-less app/@modal/@children folder.
    it("doesn't resolve a page-less @children folder's files inside an active slot first", async () => {
      const calls: string[] = [];
      const generateMetadata = vi.fn(async () => {
        calls.push("generateMetadata");
        return { title: "page" };
      });
      const prepared = prepare(
        [
          imageFile(["@modal", "@children"], () => {
            calls.push("@children file");
            return [{ id: "children" }];
          }),
        ],
        generateMetadata,
        [],
        [],
        [],
      );

      await prepared.metadata;
      // The final step's own selection still reads the file (main's
      // behaviour), but only after every generateMetadata.
      expect(calls[0]).toBe("generateMetadata");
    });

    it("fails an HTTP-access fallback head with a slot file's error before any generateMetadata runs", async () => {
      const generateMetadata = vi.fn(async () => {
        throw new Error("layout generateMetadata failed");
      });
      const metadata = resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
        applyFileBasedMetadata,
        boundaryModule: { metadata: { title: "Not found" } },
        boundaryParams: {},
        errorConvention: "not-found",
        layoutModules: [{ generateMetadata }],
        layoutTreePositions: [0],
        metadataRoutes: [imageFile(["@modal", "missing"], rejectAfter(10, "slot file failed"))],
        parallelBranches: [
          {
            head: {
              pageModule: { metadata: { title: "modal" } },
              routeSegments: ["missing"],
              slotSegments: ["@modal"],
              slotTreePositions: [1],
            },
            ownerTreePosition: 0,
          },
        ],
        params: {},
        routePath: "/missing",
        routeSegments: ["missing"],
      });

      await expect(metadata).rejects.toThrow("slot file failed");
      expect(generateMetadata).not.toHaveBeenCalled();
    });

    // Without a convention, the leaf closing app/@modal/photo/page.tsx still
    // carries the page's folders, so their files resolve first.
    it("fails a fallback head with no convention with a nested slot page folder's file error first", async () => {
      const generateMetadata = vi.fn(async () => {
        throw new Error("layout generateMetadata failed");
      });
      const metadata = resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
        applyFileBasedMetadata,
        boundaryModule: null,
        boundaryParams: {},
        errorConvention: "not-found",
        layoutModules: [{ generateMetadata }],
        layoutTreePositions: [0],
        metadataRoutes: [imageFile(["@modal", "photo"], rejectAfter(10, "slot file failed"))],
        parallelBranches: modalSlotInputs(["photo"], ["photo"]),
        params: {},
        routePath: "/photo",
        routeSegments: ["photo"],
      });

      await expect(metadata).rejects.toThrow("slot file failed");
      expect(generateMetadata).not.toHaveBeenCalled();
    });

    // An intercept's segments are its folders as named on disk, so a route
    // group really named (__SLOT__) is that folder, not an @children one:
    // app/@modal/(__SLOT__)/(.)photo/[id]/page.tsx.
    it("resolves an intercept's (__SLOT__) route group folder before any generateMetadata runs", async () => {
      const generateMetadata = vi.fn(async () => {
        throw new Error("page generateMetadata failed");
      });
      // app/@modal/@children isn't on the intercept's branch.
      const childrenImageMetadata = vi.fn(() => [{ id: "children" }]);
      const parallelRoutes = resolveActiveParallelRouteHeadInputs<Record<string, unknown>>({
        interceptPage: { metadata: { title: "intercept" } },
        interceptSlotKey: "modal@@modal",
        interceptSourcePageSegments: ["@modal", "(__SLOT__)", "(.)photo", "[id]"],
        layoutTreePositions: [0],
        params: { id: "1" },
        routeSegments: ["photo", "[id]"],
        slots: { "modal@@modal": { layoutIndex: 0, name: "modal" } },
      }).map((input) => input.head);
      const prepared = prepareAppPageHead<Record<string, unknown>>({
        applyFileBasedMetadata,
        layoutModules: [{ metadata: { title: "root" } }],
        layoutTreePositions: [0],
        metadataRoutes: [
          imageFile(["@modal", "(__SLOT__)"], rejectAfter(10, "intercept file failed")),
          imageFile(["@modal", "@children"], childrenImageMetadata),
        ],
        pageModule: { generateMetadata },
        parallelRoutes,
        params: { id: "1" },
        routePath: "/photo/1",
        routeSegments: ["photo", "[id]"],
      });

      await expect(prepared.metadata).rejects.toThrow("intercept file failed");
      expect(generateMetadata).not.toHaveBeenCalled();
      expect(childrenImageMetadata).not.toHaveBeenCalled();
    });

    // When app/feed/page.tsx keeps the head, the intercept beside it,
    // app/feed/@modal/(.)photo/[id]/page.tsx, is still part of the tree
    // Next.js resolves, so its files run first, with the intercept's params.
    describe("a hidden intercept branch", () => {
      // The shown slot page is app/feed/@modal/page.tsx, or with
      // `shownPageSegments` one in a route group, such as (shown)/page.tsx.
      // With `slotLayout`, app/feed/@modal/layout.tsx is shared by both.
      const prepareFeed = (
        metadataRoutes: ReturnType<typeof imageFile>[],
        generateMetadata: () => Promise<unknown>,
        { shownPageSegments = [] as string[], slotLayout = false } = {},
      ) => {
        const layout = slotLayout ? { metadata: { description: "modal layout" } } : null;
        const inputs = {
          layoutTreePositions: [0, 1],
          params: {},
          routeSegments: ["feed"],
          slots: {
            "modal@feed/@modal": {
              layout,
              layoutIndex: 1,
              name: "modal",
              page: { metadata: { title: "modal" } },
              pageDirectorySegments: shownPageSegments,
              pageTreePosition: shownPageSegments.length,
              routeSegments: [],
            },
          },
        };
        const shown = resolveActiveParallelRouteHeadInputs<Record<string, unknown>>(inputs);
        const intercept = resolveActiveParallelRouteHeadInputs<Record<string, unknown>>({
          ...inputs,
          interceptPage: { metadata: { title: "photo" } },
          interceptParams: { id: "1" },
          interceptSlotKey: "modal@feed/@modal",
          interceptSourcePageSegments: ["feed", "@modal", "(.)photo", "[id]"],
        });
        return prepareAppPageHead<Record<string, unknown>>({
          applyFileBasedMetadata,
          hiddenParallelRoutes: [
            {
              parallelRouteIndex: 0,
              route: intercept[0].head,
              sharedLayoutCount: slotLayout ? 1 : 0,
            },
          ],
          layoutModules: [{ metadata: { title: "root" } }, { metadata: { title: "feed" } }],
          layoutTreePositions: [0, 1],
          metadataRoutes,
          pageModule: { generateMetadata },
          parallelRoutes: shown.map((input) => input.head),
          params: {},
          routePath: "/feed",
          routeSegments: ["feed"],
        });
      };

      it("fails the head with its file's error before any generateMetadata runs", async () => {
        const generateMetadata = vi.fn(async () => {
          throw new Error("page generateMetadata failed");
        });
        const seenParams: unknown[] = [];
        const interceptImageMetadata = vi.fn(async (props?: { params: Promise<unknown> }) => {
          seenParams.push(await props?.params);
          await new Promise((resolve) => setTimeout(resolve, 10));
          throw new Error("intercept file failed");
        });
        // app/feed/@modal/other is on neither branch.
        const siblingImageMetadata = vi.fn(() => [{ id: "other" }]);
        const prepared = prepareFeed(
          [
            imageFile(["feed", "@modal", "(.)photo", "[id]"], interceptImageMetadata),
            imageFile(["feed", "@modal", "other"], siblingImageMetadata),
          ],
          generateMetadata,
        );

        await expect(prepared.metadata).rejects.toThrow("intercept file failed");
        expect(generateMetadata).not.toHaveBeenCalled();
        expect(siblingImageMetadata).not.toHaveBeenCalled();
        expect(interceptImageMetadata).toHaveBeenCalledTimes(1);
        expect(seenParams).toEqual([{ id: "1" }]);
      });

      it("runs its files after the shown branch's, then the head renders", async () => {
        const calls: string[] = [];
        const generateMetadata = vi.fn(async () => {
          calls.push("generateMetadata");
          return { title: "page" };
        });
        const prepared = prepareFeed(
          [
            imageFile(["feed", "@modal", "(.)photo", "[id]"], () => {
              calls.push("intercept file");
              return [{ id: "photo" }];
            }),
            imageFile(["feed"], () => {
              calls.push("feed file");
              return [{ id: "feed" }];
            }),
          ],
          generateMetadata,
        );

        // The shown slot's page is the last item, so its title wins.
        await expect(prepared.metadata).resolves.toEqual(
          expect.objectContaining({ title: "modal" }),
        );
        expect(calls).toEqual(["feed file", "intercept file", "generateMetadata"]);
      });

      // walkAppPageHead visits the hidden branch where it leaves the shown one,
      // after the layouts they share and before the shown branch's own items.
      it("runs its files before the shown branch's own, after the folders they share", async () => {
        const calls: string[] = [];
        const generateMetadata = vi.fn(async () => {
          calls.push("generateMetadata");
          return { title: "page" };
        });
        const file = (segments: string[], name: string) =>
          imageFile(segments, () => {
            calls.push(name);
            return [{ id: name }];
          });
        const prepared = prepareFeed(
          [
            file(["feed", "@modal", "(shown)"], "shown file"),
            file(["feed", "@modal", "(.)photo", "[id]"], "intercept file"),
            file(["feed", "@modal"], "slot file"),
          ],
          generateMetadata,
          { shownPageSegments: ["(shown)"], slotLayout: true },
        );

        await prepared.metadata;
        expect(calls).toEqual(["slot file", "intercept file", "shown file", "generateMetadata"]);
      });

      it("fails with its file's error over a shallower shown file's", async () => {
        const generateMetadata = vi.fn(async () => ({ title: "page" }));
        const shownImageMetadata = vi.fn(rejectAfter(0, "shown file failed"));
        const prepared = prepareFeed(
          [
            imageFile(["feed", "@modal", "(shown)"], shownImageMetadata),
            imageFile(
              ["feed", "@modal", "(.)photo", "[id]"],
              rejectAfter(10, "intercept file failed"),
            ),
          ],
          generateMetadata,
          { shownPageSegments: ["(shown)"] },
        );

        await expect(prepared.metadata).rejects.toThrow("intercept file failed");
        expect(shownImageMetadata).not.toHaveBeenCalled();
        expect(generateMetadata).not.toHaveBeenCalled();
      });
    });

    // The fallback leaf closing the slot keeps its page's folders, so the
    // route group above app/@modal/(g)/page.tsx stays on its branch.
    it("fails an HTTP-access fallback head with a slot root page's group file before any generateMetadata runs", async () => {
      const generateMetadata = vi.fn(async () => {
        throw new Error("layout generateMetadata failed");
      });
      const metadata = resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
        applyFileBasedMetadata,
        boundaryModule: { metadata: { title: "Not found" } },
        boundaryParams: {},
        errorConvention: "not-found",
        layoutModules: [{ generateMetadata }],
        layoutTreePositions: [0],
        metadataRoutes: [imageFile(["@modal", "(g)"], rejectAfter(10, "slot file failed"))],
        parallelBranches: modalSlotInputs(["missing"], ["(g)"], []),
        params: {},
        routePath: "/missing",
        routeSegments: ["missing"],
      });

      await expect(metadata).rejects.toThrow("slot file failed");
      expect(generateMetadata).not.toHaveBeenCalled();
    });
  });
});

describe("experimental.parallelRouteMetadata branch selection", () => {
  // Ported from Next.js: lib/metadata/resolve-metadata-parallel.ts, whose
  // walkMetadataTree passes `state.definitionDepth` to each child and returns
  // the selected descendant's. vinext's app router produces no route with a
  // built-in `children` default below another fork, so this drives the head
  // directly.
  it("carries a definition between two forks up with the branch selected below them", async () => {
    const prepared = prepareParallelAppPageHead<Record<string, unknown>>({
      // An inner fork at `outer/inner`, whose `children` is the built-in
      // default and whose layout, between the two forks, sets the title.
      childrenBuiltinFallback: true,
      layoutModules: [{}, {}, { metadata: { title: "inner layout title" } }],
      layoutTreePositions: [0, 1, 2],
      metadataRoutes: [],
      pageModule: null,
      parallelRoutes: [
        // The outer fork's slot, with metadata of its own.
        {
          pageModule: { metadata: { title: "outer slot title" } },
          params: {},
          routeSegments: ["inner"],
          slotPageSegments: ["inner"],
          slotSegments: ["outer", "@outer"],
          slotTreePositions: [1],
        },
        // The inner fork's slot, without any: it wins its fork over the
        // built-in default and inherits the inner layout's definition.
        {
          pageModule: {},
          params: {},
          routeSegments: [],
          slotPageSegments: [],
          slotSegments: ["outer", "inner", "@inner"],
          slotTreePositions: [0],
        },
      ],
      params: {},
      routePath: "/outer/inner",
      routeSegments: ["outer", "inner"],
    });

    expect(prepared.selectedParallelRouteIndex).toBe(1);
    await expect(prepared.metadata).resolves.toMatchObject({ title: "inner layout title" });
  });

  // walkMetadataTree marks a layer as defining head data from its own folder's
  // static metadata (hasStaticMetadataFiles), and next-app-loader gives a page
  // in an explicit `@children` folder that folder's files.
  it("counts the files of an explicit `@children` page's folder as `children`'s definition", () => {
    const prepared = prepareParallelAppPageHead<Record<string, unknown>>({
      layoutModules: [{}, {}],
      layoutTreePositions: [0, 1],
      metadataRoutes: [
        {
          type: "icon",
          isDynamic: false,
          filePath: "/tmp/app/foo/@children/icon.png",
          routePrefix: "/foo",
          routeSegments: ["foo", "@children"],
          childrenFolderHasPage: true,
          servedUrl: "/foo/icon.png",
          contentType: "image/png",
        },
      ],
      // app/foo/@children/page.tsx, without metadata of its own.
      pageModule: {},
      parallelRoutes: [
        {
          pageModule: { metadata: { title: "slot title" } },
          params: {},
          routeSegments: [],
          slotPageSegments: [],
          slotSegments: ["foo", "@slot"],
          slotTreePositions: [0],
        },
      ],
      params: {},
      routePath: "/foo",
      routeSegments: ["foo"],
    });

    expect(prepared.selectedParallelRouteIndex).toBe(-1);
  });
});

// An unmatched slot renders its default.tsx as next-app-loader's `__DEFAULT__`
// leaf, right below its fork, without the slot's layouts or files. Next.js's
// getLayoutOrPageModule counts its `defaultPage` as the leaf's page, so its
// metadata and viewport define head data there, and walkMetadataTree gives it
// `params` without `searchParams` (its `page` is undefined). Being a page tree
// right below the fork's layer, it takes the title templates from above that
// layer (prepareMetadataAccumulatorForChild).
// https://github.com/vercel/next.js/blob/canary/packages/next/src/lib/metadata/resolve-metadata-parallel.ts
describe("experimental.parallelRouteMetadata default.tsx leaves", () => {
  // app/feed/@slot, unmatched at /feed/[id].
  const unmatchedSlot = (defaultModule: Record<string, unknown>) => ({
    defaultModule,
    layoutModules: [{ metadata: { title: "slot layout title" } }],
    layoutTreePositions: [0],
    moduleRoutePrefixSegments: ["feed"],
    params: { id: "7" },
    routeSegments: ["feed", "[id]"],
    slotSegments: ["feed", "@slot"],
  });

  it("heads the route with a slot's default.tsx that defines metadata", async () => {
    const generateMetadata = vi.fn(
      async (props: { params: Promise<Record<string, string>>; searchParams?: unknown }) => ({
        // Only the params down to its fork, `app/feed`: none.
        description: `default params ${JSON.stringify(await props.params)}`,
        title: "default title",
      }),
    );
    const prepared = prepareParallelAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [
        { metadata: { title: { default: "root", template: "%s | root" } } },
        { metadata: { title: { default: "feed", template: "%s | feed" } } },
      ],
      layoutTreePositions: [0, 1],
      metadataRoutes: [
        // The slot's own folder isn't on its `__DEFAULT__` branch, so its
        // files neither apply nor fail it.
        {
          type: "opengraph-image",
          isDynamic: true,
          filePath: "/tmp/app/feed/@slot/opengraph-image.tsx",
          routePrefix: "/feed",
          routeSegments: ["feed", "@slot"],
          servedUrl: "/feed/opengraph-image",
          contentType: "image/png",
          module: {
            generateImageMetadata: () => {
              throw new Error("slot folder image error");
            },
          },
        },
      ],
      // The route's page defines nothing below the fork.
      pageModule: {},
      parallelRoutes: [unmatchedSlot({ generateMetadata })],
      params: { id: "7" },
      routePath: "/feed/[id]",
      routeSegments: ["feed", "[id]"],
      searchParams: new URLSearchParams("q=1"),
    });

    expect(prepared.selectedParallelRouteIndex).toBe(0);
    const metadata = await prepared.metadata;
    expect(metadata).toMatchObject({
      description: "default params {}",
      title: "default title | root",
    });
    expect(metadata?.openGraph).toBeUndefined();
    expect(generateMetadata).toHaveBeenCalledTimes(1);
    expect(generateMetadata.mock.calls[0][0].searchParams).toBeUndefined();
    await expect(prepared.slotErrors?.[0]).resolves.toBeNull();
  });

  it("leaves a default.tsx without head data behind `children`", () => {
    const prepared = prepareParallelAppPageHead<Record<string, unknown>>({
      layoutModules: [{}, {}],
      layoutTreePositions: [0, 1],
      metadataRoutes: [],
      pageModule: {},
      parallelRoutes: [unmatchedSlot({ default: () => null })],
      params: { id: "7" },
      routePath: "/feed/[id]",
      routeSegments: ["feed", "[id]"],
    });

    expect(prepared.selectedParallelRouteIndex).toBe(-1);
  });

  it("throws a default.tsx's own head errors in its slot's outlet only", async () => {
    const prepared = prepareParallelAppPageHead<Record<string, unknown>>({
      layoutModules: [{}, {}],
      layoutTreePositions: [0, 1],
      metadataRoutes: [],
      pageModule: { metadata: { title: "page title" } },
      parallelRoutes: [
        unmatchedSlot({
          generateViewport: () => {
            throw new Error("default viewport error");
          },
        }),
      ],
      params: { id: "7" },
      routePath: "/feed/[id]",
      routeSegments: ["feed", "[id]"],
    });

    expect(prepared.selectedParallelRouteIndex).toBe(-1);
    await expect(prepared.metadata).resolves.toMatchObject({ title: "page title" });
    await expect(prepared.routeErrors).resolves.toBeNull();
    await expect(prepared.slotErrors?.[0]).rejects.toThrow("default viewport error");
  });

  // The fork's folder, `app/feed`, has no layout: it's still a layer of the
  // walk above `__DEFAULT__`, whose static files resolve, and merge, first.
  it("starts and merges the files of the folders down to its fork before it", async () => {
    const calls: string[] = [];
    const prepared = prepareParallelAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [{}],
      layoutTreePositions: [0],
      metadataRoutes: [
        {
          type: "opengraph-image",
          isDynamic: true,
          filePath: "/tmp/app/feed/opengraph-image.tsx",
          routePrefix: "/feed",
          routeSegments: ["feed"],
          servedUrl: "/feed/opengraph-image",
          contentType: "image/png",
          module: {
            generateImageMetadata: () => {
              calls.push("feed file");
              throw new Error("feed file error");
            },
          },
        },
      ],
      pageModule: {},
      parallelRoutes: [
        unmatchedSlot({
          generateMetadata: () => {
            calls.push("default");
            throw new Error("default metadata error");
          },
        }),
      ],
      params: { id: "7" },
      routePath: "/feed/[id]",
      routeSegments: ["feed", "[id]"],
    });

    expect(calls).toEqual(["feed file", "default"]);
    await expect(prepared.slotErrors?.[0]).rejects.toThrow("feed file error");
  });

  // collectMetadataAndViewport passes each layer's resolveStaticMetadata()
  // the layer's own `currentParams` (resolve-metadata-parallel.ts), so a fork
  // folder's image gets none of the active URL's deeper params.
  it("gives its fork folder's image generator only that folder's params", async () => {
    // With the flag the default's generateMetadata() makes the head dynamic,
    // so the folder's files merge into its `parent` too.
    vi.stubEnv("__NEXT_PARALLEL_ROUTE_METADATA", "true");
    const generateImageMetadata = vi.fn((_props: { params: Promise<Record<string, string>> }) => [
      { id: "card" },
    ]);
    const prepared = prepareParallelAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [{}],
      layoutTreePositions: [0],
      metadataRoutes: [
        {
          type: "opengraph-image",
          isDynamic: true,
          filePath: "/tmp/app/[tenant]/opengraph-image.tsx",
          routePrefix: "/[tenant]",
          routeSegments: ["[tenant]"],
          servedUrl: "/[tenant]/opengraph-image",
          contentType: "image/png",
          module: { generateImageMetadata },
        },
      ],
      pageModule: {},
      // app/[tenant]/@slot, unmatched at /[tenant]/[id].
      parallelRoutes: [
        {
          defaultModule: { generateMetadata: () => ({ title: "default title" }) },
          moduleRoutePrefixSegments: ["[tenant]"],
          params: { id: "7", tenant: "acme" },
          routeSegments: ["[tenant]", "[id]"],
          slotSegments: ["[tenant]", "@slot"],
        },
      ],
      params: { id: "7", tenant: "acme" },
      routePath: "/[tenant]/[id]",
      routeSegments: ["[tenant]", "[id]"],
    });
    vi.unstubAllEnvs();

    expect(prepared.selectedParallelRouteIndex).toBe(0);
    const metadata = await prepared.metadata;
    expect(JSON.stringify(metadata?.openGraph)).toContain("/acme/opengraph-image/card");
    expect(generateImageMetadata).toHaveBeenCalled();
    for (const [props] of generateImageMetadata.mock.calls) {
      expect({ ...(await props.params) }).toEqual({ tenant: "acme" });
    }
  });

  it("gives its generateMetadata() a parent with its fork folder's images", async () => {
    // The head counts a default's generateMetadata() only with the flag.
    vi.stubEnv("__NEXT_PARALLEL_ROUTE_METADATA", "true");
    let parentImages: unknown;
    const prepared = prepareParallelAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [{}],
      layoutTreePositions: [0],
      metadataRoutes: [
        {
          type: "opengraph-image",
          isDynamic: true,
          filePath: "/tmp/app/feed/opengraph-image.tsx",
          routePrefix: "/feed",
          routeSegments: ["feed"],
          servedUrl: "/feed/opengraph-image",
          contentType: "image/png",
          module: { generateImageMetadata: () => [{ id: "feed" }] },
        },
      ],
      pageModule: {},
      parallelRoutes: [
        unmatchedSlot({
          generateMetadata: async (
            _props: unknown,
            parent: Promise<{ openGraph?: { images?: unknown } }>,
          ) => {
            parentImages = (await parent).openGraph?.images;
            return { title: "default title" };
          },
        }),
      ],
      params: { id: "7" },
      routePath: "/feed/[id]",
      routeSegments: ["feed", "[id]"],
    });

    vi.unstubAllEnvs();
    expect(prepared.selectedParallelRouteIndex).toBe(0);
    await prepared.metadata;
    expect(JSON.stringify(parentImages)).toContain("/feed/opengraph-image/feed");
  });
});

// Next.js's collectMetadataAndViewport starts each layer's resolveStaticMetadata()
// before it calls the layer's generators, and accumulateMetadataLayer awaits
// the parent accumulator, then the layer's files, then its generator
// (lib/metadata/resolve-metadata-parallel.ts).
describe("experimental.parallelRouteMetadata image files", () => {
  const imageFile = (routeSegments: string[], generateImageMetadata: () => unknown) => ({
    type: "opengraph-image" as const,
    isDynamic: true,
    filePath: `/tmp/app/${routeSegments.map((segment) => `${segment}/`).join("")}opengraph-image.tsx`,
    routePrefix: routeSegments.length > 0 ? `/${routeSegments.join("/")}` : "",
    routeSegments,
    servedUrl: `${routeSegments.length > 0 ? `/${routeSegments.join("/")}` : ""}/opengraph-image`,
    contentType: "image/png",
    module: { generateImageMetadata },
  });
  // The root layout's @slot, which forks the head.
  const rootSlot = {
    pageModule: {},
    params: {},
    routeSegments: [],
    slotPageSegments: [],
    slotSegments: ["@slot"],
    slotTreePositions: [0],
  };

  it("starts each segment's image files right before its generators", async () => {
    const calls: string[] = [];
    const generator = (name: string) => () => {
      calls.push(name);
      return {};
    };
    const prepared = prepareParallelAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [
        { generateMetadata: generator("root layout") },
        { generateMetadata: generator("a layout") },
      ],
      layoutTreePositions: [0, 1],
      metadataRoutes: [
        imageFile([], () => {
          calls.push("root file");
          return [{ id: "root" }];
        }),
        imageFile(["a"], () => {
          calls.push("a file");
          return [{ id: "a" }];
        }),
      ],
      pageModule: { generateMetadata: generator("page") },
      parallelRoutes: [rootSlot],
      params: {},
      routePath: "/a",
      routeSegments: ["a"],
    });

    expect(calls).toEqual(["root file", "root layout", "a file", "a layout", "page"]);
    await prepared.routeErrors;
  });

  it("starts each folder's image files while an upper folder's are pending", async () => {
    const calls: string[] = [];
    // app/a has no layout, so its files and app/a/b's both start before the page's generator.
    const prepared = prepareParallelAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [{}],
      layoutTreePositions: [0],
      metadataRoutes: [
        imageFile(["a"], () => {
          calls.push("a file");
          return new Promise(() => {});
        }),
        imageFile(["a", "b"], () => {
          calls.push("a/b file");
          return [{ id: "b" }];
        }),
      ],
      pageModule: {
        generateMetadata: () => {
          calls.push("page");
          return {};
        },
      },
      parallelRoutes: [rootSlot],
      params: {},
      routePath: "/a/b",
      routeSegments: ["a", "b"],
    });

    expect(calls).toEqual(["a file", "a/b file", "page"]);
    expect(prepared.selectedParallelRouteIndex).toBe(-1);
  });

  it("fails an outlet with an ancestor's error while a deeper image file hangs", async () => {
    const prepared = prepareParallelAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [
        {
          generateMetadata: async () => {
            throw new Error("root layout failed");
          },
        },
      ],
      layoutTreePositions: [0],
      metadataRoutes: [imageFile(["a"], () => new Promise(() => {}))],
      pageModule: { metadata: { title: "page" } },
      parallelRoutes: [rootSlot],
      params: {},
      routePath: "/a",
      routeSegments: ["a"],
    });

    let timeout: ReturnType<typeof setTimeout> | undefined;
    const hung = new Promise((resolve) => {
      timeout = setTimeout(() => resolve("hung"), 1000);
    });
    try {
      await expect(Promise.race([prepared.routeErrors, hung])).rejects.toThrow(
        "root layout failed",
      );
    } finally {
      clearTimeout(timeout);
    }
  });

  it("fails an outlet with a segment's image file before its own generator's error", async () => {
    const prepared = prepareParallelAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [{ metadata: { title: "root" } }],
      layoutTreePositions: [0],
      metadataRoutes: [
        imageFile(
          ["a"],
          () => new Promise((_, reject) => setTimeout(() => reject(new Error("file failed")), 10)),
        ),
      ],
      pageModule: {
        generateMetadata: async () => {
          throw new Error("page failed");
        },
      },
      parallelRoutes: [rootSlot],
      params: {},
      routePath: "/a",
      routeSegments: ["a"],
    });

    await expect(prepared.routeErrors).rejects.toThrow("file failed");
  });
});

// Next.js's metadata-parallel.tsx resolves a render an HTTP access convention
// renders through resolveMetadataResolution with that convention, and
// walkMetadataTree appends the nearest one on each branch's path at its leaf
// before selectDefaultMetadataBranch (lib/metadata/resolve-metadata-parallel.ts).
describe("experimental.parallelRouteMetadata convention head", () => {
  it("heads with a selected slot's branch: the layouts down to its fork and the convention above it", async () => {
    type Module = Record<string, unknown>;
    const rootNotFound: Module = { metadata: { title: "root not found" } };
    const fooNotFound: Module = { metadata: { title: "foo not found" } };
    const slot = {
      head: {
        layoutModules: [{ metadata: { description: "slot layout" } }],
        layoutTreePositions: [0],
        pageModule: {},
        params: {},
        routeSegments: [],
        slotPageSegments: [],
        slotSegments: ["@slot"],
        slotTreePositions: [0, 0],
      },
      ownerTreePosition: 0,
    };
    const resolveConventionAtOrAbove = vi.fn((depth: number) =>
      depth >= 0 ? { module: rootNotFound, treePosition: 0 } : null,
    );
    const selected = selectHttpAccessFallbackHeadBranch<Module>(
      {
        // app/foo/not-found.tsx renders for a signal below app/foo/layout.tsx.
        boundaryModule: fooNotFound,
        boundaryParams: {},
        boundaryRouteSegments: ["foo"],
        errorConvention: "not-found",
        layoutModules: [{}, { metadata: { title: "foo layout" } }],
        layoutTreePositions: [0, 1],
        parallelBranches: [slot],
        params: {},
        routeSegments: ["foo"],
      },
      {
        // `children` renders the built-in default, so the root's real slot wins.
        childrenBuiltinFallback: true,
        metadataRoutes: [],
        resolveConventionAtOrAbove,
      },
    );

    expect(resolveConventionAtOrAbove).toHaveBeenCalledWith(0);
    expect(selected).toMatchObject({
      boundaryModule: rootNotFound,
      boundaryRouteSegments: [],
      childrenLeaf: false,
      parallelBranches: [slot],
    });
    expect(selected.layoutModules[1]).toBeNull();
    await expect(
      resolveHttpAccessFallbackMetadata({
        ...selected,
        metadataRoutes: [],
        routePath: "/foo",
      }),
    ).resolves.toMatchObject({ description: "slot layout", title: "root not found" });
  });
});

// With an error convention, Next.js's collectMetadataAndViewport still resolves
// every layer's static files, the page leaf's included, and a sibling
// intercept's key path walks only the route's layers down to its fork
// (lib/metadata/resolve-metadata-parallel.ts).
describe("experimental.parallelRouteMetadata convention head leaves", () => {
  type Module = Record<string, unknown>;
  const slotAt = (slotSegments: string[], layoutModules: Module[]) => ({
    head: {
      layoutModules,
      layoutTreePositions: layoutModules.map(() => 0),
      pageModule: {},
      params: {},
      routeSegments: [],
      slotPageSegments: [],
      slotSegments,
      slotTreePositions: [...layoutModules.map(() => 0), 0],
    },
    ownerTreePosition: slotSegments.length - 1,
  });

  it("counts an explicit `@children` page folder's files as `children`'s definition", () => {
    const slot = slotAt(["foo", "@slot"], [{ metadata: { description: "slot layout" } }]);
    const icon = {
      type: "icon",
      isDynamic: false,
      filePath: "/tmp/app/foo/@children/icon.png",
      routePrefix: "/foo",
      routeSegments: ["foo", "@children"],
      childrenFolderHasPage: true,
      servedUrl: "/foo/icon.png",
      contentType: "image/png",
    };
    const select = (metadataRoutes: (typeof icon)[]) =>
      selectHttpAccessFallbackHeadBranch<Module>(
        {
          boundaryModule: {},
          boundaryParams: {},
          boundaryRouteSegments: ["foo"],
          errorConvention: "not-found",
          layoutModules: [{}, {}],
          layoutTreePositions: [0, 1],
          parallelBranches: [slot],
          params: {},
          routeSegments: ["foo"],
        },
        { metadataRoutes, resolveConventionAtOrAbove: () => null },
      );

    expect(select([]).parallelBranches).toEqual([slot]);
    expect(select([icon]).parallelBranches).toEqual([]);
  });

  // A sibling intercept from `feed/list` at `feed/(.)photo`: its fork is `feed`.
  const listLayout: Module = { metadata: { title: "list layout" } };
  const primary = {
    head: {
      layoutModules: [],
      pageModule: { metadata: { title: "intercepting page" } },
      params: {},
      routeSegments: ["feed", "(.)photo"],
      slotSegments: ["feed", "(.)photo"],
    },
    ownerTreePosition: 2,
  };
  const feedNotFound: Module = { metadata: { title: "feed not found" } };
  const selectSibling = (parallelBranches: ReturnType<typeof slotAt>[]) =>
    selectHttpAccessFallbackHeadBranch<Module>(
      {
        // app/feed/list/not-found.tsx, below the fork.
        boundaryModule: { metadata: { title: "list not found" } },
        boundaryParams: {},
        boundaryRouteSegments: ["feed", "list"],
        errorConvention: "not-found",
        layoutModules: [{}, {}, listLayout],
        layoutTreePositions: [0, 1, 2],
        parallelBranches,
        params: {},
        primaryParallelBranch: primary,
        routeSegments: ["feed", "list"],
      },
      {
        metadataRoutes: [],
        resolveConventionAtOrAbove: (depth) =>
          depth >= 1 ? { module: feedNotFound, treePosition: 1 } : null,
      },
    );

  for (const [name, branches] of [
    ["beside a named slot", [slotAt(["feed", "@side"], [])]],
    ["without named slots", []],
  ] as const) {
    it(`keeps a selected sibling intercept to its fork's layouts and convention, ${name}`, () => {
      const selected = selectSibling([...branches]);

      expect(selected.parallelBranches).toEqual([primary]);
      expect(selected.primaryParallelBranch).toBeNull();
      expect(selected.childrenLeaf).toBe(false);
      expect(selected.layoutModules[2]).toBeNull();
      expect(selected.boundaryModule).toBe(feedNotFound);
      expect(selected.boundaryRouteSegments).toEqual(["feed"]);
    });
  }
});

// Next.js's hasStaticMetadataFiles counts the root folder's favicon.ico among
// its icons (build/webpack/loaders/metadata/discover.ts), so a convention in
// that folder defines head data through it alone.
describe("experimental.parallelRouteMetadata favicon", () => {
  it("counts a root favicon as the root convention's head definition", () => {
    type Module = Record<string, unknown>;
    const slot = {
      head: {
        layoutModules: [{ metadata: { description: "slot layout" } }],
        layoutTreePositions: [0],
        pageModule: {},
        params: {},
        routeSegments: [],
        slotPageSegments: [],
        slotSegments: ["@slot"],
        slotTreePositions: [0, 0],
      },
      ownerTreePosition: 0,
    };
    const favicon = {
      type: "favicon",
      isDynamic: false,
      filePath: "/tmp/app/favicon.ico",
      routePrefix: "",
      routeSegments: [],
      servedUrl: "/favicon.ico",
      contentType: "image/x-icon",
    };
    const select = (metadataRoutes: (typeof favicon)[]) =>
      selectHttpAccessFallbackHeadBranch<Module>(
        {
          // app/not-found.tsx, without metadata of its own.
          boundaryModule: {},
          boundaryParams: {},
          boundaryRouteSegments: [],
          errorConvention: "not-found",
          layoutModules: [{}, {}],
          layoutTreePositions: [0, 1],
          parallelBranches: [slot],
          params: {},
          routeSegments: ["foo"],
        },
        { metadataRoutes, resolveConventionAtOrAbove: () => null },
      );

    // Without the favicon, only the slot defines head data below the fork.
    expect(select([]).parallelBranches).toEqual([slot]);
    expect(select([favicon]).parallelBranches).toEqual([]);
  });
});

// Next.js renders an intercepted render's tree as any other: each of its
// branches resolves on its own and throws its errors from its own
// MetadataOutlet (create-component-tree.tsx, resolve-metadata-parallel.ts).
describe("experimental.parallelRouteMetadata intercepted renders", () => {
  type Module = Record<string, unknown>;
  const slot = (name: string, pageModule: Module, layoutModules: Module[] = []) => ({
    layoutModules,
    layoutTreePositions: layoutModules.map(() => 0),
    pageModule,
    params: {},
    routeSegments: [],
    slotPageSegments: [],
    slotSegments: ["feed", `@${name}`],
    slotTreePositions: [...layoutModules.map(() => 0), 0],
  });

  it("heads with a sibling intercept's branch as `children`", async () => {
    const prepared = prepareParallelAppPageHead<Module>({
      childrenParallelRouteIndex: 0,
      layoutModules: [{}, {}],
      layoutTreePositions: [0, 1],
      metadataRoutes: [],
      // The intercepting page replaces the route's.
      pageModule: null,
      parallelRoutes: [
        {
          pageModule: { metadata: { title: "intercepting page title" } },
          params: {},
          routeSegments: ["feed", "(.)photo"],
          slotSegments: ["feed", "(.)photo"],
        },
        slot("side", { metadata: { title: "side title" } }),
      ],
      params: {},
      routePath: "/feed",
      routeSegments: ["feed"],
    });

    expect(prepared.selectedParallelRouteIndex).toBe(-1);
    await expect(prepared.metadata).resolves.toMatchObject({ title: "intercepting page title" });
  });

  it("throws the outlet slot's errors in its slot and every other slot's in its own", async () => {
    const prepared = prepareParallelAppPageHead<Module>({
      layoutModules: [{}, {}],
      layoutTreePositions: [0, 1],
      metadataRoutes: [],
      outletParallelRouteIndex: 0,
      pageModule: null,
      parallelRoutes: [
        slot("modal", {
          generateMetadata: async () => {
            throw new Error("intercept failed");
          },
        }),
        slot("side", {
          generateViewport: async () => {
            throw new Error("side failed");
          },
        }),
      ],
      params: {},
      routePath: "/feed",
      routeSegments: ["feed"],
    });

    await expect(prepared.hiddenErrors).rejects.toThrow("intercept failed");
    await expect(prepared.slotErrors?.[1]).rejects.toThrow("side failed");
    await expect(prepared.routeErrors).resolves.toBeNull();
  });

  it("never heads with a hidden branch, which shares its slot's layouts", async () => {
    const slotLayoutMetadata = vi.fn(() => ({ description: "modal layout" }));
    const modalLayout: Module = { generateMetadata: slotLayoutMetadata };
    const prepared = prepareParallelAppPageHead<Module>({
      // The source page beside the slot intercept keeps the head.
      hiddenParallelRoutes: [
        {
          parallelRouteIndex: 0,
          route: slot(
            "modal",
            {
              metadata: { title: "intercept title" },
              generateViewport: async () => {
                throw new Error("intercept failed");
              },
            },
            [modalLayout],
          ),
          sharedLayoutCount: 1,
        },
      ],
      layoutModules: [{}, {}],
      layoutTreePositions: [0, 1],
      metadataRoutes: [],
      pageModule: { metadata: { title: "feed title" } },
      parallelRoutes: [slot("modal", { metadata: { title: "modal page title" } }, [modalLayout])],
      params: {},
      routePath: "/feed",
      routeSegments: ["feed"],
    });

    expect(prepared.selectedParallelRouteIndex).toBe(-1);
    await expect(prepared.metadata).resolves.toMatchObject({ title: "feed title" });
    await expect(prepared.hiddenErrors).rejects.toThrow("intercept failed");
    await expect(prepared.routeErrors).resolves.toBeNull();
    await expect(prepared.slotErrors?.[0]).resolves.toBeNull();
    expect(slotLayoutMetadata).toHaveBeenCalledTimes(1);
  });
});
