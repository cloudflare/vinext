/**
 * Ported from the dev variants ("should show a build error") of Next.js:
 * - test/e2e/app-dir/scss/invalid-global/invalid-global.test.ts
 *   https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/scss/invalid-global/invalid-global.test.ts
 * - test/e2e/app-dir/scss/invalid-global-with-app/invalid-global-with-app.test.ts
 *   https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/scss/invalid-global-with-app/invalid-global-with-app.test.ts
 * - test/e2e/app-dir/scss/valid-and-invalid-global/valid-and-invalid-global.test.ts
 *   https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/scss/valid-and-invalid-global/valid-and-invalid-global.test.ts
 *
 * In a Pages Router project with no app/ directory, `next dev` reports the
 * css-global error for a page whose client graph imports first-party global
 * CSS from a module other than pages/_app (Turbopack:
 * validate_pages_css_imports_individual in crates/next-api/src/module_graph.rs,
 * over the page's chunk group). Upstream asserts the redbox; vinext dev fails
 * the page's render with the same error, which its error overlay shows.
 */
import path from "node:path";
import type { ViteDevServer } from "vite";
import { describe, expect, it } from "vite-plus/test";
import { createIsolatedFixture, removeIsolatedFixture, startFixtureServer } from "./helpers.js";

const CSS_GLOBAL_TEXT = "Global CSS cannot be imported from files other than your Custom <App>.";

function fixturePath(fixtureName: string): string {
  return path.resolve(import.meta.dirname, "fixtures", fixtureName);
}

/** The error the dev server serialized into the page's `__NEXT_DATA__`. */
function renderedErrorMessage(html: string): string {
  const match = /<script id="__NEXT_DATA__" type="application\/json"[^>]*>([^<]*)<\/script>/.exec(
    html,
  );
  if (!match) return "";
  const nextData = JSON.parse(match[1]) as { err?: { message?: string } };
  return nextData.err?.message ?? "";
}

async function withDevServer<T>(
  root: string,
  run: (server: ViteDevServer, baseUrl: string) => Promise<T>,
): Promise<T> {
  const { server, baseUrl } = await startFixtureServer(root);
  try {
    return await run(server, baseUrl);
  } finally {
    await server.close();
  }
}

async function withIsolatedDevServer<T>(
  fixtureName: string,
  run: (server: ViteDevServer, baseUrl: string) => Promise<T>,
): Promise<T> {
  const root = await createIsolatedFixture(fixturePath(fixtureName), `vinext-${fixtureName}-dev-`);
  try {
    return await withDevServer(root, run);
  } finally {
    await removeIsolatedFixture(root);
  }
}

async function fetchPage(baseUrl: string): Promise<{ status: number; html: string }> {
  const response = await fetch(`${baseUrl}/`);
  return { status: response.status, html: await response.text() };
}

describe.each([
  ["Invalid Global CSS", "pages-invalid-global-css"],
  ["Invalid Global CSS with Custom App", "pages-invalid-global-css-with-app"],
  ["Valid and Invalid Global CSS with Custom App", "pages-valid-and-invalid-global-css"],
])("%s (vinext dev)", (_name, fixtureName) => {
  it("should show a build error", async () => {
    await withIsolatedDevServer(fixtureName, async (_server, baseUrl) => {
      const { status, html } = await fetchPage(baseUrl);
      const message = renderedErrorMessage(html);

      expect(status).toBe(500);
      expect(message).toContain(CSS_GLOBAL_TEXT);
      expect(message).toContain("Location: pages/index.js");
      expect(message).toContain("Import path: ../styles/global.scss");
    });
  }, 60_000);
});

// Turbopack checks every edge of the page's client graph, not only the page's
// own imports.
describe("Invalid Global CSS imported from a module a page imports (vinext dev)", () => {
  it("should show a build error", async () => {
    await withIsolatedDevServer("pages-invalid-global-css-nested", async (_server, baseUrl) => {
      const { status, html } = await fetchPage(baseUrl);
      const message = renderedErrorMessage(html);

      expect(status).toBe(500);
      expect(message).toContain(CSS_GLOBAL_TEXT);
      expect(message).toContain("Location: components/theme.js");
      expect(message).toContain("Import path: ../styles/global.css");
    });
  }, 60_000);
});

describe("Pages Router global CSS imports that Next.js accepts (vinext dev)", () => {
  it("serves global CSS from pages/_app, from node_modules, from a path containing node_modules, @imported by a CSS Module, ?inline and ?transform-only", async () => {
    // Served in place: the fixture's own node_modules holds the stylesheet
    // package.
    await withDevServer(fixturePath("pages-valid-global-css"), async (_server, baseUrl) => {
      const { status, html } = await fetchPage(baseUrl);

      expect(renderedErrorMessage(html)).toBe("");
      expect(status).toBe(200);
      expect(html).toContain("This text should be red.");
    });
  }, 60_000);

  // Vite records the asset of a `new URL(…, import.meta.url)` reference as an
  // imported module of the page, but it adds no stylesheet.
  it("serves a page that references global CSS with new URL(…, import.meta.url)", async () => {
    await withIsolatedDevServer("pages-global-css-new-url", async (_server, baseUrl) => {
      const { status, html } = await fetchPage(baseUrl);

      expect(renderedErrorMessage(html)).toBe("");
      expect(status).toBe(200);
    });
  }, 60_000);

  // Turbopack only validates Pages CSS imports when the project has no App
  // Router (crates/next-api/src/pages.rs).
  it("serves a page that imports global CSS when the project has an app/ directory", async () => {
    await withIsolatedDevServer("pages-global-css-hybrid", async (_server, baseUrl) => {
      const { status, html } = await fetchPage(baseUrl);

      expect(renderedErrorMessage(html)).toBe("");
      expect(status).toBe(200);
    });
  }, 60_000);
});
