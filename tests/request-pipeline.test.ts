import { describe, it, expect, vi } from "vite-plus/test";
import {
  basePathRootRedirect,
  canonicalizeRequestPathname,
  canonicalizeRequestUrl,
  canonicalizeRequestUrlPathname,
  cloneRequestWithHeaders,
  cloneRequestWithUrl,
  createStaticFileSignal,
  filterInternalHeaders,
  getRepeatedSlashRedirect,
  guardProtocolRelativeUrl,
  INTERNAL_HEADERS,
  isOpenRedirectShaped,
  hasBasePath,
  stripBasePath,
  stripRequestUrlFragment,
  normalizeTrailingSlash,
  resolvePublicFileRoute,
  sendRepeatedSlashRedirect,
  validateCsrfOrigin,
  validateServerActionPayload,
  processMiddlewareHeaders,
  VINEXT_INTERNAL_HEADERS,
  withRequestHeaders,
} from "../packages/vinext/src/server/request-pipeline.js";
import {
  applyConfigHeadersToHeaderRecord,
  applyConfigHeadersToResponse,
  resolveResponseStageCachePolicy,
} from "../packages/vinext/src/server/config-headers.js";
import {
  VINEXT_CACHEABILITY_PROBE_HEADER,
  VINEXT_CACHEABILITY_PROBE_ROUTE_HEADER,
  VINEXT_EXPECTED_WORKER_VERSION_HEADER,
  VINEXT_MW_CTX_HEADER,
  VINEXT_PRERENDER_CACHE_LIFE_HEADER,
  VINEXT_PRERENDER_LINK_HEADER,
  VINEXT_PRERENDER_REWRITTEN_HEADER,
  VINEXT_PRERENDER_ROUTE_CACHE_CONTROL_HEADER,
  VINEXT_PRERENDER_ROUTE_PARAMS_HEADER,
  VINEXT_PRERENDER_SEGMENT_DATA_HEADER,
  VINEXT_PRERENDER_SPECULATIVE_HEADER,
  VINEXT_REVALIDATED_CACHE_TAG_HEADER,
  VINEXT_REVALIDATE_HOST_HEADER,
  VINEXT_TRACE_BUFFERED_BODY_HEADER,
  VINEXT_TRACE_ERROR_HEADER,
  VINEXT_TRACE_ROUTE_HEADER,
} from "../packages/vinext/src/server/headers.js";
import {
  buildRequestHeadersFromMiddlewareResponse,
  hasMiddlewareRequestHeaderOverrides,
} from "../packages/vinext/src/utils/middleware-request-headers.js";
import { withResponseStageVary } from "../packages/vinext/src/server/response-stage-policy.js";
import { restoreBasePath } from "../packages/vinext/src/utils/base-path.js";
import {
  readStaticFileSignal,
  readStaticFileSignalRequestHeaders,
  restoreStaticFileSignalFromTransport,
  serializeStaticFileSignalForTransport,
} from "../packages/vinext/src/server/static-file-signal.js";

// Ported from the URL boundary used by Next.js request handling: WHATWG URL
// pathname parsing canonicalizes recognized dot segments before routing.
describe("canonicalizeRequestPathname", () => {
  it("canonicalizes literal and percent-encoded dot segments", () => {
    expect(canonicalizeRequestPathname("/%2e/about")).toBe("/about");
    expect(canonicalizeRequestPathname("/x/%2E%2e/old-about")).toBe("/old-about");
    expect(canonicalizeRequestPathname("/docs/.%2e/about")).toBe("/about");
  });

  it("decodes percent-encoded unreserved characters (RFC 3986 section 6.2.2.2)", () => {
    expect(canonicalizeRequestPathname("/%61bout/")).toBe("/about/");
    expect(canonicalizeRequestPathname("/%61%64%6D%69%6E")).toBe("/admin");
    expect(canonicalizeRequestPathname("/a%2Db%2ec%5Fd%7e/%30%39%5A")).toBe("/a-b.c_d~/09Z");
    // A decoded dot segment resolves like a literal one.
    expect(canonicalizeRequestPathname("/x/%2E%2E/%61bout")).toBe("/about");
  });

  it("preserves every reserved, non-ASCII, and double-encoded escape byte-for-byte", () => {
    for (const pathname of [
      "/dynamic/a%2561/b%2Fc",
      "/%2f",
      "/%5c",
      "/%252f",
      "/caf%C3%A9",
      "/caf%c3%a9",
      "/a%3Ab%40c%20d%21%2B",
      "/%2561dmin",
      "/admin%2F..",
    ]) {
      expect(canonicalizeRequestPathname(pathname)).toBe(pathname);
    }
  });

  it("never forms a new escape from a decoded hex digit, so a second pass is a no-op", () => {
    for (const pathname of ["/%%361dmin", "/%6%31dmin", "/x/%2%46"]) {
      expect(canonicalizeRequestPathname(pathname)).toBe(pathname);
    }
    // An escape after a complete one still decodes.
    expect(canonicalizeRequestPathname("/%41%36")).toBe("/A6");
    for (const pathname of ["/%61dmin", "/%%361dmin", "/x/%%32%46", "/%41%36%31", "/%25%36%31"]) {
      const once = canonicalizeRequestPathname(pathname);
      expect(canonicalizeRequestPathname(once)).toBe(once);
    }
  });

  it("preserves the raw query while canonicalizing only the pathname", () => {
    expect(canonicalizeRequestUrlPathname("/x/%2e%2e/about?next=%2e%2e&x=%61")).toBe(
      "/about?next=%2e%2e&x=%61",
    );
  });
});

// ── guardProtocolRelativeUrl ────────────────────────────────────────────

describe("guardProtocolRelativeUrl", () => {
  // Next.js 308s literal `//` and `\` to the collapsed same-origin path
  // (base-server.ts / resolve-routes.ts) instead of 404ing them.
  it("308s // protocol-relative paths to the collapsed path", async () => {
    const res = guardProtocolRelativeUrl("//evil.com", "?a=1");
    expect(res?.status).toBe(308);
    expect(res?.headers.get("location")).toBe("/evil.com?a=1");
    expect(res?.headers.get("refresh")).toBe("0;url=/evil.com?a=1");
    expect(await res?.text()).toBe("/evil.com?a=1");
  });

  it("308s backslash protocol-relative paths to the collapsed path", () => {
    const res = guardProtocolRelativeUrl("/\\evil.com");
    expect(res?.status).toBe(308);
    expect(res?.headers.get("location")).toBe("/evil.com");
  });

  it("308s a bare double slash to the root", () => {
    const res = guardProtocolRelativeUrl("//");
    expect(res?.status).toBe(308);
    expect(res?.headers.get("location")).toBe("/");
  });

  // Regression for VULN-126915 / H1 #3576997: encoded backslash in the
  // leading segment survives segment-wise decoding (the decoder re-encodes
  // `\` back to `%5C`) and is then echoed into a trailing-slash 308 Location
  // header. Browsers percent-decode the Location, and WHATWG URL treats `\`
  // as `/`, so `/\evil.com` resolves as protocol-relative → `http://evil.com/`.
  it("returns 404 for encoded backslash (%5C) protocol-relative paths", () => {
    const res = guardProtocolRelativeUrl("/%5Cevil.com/");
    expect(res).not.toBeNull();
    expect(res!.status).toBe(404);
  });

  it("returns 404 for lowercase encoded backslash (%5c) protocol-relative paths", () => {
    const res = guardProtocolRelativeUrl("/%5cevil.com/");
    expect(res).not.toBeNull();
    expect(res!.status).toBe(404);
  });

  it("returns 404 for encoded forward slash (%2F) in leading segment", () => {
    // /%2F/evil.com decodes to //evil.com which is protocol-relative.
    const res = guardProtocolRelativeUrl("/%2Fevil.com/");
    expect(res).not.toBeNull();
    expect(res!.status).toBe(404);
  });

  it("returns 404 for double-encoded backslash (%5C%5C)", () => {
    const res = guardProtocolRelativeUrl("/%5C%5Cevil.com/");
    expect(res).not.toBeNull();
    expect(res!.status).toBe(404);
  });

  it("returns null for normal paths", () => {
    expect(guardProtocolRelativeUrl("/about")).toBeNull();
    expect(guardProtocolRelativeUrl("/")).toBeNull();
    expect(guardProtocolRelativeUrl("/api/data")).toBeNull();
  });

  it("returns null when % appears after the leading slash but not as a delimiter", () => {
    // /%E4%B8%AD is the UTF-8 encoding of a Chinese character — should pass.
    expect(guardProtocolRelativeUrl("/%E4%B8%AD")).toBeNull();
    // /%61dmin decodes to /admin — a single encoded ASCII char is fine.
    expect(guardProtocolRelativeUrl("/%61dmin")).toBeNull();
  });

  it("returns null for encoded delimiters that appear after the first segment", () => {
    // Only the leading-segment shape matters for open redirects. An encoded
    // backslash elsewhere in the path is a legitimate (if unusual) route.
    expect(guardProtocolRelativeUrl("/foo/%5Cbar")).toBeNull();
    expect(guardProtocolRelativeUrl("/foo%5Cbar")).toBeNull();
  });

  it("returns null for malformed percent-encoding (defers to decode error path)", () => {
    // `/%E0%A4%A` is malformed but the guard should not 404 it — the
    // downstream decode will return 400 Bad Request, which is more accurate.
    expect(guardProtocolRelativeUrl("/%E0%A4%A")).toBeNull();
  });
});

// ── getRepeatedSlashRedirect ────────────────────────────────────────────

