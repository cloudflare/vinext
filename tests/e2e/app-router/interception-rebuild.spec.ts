// Upstream behavior: https://github.com/vercel/next.js/tree/bdd0d4f1415c0573ebabd89117d75ef9511ab90a/test/development/app-dir/interception-dynamic-segment-rebuild
import fs from "node:fs/promises";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

test("a dynamic interception follows source edits and route removal and restoration", async ({
  page,
}) => {
  test.slow();
  const shots = "/interception-static-params/shots";
  const dir = path.resolve("tests/fixtures/app-basic/app", shots.slice(1));
  const source = path.join(dir, "[id]/page.tsx");
  const modal = path.join(dir, "@modal/(.)[id]/page.tsx");
  const original = await fs.readFile(source, "utf8");
  const intercept = await fs.readFile(modal, "utf8");

  async function openSource() {
    await page.goto(`${shots}/1`);
    await waitForAppRouterHydration(page);
  }

  async function clickShot(intercepted: boolean, sourceLabel: string) {
    await expect(page.getByTestId("shot-page")).toHaveText(`${sourceLabel}: 1`);
    const origin = await page.evaluate(() => performance.timeOrigin);
    await page.getByRole("link", { name: "Shot 2", exact: true }).click();
    await expect(page).toHaveURL(/\/interception-static-params\/shots\/2$/);
    if (intercepted) {
      await expect(page.getByTestId("shot-modal")).toHaveText("Shot modal: 2");
    } else {
      await expect(page.getByTestId("shot-page")).toHaveText(`${sourceLabel}: 2`);
      await expect(page.getByTestId("shot-modal")).toHaveCount(0);
    }
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(origin);
  }

  try {
    await openSource();
    await clickShot(true, "Shot page");
    for (let save = 1; save <= 3; save++) {
      await openSource();
      await fs.writeFile(source, original.replace("Shot page:", `Save ${save}:`));
      await clickShot(true, `Save ${save}`);
    }
    await fs.unlink(modal);
    try {
      await expect(async () => {
        await openSource();
        await clickShot(false, "Save 3");
      }).toPass({ timeout: 20_000 });
    } finally {
      await fs.writeFile(modal, intercept);
    }
    await expect(async () => {
      await openSource();
      await clickShot(true, "Save 3");
    }).toPass({ timeout: 20_000 });
    await page.reload();
    await expect(page.getByTestId("shot-page")).toHaveText("Save 3: 2");
    await expect(page.getByTestId("shot-modal")).toHaveCount(0);
  } finally {
    await fs.writeFile(source, original);
  }
});
