/**
 * Next.js Compatibility Tests: metadata
 *
 * Ported from: https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/metadata/metadata.test.ts
 *
 * Tests metadata rendering in SSR HTML:
 * - Static metadata (title, description, keywords, etc.)
 * - Title template (layout provides template, page provides value)
 * - OpenGraph tags
 * - Twitter card tags
 * - Robots tags
 * - Alternate/canonical links
 * - generateMetadata() with dynamic params
 *
 * NOTE: Most Next.js metadata tests use Playwright (browser.eval('document.title')).
 * We test at the SSR level by checking HTML <head> content directly.
 *
 * Fixture pages live in:
 * - fixtures/app-basic/app/nextjs-compat/metadata-*
 */

import { describe, it, expect, beforeAll, afterAll } from "vite-plus/test";
import type { ViteDevServer } from "vite-plus";
import { APP_FIXTURE_DIR, startFixtureServer, fetchHtml } from "../helpers.js";

describe("Next.js compat: metadata", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(APP_FIXTURE_DIR, {
      appRouter: true,
    }));
    // Warm up
    await fetch(`${baseUrl}/`).catch(() => {});
  }, 60_000);

  afterAll(async () => {
    await server?.close();
  });

  // ── Title and description ────────────────────────────────────
  // Next.js: 'should support title and description'
  // Source: https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/metadata/metadata.test.ts#L25-L32

  it("should render title in <head>", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-title");
    expect(html).toContain("<title>this is the page title</title>");
  });

  it("should render description meta tag", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-title");
    expect(html).toMatch(/meta\s+name="description"\s+content="this is the layout description"/);
  });

  // ── Title template ───────────────────────────────────────────
  // Next.js: 'should support title template'
  // Source: https://github.com/vercel/next.js/blob/v16.2.7/test/e2e/app-dir/metadata/metadata.test.ts#L36-L40

  it("should not apply a layout's title template to the page beside it", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-title-template");
    // The layout's template "%s | Layout" wraps only titles in segments below
    // it, so the page beside it keeps its own title, as Next.js expects.
    expect(html).toContain("<title>Page</title>");
  });

  it("should apply title template to child page", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-title-template/child");
    // Layout template "%s | Layout", child page title "Extra Page"
    expect(html).toContain("<title>Extra Page | Layout</title>");
  });

  // Next.js: 'should support stashed title in one layer of page and layout'
  // Source: https://github.com/vercel/next.js/blob/v16.2.7/test/e2e/app-dir/metadata/metadata.test.ts#L42-L46

  it("should apply the parent layout's template beside a nested layout's", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-title-template/extra");
    expect(html).toContain("<title>Extra Page | Layout</title>");
  });

  // Next.js: 'should use parent layout title when no title is defined in page'
  // Source: https://github.com/vercel/next.js/blob/v16.2.7/test/e2e/app-dir/metadata/metadata.test.ts#L48-L53

  it("should use parent layout title when no title is defined in page", async () => {
    const { html } = await fetchHtml(
      baseUrl,
      "/nextjs-compat/metadata-title-template/use-layout-title",
    );
    expect(html).toContain("<title>title template layout default</title>");
  });

  // Next.js: 'should support stashed title in two layers of page and layout'
  // Source: https://github.com/vercel/next.js/blob/v16.2.7/test/e2e/app-dir/metadata/metadata.test.ts#L55-L61

  it("should support stashed title in two layers of page and layout", async () => {
    const inner = await fetchHtml(baseUrl, "/nextjs-compat/metadata-title-template/extra/inner");
    expect(inner.html).toContain("<title>Inner Page | Extra Layout</title>");

    const deep = await fetchHtml(
      baseUrl,
      "/nextjs-compat/metadata-title-template/extra/inner/deep",
    );
    expect(deep.html).toContain("<title>extra layout default | Layout</title>");
  });

  it("should clear the title template after a plain-string layout title", async () => {
    // Next.js 16.2.7 titles this "Leaf Page": the resolved title's template
    // is the plain string's own, null.
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-title-template/plain/leaf");
    expect(html).toContain("<title>Leaf Page</title>");
  });

  it("should give openGraph and twitter titles their own templates", async () => {
    // Each pair is og:title and twitter:title as Next.js 16.2.7 renders them
    // (Turbopack and webpack, `next dev`).
    const socialTitles = async (path: string) => {
      const { html } = await fetchHtml(
        baseUrl,
        `/nextjs-compat/metadata-title-template/social${path}`,
      );
      return [
        html.match(/<meta property="og:title" content="([^"]*)"/)?.[1],
        html.match(/<meta name="twitter:title" content="([^"]*)"/)?.[1],
      ];
    };
    expect(await socialTitles("")).toEqual(["Beside", "Beside"]);
    expect(await socialTitles("/child")).toEqual(["Child | OG", "Child | TW"]);
    expect(await socialTitles("/inherit")).toEqual(["OG Default", "TW Default"]);
    expect(await socialTitles("/extra")).toEqual(["Extra | OG", "TW Default"]);
    expect(await socialTitles("/plain/leaf")).toEqual(["Leaf", "Leaf"]);
    expect(await socialTitles("/og-only")).toEqual(["OG Only | OG", "OG Only | OG"]);
    expect(await socialTitles("/cleared")).toEqual(["Cleared | OG", "Cleared | TW"]);
  });

  // ── Basic metadata tags ──────────────────────────────────────
  // Next.js: 'should support other basic tags'
  // Source: https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/metadata/metadata.test.ts#L52-L89

  it("should render generator meta tag", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-basic");
    expect(html).toMatch(/meta\s+name="generator"\s+content="next\.js"/);
  });

  it("should render application-name meta tag", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-basic");
    expect(html).toMatch(/meta\s+name="application-name"\s+content="test"/);
  });

  it("should render referrer meta tag", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-basic");
    expect(html).toMatch(/meta\s+name="referrer"\s+content="origin-when-cross-origin"/);
  });

  it("should render keywords meta tag", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-basic");
    // Next.js joins keywords with "," (no space) — match that exactly
    expect(html).toMatch(/meta\s+name="keywords"\s+content="next\.js,react,javascript"/);
  });

  it("should render author meta tags", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-basic");
    expect(html).toMatch(/meta\s+name="author"\s+content="huozhi"/);
    expect(html).toMatch(/meta\s+name="author"\s+content="tree"/);
  });

  it("should render creator meta tag", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-basic");
    expect(html).toMatch(/meta\s+name="creator"\s+content="shu"/);
  });

  it("should render publisher meta tag", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-basic");
    expect(html).toMatch(/meta\s+name="publisher"\s+content="vercel"/);
  });

  it("should render robots meta tag", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-basic");
    expect(html).toMatch(/meta\s+name="robots"\s+content="index, follow"/);
  });

  it("should render format-detection meta tag", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-basic");
    expect(html).toContain(
      '<meta name="format-detection" content="telephone=no, date=no, address=no, email=no, url=no"/>',
    );
  });

  // ── OpenGraph ────────────────────────────────────────────────
  // Next.js: 'should support opengraph tags'
  // Source: https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/metadata/metadata.test.ts#L175-L211

  it("should render og:title", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-opengraph");
    expect(html).toMatch(/meta\s+property="og:title"\s+content="My custom title"/);
  });

  it("should render og:description", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-opengraph");
    expect(html).toMatch(/meta\s+property="og:description"\s+content="My custom description"/);
  });

  it("should render og:url", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-opengraph");
    expect(html).toMatch(/meta\s+property="og:url"\s+content="https:\/\/example\.com"/);
  });

  it("should render og:site_name", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-opengraph");
    expect(html).toMatch(/meta\s+property="og:site_name"\s+content="My custom site name"/);
  });

  it("should render og:type", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-opengraph");
    expect(html).toMatch(/meta\s+property="og:type"\s+content="website"/);
  });

  it("should render og:image", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-opengraph");
    expect(html).toMatch(
      /meta\s+property="og:image"\s+content="https:\/\/example\.com\/image\.png"/,
    );
  });

  it("should render og:image:width and og:image:height", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-opengraph");
    expect(html).toMatch(/meta\s+property="og:image:width"\s+content="800"/);
    expect(html).toMatch(/meta\s+property="og:image:height"\s+content="600"/);
  });

  // ── OpenGraph single image object ────────────────────────────
  // Next.js allows openGraph.images to be a single object (not wrapped in an array).
  // See: https://nextjs.org/docs/app/api-reference/functions/generate-metadata#opengraph

  it("should render og:image when images is a single object", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-opengraph-single-image");
    expect(html).toMatch(
      /meta\s+property="og:image"\s+content="https:\/\/example\.com\/single\.png"/,
    );
  });

  it("should render og:image dimensions for single image object", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-opengraph-single-image");
    expect(html).toMatch(/meta\s+property="og:image:width"\s+content="1200"/);
    expect(html).toMatch(/meta\s+property="og:image:height"\s+content="630"/);
  });

  it("should render twitter:image when images is a single object", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-opengraph-single-image");
    expect(html).toMatch(
      /meta\s+name="twitter:image"\s+content="https:\/\/example\.com\/twitter-single\.png"/,
    );
  });

  // ── Social image descriptor tags ─────────────────────────────
  // Next.js 16.2.7 (dist/lib/metadata/metadata.js) renders `secureUrl` on
  // image descriptors. Its per-image order is url, secure_url, type, width,
  // height, alt for openGraph, and url, alt, secure_url, type, width, height
  // for twitter.

  function socialImageTags(html: string, prefix: "og:image" | "twitter:image"): string[] {
    return Array.from(
      html.matchAll(/<meta\s+(?:property|name)="([^"]*)"\s+content="([^"]*)"/g),
      (match) => `${match[1]}=${match[2]}`,
    ).filter((tag) => tag.startsWith(prefix));
  }

  it("should render og:image:secure_url in Next.js tag order", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-opengraph-image-secure-url");
    expect(socialImageTags(html, "og:image")).toEqual([
      "og:image=http://example.com/og.png",
      "og:image:secure_url=https://example.com/og.png",
      "og:image:type=image/png",
      "og:image:width=1200",
      "og:image:height=630",
      "og:image:alt=OG image",
    ]);
  });

  it("should render twitter:image:secure_url in Next.js tag order", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-opengraph-image-secure-url");
    expect(socialImageTags(html, "twitter:image")).toEqual([
      "twitter:image=http://example.com/tw.png",
      "twitter:image:alt=Twitter image",
      "twitter:image:secure_url=https://example.com/tw.png",
      "twitter:image:type=image/png",
      "twitter:image:width=1200",
      "twitter:image:height=630",
    ]);
  });

  // ── OpenGraph videos and audio ───────────────────────────────
  // Next.js accepts a single entry or an array, where each entry is a string,
  // a URL, or a descriptor. Expected tags were captured from next@16.2.7, which
  // renders video and audio URLs as written, without applying metadataBase.

  function ogMediaTags(html: string): string[] {
    return Array.from(
      html.matchAll(/<meta\s+property="(og:(?:video|audio)[^"]*)"\s+content="([^"]*)"/g),
      (match) => `${match[1]}=${match[2]}`,
    );
  }

  it("should render a single og:video descriptor and a single og:audio URL", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-opengraph-video-audio");
    expect(ogMediaTags(html)).toEqual([
      "og:video=/video.mp4",
      "og:video:secure_url=/secure-video.mp4",
      "og:video:type=video/mp4",
      "og:video:width=800",
      "og:video:height=600",
      "og:audio=/audio.mp3",
    ]);
  });

  it("should render og:video and og:audio lists of strings, URLs and descriptors", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-opengraph-video-audio/list");
    expect(ogMediaTags(html)).toEqual([
      "og:video=/video-1.mp4",
      "og:video=https://example.com/video-2.mp4",
      "og:video=https://example.com/video-3.mp4",
      "og:audio=/audio-1.mp3",
      "og:audio:type=audio/mpeg",
      "og:audio=https://example.com/audio-2.mp3",
    ]);
  });

  // ── OpenGraph contact and alternate locale lists ─────────────
  // Next.js accepts a single string or an array for each field. Expected tags
  // were captured from next@16.2.7.

  function ogListTags(html: string): string[] {
    return Array.from(
      html.matchAll(
        /<meta\s+property="(og:(?:email|phone_number|fax_number|locale:alternate))"\s+content="([^"]*)"/g,
      ),
      (match) => `${match[1]}=${match[2]}`,
    );
  }

  it("should render og:email, og:phone_number, og:fax_number and og:locale:alternate lists", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-opengraph-contact");
    expect(ogListTags(html)).toEqual([
      "og:email=a@example.com",
      "og:email=b@example.com",
      "og:phone_number=+1 555 0100",
      "og:phone_number=+1 555 0101",
      "og:fax_number=+1 555 0199",
      "og:locale:alternate=fr_FR",
      "og:locale:alternate=de_DE",
    ]);
  });

  it("should render single og:email, og:phone_number, og:fax_number and og:locale:alternate values", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-opengraph-contact/single");
    expect(ogListTags(html)).toEqual([
      "og:email=a@example.com",
      "og:phone_number=+1 555 0100",
      "og:fax_number=+1 555 0199",
      "og:locale:alternate=fr_FR",
    ]);
  });

  // ── Twitter ──────────────────────────────────────────────────
  // Next.js: 'should support twitter card summary_large_image'
  // Source: https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/metadata/metadata.test.ts#L308-L323

  it("should render twitter:card", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-twitter");
    expect(html).toMatch(/meta\s+name="twitter:card"\s+content="summary_large_image"/);
  });

  it("should render twitter:title", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-twitter");
    expect(html).toMatch(/meta\s+name="twitter:title"\s+content="Twitter Title"/);
  });

  it("should render twitter:description", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-twitter");
    expect(html).toMatch(/meta\s+name="twitter:description"\s+content="Twitter Description"/);
  });

  it("should render twitter:image", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-twitter");
    expect(html).toMatch(
      /meta\s+name="twitter:image"\s+content="https:\/\/twitter\.com\/image\.png"/,
    );
  });

  // Next.js 16.2.7 picks twitter.card in resolveTwitter as each segment
  // resolves (lib/metadata/resolvers/resolve-opengraph.ts). Images copied in
  // later, by postProcessMetadata's openGraph auto-fill or mergeStaticMetadata's
  // twitter-image file, keep the card already picked (resolve-metadata.ts).
  it("keeps twitter:card summary when openGraph images fill an existing twitter object", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-twitter-card/og-images");
    expect(html).toMatch(/meta\s+name="twitter:card"\s+content="summary"/);
    expect(html).toMatch(/meta\s+name="twitter:image"\s+content="https:\/\/example\.com\/og\.png"/);
  });

  it("keeps twitter:card summary when a twitter-image file fills an existing twitter object", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-twitter-card/file-image");
    expect(html).toMatch(/meta\s+name="twitter:card"\s+content="summary"/);
    expect(html).toMatch(
      /meta\s+name="twitter:image"\s+content="[^"]*\/nextjs-compat\/metadata-twitter-card\/file-image\/twitter-image\.png/,
    );
  });

  it("picks twitter:card summary_large_image for a twitter-image file without a twitter object", async () => {
    const { html } = await fetchHtml(baseUrl, "/metadata-static");
    expect(html).toMatch(/meta\s+name="twitter:card"\s+content="summary_large_image"/);
  });

  // ── Robots (complex) ────────────────────────────────────────
  // Next.js: 'should support robots tags'
  // Source: https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/metadata/metadata.test.ts#L113-L121

  it("should render complex robots meta tag", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-robots");
    expect(html).toMatch(/meta\s+name="robots"/);
    // Should contain noindex and follow
    expect(html).toMatch(/noindex/);
    expect(html).toMatch(/follow/);
  });

  it("should render googlebot meta tag", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-robots");
    expect(html).toMatch(/meta\s+name="googlebot"/);
  });

  // ── Alternates ───────────────────────────────────────────────
  // Next.js: 'should support alternate tags'
  // Source: https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/metadata/metadata.test.ts#L129-L152

  it("should render canonical link", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-alternates");
    expect(html).toMatch(/link\s+rel="canonical"\s+href="https:\/\/example\.com\/alternates"/);
  });

  it("should render hreflang alternate links", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-alternates");
    // React JSX renders as hrefLang (camelCase) in HTML output
    expect(html).toMatch(/hrefLang="en-US"/i);
    expect(html).toMatch(/hrefLang="de-DE"/i);
  });

  it("should render media alternate links", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-alternates");
    expect(html).toContain(
      '<link rel="alternate" media="only screen and (max-width: 600px)" href="https://example.com/mobile"/>',
    );
  });

  it("should render the title of type alternate link descriptors", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-alternates");
    expect(html).toContain(
      '<link rel="alternate" type="application/rss+xml" href="https://example.com/blog.rss" title="rss"/>',
    );
    expect(html).toContain(
      '<link rel="alternate" type="application/rss+xml" href="https://example.com/blog/js.rss" title="js title"/>',
    );
  });

  // ── generateMetadata with dynamic params ─────────────────────
  // Next.js: 'should support generateMetadata dynamic props'
  // Source: https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/metadata/metadata.test.ts#L174-L184

  it("should render title from generateMetadata with params", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-generate/my-slug");
    expect(html).toContain("<title>params - my-slug</title>");
  });

  it("should render description from generateMetadata with params", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-generate/test-page");
    expect(html).toMatch(/meta\s+name="description"\s+content="Description for test-page"/);
  });

  // ── Default charset and viewport injection ────────────────────
  // Next.js always injects <meta charset="utf-8"> and
  // <meta name="viewport" content="width=device-width, initial-scale=1">
  // on every page, even when no metadata or viewport is exported.

  it("should always include charset meta tag in SSR output", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-title");
    expect(html).toMatch(/meta\s+charSet="utf-8"|meta\s+charset="utf-8"/i);
  });

  it("should always include viewport meta tag in SSR output", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-title");
    expect(html).toMatch(/meta\s+name="viewport"\s+content="width=device-width, initial-scale=1"/);
  });

  it("should include charset and viewport even on pages with only OG metadata", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-opengraph");
    expect(html).toMatch(/meta\s+charSet="utf-8"|meta\s+charset="utf-8"/i);
    expect(html).toMatch(/meta\s+name="viewport"/);
  });

  // ── generateMetadata with parent parameter ────────────────────
  // Regression test for: https://github.com/cloudflare/vinext/issues/375
  //
  // Next.js passes a `parent` Promise<ResolvedMetadata> as the second argument
  // to generateMetadata(). This allows child segments to extend ancestor metadata
  // (e.g. prepend/append OG images from a parent layout) rather than replace it.
  //
  // Ported from: https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/metadata/app/dynamic/%5Bslug%5D/page.tsx
  //   "should support generateMetadata with parent parameter"

  it("should pass parent metadata to generateMetadata via parent parameter", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-parent-generate");
    // The layout's generateMetadata() returns openGraph.images: ['/base-image.jpg'].
    // The page's generateMetadata() prepends '/new-image.jpg' to the parent images.
    // Both images must appear in the HTML.
    expect(html).toMatch(/og:image.*new-image\.jpg/);
    expect(html).toMatch(/og:image.*base-image\.jpg/);
  });

  it("should render page title from generateMetadata that uses parent", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-parent-generate");
    expect(html).toContain("<title>parent-generate page</title>");
  });

  it("parent parameter should not be undefined (await parent must not throw)", async () => {
    // If parent is undefined, `await parent` throws a TypeError at runtime.
    // A successful 200 response means parent was a valid thenable.
    const res = await fetch(`${baseUrl}/nextjs-compat/metadata-parent-generate`);
    expect(res.status).toBe(200);
  });

  // ── generateMetadata with searchParams ───────────────────────
  // Regression test: searchParams was not forwarded to the page's generateMetadata()
  // call (undefined was always passed). Verify that query-string values are
  // accessible inside generateMetadata via the searchParams argument.

  it("should pass searchParams to page generateMetadata()", async () => {
    const { html } = await fetchHtml(
      baseUrl,
      "/nextjs-compat/metadata-generate-searchparams?q=hello",
    );
    expect(html).toContain("<title>search: hello</title>");
  });

  it("generateMetadata searchParams defaults to empty when no query string", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-generate-searchparams");
    expect(html).toContain("<title>search: (none)</title>");
  });

  // ── iTunes meta tag ──────────────
  // Ported from Next.js: test/e2e/app-dir/metadata/metadata.test.ts
  // 'should support apple related tags itunes and appWebApp'

  it("should render apple-itunes-app meta tag", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-itunes");
    expect(html).toContain(
      '<meta name="apple-itunes-app" content="app-id=123456789, app-argument=myapp://content/123"/>',
    );
  });

  // ── App Links ──────────────
  // Ported from Next.js: test/e2e/app-dir/metadata/metadata.test.ts
  // 'should support appLinks tags'

  it("should render appLinks meta tags", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-applinks");
    expect(html).toContain('property="al:ios:url" content="https://example.com/ios"');
    expect(html).toContain('property="al:ios:app_store_id" content="123456789"');
    expect(html).toContain('property="al:ios:app_name" content="My iOS App"');
    expect(html).toContain('property="al:android:package" content="com.example.app"');
    expect(html).toContain('property="al:android:url" content="https://example.com/android"');
    expect(html).toContain('property="al:android:app_name" content="My Android App"');
    expect(html).toContain('property="al:web:url" content="https://example.com"');
    expect(html).toContain('property="al:web:should_fallback" content="true"');
  });

  // ── Twitter player cards ──────────────
  // Ported from Next.js: test/e2e/app-dir/metadata/metadata.test.ts
  // 'should support twitter player/app cards'

  it("should render twitter player card meta tags", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-twitter-player");
    expect(html).toContain('name="twitter:card" content="player"');
    expect(html).toContain('name="twitter:player" content="https://example.com/player"');
    expect(html).toContain('name="twitter:player:stream" content="https://example.com/stream"');
    expect(html).toContain('name="twitter:player:width" content="480"');
    expect(html).toContain('name="twitter:player:height" content="360"');
  });

  // ── Twitter app cards ──────────────

  it("should render twitter app card meta tags", async () => {
    const { html } = await fetchHtml(baseUrl, "/nextjs-compat/metadata-twitter-app");
    expect(html).toContain('name="twitter:card" content="app"');
    expect(html).toContain('name="twitter:app:name:iphone" content="My App"');
    expect(html).toContain('name="twitter:app:id:iphone" content="id123456789"');
    expect(html).toContain('name="twitter:app:url:iphone" content="https://example.com/iphone"');
    expect(html).toContain('name="twitter:app:name:ipad" content="My App"');
    expect(html).toContain('name="twitter:app:id:ipad" content="id123456789"');
    expect(html).toContain('name="twitter:app:url:ipad" content="https://example.com/ipad"');
    expect(html).toContain('name="twitter:app:name:googleplay" content="My App"');
    expect(html).toContain('name="twitter:app:id:googleplay" content="com.example.app"');
    expect(html).toContain(
      'name="twitter:app:url:googleplay" content="https://example.com/android"',
    );
  });

  // ── Browser-only tests (documented, not ported) ──────────────
  //
  // N/A: 'should apply metadata when navigating client-side'
  //   Requires Playwright — tests title updates on client-side navigation
  //
  // N/A: 'should support title template' (browser eval)
  //   Some template tests use browser.eval('document.title') — ported above at SSR level
  //
  // N/A: 'should support socials related tags'
  //   Would need dedicated fixture page (fb:app_id, pinterest)
  //
  // N/A: 'should support verification tags'
  //   Would need dedicated fixture page
  //
  // N/A: 'should support icons field' (basic, string, descriptor)
  //   Would need dedicated fixture pages — partially covered by existing vinext tests
  //
  // N/A: 'should pick up opengraph-image and twitter-image as static metadata files'
  //   Tests file-based metadata images — different feature
  //
  // N/A: Static routes (favicon.ico, robots.txt, sitemap.xml)
  //   Tests file serving, not metadata export — separate feature
  //
  // N/A: 'metadataBase' URL resolution tests
  //   Would need dedicated fixture pages
  //
  // N/A: HMR/hot reload tests
  //   Tests dev server file watching
  //
  // N/A: Cache deduping tests
  //   Tests React.cache() with metadata — Playwright required
  //
  // N/A: Viewport tests
  //   Partially covered by existing vinext tests (tests/app-router.test.ts)
});
