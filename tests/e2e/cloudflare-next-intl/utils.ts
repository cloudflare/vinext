// Ported from next-intl: examples/example-app-router-playground/tests/utils.ts
// https://github.com/amannn/next-intl/blob/main/examples/example-app-router-playground/tests/utils.ts
import {
  APIResponse,
  BrowserContext,
  Page,
  Request,
  expect,
  test
} from '@playwright/test';

// vinext: upstream's playwright config exports its server port as
// `process.env.PORT`. The vinext config runs several projects in one process, so
// read the port from the current project's baseURL instead.
export function getPort() {
  return new URL(test.info().project.use.baseURL!).port;
}

export async function getAlternateLinks(response: APIResponse) {
  return (
    response
      .headers()
      .link.split(', ')
      // On CI, Playwright uses a different host somehow
      .map((cur) => cur.replace(/0\.0\.0\.0/g, 'localhost'))
      // Normalize ports
      .map((cur) => cur.replace(/localhost:\d{4}/g, 'localhost:3000'))
  );
}

export async function assertLocaleCookieValue(
  page: Page,
  value?: string,
  otherProps?: Record<string, unknown>
) {
  const cookie = (await page.context().cookies()).find(
    (cur) => cur.name === 'NEXT_LOCALE'
  );
  if (value) {
    expect(cookie).toMatchObject({
      name: 'NEXT_LOCALE',
      value,
      ...otherProps
    });
  } else {
    expect(cookie).toBeUndefined();
  }
}

// vinext: upstream's tests interact as soon as `page.goto` resolves on `load`,
// which doesn't wait for hydration: hydration needs the client reference chunks
// the RSC payload imports, and `load` doesn't wait for those (here, hydration
// lands up to ~250ms after `load`). Until then React drops discrete events on
// the server-rendered markup, so a button click is lost and a Link click falls
// through to a full page load. Next.js' own e2e harness waits for hydration
// (`next.browser()` waits for `__NEXT_HYDRATED`) before a test interacts.
export {waitForAppRouterHydration as waitForHydration} from '../helpers';

// vinext: next-intl's middleware stores the locale of each request it handles in
// `NEXT_LOCALE`, Link prefetches included. A prefetch of the old locale's page
// sent after a Link or the router switched the locale resets the cookie, and the
// switch's redirect (e.g. `/en` -> `/`) then follows it back to the old locale.
// Next.js has the same race: it still sends queued prefetches while a navigation
// is in flight. Before switching, wait until every Link the page prefetches on
// its own has its response: each same-origin Link in or within 250px of the
// viewport (the prefetch observer's margin), except the current URL and the
// locale switch Links, which next-intl never prefetches (they carry `hreflang`).
//
// `page.requests()` keeps only the most recent requests, so a prefetch can fall
// out of it before the wait looks. Record every prefetch from a listener that
// `trackLinkPrefetches` registers on the context before the test navigates.
const linkPrefetches = new WeakMap<Page, Map<string, Request>>();

export function trackLinkPrefetches(context: BrowserContext) {
  context.on('request', (request) => {
    if (request.headers()['next-router-prefetch'] !== '1') return;
    const frame = request.frame();
    const page = frame.page();
    let prefetches = linkPrefetches.get(page);
    if (!prefetches) {
      prefetches = new Map();
      linkPrefetches.set(page, prefetches);
    }
    const url = new URL(request.url());
    url.searchParams.delete('_rsc');
    // The latest request for an href is the one still in flight, if any.
    prefetches.set(url.pathname + url.search, request);
  });
}

export async function waitForLinkPrefetches(page: Page) {
  const hrefs = await page.evaluate(() => {
    const margin = 250;
    const current = location.pathname + location.search;
    const links = Array.from(document.querySelectorAll('a[href]'), (link) => {
      const url = new URL((link as HTMLAnchorElement).href);
      const rect = link.getBoundingClientRect();
      const nearViewport =
        link.checkVisibility() &&
        rect.bottom >= -margin &&
        rect.top <= innerHeight + margin &&
        rect.right >= -margin &&
        rect.left <= innerWidth + margin;
      const href = url.pathname + url.search;
      return url.origin === location.origin &&
        !link.hasAttribute('hreflang') &&
        href !== current &&
        nearViewport
        ? href
        : null;
    });
    return [...new Set(links)].filter((href): href is string => href !== null);
  });

  await expect
    .poll(() => {
      const prefetches = linkPrefetches.get(page);
      return hrefs.filter((href) => !prefetches?.has(href));
    })
    .toEqual([]);
  // The response headers carry the cookie; the body can keep streaming.
  const prefetches = linkPrefetches.get(page)!;
  await Promise.all(hrefs.map((href) => prefetches.get(href)!.response()));
}
