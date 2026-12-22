import { test, expect } from "@playwright/test";
import { waitForHydration } from "../helpers";

const BASE = "http://localhost:4173";

// Ported from Next.js's Pages Router overlay setup
// (next-devtools/userspace/pages/pages-dev-overlay-setup.tsx): a console.error
// whose second argument is an Error shows that Error as a Runtime Error; any
// other console.error only reaches the browser console.
test.describe("Pages Router dev error overlay: console.error", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(`${BASE}/dev-overlay-console-error`);
    await expect(page.getByTestId("dev-overlay-console-error")).toBeVisible();
    await waitForHydration(page);
  });

  test("shows an Error logged as console.error's second argument", async ({ page }) => {
    const logged: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") logged.push(msg.text());
    });

    await page.getByTestId("log-error").click();

    const dialog = page.getByTestId("vinext-dev-error-overlay");
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("vinext-dev-error-title")).toHaveText("Runtime Error");
    await expect(page.getByTestId("vinext-dev-error-message")).toHaveText(
      "pages-console-error: logged Error",
    );
    await expect(page.getByTestId("vinext-dev-error-code-frame")).toContainText(
      "dev-overlay-console-error.tsx",
    );
    await expect(page.getByTestId("vinext-dev-error-pagination")).toBeHidden();
    // The call still reaches the browser console.
    expect(logged.filter((text) => text.startsWith("Pages console error:"))).toHaveLength(1);
  });

  test("only logs a console.error without an Error argument", async ({ page }) => {
    const logged: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") logged.push(msg.text());
    });

    await page.getByTestId("log-string").click();

    await expect.poll(() => logged).toContain("pages-console-error: logged string");
    // Give a wrongly queued report time to land before checking it didn't.
    await page.waitForTimeout(500);
    await expect(page.locator("#__vinext_dev_error_overlay_root")).toHaveCount(0);
  });

  test("keeps a logged Error that is then thrown as one entry", async ({ page }) => {
    await page.getByTestId("log-then-throw").click();

    const dialog = page.getByTestId("vinext-dev-error-overlay");
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("vinext-dev-error-title")).toHaveText("Runtime Error");
    await expect(page.getByTestId("vinext-dev-error-message")).toHaveText(
      "pages-console-error: logged, then thrown",
    );
    // Wait for the throw, then check it added no second entry.
    await page.waitForTimeout(500);
    await expect(page.getByTestId("vinext-dev-error-pagination")).toBeHidden();
  });

  test("shows Errors logged back to back in the order they were logged", async ({ page }) => {
    await page.getByTestId("log-two").click();

    await expect(page.getByTestId("vinext-dev-error-overlay")).toBeVisible({ timeout: 10_000 });
    // The newest entry is shown first.
    await expect(page.getByTestId("vinext-dev-error-counter")).toHaveText("2 of 2");
    await expect(page.getByTestId("vinext-dev-error-message")).toHaveText(
      "pages-console-error: second",
    );
    await page.getByTestId("vinext-dev-error-prev").click();
    await expect(page.getByTestId("vinext-dev-error-counter")).toHaveText("1 of 2");
    await expect(page.getByTestId("vinext-dev-error-message")).toHaveText(
      "pages-console-error: first",
    );
  });

  test("shows equal Errors logged from one call site as one entry", async ({ page }) => {
    await page.getByTestId("log-same-site").click();

    await expect(page.getByTestId("vinext-dev-error-overlay")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("vinext-dev-error-title")).toHaveText("Runtime Error");
    await expect(page.getByTestId("vinext-dev-error-message")).toHaveText(
      "pages-console-error: same call site",
    );
    await page.waitForTimeout(500);
    await expect(page.getByTestId("vinext-dev-error-pagination")).toBeHidden();
  });

  test("shows a logged Error thrown after its entry was dismissed", async ({ page }) => {
    await page.getByTestId("log-kept").click();
    const dialog = page.getByTestId("vinext-dev-error-overlay");
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("vinext-dev-error-title")).toHaveText("Runtime Error");

    // Dismissing clears the entries, as Fast Refresh does.
    await page.getByTestId("vinext-dev-error-close").click();
    await expect(dialog).toBeHidden();

    await page.getByTestId("throw-kept").click();
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("vinext-dev-error-title")).toHaveText("Unhandled Script Error");
    await expect(page.getByTestId("vinext-dev-error-message")).toHaveText(
      "pages-console-error: logged, dismissed, then thrown",
    );
  });
});
