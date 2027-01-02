// Ported from Next.js: test/e2e/next-image-new/app-dir/app-dir-diagnostics.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/next-image-new/app-dir/app-dir-diagnostics.test.ts
// ("should show missing src error", "should show empty string src error" and
// "should show null src error")
// Ported from Next.js: test/e2e/next-image-legacy/default/default-diagnostics.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/next-image-legacy/default/default-diagnostics.test.ts
// ("should show missing src error")
import { test, expect } from "../../fixtures";
import { waitForAppRouterHydration } from "../../helpers";

const IMAGES_WITHOUT_SRC = ["empty-string-src", "legacy-missing-src", "missing-src", "null-src"];

test("renders images without a src and logs each one in dev", async ({ page }) => {
  const loggedIds: string[] = [];
  page.on("console", async (msg) => {
    if (msg.type() !== "error") return;
    if (!msg.text().startsWith('Image is missing required "src" property:')) return;
    loggedIds.push(await msg.args()[1].evaluate((element: Element) => element.id));
  });

  const response = await page.goto("/nextjs-compat/image-missing-src");
  expect(response?.status()).toBe(200);
  await waitForAppRouterHydration(page);

  for (const id of IMAGES_WITHOUT_SRC) {
    const image = page.locator(`#${id}`);
    await expect(image).toHaveAttribute("width", "200");
    await expect(image).toHaveAttribute("height", "300");
    await expect(image).not.toHaveAttribute("src");
    await expect(image).not.toHaveAttribute("srcset");
  }

  await expect.poll(() => [...loggedIds].sort()).toEqual(IMAGES_WITHOUT_SRC);
});
