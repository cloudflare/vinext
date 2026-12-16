import { test, expect } from "../../fixtures";
import { waitForAppRouterHydration } from "../../helpers";

test.describe("next/image", () => {
  test("removes blur placeholder after a transparent image loads", async ({
    page,
    consoleErrors,
  }) => {
    // Ported from Next.js:
    // test/e2e/next-image-new/app-dir/app-dir.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/next-image-new/app-dir/app-dir.test.ts
    await page.goto("/nextjs-compat/image-blur-placeholder");
    await waitForAppRouterHydration(page);

    const image = page.locator("#transparent-image");

    await expect
      .poll(async () =>
        image.evaluate(
          (element) =>
            element instanceof HTMLImageElement && element.complete && element.naturalWidth > 0,
        ),
      )
      .toBe(true);

    await expect
      .poll(async () => image.evaluate((element) => getComputedStyle(element).backgroundImage))
      .toBe("none");

    void consoleErrors;
  });

  test("keeps alt text transparent until onError, then shows it", async ({ page }) => {
    // Ported from Next.js:
    // test/e2e/next-image-new/app-dir/app-dir.test.ts
    // ("should callback native onError when error occurred while loading image")
    // https://github.com/vercel/next.js/blob/canary/test/e2e/next-image-new/app-dir/app-dir.test.ts
    await page.goto("/nextjs-compat/image-on-error");
    await waitForAppRouterHydration(page);

    const styleColor = (id: string) =>
      page.locator(`#${id}`).evaluate((element: HTMLElement) => element.style.color);

    await expect(page.locator("#msg1")).toHaveText("no error occurred for img1");
    await expect.poll(() => styleColor("img1")).toBe("transparent");
    await expect(page.locator("#msg2")).toHaveText("no error occurred for img2");
    await expect.poll(() => styleColor("img2")).toBe("transparent");

    await page.locator("#toggle").click();

    await expect(page.locator("#msg2")).toHaveText("error occurred while loading img2");
    await expect.poll(() => styleColor("img2")).toBe("");
    await expect.poll(() => styleColor("img1")).toBe("transparent");
  });

  test("suppresses redundant preloads after load when sizes shrinks, but still preloads on quality/src/loader changes", async ({
    page,
    request,
  }) => {
    // Ported from Next.js: test/e2e/next-image-new/preload-sizes/preload-sizes.test.ts
    const ssrRes = await request.get("/nextjs-compat/image-preload-sizes");
    expect(ssrRes.status()).toBe(200);
    const ssrHtml = await ssrRes.text();
    expect(ssrHtml).toMatch(/<link[^>]*rel="preload"[^>]*as="image"[^>]*imagesizes="100vw"/i);

    await page.goto("/nextjs-compat/image-preload-sizes");
    await waitForAppRouterHydration(page);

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
    // Give Chromium a brief tick to verify no redundant preload hint or fetch fires.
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

    // Changing src -> new preload emitted.
    await page.locator("#change-src").click();
    await expect
      .poll(async () =>
        page
          .locator('link[rel="preload"][as="image"][imagesrcset*="get-image-props-dark.png"]')
          .count(),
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
            el.currentSrc.includes("/image-fill-sizes-100vw.png?w=1000"),
        ),
      )
      .toBe(true);

    await page.locator("#shrink-sizes").click();
    await expect(image).toHaveAttribute("sizes", "33vw");
    await page.waitForTimeout(200);
    expect(
      await page
        .locator(
          'link[rel="preload"][as="image"][href*="/image-fill-sizes-100vw.png?w=1000"][imagesizes="33vw"]',
        )
        .count(),
    ).toBe(0);

    await page.locator("#switch-relative-loader").click();
    await expect
      .poll(async () =>
        page
          .locator('link[rel="preload"][as="image"][href*="/image-fill-sizes-100vw.png?v=2"]')
          .count(),
      )
      .toBeGreaterThan(0);
  });
});
