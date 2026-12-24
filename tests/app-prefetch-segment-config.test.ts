/**
 * The `prefetch` route segment config of App Router pages and layouts.
 *
 * Next.js checks it when it statically analyses each segment module
 * (getAppPageStaticInfo in packages/next/src/build/analysis/get-page-static-info.ts):
 * the value must be "auto", "partial" or "force-disabled", the module must be
 * a Server Component, and `cacheComponents` must be enabled.
 *
 * Ported from Next.js:
 * - test/e2e/app-dir/partial-prefetching-segment-config (the config shape)
 *   https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/partial-prefetching-segment-config
 * - test/e2e/app-dir/instant-validation-client (the "use client" error)
 *   https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/instant-validation-client
 *
 * The "use client" and cacheComponents checks also cover the `instant` and
 * `ensureStatic` configs, whichever of the three a module exports.
 */
import fs from "node:fs/promises";
import path from "node:path";
import mdx from "@mdx-js/rollup";
import type { PluginOption, ViteDevServer } from "vite";
import { createBuilder } from "vite";
import { afterEach, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, startFixtureServer } from "./helpers.js";

const VALID_FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/app-prefetch-segment-config");
const INVALID_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/app-prefetch-segment-config-invalid",
);

const NOT_FOUND_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/app-prefetch-segment-config-not-found",
);

const METADATA_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/app-prefetch-segment-config-metadata",
);

const INSTANT_METADATA_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/app-instant-segment-config-metadata",
);

const INSTANT_NOT_FOUND_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/app-instant-segment-config-not-found",
);

const BUILD_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/app-prefetch-segment-config-build",
);

const GLOBAL_NOT_FOUND_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/app-prefetch-segment-config-global-not-found",
);

const PARENT_INLINED_INTO_SELF = 0b100000;
const INLINED_INTO_CHILD = 0b1000000;
const PREFETCH_DISABLED = 0b10000000000;

type TreePrefetch = {
  name: string;
  prefetchHints: number;
  slots: null | Record<string, TreePrefetch>;
};

const PLUGIN_MARKER = '"plugin":"vinext:validate-app-segment-config"';

/** The error text as it appears JSON-escaped in the dev error response. */
function escaped(message: string): string {
  return JSON.stringify(message).slice(1, -1);
}