describe("getRepeatedSlashRedirect", () => {
  const locationOf = (rawUrl: string) => {
    const redirect = getRepeatedSlashRedirect(rawUrl);
    return redirect === null ? null : redirect.status === 404 ? 404 : redirect.location;
  };

  // Expected values observed against `next start` (Next.js 16.2.7).
  it.each([
    ["//", "/"],
    ["//?a=1", "/?a=1"],
    ["//?", "/"],
    ["//??next=1", "/"],
    ["//?a=1?b=2", "/?a=1?b=2"],
    ["/a//?&x", "/a/?&x"],
    ["///", "/"],
    ["/\\", "/"],
    ["//evil.com", "/evil.com"],
    ["///evil.com", "/evil.com"],
    ["/\\evil.com", "/evil.com"],
    ["/\\\\evil.com", "/evil.com"],
    ["/\\/evil.com", "/evil.com"],
    ["/about//", "/about/"],
    ["/about//?x=1//y", "/about/?x=1//y"],
    ["/docs//", "/docs/"],
    ["//docs/about", "/docs/about"],
    ["/a/..//b", "/b"],
    ["/safe/%2e%2e//admin", "/admin"],
    ['/foo//?q="x"', "/foo/?q=%22x%22"],
    ["/a//b#frag", "/a/b#frag"],
    ["/..//evil.com", "/evil.com"],
    ["/.//evil.com", "/evil.com"],
    ["/_next//static/x.js", "/_next/static/x.js"],
  ])("%s → 308 %s", (rawUrl, expected) => {
    expect(getRepeatedSlashRedirect(rawUrl)).toEqual({ status: 308, location: expected });
  });

  // Next.js 308s these to a Location that starts with an encoded slash or
  // backslash; vinext answers 404 directly instead of echoing or routing it.
  it.each(["/%2F//evil.com", "//%2Fevil.com", "//%5Cevil.com", "/.//%2Fevil.com", "/a/..//%5C"])(
    "%s → 404",
    (rawUrl) => {
      expect(getRepeatedSlashRedirect(rawUrl)).toEqual({ status: 404 });
    },
  );

  it("never returns a protocol-relative or cross-origin Location", () => {
    const prefixes = ["", "/", "//", "/\\", "\\/", "\\\\", "/./", "/.//", "/../", "/a/../"];
    const middles = ["", "/", "\\", "//", "\\\\", "%2F", "%5C", "%2f", "%5c", "\t", "\n"];
    for (const prefix of prefixes) {
      for (const middle of middles) {
        for (const suffix of ["evil.com", "/evil.com", "\\evil.com", "evil.com/?q=//x"]) {
          const location = locationOf(`${prefix}${middle}${suffix}`);
          if (location === null || location === 404) continue;
          expect(location.startsWith("/")).toBe(true);
          expect(isOpenRedirectShaped(location)).toBe(false);
          expect(new URL(location, "https://victim.example").origin).toBe("https://victim.example");
        }
      }
    }
  });

  it("leaves paths without literal repeated slashes or backslashes alone", () => {
    expect(getRepeatedSlashRedirect("/")).toBeNull();
    expect(getRepeatedSlashRedirect("/about/")).toBeNull();
    expect(getRepeatedSlashRedirect("/about?next=//evil.com")).toBeNull();
    expect(getRepeatedSlashRedirect("/%2F")).toBeNull();
    expect(getRepeatedSlashRedirect("/%5C")).toBeNull();
    expect(getRepeatedSlashRedirect("/%2F/evil.com")).toBeNull();
    expect(getRepeatedSlashRedirect("/%5C%5Cevil.com")).toBeNull();
  });

  it("answers non-origin-form request targets with a 404", () => {
    expect(getRepeatedSlashRedirect("http://evil.com//x")).toEqual({ status: 404 });
    expect(getRepeatedSlashRedirect("http://evil.com/x")).toEqual({ status: 404 });
    expect(getRepeatedSlashRedirect("\\/evil.com")).toEqual({ status: 404 });
    expect(getRepeatedSlashRedirect("*")).toEqual({ status: 404 });
  });

  it("matches WHATWG URL parsing, which strips tabs and newlines first", () => {
    // Node rejects raw tabs/newlines in the request target with a 400; Worker
    // and Request-based entries see the URL after the parser has stripped them.
    const url = new URL("http://victim.example//\tevil.com");
    expect(url.pathname).toBe("//evil.com");
    expect(locationOf(url.pathname)).toBe("/evil.com");
  });

  it("sends the same answers on a Node response", () => {
    const sent: unknown[] = [];
    const res = {
      writeHead: (status: number, headers?: Record<string, string>) => sent.push(status, headers),
      end: (body: string) => sent.push(body),
    };
    expect(sendRepeatedSlashRedirect("/about", res)).toBe(false);
    expect(sendRepeatedSlashRedirect("//?a=1", res)).toBe(true);
    expect(sendRepeatedSlashRedirect("/.//%2Fevil.com", res)).toBe(true);
    expect(sent).toEqual([
      308,
      { Location: "/?a=1", Refresh: "0;url=/?a=1" },
      "/?a=1",
      404,
      undefined,
      "This page could not be found",
    ]);
  });
});

// ── isOpenRedirectShaped ────────────────────────────────────────────────

describe("isOpenRedirectShaped", () => {
  it("detects literal protocol-relative forms", () => {
    expect(isOpenRedirectShaped("//evil.com")).toBe(true);
    expect(isOpenRedirectShaped("/\\evil.com")).toBe(true);
  });

  it("detects percent-encoded delimiter forms", () => {
    expect(isOpenRedirectShaped("/%5Cevil.com")).toBe(true);
    expect(isOpenRedirectShaped("/%5cevil.com")).toBe(true);
    expect(isOpenRedirectShaped("/%2Fevil.com")).toBe(true);
    expect(isOpenRedirectShaped("/%2fevil.com")).toBe(true);
  });

  it("returns false for paths that don't start with /", () => {
    expect(isOpenRedirectShaped("evil.com")).toBe(false);
    expect(isOpenRedirectShaped("")).toBe(false);
  });

  it("returns false for safe paths", () => {
    expect(isOpenRedirectShaped("/")).toBe(false);
    expect(isOpenRedirectShaped("/about")).toBe(false);
    expect(isOpenRedirectShaped("/api/users")).toBe(false);
    expect(isOpenRedirectShaped("/%61dmin")).toBe(false);
  });

  it("detects bare double-slash forms", () => {
    // A same-origin `http://host//` must not be relativized to `Location: //`.
    expect(isOpenRedirectShaped("//")).toBe(true);
    expect(isOpenRedirectShaped("/\\")).toBe(true);
    expect(isOpenRedirectShaped("/%2F")).toBe(true);
    expect(isOpenRedirectShaped("/%5c")).toBe(true);
  });
});

// ── stripBasePath ───────────────────────────────────────────────────────

describe("hasBasePath", () => {
  it("matches exact basePath and basePath-prefixed descendants only", () => {
    expect(hasBasePath("/app", "/app")).toBe(true);
    expect(hasBasePath("/app/about", "/app")).toBe(true);
    expect(hasBasePath("/application/about", "/app")).toBe(false);
    expect(hasBasePath("/app2", "/app")).toBe(false);
  });

  it("handles nested basePath segments", () => {
    expect(hasBasePath("/docs/v2", "/docs/v2")).toBe(true);
    expect(hasBasePath("/docs/v2/guide", "/docs/v2")).toBe(true);
    expect(hasBasePath("/docs/v20", "/docs/v2")).toBe(false);
  });
});

describe("restoreBasePath", () => {
  it("re-adds the basePath even when the stripped pathname starts with it", () => {
    expect(restoreBasePath("/docs/about", "/docs")).toBe("/docs/docs/about");
    expect(restoreBasePath("/about", "/docs")).toBe("/docs/about");
  });

  it("restores the stripped root as the bare basePath", () => {
    expect(restoreBasePath("/", "/docs")).toBe("/docs");
  });

  it("returns pathname unchanged when basePath is empty", () => {
    expect(restoreBasePath("/about", "")).toBe("/about");
  });
});

describe("stripBasePath", () => {
  it("strips basePath prefix from pathname", () => {
    expect(stripBasePath("/docs/about", "/docs")).toBe("/about");
  });

  it("returns / when pathname equals basePath", () => {
    expect(stripBasePath("/docs", "/docs")).toBe("/");
  });

  it("strips when the next character is a path separator", () => {
    expect(stripBasePath("/docs/about/team", "/docs")).toBe("/about/team");
  });

  it("returns pathname unchanged when basePath is empty", () => {
    expect(stripBasePath("/about", "")).toBe("/about");
  });

  it("returns pathname unchanged when it doesn't start with basePath", () => {
    expect(stripBasePath("/other/page", "/docs")).toBe("/other/page");
  });

  it("does not strip when pathname only shares a string prefix with basePath", () => {
    expect(stripBasePath("/application/about", "/app")).toBe("/application/about");
    expect(stripBasePath("/app2", "/app")).toBe("/app2");
    expect(stripBasePath("/apple", "/app")).toBe("/apple");
  });
});

// ── config headers ──────────────────────────────────────────────────────

describe("applyConfigHeadersToResponse", () => {
  it("matches against the original request context and preserves middleware response precedence", () => {
    const response = new Response("ok", {
      headers: {
        "x-middleware": "winner",
        vary: "RSC",
      },
    });
    const request = new Request("https://example.com/about?preview=1", {
      headers: {
        cookie: "mode=preview",
        "x-enable-header": "yes",
      },
    });

    applyConfigHeadersToResponse(response.headers, {
      configHeaders: [
        {
          source: "/about",
          has: [
            { type: "header", key: "x-enable-header", value: "yes" },
            { type: "cookie", key: "mode", value: "preview" },
            { type: "query", key: "preview", value: "1" },
          ],
          headers: [
            { key: "x-middleware", value: "config-loses" },
            { key: "x-added", value: "config" },
            { key: "vary", value: "Accept" },
            { key: "set-cookie", value: "from=config; Path=/" },
          ],
        },
      ],
      pathname: "/about",
      requestContext: {
        headers: request.headers,
        cookies: { mode: "preview" },
        query: new URL(request.url).searchParams,
        host: "example.com",
      },
    });

    expect(response.headers.get("x-middleware")).toBe("winner");
    expect(response.headers.get("x-added")).toBe("config");
    expect(response.headers.get("vary")).toBe("RSC, Accept");
    expect(response.headers.get("set-cookie")).toBe("from=config; Path=/");
  });

  // Next.js stages config headers before middleware: config cookies precede
  // the response's own, and middleware's Set-Cookie replaces them.
  it.each([
    { middlewareHeaders: undefined, cookies: ["config=1; Path=/", "handler=1; Path=/"] },
    {
      middlewareHeaders: new Headers({ "set-cookie": "" }),
      cookies: ["config=1; Path=/", "handler=1; Path=/"],
    },
    {
      middlewareHeaders: new Headers({ "set-cookie": "mw=1; Path=/" }),
      cookies: ["handler=1; Path=/"],
    },
  ])(
    "orders config Set-Cookie like Next.js (middleware cookie: $middlewareHeaders)",
    ({ middlewareHeaders, cookies }) => {
      const headers = new Headers({ "set-cookie": "handler=1; Path=/" });

      applyConfigHeadersToResponse(headers, {
        configHeaders: [
          { source: "/about", headers: [{ key: "Set-Cookie", value: "config=1; Path=/" }] },
        ],
        middlewareHeaders,
        pathname: "/about",
        requestContext: {
          headers: new Headers(),
          cookies: {},
          query: new URLSearchParams(),
          host: "example.com",
        },
      });

      expect(headers.getSetCookie()).toEqual(cookies);
    },
  );
});

