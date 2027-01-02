import { describe, expect, it, vi } from "vite-plus/test";
import {
  executeMiddleware,
  runGeneratedMiddleware,
} from "../packages/vinext/src/server/middleware-runtime.js";
import { runWithExecutionContext } from "../packages/vinext/src/shims/request-context.js";
import type { NextRequest } from "../packages/vinext/src/shims/server.js";

describe("middleware pathname matching", () => {
  const i18nConfig = {
    defaultLocale: "en",
    locales: ["en", "fr"],
  };

  async function middlewareWasInvoked(
    pathname: string,
    matcher: string | { locale: false; source: string },
    options: { basePath?: string } = {},
  ): Promise<boolean> {
    let invoked = false;
    await executeMiddleware({
      ...options,
      i18nConfig,
      isProxy: false,
      module: {
        config: { matcher: typeof matcher === "string" ? matcher : [matcher] },
        default() {
          invoked = true;
        },
      },
      request: new Request(`http://localhost:3000${pathname}`),
    });
    return invoked;
  }

  // Next.js determines locale provenance before decoding the pathname and
  // reuses it for both matcher attempts. In particular, an encoded locale is
  // not reclassified as a literal locale after decode.
  // Ported from Next.js:
  // packages/next/src/server/lib/router-utils/resolve-routes.ts
  // packages/next/src/shared/lib/i18n/normalize-locale-path.ts
  it.each([
    ["normal /foo", "/foo", "/foo", true],
    ["normal /foo", "/foo", "/en/foo", true],
    ["normal /foo", "/foo", "/fr/foo", true],
    ["normal /foo", "/foo", "/EN/foo", true],
    ["normal /foo", "/foo", "/Fr/foo", true],
    ["normal /foo", "/foo", "/%65n/foo", false],
    ["normal /foo", "/foo", "/%66r/foo", false],
    ["normal /foo", "/foo", "/zz/foo", false],
    ["normal /foo", "/foo", "/fr/en/foo", false],
    ["normal /en/foo", "/en/foo", "/foo", false],
    ["normal /en/foo", "/en/foo", "/en/foo", false],
    ["normal /en/foo", "/en/foo", "/fr/foo", false],
    ["normal /en/foo", "/en/foo", "/%65n/foo", true],
    ["normal /en/foo", "/en/foo", "/%66r/foo", false],
    ["normal /en/foo", "/en/foo", "/zz/foo", false],
    ["normal /en/foo", "/en/foo", "/fr/en/foo", true],
    ["locale:false /en/foo", { locale: false, source: "/en/foo" }, "/foo", true],
    ["locale:false /en/foo", { locale: false, source: "/en/foo" }, "/en/foo", true],
    ["locale:false /en/foo", { locale: false, source: "/en/foo" }, "/fr/foo", false],
    ["locale:false /en/foo", { locale: false, source: "/en/foo" }, "/%65n/foo", false],
    ["locale:false /en/foo", { locale: false, source: "/en/foo" }, "/%66r/foo", false],
    ["locale:false /en/foo", { locale: false, source: "/en/foo" }, "/zz/foo", false],
    ["locale:false /en/foo", { locale: false, source: "/en/foo" }, "/fr/en/foo", false],
    ["locale:false /foo", { locale: false, source: "/foo" }, "/foo", false],
    ["locale:false /foo", { locale: false, source: "/foo" }, "/en/foo", false],
    ["locale:false /foo", { locale: false, source: "/foo" }, "/fr/foo", false],
    ["locale:false /foo", { locale: false, source: "/foo" }, "/%65n/foo", false],
    ["locale:false /foo", { locale: false, source: "/foo" }, "/%66r/foo", false],
    ["locale:false /foo", { locale: false, source: "/foo" }, "/zz/foo", false],
    ["locale:false /foo", { locale: false, source: "/foo" }, "/fr/en/foo", false],
    ["normal internal path", "/:path*", "/_next/static/chunk.js", false],
    [
      "locale:false internal path",
      { locale: false, source: "/_next/:path*" },
      "/_next/static/chunk.js",
      true,
    ],
  ] as const)(
    "matches Next.js i18n ordering for %s with %j at %s",
    async (_name, matcher, path, expected) => {
      await expect(middlewareWasInvoked(path, matcher)).resolves.toBe(expected);
    },
  );

  it("does not discover an encoded basePath after i18n default-locale insertion", async () => {
    await expect(middlewareWasInvoked("/%64ocs/foo", "/foo", { basePath: "/docs" })).resolves.toBe(
      false,
    );
  });

  it("uses the request domain's default locale for locale:false matchers", async () => {
    let invoked = false;
    await executeMiddleware({
      i18nConfig: {
        defaultLocale: "en",
        domains: [{ defaultLocale: "fr", domain: "fr.example.com" }],
        locales: ["en", "fr"],
      },
      isProxy: false,
      module: {
        config: { matcher: [{ locale: false, source: "/fr/foo" }] },
        default() {
          invoked = true;
        },
      },
      request: new Request("https://internal.example/foo", {
        headers: { host: "fr.example.com" },
      }),
    });

    expect(invoked).toBe(true);
  });

  // `.` cannot match a decoded line terminator, so every matcher whose token
  // relies on `.*` must keep the request in scope through its encoded form.
  it.each(
    [
      ["/((?!api|_next/static|_next/image|favicon.ico).*)", "/xx{}/admin/dashboard"],
      ["/(.*)", "/xx{}/admin/dashboard"],
      ["/orders/:id(.*)", "/orders/42{}"],
    ].flatMap(([matcher, template]) =>
      ["%0A", "%0D", "%E2%80%A8", "%E2%80%A9"].map((encoded) => [matcher, template, encoded]),
    ),
  )(
    "keeps %s in scope for %s with an encoded %s line terminator",
    async (matcher, template, encoded) => {
      let observedPathname: string | undefined;
      const requestPathname = template.replace("{}", encoded);
      const result = await executeMiddleware({
        isProxy: false,
        module: {
          config: { matcher },
          default(request: NextRequest) {
            observedPathname = request.nextUrl.pathname;
            return new Response("blocked", { status: 403 });
          },
        },
        normalizedPathname: template.replace("{}", decodeURIComponent(encoded)),
        request: new Request(`http://localhost:3000${requestPathname}`),
      });

      expect(result.continue).toBe(false);
      expect(result.response?.status).toBe(403);
      expect(observedPathname).toBe(requestPathname);
    },
  );

  it("does not widen a constrained matcher beyond Next.js semantics", async () => {
    let invoked = false;
    const result = await executeMiddleware({
      isProxy: false,
      module: {
        config: { matcher: "/orders/:id(\\d+)" },
        default() {
          invoked = true;
        },
      },
      normalizedPathname: "/orders/42 ",
      request: new Request("http://localhost:3000/orders/42%20"),
    });

    expect(result.continue).toBe(true);
    expect(invoked).toBe(false);
  });

  it("retries matcher eligibility with Next.js's decoded delimiter candidate", async () => {
    let invoked = false;
    const result = await executeMiddleware({
      isProxy: false,
      module: {
        config: { matcher: "/foo/bar" },
        default() {
          invoked = true;
          return new Response("blocked", { status: 403 });
        },
      },
      normalizedPathname: "/foo%2Fbar",
      request: new Request("http://localhost:3000/foo%2Fbar"),
    });

    expect(result.continue).toBe(false);
    expect(result.response?.status).toBe(403);
    expect(invoked).toBe(true);
  });

  it.each(["%2F", "%3F", "%23"])(
    "matches a constrained route through Next.js's decoded %s suffix",
    async (encoded) => {
      const result = await executeMiddleware({
        isProxy: false,
        module: {
          config: { matcher: "/orders/:id(\\d+)" },
          default: () => new Response("blocked", { status: 403 }),
        },
        normalizedPathname: `/orders/42${encoded}`,
        request: new Request(`http://localhost:3000/orders/42${encoded}`),
      });

      expect(result.continue).toBe(false);
      expect(result.response?.status).toBe(403);
    },
  );

  it.each(["%5C", "%252F"])(
    "does not overmatch the constrained route through decoded %s",
    async (encoded) => {
      const result = await executeMiddleware({
        isProxy: false,
        module: {
          config: { matcher: "/orders/:id(\\d+)" },
          default: () => new Response("blocked", { status: 403 }),
        },
        normalizedPathname: `/orders/42${encoded}`,
        request: new Request(`http://localhost:3000/orders/42${encoded}`),
      });

      expect(result.continue).toBe(true);
    },
  );

  it.each(["%2F", "%3F", "%23"])(
    "does not overmatch a root matcher when decoded %s occupies its own segment",
    async (encoded) => {
      await expect(middlewareWasInvoked(`/${encoded}`, "/")).resolves.toBe(false);
      await expect(
        middlewareWasInvoked(`/docs/${encoded}`, "/", { basePath: "/docs" }),
      ).resolves.toBe(false);
    },
  );

  it.each([
    ["/foo", "/foo%2F%2F"],
    ["/foo", "/foo/%2F"],
    ["/orders/:id(\\d+)", "/orders/42%2F%2F"],
  ] as const)(
    "does not collapse multiple decoded trailing slashes for %s",
    async (matcher, path) => {
      await expect(middlewareWasInvoked(path, matcher)).resolves.toBe(false);
    },
  );
});

