import { test, expect, type Page } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

const BASE = "http://localhost:4174";

// Ported from Next.js's App Router announcer
// (packages/next/src/client/components/app-router-announcer.tsx) and its
// test/e2e/app-dir/app-a11y/index.test.ts suite: a <next-route-announcer>
// element whose shadow root holds a <div id="__next-route-announcer__"
// role="alert" aria-live="assertive">, which portals each nonempty
// announcement inside a keyed <span> after committed soft navigations and
// stays empty on first load.
async function readAnnouncer(page: Page) {
  return page.evaluate(() => {
    const host = document.getElementsByTagName("next-route-announcer")[0];
    const node = host?.shadowRoot?.getElementById("__next-route-announcer__");
    return node
      ? {
          role: node.getAttribute("role"),
          ariaLive: node.getAttribute("aria-live"),
          text: node.textContent,
          html: node.innerHTML,
          hasFont: Boolean(node.querySelector("font")),
        }
      : null;
  });
}

async function readTranslatedMarker(page: Page) {
  return page.evaluate(
    () =>
      document
        .getElementsByTagName("next-route-announcer")[0]
        ?.shadowRoot?.getElementById("__next-route-announcer__")
        ?.getAttribute("data-test-translated") ?? null,
  );
}

function announced(title: string) {
  return {
    role: "alert",
    ariaLive: "assertive",
    text: title,
    html: title ? `<span>${title}</span>` : "",
    hasFont: false,
  };
}

// Browser translation (Chrome Translate) swaps the announcement's text node
// for <font> elements, as in vercel/next.js#99353 and #103053. It either
// replaces the text or moves the original text node inside them.
async function translateAnnouncement(page: Page, mode: "replace" | "reparent") {
  await page.evaluate((mutationMode) => {
    const host = document.getElementsByTagName("next-route-announcer")[0];
    const region = host?.shadowRoot?.getElementById("__next-route-announcer__");
    if (!region) throw new Error("Expected the route announcer");
    const text = document.createTreeWalker(region, NodeFilter.SHOW_TEXT).nextNode();
    if (!(text instanceof Text)) throw new Error("Expected announcement text");
    const outer = document.createElement("font");
    const inner = document.createElement("font");
    outer.appendChild(inner);
    text.replaceWith(outer);
    if (mutationMode === "reparent") {
      text.data = "Translated announcement";
      inner.appendChild(text);
    } else {
      inner.textContent = "Translated announcement";
    }
    region.dataset.testTranslated = "true";
  }, mode);
}

