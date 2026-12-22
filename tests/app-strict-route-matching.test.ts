/**
 * Next.js strict route matching (on by default; `deprecated.looseRouteMatching`
 * turns it off) omits App Router matchers that can't construct a complete
 * parallel route tree: a slot with neither a page for the URL nor a
 * default.tsx. The URL then falls through to the root not-found, for direct
 * requests and client navigations alike. Complete matchers stay.
 *
 * Ported from Next.js:
 * test/e2e/app-dir/parallel-routes-pruned-matchers
 * https://github.com/vercel/next.js/tree/v16.6.0-canary.26/test/e2e/app-dir/parallel-routes-pruned-matchers
 *
 * The fixture also has apps Next.js rejects (not in that test): the pages
 * they leave in no complete matcher, and matchers whose slots can't render the
 * same URLs, fail `next build` (build/entries.ts) and are logged by `next dev`
 * (setup-dev-bundler.ts), which still omits those matchers. Dev serves this
 * fixture, so their URLs are tested as dev serves them.
 */
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createLogger, type Logger, type ViteDevServer } from "vite-plus";
import { buildAppFixture, fetchRsc, startFixtureServer } from "./helpers.js";
import { STRICT_ROUTE_MATCHING_DEFAULT_WARNING } from "../packages/vinext/src/routing/route-matching-errors.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-strict-route-matching");

// The errors Next.js reports for the fixture's rejected apps, in its format.
const INCOMPATIBLE_SLOTS_ERROR = `The following layouts have parallel route slots that cannot render the same URLs:
app/literal-dynamic/layout.tsx
- /literal-dynamic/[id] is missing a matching page or default.tsx in children
- /literal-dynamic/specific is missing a matching page or default.tsx in @slot

app/loose-segment-config/layout.tsx
- /loose-segment-config/[id] is missing a matching page or default.tsx in children
- /loose-segment-config/specific is missing a matching page or default.tsx in @slot

app/tie/layout.tsx
- /tie/a is missing a matching page or default.tsx in @team

Every URL matched by one slot must have a matching page or default.tsx in every sibling slot.`;
const UNMATCHED_PAGES_ERROR = `The following page files do not match any complete route:
- app/deep-default/@slot/[...slug]/page.tsx
- app/intercept-subtree/@modal/(.)photo/@catchall/[...slug]/page.tsx
- app/intercept-subtree/@modal/(.)photo/@specific/specific/page.tsx
- app/intercepted-children/@slot/[...slug]/page.tsx
- app/literal-dynamic/@slot/[id]/page.tsx
- app/literal-dynamic/specific/page.tsx
- app/loose-segment-config/@slot/[id]/page.tsx
- app/loose-segment-config/specific/page.tsx
- app/tie/(g)/a/@left/foo/page.tsx
- app/tie/(g)/a/page.tsx

Every page must be part of at least one complete route. Add matching pages or default files for the sibling parallel route slots, or remove the unreachable pages.`;

const prunedRoutes: Array<[pathname: string, layoutId: string]> = [
  ["/named-catchall/anything", "named-catchall-layout"],
  ["/split-matcher/anything", "split-matcher-layout"],
  // specific/page and @slot/[id]/page are separate matchers in Next.js, each
  // missing its other slot, though @slot/[id] could render at /specific.
  // Next.js fails the build ("Parallel route slots cannot render the same
  // URLs", and both pages in no complete route); dev logs that and omits both
  // matchers.
  ["/literal-dynamic/specific", "literal-dynamic-layout"],
  // A deeper default, or a page in an interception folder, in the children
  // branch gives the layout a children slot with nothing for these URLs. The
  // @slot catch-all is then in no complete route, which fails the build in
  // Next.js; dev logs that and omits the matcher.
  ["/deep-default/anything", "deep-default-layout"],
  ["/intercepted-children/anything", "intercepted-children-layout"],
];

/** A silent logger that records the errors and warnings it's given. */
function createRecordingLogger(): Logger & { errors: string[]; warnings: string[] } {
  const logger = createLogger("silent");
  const errors: string[] = [];
  const warnings: string[] = [];
  return {
    ...logger,
    errors,
    warnings,
    error: (message) => void errors.push(message),
    warn: (message) => void warnings.push(message),
    warnOnce: (message) => void warnings.push(message),
  };
}