describe("App Router prefetch segment config", () => {
  let server: ViteDevServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  async function start(fixtureDir: string, cacheComponents: boolean): Promise<string> {
    const started = await startFixtureServer(fixtureDir, {
      nextConfig: cacheComponents ? { cacheComponents: true } : {},
    });
    server = started.server;
    return started.baseUrl;
  }

  it("accepts every prefetch value Next.js accepts with cacheComponents", async () => {
    const baseUrl = await start(VALID_FIXTURE_DIR, true);

    for (const [pathname, text] of [
      ["/auto", "Prefetch auto page"],
      ["/partial", "Prefetch partial page"],
      ["/disabled/inner", "Page below a prefetch-disabled layout"],
      // `("use client")` is not a directive, so the page is a Server Component.
      ["/parenthesized-directive", "Parenthesized directive page"],
    ] as const) {
      const response = await fetch(`${baseUrl}${pathname}`);
      expect(response.status, pathname).toBe(200);
      expect(await response.text()).toContain(text);
    }
  });

  // Next.js only analyses the App files its route discovery finds, and a
  // private folder (`_components`) holds no routes.
  it("ignores a page-named module in a private folder", async () => {
    const baseUrl = await start(VALID_FIXTURE_DIR, false);

    const response = await fetch(`${baseUrl}/private-import`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Private page-named component");
  });

  it("checks the root not-found", async () => {
    const baseUrl = await start(NOT_FOUND_FIXTURE_DIR, true);

    const response = await fetch(`${baseUrl}/does-not-exist`);
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(body).toContain(
      escaped(
        'Invalid segment configuration options detected for "/_not-found". Read more at https://nextjs.org/docs/app/api-reference/file-conventions/route-segment-config: ' +
          'Invalid prefetch value "not-a-prefetch-value" on "/_not-found", must be "auto", "partial", or "force-disabled". at "prefetch"',
      ),
    );
    expect(body).toContain(PLUGIN_MARKER);
  });

  // Next.js skips global-not-found when it parses the global 404's segment
  // config (parse_segment_config_from_loader_tree_internal in
  // crates/next-core/src/segment_config.rs): it is not a route segment module.
  it("ignores prefetch in global-not-found", async () => {
    const started = await startFixtureServer(GLOBAL_NOT_FOUND_FIXTURE_DIR, {
      nextConfig: { cacheComponents: true, experimental: { globalNotFound: true } },
    });
    server = started.server;

    const response = await fetch(`${started.baseUrl}/does-not-exist`);
    expect(response.status).toBe(404);
    expect(await response.text()).toContain("Global not found with a prefetch export");
  });

  // Next.js inherits layout config only for page routes
  // (getStaticInfoIncludingLayouts checks isAppPageRoute), and parses a route
  // handler's config from the handler alone.
  it("ignores prefetch in a layout that only a route handler sits under", async () => {
    const baseUrl = await start(INVALID_FIXTURE_DIR, true);

    const response = await fetch(`${baseUrl}/route-handler`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("Route handler below an unused layout");
  });

  // Ported from Next.js: "instant false passthrough" in
  // test/e2e/app-dir/segment-cache/prefetch-inlining/prefetch-inlining.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/segment-cache/prefetch-inlining/prefetch-inlining.test.ts
  // Next.js sets PrefetchHint.PrefetchDisabled on the force-disabled segment
  // only (computeSegmentPrefetchHints), and its parent inlines through it.
  it("marks only the force-disabled segment PrefetchDisabled in the route tree", async () => {
    const baseUrl = await start(VALID_FIXTURE_DIR, true);

    const response = await fetch(`${baseUrl}/disabled/inner`, {
      headers: {
        RSC: "1",
        "Next-Router-Prefetch": "1",
        "Next-Router-Segment-Prefetch": "/_tree",
      },
    });
    expect(response.status).toBe(200);
    const text = await response.text();
    const { tree } = JSON.parse(text.slice(text.indexOf(":") + 1)) as { tree: TreePrefetch };

    const disabled = tree.slots?.children;
    const inner = disabled?.slots?.children;
    const page = inner?.slots?.children;
    expect([disabled?.name, inner?.name, page?.name]).toEqual(["disabled", "inner", "__PAGE__"]);
    expect(tree.prefetchHints & PREFETCH_DISABLED).toBe(0);
    expect(disabled!.prefetchHints & PREFETCH_DISABLED).toBe(PREFETCH_DISABLED);
    expect(inner!.prefetchHints & PREFETCH_DISABLED).toBe(0);
    expect(page!.prefetchHints & PREFETCH_DISABLED).toBe(0);
    // The root's data passes through the disabled layout to its descendants.
    expect(tree.prefetchHints & INLINED_INTO_CHILD).toBe(INLINED_INTO_CHILD);
    expect(disabled!.prefetchHints & PARENT_INLINED_INTO_SELF).toBe(PARENT_INLINED_INTO_SELF);

    const auto = await fetch(`${baseUrl}/auto`, {
      headers: {
        RSC: "1",
        "Next-Router-Prefetch": "1",
        "Next-Router-Segment-Prefetch": "/_tree",
      },
    });
    const autoText = await auto.text();
    const autoTree = JSON.parse(autoText.slice(autoText.indexOf(":") + 1)).tree as TreePrefetch;
    const autoPage = autoTree.slots?.children?.slots?.children;
    expect(autoPage?.name).toBe("__PAGE__");
    expect(autoPage!.prefetchHints & PREFETCH_DISABLED).toBe(0);
  });

  // A route group is its own loader-tree segment, so a force-disabled group
  // layout above a slot's root page (`@modal/(g)/page.tsx`) gets its own node.
  it("marks a force-disabled route group layout in a slot", async () => {
    const baseUrl = await start(VALID_FIXTURE_DIR, true);

    const response = await fetch(`${baseUrl}/grouped-slot`, {
      headers: {
        RSC: "1",
        "Next-Router-Prefetch": "1",
        "Next-Router-Segment-Prefetch": "/_tree",
      },
    });
    expect(response.status).toBe(200);
    const text = await response.text();
    const { tree } = JSON.parse(text.slice(text.indexOf(":") + 1)) as { tree: TreePrefetch };

    const group = tree.slots?.children?.slots?.modal?.slots?.children;
    expect(group?.name).toBe("(g)");
    expect(group!.prefetchHints & PREFETCH_DISABLED).toBe(PREFETCH_DISABLED);
    expect(group?.slots?.children?.name).toBe("__PAGE__");
  });

  // A layout-only route renders its folder's default as its children. That
  // default is not a page entry: Next.js only value-checks it, when it parses
  // the route's loaded modules (collectSegments), and its loader tree holds
  // it as a `__DEFAULT__` segment, which sets no prefetch hint.
  it("checks only the value of a layout-only route's default", async () => {
    const baseUrl = await start(VALID_FIXTURE_DIR, false);

    const response = await fetch(`${baseUrl}/layout-only`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Layout-only default");
  });

  it("skips a client default rendered by a layout-only route", async () => {
    const baseUrl = await start(VALID_FIXTURE_DIR, true);

    const response = await fetch(`${baseUrl}/layout-only-client`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Layout-only client slot page");
  });

  it("reads no prefetch hint from a layout-only route's default", async () => {
    const baseUrl = await start(VALID_FIXTURE_DIR, true);

    const response = await fetch(`${baseUrl}/layout-only`, {
      headers: {
        RSC: "1",
        "Next-Router-Prefetch": "1",
        "Next-Router-Segment-Prefetch": "/_tree",
      },
    });
    expect(response.status).toBe(200);
    const text = await response.text();
    const { tree } = JSON.parse(text.slice(text.indexOf(":") + 1)) as { tree: TreePrefetch };

    const segment = tree.slots?.children;
    const children = segment?.slots?.children;
    expect(segment?.name).toBe("layout-only");
    expect(children).toBeDefined();
    expect(children!.prefetchHints & PREFETCH_DISABLED).toBe(0);
  });

  it("rejects prefetch without cacheComponents", async () => {
    const baseUrl = await start(VALID_FIXTURE_DIR, false);

    const home = await fetch(`${baseUrl}/`);
    expect(home.status).toBe(200);

    const page = await fetch(`${baseUrl}/auto`);
    expect(page.status).toBe(500);
    const pageBody = await page.text();
    expect(pageBody).toContain(
      escaped(
        'Route "/auto/page" cannot use `export const prefetch = ...` without enabling `cacheComponents`.',
      ),
    );
    expect(pageBody).toContain(PLUGIN_MARKER);

    const layout = await fetch(`${baseUrl}/disabled/inner`);
    expect(layout.status).toBe(500);
    expect(await layout.text()).toContain(
      escaped(
        'Route "/disabled/inner/page" cannot use `export const prefetch = ...` without enabling `cacheComponents`.',
      ),
    );
  });

  // getAppPageStaticInfo checks `instant` before `prefetch`, so a segment
  // exporting both reports `instant`.
  it("reports instant before prefetch without cacheComponents", async () => {
    const baseUrl = await start(INVALID_FIXTURE_DIR, false);

    const response = await fetch(`${baseUrl}/instant-and-prefetch`);
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(body).toContain(
      escaped(
        'Route "/instant-and-prefetch/page" cannot use `export const instant = ...` without enabling `cacheComponents`.',
      ),
    );
    expect(body).toContain(PLUGIN_MARKER);
  });

  // parseAppSegmentConfig checks every value, `instant` first, before
  // getAppPageStaticInfo's ordered checks.
  it("reports an invalid instant value before the ordered checks", async () => {
    const baseUrl = await start(INVALID_FIXTURE_DIR, false);
    const prefix = (route: string) =>
      `Invalid segment configuration options detected for "${route}". Read more at https://nextjs.org/docs/app/api-reference/file-conventions/route-segment-config: `;
    const instantIssue = (value: string, route: string) =>
      `Invalid instant value ${value} on "${route}", must be \`true\`, \`false\`, or an object. Read more at https://nextjs.org/docs/messages/invalid-instant-configuration at "instant"`;

    const invalid = await fetch(`${baseUrl}/invalid-instant`);
    expect(invalid.status).toBe(500);
    const invalidBody = await invalid.text();
    expect(invalidBody).toContain(
      escaped(prefix("/invalid-instant") + instantIssue('"invalid"', "/invalid-instant")),
    );
    expect(invalidBody).toContain(PLUGIN_MARKER);

    const both = await fetch(`${baseUrl}/invalid-instant-and-prefetch`);
    expect(both.status).toBe(500);
    expect(await both.text()).toContain(
      escaped(
        prefix("/invalid-instant-and-prefetch") +
          instantIssue('{"bogus":true}', "/invalid-instant-and-prefetch") +
          '; Invalid prefetch value "allow-runtime" on "/invalid-instant-and-prefetch", must be "auto", "partial", or "force-disabled". at "prefetch"',
      ),
    );
  });

  it("reports instant before prefetch in a Client Component", async () => {
    const baseUrl = await start(INVALID_FIXTURE_DIR, true);

    const response = await fetch(`${baseUrl}/client-instant-and-prefetch`);
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(body).toContain(
      escaped(
        '"instant" is a route segment config and can only be used when the segment is a Server Component module.',
      ),
    );
    expect(body).toContain(PLUGIN_MARKER);
  });

  it("rejects an invalid prefetch value", async () => {
    const baseUrl = await start(INVALID_FIXTURE_DIR, true);

    const response = await fetch(`${baseUrl}/invalid-value`);
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(body).toContain(
      escaped(
        'Invalid segment configuration options detected for "/invalid-value". Read more at https://nextjs.org/docs/app/api-reference/file-conventions/route-segment-config: ' +
          'Invalid prefetch value "allow-runtime" on "/invalid-value", must be "auto", "partial", or "force-disabled". at "prefetch"',
      ),
    );
    expect(body).toContain(PLUGIN_MARKER);
  });

  // Next.js decodes `%5F` to `_` in the page key it analyses
  // (createPagesMapping in packages/next/src/build/route-discovery.ts).
  it("names a route under a %5F folder with its underscore", async () => {
    const baseUrl = await start(INVALID_FIXTURE_DIR, true);

    const response = await fetch(`${baseUrl}/_escaped`);
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(body).toContain(
      escaped(
        'Invalid prefetch value "allow-runtime" on "/_escaped", must be "auto", "partial", or "force-disabled". at "prefetch"',
      ),
    );
    expect(body).toContain(PLUGIN_MARKER);
  });

  // Next.js's extractExportedConstValue extracts a RegExp literal
  // (packages/next/src/build/analysis/extract-const-value.ts), so the schema
  // rejects it, formatted with JSON.stringify.
  it("rejects a RegExp literal prefetch value", async () => {
    const baseUrl = await start(INVALID_FIXTURE_DIR, true);

    const response = await fetch(`${baseUrl}/regex-value`);
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(body).toContain(
      escaped(
        'Invalid prefetch value {} on "/regex-value", must be "auto", "partial", or "force-disabled". at "prefetch"',
      ),
    );
    expect(body).toContain(PLUGIN_MARKER);
  });

  // extractExportedConstValue reads array and object literals too
  // (packages/next/src/build/analysis/extract-const-value.ts), and the schema
  // rejects them.
  it.each([
    ["/array-value", '["auto"]'],
    ["/object-value", '{"mode":"auto"}'],
  ])("rejects a literal %s prefetch value", async (pathname, value) => {
    const baseUrl = await start(INVALID_FIXTURE_DIR, true);

    const response = await fetch(`${baseUrl}${pathname}`);
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(body).toContain(
      escaped(
        `Invalid prefetch value ${value} on "${pathname}", must be "auto", "partial", or "force-disabled". at "prefetch"`,
      ),
    );
    expect(body).toContain(PLUGIN_MARKER);
  });

  // Next.js analyses dynamic metadata files during route discovery
  // (createPagesMapping in packages/next/src/build/route-discovery.ts) with
  // an empty config, so `prefetch` there fails even with cacheComponents.
  it("rejects prefetch in a dynamic metadata file even with cacheComponents", async () => {
    const baseUrl = await start(METADATA_FIXTURE_DIR, true);

    const response = await fetch(`${baseUrl}/sitemap.xml`);
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(body).toContain(
      escaped(
        'Route "/sitemap" cannot use `export const prefetch = ...` without enabling `cacheComponents`.',
      ),
    );
    expect(body).toContain(PLUGIN_MARKER);
  });

  // The RSC transform's segment config check doesn't cover the root
  // not-found, so the static check reports `instant` alone there.
  it("rejects instant in the root not-found without cacheComponents", async () => {
    const baseUrl = await start(INSTANT_NOT_FOUND_FIXTURE_DIR, false);

    const response = await fetch(`${baseUrl}/does-not-exist`);
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(body).toContain(
      escaped(
        'Route "/_not-found/page" cannot use `export const instant = ...` without enabling `cacheComponents`.',
      ),
    );
    expect(body).toContain(PLUGIN_MARKER);
  });

  // Canary's route discovery analyses dynamic metadata files with
  // `nextConfig: {}` (packages/next/src/build/route-discovery.ts), so an
  // `instant` export alone fails there too.
  it("rejects instant in a dynamic metadata file even with cacheComponents", async () => {
    const baseUrl = await start(INSTANT_METADATA_FIXTURE_DIR, true);

    const response = await fetch(`${baseUrl}/robots.txt`);
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(body).toContain(
      escaped(
        'Route "/robots" cannot use `export const instant = ...` without enabling `cacheComponents`.',
      ),
    );
    expect(body).toContain(PLUGIN_MARKER);
  });

  // Next.js compares the decoded export name, so an escaped identifier counts.
  it("rejects an invalid prefetch value exported under an escaped identifier", async () => {
    const baseUrl = await start(INVALID_FIXTURE_DIR, true);

    const response = await fetch(`${baseUrl}/escaped-identifier`);
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(body).toContain(
      escaped(
        'Invalid prefetch value "allow-runtime" on "/escaped-identifier", must be "auto", "partial", or "force-disabled". at "prefetch"',
      ),
    );
    expect(body).toContain(PLUGIN_MARKER);
  });

  // getStaticInfoIncludingLayouts walks up every layout from a slot page, so
  // a layout whose only page sits in a nested slot is analysed with that page.
  it("checks a layout whose only page is in a nested parallel slot", async () => {
    const baseUrl = await start(INVALID_FIXTURE_DIR, true);

    const response = await fetch(`${baseUrl}/slot-owner/nested`);
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(body).toContain(
      escaped(
        'Invalid prefetch value "allow-runtime" on "/slot-owner/nested", must be "auto", "partial", or "force-disabled". at "prefetch"',
      ),
    );
    expect(body).toContain(PLUGIN_MARKER);
  });

  // A slot layout's own @slot is a parallel route of the loader tree too, so
  // its page is analysed as a slot page is.
  it("checks the page of a slot layout's nested slot", async () => {
    const baseUrl = await start(INVALID_FIXTURE_DIR, true);

    const response = await fetch(`${baseUrl}/nested-parallel`);
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(body).toContain(
      escaped(
        'Invalid prefetch value "allow-runtime" on "/nested-parallel", must be "auto", "partial", or "force-disabled". at "prefetch"',
      ),
    );
    expect(body).toContain(PLUGIN_MARKER);
    expect(body).toContain("nested-parallel/@outer/@inner/page.tsx");
  });

  // The walk also starts from intercepting pages, so a slot root layout whose
  // only page intercepts is analysed with the intercepting page.
  it("checks a slot layout whose only page is an intercepting page", async () => {
    const baseUrl = await start(INVALID_FIXTURE_DIR, true);

    const response = await fetch(`${baseUrl}/intercept`);
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(body).toContain(
      escaped(
        'Invalid prefetch value "allow-runtime" on "/intercept/(.)photo", must be "auto", "partial", or "force-disabled". at "prefetch"',
      ),
    );
    expect(body).toContain(PLUGIN_MARKER);
  });

  // An intercepting route's layout can own slots of its own, which render
  // with the intercepting page, so their pages are analysed too.
  it("checks the page of an intercepting route's nested slot", async () => {
    const baseUrl = await start(INVALID_FIXTURE_DIR, true);

    const response = await fetch(`${baseUrl}/intercept-nested/item`, {
      headers: { RSC: "1", "X-Vinext-Interception-Context": "/intercept-nested" },
    });
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(body).toContain("Invalid prefetch value");
    expect(body).toContain("intercept-nested/@modal/(.)item/@info/page.tsx");
    expect(body).toContain(PLUGIN_MARKER);
  });

  // A slot sub-route's children render the parent's default.tsx, which Next.js
  // never analyses as a page entry.
  it("ignores prefetch in the default a slot sub-route renders as its children", async () => {
    const baseUrl = await start(INVALID_FIXTURE_DIR, true);

    const response = await fetch(`${baseUrl}/synthetic/members`);
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("Synthetic children default");
    expect(body).toContain("Team members slot page");
  });

  it.each([
    ["page", "/client-page", "client-page/page.tsx"],
    ["layout", "/client-layout/inner", "client-layout/layout.tsx"],
  ])('rejects prefetch in a "use client" %s', async (_kind, pathname, file) => {
    const baseUrl = await start(INVALID_FIXTURE_DIR, true);

    const response = await fetch(`${baseUrl}${pathname}`);
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(body).toContain(
      escaped(
        `"prefetch" is a route segment config and can only be used when the segment is a Server Component module. Remove the "use client" directive from "${path.join(INVALID_FIXTURE_DIR, "app", file)}" to use this API.`,
      ),
    );
    expect(body).toContain(PLUGIN_MARKER);
  });

  // Ported from Next.js: test/e2e/app-dir/instant-validation-client/instant-validation-client.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/instant-validation-client/instant-validation-client.test.ts
  // getAppPageStaticInfo and Turbopack's server_only_route_configs reject
  // each of `instant`, `prefetch` and `ensureStatic` in a "use client"
  // module, not only modules exporting `prefetch`.
  it.each([
    ["instant", "page", "/client-instant", "client-instant/page.tsx"],
    ["ensureStatic", "page", "/client-ensure-static", "client-ensure-static/page.tsx"],
    ["instant", "layout", "/client-layout-instant/inner", "client-layout-instant/layout.tsx"],
  ])('rejects %s in a "use client" %s', async (exportName, _kind, pathname, file) => {
    const baseUrl = await start(INVALID_FIXTURE_DIR, true);

    const response = await fetch(`${baseUrl}${pathname}`);
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(body).toContain(
      escaped(
        `"${exportName}" is a route segment config and can only be used when the segment is a Server Component module. Remove the "use client" directive from "${path.join(INVALID_FIXTURE_DIR, "app", file)}" to use this API.`,
      ),
    );
    expect(body).toContain(PLUGIN_MARKER);
  });

  it("rejects ensureStatic without cacheComponents", async () => {
    const baseUrl = await start(INVALID_FIXTURE_DIR, false);

    const response = await fetch(`${baseUrl}/ensure-static`);
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(body).toContain(
      escaped(
        'Route "/ensure-static/page" cannot use `export const ensureStatic = ...` without enabling `cacheComponents`.',
      ),
    );
    expect(body).toContain(PLUGIN_MARKER);
  });

  // The RSC transform's check reports a Server Component exporting only
  // `instant` without cacheComponents.
  it("leaves instant alone without cacheComponents to the RSC transform's check", async () => {
    const baseUrl = await start(INVALID_FIXTURE_DIR, false);

    const response = await fetch(`${baseUrl}/instant-only`);
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(body).toContain(
      escaped(
        'Route segment config "instant" requires `nextConfig.cacheComponents` to be enabled.',
      ),
    );
    expect(body).not.toContain(PLUGIN_MARKER);
  });

  // Turbopack reads segment config only from .js/.jsx/.ts/.tsx sources
  // (parse_segment_config_from_source), and webpack ignores its failed parse
  // of the raw MDX, so a prefetch export in MDX is never checked.
  it("ignores prefetch in an MDX page", async () => {
    const started = await startFixtureServer(INVALID_FIXTURE_DIR, {
      nextConfig: { cacheComponents: true, pageExtensions: ["tsx", "ts", "jsx", "js", "mdx"] },
    });
    server = started.server;

    const response = await fetch(`${started.baseUrl}/mdx-page`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("MDX page with a prefetch export");
  });

  // Next's dev server runs getStaticPaths for every dynamic App route
  // (base-server.ts), which parses the route's loaded modules
  // (collectSegments in static-paths-worker.ts): MDX and selected defaults
  // under a dynamic route are value-checked in dev too.
  it.each([
    ["/dynamic-mdx/a", "/dynamic-mdx/[slug]"],
    ["/dynamic-slot/1", "/dynamic-slot/[id]"],
  ])(
    "rejects an invalid prefetch value on the dynamic route %s in dev",
    async (pathname, route) => {
      const started = await startFixtureServer(INVALID_FIXTURE_DIR, {
        nextConfig: { cacheComponents: true, pageExtensions: ["tsx", "ts", "jsx", "js", "mdx"] },
      });
      server = started.server;

      const response = await fetch(`${started.baseUrl}${pathname}`);
      expect(response.status).toBe(500);
      const body = await response.text();
      expect(body).toContain(
        escaped(
          `Invalid prefetch value "allow-runtime" on "${route}", must be "auto", "partial", or "force-disabled". at "prefetch"`,
        ),
      );
      expect(body).toContain(PLUGIN_MARKER);
    },
  );

  // An intercepting route is its own route: a default its layout's slot
  // selects is checked in dev when that route is dynamic, though the route
  // owning the interception is static, and the error names it.
  it("rejects an invalid prefetch value in a dynamic intercepting route's nested slot default in dev", async () => {
    const started = await startFixtureServer(INVALID_FIXTURE_DIR, {
      nextConfig: { cacheComponents: true },
    });
    server = started.server;

    const response = await fetch(`${started.baseUrl}/intercept-dynamic-default/pic/1`, {
      headers: { RSC: "1", "X-Vinext-Interception-Context": "/intercept-dynamic-default" },
    });
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(body).toContain(
      escaped(
        'Invalid prefetch value "allow-runtime" on "/intercept-dynamic-default/(.)pic/[id]", must be "auto", "partial", or "force-disabled". at "prefetch"',
      ),
    );
    expect(body).toContain(PLUGIN_MARKER);
  });

  // A transform runs once, whatever route loaded the module, so a default
  // that a static route also renders isn't checked in dev, where Next checks
  // it only while handling the dynamic route.
  it("doesn't check a default shared with a static route in dev", async () => {
    const baseUrl = await start(INVALID_FIXTURE_DIR, true);

    const response = await fetch(`${baseUrl}/shared-default`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Shared default static page");
  });

  it("skips a prefetch value it can't read statically, as Next.js does", async () => {
    const baseUrl = await start(INVALID_FIXTURE_DIR, false);

    const response = await fetch(`${baseUrl}/runtime-value`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Runtime prefetch value");
  });

  it("fails the build when prefetch is used without cacheComponents", async () => {
    const root = await createIsolatedFixture(VALID_FIXTURE_DIR, "vinext-prefetch-config-");
    const builder = await createBuilder({
      root,
      configFile: false,
      plugins: [vinext({ appDir: root, nextConfig: {} })],
      logLevel: "silent",
    });
    try {
      await expect(builder.buildApp()).rejects.toThrow(
        /Route "\/(auto\/page|partial\/page|disabled\/inner\/page|grouped-slot\/@modal\/\(g\)\/page|parenthesized-directive\/page)" cannot use `export const prefetch = \.\.\.` without enabling `cacheComponents`\./,
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 120_000);

  /** Builds the build fixture with its root files and only `dir`'s case. */
  async function buildCase(
    dir: string,
    plugins: PluginOption[] = [],
    cacheComponents = true,
  ): Promise<void> {
    const root = await createIsolatedFixture(BUILD_FIXTURE_DIR, "vinext-prefetch-build-", (src) => {
      const rel = path.relative(BUILD_FIXTURE_DIR, src).split(path.sep);
      return rel[0] !== "app" || rel.length < 2 || !rel[1].includes("-") || rel[1] === dir;
    });
    const builder = await createBuilder({
      root,
      configFile: false,
      plugins: [
        vinext({
          appDir: root,
          nextConfig: {
            cacheComponents,
            pageExtensions: ["tsx", "ts", "jsx", "js", "mdx"],
          },
        }),
        ...plugins,
      ],
      logLevel: "silent",
    });
    try {
      await builder.buildApp();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }

  // A Next.js build parses each route's loaded modules, defaults and MDX
  // included, and rejects an invalid value (collectSegments, via
  // getLayoutOrPageModule's `defaultPage`, in
  // packages/next/src/build/segment-config/app/app-segments.ts).
  it.each([
    ["slot-default", "/slot-default"],
    ["mdx-value", "/mdx-value"],
  ])(
    "fails the build on an invalid prefetch value in %s",
    async (dir, route) => {
      await expect(buildCase(dir)).rejects.toThrow(
        `Invalid prefetch value "allow-runtime" on "${route}", must be "auto", "partial", or "force-disabled".`,
      );
    },
    120_000,
  );

  // That parse skips Client Components.
  // The app's own MDX plugin, listed after vinext's, compiles the page after
  // vinext's pre-transforms: the check reads its compiled output.
  it("fails the build on an invalid prefetch value in MDX compiled by the app's plugin", async () => {
    await expect(buildCase("mdx-value", [mdx()])).rejects.toThrow(
      'Invalid prefetch value "allow-runtime" on "/mdx-value", must be "auto", "partial", or "force-disabled".',
    );
  }, 120_000);

  // Next.js compiles a module, and its RSC transform rejects `instant`
  // without cacheComponents, before that parse checks the module's values.
  it("fails the build on instant in MDX before checking its prefetch value", async () => {
    await expect(buildCase("mdx-instant", [], false)).rejects.toThrow(
      'Route segment config "instant" requires `nextConfig.cacheComponents` to be enabled.',
    );
  }, 120_000);

  // Ported from Next.js: test/e2e/app-dir/instant-validation-client/instant-validation-client.test.ts
  // ("should error when a client component exports instant")
  it("fails the build when a client component exports instant", async () => {
    await expect(buildCase("client-instant")).rejects.toThrow(
      '"instant" is a route segment config and can only be used when the segment is a Server Component module. Remove the "use client" directive',
    );
  }, 120_000);

  // That parse skips Client Components, a default no loader tree selects (its
  // slot has a page on every route), and an interception host's owner
  // default, which next-app-loader replaces with a synthetic null default.
  it.each(["client-default", "inactive-default", "intercept-owner"])(
    "builds with an invalid prefetch value in %s",
    async (dir) => {
      await expect(buildCase(dir)).resolves.toBeUndefined();
    },
    120_000,
  );
});
