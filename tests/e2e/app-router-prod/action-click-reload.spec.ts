import { expect, test } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

// Issue #1487. Next.js's app-static "updateTag … from server action" clicks a
// button that calls a Server Action without awaiting it, then reloads at once.
// Next.js sends the action's request within the click's task (its reducer
// ships with the router), so the action runs. vinext loaded its action client
// chunk on the first call, a module fetch between the click and the request,
// and the reload unloaded the page before the request left.
test("a fire-and-forget Server Action reaches the server when the page reloads right after", async ({
  page,
  request,
}) => {
  const key = `click-reload-${Date.now()}`;
  const readCalls = async () =>
    (
      (await (await request.get(`/action-click-reload/count?key=${key}`)).json()) as {
        calls: number;
      }
    ).calls;

  await page.goto(`/action-click-reload?key=${key}`);
  await waitForAppRouterHydration(page);
  expect(await readCalls()).toBe(0);

  await page.locator("#record-button").click();
  await page.reload();

  await expect.poll(readCalls, { timeout: 5_000 }).toBe(1);
});
