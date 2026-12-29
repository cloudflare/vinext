/**
 * Ported from Next.js: test/unit/web-runtime/next-request-node.test.ts
 * https://github.com/vercel/next.js/blob/v16.6.0-canary.39/test/unit/web-runtime/next-request-node.test.ts
 *
 * Upstream keeps this file out of the edge-runtime Jest environment so that it
 * tests the Node runtime. Vitest runs it on Node.
 *
 * Not ported:
 * - "serializes the normalized url lazily and only once when read first":
 *   vinext's NextRequest builds its NextURL and serializes `url` in the
 *   constructor, so `NextURL.prototype.toString` has run before `url` is read.
 * - "preserves lazy Node NextRequest headers identity, cookies sync, and
 *   util.inspect across materialization", "supports every Request.prototype
 *   getter (including duplex, isReloadNavigation, isHistoryNavigation) on lazy
 *   Node NextRequest", "preserves lazy Node NextRequest signal identity and
 *   abort propagation across materialization" and "matches eager URL
 *   resolution, method normalization, header formatting, and closed-response
 *   signals on lazy Node NextRequest": they test Next.js's internal
 *   `createLazyNodeNextRequest`, `NextRequestAdapter`, `NodeNextRequest` and
 *   `addRequestMeta`, which vinext has no counterpart of.
 */
import { expect, expectTypeOf, it } from "vite-plus/test";
import { NextRequest } from "../../packages/vinext/src/shims/server.js";

it("should have 1 required parameter for constructor", () => {
  expect(NextRequest.length).toBe(1);
});

it("should allow the 2nd parameter to be undefined", () => {
  const request = new NextRequest("https://vercel.com");
  expectTypeOf(request).toMatchTypeOf<NextRequest>();

  expect(new NextRequest("https://vercel.com")).toHaveProperty("nextUrl.pathname", "/");
});

it("should clone Request with headers", () => {
  const request = new Request("https://example.com", {
    headers: { "x-foo": "bar" },
  });

  const nextRequest = new NextRequest(request);

  expect(Object.fromEntries(nextRequest.headers)).toEqual(Object.fromEntries(request.headers));

  // Second argument should override headers
  const headers = new Headers({ "x-header": "some header" });
  const nextRequest2 = new NextRequest(request, { headers });

  expect(Object.fromEntries(nextRequest2.headers)).toEqual(Object.fromEntries(headers));
});

it("should handle Request with body", () => {
  let nextRequest = new NextRequest("https://example.com", {
    body: new ReadableStream(),
    method: "POST",
  });
  expect(nextRequest.body).toBeTruthy();
  expect(nextRequest.method).toBe("POST");

  const request = new Request("https://example.com", {
    body: new ReadableStream(),
    method: "POST",
    // @ts-expect-error this exists but not in type
    duplex: "half",
  });

  nextRequest = new NextRequest(request);

  expect(nextRequest.body).toBeTruthy();
  expect(nextRequest.method).toBe("POST");
});

it("preserves url when nextUrl is mutated before the first url read", () => {
  const req = new NextRequest("https://example.com/original?a=1");
  const nextUrl = req.nextUrl;
  nextUrl.pathname = "/mutated";
  expect(req.nextUrl).toBe(nextUrl);
  expect(req.url).toBe("https://example.com/original?a=1");
});

it("uses the original host header to resolve the domain locale", () => {
  const domain = { domain: "fr.example.com", defaultLocale: "fr" };
  const req = new NextRequest("https://example.com/fr/page", {
    headers: { host: "fr.example.com:8080" },
    nextConfig: {
      i18n: { locales: ["en", "fr"], defaultLocale: "en", domains: [domain] },
    },
  });
  req.headers.set("host", "example.com");

  expect(req.nextUrl.domainLocale).toEqual(domain);
  expect(req.url).toBe("https://example.com/page");
});

it("uses the base path and default locale from construction", () => {
  const nextConfig = {
    basePath: "/shop",
    i18n: { locales: ["en", "nl"], defaultLocale: "en" },
  };
  const req = new NextRequest("https://example.com/shop/en/page", {
    nextConfig,
  });
  nextConfig.basePath = "/other";
  nextConfig.i18n.defaultLocale = "nl";

  expect(req.url).toBe("https://example.com/shop/page");
  expect(req.nextUrl.basePath).toBe("/shop");
  expect(req.nextUrl.defaultLocale).toBe("en");
  expect(req.nextUrl.pathname).toBe("/page");
});

it("keeps url independent of a nextUrl override in either access order", () => {
  class CustomRequest extends NextRequest {
    get nextUrl() {
      const url = super.nextUrl.clone();
      url.pathname = "/custom";
      return url;
    }
  }

  const url = "https://example.com/original";
  const urlFirst = new CustomRequest(url);
  expect(urlFirst.url).toBe(url);
  expect(urlFirst.nextUrl.pathname).toBe("/custom");

  const nextUrlFirst = new CustomRequest(url);
  expect(nextUrlFirst.nextUrl.pathname).toBe("/custom");
  expect(nextUrlFirst.url).toBe(url);
});
