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
  for (const [, href] of preloads) expect(css).toContain(`url(${href})`);
  const res = await request.get(preloads[0][1]);
  expect(res.status()).toBe(200);
  expect(res.headers()["content-type"]).toBe("font/woff2");
  expect((await res.body()).byteLength).toBeGreaterThan(1000);

  // Neither the faces nor the class rules are inlined into the HTML (issues
  // #1897 and #4975): the CSS module holds them.
  expect(html).not.toContain("@font-face");
  expect(html).not.toMatch(/<style data-vinext-fonts/);
});
