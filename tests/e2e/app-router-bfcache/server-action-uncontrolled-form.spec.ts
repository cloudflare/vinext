import { expect, test } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

// Ported from Next.js #100933:
// test/e2e/app-dir/cache-components/cache-components.server-action.test.ts
// (cloudflare/vinext#5044). Runs on the app-bfcache fixture (cacheComponents:
// true), where a page left by a navigation stays mounted as a hidden Activity
// entry, so locators are :visible-scoped.
//
// A Server Action that redirects rejects its form action with a handled
// redirect error, which the segment's RedirectBoundary clears by remounting.
// By then the navigation has hidden that segment; remounting it at once would
// rebuild it from the data it had before the action, and the uncontrolled
// input would show the old value when the user comes back.
const ROUTE = "/nextjs-compat/server-action-uncontrolled-form";
const BASE = "http://localhost:4183";

test.describe("Next.js compat: server action uncontrolled form (cacheComponents)", () => {
  test("uses fresh server data for an uncontrolled input without an action redirect", async ({
    page,
  }) => {
    await page.goto(`${BASE}${ROUTE}`);
    await waitForAppRouterHydration(page);
    const title = page.locator('[data-testid="post-title"]:visible');
    const input = page.locator('[data-testid="inline-title-input"]:visible');
    const initialTitle = await title.textContent();

    await expect(input).toHaveValue(initialTitle ?? "");
    await input.fill("Post 1 inline");
    await page.locator('[data-testid="save-inline-post"]:visible').click();

    await expect(page).toHaveURL(`${BASE}${ROUTE}`);
    await expect(title).toHaveText("Post 1 inline");
    await expect(input).toHaveAttribute("value", "Post 1 inline");
    await expect(input).toHaveValue("Post 1 inline");
  });

  test("uses fresh server data for an uncontrolled input after an action redirect", async ({
    page,
  }) => {
    await page.goto(`${BASE}${ROUTE}`);
    await waitForAppRouterHydration(page);

    await page.locator(`a[href="${ROUTE}/edit"]:visible`).click();
    const titleInput = page.locator('[data-testid="title-input"]:visible');
    await expect(titleInput).toBeVisible();
    await expect(titleInput).not.toHaveValue("Post 1 v2");
    await titleInput.fill("Post 1 v2");
    await page.locator('[data-testid="save-post"]:visible').click();

    await expect(page).toHaveURL(`${BASE}${ROUTE}`);
    await expect(page.locator('[data-testid="post-title"]:visible')).toHaveText("Post 1 v2");

    await page.locator(`a[href="${ROUTE}/edit"]:visible`).click();

    await expect(page).toHaveURL(`${BASE}${ROUTE}/edit`);
    await expect(titleInput).toHaveValue("Post 1 v2");
  });
});
