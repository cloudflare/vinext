import { describe, expect, it } from "vite-plus/test";
import {
  NEXT_REWRITTEN_PATH_HEADER,
  NEXT_REWRITTEN_QUERY_HEADER,
  resolveInterceptingAppPathname,
  resolveRscRewriteHeaders,
} from "../packages/vinext/src/server/app-rsc-rewrite-headers.js";

// Next.js's interception rewrites land on the intercepting route's app path
// with the request's params, after middleware:
// packages/next/src/lib/generate-interception-routes-rewrites.ts
describe("resolveInterceptingAppPathname", () => {
  // test/e2e/app-dir/interception-dynamic-segment-middleware
  it("fills the intercepting page's app path, marker included", () => {
    expect(
      resolveInterceptingAppPathname(["[locale]", "@modal", "(.)[username]", "p", "[id]"], {
        id: "1",
        locale: "en",
        username: "foo",
      }),
    ).toBe("/en/(.)foo/p/1");
  });

  it("drops route groups and slot folders but keeps every marker", () => {
    expect(
      resolveInterceptingAppPathname(["(shop)", "feed", "@modal", "(..)(..)photo", "[id]"], {
        id: "a b",
      }),
    ).toBe("/feed/(..)(..)photo/a%20b");
    expect(resolveInterceptingAppPathname(["@modal", "(...)login"], {})).toBe("/(...)login");
  });

  it("joins catch-all values and drops an empty optional catch-all", () => {
    expect(
      resolveInterceptingAppPathname(["@modal", "(.)docs", "[...slug]"], { slug: ["a", "b/c"] }),
    ).toBe("/(.)docs/a/b%2Fc");
    expect(resolveInterceptingAppPathname(["@modal", "(.)docs", "[[...slug]]"], {})).toBe(
      "/(.)docs",
    );
    // A required param the request lacks names no path.
    expect(resolveInterceptingAppPathname(["@modal", "(.)p", "[id]"], {})).toBeNull();
  });
});

describe("resolveRscRewriteHeaders", () => {
  it("names nothing for a URL routing rendered as requested", () => {
    expect(
      resolveRscRewriteHeaders({
        basePath: "",
        interceptedPathname: null,
        renderedPathAndSearch: "/blog/caf%C3%A9?x=1",
        requestedPathAndSearch: "/blog/caf%C3%A9?x=1",
      }),
    ).toEqual([]);
  });

  it("names a rewrite's pathname with basePath and its query without `?`", () => {
    expect(
      resolveRscRewriteHeaders({
        basePath: "/docs",
        interceptedPathname: null,
        renderedPathAndSearch: "/en/about?lang=en",
        requestedPathAndSearch: "/about",
      }),
    ).toEqual([
      [NEXT_REWRITTEN_PATH_HEADER, "/docs/en/about"],
      [NEXT_REWRITTEN_QUERY_HEADER, "lang=en"],
    ]);
    // A rewrite that changes only the query names only the query.
    expect(
      resolveRscRewriteHeaders({
        basePath: "",
        interceptedPathname: null,
        renderedPathAndSearch: "/search?q=shoes",
        requestedPathAndSearch: "/search",
      }),
    ).toEqual([[NEXT_REWRITTEN_QUERY_HEADER, "q=shoes"]]);
  });

  // vercel/next.js#97953: the interception rewrite after a middleware rewrite
  // stays the final word.
  it("names the intercepting route's path over an earlier middleware rewrite", () => {
    expect(
      resolveRscRewriteHeaders({
        basePath: "",
        interceptedPathname: "/en/(.)foo/p/1",
        renderedPathAndSearch: "/en/foo/p/1",
        requestedPathAndSearch: "/foo/p/1",
      }),
    ).toEqual([[NEXT_REWRITTEN_PATH_HEADER, "/en/(.)foo/p/1"]]);
  });
});
