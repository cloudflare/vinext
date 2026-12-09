import fs from "node:fs";
import path from "node:path";
import { createBuilder } from "vite";
import { beforeAll, afterAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { closeProdServer } from "./helpers.js";

describe("App Router Production server self-hosted next/font/google headers", () => {
  // Regression for a bug where vinext's `next/font/google` self-hosting
  // pipeline emitted the dev-machine absolute filesystem path into the
  // HTTP `Link:` response header, the HTML body's `<link rel="preload">`
  // tags, and the `<style data-vinext-fonts>` `@font-face src: url(...)`
  // block. `fetchAndCacheFont` in `packages/vinext/src/plugins/fonts.ts`
  // downloaded Google Fonts `.woff2` files into `<root>/.vinext/fonts/`
  // and wrote `path.join(fontDir, filename)` — an absolute filesystem
  // path — into the cached `@font-face` CSS's `src: url(...)`. The CSS
  // was then embedded verbatim as `selfHostedCSS` in the server bundle
  // and every downstream consumer (the body preload tags, the Link
  // response header, and the injected style block) read the same
  // leaked filesystem path. In production this produced high-priority
  // 404s (`<origin>/home/user/project/.vinext/fonts/...`) on every
  // request and fell back to the real font only via the browser's
  // unrelated runtime retry of the stylesheet CDN.
  //
  // The fix uses a separate fixture (`tests/fixtures/font-google-multiple`)
  // rather than `app-basic` because `app-basic` is shared by many other
  // tests — adding `next/font/google` to its root layout would force a
  // real Google Fonts network fetch into every test run in this file.
  // The mocked fetch below stands in for the Google Fonts CDN so the
  // build is hermetic.
  const FONT_FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/font-google-multiple");
  const fontOutDir = path.resolve(FONT_FIXTURE_DIR, "dist");
  const fontCacheDir = path.resolve(FONT_FIXTURE_DIR, ".vinext");
  const nodeModulesLink = path.join(FONT_FIXTURE_DIR, "node_modules");
  let fontServer: import("node:http").Server | undefined;
  let fontBaseUrl: string;
  // Google can serve WOFF2 from an extensionless `/l/font?kit=...` URL.
  // Geist Mono uses the URL from Next.js's extensionless fixture:
  // https://github.com/vercel/next.js/blob/98a73ead5bf711183e07398983c5c943f86328e7/test/e2e/app-dir/next-font-extensionless/google-font-mocked-responses.js
  const extensionlessFontUrl = "https://fonts.gstatic.com/l/font?kit=a%2Bb%25c=d&skey=test&v=v20";
  const fontDownloads: string[] = [];
  // Google only serves WOFF2 to the Chrome user agent vinext fetches with,
  // but the format hint decides the extension for the other types too.
  const extensionlessFontFormats = [
    ["opentype", "otf"],
    ["embedded-opentype", "eot"],
  ] as const;
  const mockFontBytes = (url: string) =>
    new Uint8Array([0x77, 0x4f, 0x46, 0x32, ...new TextEncoder().encode(url)]);

  beforeAll(async () => {
    // Start from a clean slate so the test deterministically exercises
    // `fetchAndCacheFont`'s fresh-fetch path and the writeBundle copy.
    fs.rmSync(fontOutDir, { recursive: true, force: true });
    fs.rmSync(fontCacheDir, { recursive: true, force: true });

    // The font fixture has no installed node_modules of its own — mirror
    // `font-google-build.test.ts` and symlink the repo-level node_modules
    // so `vinext` resolves as a workspace package during the in-process
    // build below.
    const projectNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    fs.rmSync(nodeModulesLink, { recursive: true, force: true });
    fs.symlinkSync(projectNodeModules, nodeModulesLink);

    // Mock the Google Fonts CDN so the build is hermetic and
    // `fetchAndCacheFont` exercises its real URL-rewrite code path
    // (which used to bake the filesystem path into the cached CSS).
    // The mocked CSS MUST contain `https://fonts.gstatic.com/...` URLs
    // so `fetchAndCacheFont`'s regex extracts them and triggers the
    // `css.split(fontUrl).join(filePath)` rewrite that was the source
    // of the bug. Returning CSS with already-relative URLs would sidestep
    // the failure mode.
    const originalFetch = globalThis.fetch;
    // Normalize every `fetch()` input shape to a plain URL string so the
    // mock can match by substring. The build plugin currently always
    // passes string URLs, but `globalThis.fetch` accepts `RequestInfo |
    // URL` and a future change (or test helper) passing a `Request` or
    // `URL` instance would otherwise be coerced to `[object Request]`
    // by `String()` and silently skip the mock branches, falling through
    // to a real network request for Google Fonts.
    const resolveFetchUrl = (input: unknown): string => {
      if (typeof input === "string") return input;
      if (input instanceof URL) return input.toString();
      if (typeof Request !== "undefined" && input instanceof Request) return input.url;
      return String(input);
    };
    // Preserve `globalThis.fetch`'s full `(input, init)` signature so the
    // fallback path forwards request options verbatim to the real fetch.
    // The build plugin only issues plain GETs for Google Fonts today, so
    // the `init` argument is never populated for the mock branches — but
    // dropping it from the fallback signature would silently strip
    // headers/method/body from any unrelated request that happens to run
    // during the test and fall through.
    globalThis.fetch = async (input: unknown, init?: RequestInit) => {
      const url = resolveFetchUrl(input);
      if (url.includes("fonts.googleapis.com")) {
        const isMono = url.includes("Geist+Mono") || url.includes("Geist%20Mono");
        const family = isMono ? "Geist Mono" : "Geist";
        const gstaticUrl = isMono
          ? extensionlessFontUrl
          : "https://fonts.gstatic.com/s/geist/v1/geist-latin.woff2";
        const css = [
          "/* latin */",
          "@font-face {",
          `  font-family: '${family}';`,
          "  font-style: normal;",
          "  font-weight: 400;",
          "  font-display: swap;",
          `  src: url(${gstaticUrl}) format('woff2');`,
          "  unicode-range: U+0000-00FF;",
          "}",
          ...(isMono
            ? []
            : extensionlessFontFormats.flatMap(([format, ext]) => [
                "@font-face {",
                `  font-family: '${family}';`,
                "  font-weight: 400;",
                `  src: url(https://fonts.gstatic.com/l/font?kit=geist-${ext}&v=1) format('${format}');`,
                "}",
              ])),
        ].join("\n");
        return new Response(css, {
          status: 200,
          headers: { "content-type": "text/css" },
        });
      }
      if (url.includes("fonts.gstatic.com")) {
        // The plugin writes whatever it gets to disk under
        // `.vinext/fonts/<family>/`. Embedding the URL in the bytes lets the
        // tests tie each served file back to the upstream URL it came from.
        fontDownloads.push(url);
        return new Response(mockFontBytes(url), {
          status: 200,
          headers: { "content-type": "font/woff2" },
        });
      }
      return originalFetch(input as RequestInfo, init);
    };

    try {
      const builder = await createBuilder({
        root: FONT_FIXTURE_DIR,
        configFile: false,
        plugins: [
          vinext({
            appDir: FONT_FIXTURE_DIR,
            // Pin a deploymentId to prove immutable, content-hashed font
            // assets remain query-free. Next.js clears the client asset token
            // when supportsImmutableAssets applies; its deployment parity
            // fixture drives that path with NEXT_DEPLOYMENT_ID_IMMUTABLE and
            // includes next/font/google in both App and Pages routers.
            // https://github.com/vercel/next.js/blob/canary/test/production/deployment-id-handling/deployment-id-handling.test.ts
            nextConfig: () => ({ deploymentId: "dpl-font-prod-test" }),
          }),
        ],
        logLevel: "silent",
        build: { assetsInlineLimit: 0 },
      });
      await builder.buildApp();
    } finally {
      globalThis.fetch = originalFetch;
    }

    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server: fontServer } = await startProdServer({
      port: 0,
      outDir: fontOutDir,
      noCompression: true,
    }));
    const addr = fontServer!.address();
    const port = typeof addr === "object" && addr ? addr.port : 4212;
    fontBaseUrl = `http://localhost:${port}`;
  }, 60000);

  afterAll(async () => {
    await closeProdServer(fontServer);
    fs.rmSync(fontOutDir, { recursive: true, force: true });
    fs.rmSync(fontCacheDir, { recursive: true, force: true });
    fs.rmSync(nodeModulesLink, { recursive: true, force: true });
  });

  // Every @font-face rule the page loads: the stylesheets the head links to
  // (Google fonts and extracted local fonts) plus the inline
  // `<style data-vinext-fonts>` block.
  async function loadFontCss(html: string): Promise<string> {
    const parts = [...html.matchAll(/<style data-vinext-fonts[^>]*>([\s\S]*?)<\/style>/g)].map(
      (m) => m[1],
    );
    for (const [, href] of html.matchAll(
      /<link rel="stylesheet"[^>]*href="(\/_next\/static\/[^"]+\.css[^"]*)"/g,
    )) {
      parts.push(await (await fetch(`${fontBaseUrl}${href}`)).text());
    }
    return parts.join("\n");
  }

  it("emits served URLs in the HTTP Link response header (not filesystem paths)", async () => {
    const res = await fetch(`${fontBaseUrl}/`);
    expect(res.status).toBe(200);
    const link = res.headers.get("link");
    expect(link).toBeTruthy();
    // Every preload in the Link header must reference a served URL: the
    // font files the server components' font CSS modules emit. Before the
    // fix, the header value was
    // `</home/user/project/.vinext/fonts/geist-<hash>/geist-<hash>.woff2>`.
    expect(link).toContain("/_next/static/media/geist-");
    expect(link).toMatch(/rel=preload/);
    expect(link).toMatch(/as=font/);
    expect(link).toMatch(/type=font\/woff2/);
    expect(link).not.toContain("?dpl=");
    // Both the absolute dev-machine prefix and the relative cache dir
    // name must be absent — the leaked path always contained both.
    expect(link).not.toContain(FONT_FIXTURE_DIR);
    expect(link).not.toContain(".vinext/fonts");
  });

  it("emits served URLs in the body <link rel=preload> tags", async () => {
    const res = await fetch(`${fontBaseUrl}/`);
    const html = await res.text();
    expect(html).toMatch(
      /<link rel="preload"[^>]*href="\/_next\/static\/media\/geist-[^"]+\.woff2"[^>]*as="font"/,
    );
    // Font files are immutable and stay query-free; only the stylesheet
    // link carries the deployment id, like every other `_next/static` CSS.
    for (const [preload] of html.matchAll(/<link rel="preload"[^>]*as="font"[^>]*>/g)) {
      expect(preload).not.toContain("?dpl=dpl-font-prod-test");
    }
    expect(html).not.toContain(FONT_FIXTURE_DIR);
    expect(html).not.toContain(".vinext/fonts");
  });

  it("keeps Google and local font URLs query-free, byte-identical, and servable", async () => {
    const res = await fetch(`${fontBaseUrl}/`);
    const link = res.headers.get("link");
    expect(link).toBeTruthy();
    const html = await res.text();
    const preloadHrefs = [
      ...html.matchAll(/<link rel="preload"[^>]*href="([^"]+)"[^>]*as="font"/g),
    ].map((m) => m[1]);
    expect(preloadHrefs.length).toBeGreaterThan(0);
    const isGoogleFont = (href: string) => href.includes("/geist-");
    const googleFontHref = preloadHrefs.find(isGoogleFont);
    const localFontHref = preloadHrefs.find((href) => !isGoogleFont(href) && href.endsWith(".ttf"));
    expect(googleFontHref).toBeDefined();
    expect(localFontHref).toBeDefined();
    const fontCss = await loadFontCss(html);
    const localFontFace = fontCss
      .match(/@font-face\s*\{[^}]*\}/g)
      ?.find((fontFace) => fontFace.includes(localFontHref!));
    expect(localFontFace).toBeDefined();
    // Byte-identical to the preload, deployment query included, so the
    // browser reuses the preloaded file.
    expect(localFontFace).toContain(`url(${localFontHref})`);
    expect(localFontFace).not.toContain("font-weight:");
    // The fixture mirrors #2793's 400/600/700 reproduction. Its omitted
    // local-font weight also matches the equivalent Next.js fixture:
    // test/e2e/next-font/app/pages/with-local-fonts.js
    // https://github.com/vercel/next.js/blob/canary/test/e2e/next-font/app/pages/with-local-fonts.js
    for (const weight of ["400", "600", "700"]) {
      expect(html).toContain(`data-local-font-weight="${weight}"`);
    }
    for (const href of preloadHrefs) {
      expect(href).not.toContain("?");
      expect(fontCss).toContain(href);
      const fontRes = await fetch(`${fontBaseUrl}${href}`);
      expect(fontRes.status, href).toBe(200);
      expect(fontRes.headers.get("content-type")).toBe(
        href.endsWith(".ttf")
          ? "font/ttf"
          : href.endsWith(".otf")
            ? "font/otf"
            : href.endsWith(".eot")
              ? "application/vnd.ms-fontobject"
              : "font/woff2",
      );
      expect(fontRes.headers.get("cache-control")).toContain("immutable");
    }
    const linkHrefs = [...link!.matchAll(/<([^>]+)>; rel=preload; as=font/g)].map((m) => m[1]);
    expect(linkHrefs.length).toBeGreaterThan(0);
    expect(linkHrefs.some(isGoogleFont)).toBe(true);
    expect(linkHrefs.some((href) => !isGoogleFont(href))).toBe(true);
    for (const href of linkHrefs) {
      expect(href).not.toContain("?");
      expect(fontCss).toContain(href);
      expect(preloadHrefs).toContain(href);
    }
  });

  it("serves next/font/local @font-face rules from a stylesheet, not inline", async () => {
    // Next.js generates next/font/local's @font-face rules at build time and
    // ships them in the build's CSS, including for a font declared in its own
    // module (app/fonts.ts here):
    // https://github.com/vercel/next.js/blob/canary/test/e2e/next-font/with-font-declarations-file.test.ts
    const html = await (await fetch(`${fontBaseUrl}/`)).text();
    const inline = [...html.matchAll(/<style data-vinext-fonts[^>]*>([\s\S]*?)<\/style>/g)]
      .map((m) => m[1])
      .join("\n");
    for (const fontFace of inline.match(/@font-face\s*\{[^}]*\}/g) ?? []) {
      expect(fontFace).not.toMatch(/localSans|declaredFont/);
    }
    // Its class and variable rules ship in the module's font CSS too (#4975).
    expect(inline).not.toContain("--font-declared");
    const fontCss = await loadFontCss(html);
    expect(fontCss).toMatch(/--font-declared:\s*["']?declaredFont["']?,\s*sans-serif/);
    expect(fontCss).toMatch(/@font-face\s*\{[^}]*font-family:\s*'?localSans'?[;}]/);
    expect(fontCss).toMatch(/@font-face\s*\{[^}]*font-family:\s*'?declaredFont'?[;}]/);
    expect(fontCss).toMatch(/@font-face\s*\{[^}]*font-family:\s*'?localSans Fallback'?[;}]/);
  });

  it("does not preload a local font declared with preload: false", async () => {
    // Next.js defaults `preload` to true and passes it to `emitFontFile`, so
    // a `preload: false` file is left out of the preload manifest while its
    // @font-face rule still ships:
    // packages/font/src/local/validate-local-font-function-call.ts
    // packages/font/src/local/loader.ts
    const res = await fetch(`${fontBaseUrl}/local-font-no-preload`);
    expect(res.status).toBe(200);
    const link = res.headers.get("link") ?? "";
    const html = await res.text();
    expect(html).toContain("Local font without preload");

    const fontCss = await loadFontCss(html);
    const fileOf = (family: string) =>
      fontCss
        .match(/@font-face\s*\{[^}]*\}/g)
        ?.find((fontFace) => new RegExp(`font-family:\\s*'?${family}'?[;}]`).test(fontFace))
        ?.match(/url\(['"]?(\/_next\/static\/media\/local\.[^'")]+\.woff2)['"]?\)/)?.[1];
    const noPreloadHref = fileOf("noPreload");
    expect(noPreloadHref).toBeDefined();
    // The root layout's `declaredFont` (app/fonts.ts) loads the same bytes and
    // is preloaded. As next-font-loader names a preloaded font's file
    // `[hash].p.[ext]`, it gets its own file, so its preload doesn't cover
    // this font's.
    const declaredHref = fileOf("declaredFont");
    expect(declaredHref).toBeDefined();
    expect(declaredHref).not.toBe(noPreloadHref);
    expect(declaredHref).toMatch(/\.p\.woff2$/);
    expect(noPreloadHref).not.toMatch(/\.p\.woff2$/);
    expect((await fetch(`${fontBaseUrl}${noPreloadHref}`)).status).toBe(200);

    const preloadHrefs = [
      ...html.matchAll(/<link rel="preload"[^>]*href="([^"]+)"[^>]*as="font"/g),
    ].map((m) => m[1]);
    // The other fonts on the page are still preloaded.
    expect(preloadHrefs.length).toBeGreaterThan(0);
    expect(preloadHrefs).toContain(declaredHref);
    expect(preloadHrefs).not.toContain(noPreloadHref);
    expect(link).toMatch(/rel=preload; as=font/);
    expect(link).not.toContain(noPreloadHref!);
  });

  it("self-hosts an extensionless Google font URL as WOFF2 with matching preloads", async () => {
    // Ported from Next.js:
    // https://github.com/vercel/next.js/blob/98a73ead5bf711183e07398983c5c943f86328e7/test/e2e/app-dir/next-font-extensionless/next-font-extensionless.test.ts
    expect(fontDownloads).toContain(extensionlessFontUrl);

    const res = await fetch(`${fontBaseUrl}/`);
    const html = await res.text();
    const preload = html.match(
      /<link rel="preload"[^>]*href="(\/_next\/static\/media\/geist-mono-[^"]+)"[^>]*>/,
    );
    expect(preload).not.toBeNull();
    const href = preload![1];
    expect(href).toMatch(/\.woff2$/);
    expect(preload![0]).toContain('type="font/woff2"');
    expect(res.headers.get("link")).toContain(`<${href}>; rel=preload; as=font; type=font/woff2`);

    const fontCss = await loadFontCss(html);
    expect(fontCss).toMatch(
      new RegExp(`url\\(${href.replaceAll(".", "\\.")}\\)\\s*format\\(["']woff2["']\\)`),
    );
    expect(fontCss).not.toContain("/l/font?");
    expect(fontCss).not.toContain("fonts.gstatic.com");

    const fontRes = await fetch(`${fontBaseUrl}${href}`);
    expect(fontRes.status).toBe(200);
    expect(fontRes.headers.get("content-type")).toBe("font/woff2");
    expect(new Uint8Array(await fontRes.arrayBuffer())).toEqual(
      mockFontBytes(extensionlessFontUrl),
    );
  });

  it("names other extensionless formats from their hint and preloads them as font/${ext}", async () => {
    // Next.js preloads every font file as `font/${ext}`, including
    // `font/eot`, while its static server sends the registered MIME type.
    const res = await fetch(`${fontBaseUrl}/`);
    const link = res.headers.get("link");
    const html = await res.text();
    for (const [, ext] of extensionlessFontFormats) {
      expect(fontDownloads).toContain(`https://fonts.gstatic.com/l/font?kit=geist-${ext}&v=1`);
      const preload = html.match(
        new RegExp(
          `<link rel="preload"[^>]*href="(/_next/static/media/geist-[^"]+\\.${ext})"[^>]*>`,
        ),
      );
      expect(preload, ext).not.toBeNull();
      expect(preload![0]).toContain(`type="font/${ext}"`);
      expect(link).toContain(`<${preload![1]}>; rel=preload; as=font; type=font/${ext}`);
    }
  });

  it("emits served URLs in the linked font stylesheet", async () => {
    // The @font-face CSS is the upstream source of truth the body `<link>`
    // tags and HTTP `Link:` header are both derived from — a regression here
    // would reproduce the bug across all three emission paths at once.
    const res = await fetch(`${fontBaseUrl}/`);
    const html = await res.text();
    const fontCss = await loadFontCss(html);
    expect(fontCss).toMatch(/url\(\/_next\/static\/media\/geist-[^)]+\.woff2\)/);
    expect(fontCss).not.toContain("?dpl=");
    expect(fontCss).not.toContain(FONT_FIXTURE_DIR);
    expect(fontCss).not.toContain(".vinext/fonts");
  });

  it("links the server components' font CSS instead of carrying its rules", async () => {
    // Issue #4975: Next.js ships each next/font call's CSS as a CSS module of
    // the route, so neither the document nor its inline flight data holds
    // the rules (faces, fallback faces, class and variable rules), and the
    // stylesheet is an immutable static asset.
    const res = await fetch(`${fontBaseUrl}/`);
    const html = await res.text();
    expect(html).not.toContain("@font-face");
    expect(html).not.toContain("<style data-vinext-fonts");
    const hrefs = [...html.matchAll(/<link rel="stylesheet"[^>]*?href="([^"]+)"/g)].map(
      (m) => m[1],
    );
    expect(hrefs.length).toBeGreaterThan(0);
    for (const href of hrefs) {
      const cssRes = await fetch(`${fontBaseUrl}${href}`);
      expect(cssRes.status, href).toBe(200);
      expect(cssRes.headers.get("content-type")).toContain("text/css");
      expect(cssRes.headers.get("cache-control")).toContain("immutable");
    }
    const fontCss = await loadFontCss(html);
    expect(fontCss).toMatch(/@font-face\s*\{[^}]*font-family:\s*["']?Geist["']?[;}]/);
    expect(fontCss).toMatch(/@font-face\s*\{[^}]*font-family:\s*["']?Geist Mono["']?[;}]/);
  });
});

// ---------------------------------------------------------------------------
// Malformed percent-encoded URL regression tests — App Router dev server
// (covers entries/app-rsc-entry.ts generated RSC handler decodeURIComponent)
// ---------------------------------------------------------------------------
