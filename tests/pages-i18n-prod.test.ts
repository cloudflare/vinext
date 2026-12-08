import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { build } from "vite-plus";
import path from "node:path";
import fsp from "node:fs/promises";
import http from "node:http";
import vinext from "../packages/vinext/src/index.js";
import {
  PAGES_I18N_DOMAINS_BASEPATH_FIXTURE_DIR,
  PAGES_I18N_DOMAINS_FIXTURE_DIR,
  createIsolatedFixture,
  requestNodeServerWithHost,
} from "./helpers.js";

const TEST_REVALIDATE_SECRET = "22".repeat(32);

async function startProdFixture(
  fixtureDir: string,
  prefix: string,
): Promise<{
  port: number;
  server: http.Server;
  tmpDir: string;
}> {
  const tmpDir = await createIsolatedFixture(fixtureDir, prefix);
  const outDir = path.join(tmpDir, "dist");
  const previousRevalidateSecret = process.env.__VINEXT_SHARED_REVALIDATE_SECRET;
  process.env.__VINEXT_SHARED_REVALIDATE_SECRET = TEST_REVALIDATE_SECRET;
  // Pages Router only — no RSC pipeline, so separate build() calls work.
  // For App Router, use createBuilder().buildApp() instead.
  try {
    await build({
      root: tmpDir,
      configFile: false,
      plugins: [vinext()],
      logLevel: "silent",
      build: {
        outDir: path.join(outDir, "server"),
        ssr: "virtual:vinext-server-entry",
        rolldownOptions: { output: { entryFileNames: "entry.js" } },
      },
    });
    await build({
      root: tmpDir,
      configFile: false,
      plugins: [vinext()],
      logLevel: "silent",
      build: {
        outDir: path.join(outDir, "client"),
        manifest: true,
        ssrManifest: true,
        rolldownOptions: { input: "virtual:vinext-client-entry" },
      },
    });
  } finally {
    if (previousRevalidateSecret === undefined) {
      delete process.env.__VINEXT_SHARED_REVALIDATE_SECRET;
    } else {
      process.env.__VINEXT_SHARED_REVALIDATE_SECRET = previousRevalidateSecret;
    }
  }

  const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
  const { server } = await startProdServer({
    port: 0,
    host: "127.0.0.1",
    outDir,
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error(`Failed to start production server for fixture ${fixtureDir}`);
  }

  return { port: addr.port, server, tmpDir };
}

// Next.js keeps the resolved locale in its Pages ISR cache key:
// https://github.com/vercel/next.js/blob/canary/packages/next/src/server/route-modules/pages/pages-handler.ts
function testLocaleIsrIsolation(getPort: () => number, basePath = "", trailingSlash = "") {
  const pagePath = (locale = "") =>
    `${basePath}${locale ? `/${locale}` : ""}/isr-about${trailingSlash}`;
  const request = (pathname: string, host = "example.com") =>
    requestNodeServerWithHost(getPort(), pathname, host);
  const renderedAt = (body: string) => body.match(/<p id="renderedAt">([^<]+)<\/p>/)?.[1];

  it("isolates locale-prefixed ISR HTML on each domain", async () => {
    for (const [host, defaultLocale, otherLocale] of [
      ["example.com", "en", "fr"],
      ["example.fr", "fr", "en"],
    ]) {
      const other = await request(pagePath(otherLocale), host);
      expect(other.status).toBe(200);
      expect(other.body).toContain(`<p id="locale">${otherLocale}</p>`);
      expect(other.body).toContain(`<p id="defaultLocale">${defaultLocale}</p>`);

      for (const [prefix, locale] of [
        ["", defaultLocale],
        [defaultLocale, defaultLocale],
        [otherLocale, otherLocale],
      ]) {
        const html = await request(pagePath(prefix), host);
        expect(html.status).toBe(200);
        expect(html.body).toContain(`<p id="locale">${locale}</p>`);
        expect(html.body).toContain(`<p id="defaultLocale">${defaultLocale}</p>`);
      }
    }
  });

  it("isolates locale-prefixed ISR data on each domain", async () => {
    for (const [host, defaultLocale, otherLocale] of [
      ["example.com", "en", "fr"],
      ["example.fr", "fr", "en"],
    ]) {
      const canonical = await request(pagePath(), host);
      const buildId = JSON.parse(
        canonical.body.match(/<script id="__NEXT_DATA__"[^>]*>(.*?)<\/script>/)![1],
      ).buildId;
      for (const locale of [otherLocale, defaultLocale]) {
        const data = await request(
          `${basePath}/_next/data/${buildId}/${locale}/isr-about.json`,
          host,
        );
        expect(data.status).toBe(200);
        expect(JSON.parse(data.body).pageProps).toMatchObject({ locale, defaultLocale });
        const html = await request(pagePath(locale), host);
        expect(html.headers["x-vinext-cache"]).toBe("HIT");
        expect(Number(renderedAt(html.body))).toBe(JSON.parse(data.body).pageProps.renderedAt);
      }
    }
  });

  it("revalidates only the selected locale on a domain", async () => {
    const beforeFr = await request(pagePath("fr"));
    const beforeEn = await request(pagePath("en"));
    const beforeOtherDomain = await request(pagePath(), "example.fr");

    const revalidate = await request(
      `${basePath}/api/revalidate${trailingSlash}?path=${encodeURIComponent(pagePath("fr"))}&onlyGenerated=1`,
    );
    expect(revalidate.status).toBe(200);
    expect(JSON.parse(revalidate.body)).toEqual({ revalidated: true });

    const afterFr = await request(pagePath("fr"));
    const afterEn = await request(pagePath("en"));
    expect(renderedAt(afterEn.body)).toBe(renderedAt(beforeEn.body));
    expect(afterEn.body).toContain('<p id="locale">en</p>');
    expect(afterFr.headers["x-vinext-cache"]).toBe("HIT");
    expect(afterFr.body).toContain('<p id="locale">fr</p>');
    expect(renderedAt(afterFr.body)).not.toBe(renderedAt(beforeFr.body));
    expect(afterEn.headers["x-vinext-cache"]).toBe("HIT");
    const afterOtherDomain = await request(pagePath(), "example.fr");
    expect(renderedAt(afterOtherDomain.body)).toBe(renderedAt(beforeOtherDomain.body));
  });
}

describe("Pages i18n domain routing (production)", () => {
  let tmpDir: string;
  let prodServer: http.Server;
  let prodPort: number;

  beforeAll(async () => {
    ({
      server: prodServer,
      tmpDir,
      port: prodPort,
    } = await startProdFixture(PAGES_I18N_DOMAINS_FIXTURE_DIR, "vinext-pages-i18n-prod-"));
  }, 30000);

  afterAll(async () => {
    if (prodServer) {
      await new Promise<void>((resolve) => prodServer.close(() => resolve()));
    }
    if (tmpDir) {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  }, 15000);

  it("redirects the root path to the preferred locale domain", async () => {
    const res = await requestNodeServerWithHost(prodPort, "/", "example.com", {
      "Accept-Language": "fr-FR,fr;q=0.9,en;q=0.8",
    });

    expect(res.status).toBe(307);
    expect(res.headers.location).toBe("http://example.fr/");
  });

  it("uses Accept-Language rather than NEXT_LOCALE to pick the preferred domain", async () => {
    const res = await requestNodeServerWithHost(prodPort, "/", "example.com", {
      "Accept-Language": "fr-FR,fr;q=0.9,en;q=0.8",
      Cookie: "NEXT_LOCALE=en",
    });

    expect(res.status).toBe(307);
    expect(res.headers.location).toBe("http://example.fr/");
  });

  it("preserves the search string on root locale redirects", async () => {
    const res = await requestNodeServerWithHost(
      prodPort,
      "/?utm=campaign&next=%2Fcheckout",
      "example.com",
      {
        "Accept-Language": "fr-FR,fr;q=0.9,en;q=0.8",
      },
    );

    expect(res.status).toBe(307);
    expect(res.headers.location).toBe("http://example.fr/?utm=campaign&next=%2Fcheckout");
  });

  it("does not redirect unprefixed non-root paths for locale detection", async () => {
    const res = await requestNodeServerWithHost(prodPort, "/about", "example.com", {
      "Accept-Language": "fr-FR,fr;q=0.9,en;q=0.8",
    });

    expect(res.status).toBe(200);
    expect(res.headers.location).toBeUndefined();
  });

  it("renders locale-switcher links with the target locale domain during SSR", async () => {
    const res = await requestNodeServerWithHost(prodPort, "/about", "example.com");

    expect(res.status).toBe(200);
    expect(res.body).toContain('href="http://example.fr/about" id="switch-locale"');
  });

  it("resolves the middleware domain locale from the Host header", async () => {
    // Middleware's URL carries the server's own origin on Node, so the domain
    // locale must come from the host the client asked for.
    for (const [host, domain] of [
      ["example.fr", "example.fr"],
      ["example.com", "example.com"],
    ]) {
      const res = await requestNodeServerWithHost(prodPort, "/about", host);
      expect(res.headers["x-mw-domain-locale"]).toBe(domain);
    }
  });

  it("uses the matched domain default locale for request context", async () => {
    const res = await requestNodeServerWithHost(prodPort, "/about", "example.fr");

    expect(res.status).toBe(200);
    expect(res.body).toContain('<p id="locale">fr</p>');
    expect(res.body).toContain('<p id="defaultLocale">fr</p>');
    expect(res.body).toContain('href="/about" id="switch-locale"');
    expect(res.body).toContain('"defaultLocale":"fr"');
    expect(res.body).toContain(
      '"domainLocales":[{"domain":"example.com","defaultLocale":"en"},{"domain":"example.fr","defaultLocale":"fr","http":true}]',
    );
  });

  it("keys Pages ISR entries by i18n domain context", async () => {
    const fr = await requestNodeServerWithHost(prodPort, "/isr-about", "example.fr");
    expect(fr.status).toBe(200);
    expect(fr.headers["x-vinext-cache"]).toBe("MISS");
    expect(fr.body).toContain('<p id="locale">fr</p>');
    expect(fr.body).toContain('<p id="defaultLocale">fr</p>');

    const en = await requestNodeServerWithHost(prodPort, "/isr-about", "example.com");
    expect(en.status).toBe(200);
    expect(en.headers["x-vinext-cache"]).toBe("MISS");
    expect(en.body).toContain('<p id="locale">en</p>');
    expect(en.body).toContain('<p id="defaultLocale">en</p>');
    expect(en.body).not.toContain('<p id="locale">fr</p>');

    const enHit = await requestNodeServerWithHost(prodPort, "/isr-about", "example.com");
    expect(enHit.status).toBe(200);
    expect(enHit.headers["x-vinext-cache"]).toBe("HIT");
    expect(enHit.body).toContain('<p id="locale">en</p>');
  });

  testLocaleIsrIsolation(() => prodPort);

  it("revalidates the ISR entry owned by the request domain", async () => {
    const before = await requestNodeServerWithHost(prodPort, "/isr-about", "example.fr");
    const beforeRenderedAt = before.body.match(/<p id="renderedAt">([^<]+)<\/p>/)?.[1];
    const beforeEn = await requestNodeServerWithHost(prodPort, "/isr-about", "example.com");
    const beforeEnRenderedAt = beforeEn.body.match(/<p id="renderedAt">([^<]+)<\/p>/)?.[1];

    const revalidate = await requestNodeServerWithHost(
      prodPort,
      "/api/revalidate?path=%2Fisr-about",
      "example.fr",
    );
    expect(revalidate.status).toBe(200);
    expect(JSON.parse(revalidate.body)).toEqual({ revalidated: true });

    const after = await requestNodeServerWithHost(prodPort, "/isr-about", "example.fr");
    expect(after.body).toContain('<p id="locale">fr</p>');
    expect(after.body.match(/<p id="renderedAt">([^<]+)<\/p>/)?.[1]).not.toBe(beforeRenderedAt);
    const afterEn = await requestNodeServerWithHost(prodPort, "/isr-about", "example.com");
    expect(afterEn.body.match(/<p id="renderedAt">([^<]+)<\/p>/)?.[1]).toBe(beforeEnRenderedAt);
  });

  it("authenticates and strips the logical-host side channel", async () => {
    const forged = await requestNodeServerWithHost(
      prodPort,
      "/api/revalidation-headers",
      "example.com",
      {
        "x-prerender-revalidate": "not-the-secret",
        "x-vinext-revalidate-host": "example.fr",
      },
    );
    expect(JSON.parse(forged.body)).toEqual({ host: "example.com", logicalHost: null });

    const unconfigured = await requestNodeServerWithHost(
      prodPort,
      "/api/revalidation-headers",
      "example.com",
      {
        "x-prerender-revalidate": TEST_REVALIDATE_SECRET,
        "x-vinext-revalidate-host": "attacker.example",
      },
    );
    expect(JSON.parse(unconfigured.body)).toEqual({ host: "example.com", logicalHost: null });

    const trusted = await requestNodeServerWithHost(
      prodPort,
      "/api/revalidation-headers",
      "127.0.0.1",
      {
        "x-prerender-revalidate": TEST_REVALIDATE_SECRET,
        "x-vinext-revalidate-host": "example.fr",
      },
    );
    expect(JSON.parse(trusted.body)).toEqual({ host: "example.fr", logicalHost: null });
  });

  // Issue #1336 item 3: locale prefix must be stripped before API route matching.
  //
  // Ported from Next.js: test/e2e/middleware-redirects/test/index.test.ts
  // (the "should redirect to api route with locale" case, which exercises
  // /fr/api/ok hitting pages/api/ok.js)
  // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-redirects/test/index.test.ts
  it("matches /api/ok without a locale prefix", async () => {
    const res = await requestNodeServerWithHost(prodPort, "/api/ok", "example.com");

    expect(res.status).toBe(200);
    expect(res.body).toBe("ok");
  });

  it("matches /fr/api/ok by stripping the locale prefix (issue #1336)", async () => {
    const res = await requestNodeServerWithHost(prodPort, "/fr/api/ok", "example.com");

    expect(res.status).toBe(200);
    expect(res.body).toBe("ok");
  });

  it("preserves query parameters when stripping the locale prefix from an API path", async () => {
    const res = await requestNodeServerWithHost(
      prodPort,
      "/fr/api/ok?foo=bar&baz=qux",
      "example.com",
    );

    expect(res.status).toBe(200);
    expect(res.body).toBe("ok");
  });
});

describe("Pages i18n domain routing with basePath (production)", () => {
  let tmpDir: string;
  let prodServer: http.Server;
  let prodPort: number;

  beforeAll(async () => {
    ({
      server: prodServer,
      tmpDir,
      port: prodPort,
    } = await startProdFixture(
      PAGES_I18N_DOMAINS_BASEPATH_FIXTURE_DIR,
      "vinext-pages-i18n-basepath-prod-",
    ));
  }, 30000);

  afterAll(async () => {
    if (prodServer) {
      await new Promise<void>((resolve) => prodServer.close(() => resolve()));
    }
    if (tmpDir) {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  }, 15000);

  it("preserves basePath and trailingSlash in root locale redirects", async () => {
    const res = await requestNodeServerWithHost(prodPort, "/app/?utm=campaign", "example.com", {
      "Accept-Language": "fr-FR,fr;q=0.9,en;q=0.8",
    });

    expect(res.status).toBe(307);
    expect(res.headers.location).toBe("http://example.fr/app/?utm=campaign");
  });

  it("redirects the bare basePath to its trailing-slash root before root rules", async () => {
    // Next.js's priority basePath root redirect (load-custom-routes.ts) runs
    // before custom routes, so the root rewrite never sees `/app`.
    for (const [pathname, host, location] of [
      ["/app?root-rewrite=1", "example.com", "/app/?root-rewrite=1"],
      ["/APP", "example.com", "/app/"],
      // The domain's default-locale root matches too (resolve-routes.ts
      // strips the default locale before internal routes).
      ["/app/en", "example.com", "/app/"],
      ["/app/fr", "example.fr", "/app/"],
    ]) {
      const res = await requestNodeServerWithHost(prodPort, pathname, host);
      expect(res.status, `${host}${pathname}`).toBe(308);
      expect(res.headers.location, `${host}${pathname}`).toBe(location);
    }
  });

  it("redirects each domain's default locale to that domain", async () => {
    // Matches real Next.js 16.2.7: the locale in the path picks the variant
    // (the host only supplies the default when the path has none), and the
    // domain variant wins over the relative global default one.
    for (const [pathname, host, location] of [
      ["/app/old-domain-redirect/?x=1", "localhost", "https://example.com/app/about/?x=1"],
      ["/app/old-domain-redirect/", "example.com", "https://example.com/app/about/"],
      ["/app/old-domain-redirect/", "example.fr", "http://example.fr/app/about/"],
      ["/app/fr/old-domain-redirect/", "localhost", "http://example.fr/app/about/"],
      ["/app/en/old-domain-redirect/", "example.fr", "https://example.com/app/about/"],
    ]) {
      const res = await requestNodeServerWithHost(prodPort, pathname, host);
      expect(res.status, `${host}${pathname}`).toBe(307);
      expect(res.headers.location, `${host}${pathname}`).toBe(location);
    }
  });

  it("renders locale-switcher links with basePath on cross-domain hrefs", async () => {
    const res = await requestNodeServerWithHost(prodPort, "/app/about/", "example.com");

    expect(res.status).toBe(200);
    expect(res.body).toContain('href="http://example.fr/app/about" id="switch-locale"');
  });

  // Next.js renders the shared getStaticProps /404 for "/404", keeping the
  // request's trailing slash even when a locale prefix is stripped.
  it("renders the shared /404 for its own path under a locale prefix", async () => {
    // Each case renders a cold /404 in its own locale/domain cache variant:
    // a locale-prefixed miss, a direct status request and a rewritten miss.
    for (const [path, host, requestToken] of [
      ["/app/en/missing-share-token/", "example.fr", "missing-share-token"],
      ["/app/fr/404/", "example.com", "/fr/404"],
      ["/app/missing-alias/", "example.com", "missing-alias"],
    ]) {
      const res = await requestNodeServerWithHost(prodPort, path, host);

      expect({ path, status: res.status }).toEqual({ path, status: 404 });
      expect(res.body).not.toContain(requestToken);
      expect(res.body).toContain('<p id="as-path">/404/</p>');
    }
  });

  testLocaleIsrIsolation(() => prodPort, "/app", "/");

  it("preserves domain identity for only-generated revalidation with basePath", async () => {
    const before = await requestNodeServerWithHost(prodPort, "/app/isr-about/", "example.fr");
    const beforeRenderedAt = before.body.match(/<p id="renderedAt">([^<]+)<\/p>/)?.[1];

    const revalidate = await requestNodeServerWithHost(
      prodPort,
      "/app/api/revalidate/?path=%2Fapp%2Fisr-about%2F&onlyGenerated=1",
      "example.fr",
    );
    expect(revalidate.status).toBe(200);
    expect(JSON.parse(revalidate.body)).toEqual({ revalidated: true });

    const after = await requestNodeServerWithHost(prodPort, "/app/isr-about/", "example.fr");
    expect(after.body).toContain('<p id="locale">fr</p>');
    expect(after.body.match(/<p id="renderedAt">([^<]+)<\/p>/)?.[1]).not.toBe(beforeRenderedAt);
  });
});
