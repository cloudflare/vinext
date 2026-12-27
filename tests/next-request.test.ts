import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { NextRequest, NextURL } from "../packages/vinext/src/shims/server.js";

describe("NextRequest URL and config semantics", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // Ported from Next.js: test/unit/web-runtime/next-request-node.test.ts
  // https://github.com/vercel/next.js/blob/0a904678683422544595e6af17614f3f7be583bc/test/unit/web-runtime/next-request-node.test.ts
  it("preserves url when nextUrl is mutated before the first url read", () => {
    const req = new NextRequest("https://example.com/original?a=1");
    const nextUrl = req.nextUrl;
    nextUrl.pathname = "/mutated";
    nextUrl.searchParams.set("b", "2");

    expect(req.nextUrl).toBe(nextUrl);
    expect(req.nextUrl.pathname).toBe("/mutated");
    expect(req.url).toBe("https://example.com/original?a=1");
  });

  it("preserves url when url is read before nextUrl is accessed and mutated", () => {
    const req = new NextRequest("https://example.com/original/?a=1");

    expect(req.url).toBe("https://example.com/original?a=1");
    req.nextUrl.pathname = "/mutated";
    req.nextUrl.searchParams.set("b", "2");
    expect(req.nextUrl.pathname).toBe("/mutated");
    expect(req.url).toBe("https://example.com/original?a=1");
  });

  // Ported from Next.js: test/unit/web-runtime/next-request-node.test.ts
  // https://github.com/vercel/next.js/blob/0a904678683422544595e6af17614f3f7be583bc/test/unit/web-runtime/next-request-node.test.ts
  it("keeps url independent of a nextUrl override in either access order", () => {
    class CustomRequest extends NextRequest {
      override get nextUrl() {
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

  // Ported from Next.js: test/unit/web-runtime/next-request-node.test.ts
  // https://github.com/vercel/next.js/blob/0a904678683422544595e6af17614f3f7be583bc/test/unit/web-runtime/next-request-node.test.ts
  it("serializes the normalized url lazily and only once when read first", () => {
    const serialize = vi.spyOn(NextURL.prototype, "toString");
    try {
      const req = new NextRequest("https://example.com/page/");
      expect(serialize).not.toHaveBeenCalled();
      expect(req.url).toBe("https://example.com/page");
      expect(req.nextUrl.pathname).toBe("/page/");
      expect(req.url).toBe("https://example.com/page");
      expect(serialize).toHaveBeenCalledTimes(1);
    } finally {
      serialize.mockRestore();
    }
  });

  // Ported from Next.js: test/unit/web-runtime/next-request-node.test.ts
  // https://github.com/vercel/next.js/blob/0a904678683422544595e6af17614f3f7be583bc/test/unit/web-runtime/next-request-node.test.ts
  it("uses the original host header to resolve the domain locale", () => {
    const domain = { domain: "fr.example.com", defaultLocale: "fr" };
    const req = new NextRequest("https://example.com/fr/page", {
      headers: { host: "fr.example.com:8080" },
      nextConfig: {
        i18n: { locales: ["en", "fr"], defaultLocale: "en", domains: [domain] },
      },
    });
    req.headers.set("host", "example.com");
    req.headers.set("x-forwarded-host", "evil.example.com");
    req.headers.set("x-forwarded-proto", "http");

    expect(req.nextUrl.domainLocale).toEqual(domain);
    expect(req.nextUrl.defaultLocale).toBe("fr");
    expect(req.nextUrl.locale).toBe("fr");
    expect(req.nextUrl.clone().domainLocale).toEqual(domain);
    expect(req.url).toBe("https://example.com/page");
  });

  it("uses the construction-time host header for domain locale without a pathname locale prefix", () => {
    const domains = [
      { domain: "en.example.com", defaultLocale: "en" },
      { domain: "fr.example.com", defaultLocale: "fr" },
    ];
    const req = new NextRequest("https://example.com/page", {
      headers: { host: "fr.example.com:8080" },
      nextConfig: {
        i18n: { locales: ["en", "fr"], defaultLocale: "en", domains },
      },
    });
    req.headers.set("host", "en.example.com");

    expect(req.nextUrl.domainLocale).toEqual({ domain: "fr.example.com", defaultLocale: "fr" });
    expect(req.nextUrl.defaultLocale).toBe("fr");
    expect(req.nextUrl.locale).toBe("fr");
    expect(req.url).toBe("https://example.com/page");
  });

  it("ignores host and forwarded header mutations made before lazy nextUrl initialization", () => {
    const req = new NextRequest("https://example.com/original?q=1", {
      headers: { host: "example.com" },
    });
    req.headers.set("host", "mutated.invalid");
    req.headers.set("x-forwarded-host", "forwarded.invalid");
    req.headers.set("x-forwarded-proto", "http");

    expect(req.nextUrl.origin).toBe("https://example.com");
    expect(req.nextUrl.host).toBe("example.com");
    expect(req.nextUrl.protocol).toBe("https:");
    expect(req.url).toBe("https://example.com/original?q=1");
  });

  // Ported from Next.js: test/unit/web-runtime/next-request-node.test.ts
  // https://github.com/vercel/next.js/blob/0a904678683422544595e6af17614f3f7be583bc/test/unit/web-runtime/next-request-node.test.ts
  it("uses the base path and default locale from construction", () => {
    const nextConfig = {
      basePath: "/shop",
      trailingSlash: true,
      i18n: {
        locales: ["en", "nl"],
        defaultLocale: "en",
        domains: [{ domain: "nl.example.com", defaultLocale: "nl", locales: ["nl"] }],
      },
    };
    const req = new NextRequest("https://example.com/shop/en/page", {
      nextConfig,
    });
    nextConfig.basePath = "/other";
    nextConfig.trailingSlash = false;
    nextConfig.i18n.defaultLocale = "nl";
    nextConfig.i18n.locales.push("de");
    nextConfig.i18n.domains[0].domain = "changed.example.com";

    expect(req.url).toBe("https://example.com/shop/page/");
    expect(req.nextUrl.basePath).toBe("/shop");
    expect(req.nextUrl.defaultLocale).toBe("en");
    expect(req.nextUrl.pathname).toBe("/page");
    expect(req.nextUrl.locales).toEqual(["en", "nl"]);
  });

  it("supports reading buildId before nextUrl is initialized", () => {
    const req = new NextRequest("https://example.com/_next/data/build-123/index.json");
    expect(req.buildId).toBe("build-123");
  });

  it("keeps url unnormalized and independent of nextUrl when middleware URL normalization is disabled", () => {
    vi.stubEnv("__NEXT_NO_MIDDLEWARE_URL_NORMALIZE", "1");

    const urlFirst = new NextRequest("https://example.com/original/?a=1");
    expect(urlFirst.url).toBe("https://example.com/original/?a=1");
    urlFirst.nextUrl.pathname = "/mutated";
    expect(urlFirst.url).toBe("https://example.com/original/?a=1");

    const nextUrlFirst = new NextRequest("https://example.com/original/?a=1");
    nextUrlFirst.nextUrl.pathname = "/mutated";
    expect(nextUrlFirst.url).toBe("https://example.com/original/?a=1");
  });
});