describe("applyConfigHeadersToResponse Route Handler collisions", () => {
  // Next.js send-response.ts copies a Node Route Handler's header only where
  // config left none, appending its challenges and Vary; the edge runtime
  // appends all. Middleware headers and cache policy keep their rules.
  const applyCollidingConfig = (
    headers: Headers,
    routeHandlerRuntime: "node" | "edge" | undefined,
  ): void =>
    applyConfigHeadersToResponse(headers, {
      configHeaders: [
        {
          source: "/about",
          headers: [
            { key: "X-Collision", value: "config" },
            { key: "WWW-Authenticate", value: "Bearer realm=config" },
            { key: "X-Middleware", value: "config" },
            { key: "x-nextjs-cache", value: "config" },
            { key: "Cache-Control", value: "private, no-store" },
            { key: "Vary", value: "X-Config" },
            { key: "Vary", value: "X-Config-2" },
          ],
        },
      ],
      middlewareHeaders: new Headers({ "x-middleware": "middleware" }),
      overwriteExisting: new Set<string>(),
      pathname: "/about",
      requestContext: {
        headers: new Headers(),
        cookies: {},
        query: new URLSearchParams(),
        host: "example.com",
      },
      routeHandlerRuntime,
    });

  it.each([
    {
      runtime: undefined,
      expected: {
        "x-collision": "handler",
        "www-authenticate": "Basic realm=handler",
        "x-nextjs-cache": "handler",
        vary: "X-Handler, X-Config, X-Config-2",
      },
    },
    {
      runtime: "node" as const,
      expected: {
        "x-collision": "config",
        "www-authenticate": "Bearer realm=config, Basic realm=handler",
        "x-nextjs-cache": "config",
        vary: "X-Config, X-Config-2, X-Handler",
      },
    },
    {
      runtime: "edge" as const,
      expected: {
        "x-collision": "config, handler",
        "www-authenticate": "Bearer realm=config, Basic realm=handler",
        "x-nextjs-cache": "config, handler",
        vary: "X-Config, X-Config-2, X-Handler",
      },
    },
  ])("merges handler headers for runtime $runtime", ({ runtime, expected }) => {
    const headers = new Headers({
      "cache-control": "public, max-age=60",
      vary: "X-Handler",
      "www-authenticate": "Basic realm=handler",
      "x-collision": "handler",
      "x-middleware": "middleware",
      "x-nextjs-cache": "handler",
    });

    applyCollidingConfig(headers, runtime);

    expect(Object.fromEntries(headers)).toEqual({
      ...expected,
      "cache-control": "public, max-age=60",
      "x-middleware": "middleware",
    });
  });

  // Next.js NodeNextResponse.appendHeader() skips a value already present.
  it.each(["node" as const, "edge" as const])(
    "keeps one copy of a value config and the handler share for runtime %s",
    (runtime) => {
      const headers = new Headers({
        "www-authenticate": "Bearer realm=config",
        "x-collision": "config",
      });

      applyCollidingConfig(headers, runtime);

      expect(headers.get("www-authenticate")).toBe("Bearer realm=config");
      expect(headers.get("x-collision")).toBe("config");
    },
  );

  // Next.js sets x-nextjs-cache over config on the responses its cache manages.
  it.each(["node" as const, "edge" as const])(
    "keeps a cache-managed x-nextjs-cache for runtime %s",
    (runtime) => {
      const headers = new Headers({ "x-nextjs-cache": "MISS", "x-vinext-cache": "MISS" });

      applyCollidingConfig(headers, runtime);

      expect(headers.get("x-nextjs-cache")).toBe("MISS");
      expect(headers.get("x-vinext-cache")).toBe("MISS");
    },
  );
});

describe("response-stage config policy", () => {
  it("carries only matched positive cache policy and Vary fields", () => {
    const request = new Request("https://example.com/about", {
      headers: { "x-enable-cache": "yes" },
    });

    expect(
      resolveResponseStageCachePolicy({
        configHeaders: [
          {
            source: "/about",
            has: [{ type: "header", key: "x-enable-cache", value: "yes" }],
            headers: [
              { key: "Cache-Control", value: "s-maxage=60" },
              { key: "Vary", value: "Accept" },
              { key: "X-Unrelated", value: "outer-only" },
            ],
          },
        ],
        pathname: "/about",
        requestContext: {
          headers: request.headers,
          cookies: {},
          query: new URLSearchParams(),
          host: "example.com",
        },
      }),
    ).toEqual([
      ["Cache-Control", "s-maxage=60"],
      ["Vary", "Accept"],
    ]);
  });

  it("replaces transported Vary fields with their merged effective value", () => {
    expect(
      withResponseStageVary(
        [
          ["Cache-Control", "s-maxage=60"],
          ["Vary", "Accept"],
        ],
        "RSC, Accept",
      ),
    ).toEqual([
      ["Cache-Control", "s-maxage=60"],
      ["Vary", "Accept, RSC"],
    ]);
  });
});

describe("applyConfigHeadersToHeaderRecord", () => {
  it("adds config headers into the early response header record without overwriting middleware", () => {
    const headers: Record<string, string | string[]> = {
      "x-middleware": "winner",
      vary: "RSC",
      "set-cookie": ["mw=1; Path=/"],
    };

    applyConfigHeadersToHeaderRecord(headers, {
      configHeaders: [
        {
          source: "/logo.svg",
          headers: [
            { key: "x-middleware", value: "config-loses" },
            { key: "x-added", value: "config" },
            { key: "vary", value: "Accept" },
            { key: "set-cookie", value: "cfg=1; Path=/" },
          ],
        },
      ],
      pathname: "/logo.svg",
      requestContext: {
        headers: new Headers(),
        cookies: {},
        query: new URLSearchParams(),
        host: "example.com",
      },
    });

    expect(headers["x-middleware"]).toBe("winner");
    expect(headers["x-added"]).toBe("config");
    expect(headers.vary).toBe("RSC, Accept");
    // Next.js drops a config Set-Cookie when middleware sets its own.
    expect(headers["set-cookie"]).toEqual(["mw=1; Path=/"]);
  });
});

// ── public file routing ─────────────────────────────────────────────────

