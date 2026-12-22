/**
 * Ported from Next.js: test/e2e/app-dir/ppr-missing-root-params/ppr-missing-root-params.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/ppr-missing-root-params/ppr-missing-root-params.test.ts
 *
 * The dev branch of the upstream test: Next.js dev builds a dynamic page's
 * static paths on each request (server/dev/static-paths-worker.ts), so under
 * Cache Components a page whose generateStaticParams give no root param a
 * value fails with the build's error (build/static-paths/app.ts
 * validateParams), which the dev server logs.
 */
import path from "node:path";
import { expect, it } from "vite-plus/test";
import { createIsolatedFixture, removeIsolatedFixtureSync, startFixtureServer } from "./helpers.js";

const FIXTURES = path.resolve(import.meta.dirname, "fixtures");

// The dev server answers the failed request with Vite's error page, which
// carries the error, and logs it through Vite's logger (silenced here). The
// upstream test reads it from `next dev`'s CLI output.
async function request(
  fixture: string,
  pathname: string,
  root = path.join(FIXTURES, fixture),
): Promise<{ status: number; body: string }> {
  const { server, baseUrl } = await startFixtureServer(root);
  try {
    const response = await fetch(`${baseUrl}${pathname}`);
    return { status: response.status, body: await response.text() };
  } finally {
    await server.close();
  }
}

it.each([
  {
    name: "single",
    pathname: "/en",
    message:
      "A required root parameter (lang) was not provided in generateStaticParams for /[lang], please provide at least one value.",
  },
  {
    name: "multiple",
    pathname: "/en/us",
    message:
      "Required root params (lang, region) were not provided in generateStaticParams for /[lang]/[region], please provide at least one value for each.",
  },
  {
    name: "nested",
    pathname: "/en/blog/hello",
    message:
      "A required root parameter (lang) was not provided in generateStaticParams for /[lang]/blog/[slug], please provide at least one value.",
  },
])(
  "ppr-missing-root-params ($name) should result in a build error in dev",
  async ({ name, pathname, message }) => {
    const result = await request(`app-ppr-missing-root-params-${name}`, pathname);
    expect(result.status).toBe(500);
    expect(result.body).toContain(message);
  },
  60_000,
);

// The root layout gives `locale` a value, which every page under it inherits.
it("renders a cacheComponents page that provides its root params in dev", async () => {
  const result = await request("app-ppr-fallback-shell", "/en/blog/hello");
  expect(result.status, result.body.slice(0, 2000)).toBe(200);
  expect(result.body).not.toContain("root param");
}, 60_000);

// As in a build, a route whose parallel slot has generateStaticParams isn't
// checked: Next.js composes the slot's `lang` values into the same chain.
it("renders a cacheComponents page whose root param values come from a parallel slot in dev", async () => {
  const result = await request("app-ppr-root-params-parallel-slot", "/en");
  expect(result.status, result.body.slice(0, 2000)).toBe(200);
  expect(result.body).not.toContain("root param");
}, 60_000);

// Next.js checks root params only for a route with partial prerendering, so
// the same app, copied without its next.config.js, renders.
it("renders the same page without cacheComponents in dev", async () => {
  const fixture = "app-ppr-missing-root-params-single";
  const root = await createIsolatedFixture(
    path.join(FIXTURES, fixture),
    `vinext-${fixture}-dev-`,
    (src) => path.basename(src) !== "next.config.js",
  );
  try {
    const result = await request(fixture, "/en", root);
    expect(result.status, result.body.slice(0, 2000)).toBe(200);
    expect(result.body).not.toContain("root param");
  } finally {
    removeIsolatedFixtureSync(root);
  }
}, 60_000);
