/**
 * Next.js rejects a `revalidate` value that isn't `false` or a number greater
 * than -1 on `fetch(url, { next: { revalidate } })` and on
 * `unstable_cache(fn, keys, { revalidate })`, with
 *
 *   Invalid revalidate value "<value>" on "<route>", must be a non-negative number or false
 *
 * The render fails, so `next dev` errors the request and `next build` fails.
 *
 * Ported from Next.js: test/e2e/app-dir/app-invalid-revalidate/app-invalid-revalidate.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app-invalid-revalidate/app-invalid-revalidate.test.ts
 * Next.js source: validateRevalidate in packages/next/src/server/lib/patch-fetch.ts
 */
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { fetchRsc, startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/app-invalid-revalidate");
const NOT_FOUND_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/app-invalid-revalidate-not-found",
);

function captureErrors(): string[] {
  const errors: string[] = [];
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    errors.push(args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(" "));
  });
  return errors;
}

describe("invalid revalidate values", () => {
  let server: Awaited<ReturnType<typeof startFixtureServer>>["server"];
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function request(pathname: string, init?: RequestInit) {
    const errors = captureErrors();
    const response = await fetch(`${baseUrl}${pathname}`, init);
    const body = await response.text();
    return { status: response.status, body, errors: errors.join("\n") };
  }

  it("rejects an invalid fetch revalidate value on the route", async () => {
    const { status, errors } = await request("/");
    expect(status).toBe(500);
    expect(errors).toContain(
      'Invalid revalidate value "1" on "/", must be a non-negative number or false',
    );
  });

  it("rejects an invalid unstable_cache revalidate value", async () => {
    const { status, errors } = await request("/unstable-cache");
    expect(status).toBe(500);
    expect(errors).toContain(
      'Invalid revalidate value "1" on "unstable_cache async () => Date.now()", must be a non-negative number or false',
    );
  });

  it("names a dynamic route by its pattern", async () => {
    const { status, errors } = await request("/blog/hello");
    expect(status).toBe(500);
    expect(errors).toContain(
      'Invalid revalidate value "1" on "/blog/[slug]", must be a non-negative number or false',
    );
  });

  it("rejects an invalid fetch revalidate value in a route handler", async () => {
    const { status, errors } = await request("/api/fetch");
    expect(status).toBe(500);
    expect(errors).toContain(
      'Invalid revalidate value "1" on "/api/fetch", must be a non-negative number or false',
    );
  });

  it("names a generated sitemap by the route Next.js gives its ids", async () => {
    const { status, body } = await request("/sitemap/0.xml");
    expect(status).toBe(500);
    // The dev server shows a metadata route's error in its error page, with the
    // message JSON-escaped.
    expect(body).toContain(
      String.raw`Invalid revalidate value \"1\" on \"/sitemap/[__metadata_id__]\", must be a non-negative number or false`,
    );
  });

  it("names a route miss's not-found page /_not-found", async () => {
    const { status, body, errors } = await request("/missing");
    expect(status).toBe(500);
    expect(`${errors}\n${body}`).toMatch(
      /Invalid revalidate value \\?"1\\?" on \\?"\/_not-found\\?", must be a non-negative number or false/,
    );
  });

  // Next.js renders an interception as its own page, whose work store route is
  // normalizeAppPath of its directory: groups and slots dropped, marker kept.
  it.each([
    ["/feed", "3", "/feed/(..)photos/[id]"],
    ["/gallery", "4", "/gallery/(..)photos/[id]"],
  ])("names an interception from %s by its own page", async (context, value, route) => {
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(" "));
    });
    const response = await fetchRsc(baseUrl, "/photos/1", {
      headers: { "X-Vinext-Interception-Context": context },
    });
    const body = await response.text();
    expect(`${errors.join("\n")}\n${body}`).toContain(
      `Invalid revalidate value "${value}" on "${route}", must be a non-negative number or false`,
    );
  });

  async function formActionId() {
    const html = await (await fetch(`${baseUrl}/action`)).text();
    const actionId = html.match(/name="\$ACTION_ID_([^"]+)"/)?.[1];
    expect(actionId).toBeTruthy();
    return actionId!;
  }

  // The action's fetch passes "2", so its error isn't the not-found page's.
  const ACTION_ERROR_ON_NOT_FOUND =
    /Invalid revalidate value \\?"2\\?" on \\?"\/_not-found\\?", must be a non-negative number or false/;

  it("names /_not-found for a progressive Server Action posted to a route miss", async () => {
    const form = new FormData();
    form.append(`$ACTION_ID_${await formActionId()}`, "");
    const { status, body, errors } = await request("/missing", {
      method: "POST",
      headers: { Origin: baseUrl },
      body: form,
    });
    expect(status).toBe(500);
    expect(`${errors}\n${body}`).toMatch(ACTION_ERROR_ON_NOT_FOUND);
  });

  it("names /_not-found for a fetch Server Action posted to a route miss", async () => {
    const { status, body, errors } = await request("/missing", {
      method: "POST",
      headers: {
        Origin: baseUrl,
        "Content-Type": "text/plain;charset=UTF-8",
        "Next-Action": await formActionId(),
      },
      body: "[]",
    });
    expect(status).toBe(500);
    expect(`${errors}\n${body}`).toMatch(ACTION_ERROR_ON_NOT_FOUND);
  });

  it("names the interception for a fetch Server Action run from it", async () => {
    // Next.js runs the action in the interception page's work store, so the
    // action's own fetch (revalidate "2") names it, not the matched route.
    const actionId = await formActionId();
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(" "));
    });
    // The browser sends an action from an intercepted page as an RSC request
    // that carries the interception context.
    const response = await fetchRsc(baseUrl, "/photos/1", {
      method: "POST",
      headers: {
        Origin: baseUrl,
        "Content-Type": "text/plain;charset=UTF-8",
        "Next-Action": actionId,
        "X-Vinext-Interception-Context": "/feed",
      },
      body: "[]",
    });
    const body = await response.text();
    expect(`${errors.join("\n")}\n${body}`).toContain(
      'Invalid revalidate value "2" on "/feed/(..)photos/[id]", must be a non-negative number or false',
    );
  });

  it("names a metadata route while its dynamicParams check runs generateStaticParams", async () => {
    const { status, body, errors } = await request("/products/2/opengraph-image");
    expect(status).toBe(500);
    expect(`${errors}\n${body}`).toMatch(
      /Invalid revalidate value \\?"1\\?" on \\?"\/products\/\[id\]\/opengraph-image\\?"/,
    );
  });

  it("accepts the value on a no-store fetch, which Next.js validates as 0", async () => {
    const { status, body } = await request("/no-store");
    expect(status).toBe(200);
    expect(body).toContain("no-store-value");
  });

  it("doesn't validate a Pages Router fetch, which runs without a work store", async () => {
    const { status, body } = await request("/pages-fetch");
    expect(status).toBe(200);
    expect(body).toContain("pages-value");
  });

  it("applies a metadata route's fetchCache to its render", async () => {
    const { status, body, errors } = await request("/no-store/icon");
    expect(errors).not.toContain("Invalid revalidate value");
    expect(status).toBe(200);
    expect(body).toBe("no-store-icon");
  });

  it("applies a metadata route's fetchCache to its generateStaticParams", async () => {
    const { status, body, errors } = await request("/no-store/1/opengraph-image");
    expect(errors).not.toContain("Invalid revalidate value");
    expect(status).toBe(200);
    expect(body).toBe("no-store-image");
  });

  it("applies a generated sitemap's force-dynamic default to its fetches", async () => {
    const { status, body, errors } = await request("/no-store/sitemap/0.xml");
    expect(errors).not.toContain("Invalid revalidate value");
    expect(status).toBe(200);
    expect(body).toContain("https://example.com/no-store-sitemap");
  });
});

describe("invalid revalidate values on a route miss below a force-no-store root layout", () => {
  let server: Awaited<ReturnType<typeof startFixtureServer>>["server"];
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(NOT_FOUND_FIXTURE_DIR));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("applies the root layout's fetchCache to the /_not-found page", async () => {
    const errors = captureErrors();
    const response = await fetch(`${baseUrl}/missing`);
    const body = await response.text();
    expect(errors.join("\n")).not.toContain("Invalid revalidate value");
    expect(response.status).toBe(404);
    expect(body).toContain("not-found-value");
  });
});
