// Ported from Next.js:
// test/e2e/app-dir/segment-cache-dynamic-params/segment-cache-dynamic-params.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/segment-cache-dynamic-params/segment-cache-dynamic-params.test.ts
//
// The closed-parameter prefetch hint tests are not ported: vinext's route tree
// does not carry Next.js' PrefetchHint.IsClosedParam bits.

import { expect, test } from "@playwright/test";
import { waitForAppRouterHydration } from "../../helpers";

const ROOT = "/nextjs-compat/segment-cache-dynamic-params";
const ROOT_NOT_FOUND = "404 - Page Not Found";
const NEVER_CACHE_CONTROL = "private, no-cache, no-store, max-age=0, must-revalidate";

const treePrefetchHeaders = {
  RSC: "1",
  "Next-Router-Prefetch": "1",
  "Next-Router-Segment-Prefetch": "/_tree",
};

test.describe("Next.js compat: segment cache closed params (dynamicParams = false)", () => {
  test("rejects unlisted params at the routing level", async ({ request }, testInfo) => {
    // As for an unmatched route, the routing-level 404 is never cached. In
    // development, Next.js renders it through base-server.ts `pipe()`, which
    // sends `no-store` over that policy.
    const rejectedCacheControl =
      testInfo.project.name === "app-router" ? "no-store" : NEVER_CACHE_CONTROL;
    const allowedResponse = await request.get(`${ROOT}/products/allowed`);
    expect(allowedResponse.status()).toBe(200);
    const allowed = await allowedResponse.text();
    expect(allowed).toContain('id="product-page"');
    expect(allowed).toContain("product-record-allowed");

    // The product page always returns successful UI; it never calls notFound().
    // An unlisted slug must be rejected by routing, without rendering the
    // products layout, its nested not-found boundary, or the [slug] layout and
    // its generateMetadata with the rejected param.
    const rejectedResponse = await request.get(`${ROOT}/products/rejected`);
    expect(rejectedResponse.status()).toBe(404);
    expect(rejectedResponse.headers()["cache-control"]).toBe(rejectedCacheControl);
    const rejected = await rejectedResponse.text();
    expect(rejected).toContain(ROOT_NOT_FOUND);
    for (const marker of [
      'id="products-layout"',
      'id="product-layout"',
      'id="product-page"',
      'id="nested-not-found"',
      "Product catalog",
      "product-record-",
    ]) {
      expect(rejected).not.toContain(marker);
    }

    const rejectedRsc = await request.get(`${ROOT}/products/rejected`, { headers: { RSC: "1" } });
    expect(rejectedRsc.status()).toBe(404);
    expect(rejectedRsc.headers()["cache-control"]).toBe(rejectedCacheControl);
    const rejectedPayload = await rejectedRsc.text();
    expect(rejectedPayload).toContain(ROOT_NOT_FOUND);
    for (const marker of [
      "products-layout",
      "product-layout",
      "nested-not-found",
      "product-record-",
    ]) {
      expect(rejectedPayload).not.toContain(marker);
    }

    // Client route discovery is rejected too, rather than returning a
    // successful generic /products/[slug] tree for an invalid parameter.
    const allowedTree = await request.get(`${ROOT}/products/allowed`, {
      headers: treePrefetchHeaders,
    });
    expect(allowedTree.status()).toBe(200);
    const rejectedTree = await request.get(`${ROOT}/products/rejected`, {
      headers: treePrefetchHeaders,
    });
    expect(rejectedTree.status()).toBe(404);
    expect(rejectedTree.headers()["cache-control"]).toBe(rejectedCacheControl);
    expect(await rejectedTree.text()).not.toContain("product-record-");
  });

  test("lets a fallback rewrite claim a rejected param, as Next.js does", async ({ request }) => {
    const listed = await request.get("/nextjs-compat/dynamic-params-fallback/listed");
    expect(listed.status()).toBe(200);
    expect(await listed.text()).toContain("listed page listed");

    // Next.js rejects the param while routing and resumes with the fallback
    // rewrites, rather than sending the not-found.
    const rejected = await request.get("/nextjs-compat/dynamic-params-fallback/unlisted");
    expect(rejected.status()).toBe(200);
    const body = await rejected.text();
    expect(body).toContain('id="dynamic-params-fallback-target"');
    expect(body).toContain("fallback target unlisted");
  });

  test("renders a page's unlisted param in draft mode, as Next.js does", async ({ request }) => {
    const enable = await request.get("/nextjs-compat/api/draft-enable");
    expect(enable.status()).toBe(200);
    try {
      // Draft mode skips the check, so neither the fallback rewrite nor the
      // not-found replaces the page.
      const draft = await request.get("/nextjs-compat/dynamic-params-fallback/unlisted");
      expect(draft.status()).toBe(200);
      expect(await draft.text()).toContain("listed page unlisted");

      const draftTree = await request.get(`${ROOT}/products/rejected`, {
        headers: treePrefetchHeaders,
      });
      expect(draftTree.status()).toBe(200);
    } finally {
      await request.get("/nextjs-compat/api/draft-disable");
    }
  });

  test("lets a fallback rewrite claim a route handler's rejected param", async ({ request }) => {
    const listed = await request.get("/nextjs-compat/dynamic-params-fallback/listed/data");
    expect(listed.status()).toBe(200);
    expect(await listed.text()).toBe("listed data listed");

    const rejected = await request.get("/nextjs-compat/dynamic-params-fallback/unlisted/data");
    expect(rejected.status()).toBe(200);
    const body = await rejected.text();
    expect(body).toContain('id="dynamic-params-fallback-target"');
    expect(body).toContain("fallback target unlisted");
  });

  test("keeps a route handler's unlisted param in draft mode", async ({ request }) => {
    const enable = await request.get("/nextjs-compat/api/draft-enable");
    expect(enable.status()).toBe(200);
    try {
      // Draft mode skips the check, so the route handler answers.
      const draft = await request.get("/nextjs-compat/dynamic-params-fallback/unlisted/data");
      expect(draft.status()).toBe(200);
      expect(await draft.text()).toBe("listed data unlisted");
    } finally {
      await request.get("/nextjs-compat/api/draft-disable");
    }
  });

  test("does not reuse a prefetched 404 for an allowed parameter value", async ({
    page,
  }, testInfo) => {
    // As in Next.js, Link prefetching only runs in production.
    test.skip(testInfo.project.name === "app-router", "prefetching is production-only");
    const allowedPath = `${ROOT}/products/allowed`;
    const rejectedStatuses: number[] = [];
    const allowedPrefetchStatuses: number[] = [];
    // Every request for the allowed path once its prefetch settled, documents included.
    let countAllowedRequests = false;
    let allowedRequestsAfterPrefetch = 0;
    page.on("request", (request) => {
      if (countAllowedRequests && new URL(request.url()).pathname === allowedPath) {
        allowedRequestsAfterPrefetch++;
      }
    });
    page.on("response", (response) => {
      const headers = response.request().headers();
      if (headers.rsc !== "1") return;
      const { pathname } = new URL(response.url());
      if (pathname === `${ROOT}/products/rejected`) rejectedStatuses.push(response.status());
      if (pathname === allowedPath && headers["next-router-prefetch"] === "1") {
        allowedPrefetchStatuses.push(response.status());
      }
    });

    await page.goto(ROOT);
    await waitForAppRouterHydration(page);
    await page.locator(`input[data-link-accordion="${ROOT}/products/rejected"]`).click();
    await expect.poll(() => rejectedStatuses).toContain(404);

    await page.locator(`input[data-link-accordion="${allowedPath}"]`).click();
    await expect.poll(() => allowedPrefetchStatuses).toContain(200);
    await page.waitForLoadState("networkidle");
    countAllowedRequests = true;
    await page.evaluate(() => Reflect.set(window, "__prefetchDocument", true));
    await page.locator(`a[href="${allowedPath}"]`).click();

    await expect(page.locator("#product-page")).toHaveText("Allowed product page");
    await expect(page.getByText(ROOT_NOT_FOUND)).toHaveCount(0);
    // As in Next.js, the click reuses the allowed prefetch, not the rejected
    // 404, in the same document.
    expect(await page.evaluate(() => Reflect.get(window, "__prefetchDocument"))).toBe(true);
    expect(allowedRequestsAfterPrefetch).toBe(0);
  });

  test("does not reuse an allowed route for a parameter value that must 404", async ({ page }) => {
    await page.goto(ROOT);
    await waitForAppRouterHydration(page);
    await page.locator(`input[data-link-accordion="${ROOT}/products/allowed"]`).click();
    await expect(page.locator(`a[href="${ROOT}/products/allowed"]`)).toBeVisible();

    // Learning /products/[slug] must not imply that every slug can match it.
    // This link opts out of prefetching, so the navigation asks the server.
    await page.locator("#navigate-rejected").click();
    await expect(page.getByText(ROOT_NOT_FOUND)).toBeVisible();
    await expect(page.locator("#products-layout")).toHaveCount(0);
    await expect(page.locator("#product-layout")).toHaveCount(0);
    await expect(page.locator("#nested-not-found")).toHaveCount(0);

    await page.reload();
    await expect(page.getByText(ROOT_NOT_FOUND)).toBeVisible();
    await expect(page.locator("#products-layout")).toHaveCount(0);
    await expect(page).toHaveTitle("App Basic");
  });
});