describe("resolvePublicFileRoute", () => {
  it("signals GET public files and preserves middleware headers/status", () => {
    const response = resolvePublicFileRoute({
      pathname: "/logo.svg",
      middlewareContext: {
        headers: new Headers({
          "content-encoding": "gzip",
          "content-length": "999",
          "content-type": "application/wrong",
          "transfer-encoding": "chunked",
          "x-from-middleware": "1",
        }),
        status: 203,
      },
      publicFiles: new Set(["/logo.svg"]),
      request: new Request("https://example.com/logo.svg"),
    });

    expect(response).not.toBeNull();
    expect(response!.status).toBe(203);
    expect(readStaticFileSignal(response!)).toBe("/logo.svg");
    expect(response!.headers.get("x-vinext-static-file")).toBeNull();
    expect(response!.headers.get("x-from-middleware")).toBe("1");
  });

  it("carries middleware's request header overrides through the stage transport", async () => {
    const cookie = "session=" + "x".repeat(4096);
    const request = new Request("https://example.com/video.mp4", {
      headers: { accept: "*/*", cookie, "if-none-match": '"original"', range: "bytes=0-1" },
    });
    const response = resolvePublicFileRoute({
      pathname: "/video.mp4",
      middlewareContext: {
        headers: new Headers({ "x-from-middleware": "1" }),
        // NextResponse.next({ request: { headers } }) with Range deleted.
        requestHeaders: new Headers({
          "x-middleware-override-headers": "accept,cookie,if-none-match",
          "x-middleware-request-accept": "video/*",
          "x-middleware-request-cookie": cookie,
          "x-middleware-request-if-none-match": '"replaced"',
        }),
        status: null,
      },
      publicFiles: new Set(["/video.mp4"]),
      request,
    });

    const expected = { accept: "video/*", cookie, "if-none-match": '"replaced"' };
    expect(Object.fromEntries(readStaticFileSignalRequestHeaders(response!)!)).toEqual(expected);
    const serialized = serializeStaticFileSignalForTransport(response!, "token");
    // The headers travel in the body, so the large cookie adds nothing to the
    // transport's response headers.
    expect([...serialized.headers].join("").length).toBeLessThan(200);
    const restored = await restoreStaticFileSignalFromTransport(serialized, "token");
    expect(readStaticFileSignal(restored)).toBe("/video.mp4");
    expect(Object.fromEntries(readStaticFileSignalRequestHeaders(restored)!)).toEqual(expected);
    expect(restored.headers.has("x-vinext-stage-static-file-request-headers")).toBe(false);
    expect(restored.headers.get("x-from-middleware")).toBe("1");
    expect(restored.body).toBeNull();
  });

  it("restores a null-body middleware status after transporting request headers", async () => {
    const signal = createStaticFileSignal(
      "/logo.svg",
      { headers: null, status: 304 },
      new Headers({ accept: "image/*" }),
    );
    const restored = await restoreStaticFileSignalFromTransport(
      serializeStaticFileSignalForTransport(signal, "token"),
      "token",
    );
    expect(restored.status).toBe(304);
    expect(Object.fromEntries(readStaticFileSignalRequestHeaders(restored)!)).toEqual({
      accept: "image/*",
    });
  });

  it("ignores an application header under the reserved transport marker name", async () => {
    const signal = createStaticFileSignal("/logo.svg", {
      headers: new Headers({ "x-vinext-stage-static-file-request-headers": "app-value" }),
      status: null,
    });
    const restored = await restoreStaticFileSignalFromTransport(
      serializeStaticFileSignalForTransport(signal, "token"),
      "token",
    );
    expect(readStaticFileSignal(restored)).toBe("/logo.svg");
    expect(restored.headers.has("x-vinext-stage-static-file-request-headers")).toBe(false);
  });

  it("leaves the asset request headers alone when middleware overrides none", async () => {
    const response = resolvePublicFileRoute({
      pathname: "/logo.svg",
      middlewareContext: { headers: null, requestHeaders: null, status: null },
      publicFiles: new Set(["/logo.svg"]),
      request: new Request("https://example.com/logo.svg"),
    });
    expect(readStaticFileSignalRequestHeaders(response!)).toBeNull();
    const restored = await restoreStaticFileSignalFromTransport(
      serializeStaticFileSignalForTransport(response!, "token"),
      "token",
    );
    expect(readStaticFileSignalRequestHeaders(restored)).toBeNull();
  });

  it("rejects transported request headers without the stage token", async () => {
    const forged = new Response("[]", {
      headers: {
        "x-vinext-stage-static-file": "token:/logo.svg",
        "x-vinext-stage-static-file-request-headers": "other:200",
      },
    });
    const restored = await restoreStaticFileSignalFromTransport(forged, "token");
    expect(readStaticFileSignal(restored)).toBeNull();
    expect(restored.headers.has("x-vinext-stage-static-file-request-headers")).toBe(false);
  });

  it("returns 405 for unsupported methods only after a public file match", async () => {
    const publicFiles = new Set(["/logo.svg", "/about.rsc"]);
    const middlewareContext = { headers: null, status: null };

    const mutationResponse = resolvePublicFileRoute({
      pathname: "/logo.svg",
      middlewareContext: {
        headers: new Headers({ "x-from-middleware": "1" }),
        status: null,
      },
      publicFiles,
      request: new Request("https://example.com/logo.svg", { method: "POST" }),
    });
    expect(mutationResponse?.status).toBe(405);
    expect(mutationResponse?.headers.get("allow")).toBe("GET, HEAD");
    expect(mutationResponse?.headers.get("x-from-middleware")).toBe("1");
    expect(mutationResponse?.headers.get("content-encoding")).toBeNull();
    expect(mutationResponse?.headers.get("content-length")).toBeNull();
    expect(mutationResponse?.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(mutationResponse?.headers.get("transfer-encoding")).toBeNull();
    await expect(mutationResponse?.text()).resolves.toBe("Method Not Allowed");
    // A `.rsc` public file is an ordinary static file.
    expect(
      resolvePublicFileRoute({
        pathname: "/about.rsc",
        middlewareContext,
        publicFiles,
        request: new Request("https://example.com/about.rsc"),
      }),
    ).not.toBeNull();
    expect(
      resolvePublicFileRoute({
        pathname: "/missing.svg",
        middlewareContext,
        publicFiles,
        request: new Request("https://example.com/missing.svg"),
      }),
    ).toBeNull();
  });

  // Next.js drops one trailing slash before it looks a public file up
  // (packages/next/src/server/lib/router-utils/filesystem.ts), which a
  // request reaches with skipTrailingSlashRedirect.
  it("signals a public file for a pathname with a trailing slash", () => {
    const response = resolvePublicFileRoute({
      pathname: "/logo.svg/",
      middlewareContext: { headers: null, status: null },
      publicFiles: new Set(["/logo.svg"]),
      request: new Request("https://example.com/logo.svg/"),
    });

    expect(readStaticFileSignal(response!)).toBe("/logo.svg");
  });

  it("matches encoded request pathnames against decoded public-file keys", () => {
    const response = resolvePublicFileRoute({
      pathname: "/hello%20copy.txt",
      middlewareContext: { headers: null, status: null },
      publicFiles: new Set(["/hello copy.txt"]),
      request: new Request("https://example.com/hello%20copy.txt", { method: "POST" }),
    });

    expect(response?.status).toBe(405);
    expect(response?.headers.get("allow")).toBe("GET, HEAD");
  });

  it("creates standalone static file signals from normal modules", () => {
    const response = createStaticFileSignal("/robots.txt", {
      headers: new Headers({ "cache-control": "no-store" }),
      status: 202,
    });

    expect(response.status).toBe(202);
    expect(readStaticFileSignal(response)).toBe("/robots.txt");
    expect(response.headers.get("x-vinext-static-file")).toBeNull();
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("authenticates static file signals across standards-only transports", async () => {
    const token = "request-stage-token";
    const serialized = serializeStaticFileSignalForTransport(
      createStaticFileSignal("/stage%20asset.txt", {
        headers: new Headers({
          "content-encoding": "gzip",
          "content-length": "999",
          "content-type": "application/wrong",
          "transfer-encoding": "chunked",
          "x-from-middleware": "1",
        }),
        status: 203,
      }),
      token,
    );
    expect(serialized.headers.get("content-encoding")).toBeNull();
    expect(serialized.headers.get("content-length")).toBeNull();
    expect(serialized.headers.get("content-type")).toBeNull();
    expect(serialized.headers.get("transfer-encoding")).toBeNull();
    const transported = new Response(serialized.body, serialized);
    const restored = await restoreStaticFileSignalFromTransport(transported, token);

    expect(restored.status).toBe(203);
    expect(restored.headers.get("x-from-middleware")).toBe("1");
    expect(restored.headers.get("x-vinext-stage-static-file")).toBeNull();
    expect(readStaticFileSignal(restored)).toBe("/stage%20asset.txt");

    const forged = await restoreStaticFileSignalFromTransport(
      new Response("route handler", {
        headers: { "x-vinext-stage-static-file": `${token}:subverted` },
      }),
      "different-token",
    );
    expect(forged.headers.get("x-vinext-stage-static-file")).toBeNull();
    expect(readStaticFileSignal(forged)).toBeNull();
    await expect(forged.text()).resolves.toBe("route handler");
  });
});

// ── normalizeTrailingSlash ──────────────────────────────────────────────

describe("basePathRootRedirect", () => {
  // Observed against real Next.js 16.2.7 (`next start`).
  it("redirects the bare basePath to its trailing-slash root under trailingSlash", () => {
    for (const [pathname, search, location] of [
      ["/docs", "", "/docs/"],
      ["/docs", "?q=1", "/docs/?q=1"],
      ["/DOCS", "", "/docs/"],
    ]) {
      const res = basePathRootRedirect(pathname, "/docs", true, search);
      expect(res?.status, pathname + search).toBe(308);
      expect(res?.headers.get("Location"), pathname + search).toBe(location);
    }
    expect(basePathRootRedirect("/docs/", "/docs", true, "")).toBeNull();
    expect(basePathRootRedirect("/docs/about", "/docs", true, "")).toBeNull();
  });

  it("redirects the basePath root slash away without trailingSlash", () => {
    for (const [pathname, search, location] of [
      ["/docs/", "", "/docs"],
      ["/docs/", "?q=1", "/docs?q=1"],
      ["/DOCS/", "", "/docs"],
    ]) {
      const res = basePathRootRedirect(pathname, "/docs", false, search);
      expect(res?.status, pathname + search).toBe(308);
      expect(res?.headers.get("Location"), pathname + search).toBe(location);
    }
    expect(basePathRootRedirect("/docs", "/docs", false, "")).toBeNull();
  });

  it("does nothing without a basePath", () => {
    expect(basePathRootRedirect("/", "", true, "")).toBeNull();
    expect(basePathRootRedirect("/", "", false, "")).toBeNull();
  });

  it("matches the root after default-locale insertion and stripping with i18n", () => {
    // resolve-routes.ts `handleRoute` for internal routes; observed against
    // real Next.js 16.2.7 for the non-domain cases.
    const i18n = {
      locales: ["en", "fr"],
      defaultLocale: "en",
      domains: [{ domain: "example.fr", defaultLocale: "fr" }],
    };
    const redirect = (pathname: string, trailingSlash: boolean, hostname = "example.com") =>
      basePathRootRedirect(pathname, "/docs", trailingSlash, "", { i18n, hostname })?.headers.get(
        "Location",
      ) ?? null;

    // trailingSlash: the bare basePath and its default-locale root redirect.
    expect(redirect("/docs", true)).toBe("/docs/");
    expect(redirect("/docs/en", true)).toBe("/docs/");
    expect(redirect("/docs/EN", true)).toBe("/docs/");
    expect(redirect("/docs/fr", true)).toBeNull();
    expect(redirect("/docs/fr", true, "example.fr")).toBe("/docs/");
    expect(redirect("/docs/en", true, "example.fr")).toBeNull();
    expect(redirect("/DOCS/en", true)).toBeNull();
    // No trailingSlash: only a basePath spelled in another case still matches.
    expect(redirect("/docs/", false)).toBeNull();
    expect(redirect("/DOCS/", false)).toBe("/docs");
  });

  it("also matches the trailing default-locale root under skipProxyUrlNormalize", () => {
    // resolve-routes.ts `maybeAddTrailingSlash` does not restore the slash, so
    // real Next.js 16.2.7 redirects `/docs/en/` too.
    const i18n = { locales: ["en", "fr"], defaultLocale: "en" };
    const redirect = (pathname: string, skipProxyUrlNormalize: boolean) =>
      basePathRootRedirect(pathname, "/docs", true, "?q=1", {
        i18n,
        skipProxyUrlNormalize,
      })?.headers.get("Location") ?? null;

    expect(redirect("/docs/en/", true)).toBe("/docs/?q=1");
    expect(redirect("/docs/en", true)).toBe("/docs/?q=1");
    expect(redirect("/docs/fr/", true)).toBeNull();
    expect(redirect("/docs/en/", false)).toBeNull();
    // Next.js also matches `/docs/` here, redirecting it to itself forever.
    expect(redirect("/docs/", true)).toBeNull();
  });
});

describe("normalizeTrailingSlash", () => {
  it("redirects /about → /about/ when trailingSlash is true", () => {
    const res = normalizeTrailingSlash("/about", "", true, "");
    expect(res).not.toBeNull();
    expect(res!.status).toBe(308);
    expect(res!.headers.get("Location")).toBe("/about/");
  });

  it("redirects /about/ → /about when trailingSlash is false", () => {
    const res = normalizeTrailingSlash("/about/", "", false, "");
    expect(res).not.toBeNull();
    expect(res!.status).toBe(308);
    expect(res!.headers.get("Location")).toBe("/about");
  });

  it("preserves query string in redirect", () => {
    const res = normalizeTrailingSlash("/about", "", true, "?foo=1");
    expect(res!.headers.get("Location")).toBe("/about/?foo=1");
  });

  it("strips the trailing slash from file-looking paths when trailingSlash is true", () => {
    const res = normalizeTrailingSlash("/catch-all/hello.world/", "", true, "");
    expect(res).not.toBeNull();
    expect(res!.status).toBe(308);
    expect(res!.headers.get("Location")).toBe("/catch-all/hello.world");
  });

  it("preserves query string when stripping file-looking paths with trailingSlash true", () => {
    const res = normalizeTrailingSlash("/catch-all/hello.world/", "", true, "?hello=world");
    expect(res).not.toBeNull();
    expect(res!.headers.get("Location")).toBe("/catch-all/hello.world?hello=world");
  });

  it("does not add a slash to already-canonical file-looking paths with trailingSlash true", () => {
    expect(normalizeTrailingSlash("/catch-all/hello.world", "", true, "")).toBeNull();
  });

  // Next.js's file rule needs a `.\w+` ending and its non-file rule needs a
  // last segment without a dot; paths matching neither keep their spelling.
  it("matches Next.js's file and non-file rules exactly when trailingSlash is true", () => {
    expect(normalizeTrailingSlash("/api/v1.2.3/", "", true, "")!.headers.get("Location")).toBe(
      "/api/v1.2.3",
    );
    expect(normalizeTrailingSlash("/x/a.b/c", "", true, "")!.headers.get("Location")).toBe(
      "/x/a.b/c/",
    );
    expect(normalizeTrailingSlash("/api/foo.a-b/", "", true, "")).toBeNull();
    expect(normalizeTrailingSlash("/api/foo.", "", true, "")).toBeNull();
    expect(normalizeTrailingSlash("/api/foo./", "", true, "")).toBeNull();
    expect(normalizeTrailingSlash("/x/foo.\u20ac/", "", true, "")).toBeNull();
  });

  it("does not redirect .well-known paths when trailingSlash is true", () => {
    expect(normalizeTrailingSlash("/.well-known/acme-challenge", "", true, "")).toBeNull();
    expect(normalizeTrailingSlash("/.well-known/acme-challenge/", "", true, "")).toBeNull();
  });

  it("prepends basePath to redirect Location", () => {
    const res = normalizeTrailingSlash("/about", "/docs", true, "");
    expect(res!.headers.get("Location")).toBe("/docs/about/");
  });

  it("does not redirect the root path", () => {
    expect(normalizeTrailingSlash("/", "", true, "")).toBeNull();
    expect(normalizeTrailingSlash("/", "", false, "")).toBeNull();
  });

  // Next.js's internal trailing-slash redirects have no /api exception.
  it("redirects /api routes like any other path", () => {
    const added = normalizeTrailingSlash("/api/data", "", true, "");
    expect(added!.status).toBe(308);
    expect(added!.headers.get("Location")).toBe("/api/data/");

    const stripped = normalizeTrailingSlash("/api/data/", "", false, "?a=1");
    expect(stripped!.status).toBe(308);
    expect(stripped!.headers.get("Location")).toBe("/api/data?a=1");

    expect(normalizeTrailingSlash("/api/data/", "", true, "")).toBeNull();
    expect(normalizeTrailingSlash("/api/data", "", false, "")).toBeNull();
  });

  it("does not add a trailing slash to a file-like .rsc path", () => {
    expect(normalizeTrailingSlash("/about.rsc", "", true, "")).toBeNull();
  });

  it("returns null when pathname already matches the trailingSlash setting", () => {
    expect(normalizeTrailingSlash("/about/", "", true, "")).toBeNull();
    expect(normalizeTrailingSlash("/about", "", false, "")).toBeNull();
  });

  it("strips multiple trailing slashes when trailingSlash is false", () => {
    const res = normalizeTrailingSlash("/about///", "", false, "");
    expect(res).not.toBeNull();
    expect(res!.headers.get("Location")).toBe("/about");
  });

  it("redirects /api and /api/ to the configured spelling", () => {
    expect(normalizeTrailingSlash("/api", "", true, "")!.headers.get("Location")).toBe("/api/");
    expect(normalizeTrailingSlash("/api/", "", false, "")!.headers.get("Location")).toBe("/api");
    expect(normalizeTrailingSlash("/api", "", false, "")).toBeNull();
    expect(normalizeTrailingSlash("/api/", "", true, "")).toBeNull();
  });

  it("redirects /api-docs when trailingSlash is true", () => {
    const res = normalizeTrailingSlash("/api-docs", "", true, "");
    expect(res).not.toBeNull();
    expect(res!.status).toBe(308);
    expect(res!.headers.get("Location")).toBe("/api-docs/");
  });

  it("redirects /api-docs/ when trailingSlash is false", () => {
    const res = normalizeTrailingSlash("/api-docs/", "", false, "");
    expect(res).not.toBeNull();
    expect(res!.status).toBe(308);
    expect(res!.headers.get("Location")).toBe("/api-docs");
  });

  // Defense-in-depth for VULN-126915: even if an upstream guard is bypassed,
  // the trailing-slash emitter must refuse to echo a protocol-relative path
  // back into a Location header. Returns 404 instead of 308.
  it("returns 404 (not 308) for encoded-backslash paths when trailingSlash is false", () => {
    const res = normalizeTrailingSlash("/%5Cevil.com/", "", false, "");
    expect(res).not.toBeNull();
    expect(res!.status).toBe(404);
    expect(res!.headers.get("Location")).toBeNull();
  });

  it("returns 404 (not 308) for encoded-backslash paths when trailingSlash is true", () => {
    const res = normalizeTrailingSlash("/%5Cevil.com", "", true, "");
    expect(res).not.toBeNull();
    expect(res!.status).toBe(404);
    expect(res!.headers.get("Location")).toBeNull();
  });

  it("returns 404 for literal double-slash paths", () => {
    const res = normalizeTrailingSlash("//evil.com/", "", false, "");
    expect(res).not.toBeNull();
    expect(res!.status).toBe(404);
  });

  it("returns 404 for encoded-forward-slash paths", () => {
    const res = normalizeTrailingSlash("/%2Fevil.com/", "", false, "");
    expect(res).not.toBeNull();
    expect(res!.status).toBe(404);
  });

  // Regression coverage for issue #1979 — the Location is built from the
  // already percent-decoded pathname. A character above U+00FF (e.g. a CJK
  // slug) makes `new Response(..., { headers: { Location } })` throw
  // TypeError 'Cannot convert argument to a ByteString' in Workers/undici,
  // which surfaces as a 500 instead of a 308. Latin-1 chars like spaces do
  // not throw but emit a malformed, un-percent-encoded Location.
  // Refs cloudflare/vinext#1979
  it("percent-encodes non-Latin-1 pathnames in the Location instead of throwing", () => {
    const res = normalizeTrailingSlash("/日本", "", true, "");
    expect(res).not.toBeNull();
    expect(res!.status).toBe(308);
    expect(res!.headers.get("Location")).toBe("/%E6%97%A5%E6%9C%AC/");
  });

  it("percent-encodes spaces in the redirect Location", () => {
    const res = normalizeTrailingSlash("/about us", "", true, "");
    expect(res).not.toBeNull();
    expect(res!.status).toBe(308);
    expect(res!.headers.get("Location")).toBe("/about%20us/");
  });

  // The pathname reaches us with path delimiters already re-encoded
  // (encodePathDelimiters in routing/utils.ts turns `# ? / \` into
  // `%23 %3F %2F %5C`). The redirect encoder must NOT re-encode the `%`
  // of those sequences, otherwise `/foo%23bar` becomes `/foo%2523bar`.
  it("does not double-encode already-encoded delimiters in the Location", () => {
    const res = normalizeTrailingSlash("/foo%23bar", "", true, "");
    expect(res).not.toBeNull();
    expect(res!.status).toBe(308);
    expect(res!.headers.get("Location")).toBe("/foo%23bar/");
  });

  // Astral characters (emoji) are surrogate pairs in UTF-16; the encoder
  // must treat them as whole code points, not encode each surrogate half.
  it("percent-encodes astral characters (emoji) without mangling surrogates", () => {
    const res = normalizeTrailingSlash("/😀", "", true, "");
    expect(res).not.toBeNull();
    expect(res!.status).toBe(308);
    expect(res!.headers.get("Location")).toBe("/%F0%9F%98%80/");
  });

  // Printable-ASCII characters that RFC 3986 forbids raw in a path (e.g. `<>"`)
  // must be percent-encoded in the Location, not echoed verbatim.
  it("percent-encodes reserved ASCII characters that are invalid raw in a path", () => {
    const res = normalizeTrailingSlash('/a<b>"c', "", true, "");
    expect(res).not.toBeNull();
    expect(res!.status).toBe(308);
    expect(res!.headers.get("Location")).toBe("/a%3Cb%3E%22c/");
  });
});

// ── validateCsrfOrigin ──────────────────────────────────────────────────

describe("validateCsrfOrigin", () => {
  function makeRequest(headers: Record<string, string>): Request {
    return new Request("http://localhost:3000/api/action", { headers });
  }

  it("allows requests with no Origin header", () => {
    expect(validateCsrfOrigin(makeRequest({ host: "localhost:3000" }))).toBeNull();
  });

  it("blocks requests with Origin: null (CSRF via sandboxed context)", () => {
    const res = validateCsrfOrigin(makeRequest({ host: "localhost:3000", origin: "null" }));
    expect(res).not.toBeNull();
    expect(res!.status).toBe(403);
  });

  it("allows Origin: null when explicitly in allowedOrigins", () => {
    expect(
      validateCsrfOrigin(makeRequest({ host: "localhost:3000", origin: "null" }), ["null"]),
    ).toBeNull();
  });

  it("allows same-origin requests", () => {
    const req = makeRequest({ host: "localhost:3000", origin: "http://localhost:3000" });
    expect(validateCsrfOrigin(req)).toBeNull();
  });

  it("blocks cross-origin requests", () => {
    const req = makeRequest({ host: "localhost:3000", origin: "http://evil.com" });
    const res = validateCsrfOrigin(req);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(403);
  });

  it("allows cross-origin requests when origin is in allowedOrigins", () => {
    const req = makeRequest({ host: "localhost:3000", origin: "http://trusted.com" });
    expect(validateCsrfOrigin(req, ["trusted.com"])).toBeNull();
  });

  it("supports wildcard subdomain patterns in allowedOrigins", () => {
    const req = makeRequest({ host: "localhost:3000", origin: "http://sub.example.com" });
    expect(validateCsrfOrigin(req, ["*.example.com"])).toBeNull();
  });

  it("rejects wildcard patterns that don't match", () => {
    const req = makeRequest({ host: "localhost:3000", origin: "http://other.com" });
    const res = validateCsrfOrigin(req, ["*.example.com"]);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(403);
  });

  it("returns 403 for malformed Origin headers", () => {
    const req = makeRequest({ host: "localhost:3000", origin: "not-a-url" });
    const res = validateCsrfOrigin(req);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(403);
  });

  it("falls back to request.url host when Host header is missing", () => {
    const req = new Request("http://localhost:3000/api/action", {
      headers: { origin: "http://localhost:3000" },
    });
    expect(validateCsrfOrigin(req)).toBeNull();
  });

  it("still blocks cross-origin requests when Host header is missing", () => {
    const req = new Request("http://localhost:3000/api/action", {
      headers: { origin: "http://evil.com" },
    });
    const res = validateCsrfOrigin(req);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(403);
  });
});

// ── validateServerActionPayload ─────────────────────────────────────────

describe("validateServerActionPayload", () => {
  it("allows plain JSON action bodies with no Flight container references", async () => {
    await expect(validateServerActionPayload('["hello",1]')).resolves.toBeNull();
  });

  it("allows valid Map backing-field payloads", async () => {
    const body = new FormData();
    body.set("0", '["$Q1"]');
    body.set("1", '[["a",1],["b",2]]');

    await expect(validateServerActionPayload(body)).resolves.toBeNull();
  });

  it("allows file-backed numeric fields when the backing graph is valid", async () => {
    const body = new FormData();
    body.set("0", new File(['["$Q1"]'], "root.txt", { type: "application/json" }));
    body.set("1", new File(['[["a",1],["b",2]]'], "map.txt", { type: "application/json" }));

    await expect(validateServerActionPayload(body)).resolves.toBeNull();
  });

  it("ignores normal user form fields", async () => {
    const body = new FormData();
    body.set("message", "$Q0 should stay user data");

    await expect(validateServerActionPayload(body)).resolves.toBeNull();
  });

  it("rejects missing container backing fields", async () => {
    const body = new FormData();
    body.set("0", '["$Q1"]');

    const res = await validateServerActionPayload(body);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(400);
    await expect(res!.text()).resolves.toBe("Invalid server action payload");
  });

  it("rejects self-referential root container payloads", async () => {
    const body = new FormData();
    body.set("0", '["$Q0","$Q0"]');

    const res = await validateServerActionPayload(body);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(400);
    await expect(res!.text()).resolves.toBe("Invalid server action payload");
  });

  it("rejects self-referential file-backed root container payloads", async () => {
    const body = new FormData();
    body.set("0", new File(['["$Q0","$Q0"]'], "root.txt", { type: "application/json" }));

    const res = await validateServerActionPayload(body);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(400);
    await expect(res!.text()).resolves.toBe("Invalid server action payload");
  });

  it("rejects cyclic container reference graphs across backing fields", async () => {
    const body = new FormData();
    body.set("0", '["$Q1"]');
    body.set("1", '["$Q2"]');
    body.set("2", '["$Q1"]');

    const res = await validateServerActionPayload(body);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(400);
    await expect(res!.text()).resolves.toBe("Invalid server action payload");
  });

  it("validates the first hex chunk id in container references with path suffixes", async () => {
    for (const reference of ["$Q1:x", "$W1:0:name", "$i1:value"]) {
      const body = new FormData();
      body.set("0", JSON.stringify([reference]));

      const res = await validateServerActionPayload(body);
      expect(res?.status).toBe(400);
      await expect(res?.text()).resolves.toBe("Invalid server action payload");
    }
  });

  it("validates the first duplicate numeric field instead of overwriting it", async () => {
    const body = new FormData();
    body.append("0", '["$Q1"]');
    body.append("0", "[]");

    const res = await validateServerActionPayload(body);
    expect(res?.status).toBe(400);
    await expect(res?.text()).resolves.toBe("Invalid server action payload");
  });

  it("allows duplicate numeric user fields when the first value has no container reference", async () => {
    const body = new FormData();
    body.append("0", "first checkbox");
    body.append("0", "second checkbox");

    await expect(validateServerActionPayload(body)).resolves.toBeNull();
  });

  it("rejects deeply nested acyclic graphs without overflowing the call stack", async () => {
    const body = new FormData();
    const fieldCount = 10_000;
    for (let index = 0; index < fieldCount; index++) {
      body.set(String(index), index + 1 < fieldCount ? `["$Q${(index + 1).toString(16)}"]` : "[]");
    }

    const res = await validateServerActionPayload(body);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(400);
    await expect(res!.text()).resolves.toBe("Invalid server action payload");
  });

  it("allows valid container graphs below the depth limit", async () => {
    const body = new FormData();
    const fieldCount = 128;
    for (let index = 0; index < fieldCount; index++) {
      body.set(String(index), index + 1 < fieldCount ? `["$Q${(index + 1).toString(16)}"]` : "[]");
    }

    await expect(validateServerActionPayload(body)).resolves.toBeNull();
  });
});

// ── processMiddlewareHeaders ────────────────────────────────────────────

describe("processMiddlewareHeaders", () => {
  it("drops each empty Set-Cookie value like Next.js", () => {
    const headers = new Headers();
    headers.append("set-cookie", "");
    headers.append("set-cookie", "mw=1; Path=/");
    headers.append("set-cookie", "");
    processMiddlewareHeaders(headers);
    expect(headers.getSetCookie()).toEqual(["mw=1; Path=/"]);

    const emptyOnly = new Headers();
    emptyOnly.append("set-cookie", "");
    emptyOnly.append("set-cookie", "");
    processMiddlewareHeaders(emptyOnly);
    expect(emptyOnly.has("set-cookie")).toBe(false);
  });

  it("strips x-middleware-next header", () => {
    const headers = new Headers({
      "x-middleware-next": "1",
      "content-type": "text/html",
    });
    processMiddlewareHeaders(headers);
    expect(headers.has("x-middleware-next")).toBe(false);
    expect(headers.get("content-type")).toBe("text/html");
  });

  it("strips x-middleware-request-* headers consumed by the override list", () => {
    const headers = new Headers({
      "x-middleware-override-headers": "x-custom",
      "x-middleware-request-x-custom": "value",
      "x-middleware-rewrite": "/new-path",
      "content-type": "text/html",
    });
    processMiddlewareHeaders(headers);
    expect(headers.has("x-middleware-request-x-custom")).toBe(false);
    expect(headers.has("x-middleware-rewrite")).toBe(false);
    expect(headers.get("content-type")).toBe("text/html");
  });

  it("preserves truthy unconsumed x-middleware-request-* response headers", () => {
    const headers = new Headers({
      "x-middleware-request-x-custom": "literal",
      "x-middleware-request-x-empty": "",
    });

    processMiddlewareHeaders(headers);

    expect(headers.get("x-middleware-request-x-custom")).toBe("literal");
    expect(headers.has("x-middleware-request-x-empty")).toBe(false);
  });

  it("preserves x-middleware-cache response opt-outs", () => {
    const headers = new Headers({
      "x-middleware-cache": "no-cache",
      "x-middleware-next": "1",
    });
    processMiddlewareHeaders(headers);
    expect(headers.get("x-middleware-cache")).toBe("no-cache");
    expect(headers.has("x-middleware-next")).toBe(false);
  });

  it("is a no-op when no x-middleware-* headers are present", () => {
    const headers = new Headers({
      "content-type": "text/html",
      "x-custom": "keep",
    });
    processMiddlewareHeaders(headers);
    expect(headers.get("content-type")).toBe("text/html");
    expect(headers.get("x-custom")).toBe("keep");
  });
});

// ── INTERNAL_HEADERS / filterInternalHeaders ─────────────────────────────
//
// Ported from Next.js INTERNAL_HEADERS:
// https://github.com/vercel/next.js/blob/canary/packages/next/src/server/lib/server-ipc/utils.ts
//
// Next.js strips these via filterInternalHeaders() at the router-server
// entry point before any handler sees the request:
// https://github.com/vercel/next.js/blob/canary/packages/next/src/server/lib/router-server.ts

describe("INTERNAL_HEADERS", () => {
  it("matches Next.js's exact header list", () => {
    // Keep in sync with Next.js:
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/lib/server-ipc/utils.ts
    const expected = [
      "x-middleware-rewrite",
      "x-middleware-redirect",
      "x-middleware-set-cookie",
      "x-middleware-skip",
      "x-middleware-override-headers",
      "x-middleware-next",
      "x-now-route-matches",
      "x-matched-path",
      "x-nextjs-data",
      "x-next-resume-state-length",
      "x-action-forwarded",
    ];
    expect(INTERNAL_HEADERS).toEqual(expected);
  });
});

describe("filterInternalHeaders", () => {
  it("strips all INTERNAL_HEADERS from the Headers object", () => {
    const headers = new Headers();
    for (const name of INTERNAL_HEADERS) {
      headers.set(name, "forged");
    }
    headers.set("user-agent", "test");
    headers.set("cookie", "session=abc");

    const result = filterInternalHeaders(headers);

    // Original is unchanged (function returns a new copy, never mutates)
    for (const name of INTERNAL_HEADERS) {
      expect(headers.has(name)).toBe(true);
    }
    // Result has internal headers stripped
    for (const name of INTERNAL_HEADERS) {
      expect(result.has(name)).toBe(false);
    }
    expect(result.get("user-agent")).toBe("test");
    expect(result.get("cookie")).toBe("session=abc");
  });

  it("strips vinext-only internal headers without extending Next.js INTERNAL_HEADERS", () => {
    const headers = new Headers({
      "cloudflare-workers-version-overrides": 'downstream="version-id"',
      [VINEXT_CACHEABILITY_PROBE_HEADER]: "forged",
      [VINEXT_CACHEABILITY_PROBE_ROUTE_HEADER]: "forged",
      [VINEXT_EXPECTED_WORKER_VERSION_HEADER]: "expected-version",
      [VINEXT_MW_CTX_HEADER]: "{}",
      [VINEXT_PRERENDER_CACHE_LIFE_HEADER]: "forged",
      [VINEXT_PRERENDER_LINK_HEADER]: "forged",
      [VINEXT_PRERENDER_REWRITTEN_HEADER]: "0",
      [VINEXT_PRERENDER_ROUTE_PARAMS_HEADER]: "forged",
      [VINEXT_PRERENDER_SPECULATIVE_HEADER]: "forged",
      [VINEXT_PRERENDER_SEGMENT_DATA_HEADER]: "forged",
      [VINEXT_REVALIDATED_CACHE_TAG_HEADER]: "forged",
      [VINEXT_REVALIDATE_HOST_HEADER]: "example.fr",
      [VINEXT_TRACE_BUFFERED_BODY_HEADER]: "forged",
      [VINEXT_TRACE_ERROR_HEADER]: "forged",
      [VINEXT_TRACE_ROUTE_HEADER]: "forged",
      "user-agent": "test",
    });

    const result = filterInternalHeaders(headers);

    expect(INTERNAL_HEADERS).not.toContain(VINEXT_PRERENDER_ROUTE_PARAMS_HEADER);
    expect(INTERNAL_HEADERS).not.toContain(VINEXT_PRERENDER_SPECULATIVE_HEADER);
    expect(INTERNAL_HEADERS).not.toContain(VINEXT_PRERENDER_CACHE_LIFE_HEADER);
    expect(VINEXT_INTERNAL_HEADERS).toEqual([
      VINEXT_CACHEABILITY_PROBE_HEADER.toLowerCase(),
      VINEXT_CACHEABILITY_PROBE_ROUTE_HEADER.toLowerCase(),
      VINEXT_EXPECTED_WORKER_VERSION_HEADER.toLowerCase(),
      VINEXT_MW_CTX_HEADER,
      VINEXT_PRERENDER_ROUTE_PARAMS_HEADER,
      VINEXT_PRERENDER_SPECULATIVE_HEADER,
      // A page's static shell entry request, which only the prerender's own
      // internal request may carry (server/headers.ts).
      VINEXT_PRERENDER_SEGMENT_DATA_HEADER,
      VINEXT_PRERENDER_CACHE_LIFE_HEADER,
      VINEXT_PRERENDER_LINK_HEADER,
      VINEXT_PRERENDER_ROUTE_CACHE_CONTROL_HEADER,
      VINEXT_PRERENDER_REWRITTEN_HEADER,
      VINEXT_REVALIDATE_HOST_HEADER,
      VINEXT_REVALIDATED_CACHE_TAG_HEADER,
      VINEXT_TRACE_ERROR_HEADER.toLowerCase(),
      VINEXT_TRACE_BUFFERED_BODY_HEADER.toLowerCase(),
      VINEXT_TRACE_ROUTE_HEADER.toLowerCase(),
    ]);
    for (const name of VINEXT_INTERNAL_HEADERS) {
      expect(name).toBe(name.toLowerCase());
    }
    expect(result.has(VINEXT_PRERENDER_ROUTE_PARAMS_HEADER)).toBe(false);
    expect(result.has(VINEXT_CACHEABILITY_PROBE_HEADER)).toBe(false);
    expect(result.has(VINEXT_CACHEABILITY_PROBE_ROUTE_HEADER)).toBe(false);
    expect(result.has(VINEXT_EXPECTED_WORKER_VERSION_HEADER)).toBe(false);
    expect(result.has(VINEXT_MW_CTX_HEADER)).toBe(false);
    expect(result.has(VINEXT_PRERENDER_SPECULATIVE_HEADER)).toBe(false);
    expect(result.has(VINEXT_PRERENDER_REWRITTEN_HEADER)).toBe(false);
    expect(result.has(VINEXT_PRERENDER_CACHE_LIFE_HEADER)).toBe(false);
    expect(result.has(VINEXT_PRERENDER_LINK_HEADER)).toBe(false);
    expect(result.has(VINEXT_PRERENDER_SEGMENT_DATA_HEADER)).toBe(false);
    expect(result.has(VINEXT_REVALIDATE_HOST_HEADER)).toBe(false);
    expect(result.has(VINEXT_REVALIDATED_CACHE_TAG_HEADER)).toBe(false);
    expect(result.has(VINEXT_TRACE_BUFFERED_BODY_HEADER)).toBe(false);
    expect(result.has(VINEXT_TRACE_ERROR_HEADER)).toBe(false);
    expect(result.has(VINEXT_TRACE_ROUTE_HEADER)).toBe(false);
    expect(result.get("cloudflare-workers-version-overrides")).toBe('downstream="version-id"');
    expect(result.get("user-agent")).toBe("test");
  });

  it("strips headers case-insensitively", () => {
    const headers = new Headers();
    headers.set("X-Nextjs-Data", "1");
    headers.set("X-Matched-Path", "/admin");
    const result = filterInternalHeaders(headers);
    expect(result.has("X-Nextjs-Data")).toBe(false);
    expect(result.has("x-nextjs-data")).toBe(false);
    expect(result.has("X-Matched-Path")).toBe(false);
    expect(result.has("x-matched-path")).toBe(false);
  });

  it("is a no-op when no internal headers are present", () => {
    const headers = new Headers();
    headers.set("user-agent", "test");
    headers.set("accept", "text/html");
    const result = filterInternalHeaders(headers);
    expect(result.get("user-agent")).toBe("test");
    expect(result.get("accept")).toBe("text/html");
    expect(result.has("x-nextjs-data")).toBe(false);
    expect(result.has("x-matched-path")).toBe(false);
    // Original headers are preserved
    expect(headers.get("user-agent")).toBe("test");
    expect(headers.get("accept")).toBe("text/html");
  });

  it("strips a subset of internal headers while preserving others", () => {
    const headers = new Headers({
      "x-nextjs-data": "1",
      "x-matched-path": "/admin",
      "x-custom": "keep-me",
      "x-forwarded-for": "10.0.0.1",
    });
    const result = filterInternalHeaders(headers);
    expect(result.has("x-nextjs-data")).toBe(false);
    expect(result.has("x-matched-path")).toBe(false);
    expect(result.get("x-custom")).toBe("keep-me");
    expect(result.get("x-forwarded-for")).toBe("10.0.0.1");
  });

  it("strips x-middleware-rewrite forged as a request header", () => {
    const headers = new Headers({
      "x-middleware-rewrite": "/evil/admin",
      "x-middleware-next": "1",
      cookie: "auth=valid",
    });
    const result = filterInternalHeaders(headers);
    expect(result.has("x-middleware-rewrite")).toBe(false);
    expect(result.has("x-middleware-next")).toBe(false);
    expect(result.get("cookie")).toBe("auth=valid");
  });

  it("works on an empty Headers object", () => {
    const headers = new Headers();
    const result = filterInternalHeaders(headers);
    expect([...result.keys()]).toEqual([]);
  });
});

describe("buildRequestHeadersFromMiddlewareResponse", () => {
  it("detects both listed overrides and unconsumed forwarded values", () => {
    expect(hasMiddlewareRequestHeaderOverrides(null)).toBe(false);
    expect(
      hasMiddlewareRequestHeaderOverrides(
        new Headers({ "x-middleware-override-headers": "x-added" }),
      ),
    ).toBe(true);
    expect(
      hasMiddlewareRequestHeaderOverrides(
        new Headers({ "x-middleware-request-x-unlisted": "literal" }),
      ),
    ).toBe(true);
  });

  it("does not translate stray forwarded values when the override header is empty", () => {
    // Next.js only applies middleware request-header overrides when this
    // protocol header is truthy, so the empty string emitted for `new Headers()`
    // leaves the original logical request headers unchanged. The unconsumed
    // protocol value is then copied under its literal header name.
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/lib/router-utils/resolve-routes.ts
    const baseHeaders = new Headers({
      authorization: "Bearer token",
      cookie: "session=abc",
    });
    const middlewareHeaders = new Headers({
      "x-middleware-override-headers": "",
      "x-middleware-request-x-added": "literal",
    });

    const result = buildRequestHeadersFromMiddlewareResponse(baseHeaders, middlewareHeaders);

    expect(result).not.toBeNull();
    expect(result!.get("authorization")).toBe("Bearer token");
    expect(result!.get("cookie")).toBe("session=abc");
    expect(result!.get("x-added")).toBeNull();
    expect(result!.get("x-middleware-request-x-added")).toBe("literal");
  });

  it("drops every header absent from the override list, credentials included", () => {
    // Next.js treats the override list as the complete post-middleware header
    // set (resolve-routes.ts deletes non-listed request headers), so an absent
    // name means deleted — it must never be restored from the base request.
    const baseHeaders = new Headers({
      authorization: "Bearer token",
      cookie: "session=abc",
      "x-keep": "original",
    });
    const middlewareHeaders = new Headers({
      "x-middleware-override-headers": "x-added",
      "x-middleware-request-x-added": "1",
    });

    const result = buildRequestHeadersFromMiddlewareResponse(baseHeaders, middlewareHeaders);

    expect(result).not.toBeNull();
    expect(result!.get("authorization")).toBeNull();
    expect(result!.get("cookie")).toBeNull();
    expect(result!.get("x-keep")).toBeNull();
    expect(result!.get("x-added")).toBe("1");
  });

  it("preserves forwarded header values literally when middleware sends no override list", () => {
    // Next.js skips override translation without the list, then copies the
    // unconsumed middleware header literally during its generic header merge.
    const baseHeaders = new Headers({
      authorization: "Bearer token",
      cookie: "session=abc",
    });
    const middlewareHeaders = new Headers({ "x-middleware-request-x-added": "1" });

    const result = buildRequestHeadersFromMiddlewareResponse(baseHeaders, middlewareHeaders);

    expect(result).not.toBeNull();
    expect(result!.get("authorization")).toBe("Bearer token");
    expect(result!.get("cookie")).toBe("session=abc");
    expect(result!.get("x-added")).toBeNull();
    expect(result!.get("x-middleware-request-x-added")).toBe("1");
  });

  it("preserves unlisted forwarded values literally alongside valid overrides", () => {
    const middlewareHeaders = new Headers({
      "x-middleware-override-headers": "x-added",
      "x-middleware-request-x-added": "translated",
      "x-middleware-request-x-stray": "literal",
    });

    const result = buildRequestHeadersFromMiddlewareResponse(new Headers(), middlewareHeaders);

    expect(result).not.toBeNull();
    expect(result!.get("x-added")).toBe("translated");
    expect(result!.get("x-middleware-request-x-added")).toBeNull();
    expect(result!.get("x-middleware-request-x-stray")).toBe("literal");
  });

  it("lets truthy middleware response headers replace the client's request headers", () => {
    // resolve-routes.ts's generic merge writes every truthy middleware response
    // header to the request after the override translation, except
    // content-length and ipcForbiddenHeaders. Confirmed against Next.js 16.2.7.
    const baseHeaders = new Headers({
      "x-viewer-role": "staff",
      "x-empty": "client",
      "set-cookie": "client=1",
      cookie: "session=abc",
    });
    const middlewareHeaders = new Headers({
      "x-viewer-role": "visitor",
      "x-empty": "",
      "content-length": "0",
      "transfer-encoding": "chunked",
      "x-middleware-cache": "no-cache",
    });
    middlewareHeaders.append("set-cookie", "a=1; Path=/");
    middlewareHeaders.append("set-cookie", "b=2; Path=/");

    const result = buildRequestHeadersFromMiddlewareResponse(baseHeaders, middlewareHeaders);
    expect(result!.get("x-viewer-role")).toBe("visitor");
    expect(result!.get("x-empty")).toBe("client");
    expect(result!.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);
    expect(result!.get("cookie")).toBe("session=abc");
    expect(result!.has("content-length")).toBe(false);
    expect(result!.has("transfer-encoding")).toBe(false);
    expect(result!.has("x-middleware-cache")).toBe(false);

    // The merge runs after the override translation, so it takes precedence.
    const withOverrides = buildRequestHeadersFromMiddlewareResponse(baseHeaders, {
      "x-middleware-override-headers": "x-viewer-role,x-only-override",
      "x-middleware-request-x-viewer-role": "from-override",
      "x-middleware-request-x-only-override": "kept",
      "x-viewer-role": "visitor",
      "set-cookie": ["a=1; Path=/", "b=2; Path=/"],
    });
    expect(withOverrides!.get("x-viewer-role")).toBe("visitor");
    expect(withOverrides!.get("x-only-override")).toBe("kept");
    expect(withOverrides!.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);
    expect(withOverrides!.has("cookie")).toBe(false);
  });

  it("drops empty unlisted forwarded values", () => {
    const middlewareHeaders = new Headers({
      "x-middleware-request-x-empty": "",
    });

    const result = buildRequestHeadersFromMiddlewareResponse(
      new Headers({ "x-original": "kept" }),
      middlewareHeaders,
    );

    expect(result).toBeNull();
  });
});

// ── cloneRequestWithHeaders ──────────────────────────────────────────────
//
// The Request-constructor pattern `new Request(request, { headers })` preserves
// metadata in Workers (redirect, signal, cf) but can throw in Node/undici when
// the input is a foreign Request instance (cross-realm or subclass). The helper
// falls back to a manual RequestInit that copies every known metadata field.
//
// These tests lock down the helper so it can't be "simplified" back into the
// broken URL-constructor pattern that drops body/redirect/signal semantics.

describe("withRequestHeaders", () => {
  it("returns the request itself, body untouched, when no header changed", () => {
    const original = new Request("http://localhost/api", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "payload",
    });
    const result = withRequestHeaders(original, new Headers(original.headers));
    expect(result).toBe(original);
    expect(original.bodyUsed).toBe(false);
  });

  it("rebuilds a Request look-alike that lacks native state", () => {
    // Shaped like srvx's NodeRequest (used by Nitro): it passes `instanceof
    // Request` and forwards to a native Request, but native Request getters
    // throw on the object itself.
    const NativeRequest = Request;
    const inner = new NativeRequest("http://localhost/page", { headers: { accept: "text/html" } });
    class LookAlikeRequest {
      static [Symbol.hasInstance](value: unknown) {
        return value instanceof NativeRequest || Object.hasOwn(Object(value), "lookAlike");
      }
      readonly lookAlike = true;
    }
    Object.setPrototypeOf(LookAlikeRequest.prototype, NativeRequest.prototype);
    for (const key of Object.keys(Object.getOwnPropertyDescriptors(NativeRequest.prototype))) {
      if (key === "constructor") continue;
      Object.defineProperty(LookAlikeRequest.prototype, key, {
        get() {
          const value = (inner as unknown as Record<string, unknown>)[key];
          return typeof value === "function" ? value.bind(inner) : value;
        },
      });
    }
    const lookAlike = new LookAlikeRequest() as unknown as Request;
    expect(lookAlike instanceof NativeRequest).toBe(true);

    const result = withRequestHeaders(lookAlike, new Headers(lookAlike.headers));
    expect(result).not.toBe(lookAlike);
    expect(Object.getOwnPropertyDescriptor(NativeRequest.prototype, "url")?.get?.call(result)).toBe(
      "http://localhost/page",
    );
  });

  it("rebuilds the request when a header changed", async () => {
    const original = new Request("http://localhost/api", {
      method: "POST",
      headers: { "content-type": "text/plain", "x-internal": "1" },
      body: "payload",
    });
    const headers = new Headers(original.headers);
    headers.delete("x-internal");
    const result = withRequestHeaders(original, headers);
    expect(result).not.toBe(original);
    expect(result.headers.has("x-internal")).toBe(false);
    await expect(result.text()).resolves.toBe("payload");
  });
});

describe("cloneRequestWithHeaders", () => {
  it("preserves method", () => {
    const original = new Request("http://localhost/test", { method: "POST" });
    const cloned = cloneRequestWithHeaders(original, new Headers({ "x-foo": "bar" }));
    expect(cloned.method).toBe("POST");
  });

  it("preserves URL", () => {
    const original = new Request("http://localhost/some/path?q=1");
    const cloned = cloneRequestWithHeaders(original, new Headers());
    expect(cloned.url).toBe("http://localhost/some/path?q=1");
  });

  it("preserves redirect mode", () => {
    const original = new Request("http://localhost", { redirect: "manual" });
    const cloned = cloneRequestWithHeaders(original, new Headers());
    expect(cloned.redirect).toBe("manual");
  });

  it("preserves keepalive in the foreign-request fallback", () => {
    const NativeRequest = globalThis.Request;
    class FallbackRequest extends NativeRequest {
      constructor(input: URL | RequestInfo, init?: RequestInit) {
        if (input instanceof NativeRequest || init instanceof NativeRequest) {
          throw new TypeError("foreign request");
        }
        super(input, init);
      }
    }
    vi.stubGlobal("Request", FallbackRequest);
    try {
      const original = new NativeRequest("http://localhost", { keepalive: true });
      const cloned = cloneRequestWithHeaders(original, new Headers());
      expect(cloned.keepalive).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps body-bearing requests usable in the keepalive fallback", async () => {
    const NativeRequest = globalThis.Request;
    class FallbackRequest extends NativeRequest {
      constructor(input: URL | RequestInfo, init?: RequestInit) {
        if (input instanceof NativeRequest || init instanceof NativeRequest) {
          throw new TypeError("foreign request");
        }
        super(input, init);
      }
    }
    vi.stubGlobal("Request", FallbackRequest);
    try {
      const original = new NativeRequest("http://localhost", {
        method: "POST",
        body: "payload",
        keepalive: true,
      });
      const cloned = cloneRequestWithHeaders(original, new Headers());
      expect(cloned.keepalive).toBe(false);
      await expect(cloned.text()).resolves.toBe("payload");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("preserves signal", () => {
    const controller = new AbortController();
    const original = new Request("http://localhost", { signal: controller.signal });
    const cloned = cloneRequestWithHeaders(original, new Headers());
    // Signal identity is not guaranteed (new Request may create a following signal).
    // But both signals share the same aborted state at construction time.
    expect(cloned.signal.aborted).toBe(false);
    controller.abort();
    expect(cloned.signal.aborted).toBe(true);
  });

  it("preserves body readability for streaming requests", async () => {
    const bodyText = "hello world";
    const original = new Request("http://localhost", {
      method: "POST",
      body: bodyText,
    });
    const cloned = cloneRequestWithHeaders(original, new Headers());
    expect(cloned.method).toBe("POST");
    const text = await cloned.text();
    expect(text).toBe(bodyText);
  });

  it("preserves cf property when defined via Object.defineProperty", () => {
    const original = new Request("http://localhost");
    Object.defineProperty(original, "cf", {
      value: { country: "US" },
      enumerable: true,
      configurable: true,
    });
    const cloned = cloneRequestWithHeaders(original, new Headers());
    expect(Reflect.get(cloned, "cf")).toEqual({ country: "US" });
  });

  it("preserves a lazy cf accessor without reading it while cloning headers", () => {
    const original = new Request("http://localhost");
    let reads = 0;
    Object.defineProperty(original, "cf", {
      configurable: true,
      enumerable: true,
      get() {
        reads += 1;
        return { country: "US" };
      },
    });

    const cloned = cloneRequestWithHeaders(original, new Headers());

    expect(reads).toBe(0);
    expect(Reflect.get(cloned, "cf")).toEqual({ country: "US" });
    expect(reads).toBe(1);
  });

  it("replaces headers while preserving all other metadata", () => {
    const controller = new AbortController();
    const original = new Request("http://localhost/path?x=1", {
      method: "PUT",
      headers: new Headers({ "x-old": "remove-me", "keep-me": "val" }),
      redirect: "error",
      signal: controller.signal,
    });
    const newHeaders = new Headers({ "x-new": "added", "keep-me": "still-here" });
    const cloned = cloneRequestWithHeaders(original, newHeaders);

    // Headers replaced
    expect(cloned.headers.get("x-old")).toBeNull();
    expect(cloned.headers.get("keep-me")).toBe("still-here");
    expect(cloned.headers.get("x-new")).toBe("added");
    // Metadata preserved
    expect(cloned.method).toBe("PUT");
    expect(cloned.url).toBe("http://localhost/path?x=1");
    expect(cloned.redirect).toBe("error");
    expect(cloned.signal.aborted).toBe(false);
  });

  it("handles GET request (no body) correctly", () => {
    const original = new Request("http://localhost", { method: "GET" });
    const cloned = cloneRequestWithHeaders(original, new Headers({ accept: "text/html" }));
    expect(cloned.method).toBe("GET");
    expect(cloned.body).toBeNull();
    expect(cloned.headers.get("accept")).toBe("text/html");
  });
});

// ── canonicalizeRequestUrl ───────────────────────────────────────────────

describe("canonicalizeRequestUrl", () => {
  it("returns an already canonical request as is", () => {
    const request = new Request("https://example.com/caf%C3%A9/a%2Fb?x=%61");
    expect(canonicalizeRequestUrl(request)).toBe(request);
  });

  it("decodes unreserved pathname escapes and keeps the query, method, and body", async () => {
    const canonical = canonicalizeRequestUrl(
      new Request("https://example.com/%61dmin/caf%C3%A9?x=%61#section", {
        method: "POST",
        body: "payload",
      }),
    );
    expect(canonical.url).toBe("https://example.com/admin/caf%C3%A9?x=%61");
    expect(canonical.method).toBe("POST");
    expect(await canonical.text()).toBe("payload");
  });

  it("follows the request's abort signal", () => {
    for (const url of ["https://example.com/%61dmin", "https://example.com/%61dmin#section"]) {
      const controller = new AbortController();
      const canonical = canonicalizeRequestUrl(new Request(url, { signal: controller.signal }));
      controller.abort();
      expect(canonical.signal.aborted).toBe(true);
    }
  });

  it("only drops the fragment when the pathname is already canonical", () => {
    const canonical = canonicalizeRequestUrl(new Request("https://example.com/a%2Fb#section"));
    expect(canonical.url).toBe("https://example.com/a%2Fb");
  });
});

// ── stripRequestUrlFragment ──────────────────────────────────────────────

describe("stripRequestUrlFragment", () => {
  it("returns a fragment-free request as is", () => {
    const request = new Request("https://example.com/a?q=1");
    expect(stripRequestUrlFragment(request)).toBe(request);
  });

  it("drops the fragment and keeps the query and body", async () => {
    const stripped = stripRequestUrlFragment(
      new Request("https://example.com/a?q=1#planted", { method: "POST", body: "payload" }),
    );
    expect(stripped.url).toBe("https://example.com/a?q=1");
    expect(stripped.method).toBe("POST");
    expect(await stripped.text()).toBe("payload");
  });

  // srvx's NodeRequest returns its connection signal until a clone reads the
  // body and materializes a native Request, whose signal only follows it for
  // as long as the NodeRequest is retained.
  it("follows the host's signal from before the clone", () => {
    const connection = new AbortController();
    const materialized = new AbortController();
    let bodyRead = false;
    const hostRequest = {
      url: "https://example.com/a#planted",
      method: "GET",
      headers: new Headers(),
      get body() {
        bodyRead = true;
        return null;
      },
      get signal() {
        return bodyRead ? materialized.signal : connection.signal;
      },
    } as unknown as Request;

    const stripped = stripRequestUrlFragment(hostRequest);
    expect(stripped.url).toBe("https://example.com/a");
    connection.abort();
    expect(stripped.signal.aborted).toBe(true);
  });
});

// ── cloneRequestWithUrl ──────────────────────────────────────────────────
//
// Used to hide the internal `_rsc` cache-busting query from userland middleware
// without dropping Workers `cf` metadata or throwing on bodied requests (which a
// bare `new Request(url, request)` would do on Node/undici without `duplex`).

describe("cloneRequestWithUrl", () => {
  it("overrides the URL", () => {
    const original = new Request("http://localhost/path?_rsc=abc&keep=1");
    const cloned = cloneRequestWithUrl(original, "http://localhost/path?keep=1");
    expect(cloned.url).toBe("http://localhost/path?keep=1");
  });

  it("preserves method and headers", () => {
    const original = new Request("http://localhost/path?_rsc=abc", {
      method: "GET",
      headers: new Headers({ "x-keep": "yes" }),
    });
    const cloned = cloneRequestWithUrl(original, "http://localhost/path");
    expect(cloned.method).toBe("GET");
    expect(cloned.headers.get("x-keep")).toBe("yes");
  });

  it("preserves cf property when defined via Object.defineProperty", () => {
    const original = new Request("http://localhost/path?_rsc=abc");
    Object.defineProperty(original, "cf", {
      value: { country: "US" },
      enumerable: true,
      configurable: true,
    });
    const cloned = cloneRequestWithUrl(original, "http://localhost/path");
    expect(Reflect.get(cloned, "cf")).toEqual({ country: "US" });
  });

  it("preserves a lazy cf accessor without reading it while cloning URLs", () => {
    const original = new Request("http://localhost/path?_rsc=abc");
    let reads = 0;
    Object.defineProperty(original, "cf", {
      configurable: true,
      enumerable: true,
      get() {
        reads += 1;
        return { country: "US" };
      },
    });

    const cloned = cloneRequestWithUrl(original, "http://localhost/path");

    expect(reads).toBe(0);
    expect(Reflect.get(cloned, "cf")).toEqual({ country: "US" });
    expect(reads).toBe(1);
  });

  it("preserves body readability for streaming requests", async () => {
    const bodyText = "hello world";
    const original = new Request("http://localhost/path?_rsc=abc", {
      method: "POST",
      body: bodyText,
    });
    const cloned = cloneRequestWithUrl(original, "http://localhost/path");
    expect(cloned.method).toBe("POST");
    expect(cloned.url).toBe("http://localhost/path");
    const text = await cloned.text();
    expect(text).toBe(bodyText);
  });

  it("preserves redirect mode", () => {
    const original = new Request("http://localhost/path?_rsc=abc", { redirect: "manual" });
    const cloned = cloneRequestWithUrl(original, "http://localhost/path");
    expect(cloned.redirect).toBe("manual");
  });

  it("preserves keepalive in the foreign-request fallback", () => {
    const NativeRequest = globalThis.Request;
    class FallbackRequest extends NativeRequest {
      constructor(input: URL | RequestInfo, init?: RequestInit) {
        if (input instanceof NativeRequest || init instanceof NativeRequest) {
          throw new TypeError("foreign request");
        }
        super(input, init);
      }
    }
    vi.stubGlobal("Request", FallbackRequest);
    try {
      const original = new NativeRequest("http://localhost/path", { keepalive: true });
      const cloned = cloneRequestWithUrl(original, "http://localhost/other");
      expect(cloned.keepalive).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps body-bearing requests usable in the keepalive fallback", async () => {
    const NativeRequest = globalThis.Request;
    class FallbackRequest extends NativeRequest {
      constructor(input: URL | RequestInfo, init?: RequestInit) {
        if (input instanceof NativeRequest || init instanceof NativeRequest) {
          throw new TypeError("foreign request");
        }
        super(input, init);
      }
    }
    vi.stubGlobal("Request", FallbackRequest);
    try {
      const original = new NativeRequest("http://localhost/path", {
        method: "POST",
        body: "payload",
        keepalive: true,
      });
      const cloned = cloneRequestWithUrl(original, "http://localhost/other");
      expect(cloned.keepalive).toBe(false);
      await expect(cloned.text()).resolves.toBe("payload");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
