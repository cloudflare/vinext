import { expect, test } from "@playwright/test";

// Issue #5577: with Pages Router i18n and the default localeDetection, Next.js
// runs the locale-detection redirect on `/` for every request
// (packages/next/src/server/lib/router-server.ts, getLocaleRedirect), before
// any page or cache. Once a hint-free `/` fills the Response Store, vinext
// must still redirect a visitor whose Accept-Language or NEXT_LOCALE names
// another locale.
test("redirects / by Accept-Language and NEXT_LOCALE after / is cached", async ({ request }) => {
  const get = (headers: Record<string, string> = {}) =>
    request.get("/", { headers, maxRedirects: 0 });

  // Detection works while the store is empty.
  const before = await get({ "accept-language": "fr" });
  expect(before.status()).toBe(307);
  expect(before.headers()["location"]).toBe("/fr");

  // A visitor with no locale hint gets the default-locale root, and fills the store.
  const plain = await get();
  expect(plain.status()).toBe(200);
  expect(await plain.text()).toMatch(/ROOT lang=(<!-- -->)?en/);
  await expect
    .poll(async () => (await get()).headers()["x-vinext-cache"], { timeout: 10_000 })
    .toBe("HIT");

  for (const [headers, location] of [
    [{ "accept-language": "fr" }, "/fr"],
    [{ cookie: "NEXT_LOCALE=es" }, "/es"],
    [{ "accept-language": "es-ES,es;q=0.9" }, "/es"],
  ] as const) {
    const response = await get(headers);
    expect(
      { status: response.status(), location: response.headers()["location"] },
      `GET / ${JSON.stringify(headers)} (x-vinext-cache: ${response.headers()["x-vinext-cache"]})`,
    ).toEqual({ status: 307, location });
  }
});
