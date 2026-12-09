/**
 * What Next.js's build reads off the loaded page, `_app` and `_error` modules
 * to classify Pages Router pages, computed by the Pages server from the
 * modules it loaded and served to the build at
 * VINEXT_PRERENDER_PAGES_BUILD_INFO_PATH, all of it in one answer.
 *
 * Ported from Next.js 16.4.6:
 * - build/utils.ts:1039-1104 `isPageStatic`, which reads each page's exports
 * - build/utils.ts:1211-1242 `hasCustomGetInitialProps`
 * - build/index.ts:2377-2387, 2422-2429 and 2922-2924, which call it for
 *   `/_app` and `/_error`
 */

/** The data exports `isPageStatic` reads off a loaded page module. */
export type PagesPageExports = {
  /** The page component has a getInitialProps (`!!Comp.getInitialProps`). */
  getInitialProps: boolean;
  getStaticProps: boolean;
  getStaticPaths: boolean;
  getServerSideProps: boolean;
};

export type PagesBuildInfo = {
  /** The custom `_app` has a getInitialProps of its own. */
  customAppGetInitialProps: boolean;
  /** A custom `_error` has a getInitialProps of its own, or getServerSideProps. */
  nonStaticErrorPage: boolean;
  /** Each page route's exports, by route pattern. */
  pages: Record<string, PagesPageExports>;
};

/** `isPageStatic`'s reads (build/utils.ts:1044-1047): truthiness, not type. */
export function readPagesPageExports(pageModule: unknown): PagesPageExports {
  const read = (target: unknown, key: string): unknown =>
    (typeof target === "object" || typeof target === "function") && target !== null
      ? Reflect.get(target, key)
      : undefined;
  return {
    getInitialProps: !!read(read(pageModule, "default"), "getInitialProps"),
    getStaticProps: !!read(pageModule, "getStaticProps"),
    getStaticPaths: !!read(pageModule, "getStaticPaths"),
    getServerSideProps: !!read(pageModule, "getServerSideProps"),
  };
}

/**
 * Next.js's `hasCustomGetInitialProps` comparison: `next/app`'s App and
 * `next/error`'s Error set `origGetInitialProps` to their own getInitialProps,
 * so a component that only inherits it, or wraps one that does in a HOC that
 * hoists both statics, has none of its own.
 */
export function hasCustomGetInitialProps(component: unknown): boolean {
  if ((typeof component !== "object" && typeof component !== "function") || component === null) {
    return false;
  }
  return (
    Reflect.get(component, "getInitialProps") !== Reflect.get(component, "origGetInitialProps")
  );
}

export function resolvePagesBuildInfo(options: {
  /** The `_app` module's default export, or `null` without a custom `_app`. */
  appComponent: unknown;
  /** The custom `_error` module, or `null` when `next/error` serves it. */
  customErrorModule: unknown;
  /** The page routes with their loaded modules. */
  pageRoutes: ReadonlyArray<{ pattern: string; module: unknown }>;
}): PagesBuildInfo {
  const pages: Record<string, PagesPageExports> = {};
  for (const route of options.pageRoutes) {
    pages[route.pattern] = readPagesPageExports(route.module);
  }
  const errorModule = options.customErrorModule;
  const errorComponent =
    typeof errorModule === "object" && errorModule !== null
      ? (Reflect.get(errorModule, "default") ?? errorModule)
      : null;
  return {
    customAppGetInitialProps:
      options.appComponent !== null && hasCustomGetInitialProps(options.appComponent),
    nonStaticErrorPage:
      errorModule !== null &&
      (hasCustomGetInitialProps(errorComponent) ||
        (typeof errorModule === "object" &&
          typeof Reflect.get(errorModule, "getServerSideProps") === "function")),
    pages,
  };
}

const PAGE_EXPORT_KEYS = [
  "getInitialProps",
  "getStaticProps",
  "getStaticPaths",
  "getServerSideProps",
] as const;

function parsePagesPageExports(value: unknown): PagesPageExports | null {
  if (typeof value !== "object" || value === null) return null;
  const [getInitialProps, getStaticProps, getStaticPaths, getServerSideProps] =
    PAGE_EXPORT_KEYS.map((key) => Reflect.get(value, key));
  if (
    typeof getInitialProps !== "boolean" ||
    typeof getStaticProps !== "boolean" ||
    typeof getStaticPaths !== "boolean" ||
    typeof getServerSideProps !== "boolean"
  ) {
    return null;
  }
  return { getInitialProps, getStaticProps, getStaticPaths, getServerSideProps };
}

/** The endpoint's answer, or `null` for one that isn't a PagesBuildInfo. */
export function parsePagesBuildInfo(value: unknown): PagesBuildInfo | null {
  if (typeof value !== "object" || value === null) return null;
  const customAppGetInitialProps = Reflect.get(value, "customAppGetInitialProps");
  const nonStaticErrorPage = Reflect.get(value, "nonStaticErrorPage");
  const rawPages = Reflect.get(value, "pages");
  if (
    typeof customAppGetInitialProps !== "boolean" ||
    typeof nonStaticErrorPage !== "boolean" ||
    typeof rawPages !== "object" ||
    rawPages === null ||
    Array.isArray(rawPages)
  ) {
    return null;
  }
  const pages: Record<string, PagesPageExports> = {};
  for (const [pattern, rawExports] of Object.entries(rawPages)) {
    const pageExports = parsePagesPageExports(rawExports);
    if (!pageExports) return null;
    pages[pattern] = pageExports;
  }
  return { customAppGetInitialProps, nonStaticErrorPage, pages };
}