describe("strict route matching", () => {
  let server: ViteDevServer;
  let baseUrl: string;
  const logger = createRecordingLogger();

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR, { customLogger: logger }));
  }, 120_000);

  afterAll(async () => {
    await server?.close();
  });

  async function render(pathname: string): Promise<{ status: number; html: string }> {
    const res = await fetch(`${baseUrl}${pathname}`);
    return { status: res.status, html: await res.text() };
  }

  it.each(prunedRoutes)(
    "omits the permanently-not-found matcher for %s",
    async (pathname, layoutId) => {
      const { status, html } = await render(pathname);
      expect(status).toBe(404);
      expect(html).toContain('id="root-not-found"');
      expect(html).not.toContain(`id="${layoutId}"`);
    },
  );

  // The RSC transport only; the browser commit of the destination 404 is in
  // tests/e2e/app-router/strict-route-matching/client-navigation.spec.ts.
  it.each(prunedRoutes)(
    "answers the RSC request for %s with the same 404",
    async (pathname, layoutId) => {
      const res = await fetchRsc(baseUrl, pathname);
      const payload = await res.text();
      expect(res.status).toBe(404);
      expect(payload).not.toContain(layoutId);
    },
  );

  it("keeps a named-only matcher when every declared slot matches", async () => {
    const { status, html } = await render("/named-catchall/foo");
    expect(status).toBe(200);
    expect(html).toContain('id="named-catchall-page"');
    expect(html).toContain('id="named-specific-page"');
  });

  it("keeps a broad matcher composed entirely from named slots", async () => {
    const { status, html } = await render("/named-only-catchalls/anything");
    expect(status).toBe(200);
    expect(html).toContain('id="named-only-left-catchall"');
    expect(html).toContain('id="named-only-right-catchall"');

    const rsc = await fetchRsc(baseUrl, "/named-only-catchalls/anything");
    const payload = await rsc.text();
    expect(rsc.status).toBe(200);
    expect(payload).toContain("left catch-all");
    expect(payload).toContain("right catch-all");
  });

  it("keeps a named catch-all when children has an explicit default", async () => {
    const { status, html } = await render("/children-default/anything");
    expect(status).toBe(200);
    expect(html).toContain('id="children-default"');
    expect(html).toContain('id="children-default-slot-catchall"');
  });

  it("keeps a catch-all matcher when every slot has catch-all coverage", async () => {
    const { status, html } = await render("/complete-catchalls/anything");
    expect(status).toBe(200);
    expect(html).toContain('id="complete-children-catchall"');
    expect(html).toContain('id="complete-slot-catchall"');
  });

  it("keeps a catch-all matcher when the sibling slot has a default", async () => {
    const { status, html } = await render("/valid/foo");
    expect(status).toBe(200);
    expect(html).toContain('id="valid-catchall-page"');
    expect(html).toContain('id="valid-slot-default"');
  });

  it("keeps a catch-all matcher when every sibling slot matches", async () => {
    const { status, html } = await render("/valid/special");
    expect(status).toBe(200);
    expect(html).toContain('id="valid-catchall-page"');
    expect(html).toContain('id="valid-slot-page"');
  });

  it("keeps a complete specific matcher", async () => {
    const { status, html } = await render("/optional-children-catchall/specific");
    expect(status).toBe(200);
    expect(html).toContain('id="optional-specific-page"');
    expect(html).toContain('id="optional-slot-page"');
  });

  it.each(["foo", "bar"])(
    "keeps /split-matcher/%s while pruning the broader matcher",
    async (segment) => {
      const { status, html } = await render(`/split-matcher/${segment}`);
      expect(status).toBe(200);
      expect(html).toContain(`id="split-${segment}-page"`);
      expect(html).toContain('id="split-slot-catchall"');
    },
  );

  it("keeps a matcher when an explicit default calls notFound", async () => {
    const { status } = await render("/default-not-found/anything");
    expect(status).toBe(404);
  });

  it("keeps a complete nested parallel route matcher", async () => {
    // Next.js also renders @outer's own @inner slot here, which vinext's
    // route graph doesn't model yet. The matcher itself must stay.
    const { status, html } = await render("/nested-parallel/specific");
    expect(status).toBe(200);
    expect(html).toContain('id="nested-specific-page"');
    expect(html).toContain('id="nested-outer-specific-page"');
  });

  // Like setup-dev-bundler.ts: each error once, then the default warning.
  it("logs the errors next build fails with", async () => {
    await expect.poll(() => logger.errors.length).toBe(2);
    expect(logger.errors).toEqual([
      `[vinext] ${INCOMPATIBLE_SLOTS_ERROR}`,
      `[vinext] ${UNMATCHED_PAGES_ERROR}`,
    ]);
    expect(logger.warnings).toContain(`[vinext] ${STRICT_ROUTE_MATCHING_DEFAULT_WARNING}`);
  });

  // Ported from Next.js normalize-catchall-routes.test.ts ("prunes every
  // incomplete matcher inside an interception subtree"). Next.js fails the
  // build, since both pages are then in no complete route; dev logs that and
  // omits the matcher.
  it("omits an interception matcher missing a slot below its marker", async () => {
    const res = await fetchRsc(baseUrl, "/intercept-subtree/photo/anything", {
      headers: { "X-Vinext-Interception-Context": "/intercept-subtree" },
    });
    const payload = await res.text();
    expect(res.status).toBe(200);
    expect(payload).toContain("intercept-subtree-photo");
    expect(payload).not.toContain("intercept-subtree-modal-catchall");
  });

  it("keeps an interception matcher with no slots below its marker", async () => {
    const res = await fetchRsc(baseUrl, "/intercept-subtree/kept/1", {
      headers: { "X-Vinext-Interception-Context": "/intercept-subtree" },
    });
    const payload = await res.text();
    expect(res.status).toBe(200);
    expect(payload).toContain("intercept-subtree-modal-kept");
  });

  it("keeps a complete matcher through a route group", async () => {
    const { status, html } = await render("/grouped/specific");
    expect(status).toBe(200);
    expect(html).toContain('id="grouped-specific-page"');
    expect(html).toContain('id="grouped-slot-page"');
  });
});

