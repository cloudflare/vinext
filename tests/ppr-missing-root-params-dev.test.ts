/**
 * Ported from Next.js: test/e2e/app-dir/ppr-missing-root-params/ppr-missing-root-params.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/ppr-missing-root-params/ppr-missing-root-params.test.ts
 *
 * The dev branch of the Next.js test: with cacheComponents, `next dev`
 * collects a dynamic page's static paths when it's requested
 * (server/dev/static-paths-worker.ts), and the request fails with the build's
 * root param error. tests/ppr-missing-root-params.test.ts covers the build.
 */
import path from "node:path";
import { expect, it } from "vite-plus/test";
import { startFixtureServer } from "./helpers.js";

const fixture = (name: string) => path.resolve(import.meta.dirname, "fixtures", name);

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
  // The `@panel` slot's generator, chained with the main tree's, gives `id`
  // but no `lang`.
  {
    name: "slot-generator",
    pathname: "/en/1",
    message:
      "A required root parameter (lang) was not provided in generateStaticParams for /[lang]/[id], please provide at least one value.",
  },
])(
  "ppr-missing-root-params ($name) should fail the request in dev",
  async ({ name, pathname, message }) => {
    const { server, baseUrl } = await startFixtureServer(
      fixture(`app-ppr-missing-root-params-${name}`),
    );
    try {
      const res = await fetch(`${baseUrl}${pathname}`);
      const body = await res.text();
      expect(res.status, body.slice(0, 2000)).toBe(500);
      expect(body).toContain(message);
    } finally {
      await server.close();
    }
  },
  60_000,
);

// The `@slot` slot's generator gives `lang` its value.
it("renders a page whose root param values come from a parallel slot in dev", async () => {
  const { server, baseUrl } = await startFixtureServer(
    fixture("app-ppr-root-params-parallel-slot"),
  );
  try {
    const res = await fetch(`${baseUrl}/en`);
    const body = await res.text();
    expect(res.status, body.slice(0, 2000)).toBe(200);
    expect(body).toContain("hello world");
  } finally {
    await server.close();
  }
}, 60_000);

// Next.js runs generateStaticParams in a build-time generator store, where
// request APIs throw: the root layout's generator can't take `lang` from the
// request's cookie.
it("runs the generators without the request in dev", async () => {
  const { server, baseUrl } = await startFixtureServer(fixture("app-ppr-root-params-request-api"));
  try {
    const res = await fetch(`${baseUrl}/en`, { headers: { cookie: "lang=en" } });
    const body = await res.text();
    expect(res.status, body.slice(0, 2000)).toBe(500);
    expect(body).toContain("inside `generateStaticParams`");
  } finally {
    await server.close();
  }
}, 60_000);

// Without cacheComponents, Next.js doesn't check root params.
it("renders the page without cacheComponents in dev", async () => {
  const { server, baseUrl } = await startFixtureServer(
    fixture("app-ppr-missing-root-params-single"),
    { nextConfig: {} },
  );
  try {
    const res = await fetch(`${baseUrl}/en`);
    expect(res.status).toBe(200);
  } finally {
    await server.close();
  }
}, 60_000);
