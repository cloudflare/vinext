/**
 * Public `next/navigation` (packages/next/navigation.js →
 * dist/client/components/navigation).
 *
 * Why `next/*` resolves to these facades and not to the shims: a shim is
 * also vinext's own runtime module, so it exports internals next to the
 * public API (`_registerStateAccessors`, `getNavigationContext`,
 * `commitClientNavigationState`, ...). With `next/navigation` aliased to the
 * shim, an app's `import * as navigation from "next/navigation"` saw all of
 * them, and so did `require("next/navigation")` (test/e2e/app-dir/app-esm-js,
 * "should preserve ... API exports for ESM and CommonJS imports", reported
 * each internal as `missing-from-cjs`). Each facade re-exports exactly the
 * names Next.js 16.4.6's entry exports at runtime, from the shim, so the app
 * and vinext share one module instance. vinext's own modules import the shim
 * by its internal path (`vinext/shims/navigation`).
 *
 * The entry is CommonJS without a default export, so an ESM import's
 * default is its `module.exports`: the object of these exports
 * (test/e2e/app-dir/app-esm-js/index.test.ts:61, "default namespace-default").
 * In the react-server layer Next.js aliases the entry to
 * navigation.react-server instead (shims/next/navigation.react-server.ts).
 */

import {
  ReadonlyURLSearchParams,
  RedirectType,
  ServerInsertedHTMLContext,
  forbidden,
  notFound,
  permanentRedirect,
  redirect,
  unauthorized,
  unstable_isUnrecognizedActionError,
  unstable_rethrow,
  useParams,
  usePathname,
  useRouter,
  useSearchParams,
  useSelectedLayoutSegment,
  useSelectedLayoutSegments,
  useServerInsertedHTML,
} from "../navigation.js";

export {
  ReadonlyURLSearchParams,
  RedirectType,
  ServerInsertedHTMLContext,
  forbidden,
  notFound,
  permanentRedirect,
  redirect,
  unauthorized,
  unstable_isUnrecognizedActionError,
  unstable_rethrow,
  useParams,
  usePathname,
  useRouter,
  useSearchParams,
  useSelectedLayoutSegment,
  useSelectedLayoutSegments,
  useServerInsertedHTML,
};

export default {
  ReadonlyURLSearchParams,
  RedirectType,
  ServerInsertedHTMLContext,
  forbidden,
  notFound,
  permanentRedirect,
  redirect,
  unauthorized,
  unstable_isUnrecognizedActionError,
  unstable_rethrow,
  useParams,
  usePathname,
  useRouter,
  useSearchParams,
  useSelectedLayoutSegment,
  useSelectedLayoutSegments,
  useServerInsertedHTML,
};
