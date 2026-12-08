/**
 * OpenNext Compat: Middleware redirect, rewrite, and block behavior.
 *
 * Ported from:
 *   https://github.com/opennextjs/opennextjs-cloudflare/blob/main/examples/e2e/app-router/e2e/middleware.redirect.test.ts
 *   https://github.com/opennextjs/opennextjs-cloudflare/blob/main/examples/e2e/app-router/e2e/middleware.rewrite.test.ts
 */
import { test, expect } from "@playwright/test";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";

const BASE = "http://localhost:4174";

function getRawPath(
  path: string,
): Promise<{ body: string; headers: IncomingHttpHeaders; location?: string; status: number }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "localhost", path, port: 4174 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () =>
        resolve({
          body,
          headers: res.headers,
          location: Array.isArray(res.headers.location)
            ? res.headers.location[0]
            : res.headers.location,
          status: res.statusCode ?? 0,
        }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

test.describe("Middleware Redirect (OpenNext compat)", () => {
  // Ref: opennextjs-cloudflare middleware.redirect.test.ts — "Middleware Redirect"
  test("navigating to /middleware-redirect lands on /about", async ({ page }) => {
    await page.goto(`${BASE}/middleware-redirect`);
    await page.waitForURL(/\/about$/);

    const el = page.getByText("About", { exact: true });
    await expect(el).toBeVisible();
  });

  // Ref: opennextjs-cloudflare middleware.redirect.test.ts — cookie set on redirect
  test("redirect sets a cookie", async ({ page, context }) => {
    await page.goto(`${BASE}/middleware-redirect`);
    await page.waitForURL(/\/about$/);

    const cookies = await context.cookies();
    const mwCookie = cookies.find((c) => c.name === "middleware-redirect");
    expect(mwCookie?.value).toBe("success");
  });

  // Ref: opennextjs-cloudflare middleware.redirect.test.ts — direct load also redirects
  test("direct load of /middleware-redirect redirects", async ({ request }) => {
    const res = await request.get(`${BASE}/middleware-redirect`, {
      maxRedirects: 0,
    });
    // Should be a 307 redirect (Next.js default for temporary redirect)
    expect([301, 302, 307, 308]).toContain(res.status());
    expect(res.headers()["location"]).toMatch(/\/about$/);
  });
});

test.describe("Middleware Rewrite (OpenNext compat)", () => {
  // Ref: opennextjs-cloudflare middleware.rewrite.test.ts — "Middleware Rewrite"
  test("rewrite serves / content at /middleware-rewrite URL", async ({ page }) => {
    await page.goto(`${BASE}/middleware-rewrite`);

    // URL should stay as /middleware-rewrite (rewrite, not redirect)
    expect(page.url()).toMatch(/\/middleware-rewrite$/);

    // Content should be from / (home page)
    const el = page.getByText("Welcome to App Router", { exact: true });
    await expect(el).toBeVisible();
  });

  // Ref: opennextjs-cloudflare middleware.rewrite.test.ts — "Middleware Rewrite Status Code"
  test("rewrite with custom status code returns 403", async ({ page }) => {
    const statusPromise = new Promise<number>((resolve) => {
      page.on("response", (response) => {
        if (new URL(response.url()).pathname === "/middleware-rewrite-status") {
          resolve(response.status());
        }
      });
    });

    await page.goto(`${BASE}/middleware-rewrite-status`);

    // Content should be from / (home page) despite 403 status
    const el = page.getByText("Welcome to App Router", { exact: true });
    await expect(el).toBeVisible();

    expect(await statusPromise).toBe(403);
  });
});

test.describe("Middleware Block (OpenNext compat)", () => {
  test("blocked route returns 403", async ({ request }) => {
    const res = await request.get(`${BASE}/middleware-blocked`);
    expect(res.status()).toBe(403);

    const body = await res.text();
    expect(body).toContain("Blocked by middleware");
  });

  test("double-encoded static paths are not decoded twice", async ({ request }) => {
    const direct = await request.get("/admin");
    expect(direct.status()).toBe(403);

    const response = await request.get("/%2561dmin");
    expect(response.status()).toBe(404);
    expect(await response.text()).not.toContain("Protected admin content");

    // A single unreserved escape is canonicalized at the request boundary.
    const encodedStatic = await getRawPath("/%61bout");
    expect(encodedStatic.status).toBe(200);
    expect(encodedStatic.body).toContain("About");
  });

  test("server action rerenders preserve encoded request route identity", async ({ page }) => {
    await page.goto(`${BASE}/nextjs-compat/action-revalidate`);
    await expect(page.locator("#revalidate")).toBeVisible();
    await page.evaluate(() => history.pushState(null, "", "/%2561dmin"));

    const actionResponsePromise = page.waitForResponse(
      (response) => response.request().method() === "POST",
    );
    await page.locator("#revalidate").click();
    const actionResponse = await actionResponsePromise;

    expect(new URL(actionResponse.url()).pathname).toBe("/%2561dmin");
    expect(await actionResponse.text()).not.toContain("Protected admin content");
  });

  for (const pathname of ["/foo/..%252fadmin", "/api/health/..%252fadmin"]) {
    test(`keeps encoded delimiters non-structural for ${pathname}`, async ({ request }) => {
      const response = await request.get(pathname);
      expect(response.status()).toBe(404);
      expect(await response.text()).not.toContain("Protected admin content");
    });
  }
});

// vinext renders the interception source's tree, so it authorizes that source
// like a direct request. `/admin` owns `@modal/(...)photos/[id]` and only its
// exact path is guarded. A source below it with no route of its own must not
// fall back to rendering the guarded owner page, which Next.js never renders
// for an intercepted request.
test.describe("Middleware-guarded interception slot owner", () => {
  const interceptionHeaders = (source: string) => ({
    Accept: "text/x-component",
    RSC: "1",
    "X-Vinext-Interception-Context": source,
  });

  test("does not render the guarded owner for a nonexistent descendant source", async ({
    request,
  }) => {
    const direct = await request.get(`${BASE}/admin`, { headers: { RSC: "1" } });
    expect(direct.status()).toBe(403);
    expect(await direct.text()).not.toContain("Protected admin content");

    const missing = await request.get(`${BASE}/admin/missing`);
    expect(missing.status()).toBe(404);

    const owner = await request.get(`${BASE}/photos/1`, {
      headers: interceptionHeaders("/admin"),
    });
    expect(owner.status()).toBe(403);
    expect(await owner.text()).not.toContain("Protected admin content");

    for (const source of ["/admin/missing", "/admin/missing/deeper"]) {
      const response = await request.get(`${BASE}/photos/1`, {
        headers: interceptionHeaders(source),
      });
      const body = await response.text();
      expect({
        source,
        status: response.status(),
        rendersPhoto:
          body.includes(`"data-testid":"photo-page"`) ||
          body.includes(`"data-testid":"admin-photo-modal"`),
        exposesOwner: body.includes("Protected admin content"),
      }).toEqual({
        source,
        status: 200,
        rendersPhoto: true,
        exposesOwner: false,
      });
    }
  });

  // Next.js never rejects a request over its `Next-Url`, so a context that
  // names no canonical source is treated as absent and the target renders on
  // its own.
  test("renders the target directly for an unusable interception context", async ({ request }) => {
    for (const source of ["/admin?x=1", "/admin#x", "//admin", "/admin/%zz", "/admin/.."]) {
      const response = await request.get(`${BASE}/photos/1`, {
        headers: interceptionHeaders(source),
      });
      const body = await response.text();
      expect({
        source,
        status: response.status(),
        cacheControl: response.headers()["cache-control"],
        rendersPhotoPage: body.includes(`"data-testid":"photo-page"`),
        rendersAdminModal: body.includes(`"data-testid":"admin-photo-modal"`),
        rendersAdminLayout: body.includes(`"data-testid":"admin-layout"`),
        exposesOwner: body.includes("Protected admin content"),
      }).toEqual({
        source,
        status: 200,
        cacheControl: expect.stringContaining("no-store"),
        rendersPhotoPage: true,
        rendersAdminModal: false,
        rendersAdminLayout: false,
        exposesOwner: false,
      });
    }

    const feed = await request.get(`${BASE}/photos/1`, {
      headers: interceptionHeaders("/feed?x=1"),
    });
    const feedBody = await feed.text();
    expect(feed.status()).toBe(200);
    expect(feedBody).toContain(`"data-testid":"photo-page"`);
    expect(feedBody).not.toContain(`"data-testid":"photo-modal"`);
    expect(feedBody).not.toContain(`"data-testid":"feed-layout"`);
  });
});

test.describe("encoded App route parity", () => {
  test("canonicalizes unreserved escapes for slash and config-header identity in dev", async () => {
    const literal = await getRawPath("/about");
    expect(literal.status).toBe(200);
    expect(literal.headers["x-page-header"]).toBe("about-page");

    const alias = await getRawPath("/%61bout");
    expect(alias.status).toBe(200);
    expect(alias.headers["x-mw-pathname"]).toBe("/about");
    expect(alias.headers["x-page-header"]).toBe("about-page");
    expect(alias.body).toContain("About");

    const slash = await getRawPath("/%61bout/");
    expect(slash.status).toBe(308);
    expect(slash.location).toBe("/about");
  });

  test("canonicalizes WHATWG dot segments before App dev routing and config", async () => {
    const page = await getRawPath("/%2e/about");
    expect(page.status).toBe(200);
    expect(page.headers["x-mw-pathname"]).toBe("/about");
    expect(page.headers["x-page-header"]).toBe("about-page");
    expect(page.body).toContain("About");

    const redirect = await getRawPath("/x/%2e%2e/old-about");
    expect(redirect.status).toBe(308);
    expect(redirect.location).toBe("/about");

    const rewrite = await getRawPath("/x/%2e%2e/rewrite-about");
    expect(rewrite.status).toBe(200);
    expect(rewrite.body).toContain("About");

    for (const escapedDelimiter of ["%2f", "%5c", "%252f"]) {
      expect((await getRawPath(`/x/${escapedDelimiter}/about`)).status).toBe(404);
    }
  });

  test("keeps lazy Route Handler params stable across first and later requests", async ({
    request,
  }) => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await request.get(`${BASE}/encoded-parity/handler/a%2561/b%2Fc`);
      expect(response.status()).toBe(200);
      expect(await response.json()).toEqual({ path: ["a%61", "b/c"] });
    }

    const optional = await request.get(`${BASE}/encoded-parity/handler`);
    expect(await optional.json()).toEqual({ path: null });
  });

  test("keeps direct, config-rewritten, and middleware-rewritten App Page params canonical", async ({
    request,
  }) => {
    for (const pathname of [
      "/encoded-parity/page/a%2561/b%2Fc",
      "/encoded-parity/rewrite/a%2561/b%2Fc",
      "/encoded-parity/middleware/a%2561/b%2Fc",
    ]) {
      const response = await request.get(`${BASE}${pathname}`);
      expect(response.status()).toBe(200);
      expect(await response.text()).toContain('["a%2561","b%2Fc"]');
    }
  });

  // A rewrite destination is routed exactly like a direct request to it. The
  // request's unreserved escapes are canonicalized before middleware builds
  // the destination, so an encoded static segment names the literal one.
  test("routes middleware rewrite destinations on canonicalized static segments", async () => {
    const literal = await getRawPath("/encoded-parity/rewrite-any/member/bob/settings");
    expect(literal.status).toBe(200);
    expect(literal.body).toContain("settings for bob");
    expect(literal.body).not.toContain("tab settings");

    const encoded = await getRawPath("/encoded-parity/rewrite-any/member/bob/%73ettings");
    expect(encoded.status).toBe(200);
    expect(encoded.body).toContain("settings for bob");
    expect(encoded.body).not.toContain("tab settings");

    const forceDynamic = await getRawPath("/encoded-parity/rewrite-any/sibling/%6Cive");
    expect(forceDynamic.status).toBe(200);
    expect(forceDynamic.body).toContain("forced dynamic page");
    expect(forceDynamic.body).not.toContain("dynamic sibling live");

    const encodedPrefix = await getRawPath("/encoded-parity/rewrite-any/%6Dember/bob/settings");
    expect(encodedPrefix.status).toBe(200);
    expect(encodedPrefix.body).toContain("settings for bob");
  });

  test("dynamicParams=false only accepts the encoded literal static value", async () => {
    const allowed = await getRawPath("/encoded-parity/static/a%252Fb");
    expect(allowed.status).toBe(200);
    expect(allowed.body).toContain("a%252Fb");

    const alias = await getRawPath("/encoded-parity/static/a%2Fb");
    expect(alias.status).toBe(404);
  });

  // Middleware sees `/%61dmin` as `/admin`, so its pathname guard blocks it.
  test("runs the middleware pathname guard for an unreserved alias", async () => {
    const response = await getRawPath("/%61dmin");
    expect(response.status).toBe(403);
    expect(response.body).not.toContain("Protected admin content");
  });

  test("matches config sources through percent-encoded unreserved aliases", async () => {
    const literalRewrite = await getRawPath("/rewrite-about");
    expect(literalRewrite.status).toBe(200);
    expect(literalRewrite.body).toContain("About");

    const encodedRewrite = await getRawPath("/%72ewrite-about");
    expect(encodedRewrite.status).toBe(200);
    expect(encodedRewrite.body).toContain("About");

    const literalRedirect = await getRawPath("/old-about");
    expect(literalRedirect.status).toBe(308);
    expect(literalRedirect.location).toBe("/about");

    const encodedRedirect = await getRawPath("/%6Fld-about");
    expect(encodedRedirect.status).toBe(308);
    expect(encodedRedirect.location).toBe("/about");
  });

  test("preserves every encoding layer in repeated config redirect captures", async () => {
    const response = await getRawPath("/repeat-redirect/a%252Fb");

    expect(response.status).toBe(307);
    expect(response.location).toBe("/blog/a%252Fb/a%252Fb");
  });
});

test.describe("Middleware execution count", () => {
  test.beforeEach(async ({ request }) => {
    // Reset the invocation counter before each test.
    const res = await request.delete(`${BASE}/api/instrumentation-test`);
    expect(res.status()).toBe(200);
  });

  // Regression test: in a hybrid app+pages fixture the connect handler
  // forwards middleware results to the RSC entry via x-vinext-mw-ctx so that
  // middleware only executes once per request. Without this, middleware runs
  // twice — once in the SSR env (connect handler) and again in the RSC env.
  test("middleware runs exactly once per App Router request in hybrid app+pages fixture", async ({
    request,
  }) => {
    // /about is an App Router route that is in the middleware matcher.
    const res = await request.get(`${BASE}/about`);
    expect(res.status()).toBe(200);
    expect(res.headers()["x-mw-ran"]).toBe("true");

    const stateRes = await request.get(`${BASE}/api/instrumentation-test`);
    const data = await stateRes.json();

    expect(data.middlewareInvocationCount).toBe(1);
    expect(data.middlewareInvokedPaths).toEqual(["/about"]);
  });
});
