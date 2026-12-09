import { describe, it, expect } from "vite-plus/test";
import {
  buildMiddlewarePrefetchSkipResponse,
  buildNextDataPropsJsonResponse,
  isNextDataPathname,
  parseNextDataPathname,
  buildNextDataNotFoundResponse,
  encodeUrlParserIgnoredCharacters,
  nextDataMiddlewareMatchPathname,
  normalizePagesDataRequest,
  shouldAddTrailingSlashToPagesDataPath,
  normalizeNextDataPagePathname,
  nextUrlDataPagePathname,
  urlParserCreatesPagesDataPath,
} from "../packages/vinext/src/server/pages-data-route.js";
import { buildPagesDataPath } from "../packages/vinext/src/shims/internal/pages-data-url.js";

describe("pages-data-route", () => {
  // Ported from cloudflare/vinext#2792: a gSSP null-body status reaches the
  // `_next/data` response (#2779) without a body, keeping its headers.
  it.each([204, 205, 304])(
    "emits no body while preserving response headers for status %i",
    async (status) => {
      const response = buildNextDataPropsJsonResponse(
        { pageProps: { message: "must not be serialized" } },
        JSON.stringify,
        {
          status,
          headers: {
            "Content-Encoding": "gzip",
            "Content-Length": "32",
            "Content-Type": "application/custom",
            "X-Custom": "preserved",
          },
        },
      );

      expect(response.status).toBe(status);
      expect(await response.text()).toBe("");
      expect(response.headers.get("content-encoding")).toBe("gzip");
      expect(response.headers.get("content-length")).toBe(status === 205 ? null : "32");
      expect(response.headers.get("content-type")).toBe("application/json");
      expect(response.headers.get("x-custom")).toBe("preserved");
    },
  );

  it("still serializes props for bodyless statuses", () => {
    expect(() =>
      buildNextDataPropsJsonResponse(
        {},
        () => {
          throw new TypeError("invalid props");
        },
        { status: 204 },
      ),
    ).toThrow("invalid props");
  });

  describe("isNextDataPathname", () => {
    it("returns true for valid _next/data paths regardless of buildId", () => {
      expect(isNextDataPathname("/_next/data/abc/about.json")).toBe(true);
      expect(isNextDataPathname("/_next/data/abc/en/about.json")).toBe(true);
      expect(isNextDataPathname("/_next/data/wrong/about.json")).toBe(true);
    });

    it("returns false for non-_next/data paths", () => {
      expect(isNextDataPathname("/about")).toBe(false);
      expect(isNextDataPathname("/_next/static/chunks/foo.js")).toBe(false);
      expect(isNextDataPathname("/_next/data/abc/about")).toBe(false); // no .json
      expect(isNextDataPathname("/data/abc/about.json")).toBe(false);
    });
  });

  // Ported from Next.js:
  // packages/next/src/server/lib/match-next-data-pathname.test.ts
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/lib/match-next-data-pathname.test.ts
  //
  // Next.js builds this matcher with `getPathMatch('/_next/data/:path*', { sensitive: true })`
  // (vercel/next.js#99481). `getPathMatch` is case-insensitive by default, so
  // before that commit a case variant of the internal route was served as a
  // Pages data request. These cases pin the exact-match contract for the dev
  // middleware (packages/vinext/src/index.ts), the Node production server
  // (packages/vinext/src/server/prod-server.ts) and the Worker entry — all
  // three decide "is this a data request?" through the helpers below.
  describe("case-sensitive internal route recognition", () => {
    const BUILD_ID = "build-id";
    const CASE_VARIANTS = [
      `/_NEXT/data/${BUILD_ID}/index.json`,
      `/_next/DATA/${BUILD_ID}/index.json`,
      `/_NeXt/DaTa/${BUILD_ID}/index.json`,
      `/_next/data/${BUILD_ID}/index.JSON`,
    ];

    it("matches the exact internal route", () => {
      expect(isNextDataPathname(`/_next/data/${BUILD_ID}/index.json`)).toBe(true);
      expect(parseNextDataPathname(`/_next/data/${BUILD_ID}/index.json`, BUILD_ID)).toEqual({
        pagePathname: "/",
      });
    });

    it.each(CASE_VARIANTS)("isNextDataPathname does not match a case variant: %s", (pathname) => {
      expect(isNextDataPathname(pathname)).toBe(false);
    });

    it.each(CASE_VARIANTS)(
      "parseNextDataPathname returns null for a case variant: %s",
      (pathname) => {
        expect(parseNextDataPathname(pathname, BUILD_ID)).toBeNull();
      },
    );

    it.each(CASE_VARIANTS)(
      "normalizePagesDataRequest leaves a case variant as an ordinary request: %s",
      (pathname) => {
        const req = new Request(`http://localhost${pathname}?x=1`);
        const result = normalizePagesDataRequest(req, BUILD_ID);

        expect(result.isDataReq).toBe(false);
        expect(result.normalizedPathname).toBeNull();
        expect(result.notFoundResponse).toBeNull();
        // The URL is left untouched, so route matching sees the raw pathname
        // and the request falls through to the ordinary 404 path.
        expect(result.request).toBe(req);
      },
    );

    it("keeps a case variant out of the data 404 JSON even when the buildId matches", () => {
      // A wrong-buildId data URL answers with `{}` JSON so a client
      // hard-navigates instead of parsing an HTML error page. A case variant
      // is not a data request at all, so it must not receive that envelope.
      const req = new Request(`http://localhost/_NEXT/data/wrong-build-id/about.json`);
      const result = normalizePagesDataRequest(req, BUILD_ID);

      expect(result.notFoundResponse).toBeNull();
      expect(result.isDataReq).toBe(false);
    });

    it("does not treat a case variant under basePath as a data request", () => {
      const req = new Request(`http://localhost/root/_NEXT/data/${BUILD_ID}/about.json`);
      const result = normalizePagesDataRequest(req, BUILD_ID, "/root");

      expect(result.isDataReq).toBe(false);
      expect(result.normalizedPathname).toBeNull();
    });
  });

  describe("urlParserCreatesPagesDataPath", () => {
    it("detects ignored controls that manufacture a data path", () => {
      expect(urlParserCreatesPagesDataPath("/\t_next/data/abc/about.json")).toBe(true);
      expect(urlParserCreatesPagesDataPath("/_ne\nxt/data/abc/about.json")).toBe(true);
      expect(urlParserCreatesPagesDataPath("/_next/\rdata/abc/about.json")).toBe(true);
    });

    it("preserves ordinary controls and canonical data paths", () => {
      expect(urlParserCreatesPagesDataPath("/posts/foo\t")).toBe(false);
      expect(urlParserCreatesPagesDataPath("/_next/data/abc/about.json")).toBe(false);
      expect(urlParserCreatesPagesDataPath("/about")).toBe(false);
    });
  });

  it("keeps URL-parser-ignored characters encoded for later parameter decoding", () => {
    expect(encodeUrlParserIgnoredCharacters("/posts/a\tb\nc\rd")).toBe("/posts/a%09b%0Ac%0Dd");
  });

  describe("parseNextDataPathname", () => {
    const BUILD_ID = "abc123";

    it("extracts the page pathname from a flat route", () => {
      expect(parseNextDataPathname(`/_next/data/${BUILD_ID}/about.json`, BUILD_ID)).toEqual({
        pagePathname: "/about",
      });
    });

    it("preserves locale prefix (handled by downstream i18n resolver)", () => {
      expect(parseNextDataPathname(`/_next/data/${BUILD_ID}/en/about.json`, BUILD_ID)).toEqual({
        pagePathname: "/en/about",
      });
    });

    it("preserves nested segments", () => {
      expect(parseNextDataPathname(`/_next/data/${BUILD_ID}/blog/post-1.json`, BUILD_ID)).toEqual({
        pagePathname: "/blog/post-1",
      });
    });

    it("denormalizes `index` to `/`", () => {
      expect(parseNextDataPathname(`/_next/data/${BUILD_ID}/index.json`, BUILD_ID)).toEqual({
        pagePathname: "/",
      });
    });

    // Ported from Next.js's `denormalizePagePath`: only the root `index` and
    // the encoder's leading `index/` segment are rewritten. Next.js 16.2.7
    // renders `/blog/[slug]` with `slug: "index"` for `blog/index.json`.
    // https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/shared/lib/page-path/denormalize-page-path.ts
    it.each([
      ["blog/index", "/blog/index"],
      ["en/index", "/en/index"],
      ["index/index", "/index"],
      ["index/index/foo", "/index/foo"],
      ["index/foo", "/foo"],
      ["index/[slug]", "/index/[slug]"],
    ])("resolves the asset path %s to the page %s", (assetPath, pagePathname) => {
      expect(parseNextDataPathname(`/_next/data/${BUILD_ID}/${assetPath}.json`, BUILD_ID)).toEqual({
        pagePathname,
      });
    });

    // Next.js tests an interception marker's intercepted route for a dynamic
    // segment, and throws (500) on an invalid one. Observed on Next.js 16.2.7.
    it.each([
      ["index/(.)[slug]", "/index/(.)[slug]"],
      ["index/(...)[slug]", "/index/(...)[slug]"],
      ["index/(..)[slug]", "/index/(..)[slug]"],
      ["index/(...)x", "/(...)x"],
      ["index/(group)/(.)[slug]", "/index/(group)/(.)[slug]"],
    ])(
      "resolves the interception-marked asset path %s to the page %s",
      (assetPath, pagePathname) => {
        expect(
          parseNextDataPathname(`/_next/data/${BUILD_ID}/${assetPath}.json`, BUILD_ID),
        ).toEqual({
          pagePathname,
        });
      },
    );

    it.each(["index/(.)", "index/(..)(..)x"])(
      "does not resolve the invalid interception route %s",
      (assetPath) => {
        expect(
          parseNextDataPathname(`/_next/data/${BUILD_ID}/${assetPath}.json`, BUILD_ID),
        ).toBeNull();
      },
    );

    it("round-trips encoded page paths that contain index segments", () => {
      for (const pagePathname of ["/", "/index", "/index/foo", "/blog/index", "/fr/blog/index"]) {
        expect(parseNextDataPathname(buildPagesDataPath(BUILD_ID, pagePathname), BUILD_ID)).toEqual(
          { pagePathname },
        );
      }
    });

    it("returns null for a mismatched buildId", () => {
      expect(parseNextDataPathname(`/_next/data/other-build/about.json`, BUILD_ID)).toBeNull();
    });

    it("returns null when the prefix is missing the trailing slash", () => {
      expect(parseNextDataPathname(`/_next/data/${BUILD_ID}.json`, BUILD_ID)).toBeNull();
    });

    it("returns null for empty page segment", () => {
      expect(parseNextDataPathname(`/_next/data/${BUILD_ID}/.json`, BUILD_ID)).toBeNull();
    });

    it("returns null when stripping `.json` leaves a dot segment", () => {
      for (const page of [
        "blog/...json",
        "blog/..json",
        "...json",
        "blog/%2E%2e.json",
        "blog/.%2e.json",
      ]) {
        expect(parseNextDataPathname(`/_next/data/${BUILD_ID}/${page}`, BUILD_ID), page).toBeNull();
      }
      expect(nextDataMiddlewareMatchPathname("/_next/data/stale-id/dashboard/...json")).toBeNull();
      expect(parseNextDataPathname(`/_next/data/${BUILD_ID}/blog/....json`, BUILD_ID)).toEqual({
        pagePathname: "/blog/...",
      });
    });

    it("returns null for non-_next/data paths", () => {
      expect(parseNextDataPathname("/about", BUILD_ID)).toBeNull();
      expect(parseNextDataPathname("/_next/static/x.json", BUILD_ID)).toBeNull();
    });

    it("returns null when buildId is empty", () => {
      expect(parseNextDataPathname(`/_next/data/abc/about.json`, "")).toBeNull();
    });
  });

  describe("buildMiddlewarePrefetchSkipResponse", () => {
    // Ported from Next.js: packages/next/src/server/base-server.ts
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/base-server.ts
    it("returns the middleware prefetch bail protocol for non-SSG data routes", async () => {
      const res = buildMiddlewarePrefetchSkipResponse("/ssr");

      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("application/json");
      expect(res.headers.get("x-matched-path")).toBe("/ssr");
      expect(res.headers.get("x-middleware-skip")).toBe("1");
      expect(res.headers.get("Cache-Control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(await res.json()).toEqual({});
    });
  });

  describe("normalizePagesDataRequest", () => {
    it("does not add trailingSlash when proxy URL normalization is skipped", () => {
      expect(shouldAddTrailingSlashToPagesDataPath(true, true, true)).toBe(false);
      expect(shouldAddTrailingSlashToPagesDataPath(true, true, false)).toBe(true);
      expect(shouldAddTrailingSlashToPagesDataPath(false, true, false)).toBe(false);
    });

    it("applies trailingSlash to the page URL before middleware sees data requests", () => {
      // Mirrors Next.js middleware-trailing-slash data-request coverage:
      // test/e2e/middleware-trailing-slash/test/index.test.ts.
      const buildId = "abc123";
      const req = new Request(`http://localhost/_next/data/${buildId}/ssr-page.json?x=1`);
      const result = normalizePagesDataRequest(req, buildId, "", true);

      expect(result.isDataReq).toBe(true);
      expect(result.normalizedPathname).toBe("/ssr-page/");
      expect(result.request.url).toBe("http://localhost/ssr-page/?x=1");
    });

    it("preserves the root pathname when trailingSlash is enabled", () => {
      expect(normalizeNextDataPagePathname("/", true)).toBe("/");
    });

    it("recognizes a data URL under basePath while preserving basePath for middleware", () => {
      const buildId = "abc123";
      const req = new Request(`http://localhost/root/_next/data/${buildId}/about.json?x=1`);
      const result = normalizePagesDataRequest(req, buildId, "/root");

      expect(result.isDataReq).toBe(true);
      expect(result.normalizedPathname).toBe("/about");
      expect(result.search).toBe("?x=1");
      expect(result.request.url).toBe("http://localhost/root/about?x=1");
      expect(result.notFoundResponse).toBeNull();
    });

    it("preserves basePath for a page whose first segment equals it", () => {
      const buildId = "abc123";
      const req = new Request(`http://localhost/root/_next/data/${buildId}/root/about.json`);
      const result = normalizePagesDataRequest(req, buildId, "/root");

      expect(result.normalizedPathname).toBe("/root/about");
      expect(result.request.url).toBe("http://localhost/root/root/about");
    });

    it("applies trailingSlash after preserving basePath for middleware", () => {
      const buildId = "abc123";
      const req = new Request(`http://localhost/root/_next/data/${buildId}/about.json?x=1`);
      const result = normalizePagesDataRequest(req, buildId, "/root", true);

      expect(result.isDataReq).toBe(true);
      expect(result.normalizedPathname).toBe("/about/");
      expect(result.request.url).toBe("http://localhost/root/about/?x=1");
    });

    it("preserves an absolute data URL outside the configured basePath", () => {
      const buildId = "abc123";
      const req = new Request(`http://localhost/_next/data/${buildId}/about.json?x=1`);
      const result = normalizePagesDataRequest(req, buildId, "/root");

      expect(result.isDataReq).toBe(true);
      expect(result.normalizedPathname).toBe("/about");
      expect(result.request.url).toBe("http://localhost/about?x=1");
    });

    it("keeps Workers cf metadata on the normalized request", () => {
      const buildId = "abc123";
      const req = new Request(`http://localhost/_next/data/${buildId}/about.json`);
      const cf = { country: "AU" };
      Object.defineProperty(req, "cf", { value: cf, enumerable: true });
      const result = normalizePagesDataRequest(req, buildId);

      expect(result.request.url).toBe("http://localhost/about");
      expect(Reflect.get(result.request, "cf")).toBe(cf);
    });
  });

  describe("buildNextDataNotFoundResponse", () => {
    it("returns a 404 JSON response with empty body", async () => {
      const res = buildNextDataNotFoundResponse();
      expect(res.status).toBe(404);
      expect(res.headers.get("Content-Type")).toBe("application/json");
      // Body is `{}` — clients blindly calling `.json()` won't throw before
      // checking the status code.
      expect(await res.json()).toEqual({});
    });

    it("sets x-nextjs-deployment-id when __VINEXT_DEPLOYMENT_ID is set", async () => {
      const saved = process.env.__VINEXT_DEPLOYMENT_ID;
      process.env.__VINEXT_DEPLOYMENT_ID = "deploy-abc123";
      try {
        const res = buildNextDataNotFoundResponse();
        expect(res.headers.get("x-nextjs-deployment-id")).toBe("deploy-abc123");
      } finally {
        if (saved === undefined) {
          delete process.env.__VINEXT_DEPLOYMENT_ID;
        } else {
          process.env.__VINEXT_DEPLOYMENT_ID = saved;
        }
      }
    });

    it("sets x-nextjs-deployment-id from NEXT_DEPLOYMENT_ID when __VINEXT_DEPLOYMENT_ID is absent", async () => {
      const savedVinext = process.env.__VINEXT_DEPLOYMENT_ID;
      const savedNext = process.env.NEXT_DEPLOYMENT_ID;
      delete process.env.__VINEXT_DEPLOYMENT_ID;
      process.env.NEXT_DEPLOYMENT_ID = "next-deploy-xyz";
      try {
        const res = buildNextDataNotFoundResponse();
        expect(res.headers.get("x-nextjs-deployment-id")).toBe("next-deploy-xyz");
      } finally {
        if (savedVinext === undefined) {
          delete process.env.__VINEXT_DEPLOYMENT_ID;
        } else {
          process.env.__VINEXT_DEPLOYMENT_ID = savedVinext;
        }
        if (savedNext === undefined) {
          delete process.env.NEXT_DEPLOYMENT_ID;
        } else {
          process.env.NEXT_DEPLOYMENT_ID = savedNext;
        }
      }
    });

    it("omits x-nextjs-deployment-id when no deployment env var is set", async () => {
      const savedVinext = process.env.__VINEXT_DEPLOYMENT_ID;
      const savedNext = process.env.NEXT_DEPLOYMENT_ID;
      delete process.env.__VINEXT_DEPLOYMENT_ID;
      delete process.env.NEXT_DEPLOYMENT_ID;
      try {
        const res = buildNextDataNotFoundResponse();
        expect(res.headers.get("x-nextjs-deployment-id")).toBeNull();
      } finally {
        if (savedVinext !== undefined) process.env.__VINEXT_DEPLOYMENT_ID = savedVinext;
        if (savedNext !== undefined) process.env.NEXT_DEPLOYMENT_ID = savedNext;
      }
    });
  });

  // Ported from Next.js's `getNextPathnameInfo` (`parseData`).
  // https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/shared/lib/router/utils/get-next-pathname-info.ts
  describe("nextUrlDataPagePathname", () => {
    it.each([
      ["/_next/data/any-build/about.json", "/about"],
      ["/_next/data/any-build/fr/blog/post.json", "/fr/blog/post"],
      ["/_next/data/any-build/index.json", "/"],
      ["/_next/data/any-build/index/foo.json", "/"],
      ["/_next/data/any-build/blog/index.json", "/blog/index"],
      ["/about", null],
    ])("presents %s as %s", (pathname, expected) => {
      expect(nextUrlDataPagePathname(pathname)).toBe(expected);
    });
  });

  describe("normalizePagesDataRequest — wrong buildId", () => {
    const BUILD_ID = "correct-build-id";

    it("returns a notFoundResponse with x-nextjs-deployment-id when buildId is wrong", async () => {
      const savedId = process.env.__VINEXT_DEPLOYMENT_ID;
      process.env.__VINEXT_DEPLOYMENT_ID = "deploy-skew-guard";
      try {
        const req = new Request("http://localhost/_next/data/stale-build-id/about.json");
        const result = normalizePagesDataRequest(req, BUILD_ID);
        expect(result.isDataReq).toBe(true);
        expect(result.notFoundResponse).not.toBeNull();
        expect(result.notFoundResponse!.status).toBe(404);
        expect(result.notFoundResponse!.headers.get("x-nextjs-deployment-id")).toBe(
          "deploy-skew-guard",
        );
      } finally {
        if (savedId === undefined) {
          delete process.env.__VINEXT_DEPLOYMENT_ID;
        } else {
          process.env.__VINEXT_DEPLOYMENT_ID = savedId;
        }
      }
    });

    it("returns a notFoundResponse with x-nextjs-deployment-id when buildId is null (no build)", async () => {
      const savedId = process.env.__VINEXT_DEPLOYMENT_ID;
      process.env.__VINEXT_DEPLOYMENT_ID = "deploy-null-build";
      try {
        const req = new Request("http://localhost/_next/data/any-build-id/about.json");
        const result = normalizePagesDataRequest(req, null);
        expect(result.notFoundResponse).not.toBeNull();
        expect(result.notFoundResponse!.headers.get("x-nextjs-deployment-id")).toBe(
          "deploy-null-build",
        );
      } finally {
        if (savedId === undefined) {
          delete process.env.__VINEXT_DEPLOYMENT_ID;
        } else {
          process.env.__VINEXT_DEPLOYMENT_ID = savedId;
        }
      }
    });
  });
});