// Loads the start page, waits for hydration, and checks that nothing is
// announced on first load. Returns the page errors seen from then on.
async function loadStartPage(page: Page) {
  // The first request compiles the routes on the dev server.
  test.setTimeout(90_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${BASE}/route-announcer`);
  await expect(page.locator("h1")).toHaveText("Route Announcer Start");
  await waitForAppRouterHydration(page);

  // Screen readers already read a fresh document: nothing is announced.
  // The region holds no markup at all on initial load.
  await expect.poll(() => readAnnouncer(page)).toEqual(announced(""));

  await page.evaluate(() => {
    (window as any).__ANNOUNCER_NAV_MARKER__ = true;
  });
  return errors;
}

// Checks that every navigation so far was a soft one, with a single announcer
// host and no page errors.
async function expectSoftNavigations(page: Page, errors: string[]) {
  expect(await page.evaluate(() => (window as any).__ANNOUNCER_NAV_MARKER__)).toBe(true);
  expect(
    await page.evaluate(() => document.getElementsByTagName("next-route-announcer").length),
  ).toBe(1);
  expect(errors).toEqual([]);
}

test.describe("App Router route announcer", () => {
  test("announces the destination title after a soft navigation", async ({ page }) => {
    const errors = await loadStartPage(page);

    await page.click("#to-destination");
    await expect(page.locator("h1")).toHaveText("Route Announcer Destination");
    await expect(page).toHaveTitle("Route Announcer Destination");
    await expect.poll(() => readAnnouncer(page)).toEqual(announced("Route Announcer Destination"));

    // After either kind of translation, the next announcement must replace
    // the keyed <span>, remove stale <font> wrappers, and keep the live region mounted.
    await translateAnnouncement(page, "replace");
    await expect
      .poll(() => readAnnouncer(page))
      .toMatchObject({ text: "Translated announcement", hasFont: true });
    await page.click("#to-start");
    await expect(page.locator("h1")).toHaveText("Route Announcer Start");
    await expect.poll(() => readAnnouncer(page)).toEqual(announced("Route Announcer Start"));
    expect(await readTranslatedMarker(page)).toBe("true");

    await translateAnnouncement(page, "reparent");
    await expect
      .poll(() => readAnnouncer(page))
      .toMatchObject({ text: "Translated announcement", hasFont: true });
    await page.click("#to-destination");
    await expect(page.locator("h1")).toHaveText("Route Announcer Destination");
    await expect.poll(() => readAnnouncer(page)).toEqual(announced("Route Announcer Destination"));
    expect(await readTranslatedMarker(page)).toBe("true");

    await expectSoftNavigations(page, errors);
  });

  test("announces history navigations, and only when the title changes", async ({ page }) => {
    const errors = await loadStartPage(page);

    await page.click("#to-destination");
    await expect.poll(() => readAnnouncer(page)).toEqual(announced("Route Announcer Destination"));

    // Record the region's text after every change from here on.
    await page.evaluate(() => {
      const host = document.getElementsByTagName("next-route-announcer")[0];
      const region = host.shadowRoot!.querySelector('[aria-live="assertive"]')!;
      const changes: (string | null)[] = [];
      (window as any).__ANNOUNCER_CHANGES__ = changes;
      new MutationObserver(() => changes.push(region.textContent)).observe(region, {
        characterData: true,
        childList: true,
        subtree: true,
      });
    });

    // Same title at another URL, then back to it: nothing to announce.
    await page.click("#to-destination-again");
    await expect(page).toHaveURL(`${BASE}/route-announcer/destination?same=1`);
    await page.goBack();
    await expect(page).toHaveURL(`${BASE}/route-announcer/destination`);

    await page.goBack();
    await expect(page.locator("h1")).toHaveText("Route Announcer Start");
    await expect.poll(() => readAnnouncer(page)).toEqual(announced("Route Announcer Start"));

    await page.goForward();
    await expect(page.locator("h1")).toHaveText("Route Announcer Destination");
    await expect.poll(() => readAnnouncer(page)).toEqual(announced("Route Announcer Destination"));

    // Only the two title changes touched the region.
    expect(await page.evaluate(() => (window as any).__ANNOUNCER_CHANGES__)).toEqual([
      "Route Announcer Start",
      "Route Announcer Destination",
    ]);
    await expectSoftNavigations(page, errors);
  });

  for (const mode of ["replace", "reparent"] as const) {
    test(`recovers heading fallback and empty announcements after translation (${mode})`, async ({
      page,
    }) => {
      const errors = await loadStartPage(page);

      await page.click("#to-destination");
      await expect
        .poll(() => readAnnouncer(page))
        .toEqual(announced("Route Announcer Destination"));

      await translateAnnouncement(page, mode);
      await expect
        .poll(() => readAnnouncer(page))
        .toMatchObject({ text: "Translated announcement", hasFont: true });

      await page.click("#to-untitled");
      await expect(page.locator("h1")).toHaveText("Route Announcer Untitled Heading");
      await expect(page).toHaveTitle("");
      await expect
        .poll(() => readAnnouncer(page))
        .toEqual(announced("Route Announcer Untitled Heading"));
      expect(await readTranslatedMarker(page)).toBe("true");

      // With no title and no h1 the announcement is empty. Unmounting the
      // keyed <span> after translation must remove the <font> wrappers without
      // throwing removeChild / NotFoundError.
      await translateAnnouncement(page, mode);
      await expect
        .poll(() => readAnnouncer(page))
        .toMatchObject({ text: "Translated announcement", hasFont: true });

      await page.click("#to-no-heading");
      await expect(page.getByText("Route Announcer No Heading")).toBeVisible();
      await expect.poll(() => readAnnouncer(page)).toEqual(announced(""));
      expect(await readTranslatedMarker(page)).toBe("true");

      await page.click("#to-start");
      await expect(page.locator("h1")).toHaveText("Route Announcer Start");
      await expect.poll(() => readAnnouncer(page)).toEqual(announced("Route Announcer Start"));
      expect(await readTranslatedMarker(page)).toBe("true");

      await expectSoftNavigations(page, errors);
    });
  }
});
