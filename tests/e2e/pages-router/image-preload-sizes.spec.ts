import { test, expect } from "@playwright/test";

const BASE = "http://localhost:4173";

test.describe("Pages Router next/image preload sizes", () => {
  test("suppresses redundant preloads after load when sizes shrinks, but still preloads on quality/loader changes", async ({
    page,
    request,
  }) => {
    // Ported from Next.js: test/e2e/next-image-new/preload-sizes/preload-sizes.test.ts
    const ssrRes = await request.get(`${BASE}/image-preload-sizes`);
    expect(ssrRes.status()).toBe(200);
    const ssrHtml = await ssrRes.text();
    expect(ssrHtml).toMatch(/<link[^>]*rel="preload"[^>]*as="image"[^>]*imagesizes="100vw"/i);

    await page.goto(`${BASE}/image-preload-sizes`);
    const image = page.locator("#preload-img");
    await expect
      .poll(async () =>
        image.evaluate(
          (el) => el instanceof HTMLImageElement && el.complete && el.naturalWidth > 0,
        ),
      )
      .toBe(true);

    const extraImageRequests: string[] = [];
    page.on("request", (req) => {
      if (req.url().includes("/_next/image")) {
        extraImageRequests.push(req.url());
      }
    });

    await page.locator("#shrink-sizes").click();
    await expect(image).toHaveAttribute("sizes", "33vw");
    await page.waitForTimeout(200);

    expect(await page.locator('link[rel="preload"][as="image"][imagesizes="33vw"]').count()).toBe(
      0,
    );
    expect(extraImageRequests).toEqual([]);

    // Changing quality removes the loaded candidate from srcSet -> new preload emitted.
    await page.locator("#change-quality").click();
    await expect
      .poll(async () =>
        page.locator('link[rel="preload"][as="image"][imagesrcset*="q=50"]').count(),
      )
      .toBeGreaterThan(0);

    // Custom loader: shrinking sizes does not emit a redundant preload, while switching loader does.
    await page.locator("#use-relative-loader").click();
    await expect
      .poll(async () =>
        image.evaluate(
          (el) =>
            el instanceof HTMLImageElement &&
            el.complete &&
            el.naturalWidth > 0 &&
            el.currentSrc.includes("/heart.png?w=1000"),
        ),
      )
      .toBe(true);

    await page.locator("#shrink-sizes").click();
    await expect(image).toHaveAttribute("sizes", "33vw");
    await page.waitForTimeout(200);
    expect(
      await page
        .locator('link[rel="preload"][as="image"][href*="/heart.png?w=1000"][imagesizes="33vw"]')
        .count(),
    ).toBe(0);

    await page.locator("#switch-relative-loader").click();
    await expect
      .poll(async () =>
        page.locator('link[rel="preload"][as="image"][href*="/heart.png?v=2"]').count(),
      )
      .toBeGreaterThan(0);
  });
});
