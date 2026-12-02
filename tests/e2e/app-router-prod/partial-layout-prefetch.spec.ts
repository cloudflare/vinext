import { expect, test, type Page } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

const MOUNTED_LAYOUTS_HEADER = "x-vinext-mounted-layouts";

async function readTestIdText(page: Page, testId: string): Promise<string> {
  const text = await page.getByTestId(testId).textContent();
  if (!text) throw new Error(`Missing text for ${testId}`);
  return text;
}

test.describe("partial layout render in production", () => {
  test("sends mounted layouts on <Link prefetch={true}> and keeps the shared layout on click", async ({
    page,
  }) => {
    let targetFullRequests = 0;
    const isTargetFullRsc = (request: { url(): string; headers(): Record<string, string> }) =>
      new URL(request.url()).pathname.startsWith("/partial-layout/prefetched") &&
      request.headers()["rsc"] === "1" &&
      request.headers()["x-vinext-rsc-render-mode"] === undefined;
    page.on("request", (request) => {
      if (isTargetFullRsc(request)) targetFullRequests += 1;
    });
    const prefetchRequest = page.waitForRequest((request) => isTargetFullRsc(request));

    await page.goto("/partial-layout/prefetch-source");
    await waitForAppRouterHydration(page);
    const layoutRender = await readTestIdText(page, "partial-layout-render");

    const request = await prefetchRequest;
    expect(request.headers()[MOUNTED_LAYOUTS_HEADER]).toBeTruthy();
    const response = await request.response();
    expect(response?.ok()).toBe(true);

    await page.getByRole("link", { name: "Prefetched Page" }).click();
    await expect(page.getByTestId("partial-layout-page")).toHaveText("Prefetched Page");
    expect(await readTestIdText(page, "partial-layout-render")).toBe(layoutRender);
    expect(targetFullRequests).toBe(1);
  });

  test("skips a runtime-dynamic shared layout on repeated production soft navigations without force-dynamic", async ({
    page,
  }) => {
    await page.goto("/partial-layout-runtime-dynamic/a");
    await waitForAppRouterHydration(page);

    // First navigation to /b discovers that the static-pattern route renders dynamically.
    await page.getByRole("link", { name: "Runtime Page B" }).click();
    await expect(page.getByTestId("runtime-dynamic-page")).toHaveText("Runtime Page B");

    // Navigate back to /a (which already rendered dynamically on initial load), then
    // back to /b: both must now skip the shared layout via X-Vinext-Mounted-Layouts.
    const layoutRenderOnB = await readTestIdText(page, "runtime-dynamic-layout-render");

    const backToARequest = page.waitForRequest(
      (request) =>
        new URL(request.url()).pathname.startsWith("/partial-layout-runtime-dynamic/a") &&
        request.headers()["rsc"] === "1",
    );
    await page.getByRole("link", { name: "Runtime Page A" }).click();
    expect((await backToARequest).headers()[MOUNTED_LAYOUTS_HEADER]).toBeTruthy();
    await expect(page.getByTestId("runtime-dynamic-page")).toHaveText("Runtime Page A");
    expect(await readTestIdText(page, "runtime-dynamic-layout-render")).toBe(layoutRenderOnB);

    const forwardToBRequest = page.waitForRequest(
      (request) =>
        new URL(request.url()).pathname.startsWith("/partial-layout-runtime-dynamic/b") &&
        request.headers()["rsc"] === "1",
    );
    await page.getByRole("link", { name: "Runtime Page B" }).click();
    expect((await forwardToBRequest).headers()[MOUNTED_LAYOUTS_HEADER]).toBeTruthy();
    await expect(page.getByTestId("runtime-dynamic-page")).toHaveText("Runtime Page B");
    expect(await readTestIdText(page, "runtime-dynamic-layout-render")).toBe(layoutRenderOnB);
  });
});
