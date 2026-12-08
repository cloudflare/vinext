/**
 * The build errors `next build` raises from what the loaded Pages Router
 * modules export, checked against the PagesBuildInfo the Pages server read
 * off the built modules.
 *
 * Ported from Next.js 16.4.6:
 * - lib/constants.ts:77-85, the messages
 * - build/utils.ts:1049-1061 and 1117-1123 (`isPageStatic`), the data
 *   requirement conflicts
 * - build/index.ts:2852-2880, `pages/404` and `pages/500` that aren't static
 * - export/routes/pages.ts:50-52, getServerSideProps in a static export
 */
import { BLOCKED_PAGES } from "vinext/shims/constants";
import { patternToNextFormat } from "../routing/route-validation.js";
import type { PagesBuildInfo } from "../server/pages-build-info.js";

export const SSG_GET_INITIAL_PROPS_CONFLICT = `You can not use getInitialProps with getStaticProps. To use SSG, please remove your getInitialProps`;

export const SERVER_PROPS_GET_INIT_PROPS_CONFLICT = `You can not use getInitialProps with getServerSideProps. Please remove getInitialProps.`;

export const SERVER_PROPS_SSG_CONFLICT = `You can not use getStaticProps or getStaticPaths with getServerSideProps. To use SSG, please remove getServerSideProps`;

export const STATIC_STATUS_PAGE_GET_INITIAL_PROPS_ERROR = `can not have getInitialProps/getServerSideProps, https://nextjs.org/docs/messages/404-get-initial-props`;

export const SERVER_PROPS_EXPORT_ERROR = `pages with \`getServerSideProps\` can not be exported. See more info here: https://nextjs.org/docs/messages/gssp-export`;

/** build/index.ts `STATIC_STATUS_PAGES`: the status pages besides `/404`. */
const STATIC_STATUS_PAGES = ["/500"];

/**
 * Throws the first error `next build` would stop on for these pages.
 *
 * A page that asks for its data two ways fails `isPageStatic`, which logs the
 * conflict and fails the build with the page it was collecting
 * (build/utils.ts:1117-1123), so the conflict goes to the console and the
 * thrown error names the page.
 *
 * `/404` and `/500` must be static or use getStaticProps: Next.js serves them
 * as the status page of every request that ends there, so they can't depend
 * on the request (build/index.ts:2852-2880).
 */
export function assertPagesBuildInfoValid(info: PagesBuildInfo): void {
  for (const [pattern, page] of Object.entries(info.pages)) {
    // `next build` doesn't collect page data for `_app`, `_document` and
    // `_error` (build/index.ts:2599 `isReservedPage`).
    if (BLOCKED_PAGES.includes(pattern)) continue;
    const pageName = patternToNextFormat(pattern);

    let conflict: string | null = null;
    if (page.getInitialProps && page.getStaticProps) {
      conflict = SSG_GET_INITIAL_PROPS_CONFLICT;
    } else if (page.getInitialProps && page.getServerSideProps) {
      conflict = SERVER_PROPS_GET_INIT_PROPS_CONFLICT;
    } else if (page.getStaticProps && page.getServerSideProps) {
      conflict = SERVER_PROPS_SSG_CONFLICT;
    }
    if (conflict !== null) {
      console.error(new Error(conflict));
      throw new Error(`Failed to collect page data for ${pageName}`);
    }

    // `isStatic` (build/utils.ts:1092-1095) is no data export at all.
    const isStatic = !page.getStaticProps && !page.getInitialProps && !page.getServerSideProps;
    if (isStatic || page.getStaticProps) continue;
    if (pattern === "/404") {
      throw new Error(`\`pages/404\` ${STATIC_STATUS_PAGE_GET_INITIAL_PROPS_ERROR}`);
    }
    if (STATIC_STATUS_PAGES.includes(pattern)) {
      throw new Error(`\`pages${pageName}\` ${STATIC_STATUS_PAGE_GET_INITIAL_PROPS_ERROR}`);
    }
  }
}