// Ported from Next.js test/e2e/app-dir/unmatched-app-pages and
// test/e2e/app-dir/incompatible-parallel-route-slots: `next build` throws both
// errors, their messages joined.
describe("strict route matching build", () => {
  it("fails with the errors for the apps Next.js rejects", async () => {
    await expect(buildAppFixture(FIXTURE_DIR)).rejects.toThrow(
      `${INCOMPATIBLE_SLOTS_ERROR}\n\n${UNMATCHED_PAGES_ERROR}`,
    );
  }, 120_000);
});

describe("loose route matching", () => {
  let server: ViteDevServer;
  let baseUrl: string;
  const logger = createRecordingLogger();

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR, {
      customLogger: logger,
      nextConfig: { deprecated: { looseRouteMatching: true } },
    }));
  }, 120_000);

  afterAll(async () => {
    await server?.close();
  });

  // The route segment config check covers the segment files of the routes
  // the app is served with, so it must scan them with the same matching.
  it("checks the segment config of a page only loose matching keeps", async () => {
    const res = await fetch(`${baseUrl}/loose-segment-config/specific`);
    const body = await res.text();
    expect(res.status).toBe(500);
    expect(body).toContain(
      JSON.stringify(
        'Invalid prefetch value "not-a-prefetch-value" on "/loose-segment-config/specific"',
      ).slice(1, -1),
    );
  });

  it("logs no route matching errors", async () => {
    const res = await fetch(`${baseUrl}/split-matcher/foo`);
    expect(res.status).toBe(200);
    // The segment config test above logs its own render error.
    expect(
      logger.errors.filter(
        (message) =>
          message.includes(INCOMPATIBLE_SLOTS_ERROR.split("\n")[0]) ||
          message.includes(UNMATCHED_PAGES_ERROR.split("\n")[0]),
      ),
    ).toEqual([]);
  });
});
