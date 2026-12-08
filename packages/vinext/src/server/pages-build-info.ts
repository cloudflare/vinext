/**
 * What Next.js's build reads off the loaded `_app` and `_error` modules to
 * classify Pages Router pages, computed by the Pages server from the modules
 * it loaded and served to the build at VINEXT_PRERENDER_PAGES_BUILD_INFO_PATH.
 *
 * Ported from Next.js 16.4.6:
 * - build/utils.ts:1211-1242 `hasCustomGetInitialProps`
 * - build/index.ts:2377-2387, 2422-2429 and 2922-2924, which call it for
 *   `/_app` and `/_error`
 */

export type PagesBuildInfo = {
  /** The custom `_app` has a getInitialProps of its own. */
  customAppGetInitialProps: boolean;
  /** A custom `_error` has a getInitialProps of its own, or getServerSideProps. */
  nonStaticErrorPage: boolean;
};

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
}): PagesBuildInfo {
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
  };
}

/** The endpoint's answer, or `null` for one that isn't a PagesBuildInfo. */
export function parsePagesBuildInfo(value: unknown): PagesBuildInfo | null {
  if (typeof value !== "object" || value === null) return null;
  const customAppGetInitialProps = Reflect.get(value, "customAppGetInitialProps");
  const nonStaticErrorPage = Reflect.get(value, "nonStaticErrorPage");
  if (typeof customAppGetInitialProps !== "boolean" || typeof nonStaticErrorPage !== "boolean") {
    return null;
  }
  return { customAppGetInitialProps, nonStaticErrorPage };
}
