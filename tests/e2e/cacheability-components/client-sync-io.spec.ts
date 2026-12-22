import { expect, test } from "@playwright/test";

// The CDN adapter's deployment warm-up, and its revalidation of a stored entry,
// render a document no client waits on, whole. In a Cache Components app
// that render is a client prerender, as Next.js's prerender is: a Client
// Component that reads the time is left on its Suspense fallback.
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/cache-components/cache-components.test.ts
// ("should not resume when client components are dynamic but the RSC render was static")
for (const [name, headers] of [
  ["a deployment warm-up", { "user-agent": "vinext-cloudflare-cdn-warm" }],
  ["a revalidation", { "if-none-match": '"stale"' }],
] as const) {
  test(`leaves a Client Component that reads the time on its fallback in ${name}`, async ({
    request,
  }) => {
    const response = await request.get("/static-rsc-dynamic-client", { headers });
    expect(response.status()).toBe(200);
    const html = await response.text();
    expect(html).toContain("</body></html>");
    expect(html).toContain('<div id="page">static page</div>');
    expect(html).toContain('<span id="time-loading">Loading...</span>');
    expect(html).not.toContain('id="time"');
  });
}

// The browser hydrates that document, the prelude and the resumed render
// joined into one, and renders the current time, with nothing logged. The
// local Worker doesn't store what it renders, so the test fetches the
// document as a warm-up does and hands it to the browser.
test("hydrates the client prerender's document and renders the current time", async ({ page }) => {
  await page.route("**/static-rsc-dynamic-client", async (route) => {
    const response = await route.fetch({
      headers: { ...route.request().headers(), "user-agent": "vinext-cloudflare-cdn-warm" },
    });
    await route.fulfill({ response });
  });
  const consoleMessages: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning") {
      consoleMessages.push(`${message.type()}: ${message.text()}`);
    }
  });
  page.on("pageerror", (error) => consoleMessages.push(`pageerror: ${error.message}`));

  const now = Date.now();
  const response = await page.goto("/static-rsc-dynamic-client");
  expect(await response!.text()).toContain('<span id="time-loading">Loading...</span>');
  const time = await page.locator("#time").textContent();
  // Next.js allows 2 seconds; CI runners get more.
  expect(Math.abs(new Date(time!).getTime() - now)).toBeLessThan(10_000);
  await expect(page.locator("#page")).toHaveText("static page");
  await expect(page.locator("#time-loading")).toHaveCount(0);
  expect(consoleMessages).toEqual([]);
});
