import { test, expect } from "@playwright/test";

test("dev mode self-hosts Google fonts", async ({ page, request }) => {
  await page.goto("/font-google-test");
  const html = await page.content();
  expect(html).not.toContain("fonts.googleapis.com");
  // The layout's font CSS is a CSS module it links, as Next.js links font CSS.
  const sheet = html.match(
    /<link rel="stylesheet" href="([^"]+)"[^>]*data-precedence="vinext\/fonts"/,
  );
  expect(sheet).not.toBeNull();
  const css = await (await request.get(sheet![1], { headers: { accept: "text/css" } })).text();
  expect(css).toContain("@font-face");

  // The preloads name files the stylesheet loads.
  const preloads = [...html.matchAll(/<link rel="preload" href="([^"]+\.woff2)"[^>]*as="font"/g)];
  expect(preloads.length).toBeGreaterThan(0);
  // The CSS module quotes each URL, as the cache path may hold spaces.
  for (const [, href] of preloads) {
    const escaped = href.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    expect(css).toMatch(new RegExp(`url\\((['"]?)${escaped}\\1\\)`));
  }
  const res = await request.get(preloads[0][1]);
  expect(res.status()).toBe(200);
  expect(res.headers()["content-type"]).toBe("font/woff2");
  expect((await res.body()).byteLength).toBeGreaterThan(1000);
});