// Tests for the redirect protocol implemented in `executeMiddleware`. These
// fixtures mirror the behaviour Next.js's edge adapter applies after a
// middleware returns a redirect Response:
//   - Same-host Location headers are made relative when the result is safe.
//   - When the original request carries `x-nextjs-data: 1`, the redirect is
//     translated into a 200 response with `x-nextjs-redirect`.
// Reference: packages/next/src/server/web/adapter.ts (canary)
// https://github.com/vercel/next.js/blob/canary/packages/next/src/server/web/adapter.ts

describe("middleware redirect protocol", () => {
  it("releases an unread middleware body branch in development", async () => {
    vi.stubEnv("NODE_ENV", "development");
    let resolveCancelled!: () => void;
    const cancelled = new Promise<void>((resolve) => {
      resolveCancelled = resolve;
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("streaming"));
      },
      cancel() {
        resolveCancelled();
      },
    });
    const init: RequestInit = { body, method: "POST" };
    Object.defineProperty(init, "duplex", { value: "half" });
    const request = new Request("http://localhost:3000/action", init);

    try {
      await executeMiddleware({
        isProxy: false,
        module: { default: () => undefined },
        request,
      });
      void request.body?.cancel().catch(() => {});

      await expect(
        Promise.race([
          cancelled.then(() => true),
          new Promise<false>((resolve) => setTimeout(() => resolve(false), 500)),
        ]),
      ).resolves.toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("releases the unread tail of a partially consumed middleware body", async () => {
    let resolveCancelled!: () => void;
    const cancelled = new Promise<void>((resolve) => {
      resolveCancelled = resolve;
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("first"));
      },
      cancel() {
        resolveCancelled();
      },
    });
    const init: RequestInit = { body, method: "POST" };
    Object.defineProperty(init, "duplex", { value: "half" });
    const request = new Request("http://localhost:3000/action", init);

    await executeMiddleware({
      isProxy: false,
      module: {
        async default(middlewareRequest: NextRequest) {
          const reader = middlewareRequest.body!.getReader();
          await reader.read();
          reader.releaseLock();
        },
      },
      request,
    });
    void request.body?.cancel().catch(() => {});

    await expect(
      Promise.race([
        cancelled.then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 500)),
      ]),
    ).resolves.toBe(true);
  });

  it("keeps the middleware body readable until waitUntil work settles", async () => {
    let continueWaitUntil!: () => void;
    const waitUntilGate = new Promise<void>((resolve) => {
      continueWaitUntil = resolve;
    });
    let bodyText: string | undefined;
    const request = new Request("http://localhost:3000/action", {
      body: "action-body",
      method: "POST",
    });

    const result = await executeMiddleware({
      isProxy: false,
      module: {
        default(
          middlewareRequest: NextRequest,
          event: { waitUntil(promise: Promise<void>): void },
        ) {
          event.waitUntil(
            waitUntilGate.then(async () => {
              bodyText = await middlewareRequest.text();
            }),
          );
        },
      },
      request,
    });

    continueWaitUntil();
    await Promise.all(result.waitUntilPromises ?? []);

    expect(bodyText).toBe("action-body");
    await expect(request.text()).resolves.toBe("action-body");
  });

  it("preserves a terminal middleware response backed by the request body", async () => {
    const request = new Request("http://localhost:3000/action", {
      body: "action-body",
      method: "POST",
    });

    const result = await executeMiddleware({
      isProxy: false,
      module: {
        default(middlewareRequest: NextRequest) {
          return new Response(middlewareRequest.body);
        },
      },
      request,
    });

    expect(result.continue).toBe(false);
    await expect(result.response?.text()).resolves.toBe("action-body");
    await expect(request.text()).resolves.toBe("action-body");
  });
  it.each(["development", "production"])(
    "preserves a request body transferred into the middleware response in %s",
    async (nodeEnv) => {
      vi.stubEnv("NODE_ENV", nodeEnv);
      const request = new Request("http://localhost:3000/echo", {
        body: "streamed-response",
        method: "POST",
      });

      try {
        const result = await executeMiddleware({
          isProxy: false,
          module: {
            default: (request: Request) => new Response(request.body),
          },
          request,
        });

        expect(result.continue).toBe(false);
        await expect(result.response?.text()).resolves.toBe("streamed-response");
        await request.body?.cancel();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("exposes trusted data-request state to middleware", async () => {
    let capturedRequest: NextRequest | undefined;
    const module = {
      default: (request: NextRequest) => {
        capturedRequest = request;
        return undefined;
      },
    };

    await executeMiddleware({
      isDataRequest: true,
      isProxy: false,
      module,
      request: new Request("http://localhost:3000/error-throw"),
    });

    expect((capturedRequest as NextRequest & { __isData?: boolean }).__isData).toBe(true);
    expect(Object.keys(capturedRequest ?? {})).not.toContain("__isData");
  });

  it("does not expose data-request state for ordinary requests", async () => {
    let capturedRequest: NextRequest | undefined;
    const module = {
      default: (request: NextRequest) => {
        capturedRequest = request;
        return undefined;
      },
    };

    await executeMiddleware({
      isProxy: false,
      module,
      request: new Request("http://localhost:3000/error-throw"),
    });

    expect((capturedRequest as NextRequest & { __isData?: boolean }).__isData).toBeUndefined();
  });

  it("reports whether the configured matcher accepted the request", async () => {
    const onMatch = vi.fn();
    const module = {
      config: { matcher: "/matched/:path*" },
      default: () => undefined,
    };

    await executeMiddleware({
      isProxy: false,
      module,
      onMatch,
      request: new Request("http://localhost:3000/not-matched"),
    });
    expect(onMatch).not.toHaveBeenCalled();

    await executeMiddleware({
      isProxy: false,
      module,
      onMatch,
      request: new Request("http://localhost:3000/matched/page"),
    });
    expect(onMatch).toHaveBeenCalledOnce();
  });

  it("reports pathname eligibility before request matcher conditions", async () => {
    const onMatch = vi.fn();
    const onPathMatch = vi.fn();
    const module = {
      config: {
        matcher: [
          {
            source: "/conditional/:path*",
            has: [{ type: "cookie", key: "middleware-user" }],
          },
        ],
      },
      default: () => undefined,
    };

    await executeMiddleware({
      isProxy: false,
      module,
      onMatch,
      onPathMatch,
      request: new Request("http://localhost:3000/not-conditional"),
    });
    expect(onPathMatch).not.toHaveBeenCalled();
    expect(onMatch).not.toHaveBeenCalled();

    await executeMiddleware({
      isProxy: false,
      module,
      onMatch,
      onPathMatch,
      request: new Request("http://localhost:3000/conditional/page"),
    });
    expect(onPathMatch).toHaveBeenCalledOnce();
    expect(onMatch).not.toHaveBeenCalled();

    await executeMiddleware({
      isProxy: false,
      module,
      onMatch,
      onPathMatch,
      request: new Request("http://localhost:3000/conditional/page", {
        headers: { Cookie: "middleware-user=1" },
      }),
    });
    expect(onPathMatch).toHaveBeenCalledTimes(2);
    expect(onMatch).toHaveBeenCalledOnce();
  });

  it("returns pathname eligibility from the generated middleware boundary", async () => {
    const result = await runGeneratedMiddleware({
      isProxy: false,
      module: {
        config: {
          matcher: [
            {
              source: "/conditional/:path*",
              has: [{ type: "header", key: "x-middleware-user" }],
            },
          ],
        },
        default: () => undefined,
      },
      request: new Request("http://localhost:3000/conditional/page"),
    });

    expect(result.continue).toBe(true);
    expect(result.pathnameEligible).toBe(true);
  });

  // Ported from Next.js: packages/next/src/build/templates/middleware.ts
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/build/templates/middleware.ts
  it("reports proxy failures with the current Next.js error context", async () => {
    const onRequestError = vi.fn();
    const thrown = { reason: "proxy failed" };
    globalThis.__VINEXT_onRequestErrorHandler__ = onRequestError;

    try {
      const result = await runGeneratedMiddleware({
        isProxy: true,
        module: {
          proxy() {
            throw thrown;
          },
        },
        request: new Request("https://example.com/proxy-error?source=test", {
          headers: { "x-request-id": "request-1" },
        }),
      });

      expect(result.response?.status).toBe(500);
      expect(onRequestError).toHaveBeenCalledWith(
        thrown,
        {
          path: "/proxy-error?source=test",
          method: "GET",
          headers: { "x-request-id": "request-1" },
        },
        {
          routerKind: "Pages Router",
          routePath: "/proxy",
          routeType: "proxy",
          revalidateReason: undefined,
        },
      );
    } finally {
      delete globalThis.__VINEXT_onRequestErrorHandler__;
    }
  });

  it.each(["NEXT_REDIRECT;push;/target;307;", "NEXT_HTTP_ERROR_FALLBACK;404;detail"])(
    "does not report development proxy navigation signal %s",
    async (digest) => {
      vi.stubEnv("NODE_ENV", "development");
      const onRequestError = vi.fn();
      const navigationError = Object.assign(new Error("navigation"), { digest });
      globalThis.__VINEXT_onRequestErrorHandler__ = onRequestError;

      try {
        const result = await runGeneratedMiddleware({
          isProxy: true,
          module: {
            proxy() {
              throw navigationError;
            },
          },
          request: new Request("https://example.com/proxy-navigation"),
        });

        expect(result.response?.status).toBe(500);
        expect(navigationError.message).toBe(
          "Next.js navigation API is not allowed to be used in Proxy.",
        );
        expect(onRequestError).not.toHaveBeenCalled();
      } finally {
        delete globalThis.__VINEXT_onRequestErrorHandler__;
        vi.unstubAllEnvs();
      }
    },
  );

  it.each(["NEXT_HTTP_ERROR_FALLBACK;500", "NEXT_REDIRECT;garbage"])(
    "reports malformed development proxy navigation digest %s",
    async (digest) => {
      vi.stubEnv("NODE_ENV", "development");
      const onRequestError = vi.fn();
      const thrown = Object.assign(new Error("user error"), { digest });
      globalThis.__VINEXT_onRequestErrorHandler__ = onRequestError;

      try {
        const result = await runGeneratedMiddleware({
          isProxy: true,
          module: {
            proxy() {
              throw thrown;
            },
          },
          request: new Request("https://example.com/proxy-user-error"),
        });

        expect(result.response?.status).toBe(500);
        expect(thrown.message).toBe("user error");
        expect(onRequestError).toHaveBeenCalledWith(
          thrown,
          expect.any(Object),
          expect.objectContaining({ routeType: "proxy" }),
        );
      } finally {
        delete globalThis.__VINEXT_onRequestErrorHandler__;
        vi.unstubAllEnvs();
      }
    },
  );

  it("reports development proxy errors with non-string digests", async () => {
    vi.stubEnv("NODE_ENV", "development");
    const onRequestError = vi.fn();
    const thrown = Object.assign(new Error("user error"), {
      digest: {
        toString() {
          throw new Error("digest must not be coerced");
        },
      },
    });
    globalThis.__VINEXT_onRequestErrorHandler__ = onRequestError;

    try {
      const result = await runGeneratedMiddleware({
        isProxy: true,
        module: {
          proxy() {
            throw thrown;
          },
        },
        request: new Request("https://example.com/proxy-user-error"),
      });

      expect(result.response?.status).toBe(500);
      expect(onRequestError).toHaveBeenCalledWith(
        thrown,
        expect.any(Object),
        expect.objectContaining({ routeType: "proxy" }),
      );
    } finally {
      delete globalThis.__VINEXT_onRequestErrorHandler__;
      vi.unstubAllEnvs();
    }
  });

  it("relativizes the Location header for same-host redirects", async () => {
    const module = {
      default: (req: Request) => {
        const target = new URL("/another", req.url);
        return Response.redirect(target.toString(), 302);
      },
    };

    const result = await executeMiddleware({
      isProxy: false,
      module,
      request: new Request("http://127.0.0.1:39063/to?pathname=/another"),
    });

    expect(result.continue).toBe(false);
    expect(result.redirectUrl).toBe("/another");
    expect(result.redirectStatus).toBe(302);
    expect(result.response?.headers.get("Location")).toBe("/another");
  });

  it("preserves unconsumed request-header values on redirects", async () => {
    const module = {
      default: (req: Request) =>
        new Response(null, {
          status: 307,
          headers: {
            location: new URL("/another", req.url).toString(),
            "x-middleware-request-x-added": "forged-by-middleware",
          },
        }),
    };

    const result = await executeMiddleware({
      isProxy: false,
      module,
      request: new Request("http://localhost:3000/start"),
    });

    expect(result.responseHeaders?.get("x-middleware-request-x-added")).toBe(
      "forged-by-middleware",
    );
    expect(result.response?.headers.get("x-middleware-request-x-added")).toBe(
      "forged-by-middleware",
    );
  });

  it("preserves the search string when relativizing the Location header", async () => {
    const module = {
      default: (req: Request) => {
        const target = new URL("/another?foo=bar", req.url);
        return Response.redirect(target.toString(), 307);
      },
    };

    const result = await executeMiddleware({
      isProxy: false,
      module,
      request: new Request("http://localhost:3000/start"),
    });

    expect(result.redirectUrl).toBe("/another?foo=bar");
    expect(result.response?.headers.get("Location")).toBe("/another?foo=bar");
  });

  it("preserves the hash fragment when relativizing the Location header", async () => {
    const module = {
      default: (req: Request) =>
        Response.redirect(new URL("/new-home#fragment", req.url).toString(), 307),
    };

    const result = await executeMiddleware({
      isProxy: false,
      module,
      request: new Request("http://localhost:3000/with-fragment"),
    });

    expect(result.redirectUrl).toBe("/new-home#fragment");
  });

  it("leaves cross-origin Location headers absolute", async () => {
    const module = {
      default: () => Response.redirect("https://example.vercel.sh/", 307),
    };

    const result = await executeMiddleware({
      isProxy: false,
      module,
      request: new Request("http://127.0.0.1:39063/old-home?override=external"),
    });

    expect(result.continue).toBe(false);
    expect(result.redirectUrl).toBe("https://example.vercel.sh/");
    expect(result.response?.headers.get("Location")).toBe("https://example.vercel.sh/");
  });

  it("keeps same-host double-slash Location headers absolute", async () => {
    const target = "https://victim.example//evil.example/steal?token=secret#fragment";
    const module = {
      default: () => Response.redirect(target, 307),
    };

    const result = await executeMiddleware({
      isProxy: false,
      module,
      request: new Request("https://victim.example/start"),
    });

    expect(result.redirectUrl).toBe(target);
    expect(result.response?.headers.get("Location")).toBe(target);
  });

  it.each(["https://victim.example//", "https://victim.example//?next=1"])(
    "keeps a same-host bare double-slash Location absolute (%s)",
    async (target) => {
      const result = await executeMiddleware({
        isProxy: false,
        module: { default: () => Response.redirect(target, 307) },
        request: new Request("https://victim.example/start"),
      });

      expect(result.response?.headers.get("Location")).toBe(target);
    },
  );

  it("translates same-host redirects to x-nextjs-redirect for data requests", async () => {
    const module = {
      default: (req: Request) => Response.redirect(new URL("/new-home", req.url).toString(), 307),
    };

    const result = await executeMiddleware({
      isProxy: false,
      module,
      isDataRequest: true,
      request: new Request("http://localhost:3000/old-home"),
    });

    // The protocol: 200 response, no Location, x-nextjs-redirect header set.
    expect(result.continue).toBe(false);
    expect(result.response).toBeDefined();
    expect(result.response?.status).toBe(200);
    expect(result.response?.headers.get("x-nextjs-redirect")).toBe("/new-home");
    expect(result.response?.headers.get("Location")).toBeNull();
    // No HTTP redirect should be surfaced to upstream callers.
    expect(result.redirectUrl).toBeUndefined();
    expect(result.redirectStatus).toBeUndefined();
  });

  it("keeps same-host double-slash data redirects absolute when adding a trailing slash", async () => {
    const module = {
      default: () =>
        Response.redirect("https://victim.example//evil.example/steal?token=secret#fragment", 307),
    };

    const result = await executeMiddleware({
      isDataRequest: true,
      isProxy: false,
      module,
      request: new Request("https://victim.example/start"),
      trailingSlash: true,
    });

    expect(result.response?.status).toBe(200);
    expect(result.response?.headers.get("x-nextjs-redirect")).toBe(
      "https://victim.example//evil.example/steal/?token=secret#fragment",
    );
    expect(result.response?.headers.get("Location")).toBeNull();
  });

  it("preserves middleware cache opt-out when shaping data-request redirects", async () => {
    const module = {
      default: (req: Request) =>
        new Response(null, {
          status: 307,
          headers: {
            Location: new URL("/new-home", req.url).toString(),
            "x-middleware-cache": "no-cache",
            "x-middleware-rewrite": "/internal",
          },
        }),
    };

    const result = await executeMiddleware({
      isProxy: false,
      module,
      isDataRequest: true,
      request: new Request("http://localhost:3000/old-home"),
    });

    expect(result.continue).toBe(false);
    expect(result.response?.status).toBe(200);
    expect(result.response?.headers.get("x-nextjs-redirect")).toBe("/new-home");
    expect(result.response?.headers.get("x-middleware-cache")).toBe("no-cache");
    expect(result.response?.headers.get("x-middleware-rewrite")).toBeNull();
    expect(result.response?.headers.get("Location")).toBeNull();
    expect(result.redirectUrl).toBeUndefined();
  });

  it("translates external redirects to x-nextjs-redirect for data requests", async () => {
    const module = {
      default: () => Response.redirect("https://example.vercel.sh/", 307),
    };

    const result = await executeMiddleware({
      isDataRequest: true,
      isProxy: false,
      module,
      request: new Request("http://localhost:3000/old-home?override=external"),
    });

    expect(result.continue).toBe(false);
    expect(result.response?.status).toBe(200);
    expect(result.response?.headers.get("x-nextjs-redirect")).toBe("https://example.vercel.sh/");
    expect(result.response?.headers.get("Location")).toBeNull();
    expect(result.redirectUrl).toBeUndefined();
  });

  it("ignores a forged x-nextjs-data header when the caller did not opt in", async () => {
    // `x-nextjs-data` is in INTERNAL_HEADERS and gets stripped by the caller
    // before this function runs. The soft-redirect protocol is gated on the
    // explicit `isDataRequest` flag rather than the header on the request, so
    // forged headers can never reach the redirect translator.
    const module = {
      default: (req: Request) => Response.redirect(new URL("/new-home", req.url).toString(), 307),
    };

    const result = await executeMiddleware({
      isProxy: false,
      module,
      // The flag is intentionally NOT set — only the (forged) header is.
      request: new Request("http://localhost:3000/old-home", {
        headers: { "x-nextjs-data": "1" },
      }),
    });

    expect(result.redirectUrl).toBe("/new-home");
    expect(result.response?.status).toBe(307);
    expect(result.response?.headers.get("x-nextjs-redirect")).toBeNull();
  });

  it("does not translate redirects to x-nextjs-redirect when x-nextjs-data is absent", async () => {
    const module = {
      default: (req: Request) => Response.redirect(new URL("/new-home", req.url).toString(), 307),
    };

    const result = await executeMiddleware({
      isProxy: false,
      module,
      request: new Request("http://localhost:3000/old-home"),
    });

    expect(result.continue).toBe(false);
    expect(result.redirectUrl).toBe("/new-home");
    expect(result.response?.status).toBe(307);
    expect(result.response?.headers.get("x-nextjs-redirect")).toBeNull();
  });
});

// basePath handling. Mirrors Next.js getNextPathnameInfo semantics: the
// middleware adapter receives the original URL, NextURL strips the prefix for
// nextUrl.pathname, and nextUrl.basePath reflects whether the URL actually
// carried the configured prefix. Reference:
// test/e2e/middleware-base-path/test/index.test.ts (canary) — including the
// "should execute from absolute paths" case for out-of-basePath requests.
describe("middleware nextUrl basePath", () => {
  function captureModule() {
    const captured: { request?: NextRequest } = {};
    const module = {
      default: (req: NextRequest) => {
        captured.request = req;
        return undefined;
      },
    };
    return { captured, module };
  }

  it("re-adds basePath for App Router calls that pass a stripped pathname (hadBasePath: true)", async () => {
    const { captured, module } = captureModule();

    // Mirrors applyAppMiddleware: the request URL and cleanPathname are both
    // already basePath-stripped, and hadBasePath is asserted explicitly.
    const result = await executeMiddleware({
      basePath: "/app",
      hadBasePath: true,
      isProxy: false,
      module,
      normalizedPathname: "/dashboard",
      request: new Request("http://localhost:3000/dashboard?q=1"),
    });

    expect(result.continue).toBe(true);
    expect(captured.request?.nextUrl.basePath).toBe("/app");
    expect(captured.request?.nextUrl.pathname).toBe("/dashboard");
    // req.url mirrors the un-stripped URL Next.js middleware receives.
    expect(new URL(captured.request!.url).pathname).toBe("/app/dashboard");
    expect(new URL(captured.request!.url).search).toBe("?q=1");
  });

  it("preserves the downstream request body when restoring basePath", async () => {
    const { module } = captureModule();
    const request = new Request("http://localhost:3000/action", {
      body: "action-body",
      method: "POST",
    });

    await executeMiddleware({
      basePath: "/app",
      hadBasePath: true,
      isProxy: false,
      module,
      normalizedPathname: "/action",
      request,
    });

    await expect(request.text()).resolves.toBe("action-body");
  });

  it("keeps basePath active for Pages flow requests whose URL carries the prefix", async () => {
    const { captured, module } = captureModule();

    // Mirrors the prod-server/deploy adapters: the runMiddleware closure
    // passes the original prefixed URL and no normalizedPathname/hadBasePath.
    const result = await executeMiddleware({
      basePath: "/root",
      isProxy: false,
      module,
      request: new Request("http://localhost:3000/root/dashboard"),
    });

    expect(result.continue).toBe(true);
    expect(captured.request?.nextUrl.basePath).toBe("/root");
    expect(captured.request?.nextUrl.pathname).toBe("/dashboard");
    expect(new URL(captured.request!.url).pathname).toBe("/root/dashboard");
  });

  it("clears nextUrl.basePath for absolute paths outside the configured basePath", async () => {
    const { captured, module } = captureModule();

    // Out-of-basePath request (issue #1830): the adapter passes the bare URL,
    // and the middleware must see basePath === "" so it can redirect the
    // request into the basePath.
    const result = await executeMiddleware({
      basePath: "/root",
      isProxy: false,
      module,
      request: new Request("http://localhost:3000/about"),
    });

    expect(result.continue).toBe(true);
    expect(captured.request?.nextUrl.basePath).toBe("");
    expect(captured.request?.nextUrl.pathname).toBe("/about");
    // The prefix must NOT be re-added for out-of-basePath requests.
    expect(new URL(captured.request!.url).pathname).toBe("/about");
  });

  it("evaluates matchers against the basePath-stripped pathname", async () => {
    const { captured, module } = captureModule();
    const moduleWithMatcher = { ...module, config: { matcher: "/dashboard" } };

    // The matcher is written against the stripped path ("/dashboard"), but the
    // Pages adapters pass the prefixed URL — the runtime must strip before
    // matching, like Next.js does.
    const result = await executeMiddleware({
      basePath: "/root",
      isProxy: false,
      module: moduleWithMatcher,
      request: new Request("http://localhost:3000/root/dashboard"),
    });

    expect(result.continue).toBe(true);
    expect(captured.request?.nextUrl.basePath).toBe("/root");
    expect(captured.request?.nextUrl.pathname).toBe("/dashboard");
  });

  // Ported from Next.js:
  // test/e2e/middleware-custom-matchers-basepath/test/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-custom-matchers-basepath/test/index.test.ts
  it("does not apply a custom matcher outside the configured basePath", async () => {
    const { captured, module } = captureModule();

    const result = await executeMiddleware({
      basePath: "/docs",
      isProxy: false,
      module: { ...module, config: { matcher: "/hello" } },
      request: new Request("http://localhost:3000/hello"),
    });

    expect(result.continue).toBe(true);
    expect(captured.request).toBeUndefined();
  });

  it("matches a custom matcher after decoding its encoded basePath", async () => {
    const { captured, module } = captureModule();

    const result = await executeMiddleware({
      basePath: "/docs",
      isProxy: false,
      module: { ...module, config: { matcher: "/hello" } },
      request: new Request("http://localhost:3000/%64ocs/hello"),
    });

    expect(result.continue).toBe(true);
    expect(captured.request?.nextUrl.pathname).toBe("/%64ocs/hello");
  });

  it.each(["%2F", "%3F", "%23"])(
    "matches a basePath root matcher through decoded terminal %s",
    async (encoded) => {
      const { captured, module } = captureModule();

      await executeMiddleware({
        basePath: "/docs",
        isProxy: false,
        module: { ...module, config: { matcher: "/" } },
        request: new Request(`http://localhost:3000/docs${encoded}`),
      });

      expect(captured.request?.nextUrl.pathname).toBe(`/docs${encoded}`);
    },
  );

  it("matches encoded aliases while exposing the raw pathname to middleware", async () => {
    // Next.js tries middleware matchers against both the request pathname and
    // its decoded form, while NextRequest keeps the original encoded value.
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/lib/router-utils/resolve-routes.ts
    const { captured, module } = captureModule();
    const moduleWithMatcher = { ...module, config: { matcher: "/about" } };

    const result = await executeMiddleware({
      isProxy: false,
      module: moduleWithMatcher,
      request: new Request("http://localhost:3000/%61bout"),
    });

    expect(result.continue).toBe(true);
    expect(captured.request?.nextUrl.pathname).toBe("/%61bout");
  });
});

// With `skipProxyUrlNormalize`, Pages adapters hand middleware the raw
// `/_next/data/<buildId>/<page>.json` URL. Next.js compiles every matcher with
// an optional `_next/data/<buildId>` prefix and `.json` suffix, so a matcher
// guarding a page also guards its data URL, including one with a stale buildId.
// https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/build/analysis/get-page-static-info.ts
describe("middleware matching for raw data requests", () => {
  async function observedPathname(
    pathname: string,
    matcher: string,
    options: {
      basePath?: string;
      i18nConfig?: { defaultLocale: string; locales: string[] };
      isDataRequest?: boolean;
      isStaleDataRequest?: boolean;
      matcherConfig?: unknown;
      headers?: HeadersInit;
    } = {},
  ): Promise<string | undefined> {
    let observed: string | undefined;
    await executeMiddleware({
      basePath: options.basePath,
      i18nConfig: options.i18nConfig,
      isDataRequest: options.isDataRequest ?? true,
      isStaleDataRequest: options.isStaleDataRequest,
      isProxy: false,
      module: {
        config: { matcher: options.matcherConfig ?? matcher },
        default(request: NextRequest) {
          observed = request.nextUrl.pathname;
          return new Response("forbidden", { status: 403 });
        },
      },
      request: new Request(`http://localhost:3000${pathname}`, { headers: options.headers }),
    });
    return observed;
  }

  it.each([
    ["the current build", "/_next/data/build-id/admin.json", "/admin"],
    ["a stale build", "/_next/data/stale-build/admin.json", "/admin"],
    ["the index page", "/_next/data/build-id/index.json", "/"],
    // vinext routes this URL to the `/admin` page, so its guard must apply.
    ["a nested index page", "/_next/data/build-id/admin/index.json", "/admin"],
    ["an encoded page path", "/_next/data/build-id/adm%69n.json", "/admin"],
  ])("applies a page matcher to the data URL of %s", async (_label, pathname, matcher) => {
    // Middleware still observes the raw URL it was given.
    await expect(observedPathname(pathname, matcher)).resolves.toBe(pathname);
  });

  it("applies a page matcher to a data URL inside basePath", async () => {
    await expect(
      observedPathname("/docs/_next/data/build-id/admin.json", "/admin", { basePath: "/docs" }),
    ).resolves.toBe("/_next/data/build-id/admin.json");
  });

  it.each(["/_next/data/build-id/fr/admin.json", "/_next/data/build-id/admin.json"])(
    "applies a page matcher to the locale data URL %s",
    async (pathname) => {
      const i18nConfig = { defaultLocale: "en", locales: ["en", "fr"] };
      await expect(observedPathname(pathname, "/admin", { i18nConfig })).resolves.toBe(pathname);
    },
  );

  it.each([
    ["a different page", "/_next/data/build-id/admin/settings.json"],
    ["a sibling page", "/_next/data/build-id/administrator.json"],
  ])("does not widen an exact matcher to %s", async (_label, pathname) => {
    await expect(observedPathname(pathname, "/admin")).resolves.toBeUndefined();
  });

  it("applies has conditions to a page matcher on its data URL", async () => {
    const matcherConfig = [{ source: "/admin", missing: [{ type: "cookie", key: "session" }] }];
    const pathname = "/_next/data/build-id/admin.json";
    await expect(observedPathname(pathname, "/admin", { matcherConfig })).resolves.toBe(pathname);
    await expect(
      observedPathname(pathname, "/admin", { matcherConfig, headers: { cookie: "session=1" } }),
    ).resolves.toBeUndefined();
  });

  // Next.js normalizes only a current-build data URL. A stale one is matched
  // raw against the compiled matcher: optional `_next/data/<buildId>` prefix,
  // internal locale segment under i18n, optional `.json` suffix. Every row was
  // observed on Next.js 16.2.7 with `skipProxyUrlNormalize`.
  it.each([
    ["/admin", "/_next/data/stale/admin.json", true, true],
    ["/admin", "/_next/data/stale/other.json", true, false],
    ["/admin", "/_next/data/stale/admin/index.json", true, false],
    ["/", "/_next/data/stale/index.json", true, true],
    ["/_next/data/:path*", "/_next/data/stale/admin.json", true, true],
    ["/_next/data/:path*", "/_next/data/build-id/admin.json", false, false],
    ["/report.json", "/_next/data/stale/report.json", true, true],
    ["/report.json", "/_next/data/stale/report.json.json", true, true],
    ["/report.json", "/_next/data/build-id/report.json", false, false],
  ])("matches %s against %s like Next.js", async (matcher, pathname, stale, invoked) => {
    const observed = await observedPathname(pathname, matcher, { isStaleDataRequest: stale });
    expect(observed).toBe(invoked ? pathname : undefined);
  });

  it.each([
    ["/admin", "/_next/data/stale/admin.json", true, false],
    ["/admin", "/_next/data/stale/fr/admin.json", true, true],
    ["/admin", "/_next/data/stale/zz/admin.json", true, true],
    ["/admin", "/_next/data/build-id/admin.json", false, true],
    ["/admin", "/_next/data/build-id/fr/admin.json", false, true],
    [{ source: "/admin", locale: false }, "/_next/data/stale/admin.json", true, true],
    [{ source: "/admin", locale: false }, "/_next/data/stale/fr/admin.json", true, false],
    [{ source: "/admin", locale: false }, "/_next/data/build-id/en/admin.json", false, false],
  ])("matches %j against %s with i18n like Next.js", async (matcher, pathname, stale, invoked) => {
    const observed = await observedPathname(pathname, "", {
      i18nConfig: { defaultLocale: "en", locales: ["en", "fr"] },
      isStaleDataRequest: stale,
      matcherConfig: [matcher],
    });
    expect(observed).toBe(invoked ? pathname : undefined);
  });

  it("leaves ordinary requests matched against their own pathname", async () => {
    await expect(
      observedPathname("/_next/data/build-id/admin.json", "/admin", { isDataRequest: false }),
    ).resolves.toBeUndefined();
  });
});

describe("middleware rewrite to an unreserved-escaped pathname", () => {
  it("routes the rewrite like a request to its canonical pathname", async () => {
    const { NextResponse } = await import("../packages/vinext/src/shims/server.js");
    const result = await executeMiddleware({
      isProxy: false,
      module: {
        default(request: Request) {
          return NextResponse.rewrite(new URL("/%61bout/caf%C3%A9?x=%61", request.url));
        },
      },
      request: new Request("http://localhost:3000/start"),
    });

    expect(result.continue).toBe(true);
    expect(result.rewriteUrl).toBe("/about/caf%C3%A9?x=%61");
  });

  it("recognizes an unreserved-escaped basePath in the rewrite", async () => {
    const { NextResponse } = await import("../packages/vinext/src/shims/server.js");
    const result = await executeMiddleware({
      basePath: "/docs",
      hadBasePath: true,
      isProxy: false,
      module: {
        default(request: Request) {
          return NextResponse.rewrite(new URL("/%64ocs/%61bout", request.url));
        },
      },
      normalizedPathname: "/start",
      request: new Request("http://localhost:3000/start"),
    });

    expect(result.rewriteHadBasePath).toBe(true);
    expect(result.rewriteUrl).toBe("/about");
  });
});

// NextURL reports a loopback host as `localhost`, so URLs that middleware
// builds from `request.url` or `request.nextUrl` name it that way. Next.js
// compares them with the request as two NextURLs, which keeps them on the
// request's origin:
// https://github.com/vercel/next.js/blob/canary/packages/next/src/server/web/adapter.ts
describe("middleware on a loopback host", () => {
  it.each(["http://127.0.0.1:39063", "http://[::1]:39063"])(
    "sees %s as localhost and keeps its rewrites and redirects local",
    async (origin) => {
      const { NextResponse } = await import("../packages/vinext/src/shims/server.js");
      const seen: string[] = [];
      const rewrite = await executeMiddleware({
        isProxy: false,
        module: {
          default(request: NextRequest) {
            seen.push(request.url, request.nextUrl.href);
            const url = request.nextUrl.clone();
            url.pathname = "/rewritten";
            return NextResponse.rewrite(url);
          },
        },
        request: new Request(`${origin}/start?x=1`),
      });

      expect(seen).toEqual([
        "http://localhost:39063/start?x=1",
        "http://localhost:39063/start?x=1",
      ]);
      expect(rewrite.continue).toBe(true);
      expect(rewrite.rewriteUrl).toBe("/rewritten?x=1");

      const redirect = await executeMiddleware({
        isProxy: false,
        module: {
          default: (request: Request) => NextResponse.redirect(new URL("/elsewhere", request.url)),
        },
        request: new Request(`${origin}/start`),
      });

      expect(redirect.redirectUrl).toBe("/elsewhere");
      expect(redirect.response?.headers.get("Location")).toBe("/elsewhere");
    },
  );

  it("keeps a rewrite to another loopback port external", async () => {
    const { NextResponse } = await import("../packages/vinext/src/shims/server.js");
    const result = await executeMiddleware({
      isProxy: false,
      module: {
        default: () => NextResponse.rewrite("http://127.0.0.1:4000/target"),
      },
      request: new Request("http://127.0.0.1:39063/start"),
    });

    expect(result.rewriteUrl).toBe("http://127.0.0.1:4000/target");
  });

  // With `skipProxyUrlNormalize`, Next.js keeps `request.url` raw (NextRequest
  // reads `__NEXT_NO_MIDDLEWARE_URL_NORMALIZE`) and its adapter leaves a
  // redirect's Location as middleware set it. Its router then relativizes the
  // Location against the raw request origin, without collapsing loopback
  // hosts (`getRelativeURL(value, initUrl)` in
  // packages/next/src/server/lib/router-utils/resolve-routes.ts):
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/web/adapter.ts
  it("keeps the raw URL and relativizes the Location raw under skipProxyUrlNormalize", async () => {
    const { NextResponse } = await import("../packages/vinext/src/shims/server.js");
    vi.stubEnv("__NEXT_NO_MIDDLEWARE_URL_NORMALIZE", "true");
    try {
      const seen: string[] = [];
      const fromNextUrl = await executeMiddleware({
        isProxy: false,
        module: {
          default(request: NextRequest) {
            seen.push(request.url, request.nextUrl.href);
            return NextResponse.redirect(request.nextUrl);
          },
        },
        request: new Request("http://127.0.0.1:39063/start"),
      });
      expect(seen).toEqual(["http://127.0.0.1:39063/start", "http://localhost:39063/start"]);
      expect(fromNextUrl.redirectUrl).toBe("http://localhost:39063/start");
      expect(fromNextUrl.response?.headers.get("Location")).toBe("http://localhost:39063/start");

      const sameHost = await executeMiddleware({
        isProxy: false,
        module: {
          default: (request: Request) => NextResponse.redirect(new URL("/elsewhere", request.url)),
        },
        request: new Request("http://127.0.0.1:39063/start"),
      });
      expect(sameHost.redirectUrl).toBe("/elsewhere");
      expect(sameHost.response?.headers.get("Location")).toBe("/elsewhere");

      const otherLoopback = await executeMiddleware({
        isProxy: false,
        module: { default: () => NextResponse.redirect("http://127.0.0.2:39063/elsewhere") },
        request: new Request("http://127.0.0.1:39063/start"),
      });
      expect(otherLoopback.redirectUrl).toBe("http://127.0.0.2:39063/elsewhere");

      const data = await executeMiddleware({
        isDataRequest: true,
        isProxy: false,
        module: {
          default: (request: Request) => NextResponse.redirect(new URL("/elsewhere", request.url)),
        },
        request: new Request("http://127.0.0.1:39063/start"),
      });
      expect(data.response?.headers.get("x-nextjs-redirect")).toBe("/elsewhere");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // Next.js's adapter takes `skipProxyUrlNormalize` as a param that wins over
  // the define, and then sets `request.url` to the raw URL itself. The Pages
  // dev server runs a host-side copy of the middleware runtime that the app's
  // define never reaches, so it passes the option.
  it("keeps the raw URL and the raw Location origin on the Pages dev path without the define", async () => {
    const { NextResponse } = await import("../packages/vinext/src/shims/server.js");
    const { runMiddleware } = await import("../packages/vinext/src/server/middleware.js");
    expect(process.env.__NEXT_NO_MIDDLEWARE_URL_NORMALIZE).toBeUndefined();
    const seen: string[] = [];
    const runner = {
      import: async () => ({
        default(request: NextRequest) {
          seen.push(request.url, request.nextUrl.href);
          return NextResponse.redirect(request.nextUrl);
        },
      }),
    };
    const run = (skipProxyUrlNormalize: boolean, isDataRequest = false) =>
      runMiddleware(
        runner as unknown as Parameters<typeof runMiddleware>[0],
        "/fake/middleware.ts",
        new Request("http://127.0.0.1:39063/start"),
        undefined,
        undefined,
        undefined,
        isDataRequest,
        undefined,
        undefined,
        undefined,
        undefined,
        skipProxyUrlNormalize,
      );

    const skipped = await run(true);
    expect(seen).toEqual(["http://127.0.0.1:39063/start", "http://localhost:39063/start"]);
    // `localhost` is another origin than the raw `127.0.0.1` one.
    expect(skipped.redirectUrl).toBe("http://localhost:39063/start");
    expect(skipped.response?.headers.get("Location")).toBe("http://localhost:39063/start");

    const data = await run(true, true);
    expect(data.response?.headers.get("x-nextjs-redirect")).toBe("/start");

    seen.length = 0;
    const normalized = await run(false);
    expect(seen).toEqual(["http://localhost:39063/start", "http://localhost:39063/start"]);
    expect(normalized.redirectUrl).toBe("/start");
  });

  // With `skipProxyUrlNormalize`, Next.js's adapter leaves
  // `x-middleware-rewrite` as set and resolve-routes relativizes it against
  // the raw server URL, so another loopback host stays external:
  // packages/next/src/server/lib/router-utils/resolve-routes.ts
  it("compares rewrite origins raw under skipProxyUrlNormalize", async () => {
    const { NextResponse } = await import("../packages/vinext/src/shims/server.js");
    const rewriteTo = (target: (request: Request) => string | URL, skip: boolean) =>
      executeMiddleware({
        isProxy: false,
        module: { default: (request: Request) => NextResponse.rewrite(target(request)) },
        request: new Request("http://127.0.0.1:39063/start"),
        skipProxyUrlNormalize: skip,
      });

    const otherHost = () => "http://127.0.0.2:39063/target";
    expect((await rewriteTo(otherHost, true)).rewriteUrl).toBe("http://127.0.0.2:39063/target");
    expect((await rewriteTo(otherHost, false)).rewriteUrl).toBe("/target");

    const sameHost = (request: Request) => new URL("/target", request.url);
    expect((await rewriteTo(sameHost, true)).rewriteUrl).toBe("/target");
  });

  // Next.js's adapter formats a redirect or rewrite destination on the
  // request's host as a NextURL, naming a loopback host `localhost`, and a
  // data request's soft redirect always:
  // packages/next/src/server/web/adapter.ts
  it("names a loopback destination localhost as a NextURL does", async () => {
    const { NextResponse } = await import("../packages/vinext/src/shims/server.js");
    const run = (
      respond: () => Response,
      extra: { isDataRequest?: boolean; skipProxyUrlNormalize?: boolean } = {},
    ) =>
      executeMiddleware({
        isProxy: false,
        module: { default: respond },
        request: new Request("http://127.0.0.1:39063/start"),
        ...extra,
      });

    const otherProtocol = () => NextResponse.redirect("https://127.0.0.1:39063/x");
    expect((await run(otherProtocol)).redirectUrl).toBe("https://localhost:39063/x");

    const otherPort = () => NextResponse.redirect("http://127.0.0.1:4000/x");
    expect((await run(otherPort)).redirectUrl).toBe("http://127.0.0.1:4000/x");
    for (const skipProxyUrlNormalize of [false, true]) {
      const data = await run(otherPort, { isDataRequest: true, skipProxyUrlNormalize });
      expect(data.response?.headers.get("x-nextjs-redirect")).toBe("http://localhost:4000/x");
    }

    const rewrite = () => NextResponse.rewrite("https://127.0.0.1:39063/target");
    expect((await run(rewrite)).rewriteUrl).toBe("https://localhost:39063/target");
    expect((await run(rewrite, { skipProxyUrlNormalize: true })).rewriteUrl).toBe(
      "https://127.0.0.1:39063/target",
    );
  });

  // Next.js's adapter does all of its redirect Location normalization inside
  // `if (!skipProxyUrlNormalize)`, so `trailingSlash` does not re-slash the
  // Location; the router only makes it relative. A data request's soft
  // redirect is formatted by NextURL, which keeps the destination's own slash.
  it("leaves a Location's trailing slash alone under skipProxyUrlNormalize", async () => {
    const { NextResponse } = await import("../packages/vinext/src/shims/server.js");
    const redirectTo = (target: string, isDataRequest = false) =>
      executeMiddleware({
        isDataRequest,
        isProxy: false,
        module: {
          default: (request: Request) => NextResponse.redirect(new URL(target, request.url)),
        },
        request: new Request("http://127.0.0.1:39063/start/"),
        skipProxyUrlNormalize: true,
        trailingSlash: true,
      });

    const kept = await redirectTo("/target");
    expect(kept.redirectUrl).toBe("/target");
    expect(kept.response?.headers.get("Location")).toBe("/target");

    const data = await redirectTo("/target", true);
    expect(data.response?.headers.get("x-nextjs-redirect")).toBe("/target");
  });

  // The host the request was made to still picks the i18n domain, as the
  // request's headers do for Next.js's NextURL, though the URL reports
  // `localhost`:
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/web/spec-extension/request.ts
  it("picks a loopback i18n domain from the requested host", async () => {
    const seen: Array<{ hostname: string; locale: string; domain?: string }> = [];
    await executeMiddleware({
      i18nConfig: {
        locales: ["en", "fr"],
        defaultLocale: "en",
        domains: [{ domain: "127.0.0.1", defaultLocale: "fr" }],
      },
      isProxy: false,
      module: {
        default(request: NextRequest) {
          seen.push({
            hostname: request.nextUrl.hostname,
            locale: request.nextUrl.locale,
            domain: request.nextUrl.domainLocale?.domain,
          });
        },
      },
      request: new Request("http://127.0.0.1:39063/start"),
    });

    expect(seen).toEqual([{ hostname: "localhost", locale: "fr", domain: "127.0.0.1" }]);
  });
});

describe("middleware rewrite carrying x-middleware-next", () => {
  // next-intl's App Router playground proxy builds a rewrite from the headers
  // of the `NextResponse.next()` its i18n middleware returned, so the response
  // carries both `x-middleware-next` and `x-middleware-rewrite`. Next.js drops
  // `x-middleware-next` and applies the rewrite:
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/lib/router-utils/resolve-routes.ts
  // https://github.com/amannn/next-intl/blob/main/examples/example-app-router-playground/src/proxy.ts
  it("applies the rewrite instead of continuing to the original path", async () => {
    const { NextResponse } = await import("../packages/vinext/src/shims/server.js");
    const result = await executeMiddleware({
      isProxy: false,
      module: {
        default(request: Request) {
          const next = NextResponse.next({ headers: { "x-from-next": "1" } });
          return NextResponse.rewrite(new URL("/de/about/v2", request.url), {
            headers: next.headers,
          });
        },
      },
      request: new Request("http://localhost:3000/de/about"),
    });

    expect(result.continue).toBe(true);
    expect(result.rewriteUrl).toBe("/de/about/v2");
    expect(result.responseHeaders?.get("x-from-next")).toBe("1");
    expect(result.responseHeaders?.has("x-middleware-next")).toBe(false);
  });

  it("still lets a redirect win over x-middleware-next", async () => {
    const result = await executeMiddleware({
      isProxy: false,
      module: {
        default: () =>
          new Response(null, {
            status: 307,
            headers: { Location: "/elsewhere", "x-middleware-next": "1" },
          }),
      },
      request: new Request("http://localhost:3000/start"),
    });

    expect(result.continue).toBe(false);
    expect(result.redirectUrl).toBe("/elsewhere");
  });
});

describe("middleware message headers", () => {
  // Next.js drops `ipcForbiddenHeaders` and `content-length` from every
  // middleware response before using its headers, so middleware that copies
  // the request's headers onto its response can't set what frames the reply:
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/lib/router-utils/resolve-routes.ts
  const messageHeaders = {
    "Content-Length": "5",
    "Content-Encoding": "gzip",
    "Transfer-Encoding": "chunked",
    Connection: "close",
    "Keep-Alive": "timeout=5",
    Keepalive: "true",
    "Accept-Encoding": "br",
    Expect: "100-continue",
  };
  const headers = { ...messageHeaders, "x-pathname": "/search" };

  function expectNoMessageHeaders(target: Headers | undefined) {
    expect(target?.get("x-pathname")).toBe("/search");
    for (const name of Object.keys(messageHeaders)) {
      expect(target?.has(name)).toBe(false);
    }
  }

  async function run(
    handler: (request: Request) => Response | Promise<Response>,
    isDataRequest?: boolean,
  ) {
    return executeMiddleware({
      isProxy: false,
      isDataRequest,
      module: { default: handler },
      request: new Request("http://localhost:3000/search"),
    });
  }

  it("does not stage them from NextResponse.next()", async () => {
    const { NextResponse } = await import("../packages/vinext/src/shims/server.js");
    const result = await run(() => NextResponse.next({ headers }));

    expect(result.continue).toBe(true);
    expectNoMessageHeaders(result.responseHeaders);
  });

  it("does not stage them from NextResponse.rewrite()", async () => {
    const { NextResponse } = await import("../packages/vinext/src/shims/server.js");
    const result = await run((request) =>
      NextResponse.rewrite(new URL("/rewritten", request.url), { headers }),
    );

    expect(result.continue).toBe(true);
    expect(result.rewriteUrl).toBe("/rewritten");
    expectNoMessageHeaders(result.responseHeaders);
  });

  it("drops them from a redirect", async () => {
    const { NextResponse } = await import("../packages/vinext/src/shims/server.js");
    const result = await run((request) =>
      NextResponse.redirect(new URL("/elsewhere", request.url), { headers }),
    );

    expect(result.redirectUrl).toBe("/elsewhere");
    expectNoMessageHeaders(result.responseHeaders);
    expectNoMessageHeaders(result.response?.headers);
  });

  it("drops them from a data request's soft redirect", async () => {
    const { NextResponse } = await import("../packages/vinext/src/shims/server.js");
    const result = await run(
      (request) => NextResponse.redirect(new URL("/elsewhere", request.url), { headers }),
      true,
    );

    expect(result.response?.headers.get("x-nextjs-redirect")).toBe("/elsewhere");
    expectNoMessageHeaders(result.response?.headers);
  });

  it("drops them from middleware's own response", async () => {
    const result = await run(() => new Response("blocked", { status: 403, headers }));

    expect(result.continue).toBe(false);
    expectNoMessageHeaders(result.response?.headers);
    await expect(result.response?.text()).resolves.toBe("blocked");
  });
});

describe("middleware origin", () => {
  const i18nConfig = {
    defaultLocale: "en",
    domains: [{ defaultLocale: "fr", domain: "example.fr" }],
    locales: ["en", "fr"],
  };

  async function observe(request: Request, middlewareOrigin?: string) {
    let seen: { domain?: string; url: string } | undefined;
    const run = () =>
      executeMiddleware({
        i18nConfig,
        isProxy: false,
        module: {
          default(req: NextRequest) {
            seen = { domain: req.nextUrl.domainLocale?.domain, url: req.url };
          },
        },
        request,
      });
    if (middlewareOrigin) {
      await runWithExecutionContext({ middlewareOrigin, waitUntil() {} }, run);
    } else {
      await run();
    }
    return seen;
  }

  it("runs on a server-owned origin with the requested host's domain locale", async () => {
    const request = new Request("http://example.fr/about", { headers: { host: "example.fr" } });
    expect(await observe(request, "http://localhost:3000")).toEqual({
      domain: "example.fr",
      url: "http://localhost:3000/about",
    });
  });

  it("keeps the request URL's host for the domain locale without a server origin", async () => {
    // A trusted X-Forwarded-Host keeps the request origin, while Host can
    // still name the upstream.
    const request = new Request("http://example.fr/about", {
      headers: { host: "origin.internal" },
    });
    expect(await observe(request)).toEqual({
      domain: "example.fr",
      url: "http://example.fr/about",
    });
  });
});
