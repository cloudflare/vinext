import { expect, test } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

const BASE = "http://localhost:4174";

test.describe("useParams() after a Server Action redirect", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(`${BASE}/action-redirect-params/source/abc`);
    await waitForAppRouterHydration(page);
    await expect(page.locator("#params")).toHaveText('{"slug":"abc"}');
    await page.evaluate(() => Reflect.set(window, "__SAME_DOCUMENT__", true));
  });

  test("returns the target route's params", async ({ page }) => {
    await page.click("#to-product");

    await expect(page.getByRole("heading", { name: "Product" })).toBeVisible();
    await expect(page.locator("#params")).toHaveText('{"id":"123"}');
    expect(await page.evaluate(() => Reflect.get(window, "__SAME_DOCUMENT__"))).toBe(true);
  });

  test("returns no params on a static target", async ({ page }) => {
    await page.click("#to-static");

    await expect(page.getByRole("heading", { name: "Done" })).toBeVisible();
    await expect(page.locator("#params")).toHaveText("{}");
    expect(await page.evaluate(() => Reflect.get(window, "__SAME_DOCUMENT__"))).toBe(true);
  });
});
